"use client";

import React from "react";
import { RefreshCw, Search, Filter, ChevronDown, Download } from "lucide-react";
import styles from "./page.module.css";
import { CategoryFilter } from "./statementUtils";

interface StatementHeaderProps {
  loading: boolean;
  refreshing: boolean;
  hasExportableRows: boolean;
  onDownloadCSV: () => void;
  onRefresh: () => void;
}

export function StatementHeader({
  loading,
  refreshing,
  hasExportableRows,
  onDownloadCSV,
  onRefresh,
}: StatementHeaderProps) {
  return (
    <div className={styles.header}>
      <div>
        <h1 className={styles.title}>Account Statement</h1>
        <p className={styles.subtitle}>
          Track your payments, ad campaigns, money transfers, and bank withdrawals.
        </p>
      </div>
      <div className={styles.headerActions}>
        <button
          type="button"
          onClick={onDownloadCSV}
          disabled={loading || !hasExportableRows}
          className={styles.downloadBtn}
          title="Download Statement CSV file"
        >
          <Download size={15} />
          <span>Download File</span>
        </button>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className={styles.refreshBtn}
          title="Refresh Statement Data"
        >
          <RefreshCw size={15} className={refreshing ? styles.spin : ""} />
          <span>{refreshing ? "Refreshing..." : "Refresh"}</span>
        </button>
      </div>
    </div>
  );
}

interface StatementControlsBarProps {
  controlsRef: React.RefObject<HTMLDivElement | null>;
  activeTab: "payments" | "withdrawals";
  categoryFilter: CategoryFilter;
  paymentsCount: number;
  withdrawalsCount: number;
  searchTerm: string;
  statusFilter: string;
  onTabChange: (tab: "payments" | "withdrawals") => void;
  onSearchChange: (value: string) => void;
  onStatusChange: (value: string) => void;
}

export function StatementControlsBar({
  controlsRef,
  activeTab,
  paymentsCount,
  withdrawalsCount,
  searchTerm,
  statusFilter,
  onTabChange,
  onSearchChange,
  onStatusChange,
}: StatementControlsBarProps) {
  return (
    <div ref={controlsRef} className={styles.controlsBar}>
      <div className={styles.tabsContainer}>
        <button
          type="button"
          className={`${styles.tabBtn} ${activeTab === "payments" ? styles.activeTabBtn : ""}`}
          onClick={() => onTabChange("payments")}
        >
          Payments &amp; Transfers ({paymentsCount})
        </button>
        <button
          type="button"
          className={`${styles.tabBtn} ${activeTab === "withdrawals" ? styles.activeTabBtn : ""}`}
          onClick={() => onTabChange("withdrawals")}
        >
          Withdrawals ({withdrawalsCount})
        </button>
      </div>

      <div className={styles.filterControls}>
        <div className={styles.searchWrapper}>
          <Search size={15} className={styles.searchIcon} />
          <input
            type="text"
            placeholder="Search reference, brand, ad ID, category..."
            value={searchTerm}
            onChange={(e) => onSearchChange(e.target.value)}
            className={styles.searchInput}
          />
        </div>

        <div className={styles.selectWrapper}>
          <Filter size={14} className={styles.filterIcon} />
          <select
            value={statusFilter}
            onChange={(e) => onStatusChange(e.target.value)}
            className={styles.statusSelect}
            aria-label="Filter transactions by status"
          >
            <option value="all">All Statuses</option>
            <option value="success">Completed</option>
            <option value="pending">Pending</option>
            <option value="failed">Failed</option>
            <option value="reversed">Reversed</option>
          </select>
          <ChevronDown size={14} className={styles.selectChevron} />
        </div>
      </div>
    </div>
  );
}

export interface StatementStatCardProps {
  active: boolean;
  onClick: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  title: string;
  icon: React.ReactNode;
  label: string;
  value: string;
}

export function StatementStatCard({
  active,
  onClick,
  onKeyDown,
  title,
  icon,
  label,
  value,
}: StatementStatCardProps) {
  return (
    <div
      className={`${styles.statCard} ${active ? styles.statCardActive : ""}`}
      onClick={onClick}
      onKeyDown={onKeyDown}
      role="button"
      tabIndex={0}
      title={title}
    >
      <div className={styles.statIconWrap}>{icon}</div>
      <div className={styles.statContent}>
        <div className={styles.statLabel}>{label}</div>
        <div className={styles.statValue}>{value}</div>
      </div>
    </div>
  );
}
