"use client";

import React, { useLayoutEffect, useRef } from "react";
import {
  Coins,
  Eye,
  Lock,
  RefreshCw,
  UserPlus,
} from "lucide-react";
import Button from "../Button";
import styles from "./AdCardInteraction.module.css";
import EarningCooldownNotice from "../EarningCooldownNotice";
import type { Ad } from "../AdCard";
import { ATTEND_TIMER_SECONDS, type ChallengeType } from "./useInteractionChallenges";
import { useI18n } from "@/lib/i18n/I18nProvider";

export function FraudInterceptedNotice({
  containerRef,
  pohNotice,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  pohNotice: string | null;
}) {
  const { t } = useI18n();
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
          <span>{t("engage.blocked", "Verification blocked")}</span>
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
  holdProgress: number;
  tapCount: number;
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
  holdProgress,
  tapCount,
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
  onStartHold,
  onUpdateHoldCoords,
  onEndHold,
  onTap,
  onRetryChallenge,
  onClickSeen,
  onClickEarn,
  onClickMutual,
}: AdInteractionStagesViewProps) {
  const { t } = useI18n();
  const ringCircleRef = useRef<SVGCircleElement | null>(null);
  const holdBarRef = useRef<HTMLDivElement | null>(null);

  const isMutualAd = Boolean(isMutualTarget || isAlreadyMutual);
  const radius = 9;
  const stroke = 2;
  const circumference = 2 * Math.PI * radius;
  const percentage = Math.min(
    100,
    Math.max(0, ((ATTEND_TIMER_SECONDS - secondsLeft) / ATTEND_TIMER_SECONDS) * 100)
  );
  const strokeDashoffset = circumference - (percentage / 100) * circumference;

  useLayoutEffect(() => {
    if (ringCircleRef.current) {
      ringCircleRef.current.style.setProperty("--ring-dashoffset", `${strokeDashoffset}`);
    }
    if (holdBarRef.current) {
      holdBarRef.current.style.setProperty("--hold-pct", `${holdProgress}%`);
    }
  }, [strokeDashoffset, holdProgress]);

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
          <span className={styles.countdownText}>{`${t("engage.verifyIn", "Verify in")} ${secondsLeft}s`}</span>
        </div>
      )}

      {stage === "challenge" && !requiresPollVote && (
        <div className={styles.challengeContainer}>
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
              onTouchCancel={onEndHold}
              onPointerCancel={onEndHold}
            >
              <div ref={holdBarRef} className={styles.holdProgressBar} />
              <span className={styles.holdBtnText}>
                {holdProgress > 0 ? t("engage.holding", "Holding...") : t("engage.holdToVerify", "Hold 2s to Verify")}
              </span>
            </button>
          )}

          {challengeType === "tap" && (
            <button type="button" className={styles.tapBtn} onClick={onTap}>
              <span className={styles.tapBtnText}>
                {tapCount === 0 && t("engage.tap3", "Tap 3x to Verify")}
                {tapCount === 1 && t("engage.tap2", "Tap 2x more")}
                {tapCount === 2 && t("engage.tap1", "Tap 1x more!")}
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
        <div className={styles.unlockedColumn}>
          <div className={styles.unlockedRow}>
          {isCooldownActive && !isMutualAd ? (
            <EarningCooldownNotice
              cooldownUntil={activeCooldownUntil}
              cooldownType={activeCooldownType}
            />
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                loading={activeAction === "seen"}
                className={`${styles.seenBtn} ${successAction === "seen" ? styles.successBtn : ""}`}
                type="button"
                disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                icon={successAction === "seen" ? undefined : <Eye size={11} strokeWidth={2} />}
                onClick={onClickSeen}
                title="Mark ad as seen"
              >
                {t("engage.seen", "Seen")}
              </Button>

              {requiresPollVote ? (
                <button
                  className={styles.voteToEarnBtn}
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="Vote on the poll to unlock earning"
                >
                  <Lock size={11} strokeWidth={2} />
                  <span>{t("engage.voteToEarn", "Vote to earn")}</span>
                </button>
              ) : isMonetizedUser && !isMutualAd ? (
                <Button
                  variant="primary"
                  size="sm"
                  loading={activeAction === "earn"}
                  className={`${styles.earnBtn} ${successAction === "earn" ? styles.successBtn : ""}`}
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                  icon={successAction === "earn" ? undefined : <Coins size={11} strokeWidth={2} />}
                  onClick={onClickEarn}
                  title="Claim attention reward"
                >
                  {successAction === "earn" ? t("engage.earned", "Earned") : t("engage.earn", "Earn+")}
                </Button>
              ) : null}

              {ad.display_mutual_button !== false && !isAlreadyMutual && !isMutualTarget && (
                <Button
                  variant={mutualCount >= 50 ? "secondary" : "outline"}
                  size="sm"
                  loading={activeAction === "mutual"}
                  className={
                    mutualCount >= 50
                      ? styles.mutualBtnDisabled
                      : `${styles.mutualBtn} ${successAction === "mutual" ? styles.successBtn : ""}`
                  }
                  type="button"
                  disabled={isProcessing || !!activeAction || isAutoSeenTriggered}
                  icon={successAction === "mutual" ? undefined : <UserPlus size={11} strokeWidth={2} />}
                  onClick={onClickMutual}
                  title="Add advertiser to mutuals"
                >
                  {successAction === "mutual" ? t("engage.added", "Added") : t("engage.mutual", "Mutual+")}
                </Button>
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
          {successAction === "earn" && !isCooldownActive && !isMutualAd && (
            <span className={styles.postEarnPrompt} role="status">
              {ad.allow_bookmark !== false
                ? t("engage.likedBookmarkPrompt", "Liked it? Bookmark or act now.")
                : t("engage.likedActPrompt", "Liked it? Act now.")}
            </span>
          )}
        </div>
      )}
    </>
  );
}
