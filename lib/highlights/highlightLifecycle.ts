/**
 * Shared Highlight expiry, bid-ranking, two-tier placement, retarget (+175%),
 * feed anti-spam spacing (<20% ceiling, max 2/brand/24h), and display helpers
 * used across `/api/highlights`, server SSR preloading, and Web/Mobile highlight feeds.
 */
import { convertUsdToNgn, getUserCurrency, NGN_PER_USD } from "../utils/currency";

export type HighlightType = "status" | "feed";

export const STATUS_HIGHLIGHT_DAILY_NGN = 1000;
export const STATUS_HIGHLIGHT_DAILY_USD = 3;
export const FEED_HIGHLIGHT_DAILY_NGN = 25000;
export const FEED_HIGHLIGHT_DAILY_USD = 75;

/**
 * +175% compounding per retarget tier => 2.75x multiplier per step:
 *  - 1 retarget/day:  ₦25,000   ($75.00 USD)
 *  - 2 retargets/day: ₦68,750   ($206.25 USD)
 *  - 3 retargets/day: ₦189,062.50 ($567.19 USD)
 */
export const FEED_RETARGET_ESCALATION_MULTIPLIER = 2.75;
export const MAX_FEED_HIGHLIGHT_DAILY_RETARGETS = 3;
export const MAX_BRAND_FEED_HIGHLIGHT_APPEARANCES_24H = 2;
export const MIN_EARNABLE_ADS_BETWEEN_HIGHLIGHTS = 5;

export interface HighlightLike {
  id?: string;
  title?: string | null;
  content?: string | null;
  image_url?: string | null;
  interest?: string | string[] | null;
  highlight_type?: HighlightType | string | null;
  daily_retarget_cap?: number | null;
  broadening_stage?: number | null;
  created_at?: string | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  expires_at?: string | null;
  campaign_days?: number | null;
  is_paused?: boolean | null;
  is_bidded?: boolean | null;
  is_boosted?: boolean | null;
  is_highest_bidder?: boolean | null;
  bid_price?: number | string | null;
  admin_statement?: string | null;
  user_render_count?: number | null;
  user_email?: string | null;
  custom_sponsor_name?: string | null;
  custom_sponsor_handle?: string | null;
  custom_brand_name?: string | null;
  [key: string]: unknown;
}

export function normalizeHighlightType(raw?: unknown): HighlightType {
  return String(raw || "").trim().toLowerCase() === "feed" ? "feed" : "status";
}

export type HighlightSurfaceFilter = "feed" | "status" | "all";

export function normalizeHighlightSurfaceFilter(raw?: unknown): HighlightSurfaceFilter {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "feed") return "feed";
  if (s === "sidebar" || s === "status" || s === "news") return "status";
  return "all";
}

export function normalizeHighlightCountryKey(country?: string | null): string {
  const raw = String(country || "").trim().toLowerCase();
  if (!raw || raw === "all" || raw === "global" || raw === "placeholder" || raw === "__global__") {
    return "__global__";
  }
  return raw.replace(/:/g, "_").replace(/\s+/g, " ");
}

export function normalizeHighlightGeoKey(raw?: string | null): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/\b(state|province|region|county|district|lga)\b/g, "")
    .replace(/[\u0000-\u001f\u007f:]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return cleaned || "all";
}

function hashKeySegmentShort(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
  }
  return `h_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export const HIGHLIGHTS_POOL_VERSION_KEY = "highlights:v4:ver";
export const HIGHLIGHTS_POOL_SHARD_PREFIX = "highlights:active_pool:v4";
export const HIGHLIGHTS_RESULT_CACHE_PREFIX = "highlights:v4";

export function getHighlightPoolShardKey(
  version: string,
  countryKey: string,
  typeKey: HighlightType
): string {
  const safeVer = String(version || "0").trim().replace(/:/g, "_") || "0";
  const safeCountry = normalizeHighlightCountryKey(countryKey).slice(0, 64);
  const safeType: HighlightType = typeKey === "feed" ? "feed" : "status";
  return `${HIGHLIGHTS_POOL_SHARD_PREFIX}:${safeVer}:${safeCountry}:${safeType}`;
}

export function getHighlightResultCacheKey(
  version: string,
  country: string | null | undefined,
  state: string | null | undefined,
  city: string | null | undefined,
  interests: string[],
  surfaceType: HighlightSurfaceFilter = "all"
): string {
  const safeVer = String(version || "0").trim().replace(/:/g, "_") || "0";
  const normCountry = normalizeHighlightGeoKey(country);
  const normState = normalizeHighlightGeoKey(state);
  const normCity = normalizeHighlightGeoKey(city);
  const normSurface: HighlightSurfaceFilter =
    surfaceType === "feed" || surfaceType === "status" ? surfaceType : "all";
  const dedupedInterests = Array.from(
    new Set(
      (interests || [])
        .map((s) =>
          String(s || "")
            .toLowerCase()
            .replace(/[\u0000-\u001f\u007f:,]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 40)
        )
        .filter(Boolean)
    )
  )
    .sort()
    .slice(0, 20);
  const joined = dedupedInterests.join(",");
  const interestSegment = joined.length > 128 ? hashKeySegmentShort(joined) : joined;
  return `${HIGHLIGHTS_RESULT_CACHE_PREFIX}:${safeVer}:${normCountry}:${normState}:${normCity}:${normSurface}:${interestSegment}`;
}

export function clampDailyRetargetCap(raw?: unknown): 1 | 2 | 3 {
  const num = Math.floor(Number(raw || 1));
  if (num >= 3) return 3;
  if (num === 2) return 2;
  return 1;
}

export function getHighlightDailyFloorRateLocal(
  highlightType: HighlightType,
  country?: string | null
): number {
  const isUsd = getUserCurrency(country) === "USD";
  if (highlightType === "feed") {
    return isUsd ? FEED_HIGHLIGHT_DAILY_USD : FEED_HIGHLIGHT_DAILY_NGN;
  }
  return isUsd ? STATUS_HIGHLIGHT_DAILY_USD : STATUS_HIGHLIGHT_DAILY_NGN;
}

export function getHighlightDailyFloorRateNgn(
  highlightType: HighlightType,
  country?: string | null
): number {
  const isUsd = getUserCurrency(country) === "USD";
  const local = getHighlightDailyFloorRateLocal(highlightType, country);
  return isUsd ? convertUsdToNgn(local) : local;
}

export function computeFeedRetargetDailyCost(
  retargetCount: 1 | 2 | 3,
  baseDailyFee: number
): number {
  const safeTier = clampDailyRetargetCap(retargetCount);
  let fee = baseDailyFee;
  for (let i = 1; i < safeTier; i++) {
    fee = Number((fee * FEED_RETARGET_ESCALATION_MULTIPLIER).toFixed(2));
  }
  return fee;
}

export function computeFeedRetargetScheduleLocal(
  highlightType: HighlightType,
  country?: string | null
): Array<{ tier: 1 | 2 | 3; costLocal: number; costNgn: number }> {
  const isUsd = getUserCurrency(country) === "USD";
  const baseLocal = getHighlightDailyFloorRateLocal(highlightType, country);
  const baseNgn = isUsd ? convertUsdToNgn(baseLocal) : baseLocal;
  return ([1, 2, 3] as const).map((tier) => ({
    tier,
    costLocal: computeFeedRetargetDailyCost(tier, baseLocal),
    costNgn: computeFeedRetargetDailyCost(tier, baseNgn),
  }));
}

/**
 * Strictly keeps unearnable feed highlights H below 20% of total feed content (A + H):
 *   H / (A + H) < 0.20  =>  4H < A  =>  H <= floor((A - 1) / 4) when A >= 5, else 0.
 */
export function computeMaxFeedHighlightsIn24h(earnableAdsSeen24h: number): number {
  const A = Math.max(0, Math.floor(Number(earnableAdsSeen24h || 0)));
  if (A < MIN_EARNABLE_ADS_BETWEEN_HIGHLIGHTS) return 0;
  return Math.floor((A - 1) / 4);
}

export function resolveHighlightBrandKey(item: Record<string, any>): string {
  const explicitBrand = String(
    item?.custom_sponsor_handle || item?.custom_brand_name || item?.custom_sponsor_name || ""
  )
    .trim()
    .toLowerCase();
  if (explicitBrand) return `brand:${explicitBrand}`;
  const pubKey = String(item?.publisher_key || "").trim().toLowerCase();
  if (pubKey) return `pub:${pubKey}`;
  const email = String(item?.user_email || "").trim().toLowerCase();
  if (email) return `user:${email}`;
  return `hl:${String(item?.id || "unknown")}`;
}

export function interleaveSafeFeedHighlights<
  TAd = any,
  THl extends Record<string, any> = Record<string, any>
>(
  ads: TAd[],
  highlights: THl[],
  options?: {
    adsSeenIn24h?: number;
    highlightsSeenIn24h?: number;
    brandSeenCounts24h?: Record<string, number>;
    highlightExposureHistory?: Array<{ id: string; brandKey?: string; ts: number }>;
    nowMs?: number;
  }
): Array<TAd | THl> {
  if (!Array.isArray(ads) || ads.length === 0) return [];
  const adsLen = ads.length;

  // Strictly block `status` highlights from entering the scrollable feed
  const feedEligible = (Array.isArray(highlights) ? highlights : []).filter(
    (h) => normalizeHighlightType(h?.highlight_type) === "feed"
  );
  if (feedEligible.length === 0) return [...ads];

  const totalEarnablePool24h = Math.max(
    adsLen,
    Math.floor(Number(options?.adsSeenIn24h || 0)) + adsLen
  );
  const alreadyShown24h = Math.max(0, Math.floor(Number(options?.highlightsSeenIn24h || 0)));
  const maxAllowed24h = computeMaxFeedHighlightsIn24h(totalEarnablePool24h);
  const batchCap = computeMaxFeedHighlightsIn24h(adsLen);
  const remainingHighlightBudget = Math.max(0, Math.min(batchCap, maxAllowed24h - alreadyShown24h));

  if (remainingHighlightBudget <= 0) {
    return [...ads];
  }

  const brandTracker: Record<string, number> = { ...(options?.brandSeenCounts24h || {}) };
  const exposureHistory = Array.isArray(options?.highlightExposureHistory)
    ? options.highlightExposureHistory
    : [];
  const evalNowMs = Number.isFinite(options?.nowMs) ? Number(options?.nowMs) : Date.now();
  const seenCountsById = new Map<string, number>();
  const lastSeenTsById = new Map<string, number>();
  for (const entry of exposureHistory) {
    const id = String(entry?.id || "").trim();
    const ts = Number(entry?.ts || 0);
    if (!id || !Number.isFinite(ts) || evalNowMs - ts > 24 * 60 * 60 * 1000) continue;
    seenCountsById.set(id, (seenCountsById.get(id) || 0) + 1);
    const prev = lastSeenTsById.get(id) || 0;
    if (ts > prev) lastSeenTsById.set(id, ts);
  }
  const hasBidMetadata = feedEligible.some(
    (h) => h?.bid_price !== undefined || h?.is_bidded !== undefined
  );
  const sortedQueue = hasBidMetadata
    ? [...feedEligible].sort(sortHighlightsByBidAndRecency)
    : [...feedEligible];

  const pickNextHighlight = (): THl | null => {
    for (let idx = 0; idx < sortedQueue.length; idx++) {
      const cand = sortedQueue[idx];
      const candId = String(cand?.id || "").trim();
      const timesSeen = candId ? seenCountsById.get(candId) || 0 : 0;
      const retargetCap = clampDailyRetargetCap(cand?.daily_retarget_cap);
      if (timesSeen > 0) {
        if (retargetCap <= 1 || timesSeen >= retargetCap) {
          continue;
        }
        const lastSeenTs = candId ? lastSeenTsById.get(candId) || 0 : 0;
        const retargetCooldownMs = Math.floor((24 * 60 * 60 * 1000) / retargetCap);
        if (lastSeenTs > 0 && evalNowMs - lastSeenTs < retargetCooldownMs) {
          continue;
        }
      }
      const brandKey = resolveHighlightBrandKey(cand);
      const count = brandTracker[brandKey] || 0;
      const effectiveBrandCap = Math.max(MAX_BRAND_FEED_HIGHLIGHT_APPEARANCES_24H, retargetCap);
      if (count < effectiveBrandCap) {
        brandTracker[brandKey] = count + 1;
        sortedQueue.splice(idx, 1);
        return cand;
      }
    }
    return null;
  };

  const result: Array<TAd | THl> = [];
  let insertedCount = 0;
  let earnableSinceLastHighlight = 0;

  for (let i = 0; i < ads.length; i++) {
    result.push(ads[i]);
    earnableSinceLastHighlight += 1;

    if (
      insertedCount < remainingHighlightBudget &&
      earnableSinceLastHighlight >= MIN_EARNABLE_ADS_BETWEEN_HIGHLIGHTS &&
      sortedQueue.length > 0
    ) {
      const nextHl = pickNextHighlight();
      if (nextHl) {
        result.push({
          ...nextHl,
          isHighlightAd: true,
          feedType: "highlight",
        });
        insertedCount += 1;
        earnableSinceLastHighlight = 0;
      }
    }
  }

  return result;
}

export function formatHighlightCostSummaryLocal(amountNgn: number, country?: string | null): number {
  const isUsd = getUserCurrency(country) === "USD";
  return isUsd ? Number((amountNgn / NGN_PER_USD).toFixed(2)) : Math.round(amountNgn * 100) / 100;
}

export function isHighlightCurrentlyActive(
  hl: HighlightLike | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!hl || hl.is_paused) return false;

  const stmt = typeof hl.admin_statement === "string" ? hl.admin_statement.trim().toUpperCase() : "";
  if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:")) return false;

  const createdMs = hl.created_at ? new Date(hl.created_at).getTime() : NaN;
  const scheduledMs = hl.scheduled_start_at ? new Date(hl.scheduled_start_at).getTime() : NaN;
  if (!Number.isNaN(scheduledMs) && scheduledMs > nowMs) {
    return false;
  }

  const startMs =
    !Number.isNaN(scheduledMs) && scheduledMs > 0
      ? !Number.isNaN(createdMs)
        ? Math.max(createdMs, scheduledMs)
        : scheduledMs
      : createdMs;

  const explicitEndRaw = hl.expires_at || hl.scheduled_end_at;
  const explicitEndMs = explicitEndRaw ? new Date(explicitEndRaw).getTime() : NaN;

  if (!Number.isNaN(explicitEndMs)) {
    if (Number.isNaN(startMs) || explicitEndMs > startMs) {
      return nowMs <= explicitEndMs;
    }
  }

  if (!Number.isNaN(startMs)) {
    const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
    const endMs = startMs + days * 24 * 60 * 60 * 1000;
    return nowMs <= endMs;
  }

  return true;
}

export function sortHighlightsByBidAndRecency(a: HighlightLike, b: HighlightLike): number {
  const aBid = Number(a?.bid_price || 0);
  const bBid = Number(b?.bid_price || 0);
  const aIsBidded = Boolean(a?.is_bidded || aBid > 0);
  const bIsBidded = Boolean(b?.is_bidded || bBid > 0);

  if (aIsBidded && !bIsBidded) return -1;
  if (!aIsBidded && bIsBidded) return 1;

  if (aIsBidded && bIsBidded) {
    if (a?.is_highest_bidder && !b?.is_highest_bidder) return -1;
    if (!a?.is_highest_bidder && b?.is_highest_bidder) return 1;
    if (bBid !== aBid) return bBid - aBid;
  }

  const aCreated = a?.created_at ? new Date(a.created_at).getTime() : 0;
  const bCreated = b?.created_at ? new Date(b.created_at).getTime() : 0;
  return (Number.isNaN(bCreated) ? 0 : bCreated) - (Number.isNaN(aCreated) ? 0 : aCreated);
}

export function formatHighlightInterests(rawInterest: unknown): string {
  if (!rawInterest) return "General";
  if (Array.isArray(rawInterest)) {
    const cleaned = rawInterest.map((v) => String(v || "").trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned.join(", ") : "General";
  }
  const str = String(rawInterest).trim();
  if (!str) return "General";
  if (str.startsWith("[") && str.endsWith("]")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.map((v) => String(v || "").trim()).filter(Boolean);
        return cleaned.length > 0 ? cleaned.join(", ") : "General";
      }
    } catch {}
  }
  return str;
}
