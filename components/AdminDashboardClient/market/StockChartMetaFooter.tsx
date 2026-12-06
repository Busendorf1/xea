"use client";

import React from "react";
import { motion } from "framer-motion";
import styles from "../adminStyles";
import localStyles from "../AdminStockChart.module.css";
import type {
  MetricGuide,
  MetricValueUnit,
  TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import { formatMetricValue } from "./stockChartUtils";

interface StockChartMetaFooterProps {
  compact: boolean;
  data: TimeseriesResponse | null;
  unit: MetricValueUnit;
  isLevelMetric: boolean;
  isDown: boolean;
  rangePct: number;
  trackWidth: number;
  nonZeroBucketCount: number;
  pointsCount: number;
  metricGuide: MetricGuide | null;
  formatCurrency: (amount: number | string) => string;
  showAdminBalance: boolean;
  periodTotalLabel?: string;
  allTimeTotalLabel?: string;
}

export default function StockChartMetaFooter({
  compact,
  data,
  unit,
  isLevelMetric,
  isDown,
  rangePct,
  trackWidth,
  nonZeroBucketCount,
  pointsCount,
  metricGuide,
  formatCurrency,
  showAdminBalance,
  periodTotalLabel = "Period Total",
  allTimeTotalLabel = "All-Time Total",
}: StockChartMetaFooterProps) {
  const safeTrackW = Math.max(200, Math.round(trackWidth));
  const thumbPad = 7;
  const usableTrackW = Math.max(40, safeTrackW - thumbPad * 2);
  const clampedPct = Math.min(100, Math.max(0, rangePct));
  const fillW = (usableTrackW * clampedPct) / 100;
  const thumbX = thumbPad + fillW;

  return (
    <>
      {!compact && data && (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.15 }}
          transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          className={styles.edStockMetaBlock}
        >
          <div className={styles.edRangeCard}>
            <div className={styles.edRangeLabels}>
              <div className={styles.edRangeCol}>
                <span className={styles.edRangeCaption}>Period Low</span>
                <strong className={styles.edRangeVal}>
                  {formatMetricValue(data.low, unit, formatCurrency, showAdminBalance)}
                </strong>
              </div>
              <div className={`${styles.edRangeCol} ${localStyles.rangeColEnd}`}>
                <span className={styles.edRangeCaption}>Period High</span>
                <strong className={styles.edRangeVal}>
                  {formatMetricValue(data.high, unit, formatCurrency, showAdminBalance)}
                </strong>
              </div>
            </div>

            <svg
              viewBox={`0 0 ${safeTrackW} 18`}
              height={18}
              className={localStyles.rangeSvg}
              role="progressbar"
              aria-label="Current position within period low-to-high range"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(clampedPct)}
            >
              <rect
                x={thumbPad}
                y={6}
                width={usableTrackW}
                height={6}
                rx={3}
                className={localStyles.rangeTrackBg}
              />
              <rect
                x={thumbPad}
                y={6}
                width={fillW}
                height={6}
                rx={3}
                className={isDown ? localStyles.rangeFillDown : localStyles.rangeFillUp}
              />
              <circle
                cx={thumbX}
                cy={9}
                r={5.5}
                className={isDown ? localStyles.rangeThumbDown : localStyles.rangeThumbUp}
              />
            </svg>
          </div>

          <div className={styles.edStockStatStrip}>
            {isLevelMetric ? (
              <>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Period Open</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(data.startValue, unit, formatCurrency, showAdminBalance)}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Current Level</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(data.currentValue, unit, formatCurrency, showAdminBalance)}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Period Average</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(data.avg, unit, formatCurrency, showAdminBalance)}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Period Spread</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(
                      Math.max(0, data.high - data.low),
                      unit,
                      formatCurrency,
                      showAdminBalance
                    )}
                  </strong>
                </div>
              </>
            ) : (
              <>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>
                    {data.allTimeTotal !== undefined ? allTimeTotalLabel : periodTotalLabel}
                  </span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(
                      data.allTimeTotal !== undefined ? data.allTimeTotal : data.total,
                      unit,
                      formatCurrency,
                      showAdminBalance
                    )}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Latest Bucket</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(data.currentValue, unit, formatCurrency, showAdminBalance)}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Average / Bucket</span>
                  <strong className={styles.edSubMetricVal}>
                    {formatMetricValue(data.avg, unit, formatCurrency, showAdminBalance)}
                  </strong>
                </div>
                <div className={styles.edStatItem}>
                  <span className={styles.edSubMetricLabel}>Active Buckets</span>
                  <strong className={styles.edSubMetricVal}>
                    {nonZeroBucketCount.toLocaleString()} / {pointsCount.toLocaleString()}
                  </strong>
                </div>
              </>
            )}
          </div>
        </motion.div>
      )}

      {metricGuide && (
        <div className={styles.edMetricGuideCard} aria-label="Metric guide">
          <div className={styles.edMetricGuideItem}>
            <span className={styles.edMetricGuideTag}>What it measures</span>
            <span className={styles.edMetricGuideText}>{metricGuide.what}</span>
          </div>
          <div className={styles.edMetricGuideItem}>
            <span className={styles.edMetricGuideTagUp}>When it rises</span>
            <span className={styles.edMetricGuideText}>{metricGuide.up}</span>
          </div>
          <div className={styles.edMetricGuideItem}>
            <span className={styles.edMetricGuideTagDown}>When it falls</span>
            <span className={styles.edMetricGuideText}>{metricGuide.down}</span>
          </div>
        </div>
      )}
    </>
  );
}
