"use client";

import React, { useEffect, useRef } from "react";
import { Bookmark, X } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import { useI18n } from "@/lib/i18n/I18nProvider";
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
  const { language, languageMeta, t } = useI18n();
  const stripRef = useRef<HTMLElement | null>(null);
  const viewedIdRef = useRef<string | null>(null);
  const reminderTranslation = useInlineTranslation({
    sourceText: item.previewText || "",
    scope: "bookmark_message",
  });
  const displayPreviewText = reminderTranslation.activeTranslation?.text || item.previewText;
  const previewTextDir = reminderTranslation.activeTranslation?.dir || "auto";
  const translateLabel = reminderTranslation.isTranslating
    ? t("translate.translating", "Translating...")
    : reminderTranslation.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : language !== "en"
    ? `${t("translate.highlight", "Translate")} (${languageMeta.name})`
    : t("translate.highlight", "Translate");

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
        <p className={styles.previewText} dir={previewTextDir}>
          {displayPreviewText}
        </p>
        {item.previewText?.trim() && (
          <div className={styles.translateRow}>
            <button
              type="button"
              className={styles.translateBtn}
              disabled={reminderTranslation.isTranslating}
              onClick={() => void reminderTranslation.toggleTranslate()}
            >
              {translateLabel}
            </button>
            {reminderTranslation.notice && (
              <span className={styles.translateMeta}>{reminderTranslation.notice}</span>
            )}
          </div>
        )}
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
