"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Ad } from "@/components/MyAds/types";
import {
  fetchUserCampaignsShared,
  clearUserCampaignsCache,
  readUserCampaignsSyncCache,
  mergeMonotonicAdMetrics,
} from "@/lib/campaignsClient";
import { subscribeAppSync } from "@/lib/sync/clientSyncCoordinator";

interface UseCampaignsOptions {
  email?: string | null;
  autoPollIntervalMs?: number;
}

export function useCampaigns({ email, autoPollIntervalMs = 0 }: UseCampaignsOptions) {
  const [initialCached] = useState(() => readUserCampaignsSyncCache(email));
  const [reviewAds, setReviewAds] = useState<Ad[]>(() => initialCached?.adsQueue || initialCached?.reviewAds || []);
  const [activeAds, setActiveAds] = useState<Ad[]>(() => initialCached?.adsActive || initialCached?.activeAds || []);
  const [loading, setLoading] = useState<boolean>(() => !initialCached);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<boolean>(false);
  const [reportsMap, setReportsMap] = useState<Record<string, number>>(() => initialCached?.reportsMap || {});
  const [escalatedReportsMap, setEscalatedReportsMap] = useState<Record<string, boolean>>(
    () => initialCached?.escalatedReportsMap || {}
  );
  const [dismissalsMap, setDismissalsMap] = useState<Record<string, number>>(() => initialCached?.dismissalsMap || {});
  const [advertiserBlockCount, setAdvertiserBlockCount] = useState<number>(() => initialCached?.advertiserBlockCount || 0);

  const requestSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const hasLoadedRef = useRef<boolean>(Boolean(initialCached));

  const fetchAds = useCallback(
    async (bypassCache: boolean = false, silent: boolean = false) => {
      if (!email) {
        setLoading(false);
        return;
      }

      const seq = ++requestSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (!hasLoadedRef.current && !silent) {
        setLoading(true);
      } else if (bypassCache && !silent) {
        setRefreshing(true);
      }

      try {
        const campaignsRes = await fetchUserCampaignsShared(email, bypassCache);
        if (seq !== requestSeqRef.current) return;

        if (!campaignsRes) {
          throw new Error("Failed to fetch campaigns");
        }

        const rev: Ad[] = campaignsRes.adsQueue || campaignsRes.reviewAds || [];
        const act: Ad[] = campaignsRes.adsActive || campaignsRes.activeAds || [];

        setReviewAds((prev) => mergeMonotonicAdMetrics(prev, rev));
        setActiveAds((prev) => mergeMonotonicAdMetrics(prev, act));

        // Use analytics bundled in /api/campaigns when present; fallback to /api/campaigns/analytics only if missing
        let repMap: Record<string, number> | undefined = campaignsRes.reportsMap;
        let escMap: Record<string, boolean> | undefined = campaignsRes.escalatedReportsMap;
        let disMap: Record<string, number> | undefined = campaignsRes.dismissalsMap;
        let blkCount: number | undefined = campaignsRes.advertiserBlockCount;

        if (!repMap || !disMap || blkCount === undefined) {
          const analyticsRes = await fetch("/api/campaigns/analytics", {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
          if (seq !== requestSeqRef.current) return;
          if (analyticsRes && analyticsRes.success) {
            repMap = analyticsRes.reportsMap || {};
            escMap = analyticsRes.escalatedReportsMap || {};
            disMap = analyticsRes.dismissalsMap || {};
            blkCount = analyticsRes.advertiserBlockCount || 0;
          }
        }

        if (repMap) setReportsMap(repMap);
        if (escMap) setEscalatedReportsMap(escMap);
        if (disMap) setDismissalsMap(disMap);
        if (typeof blkCount === "number") setAdvertiserBlockCount(blkCount);

        hasLoadedRef.current = true;
        setError(false);
      } catch (err: unknown) {
        if ((err as Error)?.name === "AbortError") return;
        if (seq !== requestSeqRef.current) return;
        console.error("Error loading campaigns:", err);
        if (!hasLoadedRef.current && !silent) {
          setError(true);
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [email]
  );

  const invalidateCache = useCallback(() => {
    if (email) {
      clearUserCampaignsCache(email);
    }
    return fetchAds(true, false);
  }, [email, fetchAds]);

  useEffect(() => {
    void fetchAds(false, hasLoadedRef.current);
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchAds]);

  const lastCampaignsVersionRef = useRef<string | null>(null);

  useEffect(() => {
    if (autoPollIntervalMs <= 0 || !email) return;
    lastCampaignsVersionRef.current = null;
    // Participate in the single consolidated jittered ETag /api/sync coordinator
    // and only refetch /api/campaigns when counts/version actually change.
    return subscribeAppSync(email, (snapshot, meta) => {
      if (meta.status !== 200 || !snapshot?.campaigns) return;
      const nextVersion = snapshot.campaigns.version;
      if (
        lastCampaignsVersionRef.current !== null &&
        lastCampaignsVersionRef.current !== nextVersion
      ) {
        void fetchAds(true, true);
      }
      lastCampaignsVersionRef.current = nextVersion;
    });
  }, [email, fetchAds, autoPollIntervalMs]);

  return {
    reviewAds,
    activeAds,
    loading,
    refreshing,
    error,
    reportsMap,
    escalatedReportsMap,
    dismissalsMap,
    advertiserBlockCount,
    setReviewAds,
    setActiveAds,
    refetch: fetchAds,
    invalidateCache,
  };
}
