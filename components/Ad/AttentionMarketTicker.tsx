"use client";

import React, { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { TrendingUp, ChevronRight, CheckCircle2 } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import styles from "./AttentionMarketTicker.module.css";
import RollingCounter from "@/components/ui/RollingCounter";
import {
  formatCurrency as globalFormatCurrency,
  getAdCategoryLabel,
  getLocalizedAdFloorRate,
  getUserCurrency,
  NGN_AD_RATES,
  NGN_PER_USD,
} from "@/lib/utils/currency";

export interface MarketRate {
  floorPrice: number;
  highestBid: number;
  totalBids: number;
}

interface AttentionMarketTickerProps {
  selectedCategory: string;
  country?: string | null;
  isBiddingEnabled: boolean;
  onToggleBidding: (enabled: boolean) => void;
  bidPrice: number;
  onBidPriceChange: (price: number) => void;
  impressions: number;
}

function buildInitialMarketRates(): Record<string, MarketRate> {
  const initial: Record<string, MarketRate> = {};
  for (const [cat, floor] of Object.entries(NGN_AD_RATES)) {
    initial[cat] = { floorPrice: floor, highestBid: floor, totalBids: 0 };
  }
  return initial;
}

function AttentionMarketTicker({
  selectedCategory,
  country,
  isBiddingEnabled,
  onToggleBidding,
  bidPrice,
  onBidPriceChange,
  impressions,
}: AttentionMarketTickerProps) {
  const [rates, setRates] = useState<Record<string, MarketRate>>(buildInitialMarketRates);
  const [inputError, setInputError] = useState("");
  const fetchSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const isEditingBidRef = useRef<boolean>(false);

  const fetchRates = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch("/api/bidding/market-rates", {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (seq !== fetchSeqRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (seq !== fetchSeqRef.current) return;
        if (data.marketRates) {
          setRates(data.marketRates);
        }
      }
    } catch (e: unknown) {
      if ((e as Error)?.name === "AbortError") return;
      console.error("Error fetching market rates:", e);
    }
  }, []);

  useEffect(() => {
    void fetchRates();
    if (!isBiddingEnabled) {
      return () => {
        abortRef.current?.abort();
      };
    }
    const interval = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void fetchRates();
      }
    }, 10000);
    return () => {
      clearInterval(interval);
      abortRef.current?.abort();
    };
  }, [isBiddingEnabled, fetchRates]);

  const isUSD = getUserCurrency(country) === "USD";
  const catKey = (selectedCategory || "business").toLowerCase();
  const localizedFloor = getLocalizedAdFloorRate(catKey, country);
  const baseNgnFloor = NGN_AD_RATES[catKey] ?? NGN_AD_RATES.business ?? 76;
  const rawCategoryRate = rates[catKey] || {
    floorPrice: baseNgnFloor,
    highestBid: baseNgnFloor,
    totalBids: 0,
  };
  const currentCategoryRate: MarketRate = useMemo(() => {
    if (!isUSD) {
      return {
        floorPrice: Math.max(localizedFloor, rawCategoryRate.floorPrice || localizedFloor),
        highestBid: Math.max(localizedFloor, rawCategoryRate.highestBid || localizedFloor),
        totalBids: rawCategoryRate.totalBids,
      };
    }
    const convertedTopBid = Math.round(((rawCategoryRate.highestBid || baseNgnFloor) / NGN_PER_USD) * 4 * 100) / 100;
    return {
      floorPrice: localizedFloor,
      highestBid: Math.max(localizedFloor, convertedTopBid),
      totalBids: rawCategoryRate.totalBids,
    };
  }, [isUSD, localizedFloor, baseNgnFloor, rawCategoryRate.floorPrice, rawCategoryRate.highestBid, rawCategoryRate.totalBids]);

  const categoryDisplayName = getAdCategoryLabel(catKey);

  const formatCurrency = (amt: number) => {
    if (isUSD) return globalFormatCurrency(amt, country);
    return "₦" + Math.round(amt).toLocaleString("en-NG");
  };

  const prevIsUsdRef = useRef(isUSD);
  const prevCatKeyRef = useRef(catKey);
  const prevEnabledRef = useRef(isBiddingEnabled);

  // Sync suggested bid ONLY on enable toggle, currency switch, category change, or initial 0 bid —
  // never fight the user's cursor while actively typing a custom bid rate.
  useEffect(() => {
    const currencyChanged = prevIsUsdRef.current !== isUSD;
    const categoryChanged = prevCatKeyRef.current !== catKey;
    const justEnabled = !prevEnabledRef.current && isBiddingEnabled;
    prevIsUsdRef.current = isUSD;
    prevCatKeyRef.current = catKey;
    prevEnabledRef.current = isBiddingEnabled;

    if (!isBiddingEnabled || isEditingBidRef.current) return;
    if (currencyChanged || categoryChanged || justEnabled || bidPrice <= 0) {
      const suggestedBid = Math.max(currentCategoryRate.highestBid, currentCategoryRate.floorPrice);
      onBidPriceChange(suggestedBid);
      setInputError("");
    }
  }, [
    isBiddingEnabled,
    isUSD,
    catKey,
    bidPrice,
    currentCategoryRate.floorPrice,
    currentCategoryRate.highestBid,
    onBidPriceChange,
  ]);

  const handlePriceInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    if (isNaN(val)) {
      onBidPriceChange(0);
      setInputError(`Bid must be at least ${formatCurrency(currentCategoryRate.floorPrice)}`);
      return;
    }
    onBidPriceChange(val);
    if (val < currentCategoryRate.floorPrice) {
      setInputError(`Bid cannot be lower than floor rate (${formatCurrency(currentCategoryRate.floorPrice)})`);
    } else {
      setInputError("");
    }
  };

  const handlePriceBlur = () => {
    isEditingBidRef.current = false;
    if (!bidPrice || bidPrice < currentCategoryRate.floorPrice) {
      onBidPriceChange(currentCategoryRate.floorPrice);
      setInputError("");
    }
  };

  const handlePresetClick = (multiplier: number, addition: number = 0) => {
    const base = Math.max(currentCategoryRate.highestBid, currentCategoryRate.floorPrice);
    const newBid = isUSD
      ? Math.round((base * multiplier + addition) * 100) / 100
      : Math.ceil(base * multiplier + addition);
    onBidPriceChange(newBid);
    setInputError("");
  };

  const activeBidRate = bidPrice || currentCategoryRate.floorPrice;
  const totalBiddedCost = activeBidRate * (impressions || 100);
  const nextBidAboveFloor = isUSD
    ? Math.round((currentCategoryRate.floorPrice + 0.01) * 100) / 100
    : Math.round(currentCategoryRate.floorPrice) + 1;
  const nextBidAboveTop = isUSD
    ? Math.round((currentCategoryRate.highestBid + 0.01) * 100) / 100
    : Math.round(currentCategoryRate.highestBid) + 1;
  const hasHigherBidder = currentCategoryRate.highestBid > currentCategoryRate.floorPrice;

  // Projected Rank Logic
  const rankStatus = useMemo(() => {
    if (!isBiddingEnabled) return "standard";
    if (bidPrice > currentCategoryRate.highestBid) return "spotlight";
    if (bidPrice === currentCategoryRate.highestBid && bidPrice > currentCategoryRate.floorPrice) return "matched";
    return "challenger";
  }, [isBiddingEnabled, bidPrice, currentCategoryRate.highestBid, currentCategoryRate.floorPrice]);

  return (
    <div className={`${styles.container} ${isBiddingEnabled ? styles.containerActive : ""}`}>
      {/* Header with Title and Toggle */}
      <div className={styles.headerBar}>
        <div className={styles.headerLeft}>
          <div className={styles.iconCircle}>
            <TrendingUp size={18} className={styles.zapIcon} />
          </div>
          <div className={styles.titleColumn}>
            <div className={styles.titleRow}>
              <h4 className={styles.headerTitle}>Priority Spotlight Auction</h4>
              <span className={`${styles.statusBadge} ${isBiddingEnabled ? styles.statusBadgeActive : ""}`}>
                {isBiddingEnabled ? "Priority Active" : "Standard Feed"}
              </span>
            </div>
            <p className={styles.headerSubtitle}>
              Bid for priority feed placement.
            </p>
          </div>
        </div>

        {/* Minimalist Apple Toggle */}
        <label className={styles.switch} aria-label="Toggle Priority Spotlight Auction">
          <input
            type="checkbox"
            checked={isBiddingEnabled}
            onChange={(e) => onToggleBidding(e.target.checked)}
          />
          <span className={styles.slider}></span>
        </label>
      </div>

      {/* Bidding Delivery Speed Guidance (always visible in bidding section) */}
      <p className={styles.biddingHintBox} role="note">
        {hasHigherBidder ? (
          <>
            The floor price is <strong>{formatCurrency(currentCategoryRate.floorPrice)}</strong>. If you bid{" "}
            <strong>{formatCurrency(nextBidAboveFloor)}</strong> or more, your content will deliver faster than
            content on the current floor price, and bid <strong>{formatCurrency(nextBidAboveTop)}</strong> or more
            to deliver faster than the current highest bidder (
            <strong>{formatCurrency(currentCategoryRate.highestBid)}</strong>).
          </>
        ) : (
          <>
            The floor price is <strong>{formatCurrency(currentCategoryRate.floorPrice)}</strong>. If you bid{" "}
            <strong>{formatCurrency(nextBidAboveFloor)}</strong> or more, your content will deliver faster than
            content on the current floor price and the current highest bidder (
            <strong>{formatCurrency(currentCategoryRate.highestBid)}</strong>).
          </>
        )}
      </p>

      {/* Expanded Spotlight Bidding Panel */}
      <AnimatePresence initial={false}>
        {isBiddingEnabled && (
          <motion.div
            key="bidding-panel"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            className={styles.biddingPanel}
          >
            {/* Market Context Banner */}
            <div className={styles.marketContextBanner}>
              <div className={styles.contextItem}>
                <span className={styles.contextLabel}>Target Category</span>
                <span className={styles.contextValue}>{categoryDisplayName}</span>
              </div>
              <div className={styles.contextDivider} />
              <div className={styles.contextItem}>
                <span className={styles.contextLabel}>Floor Rate</span>
                <span className={styles.contextValue}>{formatCurrency(currentCategoryRate.floorPrice)}</span>
              </div>
              <div className={styles.contextDivider} />
              <div className={styles.contextItem}>
                <span className={styles.contextLabel}>Current Top Bid</span>
                <span className={`${styles.contextValue} ${styles.topBidValue}`}>
                  {formatCurrency(currentCategoryRate.highestBid)}
                </span>
              </div>
            </div>

            {/* Projected Rank Card */}
            <div className={`${styles.rankCard} ${styles[`rankCard_${rankStatus}`]}`}>
              <div className={styles.rankHeader}>
                
                <div className={styles.rankTextColumn}>
                  <div className={styles.rankPillRow}>
                    <span className={styles.rankTitle}>
                      {rankStatus === "spotlight" ? "#1 Spotlight" : rankStatus === "matched" ? "Matched Top Bid" : "Challenger"}
                    </span>
                  </div>
                  <p className={styles.rankDescription}>
                    {rankStatus === "spotlight"
                      ? "Exclusive #1 placement (~4.5× faster delivery)."
                      : rankStatus === "matched"
                      ? "Top-of-feed rotation with highest bidder."
                      : "Prioritized rotation. Increase bid to claim #1 Spotlight."}
                  </p>
                </div>
              </div>
            </div>

            {/* Outbid Presets Chips */}
            <div className={styles.presetsSection}>
              <span className={styles.sectionLabel}>Quick Outbid</span>
              <div className={styles.presetChipsRow}>
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.96 }}
                  className={`${styles.presetChip} ${bidPrice === currentCategoryRate.highestBid ? styles.presetChipActive : ""}`}
                  onClick={() => handlePresetClick(1.0)}
                >
                  <span>Match Top</span>
                  <strong>{formatCurrency(currentCategoryRate.highestBid)}</strong>
                </motion.button>

                <motion.button
                  type="button"
                  whileTap={{ scale: 0.96 }}
                  className={`${styles.presetChip} ${bidPrice === (isUSD ? Math.round(currentCategoryRate.highestBid * 1.1 * 100) / 100 : Math.ceil(currentCategoryRate.highestBid * 1.1)) ? styles.presetChipActive : ""}`}
                  onClick={() => handlePresetClick(1.1)}
                >
                  <span>+10% Lead</span>
                  <strong>{formatCurrency(isUSD ? Math.round(currentCategoryRate.highestBid * 1.1 * 100) / 100 : Math.ceil(currentCategoryRate.highestBid * 1.1))}</strong>
                </motion.button>

                <motion.button
                  type="button"
                  whileTap={{ scale: 0.96 }}
                  className={`${styles.presetChip} ${bidPrice === (isUSD ? Math.round(currentCategoryRate.highestBid * 1.25 * 100) / 100 : Math.ceil(currentCategoryRate.highestBid * 1.25)) ? styles.presetChipActive : ""}`}
                  onClick={() => handlePresetClick(1.25)}
                >
                  <span>+25% Outbid</span>
                  <strong>{formatCurrency(isUSD ? Math.round(currentCategoryRate.highestBid * 1.25 * 100) / 100 : Math.ceil(currentCategoryRate.highestBid * 1.25))}</strong>
                </motion.button>
              </div>
            </div>

            {/* Custom Bid Input */}
            <div className={styles.customBidSection}>
              <div className={styles.inputHeader}>
                <span className={styles.sectionLabel}>Custom Bid Rate (per attention)</span>
                <span className={styles.currencyBadge}>{isUSD ? "USD" : "NGN"}</span>
              </div>
              <div className={styles.inputContainer}>
                <input
                  type="number"
                  step={isUSD ? "0.01" : "1"}
                  min={currentCategoryRate.floorPrice}
                  className={`${styles.bidInput} ${inputError ? styles.bidInputError : ""}`}
                  value={bidPrice || ""}
                  onFocus={() => {
                    isEditingBidRef.current = true;
                  }}
                  onChange={handlePriceInput}
                  onBlur={handlePriceBlur}
                  placeholder={currentCategoryRate.floorPrice.toString()}
                />
              </div>
              {inputError && <p className={styles.errorText}>{inputError}</p>}
            </div>

            {/* Real-time Impact Calculation Summary */}
            <div className={styles.calcSummaryBox}>
              <div className={styles.calcRow}>
                <span className={styles.calcLabel}>Target Attentions:</span>
                <strong className={styles.calcValue}>{impressions.toLocaleString()} attentions</strong>
              </div>
              <div className={styles.calcRow}>
                <span className={styles.calcLabel}>Rate per Attention:</span>
                <strong className={styles.calcValue}>{formatCurrency(activeBidRate)}</strong>
              </div>
              <div className={`${styles.calcRow} ${styles.calcTotalRow}`}>
                <span className={styles.totalLabel}>Total Campaign Cost:</span>
                <div className={styles.totalNumberWrap}>
                  <RollingCounter value={totalBiddedCost} currencyPrefix={isUSD ? "$" : "₦"} decimals={isUSD ? 2 : 0} durationMs={600} />
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default React.memo(AttentionMarketTicker);
