"use client";

import React, { useLayoutEffect, useRef } from "react";
import {
  ArrowRight,
  Coins,
  Eye,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  UserPlus,
} from "lucide-react";
import styles from "./AdCardInteraction.module.css";
import EarningCooldownNotice from "../EarningCooldownNotice";
import type { Ad } from "../AdCard";
import type { ChallengeType } from "./useInteractionChallenges";

export function FraudInterceptedNotice({
  containerRef,
  pohNotice,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  pohNotice: string | null;
}) {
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
        <span className={`${styles.cooldownNoticeText} ${styles.verificationErrorInline}`}>
          <ShieldAlert size={12} aria-hidden="true" />
          <span>Verification blocked</span>
        </span>
      </div>
    </div>
  );
}

interface AdInteractionStagesViewProps {
  ad: Ad;
  stage: "countdown" | "challenge" | "unlocked";
  requiresPollVote: boolean;
  secondsLeft: number;
  bonusSecondsLeft: number;
  challengeType: ChallengeType;
  swipeOffset: number;
  holdProgress: number;
  tapCount: number;
  trackRef: React.RefObject<HTMLDivElement | null>;
  pohRetryCount: number;
  maxPohRetries: number;
  pohNotice: string | null;
  isCooldownActive: boolean;
  activeCooldownUntil: string | null;
  activeCooldownType: "pacing_15m" | "review_hours";
  isMonetizedUser: boolean;
  isMutualTarget: boolean;
  isAlreadyMutual: boolean;
  mutualCount: number;
  isProcessing: boolean;
  activeAction: "seen" | "earn" | "mutual" | null;
  successAction: "seen" | "earn" | "mutual" | null;
  isAutoSeenTriggered: boolean;
  onSwipeStart: (e: React.MouseEvent | React.TouchEvent) => void;
  onSwipeMove: (e: React.MouseEvent | React.TouchEvent) => void;
  onStartHold: (e?: React.MouseEvent | React.TouchEvent) => void;
  onUpdateHoldCoords: (e: React.MouseEvent | React.TouchEvent) => void;
  onEndHold: () => void;
  onTap: (e?: React.MouseEvent) => void;
  onRetryChallenge: () => void;
  onClickSeen: () => void;
  onClickEarn: () => void;
  onClickMutual: () => void;
}

export function AdInteractionStagesView({
  ad,
  stage,
  requiresPollVote,
  secondsLeft,
  bonusSecondsLeft,
  challengeType,
  swipeOffset,
  holdProgress,
  tapCount,
  trackRef,
  pohRetryCount,
  maxPohRetries,
  pohNotice,
  isCooldownActive,
  activeCooldownUntil,
  activeCooldownType,
  isMonetizedUser,
  isMutualTarget,
  isAlreadyMutual,
  mutualCount,
  isProcessing,
  activeAction,
  successAction,
  isAutoSeenTriggered,
  onSwipeStart,
  onSwipeMove,
  onStartHold,
  onUpdateHoldCoords,
  onEndHold,
  onTap,
  onRetryChallenge,
  onClickSeen,
  onClickEarn,
  onClickMutual,
}: AdInteractionStagesViewProps) {
  const ringCircleRef = useRef<SVGCircleElement | null>(null);
  const swipeHandleRef = useRef<HTMLDivElement | null>(null);
  const holdBarRef = useRef<HTMLDivElement | null>(null);

  const isMutualAd = Boolean(isMutualTarget || isAlreadyMutual);
  const radius = 9;
  const stroke = 2;
  const circumference = 2 * Math.PI * radius;
  const percentage = ((16 - secondsLeft) / 16) * 100;
  const strokeDashoffset = circumference - (percentage / 100) * circumference;

  useLayoutEffect(() => {
    if (ringCircleRef.current) {
      ringCircleRef.current.style.setProperty("--ring-dashoffset", `${strokeDashoffset}`);
    }
    if (swipeHandleRef.current) {
      swipeHandleRef.current.style.setProperty("--swipe-x", `${swipeOffset}px`);
    }
    if (holdBarRef.current) {
      holdBarRef.current.style.setProperty("--hold-pct", `${holdProgress}%`);
    }
  }, [strokeDashoffset, swipeOffset, holdProgress]);

  return (
    <>
      {stage === "countdown" && !requiresPollVote && (
        <div className={styles.countdownContainer}>
          <div className={styles.progressRingWrapper}>
            <svg
              height={(radius + stroke) * 2}
              width={(radius + stroke) * 2}
              className={styles.progressRingSvg}
            >
              <circle
                stroke="rgba(255, 255, 255, 0.12)"
                fill="transparent"
                strokeWidth={stroke}
                r={radius}
                cx={radius + stroke}
                cy={radius + stroke}
              />
              <circle
                ref={ringCircleRef}
                stroke="#10b981"
                fill="transparent"
                strokeWidth={stroke}
                strokeDasharray={`${circumference} ${circumference}`}
                className={styles.progressRingCircle}
                r={radius}
                cx={radius + stroke}
                cy={radius + stroke}
              />
            </svg>
            <div className={styles.lockIconOverlay}>
              <Lock size={9} className={styles.lockIcon} />
            </div>
          </div>
          <span className={styles.countdownText}>{`Verify in ${secondsLeft}s`}</span>
        </div>
      )}

      {stage === "challenge" && !requiresPollVote && (
        <div className={styles.challengeContainer}>
          {challengeType === "swipe" && (
            <div
              ref={trackRef}
              className={styles.swipeTrack}
              onMouseMove={onSwipeMove}
              onTouchMove={onSwipeMove}
            >
              <div
                ref={swipeHandleRef}
                className={styles.swipeHandle}
                onMouseDown={onSwipeStart}
                onTouchStart={onSwipeStart}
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
              onMouseDown={onStartHold}
              onTouchStart={onStartHold}
              onMouseMove={onUpdateHoldCoords}
              onTouchMove={onUpdateHoldCoords}
              onMouseUp={onEndHold}
              onMouseLeave={onEndHold}
              onTouchEnd={onEndHold}
            >
              <div ref={holdBarRef} className={styles.holdProgressBar} />
              <span className={styles.holdBtnText}>
                {holdProgress > 0 ? "Holding..." : "Hold 2s to Verify"}
              </span>
            </button>
          )}

          {challengeType === "tap" && (
            <button type="button" className={styles.tapBtn} onClick={onTap}>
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
            onClick={onRetryChallenge}
            title={
              pohNotice
                ? `${pohNotice} (${pohRetryCount}/${maxPohRetries})`
                : "Switch verification task"
            }
            aria-label="Switch verification task"
          >
            <RefreshCw size={11} />
          </button>
          {pohRetryCount > 0 && (
            <span
              className={`${styles.cooldownNoticeText} ${styles.cooldownInlineHint}`}
              title={pohNotice || "Tap or complete the gesture again to refresh verification"}
            >
              Retry {pohRetryCount}/{maxPohRetries}
            </span>
          )}
        </div>
      )}

      {stage === "unlocked" && (
        <div className={styles.unlockedRow}>
          {isCooldownActive && !isMutualAd ? (
            <EarningCooldownNotice
              cooldownUntil={activeCooldownUntil}
              cooldownType={activeCooldownType}
            />
          ) : (
            <>
              <button
                className={`${styles.seenBtn} ${successAction === "seen" ? styles.successBtn : ""}`}
                type="button"
                disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                onClick={onClickSeen}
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
              ) : isMonetizedUser && !isMutualAd ? (
                <button
                  className={`${styles.earnBtn} ${successAction === "earn" ? styles.successBtn : ""}`}
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                  onClick={onClickEarn}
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

              {ad.display_mutual_button !== false && !isAlreadyMutual && !isMutualTarget && (
                <button
                  className={
                    mutualCount >= 50
                      ? styles.mutualBtnDisabled
                      : `${styles.mutualBtn} ${successAction === "mutual" ? styles.successBtn : ""}`
                  }
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                  onClick={onClickMutual}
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

              {isMonetizedUser &&
                !isMutualAd &&
                (bonusSecondsLeft > 0 ? (
                  <div
                    className={styles.bonusTimerPill}
                    title={`Attention timer: ${bonusSecondsLeft}s`}
                  >
                    <span className={styles.bonusTimerPulseDot} />
                    <span className={styles.bonusTimerText}>{bonusSecondsLeft}s</span>
                  </div>
                ) : (
                  <div className={styles.bonusMaxPill} title="Attention timer completed">
                    <span className={styles.bonusTimerText}>0s</span>
                  </div>
                ))}
            </>
          )}
        </div>
      )}
    </>
  );
}
