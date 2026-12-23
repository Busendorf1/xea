"use client";

import React from "react";
import { Bookmark, X } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import type { BookmarkNudgeItem } from "@/lib/bookmarks/bookmarkNudgeScheduler";
import styles from "./BookmarkNudgeStrip.module.css";

interface BookmarkNudgeStripProps {
  item: BookmarkNudgeItem;
  onOpenBookmarks: () => void;
  onDismiss: () => void;
}

export default function BookmarkNudgeStrip({
  item,
  onOpenBookmarks,
  onDismiss,
}: BookmarkNudgeStripProps) {
  return (
    <aside className={styles.strip} aria-label="Saved bookmark reminder">
      <div className={styles.avatarWrap}>
        <Avatar
          src={item.avatarUrl}
          name={item.brandName}
          size={30}
          shape="circle"
          alt={item.brandName}
        />
      </div>
      <div className={styles.contentCol}>
        <div className={styles.metaLine}>
          <Bookmark size={11} aria-hidden="true" />
          <span className={styles.metaLabel}>Saved reminder</span>
          <span aria-hidden="true">·</span>
          <span>{item.brandName}</span>
        </div>
        <p className={styles.previewText}>{item.previewText}</p>
      </div>
      <div className={styles.actionsCol}>
        <button type="button" className={styles.openBtn} onClick={onOpenBookmarks}>
          Open
        </button>
        <button
          type="button"
          className={styles.dismissBtn}
          onClick={onDismiss}
          aria-label="Dismiss bookmark reminder"
        >
          <X size={14} />
        </button>
      </div>
    </aside>
  );
}
