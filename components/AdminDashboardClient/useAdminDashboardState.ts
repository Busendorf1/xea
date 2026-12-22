"use client";

import { useState, useEffect } from "react";
import { useTheme } from "../ThemeProvider";
import { ALL_INDUSTRIES, ALL_INTERESTS } from "@/lib/categoryTargetingMap";
import { VALID_ADMIN_TABS, type AdminTab } from "./AdminLayoutAndCampaignTabs";
import type { DirectAdFormState, DirectHighlightFormState } from "./AdminDirectPostTab";
import { DEFAULT_DIRECT_AD_FORM } from "./actions/useAdminAdCampaignActions";
import { DEFAULT_DIRECT_HIGHLIGHT_FORM } from "./actions/useAdminHighlightCampaignActions";
import { useAdminCampaignAndUserActions } from "./useAdminCampaignAndUserActions";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { useAdminDataAndSupport } from "./useAdminDataAndSupport";
import type { AdminNotificationTarget } from "@/lib/targeting/behavioralSegmentDefs";

export function useAdminDashboardState() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  const [activeTab, setActiveTab] = useState<AdminTab>("overview");
  const [showAdminBalance, setShowAdminBalance] = useState(true);
  const { alertDialog, confirmDialog } = useAdminDialog();

  // Data States
  const [users, setUsers] = useState<any[]>([]);
  const [pendingAds, setPendingAds] = useState<any[]>([]);
  const [activeAds, setActiveAds] = useState<any[]>([]);
  const [pendingHighlights, setPendingHighlights] = useState<any[]>([]);
  const [activeHighlights, setActiveHighlights] = useState<any[]>([]);

  // Pagination States
  const [usersPage, setUsersPage] = useState(0);
  const [usersLimit, setUsersLimit] = useState(10);
  const [pendingAdsPage, setPendingAdsPage] = useState(0);
  const [activeAdsPage, setActiveAdsPage] = useState(0);
  const [pendingHighlightsPage, setPendingHighlightsPage] = useState(0);
  const [activeHighlightsPage, setActiveHighlightsPage] = useState(0);

  // Pagination Count States
  const [usersCount, setUsersCount] = useState(0);
  const [pendingAdsCount, setPendingAdsCount] = useState(0);
  const [activeAdsCount, setActiveAdsCount] = useState(0);
  const [pendingHighlightsCount, setPendingHighlightsCount] = useState(0);
  const [activeHighlightsCount, setActiveHighlightsCount] = useState(0);

  // Help Center Tickets State
  const [helpTickets, setHelpTickets] = useState<any[]>([]);
  const [helpTicketsCount, setHelpTicketsCount] = useState(0);
  const [helpTicketsPage, setHelpTicketsPage] = useState(0);
  const [helpTicketSearch, setHelpTicketSearch] = useState("");
  const [replyingTicket, setReplyingTicket] = useState<any | null>(null);

  // Help ticket reply state
  const [replyText, setReplyText] = useState("");
  const [replyLoading, setReplyLoading] = useState(false);

  // Reported Ads State
  const [reportedAds, setReportedAds] = useState<any[]>([]);
  const [reportedAdsCount, setReportedAdsCount] = useState(0);
  const [reportedAdsPage, setReportedAdsPage] = useState(0);
  const [reportedAdsSearch, setReportedAdsSearch] = useState("");
  const [inspectingAd, setInspectingAd] = useState<any | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);

  // Notification States
  const [notificationTarget, setNotificationTarget] = useState<AdminNotificationTarget>("all");
  const [notificationTargetEmail, setNotificationTargetEmail] = useState("");
  const [notificationTitle, setNotificationTitle] = useState("");
  const [notificationMessage, setNotificationMessage] = useState("");
  const [notificationLoading, setNotificationLoading] = useState(false);
  const [notificationSuccessMsg, setNotificationSuccessMsg] = useState("");
  const [notificationErrorMsg, setNotificationErrorMsg] = useState("");

  // Loading & Error States
  const [loading, setLoading] = useState(false);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Search Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [usersFilter, setUsersFilter] = useState("");

  // Modal / Detail States
  const [selectedUser, setSelectedUser] = useState<any | null>(null);
  const [userActionSubmitting, setUserActionSubmitting] = useState(false);
  const [banModalUser, setBanModalUser] = useState<any | null>(null);
  const [banModalStatus, setBanModalStatus] = useState<"temp_banned" | "perm_banned" | "deactivated" | "active">("temp_banned");
  const [banModalDays, setBanModalDays] = useState<number>(7);
  const [banModalReason, setBanModalReason] = useState<string>("");
  const [banSubmitting, setBanSubmitting] = useState(false);
  const [adActionLoading, setAdActionLoading] = useState<string | null>(null);
  const [campaignActionLoading, setCampaignActionLoading] = useState<string | null>(null);

  const [editAdData, setEditAdData] = useState<any | null>(null);
  const [editHighlightData, setEditHighlightData] = useState<any | null>(null);
  const [inspectingMarketAd, setInspectingMarketAd] = useState<any | null>(null);
  const [inspectingMarketAdId, setInspectingMarketAdId] = useState<string | null>(null);

  // Quick Stats State (hydrated inside useEffect to prevent SSR/CSR hydration mismatch)
  const [stats, setStats] = useState({
    totalUsers: 0,
    monetizedUsers: 0,
    suspendedUsers: 0,
    totalBalance: 0,
    totalWithdrawal: 0,
    pendingAdsCount: 0,
    activeAdsCount: 0,
    pendingHighlightsCount: 0,
    activeHighlightsCount: 0,
    totalViews: 0,
    totalSeen: 0,
    totalCtaClicks: 0,
    totalClicks: 0,
    totalPollVotes: 0,
    totalMutuals: 0,
    clickRate: 0,
    ctr: 0,
    totalFraudIntercepted: 0,
    totalAdSpend: 0,
    reportedCount: 0,
    helpTicketsCount: 0,
    pausedAdsCount: 0,
  });

  // DLQ Queues state
  const [dlqJobs, setDlqJobs] = useState<any[]>([]);
  const [dlqCount, setDlqCount] = useState<number>(0);
  const [dlqLoading, setDlqLoading] = useState<boolean>(false);
  const [dlqActionStatus, setDlqActionStatus] = useState<string>("");

  // Direct posting form states
  const [adForm, setAdForm] = useState<DirectAdFormState>({
    ...DEFAULT_DIRECT_AD_FORM,
    adMediaType: "image",
  });
  const [adFormFiles, setAdFormFiles] = useState<File[]>([]);
  const [adLogoFile, setAdLogoFile] = useState<File | null>(null);

  const [highlightForm, setHighlightForm] = useState<DirectHighlightFormState>({
    ...DEFAULT_DIRECT_HIGHLIGHT_FORM,
  });
  const [highlightFormFile, setHighlightFormFile] = useState<File | null>(null);
  const [highlightLogoFile, setHighlightLogoFile] = useState<File | null>(null);

  useEffect(() => {
    setMounted(true);
    try {
      const cached = sessionStorage.getItem("paayh_admin_stats_cache");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && typeof parsed === "object") {
          setStats((prev) => ({ ...prev, ...parsed }));
          setOverviewLoaded(true);
        }
      }
    } catch {}
    try {
      const savedBalance = localStorage.getItem("admin_show_balance");
      if (savedBalance !== null) setShowAdminBalance(savedBalance === "true");
    } catch {}

    try {
      const params = new URLSearchParams(window.location.search);
      const urlTab = params.get("tab") as AdminTab | null;
      if (urlTab && VALID_ADMIN_TABS.includes(urlTab)) {
        setActiveTab(urlTab);
      }
    } catch {}

    const handlePopState = () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const urlTab = params.get("tab") as AdminTab | null;
        if (urlTab && VALID_ADMIN_TABS.includes(urlTab)) {
          setActiveTab(urlTab);
        } else {
          setActiveTab("overview");
        }
      } catch {}
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const toggleAdminBalance = () => {
    setShowAdminBalance((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("admin_show_balance", String(next));
      } catch {}
      return next;
    });
  };

  const dataAndSupport = useAdminDataAndSupport({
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
    usersFilter,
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
  });

  const handleExecuteAdBan = async () => {
    if (!banModalUser) return;
    if (banModalStatus !== "active" && !banModalReason.trim()) {
      await alertDialog("Please provide a reason for this ad account restriction.", "Validation Error");
      return;
    }

    const confirmed = await confirmDialog(
      banModalStatus === "active"
        ? `Are you sure you want to restore full advertiser access for ${banModalUser.email}?`
        : `Are you sure you want to apply ${banModalStatus.toUpperCase()} to advertiser ${banModalUser.email}?\n\nReason: "${banModalReason.trim()}"`,
      "Confirm Advertiser Restriction",
      banModalStatus !== "active"
    );
    if (!confirmed) return;

    setBanSubmitting(true);
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ad_account_action",
          userId: banModalUser.id,
          payload: {
            adStatus: banModalStatus,
            banDays: banModalDays,
            banReason: banModalReason.trim(),
          },
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update ad account status");
      }
      await alertDialog(`Ad account status updated for ${banModalUser.email}`, "Access Updated");
      setBanModalUser(null);
      setBanModalReason("");
      dataAndSupport.fetchUsersTab(usersPage, searchQuery, usersLimit, true, usersFilter);
    } catch (e: any) {
      await alertDialog(e.message || "Error updating ad account status", "Error");
    } finally {
      setBanSubmitting(false);
    }
  };

  const campaignAndUserActions = useAdminCampaignAndUserActions({
    userActionSubmitting,
    setUserActionSubmitting,
    selectedUser,
    setSelectedUser,
    campaignActionLoading,
    setCampaignActionLoading,
    editAdData,
    setEditAdData,
    editHighlightData,
    setEditHighlightData,
    setPendingAds,
    setActiveAds,
    setPendingAdsCount,
    setActiveAdsCount,
    setPendingHighlights,
    setActiveHighlights,
    setPendingHighlightsCount,
    setActiveHighlightsCount,
    adForm,
    setAdForm,
    adFormFiles,
    setAdFormFiles,
    adLogoFile,
    setAdLogoFile,
    highlightForm,
    setHighlightForm,
    highlightFormFile,
    setHighlightFormFile,
    highlightLogoFile,
    setHighlightLogoFile,
    setUploading,
    handleRefresh: dataAndSupport.handleRefresh,
    fetchOverviewStats: dataAndSupport.fetchOverviewStats,
    handleTabChange: dataAndSupport.handleTabChange,
  });

  const handleOpenMarketAdDetails = (ad: any) => {
    if (!ad) return;
    const isMarketSummary = typeof ad.totalBudget === "number" && typeof ad.consumedSpend === "number";
    setInspectingMarketAd(isMarketSummary ? ad : null);
    setInspectingMarketAdId(ad.id ? String(ad.id) : null);
  };

  const handleCloseMarketAdDetails = () => {
    setInspectingMarketAd(null);
    setInspectingMarketAdId(null);
  };

  const handleSelectUserByEmail = async (email: string) => {
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail) return;
    try {
      const res = await fetch(`/api/admin/users?type=user_details&email=${encodeURIComponent(cleanEmail)}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.user?.id) {
          setSelectedUser(data.user);
          return;
        }
      }
      const listRes = await fetch(`/api/admin/users?type=list&search=${encodeURIComponent(cleanEmail)}&limit=1`);
      if (listRes.ok) {
        const listData = await listRes.json();
        if (Array.isArray(listData?.users) && listData.users[0]?.id) {
          setSelectedUser(listData.users[0]);
        }
      }
    } catch (err) {
      console.error("Failed to open user operations modal for email:", cleanEmail, err);
    }
  };

  return {
    theme,
    setTheme,
    mounted,
    activeTab,
    showAdminBalance,
    toggleAdminBalance,
    users,
    pendingAds,
    activeAds,
    pendingHighlights,
    activeHighlights,
    usersPage,
    setUsersPage,
    usersLimit,
    setUsersLimit,
    pendingAdsPage,
    setPendingAdsPage,
    activeAdsPage,
    setActiveAdsPage,
    pendingHighlightsPage,
    setPendingHighlightsPage,
    activeHighlightsPage,
    setActiveHighlightsPage,
    usersCount,
    pendingAdsCount,
    activeAdsCount,
    pendingHighlightsCount,
    activeHighlightsCount,
    helpTickets,
    helpTicketsCount,
    helpTicketsPage,
    setHelpTicketsPage,
    helpTicketSearch,
    setHelpTicketSearch,
    replyingTicket,
    setReplyingTicket,
    replyText,
    setReplyText,
    replyLoading,
    reportedAds,
    reportedAdsCount,
    reportedAdsPage,
    setReportedAdsPage,
    reportedAdsSearch,
    setReportedAdsSearch,
    inspectingAd,
    setInspectingAd,
    inspectLoading,
    notificationTarget,
    setNotificationTarget,
    notificationTargetEmail,
    setNotificationTargetEmail,
    notificationTitle,
    setNotificationTitle,
    notificationMessage,
    setNotificationMessage,
    notificationLoading,
    notificationSuccessMsg,
    notificationErrorMsg,
    loading,
    overviewLoaded,
    refreshing,
    uploading,
    searchQuery,
    setSearchQuery,
    usersFilter,
    setUsersFilter,
    selectedUser,
    setSelectedUser,
    userActionSubmitting,
    banModalUser,
    setBanModalUser,
    banModalStatus,
    setBanModalStatus,
    banModalDays,
    setBanModalDays,
    banModalReason,
    setBanModalReason,
    banSubmitting,
    adActionLoading,
    campaignActionLoading,
    editAdData,
    setEditAdData,
    editHighlightData,
    setEditHighlightData,
    inspectingMarketAd,
    inspectingMarketAdId,
    handleOpenMarketAdDetails,
    handleCloseMarketAdDetails,
    handleSelectUserByEmail,
    stats,
    dlqJobs,
    dlqCount,
    dlqLoading,
    dlqActionStatus,
    adForm,
    setAdForm,
    adFormFiles,
    setAdFormFiles,
    adLogoFile,
    setAdLogoFile,
    highlightForm,
    setHighlightForm,
    highlightFormFile,
    setHighlightFormFile,
    highlightLogoFile,
    setHighlightLogoFile,
    industriesList: ALL_INDUSTRIES,
    interestsList: ALL_INTERESTS,
    handleExecuteAdBan,
    ...dataAndSupport,
    ...campaignAndUserActions,
  };
}
