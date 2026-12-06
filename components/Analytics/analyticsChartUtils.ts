import {
  type ClientMetricKey,
  type ClientMetricSeries,
  type ClientSeriesPoint,
} from "@/lib/analytics/clientAnalyticsDefs";
import { formatCurrency, getCurrencyConfig, NGN_PER_USD } from "@/lib/utils/currency";

export type ChartMode = "area" | "bar";
export type ChartSizePreset = "S" | "M" | "L";

export interface CoordPoint {
  x: number;
  y: number;
  value: number;
  point: ClientSeriesPoint;
}

export interface ChartStats {
  svgW: number;
  svgH: number;
  padTop: number;
  padLeft: number;
  padRight: number;
  plotW: number;
  plotH: number;
  coords: CoordPoint[];
  linePath: string;
  areaPath: string;
  openY: number;
  yTicks: Array<{ val: number; y: number }>;
}

export interface HeadlineMeta {
  value: number;
  delta: number;
  deltaPct: number;
  caption: string;
}

export function isLevelSeries(metric?: ClientMetricKey | null): boolean {
  if (!metric) return false;
  return metric === "demand_index" || metric.startsWith("attention_");
}

export function formatSeriesValue(
  value: number,
  unit: ClientMetricSeries["unit"],
  userCountry?: string | null
): string {
  if (unit === "currency") {
    return formatCurrency(value, userCountry, { convertFromNgn: true });
  }
  if (unit === "index") {
    const clamped = Math.min(100, Math.max(0, Math.round(value * 10) / 10));
    return `${Number.isInteger(clamped) ? clamped : clamped.toFixed(1)} / 100`;
  }
  return Math.round(value).toLocaleString();
}

export function formatSignedDelta(
  delta: number,
  unit: ClientMetricSeries["unit"],
  userCountry?: string | null
): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  const absVal = Math.abs(delta);
  if (unit === "currency") {
    return `${sign}${formatCurrency(absVal, userCountry, { convertFromNgn: true })}`;
  }
  if (unit === "index") {
    const rounded = Math.round(absVal * 10) / 10;
    return `${sign}${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}`;
  }
  return `${sign}${Math.round(absVal).toLocaleString()}`;
}

export function formatAxisTick(
  valueNgn: number,
  unit: ClientMetricSeries["unit"],
  userCountry?: string | null
): string {
  if (unit === "currency") {
    const cfg = getCurrencyConfig(userCountry);
    const localVal = cfg.code === "USD" ? valueNgn / NGN_PER_USD : valueNgn;
    const abs = Math.abs(localVal);
    if (abs >= 1_000_000_000) return `${cfg.symbol}${(localVal / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `${cfg.symbol}${(localVal / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${cfg.symbol}${(localVal / 1_000).toFixed(1)}K`;
    if (abs > 0 && abs < 0.01) return `${cfg.symbol}${localVal.toFixed(4)}`;
    if (abs > 0 && abs < 100) return `${cfg.symbol}${localVal.toFixed(2)}`;
    return `${cfg.symbol}${Math.round(localVal).toLocaleString()}`;
  }

  if (unit === "index") {
    return `${Math.min(100, Math.max(0, Math.round(valueNgn)))}`;
  }

  const abs = Math.abs(valueNgn);
  if (abs >= 1_000_000_000) return `${(valueNgn / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(valueNgn / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(valueNgn / 1_000).toFixed(1)}K`;
  return Math.round(valueNgn).toLocaleString();
}

/** Monotone cubic curve helper for crisp line paths without overshoot. */
export function buildSmoothCurvePath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    let cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    let cp2y = p2.y - (p3.y - p1.y) / 6;

    const minSegY = Math.min(p1.y, p2.y);
    const maxSegY = Math.max(p1.y, p2.y);
    cp1y = Math.min(maxSegY, Math.max(minSegY, cp1y));
    cp2y = Math.min(maxSegY, Math.max(minSegY, cp2y));

    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

export function computeChartStats(params: {
  points: ClientSeriesPoint[];
  activeHeight: number;
  containerW: number;
  chartMode: ChartMode;
  unit: ClientMetricSeries["unit"];
}): ChartStats {
  const { points, activeHeight, containerW, chartMode, unit } = params;
  const svgW = Math.max(300, Math.round(containerW));
  const svgH = activeHeight;
  const padTop = 24;
  const padBot = 20;
  const padLeft = chartMode === "area" ? 10 : 16;
  const padRight = svgW < 480 ? 72 : 90;
  const plotW = Math.max(120, svgW - padLeft - padRight);
  const plotH = Math.max(48, svgH - padTop - padBot);

  if (points.length === 0) {
    return {
      svgW,
      svgH,
      padTop,
      padLeft,
      padRight,
      plotW,
      plotH,
      coords: [],
      linePath: "",
      areaPath: "",
      openY: padTop + plotH / 2,
      yTicks: [],
    };
  }

  const vals = points.map((p) => Number(p.value || 0));
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);

  if (unit === "index") {
    if (minV === maxV) {
      minV = Math.max(0, Math.floor(minV - 10));
      maxV = Math.min(100, Math.ceil(maxV + 10));
      if (minV === maxV) {
        minV = 0;
        maxV = 100;
      }
    } else {
      const pad = Math.max(4, (maxV - minV) * 0.16);
      minV = Math.max(0, Math.floor(minV - pad));
      maxV = Math.min(100, Math.ceil(maxV + pad));
    }
  } else if (minV === maxV) {
    if (minV === 0) {
      maxV = unit === "count" ? 4 : 10;
    } else if (unit === "count") {
      minV = Math.max(0, Math.floor(minV * 0.8));
      maxV = Math.ceil(maxV * 1.2) + 1;
      if ((maxV - minV) % 2 !== 0) maxV += 1;
    } else {
      minV = Math.max(0, minV * 0.85);
      maxV = maxV * 1.15;
    }
  } else if (unit === "count") {
    const pad = Math.max(1, Math.ceil((maxV - minV) * 0.14));
    minV = minV === 0 ? 0 : Math.max(0, Math.floor(minV - pad));
    maxV = Math.ceil(maxV + pad);
    if (maxV - minV < 2) maxV = minV + 2;
    if ((maxV - minV) % 2 !== 0) maxV += 1;
  } else {
    const pad = (maxV - minV) * 0.14;
    minV = Math.max(0, minV - pad);
    maxV = maxV + pad;
  }

  const span = Math.max(0.0001, maxV - minV);
  const yToPx = (val: number) => padTop + plotH - ((val - minV) / span) * plotH;
  const insetX =
    chartMode === "area" || points.length <= 1
      ? 0
      : Math.min(14, plotW / Math.max(2, points.length * 2));
  const usablePlotW = Math.max(40, plotW - insetX * 2);

  const coords: CoordPoint[] = points.map((p, idx) => {
    const value = Number(p.value || 0);
    const x =
      points.length === 1
        ? padLeft + plotW / 2
        : padLeft + insetX + (idx / (points.length - 1)) * usablePlotW;
    const y = yToPx(value);
    return { x, y, value, point: p };
  });

  const linePath = buildSmoothCurvePath(coords);
  const baselineY = padTop + plotH;
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaPath =
    coords.length > 0
      ? `${linePath} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
      : "";

  const openY = yToPx(Number(points[0].value || 0));
  const yTicks = [maxV, minV + span * 0.5, minV].map((val) => ({
    val,
    y: yToPx(val),
  }));

  return {
    svgW,
    svgH,
    padTop,
    padLeft,
    padRight,
    plotW,
    plotH,
    coords,
    linePath,
    areaPath,
    openY,
    yTicks,
  };
}

export function computeHeadlineMeta(params: {
  hoverIdx: number | null;
  activePoint: ClientSeriesPoint | null;
  levelMetric: boolean;
  series: ClientMetricSeries | null;
  points: ClientSeriesPoint[];
  activeWindowLabel: string;
}): HeadlineMeta {
  const { hoverIdx, activePoint, levelMetric, series, points, activeWindowLabel } = params;
  const startVal = series?.startValue ?? Number(points[0]?.value || 0);

  if (hoverIdx !== null && activePoint) {
    const val = Number(activePoint.value || 0);
    const refVal = levelMetric
      ? startVal
      : hoverIdx > 0
      ? Number(points[hoverIdx - 1]?.value || 0)
      : startVal;
    const delta = Math.round((val - refVal) * 100) / 100;
    const pct =
      refVal > 0
        ? Math.round(((val - refVal) / refVal) * 10000) / 100
        : val > 0
        ? 100
        : 0;
    return {
      value: val,
      delta,
      deltaPct: pct,
      caption: `${activePoint.label} · Inspecting`,
    };
  }

  if (!levelMetric && series) {
    const mid = Math.max(1, Math.floor(points.length / 2));
    let firstHalf = 0;
    let secondHalf = 0;
    for (let i = 0; i < points.length; i++) {
      const v = Number(points[i].value || 0);
      if (i < mid) firstHalf += v;
      else secondHalf += v;
    }
    const delta = Math.round((secondHalf - firstHalf) * 100) / 100;
    const pct =
      firstHalf > 0
        ? Math.round(((secondHalf - firstHalf) / firstHalf) * 10000) / 100
        : secondHalf > 0
        ? 100
        : 0;
    return {
      value: series.total,
      delta,
      deltaPct: pct,
      caption: activeWindowLabel ? `Period Total · ${activeWindowLabel}` : "Period Total",
    };
  }

  const latestVal = activePoint ? Number(activePoint.value || 0) : series?.currentValue ?? 0;
  const delta = Math.round((latestVal - startVal) * 100) / 100;
  const pct =
    startVal > 0
      ? Math.round(((latestVal - startVal) / startVal) * 10000) / 100
      : latestVal > 0
      ? 100
      : 0;
  return {
    value: latestVal,
    delta,
    deltaPct: pct,
    caption: `${activePoint ? activePoint.label : "Latest"} · ${activeWindowLabel || "Current Level"}`,
  };
}

export function getXLabelIndices(pointsCount: number): number[] {
  if (pointsCount <= 5) {
    return Array.from({ length: pointsCount }, (_, i) => i);
  }
  return [
    0,
    Math.floor((pointsCount - 1) * 0.25),
    Math.floor((pointsCount - 1) * 0.5),
    Math.floor((pointsCount - 1) * 0.75),
    pointsCount - 1,
  ];
}
