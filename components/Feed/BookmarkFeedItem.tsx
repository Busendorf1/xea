"use client";

import React from "react";
import { BookmarkMinus, MessageSquareText } from "lucide-react";
import type { Ad } from "@/components/ui/AdCard";
import styles from "./BookmarksFeed.module.css";

export interface BookmarkedAdRecord extends Ad {
  bookmarked_at?: string;
  bookmark_message?: {
    id: string;
    message: string;
    created_at: string;
  } | null;
}

export function formatBookmarkMessageTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

interface BookmarkItemFooterProps {
  ad: BookmarkedAdRecord;
  isRemoving: boolean;
  onRemoveBookmark: (adId: string) => void;
}

export function BookmarkItemFooter({
  ad,
  isRemoving,
  onRemoveBookmark,
}: BookmarkItemFooterProps) {
  return (
    <>
      {ad.bookmark_message?.message && (
        <div className={styles.reminderBox}>
          <div className={styles.reminderHeader}>
            <span className={styles.reminderLabel}>
              <MessageSquareText size={13} />
              <span>Advertiser Reminder</span>
            </span>
            <span className={styles.reminderTime}>
              {formatBookmarkMessageTime(ad.bookmark_message.created_at)}
            </span>
          </div>
          <p className={styles.reminderMessage}>{ad.bookmark_message.message}</p>
          <p className={styles.reminderHint}>
            Use the ad action buttons above to connect with this advertiser.
          </p>
        </div>
      )}

      <div className={styles.itemFooter}>
        <button
          type="button"
          disabled={isRemoving}
          onClick={() => onRemoveBookmark(ad.id)}
          className={styles.removeBtn}
        >
          <BookmarkMinus size={13} />
          <span>{isRemoving ? "Removing..." : "Remove Bookmark"}</span>
        </button>
      </div>
    </>
  );
}
