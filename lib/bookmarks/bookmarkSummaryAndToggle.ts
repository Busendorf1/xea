import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { computeWeakEtag } from "@/lib/notifications/notificationCache";
import {
  coalesceBookmarkRequest,
  isBookmarkDbCircuitOpen,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  tryAcquireBookmarkDbSlot,
} from "./bookmarkCostGuard";
import {
  bufferAdBookmarkCountDelta,
  getBufferedBookmarkLastViewed,
} from "./bookmarkBuffers";
import { getBookmarkRestrictionStatus } from "./bookmarkRestrictionGuard";

export interface BookmarkSummary {
  unreadCount: number;
  totalBookmarks: number;
  bookmarkedAdIds: string[];
  etag?: string;
  degraded?: boolean;
  cacheState?: string;
}

export interface BookmarkMessageSummary {
  id: string;
  message: string;
  created_at: string;
}

export const BOOKMARK_SUMMARY_TTL_SEC = 90;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const L1_SUMMARY_MAX_ENTRIES = 5000;
const L1_SUMMARY_SOFT_TTL_MS = 15 * 1000;
const L1_SUMMARY_STALE_TTL_MS = 600 * 1000;

interface L1SummaryEntry {
  summary: BookmarkSummary;
  softExpiresAt: number;
  staleExpiresAt: number;
}

const l1SummaryCache = new Map<string, L1SummaryEntry>();

export function normalizeEmail(email: string): string {
  return String(email || "").toLowerCase().trim();
}

export function summaryCacheKey(emailLower: string): string {
  return `bookmark:summary:${emailLower}`;
}

export function isMissingRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("rpc unavailable") ||
    msg.includes("rpc missing")
  );
}

function computeSummaryEtag(summary: {
  unreadCount: number;
  totalBookmarks: number;
  bookmarkedAdIds: string[];
}): string {
  return computeWeakEtag({
    unreadCount: summary.unreadCount,
    totalBookmarks: summary.totalBookmarks,
    bookmarkedAdIds: summary.bookmarkedAdIds,
  });
}

function setL1Summary(emailLower: string, summary: BookmarkSummary): void {
  if (!emailLower) return;
  const now = Date.now();
  if (l1SummaryCache.has(emailLower)) {
    l1SummaryCache.delete(emailLower);
  } else if (l1SummaryCache.size >= L1_SUMMARY_MAX_ENTRIES) {
    const oldestKey = l1SummaryCache.keys().next().value;
    if (oldestKey !== undefined) l1SummaryCache.delete(oldestKey);
  }
  const cleanSummary: BookmarkSummary = {
    unreadCount: Math.max(0, Number(summary.unreadCount || 0)),
    totalBookmarks: Math.max(0, Number(summary.totalBookmarks ?? summary.bookmarkedAdIds.length)),
    bookmarkedAdIds: summary.bookmarkedAdIds,
    etag: summary.etag || computeSummaryEtag(summary),
  };
  l1SummaryCache.set(emailLower, {
    summary: cleanSummary,
    softExpiresAt: now + L1_SUMMARY_SOFT_TTL_MS,
    staleExpiresAt: now + L1_SUMMARY_STALE_TTL_MS,
  });
}

function getL1SummaryEntry(emailLower: string): L1SummaryEntry | null {
  const entry = l1SummaryCache.get(emailLower);
  if (!entry) return null;
  const now = Date.now();
  if (now >= entry.staleExpiresAt) {
    l1SummaryCache.delete(emailLower);
    return null;
  }
  // Refresh LRU order
  l1SummaryCache.delete(emailLower);
  l1SummaryCache.set(emailLower, entry);
  return entry;
}

function buildDegradedSummaryResponse(emailLower: string): BookmarkSummary {
  const stale = getL1SummaryEntry(emailLower);
  if (stale) {
    return {
      ...stale.summary,
      degraded: true,
      cacheState: "DEGRADED_STALE_L1",
    };
  }
  return {
    unreadCount: 0,
    totalBookmarks: 0,
    bookmarkedAdIds: [],
    degraded: true,
    cacheState: "DEGRADED",
  };
}

export async function invalidateBookmarkSummaryCache(emailLower: string): Promise<void> {
  if (!emailLower) return;
  l1SummaryCache.delete(emailLower);
  if (!isRedisReady()) return;
  await redisConnection.del(summaryCacheKey(emailLower)).catch(() => {});
}

async function readExistingCachedSummary(emailLower: string): Promise<BookmarkSummary | null> {
  const l1 = getL1SummaryEntry(emailLower);
  if (l1) return l1.summary;
  if (isRedisReady()) {
    try {
      const cached = await redisConnection.get(summaryCacheKey(emailLower));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.bookmarkedAdIds)) {
          const ids = parsed.bookmarkedAdIds.map((id: unknown) => String(id));
          const unreadCount = Math.max(0, Number(parsed.unreadCount || 0));
          const totalBookmarks =
            parsed.totalBookmarks !== undefined && parsed.totalBookmarks !== null
              ? Math.max(0, Number(parsed.totalBookmarks || 0))
              : ids.length;
          return {
            unreadCount,
            totalBookmarks,
            bookmarkedAdIds: ids,
            etag: typeof parsed.etag === "string" ? parsed.etag : undefined,
          };
        }
      }
    } catch {}
  }
  return null;
}

async function writeSummaryCaches(emailLower: string, summary: BookmarkSummary): Promise<void> {
  const etag = summary.etag || computeSummaryEtag(summary);
  const payload = {
    unreadCount: Math.max(0, Number(summary.unreadCount || 0)),
    totalBookmarks: Math.max(0, Number(summary.totalBookmarks ?? summary.bookmarkedAdIds.length)),
    bookmarkedAdIds: summary.bookmarkedAdIds,
    etag,
  };
  setL1Summary(emailLower, payload);
  if (isRedisReady()) {
    await redisConnection
      .set(summaryCacheKey(emailLower), JSON.stringify(payload), "EX", BOOKMARK_SUMMARY_TTL_SEC)
      .catch(() => {});
  }
}

export async function updateBookmarkSummaryViewedCache(
  emailLower: string,
  fallbackBookmarkedAdIds?: string[]
): Promise<void> {
  if (!emailLower) return;
  const existing = await readExistingCachedSummary(emailLower);
  if (existing) {
    const next: BookmarkSummary = {
      unreadCount: 0,
      totalBookmarks: existing.totalBookmarks,
      bookmarkedAdIds: existing.bookmarkedAdIds,
    };
    next.etag = computeSummaryEtag(next);
    await writeSummaryCaches(emailLower, next);
    return;
  }
  if (Array.isArray(fallbackBookmarkedAdIds)) {
    const next: BookmarkSummary = {
      unreadCount: 0,
      totalBookmarks: fallbackBookmarkedAdIds.length,
      bookmarkedAdIds: fallbackBookmarkedAdIds,
    };
    next.etag = computeSummaryEtag(next);
    await writeSummaryCaches(emailLower, next);
  }
}

async function updateCachedSummaryAfterToggle(
  emailLower: string,
  adId: string,
  isBookmarked: boolean
): Promise<string[]> {
  const existing = await readExistingCachedSummary(emailLower);
  if (!existing) {
    await invalidateBookmarkSummaryCache(emailLower);
    return isBookmarked ? [adId] : [];
  }

  const wasPresent = existing.bookmarkedAdIds.includes(adId);
  const nextIds = isBookmarked
    ? wasPresent
      ? existing.bookmarkedAdIds
      : [adId, ...existing.bookmarkedAdIds]
    : existing.bookmarkedAdIds.filter((id) => id !== adId);

  let nextTotal = existing.totalBookmarks;
  if (isBookmarked && !wasPresent) {
    nextTotal += 1;
  } else if (!isBookmarked && wasPresent) {
    nextTotal = Math.max(0, nextTotal - 1);
  }

  const updated: BookmarkSummary = {
    unreadCount: existing.unreadCount,
    totalBookmarks: Math.max(nextIds.length, nextTotal),
    bookmarkedAdIds: nextIds,
  };
  updated.etag = computeSummaryEtag(updated);
  await writeSummaryCaches(emailLower, updated);
  return nextIds;
}

export async function getBookmarkSummaryForUser(
  email: string,
  options: { usePrimaryDb?: boolean; bypassCache?: boolean } = {}
): Promise<BookmarkSummary> {
  const emailLower = normalizeEmail(email);
  if (!emailLower) return { unreadCount: 0, totalBookmarks: 0, bookmarkedAdIds: [] };

  const now = Date.now();
  if (!options.bypassCache) {
    const l1Hit = getL1SummaryEntry(emailLower);
    if (l1Hit && now < l1Hit.softExpiresAt) {
      return {
        ...l1Hit.summary,
        cacheState: "L1_HIT",
      };
    }

    if (isRedisReady()) {
      try {
        const cached = await redisConnection.get(summaryCacheKey(emailLower));
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && Array.isArray(parsed.bookmarkedAdIds)) {
            const bookmarkedAdIds = parsed.bookmarkedAdIds.map((id: unknown) => String(id));
            const unreadCount = Math.max(0, Number(parsed.unreadCount || 0));
            const totalBookmarks =
              parsed.totalBookmarks !== undefined && parsed.totalBookmarks !== null
                ? Math.max(0, Number(parsed.totalBookmarks || 0))
                : bookmarkedAdIds.length;
            const summary: BookmarkSummary = {
              unreadCount,
              totalBookmarks,
              bookmarkedAdIds,
              etag:
                typeof parsed.etag === "string"
                  ? parsed.etag
                  : computeSummaryEtag({ unreadCount, totalBookmarks, bookmarkedAdIds }),
              cacheState: "REDIS_HIT",
            };
            setL1Summary(emailLower, summary);
            return summary;
          }
        }
      } catch {}
    }
  }

  const coalesceKey = `summary:${emailLower}:${options.usePrimaryDb ? "p" : "r"}:${options.bypassCache ? "1" : "0"}`;
  return coalesceBookmarkRequest(coalesceKey, async () => {
    if (isBookmarkDbCircuitOpen()) {
      return buildDegradedSummaryResponse(emailLower);
    }

    let releaseSlot: (() => void) | null = null;
    if (!isRedisReady()) {
      releaseSlot = tryAcquireBookmarkDbSlot("read");
      if (!releaseSlot) {
        return buildDegradedSummaryResponse(emailLower);
      }
    }

    try {
      const db = options.usePrimaryDb ? supabaseAdmin : supabaseReadOnly;
      const bufferedLastViewed = await getBufferedBookmarkLastViewed(emailLower).catch(() => null);

      const rpcParams: Record<string, any> = { p_user_email: emailLower };
      if (bufferedLastViewed) {
        rpcParams.p_last_viewed_override = bufferedLastViewed;
      }

      let unreadCount = 0;
      let totalBookmarks = 0;
      let bookmarkedAdIds: string[] = [];

      const { data: rpcData, error: rpcErr } = await db.rpc(
        "get_user_bookmark_summary_atomic",
        rpcParams
      );

      if (!rpcErr && rpcData && typeof rpcData === "object") {
        unreadCount = Math.max(0, Number((rpcData as any).unreadCount || 0));
        bookmarkedAdIds = Array.isArray((rpcData as any).bookmarkedAdIds)
          ? (rpcData as any).bookmarkedAdIds.map((id: unknown) => String(id))
          : [];
        totalBookmarks =
          (rpcData as any).totalBookmarks !== undefined && (rpcData as any).totalBookmarks !== null
            ? Math.max(0, Number((rpcData as any).totalBookmarks || 0))
            : bookmarkedAdIds.length;
        recordBookmarkDbSuccess();
      } else if (!rpcErr || isMissingRpcError(rpcErr)) {
        // Indexed fallback if migration RPC isn't applied yet in local dev
        const [bookmarksRes, userRes] = await Promise.all([
          db
            .from("ad_bookmarks")
            .select("ad_id, created_at")
            .eq("user_email", emailLower)
            .order("created_at", { ascending: false })
            .limit(500),
          db
            .from("users")
            .select("bookmarks_last_viewed_at")
            .eq("email", emailLower)
            .maybeSingle(),
        ]);

        if (bookmarksRes.error) {
          recordBookmarkDbFailure(bookmarksRes.error);
          return buildDegradedSummaryResponse(emailLower);
        }
        if (userRes?.error) {
          recordBookmarkDbFailure(userRes.error);
          return buildDegradedSummaryResponse(emailLower);
        }

        const rows = Array.isArray(bookmarksRes.data) ? bookmarksRes.data : [];
        const candidateIds = rows.map((r: any) => String(r.ad_id)).filter(Boolean);
        if (candidateIds.length > 0) {
          const activeRes = await db
            .from("addsactive")
            .select(
              "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
            )
            .in("id", candidateIds);

          if (activeRes.error) {
            recordBookmarkDbFailure(activeRes.error);
            return buildDegradedSummaryResponse(emailLower);
          }

          const nowMs = Date.now();
          const activeIdSet = new Set<string>();
          for (const a of activeRes.data || []) {
            const target = Number(a.impressions || 0);
            const count = Number(a.impression_count || 0);
            const plan = computeCampaignBroadeningPlan(a as any, nowMs);
            const expired =
              Boolean(a.completed_at) ||
              Boolean(a.is_paused) ||
              plan.isExpiredPlatformPost ||
              (target > 0 && count >= target);
            if (!expired) activeIdSet.add(String(a.id));
          }

          const bookmarkCreatedMap = new Map<string, number>();
          for (const r of rows) {
            const id = String(r.ad_id);
            if (activeIdSet.has(id)) {
              bookmarkedAdIds.push(id);
              bookmarkCreatedMap.set(id, new Date(r.created_at || 0).getTime());
            }
          }

          const dbLastViewedMs = userRes.data?.bookmarks_last_viewed_at
            ? new Date(userRes.data.bookmarks_last_viewed_at).getTime()
            : 0;
          const bufLastViewedMs = bufferedLastViewed ? new Date(bufferedLastViewed).getTime() : 0;
          const lastViewedMs = Math.max(
            Number.isFinite(dbLastViewedMs) ? dbLastViewedMs : 0,
            Number.isFinite(bufLastViewedMs) ? bufLastViewedMs : 0
          );

          if (bookmarkedAdIds.length > 0) {
            const MSG_PAGE_SIZE = 500;
            const MAX_MSG_PAGES = 20;
            const lastViewedIso = lastViewedMs > 0 ? new Date(lastViewedMs).toISOString() : null;
            let offset = 0;

            for (let page = 0; page < MAX_MSG_PAGES; page++) {
              let msgQuery: any = db
                .from("ad_bookmark_messages")
                .select("ad_id, created_at")
                .in("ad_id", bookmarkedAdIds);
              if (lastViewedIso && typeof msgQuery.gt === "function") {
                msgQuery = msgQuery.gt("created_at", lastViewedIso);
              }
              msgQuery = msgQuery.order("created_at", { ascending: false });
              if (typeof msgQuery.order === "function") {
                msgQuery = msgQuery.order("id", { ascending: false });
              }
              const canRange = typeof msgQuery.range === "function";
              const msgRes = canRange
                ? await msgQuery.range(offset, offset + MSG_PAGE_SIZE - 1)
                : await msgQuery.limit(MSG_PAGE_SIZE);

              if (msgRes?.error) {
                recordBookmarkDbFailure(msgRes.error);
                return buildDegradedSummaryResponse(emailLower);
              }

              const batch = Array.isArray(msgRes?.data) ? msgRes.data : [];
              let oldestInBatchMs = Infinity;
              for (const m of batch) {
                const adId = String(m.ad_id || "");
                if (!activeIdSet.has(adId)) continue;
                const msgMs = new Date(m.created_at || 0).getTime();
                if (Number.isFinite(msgMs) && msgMs < oldestInBatchMs) {
                  oldestInBatchMs = msgMs;
                }
                const bmMs = bookmarkCreatedMap.get(adId) || 0;
                if (msgMs > Math.max(bmMs, lastViewedMs)) {
                  unreadCount += 1;
                }
              }

              if (!canRange || batch.length < MSG_PAGE_SIZE) break;
              if (lastViewedMs > 0 && oldestInBatchMs <= lastViewedMs) break;
              offset += batch.length;
            }
          }
          totalBookmarks = bookmarkedAdIds.length;
        }
        recordBookmarkDbSuccess();
      } else {
        recordBookmarkDbFailure(rpcErr);
        return buildDegradedSummaryResponse(emailLower);
      }

      const etag = computeSummaryEtag({ unreadCount, totalBookmarks, bookmarkedAdIds });
      const summary: BookmarkSummary = {
        unreadCount,
        totalBookmarks,
        bookmarkedAdIds,
        etag,
        cacheState: "MISS",
      };
      await writeSummaryCaches(emailLower, summary);
      return summary;
    } catch (err) {
      recordBookmarkDbFailure(err);
      return buildDegradedSummaryResponse(emailLower);
    } finally {
      releaseSlot?.();
    }
  });
}

export async function toggleBookmarkForUser(
  email: string,
  adId: string,
  action: "toggle" | "add" | "remove" = "toggle"
): Promise<{
  success: boolean;
  bookmarked?: boolean;
  bookmarkCount?: number;
  bookmarkedAdIds?: string[];
  code?: string;
  error?: string;
  status?: number;
}> {
  const emailLower = normalizeEmail(email);
  const cleanAdId = String(adId || "").trim();
  if (!emailLower || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid ad identifier.", status: 400 };
  }

  if (action !== "remove") {
    const restriction = await getBookmarkRestrictionStatus(emailLower);
    if (restriction.restricted) {
      let isExistingBookmark = false;
      if (action === "toggle") {
        try {
          const existingRes = await supabaseReadOnly
            .from("ad_bookmarks")
            .select("id")
            .eq("user_email", emailLower)
            .eq("ad_id", cleanAdId)
            .maybeSingle();
          isExistingBookmark = Boolean(existingRes?.data?.id);
        } catch {
          isExistingBookmark = false;
        }
      }

      if (!isExistingBookmark) {
        return {
          success: false,
          code: "BOOKMARK_RESTRICTED",
          error:
            restriction.message ||
            (restriction.permanent
              ? "Your bookmark privileges have been permanently restricted."
              : "Your bookmark privileges are temporarily restricted."),
          status: 403,
        };
      }
    }
  }

  if (isBookmarkDbCircuitOpen()) {
    return {
      success: false,
      code: "SERVICE_UNAVAILABLE",
      error: "Bookmark service is temporarily busy. Please retry shortly.",
      status: 503,
    };
  }

  const redisReady = isRedisReady();
  let releaseSlot: (() => void) | null = null;
  if (!redisReady) {
    releaseSlot = tryAcquireBookmarkDbSlot("write");
    if (!releaseSlot) {
      return {
        success: false,
        code: "RATE_SHED",
        error: "Bookmark service is temporarily busy. Please retry shortly.",
        status: 503,
      };
    }
  }

  try {
    let rpcResult: any = null;
    let rpcError: any = null;
    let usedFourArgRpc = true;

    try {
      const res = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
        p_user_email: emailLower,
        p_ad_id: cleanAdId,
        p_action: action,
        p_skip_ad_counter: redisReady,
      });
      rpcResult = res?.data;
      rpcError = res?.error;
    } catch (err) {
      rpcError = err;
    }

    if (rpcError && isMissingRpcError(rpcError)) {
      // Fallback to legacy 3-arg signature if 4-arg migration isn't deployed yet
      usedFourArgRpc = false;
      try {
        const res3 = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
          p_user_email: emailLower,
          p_ad_id: cleanAdId,
          p_action: action,
        });
        rpcResult = res3?.data;
        rpcError = res3?.error;
      } catch (err3) {
        rpcError = err3;
      }
    }

    if (!rpcError && rpcResult && typeof rpcResult === "object") {
      if ((rpcResult as any).success === false) {
        recordBookmarkDbSuccess();
        const code = String((rpcResult as any).code || "BOOKMARK_FAILED");
        return {
          success: false,
          code,
          error: String((rpcResult as any).error || "Unable to update bookmark."),
          status:
            code === "AD_EXPIRED"
              ? 410
              : code === "BOOKMARK_DISABLED" || code === "BOOKMARK_RESTRICTED"
                ? 403
                : 400,
        };
      }
      recordBookmarkDbSuccess();
      const isBookmarked = Boolean((rpcResult as any).bookmarked);
      const changed =
        (rpcResult as any).changed !== undefined ? Boolean((rpcResult as any).changed) : true;
      const counterSkipped =
        usedFourArgRpc &&
        redisReady &&
        (rpcResult as any).counterSkipped !== false;
      if (counterSkipped && changed) {
        await bufferAdBookmarkCountDelta(cleanAdId, isBookmarked ? 1 : -1).catch(() => false);
      }
      const nextIds = await updateCachedSummaryAfterToggle(emailLower, cleanAdId, isBookmarked);
      return {
        success: true,
        bookmarked: isBookmarked,
        bookmarkCount: Number((rpcResult as any).bookmarkCount || 0),
        bookmarkedAdIds: nextIds,
      };
    }

    if (rpcError && !isMissingRpcError(rpcError)) {
      recordBookmarkDbFailure(rpcError);
      return {
        success: false,
        code: "DB_ERROR",
        error: (rpcError as any)?.message || "Unable to update bookmark.",
        status: 500,
      };
    }

    // Fallback direct table toggle when RPC is unavailable/unapplied
    const { data: existing, error: existingErr } = await supabaseAdmin
      .from("ad_bookmarks")
      .select("id")
      .eq("user_email", emailLower)
      .eq("ad_id", cleanAdId)
      .maybeSingle();

    if (existingErr) {
      recordBookmarkDbFailure(existingErr);
      return {
        success: false,
        code: "DB_ERROR",
        error: existingErr.message || "Unable to verify bookmark state.",
        status: 500,
      };
    }

    let bookmarked = false;
    if (action === "remove" || (action === "toggle" && existing)) {
      if (existing) {
        const { error: delErr } = await supabaseAdmin
          .from("ad_bookmarks")
          .delete()
          .eq("user_email", emailLower)
          .eq("ad_id", cleanAdId);
        if (delErr) {
          recordBookmarkDbFailure(delErr);
          return {
            success: false,
            code: "DB_ERROR",
            error: delErr.message || "Unable to remove bookmark.",
            status: 500,
          };
        }
      }
      bookmarked = false;
    } else {
      const primaryActiveRes = await supabaseAdmin
        .from("addsactive")
        .select(
          "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, allow_bookmark"
        )
        .eq("id", cleanAdId)
        .maybeSingle();
      let activeAd: Record<string, any> | null = primaryActiveRes.data as Record<string, any> | null;
      if (primaryActiveRes.error) {
        const fb = await supabaseAdmin
          .from("addsactive")
          .select(
            "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
          )
          .eq("id", cleanAdId)
          .maybeSingle();
        activeAd = fb.data as Record<string, any> | null;
      }
      if (activeAd && (activeAd as any).allow_bookmark === false) {
        recordBookmarkDbSuccess();
        return {
          success: false,
          code: "BOOKMARK_DISABLED",
          error: "Bookmarks are disabled for this campaign.",
          status: 403,
        };
      }
      const target = Number(activeAd?.impressions || 0);
      const count = Number(activeAd?.impression_count || 0);
      const plan = activeAd ? computeCampaignBroadeningPlan(activeAd as any, Date.now()) : null;
      if (
        !activeAd ||
        activeAd.completed_at ||
        activeAd.is_paused ||
        plan?.isExpiredPlatformPost ||
        (target > 0 && count >= target)
      ) {
        recordBookmarkDbSuccess();
        return {
          success: false,
          code: "AD_EXPIRED",
          error: "This ad is no longer active and cannot be bookmarked.",
          status: 410,
        };
      }
      const { error: upsertErr } = await supabaseAdmin
        .from("ad_bookmarks")
        .upsert([{ user_email: emailLower, ad_id: cleanAdId }], { onConflict: "user_email,ad_id" });
      if (upsertErr) {
        recordBookmarkDbFailure(upsertErr);
        return {
          success: false,
          code: "DB_ERROR",
          error: upsertErr.message || "Unable to save bookmark.",
          status: 500,
        };
      }
      bookmarked = true;
    }

    const { count } = await supabaseAdmin
      .from("ad_bookmarks")
      .select("id", { count: "exact", head: true })
      .eq("ad_id", cleanAdId);
    const nextCount = Number(count || 0);
    await supabaseAdmin.from("addsactive").update({ bookmark_count: nextCount }).eq("id", cleanAdId);

    recordBookmarkDbSuccess();
    const nextIds = await updateCachedSummaryAfterToggle(emailLower, cleanAdId, bookmarked);
    return {
      success: true,
      bookmarked,
      bookmarkCount: nextCount,
      bookmarkedAdIds: nextIds,
    };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return {
      success: false,
      code: "DB_ERROR",
      error: (err as any)?.message || "Unable to update bookmark.",
      status: 500,
    };
  } finally {
    releaseSlot?.();
  }
}
