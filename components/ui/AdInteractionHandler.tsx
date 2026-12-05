"use client";

import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Eye, Coins, UserPlus, Lock, Loader2, ArrowRight, RefreshCw, ShieldAlert } from "lucide-react";
import styles from "./AdCard.module.css";
import EarningCooldownNotice from "./EarningCooldownNotice";

import { Ad } from "./AdCard";
import { EarnOutcome, InteractionData } from "@/lib/hooks/useFeedActions";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import { KinematicsCollector } from "./KinematicsCollector";
import { KinematicVector } from "@/lib/security/kinematicsEvaluator";

const MAX_POH_RETRIES_PER_AD = 2;
const MAX_SHARED_VIEW_START_ENTRIES = 200;
const perAdPohStatusMap = new Map<
  string,
  { retries: number; intercepted: boolean; message?: string }
>();
const sharedViewStartMap = new Map<
  string,
  { adId: string; viewStartedAt: number; viewToken: string }
>();
function setSharedViewStart(
  cacheKey: string,
  entry: { adId: string; viewStartedAt: number; viewToken: string }
) {
  if (!sharedViewStartMap.has(cacheKey) && sharedViewStartMap.size >= MAX_SHARED_VIEW_START_ENTRIES) {
    const oldestKey = sharedViewStartMap.keys().next().value;
    if (oldestKey !== undefined) sharedViewStartMap.delete(oldestKey);
  }
  sharedViewStartMap.set(cacheKey, entry);
}

interface AdInteractionHandlerProps {
  ad: Ad;
  userEmail: string;
  isPlatformPost: boolean;
  isMutualTarget: boolean;
  isAlreadyMutual: boolean;
  viewerProfile: {
    balance: number;
    mutual_count: number;
    mutuals: string[];
    monetized: boolean | string | null;
    monetization_clicks?: number | string | null;
    has_cancelled_monetization?: boolean | string | null;
    monetization_disabled?: boolean | null;
    email?: string | null;
    is_career?: boolean | null;
    is_affiliate?: boolean | null;
    affiliate_role?: string | null;
    suspended_until?: string | null;
    cooldown_until?: string | null;
    cooldown_type?: "pacing_15m" | "review_hours" | null;
  } | null;
  isProcessing: boolean;
  isSuspended: boolean;
  successAction: "seen" | "earn" | "mutual" | null;
  activeAction: "seen" | "earn" | "mutual" | null;
  handleAction: (type: "seen" | "earn" | "mutual", fn: () => Promise<boolean>) => Promise<void>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  brandName: string;
  targetLink: string;
  forceInView?: boolean;
  hasPoll?: boolean;
  hasVotedPoll?: boolean;
  externalSecondsLeft?: number;
  onSecondsLeftChange?: React.Dispatch<React.SetStateAction<number>>;
  externalStage?: "countdown" | "challenge" | "unlocked";
  onStageChange?: React.Dispatch<React.SetStateAction<"countdown" | "challenge" | "unlocked">>;
}

type ChallengeType = "swipe" | "hold" | "tap";

// Shared pooled IntersectionObserver (per scroll root) & passive fast-scroll velocity monitor (0 per-card observer overhead)
const interactionObserverCallbacks = new WeakMap<Element, (inView: boolean) => void>();
const sharedInteractionObserversByRoot = new Map<Element | null, IntersectionObserver>();
let lastFastScrollTimestamp = 0;
let scrollMonitorAttached = false;
let lastScrollYPos = 0;
let lastScrollTimeMs = 0;

function ensureFastScrollMonitor() {
  if (scrollMonitorAttached || typeof window === "undefined") return;
  scrollMonitorAttached = true;
  lastScrollYPos = window.scrollY;
  lastScrollTimeMs = Date.now();
  const handleAnyScroll = (e?: Event) => {
    const now = Date.now();
    const dt = Math.max(1, now - lastScrollTimeMs);
    const targetEl = e?.target as HTMLElement | Document | null;
    const currentPos =
      targetEl && "scrollTop" in targetEl && typeof targetEl.scrollTop === "number"
        ? targetEl.scrollTop
        : window.scrollY;
    const dy = Math.abs(currentPos - lastScrollYPos);
    // > 1.2 px/ms (~1200 px/sec) indicates active fast-scroll / fling
    if (dt <= 120 && dy / dt > 1.2) {
      lastFastScrollTimestamp = now;
    }
    lastScrollYPos = currentPos;
    lastScrollTimeMs = now;
  };
  document.addEventListener("scroll", handleAnyScroll, { passive: true, capture: true });
}

function getSharedInteractionObserver(root: Element | null = null): IntersectionObserver | null {
  if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") return null;
  ensureFastScrollMonitor();
  let observer = sharedInteractionObserversByRoot.get(root);
  if (!observer) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const isVisibleEnough =
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.5 || entry.intersectionRect.height >= 20);
          interactionObserverCallbacks.get(entry.target)?.(isVisibleEnough);
        }
      },
      { root, threshold: [0, 0.25, 0.5, 0.65] }
    );
    sharedInteractionObserversByRoot.set(root, observer);
  }
  return observer;
}

export default function AdInteractionHandler({
  ad,
  userEmail: _userEmail,
  isPlatformPost,
  isMutualTarget,
  isAlreadyMutual,
  viewerProfile,
  isProcessing,
  isSuspended,
  successAction,
  activeAction,
  handleAction,
  onMarkSeen,
  onAdEarn,
  onAdMutual,
  forceInView = false,
  hasPoll,
  hasVotedPoll,
  externalSecondsLeft,
  onSecondsLeftChange,
  externalStage,
  onStageChange,
}: AdInteractionHandlerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [localSecondsLeft, setLocalSecondsLeft] = useState(16);
  const [bonusSecondsLeft, setBonusSecondsLeft] = useState(16);
  const bonusTimerCancelled = useRef(false);
  const [observedInView, setObservedInView] = useState(false);
  const [tabVisible, setTabVisible] = useState(true);
  const [localStage, setLocalStage] = useState<"countdown" | "challenge" | "unlocked">("countdown");
  const [pohRetryCount, setPohRetryCount] = useState<number>(() =>
    ad?.id ? perAdPohStatusMap.get(ad.id)?.retries ?? 0 : 0
  );
  const [fraudIntercepted, setFraudIntercepted] = useState<boolean>(() =>
    ad?.id ? Boolean(perAdPohStatusMap.get(ad.id)?.intercepted) : false
  );
  const [pohNotice, setPohNotice] = useState<string | null>(() =>
    ad?.id ? perAdPohStatusMap.get(ad.id)?.message ?? null : null
  );
  const [pollGateForced, setPollGateForced] = useState(false);

  const derivedHasPoll = useMemo(() => {
    if (typeof hasPoll === "boolean") return hasPoll;
    if (Array.isArray(ad?.poll_options)) {
      return ad.poll_options.filter((opt) => String(opt || "").trim().length > 0).length >= 2;
    }
    return false;
  }, [hasPoll, ad?.poll_options]);

  const derivedHasVotedPoll = useMemo(() => {
    if (typeof hasVotedPoll === "boolean") return hasVotedPoll;
    return typeof ad?.user_poll_vote === "number" && ad.user_poll_vote >= 0;
  }, [hasVotedPoll, ad?.user_poll_vote]);

  useEffect(() => {
    if (derivedHasVotedPoll) {
      setPollGateForced(false);
    }
  }, [derivedHasVotedPoll]);

  const isMonetizedUser = viewerProfile
    ? computeEffectiveMonetizationStatus({
        email: viewerProfile.email ?? _userEmail,
        monetized: viewerProfile.monetization_disabled ? "no" : viewerProfile.monetized,
        monetization_clicks: viewerProfile.monetization_clicks,
        has_cancelled_monetization: viewerProfile.has_cancelled_monetization,
        is_career: viewerProfile.is_career,
        is_affiliate: viewerProfile.is_affiliate,
        affiliate_role: viewerProfile.affiliate_role,
      }).isMonetized
    : false;

  const requiresPollVote =
    isMonetizedUser &&
    !isMutualTarget &&
    ((derivedHasPoll && !derivedHasVotedPoll) || pollGateForced);

  const secondsLeft = externalSecondsLeft !== undefined ? externalSecondsLeft : localSecondsLeft;
  const setSecondsLeft = onSecondsLeftChange || setLocalSecondsLeft;
  const stage = externalStage !== undefined ? externalStage : localStage;
  const setStage = onStageChange || setLocalStage;
  const inView = forceInView || observedInView;

  const resolvedViewerEmail = (_userEmail || (viewerProfile as any)?.email || "").toLowerCase().trim();
  const isOwner = Boolean(
    ad?.is_own_ad === true ||
      (resolvedViewerEmail && ad?.user_email && ad.user_email.toLowerCase().trim() === resolvedViewerEmail)
  );

  const isCooldownActive = useMemo(() => {
    if (viewerProfile?.cooldown_until) {
      return new Date(viewerProfile.cooldown_until).getTime() > Date.now();
    }
    return isSuspended;
  }, [viewerProfile?.cooldown_until, isSuspended]);

  const activeCooldownUntil = viewerProfile?.cooldown_until || viewerProfile?.suspended_until || null;
  const activeCooldownType = viewerProfile?.cooldown_type || (isSuspended ? "review_hours" : "pacing_15m");

  // Challenge State
  const [challengeType, setChallengeType] = useState<ChallengeType>("swipe");
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [holdProgress, setHoldProgress] = useState(0);
  const holdProgressRef = useRef(0);
  const [tapCount, setTapCount] = useState(0);
  const tapCountRef = useRef(0);
  const lastTapTime = useRef<number>(0);
  const isHolding = useRef(false);
  const holdInterval = useRef<NodeJS.Timeout | null>(null);
  const isDragging = useRef(false);
  const startX = useRef(0);
  const trackRef = useRef<HTMLDivElement>(null);
  const kinematicsRef = useRef<KinematicsCollector>(new KinematicsCollector());
  const recordedTelemetryRef = useRef<KinematicVector[]>([]);
  const holdCoords = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  // 1. Pooled Intersection Observer (root-aware for scrollable <main> or window viewport)
  useEffect(() => {
    if (forceInView) {
      setObservedInView(true);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
        typeof window !== "undefined" &&
        window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
        candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    const observer = getSharedInteractionObserver(isScrollable ? candidateRoot : null);
    if (!observer) {
      setObservedInView(true);
      return;
    }

    interactionObserverCallbacks.set(el, setObservedInView);
    observer.observe(el);

    return () => {
      interactionObserverCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [forceInView]);

  // Dynamic Scroll-Away Seen Registration & Per-Card Viewport Start Verification
  const isAutoSeenTriggered = useRef(false);
  const viewStartDataRef = useRef<{ adId: string; viewStartedAt: number; viewToken: string } | null>(null);
  const viewStartInFlightRef = useRef<Promise<{ adId: string; viewStartedAt: number; viewToken: string } | null> | null>(null);

  const VIEW_START_DEBOUNCE_MS = 2500;

  const adId = ad?.id;
  const adToken = ad?.verification_token || (ad as any)?._token || "";
  const adServedAt = ad?.served_at || (ad as any)?._served_at || "";

  const ensureViewStarted = useCallback(
    async (debounceMs = 0) => {
      if (isPlatformPost || isOwner || !adId) return null;
      const cacheKey = `${adId}:${adServedAt}`;
      if (viewStartDataRef.current && viewStartDataRef.current.adId === adId) {
        return viewStartDataRef.current;
      }
      const sharedEntry = adServedAt ? sharedViewStartMap.get(cacheKey) : undefined;
      if (sharedEntry && sharedEntry.adId === adId) {
        viewStartDataRef.current = sharedEntry;
        return sharedEntry;
      }
      if (viewStartInFlightRef.current) {
        return viewStartInFlightRef.current;
      }

      if (!adToken || !adServedAt) return null;

      const task = (async () => {
        try {
          const res = await fetch("/api/feed/view-start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              adId,
              token: adToken,
              servedAt: adServedAt,
              ...(debounceMs > 0 ? { debounceMs } : {}),
            }),
          });
          if (!res.ok) return null;
          const data = await res.json().catch(() => null);
          if (data?.success && data?.viewToken && data?.viewStartedAt) {
            const entry = {
              adId,
              viewStartedAt: Number(data.viewStartedAt),
              viewToken: String(data.viewToken),
            };
            viewStartDataRef.current = entry;
            setSharedViewStart(cacheKey, entry);
            return entry;
          }
        } catch {}
        return null;
      })();

      viewStartInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (viewStartInFlightRef.current === task) {
          viewStartInFlightRef.current = null;
        }
      }
    },
    [adId, adToken, adServedAt, isPlatformPost, isOwner]
  );

  useEffect(() => {
    setBonusSecondsLeft(16);
    bonusTimerCancelled.current = false;
    isAutoSeenTriggered.current = false;
    hasTakenAction.current = false;
    if (viewStartDataRef.current && viewStartDataRef.current.adId !== ad.id) {
      viewStartDataRef.current = null;
    }
    viewStartInFlightRef.current = null;
    const savedStatus = ad?.id ? perAdPohStatusMap.get(ad.id) : undefined;
    setPohRetryCount(savedStatus?.retries ?? 0);
    setFraudIntercepted(Boolean(savedStatus?.intercepted));
    setPohNotice(savedStatus?.message ?? null);
    setPollGateForced(false);
  }, [ad.id]);

  useEffect(() => {
    if (typeof window === "undefined" || !ad?.id) return;
    const onEarnStatus = (e: Event) => {
      const detail = (e as CustomEvent<{
        adId?: string;
        code?: string;
        message?: string;
        retryAttempt?: number;
      }>).detail;
      if (!detail || detail.adId !== ad.id) return;
      if (detail.code === "FRAUD_INTERCEPTED") {
        perAdPohStatusMap.set(ad.id, {
          retries: MAX_POH_RETRIES_PER_AD,
          intercepted: true,
          message: detail.message,
        });
        setPohRetryCount(MAX_POH_RETRIES_PER_AD);
        setFraudIntercepted(true);
        setPohNotice(detail.message || "Earn blocked: interaction intercepted.");
      } else if (detail.code === "POH_RETRY") {
        const nextRetry = Math.min(
          MAX_POH_RETRIES_PER_AD,
          typeof detail.retryAttempt === "number" ? detail.retryAttempt : (perAdPohStatusMap.get(ad.id)?.retries ?? 0) + 1
        );
        perAdPohStatusMap.set(ad.id, {
          retries: nextRetry,
          intercepted: false,
          message: detail.message,
        });
        setPohRetryCount(nextRetry);
        setPohNotice(detail.message || null);
      }
    };
    window.addEventListener("xea:ad-earn-status", onEarnStatus);
    return () => window.removeEventListener("xea:ad-earn-status", onEarnStatus);
  }, [ad.id]);

  // Mint per-card viewStartedAt + viewToken only after a 2.5s scroll debounce
  // so rapid feed scrolling triggers zero /api/feed/view-start calls.
  useEffect(() => {
    if (isPlatformPost || isOwner || !inView || !tabVisible) return;
    if (viewStartDataRef.current?.adId === ad.id) return;

    const timer = setTimeout(() => {
      void ensureViewStarted(VIEW_START_DEBOUNCE_MS);
    }, VIEW_START_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [ad.id, isPlatformPost, isOwner, inView, tabVisible, ensureViewStarted]);
  const hasTakenAction = useRef(false);

  // Auto-register seen when user unlocks interaction buttons but scrolls away without clicking
  useEffect(() => {
    if (
      !isPlatformPost &&
      !isOwner &&
      stage === "unlocked" &&
      !inView &&
      !activeAction &&
      !successAction &&
      !hasTakenAction.current &&
      !isAutoSeenTriggered.current
    ) {
      isAutoSeenTriggered.current = true;
      hasTakenAction.current = true;
      onMarkSeen(ad).catch((err) => console.warn("Auto seen on scroll away failed:", err));
    }
  }, [stage, inView, activeAction, successAction, ad, onMarkSeen]);

  // Unmount fallback: if user navigates or unmounts while in 'unlocked' stage without action
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const activeActionRef = useRef(activeAction);
  activeActionRef.current = activeAction;
  const successActionRef = useRef(successAction);
  successActionRef.current = successAction;
  const adRef = useRef(ad);
  adRef.current = ad;
  const onMarkSeenRef = useRef(onMarkSeen);
  onMarkSeenRef.current = onMarkSeen;
  const isPlatformPostRef = useRef(isPlatformPost);
  isPlatformPostRef.current = isPlatformPost;
  const isOwnerRef = useRef(isOwner);
  isOwnerRef.current = isOwner;

  useEffect(() => {
    return () => {
      if (holdInterval.current) {
        clearInterval(holdInterval.current);
      }
      if (
        !isPlatformPostRef.current &&
        !isOwnerRef.current &&
        stageRef.current === "unlocked" &&
        !activeActionRef.current &&
        !successActionRef.current &&
        !hasTakenAction.current &&
        !isAutoSeenTriggered.current
      ) {
        isAutoSeenTriggered.current = true;
        hasTakenAction.current = true;
        onMarkSeenRef.current(adRef.current).catch((err) =>
          console.warn("Auto seen on unmount failed:", err)
        );
      }
    };
  }, []);

  // 2. Tab visibility tracking
  useEffect(() => {
    const handleVisibility = () => {
      setTabVisible(document.visibilityState === "visible");
    };

    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  // 3. Countdown timer (pauses cleanly during fast-scroll flings and automatically resumes)
  useEffect(() => {
    if (isPlatformPost || isOwner || stage !== "countdown") return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    const scheduleTick = (delayMs: number) => {
      timer = setTimeout(() => {
        if (cancelled) return;
        if (Date.now() - lastFastScrollTimestamp < 250) {
          scheduleTick(300);
          return;
        }
        setSecondsLeft((prev) => Math.max(0, prev - 1));
      }, delayMs);
    };

    if (inView && tabVisible && secondsLeft > 0) {
      scheduleTick(1000);
    } else if (secondsLeft === 0) {
      const types: ChallengeType[] = ["swipe", "hold", "tap"];
      const randomType = types[Math.floor(Math.random() * types.length)];
      setChallengeType(randomType);
      setStage("challenge");
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isPlatformPost, isOwner, inView, tabVisible, secondsLeft, stage, setSecondsLeft, setStage]);

  useEffect(() => {
    if (stage !== "challenge" || challengeType !== "swipe") return;
    const handleGlobalUp = () => handleSwipeEnd();
    window.addEventListener("mouseup", handleGlobalUp);
    window.addEventListener("touchend", handleGlobalUp, { passive: true });
    return () => {
      window.removeEventListener("mouseup", handleGlobalUp);
      window.removeEventListener("touchend", handleGlobalUp);
    };
  }, [stage, challengeType]);

  // Dynamic attention bonus timer (scales earning share from 51% base to 85% max over 16 seconds)
  useEffect(() => {
    if (
      isPlatformPost ||
      isOwner ||
      fraudIntercepted ||
      stage !== "unlocked" ||
      !isMonetizedUser ||
      isCooldownActive ||
      successAction ||
      activeAction ||
      bonusTimerCancelled.current
    ) {
      return;
    }
    if (bonusSecondsLeft <= 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    const scheduleBonusTick = (delayMs: number) => {
      timer = setTimeout(() => {
        if (cancelled) return;
        if (Date.now() - lastFastScrollTimestamp < 250) {
          scheduleBonusTick(300);
          return;
        }
        setBonusSecondsLeft((prev) => Math.max(0, prev - 1));
      }, delayMs);
    };

    if (inView && tabVisible && bonusSecondsLeft > 0) {
      scheduleBonusTick(1000);
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    isPlatformPost,
    isOwner,
    stage,
    fraudIntercepted,
    isMonetizedUser,
    isCooldownActive,
    successAction,
    activeAction,
    inView,
    tabVisible,
    bonusSecondsLeft,
  ]);

  const handleChallengeSuccess = useCallback(() => {
    // Dispatch state update asynchronously to avoid setState-during-render collision
    setTimeout(() => {
      setStage("unlocked");
    }, 0);
  }, [setStage]);

  // Platform ads (from admin) and plain announcements do not show the interaction button
  if (
    isPlatformPost ||
    ad.is_admin_post ||
    String(ad.post_style || "").toLowerCase() === "plain" ||
    !ad.cost_per_impression ||
    Number(ad.cost_per_impression) <= 0 ||
    !ad.impressions ||
    Number(ad.impressions) <= 0
  ) {
    return null;
  }

  const handleRetryChallenge = (options?: { preserveDwellProgress?: boolean }) => {
    isDragging.current = false;
    isHolding.current = false;
    if (holdInterval.current) {
      clearInterval(holdInterval.current);
      holdInterval.current = null;
    }
    setSwipeOffset(0);
    holdProgressRef.current = 0;
    setHoldProgress(0);
    tapCountRef.current = 0;
    setTapCount(0);
    lastTapTime.current = 0;
    kinematicsRef.current.reset();
    recordedTelemetryRef.current = [];
    if (!options?.preserveDwellProgress) {
      setBonusSecondsLeft(16);
    }
    bonusTimerCancelled.current = false;

    const types: ChallengeType[] = ["swipe", "hold", "tap"];
    const otherTypes = types.filter((t) => t !== challengeType);
    const nextType = otherTypes[Math.floor(Math.random() * otherTypes.length)];
    setChallengeType(nextType);
    setStage("challenge");
  };

  // 4. Challenge A: Swipe Handlers
  const handleSwipeStart = (e: React.MouseEvent | React.TouchEvent) => {
    isDragging.current = true;
    const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    const force = "touches" in e && (e.touches[0] as any).force ? (e.touches[0] as any).force : 1.0;
    const isTrusted = "isTrusted" in e ? (e as any).isTrusted : true;
    startX.current = clientX - swipeOffset;
    kinematicsRef.current.start(clientX, clientY, force, "swipe", isTrusted);
  };

  const handleSwipeMove = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isDragging.current || !trackRef.current) return;
    const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    const force = "touches" in e && (e.touches[0] as any).force ? (e.touches[0] as any).force : 1.0;
    kinematicsRef.current.record(clientX, clientY, force);

    const trackWidth = trackRef.current.clientWidth;
    const handleWidth = 34;
    const maxOffset = Math.max(0, trackWidth - handleWidth);

    let newOffset = clientX - startX.current;
    newOffset = Math.max(0, Math.min(newOffset, maxOffset));
    setSwipeOffset(newOffset);

    if (newOffset >= maxOffset * 0.9) {
      isDragging.current = false;
      setSwipeOffset(maxOffset);
      recordedTelemetryRef.current = kinematicsRef.current.finish(clientX, clientY, force);
      handleChallengeSuccess();
    }
  };

  const handleSwipeEnd = () => {
    if (!isDragging.current) return;
    isDragging.current = false;
    kinematicsRef.current.reset();
    setSwipeOffset(0);
  };

  // 5. Challenge B: Hold Handlers
  const startHold = (e?: React.MouseEvent | React.TouchEvent) => {
    if (stage !== "challenge" || challengeType !== "hold") return;
    isHolding.current = true;
    const clientX = e ? ("touches" in e ? e.touches[0].clientX : e.clientX) : 0;
    const clientY = e ? ("touches" in e ? e.touches[0].clientY : e.clientY) : 0;
    const isTrusted = e && "isTrusted" in e ? (e as any).isTrusted : true;
    holdCoords.current = { x: clientX, y: clientY };

    kinematicsRef.current.start(clientX, clientY, 1.0, "hold", isTrusted);
    holdInterval.current = setInterval(() => {
      kinematicsRef.current.record(holdCoords.current.x, holdCoords.current.y);
      holdProgressRef.current = Math.min(100, holdProgressRef.current + 5);
      const currentProgress = holdProgressRef.current;
      setHoldProgress(currentProgress);

      if (currentProgress >= 100) {
        if (holdInterval.current) {
          clearInterval(holdInterval.current);
          holdInterval.current = null;
        }
        isHolding.current = false;
        recordedTelemetryRef.current = kinematicsRef.current.finish(
          holdCoords.current.x,
          holdCoords.current.y
        );
        handleChallengeSuccess();
      }
    }, 50);
  };

  const updateHoldCoords = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isHolding.current) return;
    const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    holdCoords.current = { x: clientX, y: clientY };
  };

  const endHold = () => {
    isHolding.current = false;
    if (holdInterval.current) {
      clearInterval(holdInterval.current);
      holdInterval.current = null;
    }
    holdProgressRef.current = 0;
    setHoldProgress(0);
  };

  // 6. Challenge C: Tap Handlers
  const handleTap = (e?: React.MouseEvent) => {
    const now = Date.now();
    const clientX = e ? e.clientX : 0;
    const clientY = e ? e.clientY : 0;
    const isTrusted = e && "isTrusted" in e ? (e as any).isTrusted : true;

    if (tapCountRef.current === 0) {
      kinematicsRef.current.start(clientX, clientY, 1.0, "tap", isTrusted);
    } else {
      kinematicsRef.current.record(clientX, clientY);
    }

    if (lastTapTime.current > 0) {
      const diff = now - lastTapTime.current;
      if (diff < 100) {
        return;
      }
    }

    lastTapTime.current = now;
    tapCountRef.current += 1;
    const currentTap = tapCountRef.current;
    setTapCount(currentTap);

    if (currentTap >= 3) {
      recordedTelemetryRef.current = kinematicsRef.current.finish(clientX, clientY);
      handleChallengeSuccess();
    }
  };

  const radius = 9;
  const stroke = 2;
  const circumference = 2 * Math.PI * radius;
  const percentage = ((16 - secondsLeft) / 16) * 100;
  const strokeDashoffset = circumference - (percentage / 100) * circumference;

  const bonusElapsed = Math.min(16, Math.max(0, 16 - bonusSecondsLeft));
  const currentShareRate = 0.51 + (bonusElapsed / 16.0) * 0.34;
  const currentPercent = Math.round(currentShareRate * 100);

  if (isPlatformPost || isOwner) {
    return null;
  }

  if (fraudIntercepted) {
    return (
      <div
        ref={containerRef}
        className={styles.interactionContainer}
        data-fraud-intercepted="true"
      >
        <div
          className={styles.cooldownNoticeBox}
          role="status"
          aria-live="polite"
          title={pohNotice || "Verification blocked due to automated or invalid interaction."}
        >
          <span
            className={styles.cooldownNoticeText}
            style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "#ef4444" }}
          >
            <ShieldAlert size={12} aria-hidden="true" />
            <span>Verification blocked</span>
          </span>
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={styles.interactionContainer}>
      {stage !== "unlocked" && requiresPollVote && (
        <button
          type="button"
          className={styles.voteToEarnBtn}
          disabled
          aria-disabled="true"
          title="Vote on the poll to unlock reward verification"
        >
          <Lock size={11} strokeWidth={2} />
          <span>Vote to earn</span>
        </button>
      )}

      {stage === "countdown" && !requiresPollVote && (
        <div className={styles.countdownContainer}>
          <div className={styles.progressRingWrapper}>
            <svg height={(radius + stroke) * 2} width={(radius + stroke) * 2} className={styles.progressRingSvg}>
              <circle
                stroke="rgba(255, 255, 255, 0.12)"
                fill="transparent"
                strokeWidth={stroke}
                r={radius}
                cx={radius + stroke}
                cy={radius + stroke}
              />
              <circle
                stroke="#10b981"
                fill="transparent"
                strokeWidth={stroke}
                strokeDasharray={`${circumference} ${circumference}`}
                style={{ strokeDashoffset, transition: "stroke-dashoffset 0.3s ease" }}
                r={radius}
                cx={radius + stroke}
                cy={radius + stroke}
              />
            </svg>
            <div className={styles.lockIconOverlay}>
              <Lock size={9} className={styles.lockIcon} />
            </div>
          </div>
          <span className={styles.countdownText}>
            {`Verify in ${secondsLeft}s`}
          </span>
        </div>
      )}

      {stage === "challenge" && !requiresPollVote && (
        <div className={styles.challengeContainer}>
          {challengeType === "swipe" && (
            <div
              ref={trackRef}
              className={styles.swipeTrack}
              onMouseMove={handleSwipeMove}
              onTouchMove={handleSwipeMove}
            >
              <div
                style={{ transform: `translateX(${swipeOffset}px)` }}
                className={styles.swipeHandle}
                onMouseDown={handleSwipeStart}
                onTouchStart={handleSwipeStart}
              >
                <ArrowRight size={13} />
              </div>
              <span className={styles.swipeText}>Swipe to Verify</span>
            </div>
          )}

          {challengeType === "hold" && (
            <button
              type="button"
              className={styles.holdBtn}
              onMouseDown={startHold}
              onTouchStart={startHold}
              onMouseMove={updateHoldCoords}
              onTouchMove={updateHoldCoords}
              onMouseUp={endHold}
              onMouseLeave={endHold}
              onTouchEnd={endHold}
            >
              <div
                style={{ width: `${holdProgress}%` }}
                className={styles.holdProgressBar}
              />
              <span className={styles.holdBtnText}>
                {holdProgress > 0 ? "Holding..." : "Hold 2s to Verify"}
              </span>
            </button>
          )}

          {challengeType === "tap" && (
            <button
              type="button"
              className={styles.tapBtn}
              onClick={handleTap}
            >
              <span className={styles.tapBtnText}>
                {tapCount === 0 && "Tap 3x to Verify"}
                {tapCount === 1 && "Tap 2x more"}
                {tapCount === 2 && "Tap 1x more!"}
              </span>
              <div className={styles.tapIndicatorRow}>
                {[1, 2, 3].map((num) => (
                  <div
                    key={num}
                    className={`${styles.tapDot} ${tapCount >= num ? styles.tapDotActive : ""}`}
                  />
                ))}
              </div>
            </button>
          )}

          <button
            type="button"
            className={styles.challengeActionLink}
            onClick={() => handleRetryChallenge({ preserveDwellProgress: pohRetryCount > 0 })}
            title={
              pohNotice
                ? `${pohNotice} (${pohRetryCount}/${MAX_POH_RETRIES_PER_AD})`
                : "Switch verification task"
            }
            aria-label="Switch verification task"
          >
            <RefreshCw size={11} />
          </button>
          {pohRetryCount > 0 && (
            <span
              className={styles.cooldownNoticeText}
              style={{ marginLeft: 4, fontSize: "0.68rem" }}
              title={pohNotice || "Tap or complete the gesture again to refresh verification"}
            >
              Retry {pohRetryCount}/{MAX_POH_RETRIES_PER_AD}
            </span>
          )}
        </div>
      )}

      {stage === "unlocked" && (
        <div className={styles.unlockedRow}>
          {isCooldownActive ? (
            <EarningCooldownNotice
              cooldownUntil={activeCooldownUntil}
              cooldownType={activeCooldownType}
            />
          ) : (
            <>
              {/* Seen Button — visible to both unmonetized and monetized users */}
              <button
                className={`${styles.seenBtn} ${successAction === "seen" ? styles.successBtn : ""}`}
                type="button"
                disabled={isProcessing || !!activeAction || isAutoSeenTriggered.current}
                onClick={() => {
                  bonusTimerCancelled.current = true;
                  hasTakenAction.current = true;
                  handleAction("seen", () => onMarkSeen(ad));
                }}
                title="Mark ad as seen"
              >
                {activeAction === "seen" ? (
                  <>
                    <Loader2 size={11} className={styles.spinner} />
                    <span>Seen...</span>
                  </>
                ) : successAction === "seen" ? (
                  <span>Seen</span>
                ) : (
                  <>
                    <Eye size={11} strokeWidth={2} />
                    <span>Seen</span>
                  </>
                )}
              </button>

              {/* Earn+ Button (or disabled "Vote to earn" gate when poll requires vote) */}
              {requiresPollVote ? (
                <button
                  className={styles.voteToEarnBtn}
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="Vote on the poll to unlock earning"
                >
                  <Lock size={11} strokeWidth={2} />
                  <span>Vote to earn</span>
                </button>
              ) : isMonetizedUser && !isMutualTarget ? (
                <button
                  className={`${styles.earnBtn} ${successAction === "earn" ? styles.successBtn : ""}`}
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered.current}
                  onClick={() => {
                    bonusTimerCancelled.current = true;
                    hasTakenAction.current = true;
                    const finalBonusSecs = 16 - bonusSecondsLeft;
                    handleAction("earn", async () => {
                      const outcomeBox: { current: EarnOutcome | null } = { current: null };
                      const viewEntry = await ensureViewStarted();
                      const success = await onAdEarn(ad, {
                        telemetry: recordedTelemetryRef.current,
                        bonusSeconds: finalBonusSecs,
                        focusDurationSeconds: 16 + finalBonusSecs,
                        viewStartedAt: viewEntry?.viewStartedAt,
                        viewToken: viewEntry?.viewToken,
                        onEarnOutcome: (res) => {
                          outcomeBox.current = res;
                        },
                      });
                      const outcome = outcomeBox.current;
                      if (!success) {
                        if (outcome?.code === "POLL_REQUIRED") {
                          setPollGateForced(true);
                          hasTakenAction.current = false;
                          bonusTimerCancelled.current = false;
                          return false;
                        }
                        if (outcome?.code === "FRAUD_INTERCEPTED") {
                          const msg =
                            outcome.message ||
                            "Earn blocked: automated or invalid interaction detected.";
                          perAdPohStatusMap.set(ad.id, {
                            retries: MAX_POH_RETRIES_PER_AD,
                            intercepted: true,
                            message: msg,
                          });
                          setPohRetryCount(MAX_POH_RETRIES_PER_AD);
                          setFraudIntercepted(true);
                          setPohNotice(msg);
                          return false;
                        }
                        if (outcome?.code === "POH_RETRY") {
                          const nextAttempt =
                            typeof outcome.retryAttempt === "number"
                              ? outcome.retryAttempt
                              : pohRetryCount + 1;
                          if (nextAttempt > MAX_POH_RETRIES_PER_AD) {
                            const blockedMsg =
                              "Earn blocked after maximum verification retries.";
                            perAdPohStatusMap.set(ad.id, {
                              retries: MAX_POH_RETRIES_PER_AD,
                              intercepted: true,
                              message: blockedMsg,
                            });
                            setPohRetryCount(MAX_POH_RETRIES_PER_AD);
                            setFraudIntercepted(true);
                            setPohNotice(blockedMsg);
                            return false;
                          }
                          const retryMsg =
                            outcome.message ||
                            `Please interact again to refresh verification (${nextAttempt}/${MAX_POH_RETRIES_PER_AD}).`;
                          perAdPohStatusMap.set(ad.id, {
                            retries: nextAttempt,
                            intercepted: false,
                            message: retryMsg,
                          });
                          setPohRetryCount(nextAttempt);
                          setPohNotice(retryMsg);
                          hasTakenAction.current = false;
                          // Preserve watch/dwell progress while refreshing the kinematics sample
                          handleRetryChallenge({ preserveDwellProgress: true });
                          return false;
                        }
                        if (outcome?.code === "VIEW_START_REQUIRED") {
                          sharedViewStartMap.delete(`${ad.id}:${adServedAt}`);
                          viewStartDataRef.current = null;
                          hasTakenAction.current = false;
                          bonusTimerCancelled.current = false;
                          return false;
                        }
                        if (
                          outcome?.code !== "ALREADY_EARNED" &&
                          outcome?.code !== "COOLDOWN_ACTIVE" &&
                          outcome?.code !== "USER_SUSPENDED"
                        ) {
                          hasTakenAction.current = false;
                          handleRetryChallenge({ preserveDwellProgress: true });
                        }
                      } else if (ad?.id) {
                        perAdPohStatusMap.delete(ad.id);
                        setPohNotice(null);
                      }
                      return success;
                    });
                  }}
                  title="Claim attention reward"
                >
                  {activeAction === "earn" ? (
                    <>
                      <Loader2 size={11} className={styles.spinner} />
                      <span>Earn...</span>
                    </>
                  ) : successAction === "earn" ? (
                    <span>Earned</span>
                  ) : (
                    <>
                      <Coins size={11} strokeWidth={2} />
                      <span>Earn+</span>
                    </>
                  )}
                </button>
              ) : null}

              {/* Mutual+ Button — visible to both unmonetized and monetized users when not explicitly disabled */}
              {ad.display_mutual_button !== false && !isAlreadyMutual && (
                <button
                  className={
                    viewerProfile && viewerProfile.mutual_count >= 50
                      ? styles.mutualBtnDisabled
                      : `${styles.mutualBtn} ${successAction === "mutual" ? styles.successBtn : ""}`
                  }
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered.current}
                  onClick={() => {
                    bonusTimerCancelled.current = true;
                    hasTakenAction.current = true;
                    if (viewerProfile && viewerProfile.mutual_count >= 50) {
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(
                          new CustomEvent("xea:toast", {
                            detail: { message: "Mutual limit reached (50 max)" },
                          })
                        );
                      }
                    } else {
                      handleAction("mutual", () => onAdMutual(ad));
                    }
                  }}
                  title="Add advertiser to mutuals"
                >
                  {activeAction === "mutual" ? (
                    <>
                      <Loader2 size={11} className={styles.spinner} />
                      <span>Mutual...</span>
                    </>
                  ) : successAction === "mutual" ? (
                    <span>Added</span>
                  ) : (
                    <>
                      <UserPlus size={11} strokeWidth={2} />
                      <span>Mutual+</span>
                    </>
                  )}
                </button>
              )}

              {/* Dynamic Attention Bonus Timer (second 16s countdown): At the end of the row */}
              {isMonetizedUser && !isMutualTarget && (
                bonusSecondsLeft > 0 ? (
                  <div
                    className={styles.bonusTimerPill}
                    title={"Attention timer: " + bonusSecondsLeft + "s"}
                  >
                    <span className={styles.bonusTimerPulseDot} />
                    <span className={styles.bonusTimerText}>{bonusSecondsLeft}s</span>
                  </div>
                ) : (
                  <div
                    className={styles.bonusMaxPill}
                    title="Attention timer completed"
                  >
                    <span className={styles.bonusTimerText}>0s</span>
                  </div>
                )
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
