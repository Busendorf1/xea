"use client";

import { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { Ad, AnalyticsSeriesPoint, AnalyticsSummary, BookmarkRestrictionInfo, Session } from "./types";
import {
  fetchUserCampaignsShared,
  clearUserCampaignsCache,
  readUserCampaignsSyncCache,
  mergeMonotonicAdMetrics,
} from "@/lib/campaignsClient";
import { NoticeModalData } from "./NoticeModal";
import { shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import { useMyAdsDerivedAndRealtime } from "./useMyAdsDerivedAndRealtime";

export type FilterTab = "all" | "active" | "review" | "approved" | "paused" | "completed";
export type SortOption = "newest" | "views" | "clicks" | "bid";

export const ADS_PER_PAGE = 10;

function mergeUniqueById(existing: Ad[], incoming: Ad[]): Ad[] {
  if (!incoming || incoming.length === 0) return existing;
  const map = new Map<string, Ad>();
  for (const item of existing) map.set(String(item.id), item);
  for (const item of incoming) map.set(String(item.id), item);
  return Array.from(map.values());
}

export function useMyAdsDashboard(session: Session) {
  const [initialCached] = useState(() => readUserCampaignsSyncCache(session?.user?.email));

  const [reviewAds, setReviewAds] = useState<Ad[]>(() => initialCached?.adsQueue || []);
  const [activeAds, setActiveAds] = useState<Ad[]>(() => initialCached?.adsActive || []);
  const [activeAdsPage, setActiveAdsPage] = useState<number>(1);
  const [reviewAdsPage, setReviewAdsPage] = useState<number>(1);

  const [loading, setLoading] = useState<boolean>(() => !initialCached);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(
    () => initialCached?.adsNextCursor ?? initialCached?.nextCursor ?? null
  );
  const [hasMore, setHasMore] = useState<boolean>(
    () => Boolean(initialCached?.adsHasMore ?? initialCached?.hasMore)
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [timeNow, setTimeNow] = useState(Date.now());

  const [activeTab, setActiveTab] = useState<FilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortOption>("newest");

  const [reportsMap, setReportsMap] = useState<Record<string, number>>(() => initialCached?.reportsMap || {});
  const [escalatedReportsMap, setEscalatedReportsMap] = useState<Record<string, boolean>>(
    () => initialCached?.escalatedReportsMap || {}
  );
  const [dismissalsMap, setDismissalsMap] = useState<Record<string, number>>(() => initialCached?.dismissalsMap || {});
  const [advertiserBlockCount, setAdvertiserBlockCount] = useState<number>(() => initialCached?.advertiserBlockCount || 0);
  const [bookmarkRestriction, setBookmarkRestriction] = useState<BookmarkRestrictionInfo | null>(
    () => initialCached?.bookmarkRestriction ?? null
  );
  const [apiAnalyticsSeries, setApiAnalyticsSeries] = useState<AnalyticsSeriesPoint[] | null>(
    () => (Array.isArray(initialCached?.analyticsSeries) ? initialCached.analyticsSeries : null)
  );
  const [apiAnalyticsSummary, setApiAnalyticsSummary] = useState<AnalyticsSummary | null>(
    () =>
      initialCached?.analyticsSummary && typeof initialCached.analyticsSummary === "object"
        ? initialCached.analyticsSummary
        : null
  );
  const [adAnalyticsMap, setAdAnalyticsMap] = useState<Record<string, AnalyticsSeriesPoint[]>>(
    () => (initialCached?.adAnalyticsMap && typeof initialCached.adAnalyticsMap === "object" ? initialCached.adAnalyticsMap : {})
  );
  const [autoRefreshOverride, setAutoRefreshOverride] = useState<boolean | null>(null);

  const [expandedSpecsMap, setExpandedSpecsMap] = useState<Record<string, boolean>>({});
  const [boosterAd, setBoosterAd] = useState<Ad | null>(null);
  const [deliveryControlAd, setDeliveryControlAd] = useState<Ad | null>(null);
  const [publishingAd, setPublishingAd] = useState<Ad | null>(null);
  const [bookmarkReminderAd, setBookmarkReminderAd] = useState<Ad | null>(null);
  const [userWalletBalance, setUserWalletBalance] = useState<number>(0);
  const [userCountry, setUserCountry] = useState<string | null>(null);
  const [noticeModal, setNoticeModal] = useState<NoticeModalData | null>(null);
  const [ratingAdId, setRatingAdId] = useState<string | null>(null);
  const [ratedAdIds, setRatedAdIds] = useState<Set<string>>(() => {
    const initialSet = new Set<string>(Array.isArray(initialCached?.ratedAdIds) ? initialCached.ratedAdIds : []);
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("paayh_rated_ad_ids");
        if (stored) {
          for (const id of JSON.parse(stored)) initialSet.add(id);
        }
      } catch {}
    }
    return initialSet;
  });

  const requestSeqRef = useRef(0);
  const silentInFlightRef = useRef(false);
  const nonSilentInFlightCountRef = useRef(0);
  const lastSilentFetchAtRef = useRef(0);
  const lastAppliedCampaignsDataRef = useRef<any>(initialCached ?? null);
  const hasLoadedExtraPagesRef = useRef(false);
  const inFlightActionRef = useRef<Set<string>>(new Set());
  const loadMoreInFlightRef = useRef(false);
  const cancelInFlightRef = useRef<Set<string>>(new Set());

  const toggleSpecsDrawer = useCallback((adId: string) => {
    setExpandedSpecsMap((prev) => ({ ...prev, [adId]: !prev[adId] }));
  }, []);

  const hasCompletedCountdown = useMemo(
    () =>
      activeAds.some((ad) => !!ad.completed_at || ad.bookmark_moderation_notice?.action === "suspended") ||
      Boolean(bookmarkRestriction?.restricted && !bookmarkRestriction?.permanent),
    [activeAds, bookmarkRestriction]
  );

  useEffect(() => {
    if (!hasCompletedCountdown) return;
    const timer = setInterval(() => setTimeNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [hasCompletedCountdown]);

  const fetchAds = useCallback(
    async (
      bypassCache: boolean = false,
      silent: boolean = false,
      options?: { revalidate?: boolean }
    ) => {
      const email = session?.user?.email;
      if (!email) return;

      if (silent && (silentInFlightRef.current || nonSilentInFlightCountRef.current > 0)) return;
      lastSilentFetchAtRef.current = Date.now();
      if (silent) {
        silentInFlightRef.current = true;
      } else {
        nonSilentInFlightCountRef.current += 1;
      }

      const seq = ++requestSeqRef.current;

      if (bypassCache && !silent) {
        setRefreshing(true);
      }

      try {
        const campaignsRes = options
          ? await fetchUserCampaignsShared(email, bypassCache, options)
          : await fetchUserCampaignsShared(email, bypassCache);
        if (seq !== requestSeqRef.current) return;

        if (!campaignsRes) {
          throw new Error("Unable to load campaigns. Please try again.");
        }
        if (campaignsRes.error) {
          throw new Error(campaignsRes.error);
        }

        // Honor 304 Not Modified (same cached object reference) on background silent polls
        // without wiping UI state or triggering needless re-renders.
        if (silent && !bypassCache && campaignsRes === lastAppliedCampaignsDataRef.current) {
          setErrorMessage((prev) => (prev === null ? prev : null));
          return;
        }
        lastAppliedCampaignsDataRef.current = campaignsRes;

        const reviewData: Ad[] = campaignsRes.adsQueue || [];
        const activeData: Ad[] = campaignsRes.adsActive || [];

        if (!silent) {
          hasLoadedExtraPagesRef.current = false;
        }

        setReviewAds((prev) => {
          const monotonicIncoming = mergeMonotonicAdMetrics(prev, reviewData);
          if (silent && hasLoadedExtraPagesRef.current && prev.length > reviewData.length) {
            const incomingIds = new Set(monotonicIncoming.map((a) => String(a.id)));
            const tail = prev.filter((a) => !incomingIds.has(String(a.id)));
            return [...monotonicIncoming, ...tail];
          }
          return monotonicIncoming;
        });

        setActiveAds((prev) => {
          const monotonicIncoming = mergeMonotonicAdMetrics(prev, activeData);
          if (silent && hasLoadedExtraPagesRef.current && prev.length > activeData.length) {
            const incomingIds = new Set(monotonicIncoming.map((a) => String(a.id)));
            const tail = prev.filter((a) => !incomingIds.has(String(a.id)));
            return [...monotonicIncoming, ...tail];
          }
          return monotonicIncoming;
        });

        setReportsMap(campaignsRes.reportsMap || {});
        setEscalatedReportsMap(campaignsRes.escalatedReportsMap || {});
        setDismissalsMap(campaignsRes.dismissalsMap || {});
        setAdvertiserBlockCount(campaignsRes.advertiserBlockCount || 0);
        setBookmarkRestriction(campaignsRes.bookmarkRestriction ?? null);
        setApiAnalyticsSeries(
          Array.isArray(campaignsRes.analyticsSeries) ? campaignsRes.analyticsSeries : null
        );
        setApiAnalyticsSummary(
          campaignsRes.analyticsSummary && typeof campaignsRes.analyticsSummary === "object"
            ? campaignsRes.analyticsSummary
            : null
        );
        setAdAnalyticsMap(
          campaignsRes.adAnalyticsMap && typeof campaignsRes.adAnalyticsMap === "object"
            ? campaignsRes.adAnalyticsMap
            : {}
        );
        if (!silent || !hasLoadedExtraPagesRef.current) {
          setNextCursor(campaignsRes.adsNextCursor ?? campaignsRes.nextCursor ?? null);
          setHasMore(Boolean(campaignsRes.adsHasMore ?? campaignsRes.hasMore));
        }

        if (Array.isArray(campaignsRes.ratedAdIds) && campaignsRes.ratedAdIds.length > 0) {
          setRatedAdIds((prev) => {
            const merged = new Set([...prev, ...campaignsRes.ratedAdIds]);
            if (typeof window !== "undefined") {
              try {
                localStorage.setItem("paayh_rated_ad_ids", JSON.stringify(Array.from(merged)));
              } catch {}
            }
            return merged;
          });
        }
        setErrorMessage(null);
      } catch (err: any) {
        if (seq !== requestSeqRef.current) return;
        if (!silent) {
          console.error("Error in fetchAds:", err);
          setErrorMessage(err?.message || "Unable to load campaigns. Please click Refresh.");
        }
      } finally {
        if (silent) {
          silentInFlightRef.current = false;
        } else {
          nonSilentInFlightCountRef.current = Math.max(0, nonSilentInFlightCountRef.current - 1);
        }
        if (seq === requestSeqRef.current) {
          setLoading(false);
          if (!silent) {
            setRefreshing(false);
          }
        }
      }
    },
    [session?.user?.email]
  );

  const autoRefreshEnabled = autoRefreshOverride ?? activeAds.length > 0;
  const toggleAutoRefresh = useCallback(() => {
    setAutoRefreshOverride((prev) => {
      const current = prev ?? activeAds.length > 0;
      return !current;
    });
  }, [activeAds.length]);

  const hasOpenModal = Boolean(boosterAd || deliveryControlAd || publishingAd || noticeModal || ratingAdId);

  useEffect(() => {
    if (!session?.user?.email || !autoRefreshEnabled || hasOpenModal) return;

    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      void fetchAds(false, true, { revalidate: true });
    }, 30_000);

    const triggerVisibleSilentRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (Date.now() - lastSilentFetchAtRef.current < 5_000) return;
      void fetchAds(false, true, { revalidate: true });
    };

    if (typeof window !== "undefined") {
      window.addEventListener("focus", triggerVisibleSilentRefresh);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", triggerVisibleSilentRefresh);
    }

    return () => {
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", triggerVisibleSilentRefresh);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", triggerVisibleSilentRefresh);
      }
    };
  }, [session?.user?.email, autoRefreshEnabled, hasOpenModal, fetchAds]);

  const loadMoreAds = useCallback(async () => {
    if (!hasMore || !nextCursor || loadingMore || loadMoreInFlightRef.current) return;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/campaigns?cursor=${encodeURIComponent(nextCursor)}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Failed to load more campaigns (${res.status})`);
      }
      hasLoadedExtraPagesRef.current = true;
      if (Array.isArray(data.adsQueue) && data.adsQueue.length > 0) {
        setReviewAds((prev) => mergeUniqueById(prev, mergeMonotonicAdMetrics(prev, data.adsQueue)));
      }
      if (Array.isArray(data.adsActive) && data.adsActive.length > 0) {
        setActiveAds((prev) => mergeUniqueById(prev, mergeMonotonicAdMetrics(prev, data.adsActive)));
      }
      if (data.reportsMap && typeof data.reportsMap === "object" && Object.keys(data.reportsMap).length > 0) {
        setReportsMap((prev) => ({ ...prev, ...data.reportsMap }));
      }
      if (
        data.escalatedReportsMap &&
        typeof data.escalatedReportsMap === "object" &&
        Object.keys(data.escalatedReportsMap).length > 0
      ) {
        setEscalatedReportsMap((prev) => ({ ...prev, ...data.escalatedReportsMap }));
      }
      if (data.dismissalsMap && typeof data.dismissalsMap === "object" && Object.keys(data.dismissalsMap).length > 0) {
        setDismissalsMap((prev) => ({ ...prev, ...data.dismissalsMap }));
      }
      const returnedCursor = data.adsNextCursor ?? data.nextCursor ?? null;
      const returnedHasMore = Boolean(data.adsHasMore ?? data.hasMore);
      if (returnedCursor && returnedCursor === nextCursor) {
        setNextCursor(null);
        setHasMore(false);
      } else {
        setNextCursor(returnedCursor);
        setHasMore(Boolean(returnedHasMore && returnedCursor));
      }
      setErrorMessage(null);
    } catch (err: any) {
      setNoticeModal({
        title: "Pagination Notice",
        message: err?.message || "Could not load additional campaigns at this time.",
      });
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMore, nextCursor, loadingMore]);

  useEffect(() => {
    if (session?.user?.email) {
      if (typeof window !== "undefined") {
        const requestedFilter = sessionStorage.getItem("paayh_myads_filter_tab");
        if (
          requestedFilter === "review" ||
          requestedFilter === "all" ||
          requestedFilter === "approved" ||
          requestedFilter === "active"
        ) {
          setActiveTab(requestedFilter as FilterTab);
          sessionStorage.removeItem("paayh_myads_filter_tab");
          void fetchAds(true);
          return;
        }
      }
      void fetchAds();
    }
  }, [session?.user?.email, fetchAds]);

  const derived = useMyAdsDerivedAndRealtime({
    userEmail: session?.user?.email,
    reviewAds,
    activeAds,
    setReviewAds,
    setActiveTab,
    setNoticeModal,
    setUserWalletBalance,
    setUserCountry,
    searchQuery,
    sortBy,
    activeTab,
    timeNow,
    apiAnalyticsSeries,
    apiAnalyticsSummary,
    fetchAds,
  });

  const handleTogglePause = async (adId: string, currentPausedState: boolean, adminStatement?: string | null) => {
    if (inFlightActionRef.current.has(adId)) return;

    const trimmedStmt = (adminStatement || "").trim();
    const isActualAdminPauseNote =
      Boolean(trimmedStmt) &&
      !trimmedStmt.toUpperCase().startsWith("APPROVED:") &&
      !trimmedStmt.toUpperCase().startsWith("REJECTED:") &&
      !trimmedStmt.toUpperCase().startsWith("STATUS:") &&
      trimmedStmt !== "pending_review";

    if (currentPausedState && isActualAdminPauseNote) {
      setNoticeModal({
        title: "Campaign Notice",
        message: `This ad is paused by administration: "${trimmedStmt}". Please follow the instruction provided.`,
      });
      return;
    }

    inFlightActionRef.current.add(adId);
    setActionLoadingId(adId);
    const nextPausedState = !currentPausedState;
    setActiveAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: nextPausedState } : item)));
    setReviewAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: nextPausedState } : item)));

    try {
      const pauseKey =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `pause_${crypto.randomUUID()}`
          : `pause_${adId}_${Date.now()}`;
      const res = await fetch("/api/campaigns/pause", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": pauseKey,
        },
        body: JSON.stringify({ adId, isPaused: nextPausedState, idempotencyKey: pauseKey }),
      });

      const errData = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActiveAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: currentPausedState } : item)));
        setReviewAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: currentPausedState } : item)));
        setNoticeModal({
          title: "Status Update",
          message: errData.error || "Failed to update campaign state.",
        });
      }
    } catch (e: any) {
      setActiveAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: currentPausedState } : item)));
      setReviewAds((prev) => prev.map((item) => (item.id === adId ? { ...item, is_paused: currentPausedState } : item)));
      setNoticeModal({
        title: "Connection Notice",
        message: e?.message || "Could not update campaign status.",
      });
    } finally {
      inFlightActionRef.current.delete(adId);
      setActionLoadingId((prev) => (prev === adId ? null : prev));
    }
  };

  const handleShare = (adId: string) => {
    const targetAd = [...activeAds, ...reviewAds].find((a) => String(a.id) === String(adId));
    void shareAdToDeviceOrClipboard(
      targetAd || { id: adId },
      (message) => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message } }));
        }
      },
      () => {
        setNoticeModal({ title: "Share Notice", message: "Failed to copy link to clipboard." });
      }
    );
  };

  const handleEditAd = (adId: string) => {
    if (typeof window !== "undefined") {
      sessionStorage.setItem("paayh_active_tab", "adPage");
      sessionStorage.setItem("paayh_edit_ad_id", adId);
      window.dispatchEvent(new CustomEvent("paayh_edit_ad", { detail: { adId } }));
      window.dispatchEvent(new Event("paayh_tab_change"));
    }
  };

  const handleCancelAd = (adId: string) => {
    const isDraftInReview = reviewAds.some((a) => a.id === adId);
    const targetAd = [...activeAds, ...reviewAds].find((a) => a.id === adId);
    const bookmarkedCount = Math.max(0, Number(targetAd?.bookmark_count ?? 0));
    const isCompletedAd = Boolean(targetAd?.completed_at);

    setNoticeModal({
      title: isDraftInReview ? "Delete Campaign Draft" : isCompletedAd ? "Delete Campaign" : "Stop Campaign",
      message: isDraftInReview
        ? `Are you sure you want to delete this campaign? It will be removed permanently from your review queue${bookmarkedCount > 0 ? ` and all ${bookmarkedCount} bookmarked users saved for this ad will be cleared` : ", and all bookmarked users would be cleared"}.`
        : isCompletedAd
        ? `Are you sure you want to delete this completed campaign? All bookmarked users (${bookmarkedCount}) saved for this ad will be permanently cleared. To preserve bookmarks and settings, click Continue instead.`
        : `Are you sure you want to stop this live campaign? Delivery will cease immediately. Note: deleting a campaign clears all bookmarked users (${bookmarkedCount}), whereas continuing a completed ad preserves them.`,
      confirmText: isDraftInReview || isCompletedAd ? "Delete" : "Stop Campaign",
      cancelText: "Not Now",
      isDestructive: true,
      onConfirm: async () => {
        if (cancelInFlightRef.current.has(adId)) return;
        cancelInFlightRef.current.add(adId);
        try {
          const cancelKey =
            typeof crypto !== "undefined" && crypto.randomUUID
              ? `cancel_${crypto.randomUUID()}`
              : `cancel_${adId}_${Date.now()}`;
          const response = await fetch("/api/campaigns/cancel", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-idempotency-key": cancelKey,
            },
            body: JSON.stringify({ adId, idempotencyKey: cancelKey }),
          });

          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(data.error || "Failed to process cancellation");
          }

          setNoticeModal({
            title: isDraftInReview || isCompletedAd ? "Campaign Deleted" : "Campaign Stopped",
            message: isDraftInReview
              ? "Your campaign draft has been removed."
              : isCompletedAd
              ? "Your completed campaign and its bookmarks have been permanently removed."
              : "Delivery has ceased immediately.",
          });
          setReviewAds((prev) => prev.filter((a) => a.id !== adId));
          setActiveAds((prev) => prev.filter((a) => a.id !== adId));
          clearUserCampaignsCache(session?.user?.email || "");
          void fetchAds(true);
        } catch (e: any) {
          setNoticeModal({
            title: "Notice",
            message: e?.message || "An error occurred while deleting your campaign.",
          });
        } finally {
          cancelInFlightRef.current.delete(adId);
        }
      },
    });
  };

  const handleBookmarkMessageSent = useCallback(
    (adId: string, message: string, sentAt: string, recipientCount: number) => {
      setActiveAds((prev) =>
        prev.map((a) =>
          String(a.id) === String(adId)
            ? {
                ...a,
                bookmark_count: Math.max(Number(a.bookmark_count || 0), recipientCount),
                last_bookmark_message: message,
                last_bookmark_message_at: sentAt,
                reminder_sent_count: Math.max(0, Number(a.reminder_sent_count || 0)) + 1,
              }
            : a
        )
      );
      setBookmarkReminderAd(null);
      setNoticeModal({
        title: "Bookmark Reminder Sent",
        message: `Your sales follow-up message was queued for ${recipientCount} bookmarked ${recipientCount === 1 ? "user" : "users"}.`,
      });
      clearUserCampaignsCache(session?.user?.email || "");
    },
    [session?.user?.email]
  );

  const handleDeliveryControlUpdated = useCallback(
    (adId: string, updated: Partial<Ad>, message: string) => {
      setActiveAds((prev) =>
        prev.map((a) => (String(a.id) === String(adId) ? { ...a, ...updated } : a))
      );
      setNoticeModal({
        title: "Delivery Settings Updated",
        message,
      });
      clearUserCampaignsCache(session?.user?.email || "");
      void fetchAds(false, true, { revalidate: true });
    },
    [session?.user?.email, fetchAds]
  );

  return {
    reviewAds,
    activeAds,
    activeAdsPage,
    setActiveAdsPage,
    reviewAdsPage,
    setReviewAdsPage,
    loading,
    refreshing,
    loadingMore,
    hasMore,
    loadMoreAds,
    errorMessage,
    actionLoadingId,
    timeNow,
    activeTab,
    setActiveTab,
    searchQuery,
    setSearchQuery,
    sortBy,
    setSortBy,
    reportsMap,
    escalatedReportsMap,
    dismissalsMap,
    advertiserBlockCount,
    bookmarkRestriction,
    expandedSpecsMap,
    toggleSpecsDrawer,
    boosterAd,
    setBoosterAd,
    deliveryControlAd,
    setDeliveryControlAd,
    handleDeliveryControlUpdated,
    publishingAd,
    setPublishingAd,
    bookmarkReminderAd,
    setBookmarkReminderAd,
    handleBookmarkMessageSent,
    userWalletBalance,
    userCountry,
    noticeModal,
    setNoticeModal,
    ratingAdId,
    setRatingAdId,
    ratedAdIds,
    setRatedAdIds,
    fetchAds,
    handleTogglePause,
    handleShare,
    handleEditAd,
    handleCancelAd,
    ...derived,
    adAnalyticsMap,
    autoRefreshEnabled,
    toggleAutoRefresh,
  };
}
