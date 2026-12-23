"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import AdCard from "@/components/ui/AdCard";
import feedStyles from "@/components/Feed/page.module.css";
import { useViewerProfile } from "@/lib/hooks/useViewerProfile";
import { useFeedActions } from "@/lib/hooks/useFeedActions";
import {
  clearGlobalBookmarkUnreadBadge,
  setGlobalBookmarkSummary,
  toggleAdBookmarkShared,
  useBookmarkSummary,
} from "@/lib/hooks/useBookmarks";
import FeedSkeleton from "@/components/ui/FeedSkeleton";
import styles from "./BookmarksFeed.module.css";
import { BookmarkItemFooter, type BookmarkedAdRecord } from "./BookmarkFeedItem";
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

function RevealOnScrollBookmarkItem({
  index,
  children,
}: {
  index: number;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [revealed, setRevealed] = useState(() => index < 2);

  useEffect(() => {
    if (index < 2) {
      setRevealed(true);
      return;
    }
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setRevealed(true);
      return;
    }
    const mainRoot = el.closest("main");
    const isScrollable = Boolean(
      mainRoot &&
        typeof window !== "undefined" &&
        /(auto|scroll)/i.test(window.getComputedStyle(mainRoot).overflowY || "")
    );
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setRevealed(true);
            observer.disconnect();
            break;
          }
        }
      },
      { root: isScrollable ? mainRoot : null, threshold: 0.04, rootMargin: "80px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [index]);

  return (
    <div
      ref={ref}
      className={`${styles.revealItem} ${revealed ? styles.revealItemVisible : ""}`}
    >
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
  const [ads, setAds] = useState<BookmarkedAdRecord[]>([]);
  const [profiles, setProfiles] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [pitchingId, setPitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pitchNotice, setPitchNotice] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const loadMoreInFlightRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const { bookmarkedIds: summaryBookmarkedIds, totalBookmarks: summaryTotalBookmarks } =
    useBookmarkSummary();
  const totalCount =
    summaryTotalBookmarks > 0 ? Math.max(summaryTotalBookmarks, ads.length) : ads.length;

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

  const loadBookmarks = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setLoadMoreError(null);
    try {
      const res = await fetch("/api/bookmarks?limit=20", {
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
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
        seenPageIds.add(idStr);
        return true;
      });
      markAdSeenAndEarnedState(nextAds);
      setAds(nextAds);
      setProfiles(data.profiles && typeof data.profiles === "object" ? data.profiles : {});
      const pageNextCursor =
        typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
      const pageHasMore = Boolean(data.hasMore && pageNextCursor);
      setNextCursor(pageNextCursor);
      setHasMore(pageHasMore);

      const ids = Array.isArray(data.bookmarkedAdIds)
        ? data.bookmarkedAdIds.map((id: unknown) => String(id))
        : nextAds.map((a) => String(a.id));
      const resolvedTotal =
        typeof data.totalBookmarks === "number"
          ? Math.max(0, Number(data.totalBookmarks))
          : pageHasMore
          ? Math.max(summaryTotalBookmarks, nextAds.length)
          : nextAds.length;
      const nextSummaryIds =
        !pageHasMore || summaryBookmarkedIds.size === 0
          ? ids
          : Array.from(new Set([...Array.from(summaryBookmarkedIds), ...ids]));
      setGlobalBookmarkSummary(nextSummaryIds, 0, resolvedTotal);
      clearGlobalBookmarkUnreadBadge();
    } catch (err: any) {
      setError(err?.message || "Unable to load your bookmarks.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [markAdSeenAndEarnedState, summaryBookmarkedIds, summaryTotalBookmarks]);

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
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await fetch(
        `/api/bookmarks?limit=20&cursor=${encodeURIComponent(nextCursor)}`,
        {
          cache: "no-store",
          credentials: "same-origin",
        }
      );
      const data = await res.json().catch(() => ({}));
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
          if (existingIds.has(idStr)) return false;
          existingIds.add(idStr);
          return true;
        });
        return [...prev, ...uniqueNew];
      });
      if (data.profiles && typeof data.profiles === "object") {
        setProfiles((prev) => ({ ...prev, ...data.profiles }));
      }
      const pageNextCursor =
        typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
      setNextCursor(pageNextCursor);
      setHasMore(Boolean(data.hasMore && pageNextCursor));
    } catch (err: any) {
      setLoadMoreError(err?.message || "Unable to load more bookmarks.");
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMore, loading, loadingMore, markAdSeenAndEarnedState, nextCursor, refreshing]);

  useEffect(() => {
    void loadBookmarks(false);
    // Initial mount load only; summary updates must not re-fetch page 1 automatically
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      if (!detail?.adId) return;
      if (detail.bookmarked === false) {
        setAds((prev) => prev.filter((item) => String(item.id) !== String(detail.adId)));
      } else if (detail.bookmarked === true) {
        void loadBookmarks(true);
      }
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

  const handleRemoveBookmark = useCallback(async (adId: string) => {
    setRemovingId(adId);
    const previousAds = ads;
    setAds((prev) => prev.filter((item) => String(item.id) !== String(adId)));
    const result = await toggleAdBookmarkShared(adId, "remove");
    if (!result.success) {
      setAds(previousAds);
    }
    setRemovingId(null);
  }, [ads]);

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
    async (adId: string) => {
      await handleRemoveBookmark(adId);
    },
    [handleRemoveBookmark]
  );

  return (
    <div className={`${feedStyles.feedContainer} ${styles.container}`}>
      <BookmarksHeader
        subtitle="Action Required!"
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
          <div className={feedStyles.adGrid}>
            {ads.map((ad, idx) => (
              <RevealOnScrollBookmarkItem key={ad.id} index={idx}>
                <div className={styles.bookmarkCardWrapper}>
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
                    isRemoving={removingId === ad.id}
                    isRequestingPitch={pitchingId === ad.id}
                    onRequestPitch={(id) => void handleRequestPitch(id)}
                    onRemoveBookmark={(id) => void handleRemoveBookmark(id)}
                  />
                </div>
              </RevealOnScrollBookmarkItem>
            ))}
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
