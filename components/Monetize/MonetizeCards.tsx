"use client";

import React from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Clock,
  Award,
  MousePointer,
  Calendar,
} from "lucide-react";
import Button from "@/components/ui/Button";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./page.module.css";

interface MonetizeStatusCardProps {
  hasCancelled: boolean;
  monetizationDisabled?: boolean;
  isMonetized: boolean;
  isUnlimited: boolean;
  isMaxTier: boolean;
  atwLevelNum: number;
  displayAtwTier: string;
  holdingCapFormatted: string;
  clicksPercent: number;
  isResuming: boolean;
  onResume: () => void;
  onOpenCancel: () => void;
}

export function MonetizeStatusCard({
  hasCancelled,
  monetizationDisabled = false,
  isMonetized,
  isUnlimited,
  isMaxTier,
  atwLevelNum,
  displayAtwTier,
  holdingCapFormatted,
  clicksPercent,
  isResuming,
  onResume,
  onOpenCancel,
}: MonetizeStatusCardProps) {
  const { t } = useI18n();
  return (
    <div
      className={`${styles.statusCard} ${
        isMonetized ? styles.statusMonetized : styles.statusPending
      }`}
    >
      <div className={styles.statusHeaderRow}>
        <div className={styles.statusTitleGroup}>
          <div className={isMonetized ? styles.iconBadgeSuccess : styles.iconBadgePending}>
            {isMonetized ? (
              <VerifiedBadge size={24} title="Monetized" />
            ) : (
              <Clock size={22} className={styles.pendingIcon} />
            )}
          </div>
          <div>
            <h2 className={styles.statusTitle}>
              {hasCancelled
                ? t("monetize.optedOut", "Opted Out • Browsing Only")
                : monetizationDisabled
                ? "Monetization Disabled"
                : isMonetized
                ? isUnlimited
                  ? "Active • Unlimited Tier"
                  : isMaxTier
                  ? "Active • ATW Level 14 (Peak Tier)"
                  : `Active • ATW Level ${atwLevelNum}`
                : t("monetize.notMonetized", "Not Monetized")}
            </h2>
            <p className={styles.statusSub}>
              {hasCancelled
                ? "Monetization is paused. Seen counts continue; reapply anytime to earn."
                : monetizationDisabled
                ? "Monetization has been disabled for this account by an administrator."
                : isMonetized
                ? isUnlimited
                  ? "Your account is monetized at Unlimited Tier (Unlimited holding balance cap)."
                  : isMaxTier
                  ? "Monetized at ATW14 (₦420,000 peak cap)."
                  : `Your account is monetized at ATW Tier ${displayAtwTier} (${holdingCapFormatted} holding cap).`
                : "Complete 500 ad clicks in the feed to unlock monetization."}
            </p>
          </div>
        </div>
        <div className={styles.statusActionsRow}>
          {hasCancelled && !monetizationDisabled ? (
            <>
              <span className={styles.badgeOptedOut}>{t("monetize.browsingOnly", "Browsing Only")}</span>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={isResuming}
                onClick={onResume}
                disabled={isResuming}
                className={styles.resumeBtn}
              >
                {t("monetize.reapply", "Reapply for Monetization")}
              </Button>
            </>
          ) : monetizationDisabled ? (
            <span className={styles.badgeOptedOut}>Disabled</span>
          ) : (
            <>
              <span className={isMonetized ? styles.badgeActive : styles.badgeProgress}>
                {isMonetized ? t("profile.monetized", "Monetized") : `${clicksPercent}% Complete`}
              </span>
              {isMonetized && (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={onOpenCancel}
                  className={styles.cancelBtn}
                  icon={<AlertTriangle size={14} />}
                >
                  {t("common.cancel", "Cancel")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

interface MonetizeProgressCardProps {
  hasCancelled: boolean;
  monetizationDisabled?: boolean;
  isUnlimited: boolean;
  isMaxTier: boolean;
  clicksCount: number;
  currentMilestoneTarget: number;
  nextAtwLevel: number;
  nextHoldingCap: number;
  clicksPercent: number;
  ratingBonusClicks: number;
  attentionScore: number;
  effectiveRemaining: number;
}

export function MonetizeProgressCard({
  hasCancelled,
  monetizationDisabled = false,
  isUnlimited,
  isMaxTier,
  clicksCount,
  currentMilestoneTarget,
  nextAtwLevel,
  nextHoldingCap,
  clicksPercent,
  ratingBonusClicks,
  attentionScore,
  effectiveRemaining,
}: MonetizeProgressCardProps) {
  const clampedPercent = Math.max(0, Math.min(100, Number(clicksPercent) || 0));

  return (
    <div className={styles.progressGrid}>
      <div className={styles.progressCard}>
        <div className={styles.progressHeaderRow}>
          <h3 className={`${styles.cardSectionTitle} ${styles.cardSectionTitleFlex}`}>
            <div className={styles.titleIconBox}>
              <Award size={18} color="var(--primary)" />
            </div>
            <span className={styles.cardSectionTitleText}>
              {isUnlimited
                ? `Next Milestone: ${currentMilestoneTarget} Ad Clicks (Unlimited Tier • Unlimited Cap)`
                : clicksCount < 500
                ? "Requirement: 500 Ad Clicks"
                : isMaxTier
                ? `Next Milestone: ${currentMilestoneTarget} Ad Clicks (ATW14 Peak Tier • ₦420,000 cap)`
                : `Next Milestone: ${currentMilestoneTarget} Ad Clicks (ATW${nextAtwLevel} • ₦${nextHoldingCap.toLocaleString()} cap)`}
            </span>
          </h3>
          <span className={styles.percentBadge}>{clicksPercent}%</span>
        </div>

        <p className={styles.cardInstructionText}>
          {hasCancelled && !monetizationDisabled ? (
            <>
              Browsing-only mode. Click <strong>Reapply for Monetization</strong> above and complete
              500 verified views to earn again.
            </>
          ) : monetizationDisabled ? (
            <>
              Monetization is currently disabled by an administrator. Contact support if you believe
              this was a mistake.
            </>
          ) : isUnlimited ? (
            <>
              <strong>Unlimited Tier</strong> &amp; cap. Every <strong>Seen</strong>,{" "}
              <strong>Earn+</strong>, or <strong>Mutual+</strong> advances your 500-click cycle.
            </>
          ) : clicksCount < 500 ? (
            <>
              Click <strong>Seen</strong> or <strong>Mutual+</strong> on ads to unlock monetization
              and ATW1 (₦30,000 cap).
            </>
          ) : isMaxTier ? (
            <>
              <strong>Earn+</strong> unlocked at Peak Tier (
              <strong>ATW14 • ₦420,000 cap</strong>). Reach{" "}
              <strong>{currentMilestoneTarget} clicks</strong> in your 500-click cycle.
            </>
          ) : (
            <>
              <strong>Earn+</strong> unlocked! Reach <strong>{currentMilestoneTarget} clicks</strong>{" "}
              for <strong>ATW{nextAtwLevel} (₦{nextHoldingCap.toLocaleString()} cap)</strong>.
            </>
          )}
        </p>
        <p className={styles.antiFarmingNote}>
          Bookmark views do not record seen views or rewards — bookmark actions count up to 2x per 8h and 2x of the X number of frequency cap available for the content.
        </p>

        <div className={styles.metricsGrid}>
          <div className={styles.metricBox}>
            <span className={`${styles.metricLabel} ${styles.metricLabelFlex}`}>
              <MousePointer size={13} color="var(--primary)" /> Completed
            </span>
            <strong className={styles.metricValue}>
              {clicksCount} / {currentMilestoneTarget}
            </strong>
            {ratingBonusClicks > 0 && (
              <span className={styles.ratingBoostNote}>
                +{ratingBonusClicks} rating boost (ATW score {attentionScore.toFixed(2)})
              </span>
            )}
          </div>
          <div className={styles.metricBox}>
            <span className={`${styles.metricLabel} ${styles.metricLabelFlex}`}>
              <Clock size={13} color="var(--primary)" /> Remaining
            </span>
            <strong className={styles.metricValueRemaining}>{effectiveRemaining} clicks</strong>
          </div>
        </div>

        <div className={styles.progressBarWrapper}>
          <progress
            className={styles.progressBarTrack}
            value={clampedPercent}
            max={100}
            aria-label="Monetization qualification progress"
          />
        </div>

        <div className={styles.feedBtnMargin}>
          <Link href="/" className={styles.feedBtn}>
            <span>Go to Feed</span>
          </Link>
        </div>
      </div>
    </div>
  );
}

export function MonetizePolicyCard({ daysInactive }: { daysInactive: number }) {
  return (
    <div className={styles.policyCard}>
      <div className={styles.policyHeader}>
        <div className={styles.policyIconBox}>
          <Calendar size={18} color="var(--primary)" />
        </div>
        <h4 className={styles.policyTitle}>30-Day Activity Policy</h4>
      </div>
      <p className={styles.policyDesc}>
        Engage at least once every 30 days to keep monetization active and click progress intact.
      </p>
      {daysInactive > 0 && (
        <p className={styles.inactivityAlertText}>
          Current Inactivity: {daysInactive} day{daysInactive > 1 ? "s" : ""} / 30 days
        </p>
      )}
    </div>
  );
}
