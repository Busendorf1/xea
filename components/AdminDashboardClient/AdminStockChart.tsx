"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  TrendingUp,
  TrendingDown,
  Minus,
  BarChart2,
  Activity,
} from "lucide-react";
import styles from "./adminStyles";
import localStyles from "./AdminStockChart.module.css";
import {
  getMetricGuide,
  GRANULARITY_OPTIONS,
  isRateOrLevelMetric,
  type MetricValueUnit,
  type StockSeriesPoint,
} from "@/lib/admin/adminTimeseriesDefs";
import {
  computeChartGeometry,
  computeHeadlineMeta,
  computeXLabelIndices,
  formatMetricValue,
  formatShortActivityDate,
  formatSignedMetricDelta,
  type AdminStockChartProps,
  type ChartMode,
  type ChartSizePreset,
} from "./market/stockChartUtils";
import StockChartCanvas from "./market/StockChartCanvas";
import StockChartMetaFooter from "./market/StockChartMetaFooter";

export type { AdminStockChartProps };

export default function AdminStockChart({
  data,
  metric,
  loading = false,
  height = 232,
  formatCurrency,
  showAdminBalance,
  compact = false,
  granularity,
  onSelectGranularity,
}: AdminStockChartProps) {
  const gradId = useId().replace(/:/g, "");
  const [chartMode, setChartMode] = useState<ChartMode>("area");
  const [sizePreset, setSizePreset] = useState<ChartSizePreset>("M");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [containerW, setContainerW] = useState<number>(820);
  const svgWrapRef = useRef<HTMLDivElement | null>(null);

  const isInitialSkeleton = loading && !data;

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
  }, [data?.metric, data?.granularity, data?.entityId]);

  const activeHeight = useMemo(() => {
    if (sizePreset === "S") return Math.max(150, height - 60);
    if (sizePreset === "L") return Math.min(400, height + 110);
    return height;
  }, [sizePreset, height]);

  const points: StockSeriesPoint[] = useMemo(() => data?.points ?? [], [data]);
  const unit: MetricValueUnit = data?.unit ?? "currency";
  const isLevelMetric = data ? isRateOrLevelMetric(data.metric) : false;

  const activeGran = granularity ?? data?.granularity;
  const activeWindowLabel = useMemo(
    () => GRANULARITY_OPTIONS.find((g) => g.id === activeGran)?.windowLabel || "",
    [activeGran]
  );

  const nonZeroBucketCount = useMemo(
    () => points.reduce((acc, p) => acc + (Number(p.value || 0) > 0 ? 1 : 0), 0),
    [points]
  );

  const chartStats = useMemo(
    () =>
      computeChartGeometry({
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
        isLevelMetric,
        data,
        points,
        unit,
        activeWindowLabel,
      }),
    [hoverIdx, activePoint, isLevelMetric, data, points, unit, activeWindowLabel]
  );

  const spotAxisValue = activePoint ? Number(activePoint.value || 0) : data?.currentValue ?? 0;
  const isUp = headlineMeta.delta > 0;
  const isDown = headlineMeta.delta < 0;
  const strokeColor = isDown ? "var(--ed-negative, #ef4444)" : "var(--ed-positive, #10b981)";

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

  const xLabelIndices = useMemo(() => computeXLabelIndices(points.length), [points.length]);

  const rangeFocusValue =
    hoverIdx !== null && activePoint ? Number(activePoint.value || 0) : data?.currentValue ?? 0;
  const rangeSpan = Math.max(0.0001, (data?.high ?? 0) - (data?.low ?? 0));
  const rangePct =
    data && data.high > data.low
      ? Math.min(100, Math.max(0, ((rangeFocusValue - data.low) / rangeSpan) * 100))
      : data && data.high > 0
      ? 100
      : 0;

  const showEmptyWindowHelper =
    !loading && Boolean(data) && !isLevelMetric && Number(data?.total || 0) === 0;
  const showSparseDots =
    chartMode === "area" && nonZeroBucketCount > 0 && nonZeroBucketCount <= 12;
  const lastActivityShort = formatShortActivityDate(data?.lastActivityAt);
  const spotTagW = Math.max(58, chartStats.padRight - 10);
  const showOpenReferenceLine =
    isLevelMetric || Math.abs(chartStats.openY - (chartStats.padTop + chartStats.plotH)) > 4;

  const activeMetricKey = metric ?? data?.metric;
  const metricGuide = useMemo(
    () => (activeMetricKey ? getMetricGuide(activeMetricKey) : null),
    [activeMetricKey]
  );

  if (isInitialSkeleton) {
    return (
      <div className={styles.edChartLoadingState}>
        <div className={`${styles.edSkeletonPulseBar} ${localStyles.skeletonDynamicHeight}`}>
          <svg
            width="100%"
            height={activeHeight}
            className={localStyles.skeletonSpacer}
            aria-hidden="true"
          />
        </div>
        <p className={`${styles.emptyStateText} ${localStyles.loadingCaption}`}>
          Loading metric series...
        </p>
      </div>
    );
  }

  return (
    <div className={styles.edStockChartOuter}>
      {/* Headline Metric Readout + Height Preset (S/M/L) + Mode Switcher (Line / Bars) */}
      <div className={styles.edStockPriceRow}>
        <div className={localStyles.headlineCol}>
          <div className={styles.edStockHeadlineVal}>
            {formatMetricValue(headlineMeta.value, unit, formatCurrency, showAdminBalance)}
          </div>
          <div className={styles.edStockDeltaRow}>
            <span
              className={`${styles.edDeltaPill} ${
                isDown ? styles.edDeltaDown : isUp ? styles.edDeltaUp : styles.edDeltaFlat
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
                {formatSignedMetricDelta(headlineMeta.delta, unit, formatCurrency, showAdminBalance)} (
                {headlineMeta.deltaPct >= 0 ? "+" : ""}
                {headlineMeta.deltaPct.toFixed(2)}%)
              </span>
            </span>
            <span className={styles.edStockTimestamp}>{headlineMeta.caption}</span>
          </div>
        </div>

        <div className={styles.edChartControlsRight}>
          {/* Live Graph Height Adjuster */}
          <div className={styles.edSizeToggleGroup} role="group" aria-label="Graph height size">
            {(["S", "M", "L"] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                onClick={() => setSizePreset(sz)}
                className={`${styles.edSizeBtn} ${
                  sizePreset === sz ? styles.edSizeBtnActive : ""
                }`}
                title={
                  sz === "S"
                    ? "Compact height"
                    : sz === "M"
                    ? "Balanced fit (default)"
                    : "Tall expanded height"
                }
              >
                {sz}
              </button>
            ))}
          </div>

          <div className={styles.edChartModeGroup} role="group" aria-label="Chart visual style">
            {(
              [
                { id: "area" as const, label: "Line", icon: <Activity size={13} /> },
                { id: "bar" as const, label: "Bars", icon: <BarChart2 size={13} /> },
              ] as const
            ).map((mode) => {
              const active = chartMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setChartMode(mode.id)}
                  className={`${styles.edChartModeBtn} ${
                    active ? styles.edChartModeBtnActive : ""
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId={`chart-mode-pill-${gradId}`}
                      className={styles.edChartModeActiveBg}
                      transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    />
                  )}
                  <span className={styles.edChartModeContent}>
                    {mode.icon}
                    <span>{mode.label}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <StockChartCanvas
        svgWrapRef={svgWrapRef}
        gradId={gradId}
        data={data}
        loading={loading}
        points={points}
        unit={unit}
        chartMode={chartMode}
        chartStats={chartStats}
        hoverIdx={hoverIdx}
        activePoint={activePoint}
        activeCoord={activeCoord}
        strokeColor={strokeColor}
        spotAxisValue={spotAxisValue}
        spotTagW={spotTagW}
        showOpenReferenceLine={showOpenReferenceLine}
        showSparseDots={showSparseDots}
        showEmptyWindowHelper={showEmptyWindowHelper}
        activeWindowLabel={activeWindowLabel}
        activeGran={activeGran}
        lastActivityShort={lastActivityShort}
        xLabelIndices={xLabelIndices}
        formatCurrency={formatCurrency}
        showAdminBalance={showAdminBalance}
        onPointerMove={handlePointerMove}
        onClearHover={() => setHoverIdx(null)}
        onSelectGranularity={onSelectGranularity}
      />

      <StockChartMetaFooter
        compact={compact}
        data={data}
        unit={unit}
        isLevelMetric={isLevelMetric}
        isDown={isDown}
        rangePct={rangePct}
        trackWidth={chartStats.svgW}
        nonZeroBucketCount={nonZeroBucketCount}
        pointsCount={points.length}
        metricGuide={metricGuide}
        formatCurrency={formatCurrency}
        showAdminBalance={showAdminBalance}
        periodTotalLabel="Period Total"
        allTimeTotalLabel="All-Time Total"
      />
    </div>
  );
}
