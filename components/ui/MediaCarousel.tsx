import { toVercelCdnUrl } from "@/lib/utils/cdnUrl";
import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Volume2, VolumeX } from "lucide-react";
import styles from "./ad-card/AdCardMedia.module.css";
import VideoControlBar from "./VideoControlBar";
import AsymmetricMediaGrid from "./AsymmetricMediaGrid";
import HlsVideoPlayer from "./HlsVideoPlayer";
import {
  clampMediaAspectRatio,
  formatVideoTime,
  isDocumentFullscreen,
  isVideoUrl,
  mediaAspectRatioCache,
  saveRatioToCache,
  toggleVideoElementFullscreen,
} from "./ad-card/mediaCarouselHelpers";

export { isVideoUrl, mediaAspectRatioCache, saveRatioToCache };

interface MediaCarouselProps {
  adMedia: string | null;
  hlsUrl?: string | null;
  isCardVisible: boolean;
  isPreloadWarm?: boolean;
  isMuted: boolean;
  isMuteLocked?: boolean;
  onToggleMute: () => void;
  onMediaClick?: (index: number, currentTime?: number) => void;
}

const MediaCarousel: React.FC<MediaCarouselProps> = ({
  adMedia,
  hlsUrl,
  isCardVisible,
  isPreloadWarm = true,
  isMuted,
  isMuteLocked = false,
  onToggleMute,
  onMediaClick,
}) => {
  const effectiveMuted = isMuteLocked ? false : isMuted;
  const [mediaError, setMediaError] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [playingStates, setPlayingStates] = useState<Record<number, boolean>>({});
  const [videoDurations, setVideoDurations] = useState<Record<number, number>>({});
  const [videoCurrentTimes, setVideoCurrentTimes] = useState<Record<number, number>>({});
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState<Record<number, boolean>>({});
  const hideControlsTimers = useRef<Record<number, NodeJS.Timeout>>({});
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const slideRefs = useRef<(HTMLDivElement | null)[]>([]);
  const firstImgRef = useRef<HTMLImageElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);

  const showControlsTemporarily = useCallback((idx: number) => {
    setControlsVisible((prev) => ({ ...prev, [idx]: true }));
    if (hideControlsTimers.current[idx]) {
      clearTimeout(hideControlsTimers.current[idx]);
    }
    hideControlsTimers.current[idx] = setTimeout(() => {
      const video = videoRefs.current[idx];
      if (video && !video.paused) {
        setControlsVisible((prev) => ({ ...prev, [idx]: false }));
      }
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      Object.values(hideControlsTimers.current).forEach((timer) => clearTimeout(timer));
      hideControlsTimers.current = {};
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const toggleFullscreen = useCallback(
    (index: number) => {
      if (onMediaClick) {
        const activeVid = videoRefs.current[index];
        const ct = activeVid && Number.isFinite(activeVid.currentTime) ? activeVid.currentTime : 0;
        onMediaClick(index, ct);
        return;
      }
      const video = videoRefs.current[index];
      if (!video) return;
      toggleVideoElementFullscreen(video, setIsFullscreen);
    },
    [onMediaClick]
  );

  useEffect(() => {
    const handleFSChange = () => setIsFullscreen(isDocumentFullscreen());
    document.addEventListener("fullscreenchange", handleFSChange);
    document.addEventListener("webkitfullscreenchange", handleFSChange);
    document.addEventListener("mozfullscreenchange", handleFSChange);
    document.addEventListener("MSFullscreenChange", handleFSChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFSChange);
      document.removeEventListener("webkitfullscreenchange", handleFSChange);
      document.removeEventListener("mozfullscreenchange", handleFSChange);
      document.removeEventListener("MSFullscreenChange", handleFSChange);
    };
  }, []);

  const mediaUrls = useMemo(() => {
    return adMedia
      ? adMedia.split(",").map((url) => toVercelCdnUrl(url.trim())).filter(Boolean)
      : [];
  }, [adMedia]);

  const firstUrl = mediaUrls[0];
  const isFirstVideo = Boolean(
    firstUrl && (isVideoUrl(firstUrl) || firstUrl.includes(".m3u8") || !!hlsUrl)
  );
  const fallbackRatio = isFirstVideo ? 16 / 9 : 1.0;

  const [baseAspectRatio, setBaseAspectRatio] = useState<number>(() =>
    firstUrl && mediaAspectRatioCache.has(firstUrl)
      ? mediaAspectRatioCache.get(firstUrl)!
      : fallbackRatio
  );

  useEffect(() => {
    if (!firstUrl) return;
    if (mediaAspectRatioCache.has(firstUrl)) {
      const cached = mediaAspectRatioCache.get(firstUrl)!;
      setBaseAspectRatio((prev) => (prev === cached ? prev : cached));
      return;
    }
    if (isFirstVideo) {
      const v = videoRefs.current[0];
      if (v && v.videoWidth && v.videoHeight) {
        const clamped = clampMediaAspectRatio(v.videoWidth, v.videoHeight);
        if (clamped) {
          saveRatioToCache(firstUrl, clamped);
          setBaseAspectRatio(clamped);
        }
      }
      return;
    }
    if (firstImgRef.current && firstImgRef.current.complete) {
      const clamped = clampMediaAspectRatio(
        firstImgRef.current.naturalWidth,
        firstImgRef.current.naturalHeight
      );
      if (clamped) {
        saveRatioToCache(firstUrl, clamped);
        setBaseAspectRatio((prev) => (prev === clamped ? prev : clamped));
      }
    }
  }, [firstUrl, isFirstVideo]);

  useEffect(() => {
    const activeHasVideo = Boolean(videoRefs.current[activeIndex]);
    const firstVideoIdx = videoRefs.current.findIndex((v) => Boolean(v));
    const targetVideoIdx = activeHasVideo ? activeIndex : firstVideoIdx;
    const cleanups: Array<() => void> = [];

    videoRefs.current.forEach((video, idx) => {
      if (!video) return;
      if (isCardVisible && idx === targetVideoIdx) {
        video.muted = effectiveMuted;
        video.defaultMuted = effectiveMuted;
        if (isMuteLocked && video.volume === 0) {
          video.volume = 1;
        }

        if (isMuteLocked && typeof video.addEventListener === "function") {
          const enforceUnmuted = () => {
            if (video.muted || video.volume === 0) {
              video.muted = false;
              video.defaultMuted = false;
              if (video.volume === 0) video.volume = 1;
            }
          };
          video.addEventListener("volumechange", enforceUnmuted);
          cleanups.push(() => {
            video.removeEventListener("volumechange", enforceUnmuted);
          });
        }

        const attemptPlay = () => {
          if (!video.paused) {
            setPlayingStates((prev) => (prev[idx] ? prev : { ...prev, [idx]: true }));
            return;
          }
          const p = video.play();
          if (p !== undefined) {
            p.then(() => {
              setPlayingStates((prev) => ({ ...prev, [idx]: true }));
              if (isFullscreen) showControlsTemporarily(idx);
            }).catch((err: any) => {
              if (err?.name === "AbortError") return;
              if (isMuteLocked) {
                // Browser blocked unmuted autoplay without gesture; keep unmuted preference and retry on next gesture.
                setPlayingStates((prev) => ({ ...prev, [idx]: false }));
                if (typeof window !== "undefined") {
                  const unlockAudio = () => {
                    window.removeEventListener("pointerdown", unlockAudio);
                    window.removeEventListener("touchstart", unlockAudio);
                    window.removeEventListener("click", unlockAudio);
                    video.muted = false;
                    video.defaultMuted = false;
                    if (video.volume === 0) video.volume = 1;
                    video
                      .play()
                      .then(() => setPlayingStates((prev) => ({ ...prev, [idx]: true })))
                      .catch(() => {});
                  };
                  window.addEventListener("pointerdown", unlockAudio, { once: true, passive: true });
                  window.addEventListener("touchstart", unlockAudio, { once: true, passive: true });
                  window.addEventListener("click", unlockAudio, { once: true, passive: true });
                  cleanups.push(() => {
                    window.removeEventListener("pointerdown", unlockAudio);
                    window.removeEventListener("touchstart", unlockAudio);
                    window.removeEventListener("click", unlockAudio);
                  });
                }
                return;
              }
              if (!video.muted) {
                video.muted = true;
                video.defaultMuted = true;
                video
                  .play()
                  .then(() => setPlayingStates((prev) => ({ ...prev, [idx]: true })))
                  .catch(() => setPlayingStates((prev) => ({ ...prev, [idx]: false })));
              } else {
                setPlayingStates((prev) => ({ ...prev, [idx]: false }));
              }
            });
          }
        };

        if (video.readyState >= 2) {
          attemptPlay();
        } else {
          if (video.paused && video.readyState === 1) {
            attemptPlay();
          }
          if (typeof video.addEventListener === "function") {
            const handleReady = () => {
              video.removeEventListener("canplay", handleReady);
              video.removeEventListener("loadeddata", handleReady);
              attemptPlay();
            };
            video.addEventListener("canplay", handleReady);
            video.addEventListener("loadeddata", handleReady);
            cleanups.push(() => {
              video.removeEventListener("canplay", handleReady);
              video.removeEventListener("loadeddata", handleReady);
            });
          }
        }
      } else {
        if (!video.paused) video.pause();
        setPlayingStates((prev) => (prev[idx] ? { ...prev, [idx]: false } : prev));
      }
    });

    return () => cleanups.forEach((fn) => fn());
  }, [isCardVisible, activeIndex, effectiveMuted, isMuteLocked, isFullscreen, showControlsTemporarily]);

  const togglePlayVideo = useCallback(
    (idx: number) => {
      const video = videoRefs.current[idx];
      if (!video) return;
      showControlsTemporarily(idx);
      if (video.paused) {
        video.muted = effectiveMuted;
        video
          .play()
          .then(() => setPlayingStates((prev) => ({ ...prev, [idx]: true })))
          .catch(() => {});
      } else {
        video.pause();
        setPlayingStates((prev) => ({ ...prev, [idx]: false }));
      }
    },
    [effectiveMuted, showControlsTemporarily]
  );

  const handleCarouselScroll = useCallback(() => {
    if (mediaUrls.length <= 1 || scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = containerRef.current;
      if (!container) return;

      const containerCenter = container.scrollLeft + container.clientWidth / 2;
      let closestIdx = 0;
      let minDistance = Infinity;

      slideRefs.current.forEach((slide, idx) => {
        if (!slide) return;
        const slideCenter = slide.offsetLeft + slide.offsetWidth / 2;
        const dist = Math.abs(containerCenter - slideCenter);
        if (dist < minDistance) {
          minDistance = dist;
          closestIdx = idx;
        }
      });

      setActiveIndex((prev) => (prev === closestIdx ? prev : closestIdx));
    });
  }, [mediaUrls.length]);

  const scrollToSlide = useCallback(
    (targetIdx: number, e?: React.MouseEvent) => {
      if (e) {
        e.stopPropagation();
        e.preventDefault();
      }
      const clampedIdx = Math.max(0, Math.min(mediaUrls.length - 1, targetIdx));
      const container = containerRef.current;
      const slide = slideRefs.current[clampedIdx];
      if (!container || !slide) return;

      const startOffset = slideRefs.current[0]?.offsetLeft || 0;
      const targetLeft =
        clampedIdx === 0
          ? 0
          : clampedIdx === mediaUrls.length - 1
          ? container.scrollWidth - container.clientWidth
          : slide.offsetLeft - startOffset;

      container.scrollTo({ left: Math.max(0, targetLeft), behavior: "smooth" });
      setActiveIndex(clampedIdx);
    },
    [mediaUrls.length]
  );

  const isMouseDown = useRef(false);
  const dragMovedRef = useRef(false);
  const startX = useRef(0);
  const scrollLeft = useRef(0);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    dragMovedRef.current = false;
    if (!containerRef.current || mediaUrls.length <= 1) return;
    isMouseDown.current = true;
    startX.current = e.clientX;
    scrollLeft.current = containerRef.current.scrollLeft;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isMouseDown.current || !containerRef.current) return;
    const dx = e.clientX - startX.current;
    if (Math.abs(dx) > 8) {
      dragMovedRef.current = true;
      containerRef.current.style.scrollSnapType = "none";
      containerRef.current.scrollLeft = scrollLeft.current - dx;
    }
  };

  const handleMouseUpOrLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isMouseDown.current) return;
    isMouseDown.current = false;
    if (containerRef.current) {
      containerRef.current.style.scrollSnapType = "x mandatory";
    }
    if (dragMovedRef.current && mediaUrls.length > 1) {
      const dx = e.clientX - startX.current;
      if (Math.abs(dx) > 36) {
        scrollToSlide(dx < 0 ? activeIndex + 1 : activeIndex - 1);
      } else {
        scrollToSlide(activeIndex);
      }
      setTimeout(() => {
        dragMovedRef.current = false;
      }, 40);
    }
  };

  const handleItemActivate = useCallback(
    (index: number, e?: React.MouseEvent) => {
      if (dragMovedRef.current) {
        if (e) e.stopPropagation();
        return;
      }
      if (e) e.stopPropagation();
      if (onMediaClick) {
        const activeVid = videoRefs.current[index];
        const ct = activeVid && Number.isFinite(activeVid.currentTime) ? activeVid.currentTime : 0;
        onMediaClick(index, ct);
      }
    },
    [onMediaClick]
  );

  const singleSlideStyle = useMemo<React.CSSProperties>(
    () =>
      ({
        "--single-media-ratio": baseAspectRatio,
        aspectRatio: `${baseAspectRatio}`,
      }) as React.CSSProperties,
    [baseAspectRatio]
  );

  if (mediaUrls.length === 0 || mediaError) return null;

  const isMulti = mediaUrls.length > 1;
  const firstVideoMediaIdx = mediaUrls.findIndex(
    (u, i) => isVideoUrl(u) || (i === 0 && Boolean(hlsUrl))
  );
  const activeIsVideo =
    activeIndex >= 0 &&
    activeIndex < mediaUrls.length &&
    (isVideoUrl(mediaUrls[activeIndex]) || (activeIndex === 0 && Boolean(hlsUrl)));
  const targetAutoPlayVideoIdx = activeIsVideo ? activeIndex : firstVideoMediaIdx;

  const renderMediaNode = (url: string, index: number) => {
    const isVideo = isVideoUrl(url) || (index === 0 && !!hlsUrl);
    const itemHlsSrc = url.includes(".m3u8")
      ? url
      : index === 0 && hlsUrl
      ? hlsUrl
      : undefined;
    const shouldEagerLoad = index < 2;
    const videoPreload: "auto" | "metadata" | "none" = isCardVisible
      ? index === targetAutoPlayVideoIdx || !isMulti
        ? "auto"
        : "metadata"
      : isPreloadWarm && index === (firstVideoMediaIdx >= 0 ? firstVideoMediaIdx : 0)
      ? "metadata"
      : "none";

    if (isVideo) {
      return (
        <div className={`${styles.webVideoContainer} ${onMediaClick ? styles.mediaCellClickable : ""}`}>
          <HlsVideoPlayer
            ref={(el) => {
              if (el) videoRefs.current[index] = el;
              else delete videoRefs.current[index];
            }}
            key={url}
            src={url}
            hlsSrc={itemHlsSrc}
            loop
            playsInline
            autoPlay={isCardVisible && index === targetAutoPlayVideoIdx}
            preload={videoPreload}
            muted={effectiveMuted}
            isMuteLocked={isMuteLocked}
            controls={false}
            className={styles.mediaVideo}
            onPlay={() => {
              setPlayingStates((prev) => ({ ...prev, [index]: true }));
              if (isFullscreen) showControlsTemporarily(index);
            }}
            onPause={() => {
              setPlayingStates((prev) => ({ ...prev, [index]: false }));
              if (isFullscreen) setControlsVisible((prev) => ({ ...prev, [index]: true }));
            }}
            onTimeUpdate={(e) => {
              if (!isFullscreen) return;
              const cur = e.currentTarget.currentTime || 0;
              setVideoCurrentTimes((prev) =>
                Math.abs((prev[index] || 0) - cur) >= 0.5 ? { ...prev, [index]: cur } : prev
              );
            }}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.duration && !isNaN(v.duration)) {
                setVideoDurations((prev) => ({ ...prev, [index]: v.duration }));
              }
              const clamped = clampMediaAspectRatio(v.videoWidth, v.videoHeight);
              if (clamped) {
                saveRatioToCache(url, clamped);
                if (index === 0) {
                  setBaseAspectRatio((prev) => (prev === clamped ? prev : clamped));
                }
              }
            }}
            onDurationChange={(e) => {
              const d = e.currentTarget.duration;
              if (d && !isNaN(d)) {
                setVideoDurations((prev) => ({ ...prev, [index]: d }));
              }
            }}
          />

          {!isFullscreen ? (
            <button
              type="button"
              className={`${styles.feedVideoMuteBtn} ${isMuteLocked ? styles.videoMuteBtnLocked : ""}`}
              disabled={isMuteLocked}
              aria-disabled={isMuteLocked}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                if (isMuteLocked) {
                  const video = videoRefs.current[index];
                  if (video) {
                    video.muted = false;
                    video.defaultMuted = false;
                    if (video.volume === 0) video.volume = 1;
                    if (video.paused && isCardVisible) video.play().catch(() => {});
                  }
                  return;
                }
                const video = videoRefs.current[index];
                const nextMuted = !effectiveMuted;
                if (video) {
                  video.muted = nextMuted;
                  video.defaultMuted = nextMuted;
                  if (!nextMuted && video.paused && isCardVisible) {
                    video.play().catch(() => {});
                  }
                }
                onToggleMute();
              }}
              onMouseDown={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              title={
                isMuteLocked
                  ? "Audio cannot be muted during the countdown"
                  : effectiveMuted
                  ? "Unmute sound"
                  : "Mute sound"
              }
              aria-label={
                isMuteLocked
                  ? "Audio locked on during countdown"
                  : effectiveMuted
                  ? "Unmute sound"
                  : "Mute sound"
              }
            >
              {effectiveMuted ? <VolumeX size={15} strokeWidth={2.2} /> : <Volume2 size={15} strokeWidth={2.2} />}
            </button>
          ) : (
            <VideoControlBar
              index={index}
              isPlaying={playingStates[index] ?? (isCardVisible && index === activeIndex)}
              isMuted={effectiveMuted}
              isMuteLocked={isMuteLocked}
              isFullscreen={isFullscreen}
              showControls={controlsVisible[index] ?? true}
              videoDuration={videoDurations[index] || 0}
              videoCurrentTime={videoCurrentTimes[index] || 0}
              onTogglePlay={() => togglePlayVideo(index)}
              onToggleMute={onToggleMute}
              onToggleFullscreen={toggleFullscreen}
              formatVideoTime={formatVideoTime}
            />
          )}
        </div>
      );
    }

    return (
      <img
        ref={index === 0 ? firstImgRef : undefined}
        src={url}
        alt={`Ad media ${index + 1} of ${mediaUrls.length}`}
        className={`${styles.adImgElement} ${onMediaClick ? styles.mediaCellZoomable : ""}`}
        draggable={false}
        loading={shouldEagerLoad ? "eager" : "lazy"}
        decoding="async"
        onLoad={(e) => {
          const img = e.currentTarget;
          const clamped = clampMediaAspectRatio(img.naturalWidth, img.naturalHeight);
          if (clamped) {
            saveRatioToCache(url, clamped);
            if (index === 0) setBaseAspectRatio(clamped);
          }
        }}
        onError={() => {
          if (mediaUrls.length === 1) setMediaError(true);
        }}
      />
    );
  };

  return (
    <div className={styles.carouselOuterWrapper}>
      {isMulti ? (
        <AsymmetricMediaGrid
          containerRef={containerRef}
          mediaUrls={mediaUrls}
          activeIndex={activeIndex}
          getAspectRatio={(url) => mediaAspectRatioCache.get(url)}
          isVideoUrl={isVideoUrl}
          onCellClick={handleItemActivate}
          onScroll={handleCarouselScroll}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUpOrLeave={handleMouseUpOrLeave}
          onScrollToSlide={scrollToSlide}
          cellRefCallback={(idx, el) => {
            slideRefs.current[idx] = el;
          }}
          renderCellContent={(cell) => renderMediaNode(cell.url, cell.index)}
        />
      ) : (
        <div ref={containerRef} className={styles.mediaRowContainer}>
          <div
            ref={(el) => {
              slideRefs.current[0] = el;
            }}
            className={`${styles.mediaRowItem} ${styles.mediaRowItemSingle} ${onMediaClick ? styles.mediaCellClickable : ""}`}
            style={singleSlideStyle}
            onClick={(e) => handleItemActivate(0, e)}
          >
            {renderMediaNode(mediaUrls[0], 0)}
          </div>
        </div>
      )}
    </div>
  );
};

export default React.memo(MediaCarousel);
