"use client";

import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp } from "lucide-react";
import styles from "./page.module.css";
import LocationSelector from "../LocationSelector";
import CustomSelect from "@/components/ui/CustomSelect";
import RollingCounter from "@/components/ui/RollingCounter";
import { ALL_INTERESTS as interests } from "@/lib/categoryTargetingMap";
import {
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateLocal,
  getHighlightDailyFloorRateNgn,
} from "@/lib/highlights/highlightLifecycle";
import { getCurrencyConfig } from "@/lib/utils/currency";

export interface NewsStepTargetingProps {
  isAdmin: boolean;
  customSponsorName: string;
  setCustomSponsorName: (v: string) => void;
  customSponsorHandle: string;
  setCustomSponsorHandle: (v: string) => void;
  interest: string;
  setInterest: (v: string) => void;
  country: string;
  setCountry: (v: string) => void;
  billingCountry?: string | null;
  state: string;
  setState: (v: string) => void;
  province: string;
  setProvince: (v: string) => void;
  campaignDays: number;
  setCampaignDays: (v: number) => void;
  highlightType: "status" | "feed";
  setHighlightType: (v: "status" | "feed") => void;
  dailyRetargetCap: 1 | 2 | 3;
  setDailyRetargetCap: (v: 1 | 2 | 3) => void;
  scheduledStartAt: string;
  setScheduledStartAt: (v: string) => void;
  isBiddingEnabled: boolean;
  setIsBiddingEnabled: (v: boolean) => void;
  bidPrice: number;
  setBidPrice: (v: number) => void;
  highestBid: number;
  formatCurrency: (amount: number | string) => string;
  setStep: (step: number) => void;
}

export const NewsStepTargeting = React.memo(function NewsStepTargeting({
  isAdmin,
  customSponsorName,
  setCustomSponsorName,
  customSponsorHandle,
  setCustomSponsorHandle,
  interest,
  setInterest,
  country,
  setCountry,
  billingCountry,
  state,
  setState,
  province,
  setProvince,
  campaignDays,
  setCampaignDays,
  highlightType,
  setHighlightType,
  dailyRetargetCap,
  setDailyRetargetCap,
  scheduledStartAt,
  setScheduledStartAt,
  isBiddingEnabled,
  setIsBiddingEnabled,
  bidPrice,
  setBidPrice,
  highestBid,
  formatCurrency,
  setStep,
}: NewsStepTargetingProps) {
  const pricingCountry = billingCountry || country;
  const daysCount = Math.max(1, Number(campaignDays) || 1);
  const statusFloorNgn = getHighlightDailyFloorRateNgn("status", pricingCountry);
  const feedBaseFloorNgn = getHighlightDailyFloorRateNgn("feed", pricingCountry);
  const feedBaseFloorLocal = getHighlightDailyFloorRateLocal("feed", pricingCountry);
  const currencyCfg = getCurrencyConfig(pricingCountry);
  const floorDaily =
    highlightType === "feed"
      ? computeFeedRetargetDailyCost(dailyRetargetCap, feedBaseFloorNgn)
      : statusFloorNgn;
  const effectiveHighestBid = Math.max(floorDaily, Number(highestBid || 0));
  const effectiveBidRate = isBiddingEnabled ? Math.max(floorDaily, Number(bidPrice || floorDaily)) : floorDaily;
  const startBase = scheduledStartAt
    ? new Date(`${scheduledStartAt.slice(0, 10)}T00:00:00`)
    : new Date();
  const validStart = isNaN(startBase.getTime()) ? new Date() : startBase;
  const endDate = new Date(validStart.getTime() + daysCount * 86_400_000);
  const fmt = (d: Date) =>
    d.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });

  const isLead = effectiveBidRate > effectiveHighestBid;
  const isMatched = effectiveBidRate === effectiveHighestBid && effectiveBidRate > floorDaily;

  return (
    <motion.div
      key="step-3"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={`${styles.formGroup} ${styles.targetingGroup}`}
    >
      {isAdmin && (
        <div className={`${styles.modernSectionCard} ${styles.adminSectionCard}`}>
          <div className={`${styles.modernSectionHeader} ${styles.adminSectionHeader}`}>
            <span className={`${styles.modernSectionTitle} ${styles.adminSectionTitle}`}>
              Admin: Custom Branding
            </span>
            <span className={`${styles.modernSectionBadge} ${styles.adminSectionBadge}`}>
              Publishing Active
            </span>
          </div>
          <div className={styles.modernSectionBody}>
            <div className={styles.formGroup}>
              <label className={styles.adminFieldLabel}>Custom Sponsor Name (Optional)</label>
              <input
                type="text"
                placeholder="e.g. ABC News (defaults to Sponsored)"
                value={customSponsorName}
                onChange={(e) => setCustomSponsorName(e.target.value)}
                className={styles.inputBox}
              />
            </div>
            <div className={styles.formGroup}>
              <label className={styles.adminFieldLabel}>Custom Handle (Optional)</label>
              <input
                type="text"
                placeholder="e.g. @abc_news (defaults to @Sponsored)"
                value={customSponsorHandle}
                onChange={(e) => setCustomSponsorHandle(e.target.value)}
                className={styles.inputBox}
              />
            </div>
          </div>
        </div>
      )}

      {/* Placement Tier & Fee Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>Highlight Placement &amp; Fee</span>
          <span className={styles.modernSectionBadge}>
            {highlightType === "feed"
              ? `${formatCurrency(floorDaily)}/day • Feed (${dailyRetargetCap}x/day)`
              : `${formatCurrency(statusFloorNgn)}/day • Flash Highlights`}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <p className={styles.sectionDescription}>
            Highlights boost urgent offers, drops, or announcements without earn bars. Pick <strong>Flash Highlights</strong> for tray-only visibility or <strong>Feed</strong> to enter user feeds.
          </p>
          <div className={styles.highlightTypeGrid} role="radiogroup" aria-label="Highlight placement type">
            <button
              type="button"
              role="radio"
              aria-checked={highlightType === "status"}
              onClick={() => {
                setHighlightType("status");
                setDailyRetargetCap(1);
                if (bidPrice < statusFloorNgn || highlightType === "feed") setBidPrice(statusFloorNgn);
              }}
              className={`${styles.highlightTypeCard} ${highlightType === "status" ? styles.highlightTypeCardSelected : ""}`}
            >
              <div className={styles.highlightTypeHeader}>
                <strong style={{ fontSize: "0.92rem", fontWeight: 600 }}>
                  Flash Highlights — {formatCurrency(statusFloorNgn)}/day
                </strong>
                <span
                  className={`${styles.highlightTypeRadio} ${highlightType === "status" ? styles.highlightTypeRadioSelected : ""}`}
                >
                  {highlightType === "status" ? <span className={styles.highlightTypeRadioDot} /> : null}
                </span>
              </div>
              <span style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 400, lineHeight: 1.45 }}>
                Tray-only placement (never in feed). Best for steady visibility. Boost adds days &amp; tray rank.
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={highlightType === "feed"}
              onClick={() => {
                setHighlightType("feed");
                const nextFloor = computeFeedRetargetDailyCost(dailyRetargetCap, feedBaseFloorNgn);
                if (bidPrice < nextFloor) setBidPrice(nextFloor);
              }}
              className={`${styles.highlightTypeCard} ${highlightType === "feed" ? styles.highlightTypeCardSelected : ""}`}
            >
              <div className={styles.highlightTypeHeader}>
                <strong style={{ fontSize: "0.92rem", fontWeight: 600 }}>
                  Feed Highlight — {formatCurrency(feedBaseFloorNgn)}/day
                </strong>
                <span
                  className={`${styles.highlightTypeRadio} ${highlightType === "feed" ? styles.highlightTypeRadioSelected : ""}`}
                >
                  {highlightType === "feed" ? <span className={styles.highlightTypeRadioDot} /> : null}
                </span>
              </div>
              <span style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 400, lineHeight: 1.45 }}>
                Appears inline in target feeds + tray (spaced &ge;5 ads apart, &lt;20% feed ceiling, up to 3x/24h on 3x tier).
              </span>
            </button>
          </div>

          {highlightType === "feed" && (
            <div style={{ marginTop: 12 }}>
              <label className={styles.fieldLabel} style={{ fontSize: "0.8rem", marginBottom: 6, display: "block" }}>
                Daily Audience Retargets (Max 3/day · +175% per tier)
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
                {([1, 2, 3] as const).map((tier) => {
                  const tierLocal = computeFeedRetargetDailyCost(tier, feedBaseFloorLocal);
                  const tierNgn = computeFeedRetargetDailyCost(tier, feedBaseFloorNgn);
                  const isSel = dailyRetargetCap === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => {
                        setDailyRetargetCap(tier);
                        if (bidPrice < tierNgn) setBidPrice(tierNgn);
                      }}
                      className={`${styles.durationBtn} ${isSel ? styles.durationBtnActive : ""}`}
                      style={{ textAlign: "left", padding: "10px 12px", height: "auto", display: "flex", flexDirection: "column", gap: 2 }}
                    >
                      <strong style={{ fontSize: "0.82rem" }}>
                        {tier} {tier === 1 ? "Retarget" : "Retargets"}/day
                      </strong>
                      <span style={{ fontSize: "0.74rem", opacity: 0.85 }}>
                        {currencyCfg.symbol}
                        {tierLocal.toLocaleString(undefined, {
                          minimumFractionDigits: tierLocal % 1 === 0 ? 0 : 2,
                          maximumFractionDigits: 2,
                        })}
                        /day
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className={styles.sectionDescription} style={{ marginTop: 6, marginBottom: 0 }}>
                3x retarget tier shows up to 3 spaced views/24h per viewer (every 8h); 1x/2x tiers remain capped at 2 views/brand per 24h.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Category Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>Category and Interest</span>
          <span className={styles.modernSectionBadge}>{interest || "Select Category"}</span>
        </div>
        <div className={styles.modernSectionBody}>
          <p className={styles.sectionDescription}>Select category.</p>
          <div className={styles.selectWrapper}>
            <CustomSelect
              value={interest}
              onChange={(val) => setInterest(val)}
              options={interests.map((cat) => ({
                value: cat,
                label: cat,
                icon: null,
              }))}
              placeholder="-- Search or select target category --"
            />
          </div>
        </div>
      </div>

      {/* Target Location Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>Target Location &amp; Coverage</span>
          <span className={styles.modernSectionBadge}>
            {province || state || country || "All Locations"}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <LocationSelector
            country={country}
            state={state}
            location={province}
            inputClass={styles.inputBox}
            labelClass={styles.fieldLabel}
            groupClass={styles.formGroup}
            cityLabel="Province"
            onChange={({ country: c, state: s, location: loc }) => {
              setCountry(c);
              setState(s);
              setProvince(loc);
            }}
          />
        </div>
      </div>

      {/* Duration Selector Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>Campaign Duration &amp; Start Schedule</span>
          <span className={styles.modernSectionBadge}>
            {campaignDays} {campaignDays === 1 ? "Day" : "Days"}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <p className={styles.sectionDescription}>
            Select highlight duration (1–90 days). Your highlight automatically expires after its scheduled duration.
          </p>
          <div className={styles.durationContainer}>
            {[1, 3, 5, 7, 14, 30].map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => setCampaignDays(num)}
                className={`${styles.durationBtn} ${campaignDays === num ? styles.durationBtnActive : ""}`}
              >
                {num} {num === 1 ? "Day" : "Days"}
              </button>
            ))}
          </div>
          <div className={styles.formGroup} style={{ marginTop: 10 }}>
            <label className={styles.fieldLabel} style={{ fontSize: "0.78rem" }}>
              Or enter custom duration (1–90 days)
            </label>
            <input
              type="number"
              min={1}
              max={90}
              value={campaignDays}
              onChange={(e) => {
                const parsed = parseInt(e.target.value, 10);
                setCampaignDays(isNaN(parsed) ? 1 : Math.max(1, Math.min(90, parsed)));
              }}
              className={styles.inputBox}
            />
          </div>

          <div className={styles.formGroup} style={{ marginTop: 14 }}>
            <label className={styles.fieldLabel}>When Highlight Should Start</label>
            <div className={styles.durationContainer} style={{ marginBottom: scheduledStartAt ? 10 : 0 }}>
              <button
                type="button"
                onClick={() => setScheduledStartAt("")}
                className={`${styles.durationBtn} ${!scheduledStartAt ? styles.durationBtnActive : ""}`}
              >
                Start Upon Approval
              </button>
              <button
                type="button"
                onClick={() => {
                  const defaultStart = new Date().toISOString().slice(0, 10);
                  setScheduledStartAt(scheduledStartAt ? scheduledStartAt.slice(0, 10) : defaultStart);
                }}
                className={`${styles.durationBtn} ${Boolean(scheduledStartAt) ? styles.durationBtnActive : ""}`}
              >
                Pick Start Date (Calendar)
              </button>
            </div>
            {scheduledStartAt && (
              <div style={{ marginTop: 8 }}>
                <label className={styles.fieldLabel} style={{ fontSize: "0.78rem" }}>Start Day</label>
                <input
                  type="date"
                  value={scheduledStartAt.slice(0, 10)}
                  min={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setScheduledStartAt(e.target.value)}
                  className={styles.inputBox}
                />
              </div>
            )}
            <div
              style={{
                marginTop: 10,
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--card-bg)",
                border: "1px solid var(--card-border)",
                fontSize: "0.82rem",
                color: "var(--foreground)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div>
                <strong>Start Day:</strong>{" "}
                {scheduledStartAt ? fmt(validStart) : `${fmt(validStart)} (Upon Approval)`}
              </div>
              <div>
                <strong>Scheduled Expiry:</strong>{" "}
                <span style={{ color: "var(--primary)", fontWeight: 700 }}>{fmt(endDate)}</span>{" "}
                <span style={{ color: "var(--text-muted)" }}>
                  ({daysCount} {daysCount === 1 ? "day" : "days"} scheduled window)
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Priority Spotlight Bidding Card */}
      <div className={`${styles.modernSectionCard} ${isBiddingEnabled ? styles.biddingCardActive : ""}`}>
        <div className={styles.modernSectionHeader}>
          <div className={styles.spotlightHeaderLeft}>
            <div className={styles.spotlightIconCircle}>
              <TrendingUp size={16} className={styles.spotlightZapIcon} />
            </div>
            <div className={styles.spotlightTitleCol}>
              <div className={styles.spotlightTitleRow}>
                <span className={styles.modernSectionTitle}>Priority Spotlight Auction</span>
                <span
                  className={`${styles.modernSectionBadge} ${
                    isBiddingEnabled ? styles.biddingBadgeActive : ""
                  }`}
                >
                  {isBiddingEnabled ? "Spotlight Active" : "Standard Feed"}
                </span>
              </div>
              <p className={styles.spotlightSubtitle}>Bid for top carousel position.</p>
            </div>
          </div>

          <label className={styles.spotlightSwitch} aria-label="Toggle Spotlight Bidding">
            <input
              type="checkbox"
              checked={isBiddingEnabled}
              onChange={(e) => setIsBiddingEnabled(e.target.checked)}
            />
            <span className={styles.spotlightSlider}></span>
          </label>
        </div>

        <AnimatePresence initial={false}>
          {isBiddingEnabled && (
            <motion.div
              key="news-bidding-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
              className={styles.modernSectionBody}
            >
              <div className={styles.spotlightContextBanner}>
                <div className={styles.spotlightContextItem}>
                  <span className={styles.spotlightContextLabel}>Target Category</span>
                  <span className={styles.spotlightContextValue}>{interest || "General News"}</span>
                </div>
                <div className={styles.spotlightContextDivider} />
                <div className={styles.spotlightContextItem}>
                  <span className={styles.spotlightContextLabel}>Standard Daily Rate</span>
                  <span className={styles.spotlightContextValue}>{formatCurrency(floorDaily)}/day</span>
                </div>
                <div className={styles.spotlightContextDivider} />
                <div className={styles.spotlightContextItem}>
                  <span className={styles.spotlightContextLabel}>Current Top Bid</span>
                  <span className={`${styles.spotlightContextValue} ${styles.spotlightTopBidVal}`}>
                    {formatCurrency(effectiveHighestBid)}/day
                  </span>
                </div>
              </div>

              <div
                className={`${styles.spotlightRankCard} ${
                  isLead
                    ? styles.rankCardSpotlight
                    : isMatched
                    ? styles.rankCardMatched
                    : styles.rankCardChallenger
                }`}
              >
                <div className={styles.spotlightRankHeader}>
                  <div className={styles.spotlightRankCol}>
                    <span className={styles.spotlightRankTitle}>
                      {isLead ? "#1 Spotlight" : isMatched ? "Matched Top Bid" : "Challenger"}
                    </span>
                    <p className={styles.spotlightRankDesc}>
                      {isLead
                        ? "Priority placement in tray & feed rotation."
                        : isMatched
                        ? "Shared top rotation."
                        : `Increase bid above ${formatCurrency(effectiveHighestBid)}/day for priority placement.`}
                    </p>
                  </div>
                </div>
              </div>

              <div className={styles.spotlightPresets}>
                <span className={styles.spotlightSectionLabel}>Quick Outbid Presets</span>
                <div className={styles.spotlightPresetRow}>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.96 }}
                    className={`${styles.spotlightPresetChip} ${
                      effectiveBidRate === effectiveHighestBid ? styles.presetChipActive : ""
                    }`}
                    onClick={() => setBidPrice(effectiveHighestBid)}
                  >
                    <span>Match Top</span>
                    <strong>{formatCurrency(effectiveHighestBid)}</strong>
                  </motion.button>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.96 }}
                    className={`${styles.spotlightPresetChip} ${
                      effectiveBidRate === effectiveHighestBid + (highlightType === "feed" ? 2500 : 200)
                        ? styles.presetChipActive
                        : ""
                    }`}
                    onClick={() => setBidPrice(effectiveHighestBid + (highlightType === "feed" ? 2500 : 200))}
                  >
                    <span>+{formatCurrency(highlightType === "feed" ? 2500 : 200)} Lead</span>
                    <strong>{formatCurrency(effectiveHighestBid + (highlightType === "feed" ? 2500 : 200))}</strong>
                  </motion.button>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.96 }}
                    className={`${styles.spotlightPresetChip} ${
                      effectiveBidRate === effectiveHighestBid + (highlightType === "feed" ? 5000 : 500)
                        ? styles.presetChipActive
                        : ""
                    }`}
                    onClick={() => setBidPrice(effectiveHighestBid + (highlightType === "feed" ? 5000 : 500))}
                  >
                    <span>+{formatCurrency(highlightType === "feed" ? 5000 : 500)} Outbid</span>
                    <strong>{formatCurrency(effectiveHighestBid + (highlightType === "feed" ? 5000 : 500))}</strong>
                  </motion.button>
                </div>
              </div>

              <div className={styles.formGroup}>
                <span className={styles.spotlightSectionLabel}>Custom Daily Bid (NGN base)</span>
                <input
                  type="number"
                  min={floorDaily}
                  step={highlightType === "feed" ? 500 : 100}
                  value={effectiveBidRate}
                  onChange={(e) => {
                    const parsed = parseFloat(e.target.value);
                    setBidPrice(Number.isFinite(parsed) && parsed > 0 ? Math.max(floorDaily, parsed) : floorDaily);
                  }}
                  className={styles.inputBox}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Always-Visible Highlight Cost Summary (outside Priority Bidding) */}
      <div className={styles.spotlightCalcSummary} data-testid="highlight-cost-summary">
        <div className={styles.spotlightCalcRow}>
          <span>Placement</span>
          <strong>
            {highlightType === "feed"
              ? `Feed (${dailyRetargetCap}x/day)`
              : "Flash Highlights (Tray)"}
          </strong>
        </div>
        <div className={styles.spotlightCalcRow}>
          <span>Duration</span>
          <strong>
            {daysCount} {daysCount === 1 ? "day" : "days"}
          </strong>
        </div>
        <div className={styles.spotlightCalcRow}>
          <span>{isBiddingEnabled ? "Daily Bid Rate" : "Daily Rate"}</span>
          <strong>{formatCurrency(effectiveBidRate)}/day</strong>
        </div>
        <div className={`${styles.spotlightCalcRow} ${styles.spotlightCalcTotal}`}>
          <span>Total Amount</span>
          <div className={styles.spotlightTotalWrap}>
            <RollingCounter
              value={
                currencyCfg.code === "USD"
                  ? Number(((effectiveBidRate * daysCount) / 1500).toFixed(2))
                  : effectiveBidRate * daysCount
              }
              currencyPrefix={currencyCfg.symbol}
              decimals={currencyCfg.code === "USD" ? 2 : 0}
              durationMs={600}
            />
          </div>
        </div>
      </div>

      <div className={styles.stepActionsBetweenTight}>
        <motion.button
          whileTap={{ scale: 0.97 }}
          onClick={() => setStep(2)}
          className={styles.secondaryNavBtn}
        >
          Back
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.01 }}
          disabled={!interest}
          onClick={() => setStep(4)}
          className={styles.primaryNavBtn}
        >
          Continue to Preview
        </motion.button>
      </div>
    </motion.div>
  );
});
