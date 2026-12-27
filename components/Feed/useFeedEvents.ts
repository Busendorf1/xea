"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Ad } from "../ui/AdCard";
import { getFirstFeedSeenStorageKey } from "@/lib/utils/welcomeMessage";
import { markFeedHighlightSeen24h } from "@/lib/hooks/useFeedHighlights";
import { updateFeedClientCacheAd, updateFeedClientCacheAds } from "./feedClientCache";

export function isHighlightFeedItem(item: Record<string, any> | null | undefined): boolean {
  if (!item) return false;
  return Boolean(item.is_highlight || item.isHighlightAd || item.feedType === "highlight");
}

interface UseFeedEventsParams {
  userEmail: string;
  initialAds?: Ad[];
  displayFeed: Ad[];
  activeSharedAdId: string | null;
  sharedAdUnavailable: boolean;
  locationSkipped: boolean;
  recordFeedExposure: (items: Ad[]) => void;
  setAds: React.Dispatch<React.SetStateAction<Ad[]>>;
}

export function useFeedEvents({
  userEmail,
  initialAds,
  displayFeed,
  activeSharedAdId,
  sharedAdUnavailable,
  locationSkipped,
  recordFeedExposure,
  setAds,
}: UseFeedEventsParams) {
  const [hasSeenFirstFeedItem, setHasSeenFirstFeedItem] = useState<boolean>(() => {
    if (initialAds && initialAds.length > 0) return true;
    return false;
  });
  const recordedAdIdsRef = useRef<Set<string>>(new Set());
  const viewedHighlightIdsRef = useRef<Set<string>>(new Set());
  const prevViewerEmailRef = useRef<string>(String(userEmail || "").toLowerCase().trim());

  useEffect(() => {
    const cleanEmail = String(userEmail || "").toLowerCase().trim();
    if (prevViewerEmailRef.current !== cleanEmail) {
      prevViewerEmailRef.current = cleanEmail;
      recordedAdIdsRef.current = new Set();
      viewedHighlightIdsRef.current = new Set();
    }
  }, [userEmail]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onAdPollVoted = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          adId?: string;
          optionIndex?: number;
          counts?: number[];
          totalVotes?: number;
        }>
      ).detail;
      if (!detail?.adId || typeof detail.optionIndex !== "number") return;
      const targetId = String(detail.adId);
      const applyPollState = (item: Ad): Ad => ({
        ...item,
        user_poll_vote: detail.optionIndex,
        poll_vote_counts: Array.isArray(detail.counts) ? detail.counts : item.poll_vote_counts,
        poll_total_votes:
          typeof detail.totalVotes === "number" ? detail.totalVotes : item.poll_total_votes,
        clicks_poll: Math.max(1, Number(item.clicks_poll || 0) + 1),
      });
      setAds((prev) =>
        prev.map((item) => (String(item.id) === targetId ? applyPollState(item) : item))
      );
      updateFeedClientCacheAd(userEmail, targetId, applyPollState);
    };
    window.addEventListener("xea:ad-poll-voted", onAdPollVoted);
    return () => window.removeEventListener("xea:ad-poll-voted", onAdPollVoted);
  }, [userEmail, setAds]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onAdMetricsUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ adId?: string; impressionCount?: number }>).detail;
      if (!detail?.adId || typeof detail.impressionCount !== "number") return;
      const targetId = String(detail.adId);
      const nextImp = detail.impressionCount;
      setAds((prev) =>
        prev.map((item) => {
          if (String(item.id) !== targetId) return item;
          const currentImp = Number(item.impression_count || 0);
          if (nextImp <= currentImp) return item;
          return { ...item, impression_count: nextImp };
        })
      );
    };
    window.addEventListener("xea:ad-metrics-updated", onAdMetricsUpdated);
    return () => window.removeEventListener("xea:ad-metrics-updated", onAdMetricsUpdated);
  }, [setAds]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMutualAdded = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          adId?: string;
          publisherKey?: string | null;
          publisherEmail?: string | null;
        }>
      ).detail;
      if (!detail) return;
      const targetAdId = detail.adId ? String(detail.adId) : "";
      const targetPubKey = detail.publisherKey
        ? String(detail.publisherKey).toLowerCase().trim()
        : "";
      const targetPubEmail = detail.publisherEmail
        ? String(detail.publisherEmail).toLowerCase().trim()
        : "";
      const applyMutualState = (item: Ad): Ad => {
        const sameId = targetAdId && String(item.id) === targetAdId;
        const samePubKey =
          targetPubKey &&
          String((item as any).publisher_key || "").toLowerCase().trim() === targetPubKey;
        const samePubEmail =
          targetPubEmail &&
          String(item.user_email || "").toLowerCase().trim() === targetPubEmail;
        if (sameId || samePubKey || samePubEmail) {
          return { ...item, is_mutual: true, display_mutual_button: false };
        }
        return item;
      };
      setAds((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          const updated = applyMutualState(item);
          if (updated !== item) changed = true;
          return updated;
        });
        return changed ? next : prev;
      });
      updateFeedClientCacheAds(userEmail, applyMutualState);
    };
    window.addEventListener("xea:mutual-added", onMutualAdded);
    return () => window.removeEventListener("xea:mutual-added", onMutualAdded);
  }, [userEmail, setAds]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const key = getFirstFeedSeenStorageKey(userEmail);
      if (window.localStorage.getItem(key) === "1") {
        setHasSeenFirstFeedItem(true);
      }
    } catch {}
  }, [userEmail]);

  useEffect(() => {
    if (!activeSharedAdId && !sharedAdUnavailable && !locationSkipped && displayFeed.length > 0) {
      // Do NOT record 24h highlight exposure eagerly on feed load/mount;
      // highlights are recorded strictly on view (via HighlightCard IntersectionObserver / recordHighlightViewed).
      const unseenNonHighlightAds: Ad[] = [];
      for (const item of displayFeed) {
        if (!item?.id || isHighlightFeedItem(item as unknown as Record<string, any>)) continue;
        const id = String(item.id).trim();
        if (!id || recordedAdIdsRef.current.has(id)) continue;
        recordedAdIdsRef.current.add(id);
        unseenNonHighlightAds.push(item);
      }
      if (unseenNonHighlightAds.length > 0) {
        recordFeedExposure(unseenNonHighlightAds);
      }
      if (!hasSeenFirstFeedItem) {
        setHasSeenFirstFeedItem(true);
        try {
          window.localStorage.setItem(getFirstFeedSeenStorageKey(userEmail), "1");
        } catch {}
      }
    }
  }, [
    displayFeed,
    activeSharedAdId,
    sharedAdUnavailable,
    locationSkipped,
    recordFeedExposure,
    hasSeenFirstFeedItem,
    userEmail,
  ]);

  const recordHighlightViewed = useCallback(
    (item: Ad | Record<string, any> | null | undefined) => {
      if (!item || !item.id || !isHighlightFeedItem(item as Record<string, any>)) return;
      const id = String(item.id).trim();
      if (!id || viewedHighlightIdsRef.current.has(id)) return;
      viewedHighlightIdsRef.current.add(id);
      markFeedHighlightSeen24h(item as Record<string, any>, Date.now(), userEmail);
    },
    [userEmail]
  );

  return { hasSeenFirstFeedItem, recordHighlightViewed };
}
