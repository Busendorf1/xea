import { useState, useCallback, useEffect, useRef } from "react";
import { Ad } from "@/components/ui/AdCard";
import type { AdvertiserProfile } from "@/types/ads";
import {
  HighlightLike,
  isHighlightCurrentlyActive,
  sortHighlightsByBidAndRecency,
} from "@/lib/highlights/highlightLifecycle";

interface RawHighlightItem extends HighlightLike {
  id: string;
  is_bidded?: boolean;
  is_paused?: boolean;
  is_highest_bidder?: boolean;
  user_render_count?: number;
  title?: string;
  content?: string;
  image_url?: string;
  interest?: string | string[];
  created_at?: string;
  user_email?: string;
}

const HIGHLIGHTS_CACHE_TTL_MS = 5 * 60 * 1000;

function mapRawHighlightsToAds(data: RawHighlightItem[] | undefined | null): Ad[] {
  if (!Array.isArray(data) || data.length === 0) return [];
  const nowMs = Date.now();
  const boosted = data
    .filter(
      (item) =>
        Boolean(item?.is_bidded || Number(item?.bid_price || 0) > 0) &&
        isHighlightCurrentlyActive(item, nowMs)
    )
    .sort(sortHighlightsByBidAndRecency);

  const eligible = boosted.filter((item) => {
    const count = item.user_render_count || 0;
    const limit = item.is_highest_bidder ? 2 : 1;
    return count < limit;
  });

  return eligible.map((item) => {
    const normalizedInterest = Array.isArray(item.interest)
      ? item.interest
      : item.interest
        ? [String(item.interest)]
        : [];
    return {
      id: item.id,
      is_highlight: true,
      is_bidded: Boolean(item.is_bidded || Number(item.bid_price || 0) > 0),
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
      impressions: 0,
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
  initialHighlightProfiles?: Record<string, AdvertiserProfile>
) {
  const [highlightProfiles, setHighlightProfiles] = useState<Record<string, AdvertiserProfile>>(() => {
    const ssrProfiles = normalizeProfilesMap(initialHighlightProfiles);
    if (Object.keys(ssrProfiles).length > 0) return ssrProfiles;
    if (typeof window !== "undefined") {
      try {
        const cached = sessionStorage.getItem("paayh_highlights_cache");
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
        const cached = sessionStorage.getItem("paayh_highlights_cache");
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

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const fetchHighlights = useCallback(async (userInterests: string[]) => {
    if (!userInterests || userInterests.length === 0) return;
    const seq = ++fetchSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setHasFetched(true);
      const interestsQuery = userInterests.join(",");
      const response = await fetch(`/api/highlights?interests=${encodeURIComponent(interestsQuery)}`, {
        signal: controller.signal,
        credentials: "same-origin",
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
              "paayh_highlights_cache",
              JSON.stringify({ items, profiles, timestamp: Date.now() })
            );
          } catch {}
        }
      }
    } catch (e: unknown) {
      if ((e as Error)?.name === "AbortError") return;
      console.error("❌ useFeedHighlights error:", e);
    }
  }, []);

  const buildDisplayFeed = useCallback(
    (ads: Ad[]) => {
      if (!isMobile || highlights.length === 0) {
        return ads;
      }

      const result: Ad[] = [];
      const hlQueue = [...highlights];

      for (let i = 0; i < ads.length; i++) {
        result.push(ads[i]);
        // Interleave up to 2 boosted highlights per 10-ad batch (at index 2 and index 7)
        if ((i % 10 === 2 || i % 10 === 7) && hlQueue.length > 0) {
          const nextHl = hlQueue.shift();
          if (nextHl && !result.some((item) => item.id === nextHl.id)) {
            result.push(nextHl);
          }
        }
      }

      return result;
    },
    [isMobile, highlights]
  );

  return {
    highlights,
    highlightProfiles,
    hasFetched,
    fetchHighlights,
    buildDisplayFeed,
  };
}
