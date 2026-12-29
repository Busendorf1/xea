// Shared Client-Side Campaigns Fetcher with In-Flight Request Deduplication,
// Weak ETag / 304 Support, Monotonic Request Sequence Guards, and Monotonic Metric Preservation
import { mergeMonotonicGeoMaps } from "./ads/geoDistribution";

const inFlightByEmail = new Map<string, { seq: number; promise: Promise<any> }>();
const fetchSeqByEmail = new Map<string, number>();
const etagByEmail = new Map<string, string>();
const memoryCache = new Map<string, { timestamp: number; data: any }>();

const MONOTONIC_AD_FIELDS = [
  "impression_count",
  "seen",
  "mutual_impression_count",
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
  "total_clicks",
  "fraud_intercepted_count",
  "mutual_adds_count",
] as const;

function toSafeNum(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Merges incoming ad rows with previously observed session rows while enforcing
 * monotonic non-decreasing floors for strictly cumulative metrics (`impression_count`,
 * `clicks_*`, `total_clicks`, `fraud_intercepted_count`, `mutual_adds_count`) so transient
 * cache or read-replica lag never snaps numbers backward or flickers.
 * Always honors authoritative status/budget/schedule changes and deletions.
 */
export function mergeMonotonicAdMetrics<T extends Record<string, any>>(
  prevAds: T[] | null | undefined,
  nextAds: T[] | null | undefined
): T[] {
  if (!Array.isArray(nextAds)) return Array.isArray(prevAds) ? prevAds : [];
  if (!Array.isArray(prevAds) || prevAds.length === 0) return nextAds;

  const prevById = new Map<string, T>();
  for (const item of prevAds) {
    if (item && item.id != null) {
      prevById.set(String(item.id), item);
    }
  }

  return nextAds.map((incoming) => {
    if (!incoming || incoming.id == null) return incoming;
    const prev = prevById.get(String(incoming.id));
    if (!prev) return incoming;

    let changed = false;
    const merged: Record<string, any> = { ...incoming };

    for (const field of MONOTONIC_AD_FIELDS) {
      const prevVal = toSafeNum(prev[field]);
      const nextVal = toSafeNum(incoming[field]);
      if (prevVal > nextVal) {
        merged[field] = prevVal;
        changed = true;
      }
    }

    let geoChanged = false;
    for (const geoField of ["geo_views", "geo_clicks", "geo_region_views", "geo_region_clicks"] as const) {
      if (prev[geoField] !== undefined || incoming[geoField] !== undefined) {
        const isRegionField = geoField === "geo_region_views" || geoField === "geo_region_clicks";
        const prevObj = prev[geoField] && typeof prev[geoField] === "object" ? (prev[geoField] as Record<string, unknown>) : {};
        const incomingObj = incoming[geoField] && typeof incoming[geoField] === "object" ? (incoming[geoField] as Record<string, unknown>) : {};
        const incomingHasOther = isRegionField && Object.prototype.hasOwnProperty.call(incomingObj, "__OTHER__");
        const prevHasOther = isRegionField && Object.prototype.hasOwnProperty.call(prevObj, "__OTHER__");

        if (incomingHasOther || prevHasOther) {
          // Once server folds tail regions into __OTHER__, never union evicted keys alongside __OTHER__
          // (would double-count evicted tail regions and exceed MAX_GEO_REGION_KEYS).
          const sumMap = (m: Record<string, unknown>) =>
            Object.values(m).reduce<number>((acc, v) => acc + Math.max(0, Math.floor(Number(v) || 0)), 0);
          const prevSum = sumMap(prevObj);
          const incomingSum = sumMap(incomingObj);
          if (prevSum > incomingSum) {
            merged[geoField] = prevObj;
            geoChanged = true;
          }
        } else {
          const mergedGeo = mergeMonotonicGeoMaps(prev[geoField], incoming[geoField]);
          const prevDiffers = Object.keys(mergedGeo).some(
            (k) => mergedGeo[k] !== Math.max(0, Math.floor(Number(incomingObj[k]) || 0))
          );
          if (prevDiffers) {
            merged[geoField] = mergedGeo;
            geoChanged = true;
          }
        }
      }
    }

    // Keep impression_count and canonical alias `seen` strictly aligned
    const unifiedSeen = Math.max(
      toSafeNum(merged.impression_count),
      toSafeNum(merged.seen)
    );
    if (unifiedSeen !== toSafeNum(merged.impression_count) || (merged.seen !== undefined && unifiedSeen !== toSafeNum(merged.seen))) {
      merged.impression_count = unifiedSeen;
      if (merged.seen !== undefined) merged.seen = unifiedSeen;
      changed = true;
    }

    // Keep total_clicks >= sum of all 9 channel click columns
    const channelSum =
      toSafeNum(merged.clicks_phone) +
      toSafeNum(merged.clicks_whatsapp) +
      toSafeNum(merged.clicks_website) +
      toSafeNum(merged.clicks_share) +
      toSafeNum(merged.clicks_email) +
      toSafeNum(merged.clicks_product_cta) +
      toSafeNum(merged.clicks_ios) +
      toSafeNum(merged.clicks_android) +
      toSafeNum(merged.clicks_watch_now) +
      toSafeNum(merged.clicks_read_more) +
      toSafeNum(merged.clicks_poll);
    const unifiedClicks = Math.max(channelSum, toSafeNum(merged.total_clicks));
    if (merged.total_clicks !== undefined && unifiedClicks !== toSafeNum(merged.total_clicks)) {
      merged.total_clicks = unifiedClicks;
      changed = true;
    }

    if (changed) {
      const targetImpressions = toSafeNum(merged.impressions);
      const mutualSeen = toSafeNum(merged.mutual_impression_count);
      const totalViews = unifiedSeen + mutualSeen;
      if (merged.total_impression_count !== undefined) {
        merged.total_impression_count = totalViews;
      }
      if (merged.ctr !== undefined) {
        merged.ctr = totalViews > 0 ? Number(((unifiedClicks / totalViews) * 100).toFixed(2)) : 0;
      }
      if (merged.remaining_impressions !== undefined) {
        merged.remaining_impressions = Math.max(0, targetImpressions - unifiedSeen);
      }
      if (merged.progress_percent !== undefined) {
        merged.progress_percent =
          targetImpressions > 0 ? Math.min(100, Math.round((unifiedSeen / targetImpressions) * 100)) : 0;
      }
    }

    return changed || geoChanged ? (merged as T) : incoming;
  });
}

/**
 * Merges incoming highlight rows with previously observed rows while preserving
 * monotonic floors on `impression_count` / `views`.
 */
export function mergeMonotonicHighlightMetrics<T extends Record<string, any>>(
  prevItems: T[] | null | undefined,
  nextItems: T[] | null | undefined
): T[] {
  if (!Array.isArray(nextItems)) return Array.isArray(prevItems) ? prevItems : [];
  if (!Array.isArray(prevItems) || prevItems.length === 0) return nextItems;

  const prevById = new Map<string, T>();
  for (const item of prevItems) {
    if (item && item.id != null) {
      prevById.set(String(item.id), item);
    }
  }

  return nextItems.map((incoming) => {
    if (!incoming || incoming.id == null) return incoming;
    const prev = prevById.get(String(incoming.id));
    if (!prev) return incoming;

    const prevImp = Math.max(toSafeNum(prev.impression_count), toSafeNum(prev.views));
    const nextImp = Math.max(toSafeNum(incoming.impression_count), toSafeNum(incoming.views));
    if (prevImp > nextImp) {
      return {
        ...incoming,
        impression_count: prevImp,
        ...(incoming.views !== undefined ? { views: prevImp } : {}),
      } as T;
    }
    return incoming;
  });
}

function mergeMonotonicCampaignPayload(prevData: any, nextData: any): any {
  if (!prevData || !nextData || typeof nextData !== "object") return nextData;
  const mergedAdsActive = mergeMonotonicAdMetrics(
    prevData.adsActive || prevData.activeAds,
    nextData.adsActive || nextData.activeAds
  );
  const mergedAdsQueue = mergeMonotonicAdMetrics(
    prevData.adsQueue || prevData.reviewAds,
    nextData.adsQueue || nextData.reviewAds
  );
  const mergedHighlightsActive = mergeMonotonicHighlightMetrics(
    prevData.highlightsActive,
    nextData.highlightsActive
  );
  const mergedHighlightsQueue = mergeMonotonicHighlightMetrics(
    prevData.highlightsQueue,
    nextData.highlightsQueue
  );

  return {
    ...nextData,
    ...(nextData.adsActive !== undefined ? { adsActive: mergedAdsActive } : {}),
    ...(nextData.activeAds !== undefined ? { activeAds: mergedAdsActive } : {}),
    ...(nextData.adsQueue !== undefined ? { adsQueue: mergedAdsQueue } : {}),
    ...(nextData.reviewAds !== undefined ? { reviewAds: mergedAdsQueue } : {}),
    ...(nextData.highlightsActive !== undefined ? { highlightsActive: mergedHighlightsActive } : {}),
    ...(nextData.highlightsQueue !== undefined ? { highlightsQueue: mergedHighlightsQueue } : {}),
  };
}

export function readUserCampaignsSyncCache(email?: string | null): any | null {
  if (!email) return null;
  const emailLower = email.toLowerCase().trim();
  const mem = memoryCache.get(emailLower);
  if (mem?.data) return mem.data;

  if (typeof window !== "undefined") {
    try {
      const cacheKey = `my_campaigns_data_${emailLower}`;
      const cachedRaw = sessionStorage.getItem(cacheKey);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (cached?.data) {
          memoryCache.set(emailLower, { timestamp: cached.timestamp || Date.now(), data: cached.data });
          return cached.data;
        }
      }
    } catch {}
  }
  return null;
}

export async function fetchUserCampaignsShared(
  email: string,
  bypassCache: boolean = false,
  options?: { revalidate?: boolean }
): Promise<any> {
  const emailLower = email.toLowerCase().trim();
  const cacheKey = `my_campaigns_data_${emailLower}`;
  const THIRTY_SECONDS = 30 * 1000;
  const shouldRevalidate = Boolean(options?.revalidate);

  // 1. Check in-memory and sessionStorage cache unless explicitly bypassing or revalidating via ETag
  if (!bypassCache && !shouldRevalidate) {
    const mem = memoryCache.get(emailLower);
    if (mem && Date.now() - mem.timestamp < THIRTY_SECONDS) {
      return mem.data;
    }
    if (typeof window !== "undefined") {
      try {
        const cachedRaw = sessionStorage.getItem(cacheKey);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          if (cached && cached.timestamp && Date.now() - cached.timestamp < THIRTY_SECONDS) {
            memoryCache.set(emailLower, cached);
            return cached.data;
          }
        }
      } catch {
        // sessionStorage failure fallback
      }
    }
  }

  // 2. Request deduplication for non-bypass reads
  const existingInFlight = inFlightByEmail.get(emailLower);
  if (existingInFlight && !bypassCache) {
    return existingInFlight.promise;
  }

  const seq = (fetchSeqByEmail.get(emailLower) || 0) + 1;
  fetchSeqByEmail.set(emailLower, seq);

  const promise = (async () => {
    try {
      const fetchUrl = bypassCache ? "/api/campaigns?refresh=true" : "/api/campaigns";
      const headers: Record<string, string> = {};
      const cachedEntry = memoryCache.get(emailLower);
      const prevEtag = etagByEmail.get(emailLower);
      if (!bypassCache && prevEtag && cachedEntry?.data) {
        headers["If-None-Match"] = prevEtag;
      }

      const res = await fetch(fetchUrl, {
        cache: "no-store",
        credentials: "same-origin",
        headers,
      });

      if (res.status === 304 && cachedEntry?.data) {
        const refreshedEntry = { timestamp: Date.now(), data: cachedEntry.data };
        if (fetchSeqByEmail.get(emailLower) === seq) {
          memoryCache.set(emailLower, refreshedEntry);
        }
        return cachedEntry.data;
      }

      if (!res.ok) throw new Error(`Campaigns API error: ${res.status}`);

      const nextEtag = res.headers.get("etag");
      const rawData = await res.json();

      // Guard against out-of-order responses overwriting fresher data
      const latestSeq = fetchSeqByEmail.get(emailLower);
      const latestCached = memoryCache.get(emailLower)?.data;
      if (latestSeq !== seq && latestCached) {
        return latestCached;
      }

      if (nextEtag) {
        etagByEmail.set(emailLower, nextEtag);
      }

      const mergedData = latestCached ? mergeMonotonicCampaignPayload(latestCached, rawData) : rawData;
      const entry = { timestamp: Date.now(), data: mergedData };
      memoryCache.set(emailLower, entry);
      if (typeof window !== "undefined") {
        try {
          sessionStorage.setItem(cacheKey, JSON.stringify(entry));
        } catch {}
      }
      return mergedData;
    } finally {
      const current = inFlightByEmail.get(emailLower);
      if (current && current.seq === seq) {
        inFlightByEmail.delete(emailLower);
      }
    }
  })();

  inFlightByEmail.set(emailLower, { seq, promise });
  return promise;
}

export function clearUserCampaignsCache(email: string) {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  memoryCache.delete(emailLower);
  etagByEmail.delete(emailLower);
  if (typeof window !== "undefined") {
    try {
      sessionStorage.removeItem(`my_campaigns_data_${emailLower}`);
      sessionStorage.removeItem(`my_ads_cache_${emailLower}`);
    } catch {}
  }
}
