"use client";

import React from "react";
import { Bookmark, Share2, UserPlus } from "lucide-react";
import Button from "../Button";
import styles from "./AdCardModals.module.css";
import interactionStyles from "./AdCardInteraction.module.css";
import type { AdReportType } from "../AdOptionsMenu";
import type { ActiveAdTranslation } from "./useAdTranslation";
import AdInteractionHandler from "../AdInteractionHandler";
import { formatCurrency } from "@/lib/utils/currency";
import { sanitizeSafeHttpHref, shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import type { Ad } from "../AdCard";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import { useI18n } from "@/lib/i18n/I18nProvider";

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
  earnedAds?: string[];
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
  handleCtaClick: (clickType: string, e?: React.MouseEvent | MouseEvent) => void;
  handleDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  showToast: (msg: string) => void;
  activeTranslation?: ActiveAdTranslation | null;
  isTranslating?: boolean;
  translateLanguageLabel?: string;
  onTranslateAd?: (opts?: { fromLightbox?: boolean }) => void;
  onShowOriginalTranslation?: () => void;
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
  earnedAds = [],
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
  const { t } = useI18n();
  if (String(ad.post_style || "").toLowerCase() === "plain") {
    return null;
  }
  const effectiveIsPlatformPost = Boolean(
    isPlatformPost || ad.is_admin_post || (ad as any).is_platform_post
  );
  const isAdEarned = earnedAds.includes(ad.id) || Boolean((ad as any).is_earned);
  const isAdSeen = seenAds.includes(ad.id) || isAdEarned || Boolean((ad as any).is_seen);
  const defaultCtaLabel =
    showProductPrice && ad.ad_type === "product_sales" ? "Buy" : "Comment";
  const mutualCount = Number(viewerProfile?.mutual_count ?? 0);
  const canShowStandaloneMutualBtn = Boolean(
    !isOwner &&
      !isBookmarkView &&
      !isAlreadyMutual &&
      !isMutualTarget &&
      !effectiveIsPlatformPost &&
      ad.display_mutual_button !== false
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
      {successAction === "mutual" ? t("engage.added", "Added") : t("engage.mutual", "Mutual+")}
    </Button>
  ) : null;

  return (
    <div className={`${styles.lightboxBottomBar} notranslate`} translate="no" lang="en" dir="ltr">
      <div className={styles.lightboxCtaGroup}>
        {showProductPrice && ad.ad_type === "product_sales" && ad.product_price ? (
          <span className={styles.productPriceText}>
            {formatCurrency(ad.product_price || 0, effectiveIsPlatformPost ? undefined : ad.country)}
          </span>
        ) : null}

        {ad.product_cta_link && ad.product_cta_type?.toLowerCase() !== "none" && (
          <a
            href={sanitizeSafeHttpHref(ad.product_cta_link)}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.productCtaButton}
            onClick={(e) =>
              handleCtaClick(
                (ad.product_cta_type || defaultCtaLabel).toLowerCase().replace(/\s+/g, "_"),
                e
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
              onClick={(e) => handleCtaClick(type.replace("action_", ""), e)}
            >
              {getIcon(type)}
            </a>
          ))}

        <button
          title="Share Ad"
          className={styles.lightboxActionBtn}
          type="button"
          onClick={(e) => {
            void shareAdToDeviceOrClipboard(ad, showToast, onShare);
            handleCtaClick("share", e);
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
        {effectiveIsPlatformPost || isOwner || isBookmarkView ? (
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
                onClick={(e) => handleCtaClick("brand_visit", e)}
              >
                Visit {brandName}
              </a>
            ) : (
              <span className={styles.fromBrandText}>
                {effectiveIsPlatformPost ? brandName : `Visit ${brandName}`}
              </span>
            )}
            {standaloneMutualButton}
          </div>
        ) : !isAdSeen || activeAction !== null || successAction !== null ? (
          <AdInteractionHandler
            ad={ad}
            userEmail={userEmail}
            isPlatformPost={effectiveIsPlatformPost}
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
          <div className={interactionStyles.earnedStatusColumn}>
            <div className={styles.fromBrandContainer}>
              {targetLink && targetLink !== "#" ? (
                <a
                  href={targetLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.fromBrandBtn}
                  title={`Visit ${brandName}`}
                  onClick={(e) => handleCtaClick("brand_visit", e)}
                >
                  Visit {brandName}
                </a>
              ) : (
                <span className={styles.fromBrandText}>
                  {isAdEarned ? t("engage.earned", "Earned") : isAdSeen ? t("engage.seen", "Seen") : `Visit ${brandName}`}
                </span>
              )}
              {targetLink && targetLink !== "#" && (isAdEarned || isAdSeen) ? (
                <span className={styles.fromBrandText}>
                  {isAdEarned ? t("engage.earned", "Earned") : t("engage.seen", "Seen")}
                </span>
              ) : null}
              {standaloneMutualButton}
            </div>
            {isAdEarned && (
              <span className={styles.modalPostEarnPrompt} role="status">
                {ad.allow_bookmark !== false
                  ? t("engage.likedBookmarkPrompt", "Liked it? Bookmark or act now.")
                  : t("engage.likedActPrompt", "Liked it? Act now.")}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
