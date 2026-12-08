"use client";

import React from "react";
import { createPortal } from "react-dom";
import { ArrowLeft } from "lucide-react";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";
import styles from "./AdCardModals.module.css";
import AdOptionsMenu from "../AdOptionsMenu";
import Avatar from "../Avatar";
import VerifiedBadge from "../VerifiedBadge";
import AiContentTag from "../AiContentTag";
import { AdModalBottomBar, type SharedModalProps } from "./AdModalBottomBar";

export interface AdTextReaderModalProps extends SharedModalProps {
  isTextReaderClosing: boolean;
  closeTextReader: () => void;
  adWordCount: number;
  showReaderMenu: boolean;
  setShowReaderMenu: (show: boolean) => void;
  advertiserProfile: any;
  formattedAdContent: string;
  formatTimestamp: (timestamp: string | null | undefined) => string;
  pollSection?: React.ReactNode;
}

export const AdTextReaderModal = React.memo(function AdTextReaderModal(
  props: AdTextReaderModalProps
) {
  const {
    ad,
    brandName,
    isPlatformPost,
    handleDismiss,
    showToast,
    isTextReaderClosing,
    closeTextReader,
    adWordCount,
    showReaderMenu,
    setShowReaderMenu,
    advertiserProfile,
    formattedAdContent,
    pollSection,
  } = props;

  const { bookmarkedIds: _bookmarkedIds, toggleBookmark, resolveIsAdBookmarked } = useBookmarkSummary();
  const isBookmarked = resolveIsAdBookmarked(String(ad.id), Boolean((ad as any).is_bookmarked));
  if (typeof document === "undefined") return null;

  const isPlainPost = String(ad.post_style || "").toLowerCase() === "plain";
  const effectiveLogo =
    ad.custom_logo_url || ad.custom_sponsor_logo || advertiserProfile?.profileImage;

  return createPortal(
    <div
      className={`${styles.lightboxOverlay} ${isTextReaderClosing ? styles.lightboxOverlayExiting : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Full post reader"
      onClick={closeTextReader}
    >
      <div
        className={`${styles.textReaderDialog} ${isTextReaderClosing ? styles.textReaderDialogExiting : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.textReaderTopBar}>
          <button
            type="button"
            className={styles.lightboxIconBtn}
            onClick={closeTextReader}
            aria-label="Back to feed"
            title="Back"
          >
            <ArrowLeft size={20} strokeWidth={2.2} />
          </button>

          <span className={styles.lightboxSlideCounter}>
            {adWordCount.toLocaleString()} {adWordCount === 1 ? "word" : "words"} •{" "}
            {Math.max(1, Math.ceil(adWordCount / 200))} min read
          </span>

          {!isPlainPost && (
            <div className={styles.lightboxMenuContainer}>
              <AdOptionsMenu
                adId={ad.id}
                advertiserEmail={ad.publisher_key}
                showThreeDotMenu={showReaderMenu}
                onToggleMenu={setShowReaderMenu}
                onDismiss={handleDismiss}
                onShowToast={showToast}
              />
            </div>
          )}
        </div>

        <div className={styles.textReaderBody}>
          {!isPlainPost && (
            <div className={styles.textReaderAuthorRow}>
              <Avatar
                src={effectiveLogo}
                name={brandName}
                size={42}
                alt={brandName}
                gender={advertiserProfile?.gender || (ad as any).gender || null}
              />
              <div className={styles.textReaderAuthorMeta}>
                <div className={styles.textReaderAuthorNameRow}>
                  <span className={styles.textReaderAuthorName}>{brandName}</span>
                  {Boolean(isPlatformPost || advertiserProfile?.monetized) && (
                    <VerifiedBadge size={14} title="Verified Account" />
                  )}
                  {(ad.is_ai_content || (ad as any).is_ai || (ad as any).isAiContent) && (
                    <AiContentTag placement="bottom" />
                  )}
                </div>
                <span className={styles.textReaderAuthorSub}>Sponsored Post</span>
              </div>
            </div>
          )}

          <p className={styles.textReaderContent}>{formattedAdContent}</p>
          {!isPlainPost && pollSection && (
            <div className={styles.textReaderPollWrap}>{pollSection}</div>
          )}
        </div>

        {!isPlainPost && (
          <AdModalBottomBar
            {...props}
            keyPrefix="reader"
            isBookmarked={isBookmarked}
            onToggleBookmark={() => void toggleBookmark(String(ad.id))}
          />
        )}
      </div>
    </div>,
    document.body
  );
});
