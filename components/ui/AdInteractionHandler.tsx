"use client";

import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Lock } from "lucide-react";
import styles from "./ad-card/AdCardInteraction.module.css";
import { EarnOutcome } from "@/lib/hooks/useFeedActions";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import {
  hashViewerEmailForStorage,
  registerInMemoryAuthCacheClearer,
} from "@/lib/utils/scopedClientStorage";
import { ATTEND_TIMER_SECONDS, useInteractionChallenges } from "./ad-card/useInteractionChallenges";
import {
  AdInteractionStagesView,
  FraudInterceptedNotice,
} from "./ad-card/AdInteractionStagesView";
import {
  useInteractionEarnEventsAndBonus,
  type AdInteractionHandlerProps,
} from "./ad-card/useInteractionTimers";

const MAX_POH_RETRIES_PER_AD = 2;
const MAX_SHARED_VIEW_START_ENTRIES = 200;
const perAdPohStatusMap = new Map<string, { retries: number; intercepted: boolean; message?: string }>();
const sharedViewStartMap = new Map<string, { adId: string; viewStartedAt: number; viewToken: string }>();

export function buildSharedViewStartKey(
  userEmail: string | null | undefined,
  adId: string,
  adServedAt: string
): string {
  return `${hashViewerEmailForStorage(userEmail)}:${adId}:${adServedAt}`;
}

export function clearSharedViewStartCaches(): void {
  sharedViewStartMap.clear();
  perAdPohStatusMap.clear();
}

registerInMemoryAuthCacheClearer(clearSharedViewStartCaches);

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

const interactionObserverCallbacks = new WeakMap<Element, (inView: boolean) => void>();
const sharedInteractionObserversByRoot = new Map<Element | null, IntersectionObserver>();
let lastFastScrollTimestamp = 0;
let scrollMonitorAttached = false;
let lastScrollYPos = 0;
let lastScrollTimeMs = 0;
const getLastFastScrollTimestamp = () => lastFastScrollTimestamp;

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
  userEmail,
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
  isFocusRevealed = true,
  externalSecondsLeft,
  onSecondsLeftChange,
  externalStage,
  onStageChange,
}: AdInteractionHandlerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [localSecondsLeft, setLocalSecondsLeft] = useState(ATTEND_TIMER_SECONDS);
  const [bonusSecondsLeft, setBonusSecondsLeft] = useState(ATTEND_TIMER_SECONDS);
  const bonusTimerCancelled = useRef(false);
  const [observedInView, setObservedInView] = useState(false);
  const [tabVisible, setTabVisible] = useState(true);
  const [localStage, setLocalStage] = useState<"countdown" | "challenge" | "unlocked">("countdown");
  const pohStatusKey = ad?.id ? `${hashViewerEmailForStorage(userEmail)}:${ad.id}` : "";
  const [pohRetryCount, setPohRetryCount] = useState<number>(() =>
    pohStatusKey ? perAdPohStatusMap.get(pohStatusKey)?.retries ?? 0 : 0
  );
  const [fraudIntercepted, setFraudIntercepted] = useState<boolean>(() =>
    pohStatusKey ? Boolean(perAdPohStatusMap.get(pohStatusKey)?.intercepted) : false
  );
  const [pohNotice, setPohNotice] = useState<string | null>(() =>
    pohStatusKey ? perAdPohStatusMap.get(pohStatusKey)?.message ?? null : null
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
    if (derivedHasVotedPoll) setPollGateForced(false);
  }, [derivedHasVotedPoll]);

  const isMonetizedUser = viewerProfile
    ? computeEffectiveMonetizationStatus({
        email: viewerProfile.email ?? userEmail,
        monetized: viewerProfile.monetization_disabled ? "no" : viewerProfile.monetized,
        monetization_clicks: viewerProfile.monetization_clicks,
        has_cancelled_monetization: viewerProfile.has_cancelled_monetization,
        is_career: viewerProfile.is_career,
        is_affiliate: viewerProfile.is_affiliate,
        affiliate_role: viewerProfile.affiliate_role,
      }).isMonetized
    : false;

  const isMutualAd = Boolean(isMutualTarget || isAlreadyMutual);

  const requiresPollVote =
    isMonetizedUser &&
    !isMutualAd &&
    ((derivedHasPoll && !derivedHasVotedPoll) || pollGateForced);

  const secondsLeft = externalSecondsLeft !== undefined ? externalSecondsLeft : localSecondsLeft;
  const setSecondsLeft = onSecondsLeftChange || setLocalSecondsLeft;
  const rawStage = externalStage !== undefined ? externalStage : localStage;
  // Mutual ads show ONLY the Seen button immediately (no 20s countdown, PoH challenge, or Earn+ button).
  const stage: "countdown" | "challenge" | "unlocked" = isMutualAd ? "unlocked" : rawStage;
  const setStage = onStageChange || setLocalStage;
  const inView = forceInView || observedInView;

  const resolvedViewerEmail = (userEmail || (viewerProfile as any)?.email || "").toLowerCase().trim();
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

  const challenges = useInteractionChallenges({
    stage,
    setStage,
    setBonusSecondsLeft,
    bonusTimerCancelled,
  });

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

  const isAutoSeenTriggered = useRef(false);
  const hasTakenAction = useRef(false);
  const hasBeenInViewRef = useRef(Boolean(forceInView));
  const viewStartDataRef = useRef<{
    adId: string;
    servedAt: string;
    viewStartedAt: number;
    viewToken: string;
  } | null>(null);
  const viewStartInFlightRef = useRef<Promise<{
    adId: string;
    servedAt: string;
    viewStartedAt: number;
    viewToken: string;
  } | null> | null>(null);

  const adId = ad?.id;
  const adToken = ad?.verification_token || (ad as any)?._token || "";
  const adServedAt = String(ad?.served_at || (ad as any)?._served_at || "");

  const ensureViewStarted = useCallback(
    async (debounceMs = 0) => {
      if (isPlatformPost || isOwner || isMutualAd || !isMonetizedUser || !adId) return null;
      const cacheKey = buildSharedViewStartKey(userEmail, adId, adServedAt);
      if (
        viewStartDataRef.current &&
        viewStartDataRef.current.adId === adId &&
        viewStartDataRef.current.servedAt === adServedAt
      ) {
        return viewStartDataRef.current;
      }
      const sharedEntry = adServedAt ? sharedViewStartMap.get(cacheKey) : undefined;
      if (sharedEntry && sharedEntry.adId === adId) {
        const entryWithServed = { ...sharedEntry, servedAt: adServedAt };
        viewStartDataRef.current = entryWithServed;
        return entryWithServed;
      }
      if (viewStartInFlightRef.current) return viewStartInFlightRef.current;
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
              servedAt: adServedAt,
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
        if (viewStartInFlightRef.current === task) viewStartInFlightRef.current = null;
      }
    },
    [userEmail, adId, adToken, adServedAt, isPlatformPost, isOwner, isMutualAd, isMonetizedUser]
  );

  useEffect(() => {
    setBonusSecondsLeft(ATTEND_TIMER_SECONDS);
    bonusTimerCancelled.current = false;
    isAutoSeenTriggered.current = false;
    hasTakenAction.current = false;
    hasBeenInViewRef.current = Boolean(forceInView);
    if (
      viewStartDataRef.current &&
      (viewStartDataRef.current.adId !== ad.id || viewStartDataRef.current.servedAt !== adServedAt)
    ) {
      viewStartDataRef.current = null;
    }
    viewStartInFlightRef.current = null;
    const savedStatus = pohStatusKey ? perAdPohStatusMap.get(pohStatusKey) : undefined;
    setPohRetryCount(savedStatus?.retries ?? 0);
    setFraudIntercepted(Boolean(savedStatus?.intercepted));
    setPohNotice(savedStatus?.message ?? null);
    setPollGateForced(false);
  }, [ad.id, adServedAt, pohStatusKey]);

  useInteractionEarnEventsAndBonus({
    adId: ad.id, pohStatusKey, maxPohRetries: MAX_POH_RETRIES_PER_AD, perAdPohStatusMap,
    setPohRetryCount, setFraudIntercepted, setPohNotice, setTabVisible,
    isPlatformPost, isOwner, isMutualTarget: isMutualAd, fraudIntercepted, stage, isMonetizedUser, isCooldownActive,
    successAction, activeAction, bonusTimerCancelled, bonusSecondsLeft, setBonusSecondsLeft,
    inView, tabVisible, getLastFastScrollTimestamp,
  });

  useEffect(() => {
    if (isPlatformPost || isOwner || isMutualAd || !isMonetizedUser || !isFocusRevealed || !inView || !tabVisible) return;
    if (
      viewStartDataRef.current?.adId === ad.id &&
      viewStartDataRef.current?.servedAt === adServedAt
    ) {
      return;
    }

    void ensureViewStarted(0);
  }, [ad.id, adServedAt, isPlatformPost, isOwner, isMutualAd, isMonetizedUser, isFocusRevealed, inView, tabVisible, ensureViewStarted]);

  const hasEarnButton = Boolean(!isPlatformPost && !isOwner && isMonetizedUser && !isMutualAd);
  const hasEarnButtonRef = useRef(hasEarnButton);
  hasEarnButtonRef.current = hasEarnButton;

  useEffect(() => {
    if (inView) {
      hasBeenInViewRef.current = true;
    }
    // Never auto-mark monetized earnable ads (hasEarnButton === true) as Seen on scroll-away:
    // doing so burns the feed token and frequency cap before the user can click Earn+.
    if (
      !isPlatformPost &&
      !isOwner &&
      !hasEarnButton &&
      stage === "unlocked" &&
      hasBeenInViewRef.current &&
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
  }, [stage, inView, activeAction, successAction, ad, onMarkSeen, isPlatformPost, isOwner, hasEarnButton]);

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
      challenges.clearHoldTimer();
      // Never auto-mark monetized earnable ads (hasEarnButton === true) as Seen on unmount/refresh/virtualizer recycle.
      if (
        !isPlatformPostRef.current &&
        !isOwnerRef.current &&
        !hasEarnButtonRef.current &&
        stageRef.current === "unlocked" &&
        hasBeenInViewRef.current &&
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
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (
      isPlatformPost ||
      isOwner ||
      isMutualAd ||
      !isMonetizedUser ||
      stage !== "countdown" ||
      !isFocusRevealed
    ) {
      return;
    }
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
      challenges.activateRandomChallenge();
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isPlatformPost, isOwner, isMutualAd, isMonetizedUser, isFocusRevealed, inView, tabVisible, secondsLeft, stage, setSecondsLeft, challenges.activateRandomChallenge]);

  const hasCpiMetric = ad.cost_per_impression !== undefined && ad.cost_per_impression !== null;
  const hasImpMetric = ad.impressions !== undefined && ad.impressions !== null;
  if (
    isPlatformPost ||
    isOwner ||
    ad.is_admin_post ||
    String(ad.post_style || "").toLowerCase() === "plain" ||
    (ad.is_platform_post !== false &&
      ((hasCpiMetric && Number(ad.cost_per_impression) <= 0) ||
        (hasImpMetric && Number(ad.impressions) <= 0)))
  ) {
    return null;
  }

  if (fraudIntercepted) {
    return <FraudInterceptedNotice containerRef={containerRef} pohNotice={pohNotice} />;
  }

  const handleEarnClick = () => {
    bonusTimerCancelled.current = true;
    hasTakenAction.current = true;
    const finalBonusSecs = ATTEND_TIMER_SECONDS - bonusSecondsLeft;
    handleAction("earn", async () => {
      const outcomeBox: { current: EarnOutcome | null } = { current: null };
      const viewEntry = await ensureViewStarted();
      if (!viewEntry && !isPlatformPost && adToken) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:toast", {
              detail: { message: "Feed session expired. Please refresh your feed.", type: "warning" },
            })
          );
        }
        hasTakenAction.current = false;
        return false;
      }
      if (viewEntry?.viewStartedAt) {
        const elapsed = Date.now() - viewEntry.viewStartedAt;
        if (elapsed < 18_200) {
          await new Promise((r) => setTimeout(r, Math.min(18_250, Math.max(0, 18_250 - elapsed))));
        }
      }
      const success = await onAdEarn(ad, {
        telemetry: challenges.recordedTelemetryRef.current,
        bonusSeconds: finalBonusSecs,
        focusDurationSeconds: ATTEND_TIMER_SECONDS + finalBonusSecs,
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
          const msg = outcome.message || "Earn blocked: automated or invalid interaction detected.";
          if (pohStatusKey) {
            perAdPohStatusMap.set(pohStatusKey, { retries: MAX_POH_RETRIES_PER_AD, intercepted: true, message: msg });
          }
          setPohRetryCount(MAX_POH_RETRIES_PER_AD);
          setFraudIntercepted(true);
          setPohNotice(msg);
          return false;
        }
        if (outcome?.code === "POH_RETRY") {
          const nextAttempt = typeof outcome.retryAttempt === "number" ? outcome.retryAttempt : pohRetryCount + 1;
          if (nextAttempt > MAX_POH_RETRIES_PER_AD) {
            const blockedMsg = "Earn blocked after maximum verification retries.";
            if (pohStatusKey) {
              perAdPohStatusMap.set(pohStatusKey, { retries: MAX_POH_RETRIES_PER_AD, intercepted: true, message: blockedMsg });
            }
            setPohRetryCount(MAX_POH_RETRIES_PER_AD);
            setFraudIntercepted(true);
            setPohNotice(blockedMsg);
            return false;
          }
          const retryMsg = outcome.message || `Please interact again to refresh verification (${nextAttempt}/${MAX_POH_RETRIES_PER_AD}).`;
          if (pohStatusKey) {
            perAdPohStatusMap.set(pohStatusKey, { retries: nextAttempt, intercepted: false, message: retryMsg });
          }
          setPohRetryCount(nextAttempt);
          setPohNotice(retryMsg);
          hasTakenAction.current = false;
          challenges.handleRetryChallenge({ preserveDwellProgress: true });
          return false;
        }
        if (outcome?.code === "VIEW_START_REQUIRED" || outcome?.code === "INVALID_VIEW_TOKEN") {
          sharedViewStartMap.delete(buildSharedViewStartKey(userEmail, ad.id, adServedAt));
          viewStartDataRef.current = null;
          hasTakenAction.current = false;
          bonusTimerCancelled.current = false;
          void ensureViewStarted(0);
          return false;
        }
        if (outcome?.code === "TOKEN_REPLAYED" || outcome?.code === "TOKEN_EXPIRED") {
          sharedViewStartMap.delete(buildSharedViewStartKey(userEmail, ad.id, adServedAt));
          viewStartDataRef.current = null;
          hasTakenAction.current = false;
          bonusTimerCancelled.current = false;
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("xea:toast", {
                detail: { message: "Session refreshed. Please tap Earn+ after refreshing your feed.", type: "warning" },
              })
            );
          }
          return false;
        }
        if (
          outcome?.code === "ALREADY_EARNED" ||
          outcome?.code === "MUTUAL_AD_NOT_EARNABLE" ||
          outcome?.code === "FREQUENCY_CAP_REACHED" ||
          outcome?.code === "CAMPAIGN_COMPLETED" ||
          outcome?.code === "RETARGET_COOLDOWN" ||
          outcome?.code === "RATE_PACING"
        ) {
          hasTakenAction.current = true;
          bonusTimerCancelled.current = true;
          if (pohStatusKey) perAdPohStatusMap.delete(pohStatusKey);
          return false;
        }
        hasTakenAction.current = false;
        bonusTimerCancelled.current = true;
      } else if (pohStatusKey) {
        perAdPohStatusMap.delete(pohStatusKey);
        setPohNotice(null);
      }
      return success;
    });
  };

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

      <AdInteractionStagesView
        ad={ad} stage={stage} requiresPollVote={requiresPollVote}
        secondsLeft={secondsLeft} bonusSecondsLeft={bonusSecondsLeft}
        challengeType={challenges.challengeType}
        holdProgress={challenges.holdProgress} tapCount={challenges.tapCount}
        pohRetryCount={pohRetryCount}
        maxPohRetries={MAX_POH_RETRIES_PER_AD} pohNotice={pohNotice}
        isCooldownActive={isCooldownActive} activeCooldownUntil={activeCooldownUntil}
        activeCooldownType={activeCooldownType} isMonetizedUser={isMonetizedUser}
        isMutualTarget={isMutualTarget} isAlreadyMutual={isAlreadyMutual}
        mutualCount={viewerProfile?.mutual_count ?? 0} isProcessing={isProcessing}
        activeAction={activeAction} successAction={successAction}
        isAutoSeenTriggered={isAutoSeenTriggered.current}
        onStartHold={(e) => { if (challenges.isHolding.current) return; challenges.startHold(e); }}
        onUpdateHoldCoords={challenges.updateHoldCoords}
        onEndHold={challenges.endHold} onTap={challenges.handleTap}
        onRetryChallenge={() => challenges.handleRetryChallenge({ preserveDwellProgress: pohRetryCount > 0 })}
        onClickSeen={() => {
          bonusTimerCancelled.current = true;
          hasTakenAction.current = true;
          handleAction("seen", () => onMarkSeen(ad));
        }}
        onClickEarn={handleEarnClick}
        onClickMutual={() => {
          bonusTimerCancelled.current = true;
          hasTakenAction.current = true;
          if (viewerProfile && viewerProfile.mutual_count >= 50) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: "Mutual limit reached (50 max)" } }));
            }
          } else {
            handleAction("mutual", () => onAdMutual(ad));
          }
        }}
      />
    </div>
  );
}
