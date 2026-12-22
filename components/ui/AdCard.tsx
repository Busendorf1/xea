import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Lock } from "lucide-react";
import styles from "./AdCard.module.css";
import HighlightCard from "./HighlightCard";
import MediaCarousel, { isVideoUrl } from "./MediaCarousel";
import { AdMediaLightboxModal, AdTextReaderModal } from "./AdCardModals";
import { AdCardActionBar } from "./AdCardActionBar";
import type { Ad as SharedTypesAd } from "@/types/ads";
import {
  getHref,
  formatTimestamp,
  type BaseAd,
  type VideoAd,
  type CarouselAd,
  type TextAd,
  type AdUnion,
  type Ad as AdCardBaseAd,
} from "./adCardUtils";
import { getAdActionIcon as getIcon, attachAdCardSlots } from "./adCardSlots";
import { useAdCardPoll } from "./ad-card/useAdCardPoll";
import { AdCardPollSection } from "./ad-card/AdCardPollSection";
import {
  useAdCardDerivedMeta,
  useAdCardViewportObservers,
} from "./ad-card/useAdCardDerivedMeta";
import {
  AdCardAvatarCol,
  AdCardCopySection,
  AdCardHeaderRow,
} from "./ad-card/AdCardHeaderAndBody";
import {
  useAdCardModalsAndCopy,
  type AdCardProps,
} from "./ad-card/useAdCardModalsState";
import { ATTEND_TIMER_SECONDS } from "./ad-card/useInteractionChallenges";
import {
  releaseAdFocus,
  tryAcquireAdFocus,
  useActiveFocusAdId,
} from "./ad-card/useFeedFocusLock";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";

export type Ad = AdCardBaseAd &
  Pick<
    SharedTypesAd,
    | "poll_question"
    | "poll_options"
    | "poll_vote_counts"
    | "poll_total_votes"
    | "user_poll_vote"
    | "clicks_poll"
    | "post_style"
    | "custom_brand_name"
    | "custom_logo_url"
    | "is_admin_post"
    | "allow_bookmark"
  >;

export type { BaseAd, VideoAd, CarouselAd, TextAd, AdUnion };

let fullscreenPlayerChunkPreloaded = false;
function preloadFullscreenVideoPlayer() {
  if (fullscreenPlayerChunkPreloaded || typeof window === "undefined") return;
  fullscreenPlayerChunkPreloaded = true;
  void import("@/components/MyAds/FullscreenVideoPlayer").catch(() => {
    fullscreenPlayerChunkPreloaded = false;
  });
}

function AdCard({
  ad,
  userEmail,
  advertiserProfiles,
  viewerProfile,
  seenAds,
  earnedAds = [],
  processingAds,
  onAdEarn,
  onAdMutual,
  onMarkSeen,
  onShare,
  onDismiss: _onDismiss,
  isBookmarkView = false,
  style,
}: AdCardProps) {
  const [isMuted, setIsMuted] = useState(false);
  const [isCardVisible, setIsCardVisible] = useState(false);
  const [isPlatformViewable, setIsPlatformViewable] = useState(false);
  const [isPreloadWarm, setIsPreloadWarm] = useState(false);
  const ctaProgressCreditedRef = useRef(false);
  const clickedChannelsSessionRef = useRef<Set<string>>(new Set());
  const autoSeenDispatchedRef = useRef(false);
  const wasViewableForAutoSeenRef = useRef(false);
  const wasVisibleWhileRevealedRef = useRef(false);
  const [isFocusUnlocked, setIsFocusUnlocked] = useState(false);
  const activeFocusAdId = useActiveFocusAdId();
  const [interactionSecondsLeft, setInteractionSecondsLeft] = useState(ATTEND_TIMER_SECONDS);
  const [interactionStage, setInteractionStage] = useState<"countdown" | "challenge" | "unlocked">("countdown");
  const [activeAction, setActiveAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const [successAction, setSuccessAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const activeActionRef = useRef<"seen" | "earn" | "mutual" | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ctaProgressCreditedRef.current = false;
    clickedChannelsSessionRef.current.clear();
    autoSeenDispatchedRef.current = false;
    wasViewableForAutoSeenRef.current = false;
    wasVisibleWhileRevealedRef.current = false;
    setIsPlatformViewable(false);
    setIsFocusUnlocked(false);
    setInteractionSecondsLeft(ATTEND_TIMER_SECONDS);
    setInteractionStage("countdown");
    setIsMuted(false);
    return () => {
      releaseAdFocus(ad.id);
    };
  }, [ad.id]);

  const {
    mediaUrls, formattedAdContent, adWordCount, isLongTextAd, canOpenTextReader,
    showThreeDotMenu, setShowThreeDotMenu, lightboxIndex, setLightboxIndex,
    isLightboxClosing, closeLightbox, openLightbox, showLightboxMenu, setShowLightboxMenu,
    isTextReaderOpen, setIsTextReaderOpen, isTextReaderClosing, closeTextReader, openTextReader,
    showReaderMenu, setShowReaderMenu, lightboxSwipeOffsetY, setLightboxSwipeOffsetY,
    lightboxInitialVideoTime, setLightboxInitialVideoTime, isDismissing, handleDismiss,
  } = useAdCardModalsAndCopy({
    ad, onDismissProp: _onDismiss, onPreloadPlayer: preloadFullscreenVideoPlayer,
  });

  const hasVideoMedia = useMemo(() => {
    if (ad.hls_url) return true;
    if (!ad.ad_media) return false;
    return ad.ad_media.split(",").some((u) => isVideoUrl(u.trim()));
  }, [ad.ad_media, ad.hls_url]);

  useEffect(() => {
    if ((isPreloadWarm || isCardVisible) && hasVideoMedia) {
      preloadFullscreenVideoPlayer();
    }
  }, [isPreloadWarm, isCardVisible, hasVideoMedia]);

  const handleSetLightboxIndex = useCallback(
    (updater: React.SetStateAction<number | null>) => {
      setLightboxInitialVideoTime(0);
      setLightboxIndex(updater);
    },
    [setLightboxIndex, setLightboxInitialVideoTime]
  );

  useEffect(() => {
    if (lightboxIndex === null && !isTextReaderOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxIndex !== null) closeLightbox();
        if (isTextReaderOpen) closeTextReader();
      } else if (lightboxIndex !== null && e.key === "ArrowLeft" && mediaUrls.length > 1) {
        handleSetLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
      } else if (lightboxIndex !== null && e.key === "ArrowRight" && mediaUrls.length > 1) {
        handleSetLightboxIndex((prev) =>
          prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null
        );
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightboxIndex, isTextReaderOpen, mediaUrls.length, closeLightbox, closeTextReader, handleSetLightboxIndex]);

  const showToast = useCallback((msg: string) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: msg } }));
    }
  }, []);

  const isAudioLockedRef = useRef(false);

  const handleToggleMute = useCallback(() => {
    if (isAudioLockedRef.current) {
      setIsMuted(false);
      showToast("Audio stays on during the countdown timer.");
      return;
    }
    setIsMuted((prev) => {
      const next = !prev;
      if (!next && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:feed-video-unmute", { detail: { adId: ad.id } }));
      }
      return next;
    });
  }, [ad.id, showToast]);

  const handleAction = useCallback(
    async (type: "seen" | "earn" | "mutual", fn: () => Promise<boolean>) => {
      if (activeActionRef.current) return;
      activeActionRef.current = type;
      if (type === "seen") {
        autoSeenDispatchedRef.current = true;
      }
      setActiveAction(type);
      try {
        const success = await fn();
        if (success) {
          setSuccessAction(type);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        } else if (type === "seen") {
          autoSeenDispatchedRef.current = false;
        }
      } catch (err) {
        if (type === "seen") {
          autoSeenDispatchedRef.current = false;
        }
        console.error("Action error:", err);
      } finally {
        activeActionRef.current = null;
        setActiveAction(null);
        setSuccessAction(null);
      }
    },
    []
  );

  const normalizedPostStyle = useMemo(
    () => String(ad.post_style || "standard").toLowerCase().trim(),
    [ad.post_style]
  );
  const isPlainPost = normalizedPostStyle === "plain";
  const isBrandedAdminPost = useMemo(
    () =>
      normalizedPostStyle === "branded" ||
      Boolean(ad.is_admin_post && (ad.custom_brand_name || ad.custom_logo_url)),
    [normalizedPostStyle, ad.is_admin_post, ad.custom_brand_name, ad.custom_logo_url]
  );

  const isOwner = useMemo(() => {
    if (ad.is_own_ad === true) return true;
    return Boolean(userEmail && ad.user_email && ad.user_email.toLowerCase() === userEmail.toLowerCase());
  }, [ad.is_own_ad, userEmail, ad.user_email]);

  const isPlatformPost = useMemo(() => {
    const emailLower = (ad.user_email || "").toLowerCase().trim();
    const isPlatformAdmin =
      ad.is_platform_post === true ||
      emailLower === "admin@paayh.com" ||
      emailLower === "system@paayh.com" ||
      ad.ad_type === "admin_broadcast";
    return Boolean(
      isPlatformAdmin ||
      ad.is_admin_post ||
      isPlainPost ||
      isBrandedAdminPost ||
      !ad.cost_per_impression ||
      Number(ad.cost_per_impression) <= 0 ||
      !ad.impressions ||
      Number(ad.impressions) <= 0
    );
  }, [
    ad.is_platform_post,
    ad.user_email,
    ad.ad_type,
    ad.is_admin_post,
    isPlainPost,
    isBrandedAdminPost,
    ad.cost_per_impression,
    ad.impressions,
  ]);

  const isAdSeen = useMemo(
    () =>
      seenAds.includes(ad.id) ||
      earnedAds.includes(ad.id) ||
      Boolean((ad as any).is_seen || (ad as any).is_earned),
    [seenAds, earnedAds, ad]
  );

  const {
    advertiserProfile,
    effectiveCustomLogo,
    effectiveCustomBrandName,
    brandName,
    guardedAd,
    targetLink,
    brandHandle,
    actionButtons,
    isMutualTarget,
    isAlreadyMutual,
    isSuspended,
  } = useAdCardDerivedMeta({
    ad,
    userEmail,
    advertiserProfiles,
    viewerProfile,
    isPlainPost,
    isBrandedAdminPost,
    isPlatformPost,
    isLongTextAd,
  });

  const isMonetizedViewer = useMemo(() => {
    if (!viewerProfile) return false;
    return computeEffectiveMonetizationStatus({
      email: (viewerProfile as any).email ?? userEmail,
      monetized: (viewerProfile as any).monetization_disabled ? "no" : (viewerProfile as any).monetized,
      monetization_clicks: (viewerProfile as any).monetization_clicks,
      has_cancelled_monetization: (viewerProfile as any).has_cancelled_monetization,
      is_career: (viewerProfile as any).is_career,
      is_affiliate: (viewerProfile as any).is_affiliate,
      affiliate_role: (viewerProfile as any).affiliate_role,
    }).isMonetized;
  }, [viewerProfile, userEmail]);

  const isMutualAd = Boolean(isMutualTarget || isAlreadyMutual);

  const isCooldownActive = useMemo(() => {
    if (viewerProfile?.cooldown_until) {
      return new Date(viewerProfile.cooldown_until).getTime() > Date.now();
    }
    return isSuspended;
  }, [viewerProfile?.cooldown_until, isSuspended]);

  const hasEarnButton = Boolean(
    !isPlatformPost && !isOwner && !isBookmarkView && isMonetizedViewer && !isMutualAd
  );
  // All ads without an Earn+ button (mutual ads, platform posts, non-monetized viewers)
  // automatically record Seen when viewed — whether the viewer clicks Seen or not.
  const shouldAutoRecordSeen = Boolean(!isBookmarkView && !isOwner && !hasEarnButton);
  const effectiveInteractionStage: "countdown" | "challenge" | "unlocked" =
    isMutualAd || !isMonetizedViewer ? "unlocked" : interactionStage;

  const requiresFocusReveal = Boolean(
    hasEarnButton &&
      !isAdSeen &&
      !isPlainPost &&
      !ad.is_highlight &&
      !isCooldownActive &&
      effectiveInteractionStage === "countdown"
  );
  const isFocusRevealed = !requiresFocusReveal || isFocusUnlocked;
  const isOtherAdFocused = Boolean(activeFocusAdId && activeFocusAdId !== ad.id);
  const isAudioLocked = Boolean(
    hasEarnButton &&
      isFocusRevealed &&
      effectiveInteractionStage === "countdown" &&
      interactionSecondsLeft > 0 &&
      !isAdSeen &&
      !isCooldownActive
  );
  isAudioLockedRef.current = isAudioLocked;

  // Release focus lock cleanly when countdown finishes, ad completes, or user leaves the card.
  useEffect(() => {
    if (!isFocusUnlocked) return;
    if (
      isAdSeen ||
      successAction !== null ||
      effectiveInteractionStage !== "countdown" ||
      isCooldownActive
    ) {
      releaseAdFocus(ad.id);
    }
  }, [ad.id, isFocusUnlocked, isAdSeen, successAction, effectiveInteractionStage, isCooldownActive]);

  useEffect(() => {
    if (!isFocusUnlocked || effectiveInteractionStage !== "countdown" || isAdSeen) {
      wasVisibleWhileRevealedRef.current = false;
      return;
    }
    if (isCardVisible || lightboxIndex !== null || isTextReaderOpen) {
      wasVisibleWhileRevealedRef.current = true;
      return;
    }
    if (wasVisibleWhileRevealedRef.current && !isCardVisible && lightboxIndex === null && !isTextReaderOpen) {
      wasVisibleWhileRevealedRef.current = false;
      setIsFocusUnlocked(false);
      setInteractionSecondsLeft(ATTEND_TIMER_SECONDS);
      releaseAdFocus(ad.id);
    }
  }, [ad.id, isFocusUnlocked, effectiveInteractionStage, isAdSeen, isCardVisible, lightboxIndex, isTextReaderOpen]);

  const handleRevealAd = useCallback(
    (e: React.MouseEvent | React.KeyboardEvent) => {
      e.stopPropagation();
      if (!tryAcquireAdFocus(ad.id)) {
        showToast("Finish the active ad timer before opening another ad.");
        return;
      }
      wasVisibleWhileRevealedRef.current = true;
      setIsMuted(false);
      setIsFocusUnlocked(true);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:feed-video-unmute", { detail: { adId: ad.id } }));
      }
      // Attempt unmuted playback synchronously inside the tap user gesture so browser autoplay permits audio.
      const videos = cardRef.current?.querySelectorAll("video");
      if (videos && videos.length > 0) {
        videos.forEach((video) => {
          try {
            video.muted = false;
            video.defaultMuted = false;
            video.volume = 1;
            const playRes = video.play();
            if (playRes && typeof playRes.catch === "function") {
              playRes.catch(() => {});
            }
          } catch {}
        });
      }
    },
    [ad.id, showToast]
  );

  useAdCardViewportObservers({
    cardRef,
    adId: ad.id,
    isPlatformPost,
    shouldObserveAutoSeen: shouldAutoRecordSeen,
    isAdSeen,
    isAudioLocked,
    setIsPreloadWarm,
    setIsCardVisible,
    setIsPlatformViewable,
    setIsMuted,
  });

  const triggerAutoSeenOnce = useCallback(() => {
    if (autoSeenDispatchedRef.current) return;
    autoSeenDispatchedRef.current = true;
    onMarkSeen(ad)
      .then((ok) => {
        if (ok === false) autoSeenDispatchedRef.current = false;
      })
      .catch((err) => {
        autoSeenDispatchedRef.current = false;
        console.error("Auto seen tracking error:", err);
      });
  }, [ad, onMarkSeen]);

  const isCardViewableNow = isCardVisible || isPlatformViewable;

  useEffect(() => {
    if (!shouldAutoRecordSeen || isAdSeen || activeAction === "seen" || successAction === "seen") return;
    if (isCardViewableNow) {
      wasViewableForAutoSeenRef.current = true;
      if (autoSeenDispatchedRef.current) return;
      const timer = setTimeout(() => {
        triggerAutoSeenOnce();
      }, 1500);
      return () => clearTimeout(timer);
    }
    if (wasViewableForAutoSeenRef.current && !autoSeenDispatchedRef.current) {
      triggerAutoSeenOnce();
    }
  }, [shouldAutoRecordSeen, isCardViewableNow, isAdSeen, activeAction, successAction, triggerAutoSeenOnce]);

  const shouldAutoRecordSeenRef = useRef(shouldAutoRecordSeen);
  shouldAutoRecordSeenRef.current = shouldAutoRecordSeen;
  const isAdSeenRef = useRef(isAdSeen);
  isAdSeenRef.current = isAdSeen;
  const triggerAutoSeenOnceRef = useRef(triggerAutoSeenOnce);
  triggerAutoSeenOnceRef.current = triggerAutoSeenOnce;

  useEffect(() => {
    return () => {
      if (
        shouldAutoRecordSeenRef.current &&
        wasViewableForAutoSeenRef.current &&
        !isAdSeenRef.current &&
        !autoSeenDispatchedRef.current
      ) {
        triggerAutoSeenOnceRef.current();
      }
    };
  }, [ad.id]);

  const {
    pollOptions,
    localPollCounts,
    localPollTotal,
    localUserVote,
    isVotingPoll,
    hasVotedPoll,
    handlePollVote,
  } = useAdCardPoll({
    ad,
    userEmail,
    isBookmarkView,
    isOwner,
    isAdSeen,
    isPlatformPost,
    ctaProgressCreditedRef,
    onMarkSeen,
    showToast,
  });

  const hasPoll = !isPlainPost && pollOptions.length >= 2;

  const handleCtaClick = useCallback(
    (clickType: string) => {
      if (isBookmarkView) {
        if (clickedChannelsSessionRef.current.has(clickType)) return;
        clickedChannelsSessionRef.current.add(clickType);
      }
      const payload = JSON.stringify({
        adId: ad.id,
        clickType,
        token: ad.verification_token || (ad as any)._token,
        servedAt: ad.served_at || (ad as any)._served_at,
        source: isBookmarkView ? "bookmark" : "feed",
        isBookmarkView,
        isTrusted: true,
      });

      fetch("/api/campaigns/click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
        credentials: "same-origin",
      })
        .then((res) => (res.ok ? res.json().catch(() => null) : null))
        .then((data) => {
          if (!data || typeof window === "undefined") return;
          const resolvedImp =
            typeof data.impressionCount === "number"
              ? data.impressionCount
              : typeof data.seen === "number"
              ? data.seen
              : undefined;
          if (typeof resolvedImp === "number") {
            window.dispatchEvent(
              new CustomEvent("xea:ad-metrics-updated", {
                detail: { adId: ad.id, impressionCount: resolvedImp, clickType },
              })
            );
          }
          if (!isBookmarkView && typeof data.clicksCount === "number") {
            try {
              const existing = localStorage.getItem("paayh_monetize_cache_v2");
              const parsed = existing ? JSON.parse(existing) : {};
              const normalizedEmail = userEmail ? userEmail.toLowerCase().trim() : parsed.email;
              const sameUser = !parsed.email || !normalizedEmail || parsed.email === normalizedEmail;
              const monotonicClicks = sameUser
                ? Math.max(Number(parsed.clicksCount || 0), data.clicksCount)
                : data.clicksCount;
              const updated = {
                ...(sameUser ? parsed : {}),
                email: normalizedEmail,
                clicksCount: monotonicClicks,
                isMonetized:
                  sameUser && parsed.hasCancelled
                    ? false
                    : Boolean(data.isMonetized || (sameUser && parsed.isMonetized)),
                atwTier: data.atwTier || (sameUser ? parsed.atwTier : undefined),
              };
              const serialized = JSON.stringify(updated);
              localStorage.setItem("paayh_monetize_cache_v2", serialized);
              sessionStorage.setItem("paayh_monetize_cache_v2", serialized);
            } catch {}

            window.dispatchEvent(
              new CustomEvent("xea:click-increment", {
                detail: {
                  delta: 0,
                  totalClicks: data.clicksCount,
                  isMonetized: data.isMonetized,
                  atwTier: data.atwTier,
                },
              })
            );
          }
          if (
            !isBookmarkView &&
            (data.milestoneNotified ||
              data.monetizationUnlocked ||
              data.atwUpgraded ||
              (typeof data.clicksCount === "number" && data.clicksCount >= 500 && data.clicksCount % 500 === 0))
          ) {
            window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
          }
        })
        .catch((err) => {
          if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
            try {
              if (navigator.sendBeacon("/api/campaigns/click", new Blob([payload], { type: "application/json" }))) {
                return;
              }
            } catch {}
          }
          console.error("Failed to log CTA click:", err);
        });

      if (!isBookmarkView && isPlatformPost && !isAdSeen) {
        triggerAutoSeenOnce();
      } else if (!isBookmarkView && shouldAutoRecordSeen && !isAdSeen && !autoSeenDispatchedRef.current) {
        triggerAutoSeenOnce();
      }

      if (!isBookmarkView && !isOwner && !isAdSeen && !ctaProgressCreditedRef.current && typeof window !== "undefined") {
        ctaProgressCreditedRef.current = true;
        window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta: 1 } }));
      }
    },
    [ad, isBookmarkView, isPlatformPost, shouldAutoRecordSeen, isOwner, isAdSeen, triggerAutoSeenOnce, userEmail]
  );

  const isVerified = useMemo(() => {
    return isAdSeen || isOwner || isPlatformPost;
  }, [isAdSeen, isOwner, isPlatformPost]);

  const isProcessing = useMemo(() => processingAds.includes(ad.id), [processingAds, ad.id]);

  if (ad.is_highlight) {
    return (
      <HighlightCard
        ad={ad}
        style={style}
        formatTimestamp={formatTimestamp}
        advertiserProfile={advertiserProfile}
        advertiserProfiles={advertiserProfiles}
      />
    );
  }

  const sharedModalProps = {
    ad: guardedAd, userEmail, brandName, targetLink, actionButtons,
    isPlatformPost, isOwner, isBookmarkView, isMutualTarget, isAlreadyMutual,
    viewerProfile, isProcessing, isSuspended, seenAds, hasPoll, hasVotedPoll,
    isFocusRevealed, isAudioLocked,
    activeAction, successAction, interactionSecondsLeft, setInteractionSecondsLeft,
    interactionStage: effectiveInteractionStage, setInteractionStage, handleAction, onMarkSeen, onAdEarn,
    onAdMutual, onShare, handleCtaClick, handleDismiss, showToast, getHref, getIcon,
  };

  return (
    <div
      ref={cardRef}
      key={ad.id}
      className={`${styles.card} ${isPlainPost ? styles.cardPlainAnnouncement : ""} ${
        isDismissing ? styles.cardDismissing : ""
      } ${showThreeDotMenu ? styles.cardMenuOpen : ""}`}
      style={style}
      onMouseEnter={hasVideoMedia ? preloadFullscreenVideoPlayer : undefined}
      onTouchStart={hasVideoMedia ? preloadFullscreenVideoPlayer : undefined}
      data-post-style={normalizedPostStyle}
    >
      {!isPlainPost && (
        <AdCardAvatarCol
          ad={ad}
          advertiserProfile={advertiserProfile}
          effectiveCustomBrandName={effectiveCustomBrandName}
          effectiveCustomLogo={effectiveCustomLogo}
          brandName={brandName}
          isBrandedAdminPost={isBrandedAdminPost}
          isPlatformPost={isPlatformPost}
        />
      )}

      <div className={`${styles.contentCol} ${!isFocusRevealed ? styles.focusContentBlurred : ""}`}>
        {!isPlainPost && (
          <AdCardHeaderRow
            ad={ad}
            advertiserProfile={advertiserProfile}
            effectiveCustomBrandName={effectiveCustomBrandName}
            effectiveCustomLogo={effectiveCustomLogo}
            brandName={brandName}
            brandHandle={brandHandle}
            isBrandedAdminPost={isBrandedAdminPost}
            isPlatformPost={isPlatformPost}
            isMutualTarget={isMutualTarget}
            isAlreadyMutual={isAlreadyMutual}
            showThreeDotMenu={showThreeDotMenu}
            onToggleMenu={setShowThreeDotMenu}
            onDismiss={handleDismiss}
            onShowToast={showToast}
          />
        )}

        <AdCardCopySection
          ad={ad}
          isPlainPost={isPlainPost}
          formattedAdContent={formattedAdContent}
          canOpenTextReader={canOpenTextReader}
          hasMedia={mediaUrls.length > 0}
          onOpenTextReader={openTextReader}
          onOpenLightboxFirst={() => openLightbox(0)}
          onReadMoreClick={() => handleCtaClick("read_more")}
        />

        <MediaCarousel
          adMedia={ad.ad_media}
          hlsUrl={ad.hls_url}
          isCardVisible={isCardVisible && isFocusRevealed && lightboxIndex === null && !isTextReaderOpen}
          isPreloadWarm={isPreloadWarm}
          isMuted={isAudioLocked ? false : isMuted}
          isMuteLocked={isAudioLocked}
          onToggleMute={handleToggleMute}
          onMediaClick={openLightbox}
        />

        {hasPoll && (
          <AdCardPollSection
            adId={ad.id}
            pollQuestion={ad.poll_question}
            pollOptions={pollOptions}
            hasVotedPoll={hasVotedPoll}
            isOwner={isOwner}
            isVotingPoll={isVotingPoll}
            localPollCounts={localPollCounts}
            localPollTotal={localPollTotal}
            localUserVote={localUserVote}
            onVote={(idx) => void handlePollVote(idx)}
          />
        )}

        {!isPlainPost && (
          <AdCardActionBar
            {...sharedModalProps}
            isVerified={isVerified}
            earnedAds={earnedAds}
            isFocusRevealed={isFocusRevealed}
            isTextReaderOpen={isTextReaderOpen}
            setIsTextReaderOpen={setIsTextReaderOpen}
          />
        )}
      </div>

      {!isFocusRevealed && (
        <button
          type="button"
          className={`${styles.focusOverlay} ${isOtherAdFocused ? styles.focusOverlayLocked : ""}`}
          onClick={handleRevealAd}
          aria-label={
            isOtherAdFocused
              ? "Another ad timer is active. Finish it before viewing this ad."
              : "Tap to reveal ad and start timer"
          }
          aria-disabled={isOtherAdFocused}
          data-focus-overlay="true"
          data-focus-locked={isOtherAdFocused ? "true" : "false"}
        >
          <span className={styles.focusOverlayPill}>
            {isOtherAdFocused ? (
              <>
                <Lock size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>Finish active ad timer first</span>
              </>
            ) : (
              <span>Tap to reveal ad</span>
            )}
          </span>
        </button>
      )}

      {lightboxIndex !== null && mediaUrls[lightboxIndex] && (
        <AdMediaLightboxModal
          {...sharedModalProps}
          lightboxIndex={lightboxIndex}
          setLightboxIndex={handleSetLightboxIndex}
          mediaUrls={mediaUrls}
          isLightboxClosing={isLightboxClosing}
          closeLightbox={closeLightbox}
          showLightboxMenu={showLightboxMenu}
          setShowLightboxMenu={setShowLightboxMenu}
          lightboxSwipeOffsetY={lightboxSwipeOffsetY}
          setLightboxSwipeOffsetY={setLightboxSwipeOffsetY}
          initialVideoTime={lightboxInitialVideoTime}
        />
      )}

      {isTextReaderOpen && (
        <AdTextReaderModal
          {...sharedModalProps}
          isTextReaderClosing={isTextReaderClosing}
          closeTextReader={closeTextReader}
          adWordCount={adWordCount}
          showReaderMenu={showReaderMenu}
          setShowReaderMenu={setShowReaderMenu}
          advertiserProfile={advertiserProfile}
          formattedAdContent={formattedAdContent}
          formatTimestamp={formatTimestamp}
          pollSection={
            hasPoll ? (
              <AdCardPollSection
                adId={ad.id}
                pollQuestion={ad.poll_question}
                pollOptions={pollOptions}
                hasVotedPoll={hasVotedPoll}
                isOwner={isOwner}
                isVotingPoll={isVotingPoll}
                localPollCounts={localPollCounts}
                localPollTotal={localPollTotal}
                localUserVote={localUserVote}
                onVote={(idx) => void handlePollVote(idx)}
              />
            ) : null
          }
        />
      )}
    </div>
  );
}

const MemoizedAdCard = attachAdCardSlots(React.memo(AdCard));

export default MemoizedAdCard;
