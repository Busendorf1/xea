import React, { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./AdCard.module.css";
import hlStyles from "./ad-card/HighlightCard.module.css";
import { Ad } from "./AdCard";
import Avatar from "./Avatar";
import AdvertiserHoverCard, { AdvertiserProfileData } from "./AdvertiserHoverCard";
import VerifiedBadge from "./VerifiedBadge";
import { mediaAspectRatioCache, saveRatioToCache } from "./MediaCarousel";
import HlsVideoPlayer from "./HlsVideoPlayer";
import AiContentTag from "./AiContentTag";
import { useInlineTranslation } from "./useInlineTranslation";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  buildTranslatableAdPayload,
  splitTranslatedAdPayload,
} from "@/lib/i18n/adTranslateClient";
import { markFeedHighlightSeen24h } from "@/lib/hooks/useFeedHighlights";
import { getHighlightImpressionKey } from "@/lib/utils/scopedClientStorage";
import { toVercelCdnUrl } from "@/lib/utils/cdnUrl";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  isEmailLikeString,
} from "../../lib/utils/profileDisplay";

const inFlightHighlightImpressions = new Set<string>();

interface HighlightCardProps {
  ad: Ad;
  userEmail?: string | null;
  style?: React.CSSProperties;
  formatTimestamp: (timestamp: string | null | undefined) => string;
  advertiserProfile?: AdvertiserProfileData | null;
  advertiserProfiles?: Record<string, AdvertiserProfileData>;
}

const HighlightCard: React.FC<HighlightCardProps> = ({
  ad,
  userEmail,
  style,
  formatTimestamp: _formatTimestamp,
  advertiserProfile,
  advertiserProfiles,
}) => {
  const { t } = useI18n();
  const pubKey = typeof ad.publisher_key === "string" ? ad.publisher_key.trim() : "";
  const normalizedEmail = typeof ad.user_email === "string" ? ad.user_email.toLowerCase().trim() : "";
  const resolvedProfile =
    advertiserProfile ||
    (pubKey ? advertiserProfiles?.[pubKey] : null) ||
    (normalizedEmail ? advertiserProfiles?.[normalizedEmail] : null) ||
    null;
  const effectiveCustomLogo =
    ad.custom_sponsor_logo ||
    ad.custom_logo_url ||
    (ad as any).author_logo ||
    (ad as any).author_avatar ||
    null;
  const effectiveCustomName = ad.custom_sponsor_name || ad.custom_brand_name || null;
  const publisherLogo = resolveUserLogoUrl(effectiveCustomLogo, resolvedProfile);
  const publisherName = resolvePublisherDisplayName({
    customName: effectiveCustomName,
    profile: resolvedProfile,
    fallbackName: (ad as any).author_name || ad.title || "Highlight",
  });
  const rawHandle =
    resolvePublisherHandle(ad.custom_sponsor_handle, resolvedProfile) ||
    resolvePublisherHandle((ad as any).author_handle || (ad as any).author_username, null);
  const cleanHandle = rawHandle.replace(/^@+/, "").trim();
  const displayHandle =
    cleanHandle &&
    !isEmailLikeString(cleanHandle) &&
    cleanHandle.toLowerCase() !== publisherName.replace(/^@+/, "").trim().toLowerCase()
      ? `@${cleanHandle}`
      : "";
  const isMonetized =
    Boolean((ad as any).author_verified || (ad as any).author_monetized) ||
    isProfileMonetizedBadgeEligible(
      resolvedProfile
        ? { ...resolvedProfile, email: resolvedProfile.email || ad.user_email }
        : ad.user_email
          ? { email: ad.user_email }
          : null
    );
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);
  const [isTextExpanded, setIsTextExpanded] = useState(false);
  const [swipeOffsetY, setSwipeOffsetY] = useState(0);
  const showHighlightTitle = Boolean(ad.title && ad.title.trim() !== publisherName);
  const highlightTranslatePayload = React.useMemo(
    () =>
      buildTranslatableAdPayload({
        adType: ad.ad_type,
        title: showHighlightTitle ? ad.title : "",
        adContent: ad.ad_content,
        isPlainPost: true,
      }),
    [ad.ad_type, ad.title, ad.ad_content, showHighlightTitle]
  );
  const hlTranslation = useInlineTranslation({
    sourceText: highlightTranslatePayload?.combinedText || "",
    scope: "highlight_content",
  });
  const translatedHighlightParts = React.useMemo(() => {
    if (!hlTranslation.activeTranslation || !highlightTranslatePayload) return null;
    return splitTranslatedAdPayload(
      hlTranslation.activeTranslation.text,
      highlightTranslatePayload
    );
  }, [hlTranslation.activeTranslation, highlightTranslatePayload]);
  const displayHighlightTitle = translatedHighlightParts
    ? translatedHighlightParts.title
    : showHighlightTitle
    ? ad.title
    : undefined;
  const displayHighlightBody = translatedHighlightParts
    ? translatedHighlightParts.body
    : ad.ad_content || "";
  const highlightTextDir = hlTranslation.activeTranslation?.dir || "auto";
  const touchStartYRef = React.useRef<number | null>(null);
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const mediaBoxRef = React.useRef<HTMLDivElement | null>(null);
  const lightboxStageRef = React.useRef<HTMLDivElement | null>(null);
  const seenExposureKeyRef = React.useRef<string | null>(null);
  const [isHighlightInView, setIsHighlightInView] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined"
  );
  const normalizedMediaUrl = ad.ad_media ? toVercelCdnUrl(ad.ad_media) : "";
  const isVideoMedia = Boolean(
    normalizedMediaUrl && /\.(mp4|webm|mov|m3u8)(\?|#|$)/i.test(normalizedMediaUrl)
  );

  useEffect(() => {
    if (!ad.is_highlight || !ad.id) return;
    if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
      setIsHighlightInView(true);
      return;
    }
    const el = cardRef.current;
    if (!el) return;

    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
        window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
        candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    let isCurrentlyEligible = false;
    let hasRecordedView = false;

    const clearDwellTimer = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };

    const startDwellTimerIfReady = () => {
      if (hasRecordedView || !isCurrentlyEligible) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        clearDwellTimer();
        return;
      }
      if (dwellTimer !== null) return;
      dwellTimer = setTimeout(() => {
        dwellTimer = null;
        if (
          hasRecordedView ||
          !isCurrentlyEligible ||
          (typeof document !== "undefined" && document.visibilityState !== "visible")
        ) {
          return;
        }
        hasRecordedView = true;
        setIsHighlightInView(true);
        observer.disconnect();
      }, 1000);
    };

    // IAB/MRC standard viewability: >=50% visible for >=1000ms continuous dwell while tab is visible.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
            isCurrentlyEligible = true;
            startDwellTimerIfReady();
          } else {
            isCurrentlyEligible = false;
            clearDwellTimer();
          }
        }
      },
      { root: isScrollable ? candidateRoot : null, threshold: [0, 0.5, 1] }
    );

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        startDwellTimerIfReady();
      } else {
        clearDwellTimer();
      }
    };

    observer.observe(el);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearDwellTimer();
      observer.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [ad.is_highlight, ad.id]);

  useEffect(() => {
    if (!ad.is_highlight || !ad.id || !isHighlightInView || typeof window === "undefined") return;
    const exposureGuardKey = `${String(userEmail || "").toLowerCase().trim()}:${String(ad.id)}`;
    if (seenExposureKeyRef.current !== exposureGuardKey) {
      seenExposureKeyRef.current = exposureGuardKey;
      markFeedHighlightSeen24h(ad as unknown as Record<string, any>, Date.now(), userEmail);
    }
    const recordedKey = getHighlightImpressionKey(ad.id, userEmail);
    try {
      sessionStorage.removeItem(`hl_impression_${ad.id}`);
      if (sessionStorage.getItem(recordedKey)) return;
    } catch {}
    if (inFlightHighlightImpressions.has(ad.id)) return;

    const impToken =
      typeof (ad as any).impression_token === "string" && (ad as any).impression_token.trim()
        ? (ad as any).impression_token.trim()
        : typeof (ad as any).impressionToken === "string" && (ad as any).impressionToken.trim()
        ? (ad as any).impressionToken.trim()
        : undefined;
    if (!impToken) return;
    inFlightHighlightImpressions.add(ad.id);
    const payload = JSON.stringify({
      highlightId: ad.id,
      impression_token: impToken,
    });
    const sendImpression = () =>
      fetch("/api/highlights/impression", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
        credentials: "same-origin",
      });

    let cancelled = false;
    void (async () => {
      try {
        let res = await sendImpression();
        if (!res.ok && (res.status >= 500 || res.status === 408)) {
          await new Promise((r) => setTimeout(r, 400));
          if (!cancelled) {
            res = await sendImpression();
          }
        }
        if (res.ok || res.status === 429) {
          try {
            sessionStorage.setItem(recordedKey, "1");
          } catch {}
        }
      } catch (err) {
        if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
          try {
            const sent = navigator.sendBeacon(
              "/api/highlights/impression",
              new Blob([payload], { type: "application/json" })
            );
            if (sent) {
              try {
                sessionStorage.setItem(recordedKey, "1");
              } catch {}
              return;
            }
          } catch {}
        }
        console.error("Failed to record highlight impression:", err);
      } finally {
        inFlightHighlightImpressions.delete(ad.id);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ad.is_highlight, ad.id, isHighlightInView, userEmail, (ad as any).impression_token, (ad as any).impressionToken]);

  useEffect(() => {
    if (!isLightboxOpen || typeof window === "undefined") return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsLightboxOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isLightboxOpen]);

  const [aspectRatio, setAspectRatio] = React.useState<number>(1.0);
  const imgRef = React.useRef<HTMLImageElement | null>(null);

  React.useEffect(() => {
    if (!normalizedMediaUrl) return;
    if (mediaAspectRatioCache.has(normalizedMediaUrl)) {
      const cached = mediaAspectRatioCache.get(normalizedMediaUrl)!;
      setAspectRatio((prev) => (prev === cached ? prev : cached));
      return;
    }
    if (isVideoMedia) return;

    const applyRatio = (w: number, h: number) => {
      if (w > 0 && h > 0) {
        const rawRatio = w / h;
        const clamped = Math.min(Math.max(rawRatio, 0.5625), 1.91);
        saveRatioToCache(normalizedMediaUrl, clamped);
        setAspectRatio((prev) => (prev === clamped ? prev : clamped));
        return true;
      }
      return false;
    };

    if (imgRef.current && imgRef.current.complete) {
      if (applyRatio(imgRef.current.naturalWidth, imgRef.current.naturalHeight)) {
        return;
      }
    }

    const probe = new Image();
    probe.src = normalizedMediaUrl;
    if (probe.complete) {
      applyRatio(probe.naturalWidth, probe.naturalHeight);
    } else {
      probe.onload = () => {
        applyRatio(probe.naturalWidth, probe.naturalHeight);
      };
    }
  }, [normalizedMediaUrl, isVideoMedia]);

  useLayoutEffect(() => {
    const box = mediaBoxRef.current;
    if (!box) return;
    box.style.setProperty("--single-media-ratio", String(aspectRatio));
  }, [aspectRatio, ad.ad_media]);

  useLayoutEffect(() => {
    const stage = lightboxStageRef.current;
    if (!stage) return;
    if (swipeOffsetY !== 0) {
      const scale = Math.max(0.86, 1 - Math.abs(swipeOffsetY) / 900);
      stage.style.transform = `translate3d(0, ${swipeOffsetY}px, 0) scale(${scale})`;
      stage.style.opacity = String(Math.max(0.35, 1 - Math.abs(swipeOffsetY) / 380));
    } else {
      stage.style.transform = "";
      stage.style.opacity = "";
    }
  }, [swipeOffsetY, isLightboxOpen]);

  return (
    <div
      ref={cardRef}
      key={`hl-${ad.id}`}
      className={`${styles.card} ${hlStyles.highlightCardRoot}`}
      style={style}
    >
      {/* Left Column: Publisher Logo / Avatar */}
      <div className={styles.avatarCol}>
        <AdvertiserHoverCard
          profile={resolvedProfile}
          customName={effectiveCustomName || undefined}
          customHandle={ad.custom_sponsor_handle || (ad as any).author_handle || undefined}
          customLogo={effectiveCustomLogo || undefined}
          userEmail={ad.user_email}
        >
          <div className={styles.avatar}>
            <Avatar
              src={publisherLogo}
              name={publisherName}
              email={ad.user_email}
              size={40}
              alt={publisherName}
              gender={resolvedProfile?.gender || null}
            />
          </div>
        </AdvertiserHoverCard>
      </div>

      {/* Right Column: Content */}
      <div className={styles.contentCol}>
        <div className={styles.tweetHeader}>
          <div className={styles.headerLeft}>
            <AdvertiserHoverCard
              profile={resolvedProfile}
              customName={effectiveCustomName || undefined}
              customHandle={ad.custom_sponsor_handle || (ad as any).author_handle || undefined}
              customLogo={effectiveCustomLogo || undefined}
              userEmail={ad.user_email}
            >
              <div className={styles.sponsorNameWrapper}>
                <span className={styles.sponsorName} title={publisherName}>
                  {publisherName}
                </span>
                {isMonetized && <VerifiedBadge size={14} title="Verified Account" />}
                {displayHandle && <span className={styles.sponsorHandle}>{displayHandle}</span>}
              </div>
            </AdvertiserHoverCard>
            {(ad.is_ai_content || (ad as any).is_ai || (ad as any).isAiContent) && (
              <AiContentTag />
            )}
          </div>
        </div>

        {displayHighlightTitle && (
          <h4 className={hlStyles.highlightTitle} dir={highlightTextDir}>
            {displayHighlightTitle}
          </h4>
        )}

        {displayHighlightBody && (
          <p
            className={`${styles.adText} ${hlStyles.highlightAdText}`}
            dir={highlightTextDir}
          >
            {!isTextExpanded && displayHighlightBody.length > 260 ? (
              <>
                {displayHighlightBody.slice(0, 260).trimEnd()}…{" "}
                <button
                  type="button"
                  className={styles.inlineReadMoreBtn}
                  onClick={() => setIsTextExpanded(true)}
                >
                  {t("common.seeMore", "See more")}
                </button>
              </>
            ) : (
              <>
                {displayHighlightBody}{" "}
                {displayHighlightBody.length > 260 && (
                  <button
                    type="button"
                    className={styles.inlineReadMoreBtn}
                    onClick={() => setIsTextExpanded(false)}
                  >
                    {t("common.seeLess", "See less")}
                  </button>
                )}
              </>
            )}
          </p>
        )}

        {highlightTranslatePayload && (
          <div className={hlStyles.highlightTranslateRow}>
            <button
              type="button"
              disabled={hlTranslation.isTranslating}
              className={hlStyles.highlightTranslateBtn}
              onClick={(e) => {
                e.stopPropagation();
                void hlTranslation.toggleTranslate();
              }}
            >
              {hlTranslation.buttonLabel}
            </button>
            {hlTranslation.activeTranslation && (
              <span className={hlStyles.highlightTranslateMeta}>
                Translated to {hlTranslation.activeTranslation.languageName}
                {hlTranslation.activeTranslation.isBeta ? " (Beta)" : ""}
              </span>
            )}
            {hlTranslation.notice && (
              <span className={hlStyles.highlightTranslateNotice}>{hlTranslation.notice}</span>
            )}
          </div>
        )}

        {ad.ad_media && (
          <div
            ref={mediaBoxRef}
            className={`${hlStyles.mediaBox} ${
              isVideoMedia ? hlStyles.mediaBoxStatic : hlStyles.mediaBoxClickable
            }`}
            role={isVideoMedia ? undefined : "button"}
            tabIndex={isVideoMedia ? undefined : 0}
            aria-label={isVideoMedia ? undefined : "Open highlight media viewer"}
            onClick={(e) => {
              if (isVideoMedia) return;
              e.stopPropagation();
              setIsLightboxOpen(true);
            }}
            onKeyDown={(e) => {
              if (isVideoMedia) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                setIsLightboxOpen(true);
              }
            }}
          >
            {isVideoMedia ? (
              <HlsVideoPlayer
                src={normalizedMediaUrl}
                autoPlay
                loop
                muted
                playsInline
                controls
                viewportGated
                preload="none"
                aria-label={ad.title || "Highlight video"}
                className={`${hlStyles.adImgElement} ${hlStyles.adVideoElement}`}
                onLoadedMetadata={(e) => {
                  const vid = e.currentTarget;
                  if (vid.videoWidth && vid.videoHeight) {
                    const rawRatio = vid.videoWidth / vid.videoHeight;
                    const clamped = Math.min(Math.max(rawRatio, 0.5625), 1.91);
                    if (normalizedMediaUrl) saveRatioToCache(normalizedMediaUrl, clamped);
                    setAspectRatio(clamped);
                  }
                }}
              />
            ) : (
              <img
                ref={imgRef}
                src={normalizedMediaUrl}
                alt="Highlight Cover"
                className={hlStyles.adImgElement}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth && img.naturalHeight) {
                    const rawRatio = img.naturalWidth / img.naturalHeight;
                    const clamped = Math.min(Math.max(rawRatio, 0.5625), 1.91);
                    if (normalizedMediaUrl) saveRatioToCache(normalizedMediaUrl, clamped);
                    setAspectRatio(clamped);
                  }
                }}
              />
            )}
          </div>
        )}
      </div>

      {isLightboxOpen &&
        !isVideoMedia &&
        ad.ad_media &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className={hlStyles.lightboxOverlay}
            translate="no"
            role="dialog"
            aria-modal="true"
            aria-label="Highlight media viewer"
            onClick={() => setIsLightboxOpen(false)}
          >
            <div
              className={hlStyles.lightboxDialog}
              onClick={(e) => e.stopPropagation()}
            >
              <div className={`${hlStyles.lightboxTopBar} notranslate`} translate="no" lang="en" dir="ltr">
                <button
                  type="button"
                  className={hlStyles.lightboxIconBtn}
                  onClick={() => setIsLightboxOpen(false)}
                  aria-label="Back to feed"
                  title="Close"
                >
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="19" y1="12" x2="5" y2="12" />
                    <polyline points="12 19 5 12 12 5" />
                  </svg>
                </button>
                <div className={hlStyles.lightboxHeaderSpacer} />
              </div>

              <div
                ref={lightboxStageRef}
                className={`${hlStyles.lightboxStage} ${
                  swipeOffsetY === 0 ? hlStyles.lightboxStageResting : ""
                }`}
                onClick={(e) => {
                  if (e.target === e.currentTarget) {
                    setSwipeOffsetY(0);
                    setIsLightboxOpen(false);
                  }
                }}
                onTouchStart={(e) => {
                  if (e.touches.length === 1) {
                    touchStartYRef.current = e.touches[0].clientY;
                  }
                }}
                onTouchMove={(e) => {
                  if (touchStartYRef.current !== null && e.touches.length === 1) {
                    const dy = e.touches[0].clientY - touchStartYRef.current;
                    if (Math.abs(dy) > 10) setSwipeOffsetY(dy);
                  }
                }}
                onTouchEnd={(e) => {
                  if (touchStartYRef.current !== null && e.changedTouches.length > 0) {
                    const dy = e.changedTouches[0].clientY - touchStartYRef.current;
                    touchStartYRef.current = null;
                    if (Math.abs(dy) > 65) {
                      setSwipeOffsetY(0);
                      setIsLightboxOpen(false);
                      return;
                    }
                    setSwipeOffsetY(0);
                  }
                }}
              >
                <img
                  src={normalizedMediaUrl}
                  alt={ad.title || "Highlight Media"}
                  className={hlStyles.lightboxImage}
                />
              </div>

              <div className={hlStyles.lightboxBottomBar}>
                <div className={hlStyles.lightboxBottomInner}>
                  {displayHighlightBody && (
                    <p
                      className={hlStyles.lightboxCaption}
                      translate="yes"
                      dir={highlightTextDir}
                    >
                      {displayHighlightBody}
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

export default React.memo(HighlightCard);
