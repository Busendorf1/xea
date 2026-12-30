"use client";

import React, { useState, useEffect, useRef, useCallback, Suspense } from "react";
import { Settings, ChevronDown, X } from "lucide-react";
import { useTheme } from "../ThemeProvider";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useFoldableViewport } from "@/lib/hooks/useFoldableViewport";
import Newsdisplay from "@/components/Newsdisplay/page";
import InviteLink from "@/components/InviteLink/page";
import FeedSkeleton from "@/components/ui/FeedSkeleton";
import Collapsible from "../ui/Collapsible";
import Footer from "../Footers/page";
import type { TransferSuccessData } from "@/components/ui/TransferSuccessModal";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import Feed from "@/components/Feed/page";
import BookmarksFeed from "@/components/Feed/BookmarksFeed";

import { UserProfile, DashboardClientProps, parseToArray } from "./types";
import { useDashboardSync } from "./useDashboardSync";
import DashboardHeader from "./DashboardHeader";
import DashboardProfileCard from "./DashboardProfileCard";
import DashboardWalletCard from "./DashboardWalletCard";
import AdCreditQuickBanner from "./AdCreditQuickBanner";
import PersonaDrawer from "./PersonaDrawer";
import AccountNavLinks from "./AccountNavLinks";
import InactivityWarningModal from "./InactivityWarningModal";
import DashboardModalsPortal from "./DashboardModalsPortal";
import {
  readInactivityDismissedForViewer,
  setInactivityDismissedForViewer,
} from "@/lib/utils/scopedClientStorage";
import styles from "./page.module.css";

export type { UserProfile };

export default function DashboardClient({
  user: initialUser,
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
  centerView = "feed",
}: DashboardClientProps) {
  const { theme, setTheme } = useTheme();
  const {
    user,
    setUser,
    notifications,
    showEarnFeedback,
    showMutualFeedback,
    bookmarkUnreadCount,
    refreshProfileQuietly,
    fetchNotifications,
    handleEarnSuccess,
    handleMutualSuccess,
    handleMarkAsRead,
    handleMarkAllAsRead,
    handleDeleteSelectedNotifs,
    handleDeleteAllNotifs,
  } = useDashboardSync(initialUser, email);

  // Wallet values are stored in NGN; convert to USD for users outside Nigeria (display only).
  const formatCurrency = (amount: number | string) =>
    globalFormatCurrency(amount, user?.country, { convertFromNgn: true });

  // Modal display states
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [showSendMoneyModal, setShowSendMoneyModal] = useState(false);
  const [transferSuccessData, setTransferSuccessData] = useState<TransferSuccessData | null>(null);

  // Inactivity warning state (initialized deterministically for SSR parity, hydrated on mount)
  const [inactivityDismissed, setInactivityDismissed] = useState(false);

  // Balance visibility toggle (locked by default until 4-digit Wallet PIN is verified)
  const [showBalance, setShowBalance] = useState(false);
  const [walletUnlockToken, setWalletUnlockToken] = useState("");
  const [pinReauthRequest, setPinReauthRequest] = useState<{
    action: "withdraw" | "send";
    nonce: number;
  } | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setInactivityDismissed(readInactivityDismissedForViewer(email || initialUser?.email));
  }, [email, initialUser?.email]);

  const toggleShowBalance = useCallback((nextState?: boolean) => {
    setShowBalance((prev) => {
      const next = typeof nextState === "boolean" ? nextState : !prev;
      if (!next) setWalletUnlockToken("");
      return next;
    });
  }, []);

  // Escape key closes open modals
  useEffect(() => {
    if (!showWithdrawModal && !showSendMoneyModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowWithdrawModal(false);
        setShowSendMoneyModal(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showWithdrawModal, showSendMoneyModal]);

  const handleDismissInactivity = () => {
    setInactivityDismissed(true);
    setInactivityDismissedForViewer(email || user?.email, true);
  };

  const feedAreaRef = useRef<HTMLElement>(null);
  const highlightsRef = useRef<HTMLDivElement>(null);

  // Toggles for Tablet and Mobile views
  const { t } = useI18n();
  const [showProfileTablet, setShowProfileTablet] = useState(false);
  const [showProfileMobile, setShowProfileMobile] = useState(false);
  const [showHighlightsMobile, setShowHighlightsMobile] = useState(false);
  const [showAccountMenuLeft, setShowAccountMenuLeft] = useState(false);

  // Responsive device state
  const [isMobile, setIsMobile] = useState(false);
  const [isTablet, setIsTablet] = useState(false);
  const [showHeader] = useState(true);
  const foldable = useFoldableViewport();
  const isDualHorizontal = foldable.posture === "dual-horizontal";
  const isDualVertical = foldable.posture === "dual-vertical";
  const isDualScreen = isDualHorizontal || isDualVertical;

  useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth;
      setIsMobile(width <= 768);
      setIsTablet(width > 768 && width <= 1024);
    };

    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // In dual-screen Book/Flex mode the right/bottom Profile & Wallet pane is always visible
  useEffect(() => {
    if (isDualScreen && showProfileMobile) {
      setShowProfileMobile(false);
    }
  }, [isDualScreen, showProfileMobile]);

  // Lock body scroll when single-screen mobile side menu is open
  useEffect(() => {
    if (isMobile && !isDualScreen && (showProfileMobile || showHighlightsMobile)) {
      const originalOverflow = document.body.style.overflow;
      const originalHeight = document.body.style.height;
      const originalHtmlOverflow = document.documentElement.style.overflow;
      const originalHtmlHeight = document.documentElement.style.height;

      document.body.style.overflow = "hidden";
      document.body.style.height = "100%";
      document.documentElement.style.overflow = "hidden";
      document.documentElement.style.height = "100%";

      return () => {
        document.body.style.overflow = originalOverflow;
        document.body.style.height = originalHeight;
        document.documentElement.style.overflow = originalHtmlOverflow;
        document.documentElement.style.height = originalHtmlHeight;
      };
    }
  }, [isMobile, isDualScreen, showProfileMobile, showHighlightsMobile]);

  useEffect(() => {
    if (highlightsRef.current) {
      highlightsRef.current.style.opacity = "1";
      highlightsRef.current.style.pointerEvents = "auto";
    }
  }, []);

  const closeAllToggles = () => {
    setShowProfileMobile(false);
    setShowHighlightsMobile(false);
  };

  const selectCenterView = (nextView: "feed" | "bookmarks") => {
    closeAllToggles();
    sessionStorage.setItem("paayh_active_tab", nextView);
    document.cookie = `paayh_active_tab=${nextView}; path=/; max-age=604800; SameSite=Lax`;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: nextView } }));
    }
  };

  const selectTab = (tab: string) => {
    closeAllToggles();
    sessionStorage.setItem("paayh_active_tab", tab);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab } }));
    }
  };

  return (
    <div className={styles.appWrapper}>
      <DashboardHeader
        theme={theme}
        onCycleTheme={() => setTheme(theme === "white" ? "dark" : "white")}
        isMobile={isMobile}
        isTablet={isTablet}
        isDualScreen={isDualScreen}
        isDualHorizontal={isDualHorizontal}
        isDualVertical={isDualVertical}
        showHeader={showHeader}
        showProfileTablet={showProfileTablet}
        onToggleProfileTablet={() => setShowProfileTablet(!showProfileTablet)}
        showHighlightsMobile={showHighlightsMobile}
        showProfileMobile={showProfileMobile}
        onToggleHighlightsMobile={() => {
          const current = showHighlightsMobile;
          closeAllToggles();
          setShowHighlightsMobile(!current);
        }}
        onToggleProfileMobile={() => {
          const current = showProfileMobile;
          closeAllToggles();
          setShowProfileMobile(!current);
        }}
        onCloseAllToggles={closeAllToggles}
        notifications={notifications}
        onRefreshNotifications={() => {
          void fetchNotifications(false);
        }}
        onMarkAsRead={handleMarkAsRead}
        onMarkAllAsRead={handleMarkAllAsRead}
        onDeleteSelectedNotifs={handleDeleteSelectedNotifs}
        onDeleteAllNotifs={handleDeleteAllNotifs}
        showEarnFeedback={showEarnFeedback}
        showMutualFeedback={showMutualFeedback}
        centerView={centerView}
        onSelectCenterView={selectCenterView}
        bookmarkUnreadCount={bookmarkUnreadCount}
      />

      <div className={`${styles.dashboardContainer} ${showHeader ? "" : styles.dashboardContainerHeaderHidden}`}>
        <InactivityWarningModal
          user={user}
          dismissed={inactivityDismissed}
          onDismiss={handleDismissInactivity}
        />

        {/* Left Sidebar: Highlights Section */}
        <aside
          className={`${styles.leftSidebar} ${!isDualScreen && isTablet && showProfileTablet ? styles.hiddenTablet : ""} ${
            isDualScreen
              ? showHighlightsMobile
                ? styles.showDualDrawer
                : styles.hideDualDrawer
              : isMobile
                ? showHighlightsMobile
                  ? styles.showMobileFull
                  : styles.hideMobileFull
                : ""
          }`}
        >
          {isDualScreen && showHighlightsMobile && (
            <div className={styles.dualDrawerHeader}>
              <span className={styles.dualDrawerTitle}>{t("header.dailyHighlights", "Daily Highlights")}</span>
              <button
                type="button"
                className={styles.dualDrawerCloseBtn}
                onClick={() => setShowHighlightsMobile(false)}
                aria-label="Close Daily Highlights"
                title="Close Daily Highlights"
              >
                <X size={18} strokeWidth={2} />
              </button>
            </div>
          )}
          <div className={styles.sidebarContent}>
            <div
              className={styles.desktopLeftHeader}
              onClick={() => setShowAccountMenuLeft(!showAccountMenuLeft)}
              role="button"
              tabIndex={0}
              aria-expanded={showAccountMenuLeft}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setShowAccountMenuLeft(!showAccountMenuLeft);
                }
              }}
              title={t("nav.accountMenu", "Account Menu")}
            >
              <div className={styles.desktopLeftHeaderLeft}>
                <span className={`${styles.leftSettingsToggle} ${!showAccountMenuLeft ? styles.rotated : ""}`}>
                  <Settings size={20} strokeWidth={2} />
                </span>
                <h3 className={styles.menuTitle}>{t("nav.accountMenu", "Account Menu")}</h3>
              </div>
              <ChevronDown
                size={18}
                strokeWidth={2}
                className={`${styles.leftHeaderChevron} ${showAccountMenuLeft ? styles.leftHeaderChevronOpen : ""}`}
              />
            </div>
            <Collapsible isOpen={showAccountMenuLeft}>
              <AccountNavLinks
                onSelectTab={selectTab}
                activeCenterView={centerView}
                bookmarkUnreadCount={bookmarkUnreadCount}
              />
            </Collapsible>
            <div ref={highlightsRef} className={styles.highlightsWrap}>
              <p className={styles.offerArea}>{t("header.dailyBusinessHighlights", "Daily Business Highlights:")}</p>
              <Newsdisplay
                userInterest={parsedInterest}
                userEmail={email}
                initialHighlights={initialHighlights}
                initialHighlightProfiles={initialHighlightProfiles}
              />
            </div>
          </div>
        </aside>

        {/* Main Feed Area */}
        <main
          ref={feedAreaRef}
          className={`${styles.feedArea} ${
            isMobile && !isDualScreen && (showProfileMobile || showHighlightsMobile) ? styles.feedAreaLocked : ""
          }`}
        >
          {centerView === "bookmarks" ? (
            <BookmarksFeed
              userEmail={email}
              initialProfile={user}
              onBackToFeed={() => selectCenterView("feed")}
              onEarnSuccess={handleEarnSuccess}
              onMutualSuccess={handleMutualSuccess}
            />
          ) : (
            <Suspense fallback={<FeedSkeleton count={3} />}>
              <Feed
                userEmail={email}
                initialProfile={user}
                initialAds={initialAds}
                initialProfiles={initialProfiles}
                initialHighlights={initialHighlights}
                initialHighlightProfiles={initialHighlightProfiles}
                initialSharedAdId={initialSharedAdId}
                initialSharedAdUnavailable={initialSharedAdUnavailable}
                initialSharedAd={initialSharedAd}
                initialSharedAdProfiles={initialSharedAdProfiles}
                onEarnSuccess={handleEarnSuccess}
                onMutualSuccess={handleMutualSuccess}
              />
            </Suspense>
          )}
          <Footer />
        </main>

        {/* Right Sidebar: Profile and Wallet details */}
        <aside
          className={`${styles.rightSidebar} ${!isDualScreen && isTablet && !showProfileTablet ? styles.hiddenTablet : ""} ${
            !isDualScreen && isMobile ? (showProfileMobile ? styles.showMobileFull : styles.hideMobileFull) : ""
          }`}
        >
          <div className={styles.sidebarContent}>
            <DashboardProfileCard user={user} formatCurrency={formatCurrency} onSelectTab={selectTab} />

            <InviteLink username={user.username} referralCode={user.referral_code} />

            <DashboardWalletCard
              user={user}
              showBalance={showBalance}
              walletUnlockToken={walletUnlockToken}
              pinReauthRequest={pinReauthRequest}
              onToggleShowBalance={toggleShowBalance}
              onPinConfigured={() => setUser((prev) => ({ ...prev, has_wallet_pin: true }))}
              onPinUnlocked={(token) => setWalletUnlockToken(token)}
              formatCurrency={formatCurrency}
              onOpenWithdrawModal={() => setShowWithdrawModal(true)}
              onOpenSendMoneyModal={() => setShowSendMoneyModal(true)}
              onSelectTab={selectTab}
            />

            <AdCreditQuickBanner
              email={email || user?.email}
              onUseCredit={() => selectTab("adPage")}
            />

            <PersonaDrawer
              interest={parseToArray(user.interest)}
              industry={parseToArray(user.industry)}
              behavior={parseToArray(user.behavior)}
              lifestyle={parseToArray(user.lifestyle)}
              personality={parseToArray(user.personality)}
            />

            {(isMobile || isDualScreen) && (
              <div className={styles.mobileAccountLinksContainer}>
                <h4 className={styles.mobileAccountLinksHeader}>Account Menu</h4>
                <AccountNavLinks
                  onSelectTab={selectTab}
                  activeCenterView={centerView}
                  bookmarkUnreadCount={bookmarkUnreadCount}
                />
              </div>
            )}
          </div>
        </aside>

        {/* Backdrop overlay for Mobile & Duo dual-screen drawers */}
        {((!isDualScreen && isMobile && (showProfileMobile || showHighlightsMobile)) ||
          (isDualScreen && showHighlightsMobile)) && (
          <div
            role="presentation"
            aria-hidden="true"
            className={styles.backdrop}
            onClick={closeAllToggles}
          />
        )}

        <DashboardModalsPortal
          mounted={mounted}
          user={user}
          email={email}
          walletUnlockToken={walletUnlockToken}
          showWithdrawModal={showWithdrawModal}
          showSendMoneyModal={showSendMoneyModal}
          transferSuccessData={transferSuccessData}
          formatCurrency={formatCurrency}
          onCloseWithdraw={() => setShowWithdrawModal(false)}
          onCloseSendMoney={() => setShowSendMoneyModal(false)}
          onWithdrawUnlockExpired={() => {
            setWalletUnlockToken("");
            setShowBalance(false);
            setShowWithdrawModal(false);
            setPinReauthRequest({ action: "withdraw", nonce: Date.now() });
          }}
          onSendUnlockExpired={() => {
            setWalletUnlockToken("");
            setShowBalance(false);
            setShowSendMoneyModal(false);
            setPinReauthRequest({ action: "send", nonce: Date.now() });
          }}
          onCloseTransferSuccess={() => setTransferSuccessData(null)}
          onTransferSuccess={(data) => setTransferSuccessData(data)}
          onUpdateWithdrawBalance={(finalBal, finalWithdrawal) =>
            setUser((prev) => ({ ...prev, balance: finalBal, withdrawal: finalWithdrawal }))
          }
          onUpdateSendBalance={(finalBal) => setUser((prev) => ({ ...prev, balance: finalBal }))}
          onRefreshProfile={refreshProfileQuietly}
          onFetchNotifications={fetchNotifications}
        />
      </div>
    </div>
  );
}
