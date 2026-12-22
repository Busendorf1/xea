"use client";

import { useState, useEffect, useRef } from "react";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { encodeAdBlurbToken, extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import { parseNormalizedSearchParams } from "@/lib/utils/searchParams";

function safeSessionGet(key: string): string | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSessionSet(key: string, value: string): void {
  try {
    if (typeof window !== "undefined") window.sessionStorage.setItem(key, value);
  } catch {}
}

function safeSessionRemove(key: string): void {
  try {
    if (typeof window !== "undefined") window.sessionStorage.removeItem(key);
  } catch {}
}

function readCookieValue(name: string): string | null {
  try {
    if (typeof document === "undefined") return null;
    const prefix = `${name}=`;
    const parts = document.cookie.split(";");
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx === -1) return null;
        const raw = trimmed.slice(eqIdx + 1);
        try {
          return decodeURIComponent(raw);
        } catch {
          return raw;
        }
      }
    }
  } catch {}
  return null;
}

function hasValidEmailMatch(rawJson: string | null, expectedEmail: string): boolean {
  if (!rawJson || !expectedEmail) return false;
  try {
    const parsed = JSON.parse(rawJson);
    const cachedEmail =
      typeof parsed?.email === "string"
        ? parsed.email.toLowerCase().trim()
        : typeof parsed?.profile?.email === "string"
        ? parsed.profile.email.toLowerCase().trim()
        : "";
    return Boolean(cachedEmail && cachedEmail === expectedEmail);
  } catch {
    return false;
  }
}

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
    safeSessionSet("paayh_publications_subtab", tab);
    const targetUrl =
      tab === "highlights" ? "/logged-in?view=myads&tab=highlights" : "/logged-in?view=myads";
    window.history.replaceState({ tab: "myads", sub: tab }, "", targetUrl);
  };

  const pendingDispatchTimersRef = useRef<number[]>([]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let isMounted = true;
    const resolvedEmailForNav = (email || sessionEmail || "").toLowerCase().trim();

    const scheduleDispatch = (fn: () => void, delayMs: number) => {
      const id = window.setTimeout(() => {
        pendingDispatchTimersRef.current = pendingDispatchTimersRef.current.filter((t) => t !== id);
        if (isMounted) fn();
      }, delayMs);
      pendingDispatchTimersRef.current.push(id);
    };

    const verifyPaymentCallback = (paymentRef: string) => {
      const verifyKey = `verified_ref:${paymentRef}`;
      const existingState = safeSessionGet(verifyKey);
      if (existingState === "verifying" || existingState === "completed") return;
      safeSessionSet(verifyKey, "verifying");

      const verifyWithRetry = async () => {
        const retryDelays = [0, 1500, 2500, 3500, 4500];
        for (let attempt = 0; attempt < retryDelays.length; attempt++) {
          if (!isMounted) return;
          if (retryDelays[attempt] > 0) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            if (!isMounted) return;
          }
          try {
            const res = await fetch(
              `/api/payments/verify?reference=${encodeURIComponent(paymentRef)}`,
              { cache: "no-store" }
            );
            const data = await res.json().catch(() => ({}));
            if (data.success || data.status === "success") {
              safeSessionSet(verifyKey, "completed");
              safeSessionRemove("paayh_statement_cache");
              if (resolvedEmailForNav) {
                safeSessionRemove(`paayh_statement_cache:${resolvedEmailForNav}`);
              }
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
                safeSessionSet("paayh_publications_subtab", "highlights");
                safeSessionSet("paayh_mynews_filter_tab", "active");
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
              safeSessionSet(verifyKey, "failed");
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
        safeSessionRemove(verifyKey);
      };
      void verifyWithRetry();
    };

    const checkAndSetTab = () => {
      let finalTab: TabKey = VALID_TABS.includes(initialTab) ? initialTab : "feed";
      const urlParams = parseNormalizedSearchParams(window.location.search);
      const viewParam = urlParams.get("view") as string | null;
      const editIdParam = urlParams.get("id");

      const cookieEditId = readCookieValue("paayh_edit_ad_id");
      const finalEditId = editIdParam || cookieEditId;

      if (finalEditId) {
        safeSessionSet("paayh_edit_ad_id", finalEditId);
        scheduleDispatch(() => {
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
        safeSessionGet("paayh_boost_type") === "highlight";

      if (boostRef && boostRef.startsWith("BOOST-")) {
        safeSessionSet("paayh_boost_ref", boostRef);
        if (gatewayRef && gatewayRef !== boostRef) {
          safeSessionSet("paayh_boost_gateway_ref", gatewayRef);
        }
        if (isHighlightBoost) {
          safeSessionSet("paayh_boost_type", "highlight");
          safeSessionSet("paayh_publications_subtab", "highlights");
          setPublicationSubTab("highlights");
          setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
        }
        finalTab = "myads";
        scheduleDispatch(() => {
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
          safeSessionSet("paayh_publications_subtab", "highlights");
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
      } else if (viewParam && (VALID_TABS.includes(viewParam as TabKey) || viewParam === "mynews")) {
        finalTab = viewParam === "mynews" ? "myads" : (viewParam as TabKey);
      } else if (!boostRef && !paymentRefParam) {
        const cookieTab = readCookieValue("paayh_active_tab");
        if (cookieTab && (VALID_TABS.includes(cookieTab as TabKey) || cookieTab === "mynews")) {
          finalTab = cookieTab === "mynews" ? "myads" : (cookieTab as TabKey);
        } else {
          const storedTab = safeSessionGet("paayh_active_tab");
          if (storedTab && (VALID_TABS.includes(storedTab as TabKey) || storedTab === "mynews")) {
            finalTab = storedTab === "mynews" ? "myads" : (storedTab as TabKey);
          }
        }
      }

      const subParam = urlParams.get("tab") || urlParams.get("sub");
      if (viewParam === "mynews" || subParam === "highlights") {
        setPublicationSubTab("highlights");
        setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
      } else if (subParam === "ads" || subParam === "adverts") {
        setPublicationSubTab("ads");
        setVisitedSubTabs((prev) => new Set([...prev, "ads"]));
      } else {
        const storedSub = safeSessionGet("paayh_publications_subtab");
        if (storedSub === "highlights" || storedSub === "ads") {
          setPublicationSubTab(storedSub as "ads" | "highlights");
          setVisitedSubTabs((prev) => new Set([...prev, storedSub]));
        }
      }

      try {
        document.cookie = `paayh_active_tab=${encodeURIComponent(finalTab)}; path=/; max-age=604800; SameSite=Lax`;
        document.cookie = "paayh_edit_ad_id=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
      } catch {}

      setActiveTab(finalTab);
      safeSessionSet("paayh_active_tab", finalTab);

      const isHighlights =
        viewParam === "mynews" ||
        subParam === "highlights" ||
        safeSessionGet("paayh_boost_type") === "highlight";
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

      window.history.replaceState({ tab: finalTab }, "", targetUrl);
    };

    checkAndSetTab();

    const handleTabChangeEvent = (event?: Event) => {
      const detailTab = (event as CustomEvent<{ tab?: string }> | undefined)?.detail?.tab;
      const stored = safeSessionGet("paayh_active_tab") || "feed";
      const targetTab = detailTab || stored;

      if (targetTab === "mynews") {
        setActiveTab("myads");
        setPublicationSubTab("highlights");
        setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
        safeSessionSet("paayh_active_tab", "myads");
        safeSessionSet("paayh_publications_subtab", "highlights");
        try {
          document.cookie = `paayh_active_tab=myads; path=/; max-age=604800; SameSite=Lax`;
        } catch {}
        window.history.replaceState({ tab: "myads" }, "", "/logged-in?view=myads&tab=highlights");
        return;
      }

      if (targetTab && VALID_TABS.includes(targetTab as TabKey)) {
        setActiveTab(targetTab as TabKey);
        safeSessionSet("paayh_active_tab", targetTab);
        try {
          document.cookie = `paayh_active_tab=${encodeURIComponent(targetTab)}; path=/; max-age=604800; SameSite=Lax`;
        } catch {}
        const targetUrl = targetTab === "feed" ? "/logged-in" : `/logged-in?view=${targetTab}`;
        window.history.replaceState({ tab: targetTab }, "", targetUrl);
      }
    };

    const handlePopState = () => {
      const params = parseNormalizedSearchParams(window.location.search);
      const rawView = params.get("view");
      const subParam = params.get("tab") || params.get("sub");
      const normalized = rawView === "mynews" ? "myads" : rawView;
      const nextTab: TabKey =
        normalized && VALID_TABS.includes(normalized as TabKey)
          ? (normalized as TabKey)
          : "feed";
      setActiveTab(nextTab);
      safeSessionSet("paayh_active_tab", nextTab);
      if (rawView === "mynews" || subParam === "highlights") {
        setPublicationSubTab("highlights");
        setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
      } else if (subParam === "ads" || subParam === "adverts") {
        setPublicationSubTab("ads");
      }
      try {
        document.cookie = `paayh_active_tab=${encodeURIComponent(nextTab)}; path=/; max-age=604800; SameSite=Lax`;
      } catch {}
    };

    window.addEventListener("paayh_tab_change", handleTabChangeEvent);
    window.addEventListener("popstate", handlePopState);
    return () => {
      isMounted = false;
      for (const timerId of pendingDispatchTimersRef.current) {
        window.clearTimeout(timerId);
      }
      pendingDispatchTimersRef.current = [];
      window.removeEventListener("paayh_tab_change", handleTabChangeEvent);
      window.removeEventListener("popstate", handlePopState);
    };
  }, [
    initialTab,
    initialSharedAdId,
    initialSharedAdUnavailable,
    email,
    sessionEmail,
    resolvePaymentVerificationSubTab,
    buildLoggedInTargetUrl,
  ]);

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
    const isSharedAdMode = Boolean(initialSharedAdId || initialSharedAdUnavailable);
    if (typeof window !== "undefined" && resolvedEmail) {
      try {
        const existingMonetize = safeSessionGet("paayh_monetize_cache");
        const monetizeOwned = hasValidEmailMatch(existingMonetize, resolvedEmail);
        if (existingMonetize && !monetizeOwned) {
          safeSessionRemove("paayh_monetize_cache");
        }
        if (typeof initialMonetized === "boolean" && (!existingMonetize || !monetizeOwned)) {
          safeSessionSet(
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

        const existingStmt = safeSessionGet("paayh_statement_cache");
        if (existingStmt && !hasValidEmailMatch(existingStmt, resolvedEmail)) {
          safeSessionRemove("paayh_statement_cache");
        }
      } catch {}
    }

    if (isSharedAdMode) {
      return;
    }

    const conn = typeof navigator !== "undefined" ? (navigator as any).connection : undefined;
    const isSlowOrSaveData =
      Boolean(conn?.saveData) ||
      conn?.effectiveType === "slow-2g" ||
      conn?.effectiveType === "2g";
    if (isSlowOrSaveData) {
      return;
    }

    const warmIdleResources = () => {
      void import("@/components/Ad/page");
      void import("@/components/Monetize/page");
      void import("@/components/MyAds/page");
      void import("@/components/MyNews/page");
      void import("@/components/News/page");
      void import("@/components/Statement/page");
      void import("@/components/Analytics/ClientAnalyticsPage");
      void import("@/components/Update/page");
      void import("@/components/Deactivate/page");

      if (typeof window !== "undefined" && resolvedEmail) {
        const cachedStmt = safeSessionGet("paayh_statement_cache");
        if (!hasValidEmailMatch(cachedStmt, resolvedEmail)) {
          fetch("/api/payments/history?type=all")
            .then((r) => (r.ok ? r.json() : null))
            .then((unifiedData) => {
              if (unifiedData) {
                safeSessionSet(
                  "paayh_statement_cache",
                  JSON.stringify({
                    email: resolvedEmail,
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
    const timer = window.setTimeout(warmIdleResources, 1200);
    return () => window.clearTimeout(timer);
  }, [
    email,
    sessionEmail,
    initialMonetized,
    initialClicks,
    initialAtwTier,
    user,
    initialSharedAdId,
    initialSharedAdUnavailable,
  ]);

  useEffect(() => {
    const resolvedEmail = (email || sessionEmail || "").toLowerCase().trim();
    if (typeof window === "undefined" || !resolvedEmail) return;
    const isCampaignTab = activeTab === "myads" || activeTab === "adPage" || activeTab === "news";
    if (!isCampaignTab) return;
    if (!safeSessionGet(`my_campaigns_data_${resolvedEmail}`)) {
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
