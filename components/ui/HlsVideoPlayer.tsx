"use client";

import React, { useEffect, useRef, useImperativeHandle, forwardRef, useCallback, useState } from "react";
import Hls from "hls.js";
import mediaStyles from "./ad-card/AdCardMedia.module.css";
import { toVercelCdnUrl } from "@/lib/utils/cdnUrl";

const appendFirstFrameHint = (url: string | undefined, poster?: string): string | undefined => {
  if (!url || poster) return url;
  const trimmed = url.trim();
  if (
    !trimmed ||
    trimmed.includes("#") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("data:") ||
    trimmed.includes(".m3u8")
  ) {
    return url;
  }
  return `${trimmed}#t=0.001`;
};

export interface HlsVideoPlayerProps
  extends React.VideoHTMLAttributes<HTMLVideoElement> {
  src: string;
  hlsSrc?: string;
  autoPlay?: boolean;
  loop?: boolean;
  muted?: boolean;
  isMuteLocked?: boolean;
  controls?: boolean;
  className?: string;
  poster?: string;
  viewportGated?: boolean;
}

export const HlsVideoPlayer = forwardRef<HTMLVideoElement, HlsVideoPlayerProps>(({
  src,
  hlsSrc,
  autoPlay = false,
  loop = false,
  muted = false,
  isMuteLocked = false,
  controls = false,
  className = "",
  poster,
  viewportGated = false,
  preload: callerPreload,
  onLoadedMetadata: callerOnLoadedMetadata,
  onError: callerOnError,
  ...passThroughProps
}, ref) => {
  const internalVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const fallbackTriedRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const unlockCleanupRef = useRef<(() => void) | null>(null);
  const mediaSessionRef = useRef<number>(0);
  const inFlightPlaySessionRef = useRef<number | null>(null);
  // Start false when viewportGated so SSR and initial client hydration match and
  // the browser pre-scanner never eagerly downloads/autoplays off-screen videos.
  const [isInViewport, setIsInViewport] = useState<boolean>(() => !viewportGated);
  const [hasEnteredViewport, setHasEnteredViewport] = useState<boolean>(() => !viewportGated);

  useImperativeHandle(ref, () => internalVideoRef.current as HTMLVideoElement);

  const normalizedSrc = src ? toVercelCdnUrl(src) : src;
  const normalizedHlsSrc = hlsSrc ? toVercelCdnUrl(hlsSrc) : hlsSrc;
  const targetSource = normalizedHlsSrc || (normalizedSrc && normalizedSrc.includes(".m3u8") ? normalizedSrc : null);
  const fallbackSource = normalizedSrc && !normalizedSrc.includes(".m3u8") ? normalizedSrc : undefined;
  const prevMediaIdentityRef = useRef<string>(`${targetSource || ""}||${fallbackSource || ""}`);
  const currentMediaIdentity = `${targetSource || ""}||${fallbackSource || ""}`;
  const mediaChanged = prevMediaIdentityRef.current !== currentMediaIdentity;
  const effectiveHasEnteredViewport = !viewportGated || isInViewport || (hasEnteredViewport && !mediaChanged);
  const isGatedBeforeFirstEntry = viewportGated && !effectiveHasEnteredViewport;
  const effectiveAutoPlay = viewportGated ? autoPlay && isInViewport : autoPlay;
  const autoPlayRef = useRef(effectiveAutoPlay);
  const effectiveMuted = isMuteLocked ? false : muted;
  const mutedRef = useRef(effectiveMuted);
  const isMuteLockedRef = useRef(isMuteLocked);
  const preloadRef = useRef(callerPreload);
  const posterRef = useRef(poster);
  const viewportGatedRef = useRef(viewportGated);
  const isInViewportRef = useRef(isInViewport);
  const hasEnteredViewportRef = useRef(effectiveHasEnteredViewport);
  const hlsStartedLoadRef = useRef(false);
  const normalizedSrcRef = useRef(normalizedSrc);
  const callerOnLoadedMetadataRef = useRef(callerOnLoadedMetadata);
  const callerOnErrorRef = useRef(callerOnError);

  autoPlayRef.current = effectiveAutoPlay;
  posterRef.current = poster;
  viewportGatedRef.current = viewportGated;
  isInViewportRef.current = isInViewport;
  hasEnteredViewportRef.current = effectiveHasEnteredViewport;
  normalizedSrcRef.current = normalizedSrc;

  const clearUnlockListeners = useCallback(() => {
    if (unlockCleanupRef.current) {
      const cleanup = unlockCleanupRef.current;
      unlockCleanupRef.current = null;
      cleanup();
    }
  }, []);
  const clearUnlockListenersRef = useRef(clearUnlockListeners);
  clearUnlockListenersRef.current = clearUnlockListeners;

  const registerUnlockListeners = useCallback(
    (events: readonly string[], onGesture: () => void) => {
      clearUnlockListeners();
      if (typeof window === "undefined" || !isMountedRef.current) return;
      const wrapped = () => {
        clearUnlockListeners();
        onGesture();
      };
      events.forEach((evt) => {
        window.addEventListener(evt, wrapped, { once: true, passive: true });
      });
      unlockCleanupRef.current = () => {
        events.forEach((evt) => {
          window.removeEventListener(evt, wrapped);
        });
      };
    },
    [clearUnlockListeners]
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearUnlockListeners();
    };
  }, [clearUnlockListeners]);

  useEffect(() => {
    if (!viewportGated) {
      setIsInViewport(true);
      setHasEnteredViewport(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setIsInViewport(true);
      setHasEnteredViewport(true);
      return;
    }
    const video = internalVideoRef.current;
    if (!video) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        const intersecting = Boolean(entry.isIntersecting);
        setIsInViewport(intersecting);
        if (intersecting) {
          setHasEnteredViewport(true);
        }
      },
      { rootMargin: "150px 0px", threshold: 0.01 }
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, [viewportGated]);

  useEffect(() => {
    autoPlayRef.current = effectiveAutoPlay;
    if (!effectiveAutoPlay) {
      mediaSessionRef.current += 1;
      clearUnlockListeners();
    }
  }, [effectiveAutoPlay, clearUnlockListeners]);

  useEffect(() => {
    mutedRef.current = effectiveMuted;
  }, [effectiveMuted]);

  useEffect(() => {
    isMuteLockedRef.current = isMuteLocked;
  }, [isMuteLocked]);

  useEffect(() => {
    preloadRef.current = callerPreload;
  }, [callerPreload]);

  useEffect(() => {
    callerOnLoadedMetadataRef.current = callerOnLoadedMetadata;
  }, [callerOnLoadedMetadata]);

  useEffect(() => {
    callerOnErrorRef.current = callerOnError;
  }, [callerOnError]);

  // Safe play helper adhering to Google Web Video Autoplay Policy
  const safePlay = useCallback(() => {
    const video = internalVideoRef.current;
    if (!video || !isMountedRef.current) return;
    if (viewportGatedRef.current && !isInViewportRef.current) return;

    if (hlsRef.current && !hlsStartedLoadRef.current) {
      hlsStartedLoadRef.current = true;
      hlsRef.current.startLoad();
    }

    // Enforce muted property for autoplay compliance across iOS & Android
    video.muted = !!mutedRef.current;
    video.defaultMuted = !!mutedRef.current;

    if (!video.paused) return;

    const attemptSession = mediaSessionRef.current;
    if (inFlightPlaySessionRef.current === attemptSession) return;
    const isStaleAttempt = () =>
      !isMountedRef.current ||
      !autoPlayRef.current ||
      attemptSession !== mediaSessionRef.current;

    const playPromise = video.play();
    if (playPromise !== undefined) {
      inFlightPlaySessionRef.current = attemptSession;
      playPromise.then(() => {
        if (inFlightPlaySessionRef.current === attemptSession) {
          inFlightPlaySessionRef.current = null;
        }
        if (attemptSession !== mediaSessionRef.current) return;
        clearUnlockListeners();
      }).catch((err: unknown) => {
        if (inFlightPlaySessionRef.current === attemptSession) {
          inFlightPlaySessionRef.current = null;
        }
        if (isStaleAttempt()) return;
        const errName = (err as { name?: string } | null | undefined)?.name;
        if (errName === "AbortError") return; // Handled: harmless race when switching or scrubbing
        if (errName === "NotAllowedError") {
          if (isMuteLockedRef.current) {
            // Keep audio unmuted when locked during countdown; retry unmuted playback on next user gesture.
            registerUnlockListeners(["pointerdown", "touchstart", "click"], () => {
              if (internalVideoRef.current && autoPlayRef.current && attemptSession === mediaSessionRef.current) {
                internalVideoRef.current.muted = false;
                internalVideoRef.current.defaultMuted = false;
                if (internalVideoRef.current.volume === 0) internalVideoRef.current.volume = 1;
                internalVideoRef.current.play?.()?.catch(() => {});
              }
            });
            return;
          }
          // Autoplay with sound prohibited: fallback to muted playback when audio is not locked.
          video.muted = true;
          video.defaultMuted = true;
          const fallbackPromise = video.play();
          if (fallbackPromise !== undefined && typeof fallbackPromise.then === "function") {
            fallbackPromise.then(() => {
              if (attemptSession !== mediaSessionRef.current) return;
              clearUnlockListeners();
            }).catch(() => {
              if (isStaleAttempt()) return;
              registerUnlockListeners(["touchstart", "click", "scroll"], () => {
                if (internalVideoRef.current && autoPlayRef.current && attemptSession === mediaSessionRef.current) {
                  internalVideoRef.current.muted = true;
                  internalVideoRef.current.play?.()?.catch(() => {});
                }
              });
            });
          }
        }
      });
    }
  }, [clearUnlockListeners, registerUnlockListeners]);

  // Sync muted and playsinline property directly on DOM element
  useEffect(() => {
    const video = internalVideoRef.current;
    if (!video) return;

    video.muted = !!effectiveMuted;
    video.defaultMuted = !!effectiveMuted;
    if (isMuteLocked && video.volume === 0) {
      video.volume = 1;
    }
    video.playsInline = true;
    video.setAttribute("playsinline", "true");
    video.setAttribute("webkit-playsinline", "true");
    video.setAttribute("x5-playsinline", "true");
  }, [effectiveMuted, isMuteLocked]);

  const safePlayRef = useRef(safePlay);
  useEffect(() => {
    safePlayRef.current = safePlay;
  }, [safePlay]);

  // Fallback to direct MP4 source if HLS fails
  const triggerFallback = useCallback(() => {
    const video = internalVideoRef.current;
    if (!video || fallbackTriedRef.current) return;
    fallbackTriedRef.current = true;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
      hlsStartedLoadRef.current = false;
    }

    if (viewportGatedRef.current && !isInViewportRef.current) return;

    const hintedFallback = appendFirstFrameHint(fallbackSource, posterRef.current) || fallbackSource;
    if (hintedFallback && video.src !== hintedFallback) {
      video.src = hintedFallback;
      video.load();
      if (autoPlayRef.current) {
        safePlayRef.current();
      }
    }
  }, [fallbackSource]);

  const triggerFallbackRef = useRef(triggerFallback);
  useEffect(() => {
    triggerFallbackRef.current = triggerFallback;
  }, [triggerFallback]);

  // Video error handler on the DOM element
  const handleVideoError = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      const video = internalVideoRef.current;
      if (video) {
        console.warn("⚠️ Native video error on source:", video.src, "- attempting fallback...");
        triggerFallbackRef.current();
      }
      callerOnErrorRef.current?.(e);
    },
    []
  );

  // HLS stream setup — runs ONLY when media targetSource/fallbackSource changes
  useEffect(() => {
    const video = internalVideoRef.current;
    if (!video) return;

    const identityChanged = prevMediaIdentityRef.current !== `${targetSource || ""}||${fallbackSource || ""}`;
    prevMediaIdentityRef.current = `${targetSource || ""}||${fallbackSource || ""}`;
    if (identityChanged && viewportGatedRef.current && !isInViewportRef.current) {
      setHasEnteredViewport(false);
    }

    mediaSessionRef.current += 1;
    fallbackTriedRef.current = false;
    clearUnlockListenersRef.current();

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const gatedOffscreen = viewportGatedRef.current && !isInViewportRef.current;

    if (targetSource) {
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        if (!gatedOffscreen) {
          video.src = targetSource;
          if (autoPlayRef.current) {
            safePlayRef.current();
          }
        }
      } else if (Hls.isSupported()) {
        const shouldStartImmediately =
          !gatedOffscreen && (preloadRef.current !== "none" || Boolean(autoPlayRef.current));
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: true,
          startFragPrefetch: true,
          maxBufferLength: 8,
          maxMaxBufferLength: 15,
          maxBufferHole: 0.5,
          backBufferLength: 0,
          capLevelToPlayerSize: true,
          autoStartLoad: shouldStartImmediately,
        });

        hlsRef.current = hls;
        hlsStartedLoadRef.current = shouldStartImmediately;
        hls.loadSource(targetSource);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (autoPlayRef.current) {
            safePlayRef.current();
          }
        });

        hls.on(Hls.Events.ERROR, (_event: unknown, data: { fatal?: boolean; type?: string }) => {
          if (data.fatal) {
            console.warn("⚠️ HLS playback fatal error encountered, falling back to MP4:", data.type);
            triggerFallbackRef.current();
          }
        });
      } else if (fallbackSource && !gatedOffscreen) {
        const directFallback = appendFirstFrameHint(fallbackSource, posterRef.current) || fallbackSource;
        video.src = directFallback;
        if (autoPlayRef.current) {
          safePlayRef.current();
        }
      }
    } else if ((fallbackSource || normalizedSrcRef.current) && !gatedOffscreen) {
      const baseDirectSrc = fallbackSource || normalizedSrcRef.current;
      const directSrc = appendFirstFrameHint(baseDirectSrc, posterRef.current) || baseDirectSrc;
      const currentSrc = video.currentSrc || video.src || "";
      const currentBase = currentSrc.split("#")[0];
      const expectedBase = (baseDirectSrc || "").split("#")[0];
      let resolvedSameHref = false;
      if (directSrc && typeof window !== "undefined") {
        try {
          resolvedSameHref = currentSrc === new URL(directSrc, window.location.href).href;
        } catch {
          resolvedSameHref = false;
        }
      }
      const isSameSrc =
        currentSrc === directSrc ||
        currentSrc === baseDirectSrc ||
        (directSrc && currentSrc.endsWith(directSrc)) ||
        (expectedBase && currentBase === expectedBase) ||
        resolvedSameHref;

      if (!isSameSrc) {
        video.src = directSrc;
      }
      if (autoPlayRef.current) {
        safePlayRef.current();
      }
    }

    return () => {
      mediaSessionRef.current += 1;
      clearUnlockListenersRef.current();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      hlsStartedLoadRef.current = false;
    };
  }, [targetSource, fallbackSource, src]);

  useEffect(() => {
    const video = internalVideoRef.current;
    if (!video) return;

    if (viewportGated) {
      if (!isInViewport) {
        mediaSessionRef.current += 1;
        video.preload = "none";
        if (!video.paused) {
          video.pause();
        }
        if (hlsRef.current && hlsStartedLoadRef.current) {
          hlsStartedLoadRef.current = false;
          if (typeof (hlsRef.current as unknown as { stopLoad?: () => void }).stopLoad === "function") {
            hlsRef.current.stopLoad();
          }
        }
        clearUnlockListeners();
        return;
      }
      const nextPreload: "" | "metadata" | "none" | "auto" =
        callerPreload === "auto" || callerPreload === "metadata" || callerPreload === ""
          ? callerPreload
          : autoPlay
          ? "auto"
          : "metadata";
      video.preload = nextPreload;
      if (targetSource && !hlsRef.current) {
        const isSameUrl = (current: string, expected: string) => {
          if (!current) return false;
          if (current === expected) return true;
          if (typeof window !== "undefined") {
            try {
              return current === new URL(expected, window.location.href).href;
            } catch {
              return false;
            }
          }
          return false;
        };
        if (video.canPlayType("application/vnd.apple.mpegurl")) {
          if (!isSameUrl(video.currentSrc || video.src || "", targetSource)) {
            video.src = targetSource;
          }
        } else if (fallbackSource) {
          const directFallback = appendFirstFrameHint(fallbackSource, posterRef.current) || fallbackSource;
          if (!isSameUrl(video.currentSrc || video.src || "", directFallback)) {
            video.src = directFallback;
          }
        }
      }
    }

    if (hlsRef.current && !hlsStartedLoadRef.current && (callerPreload !== "none" || effectiveAutoPlay)) {
      hlsStartedLoadRef.current = true;
      hlsRef.current.startLoad();
    }

    if (effectiveAutoPlay) {
      if (video.readyState >= 2 || (hlsStartedLoadRef.current && video.readyState >= 1) || (!targetSource && video.paused)) {
        safePlayRef.current();
      }
      if (video.readyState < 2 && typeof video.addEventListener === "function") {
        const handleReady = () => {
          video.removeEventListener("canplay", handleReady);
          video.removeEventListener("loadeddata", handleReady);
          if (autoPlayRef.current && video.paused) {
            safePlayRef.current();
          }
        };
        video.addEventListener("canplay", handleReady);
        video.addEventListener("loadeddata", handleReady);
        return () => {
          video.removeEventListener("canplay", handleReady);
          video.removeEventListener("loadeddata", handleReady);
        };
      }
    } else if (!video.paused) {
      video.pause();
    }
  }, [callerPreload, autoPlay, effectiveAutoPlay, targetSource, fallbackSource, viewportGated, isInViewport, clearUnlockListeners]);

  const handleLoadedMetadata = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      callerOnLoadedMetadataRef.current?.(e);
    },
    []
  );

  const hintedDirectSrc = appendFirstFrameHint(fallbackSource || normalizedSrc, poster);
  const resolvedDisablePiP = passThroughProps.disablePictureInPicture ?? !controls;
  const resolvedControlsList =
    passThroughProps.controlsList ??
    (controls ? undefined : "nodownload nofullscreen noremoteplayback noplaybackrate");

  return (
    <video
      {...passThroughProps}
      ref={internalVideoRef}
      src={targetSource || isGatedBeforeFirstEntry ? undefined : hintedDirectSrc}
      autoPlay={effectiveAutoPlay}
      loop={loop}
      muted={effectiveMuted}
      controls={controls}
      playsInline
      preload={callerPreload || "metadata"}
      className={className ? `${mediaStyles.hlsVideoBase} ${className}` : mediaStyles.hlsVideoBase}
      poster={poster}
      onError={handleVideoError}
      onLoadedMetadata={handleLoadedMetadata}
      disablePictureInPicture={resolvedDisablePiP}
      controlsList={resolvedControlsList}
      style={passThroughProps.style}
    />
  );
});

HlsVideoPlayer.displayName = "HlsVideoPlayer";

export default HlsVideoPlayer;
