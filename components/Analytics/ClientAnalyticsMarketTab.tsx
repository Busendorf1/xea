"use client";

import React, { useId } from "react";
import { motion } from "framer-motion";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./ClientAnalyticsTabs.module.css";
import ClientAnalyticsChart from "./ClientAnalyticsChart";
import {
  type ClientAttentionUnitKey,
  type ClientAttentionUnitSummary,
  type ClientMarketAnalyticsResponse,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";

interface ClientAnalyticsMarketTabProps {
  marketData: ClientMarketAnalyticsResponse | null;
  unitOrder: readonly ClientAttentionUnitKey[];
  selectedUnit: ClientAttentionUnitKey;
  onSelectUnit: (unit: ClientAttentionUnitKey) => void;
  activeUnitSummary: ClientAttentionUnitSummary | null;
  range: ClientTimeframe;
  onSelectRange: (range: ClientTimeframe) => void;
  userCountry: string | null;
  loadingMarket: boolean;
  formatMoney: (ngnVal: number | null | undefined) => string;
}

export default function ClientAnalyticsMarketTab({
  marketData,
  unitOrder,
  selectedUnit,
  onSelectUnit,
  activeUnitSummary,
  range,
  onSelectRange,
  userCountry,
  loadingMarket,
  formatMoney,
}: ClientAnalyticsMarketTabProps) {
  const { t } = useI18n();
  const demandGradId = `ca-demand-${useId().replace(/:/g, "")}`;
  const demandScore = marketData?.demandIndex
    ? Math.min(100, Math.max(0, marketData.demandIndex.currentScore))
    : 0;
  const demandFillWidth = (demandScore / 100) * 300;

  return (
    <div>
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.08 }}
        transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
        className={`${styles.sectionBlock} ${styles.sectionBlockFirst}`}
      >
        <div className={styles.sectionHead}>
          <div>
            <div className={styles.sectionEyebrow}>{t("analytics.unitValuation", "Unit Valuation")}</div>
            <h2 className={styles.sectionTitle}>{t("analytics.unitRatesTitle", "Attention Worth Rates")}</h2>
            <p className={styles.sectionSub}>
              {t(
                "analytics.unitRatesSub",
                "Select any attention duration unit to inspect its historical market rate."
              )}
            </p>
          </div>
        </div>

        <div className={styles.unitGrid}>
          {unitOrder.map((unitKey) => {
            const u = marketData?.units?.[unitKey];
            const isSelected = selectedUnit === unitKey;
            const changePct = u?.changePct ?? 0;
            const isUp = changePct > 0;
            const isDown = changePct < 0;

            return (
              <motion.button
                key={unitKey}
                type="button"
                whileTap={{ scale: 0.985 }}
                onClick={() => onSelectUnit(unitKey)}
                className={`${styles.unitCard} ${isSelected ? styles.unitCardActive : ""}`}
                aria-pressed={isSelected}
              >
                <div className={styles.unitCardTop}>
                  <span className={styles.unitLabel}>{u?.label || unitKey}</span>
                  <span className={styles.unitShortBadge}>{u?.shortLabel || ""}</span>
                </div>

                <div className={styles.unitPriceVal}>{u ? formatMoney(u.rateNgn) : "—"}</div>

                <div className={styles.unitMetaRow}>
                  <span
                    className={`${styles.deltaPill} ${
                      isDown ? styles.deltaDown : isUp ? styles.deltaUp : styles.deltaFlat
                    }`}
                  >
                    {isDown ? (
                      <TrendingDown size={12} />
                    ) : isUp ? (
                      <TrendingUp size={12} />
                    ) : (
                      <Minus size={12} />
                    )}
                    <span>
                      {changePct >= 0 ? "+" : ""}
                      {changePct.toFixed(2)}%
                    </span>
                  </span>
                  {u && (
                    <span>
                      {t("analytics.rangePrefix", "Range:")} {formatMoney(u.lowNgn)} – {formatMoney(u.highNgn)}
                    </span>
                  )}
                </div>
              </motion.button>
            );
          })}
        </div>

        <ClientAnalyticsChart
          series={activeUnitSummary?.series ?? null}
          range={range}
          onSelectRange={onSelectRange}
          userCountry={userCountry}
          loading={loadingMarket}
          eyebrow={
            activeUnitSummary
              ? `${activeUnitSummary.label} ${t("analytics.unitRateSuffix", "Rate")}`
              : t("analytics.unitRateEyebrow", "Attention Unit Rate")
          }
        />
      </motion.section>

      <motion.section
        initial={{ opacity: 0, y: 14 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.08 }}
        transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
        className={styles.sectionBlock}
      >
        <div className={styles.sectionHead}>
          <div>
            <div className={styles.sectionEyebrow}>{t("analytics.marketplaceIntensity", "Marketplace Intensity")}</div>
            <h2 className={styles.sectionTitle}>{t("analytics.demandIndexTitle", "Normalized Attention Demand Index")}</h2>
            <p className={styles.sectionSub}>
              {t(
                "analytics.demandIndexSub",
                "Aggregated competition index on a 0 to 100 scale across active platform demand."
              )}
            </p>
          </div>
        </div>

        {marketData?.demandIndex && (
          <div className={styles.demandHeroRow}>
            <div>
              <div className={styles.demandScoreWrap}>
                <span className={styles.demandScoreNum}>
                  {Math.round(marketData.demandIndex.currentScore * 10) / 10}
                </span>
                <span className={styles.demandScoreMax}>/ 100</span>
                <span className={styles.demandBandBadge}>
                  {marketData.demandIndex.bandLabel}
                </span>
              </div>
            </div>

            <div>
              <div className={styles.demandGaugeTrack}>
                <svg
                  className={styles.demandGaugeSvg}
                  viewBox="0 0 300 10"
                  preserveAspectRatio="none"
                  role="progressbar"
                  aria-label="Normalized attention demand index"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(demandScore * 10) / 10}
                >
                  <defs>
                    <linearGradient id={demandGradId} x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" className={styles.demandStopStart} />
                      <stop offset="100%" className={styles.demandStopEnd} />
                    </linearGradient>
                  </defs>
                  <rect
                    x={0}
                    y={0}
                    width={demandFillWidth}
                    height={10}
                    rx={5}
                    ry={5}
                    fill={`url(#${demandGradId})`}
                    className={styles.demandGaugeFillRect}
                  />
                </svg>
              </div>
              <div className={styles.demandScaleLabels}>
                <span>0 {t("analytics.demandQuiet", "Quiet")}</span>
                <span>50 {t("analytics.demandActive", "Active")}</span>
                <span>100 {t("analytics.demandPeak", "Peak")}</span>
              </div>
            </div>
          </div>
        )}

        <ClientAnalyticsChart
          series={marketData?.demandIndex?.series ?? null}
          range={range}
          onSelectRange={onSelectRange}
          userCountry={userCountry}
          loading={loadingMarket}
          eyebrow={`${t("analytics.demandAxis", "Demand Index")} (0–100)`}
        />
      </motion.section>
    </div>
  );
}
