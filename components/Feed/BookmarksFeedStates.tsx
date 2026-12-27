"use client";

import React from "react";
import { ArrowLeft, Bookmark, RefreshCw } from "lucide-react";
import Button from "@/components/ui/Button";
import { useI18n } from "@/lib/i18n/I18nProvider";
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
  const { t } = useI18n();
  return (
    <header className={styles.header}>
      <div className={styles.headerLeft}>
        <div className={styles.headerIconBadge}>
          <Bookmark size={19} strokeWidth={2} />
        </div>
        <div className={styles.headerTitleGroup}>
          <h2 className={styles.headerTitle}>{t("bookmarks.title", "Bookmarks")}</h2>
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
          title={t("common.refresh", "Refresh")}
          aria-label={t("common.refresh", "Refresh")}
        >
          <RefreshCw size={14} className={refreshing ? styles.spinIcon : undefined} />
          <span>{count}</span>
        </button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={onBackToFeed}
          className={styles.primaryPillBtn}
          icon={<ArrowLeft size={14} />}
        >
          {t("nav.feed", "Feed")}
        </Button>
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
  const { t } = useI18n();
  return (
    <div className={styles.errorCard} role="alert">
      <p className={styles.errorText}>{error}</p>
      <Button
        type="button"
        variant="primary"
        size="md"
        onClick={onRetry}
        className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
      >
        {t("common.retry", "Try Again")}
      </Button>
    </div>
  );
}

export function BookmarksEmptyState({
  onBackToFeed,
}: {
  onBackToFeed: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.emptyState}>
      <div className={styles.emptyIconBadge}>
        <Bookmark size={22} strokeWidth={1.8} />
      </div>
      <h3 className={styles.emptyTitle}>
        {t("bookmarks.emptyTitle", "No active bookmarked ads")}
      </h3>
      <p className={styles.emptyBody}>
        {t(
          "bookmarks.emptyBody",
          "Save any ad from your feed to take action later. Deleted or completed ads disappear automatically."
        )}
      </p>
      <Button
        type="button"
        variant="primary"
        size="md"
        onClick={onBackToFeed}
        className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
        icon={<ArrowLeft size={14} />}
      >
        {t("common.backToFeed", "Back to Feed")}
      </Button>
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
        <Button
          type="button"
          variant="primary"
          size="md"
          onClick={onLoadMore}
          loading={loadingMore}
          disabled={loadingMore}
          className={`${styles.primaryPillBtn} ${styles.primaryPillBtnLg}`}
        >
          Load More Bookmarks
        </Button>
      )}
    </div>
  );
}
