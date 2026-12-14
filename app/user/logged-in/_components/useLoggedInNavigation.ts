"use client";

import { useState, useEffect } from "react";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { encodeAdBlurbToken, extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import { parseNormalizedSearchParams } from "@/lib/utils/searchParams";

export type TabKey =
  | "feed"
  | "bookmarks"
  | "adPage"
  | "monetize"
  | "agent"
  | "myads"
  | "profile"
  | "statement"
  | "analytics"
  | "news"
  | "deactivate";

export const VALID_TABS: TabKey[] = [
  "feed",
  "bookmarks",
  "adPage",
  "monetize",
  "agent",
  "myads",
  "profile",
  "statement",
  "analytics",
  "news",
  "deactivate",
];

interface UseLoggedInNavigationParams {
  initialTab: TabKey;
  initialSharedAdId?: string | null;
  initialSharedAdUnavailable?: boolean;
  email?: string;
  sessionEmail?: string;
  initialMonetized?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  user?: any;
  resolvePaymentVerificationSubTab?: (data: { type?: string }) => "ads" | "highlights" | null;
  buildLoggedInTargetUrl?: (
    finalTab: TabKey,
    sharedParamId: string | null,
    sharedUnavailable: boolean,
    isHighlights: boolean
  ) => string;
}

export function useLoggedInNavigation({
  initialTab,
  initialSharedAdId,
  initialSharedAdUnavailable,
  email,
  sessionEmail,
  initialMonetized,
  initialClicks,
  initialAtwTier,
  user,
  resolvePaymentVerificationSubTab,
  buildLoggedInTargetUrl,
}: UseLoggedInNavigationParams) {
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const [visitedTabs, setVisitedTabs] = useState<Set<TabKey>>(() => new Set([initialTab]));
  const [publicationSubTab, setPublicationSubTab] = useState<"ads" | "highlights">("ads");
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<string>>(() => new Set(["ads"]));

  const handleSwitchSubTab = (tab: "ads" | "highlights") => {
    setPublicationSubTab(tab);
    setVisitedSubTabs((prev) => new Set([...prev, tab]));
    sessionStorage.setItem("paayh_publications_subtab", tab);
    const targetUrl =
      tab === "highlights" ? "/logged-in?view=myads&tab=highlights" : "/logged-in?view=myads";
    window.history.replaceState(null, "", targetUrl);
  };

  useEffect(() => {
    if (typeof window === "undefined") return;

    const verifyPaymentCallback = (paymentRef: string) => {
      const verifyKey = `verified_ref:${paymentRef}`;
      const existingState = sessionStorage.getItem(verifyKey);
      if (existingState === "verifying" || existingState === "completed") return;
      sessionStorage.setItem(verifyKey, "verifying");

      const verifyWithRetry = async () => {
        const retryDelays = [0, 1500, 2500, 3500, 4500];
        for (let attempt = 0; attempt < retryDelays.length; attempt++) {
          if (retryDelays[attempt] > 0) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
          }
          try {
            const res = await fetch(
              `/api/payments/verify?reference=${encodeURIComponent(paymentRef)}`,
              { cache: "no-store" }
            );
            const data = await res.json().catch(() => ({}));
            if (data.success || data.status === "success") {
              sessionStorage.setItem(verifyKey, "completed");
              sessionStorage.removeItem("paayh_statement_cache");
              const resolvedSubTab = resolvePaymentVerificationSubTab
                ? resolvePaymentVerificationSubTab(data)
                : data.type === "highlight" ||
                  data.type === "publish_highlight" ||
                  data.type === "boost_highlight"
                ? "highlights"
                : data.type === "ad" ||
                  data.type === "publish_ad" ||
                  data.type === "boost_campaign" ||
                  data.type === "continue_campaign"
                ? "ads"
                : null;
              const isHlType = resolvedSubTab === "highlights";
              if (isHlType) {
                sessionStorage.setItem("paayh_publications_subtab", "highlights");
                sessionStorage.setItem("paayh_mynews_filter_tab", "active");
                setPublicationSubTab("highlights");
                setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
              } else if (resolvedSubTab === "ads") {
                setPublicationSubTab("ads");
              }
              window.dispatchEvent(
                new CustomEvent("paayh:payment_verified", {
                  detail: { reference: paymentRef, data },
                })
              );
              window.dispatchEvent(new CustomEvent("paayh:balance_updated"));

              const typeLabel = isHlType
                ? "Daily Highlight"
                : data.type === "ad" ||
                  data.type === "publish_ad" ||
                  data.type === "continue_campaign"
                ? "Ad Campaign"
                : "Payment";
              showAppleAlert(
                `Your ${typeLabel} payment was confirmed and published live!`,
                "success",
                "Payment Successful"
              );
              return;
            }
            if (data.status === "failed" || data.status === "amount_mismatch") {
              sessionStorage.setItem(verifyKey, "failed");
              showAppleAlert(
                data.error || "Payment could not be verified or failed on the gateway.",
                "error",
                "Payment Failed"
              );
              return;
            }
          } catch (err) {
            console.warn("⚠️ Client verify payment notice:", err);
          }
        }
        sessionStorage.removeItem(verifyKey);
      };
      void verifyWithRetry();
    };

    const checkAndSetTab = () => {
      let finalTab: TabKey = initialTab;
      const urlParams = parseNormalizedSearchParams(window.location.search);
      const viewParam = urlParams.get("view") as TabKey;
      const editIdParam = urlParams.get("id");

      const cookiesList = document.cookie.split("; ");
      const editCookie = cookiesList.find((c) => c.trim().startsWith("paayh_edit_ad_id="));
      const cookieEditId = editCookie ? editCookie.trim().split("=")[1] : null;
      const finalEditId = editIdParam || cookieEditId;

      if (finalEditId) {
        sessionStorage.setItem("paayh_edit_ad_id", finalEditId);
        setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent("paayh_edit_ad", { detail: { adId: finalEditId } })
          );
        }, 50);
      }

      const paymentRefParam =
        urlParams.get("payment_ref") ||
        urlParams.get("reference") ||
        urlParams.get("trxref") ||
        urlParams.get("boost_ref");
      const boostRef =
        urlParams.get("boost_ref") || urlParams.get("reference") || urlParams.get("trxref");
      const gatewayRef =
        urlParams.get("reference") || urlParams.get("trxref") || urlParams.get("payment_ref");
      const paymentTypeParam = String(
        urlParams.get("payment_type") || urlParams.get("type") || ""
      ).toLowerCase();
      const isHighlightBoost =
        paymentTypeParam === "highlight" ||
        paymentTypeParam === "boost_highlight" ||
        urlParams.get("tab") === "highlights" ||
        sessionStorage.getItem("paayh_boost_type") === "highlight";

      if (boostRef && boostRef.startsWith("BOOST-")) {
        sessionStorage.setItem("paayh_boost_ref", boostRef);
        if (gatewayRef && gatewayRef !== boostRef) {
          sessionStorage.setItem("paayh_boost_gateway_ref", gatewayRef);
        }
        if (isHighlightBoost) {
          sessionStorage.setItem("paayh_boost_type", "highlight");
          sessionStorage.setItem("paayh_publications_subtab", "highlights");
          setPublicationSubTab("highlights");
          setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
        }
        finalTab = "myads";
        setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent("paayh_boost_ref", {
              detail: {
                reference: boostRef,
                gatewayReference: gatewayRef,
                isHighlight: isHighlightBoost,
                type: isHighlightBoost ? "highlight" : "ad",
              },
            })
          );
        }, 100);
      } else if (paymentRefParam) {
        const isHighlightCallback =
          urlParams.get("tab") === "highlights" || paymentTypeParam.includes("highlight");
        if (isHighlightCallback) {
          sessionStorage.setItem("paayh_publications_subtab", "highlights");
          setPublicationSubTab("highlights");
          setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
        }
        const isCampaignCallback =
          viewParam === "myads" ||
          isHighlightCallback ||
          paymentTypeParam.includes("ad") ||
          paymentTypeParam === "continue_campaign" ||
          paymentTypeParam === "boost_campaign";
        finalTab = isCampaignCallback ? "myads" : "statement";
        verifyPaymentCallback(paymentRefParam);
      }

      const sharedParamId =
        extractSharedAdIdFromSearchParams(urlParams) || initialSharedAdId || null;
      const sharedUnavailable =
        urlParams.get("adStatus") === "unavailable" || Boolean(initialSharedAdUnavailable);
      if (sharedParamId || sharedUnavailable) {
        finalTab = "feed";
      } else if (viewParam && (VALID_TABS.includes(viewParam) || (viewParam as string) === "mynews")) {
        finalTab = (viewParam as string) === "mynews" ? "myads" : viewParam;
      } else if (!boostRef && !paymentRefParam) {
        const tabCookie = cookiesList.find((c) => c.trim().startsWith("paayh_active_tab="));
        if (tabCookie) {
          const cookieTab = tabCookie.trim().split("=")[1] as TabKey;
          if (VALID_TABS.includes(cookieTab) || (cookieTab as string) === "mynews") {
            finalTab = (cookieTab as string) === "mynews" ? "myads" : cookieTab;
          }
        } else {
          const storedTab = sessionStorage.getItem("paayh_active_tab") as TabKey;
          if (storedTab && (VALID_TABS.includes(storedTab) || (storedTab as string) === "mynews")) {
            finalTab = (storedTab as string) === "mynews" ? "myads" : storedTab;
          }
        }
      }

      const subParam = urlParams.get("tab") || urlParams.get("sub");
      if ((viewParam as string) === "mynews" || subParam === "highlights") {
        setPublicationSubTab("highlights");
        setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
      } else if (subParam === "ads" || subParam === "adverts") {
        setPublicationSubTab("ads");
        setVisitedSubTabs((prev) => new Set([...prev, "ads"]));
      } else {
        const storedSub = sessionStorage.getItem("paayh_publications_subtab");
        if (storedSub === "highlights" || storedSub === "ads") {
          setPublicationSubTab(storedSub as "ads" | "highlights");
          setVisitedSubTabs((prev) => new Set([...prev, storedSub]));
        }
      }

      document.cookie = `paayh_active_tab=${finalTab}; path=/; max-age=604800; SameSite=Lax`;
      document.cookie = "paayh_edit_ad_id=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";

      setActiveTab(finalTab);
      sessionStorage.setItem("paayh_active_tab", finalTab);

      const isHighlights =
        (viewParam as string) === "mynews" ||
        subParam === "highlights" ||
        sessionStorage.getItem("paayh_boost_type") === "highlight";
      const targetUrl = buildLoggedInTargetUrl
        ? buildLoggedInTargetUrl(finalTab, sharedParamId, sharedUnavailable, isHighlights)
        : finalTab === "feed"
        ? sharedParamId
          ? `/logged-in?view=feed&sharedAdId=${encodeURIComponent(encodeAdBlurbToken(sharedParamId))}`
          : sharedUnavailable
          ? "/logged-in?view=feed&adStatus=unavailable"
          : "/logged-in"
        : finalTab === "myads" && isHighlights
        ? "/logged-in?view=myads&tab=highlights"
        : `/logged-in?view=${finalTab}`;

      window.history.replaceState({ paayhAuthRoot: true, tab: finalTab }, "", targetUrl);
      window.history.pushState({ paayhAuthGuard: true, tab: finalTab }, "", targetUrl);
    };

    checkAndSetTab();

    const handleTabChangeEvent = (event?: any) => {
      const detailTab = event?.detail?.tab;
      const stored = (sessionStorage.getItem("paayh_active_tab") as string) || "feed";
      const targetTab = detailTab || stored;

      if (targetTab === "mynews") {
        setActiveTab("myads");
        setPublicationSubTab("highlights");
        setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
        sessionStorage.setItem("paayh_active_tab", "myads");
        sessionStorage.setItem("paayh_publications_subtab", "highlights");
        document.cookie = `paayh_active_tab=myads; path=/; max-age=604800; SameSite=Lax`;
        window.history.replaceState(
          { paayhAuthGuard: true, tab: "myads" },
          "",
          "/logged-in?view=myads&tab=highlights"
        );
        return;
      }

      if (targetTab && VALID_TABS.includes(targetTab as TabKey)) {
        setActiveTab(targetTab as TabKey);
        sessionStorage.setItem("paayh_active_tab", targetTab);
        document.cookie = `paayh_active_tab=${targetTab}; path=/; max-age=604800; SameSite=Lax`;
        const targetUrl = targetTab === "feed" ? "/logged-in" : `/logged-in?view=${targetTab}`;
        window.history.replaceState({ paayhAuthGuard: true, tab: targetTab }, "", targetUrl);
      }
    };

    const handlePopState = () => {
      const currentTab = (sessionStorage.getItem("paayh_active_tab") as TabKey) || "feed";
      if (currentTab !== "feed") {
        setActiveTab("feed");
        sessionStorage.setItem("paayh_active_tab", "feed");
        document.cookie = `paayh_active_tab=feed; path=/; max-age=604800; SameSite=Lax`;
        window.history.replaceState({ paayhAuthRoot: true, tab: "feed" }, "", "/logged-in");
        window.history.pushState({ paayhAuthGuard: true, tab: "feed" }, "", "/logged-in");
        return;
      }
      window.history.pushState({ paayhAuthGuard: true, tab: "feed" }, "", "/logged-in");
    };

    window.addEventListener("paayh_tab_change", handleTabChangeEvent);
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("paayh_tab_change", handleTabChangeEvent);
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  useEffect(() => {
    const resolvedEmail = (email || sessionEmail || "").toLowerCase().trim();
    if (typeof window !== "undefined" && resolvedEmail) {
      try {
        if (
          typeof initialMonetized === "boolean" &&
          !sessionStorage.getItem("paayh_monetize_cache")
        ) {
          sessionStorage.setItem(
            "paayh_monetize_cache",
            JSON.stringify({
              email: resolvedEmail,
              isMonetized: initialMonetized,
              clicksCount: initialClicks || 0,
              clicksRemaining: Math.max(0, 500 - (initialClicks || 0)),
              atwTier: initialAtwTier || "ATW1",
              daysInactive: 0,
            })
          );
        }
      } catch {}
    }

    const warmIdleResources = () => {
      import("@/components/Ad/page");
      import("@/components/Monetize/page");
      import("@/components/MyAds/page");
      import("@/components/MyNews/page");
      import("@/components/News/page");
      import("@/components/Statement/page");
      import("@/components/Analytics/ClientAnalyticsPage");
      import("@/components/Update/page");
      import("@/components/Deactivate/page");

      if (typeof window !== "undefined" && resolvedEmail) {
        if (!sessionStorage.getItem("paayh_statement_cache")) {
          fetch("/api/payments/history?type=all")
            .then((r) => (r.ok ? r.json() : null))
            .then((unifiedData) => {
              if (unifiedData) {
                sessionStorage.setItem(
                  "paayh_statement_cache",
                  JSON.stringify({
                    profile: user || null,
                    payments: Array.isArray(unifiedData.payments) ? unifiedData.payments : [],
                    withdrawals: Array.isArray(unifiedData.withdrawals)
                      ? unifiedData.withdrawals
                      : [],
                  })
                );
              }
            })
            .catch(() => {});
        }
      }
    };

    const idleCallback = typeof window !== "undefined" && (window as any).requestIdleCallback;
    if (idleCallback) {
      const id = idleCallback(warmIdleResources, { timeout: 2500 });
      return () => {
        if ((window as any).cancelIdleCallback) (window as any).cancelIdleCallback(id);
      };
    }
    const timer = setTimeout(warmIdleResources, 1200);
    return () => clearTimeout(timer);
  }, [email, sessionEmail, initialMonetized, initialClicks, initialAtwTier, user]);

  useEffect(() => {
    const resolvedEmail = (email || sessionEmail || "").toLowerCase().trim();
    if (typeof window === "undefined" || !resolvedEmail) return;
    const isCampaignTab = activeTab === "myads" || activeTab === "adPage" || activeTab === "news";
    if (!isCampaignTab) return;
    if (!sessionStorage.getItem(`my_campaigns_data_${resolvedEmail}`)) {
      import("@/lib/campaignsClient")
        .then(({ fetchUserCampaignsShared }) => fetchUserCampaignsShared(resolvedEmail))
        .catch(() => {});
    }
  }, [activeTab, email, sessionEmail]);

  return {
    activeTab,
    visitedTabs,
    publicationSubTab,
    visitedSubTabs,
    handleSwitchSubTab,
  };
}
