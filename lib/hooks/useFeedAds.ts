import { useState, useEffect, useCallback, useRef } from "react";
import { Ad } from "@/types/ads";

interface UseFeedAdsOptions {
  userEmail: string;
  initialLimit?: number;
}

export function useFeedAds({ userEmail, initialLimit = 10 }: UseFeedAdsOptions) {
  const [ads, setAds] = useState<Ad[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [advertiserProfiles, setAdvertiserProfiles] = useState<Record<string, unknown>>({});
  const [seenAds, setSeenAds] = useState<string[]>([]);
  const processingRef = useRef<Set<string>>(new Set());
  const fetchRequestIdRef = useRef<number>(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const hasAdsRef = useRef<boolean>(false);
  hasAdsRef.current = ads.length > 0;

  // Fetch paginated feed ads from server API
  const fetchAds = useCallback(
    async (pageNum: number, isLoadMore = false) => {
      if (!userEmail) return;

      const reqId = ++fetchRequestIdRef.current;
      if (!isLoadMore) {
        fetchAbortRef.current?.abort();
      }
      const controller = new AbortController();
      if (!isLoadMore) {
        fetchAbortRef.current = controller;
      }

      if (isLoadMore) {
        setLoadingMore(true);
      } else {
        if (!hasAdsRef.current) {
          setLoading(true);
        }
        setPage(0);
      }
      setError(null);

      try {
        const offset = pageNum * initialLimit;
        const refreshParam = pageNum === 0 ? "&refresh=true" : "";
        const response = await fetch(`/api/feed?offset=${offset}&limit=${initialLimit}${refreshParam}`, {
          signal: controller.signal,
          credentials: "same-origin",
        });

        if (!response.ok) {
          throw new Error("Failed to fetch ad feed");
        }

        const data = await response.json();
        if (reqId !== fetchRequestIdRef.current && !isLoadMore) return;

        const incomingAds: Ad[] = data.ads || [];
        const profilesMap = data.profiles || {};

        if (Object.keys(profilesMap).length > 0) {
          setAdvertiserProfiles((prev) => ({ ...prev, ...profilesMap }));
        }

        // Deduplicate incoming ads against existing list
        setAds((prev) => {
          if (!isLoadMore) {
            setSeenAds([]);
            return incomingAds;
          }
          const existingIds = new Set(prev.map((a) => a.id));
          const uniqueNew = incomingAds.filter((a) => !existingIds.has(a.id));
          return [...prev, ...uniqueNew];
        });

        setHasMore(incomingAds.length >= initialLimit);
      } catch (err: unknown) {
        if ((err as Error)?.name === "AbortError") return;
        console.error("❌ useFeedAds error:", err);
        if (!hasAdsRef.current) {
          setError((err as Error)?.message || "Failed to load feed");
        }
      } finally {
        if (reqId === fetchRequestIdRef.current || isLoadMore) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [userEmail, initialLimit]
  );

  useEffect(() => {
    fetchAds(0, false);
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, [fetchAds]);

  const loadNextPage = useCallback(() => {
    if (loading || loadingMore || !hasMore) return;
    const nextPage = page + 1;
    setPage(nextPage);
    fetchAds(nextPage, true);
  }, [loading, loadingMore, hasMore, page, fetchAds]);

  // Instant Optimistic Dismissal (< 1ms UI response)
  const dismissAd = useCallback((adId: string) => {
    setAds((prev) => prev.filter((a) => a.id !== adId));
  }, []);

  // Record Seen click while keeping the ad calmly in place until the next refresh
  const recordSeen = useCallback(
    async (ad: Ad): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      if (processingRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);

      // Mark seen in place without abruptly removing the card from the feed
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const payload = JSON.stringify({
        adId: ad.id,
        token: ad.verification_token || (ad as any)._token,
        servedAt: ad.served_at || (ad as any)._served_at,
      });

      const sendSeen = () =>
        fetch("/api/seen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
          credentials: "same-origin",
        });

      try {
        let response: Response;
        try {
          response = await sendSeen();
          if (!response.ok && (response.status >= 500 || response.status === 408)) {
            await new Promise((r) => setTimeout(r, 350));
            response = await sendSeen();
          }
        } catch (networkErr) {
          if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
            try {
              if (navigator.sendBeacon("/api/seen", new Blob([payload], { type: "application/json" }))) {
                return true;
              }
            } catch {}
          }
          throw networkErr;
        }
        if (!response.ok) throw new Error("Failed to record ad seen");
        try {
          const data = await response.json();
          if (data && typeof data.clicksCount === "number" && typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("xea:click-increment", {
                detail: {
                  delta: 0,
                  totalClicks: data.clicksCount,
                  isMonetized: data.isMonetized,
                  atwTier: data.atwTier,
                },
              })
            );
            if (
              data.milestoneNotified ||
              data.monetizationUnlocked ||
              data.atwUpgraded ||
              (data.clicksCount >= 500 && data.clicksCount % 500 === 0)
            ) {
              window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
            }
          }
        } catch {}
        return true;
      } catch (err) {
        console.error("❌ Error in recordSeen:", err);
        return false;
      } finally {
        processingRef.current.delete(ad.id);
      }
    },
    []
  );

  return {
    ads,
    seenAds,
    loading,
    loadingMore,
    error,
    hasMore,
    advertiserProfiles,
    loadNextPage,
    dismissAd,
    recordSeen,
    refetch: () => fetchAds(0, false),
  };
}
