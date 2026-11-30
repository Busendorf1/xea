import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { Share2, ArrowLeft, Check } from "lucide-react";
import styles from "./AdCard.module.css";
import AdInteractionHandler from "./AdInteractionHandler";
import { InteractionData } from "@/lib/hooks/useFeedActions";
import Avatar from "./Avatar";
import HighlightCard from "./HighlightCard";
import AdOptionsMenu, { type AdReportType } from "./AdOptionsMenu";
import MediaCarousel, { isVideoUrl } from "./MediaCarousel";
import AdvertiserHoverCard, { AdvertiserProfileData } from "./AdvertiserHoverCard";
import VerifiedBadge from "./VerifiedBadge";
import RoleStarBadges from "./RoleStarBadges";
import { AdMediaLightboxModal, AdTextReaderModal } from "./AdCardModals";
import { AdCardActionBar } from "./AdCardActionBar";
import AiContentTag from "./AiContentTag";
import {
  isEmailLikeString,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
} from "../../lib/utils/profileDisplay";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import type { Ad as SharedTypesAd } from "@/types/ads";
import {
  preloadCallbacks,
  playCallbacks,
  getSharedPreloadObserver,
  getSharedPlayObserver,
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

interface AdCardProps {
  ad: Ad;
  userEmail: string;
  advertiserProfiles: Record<string, AdvertiserProfileData>;
  viewerProfile: {
    balance: number;
    mutual_count: number;
    mutuals: string[];
    monetized: boolean;
    suspended_until?: string | null;
    cooldown_until?: string | null;
    cooldown_type?: "pacing_15m" | "review_hours" | null;
  } | null;
  seenAds: string[];
  earnedAds?: string[];
  processingAds: string[];
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onShare: (id: string) => void;
  onDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  style?: React.CSSProperties;
}

import { formatCurrency } from "@/lib/utils/currency";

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
  style,
}: AdCardProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [isCardVisible, setIsCardVisible] = useState(false);
  const [isPlatformViewable, setIsPlatformViewable] = useState(false);
  const [isPreloadWarm, setIsPreloadWarm] = useState(false);
  const ctaProgressCreditedRef = useRef(false);
  useEffect(() => {
    ctaProgressCreditedRef.current = false;
    setIsPlatformViewable(false);
  }, [ad.id]);
  const [showThreeDotMenu, setShowThreeDotMenu] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [isLightboxClosing, setIsLightboxClosing] = useState(false);
  const [showLightboxMenu, setShowLightboxMenu] = useState(false);
  const [isTextReaderOpen, setIsTextReaderOpen] = useState(false);
  const [isTextReaderClosing, setIsTextReaderClosing] = useState(false);
  const [showReaderMenu, setShowReaderMenu] = useState(false);

  const [lightboxSwipeOffsetY, setLightboxSwipeOffsetY] = useState(0);
  const [lightboxInitialVideoTime, setLightboxInitialVideoTime] = useState(0);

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

  const closeLightbox = useCallback(() => {
    if (isLightboxClosing) return;
    setIsLightboxClosing(true);
    setTimeout(() => {
      setLightboxIndex(null);
      setIsLightboxClosing(false);
      setShowLightboxMenu(false);
      setLightboxSwipeOffsetY(0);
      setLightboxInitialVideoTime(0);
    }, 190);
  }, [isLightboxClosing]);

  const openLightbox = useCallback((idx: number, currentTime = 0) => {
    preloadFullscreenVideoPlayer();
    setIsLightboxClosing(false);
    setLightboxSwipeOffsetY(0);
    setLightboxInitialVideoTime(currentTime > 0.15 ? currentTime : 0);
    setLightboxIndex(idx);
  }, []);

  const handleSetLightboxIndex = useCallback(
    (updater: React.SetStateAction<number | null>) => {
      setLightboxInitialVideoTime(0);
      setLightboxIndex(updater);
    },
    []
  );

  const closeTextReader = useCallback(() => {
    if (isTextReaderClosing) return;
    setIsTextReaderClosing(true);
    setTimeout(() => {
      setIsTextReaderOpen(false);
      setIsTextReaderClosing(false);
      setShowReaderMenu(false);
    }, 220);
  }, [isTextReaderClosing]);

  const openTextReader = useCallback(() => {
    setIsTextReaderClosing(false);
    setIsTextReaderOpen(true);
  }, []);
  const [interactionSecondsLeft, setInteractionSecondsLeft] = useState(16);
  const [interactionStage, setInteractionStage] = useState<"countdown" | "challenge" | "unlocked">("countdown");
  const lightboxTouchStartXRef = useRef<number | null>(null);
  const lightboxTouchStartYRef = useRef<number | null>(null);
  const lightboxPointerDownRef = useRef(false);

  const [activeAction, setActiveAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const [successAction, setSuccessAction] = useState<"seen" | "earn" | "mutual" | null>(null);
  const [isDismissing, setIsDismissing] = useState(false);
  const dismissTimerRef = useRef<NodeJS.Timeout | null>(null);

  const mediaUrls = useMemo(() => {
    return ad.ad_media
      ? ad.ad_media.split(",").map((url) => url.trim()).filter(Boolean)
      : [];
  }, [ad.ad_media]);

  const isTextOnlyAd = mediaUrls.length === 0 && !ad.hls_url;

  const formattedAdContent = useMemo(() => {
    if (!ad.ad_content) return "";
    const trimmed = ad.ad_content.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : "";
  }, [ad.ad_content]);

  const adWordCount = useMemo(() => {
    return formattedAdContent ? formattedAdContent.split(/\s+/).length : 0;
  }, [formattedAdContent]);

  const isLongTextAd = useMemo(() => {
    return Boolean(
      ad.ad_type !== "product_sales" &&
        (ad.ad_action_buttons?.includes("read_more") || formattedAdContent.length > 220)
    );
  }, [ad.ad_type, ad.ad_action_buttons, formattedAdContent.length]);

  const canOpenTextReader = useMemo(() => {
    return Boolean(
      ad.ad_type !== "product_sales" &&
        formattedAdContent.length > 0 &&
        (isTextOnlyAd || isLongTextAd)
    );
  }, [ad.ad_type, formattedAdContent.length, isTextOnlyAd, isLongTextAd]);

  useEffect(() => {
    if (lightboxIndex !== null || isTextReaderOpen) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [lightboxIndex, isTextReaderOpen]);

  useEffect(() => {
    if (lightboxIndex === null && !isTextReaderOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxIndex !== null) closeLightbox();
        if (isTextReaderOpen) closeTextReader();
      } else if (lightboxIndex !== null && e.key === "ArrowLeft" && mediaUrls.length > 1) {
        handleSetLightboxIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
      } else if (lightboxIndex !== null && e.key === "ArrowRight" && mediaUrls.length > 1) {
        handleSetLightboxIndex((prev) => (prev !== null ? Math.min(mediaUrls.length - 1, prev + 1) : null));
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightboxIndex, isTextReaderOpen, mediaUrls.length, closeLightbox, closeTextReader, handleSetLightboxIndex]);

  const handleDismiss = useCallback(
    (adId: string, advertiserEmail?: string, reportType?: AdReportType) => {
      setLightboxIndex(null);
      setShowLightboxMenu(false);
      setIsTextReaderOpen(false);
      setShowReaderMenu(false);
      setIsDismissing(true);
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = setTimeout(() => {
        _onDismiss(adId, advertiserEmail, reportType);
      }, 380);
    },
    [_onDismiss]
  );

  useEffect(() => {
    return () => {
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: msg } }));
    }
  }, []);

  const cardRef = useRef<HTMLDivElement>(null);

  // Two-tiered shared IntersectionObserver pool:
  // Tier 1: 1400px rootMargin pre-warms video buffer/first-frame in background ahead of viewport
  // Tier 2: 0.15 threshold triggers smooth autoplay the instant card enters visible view
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;

    // Detect if inside an overflow-y: auto container (<main>) that is genuinely scrollable; fallback to window viewport (null)
    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
      typeof window !== "undefined" &&
      window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
      candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    const scrollRoot = isScrollable ? candidateRoot : null;
    const preloadObs = getSharedPreloadObserver(scrollRoot);
    const playObs = getSharedPlayObserver(scrollRoot);

    preloadCallbacks.set(el, setIsPreloadWarm);
    playCallbacks.set(el, setIsCardVisible);

    preloadObs?.observe(el);
    playObs?.observe(el);

    return () => {
      preloadObs?.unobserve(el);
      playObs?.unobserve(el);
      preloadCallbacks.delete(el);
      playCallbacks.delete(el);
    };
  }, []);

  useEffect(() => {
    const onOtherVideoUnmute = (e: Event) => {
      const customEvent = e as CustomEvent<{ adId: string }>;
      if (customEvent.detail?.adId && customEvent.detail.adId !== ad.id) {
        setIsMuted(true);
      }
    };
    window.addEventListener("xea:feed-video-unmute", onOtherVideoUnmute);
    return () => window.removeEventListener("xea:feed-video-unmute", onOtherVideoUnmute);
  }, [ad.id]);

  const handleToggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (!next && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:feed-video-unmute", { detail: { adId: ad.id } }));
      }
      return next;
    });
  }, [ad.id]);

  const handleToggleMenu = useCallback((show: boolean) => {
    setShowThreeDotMenu(show);
  }, []);

  const handleAction = useCallback(async (type: "seen" | "earn" | "mutual", fn: () => Promise<boolean>) => {
    if (activeAction) return;
    setActiveAction(type);
    try {
      const success = await fn();
      if (success) {
        setSuccessAction(type);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (err) {
      console.error("Action error:", err);
    } finally {
      setActiveAction(null);
      setSuccessAction(null);
    }
  }, [activeAction]);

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

  const pollOptions = useMemo<string[]>(() => {
    const raw: unknown = ad.poll_options;
    let list: unknown[] = [];
    if (Array.isArray(raw)) {
      list = raw;
    } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed;
      } catch {}
    }
    return list
      .map((item) => String(item ?? "").trim())
      .filter((item) => item.length > 0)
      .slice(0, 5);
  }, [ad.poll_options]);

  const hasPoll = !isPlainPost && pollOptions.length >= 2;

  const parseIncomingCounts = useCallback(
    (rawCounts: unknown, len: number): number[] => {
      let arr: unknown[] = [];
      if (Array.isArray(rawCounts)) {
        arr = rawCounts;
      } else if (typeof rawCounts === "string" && rawCounts.trim().startsWith("[")) {
        try {
          const parsed = JSON.parse(rawCounts);
          if (Array.isArray(parsed)) arr = parsed;
        } catch {}
      }
      return Array.from({ length: len }, (_, idx) => {
        const n = Number(arr[idx] ?? 0);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      });
    },
    []
  );

  const [localPollCounts, setLocalPollCounts] = useState<number[]>(() =>
    parseIncomingCounts(ad.poll_vote_counts, pollOptions.length)
  );
  const [localPollTotal, setLocalPollTotal] = useState<number>(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    return Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))));
  });
  const [localUserVote, setLocalUserVote] = useState<number | null>(() =>
    typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null
  );
  const [isVotingPoll, setIsVotingPoll] = useState(false);

  useEffect(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    const incomingTotal = Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))));
    const incomingVote =
      typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null;
    setLocalPollCounts((prev) => {
      const prevSum = prev.reduce((a, b) => a + b, 0);
      if (prev.length !== pollOptions.length || incomingTotal >= prevSum) {
        return counts;
      }
      return prev;
    });
    setLocalPollTotal((prev) => Math.max(prev, incomingTotal));
    if (incomingVote !== null) {
      setLocalUserVote(incomingVote);
    }
  }, [ad.id, ad.poll_vote_counts, ad.poll_total_votes, ad.user_poll_vote, pollOptions.length, parseIncomingCounts]);

  useEffect(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    setLocalPollCounts(counts);
    setLocalPollTotal(Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0)))));
    setLocalUserVote(
      typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null
    );
    setIsVotingPoll(false);
  }, [ad.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasVotedPoll = localUserVote !== null && localUserVote >= 0;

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
    // An ad is an unpaid platform post if it is an admin/platform campaign, plain/branded direct post, or has zero reward/budget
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

  const isAdSeen = useMemo(() => seenAds.includes(ad.id), [seenAds, ad.id]);

  // Dedicated low-threshold viewability observer for platform/zero-budget posts so tall cards
  // (whose height exceeds 2x viewport and can never reach 0.45 intersectionRatio) still fire seen reliably.
  useEffect(() => {
    if (!isPlatformPost || isAdSeen) return;
    const el = cardRef.current;
    if (!el || typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
      setIsPlatformViewable(true);
      return;
    }
    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
        window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
        candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const viewable =
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.2 ||
              entry.intersectionRect.height >= Math.min(entry.boundingClientRect.height * 0.5, 160));
          setIsPlatformViewable(viewable);
        }
      },
      { root: isScrollable ? candidateRoot : null, threshold: [0, 0.1, 0.2, 0.45] }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [isPlatformPost, isAdSeen, ad.id]);

  // Automatic viewability tracking for platform / zero-budget posts:
  // When viewed continuously in the active viewport for 1.5 seconds, automatically register as seen
  // so the post records impression in ClickHouse / DB and is filtered on feed refresh.
  useEffect(() => {
    if (!isPlatformPost || (!isCardVisible && !isPlatformViewable) || isAdSeen) return;

    const timer = setTimeout(() => {
      onMarkSeen(ad).catch((err) => console.error("Auto seen tracking error:", err));
    }, 1500);

    return () => clearTimeout(timer);
  }, [isPlatformPost, isCardVisible, isPlatformViewable, isAdSeen, ad, onMarkSeen]);

  const handleCtaClick = useCallback(
    (clickType: string) => {
      const payload = JSON.stringify({
        adId: ad.id,
        clickType,
        token: ad.verification_token || (ad as any)._token,
        servedAt: ad.served_at || (ad as any)._served_at,
        isTrusted: true,
      });

      // Fire synchronously with keepalive BEFORE external navigation (tel:, mailto:, wa.me, website)
      // so the browser delivers click tracking even if the page navigates or OS switches apps.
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
          if (typeof data.clicksCount === "number") {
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
                isMonetized: sameUser && parsed.hasCancelled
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
            data.milestoneNotified ||
            data.monetizationUnlocked ||
            data.atwUpgraded ||
            (typeof data.clicksCount === "number" && data.clicksCount >= 500 && data.clicksCount % 500 === 0)
          ) {
            window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
          }
        })
        .catch((err) => {
          // Fallback to sendBeacon if fetch was aborted during immediate external navigation
          if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
            try {
              if (
                navigator.sendBeacon(
                  "/api/campaigns/click",
                  new Blob([payload], { type: "application/json" })
                )
              ) {
                return;
              }
            } catch {}
          }
          console.error("Failed to log CTA click:", err);
        });

      if (isPlatformPost && !isAdSeen) {
        onMarkSeen(ad).catch(() => {});
      }

      // Only optimistically bump monetization progress ONCE per ad view (matching server token burn)
      // to prevent +1 flicker & snapback on multiple CTA clicks or clicks after Seen/Earn.
      if (!isOwner && !isAdSeen && !ctaProgressCreditedRef.current && typeof window !== "undefined") {
        ctaProgressCreditedRef.current = true;
        window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta: 1 } }));
      }
    },
    [ad, isPlatformPost, isOwner, isAdSeen, onMarkSeen, userEmail]
  );

  const handlePollVote = useCallback(
    async (optionIndex: number) => {
      if (isVotingPoll || hasVotedPoll || optionIndex < 0 || optionIndex >= pollOptions.length) {
        return;
      }

      const prevCounts = [...localPollCounts];
      const prevTotal = localPollTotal;
      const prevVote = localUserVote;

      const optimisticCounts = Array.from({ length: pollOptions.length }, (_, idx) =>
        (prevCounts[idx] || 0) + (idx === optionIndex ? 1 : 0)
      );
      const optimisticTotal = Math.max(
        prevTotal + 1,
        optimisticCounts.reduce((acc, v) => acc + v, 0)
      );

      setLocalUserVote(optionIndex);
      setLocalPollCounts(optimisticCounts);
      setLocalPollTotal(optimisticTotal);
      setIsVotingPoll(true);

      if (!isOwner && !isAdSeen && !ctaProgressCreditedRef.current && typeof window !== "undefined") {
        ctaProgressCreditedRef.current = true;
        window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta: 1 } }));
      }

      try {
        const res = await fetch("/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            adId: ad.id,
            optionIndex,
            token: ad.verification_token || (ad as any)._token,
            servedAt: ad.served_at || (ad as any)._served_at,
          }),
        });

        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.success === false) {
          setLocalUserVote(prevVote);
          setLocalPollCounts(prevCounts);
          setLocalPollTotal(prevTotal);
          showToast(data?.error || "Could not record poll vote. Try again.");
          return;
        }

        const resolvedVote =
          typeof data.optionIndex === "number"
            ? data.optionIndex
            : typeof data.user_poll_vote === "number"
            ? data.user_poll_vote
            : optionIndex;
        const resolvedCounts = Array.isArray(data.counts)
          ? parseIncomingCounts(data.counts, pollOptions.length)
          : Array.isArray(data.poll_vote_counts)
          ? parseIncomingCounts(data.poll_vote_counts, pollOptions.length)
          : optimisticCounts;
        const resolvedTotal = Math.max(
          resolvedCounts.reduce((acc, v) => acc + v, 0),
          typeof data.totalVotes === "number"
            ? data.totalVotes
            : typeof data.poll_total_votes === "number"
            ? data.poll_total_votes
            : optimisticTotal
        );

        setLocalUserVote(resolvedVote);
        setLocalPollCounts(resolvedCounts);
        setLocalPollTotal(resolvedTotal);

        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:ad-poll-voted", {
              detail: {
                adId: ad.id,
                optionIndex: resolvedVote,
                counts: resolvedCounts,
                totalVotes: resolvedTotal,
              },
            })
          );

          if (typeof data.clicksCount === "number") {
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

          window.dispatchEvent(
            new CustomEvent("xea:ad-metrics-updated", {
              detail: {
                adId: ad.id,
                clickType: "poll",
                ...(typeof data.impressionCount === "number"
                  ? { impressionCount: data.impressionCount }
                  : {}),
              },
            })
          );
        }

        if (isPlatformPost && !isAdSeen) {
          onMarkSeen(ad).catch(() => {});
        }
      } catch {
        setLocalUserVote(prevVote);
        setLocalPollCounts(prevCounts);
        setLocalPollTotal(prevTotal);
        showToast("Network error while voting. Please try again.");
      } finally {
        setIsVotingPoll(false);
      }
    },
    [
      isVotingPoll,
      hasVotedPoll,
      pollOptions.length,
      localPollCounts,
      localPollTotal,
      localUserVote,
      isOwner,
      isAdSeen,
      ad,
      parseIncomingCounts,
      userEmail,
      isPlatformPost,
      onMarkSeen,
      showToast,
    ]
  );

  const advertiserProfile = useMemo(() => {
    if (ad.publisher_key && advertiserProfiles[ad.publisher_key]) {
      return advertiserProfiles[ad.publisher_key];
    }
    return ad.user_email ? advertiserProfiles[ad.user_email.toLowerCase()] : null;
  }, [ad.publisher_key, ad.user_email, advertiserProfiles]);

  const effectiveCustomLogo = useMemo(
    () => ad.custom_logo_url || ad.custom_sponsor_logo || undefined,
    [ad.custom_logo_url, ad.custom_sponsor_logo]
  );

  const effectiveCustomBrandName = useMemo(() => {
    const raw = ad.custom_brand_name || ad.custom_sponsor_name || "";
    const cleaned = raw.replace(/^@+/, "").trim();
    return cleaned && !isEmailLikeString(cleaned) ? cleaned : undefined;
  }, [ad.custom_brand_name, ad.custom_sponsor_name]);

  const brandName = useMemo(() => {
    if (effectiveCustomBrandName) return effectiveCustomBrandName;
    const resolved = resolvePublisherDisplayName({
      customName: effectiveCustomBrandName,
      profile: advertiserProfile,
      fallbackName:
        (ad.custom_sponsor_handle && !isEmailLikeString(ad.custom_sponsor_handle) ? ad.custom_sponsor_handle : null) ||
        ((ad as any).publisher_name && !isEmailLikeString((ad as any).publisher_name) ? (ad as any).publisher_name : null) ||
        ((ad as any).publisher_handle && !isEmailLikeString((ad as any).publisher_handle) ? (ad as any).publisher_handle : null) ||
        (ad.product_name && !isEmailLikeString(ad.product_name) ? ad.product_name : null) ||
        (ad.title && !isEmailLikeString(ad.title) ? ad.title : null) ||
        (isPlatformPost || ad.ad_type === "admin_broadcast" ? "Paayh" : "Advertiser"),
    });
    return resolved.replace(/^@+/, "").trim() || resolved;
  }, [ad, advertiserProfile, isPlatformPost, effectiveCustomBrandName]);

  const guardedAd = useMemo(() => {
    if (ad.is_admin_post || isBrandedAdminPost) {
      return ad;
    }
    const cat = ad.ad_type;
    const allowWebsite = isCtaButtonAllowedForCategory(cat, "website");
    const allowEmail = isCtaButtonAllowedForCategory(cat, "email");
    const allowIos = isCtaButtonAllowedForCategory(cat, "ios");
    const allowAndroid = isCtaButtonAllowedForCategory(cat, "android");
    const allowWatchNow = isCtaButtonAllowedForCategory(cat, "watch_now");
    const allowReadMore = isCtaButtonAllowedForCategory(cat, "read_more");
    const allowProductCta = isCtaButtonAllowedForCategory(cat, "product_cta");

    if (
      allowWebsite &&
      allowEmail &&
      allowIos &&
      allowAndroid &&
      allowWatchNow &&
      allowReadMore &&
      allowProductCta
    ) {
      return ad;
    }

    return {
      ...ad,
      action_phone: isCtaButtonAllowedForCategory(cat, "phone") ? ad.action_phone : undefined,
      action_whatsapp: isCtaButtonAllowedForCategory(cat, "whatsapp") ? ad.action_whatsapp : undefined,
      action_website: allowWebsite ? ad.action_website : undefined,
      action_email: allowEmail ? ad.action_email : undefined,
      action_ios: allowIos ? ad.action_ios : undefined,
      action_android: allowAndroid ? ad.action_android : undefined,
      action_watch_now: allowWatchNow ? ad.action_watch_now : undefined,
      product_cta_link: allowProductCta ? ad.product_cta_link : null,
      product_cta_type: allowProductCta ? ad.product_cta_type : null,
      ad_action_buttons: Array.isArray(ad.ad_action_buttons)
        ? ad.ad_action_buttons.filter((btn) => isCtaButtonAllowedForCategory(cat, btn))
        : ad.ad_action_buttons,
    };
  }, [ad, isBrandedAdminPost]);

  const targetLink = useMemo(() => {
    if (guardedAd.action_website) return getHref("action_website", guardedAd.action_website, guardedAd);
    if (guardedAd.action_whatsapp) return getHref("action_whatsapp", guardedAd.action_whatsapp, guardedAd);
    if (guardedAd.action_phone) return getHref("action_phone", guardedAd.action_phone, guardedAd);
    if (guardedAd.action_email) return getHref("action_email", guardedAd.action_email, guardedAd);
    if (guardedAd.product_cta_link) {
      return guardedAd.product_cta_link.startsWith("http")
        ? guardedAd.product_cta_link
        : `https://${guardedAd.product_cta_link}`;
    }
    if (guardedAd.action_ios) return getHref("action_ios", guardedAd.action_ios, guardedAd);
    if (guardedAd.action_android) return getHref("action_android", guardedAd.action_android, guardedAd);
    if (guardedAd.action_watch_now) return getHref("action_watch_now", guardedAd.action_watch_now, guardedAd);
    return "#";
  }, [guardedAd]);

  const brandHandle = useMemo(() => {
    if (isPlainPost) return "";
    if (isBrandedAdminPost && !ad.custom_sponsor_handle) return "";
    const resolved =
      resolvePublisherHandle(ad.custom_sponsor_handle, advertiserProfile) ||
      resolvePublisherHandle((ad as any).publisher_handle, null);
    const cleaned = resolved.replace(/^@+/, "").trim();
    if (!cleaned || isEmailLikeString(cleaned)) return "";
    if (cleaned.toLowerCase() === brandName.replace(/^@+/, "").trim().toLowerCase()) {
      return "";
    }
    return `@${cleaned}`;
  }, [ad, advertiserProfile, brandName, isPlainPost, isBrandedAdminPost]);

  const getAdvertiserName = useCallback((_adItem: Ad): string => {
    return brandName;
  }, [brandName]);

  const actionButtons = useMemo(() => {
    if (isPlainPost) return [];
    const allowAllAdminBranded = Boolean(ad.is_admin_post || isBrandedAdminPost);
    return [
      "action_phone",
      "action_whatsapp",
      "action_email",
      "action_website",
      "action_ios",
      "action_android",
      "action_watch_now",
      ...(guardedAd.ad_action_buttons?.includes("read_more") ||
      (isLongTextAd && (allowAllAdminBranded || isCtaButtonAllowedForCategory(guardedAd.ad_type, "read_more")))
        ? ["action_read_more"]
        : []),
    ].filter((key) => {
      const btn = key.replace("action_", "");
      if (!allowAllAdminBranded && !isCtaButtonAllowedForCategory(guardedAd.ad_type, btn)) return false;
      return key === "action_read_more" || guardedAd[key as keyof Ad];
    }) as string[];
  }, [guardedAd, isLongTextAd, isPlainPost, ad.is_admin_post, isBrandedAdminPost]);

  const isVerified = useMemo(() => {
    return seenAds.includes(ad.id) || isOwner || isPlatformPost;
  }, [seenAds, ad.id, isOwner, isPlatformPost]);

  const isProcessing = useMemo(() => processingAds.includes(ad.id), [processingAds, ad.id]);

  const isMutualTarget = useMemo(() => {
    if (ad.is_mutual_target === true) return true;
    return (ad.mutual_targets ?? [])
      .map((e: string) => e.toLowerCase())
      .includes(userEmail.toLowerCase());
  }, [ad.is_mutual_target, ad.mutual_targets, userEmail]);

  const isAlreadyMutual = useMemo(() => {
    if (ad.is_mutual === true) return true;
    return (viewerProfile?.mutuals ?? [])
      .map((m: string) => m.toLowerCase())
      .includes((ad.user_email ?? "").toLowerCase());
  }, [ad.is_mutual, viewerProfile?.mutuals, ad.user_email]);

  const isSuspended = useMemo(() => {
    return viewerProfile?.suspended_until
      ? new Date(viewerProfile.suspended_until).getTime() > Date.now()
      : false;
  }, [viewerProfile?.suspended_until]);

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

  return (
    <div
      ref={cardRef}
      key={ad.id}
      className={`${styles.card} ${isPlainPost ? styles.cardPlainAnnouncement : ""} ${isDismissing ? styles.cardDismissing : ""} ${showThreeDotMenu ? styles.cardMenuOpen : ""}`}
      style={{ ...style, position: "relative", zIndex: showThreeDotMenu ? 99999 : 1, overflow: "visible" }}
      onMouseEnter={hasVideoMedia ? preloadFullscreenVideoPlayer : undefined}
      onTouchStart={hasVideoMedia ? preloadFullscreenVideoPlayer : undefined}
      data-post-style={normalizedPostStyle}
    >
      {/* Left Column: Avatar (hidden for plain admin announcements) */}
      {!isPlainPost && (
        <div className={styles.avatarCol}>
          <AdvertiserHoverCard
            profile={advertiserProfile}
            customName={effectiveCustomBrandName}
            customHandle={isBrandedAdminPost && !ad.custom_sponsor_handle ? undefined : ad.custom_sponsor_handle}
            customLogo={effectiveCustomLogo}
            isPlatformPost={isPlatformPost}
            userEmail={ad.user_email}
          >
            <div className={styles.avatar}>
              <Avatar
                src={effectiveCustomLogo || advertiserProfile?.profileImage}
                name={brandName}
                email={ad.user_email}
                size={40}
                alt={brandName}
                gender={advertiserProfile?.gender || (ad as any).gender || null}
              />
            </div>
          </AdvertiserHoverCard>
        </div>
      )}

      {/* Right Column: Post / Ad Content */}
      <div className={styles.contentCol}>
        {/* Header Information (hidden for plain admin announcements) */}
        {!isPlainPost && (
          <div className={styles.tweetHeader}>
            <div className={styles.headerLeft}>
              <AdvertiserHoverCard
                profile={advertiserProfile}
                customName={effectiveCustomBrandName}
                customHandle={isBrandedAdminPost && !ad.custom_sponsor_handle ? undefined : ad.custom_sponsor_handle}
                customLogo={effectiveCustomLogo}
                isPlatformPost={isPlatformPost}
                userEmail={ad.user_email}
              >
                <div className={styles.sponsorNameWrapper}>
                  <span className={styles.sponsorName}>{getAdvertiserName(ad)}</span>
                  {Boolean(
                    isPlatformPost ||
                      isProfileMonetizedBadgeEligible(
                        advertiserProfile
                          ? { ...advertiserProfile, email: advertiserProfile.email || ad.user_email }
                          : ad.user_email
                            ? { email: ad.user_email }
                            : null
                      )
                  ) && (
                    <VerifiedBadge size={14} title="Verified Account" />
                  )}
                  {brandHandle && (
                    <span className={styles.sponsorHandle}>{brandHandle}</span>
                  )}
                </div>
              </AdvertiserHoverCard>
              {(ad.is_ai_content || (ad as any).is_ai || (ad as any).isAiContent) && (
                <AiContentTag />
              )}
            </div>

            <div className={styles.headerRightContainer}>
              <span className={styles.sponsorLabel}>
                {(() => {
                  if (isMutualTarget || isAlreadyMutual) return "Mutual Ad";
                  const category = (ad.ad_type || (Array.isArray(ad.industry) ? ad.industry[0] : ad.industry) || "").toLowerCase();
                  if (category === "politics") return "Politics Ad";
                  if (category === "creators_and_artist") return "Creators & Artist Ad";
                  if (category === "religion") return "Religious Ad";
                  return "Ad";
                })()}
              </span>

              {/* Three Dot Options Menu */}
              <AdOptionsMenu
                adId={ad.id}
                advertiserEmail={ad.publisher_key || ad.user_email}
                showThreeDotMenu={showThreeDotMenu}
                onToggleMenu={handleToggleMenu}
                onDismiss={handleDismiss}
                onShowToast={showToast}
              />
            </div>
          </div>
        )}

        {/* Optional Title for Plain Announcements */}
        {isPlainPost && ad.title && (
          <h4 className={styles.plainAnnouncementTitle}>{ad.title}</h4>
        )}

        {/* Product Name & Description (if product sales & not plain post) */}
        {!isPlainPost && ad.ad_type === "product_sales" && (
          <>
            {ad.product_name && <h4 className={styles.productNameTitle}>{ad.product_name}</h4>}
            {ad.ad_content && (
              <p className={styles.productDescriptionText}>
                {ad.ad_content.trim().charAt(0).toUpperCase() + ad.ad_content.trim().slice(1)}
              </p>
            )}
          </>
        )}

        {/* Content Message (if NOT product sales, or if plain announcement) */}
        {(isPlainPost || ad.ad_type !== "product_sales") && (
          <p
            className={`${styles.adText} ${!isPlainPost && (canOpenTextReader || mediaUrls.length > 0) ? styles.adTextClickable : ""}`}
            onClick={(e) => {
              if (isPlainPost) return;
              if (canOpenTextReader) {
                e.stopPropagation();
                openTextReader();
                handleCtaClick("read_more");
              } else if (mediaUrls.length > 0) {
                e.stopPropagation();
                openLightbox(0);
              }
            }}
            title={!isPlainPost ? (canOpenTextReader ? "Click to read full post" : mediaUrls.length > 0 ? "Click to view media" : undefined) : undefined}
          >
            {!isPlainPost && formattedAdContent.length > 220 && !isExpanded
              ? `${formattedAdContent.slice(0, 220)}...`
              : formattedAdContent}
            {!isPlainPost && (formattedAdContent.length > 220 || ad.ad_action_buttons?.includes("read_more")) && (
              <button
                type="button"
                className={styles.inlineReadMoreBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  openTextReader();
                  handleCtaClick("read_more");
                }}
              >
                Read more
              </button>
            )}
          </p>
        )}

        {/* Media Section */}
        <MediaCarousel
          adMedia={ad.ad_media}
          hlsUrl={ad.hls_url}
          isCardVisible={isCardVisible && lightboxIndex === null && !isTextReaderOpen}
          isPreloadWarm={isPreloadWarm}
          isMuted={isMuted}
          onToggleMute={handleToggleMute}
          onMediaClick={openLightbox}
        />

        {/* Interactive Social Poll Card */}
        {hasPoll && (
          <div className={styles.pollCard} role="group" aria-label={ad.poll_question || "Interactive poll"}>
            {ad.poll_question && (
              <p className={styles.pollQuestion}>{ad.poll_question}</p>
            )}
            <div className={styles.pollOptionsList}>
              {pollOptions.map((optionLabel, idx) => {
                const showResults = hasVotedPoll || isOwner;
                if (!showResults) {
                  return (
                    <button
                      key={`poll-opt-${ad.id}-${idx}`}
                      type="button"
                      className={styles.pollOptionBtn}
                      disabled={isVotingPoll}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handlePollVote(idx);
                      }}
                    >
                      <span>{optionLabel}</span>
                    </button>
                  );
                }

                const voteCount = localPollCounts[idx] || 0;
                const pct =
                  localPollTotal > 0 ? Math.round((voteCount / localPollTotal) * 100) : 0;
                const isSelected = localUserVote === idx;

                return (
                  <div
                    key={`poll-res-${ad.id}-${idx}`}
                    className={`${styles.pollResultRow} ${
                      isSelected ? styles.pollResultRowSelected : ""
                    }`}
                  >
                    <div
                      className={`${styles.pollResultFill} ${
                        isSelected ? styles.pollResultFillSelected : ""
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                    <div className={styles.pollResultContent}>
                      <div className={styles.pollOptionLabelGroup}>
                        <span
                          className={`${styles.pollOptionLabelText} ${
                            isSelected ? styles.pollOptionLabelTextSelected : ""
                          }`}
                        >
                          {optionLabel}
                        </span>
                        {isSelected && (
                          <span className={styles.pollSelectedCheck} title="Your vote">
                            <Check size={10} strokeWidth={3} />
                          </span>
                        )}
                      </div>
                      <span className={styles.pollPercentText}>{pct}%</span>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className={styles.pollFooterMeta}>
              <span>
                {localPollTotal.toLocaleString()}{" "}
                {localPollTotal === 1 ? "vote" : "votes"}
              </span>
              <span>
                {hasVotedPoll
                  ? "Vote recorded"
                  : isOwner
                  ? "Live poll results"
                  : "Tap an option to vote"}
              </span>
            </div>
          </div>
        )}

        {/* Action bar (hidden for plain admin announcements) */}
        {!isPlainPost && (
          <AdCardActionBar
            ad={guardedAd}
            userEmail={userEmail}
            brandName={brandName}
            targetLink={targetLink}
            actionButtons={actionButtons}
            isPlatformPost={isPlatformPost}
            isOwner={isOwner}
            isVerified={isVerified}
            isMutualTarget={isMutualTarget}
            isAlreadyMutual={isAlreadyMutual}
            viewerProfile={viewerProfile}
            isProcessing={isProcessing}
            isSuspended={isSuspended}
            seenAds={seenAds}
            earnedAds={earnedAds}
            hasPoll={hasPoll}
            hasVotedPoll={hasVotedPoll}
            activeAction={activeAction}
            successAction={successAction}
            interactionSecondsLeft={interactionSecondsLeft}
            setInteractionSecondsLeft={setInteractionSecondsLeft}
            interactionStage={interactionStage}
            setInteractionStage={setInteractionStage}
            isTextReaderOpen={isTextReaderOpen}
            setIsTextReaderOpen={setIsTextReaderOpen}
            handleAction={handleAction}
            handleCtaClick={handleCtaClick}
            onMarkSeen={onMarkSeen}
            onAdEarn={onAdEarn}
            onAdMutual={onAdMutual}
            onShare={onShare}
            showToast={showToast}
            getIcon={getIcon}
            getHref={getHref}
          />
        )}
      </div>

      {/* X (Twitter)-Style Media Lightbox: Modal on Desktop, Full-Screen on Mobile */}
      {lightboxIndex !== null && mediaUrls[lightboxIndex] && (
        <AdMediaLightboxModal
          ad={guardedAd}
          userEmail={userEmail}
          brandName={brandName}
          targetLink={targetLink}
          actionButtons={actionButtons}
          isPlatformPost={isPlatformPost}
          isOwner={isOwner}
          isMutualTarget={isMutualTarget}
          isAlreadyMutual={isAlreadyMutual}
          viewerProfile={viewerProfile}
          isProcessing={isProcessing}
          isSuspended={isSuspended}
          seenAds={seenAds}
          hasPoll={hasPoll}
          hasVotedPoll={hasVotedPoll}
          activeAction={activeAction}
          successAction={successAction}
          interactionSecondsLeft={interactionSecondsLeft}
          setInteractionSecondsLeft={setInteractionSecondsLeft}
          interactionStage={interactionStage}
          setInteractionStage={setInteractionStage}
          handleAction={handleAction}
          onMarkSeen={onMarkSeen}
          onAdEarn={onAdEarn}
          onAdMutual={onAdMutual}
          onShare={onShare}
          handleCtaClick={handleCtaClick}
          handleDismiss={handleDismiss}
          showToast={showToast}
          getHref={getHref}
          getIcon={getIcon}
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

      {/* X (Twitter)-Style Long-Form Text Reader: Modal on Desktop, Full-Screen on Mobile */}
      {isTextReaderOpen && (
        <AdTextReaderModal
          ad={guardedAd}
          userEmail={userEmail}
          brandName={brandName}
          targetLink={targetLink}
          actionButtons={actionButtons}
          isPlatformPost={isPlatformPost}
          isOwner={isOwner}
          isMutualTarget={isMutualTarget}
          isAlreadyMutual={isAlreadyMutual}
          viewerProfile={viewerProfile}
          isProcessing={isProcessing}
          isSuspended={isSuspended}
          seenAds={seenAds}
          hasPoll={hasPoll}
          hasVotedPoll={hasVotedPoll}
          activeAction={activeAction}
          successAction={successAction}
          interactionSecondsLeft={interactionSecondsLeft}
          setInteractionSecondsLeft={setInteractionSecondsLeft}
          interactionStage={interactionStage}
          setInteractionStage={setInteractionStage}
          handleAction={handleAction}
          onMarkSeen={onMarkSeen}
          onAdEarn={onAdEarn}
          onAdMutual={onAdMutual}
          onShare={onShare}
          handleCtaClick={handleCtaClick}
          handleDismiss={handleDismiss}
          showToast={showToast}
          getHref={getHref}
          getIcon={getIcon}
          isTextReaderClosing={isTextReaderClosing}
          closeTextReader={closeTextReader}
          adWordCount={adWordCount}
          showReaderMenu={showReaderMenu}
          setShowReaderMenu={setShowReaderMenu}
          advertiserProfile={advertiserProfile}
          formattedAdContent={formattedAdContent}
          formatTimestamp={formatTimestamp}
        />
      )}
    </div>
  );
}

const MemoizedAdCard = attachAdCardSlots(React.memo(AdCard));

export default MemoizedAdCard;
