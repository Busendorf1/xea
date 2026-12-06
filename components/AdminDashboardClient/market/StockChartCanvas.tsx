"use client";

import React, { useEffect, useLayoutEffect, useRef } from "react";
import styles from "../adminStyles";
import localStyles from "../AdminStockChart.module.css";
import {
  GRANULARITY_OPTIONS,
  type MetricValueUnit,
  type StockSeriesPoint,
  type TimeseriesGranularity,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import {
  formatAxisTick,
  formatMetricValue,
  type ChartGeometry,
  type ChartMode,
  type CoordPoint,
} from "./stockChartUtils";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface StockChartCanvasProps {
  svgWrapRef: React.RefObject<HTMLDivElement | null>;
  gradId: string;
  data: TimeseriesResponse | null;
  loading: boolean;
  points: StockSeriesPoint[];
  unit: MetricValueUnit;
  chartMode: ChartMode;
  chartStats: ChartGeometry;
  hoverIdx: number | null;
  activePoint: StockSeriesPoint | null;
  activeCoord: CoordPoint | null;
  strokeColor: string;
  spotAxisValue: number;
  spotTagW: number;
  showOpenReferenceLine: boolean;
  showSparseDots: boolean;
  showEmptyWindowHelper: boolean;
  activeWindowLabel: string;
  activeGran?: TimeseriesGranularity;
  lastActivityShort: string | null;
  xLabelIndices: number[];
  formatCurrency: (amount: number | string) => string;
  showAdminBalance: boolean;
  onPointerMove: (clientX: number) => void;
  onClearHover: () => void;
  onSelectGranularity?: (g: TimeseriesGranularity) => void;
}

export default function StockChartCanvas({
  svgWrapRef,
  gradId,
  data,
  loading,
  points,
  unit,
  chartMode,
  chartStats,
  hoverIdx,
  activePoint,
  activeCoord,
  strokeColor,
  spotAxisValue,
  spotTagW,
  showOpenReferenceLine,
  showSparseDots,
  showEmptyWindowHelper,
  activeWindowLabel,
  activeGran,
  lastActivityShort,
  xLabelIndices,
  formatCurrency,
  showAdminBalance,
  onPointerMove,
  onClearHover,
  onSelectGranularity,
}: StockChartCanvasProps) {
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipLeftPct =
    hoverIdx !== null && activeCoord
      ? Math.min(78, Math.max(12, (activeCoord.x / chartStats.svgW) * 100))
      : null;

  useIsomorphicLayoutEffect(() => {
    if (tooltipRef.current && tooltipLeftPct !== null) {
      tooltipRef.current.style.setProperty("--tooltip-left", `${tooltipLeftPct}%`);
    }
  }, [tooltipLeftPct]);

  const emptyOverlayRightClass =
    chartStats.padRight === 68
      ? localStyles.emptyWindowCompactRight
      : localStyles.emptyWindowWideRight;

  const xAxisPadLeftClass =
    chartStats.padLeft === 10 ? localStyles.xAxisPadLeftArea : localStyles.xAxisPadLeftBar;

  const xAxisPadRightClass =
    chartStats.padRight === 68 ? localStyles.xAxisPadRightCompact : localStyles.xAxisPadRightWide;

  return (
    <div
      className={`${styles.edChartSurface} ${
        loading && data ? styles.edChartSurfaceRefreshing : ""
      }`}
    >
      {loading && data && <div className={styles.edChartRefreshingBar} aria-hidden="true" />}
      <div
        ref={svgWrapRef}
        className={styles.edStockSvgWrap}
        onMouseMove={(e) => onPointerMove(e.clientX)}
        onMouseLeave={onClearHover}
        onTouchMove={(e) => {
          if (e.touches[0]) onPointerMove(e.touches[0].clientX);
        }}
        onTouchEnd={onClearHover}
      >
        {hoverIdx !== null && activePoint && activeCoord && (
          <div
            ref={tooltipRef}
            className={`${styles.edFloatingTooltip} ${localStyles.floatingTooltipPositioned}`}
          >
            <span className={styles.edTooltipVal}>
              {formatMetricValue(activePoint.value, unit, formatCurrency, showAdminBalance)}
            </span>
            <span className={styles.edTooltipTime}>{activePoint.label}</span>
            {unit === "currency" && activePoint.count && activePoint.count > 0 ? (
              <span className={styles.edTooltipCount}>
                · {activePoint.count.toLocaleString()}
              </span>
            ) : null}
          </div>
        )}

        {showEmptyWindowHelper && (
          <div className={`${styles.edEmptyWindowOverlay} ${emptyOverlayRightClass}`}>
            <div className={styles.edEmptyWindowPill}>
              <span>
                No activity in {activeWindowLabel || "this window"}
                {data?.allTimeTotal && data.allTimeTotal > 0 ? (
                  <>
                    {" · "}
                    <strong>
                      All-time:{" "}
                      {formatMetricValue(data.allTimeTotal, unit, formatCurrency, showAdminBalance)}
                    </strong>
                    {lastActivityShort ? ` (last: ${lastActivityShort})` : ""}
                  </>
                ) : null}
              </span>
              {onSelectGranularity && activeGran !== "years" && (
                <div className={styles.edEmptyWindowActions}>
                  {(["weeks", "months", "years"] as const)
                    .filter((g) => g !== activeGran)
                    .map((g) => {
                      const opt = GRANULARITY_OPTIONS.find((o) => o.id === g);
                      return (
                        <button
                          key={g}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectGranularity(g);
                          }}
                          className={styles.edEmptyWindowBtn}
                        >
                          {opt?.shortLabel || g}
                        </button>
                      );
                    })}
                </div>
              )}
            </div>
          </div>
        )}

        <svg
          viewBox={`0 0 ${chartStats.svgW} ${chartStats.svgH}`}
          height={chartStats.svgH}
          className={styles.edStockSvg}
          role="img"
          aria-label={data?.title || "Metric trend graph"}
        >
          <defs>
            <linearGradient id={`area-${gradId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
              <stop offset="68%" stopColor={strokeColor} stopOpacity="0.04" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {chartStats.yTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={chartStats.padLeft}
                y1={t.y}
                x2={chartStats.svgW - chartStats.padRight}
                y2={t.y}
                stroke="currentColor"
                strokeOpacity="0.07"
                strokeWidth="1"
              />
              <text
                x={chartStats.svgW - chartStats.padRight + 10}
                y={t.y + 3.5}
                className={styles.edSvgAxisText}
              >
                {formatAxisTick(t.val, unit, showAdminBalance)}
              </text>
            </g>
          ))}

          {showOpenReferenceLine && (
            <line
              x1={chartStats.padLeft}
              y1={chartStats.openY}
              x2={chartStats.svgW - chartStats.padRight}
              y2={chartStats.openY}
              stroke="currentColor"
              strokeOpacity="0.18"
              strokeDasharray="3 5"
              strokeWidth="1"
            />
          )}

          {chartMode === "area" && (
            <>
              {chartStats.areaPath && (
                <path d={chartStats.areaPath} fill={`url(#area-${gradId})`} />
              )}
              {chartStats.linePath && (
                <path
                  d={chartStats.linePath}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth="2.35"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}
              {showSparseDots &&
                chartStats.coords.map((c, idx) =>
                  c.close > 0 ? (
                    <circle
                      key={`pt-${c.point.ts}-${idx}`}
                      cx={c.x}
                      cy={c.y}
                      r={hoverIdx === idx ? 5 : 3.4}
                      fill={strokeColor}
                      stroke="var(--card-bg, #ffffff)"
                      strokeWidth="1.5"
                    />
                  ) : null
                )}
              {chartStats.coords.length > 0 && hoverIdx === null && (
                <>
                  <circle
                    cx={chartStats.coords[chartStats.coords.length - 1].x}
                    cy={chartStats.coords[chartStats.coords.length - 1].y}
                    r="7.5"
                    fill={strokeColor}
                    fillOpacity="0.18"
                  />
                  <circle
                    cx={chartStats.coords[chartStats.coords.length - 1].x}
                    cy={chartStats.coords[chartStats.coords.length - 1].y}
                    r="3.6"
                    fill={strokeColor}
                    stroke="var(--card-bg, #ffffff)"
                    strokeWidth="1.5"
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
              if (c.close <= 0) {
                return (
                  <rect
                    key={c.point.ts}
                    x={c.x - barW / 2}
                    y={baseline - 2}
                    width={barW}
                    height={2}
                    rx="1"
                    fill="currentColor"
                    fillOpacity={hoverIdx === idx ? 0.32 : 0.1}
                  />
                );
              }
              const barH = Math.max(3, baseline - c.y);
              return (
                <rect
                  key={c.point.ts}
                  x={c.x - barW / 2}
                  y={c.y}
                  width={barW}
                  height={barH}
                  rx="3.5"
                  fill={strokeColor}
                  fillOpacity={hoverIdx === idx ? 0.98 : 0.78}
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
              <rect width={spotTagW} height="22" rx="7" fill={strokeColor} />
              <text
                x={spotTagW / 2}
                y="14.5"
                textAnchor="middle"
                className={styles.edSvgSpotTagText}
              >
                {formatAxisTick(spotAxisValue, unit, showAdminBalance)}
              </text>
            </g>
          )}

          {hoverIdx !== null && activeCoord && (
            <>
              <line
                x1={activeCoord.x}
                y1={chartStats.padTop - 4}
                x2={activeCoord.x}
                y2={chartStats.padTop + chartStats.plotH}
                stroke="currentColor"
                strokeOpacity="0.28"
                strokeDasharray="3 3"
                strokeWidth="1.2"
              />
              <line
                x1={chartStats.padLeft}
                y1={activeCoord.y}
                x2={chartStats.svgW - chartStats.padRight}
                y2={activeCoord.y}
                stroke={strokeColor}
                strokeOpacity="0.28"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="8"
                fill={strokeColor}
                fillOpacity="0.2"
              />
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="4.5"
                fill={strokeColor}
                stroke="var(--card-bg, #ffffff)"
                strokeWidth="2"
              />
            </>
          )}
        </svg>

        {points.length > 0 && (
          <div className={`${styles.edStockXAxis} ${xAxisPadLeftClass} ${xAxisPadRightClass}`}>
            {xLabelIndices.map((idx) => (
              <span key={`${idx}-${points[idx]?.ts}`}>{points[idx]?.label}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
