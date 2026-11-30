"use client";

import React, { useEffect, useRef } from "react";
import type { AdminTab } from "./AdminLayoutAndCampaignTabs";
import { useAdminReportedAndDlqActions } from "./useAdminReportedAndDlqActions";
import { useAdminSupportAndNotifications } from "./useAdminSupportAndNotifications";

export function useAdminDataAndSupport(params: {
  activeTab: AdminTab;
  setActiveTab: (t: AdminTab) => void;
  setLoading: (l: boolean) => void;
  setOverviewLoaded?: (loaded: boolean) => void;
  setRefreshing: (r: boolean) => void;
  setStats: (s: any) => void;
  setPendingSubscribersCount: (c: number) => void;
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
  replyText: string;
  setReplyText: (s: string) => void;
  setReplyingTicket: (t: any) => void;
  setReplyLoading: (l: boolean) => void;
  notificationTarget: "all" | "monetized" | "user";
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
    setPendingSubscribersCount,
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
    replyText,
    setReplyText,
    setReplyingTicket,
    setReplyLoading,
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
    handleReplyTicket,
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
    replyText,
    setReplyText,
    setReplyingTicket,
    setReplyLoading,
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
  const activeTabRef = useRef<AdminTab>(activeTab);
  activeTabRef.current = activeTab;

  useEffect(() => {
    return () => {
      overviewAbortRef.current?.abort();
      tabAbortRef.current?.abort();
    };
  }, []);

  const fetchOverviewStats = async (fresh = false) => {
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const seq = ++overviewSeqRef.current;

    try {
      const [res, subRes] = await Promise.all([
        fetch(`/api/admin/stats${fresh ? "?fresh=true" : ""}`, {
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/admin/subscribers?limit=1${fresh ? "&fresh=true" : ""}`, {
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
      ]);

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
      }

      if (subRes && subRes.ok) {
        const subData = await subRes.json().catch(() => null);
        if (seq !== overviewSeqRef.current) return;
        if (subData?.metrics && typeof subData.metrics.pending === "number") {
          setPendingSubscribersCount(subData.metrics.pending);
        }
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== overviewSeqRef.current) return;
      console.error("Error fetching overview stats:", e);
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
      if (users.length === 0) setUsers([]);
    } finally {
      if (seq === tabSeqRef.current && !silent) setLoading(false);
    }
  };

  const fetchPendingAdsTab = async (page: number, fresh = false, silent = false) => {
    let controller: AbortController | null = null;
    let seq = 0;
    if (!silent) {
      tabAbortRef.current?.abort();
      controller = new AbortController();
      tabAbortRef.current = controller;
      seq = ++tabSeqRef.current;
      if (pendingAds.length === 0) setLoading(true);
    }
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=ad-approvals&page=${page}&limit=10${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", ...(controller ? { signal: controller.signal } : {}) }
      );
      if (!silent && seq !== tabSeqRef.current) return;
      if (!res.ok) throw new Error("Failed to fetch pending ads");
      const json = await res.json();
      if (!silent && seq !== tabSeqRef.current) return;
      setPendingAds(json.data || []);
      setPendingAdsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || (!silent && seq !== tabSeqRef.current)) return;
      console.error("Error fetching pending ads:", e);
    } finally {
      if (!silent && seq === tabSeqRef.current) setLoading(false);
    }
  };

  const fetchActiveAdsTab = async (page: number, search: string, fresh = false, silent = false) => {
    tabAbortRef.current?.abort();
    const controller = new AbortController();
    tabAbortRef.current = controller;
    const seq = ++tabSeqRef.current;

    if (!silent && activeAds.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=active-ads&page=${page}&limit=10&search=${encodeURIComponent(
          search || ""
        )}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (seq !== tabSeqRef.current) return;
      if (!res.ok) throw new Error("Failed to fetch active ads");
      const json = await res.json();
      if (seq !== tabSeqRef.current) return;
      setActiveAds(json.data || []);
      setActiveAdsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== tabSeqRef.current) return;
      console.error("Error fetching active ads:", e);
    } finally {
      if (seq === tabSeqRef.current && !silent) setLoading(false);
    }
  };

  const fetchPendingHighlightsTab = async (page: number, fresh = false, silent = false) => {
    let controller: AbortController | null = null;
    let seq = 0;
    if (!silent) {
      tabAbortRef.current?.abort();
      controller = new AbortController();
      tabAbortRef.current = controller;
      seq = ++tabSeqRef.current;
      if (pendingHighlights.length === 0) setLoading(true);
    }
    try {
      const res = await fetch(
        `/api/admin/campaigns?tab=highlight-approvals&page=${page}&limit=10${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", ...(controller ? { signal: controller.signal } : {}) }
      );
      if (!silent && seq !== tabSeqRef.current) return;
      if (!res.ok) throw new Error("Failed to fetch pending highlights");
      const json = await res.json();
      if (!silent && seq !== tabSeqRef.current) return;
      setPendingHighlights(json.data || []);
      setPendingHighlightsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || (!silent && seq !== tabSeqRef.current)) return;
      console.error("Error fetching pending highlights:", e);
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
      if (!res.ok) throw new Error("Failed to fetch active highlights");
      const json = await res.json();
      if (seq !== tabSeqRef.current) return;
      setActiveHighlights(json.data || []);
      setActiveHighlightsCount(json.count || 0);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== tabSeqRef.current) return;
      console.error("Error fetching active highlights:", e);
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
        fetchActiveAdsTab(activeAdsPage, searchQuery);
      } else if (activeTab === "highlight-approvals") {
        fetchPendingHighlightsTab(pendingHighlightsPage);
      } else if (activeTab === "active-highlights") {
        fetchActiveHighlightsTab(activeHighlightsPage, searchQuery);
      } else if (activeTab === "help-center") {
        fetchHelpTickets(helpTicketsPage, helpTicketSearch);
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
    pendingHighlightsPage,
    activeHighlightsPage,
    searchQuery,
    helpTicketsPage,
    helpTicketSearch,
    reportedAdsPage,
    reportedAdsSearch,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (pendingAds.length === 0) fetchPendingAdsTab(0, false, true);
      if (pendingHighlights.length === 0) fetchPendingHighlightsTab(0, false, true);
    }, 800);
    return () => clearTimeout(timer);
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      if (activeTab === "overview") {
        await fetchOverviewStats(true);
      } else if (activeTab === "accounts") {
        await fetchUsersTab(usersPage, searchQuery, usersLimit, true, usersFilter, true);
      } else if (activeTab === "ad-approvals") {
        await fetchPendingAdsTab(pendingAdsPage, true, true);
      } else if (activeTab === "active-ads") {
        await fetchActiveAdsTab(activeAdsPage, searchQuery, true, true);
      } else if (activeTab === "highlight-approvals") {
        await fetchPendingHighlightsTab(pendingHighlightsPage, true, true);
      } else if (activeTab === "active-highlights") {
        await fetchActiveHighlightsTab(activeHighlightsPage, searchQuery, true, true);
      } else if (activeTab === "help-center") {
        await fetchHelpTickets(helpTicketsPage, helpTicketSearch, true, true);
      } else if (activeTab === "reported-ads") {
        await fetchReportedAds(reportedAdsPage, reportedAdsSearch, true, true);
      } else if (activeTab === "queues") {
        await fetchDlqJobs();
      } else {
        await fetchOverviewStats(true);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleTabChange = (tab: AdminTab) => {
    tabAbortRef.current?.abort();
    tabSeqRef.current += 1;
    setLoading(false);
    setActiveTab(tab);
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
    setReplyingTicket(null);
    setReplyText("");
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
    handleReplyTicket,
    handleCloseTicket,
    handleDeleteTicket,
    handleSendNotification,
  };
}
