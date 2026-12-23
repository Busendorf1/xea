"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Activity, BarChart2, GitCommitHorizontal, GripHorizontal } from "lucide-react";
import {
  CLIENT_TIMEFRAME_OPTIONS,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import { formatCurrency } from "@/lib/utils/currency";
import {
  buildMonetizationAmountCopy,
  buildMonetizationClicksCopy,
  formatDurationCompact,
  type MonetizationAnalyticsResponse,
} from "@/lib/monetization/monetizationAnalyticsDefs";
import styles from "./MonetizationCharts.module.css";

type GraphMode = "line" | "bar" | "scatter";
type SizePreset = "S" | "M" | "L";

const PRESET_HEIGHTS: Record<SizePreset, number> = {
  S: 170,
  M: 230,
  L: 340,
};

function buildSmoothPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const cx = (p1.x + p2.x) / 2;
    d += ` C ${cx.toFixed(1)} ${p1.y.toFixed(1)}, ${cx.toFixed(1)} ${p2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

interface ResizableDualChartCardProps {
  title: string;
  eyebrow: string;
  projectedBadge?: string | null;
  headlineValue: string;
  headlineMeta: string;
  primaryLegend: string;
  secondaryLegend: string;
  points: Array<{
    label: string;
    timeSpentSeconds: number;
    yValue: number;
    rateLabel: string;
  }>;
  scatterPoints: Array<{
    label: string;
    timeSpentSeconds: number;
    yValue: number;
    rateLabel: string;
  }>;
  yFormatter: (v: number) => string;
  explanation: string;
  stats: Array<{ label: string; value: string }>;
  loading: boolean;
  defaultHeight?: number;
}

function ResizableDualChartCard({
  title,
  eyebrow,
  projectedBadge,
  headlineValue,
  headlineMeta,
  primaryLegend,
  secondaryLegend,
  points,
  scatterPoints,
  yFormatter,
  explanation,
  stats,
  loading,
  defaultHeight = 230,
}: ResizableDualChartCardProps) {
  const gradId = useId().replace(/:/g, "");
  const [mode, setMode] = useState<GraphMode>("line");
  const [sizePreset, setSizePreset] = useState<SizePreset | "CUSTOM">("M");
  const [height, setHeight] = useState<number>(defaultHeight);
  const [containerW, setContainerW] = useState<number>(680);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ y: number; h: number } | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 180) setContainerW(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    setHoverIdx(null);
  }, [mode, points.length]);

  const activeData = mode === "scatter" ? scatterPoints : points;

  const geometry = useMemo(() => {
    const svgW = Math.max(280, Math.round(containerW));
    const svgH = height;
    const padTop = 22;
    const padBot = 14;
    const padLeft = 10;
    const padRight = svgW < 460 ? 64 : 78;
    const plotW = Math.max(120, svgW - padLeft - padRight);
    const plotH = Math.max(60, svgH - padTop - padBot);

    const maxYRaw = activeData.reduce((m, p) => Math.max(m, p.yValue), 0);
    const maxY = maxYRaw > 0 ? maxYRaw * 1.15 : 1;
    const maxTRaw = activeData.reduce((m, p) => Math.max(m, p.timeSpentSeconds), 0);
    const maxT = maxTRaw > 0 ? maxTRaw * 1.15 : 1;
    const baselineY = padTop + plotH;

    const coords = activeData.map((p, idx) => {
      const xRatio =
        mode === "scatter"
          ? maxTRaw > 0
            ? p.timeSpentSeconds / maxT
            : activeData.length <= 1
            ? 0.5
            : idx / (activeData.length - 1)
          : activeData.length <= 1
          ? 0.5
          : idx / (activeData.length - 1);
      const x = padLeft + xRatio * plotW;
      const y = baselineY - (p.yValue / maxY) * plotH;
      const ty = baselineY - (p.timeSpentSeconds / maxT) * plotH;
      return { x, y, ty, point: p };
    });

    const linePath = buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.y })));
    const timePath = buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.ty })));
    const areaPath =
      coords.length > 0
        ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} L ${coords[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`
        : "";
    const yTicks = [maxY, maxY * 0.5, 0].map((v) => ({
      v,
      y: baselineY - (v / maxY) * plotH,
    }));

    return { svgW, svgH, padTop, padLeft, padRight, plotW, plotH, baselineY, coords, linePath, timePath, areaPath, yTicks, maxT };
  }, [activeData, containerW, height, mode]);

  const handlePointer = useCallback(
    (clientX: number) => {
      if (!wrapRef.current || geometry.coords.length === 0) return;
      const rect = wrapRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const px = ((clientX - rect.left) / rect.width) * geometry.svgW;
      let nearest = 0;
      let bestDist = Infinity;
      geometry.coords.forEach((c, i) => {
        const d = Math.abs(c.x - px);
        if (d < bestDist) {
          bestDist = d;
          nearest = i;
        }
      });
      setHoverIdx(nearest);
    },
    [geometry.coords, geometry.svgW]
  );

  const handleResizeStart = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragStartRef.current = { y: e.clientY, h: height };
  };

  const handleResizeMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragStartRef.current) return;
    const next = Math.max(150, Math.min(460, Math.round(dragStartRef.current.h + (e.clientY - dragStartRef.current.y))));
    setHeight(next);
    setSizePreset("CUSTOM");
  };

  const handleResizeEnd = () => {
    dragStartRef.current = null;
  };

  const activePoint = hoverIdx !== null ? geometry.coords[hoverIdx] : null;
  const xStartLabel =
    mode === "scatter"
      ? "0s"
      : activeData[0]?.label || "";
  const xMidLabel =
    mode === "scatter"
      ? formatDurationCompact(geometry.maxT * 0.5)
      : activeData[Math.floor(activeData.length / 2)]?.label || "";
  const xEndLabel =
    mode === "scatter"
      ? formatDurationCompact(geometry.maxT)
      : activeData[activeData.length - 1]?.label || "";

  const tooltipLabel = activePoint
    ? `${yFormatter(activePoint.point.yValue)} · ${formatDurationCompact(activePoint.point.timeSpentSeconds)} · ${activePoint.point.label}`
    : "";
  const tooltipW = Math.min(
    Math.max(160, tooltipLabel.length * 6.4 + 22),
    Math.max(170, geometry.plotW)
  );
  const tooltipX = activePoint
    ? Math.min(
        geometry.svgW - geometry.padRight - tooltipW,
        Math.max(geometry.padLeft, activePoint.x - tooltipW / 2)
      )
    : geometry.padLeft;

  return (
    <article className={styles.card}>
      <div className={styles.cardHeader}>
        <div className={styles.cardTitleCol}>
          <div className={styles.eyebrowRow}>
            <span>{eyebrow}</span>
            {projectedBadge && <span className={styles.projectedPill}>{projectedBadge}</span>}
          </div>
          <h4 className={styles.cardTitle}>{title}</h4>
          <div className={`${styles.headlineRow} notranslate`} translate="no" lang="en" dir="ltr">
            <span className={styles.headlineVal}>
              {activePoint ? yFormatter(activePoint.point.yValue) : headlineValue}
            </span>
            <span className={styles.headlineMeta}>
              {activePoint
                ? `${formatDurationCompact(activePoint.point.timeSpentSeconds)} spent · ${activePoint.point.rateLabel}`
                : headlineMeta}
            </span>
          </div>
        </div>

        <div className={styles.controlsRight}>
          <div className={styles.toggleGroup} role="group" aria-label={`${title} height`}>
            {(["S", "M", "L"] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                className={`${styles.toggleBtn} ${sizePreset === sz ? styles.toggleBtnActive : ""}`}
                onClick={() => {
                  setSizePreset(sz);
                  setHeight(PRESET_HEIGHTS[sz]);
                }}
              >
                {sz}
              </button>
            ))}
          </div>

          <div className={styles.toggleGroup} role="group" aria-label={`${title} chart view`}>
            <button
              type="button"
              className={`${styles.toggleBtn} ${mode === "line" ? styles.toggleBtnActive : ""}`}
              onClick={() => setMode("line")}
            >
              <Activity size={12} />
              <span>Line</span>
            </button>
            <button
              type="button"
              className={`${styles.toggleBtn} ${mode === "bar" ? styles.toggleBtnActive : ""}`}
              onClick={() => setMode("bar")}
            >
              <BarChart2 size={12} />
              <span>Bars</span>
            </button>
            <button
              type="button"
              className={`${styles.toggleBtn} ${mode === "scatter" ? styles.toggleBtnActive : ""}`}
              onClick={() => setMode("scatter")}
            >
              <GitCommitHorizontal size={12} />
              <span>vs Time</span>
            </button>
          </div>
        </div>
      </div>

      <div className={`${styles.canvasShell} ${loading ? styles.canvasRefreshing : ""}`}>
        {activeData.length === 0 ? (
          <div className={styles.emptyState}>No verified activity recorded for this window yet.</div>
        ) : (
          <div
            ref={wrapRef}
            className={`${styles.svgWrap} notranslate`}
            translate="no"
            lang="en"
            dir="ltr"
            onMouseMove={(e) => handlePointer(e.clientX)}
            onMouseLeave={() => setHoverIdx(null)}
            onTouchMove={(e) => {
              if (e.touches[0]) handlePointer(e.touches[0].clientX);
            }}
            onTouchEnd={() => setHoverIdx(null)}
          >
            <svg
              viewBox={`0 0 ${geometry.svgW} ${geometry.svgH}`}
              height={geometry.svgH}
              className={styles.svg}
              role="img"
              aria-label={title}
            >
              <defs>
                <linearGradient id={`mc-grad-${gradId}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--mc-accent)" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="var(--mc-accent)" stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {geometry.yTicks.map((t, i) => (
                <g key={i}>
                  <line
                    x1={geometry.padLeft}
                    y1={t.y}
                    x2={geometry.svgW - geometry.padRight}
                    y2={t.y}
                    className={styles.gridLine}
                  />
                  <text
                    x={geometry.svgW - geometry.padRight + 8}
                    y={t.y + 3.5}
                    className={styles.axisText}
                  >
                    {yFormatter(t.v)}
                  </text>
                </g>
              ))}

              {mode === "line" && (
                <>
                  <path d={geometry.areaPath} fill={`url(#mc-grad-${gradId})`} />
                  <path d={geometry.timePath} className={styles.secondaryLine} />
                  <path d={geometry.linePath} className={styles.primaryLine} />
                </>
              )}

              {mode === "bar" && (
                <>
                  {geometry.coords.map((c, i) => {
                    const barW = Math.max(4, Math.min(20, geometry.plotW / Math.max(1, geometry.coords.length) - 4));
                    if (c.point.yValue <= 0) {
                      return (
                        <rect
                          key={i}
                          x={c.x - barW / 2}
                          y={geometry.baselineY - 2}
                          width={barW}
                          height={2}
                          rx={1}
                          className={styles.zeroBar}
                        />
                      );
                    }
                    const h = Math.max(3, geometry.baselineY - c.y);
                    return (
                      <rect
                        key={i}
                        x={c.x - barW / 2}
                        y={c.y}
                        width={barW}
                        height={h}
                        rx={3.5}
                        className={hoverIdx === i ? styles.primaryBarHover : styles.primaryBar}
                      />
                    );
                  })}
                  <path d={geometry.timePath} className={styles.secondaryLine} />
                </>
              )}

              {mode === "scatter" && (
                <>
                  <path d={geometry.linePath} className={styles.secondaryLine} />
                  {geometry.coords.map((c, i) => (
                    <circle
                      key={i}
                      cx={c.x}
                      cy={c.y}
                      r={hoverIdx === i ? 6 : 4.2}
                      className={styles.dot}
                    />
                  ))}
                </>
              )}

              {activePoint && (
                <>
                  <line
                    x1={activePoint.x}
                    y1={geometry.padTop}
                    x2={activePoint.x}
                    y2={geometry.baselineY}
                    className={styles.crosshairV}
                  />
                  <circle cx={activePoint.x} cy={activePoint.y} r={8} className={styles.dotHalo} />
                  <circle cx={activePoint.x} cy={activePoint.y} r={4.5} className={styles.dot} />
                  <g transform={`translate(${tooltipX.toFixed(1)}, 0)`}>
                    <rect width={tooltipW} height={22} rx={11} className={styles.tooltipBg} />
                    <text x={tooltipW / 2} y={14.5} textAnchor="middle" className={styles.tooltipText}>
                      {tooltipLabel}
                    </text>
                  </g>
                </>
              )}
            </svg>

            <div className={styles.xAxisRow}>
              <span>{xStartLabel}</span>
              {activeData.length >= 3 && <span>{xMidLabel}</span>}
              <span>{xEndLabel}</span>
            </div>
          </div>
        )}

        <div className={styles.legendRow}>
          <div className={styles.legendItems}>
            <span className={styles.legendItem}>
              <span className={styles.legendSwatchPrimary} />
              <span>{primaryLegend}</span>
            </span>
            {mode !== "scatter" && (
              <span className={styles.legendItem}>
                <span className={styles.legendSwatchSecondary} />
                <span>{secondaryLegend}</span>
              </span>
            )}
          </div>
          <span>{height}px</span>
        </div>

        <button
          type="button"
          className={styles.resizeHandle}
          aria-label={`Drag vertically to resize ${title} chart`}
          onPointerDown={handleResizeStart}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeEnd}
          onPointerCancel={handleResizeEnd}
        >
          <GripHorizontal size={14} />
          <span className={styles.resizeGripBar} />
          <span>Drag to resize</span>
        </button>
      </div>

      <div className={`${styles.statsRow} notranslate`} translate="no" lang="en" dir="ltr">
        {stats.map((st) => (
          <div key={st.label} className={styles.statBox}>
            <span className={styles.statLabel}>{st.label}</span>
            <strong className={styles.statVal}>{st.value}</strong>
          </div>
        ))}
      </div>

      <p className={styles.explainBox}>{explanation}</p>
    </article>
  );
}

interface MonetizationChartsProps {
  isMonetized: boolean;
  hasCancelled: boolean;
  userCountry?: string | null;
}

export default function MonetizationCharts({
  isMonetized,
  hasCancelled,
  userCountry,
}: MonetizationChartsProps) {
  const [range, setRange] = useState<ClientTimeframe>("7D");
  const [data, setData] = useState<MonetizationAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchSeq = useRef(0);

  useEffect(() => {
    const seq = ++fetchSeq.current;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    fetch(`/api/monetize/analytics?range=${encodeURIComponent(range)}`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: ctrl.signal,
    })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (seq !== fetchSeq.current) return;
        if (!res.ok || !json?.success) {
          setError(json?.error || "Could not load monetization graphs.");
          return;
        }
        setData(json as MonetizationAnalyticsResponse);
      })
      .catch((err: unknown) => {
        if ((err as Error)?.name === "AbortError") return;
        if (seq !== fetchSeq.current) return;
        setError("Network error while loading monetization graphs.");
      })
      .finally(() => {
        if (seq === fetchSeq.current) setLoading(false);
      });
    return () => ctrl.abort();
  }, [range]);

  const formatMoney = useCallback(
    (ngn: number) => formatCurrency(ngn, userCountry, { convertFromNgn: true }),
    [userCountry]
  );

  const effectiveMonetized = data
    ? data.isMonetized && !data.hasCancelled && !hasCancelled
    : isMonetized && !hasCancelled;
  const effectiveCancelled = hasCancelled || Boolean(data?.hasCancelled);

  const totals = data?.totals ?? {
    totalTimeSpentSeconds: 0,
    totalAmountNgn: 0,
    totalClicks: 0,
    totalCtaClicks: 0,
    avgAmountPerMinNgn: 0,
    avgClicksPerMin: 0,
    activeBuckets: 0,
    totalBuckets: 0,
  };

  const amountCopy = buildMonetizationAmountCopy({
    isMonetized: effectiveMonetized,
    hasCancelled: effectiveCancelled,
    totalTimeSpentSeconds: totals.totalTimeSpentSeconds,
    totalAmountNgn: totals.totalAmountNgn,
    avgAmountPerMinNgn: totals.avgAmountPerMinNgn,
    formattedTotal: formatMoney(totals.totalAmountNgn),
    formattedPerMin: formatMoney(totals.avgAmountPerMinNgn),
  });

  const clicksCopy = buildMonetizationClicksCopy({
    totalTimeSpentSeconds: totals.totalTimeSpentSeconds,
    totalClicks: totals.totalClicks,
    avgClicksPerMin: totals.avgClicksPerMin,
  });

  const points = data?.points ?? [];
  const scatterAmount = data?.scatterTimeVsAmount ?? [];
  const scatterClicks = data?.scatterTimeVsClicks ?? [];

  return (
    <section className={styles.section} aria-label="Monetization performance graphs">
      <div className={styles.sectionTop}>
        <div>
          <div className={styles.sectionEyebrow}>Attention Analytics</div>
          <h3 className={styles.sectionTitle}>
            {effectiveMonetized ? "Time, Earnings & Clicks" : "Time, Projected Value & Clicks"}
          </h3>
          <p className={styles.sectionSubtitle}>
            Resize either graph with S/M/L or drag its bottom handle. Switch to &ldquo;vs Time&rdquo; to plot directly against time spent.
          </p>
        </div>

        <div className={styles.timeframeBar} role="group" aria-label="Graph timeframe">
          {CLIENT_TIMEFRAME_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`${styles.tfBtn} ${range === opt.id ? styles.tfBtnActive : ""}`}
              onClick={() => setRange(opt.id)}
              aria-pressed={range === opt.id}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {error && <div className={styles.errorBox}>{error}</div>}

      {loading && !data ? (
        <div className={styles.chartsStack}>
          <div className={styles.skeletonCard} />
          <div className={styles.skeletonCard} />
        </div>
      ) : (
        <div className={styles.chartsStack}>
          <ResizableDualChartCard
            title={amountCopy.title}
            eyebrow={amountCopy.eyebrow}
            projectedBadge={!effectiveMonetized ? "If monetized" : null}
            headlineValue={formatMoney(totals.totalAmountNgn)}
            headlineMeta={`${formatDurationCompact(totals.totalTimeSpentSeconds)} spent · ${formatMoney(totals.avgAmountPerMinNgn)}/min`}
            primaryLegend={amountCopy.metricLabel}
            secondaryLegend="Time Spent (overlay)"
            points={points.map((p) => ({
              label: p.label,
              timeSpentSeconds: p.timeSpentSeconds,
              yValue: p.amountNgn,
              rateLabel: `${formatMoney(p.amountPerMinNgn)}/min`,
            }))}
            scatterPoints={scatterAmount.map((p) => ({
              label: p.label,
              timeSpentSeconds: p.timeSpentSeconds,
              yValue: p.amountNgn,
              rateLabel:
                p.timeSpentSeconds > 0
                  ? `${formatMoney(p.amountNgn / (p.timeSpentSeconds / 60))}/min`
                  : "0/min",
            }))}
            yFormatter={formatMoney}
            explanation={amountCopy.explanation}
            stats={[
              {
                label: "Time Spent",
                value: formatDurationCompact(totals.totalTimeSpentSeconds),
              },
              {
                label: amountCopy.metricLabel,
                value: formatMoney(totals.totalAmountNgn),
              },
              {
                label: effectiveMonetized ? "Avg Rate" : "Est. Rate if Monetized",
                value: `${formatMoney(totals.avgAmountPerMinNgn)}/min`,
              },
            ]}
            loading={loading}
          />

          <ResizableDualChartCard
            title={clicksCopy.title}
            eyebrow={clicksCopy.eyebrow}
            headlineValue={`${totals.totalClicks.toLocaleString()} clicks`}
            headlineMeta={`${formatDurationCompact(totals.totalTimeSpentSeconds)} spent · ${totals.avgClicksPerMin.toFixed(2)} clicks/min`}
            primaryLegend="Verified Clicks"
            secondaryLegend="Time Spent (overlay)"
            points={points.map((p) => ({
              label: p.label,
              timeSpentSeconds: p.timeSpentSeconds,
              yValue: p.clicks,
              rateLabel: `${p.clicksPerMin.toFixed(2)} clicks/min`,
            }))}
            scatterPoints={scatterClicks.map((p) => ({
              label: p.label,
              timeSpentSeconds: p.timeSpentSeconds,
              yValue: p.clicks,
              rateLabel:
                p.timeSpentSeconds > 0
                  ? `${(p.clicks / (p.timeSpentSeconds / 60)).toFixed(2)} clicks/min`
                  : "0 clicks/min",
            }))}
            yFormatter={(v) => `${Math.round(v).toLocaleString()}`}
            explanation={clicksCopy.explanation}
            stats={[
              {
                label: "Time Spent",
                value: formatDurationCompact(totals.totalTimeSpentSeconds),
              },
              {
                label: "Verified Clicks",
                value: totals.totalClicks.toLocaleString(),
              },
              {
                label: "Clicks / Min",
                value: totals.avgClicksPerMin.toFixed(2),
              },
            ]}
            loading={loading}
          />
        </div>
      )}
    </section>
  );
}
