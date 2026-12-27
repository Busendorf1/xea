"use client";

import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { ArrowLeft, ChevronLeft, ChevronRight, Play } from "lucide-react";
import { useBookmarkSummary } from "@/lib/hooks/useBookmarks";
import styles from "./ad-card/AdCardModals.module.css";
import AdOptionsMenu from "./AdOptionsMenu";
import { isVideoUrl } from "./MediaCarousel";
import { AdModalBottomBar, type SharedModalProps } from "./ad-card/AdModalBottomBar";
import {
  AdTextReaderModal,
  type AdTextReaderModalProps,
} from "./ad-card/AdTextReaderModal";

export { AdTextReaderModal, type AdTextReaderModalProps, type SharedModalProps };

const FullscreenVideoPlayer = dynamic(
  () => import("@/components/MyAds/FullscreenVideoPlayer"),
  { ssr: false }
);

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

export const AdMediaLightboxModal = React.memo(function AdMediaLightboxModal(
  props: AdMediaLightboxModalProps
) {
  const {
    ad,
    brandName,
    isBookmarkView = false,
    handleDismiss,
    showToast,
    activeTranslation,
    isTranslating,
    translateLanguageLabel,
    onTranslateAd,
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
    isAudioLocked = false,
  } = props;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const lightboxTouchStartXRef = useRef<number | null>(null);
  const lightboxTouchStartYRef = useRef<number | null>(null);
  const lightboxPointerDownRef = useRef(false);
  const lightboxSwipeAxisRef = useRef<"x" | "y" | null>(null);
  const lightboxWheelCooldownRef = useRef<number>(0);
  const [lightboxSwipeOffsetX, setLightboxSwipeOffsetX] = useState(0);
  const { bookmarkedIds: _bookmarkedIds, toggleBookmark, resolveIsAdBookmarked } = useBookmarkSummary();
  const isBookmarked = resolveIsAdBookmarked(String(ad.id), Boolean((ad as any).is_bookmarked));

  useLayoutEffect(() => {
    const stageEl = stageRef.current;
    if (stageEl) {
      stageEl.style.setProperty("--lb-swipe-y", `${lightboxSwipeOffsetY}px`);
      stageEl.style.setProperty(
        "--lb-swipe-scale",
        String(
          lightboxSwipeOffsetY !== 0
            ? Math.max(0.86, 1 - Math.abs(lightboxSwipeOffsetY) / 900)
            : 1
        )
      );
      stageEl.style.setProperty(
        "--lb-swipe-opacity",
        String(
          lightboxSwipeOffsetY !== 0
            ? Math.max(0.35, 1 - Math.abs(lightboxSwipeOffsetY) / 380)
            : 1
        )
      );
    }
    const trackEl = trackRef.current;
    if (trackEl) {
      trackEl.style.setProperty("--lb-index", String(lightboxIndex));
      trackEl.style.setProperty("--lb-swipe-x", `${lightboxSwipeOffsetX}px`);
    }
  }, [lightboxIndex, lightboxSwipeOffsetX, lightboxSwipeOffsetY]);

  if (typeof document === "undefined" || !mediaUrls[lightboxIndex]) return null;
  const isPlainPost = String(ad.post_style || "").toLowerCase() === "plain";

  const handleDragMove = (deltaX: number, deltaY: number, yThreshold: number) => {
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
    } else if (lightboxSwipeAxisRef.current === "y" && Math.abs(deltaY) > yThreshold) {
      setLightboxSwipeOffsetY(deltaY);
    }
  };

  const finalizeGesture = (
    deltaX: number,
    deltaY: number,
    dismissThresholdY: number,
    swipeThresholdX: number
  ) => {
    const axis = lightboxSwipeAxisRef.current;
    lightboxTouchStartXRef.current = null;
    lightboxTouchStartYRef.current = null;
    lightboxSwipeAxisRef.current = null;

    if (
      (axis === "y" || (!axis && Math.abs(deltaY) > Math.abs(deltaX))) &&
      Math.abs(deltaY) > dismissThresholdY
    ) {
      setLightboxSwipeOffsetX(0);
      closeLightbox();
      return;
    }
    setLightboxSwipeOffsetY(0);
    setLightboxSwipeOffsetX(0);

    if (
      mediaUrls.length > 1 &&
      (axis === "x" || Math.abs(deltaX) >= Math.abs(deltaY)) &&
      Math.abs(deltaX) > swipeThresholdX
    ) {
      if (deltaX < 0) {
        setLightboxIndex((prev) =>
          prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
        );
      } else {
        setLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
      }
    }
  };

  return createPortal(
    <div
      className={`${styles.lightboxOverlay} ${isLightboxClosing ? styles.lightboxOverlayExiting : ""}`}
      translate="no"
      role="dialog"
      aria-modal="true"
      aria-label="Media view"
      onClick={closeLightbox}
    >
      <div
        className={`${styles.lightboxDialog} ${isLightboxClosing ? styles.lightboxDialogExiting : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`${styles.lightboxTopBar} notranslate`} translate="no" lang="en" dir="ltr">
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
                onTranslate={onTranslateAd ? () => onTranslateAd({ fromLightbox: true }) : undefined}
                isTranslated={Boolean(activeTranslation)}
                isTranslating={isTranslating}
                translateLanguageLabel={translateLanguageLabel}
              />
            </div>
          )}
        </div>

        <div
          ref={stageRef}
          className={`${styles.lightboxStage} ${
            lightboxSwipeOffsetY !== 0 ? styles.lightboxStageDragging : ""
          }`}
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
              handleDragMove(
                e.touches[0].clientX - lightboxTouchStartXRef.current,
                e.touches[0].clientY - lightboxTouchStartYRef.current,
                10
              );
            }
          }}
          onTouchEnd={(e) => {
            if (
              lightboxTouchStartXRef.current !== null &&
              lightboxTouchStartYRef.current !== null &&
              e.changedTouches.length > 0
            ) {
              finalizeGesture(
                e.changedTouches[0].clientX - lightboxTouchStartXRef.current,
                e.changedTouches[0].clientY - lightboxTouchStartYRef.current,
                65,
                28
              );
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
            handleDragMove(
              e.clientX - lightboxTouchStartXRef.current,
              e.clientY - lightboxTouchStartYRef.current,
              12
            );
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
            finalizeGesture(
              e.clientX - lightboxTouchStartXRef.current,
              e.clientY - lightboxTouchStartYRef.current,
              70,
              32
            );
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
            ref={trackRef}
            className={`${styles.lightboxTrack} ${
              lightboxSwipeOffsetX !== 0 ? styles.lightboxTrackDragging : ""
            }`}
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
                          isMuteLocked={isAudioLocked}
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

          {mediaUrls.length > 1 && lightboxIndex > 0 && (
            <button
              type="button"
              className={`${styles.lightboxNavArrow} ${styles.lightboxNavArrowLeft}`}
              onClick={(e) => {
                e.stopPropagation();
                setLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
              }}
              aria-label="Previous media"
            >
              <ChevronLeft size={20} strokeWidth={2.2} />
            </button>
          )}
          {mediaUrls.length > 1 && lightboxIndex < mediaUrls.length - 1 && (
            <button
              type="button"
              className={`${styles.lightboxNavArrow} ${styles.lightboxNavArrowRight}`}
              onClick={(e) => {
                e.stopPropagation();
                setLightboxIndex((prev) =>
                  prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
                );
              }}
              aria-label="Next media"
            >
              <ChevronRight size={20} strokeWidth={2.2} />
            </button>
          )}
        </div>

        {!isPlainPost && (
          <AdModalBottomBar
            {...props}
            isBookmarkView={isBookmarkView}
            keyPrefix="lb"
            showProductPrice={true}
            isBookmarked={isBookmarked}
            onToggleBookmark={() => void toggleBookmark(String(ad.id))}
          />
        )}
      </div>
    </div>,
    document.body
  );
});
