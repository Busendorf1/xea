"use client";

import React, { useCallback, useLayoutEffect, useRef } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import AdCard, { type Ad } from "../ui/AdCard";
import type { AdReportType } from "../ui/AdOptionsMenu";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import type { ViewerProfileState } from "@/lib/hooks/useViewerProfile";
import type { BookmarkNudgeItem } from "@/lib/bookmarks/bookmarkNudgeScheduler";
import BookmarkNudgeStrip from "./BookmarkNudgeStrip";
import styles from "./page.module.css";

interface FeedVirtualizedGridProps {
  virtualizer: Virtualizer<HTMLElement, Element>;
  displayFeed: Ad[];
  userEmail: string;
  advertiserProfiles: Record<string, any>;
  viewerProfile: ViewerProfileState | null;
  seenAds: string[];
  earnedAds?: string[];
  processingAds: string[];
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onShare: (id: string) => void;
  onDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  bookmarkNudgeItem?: BookmarkNudgeItem | null;
  onOpenBookmarks?: () => void;
  onDismissBookmarkNudge?: () => void;
  onBookmarkNudgeViewed?: (adId: string) => void;
}

interface VirtualRowWrapperProps {
  index: number;
  start: number;
  zIndex: number;
  measureElement: (node: Element | null) => void;
  children: React.ReactNode;
}

function VirtualRowWrapper({
  index,
  start,
  zIndex,
  measureElement,
  children,
}: VirtualRowWrapperProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  const attachRef = useCallback(
    (el: HTMLDivElement | null) => {
      rowRef.current = el;
      if (el) {
        el.style.setProperty("--row-y", `${Math.round(start)}px`);
        el.style.setProperty("--row-z", String(zIndex));
      }
      measureElement(el);
    },
    [measureElement, start, zIndex]
  );

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    el.style.setProperty("--row-y", `${Math.round(start)}px`);
    el.style.setProperty("--row-z", String(zIndex));
  }, [start, zIndex]);

  return (
    <div ref={attachRef} data-index={index} className={styles.virtualRow}>
      {children}
    </div>
  );
}

export default function FeedVirtualizedGrid({
  virtualizer,
  displayFeed,
  userEmail,
  advertiserProfiles,
  viewerProfile,
  seenAds,
  earnedAds = [],
  processingAds,
  onAdEarn,
  onAdMutual,
  onMarkSeen,
  onShare,
  onDismiss,
  bookmarkNudgeItem = null,
  onOpenBookmarks,
  onDismissBookmarkNudge,
  onBookmarkNudgeViewed,
}: FeedVirtualizedGridProps) {
  const nudgeAfterIndex =
    bookmarkNudgeItem && displayFeed.length > 0 ? Math.min(2, displayFeed.length - 1) : -1;
  const gridRef = useRef<HTMLDivElement | null>(null);
  const totalSize = virtualizer.getTotalSize();

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (el) {
      el.style.setProperty("--grid-height", `${totalSize}px`);
    }
  }, [totalSize]);

  return (
    <div ref={gridRef} className={styles.adGrid}>
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const ad = displayFeed[virtualRow.index];
        if (!ad) return null;
        return (
          <VirtualRowWrapper
            key={virtualRow.key || ad.id || virtualRow.index}
            index={virtualRow.index}
            start={virtualRow.start}
            zIndex={displayFeed.length - virtualRow.index}
            measureElement={virtualizer.measureElement}
          >
            <AdCard
              ad={ad}
              userEmail={userEmail}
              advertiserProfiles={advertiserProfiles}
              viewerProfile={viewerProfile}
              seenAds={seenAds}
              earnedAds={earnedAds}
              processingAds={processingAds}
              onAdEarn={onAdEarn}
              onAdMutual={onAdMutual}
              onMarkSeen={onMarkSeen}
              onShare={onShare}
              onDismiss={onDismiss}
            />
            {bookmarkNudgeItem &&
              virtualRow.index === nudgeAfterIndex &&
              onOpenBookmarks &&
              onDismissBookmarkNudge && (
                <BookmarkNudgeStrip
                  item={bookmarkNudgeItem}
                  onOpenBookmarks={onOpenBookmarks}
                  onDismiss={onDismissBookmarkNudge}
                  onViewed={onBookmarkNudgeViewed}
                />
              )}
          </VirtualRowWrapper>
        );
      })}
    </div>
  );
}
