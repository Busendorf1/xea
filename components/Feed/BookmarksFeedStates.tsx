"use client";

import React from "react";
import { ArrowLeft, Bookmark, RefreshCw } from "lucide-react";
import styles from "./BookmarksFeed.module.css";

interface BookmarksHeaderProps {
  subtitle: string;
  count: number;
  refreshing: boolean;
  onRefresh: () => void;
  onBackToFeed: () => void;
}

export function BookmarksHeader({
  subtitle,
  count,
  refreshing,
  onRefresh,
  onBackToFeed,
}: BookmarksHeaderProps) {
  return (
    <header className={styles.header}>
      <div className={styles.headerLeft}>
        <div className={styles.headerIconBadge}>
          <Bookmark size={19} strokeWidth={2} />
        </div>
        <div className={styles.headerTitleGroup}>
          <h2 className={styles.headerTitle}>Bookmarks</h2>
          <p className={styles.headerSubtitle}>
            <span className={styles.headerStatusDot} aria-hidden="true" />
            <span>{subtitle}</span>
          </p>
        </div>
      </div>

      <div className={styles.headerActions}>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className={styles.refreshBtn}
          title="Refresh bookmarks"
          aria-label="Refresh bookmarks"
        >
          <RefreshCw size={14} className={refreshing ? styles.spinIcon : undefined} />
          <span>{count}</span>
        </button>
        <button
          type="button"
          onClick={onBackToFeed}
          className={styles.primaryPillBtn}
        >
          <ArrowLeft size={14} />
          <span>Feed</span>
        </button>
      </div>
    </header>
  );
}

export function BookmarksErrorState({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <div className={styles.errorCard} role="alert">
      <p className={styles.errorText}>{error}</p>
      <button
        type="button"
        onClick={onRetry}
        className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
      >
        Try Again
      </button>
    </div>
  );
}

export function BookmarksEmptyState({
  onBackToFeed,
}: {
  onBackToFeed: () => void;
}) {
  return (
    <div className={styles.emptyState}>
      <div className={styles.emptyIconBadge}>
        <Bookmark size={22} strokeWidth={1.8} />
      </div>
      <h3 className={styles.emptyTitle}>No active bookmarked ads</h3>
      <p className={styles.emptyBody}>
        Save any ad from your feed to take action later. Deleted or completed ads disappear automatically.
      </p>
      <button
        type="button"
        onClick={onBackToFeed}
        className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
      >
        <ArrowLeft size={14} />
        <span>Back to Feed</span>
      </button>
    </div>
  );
}

export function BookmarksLoadMoreFooter({
  hasMore,
  loadingMore,
  loadMoreError,
  onLoadMore,
}: {
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
  onLoadMore: () => void;
}) {
  if (!hasMore && !loadingMore && !loadMoreError) return null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "10px",
        padding: "20px 16px 8px",
      }}
    >
      {loadMoreError && (
        <p className={styles.errorText} role="alert" style={{ margin: 0 }}>
          {loadMoreError}
        </p>
      )}
      {hasMore && (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={loadingMore}
          className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
        >
          {loadingMore ? "Loading more..." : "Load More Bookmarks"}
        </button>
      )}
    </div>
  );
}
