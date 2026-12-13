"use client";

import React from "react";
import { RefreshCw, Search } from "lucide-react";
import styles from "./adminStyles";
import type { ModerationFilter } from "./useAdminBookmarkMessages";

export interface BookmarkMessagesToolbarProps {
  pageSize: number;
  searchInput: string;
  filter: ModerationFilter;
  restrictedFilterLabel: string;
  loading: boolean;
  errorMsg: string | null;
  onSearchChange: (value: string) => void;
  onFilterChange: (nextFilter: ModerationFilter) => void;
  onRefresh: () => void;
}

export const BookmarkMessagesToolbar = React.memo(function BookmarkMessagesToolbar({
  pageSize,
  searchInput,
  filter,
  restrictedFilterLabel,
  loading,
  errorMsg,
  onSearchChange,
  onFilterChange,
  onRefresh,
}: BookmarkMessagesToolbarProps) {
  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>Bookmark Sales Messages Moderation</h1>
        <p className={styles.sectionSubtitle}>
          Scan reminder messages quickly ({pageSize} per page). Click any message to load advertiser
          details, inspect the ad, delete the message, or suspend/ban bookmark access.
        </p>
      </div>

      <div className={styles.adminCls_62}>
        <div className={styles.adminCls_63}>
          <Search className={styles.adminCls_64} size={16} />
          <input
            type="text"
            placeholder="Search by exact Ad ID (UUID) or Advertiser Email..."
            value={searchInput}
            onChange={(e) => onSearchChange(e.target.value)}
            className={`${styles.inputField} ${styles.adminCls_65}`}
          />
        </div>

        <div className={styles.adminCls_97}>
          <button
            type="button"
            onClick={() => onFilterChange("all")}
            className={`${styles.btnAction} ${filter === "all" ? styles.btnPrimary : ""}`}
          >
            All Messages
          </button>
          <button
            type="button"
            onClick={() => onFilterChange("restricted")}
            className={`${styles.btnAction} ${filter === "restricted" ? styles.btnPrimary : ""}`}
          >
            {restrictedFilterLabel}
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className={styles.btnAction}
            title="Refresh bookmark messages"
          >
            <RefreshCw size={14} className={loading ? styles.spin : ""} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMsg && <div className={styles.statusAlertDanger}>{errorMsg}</div>}
    </>
  );
});
