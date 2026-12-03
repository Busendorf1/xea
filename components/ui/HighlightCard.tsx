import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./AdCard.module.css";
import { Ad } from "./AdCard";
import Avatar from "./Avatar";
import AdvertiserHoverCard, { AdvertiserProfileData } from "./AdvertiserHoverCard";
import VerifiedBadge from "./VerifiedBadge";
import { mediaAspectRatioCache, saveRatioToCache } from "./MediaCarousel";
import AiContentTag from "./AiContentTag";
import { markFeedHighlightSeen24h } from "@/lib/hooks/useFeedHighlights";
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
  style?: React.CSSProperties;
  formatTimestamp: (timestamp: string | null | undefined) => string;
  advertiserProfile?: AdvertiserProfileData | null;
  advertiserProfiles?: Record<string, AdvertiserProfileData>;
}

const HighlightCard: React.FC<HighlightCardProps> = ({
  ad,
  style,
  formatTimestamp: _formatTimestamp,
  advertiserProfile,
  advertiserProfiles,
}) => {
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
  const touchStartYRef = React.useRef<number | null>(null);
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const [isHighlightInView, setIsHighlightInView] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined"
  );
  const isVideoMedia = Boolean(ad.ad_media && /\.(mp4|webm|mov|m3u8)(\?|#|$)/i.test(ad.ad_media));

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
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.2 || entry.intersectionRect.height >= 120)
          ) {
            setIsHighlightInView(true);
            observer.disconnect();
            break;
          }
        }
      },
      { root: isScrollable ? candidateRoot : null, threshold: [0, 0.2, 0.5] }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ad.is_highlight, ad.id]);

  useEffect(() => {
    if (!ad.is_highlight || !ad.id || !isHighlightInView || typeof window === "undefined") return;
    markFeedHighlightSeen24h(ad as unknown as Record<string, any>);
    const recordedKey = `hl_impression_${ad.id}`;
    try {
      if (sessionStorage.getItem(recordedKey)) return;
    } catch {}
    if (inFlightHighlightImpressions.has(ad.id)) return;

    inFlightHighlightImpressions.add(ad.id);
    const payload = JSON.stringify({ highlightId: ad.id });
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
        if (res.ok) {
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
  }, [ad.is_highlight, ad.id, isHighlightInView]);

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
    if (!ad.ad_media) return;
    if (mediaAspectRatioCache.has(ad.ad_media)) {
      const cached = mediaAspectRatioCache.get(ad.ad_media)!;
      setAspectRatio((prev) => (prev === cached ? prev : cached));
      return;
    }

    const applyRatio = (w: number, h: number) => {
      if (w > 0 && h > 0) {
        const rawRatio = w / h;
        const clamped = Math.min(Math.max(rawRatio, 0.5625), 1.91);
        if (ad.ad_media) saveRatioToCache(ad.ad_media, clamped);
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
    probe.src = ad.ad_media;
    if (probe.complete) {
      applyRatio(probe.naturalWidth, probe.naturalHeight);
    } else {
      probe.onload = () => {
        applyRatio(probe.naturalWidth, probe.naturalHeight);
      };
    }
  }, [ad.ad_media]);

  return (
    <div ref={cardRef} key={`hl-${ad.id}`} className={styles.card} style={style}>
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
          <span className={`${styles.sponsorLabel} ${styles.highlightLabel}`}>
            {(ad as any).is_highest_bidder ? "Top Highlight" : "Highlight"}
          </span>
        </div>

        {ad.title && ad.title.trim() !== publisherName && (
          <h4 className={styles.highlightTitle}>{ad.title}</h4>
        )}

        {ad.ad_content && (
          <p className={styles.adText} style={{ overflowWrap: "anywhere" }}>
            {!isTextExpanded && ad.ad_content.length > 260 ? (
              <>
                {ad.ad_content.slice(0, 260).trimEnd()}…{" "}
                <button
                  type="button"
                  className={styles.inlineReadMoreBtn}
                  onClick={() => setIsTextExpanded(true)}
                >
                  See more
                </button>
              </>
            ) : (
              <>
                {ad.ad_content}{" "}
                {ad.ad_content.length > 260 && (
                  <button
                    type="button"
                    className={styles.inlineReadMoreBtn}
                    onClick={() => setIsTextExpanded(false)}
                  >
                    See less
                  </button>
                )}
              </>
            )}
          </p>
        )}

        {ad.ad_media && (
          <div
            className={styles.mediaBox}
            style={
              {
                "--single-media-ratio": aspectRatio,
                aspectRatio: `${aspectRatio}`,
                cursor: isVideoMedia ? "default" : "pointer",
              } as React.CSSProperties
            }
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
              <video
                src={ad.ad_media}
                autoPlay
                loop
                muted
                playsInline
                controls
                preload="metadata"
                className={styles.adImgElement}
              />
            ) : (
              <img
                ref={imgRef}
                src={ad.ad_media}
                alt="Highlight Cover"
                className={styles.adImgElement}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth && img.naturalHeight) {
                    const rawRatio = img.naturalWidth / img.naturalHeight;
                    const clamped = Math.min(Math.max(rawRatio, 0.5625), 1.91);
                    if (ad.ad_media) saveRatioToCache(ad.ad_media, clamped);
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
            className={styles.lightboxOverlay}
            role="dialog"
            aria-modal="true"
            aria-label="Highlight media viewer"
            onClick={() => setIsLightboxOpen(false)}
          >
            <div
              className={styles.lightboxDialog}
              onClick={(e) => e.stopPropagation()}
            >
              <div className={styles.lightboxTopBar}>
                <button
                  type="button"
                  className={styles.lightboxIconBtn}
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
                <span className={styles.lightboxSlidePill}>Highlight</span>
                <div style={{ width: 42 }} />
              </div>

              <div
                className={styles.lightboxStage}
                style={{
                  transform:
                    swipeOffsetY !== 0
                      ? `translate3d(0, ${swipeOffsetY}px, 0) scale(${Math.max(0.86, 1 - Math.abs(swipeOffsetY) / 900)})`
                      : undefined,
                  opacity: swipeOffsetY !== 0 ? Math.max(0.35, 1 - Math.abs(swipeOffsetY) / 380) : 1,
                  transition: swipeOffsetY === 0 ? "transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.24s ease" : "none",
                }}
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
                  src={ad.ad_media}
                  alt={ad.title || "Highlight Media"}
                  className={styles.lightboxImage}
                />
              </div>

              <div className={styles.lightboxBottomBar}>
                <div className={styles.lightboxBottomInner}>
                  {ad.ad_content && (
                    <p className={styles.lightboxCaption}>{ad.ad_content}</p>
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
