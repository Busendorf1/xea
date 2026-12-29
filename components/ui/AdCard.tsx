import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import { Lock } from "lucide-react";
import styles from "./AdCard.module.css";
import HighlightCard from "./HighlightCard";
import MediaCarousel, { isVideoUrl } from "./MediaCarousel";
import { AdMediaLightboxModal, AdTextReaderModal } from "./AdCardModals";
import { getMonetizeCacheKey, removeLegacyMonetizeCacheKeys } from "@/lib/utils/scopedClientStorage";
import { parseMediaUrls } from "@/lib/utils/parsers";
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
  AdInquiryOutcomePrompt,
  hasHandledInquiryOutcome,
} from "./ad-card/AdInquiryOutcomePrompt";
import {
  IAB_MRC_CONTINUOUS_DWELL_MS,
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
import { useAdTranslation } from "./ad-card/useAdTranslation";
import { useI18n } from "@/lib/i18n/I18nProvider";

const LanguageSelectionModal = dynamic(
  () => import("@/components/DashboardClient/LanguageSelectionModal"),
  { ssr: false }
);
import {
  ATTEND_TIMER_SECONDS,
  resolveEventIsTrusted,
} from "./ad-card/useInteractionChallenges";
import type { KinematicVector } from "@/lib/security/kinematicsEvaluator";
import {
  releaseAdFocus,
  tryAcquireAdFocus,
  useActiveFocusAdId,
} from "./ad-card/useFeedFocusLock";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import { isAdminEmail } from "@/lib/adminHelper";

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
  const { t } = useI18n();
  const [isMuted, setIsMuted] = useState(false);
  const [isCardVisible, setIsCardVisible] = useState(false);
  const [isPlatformViewable, setIsPlatformViewable] = useState(false);
  const [isPreloadWarm, setIsPreloadWarm] = useState(false);
  const ctaProgressCreditedRef = useRef(false);
  const clickedChannelsSessionRef = useRef<Set<string>>(new Set());
  const autoSeenDispatchedRef = useRef(false);
  const autoSeenAttemptsRef = useRef(0);
  const wasVisibleWhileRevealedRef = useRef(false);
  const [isFocusUnlocked, setIsFocusUnlocked] = useState(false);
  const activeFocusAdId = useActiveFocusAdId();
  const [interactionSecondsLeft, setInteractionSecondsLeft] = useState(ATTEND_TIMER_SECONDS);
  const [interactionStage, setInteractionStage] = useState<"countdown" | "challenge" | "unlocked">("countdown");
  const [activeAction, setActiveAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const [successAction, setSuccessAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const [inquiryPromptChannel, setInquiryPromptChannel] = useState<string | null>(null);
  const activeActionRef = useRef<"seen" | "earn" | "mutual" | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ctaProgressCreditedRef.current = false;
    clickedChannelsSessionRef.current.clear();
    autoSeenDispatchedRef.current = false;
    autoSeenAttemptsRef.current = 0;
    wasVisibleWhileRevealedRef.current = false;
    setIsPlatformViewable(false);
    setIsFocusUnlocked(false);
    setInteractionSecondsLeft(ATTEND_TIMER_SECONDS);
    setInteractionStage("countdown");
    setInquiryPromptChannel(null);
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
    return parseMediaUrls(ad.ad_media).some((u) => isVideoUrl(u));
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

  const showToast = useCallback((msg: string) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: msg } }));
    }
  }, []);

  const normalizedPostStyle = useMemo(
    () => String(ad.post_style || "standard").toLowerCase().trim(),
    [ad.post_style]
  );
  const isPlainPost = normalizedPostStyle === "plain";

  const {
    activeTranslation,
    isTranslating,
    isTranslated,
    translateLanguageLabel,
    handleTranslateToggle,
    handleShowOriginal,
    showLanguageModal,
    setShowLanguageModal,
  } = useAdTranslation({
    adId: ad.id,
    adType: ad.ad_type,
    productName: ad.product_name,
    adContent: ad.ad_content,
    title: ad.title,
    isPlainPost,
    showToast,
  });

  const displayedAdWordCount = useMemo(() => {
    if (!activeTranslation) return adWordCount;
    const trimmed = activeTranslation.body.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [activeTranslation, adWordCount]);

  useEffect(() => {
    if (lightboxIndex === null && !isTextReaderOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (showLanguageModal) return;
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
  }, [lightboxIndex, isTextReaderOpen, showLanguageModal, mediaUrls.length, closeLightbox, closeTextReader, handleSetLightboxIndex]);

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
      isAdminEmail(emailLower) ||
      ad.ad_type === "admin_broadcast";
    const hasCpi = ad.cost_per_impression !== undefined && ad.cost_per_impression !== null;
    const hasImp = ad.impressions !== undefined && ad.impressions !== null;
    const isUnpaidByMetrics =
      ad.is_platform_post !== false &&
      ((hasCpi && Number(ad.cost_per_impression) <= 0) ||
        (hasImp && Number(ad.impressions) <= 0));
    return Boolean(
      isPlatformAdmin ||
      ad.is_admin_post ||
      isPlainPost ||
      isBrandedAdminPost ||
      isUnpaidByMetrics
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
    autoSeenAttemptsRef.current += 1;
    onMarkSeen(ad)
      .then((ok) => {
        // Allow at most 1 retry on failure to avoid tight retry loops on permanent 4xx / 429 rejections
        if (ok === false && autoSeenAttemptsRef.current < 2) {
          autoSeenDispatchedRef.current = false;
        }
      })
      .catch((err) => {
        if (autoSeenAttemptsRef.current < 2) {
          autoSeenDispatchedRef.current = false;
        }
        console.error("Auto seen tracking error:", err);
      });
  }, [ad, onMarkSeen]);

  // Strictly require IAB/MRC viewability (>=50% pixels, or >=50% of viewport for tall cards)
  // AND >=1000ms continuous dwell. Never fire seen instantaneously on scroll-out or unmount.
  useEffect(() => {
    if (!shouldAutoRecordSeen || isAdSeen || activeAction === "seen" || successAction === "seen") return;
    if (!isPlatformViewable || autoSeenDispatchedRef.current) return;
    const timer = setTimeout(() => {
      triggerAutoSeenOnce();
    }, IAB_MRC_CONTINUOUS_DWELL_MS);
    return () => clearTimeout(timer);
  }, [shouldAutoRecordSeen, isPlatformViewable, isAdSeen, activeAction, successAction, triggerAutoSeenOnce]);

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
  const ctaPointerSamplesRef = useRef<
    Array<{ x: number; y: number; ts: number; p: number; isTrusted: boolean }>
  >([]);

  const pushCtaSample = useCallback(
    (x: number, y: number, p: number, isTrusted: boolean, throttle = true) => {
      const ts = typeof performance !== "undefined" ? performance.now() : Date.now();
      const buf = ctaPointerSamplesRef.current;
      const last = buf[buf.length - 1];
      if (throttle && last && ts - last.ts < 8) return;
      buf.push({
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        ts,
        p: Math.round(p * 100) / 100,
        isTrusted,
      });
      if (buf.length > 12) {
        buf.shift();
      }
    },
    []
  );

  const handleCardPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      pushCtaSample(
        e.clientX,
        e.clientY,
        typeof e.pressure === "number" && e.pressure > 0 ? e.pressure : 0.5,
        resolveEventIsTrusted(e),
        true
      );
    },
    [pushCtaSample]
  );

  const handleCardPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      pushCtaSample(
        e.clientX,
        e.clientY,
        typeof e.pressure === "number" && e.pressure > 0 ? e.pressure : 0.6,
        resolveEventIsTrusted(e),
        false
      );
    },
    [pushCtaSample]
  );

  const handleCardKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const target = e.target as HTMLElement | null;
      const rect = target && typeof target.getBoundingClientRect === "function"
        ? target.getBoundingClientRect()
        : null;
      const cx = rect ? rect.left + rect.width / 2 : 0;
      const cy = rect ? rect.top + rect.height / 2 : 0;
      pushCtaSample(cx, cy, 0.5, resolveEventIsTrusted(e.nativeEvent), false);
    },
    [pushCtaSample]
  );

  const buildCtaTelemetry = useCallback(
    (event?: React.MouseEvent | MouseEvent | Event, isTrustedClick = true): KinematicVector[] => {
      const nowTs = typeof performance !== "undefined" ? performance.now() : Date.now();
      let endX = 0;
      let endY = 0;
      if (event && typeof event === "object") {
        const nativeEvt =
          "nativeEvent" in event && event.nativeEvent ? event.nativeEvent : event;
        if ("clientX" in nativeEvt && typeof nativeEvt.clientX === "number") {
          endX = nativeEvt.clientX;
        }
        if ("clientY" in nativeEvt && typeof nativeEvt.clientY === "number") {
          endY = nativeEvt.clientY;
        }
        if (endX === 0 && endY === 0 && "currentTarget" in event && event.currentTarget) {
          const el = event.currentTarget as HTMLElement;
          if (typeof el.getBoundingClientRect === "function") {
            const rect = el.getBoundingClientRect();
            endX = rect.left + rect.width / 2;
            endY = rect.top + rect.height / 2;
          }
        }
      }

      const recent = ctaPointerSamplesRef.current.filter((s) => nowTs - s.ts <= 5000);
      ctaPointerSamplesRef.current = [];
      const firstTs = recent.length > 0 ? recent[0].ts : nowTs;
      const vectors: KinematicVector[] = recent.map((s) => ({
        x: s.x,
        y: s.y,
        t: Math.max(0, Math.round(s.ts - firstTs)),
        p: s.p,
        mode: "tap",
        isTrusted: isTrustedClick ? s.isTrusted : false,
      }));
      const endT =
        recent.length > 0
          ? Math.max(
              vectors[vectors.length - 1].t + 1,
              Math.round(nowTs - firstTs)
            )
          : 0;
      vectors.push({
        x: Math.round(endX * 10) / 10,
        y: Math.round(endY * 10) / 10,
        t: endT,
        p: 0.5,
        mode: "tap",
        isTrusted: isTrustedClick,
      });
      return vectors;
    },
    []
  );

  const handleCtaClick = useCallback(
    (clickType: string, event?: React.MouseEvent | MouseEvent | Event) => {
      if (isBookmarkView) {
        if (clickedChannelsSessionRef.current.has(clickType)) return;
        clickedChannelsSessionRef.current.add(clickType);
      }
      const isTrustedClick = resolveEventIsTrusted(event);
      const telemetry = buildCtaTelemetry(event, isTrustedClick);
      const payload = JSON.stringify({
        adId: ad.id,
        clickType,
        token: ad.verification_token || (ad as any)._token,
        servedAt: ad.served_at || (ad as any)._served_at,
        source: isBookmarkView ? "bookmark" : "feed",
        isBookmarkView,
        isTrusted: isTrustedClick,
        telemetry,
      });

      fetch("/api/campaigns/click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
        credentials: "same-origin",
      })
        .then((res) => {
          if (!res.ok) {
            if (isBookmarkView) {
              clickedChannelsSessionRef.current.delete(clickType);
            }
            return null;
          }
          return res.json().catch(() => null);
        })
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
              removeLegacyMonetizeCacheKeys();
              const normalizedEmail = userEmail ? userEmail.toLowerCase().trim() : "";
              if (normalizedEmail) {
                const cacheKey = getMonetizeCacheKey(normalizedEmail);
                const existing = localStorage.getItem(cacheKey) || sessionStorage.getItem(cacheKey);
                const parsed = existing ? JSON.parse(existing) : {};
                const sameUser = !parsed.email || String(parsed.email).toLowerCase().trim() === normalizedEmail;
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
                localStorage.setItem(cacheKey, serialized);
                sessionStorage.setItem(cacheKey, serialized);
              }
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
          if (isBookmarkView) {
            clickedChannelsSessionRef.current.delete(clickType);
          }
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

      const normalizedChannel = String(clickType || "").toLowerCase().trim().replace(/^action_/, "");
      if (
        !isOwner &&
        !isPlatformPost &&
        (normalizedChannel === "whatsapp" ||
          normalizedChannel === "email" ||
          normalizedChannel === "phone") &&
        !hasHandledInquiryOutcome(String(ad.id))
      ) {
        setInquiryPromptChannel(normalizedChannel);
      }
    },
    [ad, isBookmarkView, isPlatformPost, shouldAutoRecordSeen, isOwner, isAdSeen, triggerAutoSeenOnce, userEmail, buildCtaTelemetry]
  );

  const getHrefWithPoll = useCallback(
    (type: string, value: string, adItem?: Ad) => {
      if (!adItem) return getHref(type, value, adItem);
      const effectiveVote =
        typeof localUserVote === "number" && localUserVote >= 0
          ? localUserVote
          : (adItem as Ad).user_poll_vote;
      return getHref(type, value, {
        ...adItem,
        user_poll_vote: effectiveVote,
      });
    },
    [localUserVote]
  );

  const isVerified = useMemo(() => {
    return isAdSeen || isOwner || isPlatformPost;
  }, [isAdSeen, isOwner, isPlatformPost]);

  const isProcessing = useMemo(() => processingAds.includes(ad.id), [processingAds, ad.id]);

  if (ad.is_highlight) {
    return (
      <HighlightCard
        ad={ad}
        userEmail={userEmail}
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
    viewerProfile, isProcessing, isSuspended, seenAds, earnedAds, hasPoll, hasVotedPoll,
    isFocusRevealed, isAudioLocked,
    activeAction, successAction, interactionSecondsLeft, setInteractionSecondsLeft,
    interactionStage: effectiveInteractionStage, setInteractionStage, handleAction, onMarkSeen, onAdEarn,
    onAdMutual, onShare, handleCtaClick, handleDismiss, showToast, getHref: getHrefWithPoll, getIcon,
    activeTranslation, isTranslating, translateLanguageLabel,
    onTranslateAd: handleTranslateToggle,
    onShowOriginalTranslation: handleShowOriginal,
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
      onPointerMove={handleCardPointerMove}
      onPointerDown={handleCardPointerDown}
      onKeyDown={handleCardKeyDown}
      data-post-style={normalizedPostStyle}
    >
      {!isPlainPost && (
        <AdCardAvatarCol
          ad={ad}
          advertiserProfile={isPlatformPost ? null : advertiserProfile}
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
            advertiserProfile={isPlatformPost ? null : advertiserProfile}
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
            onTranslate={() => void handleTranslateToggle()}
            isTranslated={isTranslated}
            isTranslating={isTranslating}
            translateLanguageLabel={translateLanguageLabel}
          />
        )}

        <AdCardCopySection
          ad={ad}
          isPlainPost={isPlainPost}
          formattedAdContent={formattedAdContent}
          activeTranslation={activeTranslation}
          onShowOriginalTranslation={handleShowOriginal}
          canOpenTextReader={canOpenTextReader}
          hasMedia={mediaUrls.length > 0}
          onOpenTextReader={openTextReader}
          onOpenLightboxFirst={() => openLightbox(0)}
          onReadMoreClick={(e) => handleCtaClick("read_more", e)}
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
            onVote={(idx, e) => {
              const isTrustedClick = e ? resolveEventIsTrusted(e) : true;
              const telemetry = buildCtaTelemetry(e, isTrustedClick);
              void handlePollVote(idx, telemetry, isTrustedClick);
            }}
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

        {!isPlainPost && inquiryPromptChannel && !isOwner && !isPlatformPost && (
          <AdInquiryOutcomePrompt
            adId={String(ad.id)}
            channel={inquiryPromptChannel}
            onClose={() => setInquiryPromptChannel(null)}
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
              ? t(
                  "engage.finishActiveTimerAria",
                  "Another ad timer is active. Finish it before viewing this ad."
                )
              : t("engage.revealAdAria", "Tap to reveal ad and start timer")
          }
          aria-disabled={isOtherAdFocused}
          data-focus-overlay="true"
          data-focus-locked={isOtherAdFocused ? "true" : "false"}
        >
          <span className={styles.focusOverlayPill}>
            {isOtherAdFocused ? (
              <>
                <Lock size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>{t("engage.finishActiveTimer", "Finish active ad timer first")}</span>
              </>
            ) : (
              <span>{t("engage.revealAd", "Tap to reveal ad")}</span>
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
          adWordCount={displayedAdWordCount}
          showReaderMenu={showReaderMenu}
          setShowReaderMenu={setShowReaderMenu}
          advertiserProfile={isPlatformPost ? null : advertiserProfile}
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
                onVote={(idx, e) => {
              const isTrustedClick = e ? resolveEventIsTrusted(e) : true;
              const telemetry = buildCtaTelemetry(e, isTrustedClick);
              void handlePollVote(idx, telemetry, isTrustedClick);
            }}
              />
            ) : null
          }
        />
      )}
      {showLanguageModal && (
        <LanguageSelectionModal
          isOpen={showLanguageModal}
          onClose={() => setShowLanguageModal(false)}
        />
      )}
    </div>
  );
}

const MemoizedAdCard = attachAdCardSlots(React.memo(AdCard));

export default MemoizedAdCard;
