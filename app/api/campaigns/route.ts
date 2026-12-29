import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getCachedUserCampaigns, setCachedUserCampaigns } from "@/lib/utils/cache";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { cleanupExpiredApprovedCampaigns } from "@/lib/services/cleanupService";
import { triggerSelfHealingJobsIfDue } from "@/lib/services/cronOrchestrator";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
  getPendingImpressionDeltas,
  getPendingMutualImpressionDeltas,
  getPendingClickDeltas,
  CanonicalClickType,
} from "@/lib/impressionBuffer";
import {
  overlayCampaignBookmarkCounts,
  resolveBaseBookmarkCounts,
} from "@/lib/bookmarks/bookmarkService";
import { getPendingBookmarkCountDeltas } from "@/lib/bookmarks/bookmarkBuffers";
import {
  applyPitchShardDeltasToRows,
  getPendingPitchShardDeltas,
} from "@/lib/bookmarks/pitchService";
import {
  applyPinShardDeltasToRows,
  getPendingPinShardDeltas,
} from "@/lib/bookmarks/pinShardDeltas";
import {
  getPendingAdGeoDeltas,
  overlayPendingGeoMetrics,
} from "@/lib/ads/adGeoBuffer";
import { getPendingFraudInterceptedDeltas } from "@/lib/security/fraudTelemetry";
import { signBookmarkSendToken } from "@/lib/bookmarks/sendToken";
import {
  getBookmarkRestrictionStatus,
  type BookmarkRestrictionStatus,
} from "@/lib/bookmarks/bookmarkRestrictionGuard";
import {
  buildCampaignAnalyticsFromSnapshot,
  buildCampaignAnalyticsPayload,
  fetchCampaignAnalyticsSnapshot,
  type CampaignAnalyticsSnapshot,
} from "@/lib/ads/campaignAnalytics";
import { aggregateModerationReportsByAd } from "@/lib/ads/moderationConstants";
import {
  buildCampaignKeysetOrFilter,
  decodeCampaignsCursor,
  encodeCampaignsCursor,
  extractCampaignKeysetPoint,
  parseCampaignsLimit,
} from "@/lib/ads/campaignCursor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

interface CampaignBaseSnapshot {
  adsQueue: any[];
  adsActive: any[];
  highlightsQueue: any[];
  highlightsActive: any[];
  ratedAdIds: string[];
  reportsMap: Record<string, number>;
  escalatedReportsMap?: Record<string, boolean>;
  dismissalsMap: Record<string, number>;
  advertiserBlockCount: number;
  adIds: string[];
  adsNextCursor?: string | null;
  adsHasMore?: boolean;
  nextCursor?: string | null;
  hasMore?: boolean;
}

interface CampaignDerivedSnapshot {
  analytics: CampaignAnalyticsSnapshot;
  bookmarkCounts: Record<string, number>;
  bookmarkRestriction: BookmarkRestrictionStatus | null;
}

async function fetchPendingBookmarkMessagesSafe(
  adIds: string[]
): Promise<Map<string, { message: string; sentAt: string }>> {
  if (!Array.isArray(adIds) || adIds.length === 0) return new Map();
  try {
    const mod = (await import("@/lib/bookmarks/bookmarkBuffers")) as Record<string, any>;
    if (typeof mod.getPendingBookmarkMessagesByAdIds !== "function") {
      return new Map();
    }
    const res = await mod.getPendingBookmarkMessagesByAdIds(adIds, { skipLegacyMget: true });
    return res instanceof Map ? res : new Map();
  } catch {
    return new Map();
  }
}

function attachReminderCountsToRows<T extends Record<string, any>>(
  rows: T[],
  pendingMessages: Map<string, { message: string; sentAt: string }>
): T[] {
  return rows.map((ad) => {
    const id = ad?.id ? String(ad.id).trim() : "";
    if (!id) return ad;
    const baseCount = Math.max(0, Number(ad.reminder_sent_count ?? 0) || 0);
    const pending = pendingMessages.get(id);
    let pendingDelta = 0;
    if (pending?.sentAt) {
      const pendingMs = Date.parse(pending.sentAt);
      const lastFlushedMs = ad.last_bookmark_message_at
        ? Date.parse(String(ad.last_bookmark_message_at))
        : NaN;
      if (
        Number.isFinite(pendingMs) &&
        (!Number.isFinite(lastFlushedMs) || pendingMs > lastFlushedMs)
      ) {
        pendingDelta = 1;
      }
    }
    return {
      ...ad,
      reminder_sent_count: baseCount + pendingDelta,
    };
  });
}

function computeWeakEtag(payload: any): string {
  // Exclude per-second rotating HMAC bookmark_send_token expSec from ETag hash so repeated
  // polls return 304 Not Modified while metrics are unchanged. Rotate every 5 minutes (well
  // inside the 15-minute token TTL) whenever any active ad carries a send token.
  let hasSendToken = false;
  const normalizedPayload =
    payload && Array.isArray(payload.adsActive)
      ? {
          ...payload,
          adsActive: payload.adsActive.map((ad: any) => {
            if (!ad || !("bookmark_send_token" in ad)) return ad;
            hasSendToken = true;
            const { bookmark_send_token: _ignored, ...rest } = ad;
            return rest;
          }),
        }
      : payload;
  const hashInput = hasSendToken
    ? JSON.stringify({ p: normalizedPayload, t: Math.floor(Date.now() / 300_000) })
    : JSON.stringify(normalizedPayload);
  const hash = crypto.createHash("sha384").update(hashInput).digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

function normalizeAdminStatement(item: any): any {
  if (!item || typeof item !== "object") return item;
  const stmt = item.admin_statement;
  if (typeof stmt === "string") {
    const trimmed = stmt.trim();
    if (/^status:\s*pending_review$/i.test(trimmed) || trimmed === "pending_review" || trimmed === "STATUS:pending_review") {
      return { ...item, admin_statement: "Status: Pending review" };
    }
    if (trimmed.startsWith("STATUS:")) {
      const rest = trimmed.replace(/^STATUS:\s*/i, "").trim();
      return { ...item, admin_statement: rest === "pending_review" ? "Status: Pending review" : `Status: ${rest}` };
    }
  }
  return item;
}

function stripInternalFlags<T extends Record<string, any>>(items: T[]): T[] {
  return items.map((item) => {
    if (!item || typeof item !== "object" || !("_pendingMetricsOverlaid" in item)) return item;
    const { _pendingMetricsOverlaid: _ignored, ...clean } = item;
    return clean as T;
  });
}

function attachSendTokens(ads: any[], ownerEmail?: string) {
  if (!ownerEmail) return ads;
  return ads.map((ad: any) => {
    if (!ad || !ad.id) return ad;
    const bookmarkCount = Number(ad.bookmark_count || 0);
    const targetImps = Number(ad.impressions || 0);
    const deliveredImps = Number(ad.impression_count || 0);
    const isActive =
      !ad.completed_at &&
      !ad.is_paused &&
      (targetImps <= 0 || deliveredImps < targetImps);
    if (!isActive || bookmarkCount <= 0) return ad;
    const token = signBookmarkSendToken(String(ad.id), ownerEmail, bookmarkCount);
    return token ? { ...ad, bookmark_send_token: token } : ad;
  });
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalizeWeak = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalizeWeak(etag);
  return trimmed.split(",").some((candidate) => normalizeWeak(candidate) === target);
}

async function overlayFastPendingBuffers(base: CampaignBaseSnapshot) {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const geoAdIds = Array.from(
    new Set(
      (base.adsActive || [])
        .map((ad: any) => (ad?.id ? String(ad.id).trim() : ""))
        .filter(Boolean)
    )
  );
  const [
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
    pendingFraudDeltas,
    pendingBookmarkDeltas,
    pendingBookmarkMessages,
    pendingGeoDeltas,
    overlaidHighlightsQueue,
    overlaidHighlightsActive,
  ] = await Promise.all([
    base.adIds.length > 0
      ? getPendingImpressionDeltas(base.adIds, { includeL1: true }).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    base.adIds.length > 0
      ? getPendingMutualImpressionDeltas(base.adIds, { includeL1: true }).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    base.adIds.length > 0
      ? getPendingClickDeltas(base.adIds, { includeL1: true }).catch(
          () => ({} as Record<string, Partial<Record<CanonicalClickType, number>>>)
        )
      : Promise.resolve({} as Record<string, Partial<Record<CanonicalClickType, number>>>),
    base.adIds.length > 0
      ? getPendingFraudInterceptedDeltas(base.adIds).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    base.adIds.length > 0
      ? getPendingBookmarkCountDeltas(base.adIds).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    fetchPendingBookmarkMessagesSafe(geoAdIds),
    geoAdIds.length > 0
      ? getPendingAdGeoDeltas(geoAdIds).catch(() => ({}))
      : Promise.resolve({}),
    overlayPendingHighlightMetrics(base.highlightsQueue),
    overlayPendingHighlightMetrics(base.highlightsActive),
  ]);

  // Share the single Redis/L1 delta snapshot across queue, active, and analytics so
  // card counters and chart/KPI aggregates are strictly consistent within one response.
  const prefetchedDeltas = {
    pendingImps: pendingImpressionDeltas,
    pendingMutualImps: pendingMutualImpressionDeltas,
    pendingClicks: pendingClickDeltas,
    pendingFraud: pendingFraudDeltas,
  };
  const [overlaidAdsQueueRaw, overlaidAdsActiveRaw] = await Promise.all([
    overlayPendingCampaignMetrics(base.adsQueue, {
      includeFraud: true,
      includeL1: true,
      todayUtc,
      prefetchedDeltas,
    }),
    overlayPendingCampaignMetrics(base.adsActive, {
      includeFraud: true,
      includeL1: true,
      todayUtc,
      prefetchedDeltas,
    }),
  ]);
  const overlaidAdsQueue = overlayPendingGeoMetrics(overlaidAdsQueueRaw, pendingGeoDeltas);
  const overlaidAdsActive = overlayPendingGeoMetrics(overlaidAdsActiveRaw, pendingGeoDeltas);

  return {
    overlaidAdsQueue,
    overlaidAdsActive,
    overlaidHighlightsQueue,
    overlaidHighlightsActive,
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
    pendingBookmarkDeltas,
    pendingBookmarkMessages,
  };
}

/**
 * Fast cache-HIT overlay path: ZERO ClickHouse FINAL queries, ZERO Postgres ad_daily_stats/RPC
 * calls, ZERO ad_bookmarks COUNT(*) queries, and ZERO bookmark restriction DB lookups.
 * Overlays ONLY fast L1/Redis unflushed counter deltas on top of the cached V3 snapshot.
 */
async function applyFastLiveOverlaysFromSnapshot(
  base: CampaignBaseSnapshot,
  snapshot: CampaignDerivedSnapshot,
  ownerEmail?: string
) {
  const {
    overlaidAdsQueue,
    overlaidAdsActive,
    overlaidHighlightsQueue,
    overlaidHighlightsActive,
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
    pendingBookmarkDeltas,
    pendingBookmarkMessages,
  } = await overlayFastPendingBuffers(base);

  const { analyticsSeries, analyticsSummary, adAnalyticsMap } = buildCampaignAnalyticsFromSnapshot({
    snapshot: snapshot.analytics,
    adsQueue: overlaidAdsQueue,
    adsActive: overlaidAdsActive,
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
  });

  const [finalAdsQueue, finalAdsActive] = await Promise.all([
    overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsQueue), {
      skipDbFallback: true,
      baseCounts: snapshot.bookmarkCounts,
      prefetchedPendingDeltas: pendingBookmarkDeltas,
    }),
    overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsActive), {
      skipDbFallback: true,
      baseCounts: snapshot.bookmarkCounts,
      prefetchedPendingDeltas: pendingBookmarkDeltas,
    }),
  ]);

  const adsQueueWithReminders = attachReminderCountsToRows(
    finalAdsQueue,
    pendingBookmarkMessages
  );
  const adsActiveWithReminders = attachReminderCountsToRows(
    finalAdsActive,
    pendingBookmarkMessages
  );

  return {
    adsQueue: adsQueueWithReminders,
    adsActive: attachSendTokens(adsActiveWithReminders, ownerEmail),
    highlightsQueue: overlaidHighlightsQueue,
    highlightsActive: overlaidHighlightsActive,
    ratedAdIds: base.ratedAdIds,
    reportsMap: base.reportsMap,
    escalatedReportsMap: base.escalatedReportsMap || {},
    dismissalsMap: base.dismissalsMap,
    advertiserBlockCount: base.advertiserBlockCount,
    bookmarkRestriction: snapshot.bookmarkRestriction ?? null,
    analyticsSeries,
    analyticsSummary,
    adAnalyticsMap,
    adsNextCursor: base.adsNextCursor ?? null,
    adsHasMore: Boolean(base.adsHasMore),
    nextCursor: base.nextCursor ?? base.adsNextCursor ?? null,
    hasMore: Boolean(base.hasMore ?? base.adsHasMore),
  };
}

/**
 * Legacy V2 cache compatibility path (used only for pre-V3 cached entries during rolling deploys).
 */
async function applyLiveOverlaysAndAnalytics(base: CampaignBaseSnapshot, ownerEmail?: string) {
  const {
    overlaidAdsQueue,
    overlaidAdsActive,
    overlaidHighlightsQueue,
    overlaidHighlightsActive,
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
    pendingBookmarkMessages,
  } = await overlayFastPendingBuffers(base);

  const { analyticsSeries, analyticsSummary, adAnalyticsMap } = await buildCampaignAnalyticsPayload({
    supabase: supabaseReadOnly,
    adIds: base.adIds,
    adsQueue: overlaidAdsQueue,
    adsActive: overlaidAdsActive,
    pendingImpressionDeltas,
    pendingMutualImpressionDeltas,
    pendingClickDeltas,
  });

  const [finalAdsQueue, finalAdsActive, bookmarkRestriction] = await Promise.all([
    overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsQueue)),
    overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsActive)),
    ownerEmail ? getBookmarkRestrictionStatus(ownerEmail).catch(() => null) : Promise.resolve(null),
  ]);

  const adsQueueWithReminders = attachReminderCountsToRows(
    finalAdsQueue,
    pendingBookmarkMessages
  );
  const adsActiveWithReminders = attachReminderCountsToRows(
    finalAdsActive,
    pendingBookmarkMessages
  );

  return {
    adsQueue: adsQueueWithReminders,
    adsActive: attachSendTokens(adsActiveWithReminders, ownerEmail),
    highlightsQueue: overlaidHighlightsQueue,
    highlightsActive: overlaidHighlightsActive,
    ratedAdIds: base.ratedAdIds,
    reportsMap: base.reportsMap,
    escalatedReportsMap: base.escalatedReportsMap || {},
    dismissalsMap: base.dismissalsMap,
    advertiserBlockCount: base.advertiserBlockCount,
    bookmarkRestriction,
    analyticsSeries,
    analyticsSummary,
    adAnalyticsMap,
    adsNextCursor: base.adsNextCursor ?? null,
    adsHasMore: Boolean(base.adsHasMore),
    nextCursor: base.nextCursor ?? base.adsNextCursor ?? null,
    hasMore: Boolean(base.hasMore ?? base.adsHasMore),
  };
}

export async function GET(req: NextRequest) {
  // Generous pre-auth IP DDoS shield (CGNAT-safe; per-user limit enforces 60/min below)
  const ipGuard = await checkRateLimit(req, {
    limit: 3000,
    windowSeconds: 60,
    identifierPrefix: "campaigns_ip_guard",
  });
  if (!ipGuard.allowed && ipGuard.response) {
    return ipGuard.response;
  }

  try {
    const url = new URL(req.url);
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });

    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = (email || "").toLowerCase().trim();
    if (!emailLower) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // User-keyed rate limit (CGNAT-safe): max 60 requests/minute per authenticated user
    const rateLimit = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "campaigns",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const forceRefresh = url.searchParams.get("refresh") === "true";
    const ifNoneMatch = req.headers.get("if-none-match");
    const rawCursor = url.searchParams.get("cursor");
    const cursorDecoded = decodeCampaignsCursor(rawCursor);
    if (!cursorDecoded.ok) {
      return NextResponse.json({ error: cursorDecoded.error }, { status: 400 });
    }
    const pageCursor = cursorDecoded.cursor;
    const isSubsequentPage = Boolean(pageCursor);
    const { limit: pageSize, isDefaultLimit } = parseCampaignsLimit(url.searchParams.get("limit"));
    const fetchLimit = pageSize + 1;
    const canUseCache = !forceRefresh && !isSubsequentPage && isDefaultLimit;

    // 1. Check Redis Cache (page-1 default limit only), ALWAYS re-overlaying ONLY fast L1/Redis unflushed counter deltas on V3 HIT
    // (ZERO ClickHouse FINAL, ZERO Postgres ad_daily_stats/RPC, ZERO ad_bookmarks COUNT(*), ZERO restriction DB calls).
    if (canUseCache) {
      const cachedData: any = await getCachedUserCampaigns(emailLower);
      if (cachedData) {
        const livePayload =
          cachedData.__rawCampaignCacheV3 && cachedData.base && cachedData.snapshot
            ? await applyFastLiveOverlaysFromSnapshot(
                cachedData.base,
                cachedData.snapshot,
                emailLower
              )
            : cachedData.__rawCampaignCacheV2 && cachedData.base
            ? await applyLiveOverlaysAndAnalytics(cachedData.base, emailLower)
            : cachedData;
        const etag = computeWeakEtag(livePayload);
        if (etagMatches(ifNoneMatch, etag)) {
          return new NextResponse(null, {
            status: 304,
            headers: { ...NO_STORE_HEADERS, ETag: etag, "X-Cache": "HIT" },
          });
        }
        return NextResponse.json(livePayload, {
          headers: {
            ...NO_STORE_HEADERS,
            ETag: etag,
            "X-Cache": "HIT",
          },
        });
      }
    }

    // Self-healing JIT background cleanup only runs on cache miss or forceRefresh (page 1)
    if (forceRefresh && !isSubsequentPage) {
      cleanupExpiredApprovedCampaigns().catch(() => {});
      triggerSelfHealingJobsIfDue().catch(() => {});
    }

    // 2. Query all queues in parallel on read replica database using B-tree indexed lookups
    // Only completed ads from the last 72 hours are relevant (older are omitted from UI)
    const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    const userId = await resolveUserIdByEmail(emailLower);

    const shouldFetchQueue = !isSubsequentPage || Boolean(pageCursor?.queue);
    const shouldFetchActive = !isSubsequentPage || Boolean(pageCursor?.active);

    const emptyRowsRes: PromiseLike<{ data: any[]; error: null }> = Promise.resolve({
      data: [] as any[],
      error: null,
    });

    let adsQueuePromise: PromiseLike<{ data: any[] | null; error: any }> = emptyRowsRes;
    if (shouldFetchQueue) {
      let adsQueueQuery = supabaseReadOnly
        .from("adds")
        .select("*")
        .eq("user_email", emailLower)
        .is("completed_at", null);
      if (pageCursor?.queue && typeof adsQueueQuery.or === "function") {
        adsQueueQuery = adsQueueQuery.or(buildCampaignKeysetOrFilter(pageCursor.queue));
      }
      adsQueuePromise = adsQueueQuery
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(fetchLimit);
    }

    let adsActivePromise: PromiseLike<{ data: any[] | null; error: any }> = emptyRowsRes;
    if (shouldFetchActive) {
      let adsActiveQuery = supabaseReadOnly
        .from("addsactive")
        .select("*");
      adsActiveQuery = userId
        ? adsActiveQuery.eq("user_id", userId)
        : adsActiveQuery.eq("user_email", emailLower);
      if (pageCursor?.active && typeof adsActiveQuery.or === "function") {
        adsActiveQuery = adsActiveQuery.or(buildCampaignKeysetOrFilter(pageCursor.active));
      }
      adsActivePromise = adsActiveQuery
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(fetchLimit);
    }

    let boostPaymentsQuery = supabaseReadOnly
      .from("payments")
      .select("amount, created_at, type, metadata");
    boostPaymentsQuery = userId
      ? boostPaymentsQuery.eq("user_id", userId)
      : boostPaymentsQuery.eq("user_email", emailLower);

    const [
      adsQueue,
      adsActiveReal,
      adsCompleted,
      highlightsQueue,
      highlightsActive,
      ratingsData,
      advBlockRes,
      boostPaymentsRes,
    ] = await Promise.all([
      adsQueuePromise,
      adsActivePromise,
      isSubsequentPage
        ? emptyRowsRes
        : supabaseReadOnly
            .from("completed_ads")
            .select("*")
            .eq("user_email", emailLower)
            .gte("completed_at", seventyTwoHoursAgo)
            .order("completed_at", { ascending: false })
            .limit(50),
      isSubsequentPage
        ? emptyRowsRes
        : supabaseReadOnly
            .from("news")
            .select("*")
            .eq("user_email", emailLower)
            .order("created_at", { ascending: false })
            .limit(100),
      isSubsequentPage
        ? emptyRowsRes
        : supabaseReadOnly
            .from("newsactive")
            .select("*")
            .eq("user_email", emailLower)
            .order("created_at", { ascending: false })
            .limit(100),
      isSubsequentPage
        ? emptyRowsRes
        : supabaseReadOnly
            .from("completed_ads_ratings")
            .select("ad_id")
            .eq("advertiser_email", emailLower)
            .limit(200),
      isSubsequentPage
        ? Promise.resolve({ count: 0, error: null })
        : supabaseReadOnly
            .from("blocked_advertisers")
            .select("id", { count: "exact", head: true })
            .eq("advertiser_email", emailLower),
      boostPaymentsQuery
        .eq("status", "success")
        .in("type", ["boost_campaign", "boost_highlight", "boost"])
        .order("created_at", { ascending: false })
        .limit(200),
    ]);

    const rawQueueRows = Array.isArray(adsQueue.data) ? adsQueue.data : [];
    const rawActiveRows = Array.isArray(adsActiveReal.data) ? adsActiveReal.data : [];
    const queueHasMore = shouldFetchQueue && rawQueueRows.length > pageSize;
    const activeHasMore = shouldFetchActive && rawActiveRows.length > pageSize;
    const pagedQueueRows = queueHasMore ? rawQueueRows.slice(0, pageSize) : rawQueueRows;
    const pagedActiveRows = activeHasMore ? rawActiveRows.slice(0, pageSize) : rawActiveRows;

    const nextQueuePoint = queueHasMore
      ? extractCampaignKeysetPoint(pagedQueueRows[pagedQueueRows.length - 1])
      : null;
    const nextActivePoint = activeHasMore
      ? extractCampaignKeysetPoint(pagedActiveRows[pagedActiveRows.length - 1])
      : null;
    const adsNextCursor = encodeCampaignsCursor({
      active: nextActivePoint,
      queue: nextQueuePoint,
    });
    const adsHasMore = Boolean(adsNextCursor);

    // Sum all valid positive boost payments per targetId (parity with Edge manageBoostAndList.ts)
    const boostMap: Record<string, { boosted_amount: number; boosted_at: string; is_boosted: boolean }> = {};
    if (boostPaymentsRes.data) {
      for (const p of boostPaymentsRes.data) {
        if (!p || typeof p !== "object") continue;
        let meta: Record<string, any> = {};
        if (typeof p.metadata === "object" && p.metadata !== null) {
          meta = p.metadata as Record<string, any>;
        } else if (typeof p.metadata === "string") {
          try {
            const parsedMeta = JSON.parse(p.metadata);
            if (parsedMeta && typeof parsedMeta === "object") meta = parsedMeta;
          } catch {}
        }
        const targetId = String(
          meta.ad_id || meta.adId || meta.highlight_id || meta.highlightId || ""
        ).trim();
        if (!targetId) continue;
        const rawAmt = p.amount;
        if (rawAmt === null || rawAmt === undefined || (typeof rawAmt === "string" && rawAmt.trim() === "")) {
          continue;
        }
        const payAmt = Number(rawAmt);
        if (!Number.isFinite(payAmt) || payAmt <= 0) continue;
        const prev = boostMap[targetId];
        const nextCreatedAt = p.created_at ? String(p.created_at) : "";
        let latestBoostedAt = prev?.boosted_at || nextCreatedAt;
        if (prev?.boosted_at && nextCreatedAt) {
          const prevMs = Date.parse(prev.boosted_at);
          const nextMs = Date.parse(nextCreatedAt);
          if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
            latestBoostedAt = nextMs >= prevMs ? nextCreatedAt : prev.boosted_at;
          }
        }
        boostMap[targetId] = {
          boosted_amount: Math.round(((prev?.boosted_amount || 0) + payAmt) * 100) / 100,
          boosted_at: latestBoostedAt,
          is_boosted: true,
        };
      }
    }

    // Deduplicate active + recently completed ads by ID (preferring addsactive row)
    const seenActiveIds = new Set<string>();
    const combinedActive: any[] = [];
    for (const ad of [...pagedActiveRows, ...(adsCompleted.data || [])]) {
      const id = ad?.id ? String(ad.id) : "";
      if (id) {
        if (seenActiveIds.has(id)) continue;
        seenActiveIds.add(id);
      }
      combinedActive.push(ad);
    }

    const adIds: string[] = Array.from(
      new Set(
        [
          ...pagedQueueRows.map((a: any) => a.id),
          ...combinedActive.map((a: any) => a.id),
        ].filter(Boolean)
      )
    );

    const reportsMap: Record<string, number> = {};
    const escalatedReportsMap: Record<string, boolean> = {};
    const dismissalsMap: Record<string, number> = {};
    const advertiserBlockCount = advBlockRes.count || 0;

    if (adIds.length > 0) {
      let usedModerationRpc = false;
      if (typeof supabaseReadOnly.rpc === "function") {
        try {
          const { data: modData, error: modErr } = await supabaseReadOnly.rpc(
            "get_campaign_moderation_counts",
            { p_ad_ids: adIds.slice(0, 500) }
          );
          if (!modErr && modData && typeof modData === "object") {
            const rawReports = (modData as any).reportsMap || {};
            const rawDismissals = (modData as any).dismissalsMap || {};
            const rawEscalated = (modData as any).escalatedReportsMap || {};
            for (const [k, v] of Object.entries(rawReports)) {
              const cnt = Math.max(0, Number(v || 0));
              if (k && cnt > 0) reportsMap[k] = cnt;
            }
            for (const [k, v] of Object.entries(rawDismissals)) {
              const cnt = Math.max(0, Number(v || 0));
              if (k && cnt > 0) dismissalsMap[k] = cnt;
            }
            for (const [k, v] of Object.entries(rawEscalated)) {
              if (k && v) escalatedReportsMap[k] = true;
            }
            usedModerationRpc = true;
          }
        } catch {}
      }

      if (!usedModerationRpc) {
        const [reportsRes, blockedAdsRes] = await Promise.all([
          supabaseReadOnly
            .from("ad_reports")
            .select("id, ad_id, status, reporter_email")
            .in("ad_id", adIds)
            .limit(5000),
          supabaseReadOnly.from("blocked_ads").select("ad_id").in("ad_id", adIds).limit(5000),
        ]);
        if (reportsRes.data) {
          const aggregated = aggregateModerationReportsByAd(reportsRes.data);
          Object.assign(reportsMap, aggregated.reportsMap);
          Object.assign(escalatedReportsMap, aggregated.escalatedReportsMap);
        }
        if (blockedAdsRes.data) {
          for (const b of blockedAdsRes.data) {
            if (b.ad_id) dismissalsMap[b.ad_id] = (dismissalsMap[b.ad_id] || 0) + 1;
          }
        }
      }
    }

    const ratedAdIds = (ratingsData.data || []).map((r: { ad_id: string }) => r.ad_id);

    const attachBaseBoostAndStatement = (item: any) => {
      if (!item) return item;
      const boostInfo = item.id ? boostMap[String(item.id)] : undefined;
      const rawStyle = String(item.post_style || "").trim().toLowerCase();
      const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
      const customBrandName =
        typeof item.custom_brand_name === "string" && item.custom_brand_name.trim()
          ? item.custom_brand_name.trim()
          : typeof item.custom_sponsor_name === "string" && item.custom_sponsor_name.trim()
          ? item.custom_sponsor_name.trim()
          : null;
      const customLogoUrl =
        typeof item.custom_logo_url === "string" && item.custom_logo_url.trim()
          ? item.custom_logo_url.trim()
          : typeof item.custom_sponsor_logo === "string" && item.custom_sponsor_logo.trim()
          ? item.custom_sponsor_logo.trim()
          : null;
      const existingBoosted = Math.max(0, Number(item.boosted_amount || 0) || 0);
      const mergedBoosted = item.is_admin_post
        ? 0
        : Math.max(existingBoosted, boostInfo?.boosted_amount || 0);
      const withBoost = {
        ...item,
        post_style: postStyle,
        custom_brand_name: customBrandName,
        custom_logo_url: customLogoUrl,
        ...(item.is_admin_post
          ? { is_boosted: false, boosted_amount: 0 }
          : boostInfo || existingBoosted > 0
          ? {
              is_boosted: Boolean(item.is_boosted || boostInfo || existingBoosted > 0),
              boosted_amount: Math.round(mergedBoosted * 100) / 100,
              boosted_at: item.boosted_at || boostInfo?.boosted_at,
            }
          : {}),
      };
      return normalizeAdminStatement(withBoost);
    };

    const baseSnapshot: CampaignBaseSnapshot = {
      adsQueue: pagedQueueRows.map(attachBaseBoostAndStatement),
      adsActive: combinedActive.map(attachBaseBoostAndStatement),
      highlightsQueue: (highlightsQueue.data || []).map(attachBaseBoostAndStatement),
      highlightsActive: (highlightsActive.data || []).map(attachBaseBoostAndStatement),
      ratedAdIds,
      reportsMap,
      escalatedReportsMap,
      dismissalsMap,
      advertiserBlockCount,
      adIds,
      adsNextCursor,
      adsHasMore,
      nextCursor: adsNextCursor,
      hasMore: adsHasMore,
    };

    const activePinCandidateIds = Array.from(
      new Set(baseSnapshot.adsActive.map((a: any) => String(a?.id || "")).filter(Boolean))
    );

    if (isSubsequentPage) {
      const [
        {
          overlaidAdsQueue,
          overlaidAdsActive,
          pendingBookmarkDeltas,
          pendingBookmarkMessages,
        },
        baseBookmarkCounts,
        pitchShardDeltas,
        pinShardDeltas,
      ] = await Promise.all([
        overlayFastPendingBuffers(baseSnapshot),
        resolveBaseBookmarkCounts([...baseSnapshot.adsActive, ...baseSnapshot.adsQueue]),
        baseSnapshot.adIds.length > 0
          ? getPendingPitchShardDeltas(baseSnapshot.adIds).catch(() => ({}))
          : Promise.resolve({}),
        activePinCandidateIds.length > 0
          ? getPendingPinShardDeltas(activePinCandidateIds).catch(() => ({}))
          : Promise.resolve({}),
      ]);
      const [finalAdsQueue, finalAdsActive] = await Promise.all([
        overlayCampaignBookmarkCounts(
          applyPinShardDeltasToRows(
            applyPitchShardDeltasToRows(stripInternalFlags(overlaidAdsQueue), pitchShardDeltas),
            pinShardDeltas
          ),
          {
            skipDbFallback: true,
            baseCounts: baseBookmarkCounts,
            prefetchedPendingDeltas: pendingBookmarkDeltas,
          }
        ),
        overlayCampaignBookmarkCounts(
          applyPinShardDeltasToRows(
            applyPitchShardDeltasToRows(stripInternalFlags(overlaidAdsActive), pitchShardDeltas),
            pinShardDeltas
          ),
          {
            skipDbFallback: true,
            baseCounts: baseBookmarkCounts,
            prefetchedPendingDeltas: pendingBookmarkDeltas,
          }
        ),
      ]);
      // Page 2+ omits summary KPIs & never touches page-1 Redis cache so full KPIs stay intact.
      const pagePayload = {
        adsQueue: attachReminderCountsToRows(finalAdsQueue, pendingBookmarkMessages),
        adsActive: attachSendTokens(
          attachReminderCountsToRows(finalAdsActive, pendingBookmarkMessages),
          emailLower
        ),
        reportsMap,
        escalatedReportsMap,
        dismissalsMap,
        adsNextCursor,
        adsHasMore,
        nextCursor: adsNextCursor,
        hasMore: adsHasMore,
      };
      const etag = computeWeakEtag(pagePayload);
      return NextResponse.json(pagePayload, {
        headers: {
          ...NO_STORE_HEADERS,
          ETag: etag,
          "X-Cache": "BYPASS",
        },
      });
    }

    const [analyticsSnapshot, bookmarkRestriction, baseBookmarkCounts, pitchShardDeltas, pinShardDeltas] = await Promise.all([
      fetchCampaignAnalyticsSnapshot({
        supabase: supabaseReadOnly,
        adIds: baseSnapshot.adIds,
      }),
      getBookmarkRestrictionStatus(emailLower).catch(() => null),
      resolveBaseBookmarkCounts([...baseSnapshot.adsActive, ...baseSnapshot.adsQueue]),
      baseSnapshot.adIds.length > 0
        ? getPendingPitchShardDeltas(baseSnapshot.adIds).catch(() => ({}))
        : Promise.resolve({}),
      activePinCandidateIds.length > 0
        ? getPendingPinShardDeltas(activePinCandidateIds).catch(() => ({}))
        : Promise.resolve({}),
    ]);

    const hasPitchDeltas = Object.keys(pitchShardDeltas).length > 0;
    const hasPinDeltas = Object.keys(pinShardDeltas).length > 0;
    const snapshotWithPitchDeltas: CampaignBaseSnapshot =
      hasPitchDeltas || hasPinDeltas
        ? {
            ...baseSnapshot,
            adsQueue: applyPinShardDeltasToRows(
              applyPitchShardDeltasToRows(baseSnapshot.adsQueue, pitchShardDeltas),
              pinShardDeltas
            ),
            adsActive: applyPinShardDeltasToRows(
              applyPitchShardDeltasToRows(baseSnapshot.adsActive, pitchShardDeltas),
              pinShardDeltas
            ),
          }
        : baseSnapshot;

    const cacheSnapshot: CampaignDerivedSnapshot = {
      analytics: analyticsSnapshot,
      bookmarkCounts: baseBookmarkCounts,
      bookmarkRestriction,
    };

    const result = await applyFastLiveOverlaysFromSnapshot(
      snapshotWithPitchDeltas,
      cacheSnapshot,
      emailLower
    );

    // 3. Cache the V3 DB snapshot (with point-in-time pin/pitch shard deltas baked in so cache HITs
    // make zero Postgres RPC calls) + analytics/bookmark/restriction snapshot in Redis (30s TTL)
    // only for default page-1 loads without primary query errors so transient failures or custom ?limit= slices
    // never poison the Redis cache.
    const hasPrimaryQueryError = Boolean(
      adsQueue.error || adsActiveReal.error || adsCompleted.error
    );
    if (isDefaultLimit && !hasPrimaryQueryError) {
      setCachedUserCampaigns(emailLower, {
        __rawCampaignCacheV3: true,
        base: snapshotWithPitchDeltas,
        snapshot: cacheSnapshot,
      }).catch(() => {});
    }

    const etag = computeWeakEtag(result);
    if (!forceRefresh && etagMatches(ifNoneMatch, etag)) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ...NO_STORE_HEADERS,
          ETag: etag,
          "X-Cache": isDefaultLimit ? "MISS" : "BYPASS",
        },
      });
    }

    return NextResponse.json(result, {
      headers: {
        ...NO_STORE_HEADERS,
        ETag: etag,
        "X-Cache": isDefaultLimit ? "MISS" : "BYPASS",
      },
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/campaigns:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
