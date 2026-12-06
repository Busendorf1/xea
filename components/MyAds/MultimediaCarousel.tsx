"use client";

import React, { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { Video, Image as ImageIcon, Megaphone } from "lucide-react";
import AsymmetricMediaGrid from "@/components/ui/AsymmetricMediaGrid";
import MultimediaLightbox from "./MultimediaLightbox";
import styles from "./MultimediaCarousel.module.css";

interface MultimediaCarouselProps {
  rawMedia?: string | null;
  adMediaType?: string | null;
}

export default function MultimediaCarousel({ rawMedia, adMediaType }: MultimediaCarouselProps) {
  const [mounted, setMounted] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const mediaList = useMemo(() => {
    if (
      !rawMedia ||
      typeof rawMedia !== "string" ||
      rawMedia.trim() === "" ||
      rawMedia.toLowerCase() === "text" ||
      rawMedia.toLowerCase() === "null"
    ) {
      return [];
    }
    return rawMedia
      .split(",")
      .map((s) => s.trim())
      .filter(
        (s) =>
          s.length > 0 &&
          s.toLowerCase() !== "text" &&
          s.toLowerCase() !== "null" &&
          s.toLowerCase() !== "undefined"
      );
  }, [rawMedia]);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [fullscreenIndex, setFullscreenIndex] = useState<number | null>(null);
  const [isClosingFullscreen, setIsClosingFullscreen] = useState(false);

  const inlineContainerRef = useRef<HTMLDivElement | null>(null);
  const inlineSlideRefs = useRef<(HTMLDivElement | null)[]>([]);
  const inlineScrollRafRef = useRef<number | null>(null);
  const inlineStartXRef = useRef<number>(0);
  const inlineScrollLeftRef = useRef<number>(0);
  const inlinePointerDownRef = useRef(false);
  const inlineDraggedRef = useRef(false);

  const closeFullscreen = useCallback(() => {
    if (isClosingFullscreen) return;
    setIsClosingFullscreen(true);
    setTimeout(() => {
      setFullscreenIndex(null);
      setIsClosingFullscreen(false);
    }, 220);
  }, [isClosingFullscreen]);

  const openFullscreen = useCallback((index: number) => {
    setIsClosingFullscreen(false);
    setFullscreenIndex(index);
  }, []);

  useEffect(() => {
    if (fullscreenIndex === null) return;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeFullscreen();
      } else if (e.key === "ArrowLeft" && mediaList.length > 1) {
        setFullscreenIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
      } else if (e.key === "ArrowRight" && mediaList.length > 1) {
        setFullscreenIndex((prev) =>
          prev !== null ? Math.min(mediaList.length - 1, prev + 1) : null
        );
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = originalOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [fullscreenIndex, mediaList.length, closeFullscreen]);

  if (mediaList.length === 0 || imgError) {
    return (
      <div className={styles.textOnlyBadge}>
        {adMediaType === "video" ? (
          <>
            <Video size={28} color="#1d9bf0" />
            <span className={styles.textCampaignLabel}>Video Ad</span>
          </>
        ) : adMediaType === "image" ? (
          <>
            <ImageIcon size={28} color="#1d9bf0" />
            <span className={styles.textCampaignLabel}>Image Ad</span>
          </>
        ) : (
          <>
            <Megaphone size={28} color="#1d9bf0" />
            <span className={styles.textCampaignLabel}>Text Campaign</span>
          </>
        )}
      </div>
    );
  }

  const scrollToInlineSlide = (targetIdx: number, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    const clampedIdx = Math.max(0, Math.min(mediaList.length - 1, targetIdx));
    const container = inlineContainerRef.current;
    const slide = inlineSlideRefs.current[clampedIdx];
    if (!container || !slide) return;

    let targetLeft = 0;
    if (clampedIdx === 0) {
      targetLeft = 0;
    } else if (clampedIdx === mediaList.length - 1) {
      targetLeft = container.scrollWidth - container.clientWidth;
    } else {
      targetLeft = slide.offsetLeft - (container.clientWidth - slide.offsetWidth) / 2;
    }
    container.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: "smooth",
    });
    setCurrentIndex(clampedIdx);
  };

  const handleInlineScroll = () => {
    if (mediaList.length <= 1 || inlineScrollRafRef.current !== null) return;
    inlineScrollRafRef.current = requestAnimationFrame(() => {
      inlineScrollRafRef.current = null;
      const container = inlineContainerRef.current;
      if (!container) return;
      const center = container.scrollLeft + container.clientWidth / 2;
      let closestIdx = 0;
      let minDist = Infinity;
      inlineSlideRefs.current.forEach((slide, idx) => {
        if (!slide) return;
        const slideCenter = slide.offsetLeft + slide.offsetWidth / 2;
        const dist = Math.abs(center - slideCenter);
        if (dist < minDist) {
          minDist = dist;
          closestIdx = idx;
        }
      });
      setCurrentIndex((prev) => (prev === closestIdx ? prev : closestIdx));
    });
  };

  const handleInlineMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    inlineDraggedRef.current = false;
    if (!inlineContainerRef.current || mediaList.length <= 1) return;
    inlinePointerDownRef.current = true;
    inlineStartXRef.current = e.clientX;
    inlineScrollLeftRef.current = inlineContainerRef.current.scrollLeft;
  };

  const handleInlineMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inlinePointerDownRef.current || !inlineContainerRef.current) return;
    const dx = e.clientX - inlineStartXRef.current;
    if (Math.abs(dx) > 8) {
      inlineDraggedRef.current = true;
      inlineContainerRef.current.style.scrollSnapType = "none";
      inlineContainerRef.current.scrollLeft = inlineScrollLeftRef.current - dx;
    }
  };

  const handleInlineMouseUpOrLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inlinePointerDownRef.current) return;
    inlinePointerDownRef.current = false;
    if (inlineContainerRef.current) {
      inlineContainerRef.current.style.scrollSnapType = "x mandatory";
    }
    if (inlineDraggedRef.current && mediaList.length > 1) {
      const dx = e.clientX - inlineStartXRef.current;
      if (Math.abs(dx) > 28) {
        const nextIdx = dx < 0 ? currentIndex + 1 : currentIndex - 1;
        scrollToInlineSlide(nextIdx);
      } else {
        scrollToInlineSlide(currentIndex);
      }
      setTimeout(() => {
        inlineDraggedRef.current = false;
      }, 40);
    }
  };

  const renderSlideMedia = (url: string, idx: number) => {
    const isVid =
      (adMediaType === "video" && mediaList.length === 1) ||
      /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(url.split("?")[0]);
    const isActiveSlide = idx === currentIndex && fullscreenIndex === null;

    if (isVid) {
      return (
        <div className={styles.videoSlideTrigger}>
          <video
            ref={(el) => {
              if (!el) return;
              el.muted = true;
              el.defaultMuted = true;
              if (isActiveSlide) {
                el.play().catch(() => {});
              } else if (!el.paused) {
                el.pause();
              }
            }}
            src={url}
            autoPlay={isActiveSlide}
            loop
            muted
            playsInline
            controls={false}
            preload="metadata"
            className={styles.mediaVideo}
            onError={() => setImgError(true)}
          />
        </div>
      );
    }

    return (
      <img
        src={url}
        alt={`Slide ${idx + 1}`}
        className={styles.adImgElement}
        draggable={false}
        onError={() => setImgError(true)}
      />
    );
  };

  return (
    <>
      <div className={styles.carouselContainer}>
        {mediaList.length > 1 ? (
          <AsymmetricMediaGrid
            variant="compact"
            mediaUrls={mediaList}
            activeIndex={currentIndex}
            containerRef={inlineContainerRef}
            isVideoUrl={(u) => /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(u.split("?")[0])}
            onScroll={handleInlineScroll}
            onMouseDown={handleInlineMouseDown}
            onMouseMove={handleInlineMouseMove}
            onMouseUpOrLeave={handleInlineMouseUpOrLeave}
            onScrollToSlide={scrollToInlineSlide}
            cellRefCallback={(idx, el) => {
              inlineSlideRefs.current[idx] = el;
            }}
            onCellClick={(idx, e) => {
              e.preventDefault();
              e.stopPropagation();
              if (inlineDraggedRef.current) return;
              openFullscreen(idx);
            }}
            renderCellContent={(cell) => renderSlideMedia(cell.url, cell.index)}
          />
        ) : (
          <div className={styles.carouselWrapper}>
            <div ref={inlineContainerRef} className={styles.carouselTrack}>
              <div
                ref={(el) => {
                  inlineSlideRefs.current[0] = el;
                }}
                className={`${styles.carouselSlide} ${styles.carouselSlideSingle}`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openFullscreen(0);
                }}
                title="Click to view full screen"
              >
                {renderSlideMedia(mediaList[0], 0)}
              </div>
            </div>
          </div>
        )}
      </div>

      {mounted && fullscreenIndex !== null && (
        <MultimediaLightbox
          mediaList={mediaList}
          adMediaType={adMediaType}
          fullscreenIndex={fullscreenIndex}
          isClosingFullscreen={isClosingFullscreen}
          onSelectIndex={setFullscreenIndex}
          onClose={closeFullscreen}
        />
      )}
    </>
  );
}
