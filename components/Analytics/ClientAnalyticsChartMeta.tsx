"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./ClientAnalyticsChartMeta.module.css";
import {
  type ClientMetricGuide,
  type ClientMetricSeries,
} from "@/lib/analytics/clientAnalyticsDefs";
import { formatSeriesValue, formatSignedDelta } from "./analyticsChartUtils";

interface ClientAnalyticsChartMetaProps {
  series: ClientMetricSeries;
  unit: ClientMetricSeries["unit"];
  userCountry?: string | null;
  levelMetric: boolean;
  isDown: boolean;
  rangePct: number;
  containerW: number;
  nonZeroBucketCount: number;
  totalPointsCount: number;
  guide: ClientMetricGuide | null;
}

export default function ClientAnalyticsChartMeta({
  series,
  unit,
  userCountry,
  levelMetric,
  isDown,
  rangePct,
  containerW,
  nonZeroBucketCount,
  totalPointsCount,
  guide,
}: ClientAnalyticsChartMetaProps) {
  const { t } = useI18n();
  const trackW = Math.max(220, Math.round(containerW - 36));
  const clampedPct = Math.min(100, Math.max(0, rangePct));
  const fillW = (clampedPct / 100) * trackW;
  const thumbCx = Math.min(trackW - 7, Math.max(7, fillW));

  const localizedGuide = guide
    ? (() => {
        if (series.metric === "demand_index") {
          return {
            what: t("analytics.guideDemandWhat", guide.what),
            up: t("analytics.guideDemandUp", guide.up),
            down: t("analytics.guideDemandDown", guide.down),
          };
        }
        if (series.metric.startsWith("attention_")) {
          return {
            what: t("analytics.guideRateWhat", guide.what),
            up: t("analytics.guideRateUp", guide.up),
            down: t("analytics.guideRateDown", guide.down),
          };
        }
        if (series.metric === "personal_earnings") {
          return {
            what: t("analytics.guideEarnWhat", guide.what),
            up: t("analytics.guideEarnUp", guide.up),
            down: t("analytics.guideEarnDown", guide.down),
          };
        }
        if (series.metric === "personal_spend") {
          return {
            what: t("analytics.guideSpendWhat", guide.what),
            up: t("analytics.guideSpendUp", guide.up),
            down: t("analytics.guideSpendDown", guide.down),
          };
        }
        if (series.metric === "personal_views") {
          return {
            what: t("analytics.guideViewsWhat", guide.what),
            up: t("analytics.guideViewsUp", guide.up),
            down: t("analytics.guideViewsDown", guide.down),
          };
        }
        return guide;
      })()
    : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.12 }}
      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      className={styles.metaBlock}
    >
      <div className={styles.rangeCard}>
        <div className={styles.rangeLabels}>
          <div className={styles.rangeCol}>
            <span className={styles.rangeCaption}>{t("analytics.periodLow", "Period Low")}</span>
            <strong className={styles.rangeVal}>
              {formatSeriesValue(series.low, unit, userCountry)}
            </strong>
          </div>
          <div className={`${styles.rangeCol} ${styles.rangeColEnd}`}>
            <span className={styles.rangeCaption}>{t("analytics.periodHigh", "Period High")}</span>
            <strong className={styles.rangeVal}>
              {formatSeriesValue(series.high, unit, userCountry)}
            </strong>
          </div>
        </div>
        <svg
          className={styles.rangeTrackSvg}
          viewBox={`0 0 ${trackW} 16`}
          width="100%"
          height="16"
          role="presentation"
          aria-hidden="true"
        >
          <rect
            x={0}
            y={5}
            width={trackW}
            height={6}
            rx={3}
            className={styles.rangeTrackRect}
          />
          <rect
            x={0}
            y={5}
            width={fillW}
            height={6}
            rx={3}
            className={isDown ? styles.rangeFillDown : styles.rangeFillUp}
          />
          <circle
            cx={thumbCx}
            cy={8}
            r={5.5}
            strokeWidth={3}
            className={isDown ? styles.rangeThumbDown : styles.rangeThumbUp}
          />
        </svg>
      </div>

      <div className={styles.statStrip}>
        {levelMetric ? (
          <>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.periodOpen", "Period Open")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.startValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.currentLevel", "Current Level")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.currentValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.periodAvg", "Period Average")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.avg, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.periodChange", "Period Change")}</span>
              <strong className={styles.subMetricVal}>
                {formatSignedDelta(series.periodDelta, unit, userCountry)} (
                {series.periodDeltaPct >= 0 ? "+" : ""}
                {series.periodDeltaPct.toFixed(2)}%)
              </strong>
            </div>
          </>
        ) : (
          <>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.periodTotal", "Period Total")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.total, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.latestBucket", "Latest Bucket")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.currentValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.avgPerBucket", "Average / Bucket")}</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.avg, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>{t("analytics.activeBuckets", "Active Buckets")}</span>
              <strong className={styles.subMetricVal}>
                {nonZeroBucketCount.toLocaleString()} / {totalPointsCount.toLocaleString()}
              </strong>
            </div>
          </>
        )}
      </div>

      {localizedGuide && (
        <div className={styles.guideCard}>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>{t("analytics.whatMeasures", "What it measures")}</span>
            <p className={styles.guideText}>{localizedGuide.what}</p>
          </div>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>{t("analytics.whenRises", "When it rises")}</span>
            <p className={styles.guideText}>{localizedGuide.up}</p>
          </div>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>{t("analytics.whenFalls", "When it falls")}</span>
            <p className={styles.guideText}>{localizedGuide.down}</p>
          </div>
        </div>
      )}
    </motion.div>
  );
}
