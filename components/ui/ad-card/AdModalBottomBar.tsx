"use client";

import React from "react";
import { Bookmark, Share2, UserPlus } from "lucide-react";
import Button from "../Button";
import styles from "./AdCardModals.module.css";
import interactionStyles from "./AdCardInteraction.module.css";
import type { AdReportType } from "../AdOptionsMenu";
import AdInteractionHandler from "../AdInteractionHandler";
import { formatCurrency } from "@/lib/utils/currency";
import { sanitizeSafeHttpHref, shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import type { Ad } from "../AdCard";
import type { InteractionData } from "@/lib/hooks/useFeedActions";

export interface SharedModalProps {
  ad: Ad;
  userEmail: string;
  brandName: string;
  targetLink: string;
  actionButtons: string[];
  isPlatformPost: boolean;
  isOwner: boolean;
  isBookmarkView?: boolean;
  isMutualTarget: boolean;
  isAlreadyMutual: boolean;
  viewerProfile: any;
  isProcessing: boolean;
  isSuspended: boolean;
  seenAds: string[];
  hasPoll?: boolean;
  hasVotedPoll?: boolean;
  isFocusRevealed?: boolean;
  isAudioLocked?: boolean;
  activeAction: "seen" | "earn" | "mutual" | null;
  successAction: "seen" | "earn" | "mutual" | null;
  interactionSecondsLeft: number;
  setInteractionSecondsLeft: React.Dispatch<React.SetStateAction<number>>;
  interactionStage: "countdown" | "challenge" | "unlocked";
  setInteractionStage: React.Dispatch<React.SetStateAction<"countdown" | "challenge" | "unlocked">>;
  handleAction: (type: "seen" | "earn" | "mutual", fn: () => Promise<boolean>) => Promise<void>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  onShare: (id: string) => void;
  handleCtaClick: (clickType: string) => void;
  handleDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  showToast: (msg: string) => void;
  getHref: (type: string, value: string, ad?: Ad) => string;
  getIcon: (type: string) => React.ReactNode;
}

interface AdModalBottomBarProps extends SharedModalProps {
  keyPrefix: string;
  showProductPrice?: boolean;
  isBookmarked: boolean;
  onToggleBookmark: () => void;
}

export function AdModalBottomBar({
  ad,
  userEmail,
  brandName,
  targetLink,
  actionButtons,
  isPlatformPost,
  isOwner,
  isBookmarkView = false,
  isMutualTarget,
  isAlreadyMutual,
  viewerProfile,
  isProcessing,
  isSuspended,
  seenAds,
  hasPoll = false,
  hasVotedPoll = false,
  isFocusRevealed = true,
  activeAction,
  successAction,
  interactionSecondsLeft,
  setInteractionSecondsLeft,
  interactionStage,
  setInteractionStage,
  handleAction,
  onMarkSeen,
  onAdEarn,
  onAdMutual,
  onShare,
  handleCtaClick,
  showToast,
  getHref,
  getIcon,
  keyPrefix,
  showProductPrice = false,
  isBookmarked,
  onToggleBookmark,
}: AdModalBottomBarProps) {
  const defaultCtaLabel =
    showProductPrice && ad.ad_type === "product_sales" ? "Buy" : "Comment";
  const mutualCount = Number(viewerProfile?.mutual_count ?? 0);
  const canShowStandaloneMutualBtn = Boolean(
    !isOwner &&
      !isBookmarkView &&
      !isAlreadyMutual &&
      !isMutualTarget &&
      (isPlatformPost ? ad.display_mutual_button === true : ad.display_mutual_button !== false)
  );
  const standaloneMutualButton = canShowStandaloneMutualBtn ? (
    <Button
      variant={mutualCount >= 50 ? "secondary" : "outline"}
      size="sm"
      loading={activeAction === "mutual"}
      className={
        mutualCount >= 50
          ? interactionStyles.mutualBtnDisabled
          : `${interactionStyles.mutualBtn} ${successAction === "mutual" ? interactionStyles.successBtn : ""}`
      }
      type="button"
      disabled={isProcessing || !!activeAction}
      icon={successAction === "mutual" ? undefined : <UserPlus size={11} strokeWidth={2} />}
      onClick={() => {
        if (viewerProfile && mutualCount >= 50) {
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("xea:toast", { detail: { message: "Mutual limit reached (50 max)" } })
            );
          }
          return;
        }
        void handleAction("mutual", () => onAdMutual(ad));
      }}
      title="Add advertiser to mutuals"
    >
      {successAction === "mutual" ? "Added" : "Mutual+"}
    </Button>
  ) : null;

  return (
    <div className={styles.lightboxBottomBar}>
      <div className={styles.lightboxCtaGroup}>
        {showProductPrice && ad.ad_type === "product_sales" && ad.product_price ? (
          <span className={styles.productPriceText}>
            {formatCurrency(ad.product_price || 0, ad.country)}
          </span>
        ) : null}

        {ad.product_cta_link && ad.product_cta_type?.toLowerCase() !== "none" && (
          <a
            href={sanitizeSafeHttpHref(ad.product_cta_link)}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.productCtaButton}
            onClick={() =>
              handleCtaClick(
                (ad.product_cta_type || defaultCtaLabel).toLowerCase().replace(/\s+/g, "_")
              )
            }
          >
            {ad.product_cta_type || defaultCtaLabel}
          </a>
        )}

        {actionButtons
          .filter((type) => type !== "action_read_more")
          .map((type) => (
            <a
              key={`${keyPrefix}-${type}-${ad.id}`}
              href={getHref(type, ad[type as keyof Ad] as string, ad)}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.lightboxActionBtn}
              title={type.replace("action_", "")}
              onClick={() => handleCtaClick(type.replace("action_", ""))}
            >
              {getIcon(type)}
            </a>
          ))}

        <button
          title="Share Ad"
          className={styles.lightboxActionBtn}
          type="button"
          onClick={() => {
            void shareAdToDeviceOrClipboard(ad, showToast, onShare);
            handleCtaClick("share");
          }}
        >
          <Share2 size={15} strokeWidth={1.7} />
        </button>

        {(ad.allow_bookmark !== false || isBookmarked) && (
          <button
            title={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
            aria-label={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
            aria-pressed={isBookmarked}
            className={`${styles.lightboxActionBtn} ${isBookmarked ? styles.lightboxActionBtnActive : ""}`}
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleBookmark();
            }}
          >
            <Bookmark
              size={15}
              strokeWidth={1.8}
              color={isBookmarked ? "var(--primary)" : "currentColor"}
              fill={isBookmarked ? "var(--primary)" : "none"}
            />
          </button>
        )}
      </div>

      <div className={styles.lightboxInteractionGroup}>
        {isPlatformPost || isOwner || isBookmarkView ? (
          <div className={styles.fromBrandContainer}>
            {isBookmarkView ? (
              <span className={styles.fromBrandText}>Bookmarked</span>
            ) : targetLink && targetLink !== "#" ? (
              <a
                href={targetLink}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.fromBrandBtn}
                title={`Visit ${brandName}`}
                onClick={() => handleCtaClick("brand_visit")}
              >
                Visit {brandName}
              </a>
            ) : (
              <span className={styles.fromBrandText}>Visit {brandName}</span>
            )}
            {standaloneMutualButton}
          </div>
        ) : !seenAds.includes(ad.id) || activeAction !== null || successAction !== null ? (
          <AdInteractionHandler
            ad={ad}
            userEmail={userEmail}
            isPlatformPost={isPlatformPost}
            isMutualTarget={isMutualTarget}
            isAlreadyMutual={isAlreadyMutual}
            viewerProfile={viewerProfile}
            isProcessing={isProcessing}
            isSuspended={isSuspended}
            successAction={successAction}
            activeAction={activeAction}
            handleAction={handleAction}
            onMarkSeen={onMarkSeen}
            onAdEarn={onAdEarn}
            onAdMutual={onAdMutual}
            brandName={brandName}
            targetLink={targetLink}
            forceInView={true}
            hasPoll={hasPoll}
            hasVotedPoll={hasVotedPoll}
            isFocusRevealed={isFocusRevealed}
            externalSecondsLeft={interactionSecondsLeft}
            onSecondsLeftChange={setInteractionSecondsLeft}
            externalStage={interactionStage}
            onStageChange={setInteractionStage}
          />
        ) : (
          <div className={styles.fromBrandContainer}>
            {targetLink && targetLink !== "#" ? (
              <a
                href={targetLink}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.fromBrandBtn}
                title={`Visit ${brandName}`}
                onClick={() => handleCtaClick("brand_visit")}
              >
                Visit {brandName}
              </a>
            ) : (
              <span className={styles.fromBrandText}>Visit {brandName}</span>
            )}
            {standaloneMutualButton}
          </div>
        )}
      </div>
    </div>
  );
}
