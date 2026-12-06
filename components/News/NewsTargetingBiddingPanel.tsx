"use client";

import React from "react";
import { motion } from "framer-motion";
import styles from "./page.module.css";
import targetingStyles from "./NewsStepTargeting.module.css";

export interface NewsTargetingBiddingPanelProps {
  interest: string;
  highlightType: "status" | "feed";
  floorDaily: number;
  effectiveHighestBid: number;
  effectiveBidRate: number;
  setBidPrice: (v: number) => void;
  formatCurrency: (amount: number | string) => string;
}

export const NewsTargetingBiddingPanel = React.memo(function NewsTargetingBiddingPanel({
  interest,
  highlightType,
  floorDaily,
  effectiveHighestBid,
  effectiveBidRate,
  setBidPrice,
  formatCurrency,
}: NewsTargetingBiddingPanelProps) {
  const isLead = effectiveBidRate > effectiveHighestBid;
  const isMatched = effectiveBidRate === effectiveHighestBid && effectiveBidRate > floorDaily;
  const leadStep = highlightType === "feed" ? 2500 : 200;
  const outbidStep = highlightType === "feed" ? 5000 : 500;

  return (
    <>
      <div className={targetingStyles.spotlightContextBanner}>
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>Target Category</span>
          <span className={targetingStyles.spotlightContextValue}>
            {interest || "General News"}
          </span>
        </div>
        <div className={targetingStyles.spotlightContextDivider} />
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>Standard Daily Rate</span>
          <span className={targetingStyles.spotlightContextValue}>
            {formatCurrency(floorDaily)}/day
          </span>
        </div>
        <div className={targetingStyles.spotlightContextDivider} />
        <div className={targetingStyles.spotlightContextItem}>
          <span className={targetingStyles.spotlightContextLabel}>Current Top Bid</span>
          <span
            className={`${targetingStyles.spotlightContextValue} ${targetingStyles.spotlightTopBidVal}`}
          >
            {formatCurrency(effectiveHighestBid)}/day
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
              {isLead ? "#1 Spotlight" : isMatched ? "Matched Top Bid" : "Challenger"}
            </span>
            <p className={targetingStyles.spotlightRankDesc}>
              {isLead
                ? "Priority placement in tray & feed rotation."
                : isMatched
                ? "Shared top rotation."
                : `Increase bid above ${formatCurrency(effectiveHighestBid)}/day for priority placement.`}
            </p>
          </div>
        </div>
      </div>

      <div className={targetingStyles.spotlightPresets}>
        <span className={targetingStyles.spotlightSectionLabel}>Quick Outbid Presets</span>
        <div className={targetingStyles.spotlightPresetRow}>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            className={`${targetingStyles.spotlightPresetChip} ${
              effectiveBidRate === effectiveHighestBid ? targetingStyles.presetChipActive : ""
            }`}
            onClick={() => setBidPrice(effectiveHighestBid)}
          >
            <span>Match Top</span>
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
            <span>+{formatCurrency(leadStep)} Lead</span>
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
            <span>+{formatCurrency(outbidStep)} Outbid</span>
            <strong>{formatCurrency(effectiveHighestBid + outbidStep)}</strong>
          </motion.button>
        </div>
      </div>

      <div className={styles.formGroup}>
        <span className={targetingStyles.spotlightSectionLabel}>Custom Daily Bid (NGN base)</span>
        <input
          type="number"
          min={floorDaily}
          step={highlightType === "feed" ? 500 : 100}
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
