"use client";

import React from "react";
import { ArrowRight } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import AdminStockChart from "../AdminStockChart";
import ErrorBoundary from "@/components/ui/ErrorBoundary";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import {
  AT_A_GLANCE_METRICS,
  GRANULARITY_OPTIONS,
  type ChartLaunchRequest,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import type { PlatformFinancialSummary } from "@/lib/admin/adminMarketMetrics";
import { MetricInfoTip } from "./marketIntelShared";

interface OverviewHeadlineAndPulseProps {
  summary: PlatformFinancialSummary;
  showAdminBalance: boolean;
  formatCurrency: (amount: number | string) => string;
  maskMoney: (v: number | string) => string;
  pulseMetric: TimeseriesMetricKey;
  setPulseMetric: (m: TimeseriesMetricKey) => void;
  pulseGranularity: TimeseriesGranularity;
  setPulseGranularity: (g: TimeseriesGranularity) => void;
  pulseData: TimeseriesResponse | null;
  pulseLoading: boolean;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
}

export default function OverviewHeadlineAndPulse({
  summary: s,
  showAdminBalance,
  formatCurrency,
  maskMoney,
  pulseMetric,
  setPulseMetric,
  pulseGranularity,
  setPulseGranularity,
  pulseData,
  pulseLoading,
  onOpenChart,
  launchChart,
}: OverviewHeadlineAndPulseProps) {
  return (
    <>
      {/* 1. Headline Financial Strip */}
      <section className={styles.edSection}>
        <div className={styles.edMetricGrid}>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              Platform GDP (Total Entered)
              <MetricInfoTip text="Total paid money entered into the platform across all Paid Ads (Active + Pending + Concluded) and Highlights (Active + Pending + Concluded), including boosts. Excludes free admin broadcasts." />
              {onOpenChart && (
                <GraphTriggerButton
                  title="Graph Platform GDP over time"
                  onClick={() =>
                    launchChart({
                      metric: "gdp",
                      title: "Platform GDP (Paid Volume Entered)",
                    })
                  }
                />
              )}
            </span>
            <span className={styles.edMetricValue} title={maskMoney(s.platformGdpTotal)}>
              {maskMoney(s.platformGdpTotal)}
            </span>
            <span className={styles.edMetricNote}>
              Ads {maskMoney(s.totalAdsVolume)} · Highlights {maskMoney(s.totalHighlightsVolume)}
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              In Circulation (Live Ads)
              <MetricInfoTip text="Unspent balance still inside ACTIVE running paid ads only (Active Budget minus Delivered Spend). Excludes pending approval queues and Highlights. This is the live pool users are exhausting right now." />
              {onOpenChart && (
                <GraphTriggerButton
                  title="Graph Money in Circulation"
                  onClick={() =>
                    launchChart({
                      metric: "circulation",
                      title: "Money in Circulation (Active Unexhausted Pool)",
                    })
                  }
                />
              )}
            </span>
            <span className={styles.edMetricValue} title={maskMoney(s.inCirculationTotal)}>
              {maskMoney(s.inCirculationTotal)}
            </span>
            <span className={styles.edMetricNote}>
              82% earner pool left: {maskMoney(s.yetToBePaidOutActiveEarnerPool)}
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              Bidding &amp; Boosted Pool
              <MetricInfoTip text="Dedicated capital committed via priority Bidding (is_bidded / bid_price campaigns & highlights) plus Boosted add-on budgets." />
              {onOpenChart && (
                <GraphTriggerButton
                  title="Graph Bidding & Boosted Pool"
                  onClick={() =>
                    launchChart({
                      metric: "bidding_pool",
                      title: "Bidding Pool & Boosted Capital",
                    })
                  }
                />
              )}
            </span>
            <span className={styles.edMetricValue} title={maskMoney(s.totalBidAndBoostPoolWorth)}>
              {maskMoney(s.totalBidAndBoostPoolWorth)}
            </span>
            <span className={styles.edMetricNote}>
              Bids {maskMoney(s.totalBiddingPoolWorth)} ({maskMoney(s.activeBiddingPoolWorth)}{" "}
              active) · Boosts {maskMoney(s.totalBoostedPoolWorth)}
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              Platform Earned (Realized)
              <MetricInfoTip text="Realized platform ad margin (Delivered Ad Spend minus User Earner Credits Issued — captures both the 18% fee and unmonetized retained views) + Total Highlights Revenue + Forfeited Absorbed." />
              {onOpenChart && (
                <GraphTriggerButton
                  title="Graph Platform Revenue"
                  onClick={() =>
                    launchChart({
                      metric: "platform_revenue",
                      title: "Platform Realized Revenue",
                    })
                  }
                />
              )}
            </span>
            <span
              className={styles.edMetricValue}
              title={maskMoney(s.platformTotalEarnedIncludingHighlights)}
            >
              {maskMoney(s.platformTotalEarnedIncludingHighlights)}
            </span>
            <span className={styles.edMetricNote}>
              Accruing 18% live: {maskMoney(s.platformEarningAccruingMinFee)} · Today{" "}
              {maskMoney(s.platformEarningToday)}
            </span>
          </div>
        </div>
      </section>

      {/* 1b. Live Platform Metrics (Seconds -> Years) */}
      <section className={styles.edSection}>
        <div className={styles.edStockCard}>
          <div className={styles.edStockHeader}>
            <div>
              <p className={styles.edSectionEyebrow}>Live Platform Metrics</p>
              <h2 className={styles.edSectionTitle}>
                {AT_A_GLANCE_METRICS.find((m) => m.metric === pulseMetric)?.label ||
                  "Platform Metrics"}
              </h2>
            </div>

            <div className={localStyles.pulseControlsRow}>
              <div className={styles.edGranularityBar} role="tablist" aria-label="Pulse timeframe">
                {GRANULARITY_OPTIONS.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setPulseGranularity(g.id)}
                    className={`${styles.edGranularityBtn} ${
                      pulseGranularity === g.id ? styles.edGranularityBtnActive : ""
                    }`}
                    title={g.windowLabel}
                  >
                    {g.shortLabel}
                  </button>
                ))}
              </div>
              {onOpenChart && (
                <button
                  type="button"
                  className={styles.edGhostBtn}
                  onClick={() =>
                    launchChart({
                      metric: pulseMetric,
                      title:
                        AT_A_GLANCE_METRICS.find((m) => m.metric === pulseMetric)?.label ||
                        "Platform Pulse",
                      defaultGranularity: pulseGranularity,
                    })
                  }
                >
                  <span>Expand</span>
                  <ArrowRight size={13} />
                </button>
              )}
            </div>
          </div>

          <div className={`${styles.edMetricQuickPills} ${localStyles.quickPillsSpacer}`}>
            {AT_A_GLANCE_METRICS.map((m) => (
              <button
                key={m.metric}
                type="button"
                onClick={() => setPulseMetric(m.metric)}
                className={`${styles.edMetricQuickPill} ${
                  pulseMetric === m.metric ? styles.edMetricQuickPillActive : ""
                }`}
                title={m.subtitle}
              >
                {m.label}
              </button>
            ))}
          </div>

          <ErrorBoundary label="Market pulse chart">
            <AdminStockChart
              data={pulseData}
              metric={pulseMetric}
              loading={pulseLoading}
              height={196}
              formatCurrency={formatCurrency}
              showAdminBalance={showAdminBalance}
              granularity={pulseGranularity}
              onSelectGranularity={setPulseGranularity}
            />
          </ErrorBoundary>
        </div>
      </section>

      {/* 1c. Bidding Pool & Worth of Attention Across Time Units */}
      <section className={styles.edSection}>
        <div className={styles.edSectionHead}>
          <div>
            <p className={styles.edSectionEyebrow}>Attention Valuation &amp; Priority Pools</p>
            <h2 className={styles.edSectionTitle}>
              Worth of Attention (1 View, 20s, 60s, 1h, 1d, 1w, 1m) &amp; Bidding Pool
            </h2>
          </div>
        </div>

        <div className={styles.edAttentionUnitGrid}>
          {(
            [
              {
                label: "1 Attention (Avg View)",
                val: maskMoney(s.worthOfOneAttention),
                metric: "attention_worth_1" as const,
              },
              {
                label: "20 Seconds Block",
                val: maskMoney(s.worthOf16Seconds),
                metric: "attention_worth_16s" as const,
              },
              {
                label: "60 Seconds (1 Min)",
                val: maskMoney(s.worthOf60Seconds),
                metric: "attention_worth_60s" as const,
              },
              {
                label: "1 Hour Attention",
                val: maskMoney(s.worthOf1Hour),
                metric: "attention_worth_1h" as const,
              },
              {
                label: "1 Day (24h) Attention",
                val: maskMoney(s.worthOf1Day),
                metric: "attention_worth_1d" as const,
              },
              {
                label: "1 Week Attention",
                val: maskMoney(s.worthOf1Week),
                metric: "attention_worth_1w" as const,
              },
              {
                label: "1 Month (30d) Attention",
                val: maskMoney(s.worthOf1Month),
                metric: "attention_worth_1m" as const,
              },
            ] as const
          ).map((item) => (
            <div key={item.metric} className={styles.edMetricCellFlat}>
              <span className={styles.edMetricLabel}>
                {item.label}
                {onOpenChart && (
                  <GraphTriggerButton
                    title={`Graph ${item.label} over time`}
                    onClick={() =>
                      launchChart({
                        metric: item.metric,
                        title: `Worth of ${item.label}`,
                      })
                    }
                  />
                )}
              </span>
              <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                {item.val}
              </span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
