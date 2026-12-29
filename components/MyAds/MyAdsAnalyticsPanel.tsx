"use client";

import React, { useId, useMemo, useState } from "react";
import { formatCurrency } from "@/lib/utils/currency";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { AnalyticsSeriesPoint, AnalyticsSummary } from "./types";
import type { GeoCountMapBundle } from "@/lib/ads/geoDistribution";
import GeoDistributionCard from "./GeoDistributionCard";
import styles from "./MyAdsAnalytics.module.css";

type ChartMetric = "views" | "clicks" | "ctr";

interface MyAdsAnalyticsPanelProps {
  series: AnalyticsSeriesPoint[];
  summary: AnalyticsSummary;
  totalFraudIntercepted?: number;
  currencyCountry?: string | null;
  autoRefreshEnabled?: boolean;
  geoDistribution?: GeoCountMapBundle | null;
}

function formatShortDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

export default function MyAdsAnalyticsPanel({
  series,
  summary,
  totalFraudIntercepted,
  currencyCountry,
  autoRefreshEnabled = false,
  geoDistribution,
}: MyAdsAnalyticsPanelProps) {
  const { t } = useI18n();
  const [metric, setMetric] = useState<ChartMetric>("views");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const chartUid = useId().replace(/:/g, "");

  const safeSeries = useMemo<AnalyticsSeriesPoint[]>(() => {
    if (Array.isArray(series) && series.length > 0) return series;
    const today = new Date().toISOString().slice(0, 10);
    return [{ date: today, views: summary.totalViews, clicks: summary.totalClicks, ctr: summary.avgCtr }];
  }, [series, summary]);

  const metricConfig = useMemo(() => {
    switch (metric) {
      case "clicks":
        return {
          label: "Daily Clicks",
          stroke: "var(--foreground)",
          fillStart: "var(--foreground)",
          fillStartOpacity: 0.14,
          fillEndOpacity: 0.01,
          dash: undefined as string | undefined,
          formatValue: (v: number) => Math.round(v).toLocaleString(),
          getValue: (pt: AnalyticsSeriesPoint) => pt.clicks,
        };
      case "ctr":
        return {
          label: "Daily CTR (%)",
          stroke: "var(--foreground)",
          fillStart: "var(--foreground)",
          fillStartOpacity: 0.1,
          fillEndOpacity: 0.0,
          dash: "4 3" as string | undefined,
          formatValue: (v: number) => `${v.toFixed(2)}%`,
          getValue: (pt: AnalyticsSeriesPoint) => pt.ctr,
        };
      case "views":
      default:
        return {
          label: "Daily Views",
          stroke: "var(--foreground)",
          fillStart: "var(--foreground)",
          fillStartOpacity: 0.18,
          fillEndOpacity: 0.01,
          dash: undefined as string | undefined,
          formatValue: (v: number) => Math.round(v).toLocaleString(),
          getValue: (pt: AnalyticsSeriesPoint) => pt.views,
        };
    }
  }, [metric]);

  const chartGeometry = useMemo(() => {
    const width = 720;
    const height = 200;
    const padLeft = 46;
    const padRight = 18;
    const padTop = 18;
    const padBottom = 30;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const values = safeSeries.map((pt) => Math.max(0, metricConfig.getValue(pt)));
    const rawMax = Math.max(...values, 0);
    const maxVal = rawMax > 0 ? rawMax * 1.15 : metric === "ctr" ? 5 : 10;

    const points = safeSeries.map((pt, idx) => {
      const x =
        safeSeries.length === 1
          ? padLeft + plotW / 2
          : padLeft + (idx / (safeSeries.length - 1)) * plotW;
      const val = Math.max(0, metricConfig.getValue(pt));
      const y = padTop + plotH - (val / maxVal) * plotH;
      return { x, y, val, pt };
    });

    const linePath = points
      .map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
      .join(" ");

    const areaPath =
      points.length > 0
        ? `${linePath} L ${points[points.length - 1].x.toFixed(2)} ${(padTop + plotH).toFixed(2)} L ${points[0].x.toFixed(2)} ${(padTop + plotH).toFixed(2)} Z`
        : "";

    const yTicks = [0, 0.5, 1].map((ratio) => ({
      ratio,
      y: padTop + plotH - ratio * plotH,
      value: maxVal * ratio,
    }));

    return { width, height, padLeft, padRight, padTop, padBottom, plotW, plotH, points, linePath, areaPath, yTicks };
  }, [safeSeries, metricConfig, metric]);

  const activePoint =
    hoveredIdx !== null && chartGeometry.points[hoveredIdx]
      ? chartGeometry.points[hoveredIdx]
      : chartGeometry.points[chartGeometry.points.length - 1];

  const effectiveFraudIntercepted = Math.max(
    Number(totalFraudIntercepted ?? 0),
    Number(summary.totalFraudIntercepted ?? 0)
  );

  const financialItems = [
    {
      label: t("myads.totalSpend", "Total Spend"),
      value: formatCurrency(summary.totalSpend, currencyCountry, { convertFromNgn: true }),
    },
    {
      label: t("myads.effectiveCpv", "Effective CPV"),
      value: summary.effectiveCpv > 0 ? formatCurrency(summary.effectiveCpv, currencyCountry, { convertFromNgn: true }) : "—",
    },
    {
      label: t("myads.effectiveCpc", "Effective CPC"),
      value: summary.effectiveCpc > 0 ? formatCurrency(summary.effectiveCpc, currencyCountry, { convertFromNgn: true }) : "—",
    },
    {
      label: t("myads.fraudIntercepted", "Fraud Intercepted"),
      value: effectiveFraudIntercepted.toLocaleString(),
    },
  ];

  const gradientId = `myads-trend-grad-${chartUid}-${metric}`;

  return (
    <section className={styles.analyticsPanel} aria-label="Campaign Performance Analytics">
      {/* 14-Day Multi-Metric Trend Chart */}
      <div className={styles.analyticsChartCard}>
        <div className={styles.analyticsFinancialBar}>
          {financialItems.map((item) => (
            <div key={item.label} className={styles.analyticsFinancialCell}>
              <span className={styles.analyticsStripLabel}>{item.label}</span>
              <span className={styles.analyticsStripValue}>{item.value}</span>
            </div>
          ))}
        </div>
        <div className={styles.analyticsChartHeader}>
          <div className={styles.analyticsChartTitleGroup}>
            <div className={styles.analyticsChartTitleRow}>
              <h3 className={styles.analyticsChartTitle}>14D {t("myads.chartTitle", "Delivery & Engagement Trend")}</h3>
              {autoRefreshEnabled && (
                <span className={styles.analyticsLiveBadge} title="Auto-refresh polling active (every 30s)">
                  <span className={styles.liveDot} /> {t("myads.live", "Live")}
                </span>
              )}
            </div>
            {activePoint && (
              <p className={styles.analyticsTooltipSummary}>
                <strong>{formatShortDate(activePoint.pt.date)}</strong>
                <span> · {activePoint.pt.views.toLocaleString()} {t("myads.viewsTab", "views").toLowerCase()}</span>
                <span> · {activePoint.pt.clicks.toLocaleString()} {t("myads.clicksTab", "clicks").toLowerCase()}</span>
                <span> · {activePoint.pt.ctr.toFixed(2)}% CTR</span>
              </p>
            )}
          </div>

          <div className={styles.analyticsMetricTabs} role="tablist" aria-label="Chart metric selector">
            {(
              [
                { id: "views", label: t("myads.viewsTab", "Views") },
                { id: "clicks", label: t("myads.clicksTab", "Clicks") },
                { id: "ctr", label: t("myads.ctrTab", "CTR %") },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={metric === tab.id}
                onClick={() => setMetric(tab.id)}
                className={`${styles.analyticsMetricTab} ${
                  metric === tab.id ? styles.analyticsMetricTabActive : ""
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.analyticsSvgWrap}>
          <svg
            viewBox={`0 0 ${chartGeometry.width} ${chartGeometry.height}`}
            className={styles.analyticsSvg}
            role="img"
            aria-label={`${metricConfig.label} over last ${safeSeries.length} days`}
            onMouseLeave={() => setHoveredIdx(null)}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={metricConfig.fillStart} stopOpacity={metricConfig.fillStartOpacity} />
                <stop offset="100%" stopColor={metricConfig.fillStart} stopOpacity={metricConfig.fillEndOpacity} />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines + Y-axis labels */}
            {chartGeometry.yTicks.map((tick) => (
              <g key={tick.ratio}>
                <line
                  x1={chartGeometry.padLeft}
                  y1={tick.y}
                  x2={chartGeometry.width - chartGeometry.padRight}
                  y2={tick.y}
                  stroke="var(--card-border, #2a2a28)"
                  strokeDasharray={tick.ratio === 0 ? undefined : "4 4"}
                  strokeWidth={1}
                />
                <text
                  x={chartGeometry.padLeft - 8}
                  y={tick.y + 4}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--text-muted)"
                  className={styles.chartAxisText}
                >
                  {metric === "ctr" ? `${tick.value.toFixed(1)}%` : Math.round(tick.value).toLocaleString()}
                </text>
              </g>
            ))}

            {/* Area & Line */}
            {chartGeometry.areaPath && (
              <path d={chartGeometry.areaPath} fill={`url(#${gradientId})`} />
            )}
            {chartGeometry.linePath && (
              <path
                d={chartGeometry.linePath}
                fill="none"
                stroke={metricConfig.stroke}
                strokeWidth={2}
                strokeDasharray={metricConfig.dash}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Active hover crosshair */}
            {activePoint && hoveredIdx !== null && (
              <line
                x1={activePoint.x}
                y1={chartGeometry.padTop}
                x2={activePoint.x}
                y2={chartGeometry.padTop + chartGeometry.plotH}
                stroke="var(--foreground)"
                strokeOpacity={0.28}
                strokeDasharray="3 3"
                strokeWidth={1}
              />
            )}

            {/* Interactive data points & X-axis labels */}
            {chartGeometry.points.map((point, idx) => {
              const isSelected = hoveredIdx === idx;
              const showXAxisLabel =
                chartGeometry.points.length <= 7 ||
                idx === 0 ||
                idx === chartGeometry.points.length - 1 ||
                idx % 3 === 0;

              const sliceWidth =
                chartGeometry.points.length > 1
                  ? chartGeometry.plotW / (chartGeometry.points.length - 1)
                  : chartGeometry.plotW;

              return (
                <g key={point.pt.date}>
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={isSelected ? 5 : 3}
                    fill={isSelected ? "var(--foreground)" : "var(--card-bg)"}
                    stroke="var(--foreground)"
                    strokeWidth={isSelected ? 2 : 1.75}
                  />
                  {showXAxisLabel && (
                    <text
                      x={point.x}
                      y={chartGeometry.height - 8}
                      textAnchor="middle"
                      fontSize="10"
                      fill={isSelected ? "var(--foreground)" : "var(--text-muted)"}
                      className={styles.chartAxisText}
                    >
                      {formatShortDate(point.pt.date)}
                    </text>
                  )}
                  <rect
                    x={point.x - sliceWidth / 2}
                    y={chartGeometry.padTop}
                    width={Math.max(18, sliceWidth)}
                    height={chartGeometry.plotH + 14}
                    fill="transparent"
                    className={styles.chartHitArea}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onFocus={() => setHoveredIdx(idx)}
                    tabIndex={0}
                    aria-label={`${formatShortDate(point.pt.date)}: ${point.pt.views} views, ${point.pt.clicks} clicks, ${point.pt.ctr.toFixed(2)}% CTR`}
                  />
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {geoDistribution && (
        <GeoDistributionCard
          title="Audience Location Distribution (Views & Clicks)"
          geoViews={geoDistribution.views}
          geoClicks={geoDistribution.clicks}
          geoRegionViews={geoDistribution.regionViews}
          geoRegionClicks={geoDistribution.regionClicks}
          expectedTotalViews={summary.totalViews}
          expectedTotalClicks={summary.totalClicks}
        />
      )}
    </section>
  );
}
