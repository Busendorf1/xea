"use client";

import React from "react";
import { RefreshCw, Download, Eye, EyeOff } from "lucide-react";
import styles from "../adminStyles";
import type { PlatformFinancialSummary } from "@/lib/admin/adminMarketMetrics";
import { formatSyncTime, type WorkspaceTab } from "./marketIntelShared";

interface MarketHeaderAndTabsProps {
  generatedAt?: string | null;
  showAdminBalance: boolean;
  toggleAdminBalance: () => void;
  canExport: boolean;
  onExportCsv: () => void;
  refreshing: boolean;
  loading: boolean;
  onLiveSync: () => void;
  workspaceTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  summary?: PlatformFinancialSummary;
}

export default function MarketHeaderAndTabs({
  generatedAt,
  showAdminBalance,
  toggleAdminBalance,
  canExport,
  onExportCsv,
  refreshing,
  loading,
  onLiveSync,
  workspaceTab,
  onSelectTab,
  summary: s,
}: MarketHeaderAndTabsProps) {
  return (
    <>
      <header className={`${styles.edPageHeader} ${styles.edPageHeaderNoBorder}`}>
        <div className={styles.edHeaderText}>
          <div className={styles.edHeaderTitleRow}>
            <h1 className={styles.sectionTitle}>Market &amp; Revenue</h1>
            {generatedAt && (
              <span className={styles.edHeaderMeta}>Updated {formatSyncTime(generatedAt)}</span>
            )}
          </div>
          <p className={styles.sectionSubtitle}>
            Circulation across ad categories, advertiser spending, platform revenue, and payout
            obligations.
          </p>
        </div>

        <div className={styles.edHeaderActions}>
          <button type="button" onClick={toggleAdminBalance} className={styles.edGhostBtn}>
            {showAdminBalance ? <EyeOff size={15} /> : <Eye size={15} />}
            <span>{showAdminBalance ? "Hide Figures" : "Show Figures"}</span>
          </button>

          <button
            type="button"
            onClick={onExportCsv}
            disabled={!canExport}
            className={styles.edGhostBtn}
          >
            <Download size={15} />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            onClick={onLiveSync}
            disabled={refreshing || loading}
            className={styles.edPrimaryBtn}
          >
            <RefreshCw size={14} className={refreshing ? "spin" : ""} />
            <span>{refreshing ? "Syncing..." : "Sync"}</span>
          </button>
        </div>
      </header>

      <nav className={styles.edTabNav} aria-label="Market intelligence views">
        <button
          type="button"
          onClick={() => onSelectTab("overview")}
          className={`${styles.edTabItem} ${
            workspaceTab === "overview" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Overview &amp; Categories</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectTab("sectors")}
          className={`${styles.edTabItem} ${
            workspaceTab === "sectors" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Bid &amp; Boost Sectors</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectTab("advertisers")}
          className={`${styles.edTabItem} ${
            workspaceTab === "advertisers" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Advertisers</span>
          {s && <span className={styles.edTabCount}>{s.totalAdvertisersCount.toLocaleString()}</span>}
        </button>

        <button
          type="button"
          onClick={() => onSelectTab("campaigns")}
          className={`${styles.edTabItem} ${
            workspaceTab === "campaigns" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Campaigns</span>
          {s && (
            <span className={styles.edTabCount}>
              {(s.activeAdsCount + s.concludedAdsCount).toLocaleString()}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => onSelectTab("listeners")}
          className={`${styles.edTabItem} ${
            workspaceTab === "listeners" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Top Listeners</span>
        </button>
      </nav>
    </>
  );
}
