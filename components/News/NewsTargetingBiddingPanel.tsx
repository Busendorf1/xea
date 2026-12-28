"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import styles from "./page.module.css";
import targetingStyles from "./NewsStepTargeting.module.css";

export interface NewsBiddingGuidanceNoteProps {
  floorDaily: number;
  effectiveHighestBid: number;
  isUSD?: boolean;
  formatCurrency: (amount: number | string) => string;
}

export const NewsBiddingGuidanceNote = React.memo(function NewsBiddingGuidanceNote({
  floorDaily,
  effectiveHighestBid,
  isUSD = false,
  formatCurrency,
}: NewsBiddingGuidanceNoteProps) {
  const { t } = useI18n();
  // NGN base increments by ₦1; for USD displays use ₦15 (≈$0.01 at 1500 NGN/USD) so the suggested bid visibly rises.
  const bidIncrementNgn = isUSD ? 15 : 1;
  const nextBidAboveFloor = Math.round(floorDaily) + bidIncrementNgn;
  const nextBidAboveTop = Math.round(effectiveHighestBid) + bidIncrementNgn;
  const hasHigherBidder = effectiveHighestBid > floorDaily;
  const perDay = t("form.perDay", "/day");

  return (
    <p className={targetingStyles.spotlightBidHint} role="note">
      {hasHigherBidder
        ? formatUiTemplate(
            t(
              "bid.hintWithBidder",
              "The floor price is {floor}. Bid {nextFloor} or more to deliver faster than floor-rate content, or {nextTop} or more to beat the current highest bidder ({top})."
            ),
            {
              floor: `${formatCurrency(floorDaily)}${perDay}`,
              nextFloor: `${formatCurrency(nextBidAboveFloor)}${perDay}`,
              nextTop: `${formatCurrency(nextBidAboveTop)}${perDay}`,
              top: `${formatCurrency(effectiveHighestBid)}${perDay}`,
            }
          )
        : formatUiTemplate(
            t(
              "bid.hintNoBidder",
              "The floor price is {floor}. Bid {nextFloor} or more to deliver faster than floor-rate content and the current highest bidder ({top})."
            ),
            {
              floor: `${formatCurrency(floorDaily)}${perDay}`,
              nextFloor: `${formatCurrency(nextBidAboveFloor)}${perDay}`,
              top: `${formatCurrency(effectiveHighestBid)}${perDay}`,
            }
          )}
    </p>
  );
});

export interface NewsTargetingBiddingPanelProps {
  interest: string;
  highlightType: "status" | "feed";
  floorDaily: number;
  effectiveHighestBid: number;
  effectiveBidRate: number;
  isUSD?: boolean;
  setBidPrice: (v: number) => void;
  formatCurrency: (amount: number | string) => string;
}

export const NewsTargetingBiddingPanel = React.memo(function NewsTargetingBiddingPanel({
  interest,
  highlightType,
  floorDaily,
  effectiveHighestBid,
  effectiveBidRate,
  isUSD = false,
  setBidPrice,
  formatCurrency,
}: NewsTargetingBiddingPanelProps) {
  const { t } = useI18n();
  const isLead = effectiveBidRate > effectiveHighestBid;
  const isMatched = effectiveBidRate === effectiveHighestBid && effectiveBidRate > floorDaily;
  const leadStep = highlightType === "feed" ? 2500 : 200;
  const outbidStep = highlightType === "feed" ? 5000 : 500;
  const perDay = t("form.perDay", "/day");

  return (
    <>
      <div className={targetingStyles.spotlightContextBanner}>
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>{t("bid.targetCategory", "Target Category")}</span>
          <span className={targetingStyles.spotlightContextValue}>
            {interest || "General News"}
          </span>
        </div>
        <div className={targetingStyles.spotlightContextDivider} />
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>{t("bid.standardDailyRate", "Standard Daily Rate")}</span>
          <span className={targetingStyles.spotlightContextValue}>
            {formatCurrency(floorDaily)}{perDay}
          </span>
        </div>
        <div className={targetingStyles.spotlightContextDivider} />
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>{t("bid.topBid", "Current Top Bid")}</span>
          <span
            className={`${targetingStyles.spotlightContextValue} ${targetingStyles.spotlightTopBidVal}`}
          >
            {formatCurrency(effectiveHighestBid)}{perDay}
          </span>
        </div>
      </div>

      <div
        className={`${targetingStyles.spotlightRankCard} ${
          isLead
            ? targetingStyles.rankCardSpotlight
            : isMatched
            ? targetingStyles.rankCardMatched
            : targetingStyles.rankCardChallenger
        }`}
      >
        <div className={targetingStyles.spotlightRankHeader}>
          <div className={targetingStyles.spotlightRankCol}>
            <span className={targetingStyles.spotlightRankTitle}>
              {isLead
                ? t("bid.rankSpotlight", "#1 Spotlight")
                : isMatched
                ? t("bid.rankMatched", "Matched Top Bid")
                : t("bid.rankChallenger", "Challenger")}
            </span>
            <p className={targetingStyles.spotlightRankDesc}>
              {isLead
                ? t("bid.highlightLeadDesc", "Priority placement in tray & feed rotation.")
                : isMatched
                ? t("bid.highlightMatchedDesc", "Shared top rotation.")
                : formatUiTemplate(
                    t("bid.highlightChallengerDesc", "Increase bid above {top}/day for priority placement."),
                    { top: formatCurrency(effectiveHighestBid) }
                  )}
            </p>
          </div>
        </div>
      </div>

      <div className={targetingStyles.spotlightPresets}>
        <span className={targetingStyles.spotlightSectionLabel}>{t("bid.quickOutbid", "Quick Outbid Presets")}</span>
        <div className={targetingStyles.spotlightPresetRow}>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            className={`${targetingStyles.spotlightPresetChip} ${
              effectiveBidRate === effectiveHighestBid ? targetingStyles.presetChipActive : ""
            }`}
            onClick={() => setBidPrice(effectiveHighestBid)}
          >
            <span>{t("bid.matchTop", "Match Top")}</span>
            <strong>{formatCurrency(effectiveHighestBid)}</strong>
          </motion.button>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            className={`${targetingStyles.spotlightPresetChip} ${
              effectiveBidRate === effectiveHighestBid + leadStep
                ? targetingStyles.presetChipActive
                : ""
            }`}
            onClick={() => setBidPrice(effectiveHighestBid + leadStep)}
          >
            <span>+{formatCurrency(leadStep)}</span>
            <strong>{formatCurrency(effectiveHighestBid + leadStep)}</strong>
          </motion.button>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            className={`${targetingStyles.spotlightPresetChip} ${
              effectiveBidRate === effectiveHighestBid + outbidStep
                ? targetingStyles.presetChipActive
                : ""
            }`}
            onClick={() => setBidPrice(effectiveHighestBid + outbidStep)}
          >
            <span>+{formatCurrency(outbidStep)}</span>
            <strong>{formatCurrency(effectiveHighestBid + outbidStep)}</strong>
          </motion.button>
        </div>
      </div>

      <div className={styles.formGroup}>
        <span className={targetingStyles.spotlightSectionLabel}>
          {isUSD
            ? `${t("bid.customDailyBid", "Custom Daily Bid")} (NGN ≈ ${formatCurrency(effectiveBidRate)}${perDay})`
            : `${t("bid.customDailyBid", "Custom Daily Bid")} (NGN)`}
        </span>
        <input
          type="number"
          min={floorDaily}
          step={1}
          value={effectiveBidRate}
          onChange={(e) => {
            const parsed = parseFloat(e.target.value);
            setBidPrice(
              Number.isFinite(parsed) && parsed > 0 ? Math.max(floorDaily, parsed) : floorDaily
            );
          }}
          className={styles.inputBox}
        />
      </div>
    </>
  );
});
