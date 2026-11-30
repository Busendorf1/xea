"use client";

import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { ArrowLeft, Play, Share2 } from "lucide-react";
import styles from "./AdCard.module.css";
import AdOptionsMenu, { type AdReportType } from "./AdOptionsMenu";
import AdInteractionHandler from "./AdInteractionHandler";
import Avatar from "./Avatar";
import VerifiedBadge from "./VerifiedBadge";
import { isVideoUrl } from "./MediaCarousel";
import { formatCurrency } from "@/lib/utils/currency";
import { shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import type { Ad } from "./AdCard";
import type { InteractionData } from "@/lib/hooks/useFeedActions";
import AiContentTag from "./AiContentTag";

const FullscreenVideoPlayer = dynamic(() => import("@/components/MyAds/FullscreenVideoPlayer"), {
  ssr: false,
});

interface SharedModalProps {
  ad: Ad;
  userEmail: string;
  brandName: string;
  targetLink: string;
  actionButtons: string[];
  isPlatformPost: boolean;
  isOwner: boolean;
  isMutualTarget: boolean;
  isAlreadyMutual: boolean;
  viewerProfile: any;
  isProcessing: boolean;
  isSuspended: boolean;
  seenAds: string[];
  hasPoll?: boolean;
  hasVotedPoll?: boolean;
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

export interface AdMediaLightboxModalProps extends SharedModalProps {
  lightboxIndex: number;
  setLightboxIndex: React.Dispatch<React.SetStateAction<number | null>>;
  mediaUrls: string[];
  isLightboxClosing: boolean;
  closeLightbox: () => void;
  showLightboxMenu: boolean;
  setShowLightboxMenu: (show: boolean) => void;
  lightboxSwipeOffsetY: number;
  setLightboxSwipeOffsetY: React.Dispatch<React.SetStateAction<number>>;
  initialVideoTime?: number;
}

export const AdMediaLightboxModal = React.memo(function AdMediaLightboxModal({
  ad,
  userEmail,
  brandName,
  targetLink,
  actionButtons,
  isPlatformPost,
  isOwner,
  isMutualTarget,
  isAlreadyMutual,
  viewerProfile,
  isProcessing,
  isSuspended,
  seenAds,
  hasPoll = false,
  hasVotedPoll = false,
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
  handleDismiss,
  showToast,
  getHref,
  getIcon,
  lightboxIndex,
  setLightboxIndex,
  mediaUrls,
  isLightboxClosing,
  closeLightbox,
  showLightboxMenu,
  setShowLightboxMenu,
  lightboxSwipeOffsetY,
  setLightboxSwipeOffsetY,
  initialVideoTime = 0,
}: AdMediaLightboxModalProps) {
  const lightboxTouchStartXRef = useRef<number | null>(null);
  const lightboxTouchStartYRef = useRef<number | null>(null);
  const lightboxPointerDownRef = useRef(false);
  const lightboxSwipeAxisRef = useRef<"x" | "y" | null>(null);
  const lightboxWheelCooldownRef = useRef<number>(0);
  const [lightboxSwipeOffsetX, setLightboxSwipeOffsetX] = useState(0);

  if (typeof document === "undefined" || !mediaUrls[lightboxIndex]) return null;
  const isPlainPost = String(ad.post_style || "").toLowerCase() === "plain";

  return createPortal(
    <div
      className={`${styles.lightboxOverlay} ${isLightboxClosing ? styles.lightboxOverlayExiting : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Media view"
      onClick={closeLightbox}
    >
      <div
        className={`${styles.lightboxDialog} ${isLightboxClosing ? styles.lightboxDialogExiting : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Bar: Back Arrow (Left) + Top-Left Line Indicators + Report Ad Menu (Right) */}
        <div className={styles.lightboxTopBar}>
          <div className={styles.lightboxTopLeftGroup}>
            <button
              type="button"
              className={styles.lightboxIconBtn}
              onClick={closeLightbox}
              aria-label="Back to feed"
              title="Back"
            >
              <ArrowLeft size={20} strokeWidth={2.2} />
            </button>

            {mediaUrls.length > 1 && (
              <div
                className={styles.lightboxLineIndicators}
                aria-label={`Slide ${lightboxIndex + 1} of ${mediaUrls.length}`}
              >
                {mediaUrls.map((_, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`${styles.topLineSegment} ${
                      idx === lightboxIndex ? styles.topLineSegmentActive : ""
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setLightboxIndex(idx);
                    }}
                    aria-label={`Go to media ${idx + 1}`}
                  />
                ))}
              </div>
            )}
          </div>

          {!isPlainPost && (
            <div className={styles.lightboxMenuContainer}>
              <AdOptionsMenu
                adId={ad.id}
                advertiserEmail={ad.publisher_key}
                showThreeDotMenu={showLightboxMenu}
                onToggleMenu={setShowLightboxMenu}
                onDismiss={handleDismiss}
                onShowToast={showToast}
              />
            </div>
          )}
        </div>

        {/* Center Media Stage with Smooth Horizontal Track & Vertical Swipe-to-Dismiss */}
        <div
          className={styles.lightboxStage}
          style={{
            transform:
              lightboxSwipeOffsetY !== 0
                ? `translate3d(0, ${lightboxSwipeOffsetY}px, 0) scale(${Math.max(
                    0.86,
                    1 - Math.abs(lightboxSwipeOffsetY) / 900
                  )})`
                : undefined,
            opacity:
              lightboxSwipeOffsetY !== 0
                ? Math.max(0.35, 1 - Math.abs(lightboxSwipeOffsetY) / 380)
                : 1,
            transition:
              lightboxSwipeOffsetY === 0
                ? "transform 0.36s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.32s ease"
                : "none",
          }}
          onWheel={(e) => {
            if (mediaUrls.length <= 1) return;
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 22) {
              const now = Date.now();
              if (now - lightboxWheelCooldownRef.current < 420) return;
              lightboxWheelCooldownRef.current = now;
              if (e.deltaX > 0) {
                setLightboxIndex((prev) =>
                  prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
                );
              } else {
                setLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
              }
            }
          }}
          onTouchStart={(e) => {
            if (e.touches.length === 1) {
              lightboxTouchStartXRef.current = e.touches[0].clientX;
              lightboxTouchStartYRef.current = e.touches[0].clientY;
              lightboxSwipeAxisRef.current = null;
            }
          }}
          onTouchMove={(e) => {
            if (
              lightboxTouchStartXRef.current !== null &&
              lightboxTouchStartYRef.current !== null &&
              e.touches.length === 1
            ) {
              const deltaX = e.touches[0].clientX - lightboxTouchStartXRef.current;
              const deltaY = e.touches[0].clientY - lightboxTouchStartYRef.current;
              if (!lightboxSwipeAxisRef.current) {
                if (Math.abs(deltaX) > 8 || Math.abs(deltaY) > 8) {
                  lightboxSwipeAxisRef.current =
                    Math.abs(deltaX) >= Math.abs(deltaY) && mediaUrls.length > 1 ? "x" : "y";
                }
              }
              if (lightboxSwipeAxisRef.current === "x") {
                const isAtEdge =
                  (lightboxIndex === 0 && deltaX > 0) ||
                  (lightboxIndex === mediaUrls.length - 1 && deltaX < 0);
                setLightboxSwipeOffsetX(isAtEdge ? deltaX * 0.28 : deltaX);
              } else if (lightboxSwipeAxisRef.current === "y" && Math.abs(deltaY) > 10) {
                setLightboxSwipeOffsetY(deltaY);
              }
            }
          }}
          onTouchEnd={(e) => {
            if (
              lightboxTouchStartXRef.current !== null &&
              lightboxTouchStartYRef.current !== null &&
              e.changedTouches.length > 0
            ) {
              const deltaX = e.changedTouches[0].clientX - lightboxTouchStartXRef.current;
              const deltaY = e.changedTouches[0].clientY - lightboxTouchStartYRef.current;
              const axis = lightboxSwipeAxisRef.current;
              lightboxTouchStartXRef.current = null;
              lightboxTouchStartYRef.current = null;
              lightboxSwipeAxisRef.current = null;

              if ((axis === "y" || (!axis && Math.abs(deltaY) > Math.abs(deltaX))) && Math.abs(deltaY) > 65) {
                setLightboxSwipeOffsetX(0);
                closeLightbox();
                return;
              }
              setLightboxSwipeOffsetY(0);
              setLightboxSwipeOffsetX(0);

              if (
                mediaUrls.length > 1 &&
                (axis === "x" || Math.abs(deltaX) >= Math.abs(deltaY)) &&
                Math.abs(deltaX) > 36
              ) {
                if (deltaX < 0) {
                  setLightboxIndex((prev) =>
                    prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
                  );
                } else {
                  setLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
                }
              }
            }
          }}
          onMouseDown={(e) => {
            lightboxPointerDownRef.current = true;
            lightboxTouchStartXRef.current = e.clientX;
            lightboxTouchStartYRef.current = e.clientY;
            lightboxSwipeAxisRef.current = null;
          }}
          onMouseMove={(e) => {
            if (
              !lightboxPointerDownRef.current ||
              lightboxTouchStartXRef.current === null ||
              lightboxTouchStartYRef.current === null
            ) {
              return;
            }
            const deltaX = e.clientX - lightboxTouchStartXRef.current;
            const deltaY = e.clientY - lightboxTouchStartYRef.current;
            if (!lightboxSwipeAxisRef.current) {
              if (Math.abs(deltaX) > 8 || Math.abs(deltaY) > 8) {
                lightboxSwipeAxisRef.current =
                  Math.abs(deltaX) >= Math.abs(deltaY) && mediaUrls.length > 1 ? "x" : "y";
              }
            }
            if (lightboxSwipeAxisRef.current === "x") {
              const isAtEdge =
                (lightboxIndex === 0 && deltaX > 0) ||
                (lightboxIndex === mediaUrls.length - 1 && deltaX < 0);
              setLightboxSwipeOffsetX(isAtEdge ? deltaX * 0.28 : deltaX);
            } else if (lightboxSwipeAxisRef.current === "y" && Math.abs(deltaY) > 12) {
              setLightboxSwipeOffsetY(deltaY);
            }
          }}
          onMouseUp={(e) => {
            if (
              !lightboxPointerDownRef.current ||
              lightboxTouchStartXRef.current === null ||
              lightboxTouchStartYRef.current === null
            ) {
              return;
            }
            lightboxPointerDownRef.current = false;
            const deltaX = e.clientX - lightboxTouchStartXRef.current;
            const deltaY = e.clientY - lightboxTouchStartYRef.current;
            const axis = lightboxSwipeAxisRef.current;
            lightboxTouchStartXRef.current = null;
            lightboxTouchStartYRef.current = null;
            lightboxSwipeAxisRef.current = null;

            if ((axis === "y" || (!axis && Math.abs(deltaY) > Math.abs(deltaX))) && Math.abs(deltaY) > 70) {
              setLightboxSwipeOffsetX(0);
              closeLightbox();
              return;
            }
            setLightboxSwipeOffsetY(0);
            setLightboxSwipeOffsetX(0);

            if (
              mediaUrls.length > 1 &&
              (axis === "x" || Math.abs(deltaX) >= Math.abs(deltaY)) &&
              Math.abs(deltaX) > 40
            ) {
              if (deltaX < 0) {
                setLightboxIndex((prev) =>
                  prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
                );
              } else {
                setLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
              }
            }
          }}
          onMouseLeave={() => {
            if (lightboxPointerDownRef.current) {
              lightboxPointerDownRef.current = false;
              lightboxTouchStartXRef.current = null;
              lightboxTouchStartYRef.current = null;
              lightboxSwipeAxisRef.current = null;
              setLightboxSwipeOffsetY(0);
              setLightboxSwipeOffsetX(0);
            }
          }}
        >
          <div
            className={styles.lightboxTrack}
            style={{
              transform: `translate3d(calc(${-lightboxIndex * 100}% + ${lightboxSwipeOffsetX}px), 0, 0)`,
              transition:
                lightboxSwipeOffsetX === 0
                  ? "transform 0.44s cubic-bezier(0.22, 1, 0.36, 1)"
                  : "none",
            }}
          >
            {mediaUrls.map((url, idx) => {
              const isSlideActive = idx === lightboxIndex;
              const isVid = isVideoUrl(url) || (idx === 0 && !!ad.hls_url);
              const itemHlsSrc = url.includes(".m3u8")
                ? url
                : idx === 0 && ad.hls_url
                ? ad.hls_url
                : undefined;

              return (
                <div
                  key={`lb-slide-${idx}-${url}`}
                  className={`${styles.lightboxSlide} ${
                    isSlideActive ? styles.lightboxSlideActive : styles.lightboxSlideInactive
                  }`}
                >
                  {isVid ? (
                    <div
                      className={styles.lightboxVideoPlayerWrap}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isSlideActive ? (
                        <FullscreenVideoPlayer
                          key={`lightbox-${idx}-${url}`}
                          src={url}
                          hlsSrc={itemHlsSrc}
                          autoPlay={!isLightboxClosing}
                          initialTime={initialVideoTime}
                        />
                      ) : (
                        <button
                          type="button"
                          className={styles.lightboxVideoPlaceholder}
                          onClick={() => setLightboxIndex(idx)}
                          aria-label={`Play video slide ${idx + 1}`}
                        >
                          <span className={styles.lightboxVideoPlaceholderBtn}>
                            <Play size={26} fill="#ffffff" />
                          </span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <img
                      src={url}
                      alt={`${brandName} media ${idx + 1}`}
                      className={styles.lightboxMediaImage}
                      draggable={false}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Bottom Bar: CTA Buttons + Mutual / Seen / Earn Interaction Handler */}
        {!isPlainPost && (
        <div className={styles.lightboxBottomBar}>
          <div className={styles.lightboxCtaGroup}>
            {ad.ad_type === "product_sales" && ad.product_price ? (
              <span className={styles.productPriceText}>
                {formatCurrency(ad.product_price || 0, ad.country)}
              </span>
            ) : null}

            {ad.product_cta_link && ad.product_cta_type?.toLowerCase() !== "none" && (
              <a
                href={
                  ad.product_cta_link.startsWith("http")
                    ? ad.product_cta_link
                    : `https://${ad.product_cta_link}`
                }
                target="_blank"
                rel="noopener noreferrer"
                className={styles.productCtaButton}
                onClick={() =>
                  handleCtaClick(
                    (ad.product_cta_type || (ad.ad_type === "product_sales" ? "Buy" : "Comment"))
                      .toLowerCase()
                      .replace(/\s+/g, "_")
                  )
                }
              >
                {ad.product_cta_type || (ad.ad_type === "product_sales" ? "Buy" : "Comment")}
              </a>
            )}

            {actionButtons
              .filter((type) => type !== "action_read_more")
              .map((type) => (
                <a
                  key={`lb-${type}-${ad.id}`}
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
          </div>

          <div className={styles.lightboxInteractionGroup}>
            {isPlatformPost || isOwner ? (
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
              </div>
            )}
          </div>
        </div>
        )}
      </div>
    </div>,
    document.body
  );
});

export interface AdTextReaderModalProps extends SharedModalProps {
  isTextReaderClosing: boolean;
  closeTextReader: () => void;
  adWordCount: number;
  showReaderMenu: boolean;
  setShowReaderMenu: (show: boolean) => void;
  advertiserProfile: any;
  formattedAdContent: string;
  formatTimestamp: (timestamp: string | null | undefined) => string;
}

export const AdTextReaderModal = React.memo(function AdTextReaderModal({
  ad,
  userEmail,
  brandName,
  targetLink,
  actionButtons,
  isPlatformPost,
  isOwner,
  isMutualTarget,
  isAlreadyMutual,
  viewerProfile,
  isProcessing,
  isSuspended,
  seenAds,
  hasPoll = false,
  hasVotedPoll = false,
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
  handleDismiss,
  showToast,
  getHref,
  getIcon,
  isTextReaderClosing,
  closeTextReader,
  adWordCount,
  showReaderMenu,
  setShowReaderMenu,
  advertiserProfile,
  formattedAdContent,
  formatTimestamp,
}: AdTextReaderModalProps) {
  if (typeof document === "undefined") return null;
  const isPlainPost = String(ad.post_style || "").toLowerCase() === "plain";
  const effectiveLogo = ad.custom_logo_url || ad.custom_sponsor_logo || advertiserProfile?.profileImage;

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
        {/* Top Bar: Back Arrow (Left) + Word Count / Read Time (Center) + Report Ad Menu (Right) */}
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

        {/* Scrollable Full-Text Reader Body */}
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
                <span className={styles.textReaderAuthorSub}>
                  Sponsored Post
                </span>
              </div>
            </div>
          )}

          <p className={styles.textReaderContent}>{formattedAdContent}</p>
        </div>

        {/* Bottom Bar: CTA Buttons + Mutual / Seen / Earn Interaction Handler */}
        {!isPlainPost && (
        <div className={styles.lightboxBottomBar}>
          <div className={styles.lightboxCtaGroup}>
            {ad.product_cta_link && ad.product_cta_type?.toLowerCase() !== "none" && (
              <a
                href={
                  ad.product_cta_link.startsWith("http")
                    ? ad.product_cta_link
                    : `https://${ad.product_cta_link}`
                }
                target="_blank"
                rel="noopener noreferrer"
                className={styles.productCtaButton}
                onClick={() =>
                  handleCtaClick(
                    (ad.product_cta_type || "Comment").toLowerCase().replace(/\s+/g, "_")
                  )
                }
              >
                {ad.product_cta_type || "Comment"}
              </a>
            )}

            {actionButtons
              .filter((type) => type !== "action_read_more")
              .map((type) => (
                <a
                  key={`reader-${type}-${ad.id}`}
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
          </div>

          <div className={styles.lightboxInteractionGroup}>
            {isPlatformPost || isOwner ? (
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
              </div>
            )}
          </div>
        </div>
        )}
      </div>
    </div>,
    document.body
  );
});
