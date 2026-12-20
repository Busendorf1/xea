"use client";

import { useEffect } from "react";
import type { Ad } from "../AdCard";
import type { InteractionData } from "@/lib/hooks/useFeedActions";

export interface AdInteractionHandlerProps {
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
  isFocusRevealed?: boolean;
  externalSecondsLeft?: number;
  onSecondsLeftChange?: React.Dispatch<React.SetStateAction<number>>;
  externalStage?: "countdown" | "challenge" | "unlocked";
  onStageChange?: React.Dispatch<React.SetStateAction<"countdown" | "challenge" | "unlocked">>;
}

export function useInteractionEarnEventsAndBonus({
  adId,
  pohStatusKey,
  maxPohRetries,
  perAdPohStatusMap,
  setPohRetryCount,
  setFraudIntercepted,
  setPohNotice,
  setTabVisible,
  isPlatformPost,
  isOwner,
  isMutualTarget = false,
  fraudIntercepted,
  stage,
  isMonetizedUser,
  isCooldownActive,
  successAction,
  activeAction,
  bonusTimerCancelled,
  bonusSecondsLeft,
  setBonusSecondsLeft,
  inView,
  tabVisible,
  getLastFastScrollTimestamp,
}: {
  adId?: string;
  pohStatusKey: string;
  maxPohRetries: number;
  perAdPohStatusMap: Map<string, { retries: number; intercepted: boolean; message?: string }>;
  setPohRetryCount: React.Dispatch<React.SetStateAction<number>>;
  setFraudIntercepted: React.Dispatch<React.SetStateAction<boolean>>;
  setPohNotice: React.Dispatch<React.SetStateAction<string | null>>;
  setTabVisible: React.Dispatch<React.SetStateAction<boolean>>;
  isPlatformPost: boolean;
  isOwner: boolean;
  isMutualTarget?: boolean;
  fraudIntercepted: boolean;
  stage: "countdown" | "challenge" | "unlocked";
  isMonetizedUser: boolean;
  isCooldownActive: boolean;
  successAction: "seen" | "earn" | "mutual" | null;
  activeAction: "seen" | "earn" | "mutual" | null;
  bonusTimerCancelled: React.MutableRefObject<boolean>;
  bonusSecondsLeft: number;
  setBonusSecondsLeft: React.Dispatch<React.SetStateAction<number>>;
  inView: boolean;
  tabVisible: boolean;
  getLastFastScrollTimestamp: () => number;
}) {
  useEffect(() => {
    if (typeof window === "undefined" || !adId || !pohStatusKey) return;
    const onEarnStatus = (e: Event) => {
      const detail = (
        e as CustomEvent<{ adId?: string; code?: string; message?: string; retryAttempt?: number }>
      ).detail;
      if (!detail || detail.adId !== adId) return;
      if (detail.code === "FRAUD_INTERCEPTED") {
        perAdPohStatusMap.set(pohStatusKey, {
          retries: maxPohRetries,
          intercepted: true,
          message: detail.message,
        });
        setPohRetryCount(maxPohRetries);
        setFraudIntercepted(true);
        setPohNotice(detail.message || "Earn blocked: interaction intercepted.");
      } else if (detail.code === "POH_RETRY") {
        const nextRetry = Math.min(
          maxPohRetries,
          typeof detail.retryAttempt === "number"
            ? detail.retryAttempt
            : (perAdPohStatusMap.get(pohStatusKey)?.retries ?? 0) + 1
        );
        perAdPohStatusMap.set(pohStatusKey, {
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
  }, [adId, pohStatusKey, maxPohRetries, perAdPohStatusMap, setFraudIntercepted, setPohNotice, setPohRetryCount]);

  useEffect(() => {
    const handleVisibility = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [setTabVisible]);

  useEffect(() => {
    if (
      isPlatformPost ||
      isOwner ||
      isMutualTarget ||
      fraudIntercepted ||
      stage !== "unlocked" ||
      !isMonetizedUser ||
      isCooldownActive ||
      successAction ||
      activeAction ||
      bonusTimerCancelled.current ||
      bonusSecondsLeft <= 0
    ) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const scheduleBonusTick = (delayMs: number) => {
      timer = setTimeout(() => {
        if (cancelled) return;
        if (Date.now() - getLastFastScrollTimestamp() < 250) {
          scheduleBonusTick(300);
          return;
        }
        setBonusSecondsLeft((prev) => Math.max(0, prev - 1));
      }, delayMs);
    };
    if (inView && tabVisible && bonusSecondsLeft > 0) scheduleBonusTick(1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    isPlatformPost,
    isOwner,
    isMutualTarget,
    stage,
    fraudIntercepted,
    isMonetizedUser,
    isCooldownActive,
    successAction,
    activeAction,
    inView,
    tabVisible,
    bonusSecondsLeft,
    bonusTimerCancelled,
    getLastFastScrollTimestamp,
    setBonusSecondsLeft,
  ]);
}
