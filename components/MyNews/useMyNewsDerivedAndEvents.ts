"use client";

import { useEffect, useMemo, useCallback } from "react";
import { HighlightItem, getHighlightScheduleInfo } from "./types";
import { HighlightFilterTab, HighlightSortOption } from "./newsDashboardUtils";
import { clearUserCampaignsCache } from "@/lib/campaignsClient";
import { NoticeModalData } from "../MyAds/NoticeModal";
import { parseNormalizedSearchParams } from "@/lib/utils/searchParams";

interface UseMyNewsDerivedAndEventsArgs {
  userEmail?: string | null;
  reviewNews: HighlightItem[];
  activeNews: HighlightItem[];
  setReviewNews: React.Dispatch<React.SetStateAction<HighlightItem[]>>;
  setActiveTab: React.Dispatch<React.SetStateAction<HighlightFilterTab>>;
  setNoticeModal: React.Dispatch<React.SetStateAction<NoticeModalData | null>>;
  setUserWalletBalance: React.Dispatch<React.SetStateAction<number>>;
  setUserCountry: React.Dispatch<React.SetStateAction<string | null>>;
  searchQuery: string;
  sortBy: HighlightSortOption;
  activeTab: HighlightFilterTab;
  timeNow: number;
  fetchNews: (bypassCache?: boolean, silent?: boolean) => Promise<void>;
}

export function useMyNewsDerivedAndEvents({
  userEmail,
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
}: UseMyNewsDerivedAndEventsArgs) {
  const verifyBoostPayment = useCallback(
    async (reference: string, gatewayReference?: string) => {
      if (!reference) return;
      setNoticeModal({
        title: "Verifying Highlight Boost",
        message: "Confirming your boost payment with payment gateway...",
      });

      try {
        const url = new URL("/api/payments/verify", window.location.origin);
        url.searchParams.set("reference", reference);
        if (gatewayReference) url.searchParams.set("gateway_reference", gatewayReference);

        let data: any = {};
        let lastOk = false;
        const maxAttempts = 5;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const res = await fetch(url.toString());
          data = await res.json().catch(() => ({}));
          lastOk = res.ok;
          if (data.success || data.status === "success") break;
          const st = String(data.status || "").toLowerCase();
          if (st !== "pending" && st !== "not_found" && res.status !== 404) break;
          if (attempt < maxAttempts - 1) {
            await new Promise((r) => setTimeout(r, 1500));
          }
        }
        if (!lastOk && !data.message) {
          throw new Error(data.error || "Unable to verify payment at this time.");
        }
        if (data.success || data.status === "success") {
          setNoticeModal({
            title: "Highlight Boosted & Live!",
            message:
              "Your highlight boost was successful! Schedule duration and priority delivery have been updated and are actively delivering.",
          });
          clearUserCampaignsCache(userEmail || "");
          void fetchNews(true);
          try {
            sessionStorage.removeItem("paayh_statement_cache");
            window.dispatchEvent(new CustomEvent("paayh:balance_updated"));
          } catch {}
        } else {
          setNoticeModal({
            title: "Boost Verification Notice",
            message:
              data.message ||
              data.error ||
              "Payment has not yet settled or was not completed. If debited, your highlight will update shortly once confirmed.",
          });
        }
      } catch (err: any) {
        setNoticeModal({
          title: "Boost Verification Notice",
          message: err?.message || "Unable to verify payment at this time.",
        });
      }
    },
    [userEmail, fetchNews, setNoticeModal]
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResubmitted = (e: any) => {
      const detail = e?.detail;
      if (detail?.type && detail.type !== "highlight") return;
      const submittedId = detail?.id;
      if (submittedId) {
        setReviewNews((prev) =>
          prev.map((item) =>
            item.id === submittedId
              ? {
                  ...item,
                  admin_statement: "Status: Pending review",
                  status: "pending_review",
                  is_paused: false,
                }
              : item
          )
        );
      }
      if (detail?.wasEditing) setActiveTab("pending");
      void fetchNews(true);
    };
    window.addEventListener("paayh_campaign_resubmitted", handleResubmitted);
    return () => window.removeEventListener("paayh_campaign_resubmitted", handleResubmitted);
  }, [fetchNews, setActiveTab, setReviewNews]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const checkPendingBoost = () => {
      const urlParams = parseNormalizedSearchParams(window.location.search);
      const boostRef = urlParams.get("boost_ref") || sessionStorage.getItem("paayh_boost_ref");
      const gatewayRef =
        urlParams.get("reference") || urlParams.get("trxref") || sessionStorage.getItem("paayh_boost_gateway_ref");
      const isHighlight =
        urlParams.get("type") === "highlight" ||
        urlParams.get("tab") === "highlights" ||
        sessionStorage.getItem("paayh_boost_type") === "highlight";

      if (boostRef && boostRef.startsWith("BOOST-") && isHighlight) {
        sessionStorage.removeItem("paayh_boost_ref");
        sessionStorage.removeItem("paayh_boost_gateway_ref");
        sessionStorage.removeItem("paayh_boost_type");
        void verifyBoostPayment(boostRef, gatewayRef || undefined);
      }
    };

    checkPendingBoost();

    const handleCustomBoostEvent = (e: any) => {
      const boostRef = e.detail?.reference || sessionStorage.getItem("paayh_boost_ref");
      const isHighlight =
        e.detail?.isHighlight ||
        e.detail?.type === "highlight" ||
        sessionStorage.getItem("paayh_boost_type") === "highlight";
      const urlParams = parseNormalizedSearchParams(window.location.search);
      const gatewayRef = urlParams.get("reference") || urlParams.get("trxref") || e.detail?.gatewayReference;

      if (boostRef && boostRef.startsWith("BOOST-") && isHighlight) {
        sessionStorage.removeItem("paayh_boost_ref");
        sessionStorage.removeItem("paayh_boost_gateway_ref");
        sessionStorage.removeItem("paayh_boost_type");
        void verifyBoostPayment(boostRef, gatewayRef || undefined);
      }
    };

    window.addEventListener("paayh_boost_ref", handleCustomBoostEvent);
    const handlePaymentVerified = (e: any) => {
      const pType = String(e?.detail?.data?.type || "").toLowerCase();
      if (!pType || pType.includes("highlight")) {
        clearUserCampaignsCache(userEmail || "");
        setActiveTab("active");
        void fetchNews(true);
      }
    };
    window.addEventListener("paayh:payment_verified", handlePaymentVerified);
    return () => {
      window.removeEventListener("paayh_boost_ref", handleCustomBoostEvent);
      window.removeEventListener("paayh:payment_verified", handlePaymentVerified);
    };
  }, [verifyBoostPayment, userEmail, fetchNews, setActiveTab]);

  useEffect(() => {
    const fetchBalance = async () => {
      try {
        const res = await fetch("/api/profile");
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          setUserWalletBalance(Number(data.balance || 0));
          if (data.country) setUserCountry(String(data.country));
        }
      } catch {}
    };
    if (userEmail) void fetchBalance();
  }, [userEmail, setUserWalletBalance, setUserCountry]);

  const activeLiveCount = useMemo(
    () =>
      activeNews.filter((item) => {
        const sched = getHighlightScheduleInfo(item, timeNow);
        return !item.is_paused && !sched.isExpired;
      }).length,
    [activeNews, timeNow]
  );

  const pausedCount = useMemo(
    () => activeNews.filter((item) => !!item.is_paused).length + reviewNews.filter((item) => !!item.is_paused).length,
    [activeNews, reviewNews]
  );

  const biddedCount = useMemo(
    () =>
      [...activeNews, ...reviewNews].filter((item) => !!item.is_bidded || Number(item.bid_price || 0) > 1000).length,
    [activeNews, reviewNews]
  );

  const totalScheduleDays = useMemo(
    () => activeNews.reduce((acc, item) => acc + Math.max(1, Math.min(90, Number(item.campaign_days || 1))), 0),
    [activeNews]
  );

  const totalImpressions = useMemo(() => {
    const seenIds = new Set<string>();
    let sum = 0;
    for (const item of [...activeNews, ...reviewNews]) {
      const id = String(item.id || "");
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      sum += Math.max(0, Number(item.impression_count ?? 0), Number(item.views ?? 0));
    }
    return sum;
  }, [activeNews, reviewNews]);

  const { filteredReview, filteredActive } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const matchesQuery = (item: HighlightItem) => {
      if (!q) return true;
      return (
        (item.title || "").toLowerCase().includes(q) ||
        (item.content || "").toLowerCase().includes(q) ||
        (item.interest || "").toLowerCase().includes(q) ||
        (item.country || "").toLowerCase().includes(q) ||
        (item.state || "").toLowerCase().includes(q) ||
        (item.province || "").toLowerCase().includes(q) ||
        (item.id || "").toLowerCase().includes(q)
      );
    };

    const sortFn = (a: HighlightItem, b: HighlightItem) => {
      if (sortBy === "bid") {
        const aBid = a.is_bidded ? Number(a.bid_price || 1500) : 1000;
        const bBid = b.is_bidded ? Number(b.bid_price || 1500) : 1000;
        return bBid - aBid;
      }
      if (sortBy === "duration") {
        return Number(b.campaign_days || 1) - Number(a.campaign_days || 1);
      }
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
    };

    const filteredReviewList = reviewNews
      .filter((item) => {
        if (!matchesQuery(item)) return false;
        if (activeTab === "paused") return !!item.is_paused;
        if (activeTab === "approved") return !!(item.admin_statement && item.admin_statement.startsWith("APPROVED:"));
        if (activeTab === "pending") return !(item.admin_statement && item.admin_statement.startsWith("APPROVED:"));
        return true;
      })
      .sort(sortFn);

    const filteredActiveList = activeNews
      .filter((item) => {
        if (!matchesQuery(item)) return false;
        const sched = getHighlightScheduleInfo(item, timeNow);
        if (activeTab === "paused") return !!item.is_paused;
        if (activeTab === "active") return !item.is_paused && !sched.isExpired;
        if (activeTab === "approved") return true;
        return true;
      })
      .sort(sortFn);

    return { filteredReview: filteredReviewList, filteredActive: filteredActiveList };
  }, [reviewNews, activeNews, searchQuery, sortBy, activeTab, timeNow]);

  return {
    activeLiveCount,
    pausedCount,
    biddedCount,
    totalScheduleDays,
    totalImpressions,
    filteredReview,
    filteredActive,
  };
}
