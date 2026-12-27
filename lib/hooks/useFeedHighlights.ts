import { useState, useCallback, useEffect, useRef } from "react";
import { Ad } from "@/components/ui/AdCard";
import type { AdvertiserProfile } from "@/types/ads";
import {
  HighlightLike,
  clampDailyRetargetCap,
  interleaveSafeFeedHighlights,
  isHighlightCurrentlyActive,
  normalizeHighlightType,
  resolveHighlightBrandKey,
  sortHighlightsByBidAndRecency,
} from "@/lib/highlights/highlightLifecycle";
import { getHighlightsClientCacheKey } from "@/lib/highlights/highlightClientCache";
import {
  FEED_HL_EXPOSURE_LEGACY_KEY,
  getFeedHighlightExposureKey,
} from "@/lib/utils/scopedClientStorage";
import { subscribeAppSync } from "@/lib/sync/clientSyncCoordinator";

interface RawHighlightItem extends HighlightLike {
  id: string;
  is_bidded?: boolean;
  is_paused?: boolean;
  is_highest_bidder?: boolean;
  highlight_type?: string | null;
  daily_retarget_cap?: number | null;
  user_render_count?: number;
  title?: string;
  content?: string;
  image_url?: string;
  interest?: string | string[];
  created_at?: string;
  user_email?: string;
  publisher_key?: string;
  author_name?: string;
  author_handle?: string;
  author_username?: string;
  author_avatar?: string;
  author_logo?: string;
  author_verified?: boolean;
  author_monetized?: boolean;
  author_gender?: string;
  custom_sponsor_logo?: string | null;
  custom_logo_url?: string | null;
  post_style?: "standard" | "plain" | "branded" | string | null;
  is_admin_post?: boolean;
  is_platform_post?: boolean;
  is_own_ad?: boolean;
  is_ai_content?: boolean;
  impression_count?: number;
  views?: number;
  impression_token?: string | null;
  impressionToken?: string | null;
}

const HIGHLIGHTS_CACHE_TTL_MS = 5 * 60 * 1000;
export const FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY = FEED_HL_EXPOSURE_LEGACY_KEY;
export const ROLLING_24H_MS = 24 * 60 * 60 * 1000;

interface StoredAdExposure {
  id: string;
  ts: number;
}

interface StoredHighlightExposure {
  id: string;
  brandKey: string;
  ts: number;
}

interface StoredExposurePayload {
  ads: StoredAdExposure[];
  highlights: StoredHighlightExposure[];
}

export interface FeedHighlightExposureSnapshot {
  adIds: string[];
  adsSeenIn24h: number;
  highlightsSeenIn24h: number;
  brandSeenCounts24h: Record<string, number>;
  highlights?: Array<{ id: string; brandKey: string; ts: number }>;
}

function pruneExposurePayload(raw: unknown, nowMs: number): {
  payload: StoredExposurePayload;
  changed: boolean;
} {
  const cutoff = nowMs - ROLLING_24H_MS;
  const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawAds = Array.isArray(rawObj.ads) ? rawObj.ads : [];
  const rawHighlights = Array.isArray(rawObj.highlights) ? rawObj.highlights : [];

  const adMap = new Map<string, number>();
  let changed = false;
  for (const entry of rawAds) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const id = String((entry as Record<string, unknown>).id || "").trim();
    const ts = Number((entry as Record<string, unknown>).ts || 0);
    if (!id || !Number.isFinite(ts) || ts < cutoff || ts > nowMs + 60_000) {
      changed = true;
      continue;
    }
    const prevTs = adMap.get(id) || 0;
    if (ts > prevTs) adMap.set(id, ts);
  }

  const ads: StoredAdExposure[] = Array.from(adMap.entries())
    .map(([id, ts]) => ({ id, ts }))
    .slice(-500);

  const highlights: StoredHighlightExposure[] = [];
  for (const entry of rawHighlights) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const e = entry as Record<string, unknown>;
    const id = String(e.id || "").trim();
    const brandKey = String(e.brandKey || "").trim();
    const ts = Number(e.ts || 0);
    if (!id || !brandKey || !Number.isFinite(ts) || ts < cutoff || ts > nowMs + 60_000) {
      changed = true;
      continue;
    }
    highlights.push({ id, brandKey, ts });
  }

  return {
    payload: {
      ads,
      highlights: highlights.slice(-300),
    },
    changed,
  };
}

export function readFeedHighlightExposure24h(
  nowMs: number = Date.now(),
  viewerEmail?: string | null
): FeedHighlightExposureSnapshot {
    const empty: FeedHighlightExposureSnapshot = {
    adIds: [],
    adsSeenIn24h: 0,
    highlightsSeenIn24h: 0,
    brandSeenCounts24h: {},
    highlights: [],
  };
  if (typeof window === "undefined" || !window.localStorage) return empty;
  try {
    // Discard legacy unscoped key so a prior account's exposure never bleeds across sessions
    window.localStorage.removeItem(FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY);
    const storageKey = getFeedHighlightExposureKey(viewerEmail);
    const rawStr = window.localStorage.getItem(storageKey);
    if (!rawStr) return empty;
    const parsed = JSON.parse(rawStr);
    const { payload, changed } = pruneExposurePayload(parsed, nowMs);
    if (changed) {
      window.localStorage.setItem(storageKey, JSON.stringify(payload));
    }
    const brandSeenCounts24h: Record<string, number> = {};
    for (const h of payload.highlights) {
      brandSeenCounts24h[h.brandKey] = (brandSeenCounts24h[h.brandKey] || 0) + 1;
    }
    return {
      adIds: payload.ads.map((a) => a.id),
      adsSeenIn24h: payload.ads.length,
      highlightsSeenIn24h: payload.highlights.length,
      brandSeenCounts24h,
      highlights: payload.highlights,
    };
  } catch {
    return empty;
  }
}

export function markFeedHighlightSeen24h(
  item: Record<string, any> | null | undefined,
  nowMs: number = Date.now(),
  viewerEmail?: string | null
): FeedHighlightExposureSnapshot {
  if (!item || !item.id || typeof window === "undefined" || !window.localStorage) {
    return readFeedHighlightExposure24h(nowMs, viewerEmail);
  }
  try {
    const id = String(item.id).trim();
    if (!id) return readFeedHighlightExposure24h(nowMs, viewerEmail);
    window.localStorage.removeItem(FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY);
    const storageKey = getFeedHighlightExposureKey(viewerEmail);
    const rawStr = window.localStorage.getItem(storageKey);
    const parsed = rawStr ? JSON.parse(rawStr) : {};
    const { payload } = pruneExposurePayload(parsed, nowMs);
    const brandKey = resolveHighlightBrandKey(item);
    // Deduplicate against batch-load exposure within the highlight's retarget cooldown window
    // (min 8h for 3x tier, 12h for 2x, 24h for 1x) so scrolling past 5 earnable ads (>60s)
    // never double-counts a single feed appearance and burns a 3x highlight prematurely.
    const retargetCap = clampDailyRetargetCap(item.daily_retarget_cap ?? 3);
    const dedupWindowMs = Math.floor(ROLLING_24H_MS / retargetCap);
    const recentlyMarked = payload.highlights.some(
      (h) => h.id === id && Math.abs(nowMs - h.ts) < dedupWindowMs
    );
    if (!recentlyMarked) {
      payload.highlights.push({ id, brandKey, ts: nowMs });
      const trimmed: StoredExposurePayload = {
        ads: payload.ads,
        highlights: payload.highlights.slice(-300),
      };
      window.localStorage.setItem(storageKey, JSON.stringify(trimmed));
    }
    return readFeedHighlightExposure24h(nowMs, viewerEmail);
  } catch {
    return readFeedHighlightExposure24h(nowMs, viewerEmail);
  }
}

export function recordFeedHighlightExposure24h(
  items: Array<Record<string, any>>,
  nowMs: number = Date.now(),
  viewerEmail?: string | null
): FeedHighlightExposureSnapshot {
  if (typeof window === "undefined" || !window.localStorage || !Array.isArray(items) || items.length === 0) {
    return readFeedHighlightExposure24h(nowMs, viewerEmail);
  }
  try {
    window.localStorage.removeItem(FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY);
    const storageKey = getFeedHighlightExposureKey(viewerEmail);
    const rawStr = window.localStorage.getItem(storageKey);
    const parsed = rawStr ? JSON.parse(rawStr) : {};
    const { payload } = pruneExposurePayload(parsed, nowMs);

    const existingAdMap = new Map<string, number>(payload.ads.map((a) => [a.id, a.ts]));
    const nextHighlights = [...payload.highlights];
    const seenBatchHighlightIds = new Set<string>();

    for (const item of items) {
      if (!item || !item.id) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      const isHighlightItem = Boolean(
        item.is_highlight || item.isHighlightAd || item.feedType === "highlight"
      );
      if (isHighlightItem) {
        // Deduplicate duplicate highlight entries within the same batch call by id
        if (seenBatchHighlightIds.has(id)) continue;
        seenBatchHighlightIds.add(id);
        const brandKey = resolveHighlightBrandKey(item);
        nextHighlights.push({ id, brandKey, ts: nowMs });
      } else {
        if (!existingAdMap.has(id)) {
          existingAdMap.set(id, nowMs);
        }
      }
    }

    const nextPayload: StoredExposurePayload = {
      ads: Array.from(existingAdMap.entries())
        .map(([id, ts]) => ({ id, ts }))
        .slice(-500),
      highlights: nextHighlights.slice(-300),
    };
    window.localStorage.setItem(storageKey, JSON.stringify(nextPayload));

    const brandSeenCounts24h: Record<string, number> = {};
    for (const h of nextPayload.highlights) {
      brandSeenCounts24h[h.brandKey] = (brandSeenCounts24h[h.brandKey] || 0) + 1;
    }
    return {
      adIds: nextPayload.ads.map((a) => a.id),
      adsSeenIn24h: nextPayload.ads.length,
      highlightsSeenIn24h: nextPayload.highlights.length,
      brandSeenCounts24h,
      highlights: nextPayload.highlights,
    };
  } catch {
    return readFeedHighlightExposure24h(nowMs, viewerEmail);
  }
}

export function mapRawHighlightsToAds(data: RawHighlightItem[] | undefined | null): Ad[] {
  if (!Array.isArray(data) || data.length === 0) return [];
  const nowMs = Date.now();
  // Strictly allow ONLY `feed`-tier highlights into the feed.
  // `status` highlights (₦1,000 tier) remain in the Status/Highlights tray only.
  const filteredHighlights = data.filter(
    (item) =>
      normalizeHighlightType(item?.highlight_type) === "feed" &&
      isHighlightCurrentlyActive(item, nowMs)
  );
  const hasBidMetadata = filteredHighlights.some(
    (item) => item?.bid_price !== undefined || item?.is_bidded !== undefined
  );
  const feedHighlights = hasBidMetadata
    ? filteredHighlights.sort(sortHighlightsByBidAndRecency)
    : filteredHighlights;

  const eligible = feedHighlights.filter((item) => {
    const count = item.user_render_count || 0;
    const cap = clampDailyRetargetCap(item?.daily_retarget_cap);
    // Respect paid retarget tier (1x, 2x, or 3x at ₦189,062.50 / $567.19)
    return count < cap;
  });

  return eligible.map((item) => {
    const normalizedInterest = Array.isArray(item.interest)
      ? item.interest
      : item.interest
        ? [String(item.interest)]
        : [];
    const customName = item.custom_sponsor_name || item.custom_brand_name || null;
    const customLogo = item.custom_sponsor_logo || item.custom_logo_url || null;
    const authorHandle = item.author_handle || item.author_username || undefined;
    const authorLogo = item.author_logo || item.author_avatar || undefined;
    const authorVerified =
      typeof item.author_verified === "boolean"
        ? item.author_verified
        : typeof item.author_monetized === "boolean"
        ? item.author_monetized
        : undefined;

    return {
      id: item.id,
      is_highlight: true,
      highlight_type: "feed",
      daily_retarget_cap: clampDailyRetargetCap(item.daily_retarget_cap),
      is_bidded: Boolean(item.is_bidded || Number(item.bid_price || 0) > 0),
      bid_price: Number(item.bid_price || 0),
      is_highest_bidder: Boolean(item.is_highest_bidder),
      expires_at: item.expires_at || null,
      scheduled_end_at: item.scheduled_end_at || null,
      campaign_days: item.campaign_days || 1,
      title: item.title,
      ad_content: item.content || "",
      ad_media: item.image_url || null,
      interest: normalizedInterest,
      created_at: item.created_at,
      user_email: item.user_email || "",
      publisher_key: item.publisher_key || undefined,
      author_name: item.author_name || undefined,
      author_handle: authorHandle,
      author_username: item.author_username || authorHandle,
      author_avatar: item.author_avatar || authorLogo,
      author_logo: authorLogo,
      author_verified: authorVerified,
      author_monetized:
        typeof item.author_monetized === "boolean" ? item.author_monetized : authorVerified,
      author_gender: item.author_gender || undefined,
      custom_sponsor_name: customName,
      custom_sponsor_handle: item.custom_sponsor_handle || null,
      custom_sponsor_logo: customLogo,
      custom_brand_name: item.custom_brand_name || customName,
      custom_logo_url: item.custom_logo_url || customLogo,
      post_style: item.post_style || "standard",
      is_admin_post: Boolean(item.is_admin_post),
      is_platform_post: Boolean(item.is_platform_post || item.is_admin_post),
      is_own_ad: Boolean(item.is_own_ad),
      is_ai_content: Boolean(item.is_ai_content),
      impression_count: Math.max(0, Number(item.impression_count ?? item.views ?? 0)),
      impressions: 0,
      ...(item.impression_token || item.impressionToken
        ? { impression_token: String(item.impression_token || item.impressionToken).trim() }
        : {}),
    } as unknown as Ad;
  });
}

function normalizeProfilesMap(
  rawProfiles: Record<string, AdvertiserProfile> | null | undefined
): Record<string, AdvertiserProfile> {
  if (!rawProfiles || typeof rawProfiles !== "object") return {};
  const normalized: Record<string, AdvertiserProfile> = {};
  for (const [key, val] of Object.entries(rawProfiles)) {
    if (key && val) {
      normalized[key.toLowerCase().trim()] = val;
    }
  }
  return normalized;
}

export function extractHighlightsPayload(rawJson: unknown): {
  items: RawHighlightItem[];
  profiles: Record<string, AdvertiserProfile>;
} {
  if (Array.isArray(rawJson)) {
    return { items: rawJson as RawHighlightItem[], profiles: {} };
  }
  if (rawJson && typeof rawJson === "object") {
    const obj = rawJson as { highlights?: unknown; profiles?: Record<string, AdvertiserProfile> };
    return {
      items: Array.isArray(obj.highlights) ? (obj.highlights as RawHighlightItem[]) : [],
      profiles: normalizeProfilesMap(obj.profiles),
    };
  }
  return { items: [], profiles: {} };
}

export function useFeedHighlights(
  isMobile: boolean,
  initialHighlights?: any[],
  initialHighlightProfiles?: Record<string, AdvertiserProfile>,
  userEmail?: string | null
) {
  const feedCacheKey = getHighlightsClientCacheKey("feed", userEmail);
  const [highlightProfiles, setHighlightProfiles] = useState<Record<string, AdvertiserProfile>>(() => {
    const ssrProfiles = normalizeProfilesMap(initialHighlightProfiles);
    if (Object.keys(ssrProfiles).length > 0) return ssrProfiles;
    if (typeof window !== "undefined") {
      try {
        const cached = sessionStorage.getItem(feedCacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          const isFresh = parsed?.timestamp && Date.now() - Number(parsed.timestamp) <= HIGHLIGHTS_CACHE_TTL_MS;
          if (isFresh && parsed?.profiles && typeof parsed.profiles === "object") {
            return normalizeProfilesMap(parsed.profiles);
          }
        }
      } catch {}
    }
    return {};
  });

  useEffect(() => {
    const normalized = normalizeProfilesMap(initialHighlightProfiles);
    if (Object.keys(normalized).length > 0) {
      setHighlightProfiles((prev) => ({ ...prev, ...normalized }));
    }
  }, [initialHighlightProfiles]);

  const [highlights, setHighlights] = useState<Ad[]>(() => {
    if (Array.isArray(initialHighlights) && initialHighlights.length > 0) {
      return mapRawHighlightsToAds(initialHighlights as RawHighlightItem[]);
    }
    if (typeof window !== "undefined") {
      try {
        const cached = sessionStorage.getItem(feedCacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          const isFresh = parsed?.timestamp && Date.now() - Number(parsed.timestamp) <= HIGHLIGHTS_CACHE_TTL_MS;
          if (isFresh && Array.isArray(parsed?.items) && parsed.items.length > 0) {
            return mapRawHighlightsToAds(parsed.items);
          }
        }
      } catch {}
    }
    return [];
  });

  const prevFeedCacheKeyRef = useRef<string>(feedCacheKey);
  useEffect(() => {
    if (prevFeedCacheKeyRef.current !== feedCacheKey) {
      prevFeedCacheKeyRef.current = feedCacheKey;
      try {
        const cached = typeof window !== "undefined" ? sessionStorage.getItem(feedCacheKey) : null;
        if (cached) {
          const parsed = JSON.parse(cached);
          const isFresh = parsed?.timestamp && Date.now() - Number(parsed.timestamp) <= HIGHLIGHTS_CACHE_TTL_MS;
          if (isFresh && Array.isArray(parsed?.items)) {
            setHighlights(mapRawHighlightsToAds(parsed.items));
            setHighlightProfiles(normalizeProfilesMap(parsed.profiles));
            return;
          }
        }
      } catch {}
      setHighlights([]);
      setHighlightProfiles({});
    }
  }, [feedCacheKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      const nowMs = Date.now();
      setHighlights((prev) => {
        const next = prev.filter((item) => isHighlightCurrentlyActive(item as unknown as HighlightLike, nowMs));
        return next.length === prev.length ? prev : next;
      });
    }, 60_000);
    return () => clearInterval(timer);
  }, []);
  const [hasFetched, setHasFetched] = useState<boolean>(
    Array.isArray(initialHighlights) && initialHighlights.length > 0
  );
  const fetchSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastUserInterestsRef = useRef<string[]>([]);
  const exposureSnapshotRef = useRef<FeedHighlightExposureSnapshot | null>(null);
  if (exposureSnapshotRef.current === null) {
    exposureSnapshotRef.current = readFeedHighlightExposure24h(Date.now(), userEmail);
  }
  const sessionRecordedAdIdsRef = useRef<Set<string>>(new Set());
  const sessionRecordedHlIdsRef = useRef<Set<string>>(new Set());
  const prevExposureViewerRef = useRef<string>(feedCacheKey);

  useEffect(() => {
    if (prevExposureViewerRef.current !== feedCacheKey) {
      prevExposureViewerRef.current = feedCacheKey;
      sessionRecordedAdIdsRef.current = new Set();
      sessionRecordedHlIdsRef.current = new Set();
      exposureSnapshotRef.current = readFeedHighlightExposure24h(Date.now(), userEmail);
    }
  }, [feedCacheKey, userEmail]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const fetchHighlights = useCallback(async (userInterests?: string[], forceRefresh = false) => {
    const resolvedInterests =
      Array.isArray(userInterests) && userInterests.length > 0
        ? userInterests
        : lastUserInterestsRef.current;
    if (!resolvedInterests || resolvedInterests.length === 0) return;
    lastUserInterestsRef.current = resolvedInterests;
    const seq = ++fetchSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setHasFetched(true);
      exposureSnapshotRef.current = readFeedHighlightExposure24h(Date.now(), userEmail);
      const interestsQuery = resolvedInterests.join(",");
      const response = await fetch(`/api/highlights?interests=${encodeURIComponent(interestsQuery)}&type=feed`, {
        signal: controller.signal,
        credentials: "same-origin",
        ...(forceRefresh ? { cache: "no-store" as const } : {}),
      });
      if (response.ok && seq === fetchSeqRef.current) {
        const rawJson = await response.json();
        if (seq !== fetchSeqRef.current) return;
        const { items, profiles } = extractHighlightsPayload(rawJson);
        setHighlights(mapRawHighlightsToAds(items));
        if (Object.keys(profiles).length > 0) {
          setHighlightProfiles((prev) => ({ ...prev, ...profiles }));
        }
        if (typeof window !== "undefined" && items.length > 0) {
          try {
            sessionStorage.setItem(
              feedCacheKey,
              JSON.stringify({ items, profiles, timestamp: Date.now() })
            );
          } catch {}
        }
      }
    } catch (e: unknown) {
      if ((e as Error)?.name === "AbortError") return;
      console.error("❌ useFeedHighlights error:", e);
    }
  }, [feedCacheKey, userEmail]);

  const fetchHighlightsRef = useRef(fetchHighlights);
  fetchHighlightsRef.current = fetchHighlights;
  const lastHighlightsPoolVersionRef = useRef<string | null>(null);

  useEffect(() => {
    lastHighlightsPoolVersionRef.current = null;
    if (!userEmail) return;
    return subscribeAppSync(userEmail, (snapshot, meta) => {
      if (meta.status !== 200 || !snapshot?.highlights) return;
      const nextVer = String(snapshot.highlights.version || "0");
      if (
        lastHighlightsPoolVersionRef.current !== null &&
        lastHighlightsPoolVersionRef.current !== nextVer &&
        lastUserInterestsRef.current.length > 0
      ) {
        void fetchHighlightsRef.current(lastUserInterestsRef.current, true);
      }
      lastHighlightsPoolVersionRef.current = nextVer;
    });
  }, [userEmail]);

  const buildDisplayFeed = useCallback(
    (ads: Ad[]) => {
      if (!Array.isArray(ads) || ads.length === 0 || highlights.length === 0) {
        return ads;
      }

      const exposure = exposureSnapshotRef.current || readFeedHighlightExposure24h(Date.now(), userEmail);
      const currentBatchAdIds = new Set(ads.map((a) => String(a?.id || "")).filter(Boolean));
      const priorAdsSeenIn24h = exposure.adIds.filter((id) => !currentBatchAdIds.has(id)).length;

      const deduped = interleaveSafeFeedHighlights(ads, highlights, {
        adsSeenIn24h: priorAdsSeenIn24h,
        highlightsSeenIn24h: exposure.highlightsSeenIn24h,
        brandSeenCounts24h: exposure.brandSeenCounts24h,
        highlightExposureHistory: exposure.highlights,
      });
      const seenHighlightIds = new Set<string>();
      return deduped.filter((item: any) => {
        if (!item?.is_highlight) return true;
        const key = String(item.id || "");
        if (!key || seenHighlightIds.has(key)) return false;
        seenHighlightIds.add(key);
        return true;
      });
    },
    [highlights, userEmail]
  );

  const recordFeedExposure = useCallback((displayItems: Array<Ad | Record<string, any>>) => {
    if (!Array.isArray(displayItems) || displayItems.length === 0) return;
    const toRecord: Array<Record<string, any>> = [];
    for (const item of displayItems) {
      if (!item || !item.id) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      const isHighlightItem = Boolean(
        (item as any).is_highlight ||
          (item as any).isHighlightAd ||
          (item as any).feedType === "highlight"
      );
      if (isHighlightItem) {
        if (sessionRecordedHlIdsRef.current.has(id)) continue;
        sessionRecordedHlIdsRef.current.add(id);
        // Coordinate with HighlightCard's markFeedHighlightSeen24h: skip if already recorded within cooldown window
        const snap = readFeedHighlightExposure24h(Date.now(), userEmail);
        const retargetCap = clampDailyRetargetCap((item as any).daily_retarget_cap ?? 3);
        const dedupWindowMs = Math.floor(ROLLING_24H_MS / retargetCap);
        const alreadyRecordedRecently = Boolean(
          snap.highlights?.some((h) => h.id === id && Math.abs(Date.now() - h.ts) < dedupWindowMs)
        );
        if (alreadyRecordedRecently) continue;
        toRecord.push(item as Record<string, any>);
      } else {
        if (sessionRecordedAdIdsRef.current.has(id)) continue;
        sessionRecordedAdIdsRef.current.add(id);
        toRecord.push(item as Record<string, any>);
      }
    }
    if (toRecord.length > 0) {
      recordFeedHighlightExposure24h(toRecord, Date.now(), userEmail);
    }
  }, [userEmail]);

  return {
    highlights,
    highlightProfiles,
    hasFetched,
    fetchHighlights,
    buildDisplayFeed,
    recordFeedExposure,
  };
}
