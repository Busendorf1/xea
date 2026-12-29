"use client";

import React from "react";
import { Share2, Bookmark, UserPlus } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./AdCard.module.css";
import interactionStyles from "./ad-card/AdCardInteraction.module.css";
import { formatCurrency } from "@/lib/utils/currency";
import AdInteractionHandler from "@/components/ui/AdInteractionHandler";
import type { Ad } from "@/components/ui/AdCard";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import { sanitizeSafeHttpHref, shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";
import { useI18n } from "@/lib/i18n/I18nProvider";

export interface AdCardActionBarProps {
  ad: Ad;
  userEmail: string;
  brandName: string;
  targetLink: string;
  actionButtons: string[];
  isPlatformPost: boolean;
  isOwner: boolean;
  isVerified: boolean;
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
  activeAction: "seen" | "earn" | "mutual" | null;
  successAction: "seen" | "earn" | "mutual" | null;
  interactionSecondsLeft: number;
  setInteractionSecondsLeft: React.Dispatch<React.SetStateAction<number>>;
  interactionStage: "countdown" | "challenge" | "unlocked";
  setInteractionStage: React.Dispatch<React.SetStateAction<"countdown" | "challenge" | "unlocked">>;
  isTextReaderOpen: boolean;
  setIsTextReaderOpen: (open: boolean) => void;
  handleAction: (type: "seen" | "earn" | "mutual", fn: () => Promise<boolean>) => Promise<void>;
  handleCtaClick: (actionType: string, e?: React.MouseEvent | MouseEvent) => void;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  onShare: (adId: string) => void;
  showToast: (msg: string) => void;
  getIcon: (type: string) => React.ReactNode;
  getHref: (type: string, value: string, adItem?: Ad) => string;
}

export const AdCardActionBar: React.FC<AdCardActionBarProps> = React.memo(function AdCardActionBar({
  ad,
  userEmail,
  brandName,
  targetLink,
  actionButtons,
  isPlatformPost,
  isOwner,
  isVerified,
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
  isTextReaderOpen,
  setIsTextReaderOpen,
  handleAction,
  handleCtaClick,
  onMarkSeen,
  onAdEarn,
  onAdMutual,
  onShare,
  showToast,
  getIcon,
  getHref,
}) {
  const { t } = useI18n();
  const { bookmarkedIds: _bookmarkedIds, toggleBookmark, resolveIsAdBookmarked } = useBookmarkSummary();
  const isBookmarked = resolveIsAdBookmarked(String(ad.id), Boolean((ad as any).is_bookmarked));

  if (String(ad.post_style || "").toLowerCase() === "plain") {
    return null;
  }

  const effectiveIsPlatformPost = Boolean(
    isPlatformPost || ad.is_admin_post || (ad as any).is_platform_post
  );
  const isAdEarned = earnedAds.includes(ad.id) || Boolean((ad as any).is_earned);
  const isAdSeen = seenAds.includes(ad.id) || isAdEarned || Boolean((ad as any).is_seen);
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

  if (ad.ad_type === "product_sales") {
    return (
      <div className={styles.productSalesActionBar}>
        <div className={styles.ctaButtonsGroup}>
          <span className={styles.productPriceText}>
            {formatCurrency(ad.product_price || 0, effectiveIsPlatformPost ? undefined : ad.country)}
          </span>
          <a
            href={ad.product_cta_link ? sanitizeSafeHttpHref(ad.product_cta_link) : "#"}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.productCtaButton}
            onClick={(e) => {
              if (!ad.product_cta_link) {
                e.preventDefault();
                return;
              }
              handleCtaClick((ad.product_cta_type || "Buy").toLowerCase().replace(/\s+/g, "_"), e);
            }}
          >
            {ad.product_cta_type || "Buy"}
          </a>

          {actionButtons.map((type) => {
            const isReadMore = type === "action_read_more";
            if (isReadMore) {
              return (
                <button
                  key={`${type}-${ad.id}`}
                  type="button"
                  className={`${styles.iconButton} ${isTextReaderOpen ? styles.expandedButton : ""}`}
                  title="Read Full Post"
                  onClick={(e) => {
                    setIsTextReaderOpen(true);
                    handleCtaClick("read_more", e);
                  }}
                >
                  {getIcon(type)}
                </button>
              );
            }
            return (
              <a
                key={`${type}-${ad.id}`}
                href={getHref(type, ad[type as keyof Ad] as string, ad)}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.iconButton}
                title={type.replace("action_", "")}
                onClick={(e) => handleCtaClick(type.replace("action_", ""), e)}
              >
                {getIcon(type)}
              </a>
            );
          })}

            <button
            title="Share Ad"
            className={styles.iconButton}
            type="button"
            onClick={(e) => {
              void shareAdToDeviceOrClipboard(ad, showToast, onShare);
              handleCtaClick("share", e);
            }}
          >
            <Share2 size={14} strokeWidth={1.5} />
          </button>

          {(ad.allow_bookmark !== false || isBookmarked) && (
            <button
              title={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
              aria-label={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
              aria-pressed={isBookmarked}
              className={`${styles.iconButton} ${isBookmarked ? styles.iconButtonActive : ""}`}
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void toggleBookmark(String(ad.id));
              }}
            >
              <Bookmark
                size={14}
                strokeWidth={1.75}
                color={isBookmarked ? "var(--primary)" : "currentColor"}
                fill={isBookmarked ? "var(--primary)" : "none"}
              />
            </button>
          )}
        </div>

        {!effectiveIsPlatformPost && !isOwner && !isBookmarkView ? (
          <div className={styles.productRightGroup}>
            {!isAdSeen || activeAction !== null || successAction !== null ? (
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
                  <span className={isAdEarned ? styles.earnedStatusBadge : styles.fromBrandText}>
                    {isAdEarned ? t("engage.earned", "Earned") : t("engage.seen", "Seen")}
                  </span>
                  {standaloneMutualButton}
                </div>
                {isAdEarned && (
                  <span className={interactionStyles.postEarnPrompt} role="status">
                    {ad.allow_bookmark !== false
                      ? t("engage.likedBookmarkPrompt", "Liked it? Bookmark or act now.")
                      : t("engage.likedActPrompt", "Liked it? Act now.")}
                  </span>
                )}
              </div>
            )}
          </div>
        ) : standaloneMutualButton ? (
          <div className={styles.productRightGroup}>
            <div className={styles.fromBrandContainer}>{standaloneMutualButton}</div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className={styles.actionButtons}>
      <div className={styles.ctaButtonsGroup}>
        {ad.product_cta_link && ad.product_cta_type?.toLowerCase() !== "none" && (
          <a
            href={sanitizeSafeHttpHref(ad.product_cta_link)}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.productCtaButton}
            onClick={(e) => handleCtaClick((ad.product_cta_type || "Comment").toLowerCase().replace(/\s+/g, "_"), e)}
          >
            {ad.product_cta_type || "Comment"}
          </a>
        )}
        {actionButtons.map((type) => {
          const isReadMore = type === "action_read_more";
          if (!isReadMore && !isVerified && !effectiveIsPlatformPost && !isBookmarkView) return null;

          if (isReadMore) {
            return (
              <button
                key={`${type}-${ad.id}`}
                type="button"
                className={`${styles.iconButton} ${isTextReaderOpen ? styles.expandedButton : ""}`}
                title="Read Full Post"
                onClick={(e) => {
                  setIsTextReaderOpen(true);
                  handleCtaClick("read_more", e);
                }}
              >
                {getIcon(type)}
              </button>
            );
          }

          return (
            <a
              key={`${type}-${ad.id}`}
              href={getHref(type, ad[type as keyof Ad] as string, ad)}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.iconButton}
              title={type.replace("action_", "")}
              onClick={(e) => handleCtaClick(type.replace("action_", ""), e)}
            >
              {getIcon(type)}
            </a>
          );
        })}

        <button
          title="Share Ad"
          className={styles.iconButton}
          type="button"
          onClick={(e) => {
            void shareAdToDeviceOrClipboard(ad, showToast, onShare);
            handleCtaClick("share", e);
          }}
        >
          <Share2 size={14} strokeWidth={1.5} />
        </button>

        {(ad.allow_bookmark !== false || isBookmarked) && (
          <button
            title={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
            aria-label={isBookmarked ? "Remove Bookmark" : "Bookmark Ad"}
            aria-pressed={isBookmarked}
            className={`${styles.iconButton} ${isBookmarked ? styles.iconButtonActive : ""}`}
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void toggleBookmark(String(ad.id));
            }}
          >
            <Bookmark
              size={14}
              strokeWidth={1.75}
              color={isBookmarked ? "var(--primary)" : "currentColor"}
              fill={isBookmarked ? "var(--primary)" : "none"}
            />
          </button>
        )}
      </div>

      {!effectiveIsPlatformPost && !isOwner && !isBookmarkView ? (
        <div className={styles.interactionButtonGroup}>
          {!isAdSeen || activeAction !== null || successAction !== null ? (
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
                <span className={isAdEarned ? styles.earnedStatusBadge : styles.fromBrandText}>
                  {isAdEarned ? t("engage.earned", "Earned") : t("engage.seen", "Seen")}
                </span>
                {standaloneMutualButton}
              </div>
              {isAdEarned && (
                <span className={interactionStyles.postEarnPrompt} role="status">
                  {ad.allow_bookmark !== false
                    ? t("engage.likedBookmarkPrompt", "Liked it? Bookmark or act now.")
                    : t("engage.likedActPrompt", "Liked it? Act now.")}
                </span>
              )}
            </div>
          )}
        </div>
      ) : standaloneMutualButton ? (
        <div className={styles.interactionButtonGroup}>
          <div className={styles.fromBrandContainer}>{standaloneMutualButton}</div>
        </div>
      ) : null}
    </div>
  );
});
