"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import { HighlightItem, Session } from "./types";
import { HighlightFilterTab, HighlightSortOption } from "./newsDashboardUtils";
import {
  fetchUserCampaignsShared,
  clearUserCampaignsCache,
  readUserCampaignsSyncCache,
  mergeMonotonicHighlightMetrics,
} from "@/lib/campaignsClient";
import { NoticeModalData } from "../MyAds/NoticeModal";
import { useMyNewsDerivedAndEvents } from "./useMyNewsDerivedAndEvents";

function mergeUniqueHighlights(existing: HighlightItem[], incoming: HighlightItem[]): HighlightItem[] {
  if (!incoming || incoming.length === 0) return existing;
  const map = new Map<string, HighlightItem>();
  for (const item of existing) map.set(String(item.id), item);
  for (const item of incoming) map.set(String(item.id), item);
  return Array.from(map.values());
}

export function useMyNewsDashboard(session: Session) {
  const [initialCached] = useState(() => readUserCampaignsSyncCache(session?.user?.email));

  const [reviewNews, setReviewNews] = useState<HighlightItem[]>(() => initialCached?.highlightsQueue || []);
  const [activeNews, setActiveNews] = useState<HighlightItem[]>(() => initialCached?.highlightsActive || []);
  const [activeNewsPage, setActiveNewsPage] = useState<number>(1);
  const [reviewNewsPage, setReviewNewsPage] = useState<number>(1);

  const [loading, setLoading] = useState<boolean>(() => !initialCached);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(
    () => initialCached?.highlightsNextCursor ?? initialCached?.nextCursor ?? null
  );
  const [hasMore, setHasMore] = useState<boolean>(
    () => Boolean(initialCached?.highlightsHasMore ?? initialCached?.hasMore)
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [noticeModal, setNoticeModal] = useState<NoticeModalData | null>(null);
  const [timeNow, setTimeNow] = useState(Date.now());

  const [activeTab, setActiveTab] = useState<HighlightFilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<HighlightSortOption>("newest");

  const [expandedSpecsMap, setExpandedSpecsMap] = useState<Record<string, boolean>>({});
  const [publishingHighlight, setPublishingHighlight] = useState<HighlightItem | null>(null);
  const [boosterHighlight, setBoosterHighlight] = useState<HighlightItem | null>(null);
  const [userWalletBalance, setUserWalletBalance] = useState<number>(0);
  const [userCountry, setUserCountry] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const silentInFlightRef = useRef(false);
  const lastSilentFetchAtRef = useRef(0);
  const hasLoadedExtraPagesRef = useRef(false);
  const inFlightActionRef = useRef<Set<string>>(new Set());

  const toggleSpecsDrawer = useCallback((id: string) => {
    setExpandedSpecsMap((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setTimeNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  const fetchNews = useCallback(
    async (bypassCache: boolean = false, silent: boolean = false) => {
      const email = session?.user?.email;
      if (!email) return;

      if (silent && silentInFlightRef.current) return;
      if (silent) {
        silentInFlightRef.current = true;
        lastSilentFetchAtRef.current = Date.now();
      }

      const seq = ++requestSeqRef.current;

      if (bypassCache && !silent) {
        setRefreshing(true);
      }

      try {
        const data = await fetchUserCampaignsShared(email, bypassCache);
        if (seq !== requestSeqRef.current) return;
        if (!data) {
          throw new Error("Unable to load highlights. Please try again.");
        }
        if (data.error) {
          throw new Error(data.error);
        }

        const reviewData: HighlightItem[] = data.highlightsQueue || [];
        const activeData: HighlightItem[] = data.highlightsActive || [];

        if (!silent) {
          hasLoadedExtraPagesRef.current = false;
        }

        setReviewNews((prev) => {
          const monotonicIncoming = mergeMonotonicHighlightMetrics(prev, reviewData);
          if (silent && hasLoadedExtraPagesRef.current && prev.length > reviewData.length) {
            const incomingIds = new Set(monotonicIncoming.map((h) => String(h.id)));
            const tail = prev.filter((h) => !incomingIds.has(String(h.id)));
            return [...monotonicIncoming, ...tail];
          }
          return monotonicIncoming;
        });

        setActiveNews((prev) => {
          const monotonicIncoming = mergeMonotonicHighlightMetrics(prev, activeData);
          if (silent && hasLoadedExtraPagesRef.current && prev.length > activeData.length) {
            const incomingIds = new Set(monotonicIncoming.map((h) => String(h.id)));
            const tail = prev.filter((h) => !incomingIds.has(String(h.id)));
            return [...monotonicIncoming, ...tail];
          }
          return monotonicIncoming;
        });

        if (!silent || !hasLoadedExtraPagesRef.current) {
          setNextCursor(data.highlightsNextCursor ?? data.nextCursor ?? null);
          setHasMore(Boolean(data.highlightsHasMore ?? data.hasMore));
        }
        setErrorMessage(null);
      } catch (err: any) {
        if (seq !== requestSeqRef.current) return;
        if (!silent) {
          setErrorMessage(err?.message || "Unable to load highlights. Please click Refresh.");
        }
      } finally {
        if (silent) {
          silentInFlightRef.current = false;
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

  const hasOpenModal = Boolean(publishingHighlight || boosterHighlight || noticeModal);

  useEffect(() => {
    if (!session?.user?.email || hasOpenModal) return;

    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetchNews(true, true);
    }, 30_000);

    const triggerVisibleSilentRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (Date.now() - lastSilentFetchAtRef.current < 5_000) return;
      void fetchNews(true, true);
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
  }, [session?.user?.email, hasOpenModal, fetchNews]);

  const loadMoreNews = useCallback(async () => {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/campaigns?cursor=${encodeURIComponent(nextCursor)}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Failed to load more highlights (${res.status})`);
      }
      hasLoadedExtraPagesRef.current = true;
      if (Array.isArray(data.highlightsQueue)) {
        setReviewNews((prev) => mergeUniqueHighlights(prev, mergeMonotonicHighlightMetrics(prev, data.highlightsQueue)));
      }
      if (Array.isArray(data.highlightsActive)) {
        setActiveNews((prev) => mergeUniqueHighlights(prev, mergeMonotonicHighlightMetrics(prev, data.highlightsActive)));
      }
      setNextCursor(data.highlightsNextCursor ?? data.nextCursor ?? null);
      setHasMore(Boolean(data.highlightsHasMore ?? data.hasMore));
      setErrorMessage(null);
    } catch (err: any) {
      setNoticeModal({
        title: "Pagination Notice",
        message: err?.message || "Could not load additional highlights at this time.",
      });
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, nextCursor, loadingMore]);

  useEffect(() => {
    if (session?.user?.email) {
      if (typeof window !== "undefined") {
        const requestedFilter = sessionStorage.getItem("paayh_mynews_filter_tab");
        if (
          requestedFilter === "pending" ||
          requestedFilter === "all" ||
          requestedFilter === "approved" ||
          requestedFilter === "active"
        ) {
          setActiveTab(requestedFilter as HighlightFilterTab);
          sessionStorage.removeItem("paayh_mynews_filter_tab");
          void fetchNews(true);
          return;
        }
      }
      void fetchNews();
    }
  }, [session?.user?.email, fetchNews]);

  const derived = useMyNewsDerivedAndEvents({
    userEmail: session?.user?.email,
    reviewNews,
    activeNews,
    setReviewNews,
    setActiveTab,
    setNoticeModal,
    setUserWalletBalance,
    setUserCountry,
    searchQuery,
    sortBy,
    activeTab,
    timeNow,
    fetchNews,
  });

  const handleTogglePause = async (item: HighlightItem) => {
    if (inFlightActionRef.current.has(item.id)) return;

    const trimmedStmt = (item.admin_statement || "").trim();
    const isActualAdminPauseNote =
      Boolean(trimmedStmt) &&
      !trimmedStmt.toUpperCase().startsWith("APPROVED:") &&
      !trimmedStmt.toUpperCase().startsWith("REJECTED:") &&
      !trimmedStmt.toUpperCase().startsWith("STATUS:") &&
      trimmedStmt !== "pending_review";

    if (isActualAdminPauseNote && item.is_paused) {
      setNoticeModal({
        title: "Highlight Paused by Admin",
        message: `This highlight is paused by administration: "${trimmedStmt}". Please follow the instruction provided.`,
      });
      return;
    }

    inFlightActionRef.current.add(item.id);
    const nextState = !item.is_paused;
    setActionLoadingId(item.id);

    setActiveNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: nextState } : n)));
    setReviewNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: nextState } : n)));

    try {
      const res = await fetch("/api/highlights/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ highlightId: item.id, isPaused: nextState }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActiveNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: !nextState } : n)));
        setReviewNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: !nextState } : n)));
        setNoticeModal({
          title: "Status Update",
          message: data.error || "Could not update highlight status.",
        });
      }
    } catch {
      setActiveNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: !nextState } : n)));
      setReviewNews((prev) => prev.map((n) => (n.id === item.id ? { ...n, is_paused: !nextState } : n)));
      setNoticeModal({
        title: "Update Failed",
        message: "Something went wrong, please try again.",
      });
    } finally {
      inFlightActionRef.current.delete(item.id);
      setActionLoadingId((prev) => (prev === item.id ? null : prev));
    }
  };

  const handleDeleteHighlight = (id: string) => {
    const isDraftInReview = reviewNews.some((h) => h.id === id);

    setNoticeModal({
      title: isDraftInReview ? "Delete Highlight Draft" : "Delete Highlight",
      message: isDraftInReview
        ? "Are you sure you want to delete this highlight? It will be removed permanently from your review queue."
        : "Are you sure you want to remove this highlight?",
      confirmText: "Delete",
      cancelText: "Not Now",
      isDestructive: true,
      onConfirm: async () => {
        try {
          const res = await fetch(`/api/highlights/delete?id=${encodeURIComponent(id)}`, { method: "DELETE" });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.error || "Failed to delete highlight");
          }
          setReviewNews((prev) => prev.filter((h) => h.id !== id));
          setActiveNews((prev) => prev.filter((h) => h.id !== id));
          clearUserCampaignsCache(session?.user?.email || "");
          setNoticeModal({
            title: "Highlight Deleted",
            message: "Your highlight has been removed.",
          });
        } catch (e: any) {
          setNoticeModal({
            title: "Notice",
            message: e?.message || "Failed to delete highlight.",
          });
        }
      },
    });
  };

  const handleEditHighlight = (id: string) => {
    if (typeof window !== "undefined") {
      sessionStorage.setItem("paayh_active_tab", "news");
      sessionStorage.setItem("paayh_edit_news_id", id);
      window.dispatchEvent(new CustomEvent("paayh_edit_news", { detail: { newsId: id } }));
      window.dispatchEvent(new Event("paayh_tab_change"));
    }
  };

  return {
    reviewNews,
    activeNews,
    activeNewsPage,
    setActiveNewsPage,
    reviewNewsPage,
    setReviewNewsPage,
    loading,
    refreshing,
    loadingMore,
    hasMore,
    loadMoreNews,
    errorMessage,
    actionLoadingId,
    noticeModal,
    setNoticeModal,
    timeNow,
    activeTab,
    setActiveTab,
    searchQuery,
    setSearchQuery,
    sortBy,
    setSortBy,
    expandedSpecsMap,
    toggleSpecsDrawer,
    publishingHighlight,
    setPublishingHighlight,
    boosterHighlight,
    setBoosterHighlight,
    userWalletBalance,
    userCountry,
    fetchNews,
    handleTogglePause,
    handleDeleteHighlight,
    handleEditHighlight,
    ...derived,
  };
}
