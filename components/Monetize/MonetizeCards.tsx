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
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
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
                ? t("monetize.disabled", "Monetization Disabled")
                : isMonetized
                ? isUnlimited
                  ? t("monetize.unlimitedTitle", "Active • Unlimited Tier")
                  : isMaxTier
                  ? formatUiTemplate(t("monetize.peakTitle", "Active • ATW Level {level} (Peak Tier)"), { level: atwLevelNum })
                  : formatUiTemplate(t("monetize.tierTitle", "Active • ATW Level {level}"), { level: atwLevelNum })
                : t("monetize.notMonetized", "Not Monetized")}
            </h2>
            <p className={styles.statusSub}>
              {hasCancelled
                ? t("monetize.optedOutDesc", "Monetization is paused. Seen counts continue; reapply anytime to earn.")
                : monetizationDisabled
                ? t("monetize.disabledDesc", "Monetization has been disabled for this account by an administrator.")
                : isMonetized
                ? isUnlimited
                  ? t("monetize.unlimitedDesc", "Your account is monetized at Unlimited Tier (Unlimited holding balance cap).")
                  : isMaxTier
                  ? formatUiTemplate(t("monetize.peakDesc", "Monetized at {tier} ({cap} peak cap)."), { tier: "ATW14", cap: "₦420,000" })
                  : formatUiTemplate(t("monetize.tierDesc", "Your account is monetized at ATW Tier {tier} ({cap} holding cap)."), { tier: displayAtwTier, cap: holdingCapFormatted })
                : formatUiTemplate(t("monetize.notMonetizedDesc", "Complete {target} ad clicks in the feed to unlock monetization."), { target: 500 })}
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
            <span className={styles.badgeOptedOut}>{t("monetize.disabledBadge", "Disabled")}</span>
          ) : (
            <>
              <span className={isMonetized ? styles.badgeActive : styles.badgeProgress}>
                {isMonetized
                  ? t("profile.monetized", "Monetized")
                  : formatUiTemplate(t("monetize.pctComplete", "{pct}% Complete"), { pct: clicksPercent })}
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
  const { t } = useI18n();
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
                ? formatUiTemplate(
                    t("monetize.milestoneUnlimited", "Next Milestone: {target} Ad Clicks (Unlimited Tier • Unlimited Cap)"),
                    { target: currentMilestoneTarget }
                  )
                : clicksCount < 500
                ? formatUiTemplate(t("monetize.reqClicks", "Requirement: {target} Ad Clicks"), { target: 500 })
                : isMaxTier
                ? formatUiTemplate(
                    t("monetize.milestonePeak", "Next Milestone: {target} Ad Clicks ({tier} Peak Tier • {cap} cap)"),
                    { target: currentMilestoneTarget, tier: "ATW14", cap: "₦420,000" }
                  )
                : formatUiTemplate(
                    t("monetize.milestoneNext", "Next Milestone: {target} Ad Clicks (ATW{nextLevel} • {cap} cap)"),
                    { target: currentMilestoneTarget, nextLevel: nextAtwLevel, cap: `₦${nextHoldingCap.toLocaleString()}` }
                  )}
            </span>
          </h3>
          <span className={styles.percentBadge}>{clicksPercent}%</span>
        </div>

        <p className={styles.cardInstructionText}>
          {hasCancelled && !monetizationDisabled
            ? formatUiTemplate(
                t("monetize.instrOptedOut", "Browsing-only mode. Reapply above and complete {target} verified views to earn again."),
                { target: 500 }
              )
            : monetizationDisabled
            ? t("monetize.instrDisabled", "Monetization is currently disabled by an administrator. Contact support if you believe this was a mistake.")
            : isUnlimited
            ? t("monetize.instrUnlimited", "Unlimited Tier and cap. Every Seen, Earn+, or Mutual+ advances your cycle.")
            : clicksCount < 500
            ? formatUiTemplate(
                t("monetize.instrPending", "Click Seen or Mutual+ on ads to unlock monetization and {tier} ({cap} cap)."),
                { tier: "ATW1", cap: "₦30,000" }
              )
            : isMaxTier
            ? formatUiTemplate(
                t("monetize.instrPeak", "Earn+ unlocked at Peak Tier ({tier} • {cap} cap). Reach {target} clicks in your cycle."),
                { tier: "ATW14", cap: "₦420,000", target: currentMilestoneTarget }
              )
            : formatUiTemplate(
                t("monetize.instrActive", "Earn+ unlocked! Reach {target} clicks for ATW{nextLevel} ({cap} cap)."),
                { target: currentMilestoneTarget, nextLevel: nextAtwLevel, cap: `₦${nextHoldingCap.toLocaleString()}` }
              )}
        </p>
        <p className={styles.antiFarmingNote}>
          {t(
            "monetize.antiFarmingNote",
            "Bookmark views do not record seen views or rewards — bookmark actions count up to your saved frequency allowance per window."
          )}
        </p>

        <div className={styles.metricsGrid}>
          <div className={styles.metricBox}>
            <span className={`${styles.metricLabel} ${styles.metricLabelFlex}`}>
              <MousePointer size={13} color="var(--primary)" /> {t("monetize.completed", "Completed")}
            </span>
            <strong className={styles.metricValue}>
              {clicksCount} / {currentMilestoneTarget}
            </strong>
            {ratingBonusClicks > 0 && (
              <span className={styles.ratingBoostNote}>
                {formatUiTemplate(t("monetize.ratingBoost", "+{bonus} rating boost (ATW score {score})"), {
                  bonus: ratingBonusClicks,
                  score: attentionScore.toFixed(2),
                })}
              </span>
            )}
          </div>
          <div className={styles.metricBox}>
            <span className={`${styles.metricLabel} ${styles.metricLabelFlex}`}>
              <Clock size={13} color="var(--primary)" /> {t("monetize.remaining", "Remaining")}
            </span>
            <strong className={styles.metricValueRemaining}>
              {effectiveRemaining} {t("monetize.clicksUnit", "clicks")}
            </strong>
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
            <span>{t("header.goToFeed", "Go to Feed")}</span>
          </Link>
        </div>
      </div>
    </div>
  );
}

export function MonetizePolicyCard({ daysInactive }: { daysInactive: number }) {
  const { t } = useI18n();
  return (
    <div className={styles.policyCard}>
      <div className={styles.policyHeader}>
        <div className={styles.policyIconBox}>
          <Calendar size={18} color="var(--primary)" />
        </div>
        <h4 className={styles.policyTitle}>{t("monetize.policyTitle", "Activity Policy")}</h4>
      </div>
      <p className={styles.policyDesc}>
        {formatUiTemplate(
          t("monetize.policyDesc", "Engage at least once every {days} days to keep monetization active and click progress intact."),
          { days: 30 }
        )}
      </p>
      {daysInactive > 0 && (
        <p className={styles.inactivityAlertText}>
          {formatUiTemplate(
            t("monetize.inactivityPrefix", "Current Inactivity: {count} / {days} days"),
            { count: daysInactive, days: 30 }
          )}
        </p>
      )}
    </div>
  );
}
