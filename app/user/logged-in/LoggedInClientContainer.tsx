"use client";

import { useState, useEffect } from "react";
import dynamic from "next/dynamic";
import { useLocationRecalibration } from "@/hooks/useLocationRecalibration";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import myAdsStyles from "../myads/page.module.css";
import AppleSpinner from "@/components/ui/AppleSpinner";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import ProofOfLocationModal from "@/components/ui/ProofOfLocationModal";
import { encodeAdBlurbToken, extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import { parseNormalizedSearchParams } from "@/lib/utils/searchParams";

import {
  MonetizeSkeleton,
  FormSkeleton,
  PublicationsSkeleton,
  ProfileSkeleton,
  FeedPageSkeleton,
} from "@/components/ui/PageSkeletons";

// Dynamic Code Splitting with Skeleton Suspense fallbacks (Zero generic spinner/loader)
const MultiStepAdForm = dynamic(() => import("@/components/Ad/page"), {
  loading: () => <FormSkeleton />,
  ssr: false,
});

const Monetize = dynamic(() => import("@/components/Monetize/page"), {
  loading: () => <MonetizeSkeleton />,
  ssr: false,
});

const MyNews = dynamic(() => import("@/components/MyNews/page"), {
  loading: () => <PublicationsSkeleton />,
  ssr: false,
});

const MyAds = dynamic(() => import("@/components/MyAds/page"), {
  loading: () => <PublicationsSkeleton />,
  ssr: false,
});

const UpdateProfile = dynamic(() => import("@/components/Update/page"), {
  loading: () => <ProfileSkeleton />,
  ssr: false,
});

const NewsComponent = dynamic(() => import("@/components/News/page"), {
  loading: () => <PublicationsSkeleton />,
  ssr: false,
});

const DeactivateAccount = dynamic(() => import("@/components/Deactivate/page"), {
  loading: () => <FormSkeleton />,
  ssr: false,
});

const StatementPageContent = dynamic(() => import("@/components/Statement/page"), {
  loading: () => <PublicationsSkeleton />,
  ssr: false,
});

const BecomeAgentPage = dynamic(() => import("@/components/AgentSystem/AgentSystem"), {
  loading: () => <FormSkeleton />,
  ssr: false,
});

import DashboardClient from "@/components/DashboardClient/page";

export type TabKey = 
  | "feed"
  | "adPage" 
  | "monetize" 
  | "agent"
  | "myads" 
  | "profile" 
  | "statement" 
  | "news" 
  | "deactivate";

interface Props {
  session: any;
  initialMonetized?: boolean;
  initialHasCancelled?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  initialTab?: TabKey;
  user?: any;
  parsedInterest?: any;
  email?: string;
  initialAds?: any[];
  initialProfiles?: Record<string, any>;
  initialHighlights?: any[];
  initialHighlightProfiles?: Record<string, any>;
  initialSharedAdId?: string | null;
  initialSharedAdUnavailable?: boolean;
  initialSharedAd?: any;
  initialSharedAdProfiles?: Record<string, any>;
}

const VALID_TABS: TabKey[] = ["feed", "adPage", "monetize", "agent", "myads", "profile", "statement", "news", "deactivate"];

export default function LoggedInClientContainer({ 
  session, 
  initialMonetized, 
  initialHasCancelled,
  initialClicks, 
  initialAtwTier,
  initialTab = "feed",
  user,
  parsedInterest,
  email,
  initialAds,
  initialProfiles,
  initialHighlights,
  initialHighlightProfiles,
  initialSharedAdId,
  initialSharedAdUnavailable,
  initialSharedAd,
  initialSharedAdProfiles,
}: Props) {
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const [visitedTabs, setVisitedTabs] = useState<Set<TabKey>>(() => new Set([initialTab]));
  const [publicationSubTab, setPublicationSubTab] = useState<"ads" | "highlights">("ads");
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<string>>(() => new Set(["ads"]));

  const handleSwitchSubTab = (tab: "ads" | "highlights") => {
    setPublicationSubTab(tab);
    setVisitedSubTabs((prev) => new Set([...prev, tab]));
    sessionStorage.setItem("paayh_publications_subtab", tab);
    const targetUrl = tab === "highlights" ? "/logged-in?view=myads&tab=highlights" : "/logged-in?view=myads";
    window.history.replaceState(null, "", targetUrl);
  };

  // Seamless location recalibration on login / session start (GPS if granted, IP fallback if blocked)
  useLocationRecalibration({
    userCountry: user?.country,
    userState: user?.state,
    userLocation: user?.location,
    enabled: !!(email || session?.user?.email),
  });

  const checkAndSetTab = () => {
    if (typeof window === "undefined") return;

    let finalTab: TabKey = initialTab;

    // 1. Check query param first (e.g. ?view=monetize)
    const urlParams = parseNormalizedSearchParams(window.location.search);
    const viewParam = urlParams.get("view") as TabKey;
    const editIdParam = urlParams.get("id");

    // Check cookie for edit id
    const cookiesList = document.cookie.split("; ");
    const editCookie = cookiesList.find((c) => c.trim().startsWith("paayh_edit_ad_id="));
    const cookieEditId = editCookie ? editCookie.trim().split("=")[1] : null;
    const finalEditId = editIdParam || cookieEditId;

    if (finalEditId) {
      sessionStorage.setItem("paayh_edit_ad_id", finalEditId);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent("paayh_edit_ad", { detail: { adId: finalEditId } }));
      }, 50);
    }

    const paymentRefParam =
      urlParams.get("payment_ref") ||
      urlParams.get("reference") ||
      urlParams.get("trxref") ||
      urlParams.get("boost_ref");
    const boostRef = urlParams.get("boost_ref") || urlParams.get("reference") || urlParams.get("trxref");
    const gatewayRef = urlParams.get("reference") || urlParams.get("trxref") || urlParams.get("payment_ref");
    const paymentTypeParam = String(urlParams.get("payment_type") || urlParams.get("type") || "").toLowerCase();
    const isHighlightBoost =
      paymentTypeParam === "highlight" ||
      paymentTypeParam === "boost_highlight" ||
      urlParams.get("tab") === "highlights" ||
      (typeof window !== "undefined" && sessionStorage.getItem("paayh_boost_type") === "highlight");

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
      // General payment callback (e.g. ad, highlight, or brand subscription payment)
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
      const paymentRef = paymentRefParam;

      if (paymentRef) {
        const verifyKey = `verified_ref:${paymentRef}`;
        const existingState = sessionStorage.getItem(verifyKey);
        if (existingState !== "verifying" && existingState !== "completed") {
          sessionStorage.setItem(verifyKey, "verifying");

          const verifyWithRetry = async () => {
            const retryDelays = [0, 1500, 2500, 3500, 4500];
            for (let attempt = 0; attempt < retryDelays.length; attempt++) {
              if (retryDelays[attempt] > 0) {
                await new Promise((r) => setTimeout(r, retryDelays[attempt]));
              }
              try {
                const res = await fetch(`/api/payments/verify?reference=${encodeURIComponent(paymentRef)}`, {
                  cache: "no-store",
                });
                const data = await res.json().catch(() => ({}));
                if (data.success || data.status === "success") {
                  sessionStorage.setItem(verifyKey, "completed");
                  sessionStorage.removeItem("paayh_statement_cache");
                  const isHlType =
                    data.type === "highlight" ||
                    data.type === "publish_highlight" ||
                    data.type === "boost_highlight";
                  if (isHlType) {
                    sessionStorage.setItem("paayh_publications_subtab", "highlights");
                    sessionStorage.setItem("paayh_mynews_filter_tab", "active");
                    setPublicationSubTab("highlights");
                    setVisitedSubTabs((prev) => new Set([...prev, "highlights"]));
                  } else if (
                    data.type === "ad" ||
                    data.type === "publish_ad" ||
                    data.type === "boost_campaign" ||
                    data.type === "continue_campaign"
                  ) {
                    setPublicationSubTab("ads");
                  }
                  window.dispatchEvent(
                    new CustomEvent("paayh:payment_verified", { detail: { reference: paymentRef, data } })
                  );
                  window.dispatchEvent(new CustomEvent("paayh:balance_updated"));

                  const typeLabel = isHlType
                    ? "Daily Highlight"
                    : data.type === "ad" || data.type === "publish_ad" || data.type === "continue_campaign"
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
            // Clear transient lock so refreshing or revisiting re-verifies cleanly
            sessionStorage.removeItem(verifyKey);
          };
          void verifyWithRetry();
        }
      }
    }

    const sharedParamId = extractSharedAdIdFromSearchParams(urlParams) || initialSharedAdId || null;
    const sharedUnavailable = urlParams.get("adStatus") === "unavailable" || Boolean(initialSharedAdUnavailable);
    if (sharedParamId || sharedUnavailable) {
      finalTab = "feed";
    } else if (viewParam && (VALID_TABS.includes(viewParam) || (viewParam as string) === "mynews")) {
      finalTab = (viewParam as string) === "mynews" ? "myads" : viewParam;
    } else if (!boostRef && !paymentRefParam) {
      // 2. Check for cookie set by server redirects
      const tabCookie = cookiesList.find((c) => c.trim().startsWith("paayh_active_tab="));
      if (tabCookie) {
        const cookieTab = tabCookie.trim().split("=")[1] as TabKey;
        if (VALID_TABS.includes(cookieTab) || (cookieTab as string) === "mynews") {
          finalTab = (cookieTab as string) === "mynews" ? "myads" : cookieTab;
        }
      } else {
        // 3. Check sessionStorage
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

    // Keep active tab cookie fresh so server SSR renders the exact active tab on refresh with ZERO dashboard flash
    document.cookie = `paayh_active_tab=${finalTab}; path=/; max-age=604800; SameSite=Lax`;
    document.cookie = "paayh_edit_ad_id=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";

    setActiveTab(finalTab);
    sessionStorage.setItem("paayh_active_tab", finalTab);

    const isHighlights = (viewParam as string) === "mynews" || subParam === "highlights" || (typeof window !== "undefined" && sessionStorage.getItem("paayh_boost_type") === "highlight");
    const targetUrl =
      finalTab === "feed"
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

  useEffect(() => {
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
        const targetUrl = "/logged-in?view=myads&tab=highlights";
        window.history.replaceState({ paayhAuthGuard: true, tab: "myads" }, "", targetUrl);
        return;
      }

      if (targetTab && VALID_TABS.includes(targetTab as TabKey)) {
        setActiveTab(targetTab as TabKey);
        document.cookie = `paayh_active_tab=${targetTab}; path=/; max-age=604800; SameSite=Lax`;
        const targetUrl = targetTab === "feed" ? "/logged-in" : `/logged-in?view=${targetTab}`;
        window.history.replaceState({ paayhAuthGuard: true, tab: targetTab }, "", targetUrl);
      }
    };

    const handlePopState = () => {
      const currentTab = (sessionStorage.getItem("paayh_active_tab") as TabKey) || "feed";

      // If user is on a secondary tab and clicks Back, return them smoothly to the main Feed tab
      if (currentTab !== "feed") {
        setActiveTab("feed");
        sessionStorage.setItem("paayh_active_tab", "feed");
        document.cookie = `paayh_active_tab=feed; path=/; max-age=604800; SameSite=Lax`;
        window.history.replaceState({ paayhAuthRoot: true, tab: "feed" }, "", "/logged-in");
        window.history.pushState({ paayhAuthGuard: true, tab: "feed" }, "", "/logged-in");
        return;
      }

      // If user is already on the root Feed tab and clicks Back (which would otherwise lead back to the initial login point),
      // block exiting to login and keep them anchored on /logged-in unless they explicitly click Logout.
      window.history.pushState({ paayhAuthGuard: true, tab: "feed" }, "", "/logged-in");
    };

    window.addEventListener("paayh_tab_change", handleTabChangeEvent);
    window.addEventListener("popstate", handlePopState);

    return () => {
      window.removeEventListener("paayh_tab_change", handleTabChangeEvent);
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  // Maintain visited tabs set for 0ms Keep-Alive component caching
  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  // Background preloading of dynamic import JS bundles & SWR data caches during browser idle time
  useEffect(() => {
    const resolvedEmail = (email || session?.user?.email || "").toLowerCase().trim();
    if (typeof window !== "undefined" && resolvedEmail) {
      try {
        if (typeof initialMonetized === "boolean" && !sessionStorage.getItem("paayh_monetize_cache")) {
          const monetizePayload = JSON.stringify({
            email: resolvedEmail,
            isMonetized: initialMonetized,
            clicksCount: initialClicks || 0,
            clicksRemaining: Math.max(0, 500 - (initialClicks || 0)),
            atwTier: initialAtwTier || "ATW1",
            daysInactive: 0,
          });
          sessionStorage.setItem("paayh_monetize_cache", monetizePayload);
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
      import("@/components/Update/page");
      import("@/components/Deactivate/page");

      if (typeof window !== "undefined" && resolvedEmail) {
        // Warm Statement cache in background if not yet cached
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
                    withdrawals: Array.isArray(unifiedData.withdrawals) ? unifiedData.withdrawals : [],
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
    } else {
      const timer = setTimeout(warmIdleResources, 1200);
      return () => clearTimeout(timer);
    }
  }, [email, session?.user?.email, initialMonetized, initialClicks, initialAtwTier, user]);

  // Only prefetch /api/campaigns when the user navigates to an advertiser/campaign tab (never for pure viewers)
  useEffect(() => {
    const resolvedEmail = (email || session?.user?.email || "").toLowerCase().trim();
    if (typeof window === "undefined" || !resolvedEmail) return;
    const isCampaignTab = activeTab === "myads" || activeTab === "adPage" || activeTab === "news";
    if (!isCampaignTab) return;
    if (!sessionStorage.getItem(`my_campaigns_data_${resolvedEmail}`)) {
      import("@/lib/campaignsClient")
        .then(({ fetchUserCampaignsShared }) => fetchUserCampaignsShared(resolvedEmail))
        .catch(() => {});
    }
  }, [activeTab, email, session?.user?.email]);

  if (activeTab === "feed") {
    return (
      <>
        <ProofOfLocationModal
          email={email || session?.user?.email}
          user={user}
        />
        <DashboardClient 
          user={user} 
          parsedInterest={parsedInterest} 
          email={email || session?.user?.email} 
          initialAds={initialAds}
          initialProfiles={initialProfiles}
          initialHighlights={initialHighlights}
          initialHighlightProfiles={initialHighlightProfiles}
          initialSharedAdId={initialSharedAdId}
          initialSharedAdUnavailable={initialSharedAdUnavailable}
          initialSharedAd={initialSharedAd}
          initialSharedAdProfiles={initialSharedAdProfiles}
        />
      </>
    );
  }

  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: "var(--background)", color: "var(--foreground)" }}>
      <ProofOfLocationModal
        email={email || session?.user?.email}
        user={user}
      />
      <HeaderJoin />

      {/* Main Dynamic View Content: Keep adPage form state alive if visited; unmount polling tabs when inactive */}
      <main className="flex-1">
        {visitedTabs.has("adPage") && (
          <div style={{ display: activeTab === "adPage" ? "block" : "none" }} className="py-4">
            <MultiStepAdForm session={session} initialProfile={user} />
          </div>
        )}

        {activeTab === "monetize" && (
          <div className="py-4">
            <Monetize 
              session={session} 
              initialMonetized={initialMonetized}
              initialHasCancelled={initialHasCancelled}
              initialClicks={initialClicks}
              initialAtwTier={initialAtwTier}
            />
          </div>
        )}

        {activeTab === "agent" && (
          <div className="py-4">
            <BecomeAgentPage />
          </div>
        )}

        {activeTab === "myads" && (
          <div className={myAdsStyles.pageContainer}>
            <h1 className={myAdsStyles.pageTitle}>Publications</h1>

            {/* Switch between seeing Highlights and Adverts */}
            <div className={myAdsStyles.switchContainer} role="tablist" aria-label="Publications View">
              <div className={myAdsStyles.switchBar}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={publicationSubTab === "ads"}
                  className={`${myAdsStyles.switchBtn} ${
                    publicationSubTab === "ads" ? myAdsStyles.switchBtnActive : ""
                  }`}
                  onClick={() => handleSwitchSubTab("ads")}
                >
                  <span>Adverts</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={publicationSubTab === "highlights"}
                  className={`${myAdsStyles.switchBtn} ${
                    publicationSubTab === "highlights" ? myAdsStyles.switchBtnActive : ""
                  }`}
                  onClick={() => handleSwitchSubTab("highlights")}
                >
                  <span>Highlights</span>
                </button>
              </div>
            </div>

            <div style={{ display: publicationSubTab === "ads" ? "block" : "none" }}>
              {visitedSubTabs.has("ads") && (
                <section className={myAdsStyles.section}>
                  <MyAds session={session} />
                </section>
              )}
            </div>

            <div style={{ display: publicationSubTab === "highlights" ? "block" : "none" }}>
              {visitedSubTabs.has("highlights") && (
                <section className={myAdsStyles.section}>
                  <MyNews session={session} />
                </section>
              )}
            </div>
          </div>
        )}

        {activeTab === "news" && (
          <div className="py-4">
            <NewsComponent session={session} initialProfile={user} />
          </div>
        )}

        {activeTab === "statement" && (
          <div>
            <StatementPageContent initialProfile={user} />
          </div>
        )}

        {activeTab === "profile" && (
          <div className="py-4">
            <UpdateProfile email={session.user?.email} />
          </div>
        )}

        {activeTab === "deactivate" && (
          <div className="py-4">
            <DeactivateAccount session={session} />
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}
