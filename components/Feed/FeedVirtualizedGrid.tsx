"use client";

import React from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import AdCard, { type Ad } from "../ui/AdCard";
import type { AdReportType } from "../ui/AdOptionsMenu";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import type { ViewerProfileState } from "@/lib/hooks/useViewerProfile";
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
}: FeedVirtualizedGridProps) {
  return (
    <div
      className={styles.adGrid}
      style={{
        height: `${virtualizer.getTotalSize()}px`,
      }}
    >
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const ad = displayFeed[virtualRow.index];
        if (!ad) return null;
        return (
          <div
            key={virtualRow.key || ad.id || virtualRow.index}
            ref={virtualizer.measureElement}
            data-index={virtualRow.index}
            className={styles.virtualRow}
            style={{
              transform: `translate3d(0, ${Math.round(virtualRow.start)}px, 0)`,
              zIndex: displayFeed.length - virtualRow.index,
            }}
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
          </div>
        );
      })}
    </div>
  );
}
