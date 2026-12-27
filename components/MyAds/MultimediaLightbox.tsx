"use client";

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import FullscreenVideoPlayer from "./FullscreenVideoPlayer";
import styles from "./MultimediaCarousel.module.css";

interface MultimediaLightboxProps {
  mediaList: string[];
  adMediaType?: string | null;
  fullscreenIndex: number;
  isClosingFullscreen: boolean;
  onSelectIndex: (idx: number) => void;
  onClose: () => void;
}

export default function MultimediaLightbox({
  mediaList,
  adMediaType,
  fullscreenIndex,
  isClosingFullscreen,
  onSelectIndex,
  onClose,
}: MultimediaLightboxProps) {
  const [fsSwipeOffsetY, setFsSwipeOffsetY] = useState(0);
  const [fsSwipeOffsetX, setFsSwipeOffsetX] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const fsPointerDownRef = useRef(false);
  const fsSwipeAxisRef = useRef<"x" | "y" | null>(null);
  const fsWheelCooldownRef = useRef<number>(0);

  useEffect(() => {
    setFsSwipeOffsetY(0);
    setFsSwipeOffsetX(0);
  }, [fullscreenIndex]);

  useEffect(() => {
    const stageEl = stageRef.current;
    if (stageEl) {
      const scaleVal = fsSwipeOffsetY !== 0 ? Math.max(0.86, 1 - Math.abs(fsSwipeOffsetY) / 900) : 1;
      const opacityVal = fsSwipeOffsetY !== 0 ? Math.max(0.35, 1 - Math.abs(fsSwipeOffsetY) / 380) : 1;
      stageEl.style.setProperty("--swipe-y", `${fsSwipeOffsetY}px`);
      stageEl.style.setProperty("--swipe-scale", String(scaleVal));
      stageEl.style.setProperty("--swipe-opacity", String(opacityVal));
    }
    const trackEl = trackRef.current;
    if (trackEl) {
      trackEl.style.setProperty(
        "--track-x",
        `calc(${-fullscreenIndex * 100}% + ${fsSwipeOffsetX}px)`
      );
    }
  }, [fullscreenIndex, fsSwipeOffsetX, fsSwipeOffsetY]);

  if (typeof document === "undefined" || !mediaList[fullscreenIndex]) {
    return null;
  }

  return createPortal(
    <div
      className={`${styles.lightboxOverlay} notranslate ${isClosingFullscreen ? styles.lightboxOverlayExiting : ""}`}
      translate="no"
      lang="en"
      dir="ltr"
      role="dialog"
      aria-modal="true"
      aria-label="Full screen media preview"
      onClick={onClose}
    >
      <div
        className={`${styles.lightboxDialog} ${isClosingFullscreen ? styles.lightboxDialogExiting : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.lightboxTopBar}>
          <div className={styles.lightboxTopLeftGroup}>
            <button
              type="button"
              className={styles.lightboxBackBtn}
              onClick={onClose}
              aria-label="Back"
              title="Back"
            >
              <ArrowLeft size={20} strokeWidth={2.2} />
            </button>

            {mediaList.length > 1 && (
              <div
                className={styles.lightboxLineIndicators}
                aria-label={`Slide ${fullscreenIndex + 1} of ${mediaList.length}`}
              >
                {mediaList.map((_: string, idx: number) => (
                  <button
                    key={idx}
                    type="button"
                    className={`${styles.topLineSegment} ${
                      idx === fullscreenIndex ? styles.topLineSegmentActive : ""
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectIndex(idx);
                    }}
                    aria-label={`Slide ${idx + 1} of ${mediaList.length}`}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        <div
          ref={stageRef}
          className={`${styles.lightboxStage} ${fsSwipeOffsetY !== 0 ? styles.lightboxStageDragging : ""}`}
          onWheel={(e) => {
            if (mediaList.length <= 1) return;
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 22) {
              const now = Date.now();
              if (now - fsWheelCooldownRef.current < 420) return;
              fsWheelCooldownRef.current = now;
              if (e.deltaX > 0) {
                onSelectIndex(Math.min(mediaList.length - 1, fullscreenIndex + 1));
              } else {
                onSelectIndex(Math.max(0, fullscreenIndex - 1));
              }
            }
          }}
          onTouchStart={(e) => {
            if (e.touches.length === 1) {
              touchStartXRef.current = e.touches[0].clientX;
              touchStartYRef.current = e.touches[0].clientY;
              fsSwipeAxisRef.current = null;
            }
          }}
          onTouchMove={(e) => {
            if (
              touchStartXRef.current !== null &&
              touchStartYRef.current !== null &&
              e.touches.length === 1
            ) {
              const dx = e.touches[0].clientX - touchStartXRef.current;
              const dy = e.touches[0].clientY - touchStartYRef.current;
              if (!fsSwipeAxisRef.current && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
                fsSwipeAxisRef.current =
                  Math.abs(dx) >= Math.abs(dy) && mediaList.length > 1 ? "x" : "y";
              }
              if (fsSwipeAxisRef.current === "x") {
                const isAtEdge =
                  (fullscreenIndex === 0 && dx > 0) ||
                  (fullscreenIndex === mediaList.length - 1 && dx < 0);
                setFsSwipeOffsetX(isAtEdge ? dx * 0.28 : dx);
              } else if (fsSwipeAxisRef.current === "y" && Math.abs(dy) > 10) {
                setFsSwipeOffsetY(dy);
              }
            }
          }}
          onTouchEnd={(e) => {
            if (
              touchStartXRef.current !== null &&
              touchStartYRef.current !== null &&
              e.changedTouches.length > 0
            ) {
              const deltaX = e.changedTouches[0].clientX - touchStartXRef.current;
              const deltaY = e.changedTouches[0].clientY - touchStartYRef.current;
              const axis = fsSwipeAxisRef.current;
              touchStartXRef.current = null;
              touchStartYRef.current = null;
              fsSwipeAxisRef.current = null;

              if ((axis === "y" || (!axis && Math.abs(deltaY) > Math.abs(deltaX))) && Math.abs(deltaY) > 65) {
                setFsSwipeOffsetX(0);
                onClose();
                return;
              }
              setFsSwipeOffsetY(0);
              setFsSwipeOffsetX(0);

              if (
                mediaList.length > 1 &&
                (axis === "x" || Math.abs(deltaX) >= Math.abs(deltaY)) &&
                Math.abs(deltaX) > 28
              ) {
                onSelectIndex(
                  deltaX < 0
                    ? Math.min(mediaList.length - 1, fullscreenIndex + 1)
                    : Math.max(0, fullscreenIndex - 1)
                );
              }
            }
          }}
          onMouseDown={(e) => {
            fsPointerDownRef.current = true;
            touchStartXRef.current = e.clientX;
            touchStartYRef.current = e.clientY;
            fsSwipeAxisRef.current = null;
          }}
          onMouseMove={(e) => {
            if (
              !fsPointerDownRef.current ||
              touchStartXRef.current === null ||
              touchStartYRef.current === null
            ) {
              return;
            }
            const dx = e.clientX - touchStartXRef.current;
            const dy = e.clientY - touchStartYRef.current;
            if (!fsSwipeAxisRef.current && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
              fsSwipeAxisRef.current =
                Math.abs(dx) >= Math.abs(dy) && mediaList.length > 1 ? "x" : "y";
            }
            if (fsSwipeAxisRef.current === "x") {
              const isAtEdge =
                (fullscreenIndex === 0 && dx > 0) ||
                (fullscreenIndex === mediaList.length - 1 && dx < 0);
              setFsSwipeOffsetX(isAtEdge ? dx * 0.28 : dx);
            } else if (fsSwipeAxisRef.current === "y" && Math.abs(dy) > 12) {
              setFsSwipeOffsetY(dy);
            }
          }}
          onMouseUp={(e) => {
            if (
              !fsPointerDownRef.current ||
              touchStartXRef.current === null ||
              touchStartYRef.current === null
            ) {
              return;
            }
            fsPointerDownRef.current = false;
            const deltaX = e.clientX - touchStartXRef.current;
            const deltaY = e.clientY - touchStartYRef.current;
            const axis = fsSwipeAxisRef.current;
            touchStartXRef.current = null;
            touchStartYRef.current = null;
            fsSwipeAxisRef.current = null;

            if ((axis === "y" || (!axis && Math.abs(deltaY) > Math.abs(deltaX))) && Math.abs(deltaY) > 70) {
              setFsSwipeOffsetX(0);
              onClose();
              return;
            }
            setFsSwipeOffsetY(0);
            setFsSwipeOffsetX(0);

            if (
              mediaList.length > 1 &&
              (axis === "x" || Math.abs(deltaX) >= Math.abs(deltaY)) &&
              Math.abs(deltaX) > 32
            ) {
              onSelectIndex(
                deltaX < 0
                  ? Math.min(mediaList.length - 1, fullscreenIndex + 1)
                  : Math.max(0, fullscreenIndex - 1)
              );
            }
          }}
          onMouseLeave={() => {
            if (fsPointerDownRef.current) {
              fsPointerDownRef.current = false;
              touchStartXRef.current = null;
              touchStartYRef.current = null;
              fsSwipeAxisRef.current = null;
              setFsSwipeOffsetY(0);
              setFsSwipeOffsetX(0);
            }
          }}
        >
          <div
            ref={trackRef}
            className={`${styles.lightboxTrack} ${fsSwipeOffsetX !== 0 ? styles.lightboxTrackDragging : ""}`}
          >
            {mediaList.map((url: string, idx: number) => {
              const isSlideActive = idx === fullscreenIndex;
              const isVid =
                adMediaType === "video" ||
                /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(url.split("?")[0]);
              return (
                <div
                  key={`myads-fs-slide-${idx}-${url}`}
                  className={`${styles.lightboxSlide} ${
                    isSlideActive ? styles.lightboxSlideActive : styles.lightboxSlideInactive
                  }`}
                >
                  {isVid ? (
                    <div
                      className={styles.lightboxVideoPlayerWrap}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <FullscreenVideoPlayer
                        key={`myads-fs-${idx}-${url}`}
                        src={url}
                        autoPlay={isSlideActive}
                      />
                    </div>
                  ) : (
                    <img
                      src={url}
                      alt={`Ad preview ${idx + 1}`}
                      className={styles.lightboxMediaImage}
                      draggable={false}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {mediaList.length > 1 && fullscreenIndex > 0 && (
            <button
              type="button"
              className={`${styles.lightboxNavArrow} ${styles.lightboxNavArrowLeft}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelectIndex(Math.max(0, fullscreenIndex - 1));
              }}
              aria-label="Previous media"
            >
              <ChevronLeft size={20} strokeWidth={2.2} />
            </button>
          )}
          {mediaList.length > 1 && fullscreenIndex < mediaList.length - 1 && (
            <button
              type="button"
              className={`${styles.lightboxNavArrow} ${styles.lightboxNavArrowRight}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelectIndex(Math.min(mediaList.length - 1, fullscreenIndex + 1));
              }}
              aria-label="Next media"
            >
              <ChevronRight size={20} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
