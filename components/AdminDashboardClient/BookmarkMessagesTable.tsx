"use client";

import React from "react";
import { Bookmark, ChevronRight } from "lucide-react";
import styles from "./adminStyles";
import type { AdminBookmarkMessageLeanRow } from "./useAdminBookmarkMessages";

export interface BookmarkMessagesTableProps {
  items: AdminBookmarkMessageLeanRow[];
  loading: boolean;
  page: number;
  hasMore: boolean;
  rowClassName: string;
  onOpenMessage: (row: AdminBookmarkMessageLeanRow) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

export const BookmarkMessagesTable = React.memo(function BookmarkMessagesTable({
  items,
  loading,
  page,
  hasMore,
  rowClassName,
  onOpenMessage,
  onPrevPage,
  onNextPage,
}: BookmarkMessagesTableProps) {
  if (loading) {
    return <div className={styles.loadingText}>Fetching bookmark sales messages...</div>;
  }

  if (items.length === 0) {
    return (
      <div className={styles.emptyText}>
        <Bookmark size={28} />
        <span>No bookmark sales messages match the current filter.</span>
      </div>
    );
  }

  return (
    <>
      <div className={styles.bookmarkLeanList}>
        {items.map((msg) => (
          <button
            key={`${msg.id || msg.ad_id}-${msg.created_at}`}
            type="button"
            onClick={() => onOpenMessage(msg)}
            className={rowClassName}
          >
            <span className={styles.bookmarkLeanMessageText}>{msg.message}</span>
            <ChevronRight size={16} className={styles.bookmarkLeanChevron} />
          </button>
        ))}
      </div>

      {(page > 0 || hasMore) && (
        <div className={styles.bookmarkPagerRow}>
          <span className={styles.cardMeta}>
            Page <strong>{page + 1}</strong> · Showing {items.length} message
            {items.length === 1 ? "" : "s"}
          </span>
          <div className={styles.paginationGroup}>
            <button
              type="button"
              onClick={onPrevPage}
              disabled={page === 0}
              className={`${styles.btnAction} ${styles.paginationBtn}`}
            >
              Prev
            </button>
            <button
              type="button"
              onClick={onNextPage}
              disabled={!hasMore}
              className={`${styles.btnAction} ${styles.paginationBtn}`}
            >
              Next
            </button>
          </div>
        </div>
      )}
    </>
  );
});
