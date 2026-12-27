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
  bookmarkIdsCacheKey,
  checkBookmarkedAdIdsForUser,
  invalidateBookmarkSummaryCache,
  summaryCacheKey,
  getBookmarkSummaryForUser,
  toggleBookmarkForUser,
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
}

interface BookmarkPageRow {
  ad_id: string;
  bookmarked_at: string;
  sort_ts: string;
  last_bookmark_message: string | null;
  last_bookmark_message_at: string | null;
}

function decodeBookmarkCursor(rawCursor?: string | null): BookmarkPageCursor | null {
  if (!rawCursor || typeof rawCursor !== "string") return null;
  const trimmed = rawCursor.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const json = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    if (
      parsed &&
      typeof parsed.sortTs === "string" &&
      typeof parsed.adId === "string" &&
      UUID_REGEX.test(parsed.adId.trim()) &&
      !Number.isNaN(Date.parse(parsed.sortTs))
    ) {
      return {
        sortTs: new Date(parsed.sortTs).toISOString(),
        adId: parsed.adId.trim(),
      };
    }
  } catch {}
  return null;
}

function encodeBookmarkCursor(sortTs: string, adId: string): string {
  return Buffer.from(JSON.stringify({ sortTs, adId }), "utf8").toString("base64url");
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
    const [rpcRes, primaryViewerRes] = await Promise.all([
      Promise.resolve(
        supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
          p_user_email: emailLower,
          p_limit: limit,
          p_cursor_sort_ts: cursor?.sortTs ?? null,
          p_cursor_ad_id: cursor?.adId ?? null,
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
        sort_ts: String(r.sort_ts || r.bookmarked_at || r.created_at || ""),
        last_bookmark_message: r.last_bookmark_message ? String(r.last_bookmark_message) : null,
        last_bookmark_message_at: r.last_bookmark_message_at
          ? String(r.last_bookmark_message_at)
          : null,
      }));
    } else if (!rpcRes?.error || isMissingRpcError(rpcRes.error)) {
      // Safe fallback to ad_bookmarks select if migration RPC is not applied or mocked as null
      const effectiveUserId = await getEffectiveUserId();
      let bmQuery: any = supabaseReadOnly
        .from("ad_bookmarks")
        .select("ad_id, created_at");
      bmQuery = effectiveUserId
        ? bmQuery.eq("user_id", effectiveUserId)
        : bmQuery.eq("user_email", emailLower);
      if (cursor?.sortTs && typeof bmQuery.lt === "function") {
        bmQuery = bmQuery.lt("created_at", cursor.sortTs);
      }
      const bookmarksRes = await bmQuery
        .order("created_at", { ascending: false })
        .limit(limit + 1);

      if (bookmarksRes?.error) {
        recordBookmarkDbFailure(bookmarksRes.error);
        return emptyResult;
      }
      recordBookmarkDbSuccess();
      const rows = Array.isArray(bookmarksRes?.data) ? bookmarksRes.data : [];
      rawPageRows = rows
        .filter((r: any) => {
          if (!cursor?.sortTs) return true;
          const rowTs = Date.parse(String(r.created_at || ""));
          const curTs = Date.parse(cursor.sortTs);
          if (Number.isNaN(rowTs) || Number.isNaN(curTs)) return true;
          return rowTs < curTs || (rowTs === curTs && String(r.ad_id || "") < cursor.adId);
        })
        .map((r: any) => ({
          ad_id: String(r.ad_id || ""),
          bookmarked_at: String(r.created_at || ""),
          sort_ts: String(r.created_at || ""),
          last_bookmark_message: null,
          last_bookmark_message_at: null,
        }));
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

    const lastPageRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastPageRow
        ? encodeBookmarkCursor(
            lastPageRow.sort_ts || lastPageRow.bookmarked_at || new Date().toISOString(),
            lastPageRow.ad_id
          )
        : null;

    return {
      ads: sanitized.items,
      profiles: sanitized.profiles,
      bookmarkedAdIds,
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
