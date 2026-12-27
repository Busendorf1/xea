"use client";

import React, { useEffect, useRef } from "react";
import { Bookmark, X } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import type { BookmarkNudgeItem } from "@/lib/bookmarks/bookmarkNudgeScheduler";
import styles from "./BookmarkNudgeStrip.module.css";

interface BookmarkNudgeStripProps {
  item: BookmarkNudgeItem;
  onOpenBookmarks: () => void;
  onDismiss: () => void;
  onViewed?: (adId: string) => void;
}

export default function BookmarkNudgeStrip({
  item,
  onOpenBookmarks,
  onDismiss,
  onViewed,
}: BookmarkNudgeStripProps) {
  const stripRef = useRef<HTMLElement | null>(null);
  const viewedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!onViewed || !item?.id || viewedIdRef.current === item.id) return;
    if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
      return;
    }
    const el = stripRef.current;
    if (!el) return;

    const mainRoot = el.closest("main");
    const isScrollable = Boolean(
      mainRoot &&
        /(auto|scroll)/i.test(window.getComputedStyle(mainRoot).overflowY || "")
    );
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.25 || entry.intersectionRect.height >= 24)
          ) {
            if (viewedIdRef.current !== item.id) {
              viewedIdRef.current = item.id;
              onViewed(item.id);
            }
            observer.disconnect();
            break;
          }
        }
      },
      { root: isScrollable ? mainRoot : null, threshold: [0, 0.25, 0.5] }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [item?.id, onViewed]);

  const handleOpen = () => {
    if (onViewed && item?.id && viewedIdRef.current !== item.id) {
      viewedIdRef.current = item.id;
      onViewed(item.id);
    }
    onOpenBookmarks();
  };

  const handleDismiss = () => {
    if (onViewed && item?.id && viewedIdRef.current !== item.id) {
      viewedIdRef.current = item.id;
      onViewed(item.id);
    }
    onDismiss();
  };

  return (
    <aside ref={stripRef} className={styles.strip} aria-label="Saved bookmark reminder">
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
        <button type="button" className={styles.openBtn} onClick={handleOpen}>
          Open
        </button>
        <button
          type="button"
          className={styles.dismissBtn}
          onClick={handleDismiss}
          aria-label="Dismiss bookmark reminder"
        >
          <X size={14} />
        </button>
      </div>
    </aside>
  );
}
