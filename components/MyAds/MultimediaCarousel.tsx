"use client";

import React, { useState, useMemo, useCallback, useEffect, useRef, useId } from "react";
import { Video, Image as ImageIcon, Megaphone, Volume2, VolumeX } from "lucide-react";
import AsymmetricMediaGrid from "@/components/ui/AsymmetricMediaGrid";
import MultimediaLightbox from "./MultimediaLightbox";
import { parseMediaUrls } from "@/lib/utils/parsers";
import styles from "./MultimediaCarousel.module.css";

interface VideoCarouselEntry {
  id: string;
  getElement: () => HTMLDivElement | null;
  getIntersectionRatio: () => number;
  isEligible: () => boolean;
  setCoordinatorActive: (active: boolean) => void;
}

const videoCarouselEntries = new Map<string, VideoCarouselEntry>();
let activeVideoCarouselId: string | null = null;
let openLightboxCount = 0;
let scrollListenersAttached = false;
let electRafId: number | null = null;

function computeCandidateScore(entry: VideoCarouselEntry): number {
  if (!entry.isEligible()) return -1;
  const el = entry.getElement();
  const ratio = entry.getIntersectionRatio();
  if (!el || typeof window === "undefined") {
    return ratio > 0 ? ratio : 0.01;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return ratio > 0 ? ratio : 0.01;
  }
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  const visibleTop = Math.max(0, rect.top);
  const visibleBottom = Math.min(vh, rect.bottom);
  const visibleHeight = Math.max(0, visibleBottom - visibleTop);
  if (visibleHeight <= 0) return -1;
  const visibleFraction = Math.min(1, visibleHeight / Math.max(1, rect.height));
  const centerDist = Math.abs(rect.top + rect.height / 2 - vh / 2);
  const centerProximity = Math.max(0, 1 - centerDist / Math.max(1, vh));
  return visibleFraction * 2 + centerProximity;
}

function electActiveVideoCarousel(preferredId?: string | null) {
  let nextActiveId: string | null = null;
  if (openLightboxCount === 0) {
    if (preferredId) {
      const preferred = videoCarouselEntries.get(preferredId);
      if (preferred && preferred.isEligible()) {
        nextActiveId = preferredId;
      }
    }
    if (!nextActiveId) {
      let bestScore = -1;
      videoCarouselEntries.forEach((entry) => {
        const score = computeCandidateScore(entry);
        if (score > bestScore) {
          bestScore = score;
          nextActiveId = entry.id;
        }
      });
    }
  }

  activeVideoCarouselId = nextActiveId;
  videoCarouselEntries.forEach((entry) => {
    entry.setCoordinatorActive(entry.id === nextActiveId);
  });
}

function scheduleElection() {
  if (typeof window === "undefined" || electRafId !== null) return;
  electRafId = window.requestAnimationFrame(() => {
    electRafId = null;
    electActiveVideoCarousel();
  });
}

function handleGlobalViewportChange() {
  scheduleElection();
}

function attachGlobalViewportListeners() {
  if (scrollListenersAttached || typeof window === "undefined") return;
  scrollListenersAttached = true;
  window.addEventListener("scroll", handleGlobalViewportChange, { passive: true, capture: true });
  window.addEventListener("resize", handleGlobalViewportChange, { passive: true });
}

function detachGlobalViewportListenersIfIdle() {
  if (!scrollListenersAttached || videoCarouselEntries.size > 0 || typeof window === "undefined") {
    return;
  }
  scrollListenersAttached = false;
  window.removeEventListener("scroll", handleGlobalViewportChange, true);
  window.removeEventListener("resize", handleGlobalViewportChange);
  if (electRafId !== null) {
    window.cancelAnimationFrame(electRafId);
    electRafId = null;
  }
}

interface MultimediaCarouselProps {
  rawMedia?: string | null;
  adMediaType?: string | null;
}

export default function MultimediaCarousel({ rawMedia, adMediaType }: MultimediaCarouselProps) {
  const carouselId = useId();
  const [mounted, setMounted] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const mediaList = useMemo(() => parseMediaUrls(rawMedia), [rawMedia]);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [fullscreenIndex, setFullscreenIndex] = useState<number | null>(null);
  const [isClosingFullscreen, setIsClosingFullscreen] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isCoordinatorActive, setIsCoordinatorActive] = useState(false);
  const [isInView, setIsInView] = useState(
    () => typeof IntersectionObserver === "undefined"
  );
  const [isPageVisible, setIsPageVisible] = useState(
    () => (typeof document === "undefined" ? true : !document.hidden)
  );

  const carouselRootRef = useRef<HTMLDivElement | null>(null);
  const inlineContainerRef = useRef<HTMLDivElement | null>(null);
  const inlineSlideRefs = useRef<(HTMLDivElement | null)[]>([]);
  const inlineVideoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const inlineScrollRafRef = useRef<number | null>(null);
  const inlineStartXRef = useRef<number>(0);
  const inlineScrollLeftRef = useRef<number>(0);
  const inlinePointerDownRef = useRef(false);
  const inlineDraggedRef = useRef(false);
  const intersectionRatioRef = useRef<number>(typeof IntersectionObserver === "undefined" ? 1 : 0);

  const isVideoSlideAt = useCallback(
    (idx: number) => {
      const url = mediaList[idx];
      if (!url) return false;
      return (
        (adMediaType === "video" && mediaList.length === 1) ||
        /\.(mp4|webm|mov|avi|mkv|3gp|m3u8)$/i.test(url.split("?")[0])
      );
    },
    [mediaList, adMediaType]
  );

  const currentSlideIsVideo = !imgError && isVideoSlideAt(currentIndex);
  const eligibleForPlayback =
    currentSlideIsVideo && fullscreenIndex === null && isInView && isPageVisible;
  const eligibleRef = useRef(eligibleForPlayback);
  eligibleRef.current = eligibleForPlayback;

  const pauseAllInlineVideos = useCallback(() => {
    inlineVideoRefs.current.forEach((vid) => {
      if (vid && !vid.paused) {
        try {
          vid.pause();
        } catch {}
      }
    });
  }, []);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const handleVisibility = () => {
      const visible = !document.hidden;
      setIsPageVisible(visible);
      if (!visible) pauseAllInlineVideos();
    };
    const handlePageHide = () => {
      setIsPageVisible(false);
      pauseAllInlineVideos();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      pauseAllInlineVideos();
    };
  }, [pauseAllInlineVideos]);

  useEffect(() => {
    const el = carouselRootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        let maxRatio = 0;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio > maxRatio) {
            maxRatio = entry.intersectionRatio;
          }
        }
        intersectionRatioRef.current = maxRatio;
        const intersecting = entries.some((entry) => entry.isIntersecting);
        setIsInView(intersecting);
        if (!intersecting) pauseAllInlineVideos();
        scheduleElection();
      },
      { threshold: [0, 0.05, 0.25, 0.5, 0.75, 1] }
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [pauseAllInlineVideos, mediaList.length]);

  useEffect(() => {
    const entry: VideoCarouselEntry = {
      id: carouselId,
      getElement: () => carouselRootRef.current,
      getIntersectionRatio: () => intersectionRatioRef.current,
      isEligible: () => eligibleRef.current,
      setCoordinatorActive: (active) => {
        setIsCoordinatorActive((prev) => (prev === active ? prev : active));
      },
    };
    videoCarouselEntries.set(carouselId, entry);
    attachGlobalViewportListeners();
    electActiveVideoCarousel();
    return () => {
      videoCarouselEntries.delete(carouselId);
      if (activeVideoCarouselId === carouselId) {
        activeVideoCarouselId = null;
      }
      detachGlobalViewportListenersIfIdle();
      electActiveVideoCarousel();
    };
  }, [carouselId]);

  useEffect(() => {
    electActiveVideoCarousel();
  }, [eligibleForPlayback]);

  useEffect(() => {
    if (fullscreenIndex === null) return;
    openLightboxCount += 1;
    electActiveVideoCarousel();
    return () => {
      openLightboxCount = Math.max(0, openLightboxCount - 1);
      electActiveVideoCarousel();
    };
  }, [fullscreenIndex]);

  useEffect(() => {
    inlineVideoRefs.current.forEach((vid, idx) => {
      if (!vid) return;
      vid.muted = isMuted;
      vid.defaultMuted = isMuted;
      const shouldPlay =
        idx === currentIndex &&
        fullscreenIndex === null &&
        isInView &&
        isPageVisible &&
        isCoordinatorActive;
      if (shouldPlay) {
        vid.play().catch(() => {});
      } else if (!vid.paused) {
        vid.pause();
      }
    });
  }, [currentIndex, fullscreenIndex, isInView, isPageVisible, isCoordinatorActive, isMuted, mediaList]);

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
            <Video size={26} className={styles.textCampaignIcon} />
            <span className={styles.textCampaignLabel}>Video Ad</span>
          </>
        ) : adMediaType === "image" ? (
          <>
            <ImageIcon size={26} className={styles.textCampaignIcon} />
            <span className={styles.textCampaignLabel}>Image Ad</span>
          </>
        ) : (
          <>
            <Megaphone size={26} className={styles.textCampaignIcon} />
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
    const isVid = isVideoSlideAt(idx);
    const isActiveSlide =
      idx === currentIndex &&
      fullscreenIndex === null &&
      isInView &&
      isPageVisible &&
      isCoordinatorActive;

    if (isVid) {
      return (
        <div className={styles.videoSlideTrigger}>
          <video
            ref={(el) => {
              inlineVideoRefs.current[idx] = el;
            }}
            src={url}
            autoPlay={isActiveSlide}
            loop
            muted={isMuted}
            playsInline
            controls={false}
            preload="metadata"
            className={styles.mediaVideo}
            onError={() => setImgError(true)}
          />
          <button
            type="button"
            className={styles.videoMuteToggleBtn}
            aria-label={isMuted ? "Unmute video" : "Mute video"}
            title={isMuted ? "Unmute" : "Mute"}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              const next = !isMuted;
              setIsMuted(next);
              if (!next && eligibleRef.current) {
                electActiveVideoCarousel(carouselId);
              }
              const vid = inlineVideoRefs.current[idx];
              if (vid) {
                vid.muted = next;
                vid.defaultMuted = next;
                if (!next && eligibleRef.current) {
                  vid.play().catch(() => {});
                }
              }
            }}
          >
            {isMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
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
      <div ref={carouselRootRef} className={styles.carouselContainer}>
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
