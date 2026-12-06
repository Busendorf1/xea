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
} from "@/lib/hooks/useBookmarks";
import FeedSkeleton from "@/components/ui/FeedSkeleton";
import styles from "./BookmarksFeed.module.css";
import { BookmarkItemFooter, type BookmarkedAdRecord } from "./BookmarkFeedItem";
import {
  BookmarksEmptyState,
  BookmarksErrorState,
  BookmarksHeader,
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
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const loadBookmarks = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/bookmarks", {
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        throw new Error(data?.error || "Unable to load your bookmarks.");
      }
      const nextAds: BookmarkedAdRecord[] = Array.isArray(data.ads) ? data.ads : [];
      const preSeen = nextAds.filter((a: any) => a?.is_seen || a?.is_earned).map((a) => String(a.id));
      const preEarned = nextAds.filter((a: any) => a?.is_earned).map((a) => String(a.id));
      if (preSeen.length > 0) {
        setSeenAds((prev) => Array.from(new Set([...prev, ...preSeen])));
      }
      if (preEarned.length > 0) {
        setEarnedAds((prev) => Array.from(new Set([...prev, ...preEarned])));
      }
      setAds(nextAds);
      setProfiles(data.profiles && typeof data.profiles === "object" ? data.profiles : {});
      const ids = Array.isArray(data.bookmarkedAdIds)
        ? data.bookmarkedAdIds.map((id: unknown) => String(id))
        : nextAds.map((a) => String(a.id));
      setGlobalBookmarkSummary(ids, 0);
      clearGlobalBookmarkUnreadBadge();
    } catch (err: any) {
      setError(err?.message || "Unable to load your bookmarks.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [setEarnedAds, setSeenAds]);

  useEffect(() => {
    void loadBookmarks(false);
  }, [loadBookmarks]);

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
      const targetPubKey = detail.publisherKey ? String(detail.publisherKey).trim() : "";
      const targetPubEmail = detail.publisherEmail ? String(detail.publisherEmail).toLowerCase().trim() : "";
      const targetAdId = detail.adId ? String(detail.adId) : "";
      setAds((prev) =>
        prev.map((item: any) => {
          const sameId = targetAdId && String(item.id) === targetAdId;
          const samePubKey = targetPubKey && String(item.publisher_key || "").trim() === targetPubKey;
          const samePubEmail =
            targetPubEmail && String(item.user_email || "").toLowerCase().trim() === targetPubEmail;
          if (sameId || samePubKey || samePubEmail) {
            return { ...item, is_mutual: true };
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
        count={ads.length}
        refreshing={refreshing}
        onRefresh={() => void loadBookmarks(true)}
        onBackToFeed={onBackToFeed}
      />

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
                  isRemoving={removingId === ad.id}
                  onRemoveBookmark={(id) => void handleRemoveBookmark(id)}
                />
              </div>
            </RevealOnScrollBookmarkItem>
          ))}
        </div>
      )}
    </div>
  );
}
