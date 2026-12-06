"use client";

import React from "react";
import { motion } from "framer-motion";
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
  const trackW = Math.max(220, Math.round(containerW - 36));
  const clampedPct = Math.min(100, Math.max(0, rangePct));
  const fillW = (clampedPct / 100) * trackW;
  const thumbCx = Math.min(trackW - 7, Math.max(7, fillW));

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
            <span className={styles.rangeCaption}>Period Low</span>
            <strong className={styles.rangeVal}>
              {formatSeriesValue(series.low, unit, userCountry)}
            </strong>
          </div>
          <div className={`${styles.rangeCol} ${styles.rangeColEnd}`}>
            <span className={styles.rangeCaption}>Period High</span>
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
              <span className={styles.subMetricLabel}>Period Open</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.startValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Current Level</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.currentValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Period Average</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.avg, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Period Change</span>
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
              <span className={styles.subMetricLabel}>Period Total</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.total, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Latest Bucket</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.currentValue, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Average / Bucket</span>
              <strong className={styles.subMetricVal}>
                {formatSeriesValue(series.avg, unit, userCountry)}
              </strong>
            </div>
            <div className={styles.statItem}>
              <span className={styles.subMetricLabel}>Active Buckets</span>
              <strong className={styles.subMetricVal}>
                {nonZeroBucketCount.toLocaleString()} / {totalPointsCount.toLocaleString()}
              </strong>
            </div>
          </>
        )}
      </div>

      {guide && (
        <div className={styles.guideCard}>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>What it measures</span>
            <p className={styles.guideText}>{guide.what}</p>
          </div>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>When it rises</span>
            <p className={styles.guideText}>{guide.up}</p>
          </div>
          <div className={styles.guideCol}>
            <span className={styles.guideLabel}>When it falls</span>
            <p className={styles.guideText}>{guide.down}</p>
          </div>
        </div>
      )}
    </motion.div>
  );
}
