// Pure client-safe time bucket builders & series statistics (ZERO Node/Redis/DB imports)
import type { StockSeriesPoint, TimeseriesGranularity } from "./adminTimeseriesCatalog";

export interface TimeBucketSpec {
  granularity: TimeseriesGranularity;
  stepMs: number;
  bucketCount: number;
  windowStartMs: number;
  buckets: Array<{ key: string; startMs: number; endMs: number; label: string; ts: string }>;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function getMondayStartMs(ms: number): number {
  const d = new Date(ms);
  const utcDay = d.getUTCDay();
  const diffToMon = (utcDay + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon, 0, 0, 0, 0);
}

export function buildEmptyTimeBuckets(
  granularity: TimeseriesGranularity,
  nowMs: number = Date.now()
): TimeBucketSpec {
  const buckets: TimeBucketSpec["buckets"] = [];
  let stepMs = 60_000;
  let bucketCount = 60;

  if (granularity === "seconds") {
    stepMs = 2_000;
    bucketCount = 30;
    const endAligned = Math.floor(nowMs / stepMs) * stepMs;
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "minutes") {
    stepMs = 60_000;
    bucketCount = 60;
    const endAligned = Math.floor(nowMs / stepMs) * stepMs;
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "hours") {
    stepMs = 3_600_000;
    bucketCount = 24;
    const endAligned = Math.floor(nowMs / stepMs) * stepMs;
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${pad2(d.getUTCHours())}:00`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "days") {
    stepMs = 86_400_000;
    bucketCount = 30;
    const dNow = new Date(nowMs);
    const endAligned = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth(), dNow.getUTCDate());
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "weeks") {
    stepMs = 7 * 86_400_000;
    bucketCount = 12;
    const endAligned = getMondayStartMs(nowMs);
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "months") {
    stepMs = 30 * 86_400_000;
    bucketCount = 12;
    const dNow = new Date(nowMs);
    const curYear = dNow.getUTCFullYear();
    const curMonth = dNow.getUTCMonth();
    for (let i = bucketCount - 1; i >= 0; i--) {
      const s = Date.UTC(curYear, curMonth - i, 1);
      const e = Date.UTC(curYear, curMonth - i + 1, 1);
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: e,
        ts: d.toISOString(),
        label: `${MONTH_NAMES[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(-2)}`,
      });
    }
    return {
      granularity,
      stepMs,
      bucketCount,
      windowStartMs: buckets[0]?.startMs ?? nowMs,
      buckets,
    };
  }

  // years: last 5 calendar years
  stepMs = 365 * 86_400_000;
  bucketCount = 5;
  const curYear = new Date(nowMs).getUTCFullYear();
  for (let i = bucketCount - 1; i >= 0; i--) {
    const y = curYear - i;
    const s = Date.UTC(y, 0, 1);
    const e = Date.UTC(y + 1, 0, 1);
    buckets.push({
      key: String(s),
      startMs: s,
      endMs: e,
      ts: new Date(s).toISOString(),
      label: String(y),
    });
  }
  return {
    granularity,
    stepMs,
    bucketCount,
    windowStartMs: buckets[0]?.startMs ?? nowMs,
    buckets,
  };
}

/**
 * Parses timestamps safely as UTC.
 * Postgres `timestamp without time zone` columns (like adds/addsactive.created_at)
 * serialize without a `Z` or offset; ES Date.parse treats those as local time, which
 * shifts buckets on non-UTC servers. Normalize timezone-less ISO strings to UTC.
 */
export function parseTimestampUtcMs(rawTs: string | number | null | undefined): number {
  if (rawTs === null || rawTs === undefined || rawTs === "") return NaN;
  if (typeof rawTs === "number") return Number.isFinite(rawTs) ? rawTs : NaN;
  const s = String(rawTs).trim();
  if (!s) return NaN;
  const normalized = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)
    ? `${s.replace(" ", "T")}Z`
    : s;
  return Date.parse(normalized);
}

export function findBucketIndexForTimestamp(spec: TimeBucketSpec, rawTs: string | number | null | undefined): number {
  if (!rawTs) return -1;
  const ms = parseTimestampUtcMs(rawTs);
  if (!Number.isFinite(ms) || ms < spec.windowStartMs) return -1;
  const n = spec.buckets.length;
  if (n === 0 || ms >= spec.buckets[n - 1].endMs) return -1;

  if (spec.granularity !== "months" && spec.granularity !== "years") {
    const idx = Math.floor((ms - spec.windowStartMs) / spec.stepMs);
    return idx >= 0 && idx < n ? idx : -1;
  }

  for (let i = 0; i < n; i++) {
    if (ms >= spec.buckets[i].startMs && ms < spec.buckets[i].endMs) {
      return i;
    }
  }
  return -1;
}

export function computeSeriesStats(points: StockSeriesPoint[]): {
  currentValue: number;
  startValue: number;
  periodDelta: number;
  periodDeltaPct: number;
  trend: "up" | "down" | "flat";
  high: number;
  low: number;
  total: number;
  avg: number;
} {
  if (!Array.isArray(points) || points.length === 0) {
    return {
      currentValue: 0,
      startValue: 0,
      periodDelta: 0,
      periodDeltaPct: 0,
      trend: "flat",
      high: 0,
      low: 0,
      total: 0,
      avg: 0,
    };
  }

  const values = points.map((p) => Number(p.value || 0));
  const startValue = values[0];
  const currentValue = values[values.length - 1];
  const periodDelta = Math.round((currentValue - startValue) * 100) / 100;

  let periodDeltaPct = 0;
  if (startValue > 0) {
    periodDeltaPct = Math.round(((currentValue - startValue) / startValue) * 10000) / 100;
  } else if (currentValue > 0) {
    periodDeltaPct = 100;
  }

  const trend: "up" | "down" | "flat" =
    periodDelta > 0 ? "up" : periodDelta < 0 ? "down" : "flat";

  let high = values[0];
  let low = values[0];
  let total = 0;
  for (const v of values) {
    if (v > high) high = v;
    if (v < low) low = v;
    total += v;
  }
  total = Math.round(total * 100) / 100;
  const avg = Math.round((total / values.length) * 100) / 100;

  return { currentValue, startValue, periodDelta, periodDeltaPct, trend, high, low, total, avg };
}
