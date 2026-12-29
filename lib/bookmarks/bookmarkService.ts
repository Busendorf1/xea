import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { hydratePublisherProfiles, sanitizePublicFeedItems } from "@/lib/feed/publisherProfiles";
import { AD_SELECT_FIELDS, AD_SELECT_FIELDS_FALLBACK } from "@/lib/feed/feedCaches";
import { hydrateFeedPollAndStyleMetadata } from "@/lib/feed/pollVoteCache";
import { signAdImpressionToken } from "@/lib/targeting/tokensAndGeo";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import {
  isBookmarkDbCircuitOpen,
  markLastViewedDbFallbackWritten,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  shouldThrottleLastViewedDbFallback,
  tryAcquireBookmarkDbSlot,
} from "./bookmarkCostGuard";
import {
  bufferUserBookmarkLastViewed,
  getPendingBookmarkMessagesByAdIds,
} from "./bookmarkBuffers";
import {
  type BookmarkMessageSummary,
  isMissingRpcError,
  normalizeEmail,
  updateBookmarkSummaryViewedCache,
  UUID_REGEX,
} from "./bookmarkSummaryAndToggle";
import { getPitchStateMapForBuyer, type BuyerPitchSummary } from "./pitchService";

export {
  type BookmarkSummary,
  type BookmarkMessageSummary,
  MAX_PINNED_BOOKMARKS,
  bookmarkIdsCacheKey,
  checkBookmarkedAdIdsForUser,
  invalidateBookmarkSummaryCache,
  summaryCacheKey,
  getBookmarkSummaryForUser,
  toggleBookmarkForUser,
  pinBookmarkForUser,
} from "./bookmarkSummaryAndToggle";

export {
  sendBookmarkSalesMessage,
  clearAdBookmarks,
  resolveBaseBookmarkCounts,
  overlayCampaignBookmarkCounts,
} from "./bookmarkCampaignActions";

const AD_DETAIL_CACHE_TTL_SEC = 180;
const BOOKMARK_AD_SELECT_FIELDS = `${AD_SELECT_FIELDS}, admin_statement, bookmark_count, last_bookmark_message, last_bookmark_message_at`;
const BOOKMARK_AD_SELECT_FIELDS_FALLBACK = `${AD_SELECT_FIELDS}, bookmark_count`;

function isMissingColumnError(err: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || /does not exist|schema cache/i.test(String(err.message || ""));
}

interface BookmarkPageCursor {
  sortTs: string;
  adId: string;
  pinnedAt?: string | null;
}

interface BookmarkPageRow {
  ad_id: string;
  bookmarked_at: string;
  sort_ts: string;
  last_bookmark_message: string | null;
  last_bookmark_message_at: string | null;
  pinned_at: string | null;
}

const SAFE_ISO_TS_RE =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:?[0-9]{2})$/;

function normalizeIsoPreservingMicros(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = SAFE_ISO_TS_RE.exec(trimmed);
  if (m) {
    const [, datePart, timePart, rawFrac = "", rawOffset] = m;
    const normalizedOffset =
      rawOffset === "Z" || rawOffset.includes(":")
        ? rawOffset
        : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
    const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
    if (Number.isNaN(wholeSecMs)) return null;
    const utcBase = new Date(wholeSecMs).toISOString().slice(0, 19);
    const trimmedFrac = rawFrac ? rawFrac.slice(0, 6).replace(/0+$/, "") : "";
    const frac = trimmedFrac.length > 3 ? trimmedFrac : trimmedFrac.padEnd(3, "0");
    return `${utcBase}.${frac}Z`;
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return null;
  return new Date(parsedMs).toISOString();
}

function splitIsoToEpochAndMicros(raw: string | null | undefined): { sec: number; micros: number } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = SAFE_ISO_TS_RE.exec(trimmed);
  if (m) {
    const [, datePart, timePart, rawFrac = "", rawOffset] = m;
    const normalizedOffset =
      rawOffset === "Z" || rawOffset.includes(":")
        ? rawOffset
        : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
    const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
    if (Number.isNaN(wholeSecMs)) return null;
    const micros = Number((rawFrac || "").slice(0, 6).padEnd(6, "0"));
    return { sec: Math.floor(wholeSecMs / 1000), micros: Number.isFinite(micros) ? micros : 0 };
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  return { sec: Math.floor(ms / 1000), micros: (ms % 1000) * 1000 };
}

function compareIsoDesc(a: string | null | undefined, b: string | null | undefined): number {
  const pa = splitIsoToEpochAndMicros(a);
  const pb = splitIsoToEpochAndMicros(b);
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  if (pb.sec !== pa.sec) return pb.sec - pa.sec;
  return pb.micros - pa.micros;
}

function decodeBookmarkCursor(rawCursor?: string | null): BookmarkPageCursor | null {
  if (!rawCursor || typeof rawCursor !== "string") return null;
  const trimmed = rawCursor.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const json = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    const sortTs = normalizeIsoPreservingMicros(parsed?.sortTs);
    if (
      parsed &&
      sortTs &&
      typeof parsed.adId === "string" &&
      UUID_REGEX.test(parsed.adId.trim())
    ) {
      return {
        sortTs,
        adId: parsed.adId.trim().toLowerCase(),
        pinnedAt: normalizeIsoPreservingMicros(parsed?.pinnedAt),
      };
    }
  } catch {}
  return null;
}

function encodeBookmarkCursor(
  sortTs: string,
  adId: string,
  pinnedAt?: string | null
): string {
  const normalizedSort = normalizeIsoPreservingMicros(sortTs) || sortTs;
  const payload: Record<string, string> = { sortTs: normalizedSort, adId };
  const normalizedPin = normalizeIsoPreservingMicros(pinnedAt);
  if (normalizedPin) {
    payload.pinnedAt = normalizedPin;
  }
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

async function markBookmarksViewed(
  emailLower: string,
  fallbackTotalBookmarks?: number,
  fallbackBookmarkedAdIds?: string[]
): Promise<void> {
  if (isRedisReady()) {
    await bufferUserBookmarkLastViewed(emailLower).catch(() => false);
    await updateBookmarkSummaryViewedCache(
      emailLower,
      fallbackTotalBookmarks,
      fallbackBookmarkedAdIds
    ).catch(() => {});
    return;
  }

  if (!isBookmarkDbCircuitOpen() && !shouldThrottleLastViewedDbFallback(emailLower)) {
    try {
      const { error: viewErr } = await supabaseAdmin.rpc("mark_bookmarks_viewed_atomic", {
        p_user_email: emailLower,
      });
      if (viewErr) {
        if (isMissingRpcError(viewErr)) {
          await Promise.resolve(
            supabaseAdmin
              .from("users")
              .update({ bookmarks_last_viewed_at: new Date().toISOString() })
              .eq("email", emailLower)
          ).catch(() => {});
        } else {
          recordBookmarkDbFailure(viewErr);
        }
      } else {
        recordBookmarkDbSuccess();
      }
    } catch {
      await Promise.resolve(
        supabaseAdmin
          .from("users")
          .update({ bookmarks_last_viewed_at: new Date().toISOString() })
          .eq("email", emailLower)
      ).catch(() => {});
    }
    markLastViewedDbFallbackWritten(emailLower);
  }
}

export async function getBookmarkedFeedForUser(
  email: string,
  options: { markViewed?: boolean; limit?: number; cursor?: string | null } = {}
): Promise<{
  ads: any[];
  profiles: Record<string, any>;
  bookmarkedAdIds: string[];
  pinnedAdIds: string[];
  pinnedCount: number;
  maxPins: number;
  unreadCount: number;
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const emailLower = normalizeEmail(email);
  const markViewed = options.markViewed !== false;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;
  const cursor = decodeBookmarkCursor(options.cursor);

  const emptyResult = {
    ads: [],
    profiles: {},
    bookmarkedAdIds: [],
    pinnedAdIds: [],
    pinnedCount: 0,
    maxPins: 3,
    unreadCount: 0,
    nextCursor: null,
    hasMore: false,
  };

  if (!emailLower) {
    return emptyResult;
  }

  if (isBookmarkDbCircuitOpen()) {
    return emptyResult;
  }

  const redisReady = isRedisReady();
  let releaseSlot: (() => void) | null = null;
  if (!redisReady) {
    releaseSlot = tryAcquireBookmarkDbSlot("read");
    if (!releaseSlot) {
      return emptyResult;
    }
  }

  try {
    const [initialRpcRes, primaryViewerRes] = await Promise.all([
      Promise.resolve(
        supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
          p_user_email: emailLower,
          p_limit: limit,
          p_cursor_sort_ts: cursor?.sortTs ?? null,
          p_cursor_ad_id: cursor?.adId ?? null,
          p_cursor_pinned_at: cursor?.pinnedAt ?? null,
        })
      ).catch((err) => ({ data: null, error: err })),
      Promise.resolve(
        supabaseReadOnly
          .from("users")
          .select("id, mutuals, bookmarks_last_viewed_at")
          .eq("email", emailLower)
          .maybeSingle()
      ).catch((err) => ({ data: null, error: err })),
    ]);

    let rpcRes = initialRpcRes as { data: any; error: any };
    if (rpcRes?.error && isMissingRpcError(rpcRes.error)) {
      // Retry legacy 4-arg signature when 5-arg migration is not applied yet
      rpcRes = (await Promise.resolve(
        supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
          p_user_email: emailLower,
          p_limit: limit,
          p_cursor_sort_ts: cursor?.sortTs ?? null,
          p_cursor_ad_id: cursor?.adId ?? null,
        })
      ).catch((err) => ({ data: null, error: err }))) as { data: any; error: any };
    }

    let viewerRes = primaryViewerRes as { data: any; error: any };
    if (viewerRes?.error) {
      viewerRes = (await Promise.resolve(
        supabaseReadOnly
          .from("users")
          .select("id, mutuals")
          .eq("email", emailLower)
          .maybeSingle()
      ).catch(() => ({ data: null, error: null }))) as { data: any; error: any };
    }
    const viewerUuid =
      typeof viewerRes?.data?.id === "string" && UUID_REGEX.test(viewerRes.data.id.trim())
        ? viewerRes.data.id.trim().toLowerCase()
        : null;
    if (viewerUuid) {
      primeUserIdCache(emailLower, viewerUuid);
    }
    let resolvedUserId: string | null | undefined = viewerUuid ?? undefined;
    const getEffectiveUserId = async (): Promise<string | null> => {
      if (resolvedUserId === undefined) {
        resolvedUserId = await resolveUserIdByEmail(emailLower);
      }
      return resolvedUserId;
    };

    let usedRpc = false;
    let rawPageRows: BookmarkPageRow[] = [];

    if (!rpcRes?.error && Array.isArray(rpcRes?.data)) {
      usedRpc = true;
      recordBookmarkDbSuccess();
      rawPageRows = rpcRes.data.map((r: any) => ({
        ad_id: String(r.ad_id || ""),
        bookmarked_at: String(r.bookmarked_at || r.created_at || ""),
        sort_ts: normalizeIsoPreservingMicros(r.sort_ts || r.bookmarked_at || r.created_at) ||
          String(r.sort_ts || r.bookmarked_at || r.created_at || ""),
        last_bookmark_message: r.last_bookmark_message ? String(r.last_bookmark_message) : null,
        last_bookmark_message_at: r.last_bookmark_message_at
          ? String(r.last_bookmark_message_at)
          : null,
        pinned_at: normalizeIsoPreservingMicros(r.pinned_at),
      }));
    } else if (!rpcRes?.error || isMissingRpcError(rpcRes.error)) {
      // Safe fallback to ad_bookmarks select if migration RPC is not applied or mocked as null
      const effectiveUserId = await getEffectiveUserId();
      const buildFallbackBmQuery = (selectCols: string, includeUnpinnedFilter: boolean) => {
        let q: any = supabaseReadOnly.from("ad_bookmarks").select(selectCols);
        q = effectiveUserId
          ? q.eq("user_id", effectiveUserId)
          : q.eq("user_email", emailLower);
        if (includeUnpinnedFilter && cursor?.sortTs && !cursor?.pinnedAt && typeof q.is === "function") {
          q = q.is("pinned_at", null);
        }
        if (cursor?.sortTs && !cursor?.pinnedAt) {
          if (typeof q.or === "function") {
            q = q.or(
              `created_at.lt.${cursor.sortTs},and(created_at.eq.${cursor.sortTs},ad_id.lt.${cursor.adId})`
            );
          } else if (typeof q.lt === "function") {
            q = q.lt("created_at", cursor.sortTs);
          }
        }
        return q
          .order("created_at", { ascending: false })
          .order("ad_id", { ascending: false })
          .limit(limit + 1);
      };

      const fetchFallbackPinnedRows = async (): Promise<any[]> => {
        if (cursor && !cursor.pinnedAt) return [];
        try {
          let pq: any = supabaseReadOnly.from("ad_bookmarks").select("ad_id, created_at, pinned_at");
          if (typeof pq?.not !== "function") return [];
          pq = effectiveUserId
            ? pq.eq("user_id", effectiveUserId)
            : pq.eq("user_email", emailLower);
          pq = pq.not("pinned_at", "is", null);
          if (typeof pq.order === "function") {
            pq = pq.order("pinned_at", { ascending: false }).order("ad_id", { ascending: false });
          }
          const pinnedRes = await pq.limit(10);
          if (pinnedRes?.error || !Array.isArray(pinnedRes?.data)) return [];
          return pinnedRes.data;
        } catch {
          return [];
        }
      };

      let bookmarksRes = await buildFallbackBmQuery("ad_id, created_at, pinned_at", true);
      const supportsPinnedCol = !(bookmarksRes?.error && isMissingColumnError(bookmarksRes.error));
      if (!supportsPinnedCol) {
        bookmarksRes = await buildFallbackBmQuery("ad_id, created_at", false);
      }

      if (bookmarksRes?.error) {
        recordBookmarkDbFailure(bookmarksRes.error);
        return emptyResult;
      }
      const extraPinnedRows = supportsPinnedCol ? await fetchFallbackPinnedRows() : [];
      recordBookmarkDbSuccess();
      const baseRows = Array.isArray(bookmarksRes?.data) ? bookmarksRes.data : [];
      const seenFallbackIds = new Set<string>();
      const rows: any[] = [];
      for (const r of [...extraPinnedRows, ...baseRows]) {
        const id = String(r?.ad_id || "");
        if (!id || seenFallbackIds.has(id)) continue;
        seenFallbackIds.add(id);
        rows.push(r);
      }
      rawPageRows = rows
        .map((r: any) => ({
          ad_id: String(r.ad_id || ""),
          bookmarked_at: String(r.created_at || ""),
          sort_ts: normalizeIsoPreservingMicros(r.created_at) || String(r.created_at || ""),
          last_bookmark_message: null,
          last_bookmark_message_at: null,
          pinned_at: normalizeIsoPreservingMicros(r.pinned_at),
        }))
        .sort((a: BookmarkPageRow, b: BookmarkPageRow) => {
          const aPinned = Boolean(a.pinned_at);
          const bPinned = Boolean(b.pinned_at);
          if (aPinned !== bPinned) return aPinned ? -1 : 1;
          if (aPinned && bPinned) {
            const pDiff = compareIsoDesc(a.pinned_at, b.pinned_at);
            if (pDiff !== 0) return pDiff;
            return b.ad_id.localeCompare(a.ad_id);
          }
          const sDiff = compareIsoDesc(a.sort_ts, b.sort_ts);
          if (sDiff !== 0) return sDiff;
          return b.ad_id.localeCompare(a.ad_id);
        })
        .filter((r: BookmarkPageRow) => {
          if (!cursor?.sortTs && !cursor?.pinnedAt) return true;
          if (cursor?.pinnedAt) {
            if (!r.pinned_at) return true;
            const cmp = compareIsoDesc(cursor.pinnedAt, r.pinned_at);
            if (cmp === 0) return r.ad_id < cursor.adId;
            return cmp < 0;
          }
          if (r.pinned_at) return false;
          const cmp = compareIsoDesc(cursor.sortTs, r.sort_ts);
          if (cmp === 0) return r.ad_id < cursor.adId;
          return cmp < 0;
        });
    } else {
      recordBookmarkDbFailure(rpcRes.error);
      return emptyResult;
    }

    const hasMore = rawPageRows.length > limit;
    const pageRows = hasMore ? rawPageRows.slice(0, limit) : rawPageRows;

    if (pageRows.length === 0) {
      if (markViewed && !cursor) {
        await markBookmarksViewed(emailLower, 0, []);
      }
      return emptyResult;
    }

    const pageAdIds = pageRows.map((r) => r.ad_id).filter(Boolean);
    const seenIdsSet = new Set<string>();
    const earnedIdsSet = new Set<string>();

    // O(M) pipelined SISMEMBER (M <= 50 bookmarked ads per page) instead of O(N) SMEMBERS over lifetime history
    const checkRedisMembership = async (setKey: string, ids: string[]): Promise<string[]> => {
      if (!redisReady || ids.length === 0) return [];
      try {
        if (typeof (redisConnection as any).pipeline === "function") {
          const pipe = (redisConnection as any).pipeline();
          if (typeof pipe.smismember === "function") {
            pipe.smismember(setKey, ...ids);
            const res = await pipe.exec();
            const flags = res?.[0]?.[1];
            const hits: string[] = [];
            if (Array.isArray(flags)) {
              for (let i = 0; i < ids.length; i++) {
                if (Number(flags[i]) === 1) hits.push(ids[i]);
              }
            }
            return hits;
          }
          for (const id of ids) pipe.sismember(setKey, id);
          const res = await pipe.exec();
          const hits: string[] = [];
          if (Array.isArray(res)) {
            for (let i = 0; i < ids.length; i++) {
              const entry = res[i];
              const val = Array.isArray(entry) ? entry[1] : entry;
              if (Number(val) === 1) hits.push(ids[i]);
            }
          }
          return hits;
        }
        if (typeof (redisConnection as any).smembers === "function") {
          const raw = await (redisConnection as any).smembers(setKey);
          return Array.isArray(raw) ? raw.map(String) : [];
        }
      } catch {}
      return [];
    };

    // Batch-read ad:detail:<id> from Redis first, plus membership & pending buffered messages concurrently
    const readCachedAds = async (ids: string[]): Promise<Map<string, any>> => {
      const hitMap = new Map<string, any>();
      if (!redisReady || ids.length === 0 || typeof (redisConnection as any).mget !== "function") {
        return hitMap;
      }
      try {
        const keys = ids.map((id) => `ad:detail:${id}`);
        const vals = await redisConnection.mget(...keys);
        if (Array.isArray(vals)) {
          for (let i = 0; i < ids.length; i++) {
            const raw = vals[i];
            if (typeof raw === "string" && raw) {
              try {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.id) {
                  hitMap.set(ids[i], parsed);
                }
              } catch {}
            }
          }
        }
      } catch {}
      return hitMap;
    };

    let impFallbackQuery: any = !redisReady
      ? supabaseReadOnly
          .from("ad_impressions")
          .select("ad_id, view_count, total_earned")
      : null;
    if (impFallbackQuery) {
      const effectiveUserId = await getEffectiveUserId();
      impFallbackQuery = effectiveUserId
        ? impFallbackQuery.eq("user_id", effectiveUserId)
        : impFallbackQuery.eq("user_email", emailLower);
    }

    const [cachedAdMap, redisSeenHits, redisEarnedHits, impressionsRes, pendingMessagesMap, pitchMap] =
      await Promise.all([
        readCachedAds(pageAdIds),
        checkRedisMembership(`seen:ads:${emailLower}`, pageAdIds),
        checkRedisMembership(`earned:ads:${emailLower}`, pageAdIds),
        impFallbackQuery
          ? impFallbackQuery
              .in("ad_id", pageAdIds)
              .limit(500)
          : Promise.resolve({ data: null }),
        getPendingBookmarkMessagesByAdIds(pageAdIds).catch(
          () => new Map<string, { message: string; sentAt: string }>()
        ),
        getPitchStateMapForBuyer(emailLower, pageAdIds).catch(
          () => new Map<string, BuyerPitchSummary>()
        ),
      ]);

    const missedIds = pageAdIds.filter((id) => !cachedAdMap.has(id));
    if (missedIds.length > 0) {
      const fetchMissedAds = (cols: string): Promise<{ data: any[] | null; error: any }> =>
        Promise.resolve((supabaseReadOnly.from("addsactive") as any).select(cols).in("id", missedIds));

      let missedRes = await fetchMissedAds(BOOKMARK_AD_SELECT_FIELDS);
      if (isMissingColumnError(missedRes.error)) {
        missedRes = await fetchMissedAds(BOOKMARK_AD_SELECT_FIELDS_FALLBACK);
      }
      if (isMissingColumnError(missedRes.error)) {
        missedRes = await fetchMissedAds(AD_SELECT_FIELDS);
      }
      if (isMissingColumnError(missedRes.error)) {
        missedRes = await fetchMissedAds(AD_SELECT_FIELDS_FALLBACK);
      }
      const { data: missedAds, error: missedErr } = missedRes;

      if (missedErr) {
        recordBookmarkDbFailure(missedErr);
      } else if (Array.isArray(missedAds)) {
        recordBookmarkDbSuccess();
        const backfillOps: Promise<unknown>[] = [];
        for (const ad of missedAds) {
          const adId = String(ad?.id || "");
          if (!adId) continue;
          cachedAdMap.set(adId, ad);
          if (redisReady) {
            backfillOps.push(
              redisConnection
                .set(`ad:detail:${adId}`, JSON.stringify(ad), "EX", AD_DETAIL_CACHE_TTL_SEC)
                .catch(() => {})
            );
          }
        }
        if (backfillOps.length > 0) {
          await Promise.allSettled(backfillOps);
        }
      }
    }

    for (const id of redisSeenHits) {
      if (id) seenIdsSet.add(id);
    }
    for (const id of redisEarnedHits) {
      if (id) {
        earnedIdsSet.add(id);
        seenIdsSet.add(id);
      }
    }
    if (Array.isArray((impressionsRes as any)?.data)) {
      for (const imp of (impressionsRes as any).data) {
        const adId = String(imp?.ad_id || "");
        if (!adId) continue;
        if (Number(imp?.total_earned || 0) > 0) {
          earnedIdsSet.add(adId);
          seenIdsSet.add(adId);
        } else if (Number(imp?.view_count || 0) > 0) {
          seenIdsSet.add(adId);
        }
      }
    }

    const nowMs = Date.now();
    const activeMap = new Map<string, any>();
    const latestMessageByAd = new Map<string, BookmarkMessageSummary>();
    const rowByAdId = new Map<string, BookmarkPageRow>();
    for (const row of pageRows) {
      rowByAdId.set(row.ad_id, row);
    }

    const activeIdsWithoutMessage: string[] = [];
    for (const adId of pageAdIds) {
      const ad = cachedAdMap.get(adId);
      if (!ad) continue;
      const target = Number(ad.impressions || 0);
      const count = Number(ad.impression_count || 0);
      const plan = computeCampaignBroadeningPlan(ad as any, nowMs);
      const expired =
        Boolean(ad.completed_at) ||
        Boolean(ad.is_paused) ||
        plan.isExpiredPlatformPost ||
        (target > 0 && count >= target);
      if (expired) continue;

      activeMap.set(adId, ad);
      const pending = pendingMessagesMap.get(adId);
      const row = rowByAdId.get(adId);
      if (pending && pending.message.trim()) {
        latestMessageByAd.set(adId, {
          id: `${adId}:${pending.sentAt}`,
          message: pending.message.trim(),
          created_at: pending.sentAt,
        });
      } else if (row?.last_bookmark_message && row.last_bookmark_message.trim()) {
        latestMessageByAd.set(adId, {
          id: `${adId}:${row.last_bookmark_message_at || "latest"}`,
          message: row.last_bookmark_message.trim(),
          created_at: String(row.last_bookmark_message_at || ad.created_at || new Date().toISOString()),
        });
      } else if (ad.last_bookmark_message && String(ad.last_bookmark_message).trim()) {
        latestMessageByAd.set(adId, {
          id: `${adId}:${ad.last_bookmark_message_at || "latest"}`,
          message: String(ad.last_bookmark_message).trim(),
          created_at: String(ad.last_bookmark_message_at || ad.created_at || new Date().toISOString()),
        });
      } else if (!usedRpc) {
        activeIdsWithoutMessage.push(adId);
      }
    }

    // Legacy fallback only when get_user_bookmarks_page_atomic was unavailable/unmocked
    if (!usedRpc && activeIdsWithoutMessage.length > 0) {
      try {
        const { data: legacyMsgs } = await supabaseReadOnly
          .from("ad_bookmark_messages")
          .select("id, ad_id, message, created_at")
          .in("ad_id", activeIdsWithoutMessage)
          .order("created_at", { ascending: false })
          .limit(activeIdsWithoutMessage.length * 2);
        if (Array.isArray(legacyMsgs)) {
          for (const m of legacyMsgs) {
            const adId = String(m?.ad_id || "");
            if (!adId || latestMessageByAd.has(adId) || !m?.message) continue;
            latestMessageByAd.set(adId, {
              id: String(m.id || `${adId}:${m.created_at || "latest"}`),
              message: String(m.message).trim(),
              created_at: String(m.created_at || new Date().toISOString()),
            });
          }
        }
      } catch {}
    }

    const orderedActiveAds: any[] = [];
    const bookmarkedAdIds: string[] = [];
    const servedAt = Date.now();

    for (const row of pageRows) {
      const adId = row.ad_id;
      const ad = activeMap.get(adId);
      if (!ad) continue;

      bookmarkedAdIds.push(adId);
      const token = signAdImpressionToken(adId, emailLower, servedAt, "bookmark");
      const bmMsg = latestMessageByAd.get(adId) || null;
      orderedActiveAds.push({
        ...ad,
        _token: token,
        _served_at: servedAt,
        verification_token: token,
        served_at: servedAt,
        is_bookmarked: true,
        is_pinned: Boolean(row.pinned_at),
        pinned_at: row.pinned_at || null,
        is_seen: seenIdsSet.has(adId),
        is_earned: earnedIdsSet.has(adId),
        bookmarked_at: row.bookmarked_at,
        bookmark_message: bmMsg,
        pitch_request: pitchMap.get(adId) || null,
      });
    }

    const pubEmails = Array.from(
      new Set(
        orderedActiveAds
          .map((ad) => String(ad.user_email || ad.email || "").trim())
          .filter(Boolean)
      )
    );
    const hydratedProfiles: Record<string, any> = {};
    if (pubEmails.length > 0) {
      await hydratePublisherProfiles(pubEmails, hydratedProfiles).catch(() => {});
    }

    const rawMutuals = (viewerRes.data as any)?.mutuals;
    const viewerMutuals: string[] | null = Array.isArray(rawMutuals)
      ? rawMutuals
      : typeof rawMutuals === "string" && rawMutuals.trim()
        ? rawMutuals.split(",").map((m: string) => m.trim()).filter(Boolean)
        : null;

    const hydratedAds = await hydrateFeedPollAndStyleMetadata(
      supabaseReadOnly,
      orderedActiveAds,
      emailLower
    );
    const sanitized = sanitizePublicFeedItems(hydratedAds, hydratedProfiles, {
      viewerEmail: emailLower,
      viewerMutuals,
    });

    if (markViewed && !cursor) {
      await markBookmarksViewed(
        emailLower,
        !hasMore ? bookmarkedAdIds.length : undefined,
        !hasMore ? bookmarkedAdIds : undefined
      );
    }

    const pinnedAdIds = orderedActiveAds
      .filter((a) => Boolean(a.is_pinned && a.pinned_at))
      .map((a) => String(a.id));

    let totalPinnedCount = pinnedAdIds.length;
    if (hasMore && !cursor && pinnedAdIds.length === limit && limit < 3) {
      try {
        let pq: any = supabaseReadOnly.from("ad_bookmarks").select("ad_id, pinned_at");
        if (typeof pq?.not === "function") {
          pq = pq.eq("user_email", emailLower).not("pinned_at", "is", null);
          if (typeof pq.order === "function") {
            pq = pq.order("pinned_at", { ascending: false }).order("ad_id", { ascending: false });
          }
          const pRes = await pq.limit(10);
          if (!pRes?.error && Array.isArray(pRes?.data)) {
            const pIds = pRes.data
              .map((r: any) => String(r?.ad_id || "").trim())
              .filter(Boolean);
            if (pIds.length > 0) {
              const { data: activePinRows } = await supabaseReadOnly
                .from("addsactive")
                .select("id, completed_at, is_paused, impressions, impression_count, is_admin_post, cost_per_impression, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
                .in("id", pIds);
              if (Array.isArray(activePinRows)) {
                const nowCheck = Date.now();
                totalPinnedCount = Math.max(
                  pinnedAdIds.length,
                  activePinRows.filter((ad: any) => {
                    const tgt = Number(ad.impressions || 0);
                    const cnt = Number(ad.impression_count || 0);
                    const pl = computeCampaignBroadeningPlan(ad as any, nowCheck);
                    return (
                      !ad.completed_at &&
                      !pl.isExpiredPlatformPost &&
                      (tgt <= 0 || cnt < tgt)
                    );
                  }).length
                );
              }
            }
          }
        }
      } catch {}
    }

    const lastPageRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastPageRow
        ? encodeBookmarkCursor(
            lastPageRow.sort_ts || lastPageRow.bookmarked_at || new Date().toISOString(),
            lastPageRow.ad_id,
            lastPageRow.pinned_at
          )
        : null;

    return {
      ads: sanitized.items,
      profiles: sanitized.profiles,
      bookmarkedAdIds,
      pinnedAdIds,
      pinnedCount: totalPinnedCount,
      maxPins: 3,
      unreadCount: 0,
      nextCursor,
      hasMore,
    };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return emptyResult;
  } finally {
    releaseSlot?.();
  }
}
