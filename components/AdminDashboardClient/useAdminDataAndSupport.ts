"use client";

import React, { useEffect, useRef } from "react";
import type { AdminTab } from "./AdminLayoutAndCampaignTabs";
import { useAdminReportedAndDlqActions } from "./useAdminReportedAndDlqActions";
import { useAdminSupportAndNotifications } from "./useAdminSupportAndNotifications";
import type { AdminNotificationTarget } from "@/lib/targeting/behavioralSegmentDefs";
import { showAppleAlert } from "@/components/ui/AppleAlert";

export function useAdminDataAndSupport(params: {
  activeTab: AdminTab;
  setActiveTab: (t: AdminTab) => void;
  setLoading: (l: boolean) => void;
  setOverviewLoaded?: (loaded: boolean) => void;
  setRefreshing: (r: boolean) => void;
  setStats: (s: any) => void;
  users: any[];
  setUsers: (u: any[]) => void;
  usersPage: number;
  setUsersPage: (p: number) => void;
  usersLimit: number;
  setUsersCount: (c: number) => void;
  usersFilter?: string;
  pendingAds: any[];
  setPendingAds: (a: any[]) => void;
  pendingAdsPage: number;
  setPendingAdsPage: (p: number) => void;
  setPendingAdsCount: (c: number) => void;
  activeAds: any[];
  setActiveAds: (a: any[]) => void;
  activeAdsPage: number;
  setActiveAdsPage: (p: number) => void;
  setActiveAdsCount: (c: number) => void;
  pendingHighlights: any[];
  setPendingHighlights: (h: any[]) => void;
  pendingHighlightsPage: number;
  setPendingHighlightsPage: (p: number) => void;
  setPendingHighlightsCount: (c: number) => void;
  activeHighlights: any[];
  setActiveHighlights: (h: any[]) => void;
  activeHighlightsPage: number;
  setActiveHighlightsPage: (p: number) => void;
  setActiveHighlightsCount: (c: number) => void;
  reportedAds: any[];
  setReportedAds: (r: any[]) => void;
  reportedAdsPage: number;
  setReportedAdsPage: (p: number) => void;
  reportedAdsSearch: string;
  setReportedAdsSearch: (s: string) => void;
  setReportedAdsCount: (c: number) => void;
  setInspectLoading: (l: boolean) => void;
  setInspectingAd: (a: any) => void;
  adActionLoading: string | null;
  setAdActionLoading: (l: string | null) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  activeAdsFilter?: string;
  setDlqLoading: (l: boolean) => void;
  setDlqJobs: (j: any[]) => void;
  setDlqCount: (c: number) => void;
  setDlqActionStatus: (s: string) => void;
  helpTickets: any[];
  setHelpTickets: React.Dispatch<React.SetStateAction<any[]>>;
  helpTicketsPage: number;
  setHelpTicketsPage: React.Dispatch<React.SetStateAction<number>>;
  helpTicketSearch: string;
  setHelpTicketSearch: (s: string) => void;
  setHelpTicketsCount: (c: number) => void;
  setHelpTicketsHasMore?: (hasMore: boolean | undefined) => void;
  notificationTarget: AdminNotificationTarget;
  notificationTargetEmail: string;
  setNotificationTargetEmail: (s: string) => void;
  notificationTitle: string;
  setNotificationTitle: (s: string) => void;
  notificationMessage: string;
  setNotificationMessage: (s: string) => void;
  setNotificationLoading: (l: boolean) => void;
  setNotificationSuccessMsg: (s: string) => void;
  setNotificationErrorMsg: (s: string) => void;
}) {
  const {
    activeTab,
    setActiveTab,
    setLoading,
    setOverviewLoaded,
    setRefreshing,
    setStats,
    users,
    setUsers,
    usersPage,
    setUsersPage,
    usersLimit,
    setUsersCount,
    usersFilter = "",
    pendingAds,
    setPendingAds,
    pendingAdsPage,
    setPendingAdsPage,
    setPendingAdsCount,
    activeAds,
    setActiveAds,
    activeAdsPage,
    setActiveAdsPage,
    setActiveAdsCount,
    pendingHighlights,
    setPendingHighlights,
    pendingHighlightsPage,
    setPendingHighlightsPage,
    setPendingHighlightsCount,
    activeHighlights,
    setActiveHighlights,
    activeHighlightsPage,
    setActiveHighlightsPage,
    setActiveHighlightsCount,
    reportedAds,
    setReportedAds,
    reportedAdsPage,
    setReportedAdsPage,
    reportedAdsSearch,
    setReportedAdsSearch,
    setReportedAdsCount,
    setInspectLoading,
    setInspectingAd,
    adActionLoading,
    setAdActionLoading,
    searchQuery,
    setSearchQuery,
    activeAdsFilter = "all",
    setDlqLoading,
    setDlqJobs,
    setDlqCount,
    setDlqActionStatus,
    helpTickets,
    setHelpTickets,
    helpTicketsPage,
    setHelpTicketsPage,
    helpTicketSearch,
    setHelpTicketSearch,
    setHelpTicketsCount,
    setHelpTicketsHasMore,
    notificationTarget,
    notificationTargetEmail,
    setNotificationTargetEmail,
    notificationTitle,
    setNotificationTitle,
    notificationMessage,
    setNotificationMessage,
    setNotificationLoading,
    setNotificationSuccessMsg,
    setNotificationErrorMsg,
  } = params;

  const {
    fetchReportedAds,
    handleInspectAd,
    handleDeactivateReportedAd,
    handleBlockReportedAdvertiser,
    handleDismissReport,
    fetchDlqJobs,
    handleRetryDlqAll,
    handleRetryDlqSingle,
    handleClearDlqAll,
  } = useAdminReportedAndDlqActions({
    reportedAds,
    setReportedAds,
    reportedAdsPage,
    setReportedAdsCount,
    setLoading,
    setInspectLoading,
    setInspectingAd,
    adActionLoading,
    setAdActionLoading,
    reportedAdsSearch,
    setDlqLoading,
    setDlqJobs,
    setDlqCount,
    setDlqActionStatus,
  });

  const {
    fetchHelpTickets,
    handleCloseTicket,
    handleDeleteTicket,
    handleSendNotification,
  } = useAdminSupportAndNotifications({
    setLoading,
    helpTickets,
    setHelpTickets,
    helpTicketsPage,
    helpTicketSearch,
    setHelpTicketsCount,
    setHelpTicketsHasMore,
    notificationTarget,
    notificationTargetEmail,
    setNotificationTargetEmail,
    notificationTitle,
    setNotificationTitle,
    notificationMessage,
    setNotificationMessage,
    setNotificationLoading,
    setNotificationSuccessMsg,
    setNotificationErrorMsg,
  });

  const overviewSeqRef = useRef(0);
  const overviewAbortRef = useRef<AbortController | null>(null);
  const tabSeqRef = useRef(0);
  const tabAbortRef = useRef<AbortController | null>(null);
  const pendingAdsSeqRef = useRef(0);
  const pendingAdsAbortRef = useRef<AbortController | null>(null);
  const pendingHighlightsSeqRef = useRef(0);
  const pendingHighlightsAbortRef = useRef<AbortController | null>(null);
  const activeTabRef = useRef<AdminTab>(activeTab);
  activeTabRef.current = activeTab;

  useEffect(() => {
    return () => {
      overviewAbortRef.current?.abort();
      tabAbortRef.current?.abort();
      pendingAdsAbortRef.current?.abort();
      pendingHighlightsAbortRef.current?.abort();
    };
  }, []);

  const fetchOverviewStats = async (fresh = false) => {
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const seq = ++overviewSeqRef.current;

    try {
      const res = await fetch(`/api/admin/stats${fresh ? "?fresh=true" : ""}`, {
        cache: "no-store",
        signal: controller.signal,
      });

      if (seq !== overviewSeqRef.current) return;

      if (res.ok) {
        const statsData = await res.json();
        if (seq !== overviewSeqRef.current) return;
        const resolvedViews = Number(statsData.totalViews ?? statsData.totalSeen ?? 0) || 0;
        const resolvedCtaClicks = Number(statsData.totalCtaClicks ?? statsData.totalClicks ?? 0) || 0;
        const resolvedCtr = Number(statsData.ctr ?? statsData.clickRate ?? 0) || 0;
        const nextStats = {
          totalUsers: statsData.totalUsers || 0,
          monetizedUsers: statsData.monetizedUsers || 0,
          suspendedUsers: statsData.suspendedUsers || 0,
          totalBalance: statsData.totalBalance || 0,
          totalWithdrawal: statsData.totalWithdrawal || 0,
          pendingAdsCount: statsData.pendingAdsCount || 0,
          activeAdsCount: statsData.activeAdsCount || 0,
          pendingHighlightsCount: statsData.pendingHighlightsCount || 0,
          activeHighlightsCount: statsData.activeHighlightsCount || 0,
          totalViews: resolvedViews,
          totalSeen: resolvedViews,
          totalCtaClicks: resolvedCtaClicks,
          totalClicks: resolvedCtaClicks,
          totalPollVotes: Number(statsData.totalPollVotes ?? 0) || 0,
          totalMutuals: statsData.totalMutuals || 0,
          clickRate: resolvedCtr,
          ctr: resolvedCtr,
          totalFraudIntercepted: Number(statsData.totalFraudIntercepted || 0) || 0,
          totalAdSpend: Number(statsData.totalAdSpend || 0) || 0,
          reportedCount: statsData.reportedCount || 0,
          helpTicketsCount: statsData.helpTicketsCount || 0,
          pausedAdsCount: statsData.pausedAdsCount || 0,
        };
        setStats(nextStats);
        setOverviewLoaded?.(true);
        if (typeof window !== "undefined") {
          try {
            sessionStorage.setItem("paayh_admin_stats_cache", JSON.stringify(nextStats));
          } catch {}
        }
      } else {
        const errorData = await res.json().catch(() => null);
        if (seq !== overviewSeqRef.current) return;
        showAppleAlert(errorData?.error || `Failed to load overview stats (HTTP ${res.status}).`, "error");
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== overviewSeqRef.current) return;
      console.error("Error fetching overview stats:", e);
      showAppleAlert("Network error while loading overview stats.", "error");
    } finally {
      if (seq === overviewSeqRef.current) {
        setOverviewLoaded?.(true);
        if (activeTabRef.current === "overview") {
          setLoading(false);
        }
      }
    }
  };

  const fetchUsersTab = async (
    page: number,
    search: string,
    limit: number = usersLimit,
    fresh = false,
    filter = usersFilter,
    silent = false
  ) => {
    tabAbortRef.current?.abort();
    const controller = new AbortController();
    tabAbortRef.current = controller;
    const seq = ++tabSeqRef.current;

    if (!silent && users.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/users?page=${page}&limit=${limit}&search=${encodeURIComponent(search || "")}${
          filter ? `&filter=${encodeURIComponent(filter)}` : ""
        }${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (seq !== tabSeqRef.current) return;
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || `Failed to fetch admin users (${res.status})`);
      }
      const { users: resolvedUsers, count } = await res.json();
      if (seq !== tabSeqRef.current) return;

      setUsersCount(count || 0);
      setUsers(resolvedUsers || []);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== tabSeqRef.current) return;
      console.error("Error fetching users page:", e);
      showAppleAlert(e?.message || "Failed to load user accounts.", "error");
      if (users.length === 0) setUsers([]);
    } finally {
      if (seq === tabSeqRef.current && !silent) setLoading(false);
    }
  };

  const fetchPendingAdsTab = async (
    page: number,
    fresh = false,
    silent = false,
    options?: { isPrefetch?: boolean }
  ) => {
    const isPrefetch = Boolean(options?.isPrefetch);
    if (isPrefetch && activeTabRef.current === "ad-approvals") return;

    pendingAdsAbortRef.current?.abort();
    const controller = new AbortController();
    pendingAdsAbortRef.current = controller;
    const pendingSeq = ++pendingAdsSeqRef.current;

    let seq = 0;
    if (!silent) {
      tabAbortRef.current?.abort();
      tabAbortRef.current = controller;
      seq = ++tabSeqRef.current;
      if (pendingAds.length === 0) setLoading(true);
    }
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=ad-approvals&page=${page}&limit=10${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (pendingSeq !== pendingAdsSeqRef.current) return;
      if (isPrefetch && activeTabRef.current === "ad-approvals") return;
      if (!silent && seq !== tabSeqRef.current) return;
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || `Failed to fetch pending ads (HTTP ${res.status})`);
      }
      const json = await res.json();
      if (pendingSeq !== pendingAdsSeqRef.current) return;
      if (isPrefetch && activeTabRef.current === "ad-approvals") return;
      if (!silent && seq !== tabSeqRef.current) return;
      setPendingAds(json.data || []);
      setPendingAdsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || pendingSeq !== pendingAdsSeqRef.current) return;
      if (!silent && seq !== tabSeqRef.current) return;
      console.error("Error fetching pending ads:", e);
      if (!isPrefetch) showAppleAlert(e?.message || "Failed to load pending ads.", "error");
    } finally {
      if (!silent && seq === tabSeqRef.current) setLoading(false);
    }
  };

  const fetchActiveAdsTab = async (
    page: number,
    search: string,
    fresh = false,
    silent = false,
    filter = activeAdsFilter
  ) => {
    tabAbortRef.current?.abort();
    const controller = new AbortController();
    tabAbortRef.current = controller;
    const seq = ++tabSeqRef.current;

    if (!silent && activeAds.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=active-ads&page=${page}&limit=10&search=${encodeURIComponent(
          search || ""
        )}&filter=${encodeURIComponent(filter || "all")}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (seq !== tabSeqRef.current) return;
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || `Failed to fetch active ads (HTTP ${res.status})`);
      }
      const json = await res.json();
      if (seq !== tabSeqRef.current) return;
      setActiveAds(json.data || []);
      setActiveAdsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== tabSeqRef.current) return;
      console.error("Error fetching active ads:", e);
      showAppleAlert(e?.message || "Failed to load active ads.", "error");
    } finally {
      if (seq === tabSeqRef.current && !silent) setLoading(false);
    }
  };

  const fetchPendingHighlightsTab = async (
    page: number,
    fresh = false,
    silent = false,
    options?: { isPrefetch?: boolean }
  ) => {
    const isPrefetch = Boolean(options?.isPrefetch);
    if (isPrefetch && activeTabRef.current === "highlight-approvals") return;

    pendingHighlightsAbortRef.current?.abort();
    const controller = new AbortController();
    pendingHighlightsAbortRef.current = controller;
    const pendingSeq = ++pendingHighlightsSeqRef.current;

    let seq = 0;
    if (!silent) {
      tabAbortRef.current?.abort();
      tabAbortRef.current = controller;
      seq = ++tabSeqRef.current;
      if (pendingHighlights.length === 0) setLoading(true);
    }
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=highlight-approvals&page=${page}&limit=10${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (pendingSeq !== pendingHighlightsSeqRef.current) return;
      if (isPrefetch && activeTabRef.current === "highlight-approvals") return;
      if (!silent && seq !== tabSeqRef.current) return;
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || `Failed to fetch pending highlights (HTTP ${res.status})`);
      }
      const json = await res.json();
      if (pendingSeq !== pendingHighlightsSeqRef.current) return;
      if (isPrefetch && activeTabRef.current === "highlight-approvals") return;
      if (!silent && seq !== tabSeqRef.current) return;
      setPendingHighlights(json.data || []);
      setPendingHighlightsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || pendingSeq !== pendingHighlightsSeqRef.current) return;
      if (!silent && seq !== tabSeqRef.current) return;
      console.error("Error fetching pending highlights:", e);
      if (!isPrefetch) showAppleAlert(e?.message || "Failed to load pending highlights.", "error");
    } finally {
      if (!silent && seq === tabSeqRef.current) setLoading(false);
    }
  };

  const fetchActiveHighlightsTab = async (page: number, search: string, fresh = false, silent = false) => {
    tabAbortRef.current?.abort();
    const controller = new AbortController();
    tabAbortRef.current = controller;
    const seq = ++tabSeqRef.current;

    if (!silent && activeHighlights.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=active-highlights&page=${page}&limit=10&search=${encodeURIComponent(
          search || ""
        )}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (seq !== tabSeqRef.current) return;
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || `Failed to fetch active highlights (HTTP ${res.status})`);
      }
      const json = await res.json();
      if (seq !== tabSeqRef.current) return;
      setActiveHighlights(json.data || []);
      setActiveHighlightsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== tabSeqRef.current) return;
      console.error("Error fetching active highlights:", e);
      showAppleAlert(e?.message || "Failed to load active highlights.", "error");
    } finally {
      if (seq === tabSeqRef.current && !silent) setLoading(false);
    }
  };

  const prevTabRef = useRef<AdminTab>(activeTab);
  useEffect(() => {
    const isTabSwitch = prevTabRef.current !== activeTab;
    prevTabRef.current = activeTab;

    const hasActiveSearch =
      (activeTab === "accounts" && Boolean(searchQuery)) ||
      (activeTab === "active-ads" && Boolean(searchQuery)) ||
      (activeTab === "active-highlights" && Boolean(searchQuery)) ||
      (activeTab === "help-center" && Boolean(helpTicketSearch)) ||
      (activeTab === "reported-ads" && Boolean(reportedAdsSearch));

    const runTabFetch = () => {
      if (activeTab === "overview") {
        fetchOverviewStats();
      } else if (activeTab === "accounts") {
        fetchUsersTab(usersPage, searchQuery, usersLimit, false, usersFilter);
      } else if (activeTab === "ad-approvals") {
        fetchPendingAdsTab(pendingAdsPage);
      } else if (activeTab === "active-ads") {
        fetchActiveAdsTab(activeAdsPage, searchQuery, false, false, activeAdsFilter);
      } else if (activeTab === "highlight-approvals") {
        fetchPendingHighlightsTab(pendingHighlightsPage);
      } else if (activeTab === "active-highlights") {
        fetchActiveHighlightsTab(activeHighlightsPage, searchQuery);
      } else if (activeTab === "help-center") {
        // Pages > 0 are fetched by AdminHelpCenterTab via keyset cursor pagination.
        if (helpTicketsPage === 0) {
          fetchHelpTickets(0, helpTicketSearch);
        }
      } else if (activeTab === "reported-ads") {
        fetchReportedAds(reportedAdsPage, reportedAdsSearch);
      } else if (activeTab === "queues") {
        fetchDlqJobs();
      }
    };

    if (!isTabSwitch && hasActiveSearch) {
      const debounceTimer = setTimeout(runTabFetch, 220);
      return () => clearTimeout(debounceTimer);
    }

    runTabFetch();
  }, [
    activeTab,
    usersPage,
    usersLimit,
    usersFilter,
    pendingAdsPage,
    activeAdsPage,
    activeAdsFilter,
    pendingHighlightsPage,
    activeHighlightsPage,
    searchQuery,
    helpTicketsPage,
    helpTicketSearch,
    reportedAdsPage,
    reportedAdsSearch,
  ]);

  const pendingAdsLenRef = useRef(pendingAds.length);
  pendingAdsLenRef.current = pendingAds.length;
  const pendingHighlightsLenRef = useRef(pendingHighlights.length);
  pendingHighlightsLenRef.current = pendingHighlights.length;

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (activeTabRef.current !== "ad-approvals" && pendingAdsLenRef.current === 0) {
        void fetchPendingAdsTab(0, false, true, { isPrefetch: true });
      }
      if (activeTabRef.current !== "highlight-approvals" && pendingHighlightsLenRef.current === 0) {
        void fetchPendingHighlightsTab(0, false, true, { isPrefetch: true });
      }
    }, 800);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      pendingAdsAbortRef.current?.abort();
      pendingHighlightsAbortRef.current?.abort();
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    const dispatchTabRefresh = (tab: AdminTab) => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("paayh:admin-refresh", { detail: { tab } }));
      }
    };
    try {
      switch (activeTab) {
        case "overview":
          await fetchOverviewStats(true);
          break;
        case "accounts":
          await fetchUsersTab(usersPage, searchQuery, usersLimit, true, usersFilter, true);
          break;
        case "ad-approvals":
          await fetchPendingAdsTab(pendingAdsPage, true, true);
          break;
        case "active-ads":
          await fetchActiveAdsTab(activeAdsPage, searchQuery, true, true, activeAdsFilter);
          break;
        case "highlight-approvals":
          await fetchPendingHighlightsTab(pendingHighlightsPage, true, true);
          break;
        case "active-highlights":
          await fetchActiveHighlightsTab(activeHighlightsPage, searchQuery, true, true);
          break;
        case "help-center":
          if (helpTicketsPage === 0) {
            await fetchHelpTickets(0, helpTicketSearch, true, true);
          }
          dispatchTabRefresh("help-center");
          break;
        case "reported-ads":
          await fetchReportedAds(reportedAdsPage, reportedAdsSearch, true, true);
          break;
        case "queues":
          await fetchDlqJobs();
          break;
        case "market-intelligence":
        case "campaign-insights":
        case "traffic-analytics":
        case "agents-network":
        case "payout-management":
        case "master-statement":
        case "reconciliation":
        case "bookmark-messages":
        case "recovery":
          dispatchTabRefresh(activeTab);
          break;
        case "direct-post":
        case "ad-credits":
        case "send-notifications":
          dispatchTabRefresh(activeTab);
          break;
        default: {
          const _exhaustive: never = activeTab;
          void _exhaustive;
          await fetchOverviewStats(true);
          break;
        }
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleTabChange = (tab: AdminTab) => {
    tabAbortRef.current?.abort();
    pendingAdsAbortRef.current?.abort();
    pendingHighlightsAbortRef.current?.abort();
    pendingAdsSeqRef.current += 1;
    pendingHighlightsSeqRef.current += 1;
    tabSeqRef.current += 1;
    setLoading(false);
    setActiveTab(tab);
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        if (tab === "overview") {
          url.searchParams.delete("tab");
        } else {
          url.searchParams.set("tab", tab);
        }
        window.history.pushState({ adminTab: tab }, "", url.pathname + url.search);
      } catch {}
    }
    setSearchQuery("");
    setUsersPage(0);
    setPendingAdsPage(0);
    setActiveAdsPage(0);
    setPendingHighlightsPage(0);
    setActiveHighlightsPage(0);
    setHelpTicketsPage(0);
    setHelpTicketSearch("");
    setReportedAdsPage(0);
    setReportedAdsSearch("");
  };

  return {
    fetchOverviewStats,
    fetchUsersTab,
    handleInspectAd,
    handleDeactivateReportedAd,
    handleBlockReportedAdvertiser,
    handleDismissReport,
    handleRetryDlqAll,
    handleRetryDlqSingle,
    handleClearDlqAll,
    handleRefresh,
    handleTabChange,
    handleCloseTicket,
    handleDeleteTicket,
    handleSendNotification,
  };
}
