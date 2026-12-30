"use client";

import React from "react";
import Link from "next/link";
import { Sun, Moon, LogOut, LayoutGrid, Users, FileCheck2, TrendingUp, Compass, PlusCircle, MessageCircle, Radio, AlertCircle, Wallet, BarChart3, FolderLock, RefreshCw, CheckCircle, Network, Bookmark, RotateCcw, Globe, ShieldAlert, Sparkles, Gift } from "lucide-react";
import styles from "./adminStyles";
import campaignStyles from "./AdminCampaignsExtras.module.css";
import type { Theme } from "../ThemeProvider";
import type { AdminStats } from "./AdminOverviewTab";

export type AdminTab =
  | "overview"
  | "market-intelligence"
  | "accounts"
  | "agents-network"
  | "ad-approvals"
  | "highlight-approvals"
  | "active-ads"
  | "active-highlights"
  | "direct-post"
  | "ad-credits"
  | "help-center"
  | "send-notifications"
  | "reported-ads"
  | "bookmark-messages"
  | "recovery"
  | "queues"
  | "payout-management"
  | "master-statement"
  | "reconciliation"
  | "campaign-insights"
  | "traffic-analytics";

export const VALID_ADMIN_TABS: readonly AdminTab[] = [
  "overview",
  "market-intelligence",
  "accounts",
  "agents-network",
  "ad-approvals",
  "highlight-approvals",
  "active-ads",
  "active-highlights",
  "direct-post",
  "ad-credits",
  "help-center",
  "send-notifications",
  "reported-ads",
  "bookmark-messages",
  "recovery",
  "queues",
  "payout-management",
  "master-statement",
  "reconciliation",
  "campaign-insights",
  "traffic-analytics",
];

export const AdminHeader = React.memo(function AdminHeader({
  email,
  theme,
  setTheme,
  mounted,
}: {
  email?: string | null;
  theme: Theme | string;
  setTheme: (t: Theme) => void;
  mounted: boolean;
}) {
  return (
    <header className={styles.header}>
      <div className={styles.headerContent}>
        <div className={styles.logoGroup}>
          <div className={styles.logoIcon}>P</div>
          <span className={styles.appName}>Paayh Admin</span>
          <span className={styles.badgeAdmin}>Console</span>
        </div>

        <div className={styles.headerRight}>
          <div className={styles.userInfo}>
            <span className={styles.userEmail}>{email}</span>
          </div>

          <button
            type="button"
            onClick={() => setTheme(theme === "white" ? "dark" : "white")}
            title={mounted && theme === "white" ? "Switch to Dark Mode" : "Switch to Light Mode"}
            aria-label="Toggle Theme"
            className={styles.adminCls_38}
          >
            {mounted && theme === "white" ? <Sun size={16} /> : <Moon size={16} />}
          </button>

          <Link href="/" className={styles.btnExit}>
            <LogOut size={15} />
            <span>Exit Admin</span>
          </Link>
        </div>
      </div>
    </header>
  );
});

export const AdminSidebar = React.memo(function AdminSidebar({
  activeTab,
  handleTabChange,
  stats,
  helpTicketsCount,
  reportedAdsCount,
  handleRefresh,
  refreshing,
  loading,
}: {
  activeTab: AdminTab;
  handleTabChange: (tab: AdminTab) => void;
  stats: AdminStats;
  helpTicketsCount: number;
  reportedAdsCount: number;
  handleRefresh: () => void;
  refreshing: boolean;
  loading: boolean;
}) {
  return (
    <aside className={styles.sidebar}>
      <div className={styles.sidebarGroupLabel}>Intelligence</div>
      <button onClick={() => handleTabChange("overview")} className={`${styles.tabButton} ${activeTab === "overview" ? styles.tabButtonActive : ""}`}>
        <LayoutGrid size={16} />
        <span>Overview &amp; Stats</span>
      </button>

      <button onClick={() => handleTabChange("market-intelligence")} className={`${styles.tabButton} ${activeTab === "market-intelligence" ? styles.tabButtonActive : ""}`}>
        <BarChart3 size={16} />
        <span>Market &amp; Revenue</span>
      </button>

      <button onClick={() => handleTabChange("campaign-insights")} className={`${styles.tabButton} ${activeTab === "campaign-insights" ? styles.tabButtonActive : ""}`}>
        <TrendingUp size={16} />
        <span>Ad Outcome Learning</span>
      </button>

      <button onClick={() => handleTabChange("traffic-analytics")} className={`${styles.tabButton} ${activeTab === "traffic-analytics" ? styles.tabButtonActive : ""}`}>
        <Globe size={16} />
        <span>Traffic &amp; Languages</span>
      </button>

      <div className={styles.sidebarGroupLabel}>Campaigns</div>
      <button onClick={() => handleTabChange("ad-approvals")} className={`${styles.tabButton} ${activeTab === "ad-approvals" ? styles.tabButtonActive : ""}`}>
        <FileCheck2 size={16} />
        <span suppressHydrationWarning>Ad Approvals ({stats.pendingAdsCount})</span>
      </button>

      <button onClick={() => handleTabChange("highlight-approvals")} className={`${styles.tabButton} ${activeTab === "highlight-approvals" ? styles.tabButtonActive : ""}`}>
        <Sparkles size={16} />
        <span suppressHydrationWarning>Highlight Approvals ({stats.pendingHighlightsCount})</span>
      </button>

      <button onClick={() => handleTabChange("active-ads")} className={`${styles.tabButton} ${activeTab === "active-ads" ? styles.tabButtonActive : ""}`}>
        <TrendingUp size={16} />
        <span suppressHydrationWarning>Active Ads ({stats.activeAdsCount})</span>
      </button>

      <button onClick={() => handleTabChange("active-highlights")} className={`${styles.tabButton} ${activeTab === "active-highlights" ? styles.tabButtonActive : ""}`}>
        <Compass size={16} />
        <span suppressHydrationWarning>Active Highlights ({stats.activeHighlightsCount})</span>
      </button>

      <button onClick={() => handleTabChange("direct-post")} className={`${styles.tabButton} ${activeTab === "direct-post" ? styles.tabButtonActive : ""}`}>
        <PlusCircle size={16} />
        <span>Direct Posting</span>
      </button>

      <button onClick={() => handleTabChange("ad-credits")} className={`${styles.tabButton} ${activeTab === "ad-credits" ? styles.tabButtonActive : ""}`}>
        <Gift size={16} />
        <span>Ad Credits</span>
      </button>

      <div className={styles.sidebarGroupLabel}>Users &amp; Network</div>
      <button onClick={() => handleTabChange("accounts")} className={`${styles.tabButton} ${activeTab === "accounts" ? styles.tabButtonActive : ""}`}>
        <Users size={16} />
        <span suppressHydrationWarning>User Accounts ({stats.totalUsers})</span>
      </button>

      <button onClick={() => handleTabChange("agents-network")} className={`${styles.tabButton} ${activeTab === "agents-network" ? styles.tabButtonActive : ""}`}>
        <Network size={16} />
        <span>Agents &amp; Affiliates</span>
      </button>

      <div className={styles.sidebarGroupLabel}>Finance &amp; Ledger</div>
      <button onClick={() => handleTabChange("payout-management")} className={`${styles.tabButton} ${activeTab === "payout-management" ? styles.tabButtonActive : ""}`}>
        <Wallet size={16} />
        <span>Payouts Queue</span>
      </button>

      <button onClick={() => handleTabChange("master-statement")} className={`${styles.tabButton} ${activeTab === "master-statement" ? styles.tabButtonActive : ""}`}>
        <BarChart3 size={16} />
        <span>Master Statement</span>
      </button>

      <button onClick={() => handleTabChange("reconciliation")} className={`${styles.tabButton} ${activeTab === "reconciliation" ? styles.tabButtonActive : ""}`}>
        <FolderLock size={16} />
        <span>Reconciliation</span>
      </button>

      <div className={styles.sidebarGroupLabel}>Operations</div>
      <button onClick={() => handleTabChange("help-center")} className={`${styles.tabButton} ${activeTab === "help-center" ? styles.tabButtonActive : ""}`}>
        <MessageCircle size={16} />
        <span suppressHydrationWarning>Help Center ({helpTicketsCount})</span>
      </button>

      <button onClick={() => handleTabChange("send-notifications")} className={`${styles.tabButton} ${activeTab === "send-notifications" ? styles.tabButtonActive : ""}`}>
        <Radio size={16} />
        <span>Announcements</span>
      </button>

      <button onClick={() => handleTabChange("reported-ads")} className={`${styles.tabButton} ${activeTab === "reported-ads" ? styles.tabButtonActive : ""}`}>
        <ShieldAlert size={16} />
        <span suppressHydrationWarning>Ad Guard ({reportedAdsCount})</span>
      </button>

      <button onClick={() => handleTabChange("bookmark-messages")} className={`${styles.tabButton} ${activeTab === "bookmark-messages" ? styles.tabButtonActive : ""}`}>
        <Bookmark size={16} />
        <span>Bookmark Messages</span>
      </button>

      <button onClick={() => handleTabChange("recovery")} className={`${styles.tabButton} ${activeTab === "recovery" ? styles.tabButtonActive : ""}`}>
        <RotateCcw size={16} />
        <span>Recovery (30d Trash)</span>
      </button>

      <button onClick={() => handleTabChange("queues")} className={`${styles.tabButton} ${activeTab === "queues" ? styles.tabButtonActive : ""}`}>
        <AlertCircle size={16} />
        <span>Failed Queues / DLQ</span>
      </button>

      <div className={styles.adminCls_39}>
        <button onClick={handleRefresh} disabled={refreshing || loading} className={`${styles.edGhostBtn} ${styles.adminCls_40}`}>
          <RefreshCw size={14} className={refreshing ? "spin" : ""} />
          <span>{refreshing ? "Syncing..." : "Sync Database"}</span>
        </button>
      </div>
    </aside>
  );
});

export const AdminCampaignQueueOrActiveSection = React.memo(function AdminCampaignQueueOrActiveSection({
  mode,
  loading,
  items,
  count,
  page,
  setPage,
  searchQuery,
  setSearchQuery,
  activeAdsFilter = "all",
  setActiveAdsFilter,
  onRunRolloverSweep,
  rolloverSweepLoading = false,
  selectedCount = 0,
  onSelectAllEligible,
  onClearSelection,
  onBulkDeliveryAction,
  bulkDeliveryLoading = false,
  renderCard,
  renderPagination,
}: {
  mode: "ad-approvals" | "highlight-approvals" | "active-ads" | "active-highlights";
  loading: boolean;
  items: unknown[];
  count: number;
  page: number;
  setPage: (p: number) => void;
  searchQuery?: string;
  setSearchQuery?: (q: string) => void;
  activeAdsFilter?: string;
  setActiveAdsFilter?: (f: string) => void;
  onRunRolloverSweep?: () => void;
  rolloverSweepLoading?: boolean;
  selectedCount?: number;
  onSelectAllEligible?: () => void;
  onClearSelection?: () => void;
  onBulkDeliveryAction?: (payload: {
    extendDays?: number;
    allowNewSignups?: boolean;
    allowSmartBroadening?: boolean;
    applyAll?: boolean;
  }) => void;
  bulkDeliveryLoading?: boolean;
  renderCard: (item: unknown, isQueue: boolean) => React.ReactNode;
  renderPagination: (page: number, setPage: (p: number) => void, count: number) => React.ReactNode;
}) {
  const isQueue = mode === "ad-approvals" || mode === "highlight-approvals";
  const isHighlight = mode === "highlight-approvals" || mode === "active-highlights";

  const title =
    mode === "ad-approvals"
      ? `Advert Approvals Queue (${count})`
      : mode === "highlight-approvals"
      ? `Highlights Approvals Queue (${count})`
      : mode === "active-ads"
      ? `Active Adverts Registry (${count})`
      : `Active Highlights Registry (${count})`;

  const subtitle =
    mode === "ad-approvals"
      ? "Verify submitted ad campaigns. Approved campaigns await advertiser payment before launch. Rejections provide feedback for advertiser revision."
      : mode === "highlight-approvals"
      ? "Review submitted business highlights. Approved highlights await advertiser payment before launch. Rejections provide feedback for user revision."
      : mode === "active-ads"
      ? "Monitor live campaigns, track views, toggle pauses, edit details, and suspend campaigns."
      : "Monitor live business highlights, edit contents, and suspend highlights from the feeds.";

  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>{title}</h1>
        <p className={styles.sectionSubtitle}>{subtitle}</p>
      </div>

      {!isHighlight && (
        <div className={campaignStyles.attentionPolicyBanner}>
          <strong className={campaignStyles.attentionPolicyTitle}>Bookmarks &amp; 8h Attention Protection:</strong>{" "}
          Bookmark views do not record seen views or rewards — bookmark actions count up to 2x per 8h by default
          and 2x of the X number of frequency cap available for the content. Normal feed views and CTA clicks
          follow the standard 8h protection cap.
        </div>
      )}

      {!isQueue && setSearchQuery && (
        <div className={styles.searchBar}>
          <input
            type="text"
            aria-label={isHighlight ? "Filter active highlights" : "Filter active ads"}
            placeholder={
              isHighlight
                ? "Filter active highlights by title, publisher, category..."
                : "Filter active ads by publisher, content, category..."
            }
            value={searchQuery || ""}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(0);
            }}
            className={styles.inputSearch}
          />
          {mode === "active-ads" && setActiveAdsFilter && (
            <div
              role="group"
              aria-label="Filter active ads by delivery state"
              className={campaignStyles.filterToolbarRow}
            >
              {[
                { key: "all", label: "All" },
                { key: "rollover", label: "Rollover" },
                { key: "stage1", label: "Stage 1" },
                { key: "new_signups_only", label: "New Sign-ups Only" },
                { key: "extended", label: "Extended" },
                { key: "paused", label: "Paused" },
              ].map((chip) => {
                const isActive = activeAdsFilter === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => {
                      setActiveAdsFilter(chip.key);
                      setPage(0);
                    }}
                    className={`${campaignStyles.filterChipBtn} ${isActive ? campaignStyles.filterChipBtnActive : ""}`}
                  >
                    {chip.label}
                  </button>
                );
              })}
              {onRunRolloverSweep && (
                <button
                  type="button"
                  disabled={rolloverSweepLoading}
                  aria-label="Run rollover batch sweep for active campaigns"
                  onClick={onRunRolloverSweep}
                  className={campaignStyles.sweepActionBtn}
                >
                  {rolloverSweepLoading ? "Running Sweep..." : "Run Rollover Batch"}
                </button>
              )}
            </div>
          )}
          {mode === "active-ads" && onBulkDeliveryAction && (
            <div
              role="region"
              aria-label="Bulk delivery control actions"
              className={campaignStyles.bulkToolbar}
            >
              {onSelectAllEligible && (
                <button
                  type="button"
                  disabled={bulkDeliveryLoading || items.length === 0}
                  aria-label="Select all eligible campaigns on this page"
                  onClick={onSelectAllEligible}
                  className={campaignStyles.bulkActionBtn}
                >
                  Select Page Eligible
                </button>
              )}
              <span
                aria-live="polite"
                aria-atomic="true"
                className={selectedCount > 0 ? campaignStyles.bulkSelectedCount : campaignStyles.srOnly}
              >
                {selectedCount > 0 ? `${selectedCount} selected:` : "No campaigns selected"}
              </span>
              {selectedCount > 0 && (
                <>
                  {[1, 2, 3].map((d) => (
                    <button
                      key={`bulk-ext-${d}`}
                      type="button"
                      disabled={bulkDeliveryLoading}
                      aria-label={`Extend ${selectedCount} selected ${selectedCount === 1 ? "campaign" : "campaigns"} by ${d} ${d === 1 ? "day" : "days"}`}
                      onClick={() => onBulkDeliveryAction({ extendDays: d })}
                      className={campaignStyles.bulkActionBtn}
                    >
                      +{d}d
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={bulkDeliveryLoading}
                    aria-label={`Enable new sign-ups for ${selectedCount} selected ${selectedCount === 1 ? "campaign" : "campaigns"}`}
                    onClick={() => onBulkDeliveryAction({ allowNewSignups: true })}
                    className={campaignStyles.bulkActionBtn}
                  >
                    New Sign-ups ON
                  </button>
                  <button
                    type="button"
                    disabled={bulkDeliveryLoading}
                    aria-label={`Enable smart broadening for ${selectedCount} selected ${selectedCount === 1 ? "campaign" : "campaigns"}`}
                    onClick={() => onBulkDeliveryAction({ allowSmartBroadening: true })}
                    className={campaignStyles.bulkActionBtn}
                  >
                    Smart Broadening ON
                  </button>
                  <button
                    type="button"
                    disabled={bulkDeliveryLoading}
                    aria-label={`Apply all delivery control optimizations to ${selectedCount} selected ${selectedCount === 1 ? "campaign" : "campaigns"}`}
                    onClick={() => onBulkDeliveryAction({ applyAll: true })}
                    className={campaignStyles.bulkActionBtnPrimary}
                  >
                    {bulkDeliveryLoading ? "Updating..." : "Apply All"}
                  </button>
                  {onClearSelection && (
                    <button
                      type="button"
                      disabled={bulkDeliveryLoading}
                      aria-label="Clear campaign selection"
                      onClick={onClearSelection}
                      className={campaignStyles.bulkActionBtn}
                    >
                      Clear
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className={styles.loadingText}>
          {isQueue ? "Syncing review queue..." : isHighlight ? "Loading active highlights..." : "Loading active campaigns..."}
        </div>
      ) : items.length === 0 ? (
        <div className={styles.emptyText}>
          {isQueue ? (
            <>
              <CheckCircle size={32} className={styles.adminCls_52} />
              <span>{isHighlight ? "No highlights in the review queue. All caught up!" : "No campaigns in the review queue. All caught up!"}</span>
            </>
          ) : isHighlight ? (
            "No active business highlights found matching filters."
          ) : (
            "No active campaigns found matching filters."
          )}
        </div>
      ) : (
        <>
          <div className={isHighlight ? styles.queueGrid : styles.adminCls_53}>
            {items.map((item) => renderCard(item, isQueue))}
          </div>
          {renderPagination(page, setPage, count)}
        </>
      )}
    </>
  );
});
