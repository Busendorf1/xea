"use client";

import React from "react";
import { motion } from "framer-motion";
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
  // NGN base increments by ₦1; for USD displays use ₦15 (≈$0.01 at 1500 NGN/USD) so the suggested bid visibly rises.
  const bidIncrementNgn = isUSD ? 15 : 1;
  const nextBidAboveFloor = Math.round(floorDaily) + bidIncrementNgn;
  const nextBidAboveTop = Math.round(effectiveHighestBid) + bidIncrementNgn;
  const hasHigherBidder = effectiveHighestBid > floorDaily;

  return (
    <p className={targetingStyles.spotlightBidHint} role="note">
      {hasHigherBidder ? (
        <>
          The floor price is <strong>{formatCurrency(floorDaily)}/day</strong>. If you bid{" "}
          <strong>{formatCurrency(nextBidAboveFloor)}/day</strong> or more, your content will deliver faster than
          content on the current floor price, and bid <strong>{formatCurrency(nextBidAboveTop)}/day</strong> or more
          to deliver faster than the current highest bidder (
          <strong>{formatCurrency(effectiveHighestBid)}/day</strong>).
        </>
      ) : (
        <>
          The floor price is <strong>{formatCurrency(floorDaily)}/day</strong>. If you bid{" "}
          <strong>{formatCurrency(nextBidAboveFloor)}/day</strong> or more, your content will deliver faster than
          content on the current floor price and the current highest bidder (
          <strong>{formatCurrency(effectiveHighestBid)}/day</strong>).
        </>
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
        <span className={targetingStyles.spotlightSectionLabel}>
          {isUSD
            ? `Custom Daily Bid (NGN base ≈ ${formatCurrency(effectiveBidRate)}/day)`
            : "Custom Daily Bid (NGN base)"}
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
