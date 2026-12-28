"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Activity, BarChart2, Minus, TrendingDown, TrendingUp } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./ClientAnalyticsChart.module.css";
import {
  CLIENT_METRIC_GUIDES,
  CLIENT_TIMEFRAME_OPTIONS,
  type ClientMetricSeries,
  type ClientSeriesPoint,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import {
  computeChartStats,
  computeHeadlineMeta,
  formatSeriesValue,
  formatSignedDelta,
  getXLabelIndices,
  isLevelSeries,
  type ChartMode,
  type ChartSizePreset,
} from "./analyticsChartUtils";
import ClientAnalyticsChartSvg from "./ClientAnalyticsChartSvg";
import ClientAnalyticsChartMeta from "./ClientAnalyticsChartMeta";

interface ClientAnalyticsChartProps {
  series: ClientMetricSeries | null;
  range: ClientTimeframe;
  onSelectRange: (range: ClientTimeframe) => void;
  userCountry?: string | null;
  loading?: boolean;
  height?: number;
  eyebrow?: string;
}

const SKELETON_SIZE_CLASS: Record<ChartSizePreset, string> = {
  S: styles.skeletonSm,
  M: styles.skeletonMd,
  L: styles.skeletonLg,
};

export default function ClientAnalyticsChart({
  series,
  range,
  onSelectRange,
  userCountry,
  loading = false,
  height = 228,
  eyebrow,
}: ClientAnalyticsChartProps) {
  const { t } = useI18n();
  const instanceId = useId().replace(/:/g, "");
  const [chartMode, setChartMode] = useState<ChartMode>("area");
  const [sizePreset, setSizePreset] = useState<ChartSizePreset>("M");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [containerW, setContainerW] = useState<number>(820);
  const svgWrapRef = useRef<HTMLDivElement | null>(null);

  const isInitialSkeleton = loading && !series;

  useEffect(() => {
    if (isInitialSkeleton) return;
    const el = svgWrapRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 220) setContainerW(w);
    };
    updateWidth();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }, [isInitialSkeleton]);

  useEffect(() => {
    setHoverIdx(null);
  }, [series?.metric, range]);

  const activeHeight = useMemo(() => {
    if (sizePreset === "S") return Math.max(150, height - 64);
    if (sizePreset === "L") return Math.min(390, height + 104);
    return height;
  }, [sizePreset, height]);

  const points: ClientSeriesPoint[] = useMemo(() => series?.points ?? [], [series]);
  const unit: ClientMetricSeries["unit"] = series?.unit ?? "currency";
  const levelMetric = isLevelSeries(series?.metric);
  const windowKeyByRange: Record<ClientTimeframe, "analytics.win1h" | "analytics.win24h" | "analytics.win7d" | "analytics.win30d" | "analytics.win1y" | "analytics.winAll"> = {
    "1H": "analytics.win1h",
    "24H": "analytics.win24h",
    "7D": "analytics.win7d",
    "30D": "analytics.win30d",
    "1Y": "analytics.win1y",
    ALL: "analytics.winAll",
  };
  const activeWindowLabel = useMemo(
    () =>
      t(
        windowKeyByRange[range],
        CLIENT_TIMEFRAME_OPTIONS.find((opt) => opt.id === range)?.windowLabel || ""
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [range, t]
  );

  const nonZeroBucketCount = useMemo(
    () => points.reduce((acc, p) => acc + (Number(p.value || 0) > 0 ? 1 : 0), 0),
    [points]
  );

  const chartStats = useMemo(
    () =>
      computeChartStats({
        points,
        activeHeight,
        containerW,
        chartMode,
        unit,
      }),
    [points, activeHeight, containerW, chartMode, unit]
  );

  const activePoint =
    hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1] ?? null;
  const activeCoord =
    hoverIdx !== null && chartStats.coords[hoverIdx]
      ? chartStats.coords[hoverIdx]
      : chartStats.coords[chartStats.coords.length - 1] ?? null;

  const headlineMeta = useMemo(
    () =>
      computeHeadlineMeta({
        hoverIdx,
        activePoint,
        levelMetric,
        series,
        points,
        activeWindowLabel,
      }),
    [hoverIdx, activePoint, levelMetric, series, points, activeWindowLabel]
  );

  const spotAxisValue = activePoint ? Number(activePoint.value || 0) : series?.currentValue ?? 0;
  const isUp = headlineMeta.delta > 0;
  const isDown = headlineMeta.delta < 0;

  const handlePointerMove = (clientX: number) => {
    if (!svgWrapRef.current || points.length === 0) return;
    const rect = svgWrapRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const plotLeftPx = rect.width * (chartStats.padLeft / chartStats.svgW);
    const plotRightPx = rect.width * ((chartStats.svgW - chartStats.padRight) / chartStats.svgW);
    const ratio = Math.min(
      1,
      Math.max(0, (clientX - rect.left - plotLeftPx) / Math.max(1, plotRightPx - plotLeftPx))
    );
    const idx = Math.min(points.length - 1, Math.max(0, Math.round(ratio * (points.length - 1))));
    setHoverIdx(idx);
  };

  const xLabelIndices = useMemo(() => getXLabelIndices(points.length), [points.length]);

  const rangeFocusValue =
    hoverIdx !== null && activePoint ? Number(activePoint.value || 0) : series?.currentValue ?? 0;
  const rangeSpan = Math.max(0.0001, (series?.high ?? 0) - (series?.low ?? 0));
  const rangePct =
    series && series.high > series.low
      ? Math.min(100, Math.max(0, ((rangeFocusValue - series.low) / rangeSpan) * 100))
      : series && series.high > 0
      ? 100
      : 0;

  const showSparseDots =
    chartMode === "area" && nonZeroBucketCount > 0 && nonZeroBucketCount <= 14;
  const showOpenReferenceLine =
    levelMetric || Math.abs(chartStats.openY - (chartStats.padTop + chartStats.plotH)) > 4;
  const guide = series ? CLIENT_METRIC_GUIDES[series.metric] : null;

  if (isInitialSkeleton) {
    return (
      <div className={styles.chartOuter}>
        <div className={`${styles.skeletonBlock} ${SKELETON_SIZE_CLASS[sizePreset]}`} />
      </div>
    );
  }

  return (
    <div className={styles.chartOuter}>
      {/* Headline Metric Readout + Height Preset (S/M/L) + Mode Switcher (Line / Bars) */}
      <div className={styles.chartHeaderRow}>
        <div className={styles.chartHeadlineCol}>
          <div className={styles.chartTitleEyebrow}>
            {eyebrow || series?.title || t("analytics.metricTrend", "Metric Trend")}
          </div>
          <div className={styles.chartHeadlineVal}>
            {formatSeriesValue(headlineMeta.value, unit, userCountry)}
          </div>
          <div className={styles.chartDeltaRow}>
            <span
              className={`${styles.deltaPill} ${
                isDown ? styles.deltaDown : isUp ? styles.deltaUp : styles.deltaFlat
              }`}
            >
              {isDown ? (
                <TrendingDown size={13} />
              ) : isUp ? (
                <TrendingUp size={13} />
              ) : (
                <Minus size={13} />
              )}
              <span>
                {formatSignedDelta(headlineMeta.delta, unit, userCountry)} (
                {headlineMeta.deltaPct >= 0 ? "+" : ""}
                {headlineMeta.deltaPct.toFixed(2)}%)
              </span>
            </span>
            <span className={styles.chartTimestamp}>{headlineMeta.caption}</span>
          </div>
        </div>

        <div className={styles.chartControlsRight}>
          <div className={styles.sizeToggleGroup} role="group" aria-label="Chart height size">
            {(["S", "M", "L"] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                onClick={() => setSizePreset(sz)}
                className={`${styles.sizeBtn} ${sizePreset === sz ? styles.sizeBtnActive : ""}`}
                title={
                  sz === "S"
                    ? "Compact height"
                    : sz === "M"
                    ? "Balanced height"
                    : "Expanded height"
                }
              >
                {sz}
              </button>
            ))}
          </div>

          <div className={styles.modeGroup} role="group" aria-label="Chart style">
            {(
              [
                { id: "area" as const, label: t("mchart.modeLine", "Line"), icon: <Activity size={13} /> },
                { id: "bar" as const, label: t("mchart.modeBars", "Bars"), icon: <BarChart2 size={13} /> },
              ] as const
            ).map((mode) => {
              const active = chartMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setChartMode(mode.id)}
                  className={`${styles.modeBtn} ${active ? styles.modeBtnActive : ""}`}
                >
                  {active && (
                    <motion.span
                      layoutId={`client-chart-mode-${instanceId}`}
                      className={styles.modeActiveBg}
                      transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    />
                  )}
                  <span className={styles.modeContent}>
                    {mode.icon}
                    <span>{mode.label}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Elevated Chart Canvas */}
      <ClientAnalyticsChartSvg
        instanceId={instanceId}
        series={series}
        points={points}
        unit={unit}
        userCountry={userCountry}
        loading={loading}
        chartMode={chartMode}
        chartStats={chartStats}
        isDown={isDown}
        hoverIdx={hoverIdx}
        activePoint={activePoint}
        activeCoord={activeCoord}
        spotAxisValue={spotAxisValue}
        showSparseDots={showSparseDots}
        showOpenReferenceLine={showOpenReferenceLine}
        xLabelIndices={xLabelIndices}
        svgWrapRef={svgWrapRef}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIdx(null)}
      />

      {/* Timeframe Pills (1H | 24H | 7D | 30D | 1Y | ALL) */}
      <div className={styles.timeframeDock}>
        <div className={styles.timeframeBar} role="group" aria-label="Timeframe">
          {CLIENT_TIMEFRAME_OPTIONS.map((opt) => {
            const active = range === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onSelectRange(opt.id)}
                className={`${styles.timeframeBtn} ${active ? styles.timeframeBtnActive : ""}`}
                aria-pressed={active}
                title={opt.windowLabel}
              >
                {active && (
                  <motion.span
                    layoutId={`client-tf-pill-${instanceId}`}
                    className={styles.timeframeActiveBg}
                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                  />
                )}
                <span className={styles.timeframeLabel}>{opt.label}</span>
              </button>
            );
          })}
        </div>
        <span className={styles.windowCaption}>{activeWindowLabel}</span>
      </div>

      {/* Period High / Low / Change Stats + Concise Metric Guide */}
      {series && (
        <ClientAnalyticsChartMeta
          series={series}
          unit={unit}
          userCountry={userCountry}
          levelMetric={levelMetric}
          isDown={isDown}
          rangePct={rangePct}
          containerW={containerW}
          nonZeroBucketCount={nonZeroBucketCount}
          totalPointsCount={points.length}
          guide={guide}
        />
      )}
    </div>
  );
}
