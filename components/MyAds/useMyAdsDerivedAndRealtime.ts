"use client";

import { useEffect, useMemo, useCallback } from "react";
import supabase from "@/lib/utils/db";
import { Ad, AnalyticsSeriesPoint, AnalyticsSummary } from "./types";
import {
  getAdSeenCount,
  getAdTotalSeenCount,
  getTotalAdClicks,
  buildFallbackAnalyticsSeries,
  computeFallbackAnalyticsSummary,
} from "./adUtils";
import { clearUserCampaignsCache } from "@/lib/campaignsClient";
import { NoticeModalData } from "./NoticeModal";
import { parseNormalizedSearchParams } from "@/lib/utils/searchParams";
import type { FilterTab, SortOption } from "./useMyAdsDashboard";

interface UseMyAdsDerivedAndRealtimeArgs {
  userEmail?: string | null;
  reviewAds: Ad[];
  activeAds: Ad[];
  setReviewAds: React.Dispatch<React.SetStateAction<Ad[]>>;
  setActiveAds: React.Dispatch<React.SetStateAction<Ad[]>>;
  setActiveTab: React.Dispatch<React.SetStateAction<FilterTab>>;
  setNoticeModal: React.Dispatch<React.SetStateAction<NoticeModalData | null>>;
  setUserWalletBalance: React.Dispatch<React.SetStateAction<number>>;
  setUserCountry: React.Dispatch<React.SetStateAction<string | null>>;
  searchQuery: string;
  sortBy: SortOption;
  activeTab: FilterTab;
  timeNow: number;
  apiAnalyticsSeries: AnalyticsSeriesPoint[] | null;
  apiAnalyticsSummary: AnalyticsSummary | null;
  fetchAds: (bypassCache?: boolean, silent?: boolean) => Promise<void>;
}

export function useMyAdsDerivedAndRealtime({
  userEmail,
  reviewAds,
  activeAds,
  setReviewAds,
  setActiveAds,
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
}: UseMyAdsDerivedAndRealtimeArgs) {
  const verifyBoostPayment = useCallback(
    async (reference: string, gatewayReference?: string) => {
      if (!reference) return;
      setNoticeModal({
        title: "Verifying Boost Payment",
        message: "Confirming your boost top-up with payment gateway...",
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
            title: "Campaign Boosted!",
            message: "Your campaign priority and impressions have been updated successfully!",
          });
          clearUserCampaignsCache(userEmail || "");
          void fetchAds(true);
        } else {
          setNoticeModal({
            title: "Boost Verification Notice",
            message:
              data.message ||
              data.error ||
              "Payment has not yet settled or was not completed. If debited, your campaign will update shortly once confirmed.",
          });
        }
      } catch (err: any) {
        setNoticeModal({
          title: "Boost Verification Notice",
          message: err?.message || "Unable to verify payment at this time.",
        });
      }
    },
    [userEmail, fetchAds, setNoticeModal]
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResubmitted = (e: any) => {
      const detail = e?.detail;
      if (detail?.type && detail.type !== "ad") return;
      const submittedId = detail?.id;
      if (submittedId) {
        setReviewAds((prev) =>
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
      if (detail?.wasEditing) setActiveTab("review");
      void fetchAds(true);
    };
    window.addEventListener("paayh_campaign_resubmitted", handleResubmitted);
    return () => window.removeEventListener("paayh_campaign_resubmitted", handleResubmitted);
  }, [fetchAds, setActiveTab, setReviewAds]);

  useEffect(() => {
    if (!userEmail) return;
    const channel = supabase
      .channel("campaigns_realtime")
      .on("broadcast", { event: "campaign_impression" }, (msg: any) => {
        const p = msg?.payload;
        if (!p?.adId) return;
        const updateImp = (ad: Ad) => {
          if (String(ad.id) !== String(p.adId)) return ad;
          const isMutualPayload =
            p.isMutualView === true || typeof p.mutualImpressionCount === "number";
          return {
            ...ad,
            ...(isMutualPayload
              ? {
                  mutual_impression_count:
                    typeof p.mutualImpressionCount === "number"
                      ? Math.max(Number(ad.mutual_impression_count || 0), p.mutualImpressionCount)
                      : Number(ad.mutual_impression_count || 0) + 1,
                }
              : {}),
            ...(!p.isMutualView
              ? {
                  impression_count:
                    typeof p.impressionCount === "number"
                      ? Math.max(Number(ad.impression_count || 0), p.impressionCount)
                      : Number(ad.impression_count || 0) + 1,
                }
              : {}),
          };
        };
        setActiveAds((prev) => prev.map(updateImp));
        setReviewAds((prev) => prev.map(updateImp));
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel).catch(() => {});
    };
  }, [userEmail, setActiveAds, setReviewAds]);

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
      if (isHighlight) return;

      if (boostRef && boostRef.startsWith("BOOST-")) {
        sessionStorage.removeItem("paayh_boost_ref");
        sessionStorage.removeItem("paayh_boost_gateway_ref");
        void verifyBoostPayment(boostRef, gatewayRef || undefined);
      }
    };

    checkPendingBoost();

    const handleCustomBoostEvent = (e: any) => {
      const isHighlight =
        e.detail?.isHighlight ||
        e.detail?.type === "highlight" ||
        sessionStorage.getItem("paayh_boost_type") === "highlight";
      if (isHighlight) return;

      const boostRef = e.detail?.reference || sessionStorage.getItem("paayh_boost_ref");
      const urlParams = parseNormalizedSearchParams(window.location.search);
      const gatewayRef = urlParams.get("reference") || urlParams.get("trxref") || e.detail?.gatewayReference;
      if (boostRef && boostRef.startsWith("BOOST-")) {
        sessionStorage.removeItem("paayh_boost_ref");
        void verifyBoostPayment(boostRef, gatewayRef || undefined);
      }
    };

    window.addEventListener("paayh_boost_ref", handleCustomBoostEvent);
    const handlePaymentVerified = (e: any) => {
      const pType = String(e?.detail?.data?.type || "").toLowerCase();
      if (
        !pType ||
        pType === "ad" ||
        pType === "publish_ad" ||
        pType === "boost_campaign" ||
        pType === "continue_campaign"
      ) {
        clearUserCampaignsCache(userEmail || "");
        setActiveTab("active");
        void fetchAds(true);
      }
    };
    window.addEventListener("paayh:payment_verified", handlePaymentVerified);
    return () => {
      window.removeEventListener("paayh_boost_ref", handleCustomBoostEvent);
      window.removeEventListener("paayh:payment_verified", handlePaymentVerified);
    };
  }, [verifyBoostPayment, userEmail, fetchAds, setActiveTab]);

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

  const { filteredReview, filteredActive } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const matchesQuery = (ad: Ad) => {
      if (!q) return true;
      const industryStr = Array.isArray(ad.industry) ? ad.industry.join(" ") : String(ad.industry || "");
      return (
        (ad.ad_content || "").toLowerCase().includes(q) ||
        (ad.id || "").toLowerCase().includes(q) ||
        (ad.country || "").toLowerCase().includes(q) ||
        (ad.state || "").toLowerCase().includes(q) ||
        industryStr.toLowerCase().includes(q)
      );
    };

    const sortFn = (a: Ad, b: Ad) => {
      if (sortBy === "views") return getAdTotalSeenCount(b) - getAdTotalSeenCount(a);
      if (sortBy === "clicks") return getTotalAdClicks(b) - getTotalAdClicks(a);
      if (sortBy === "bid") return Number(b.cost_per_impression || 25) - Number(a.cost_per_impression || 25);
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
    };

    const filteredReviewList = reviewAds
      .filter((ad) => {
        if (!matchesQuery(ad)) return false;
        if (activeTab === "approved") return !!(ad.admin_statement && ad.admin_statement.startsWith("APPROVED:"));
        if (activeTab === "review") return !(ad.admin_statement && ad.admin_statement.startsWith("APPROVED:"));
        return true;
      })
      .sort(sortFn);

    const isAdCompleted = (ad: Ad) => {
      const target = Math.max(0, Number(ad.impressions ?? 0));
      return !!ad.completed_at || (target > 0 && getAdSeenCount(ad) >= target);
    };

    const filteredActiveList = activeAds
      .filter((ad) => {
        if (!matchesQuery(ad)) return false;
        const isComp = isAdCompleted(ad);
        if (activeTab === "paused") return !!ad.is_paused && !isComp;
        if (activeTab === "completed") return isComp;
        if (activeTab === "active") return !ad.is_paused && !isComp;
        return true;
      })
      .sort(sortFn);

    return { filteredReview: filteredReviewList, filteredActive: filteredActiveList };
  }, [reviewAds, activeAds, searchQuery, sortBy, activeTab]);

  const pausedCount = useMemo(
    () =>
      activeAds.filter((ad) => {
        const target = Math.max(0, Number(ad.impressions ?? 0));
        const isComp = !!ad.completed_at || (target > 0 && getAdSeenCount(ad) >= target);
        return !!ad.is_paused && !isComp;
      }).length,
    [activeAds]
  );

  const completedCount = useMemo(
    () =>
      activeAds.filter((ad) => {
        const target = Math.max(0, Number(ad.impressions ?? 0));
        return !!ad.completed_at || (target > 0 && getAdSeenCount(ad) >= target);
      }).length,
    [activeAds]
  );

  const deliveringCount = useMemo(
    () =>
      activeAds.filter((ad) => {
        const target = Math.max(0, Number(ad.impressions ?? 0));
        const isComp = !!ad.completed_at || (target > 0 && getAdSeenCount(ad) >= target);
        return !ad.is_paused && !isComp;
      }).length,
    [activeAds]
  );

  const totalImpressionsDelivered = useMemo(
    () => activeAds.reduce((acc, a) => acc + getAdTotalSeenCount(a), 0),
    [activeAds]
  );
  const totalClicksCount = useMemo(
    () => activeAds.reduce((acc, a) => acc + getTotalAdClicks(a), 0),
    [activeAds]
  );
  const totalMutualsGained = useMemo(
    () => activeAds.reduce((acc, a) => acc + (a.mutual_adds_count || 0), 0),
    [activeAds]
  );
  const totalFraudIntercepted = useMemo(() => {
    const seenIds = new Set<string>();
    let sum = 0;
    for (const ad of [...activeAds, ...reviewAds]) {
      const id = String(ad.id || "");
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      sum += Math.max(0, Number(ad.fraud_intercepted_count || 0));
    }
    return Math.max(sum, Number(apiAnalyticsSummary?.totalFraudIntercepted || 0));
  }, [activeAds, reviewAds, apiAnalyticsSummary?.totalFraudIntercepted]);

  const analyticsSeries = useMemo(
    () =>
      apiAnalyticsSeries && apiAnalyticsSeries.length > 0
        ? apiAnalyticsSeries
        : buildFallbackAnalyticsSeries(activeAds, timeNow),
    [apiAnalyticsSeries, activeAds, timeNow]
  );

  const analyticsSummary = useMemo(() => {
    const fallback = computeFallbackAnalyticsSummary(activeAds);
    if (!apiAnalyticsSummary) return fallback;
    const totalSpend = Math.max(Number(apiAnalyticsSummary.totalSpend || 0), fallback.totalSpend);
    const totalViews = Math.max(Number(apiAnalyticsSummary.totalViews || 0), totalImpressionsDelivered);
    const totalClicks = Math.max(Number(apiAnalyticsSummary.totalClicks || 0), totalClicksCount);
    const avgCtr = totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0;
    const effectiveCpc = totalClicks > 0 ? Number((totalSpend / totalClicks).toFixed(2)) : 0;
    const effectiveCpv = totalViews > 0 ? Number((totalSpend / totalViews).toFixed(2)) : 0;
    return {
      ...apiAnalyticsSummary,
      totalSpend: Number(totalSpend.toFixed(2)),
      totalViews,
      totalClicks,
      avgCtr,
      effectiveCpc,
      effectiveCpv,
      totalFraudIntercepted: Math.max(
        Number(apiAnalyticsSummary.totalFraudIntercepted || 0),
        totalFraudIntercepted
      ),
    };
  }, [apiAnalyticsSummary, activeAds, totalImpressionsDelivered, totalClicksCount, totalFraudIntercepted]);

  return {
    filteredReview,
    filteredActive,
    pausedCount,
    completedCount,
    deliveringCount,
    totalImpressionsDelivered,
    totalClicksCount,
    totalMutualsGained,
    totalFraudIntercepted,
    analyticsSeries,
    analyticsSummary,
  };
}
