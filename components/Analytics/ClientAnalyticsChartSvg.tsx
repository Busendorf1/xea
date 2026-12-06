"use client";

import React from "react";
import styles from "./ClientAnalyticsChartSvg.module.css";
import {
  type ClientMetricSeries,
  type ClientSeriesPoint,
} from "@/lib/analytics/clientAnalyticsDefs";
import {
  formatAxisTick,
  formatSeriesValue,
  type ChartMode,
  type ChartStats,
  type CoordPoint,
} from "./analyticsChartUtils";

interface ClientAnalyticsChartSvgProps {
  instanceId: string;
  series: ClientMetricSeries | null;
  points: ClientSeriesPoint[];
  unit: ClientMetricSeries["unit"];
  userCountry?: string | null;
  loading: boolean;
  chartMode: ChartMode;
  chartStats: ChartStats;
  isDown: boolean;
  hoverIdx: number | null;
  activePoint: ClientSeriesPoint | null;
  activeCoord: CoordPoint | null;
  spotAxisValue: number;
  showSparseDots: boolean;
  showOpenReferenceLine: boolean;
  xLabelIndices: number[];
  svgWrapRef: React.RefObject<HTMLDivElement | null>;
  onPointerMove: (clientX: number) => void;
  onPointerLeave: () => void;
}

export default function ClientAnalyticsChartSvg({
  instanceId,
  series,
  points,
  unit,
  userCountry,
  loading,
  chartMode,
  chartStats,
  isDown,
  hoverIdx,
  activePoint,
  activeCoord,
  spotAxisValue,
  showSparseDots,
  showOpenReferenceLine,
  xLabelIndices,
  svgWrapRef,
  onPointerMove,
  onPointerLeave,
}: ClientAnalyticsChartSvgProps) {
  const spotTagW = Math.max(62, chartStats.padRight - 10);
  const dotClass = isDown ? styles.svgDotDown : styles.svgDotUp;
  const haloClass = isDown ? styles.svgDotHaloDown : styles.svgDotHaloUp;
  const lineClass = isDown ? styles.svgLineDown : styles.svgLineUp;
  const barBaseClass = isDown ? styles.svgBarDown : styles.svgBarUp;
  const spotTagRectClass = isDown ? styles.svgSpotTagRectDown : styles.svgSpotTagRectUp;
  const horizCrosshairClass = isDown
    ? styles.svgCrosshairHorizDown
    : styles.svgCrosshairHorizUp;

  const tooltipValText =
    hoverIdx !== null && activePoint
      ? formatSeriesValue(activePoint.value, unit, userCountry)
      : "";
  const tooltipTimeText = hoverIdx !== null && activePoint ? activePoint.label : "";
  const tooltipW = Math.min(
    Math.max(124, tooltipValText.length * 7.6 + tooltipTimeText.length * 6.5 + 36),
    Math.max(140, chartStats.plotW)
  );
  const tooltipX =
    activeCoord !== null
      ? Math.min(
          chartStats.svgW - chartStats.padRight - tooltipW,
          Math.max(chartStats.padLeft, activeCoord.x - tooltipW / 2)
        )
      : chartStats.padLeft;

  const xAxisClassName = [
    styles.chartXAxis,
    chartMode === "bar" ? styles.chartXAxisBar : "",
    chartStats.svgW < 480 ? styles.chartXAxisCompact : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={`${styles.chartSurface} ${
        loading && series ? styles.chartSurfaceRefreshing : ""
      }`}
    >
      {loading && series && <div className={styles.chartRefreshingBar} aria-hidden="true" />}
      <div
        ref={svgWrapRef}
        className={styles.svgWrap}
        onMouseMove={(e) => onPointerMove(e.clientX)}
        onMouseLeave={onPointerLeave}
        onTouchMove={(e) => {
          if (e.touches[0]) onPointerMove(e.touches[0].clientX);
        }}
        onTouchEnd={onPointerLeave}
      >
        <svg
          viewBox={`0 0 ${chartStats.svgW} ${chartStats.svgH}`}
          height={chartStats.svgH}
          className={styles.chartSvg}
          role="img"
          aria-label={series?.title || "Attention analytics chart"}
        >
          <defs>
            <linearGradient id={`ca-area-${instanceId}`} x1="0" y1="0" x2="0" y2="1">
              <stop
                offset="0%"
                className={isDown ? styles.svgStopDownHigh : styles.svgStopUpHigh}
              />
              <stop
                offset="68%"
                className={isDown ? styles.svgStopDownMid : styles.svgStopUpMid}
              />
              <stop
                offset="100%"
                className={isDown ? styles.svgStopDownLow : styles.svgStopUpLow}
              />
            </linearGradient>
          </defs>

          {chartStats.yTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={chartStats.padLeft}
                y1={t.y}
                x2={chartStats.svgW - chartStats.padRight}
                y2={t.y}
                className={styles.svgGridLine}
              />
              <text
                x={chartStats.svgW - chartStats.padRight + 10}
                y={t.y + 3.5}
                className={styles.svgAxisText}
              >
                {formatAxisTick(t.val, unit, userCountry)}
              </text>
            </g>
          ))}

          {showOpenReferenceLine && (
            <line
              x1={chartStats.padLeft}
              y1={chartStats.openY}
              x2={chartStats.svgW - chartStats.padRight}
              y2={chartStats.openY}
              className={styles.svgOpenRefLine}
            />
          )}

          {chartMode === "area" && (
            <>
              {chartStats.areaPath && (
                <path d={chartStats.areaPath} fill={`url(#ca-area-${instanceId})`} />
              )}
              {chartStats.linePath && (
                <path d={chartStats.linePath} className={lineClass} />
              )}
              {showSparseDots &&
                chartStats.coords.map((c, idx) =>
                  c.value > 0 ? (
                    <circle
                      key={`pt-${c.point.ts}-${idx}`}
                      cx={c.x}
                      cy={c.y}
                      r={hoverIdx === idx ? 5 : 3.4}
                      strokeWidth="1.5"
                      className={dotClass}
                    />
                  ) : null
                )}
              {chartStats.coords.length > 0 && hoverIdx === null && (
                <>
                  <circle
                    cx={chartStats.coords[chartStats.coords.length - 1].x}
                    cy={chartStats.coords[chartStats.coords.length - 1].y}
                    r="7.5"
                    className={haloClass}
                  />
                  <circle
                    cx={chartStats.coords[chartStats.coords.length - 1].x}
                    cy={chartStats.coords[chartStats.coords.length - 1].y}
                    r="3.6"
                    strokeWidth="1.5"
                    className={dotClass}
                  />
                </>
              )}
            </>
          )}

          {chartMode === "bar" &&
            chartStats.coords.map((c, idx) => {
              const barW = Math.max(
                4,
                Math.min(24, chartStats.plotW / Math.max(1, points.length) - 4)
              );
              const baseline = chartStats.padTop + chartStats.plotH;
              if (c.value <= 0) {
                return (
                  <rect
                    key={`${c.point.ts}-${idx}`}
                    x={c.x - barW / 2}
                    y={baseline - 2}
                    width={barW}
                    height={2}
                    rx="1"
                    className={hoverIdx === idx ? styles.svgBarZeroHover : styles.svgBarZero}
                  />
                );
              }
              const barH = Math.max(3, baseline - c.y);
              return (
                <rect
                  key={`${c.point.ts}-${idx}`}
                  x={c.x - barW / 2}
                  y={c.y}
                  width={barW}
                  height={barH}
                  rx="3.5"
                  className={`${barBaseClass} ${hoverIdx === idx ? styles.svgBarHover : ""}`}
                />
              );
            })}

          {chartStats.coords.length > 0 && (
            <g
              transform={`translate(${chartStats.svgW - chartStats.padRight + 6}, ${Math.min(
                chartStats.svgH - 26,
                Math.max(10, (activeCoord?.y ?? chartStats.openY) - 11)
              )})`}
            >
              <rect width={spotTagW} height="22" rx="7" className={spotTagRectClass} />
              <text
                x={spotTagW / 2}
                y="14.5"
                textAnchor="middle"
                className={styles.svgSpotTagText}
              >
                {formatAxisTick(spotAxisValue, unit, userCountry)}
              </text>
            </g>
          )}

          {hoverIdx !== null && activePoint && activeCoord && (
            <>
              <line
                x1={activeCoord.x}
                y1={chartStats.padTop - 2}
                x2={activeCoord.x}
                y2={chartStats.padTop + chartStats.plotH}
                className={styles.svgCrosshairVertical}
              />
              <line
                x1={chartStats.padLeft}
                y1={activeCoord.y}
                x2={chartStats.svgW - chartStats.padRight}
                y2={activeCoord.y}
                className={horizCrosshairClass}
              />
              <circle cx={activeCoord.x} cy={activeCoord.y} r="8" className={haloClass} />
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="4.5"
                strokeWidth="2"
                className={dotClass}
              />
              <g
                transform={`translate(${tooltipX.toFixed(1)}, -6)`}
                className={styles.svgTooltipGroup}
              >
                <rect
                  x={0}
                  y={0}
                  width={tooltipW}
                  height={25}
                  rx={12.5}
                  className={styles.svgTooltipBg}
                />
                <text x={12} y={16} className={styles.svgTooltipVal}>
                  {tooltipValText}
                </text>
                <text
                  x={tooltipW - 12}
                  y={16}
                  textAnchor="end"
                  className={styles.svgTooltipTime}
                >
                  {tooltipTimeText}
                </text>
              </g>
            </>
          )}
        </svg>

        {points.length > 0 && (
          <div className={xAxisClassName}>
            {xLabelIndices.map((idx) => (
              <span key={`${idx}-${points[idx]?.ts}`}>{points[idx]?.label}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
