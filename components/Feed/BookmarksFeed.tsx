"use client";

import React, { useState, useEffect, useCallback, useRef, useLayoutEffect, useMemo } from "react";
import { Pin, PinOff } from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import AdCard from "@/components/ui/AdCard";
import type { AdReportType } from "@/components/ui/AdOptionsMenu";
import feedStyles from "@/components/Feed/page.module.css";
import { useViewerProfile } from "@/lib/hooks/useViewerProfile";
import { useFeedActions } from "@/lib/hooks/useFeedActions";
import {
  clearGlobalBookmarkUnreadBadge,
  mergeGlobalBookmarkSummary,
  setGlobalBookmarkSummary,
  toggleAdBookmarkPinShared,
  toggleAdBookmarkShared,
  useBookmarkSummary,
} from "@/lib/hooks/useBookmarks";
import FeedSkeleton from "@/components/ui/FeedSkeleton";
import styles from "./BookmarksFeed.module.css";
import {
  BookmarkItemFooter,
  BookmarkPinnedBanner,
  isBookmarkEffectivelyPinned,
  parsePinTimestamp,
  type BookmarkedAdRecord,
} from "./BookmarkFeedItem";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  BookmarksEmptyState,
  BookmarksErrorState,
  BookmarksHeader,
  BookmarksLoadMoreFooter,
} from "./BookmarksFeedStates";

interface BookmarksFeedProps {
  userEmail: string;
  initialProfile: any;
  onBackToFeed: () => void;
  onEarnSuccess?: (amount?: number, newBalance?: number, newClicks?: number) => void;
  onMutualSuccess?: () => void;
}

interface RemovedBookmarkEntry {
  item: BookmarkedAdRecord;
  index: number;
}

export const MAX_PINNED_BOOKMARKS = 3;

export function getBookmarkNaturalSortMs(ad: BookmarkedAdRecord): number {
  const bmMs = ad?.bookmarked_at ? Date.parse(String(ad.bookmarked_at)) : NaN;
  const msgMs = ad?.bookmark_message?.created_at
    ? Date.parse(String(ad.bookmark_message.created_at))
    : NaN;
  const validBm = Number.isFinite(bmMs) ? bmMs : 0;
  const validMsg = Number.isFinite(msgMs) ? msgMs : 0;
  return Math.max(validBm, validMsg);
}

export function sortBookmarksWithPins(ads: BookmarkedAdRecord[]): BookmarkedAdRecord[] {
  return [...ads].sort((a, b) => {
    const aPinTs = a.is_pinned && a.pinned_at ? parsePinTimestamp(String(a.pinned_at)) : null;
    const bPinTs = b.is_pinned && b.pinned_at ? parsePinTimestamp(String(b.pinned_at)) : null;
    const aPinned = Boolean(a.is_pinned) && aPinTs !== null;
    const bPinned = Boolean(b.is_pinned) && bPinTs !== null;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (aPinned && bPinned && aPinTs && bPinTs) {
      if (bPinTs.sec !== aPinTs.sec) return bPinTs.sec - aPinTs.sec;
      if (bPinTs.micros !== aPinTs.micros) return bPinTs.micros - aPinTs.micros;
      return String(b.id || "").localeCompare(String(a.id || ""));
    }
    const sortDiff = getBookmarkNaturalSortMs(b) - getBookmarkNaturalSortMs(a);
    if (sortDiff !== 0) return sortDiff;
    return String(b.id || "").localeCompare(String(a.id || ""));
  });
}

export function applyBookmarkPinChange(
  ads: BookmarkedAdRecord[],
  adId: string,
  pinned: boolean,
  pinnedAt: string | null
): BookmarkedAdRecord[] {
  const cleanId = String(adId || "").trim();
  if (!cleanId) return ads;
  const updated = ads.map((item) =>
    String(item.id) === cleanId
      ? {
          ...item,
          is_pinned: pinned,
          pinned_at: pinned ? pinnedAt : null,
        }
      : item
  );
  return sortBookmarksWithPins(updated);
}

function getPinnedPreviewLabel(ad: BookmarkedAdRecord): string {
  const candidate =
    String(ad.custom_brand_name || "").trim() ||
    String(ad.product_name || "").trim() ||
    String(ad.ad_content || "").replace(/\s+/g, " ").trim();
  if (!candidate) return "Saved bookmark";
  return candidate.length > 52 ? `${candidate.slice(0, 52).trimEnd()}...` : candidate;
}

export function restoreRemovedBookmarkEntries(
  prev: BookmarkedAdRecord[],
  entries: RemovedBookmarkEntry[]
): BookmarkedAdRecord[] {
  if (!Array.isArray(entries) || entries.length === 0) return prev;
  const existingIds = new Set(prev.map((item) => String(item.id)));
  const toRestore = entries
    .filter((entry) => entry?.item && !existingIds.has(String(entry.item.id)))
    .sort((a, b) => a.index - b.index);
  if (toRestore.length === 0) return prev;
  const next = [...prev];
  for (const entry of toRestore) {
    const insertAt = Math.min(Math.max(0, entry.index), next.length);
    next.splice(insertAt, 0, entry.item);
  }
  return next;
}

export function collectAdvertiserBookmarkIds(
  ads: BookmarkedAdRecord[],
  adId: string,
  advertiserKeyOrEmail?: string,
  reportType?: AdReportType
): string[] {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId) return [];
  if (reportType !== "advertiser") return [cleanAdId];

  const targetAd = ads.find((item) => String(item.id) === cleanAdId);
  const tokens = new Set<string>();
  const addToken = (raw: unknown) => {
    const val = String(raw || "").toLowerCase().trim();
    if (val) tokens.add(val);
  };
  addToken(advertiserKeyOrEmail);
  addToken(targetAd?.publisher_key);
  addToken(targetAd?.user_email);

  const matched = ads
    .filter((item) => {
      const itemId = String(item.id);
      if (itemId === cleanAdId) return true;
      if (tokens.size === 0) return false;
      const pubKey = String(item.publisher_key || "").toLowerCase().trim();
      const email = String(item.user_email || "").toLowerCase().trim();
      return (Boolean(pubKey) && tokens.has(pubKey)) || (Boolean(email) && tokens.has(email));
    })
    .map((item) => String(item.id));

  return matched.length > 0 ? matched : [cleanAdId];
}

interface BookmarkVirtualRowProps {
  index: number;
  start: number;
  zIndex: number;
  measureElement: (node: Element | null) => void;
  children: React.ReactNode;
}

function BookmarkVirtualRow({
  index,
  start,
  zIndex,
  measureElement,
  children,
}: BookmarkVirtualRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  const attachRef = useCallback(
    (el: HTMLDivElement | null) => {
      rowRef.current = el;
      if (el) {
        el.style.setProperty("--row-y", `${Math.round(start)}px`);
        el.style.setProperty("--row-z", String(zIndex));
      }
      measureElement(el);
    },
    [measureElement, start, zIndex]
  );

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    el.style.setProperty("--row-y", `${Math.round(start)}px`);
    el.style.setProperty("--row-z", String(zIndex));
  }, [start, zIndex]);

  return (
    <div ref={attachRef} data-index={index} className={feedStyles.virtualRow}>
      {children}
    </div>
  );
}

export default function BookmarksFeed({
  userEmail,
  initialProfile,
  onBackToFeed,
  onEarnSuccess,
  onMutualSuccess,
}: BookmarksFeedProps) {
  const { t } = useI18n();
  const [ads, setAds] = useState<BookmarkedAdRecord[]>([]);
  const [profiles, setProfiles] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [removingIds, setRemovingIds] = useState<Set<string>>(() => new Set());
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
  const [hiddenPinnedIds, setHiddenPinnedIds] = useState<string[]>([]);
  const [pinLimitPrompt, setPinLimitPrompt] = useState<string | null>(null);
  const [pitchingId, setPitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pitchNotice, setPitchNotice] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const parentRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const adsRef = useRef<BookmarkedAdRecord[]>(ads);
  adsRef.current = ads;
  const hiddenPinnedIdsRef = useRef<string[]>(hiddenPinnedIds);
  hiddenPinnedIdsRef.current = hiddenPinnedIds;
  const removingIdsRef = useRef<Set<string>>(new Set());
  const pinningIdsRef = useRef<Set<string>>(new Set());
  const externalRemovedAtSeqRef = useRef<Map<string, number>>(new Map());
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const loadMoreInFlightRef = useRef(false);

  const { totalBookmarks: summaryTotalBookmarks } = useBookmarkSummary();
  const totalCount =
    summaryTotalBookmarks > 0 ? Math.max(summaryTotalBookmarks, ads.length) : ads.length;

  const pinnedAds = useMemo(
    () =>
      sortBookmarksWithPins(ads.filter((item) => isBookmarkEffectivelyPinned(item))),
    [ads]
  );

  const unresolvedPinnedIds = useMemo(() => {
    if (hiddenPinnedIds.length === 0) return [];
    const visibleIds = new Set(pinnedAds.map((item) => String(item.id)));
    return hiddenPinnedIds.filter((id) => !visibleIds.has(id));
  }, [hiddenPinnedIds, pinnedAds]);

  const effectivePinnedCount = pinnedAds.length + unresolvedPinnedIds.length;

  const pinRankById = useMemo(() => {
    const map = new Map<string, number>();
    pinnedAds.forEach((item, idx) => {
      map.set(String(item.id), idx + 1);
    });
    return map;
  }, [pinnedAds]);

  const {
    viewerProfile,
    setViewerProfile,
    updateBalance,
    incrementClicks,
    addMutual,
    suspendAccount,
  } = useViewerProfile(userEmail, initialProfile);

  const {
    seenAds,
    setSeenAds,
    earnedAds,
    setEarnedAds,
    processingAds,
    handleAdSeen,
    handleAdEarn,
    handleAdMutual,
    handleShare,
  } = useFeedActions({
    userEmail,
    viewerProfile,
    setViewerProfile,
    updateBalance,
    incrementClicks,
    addMutual,
    suspendAccount,
    onEarnSuccess,
    onMutualSuccess,
  });

  const markAdSeenAndEarnedState = useCallback(
    (items: BookmarkedAdRecord[]) => {
      const preSeen = items.filter((a: any) => a?.is_seen || a?.is_earned).map((a) => String(a.id));
      const preEarned = items.filter((a: any) => a?.is_earned).map((a) => String(a.id));
      if (preSeen.length > 0) {
        setSeenAds((prev) => Array.from(new Set([...prev, ...preSeen])));
      }
      if (preEarned.length > 0) {
        setEarnedAds((prev) => Array.from(new Set([...prev, ...preEarned])));
      }
    },
    [setEarnedAds, setSeenAds]
  );

  const loadBookmarks = useCallback(
    async (isRefresh = false, opts?: { preservePinLimitPrompt?: boolean }) => {
      const seq = ++loadSeqRef.current;
      loadAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadMoreInFlightRef.current = false;
      setLoadingMore(false);

      const controller = new AbortController();
      loadAbortRef.current = controller;

      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      setLoadMoreError(null);
      try {
        const res = await fetch("/api/bookmarks?limit=20", {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== loadSeqRef.current || controller.signal.aborted) return;
        if (!res.ok || data?.success === false) {
          const fallbackMsg =
            res.status === 429 || res.status === 503
              ? "Bookmarks are temporarily busy. Please try again."
              : "Unable to load your bookmarks.";
          throw new Error(data?.error || fallbackMsg);
        }
        const rawAds: BookmarkedAdRecord[] = Array.isArray(data.ads) ? data.ads : [];
        const seenPageIds = new Set<string>();
        const nextAds = rawAds.filter((item) => {
          const idStr = String(item.id);
          if (seenPageIds.has(idStr)) return false;
          // Exclude items currently mid-removal or externally removed after this request started
          if (removingIdsRef.current.has(idStr)) return false;
          const extRemovedSeq = externalRemovedAtSeqRef.current.get(idStr);
          if (extRemovedSeq !== undefined && extRemovedSeq >= seq) return false;
          seenPageIds.add(idStr);
          return true;
        });
        markAdSeenAndEarnedState(nextAds);
        setAds(sortBookmarksWithPins(nextAds));
        if (!opts?.preservePinLimitPrompt) {
          setPinLimitPrompt(null);
          setHiddenPinnedIds([]);
        } else {
          const nextPinnedSet = new Set(
            nextAds.filter((a) => isBookmarkEffectivelyPinned(a)).map((a) => String(a.id))
          );
          setHiddenPinnedIds((prev) => prev.filter((id) => !nextPinnedSet.has(id)));
        }
        setProfiles(data.profiles && typeof data.profiles === "object" ? data.profiles : {});
        const pageNextCursor =
          typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
        const pageHasMore = Boolean(data.hasMore && pageNextCursor);
        setNextCursor(pageNextCursor);
        setHasMore(pageHasMore);

        const ids = Array.isArray(data.bookmarkedAdIds)
          ? data.bookmarkedAdIds.map((id: unknown) => String(id))
          : nextAds.map((a) => String(a.id));
        const hasAuthoritativeTotal =
          typeof data.totalBookmarks === "number" && Number.isFinite(data.totalBookmarks);
        if (pageHasMore) {
          // Do NOT pass guessed page length (e.g. 20) as totalBookmarks — preserve in-flight 50k summary count
          mergeGlobalBookmarkSummary(
            ids,
            0,
            hasAuthoritativeTotal ? Math.max(0, Number(data.totalBookmarks)) : undefined
          );
        } else {
          const resolvedTotal = hasAuthoritativeTotal
            ? Math.max(0, Number(data.totalBookmarks))
            : nextAds.length;
          setGlobalBookmarkSummary(ids, 0, resolvedTotal);
        }
        clearGlobalBookmarkUnreadBadge();
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== loadSeqRef.current || controller.signal.aborted) {
          return;
        }
        setError(err?.message || "Unable to load your bookmarks.");
      } finally {
        if (seq === loadSeqRef.current) {
          loadAbortRef.current = null;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [markAdSeenAndEarnedState]
  );

  const loadMoreBookmarks = useCallback(async () => {
    if (
      loading ||
      refreshing ||
      loadingMore ||
      loadMoreInFlightRef.current ||
      !hasMore ||
      !nextCursor
    ) {
      return;
    }
    const seq = loadSeqRef.current;
    loadMoreInFlightRef.current = true;
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await fetch(
        `/api/bookmarks?limit=20&cursor=${encodeURIComponent(nextCursor)}`,
        {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        }
      );
      const data = await res.json().catch(() => ({}));
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (!res.ok || data?.success === false) {
        const fallbackMsg =
          res.status === 429 || res.status === 503
            ? "Bookmarks are temporarily busy. Tap Load More Bookmarks to retry."
            : "Unable to load more bookmarks.";
        setLoadMoreError(data?.error || fallbackMsg);
        return;
      }
      const pageAds: BookmarkedAdRecord[] = Array.isArray(data.ads) ? data.ads : [];
      markAdSeenAndEarnedState(pageAds);
      setAds((prev) => {
        const existingIds = new Set(prev.map((item) => String(item.id)));
        const uniqueNew = pageAds.filter((item) => {
          const idStr = String(item.id);
          if (existingIds.has(idStr) || removingIdsRef.current.has(idStr)) return false;
          const extRemovedSeq = externalRemovedAtSeqRef.current.get(idStr);
          if (extRemovedSeq !== undefined && extRemovedSeq >= seq) return false;
          existingIds.add(idStr);
          return true;
        });
        const merged = [...prev, ...uniqueNew];
        return uniqueNew.some((item) => Boolean(item.is_pinned))
          ? sortBookmarksWithPins(merged)
          : merged;
      });
      if (data.profiles && typeof data.profiles === "object") {
        setProfiles((prev) => ({ ...prev, ...data.profiles }));
      }
      const pageNextCursor =
        typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
      setNextCursor(pageNextCursor);
      setHasMore(Boolean(data.hasMore && pageNextCursor));
    } catch (err: any) {
      if (err?.name === "AbortError" || seq !== loadSeqRef.current || controller.signal.aborted) {
        return;
      }
      setLoadMoreError(err?.message || "Unable to load more bookmarks.");
    } finally {
      if (seq === loadSeqRef.current) {
        loadMoreAbortRef.current = null;
        loadMoreInFlightRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [hasMore, loading, loadingMore, markAdSeenAndEarnedState, nextCursor, refreshing]);

  useEffect(() => {
    void loadBookmarks(false);
    return () => {
      loadSeqRef.current += 1;
      loadAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [loadBookmarks]);

  const virtualizer = useVirtualizer({
    count: ads.length,
    getScrollElement: () => parentRef.current?.parentElement || null,
    estimateSize: () => 520,
    getItemKey: useCallback((index: number) => ads[index]?.id || `bookmark-item-${index}`, [ads]),
    overscan: 3,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.start < (instance.scrollOffset ?? 0);

  const virtualItems = virtualizer.getVirtualItems();
  const visibleEndIndex = virtualItems[virtualItems.length - 1]?.index ?? -1;
  const totalSize = virtualizer.getTotalSize();

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (el) {
      el.style.setProperty("--grid-height", `${totalSize}px`);
    }
  }, [totalSize]);

  useEffect(() => {
    if (
      visibleEndIndex >= 0 &&
      hasMore &&
      nextCursor &&
      !loading &&
      !refreshing &&
      !loadingMore &&
      !loadMoreError &&
      visibleEndIndex >= ads.length - 4
    ) {
      void loadMoreBookmarks();
    }
  }, [
    visibleEndIndex,
    hasMore,
    nextCursor,
    loading,
    refreshing,
    loadingMore,
    loadMoreError,
    ads.length,
    loadMoreBookmarks,
  ]);

  useEffect(() => {
    if (!hasMore || !nextCursor || loading || refreshing || loadingMore || loadMoreError) {
      return;
    }
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const mainRoot = el.closest("main");
    const isScrollable = Boolean(
      mainRoot &&
        typeof window !== "undefined" &&
        /(auto|scroll)/i.test(window.getComputedStyle(mainRoot).overflowY || "")
    );
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMoreBookmarks();
        }
      },
      { root: isScrollable ? mainRoot : null, rootMargin: "200px 0px", threshold: 0.01 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, nextCursor, loading, refreshing, loadingMore, loadMoreError, loadMoreBookmarks]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBookmarkMutated = (e: Event) => {
      const detail = (e as CustomEvent<{ adId?: string; bookmarked?: boolean }>).detail;
      if (!detail?.adId) {
        void loadBookmarks(true);
        return;
      }
      if (detail.bookmarked === false) {
        const targetId = String(detail.adId);
        // Record against current request sequence so in-flight page loads cannot resurrect it
        externalRemovedAtSeqRef.current.set(targetId, loadSeqRef.current);
        const wasTrackedPinned =
          adsRef.current.some((item) => String(item.id) === targetId && isBookmarkEffectivelyPinned(item)) ||
          hiddenPinnedIdsRef.current.includes(targetId);
        if (wasTrackedPinned) {
          setPinLimitPrompt(null);
          setHiddenPinnedIds((prev) => prev.filter((id) => id !== targetId));
        }
        setAds((prev) => prev.filter((item) => String(item.id) !== targetId));
        return;
      }
      if (detail.bookmarked === true) {
        externalRemovedAtSeqRef.current.delete(String(detail.adId));
        // Reload cleanly (cancelling any stale in-flight request) so newly saved ad appears
        void loadBookmarks(true);
        return;
      }
      void loadBookmarks(true);
    };
    window.addEventListener("xea:bookmark-mutated", onBookmarkMutated);
    return () => window.removeEventListener("xea:bookmark-mutated", onBookmarkMutated);
  }, [loadBookmarks]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPollVoted = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          adId?: string;
          optionIndex?: number;
          counts?: number[];
          totalVotes?: number;
        }>
      ).detail;
      if (!detail?.adId || typeof detail.optionIndex !== "number") return;
      setAds((prev) =>
        prev.map((item) =>
          String(item.id) === String(detail.adId)
            ? {
                ...item,
                user_poll_vote: detail.optionIndex,
                poll_vote_counts: Array.isArray(detail.counts)
                  ? detail.counts
                  : item.poll_vote_counts,
                poll_total_votes:
                  typeof detail.totalVotes === "number"
                    ? detail.totalVotes
                    : item.poll_total_votes,
              }
            : item
        )
      );
    };
    window.addEventListener("xea:ad-poll-voted", onPollVoted);
    return () => window.removeEventListener("xea:ad-poll-voted", onPollVoted);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMutualAdded = (e: Event) => {
      const detail = (e as CustomEvent<{
        adId?: string;
        publisherKey?: string | null;
        publisherEmail?: string | null;
      }>).detail;
      if (!detail) return;
      const targetPubKey = detail.publisherKey ? String(detail.publisherKey).toLowerCase().trim() : "";
      const targetPubEmail = detail.publisherEmail ? String(detail.publisherEmail).toLowerCase().trim() : "";
      const targetAdId = detail.adId ? String(detail.adId) : "";
      setAds((prev) =>
        prev.map((item: any) => {
          const sameId = targetAdId && String(item.id) === targetAdId;
          const samePubKey =
            targetPubKey && String(item.publisher_key || "").toLowerCase().trim() === targetPubKey;
          const samePubEmail =
            targetPubEmail && String(item.user_email || "").toLowerCase().trim() === targetPubEmail;
          if (sameId || samePubKey || samePubEmail) {
            return { ...item, is_mutual: true, display_mutual_button: false };
          }
          return item;
        })
      );
    };
    window.addEventListener("xea:mutual-added", onMutualAdded);
    return () => window.removeEventListener("xea:mutual-added", onMutualAdded);
  }, []);

  const removeMultipleBookmarks = useCallback(async (rawIds: string[]) => {
    const ids = Array.from(
      new Set(
        rawIds
          .map((id) => String(id || "").trim())
          .filter((id) => id && !removingIdsRef.current.has(id))
      )
    );
    if (ids.length === 0) return;

    const idSet = new Set(ids);
    const removedEntries: RemovedBookmarkEntry[] = adsRef.current
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => idSet.has(String(item.id)));
    const removedAnyPinned =
      removedEntries.some(({ item }) => isBookmarkEffectivelyPinned(item)) ||
      ids.some((id) => hiddenPinnedIdsRef.current.includes(id));

    if (removedAnyPinned) {
      setPinLimitPrompt(null);
      setHiddenPinnedIds((prev) => prev.filter((id) => !idSet.has(id)));
    }

    for (const id of ids) {
      removingIdsRef.current.add(id);
    }
    setRemovingIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    setAds((prev) => prev.filter((item) => !idSet.has(String(item.id))));

    try {
      // Execute multi-item removals (e.g. Block & report Advertiser) sequentially to keep
      // summary decrements ordered and avoid bursting the 40 req/min POST rate limit.
      const outcomes: Array<{ id: string; result: Awaited<ReturnType<typeof toggleAdBookmarkShared>> }> = [];
      for (const id of ids) {
        const result = await toggleAdBookmarkShared(id, "remove");
        outcomes.push({ id, result });
      }
      const failedIds = new Set(
        outcomes.filter((entry) => !entry.result.success).map((entry) => entry.id)
      );
      if (failedIds.size > 0) {
        const failedEntries = removedEntries.filter((entry) =>
          failedIds.has(String(entry.item.id))
        );
        // Functional rollback re-inserts only the failed items, preserving concurrent edits/pages
        setAds((prev) => restoreRemovedBookmarkEntries(prev, failedEntries));
      }
    } finally {
      for (const id of ids) {
        removingIdsRef.current.delete(id);
      }
      setRemovingIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  }, []);

  const scrollToTop = useCallback(() => {
    const scrollEl = parentRef.current?.parentElement;
    if (scrollEl && scrollEl.scrollHeight > scrollEl.clientHeight) {
      scrollEl.scrollTo?.({ top: 0, behavior: "smooth" });
    } else if (typeof window !== "undefined") {
      window.scrollTo?.({ top: 0, behavior: "smooth" });
    }
  }, []);

  const handleRemoveBookmark = useCallback(
    async (adId: string) => {
      await removeMultipleBookmarks([adId]);
    },
    [removeMultipleBookmarks]
  );

  const handleTogglePin = useCallback(
    async (adId: string, explicitAction?: "pin" | "unpin") => {
      const cleanId = String(adId || "").trim();
      if (!cleanId || pinningIdsRef.current.has(cleanId) || removingIdsRef.current.has(cleanId)) {
        return;
      }

      const targetAd = adsRef.current.find((item) => String(item.id) === cleanId);
      const targetIsPinned = isBookmarkEffectivelyPinned(targetAd);
      const desiredAction: "pin" | "unpin" =
        explicitAction ?? (targetIsPinned ? "unpin" : "pin");

      pinningIdsRef.current.add(cleanId);
      setPinningIds((prev) => {
        const next = new Set(prev);
        next.add(cleanId);
        return next;
      });

      try {
        const result = await toggleAdBookmarkPinShared(cleanId, desiredAction, {
          suppressToast: desiredAction === "unpin",
        });
        if (!result.success) {
          if (result.code === "PIN_LIMIT_REACHED") {
            setPinLimitPrompt(
              result.error ||
                t(
                  "bookmarks.pinLimitError",
                  "You can pin up to 3 bookmarks. Unpin one below to clear space for your next pin."
                )
            );
            const serverPinnedIds = Array.isArray(result.pinnedAdIds)
              ? result.pinnedAdIds.map((id) => String(id || "").trim()).filter(Boolean)
              : [];
            const localPinnedIds = new Set(
              adsRef.current
                .filter((item) => isBookmarkEffectivelyPinned(item))
                .map((item) => String(item.id))
            );
            const missingIds = serverPinnedIds.filter((id) => !localPinnedIds.has(id));
            if (missingIds.length > 0) {
              setHiddenPinnedIds(missingIds);
              void loadBookmarks(true, { preservePinLimitPrompt: true });
            } else {
              setHiddenPinnedIds([]);
            }
            scrollToTop();
          } else if (result.code === "NOT_BOOKMARKED" || result.code === "AD_EXPIRED") {
            if (targetIsPinned || hiddenPinnedIdsRef.current.includes(cleanId)) {
              setPinLimitPrompt(null);
              setHiddenPinnedIds((prev) => prev.filter((id) => id !== cleanId));
            }
            setAds((prev) => prev.filter((item) => String(item.id) !== cleanId));
            if (result.error) setPitchNotice(result.error);
          } else if (result.code !== "IN_FLIGHT" && result.error) {
            setPitchNotice(result.error);
          }
          return;
        }

        const nextPinned = Boolean(result.pinned);
        if (nextPinned && !result.pinnedAt) {
          // Never fabricate a client-clock timestamp; fetch authoritative DB order instead.
          setPinLimitPrompt(null);
          setHiddenPinnedIds((prev) => prev.filter((id) => id !== cleanId));
          void loadBookmarks(true);
          scrollToTop();
          return;
        }

        const nextPinnedAt = nextPinned ? result.pinnedAt || null : null;
        if (targetAd) {
          setAds((prev) => applyBookmarkPinChange(prev, cleanId, nextPinned, nextPinnedAt));
        }

        if (!nextPinned) {
          setPinLimitPrompt(null);
          setHiddenPinnedIds((prev) => prev.filter((id) => id !== cleanId));
          setPitchNotice(
            typeof result.pinnedCount === "number"
              ? `${t("bookmarks.unpinnedSpaceCleared", "Unpinned bookmark. Space cleared for your next pin.")} (${result.pinnedCount}/${result.maxPins ?? MAX_PINNED_BOOKMARKS})`
              : t(
                  "bookmarks.unpinnedSpaceCleared",
                  "Unpinned bookmark. Space cleared for your next pin."
                )
          );
        } else {
          setPinLimitPrompt(null);
          setHiddenPinnedIds((prev) => prev.filter((id) => id !== cleanId));
          scrollToTop();
        }
      } finally {
        pinningIdsRef.current.delete(cleanId);
        setPinningIds((prev) => {
          const next = new Set(prev);
          next.delete(cleanId);
          return next;
        });
      }
    },
    [loadBookmarks, scrollToTop, t]
  );

  const handleRequestPitch = useCallback(async (adId: string) => {
    setPitchingId(adId);
    setPitchNotice(null);
    try {
      const res = await fetch("/api/bookmarks/pitch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "request", adId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success !== false && data?.request) {
        setAds((prev) =>
          prev.map((item) =>
            String(item.id) === String(adId)
              ? { ...item, pitch_request: data.request }
              : item
          )
        );
        setPitchNotice(
          data.alreadyRequested
            ? "Pitch already requested for this offer."
            : "Pitch requested. The advertiser can now send one tailored offer."
        );
      } else {
        setPitchNotice(String(data?.error || "Could not request a pitch right now."));
      }
    } catch {
      setPitchNotice("Could not send pitch request. Please try again.");
    } finally {
      setPitchingId(null);
    }
  }, []);

  const handleDismiss = useCallback(
    async (adId: string, advertiserKeyOrEmail?: string, reportType?: AdReportType) => {
      const matchingIds = collectAdvertiserBookmarkIds(
        adsRef.current,
        adId,
        advertiserKeyOrEmail,
        reportType
      );
      await removeMultipleBookmarks(matchingIds);
    },
    [removeMultipleBookmarks]
  );

  return (
    <div ref={parentRef} className={`${feedStyles.feedContainer} ${styles.container}`}>
      <BookmarksHeader
        subtitle={t("bookmarks.subtitle", "Action Required!")}
        count={totalCount}
        refreshing={refreshing}
        onRefresh={() => void loadBookmarks(true)}
        onBackToFeed={onBackToFeed}
      />

      {pitchNotice && (
        <div className={styles.pitchNoticeBar} role="status" aria-live="polite">
          <span>{pitchNotice}</span>
          <button
            type="button"
            className={styles.pitchNoticeClose}
            onClick={() => setPitchNotice(null)}
            aria-label="Dismiss notice"
          >
            Dismiss
          </button>
        </div>
      )}

      {(effectivePinnedCount > 0 || pinLimitPrompt) && (
        <section
          className={`${styles.pinnedManagerBar} ${pinLimitPrompt ? styles.pinnedManagerBarAlert : ""}`}
          aria-label="Pinned bookmarks"
        >
          <div className={styles.pinnedManagerHeader}>
            <span className={styles.pinnedManagerTitle}>
              <Pin size={13} aria-hidden="true" />
              <span>
                {t("bookmarks.pinned", "Pinned")} ({effectivePinnedCount}/{MAX_PINNED_BOOKMARKS})
              </span>
            </span>
            <span className={styles.pinnedManagerHint}>
              {t("bookmarks.pinNewestHint", "Newest pin appears at the top")}
            </span>
          </div>
          {pinLimitPrompt && (
            <div className={styles.pinLimitAlertRow} role="alert">
              <span>{pinLimitPrompt}</span>
              <button
                type="button"
                className={styles.pitchNoticeClose}
                onClick={() => setPinLimitPrompt(null)}
                aria-label="Dismiss pin limit alert"
              >
                Dismiss
              </button>
            </div>
          )}
          {(pinnedAds.length > 0 || unresolvedPinnedIds.length > 0) && (
            <div className={styles.pinnedSlotList}>
              {pinnedAds.map((pinnedItem, idx) => {
                const pId = String(pinnedItem.id);
                const busy = pinningIds.has(pId);
                return (
                  <div key={`pinned-slot-${pId}`} className={styles.pinnedSlotRow}>
                    <span className={styles.pinnedSlotRank}>#{idx + 1}</span>
                    <span className={styles.pinnedSlotLabel}>
                      {getPinnedPreviewLabel(pinnedItem)}
                    </span>
                    <button
                      type="button"
                      disabled={busy || removingIds.has(pId)}
                      onClick={() => void handleTogglePin(pId, "unpin")}
                      className={styles.pinnedSlotClearBtn}
                      aria-label={`${t("bookmarks.unpin", "Unpin")} #${idx + 1}`}
                    >
                      <PinOff size={12} aria-hidden="true" />
                      <span>
                        {busy
                          ? t("bookmarks.pinClearing", "Clearing...")
                          : t("bookmarks.unpin", "Unpin")}
                      </span>
                    </button>
                  </div>
                );
              })}
              {unresolvedPinnedIds.map((pId, idx) => {
                const rank = pinnedAds.length + idx + 1;
                const busy = pinningIds.has(pId);
                return (
                  <div key={`pinned-slot-hidden-${pId}`} className={styles.pinnedSlotRow}>
                    <span className={styles.pinnedSlotRank}>#{rank}</span>
                    <span className={styles.pinnedSlotLabel}>
                      {t("bookmarks.pinUnavailable", "Pinned bookmark (unavailable)")}
                    </span>
                    <button
                      type="button"
                      disabled={busy || removingIds.has(pId)}
                      onClick={() => void handleTogglePin(pId, "unpin")}
                      className={styles.pinnedSlotClearBtn}
                      aria-label={`${t("bookmarks.unpin", "Unpin")} #${rank}`}
                    >
                      <PinOff size={12} aria-hidden="true" />
                      <span>
                        {busy
                          ? t("bookmarks.pinClearing", "Clearing...")
                          : t("bookmarks.unpin", "Unpin")}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {loading ? (
        <FeedSkeleton count={3} />
      ) : error ? (
        <BookmarksErrorState
          error={error}
          onRetry={() => void loadBookmarks(true)}
        />
      ) : ads.length === 0 ? (
        <BookmarksEmptyState onBackToFeed={onBackToFeed} />
      ) : (
        <>
          <div ref={gridRef} className={feedStyles.adGrid}>
            {virtualItems.map((virtualRow) => {
              const ad = ads[virtualRow.index];
              if (!ad) return null;
              return (
                <BookmarkVirtualRow
                  key={virtualRow.key || ad.id || virtualRow.index}
                  index={virtualRow.index}
                  start={virtualRow.start}
                  zIndex={ads.length - virtualRow.index}
                  measureElement={virtualizer.measureElement}
                >
                  <div className={styles.bookmarkCardWrapper}>
                    {isBookmarkEffectivelyPinned(ad) && (
                      <BookmarkPinnedBanner
                        rank={pinRankById.get(String(ad.id)) || 1}
                        adId={String(ad.id)}
                        isPinning={pinningIds.has(String(ad.id))}
                        isRemoving={removingIds.has(String(ad.id))}
                        onTogglePin={(id) => void handleTogglePin(id, "unpin")}
                      />
                    )}
                    <AdCard
                      ad={ad}
                      userEmail={userEmail}
                      advertiserProfiles={profiles}
                      isBookmarkView={true}
                      viewerProfile={viewerProfile}
                      seenAds={seenAds}
                      earnedAds={earnedAds}
                      processingAds={processingAds}
                      onAdEarn={handleAdEarn}
                      onAdMutual={handleAdMutual}
                      onMarkSeen={handleAdSeen}
                      onShare={handleShare}
                      onDismiss={handleDismiss}
                    />
                    <BookmarkItemFooter
                      ad={ad}
                      advertiserProfile={
                        (ad.publisher_key && profiles[ad.publisher_key]) ||
                        (ad.user_email ? profiles[ad.user_email.toLowerCase()] : null) ||
                        null
                      }
                      isRemoving={removingIds.has(String(ad.id))}
                      isPinning={pinningIds.has(String(ad.id))}
                      pinRank={pinRankById.get(String(ad.id)) || null}
                      isRequestingPitch={pitchingId === ad.id}
                      onTogglePin={(id) => void handleTogglePin(id)}
                      onRequestPitch={(id) => void handleRequestPitch(id)}
                      onRemoveBookmark={(id) => void handleRemoveBookmark(id)}
                    />
                  </div>
                </BookmarkVirtualRow>
              );
            })}
          </div>
          {hasMore && !loadMoreError && (
            <div ref={sentinelRef} aria-hidden="true" className={styles.scrollSentinel} />
          )}
          <BookmarksLoadMoreFooter
            hasMore={hasMore}
            loadingMore={loadingMore}
            loadMoreError={loadMoreError}
            onLoadMore={() => void loadMoreBookmarks()}
          />
        </>
      )}
    </div>
  );
}
