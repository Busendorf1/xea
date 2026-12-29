"use client";

import dynamic from "next/dynamic";
import { useLocationRecalibration } from "@/hooks/useLocationRecalibration";
import { useSessionHeartbeat } from "@/lib/hooks/useSessionHeartbeat";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import ProofOfLocationModal from "@/components/ui/ProofOfLocationModal";
import DashboardClient from "@/components/DashboardClient/page";
import {
  MonetizeSkeleton,
  FormSkeleton,
  PublicationsSkeleton,
  ProfileSkeleton,
} from "@/components/ui/PageSkeletons";
import PublicationsTabView from "./_components/PublicationsTabView";
import { useLoggedInNavigation, type TabKey } from "./_components/useLoggedInNavigation";
import { encodeAdBlurbToken } from "@/lib/utils/adShare";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import styles from "./LoggedInClientContainer.module.css";

export type { TabKey };

function resolvePaymentVerificationSubTab(data: { type?: string }): "ads" | "highlights" | null {
  if (
    data.type === "highlight" ||
    data.type === "publish_highlight" ||
    data.type === "boost_highlight"
  ) {
    return "highlights";
  }
  if (
    data.type === "ad" ||
    data.type === "publish_ad" ||
    data.type === "boost_campaign" ||
    data.type === "continue_campaign"
  ) {
    return "ads";
  }
  return null;
}

function buildLoggedInTargetUrl(
  finalTab: TabKey,
  sharedParamId: string | null,
  sharedUnavailable: boolean,
  isHighlights: boolean
): string {
  if (finalTab === "feed") {
    if (sharedParamId) {
      return `/logged-in?view=feed&sharedAdId=${encodeURIComponent(encodeAdBlurbToken(sharedParamId))}`;
    }
    return sharedUnavailable ? "/logged-in?view=feed&adStatus=unavailable" : "/logged-in";
  }
  return finalTab === "myads" && isHighlights
    ? "/logged-in?view=myads&tab=highlights"
    : `/logged-in?view=${finalTab}`;
}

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

const ClientAnalyticsPage = dynamic(
  () => import("@/components/Analytics/ClientAnalyticsPage"),
  {
    loading: () => <PublicationsSkeleton />,
    ssr: false,
  }
);

const BecomeAgentPage = dynamic(
  () => import("@/components/AgentSystem/AgentSystem"),
  {
    loading: () => <FormSkeleton />,
    ssr: false,
  }
);

const SessionHistoryPanel = dynamic(
  () => import("@/components/DashboardClient/SessionHistoryPanel"),
  {
    loading: () => <PublicationsSkeleton />,
    ssr: false,
  }
);

const LanguageSelectionPage = dynamic(
  () => import("@/components/DashboardClient/LanguageSelectionPage"),
  {
    loading: () => <PublicationsSkeleton />,
    ssr: false,
  }
);

const ActiveDevicesPage = dynamic(
  () => import("@/components/DashboardClient/ActiveDevicesPage"),
  {
    loading: () => <PublicationsSkeleton />,
    ssr: false,
  }
);

const HelpCenter = dynamic(
  () => import("@/components/HelpCenter/page"),
  {
    loading: () => <FormSkeleton />,
    ssr: false,
  }
);

interface Props {
  session: any;
  initialMonetized?: boolean;
  initialHasCancelled?: boolean;
  initialMonetizationDisabled?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  initialTab?: TabKey;
  initialOpenPinReset?: boolean;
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

export default function LoggedInClientContainer({
  session,
  initialMonetized,
  initialHasCancelled,
  initialMonetizationDisabled,
  initialClicks,
  initialAtwTier,
  initialTab = "feed",
  initialOpenPinReset = false,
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
  const {
    activeTab,
    visitedTabs,
    publicationSubTab,
    visitedSubTabs,
    handleSwitchSubTab,
  } = useLoggedInNavigation({
    initialTab,
    initialOpenPinReset,
    initialSharedAdId,
    initialSharedAdUnavailable,
    email,
    sessionEmail: session?.user?.email,
    initialMonetized,
    initialHasCancelled,
    initialMonetizationDisabled,
    initialClicks,
    initialAtwTier,
    user,
    resolvePaymentVerificationSubTab,
    buildLoggedInTargetUrl,
  });

  useLocationRecalibration({
    email: email || session?.user?.email,
    userCountry: user?.country,
    userState: user?.state,
    userLocation: user?.location,
    enabled: !!(email || session?.user?.email),
  });

  const sessionLoginAtRaw = session?.user?.loginAt;
  const sessionLoginAtMs =
    typeof sessionLoginAtRaw === "number" && Number.isFinite(sessionLoginAtRaw)
      ? sessionLoginAtRaw
      : null;
  useSessionHeartbeat(Boolean(email || session?.user?.email), sessionLoginAtMs);

  if (activeTab === "feed" || activeTab === "bookmarks") {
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
          centerView={activeTab === "bookmarks" ? "bookmarks" : "feed"}
        />
      </>
    );
  }

  return (
    <div className={styles.shell}>
      <ProofOfLocationModal
        email={email || session?.user?.email}
        user={user}
      />
      <HeaderJoin />

      <main className={styles.main}>
        {visitedTabs.has("adPage") && (
          <div
            className={`${
              activeTab === "adPage" ? styles.visibleBlock : styles.hiddenBlock
            } py-4`}
          >
            <MultiStepAdForm session={session} initialProfile={user} />
          </div>
        )}

        {activeTab === "monetize" && (
          <div className="py-4">
            <Monetize
              session={session}
              initialMonetized={initialMonetized}
              initialHasCancelled={initialHasCancelled}
              initialMonetizationDisabled={initialMonetizationDisabled}
              initialClicks={initialClicks}
              initialAtwTier={initialAtwTier}
              userCountry={user?.country}
            />
          </div>
        )}

        {activeTab === "agent" && (
          <div className="py-4">
            <BecomeAgentPage
              userEmail={email || session?.user?.email}
              formatCurrency={(amount) =>
                globalFormatCurrency(amount, user?.country, { convertFromNgn: true })
              }
            />
          </div>
        )}

        {activeTab === "myads" && (
          <PublicationsTabView
            session={session}
            publicationSubTab={publicationSubTab}
            visitedSubTabs={visitedSubTabs}
            onSwitchSubTab={handleSwitchSubTab}
            MyAdsComponent={MyAds}
            MyNewsComponent={MyNews}
          />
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

        {activeTab === "analytics" && (
          <div>
            <ClientAnalyticsPage user={user} email={email || session?.user?.email} />
          </div>
        )}

        {activeTab === "sessions" && (
          <div>
            <SessionHistoryPanel
              userCountry={user?.country}
              onBackToFeed={() => {
                try {
                  sessionStorage.setItem("paayh_active_tab", "feed");
                } catch {}
                window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
              }}
            />
          </div>
        )}

        {activeTab === "language" && (
          <div>
            <LanguageSelectionPage
              onBackToFeed={() => {
                try {
                  sessionStorage.setItem("paayh_active_tab", "feed");
                } catch {}
                window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
              }}
            />
          </div>
        )}

        {activeTab === "devices" && (
          <div>
            <ActiveDevicesPage
              onBackToFeed={() => {
                try {
                  sessionStorage.setItem("paayh_active_tab", "feed");
                } catch {}
                window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
              }}
            />
          </div>
        )}

        {activeTab === "help" && (
          <div>
            <HelpCenter
              session={session}
              embedded
              onBackToFeed={() => {
                try {
                  sessionStorage.setItem("paayh_active_tab", "feed");
                } catch {}
                window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
              }}
            />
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
