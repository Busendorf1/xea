"use client";

import React, { useMemo, useRef, useState } from "react";
import { TrendingUp, TrendingDown, Minus, BarChart2, Activity } from "lucide-react";
import styles from "./page.module.css";
import type {
  MetricValueUnit,
  StockSeriesPoint,
  TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";

interface AdminStockChartProps {
  data: TimeseriesResponse | null;
  loading?: boolean;
  height?: number;
  formatCurrency: (amount: number | string) => string;
  showAdminBalance: boolean;
  compact?: boolean;
}

function formatMetricValue(
  value: number,
  unit: MetricValueUnit,
  formatCurrency: (amount: number | string) => string,
  showAdminBalance: boolean
): string {
  if (unit === "currency") {
    return showAdminBalance ? formatCurrency(value) : "₦••••••";
  }
  return Math.round(value).toLocaleString();
}

export default function AdminStockChart({
  data,
  loading = false,
  height = 240,
  formatCurrency,
  showAdminBalance,
  compact = false,
}: AdminStockChartProps) {
  const [chartMode, setChartMode] = useState<"area" | "bar">("area");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgWrapRef = useRef<HTMLDivElement | null>(null);

  const points: StockSeriesPoint[] = useMemo(() => data?.points ?? [], [data]);
  const unit: MetricValueUnit = data?.unit ?? "currency";

  const chartStats = useMemo(() => {
    if (points.length === 0) {
      return {
        minV: 0,
        maxV: 1,
        range: 1,
        coords: [] as Array<{ x: number; y: number; point: StockSeriesPoint }>,
        linePath: "",
        areaPath: "",
        openY: 50,
      };
    }

    const svgW = 800;
    const svgH = height;
    const padTop = 18;
    const padBot = 24;
    const padLeft = 10;
    const padRight = 10;
    const plotW = svgW - padLeft - padRight;
    const plotH = Math.max(40, svgH - padTop - padBot);

    const vals = points.map((p) => Number(p.value || 0));
    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (minV === maxV) {
      if (minV === 0) {
        maxV = 10;
      } else {
        minV = Math.max(0, minV * 0.85);
        maxV = maxV * 1.15;
      }
    } else {
      const pad = (maxV - minV) * 0.1;
      minV = Math.max(0, minV - pad);
      maxV = maxV + pad;
    }
    const range = Math.max(0.0001, maxV - minV);

    const coords = points.map((p, idx) => {
      const x =
        points.length === 1
          ? padLeft + plotW / 2
          : padLeft + (idx / (points.length - 1)) * plotW;
      const y = padTop + plotH - ((Number(p.value || 0) - minV) / range) * plotH;
      return { x, y, point: p };
    });

    const linePath = coords
      .map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x.toFixed(2)} ${c.y.toFixed(2)}`)
      .join(" ");

    const baselineY = padTop + plotH;
    const first = coords[0];
    const last = coords[coords.length - 1];
    const areaPath =
      coords.length > 0
        ? `${linePath} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : "";

    const openY = padTop + plotH - ((Number(points[0].value || 0) - minV) / range) * plotH;
    return { minV, maxV, range, coords, linePath, areaPath, openY };
  }, [points, height]);

  const activePoint =
    hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1] ?? null;

  const displayValue = activePoint ? activePoint.value : data?.currentValue ?? 0;
  const startVal = data?.startValue ?? (points[0]?.value ?? 0);
  const activeDelta = Math.round((displayValue - startVal) * 100) / 100;
  const activeDeltaPct =
    startVal > 0
      ? Math.round(((displayValue - startVal) / startVal) * 10000) / 100
      : displayValue > 0
      ? 100
      : 0;
  const isUp = activeDelta > 0;
  const isDown = activeDelta < 0;
  const strokeColor = isDown ? "#ef4444" : "#10b981";

  const handlePointerMove = (clientX: number) => {
    if (!svgWrapRef.current || points.length === 0) return;
    const rect = svgWrapRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const idx = Math.min(points.length - 1, Math.max(0, Math.round(ratio * (points.length - 1))));
    setHoverIdx(idx);
  };

  const xLabelIndices = useMemo(() => {
    if (points.length <= 5) return points.map((_, i) => i);
    return [
      0,
      Math.floor((points.length - 1) * 0.25),
      Math.floor((points.length - 1) * 0.5),
      Math.floor((points.length - 1) * 0.75),
      points.length - 1,
    ];
  }, [points]);

  if (loading && !data) {
    return (
      <div className={styles.emptyStateText} style={{ padding: "2rem 0" }}>
        Loading live market trajectory...
      </div>
    );
  }

  return (
    <div className={styles.edStockChartOuter}>
      {/* Stock Price / Headline Bar */}
      <div className={styles.edStockPriceRow}>
        <div>
          <div className={styles.edStockHeadlineVal}>
            {formatMetricValue(displayValue, unit, formatCurrency, showAdminBalance)}
          </div>
          <div className={styles.edStockDeltaRow}>
            <span
              className={`${styles.edDeltaPill} ${
                isDown ? styles.edDeltaDown : styles.edDeltaUp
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
                {activeDelta >= 0 ? "+" : ""}
                {formatMetricValue(activeDelta, unit, formatCurrency, showAdminBalance)} (
                {activeDeltaPct >= 0 ? "+" : ""}
                {activeDeltaPct.toFixed(2)}%)
              </span>
            </span>
            <span className={styles.edStockTimestamp}>
              {activePoint ? activePoint.label : "Latest"}
              {hoverIdx !== null && " (Scrubbing)"}
            </span>
          </div>
        </div>

        <div className={styles.edSegmentControl} role="group" aria-label="Chart visual style">
          <button
            type="button"
            onClick={() => setChartMode("area")}
            className={`${styles.edSegmentBtn} ${
              chartMode === "area" ? styles.edSegmentBtnActive : ""
            }`}
            title="Line / Area stock view"
          >
            <Activity size={13} /> Line
          </button>
          <button
            type="button"
            onClick={() => setChartMode("bar")}
            className={`${styles.edSegmentBtn} ${
              chartMode === "bar" ? styles.edSegmentBtnActive : ""
            }`}
            title="Volume bars view"
          >
            <BarChart2 size={13} /> Bars
          </button>
        </div>
      </div>

      {/* SVG Interactive Plot */}
      <div
        ref={svgWrapRef}
        className={styles.edStockSvgWrap}
        onMouseMove={(e) => handlePointerMove(e.clientX)}
        onMouseLeave={() => setHoverIdx(null)}
        onTouchMove={(e) => {
          if (e.touches[0]) handlePointerMove(e.touches[0].clientX);
        }}
        onTouchEnd={() => setHoverIdx(null)}
      >
        <svg
          viewBox={`0 0 800 ${height}`}
          preserveAspectRatio="none"
          className={styles.edStockSvg}
          role="img"
          aria-label={data?.title || "Metric trend graph"}
        >
          <defs>
            <linearGradient id={`stockGrad-${isDown ? "red" : "green"}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Subtle horizontal grid */}
          {[0.25, 0.5, 0.75].map((pct) => {
            const y = 18 + (height - 42) * pct;
            return (
              <line
                key={pct}
                x1="10"
                y1={y}
                x2="790"
                y2={y}
                stroke="currentColor"
                strokeOpacity="0.08"
                strokeWidth="1"
              />
            );
          })}

          {/* Period Open dashed reference baseline */}
          <line
            x1="10"
            y1={chartStats.openY}
            x2="790"
            y2={chartStats.openY}
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeDasharray="4 4"
            strokeWidth="1"
          />

          {chartMode === "area" ? (
            <>
              {chartStats.areaPath && (
                <path
                  d={chartStats.areaPath}
                  fill={`url(#stockGrad-${isDown ? "red" : "green"})`}
                />
              )}
              {chartStats.linePath && (
                <path
                  d={chartStats.linePath}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth="2.4"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}
            </>
          ) : (
            chartStats.coords.map((c, idx) => {
              const barW = Math.max(4, Math.min(28, 760 / Math.max(1, points.length) - 3));
              const baseline = height - 24;
              const barH = Math.max(2, baseline - c.y);
              return (
                <rect
                  key={c.point.ts}
                  x={c.x - barW / 2}
                  y={c.y}
                  width={barW}
                  height={barH}
                  rx="2"
                  fill={strokeColor}
                  fillOpacity={hoverIdx === idx ? 0.95 : 0.72}
                />
              );
            })
          )}

          {/* Active / Hover Crosshair Dot */}
          {hoverIdx !== null && chartStats.coords[hoverIdx] && (
            <>
              <line
                x1={chartStats.coords[hoverIdx].x}
                y1="12"
                x2={chartStats.coords[hoverIdx].x}
                y2={height - 20}
                stroke={strokeColor}
                strokeOpacity="0.45"
                strokeDasharray="3 3"
                strokeWidth="1.2"
              />
              <circle
                cx={chartStats.coords[hoverIdx].x}
                cy={chartStats.coords[hoverIdx].y}
                r="5"
                fill={strokeColor}
                stroke="var(--card-bg, #ffffff)"
                strokeWidth="2"
              />
            </>
          )}
        </svg>

        {/* X-Axis Labels */}
        {points.length > 0 && (
          <div className={styles.edStockXAxis}>
            {xLabelIndices.map((idx) => (
              <span key={`${idx}-${points[idx]?.ts}`}>{points[idx]?.label}</span>
            ))}
          </div>
        )}
      </div>

      {/* Period Summary Stats Strip */}
      {!compact && data && (
        <div className={styles.edStockStatStrip}>
          <div>
            <span className={styles.edSubMetricLabel}>Period Open</span>
            <strong className={styles.edSubMetricVal}>
              {formatMetricValue(data.startValue, unit, formatCurrency, showAdminBalance)}
            </strong>
          </div>
          <div>
            <span className={styles.edSubMetricLabel}>Period High</span>
            <strong className={styles.edSubMetricVal}>
              {formatMetricValue(data.high, unit, formatCurrency, showAdminBalance)}
            </strong>
          </div>
          <div>
            <span className={styles.edSubMetricLabel}>Period Low</span>
            <strong className={styles.edSubMetricVal}>
              {formatMetricValue(data.low, unit, formatCurrency, showAdminBalance)}
            </strong>
          </div>
          <div>
            <span className={styles.edSubMetricLabel}>Average / Bucket</span>
            <strong className={styles.edSubMetricVal}>
              {formatMetricValue(data.avg, unit, formatCurrency, showAdminBalance)}
            </strong>
          </div>
          <div>
            <span className={styles.edSubMetricLabel}>Period Total</span>
            <strong className={styles.edSubMetricVal}>
              {formatMetricValue(data.total, unit, formatCurrency, showAdminBalance)}
            </strong>
          </div>
        </div>
      )}
    </div>
  );
}
