// Node-side traffic rollup flusher & cached admin reader.
// Combines Redis hot counters (zero DB round trips on reads) with bounded Postgres rollups.
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  getUtcDayKey,
  isTrafficFallbackActiveInProcess,
  isUpstashQuotaCircuitOpenInProcess,
} from "./trafficTelemetry";

export interface DailyTrafficPoint {
  day: string;
  pageViews: number;
  uniqueVisitorsEst: number;
  webViews: number;
  iosViews: number;
  androidViews: number;
}

export interface GeoTrafficEntry {
  countryCode: string;
  city?: string;
  visits: number;
  sharePct: number;
}

export interface LanguageRequestAggregate {
  languageCode: string;
  requestCount: number;
  updatedAt: string | null;
}

export interface AdminTrafficResponse {
  success: boolean;
  generatedAt: string;
  days: number;
  storageMode: "redis+db" | "db_only" | "redis_only";
  telemetryConfigured?: boolean;
  migrationPending?: boolean;
  degraded?: boolean;
  truncated?: boolean;
  fallbackActive?: boolean;
  fallbackCooldownActive?: boolean;
  fallbackPageViews?: number;
  totals: {
    pageViews: number;
    uniqueVisitorsEst: number;
    webViews: number;
    iosViews: number;
    androidViews: number;
    activeDays: number;
    topCountry: string | null;
    totalLanguageRequests: number;
  };
  dailySeries: DailyTrafficPoint[];
  countries: GeoTrafficEntry[];
  cities: GeoTrafficEntry[];
  languageRequests: LanguageRequestAggregate[];
}

const ADMIN_TRAFFIC_CACHE_TTL_SEC = 120;
const FALLBACK_FLAG_REDIS_KEY = "traffic:fallback:has_data";
const FALLBACK_FLAG_TTL_SEC = 24 * 60 * 60;
const FALLBACK_PROBE_INTERVAL_MS = 4 * 60 * 1000;
const MAX_CITIES_FLUSH_PER_DAY = 200;
const TRAFFIC_HSCAN_COUNT = 200;
const TRAFFIC_HSCAN_MAX_ITERATIONS = 25;

// Single-flight deduplication so concurrent admin cache misses share one query pass
const inFlightTrafficRequests = new Map<string, Promise<AdminTrafficResponse>>();
let lastFlushedTrafficFingerprint: string | null = null;
let lastFallbackProbeAt = 0;

export const ADMIN_TRAFFIC_WINDOWS = [7, 30, 90] as const;

export async function invalidateAdminTrafficCaches(): Promise<void> {
  if (!isRedisReady() || typeof (redisConnection as { del?: unknown })?.del !== "function") {
    return;
  }
  await Promise.all(
    ADMIN_TRAFFIC_WINDOWS.map((win) =>
      Promise.resolve(redisConnection.del(`admin:traffic_lang:v1:${win}`)).catch(() => {})
    )
  );
}

export function resetTrafficFlushFingerprintForTest(): void {
  lastFlushedTrafficFingerprint = null;
  lastFallbackProbeAt = 0;
}

function isMissingFallbackRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    code === "42P01" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the function")
  );
}

async function syncFallbackFlagFromSummary(
  fbData: Record<string, unknown> | null | undefined,
  canClearFlag: boolean
): Promise<void> {
  if (!isRedisReady()) return;
  if (
    !fbData ||
    typeof fbData !== "object" ||
    fbData.source !== "traffic_fallback_shards" ||
    !Array.isArray(fbData.daily)
  ) {
    return;
  }
  const hasRows =
    fbData.daily.length > 0 ||
    parseFiniteNonNeg(fbData.totalCountryVisits) > 0 ||
    parseFiniteNonNeg(fbData.totalCityVisits) > 0;
  if (hasRows) {
    let wasSet = false;
    if (typeof (redisConnection as { get?: unknown })?.get === "function") {
      wasSet = (await redisConnection.get(FALLBACK_FLAG_REDIS_KEY).catch(() => null)) === "1";
    }
    if (typeof (redisConnection as { set?: unknown })?.set === "function") {
      await redisConnection
        .set(FALLBACK_FLAG_REDIS_KEY, "1", "EX", FALLBACK_FLAG_TTL_SEC)
        .catch(() => {});
    }
    if (!wasSet && typeof (redisConnection as { get?: unknown })?.get === "function") {
      await invalidateAdminTrafficCaches();
    }
  } else if (canClearFlag && typeof (redisConnection as { del?: unknown })?.del === "function") {
    await redisConnection.del(FALLBACK_FLAG_REDIS_KEY).catch(() => {});
  }
}

async function probeAndSyncFallbackFlag(
  startDate: string,
  endDate: string,
  options?: { force?: boolean; canClearFlag?: boolean }
): Promise<void> {
  const nowMs = Date.now();
  if (!options?.force && nowMs - lastFallbackProbeAt < FALLBACK_PROBE_INTERVAL_MS) {
    return;
  }
  if (typeof supabaseAdmin?.rpc !== "function") return;
  lastFallbackProbeAt = nowMs;
  try {
    const fbProbe = await Promise.resolve(
      supabaseAdmin.rpc("get_traffic_fallback_summary_atomic", {
        p_start_date: startDate,
        p_end_date: endDate,
        p_limit_countries: 1,
        p_limit_cities: 1,
      })
    );
    if (!fbProbe?.error) {
      await syncFallbackFlagFromSummary(
        fbProbe?.data as Record<string, unknown> | null | undefined,
        Boolean(options?.canClearFlag)
      );
    }
  } catch {
    // Non-fatal probe failure
  }
}

function buildTrafficFlushFingerprint(
  dailyRows: Array<Record<string, unknown>>,
  geoRows: Array<{ day_date: string; country_code: string; city: string; visits: number }>
): string {
  const dailySig = dailyRows
    .map(
      (r) =>
        `${String(r.day_date)}:${Number(r.page_views)}:${Number(r.unique_visitors_est)}:${Number(
          r.web_views
        )}:${Number(r.ios_views)}:${Number(r.android_views)}`
    )
    .join("|");
  let geoTotal = 0;
  let geoHash = 0;
  for (const g of geoRows) {
    geoTotal += g.visits;
    const s = `${g.day_date}|${g.country_code}|${g.city}|${g.visits}`;
    for (let i = 0; i < s.length; i++) {
      geoHash = (Math.imul(geoHash, 31) + s.charCodeAt(i)) | 0;
    }
  }
  return `${dailySig}#${geoRows.length}:${geoTotal}:${geoHash}`;
}

function listUtcDays(days: number): string[] {
  const safe = Math.max(1, Math.min(90, Math.floor(days || 30)));
  const out: string[] = [];
  const now = new Date();
  const baseUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = safe - 1; i >= 0; i--) {
    out.push(getUtcDayKey(baseUtc - i * 86_400_000));
  }
  return out;
}

function nextUtcMonthStart(monthStart: string): string {
  const [y, m] = monthStart.split("-").map(Number);
  return getUtcDayKey(Date.UTC(y, m, 1));
}

function lastDayOfUtcMonth(monthStart: string): string {
  const [y, m] = monthStart.split("-").map(Number);
  return getUtcDayKey(Date.UTC(y, m, 0));
}

function parseFiniteNonNeg(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function getPipeTupleValue<T>(tuple: unknown): { ok: boolean; value: T | null } {
  if (!Array.isArray(tuple) || tuple[0] != null) return { ok: false, value: null };
  return { ok: true, value: (tuple[1] as T) ?? null };
}

async function scanHashEntriesBounded(hashKey: string): Promise<{
  entries: Record<string, number>;
  truncated: boolean;
  hadError: boolean;
}> {
  const out: Record<string, number> = {};
  let truncated = false;
  let hadError = false;
  if (typeof (redisConnection as any)?.hscan === "function") {
    let cursor = "0";
    for (let iter = 0; iter < TRAFFIC_HSCAN_MAX_ITERATIONS; iter++) {
      const res = await (redisConnection as any)
        .hscan(hashKey, cursor, "COUNT", TRAFFIC_HSCAN_COUNT)
        .catch(() => null);
      if (!Array.isArray(res) || res.length < 2) {
        hadError = true;
        break;
      }
      const nextCursor = String(res[0] ?? "0");
      const pairs = Array.isArray(res[1]) ? res[1] : [];
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        const k = String(pairs[i] ?? "");
        const n = parseFiniteNonNeg(pairs[i + 1]);
        if (k && n > 0) out[k] = n;
      }
      if (nextCursor === "0") {
        cursor = "0";
        break;
      }
      cursor = nextCursor;
    }
    if (cursor !== "0") {
      truncated = true;
    }
    return { entries: out, truncated, hadError };
  }
  if (typeof (redisConnection as any)?.hgetall === "function") {
    const rawHash = await (redisConnection as any).hgetall(hashKey).catch(() => {
      hadError = true;
      return null;
    });
    if (isPlainRecord(rawHash)) {
      for (const [k, v] of Object.entries(rawHash)) {
        const n = parseFiniteNonNeg(v);
        if (k && n > 0) out[k] = n;
      }
    }
  }
  return { entries: out, truncated, hadError };
}

async function readDayHotFromRedis(day: string): Promise<{
  daily: DailyTrafficPoint | null;
  countries: Record<string, number>;
  cities: Record<string, number>;
  hadError: boolean;
  truncated: boolean;
}> {
  if (!isRedisReady()) {
    return { daily: null, countries: {}, cities: {}, hadError: false, truncated: false };
  }
  let hadError = false;
  let truncated = false;
  try {
    const hasHscan = typeof (redisConnection as any)?.hscan === "function";
    const pipe =
      typeof (redisConnection as any).pipeline === "function"
        ? (redisConnection as any).pipeline()
        : null;
    let dailyHash: Record<string, unknown> | null = null;
    let countryHash: Record<string, number> = {};
    let cityHash: Record<string, number> = {};
    let uvCount = 0;

    if (pipe) {
      pipe.hgetall(`traffic:daily:${day}`);
      pipe.pfcount(`traffic:uv:${day}`);
      if (!hasHscan) {
        pipe.hgetall(`traffic:geo:country:${day}`);
        pipe.hgetall(`traffic:geo:city:${day}`);
      }
      const results = await pipe.exec().catch(() => null);
      if (Array.isArray(results)) {
        const dailyTuple = getPipeTupleValue<unknown>(results[0]);
        if (!dailyTuple.ok) {
          hadError = true;
        } else {
          dailyHash = isPlainRecord(dailyTuple.value) ? dailyTuple.value : null;
        }
        const uvTuple = getPipeTupleValue<unknown>(results[1]);
        if (!uvTuple.ok) {
          hadError = true;
        } else {
          uvCount = parseFiniteNonNeg(uvTuple.value);
        }
        if (!hasHscan) {
          const cTuple = getPipeTupleValue<unknown>(results[2]);
          const cityTuple = getPipeTupleValue<unknown>(results[3]);
          if (!cTuple.ok) {
            hadError = true;
          } else if (isPlainRecord(cTuple.value)) {
            for (const [k, v] of Object.entries(cTuple.value)) {
              const n = parseFiniteNonNeg(v);
              if (k && n > 0) countryHash[k] = n;
            }
          }
          if (!cityTuple.ok) {
            hadError = true;
          } else if (isPlainRecord(cityTuple.value)) {
            for (const [k, v] of Object.entries(cityTuple.value)) {
              const n = parseFiniteNonNeg(v);
              if (k && n > 0) cityHash[k] = n;
            }
          }
        }
      } else {
        hadError = true;
      }
      if (hasHscan) {
        const [cScan, cityScan] = await Promise.all([
          scanHashEntriesBounded(`traffic:geo:country:${day}`),
          scanHashEntriesBounded(`traffic:geo:city:${day}`),
        ]);
        countryHash = cScan.entries;
        cityHash = cityScan.entries;
        if (cScan.hadError || cityScan.hadError) hadError = true;
        if (cScan.truncated || cityScan.truncated) truncated = true;
      }
    } else {
      const [dRes, uvRes, cScan, cityScan] = await Promise.all([
        (redisConnection as any).hgetall?.(`traffic:daily:${day}`).catch(() => {
          hadError = true;
          return null;
        }),
        (redisConnection as any).pfcount?.(`traffic:uv:${day}`).catch(() => {
          hadError = true;
          return 0;
        }),
        scanHashEntriesBounded(`traffic:geo:country:${day}`),
        scanHashEntriesBounded(`traffic:geo:city:${day}`),
      ]);
      dailyHash = isPlainRecord(dRes) ? dRes : null;
      uvCount = parseFiniteNonNeg(uvRes);
      countryHash = cScan.entries;
      cityHash = cityScan.entries;
      if (cScan.hadError || cityScan.hadError) hadError = true;
      if (cScan.truncated || cityScan.truncated) truncated = true;
    }

    const pv = parseFiniteNonNeg(dailyHash?.pv);
    const web = parseFiniteNonNeg(dailyHash?.web);
    const ios = parseFiniteNonNeg(dailyHash?.ios);
    const android = parseFiniteNonNeg(dailyHash?.android);

    return {
      daily:
        pv > 0 || uvCount > 0 || web > 0 || ios > 0 || android > 0
          ? { day, pageViews: pv, uniqueVisitorsEst: uvCount, webViews: web, iosViews: ios, androidViews: android }
          : null,
      countries: countryHash,
      cities: cityHash,
      hadError,
      truncated,
    };
  } catch {
    return { daily: null, countries: {}, cities: {}, hadError: true, truncated };
  }
}

export async function flushTrafficRollupsToDB(
  daysToFlush = 3,
  options?: { force?: boolean }
): Promise<{
  flushedDays: number;
  flushedGeoRows: number;
  skippedUnchanged?: boolean;
}> {
  if (!isRedisReady()) {
    return { flushedDays: 0, flushedGeoRows: 0 };
  }

  const days = listUtcDays(daysToFlush);
  const dailyRows: Array<Record<string, unknown>> = [];
  const geoRows: Array<{ day_date: string; country_code: string; city: string; visits: number }> = [];

  for (const day of days) {
    const hot = await readDayHotFromRedis(day);
    if (hot.truncated || hot.hadError) {
      console.warn(
        `⚠️ Traffic rollup Redis read incomplete for ${day} (truncated=${hot.truncated}, hadError=${hot.hadError}).`
      );
    }
    if (hot.daily) {
      dailyRows.push({
        day_date: day,
        page_views: hot.daily.pageViews,
        unique_visitors_est: hot.daily.uniqueVisitorsEst,
        web_views: hot.daily.webViews,
        ios_views: hot.daily.iosViews,
        android_views: hot.daily.androidViews,
      });
    }
    for (const [cc, visits] of Object.entries(hot.countries)) {
      geoRows.push({ day_date: day, country_code: cc, city: "", visits });
    }
    // Cap per-day city rows flushed to Postgres so table growth stays bounded forever
    const topCities = Object.entries(hot.cities)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_CITIES_FLUSH_PER_DAY);
    for (const [pair, visits] of topCities) {
      const sep = pair.indexOf("|");
      const cc = sep > 0 ? pair.slice(0, sep) : "XX";
      const city = sep > 0 ? pair.slice(sep + 1) : pair;
      if (!city) continue;
      geoRows.push({ day_date: day, country_code: cc, city, visits });
    }
  }

  // Use the max 90D Admin Traffic window so probes never falsely clear
  // traffic:fallback:has_data when fallback data exists between 31 and 90 days ago.
  const probeDays = listUtcDays(90);
  if (dailyRows.length === 0 && geoRows.length === 0) {
    // Even when Redis has zero rows (e.g. Upstash REST hit quota while TCP Redis is empty),
    // periodically probe sharded Postgres fallback so Admin UI discovers fallback traffic.
    await probeAndSyncFallbackFlag(probeDays[0], probeDays[probeDays.length - 1], {
      force: Boolean(options?.force),
      canClearFlag: true,
    });
    return { flushedDays: 0, flushedGeoRows: 0 };
  }

  const fingerprint = buildTrafficFlushFingerprint(dailyRows, geoRows);
  if (!options?.force && daysToFlush <= 3 && fingerprint === lastFlushedTrafficFingerprint) {
    await probeAndSyncFallbackFlag(probeDays[0], probeDays[probeDays.length - 1], {
      force: false,
      canClearFlag: true,
    });
    return { flushedDays: 0, flushedGeoRows: 0, skippedUnchanged: true };
  }

  try {
    const { error } = await supabaseAdmin.rpc("upsert_traffic_rollups_batch_atomic", {
      p_daily_rows: dailyRows,
      p_geo_rows: geoRows,
    });
    if (error) {
      console.warn("⚠️ Traffic rollup flush skipped:", error.message);
      return { flushedDays: 0, flushedGeoRows: 0 };
    }
    lastFlushedTrafficFingerprint = fingerprint;
    // Await fallback probe (bounded to 1 country/city) so serverless flushes persist
    // `traffic:fallback:has_data` reliably before the invocation exits.
    await probeAndSyncFallbackFlag(probeDays[0], probeDays[probeDays.length - 1], {
      force: Boolean(options?.force),
      canClearFlag: true,
    });
    // Refresh monthly geo rollups for touched months (idempotent full-month recompute)
    const monthsTouched = Array.from(
      new Set(
        days
          .map((d) => `${d.slice(0, 7)}-01`)
          .filter((m) => /^\d{4}-\d{2}-01$/.test(m))
      )
    );
    await Promise.all(
      monthsTouched.map((monthStart) =>
        Promise.resolve(
          supabaseAdmin.rpc("refresh_traffic_geo_monthly_atomic", {
            p_month_start: monthStart,
          })
        ).catch(() => {})
      )
    );
    // Mirror daily/geo rollups to ClickHouse for multi-year analytics (non-blocking)
    if (geoRows.length > 0) {
      import("@/lib/clickhouse")
        .then((ch) =>
          typeof ch.streamTrafficGeoRollupsToClickHouse === "function"
            ? ch.streamTrafficGeoRollupsToClickHouse(geoRows)
            : false
        )
        .catch(() => {});
    }
    return { flushedDays: dailyRows.length, flushedGeoRows: geoRows.length };
  } catch {
    return { flushedDays: 0, flushedGeoRows: 0 };
  }
}

export async function getAdminTrafficAnalytics(
  days = 30,
  options?: { fresh?: boolean }
): Promise<AdminTrafficResponse> {
  const safeDays = days === 7 ? 7 : days === 90 ? 90 : 30;
  const cacheKey = `admin:traffic_lang:v1:${safeDays}`;

  if (!options?.fresh && isRedisReady()) {
    try {
      const cached = await redisConnection.get(cacheKey).catch(() => null);
      if (cached) {
        const parsed = JSON.parse(cached) as AdminTrafficResponse;
        if (parsed?.success) return parsed;
      }
    } catch {
      // Cache miss falls through cleanly
    }
  }

  // Deduplicate concurrent cache misses in-process
  if (!options?.fresh) {
    const existingFlight = inFlightTrafficRequests.get(cacheKey);
    if (existingFlight) return existingFlight;
  }

  const fresh = Boolean(options?.fresh);
  const run = computeAdminTrafficAnalytics(safeDays, cacheKey, fresh).finally(() => {
    inFlightTrafficRequests.delete(cacheKey);
  });
  if (!options?.fresh) {
    inFlightTrafficRequests.set(cacheKey, run);
  }
  return run;
}

function countPositiveDbDaysInRange(
  dbDailyRows: Array<Record<string, any>>,
  rangeStart: string,
  rangeEnd: string
): number {
  let count = 0;
  for (const r of dbDailyRows) {
    const day = String(r?.day_date || "").slice(0, 10);
    if (!day || day < rangeStart || day > rangeEnd) continue;
    if (parseFiniteNonNeg(r?.page_views) > 0) count += 1;
  }
  return count;
}

async function fetchDailyGeoRange(
  db: any,
  rangeStart: string,
  rangeEnd: string,
  expectedDbDays = 0
): Promise<{
  usedRpc: boolean;
  usedClickHouse?: boolean;
  failed: boolean;
  truncated: boolean;
  countries: Array<{ country_code: string; visits: number }>;
  cities: Array<{ country_code: string; city: string; visits: number }>;
  totalCountryVisits?: number;
  totalCityVisits?: number;
  rawRows: Array<Record<string, any>>;
}> {
  if (rangeStart > rangeEnd) {
    return { usedRpc: true, failed: false, truncated: false, countries: [], cities: [], rawRows: [] };
  }

  // Prefer ClickHouse rollup when configured for multi-year exact denominators & zero Postgres scan,
  // but skip if ClickHouse only holds a partial mirror of Postgres days in this range.
  try {
    const chMod = await import("@/lib/clickhouse");
    if (typeof chMod.getTrafficGeoRollupsFromClickHouse === "function") {
      const chSummary = await chMod.getTrafficGeoRollupsFromClickHouse(rangeStart, rangeEnd, 40, 30);
      const chCoverageOk =
        typeof chSummary?.coveredDays !== "number" ||
        expectedDbDays <= 0 ||
        chSummary.coveredDays >= expectedDbDays;
      if (
        chSummary &&
        chCoverageOk &&
        (chSummary.countries.length > 0 || chSummary.cities.length > 0)
      ) {
        return {
          usedRpc: true,
          usedClickHouse: true,
          failed: false,
          truncated: false,
          countries: chSummary.countries,
          cities: chSummary.cities,
          totalCountryVisits: chSummary.totalCountryVisits,
          totalCityVisits: chSummary.totalCityVisits,
          rawRows: [],
        };
      }
    }
  } catch {}

  if (typeof db?.rpc === "function") {
    const rpcRes = await Promise.resolve(
      db.rpc("get_traffic_geo_aggregated_atomic", {
        p_start_date: rangeStart,
        p_end_date: rangeEnd,
        p_limit_countries: 40,
        p_limit_cities: 30,
      })
    ).catch(() => ({ data: null, error: { code: "ERR" } }));
    const rpcData = (rpcRes as any)?.data;
    if (
      !(rpcRes as any)?.error &&
      rpcData &&
      typeof rpcData === "object" &&
      Array.isArray(rpcData.countries) &&
      Array.isArray(rpcData.cities)
    ) {
      return {
        usedRpc: true,
        failed: false,
        truncated: false,
        countries: rpcData.countries as Array<{ country_code: string; visits: number }>,
        cities: rpcData.cities as Array<{ country_code: string; city: string; visits: number }>,
        totalCountryVisits: parseFiniteNonNeg(rpcData.totalCountryVisits ?? rpcData.total_country_visits),
        totalCityVisits: parseFiniteNonNeg(rpcData.totalCityVisits ?? rpcData.total_city_visits),
        rawRows: [],
      };
    }
  }

  // Fallback when RPC is unavailable: separate country (city = '') and city (city <> '')
  // queries so high-volume cities cannot starve smaller countries.
  const [countryRes, cityRes] = await Promise.all([
    Promise.resolve(
      db
        .from("traffic_geo_daily")
        .select("day_date, country_code, city, visits")
        .gte("day_date", rangeStart)
        .lte("day_date", rangeEnd)
        .eq("city", "")
        .order("visits", { ascending: false })
        .limit(1000)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    Promise.resolve(
      db
        .from("traffic_geo_daily")
        .select("day_date, country_code, city, visits")
        .gte("day_date", rangeStart)
        .lte("day_date", rangeEnd)
        .neq("city", "")
        .order("visits", { ascending: false })
        .limit(1000)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
  ]);

  const cRows = Array.isArray((countryRes as any)?.data) ? (countryRes as any).data : [];
  const cityRows = Array.isArray((cityRes as any)?.data) ? (cityRes as any).data : [];
  const failed = Boolean((countryRes as any)?.error || (cityRes as any)?.error);
  const truncated = cRows.length >= 1000 || cityRows.length >= 1000;
  return {
    usedRpc: false,
    failed,
    truncated,
    countries: [],
    cities: [],
    rawRows: [...cRows, ...cityRows],
  };
}

async function computeAdminTrafficAnalytics(
  safeDays: 7 | 30 | 90,
  cacheKey: string,
  fresh = false
): Promise<AdminTrafficResponse> {
  const dayList = listUtcDays(safeDays);
  const startDate = dayList[0];
  const todayUtc = getUtcDayKey();
  const yesterdayUtc = dayList.length >= 2 ? dayList[dayList.length - 2] : todayUtc;
  const currentMonthStart = `${todayUtc.slice(0, 7)}-01`;
  const startMonth = `${startDate.slice(0, 7)}-01`;
  const startIsMonthStart = startDate.endsWith("-01");
  // Monthly rollup table stores whole calendar months. For a 90D window that begins
  // mid-month, only query FULL completed months from traffic_geo_monthly and read the
  // leading partial month days from traffic_geo_daily so the window is never inflated.
  const firstFullMonthStart = startIsMonthStart ? startMonth : nextUtcMonthStart(startMonth);
  const leadingPartialEnd = !startIsMonthStart ? lastDayOfUtcMonth(startMonth) : null;
  const useMonthlyGeo = safeDays === 90 && firstFullMonthStart < currentMonthStart;
  const db = supabaseReadOnly || supabaseAdmin;
  const redisUp = isRedisReady();
  let migrationPending = false;
  let degraded = false;
  let truncated = false;
  let authoritativeCountryDenom = 0;
  let authoritativeCityDenom = 0;

  // Read Postgres rollups for historical days + live Redis hot counters for today in parallel.
  const geoDailyStart = useMonthlyGeo ? currentMonthStart : startDate;
  const [dbDailyRes, langTotalsRes, todayHot] = await Promise.all([
    Promise.resolve(
      db
        .from("traffic_daily_totals")
        .select("day_date, page_views, unique_visitors_est, web_views, ios_views, android_views")
        .gte("day_date", startDate)
        .lte("day_date", todayUtc)
        .order("day_date", { ascending: true })
        .limit(120)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    Promise.resolve(
      db
        .from("language_request_totals")
        .select("language_code, request_count, updated_at")
        .order("request_count", { ascending: false })
        .limit(50)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    redisUp
      ? readDayHotFromRedis(todayUtc)
      : Promise.resolve({ daily: null, countries: {}, cities: {}, hadError: false, truncated: false }),
  ]);

  if (todayHot.hadError) {
    degraded = true;
  }
  if (todayHot.truncated) {
    truncated = true;
    degraded = true;
  }

  if ((dbDailyRes as any)?.error) {
    if ((dbDailyRes as any).error.code === "42P01") {
      migrationPending = true;
    } else {
      degraded = true;
    }
  }
  if ((langTotalsRes as any)?.error) {
    if ((langTotalsRes as any).error.code === "42P01") {
      migrationPending = true;
    } else {
      degraded = true;
    }
  }

  const dbDailyRows = ((dbDailyRes as any)?.data || []) as Array<Record<string, any>>;
  const dbCoveredDays = new Set<string>(
    dbDailyRows.map((r) => String(r.day_date || "").slice(0, 10)).filter(Boolean)
  );
  const todayHasHotGeo =
    redisUp &&
    (Object.keys(todayHot.countries).length > 0 || Object.keys(todayHot.cities).length > 0);
  // When todayUtc has live Redis geo data, sum prior days in SQL up to yesterdayUtc and
  // reconcile todayUtc separately using Math.max(DB_today, Redis_today) so live visits are
  // never silently skipped once the 5m DB flush has created today's row.
  const rpcEndDate = todayHasHotGeo && dayList.length >= 2 ? yesterdayUtc : todayUtc;
  const shouldFetchYesterdayHot =
    redisUp && yesterdayUtc !== todayUtc && !dbCoveredDays.has(yesterdayUtc);

  const fullMonthsEnd = useMonthlyGeo
    ? getUtcDayKey(Date.parse(`${currentMonthStart}T00:00:00.000Z`) - 86_400_000)
    : "";
  const chFullMonthsSummary = useMonthlyGeo && fullMonthsEnd >= firstFullMonthStart
    ? await import("@/lib/clickhouse")
        .then((chMod) =>
          typeof chMod.getTrafficGeoRollupsFromClickHouse === "function"
            ? chMod.getTrafficGeoRollupsFromClickHouse(firstFullMonthStart, fullMonthsEnd, 40, 30)
            : null
        )
        .catch(() => null)
    : null;
  const expectedFullMonthDbDays = useMonthlyGeo && fullMonthsEnd >= firstFullMonthStart
    ? countPositiveDbDaysInRange(dbDailyRows, firstFullMonthStart, fullMonthsEnd)
    : 0;
  const chFullMonthsCoverageOk =
    typeof chFullMonthsSummary?.coveredDays !== "number" ||
    expectedFullMonthDbDays <= 0 ||
    chFullMonthsSummary.coveredDays >= expectedFullMonthDbDays;
  const usedClickHouseFullMonths = Boolean(
    chFullMonthsSummary &&
      chFullMonthsCoverageOk &&
      (chFullMonthsSummary.countries.length > 0 || chFullMonthsSummary.cities.length > 0)
  );

  const todayHasNoPrimaryData =
    !dbCoveredDays.has(todayUtc) && !todayHot.daily && !todayHasHotGeo;
  const shouldCheckFallback =
    !redisUp ||
    isTrafficFallbackActiveInProcess() ||
    todayHasNoPrimaryData ||
    (fresh && !todayHasHotGeo) ||
    (redisUp && typeof (redisConnection as { get?: unknown })?.get === "function"
      ? (await redisConnection.get(FALLBACK_FLAG_REDIS_KEY).catch(() => null)) === "1"
      : false);

  const [
    dailyGeoRangeRes,
    leadingPartialGeoRes,
    monthlyCountryRes,
    monthlyCityRes,
    todayDbCountryRes,
    todayDbCityRes,
    yesterdayHot,
    fallbackSummaryRes,
  ] = await Promise.all([
    fetchDailyGeoRange(
      db,
      geoDailyStart,
      rpcEndDate,
      countPositiveDbDaysInRange(dbDailyRows, geoDailyStart, rpcEndDate)
    ),
    useMonthlyGeo && leadingPartialEnd && leadingPartialEnd >= startDate
      ? fetchDailyGeoRange(
          db,
          startDate,
          leadingPartialEnd,
          countPositiveDbDaysInRange(dbDailyRows, startDate, leadingPartialEnd)
        )
      : Promise.resolve(null),
    useMonthlyGeo && !usedClickHouseFullMonths
      ? Promise.resolve(
          db
            .from("traffic_geo_monthly")
            .select("month_start, country_code, city, visits")
            .gte("month_start", firstFullMonthStart)
            .lt("month_start", currentMonthStart)
            .eq("city", "")
            .order("visits", { ascending: false })
            .limit(1000)
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve(null),
    useMonthlyGeo && !usedClickHouseFullMonths
      ? Promise.resolve(
          db
            .from("traffic_geo_monthly")
            .select("month_start, country_code, city, visits")
            .gte("month_start", firstFullMonthStart)
            .lt("month_start", currentMonthStart)
            .neq("city", "")
            .order("visits", { ascending: false })
            .limit(1000)
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve(null),
    todayHasHotGeo
      ? Promise.resolve(
          db
            .from("traffic_geo_daily")
            .select("day_date, country_code, city, visits")
            .eq("day_date", todayUtc)
            .eq("city", "")
            .order("visits", { ascending: false })
            .limit(250)
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve(null),
    todayHasHotGeo
      ? Promise.resolve(
          db
            .from("traffic_geo_daily")
            .select("day_date, country_code, city, visits")
            .eq("day_date", todayUtc)
            .neq("city", "")
            .order("visits", { ascending: false })
            .limit(250)
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve(null),
    shouldFetchYesterdayHot
      ? readDayHotFromRedis(yesterdayUtc)
      : Promise.resolve(null),
    shouldCheckFallback && typeof db?.rpc === "function"
      ? Promise.resolve(
          db.rpc("get_traffic_fallback_summary_atomic", {
            p_start_date: startDate,
            p_end_date: todayUtc,
            p_limit_countries: 40,
            p_limit_cities: 30,
          })
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve(null),
  ]);

  const countryTotals = new Map<string, number>();
  const cityTotals = new Map<string, number>();
  const geoMaxByDayCountry = new Map<string, number>();
  const geoMaxByDayCity = new Map<string, number>();

  // Fold full completed months (ClickHouse exact denominators when available; Postgres fallback split by country/city)
  if (useMonthlyGeo) {
    if (usedClickHouseFullMonths && chFullMonthsSummary) {
      if (chFullMonthsSummary.totalCountryVisits > 0) {
        authoritativeCountryDenom += chFullMonthsSummary.totalCountryVisits;
      }
      if (chFullMonthsSummary.totalCityVisits > 0) {
        authoritativeCityDenom += chFullMonthsSummary.totalCityVisits;
      }
      for (const r of chFullMonthsSummary.countries) {
        const cc = String(r.country_code || "XX").toUpperCase();
        const visits = Math.max(0, Number(r.visits || 0));
        if (visits > 0) countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
      }
      for (const r of chFullMonthsSummary.cities) {
        const cc = String(r.country_code || "XX").toUpperCase();
        const city = String(r.city || "").trim();
        const visits = Math.max(0, Number(r.visits || 0));
        if (city && visits > 0) {
          const k = `${cc}|${city}`;
          cityTotals.set(k, (cityTotals.get(k) || 0) + visits);
        }
      }
    } else {
      if ((monthlyCountryRes as any)?.error || (monthlyCityRes as any)?.error) {
        degraded = true;
      }
      const monthlyCountryRows = Array.isArray((monthlyCountryRes as any)?.data)
        ? (monthlyCountryRes as any).data
        : [];
      const monthlyCityRows = Array.isArray((monthlyCityRes as any)?.data)
        ? (monthlyCityRes as any).data
        : [];
      if (monthlyCountryRows.length >= 1000 || monthlyCityRows.length >= 1000) {
        truncated = true;
        degraded = true;
      }
      const monthlyRows = [
        ...monthlyCountryRows,
        ...monthlyCityRows,
      ] as Array<Record<string, any>>;
      for (const r of monthlyRows) {
        const cc = String(r.country_code || "XX").toUpperCase();
        const city = String(r.city || "").trim();
        const visits = Math.max(0, Number(r.visits || 0));
        if (visits <= 0) continue;
        if (!city) {
          countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
        } else {
          const k = `${cc}|${city}`;
          cityTotals.set(k, (cityTotals.get(k) || 0) + visits);
        }
      }
    }
  }

  const foldGeoRange = (rangeRes: Awaited<ReturnType<typeof fetchDailyGeoRange>> | null) => {
    if (!rangeRes) return;
    if (!rangeRes.usedRpc || rangeRes.failed) {
      degraded = true;
    }
    if (rangeRes.truncated) {
      truncated = true;
      degraded = true;
    }
    if (rangeRes.usedRpc) {
      if (rangeRes.totalCountryVisits && rangeRes.totalCountryVisits > 0) {
        authoritativeCountryDenom += rangeRes.totalCountryVisits;
      }
      if (rangeRes.totalCityVisits && rangeRes.totalCityVisits > 0) {
        authoritativeCityDenom += rangeRes.totalCityVisits;
      }
      for (const r of rangeRes.countries) {
        const cc = String(r.country_code || "XX").toUpperCase();
        const visits = Math.max(0, Number(r.visits || 0));
        if (visits > 0) countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
      }
      for (const r of rangeRes.cities) {
        const cc = String(r.country_code || "XX").toUpperCase();
        const city = String(r.city || "").trim();
        const visits = Math.max(0, Number(r.visits || 0));
        if (city && visits > 0) {
          const k = `${cc}|${city}`;
          cityTotals.set(k, (cityTotals.get(k) || 0) + visits);
        }
      }
    } else {
      for (const r of rangeRes.rawRows) {
        const day = String(r.day_date || "").slice(0, 10);
        // todayUtc is reconciled separately via Math.max(DB_today, Redis_today) when todayHasHotGeo is true
        if (todayHasHotGeo && day === todayUtc) continue;
        const cc = String(r.country_code || "XX").toUpperCase();
        const city = String(r.city || "").trim();
        const visits = Math.max(0, Number(r.visits || 0));
        if (visits <= 0) continue;
        if (!city) {
          const k = `${day}|${cc}`;
          geoMaxByDayCountry.set(k, Math.max(geoMaxByDayCountry.get(k) || 0, visits));
        } else {
          const k = `${day}|${cc}|${city}`;
          geoMaxByDayCity.set(k, Math.max(geoMaxByDayCity.get(k) || 0, visits));
        }
      }
    }
  };

  foldGeoRange(leadingPartialGeoRes);
  foldGeoRange(dailyGeoRangeRes);

  const usedAggRpc = dailyGeoRangeRes.usedRpc;

  // Build daily series map
  const dailyMap = new Map<string, DailyTrafficPoint>();
  for (const d of dayList) {
    dailyMap.set(d, {
      day: d,
      pageViews: 0,
      uniqueVisitorsEst: 0,
      webViews: 0,
      iosViews: 0,
      androidViews: 0,
    });
  }

  for (const r of dbDailyRows) {
    const day = String(r.day_date || "").slice(0, 10);
    if (!dailyMap.has(day)) continue;
    dailyMap.set(day, {
      day,
      pageViews: Math.max(0, Number(r.page_views || 0)),
      uniqueVisitorsEst: Math.max(0, Number(r.unique_visitors_est || 0)),
      webViews: Math.max(0, Number(r.web_views || 0)),
      iosViews: Math.max(0, Number(r.ios_views || 0)),
      androidViews: Math.max(0, Number(r.android_views || 0)),
    });
  }

  // Reconcile today's live Redis daily counters using Math.max
  if (redisUp && todayHot.daily && dailyMap.has(todayUtc)) {
    const existing = dailyMap.get(todayUtc)!;
    dailyMap.set(todayUtc, {
      day: todayUtc,
      pageViews: Math.max(existing.pageViews, todayHot.daily.pageViews),
      uniqueVisitorsEst: Math.max(existing.uniqueVisitorsEst, todayHot.daily.uniqueVisitorsEst),
      webViews: Math.max(existing.webViews, todayHot.daily.webViews),
      iosViews: Math.max(existing.iosViews, todayHot.daily.iosViews),
      androidViews: Math.max(existing.androidViews, todayHot.daily.androidViews),
    });
  }

  // Reconcile today's live Redis geo counters separately against DB_today via Math.max(DB_today, Redis_today)
  if (todayHasHotGeo) {
    if ((todayDbCountryRes as any)?.error || (todayDbCityRes as any)?.error) {
      degraded = true;
    }
    const todayCountryMap = new Map<string, number>();
    const todayCityMap = new Map<string, number>();

    const dbTodayCountries = Array.isArray((todayDbCountryRes as any)?.data)
      ? ((todayDbCountryRes as any).data as Array<Record<string, any>>)
      : [];
    const dbTodayCities = Array.isArray((todayDbCityRes as any)?.data)
      ? ((todayDbCityRes as any).data as Array<Record<string, any>>)
      : [];
    if (dbTodayCountries.length >= 250 || dbTodayCities.length >= 250) {
      truncated = true;
      degraded = true;
    }

    for (const r of dbTodayCountries) {
      const cc = String(r.country_code || "XX").toUpperCase();
      const visits = Math.max(0, Number(r.visits || 0));
      if (visits > 0) todayCountryMap.set(cc, Math.max(todayCountryMap.get(cc) || 0, visits));
    }
    for (const [ccRaw, visits] of Object.entries(todayHot.countries)) {
      const cc = ccRaw.trim().toUpperCase();
      const n = parseFiniteNonNeg(visits);
      if (cc && n > 0) todayCountryMap.set(cc, Math.max(todayCountryMap.get(cc) || 0, n));
    }
    for (const r of dbTodayCities) {
      const cc = String(r.country_code || "XX").toUpperCase();
      const city = String(r.city || "").trim();
      const visits = Math.max(0, Number(r.visits || 0));
      if (city && visits > 0) {
        const k = `${cc}|${city}`;
        todayCityMap.set(k, Math.max(todayCityMap.get(k) || 0, visits));
      }
    }
    for (const [pair, visits] of Object.entries(todayHot.cities)) {
      const sep = pair.indexOf("|");
      const cc = (sep > 0 ? pair.slice(0, sep) : "XX").trim().toUpperCase();
      const city = (sep > 0 ? pair.slice(sep + 1) : pair).trim();
      const n = parseFiniteNonNeg(visits);
      if (city && n > 0) {
        const k = `${cc}|${city}`;
        todayCityMap.set(k, Math.max(todayCityMap.get(k) || 0, n));
      }
    }

    let todayCountrySum = 0;
    let todayCitySum = 0;
    for (const [cc, visits] of todayCountryMap.entries()) {
      countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
      todayCountrySum += visits;
    }
    for (const [pairKey, visits] of todayCityMap.entries()) {
      cityTotals.set(pairKey, (cityTotals.get(pairKey) || 0) + visits);
      todayCitySum += visits;
    }
    if (authoritativeCountryDenom > 0 && todayCountrySum > 0) {
      authoritativeCountryDenom += todayCountrySum;
    }
    if (authoritativeCityDenom > 0 && todayCitySum > 0) {
      authoritativeCityDenom += todayCitySum;
    }
  }

  // Overlay yesterday's Redis hot counters when DB does not cover yesterday
  if (yesterdayHot) {
    if (yesterdayHot.hadError) {
      degraded = true;
    }
    if (yesterdayHot.truncated) {
      truncated = true;
      degraded = true;
    }
    if (yesterdayHot.daily && dailyMap.has(yesterdayUtc)) {
      const existing = dailyMap.get(yesterdayUtc)!;
      dailyMap.set(yesterdayUtc, {
        day: yesterdayUtc,
        pageViews: Math.max(existing.pageViews, yesterdayHot.daily.pageViews),
        uniqueVisitorsEst: Math.max(existing.uniqueVisitorsEst, yesterdayHot.daily.uniqueVisitorsEst),
        webViews: Math.max(existing.webViews, yesterdayHot.daily.webViews),
        iosViews: Math.max(existing.iosViews, yesterdayHot.daily.iosViews),
        androidViews: Math.max(existing.androidViews, yesterdayHot.daily.androidViews),
      });
    }
    let yesterdayCountryAdded = 0;
    let yesterdayCityAdded = 0;
    for (const [ccRaw, visits] of Object.entries(yesterdayHot.countries)) {
      const cc = ccRaw.trim().toUpperCase();
      const n = parseFiniteNonNeg(visits);
      if (!cc || n <= 0) continue;
      if (usedAggRpc) {
        countryTotals.set(cc, (countryTotals.get(cc) || 0) + n);
        yesterdayCountryAdded += n;
      } else {
        const k = `${yesterdayUtc}|${cc}`;
        geoMaxByDayCountry.set(k, Math.max(geoMaxByDayCountry.get(k) || 0, n));
      }
    }
    for (const [pair, visits] of Object.entries(yesterdayHot.cities)) {
      const sep = pair.indexOf("|");
      const cc = (sep > 0 ? pair.slice(0, sep) : "XX").trim().toUpperCase();
      const city = (sep > 0 ? pair.slice(sep + 1) : pair).trim();
      const n = parseFiniteNonNeg(visits);
      if (!city || n <= 0) continue;
      if (usedAggRpc) {
        const pairKey = `${cc}|${city}`;
        cityTotals.set(pairKey, (cityTotals.get(pairKey) || 0) + n);
        yesterdayCityAdded += n;
      } else {
        const k = `${yesterdayUtc}|${cc}|${city}`;
        geoMaxByDayCity.set(k, Math.max(geoMaxByDayCity.get(k) || 0, n));
      }
    }
    if (authoritativeCountryDenom > 0 && yesterdayCountryAdded > 0) {
      authoritativeCountryDenom += yesterdayCountryAdded;
    }
    if (authoritativeCityDenom > 0 && yesterdayCityAdded > 0) {
      authoritativeCityDenom += yesterdayCityAdded;
    }
  }

  for (const [k, visits] of geoMaxByDayCountry.entries()) {
    const cc = k.split("|")[1] || "XX";
    countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
  }
  for (const [k, visits] of geoMaxByDayCity.entries()) {
    const parts = k.split("|");
    const pairKey = `${parts[1] || "XX"}|${parts.slice(2).join("|")}`;
    cityTotals.set(pairKey, (cityTotals.get(pairKey) || 0) + visits);
  }

  // Fold sharded additive Postgres fallback counters (written only when Upstash REST
  // is unavailable, quota-exhausted, or unconfigured). Strictly scoped to our RPC marker
  // so legacy mocked tests and un-migrated environments are untouched.
  let fallbackActive = false;
  let fallbackPageViews = 0;
  const fbErr = (fallbackSummaryRes as { error?: unknown } | null)?.error;
  if (fallbackSummaryRes && fbErr && !isMissingFallbackRpcError(fbErr)) {
    degraded = true;
  }
  const fbRaw = (fallbackSummaryRes as { data?: Record<string, unknown> | null; error?: unknown } | null)?.data;
  if (
    fallbackSummaryRes &&
    !fbErr &&
    fbRaw &&
    typeof fbRaw === "object" &&
    fbRaw.source === "traffic_fallback_shards" &&
    Array.isArray(fbRaw.daily) &&
    Array.isArray(fbRaw.countries) &&
    Array.isArray(fbRaw.cities)
  ) {
    if (redisUp) {
      await syncFallbackFlagFromSummary(fbRaw, safeDays >= 90);
    }
    const mainCountrySum = Array.from(countryTotals.values()).reduce((a, b) => a + b, 0);
    const mainCitySum = Array.from(cityTotals.values()).reduce((a, b) => a + b, 0);
    for (const r of fbRaw.daily as Array<Record<string, unknown>>) {
      const day = String(r?.day_date || "").slice(0, 10);
      if (!dailyMap.has(day)) continue;
      const pv = parseFiniteNonNeg(r?.page_views);
      const wv = parseFiniteNonNeg(r?.web_views);
      const iv = parseFiniteNonNeg(r?.ios_views);
      const av = parseFiniteNonNeg(r?.android_views);
      if (pv <= 0 && wv <= 0 && iv <= 0 && av <= 0) continue;
      const cur = dailyMap.get(day)!;
      dailyMap.set(day, {
        day,
        pageViews: cur.pageViews + pv,
        uniqueVisitorsEst: cur.uniqueVisitorsEst,
        webViews: cur.webViews + wv,
        iosViews: cur.iosViews + iv,
        androidViews: cur.androidViews + av,
      });
      fallbackPageViews += pv;
    }
    const fbCountryDenom = parseFiniteNonNeg(fbRaw.totalCountryVisits);
    const fbCityDenom = parseFiniteNonNeg(fbRaw.totalCityVisits);
    if (fbCountryDenom > 0) {
      const countryBase = authoritativeCountryDenom > 0 ? authoritativeCountryDenom : mainCountrySum;
      authoritativeCountryDenom = countryBase + fbCountryDenom;
    }
    if (fbCityDenom > 0) {
      const cityBase = authoritativeCityDenom > 0 ? authoritativeCityDenom : mainCitySum;
      authoritativeCityDenom = cityBase + fbCityDenom;
    }
    for (const r of fbRaw.countries as Array<Record<string, unknown>>) {
      const cc = String(r?.country_code || "XX").trim().toUpperCase();
      const visits = parseFiniteNonNeg(r?.visits);
      if (cc && visits > 0) {
        countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
      }
    }
    for (const r of fbRaw.cities as Array<Record<string, unknown>>) {
      const cc = String(r?.country_code || "XX").trim().toUpperCase();
      const city = String(r?.city || "").trim();
      const visits = parseFiniteNonNeg(r?.visits);
      if (city && visits > 0) {
        const pairKey = `${cc}|${city}`;
        cityTotals.set(pairKey, (cityTotals.get(pairKey) || 0) + visits);
      }
    }
    if (fallbackPageViews > 0 || fbCountryDenom > 0 || fbCityDenom > 0) {
      fallbackActive = true;
    }
  }

  const dailySeries = Array.from(dailyMap.values());
  let pageViews = 0;
  let uniqueVisitorsEst = 0;
  let webViews = 0;
  let iosViews = 0;
  let androidViews = 0;
  let activeDays = 0;
  for (const d of dailySeries) {
    pageViews += d.pageViews;
    uniqueVisitorsEst += d.uniqueVisitorsEst;
    webViews += d.webViews;
    iosViews += d.iosViews;
    androidViews += d.androidViews;
    if (d.pageViews > 0 || d.uniqueVisitorsEst > 0) activeDays += 1;
  }

  const rawCountrySum = Array.from(countryTotals.values()).reduce((a, b) => a + b, 0);
  // Use authoritative global total (ClickHouse / RPC total / daily pageViews when truncated)
  // so sharePct is never inflated against a truncated slice sum.
  const totalCountryVisits = truncated
    ? Math.max(rawCountrySum, authoritativeCountryDenom, pageViews)
    : Math.max(rawCountrySum, authoritativeCountryDenom);
  const countries: GeoTrafficEntry[] = Array.from(countryTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([countryCode, visits]) => ({
      countryCode,
      visits,
      sharePct: totalCountryVisits > 0 ? Math.round((visits / totalCountryVisits) * 1000) / 10 : 0,
    }));

  const rawCitySum = Array.from(cityTotals.values()).reduce((a, b) => a + b, 0);
  const totalCityVisits = truncated
    ? Math.max(rawCitySum, authoritativeCityDenom, totalCountryVisits, pageViews)
    : Math.max(rawCitySum, authoritativeCityDenom);
  const cities: GeoTrafficEntry[] = Array.from(cityTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([pair, visits]) => {
      const sep = pair.indexOf("|");
      return {
        countryCode: sep > 0 ? pair.slice(0, sep) : "XX",
        city: sep > 0 ? pair.slice(sep + 1) : pair,
        visits,
        sharePct: totalCityVisits > 0 ? Math.round((visits / totalCityVisits) * 1000) / 10 : 0,
      };
    });

  const languageRequests: LanguageRequestAggregate[] = (
    ((langTotalsRes as any)?.data || []) as Array<Record<string, any>>
  ).map((r) => ({
    languageCode: String(r.language_code || ""),
    requestCount: Math.max(0, Number(r.request_count || 0)),
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  }));

  const totalLanguageRequests = languageRequests.reduce((a, r) => a + r.requestCount, 0);

  const telemetryConfigured = Boolean(
    (process.env.UPSTASH_REDIS_REST_URL || "").trim() &&
      (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim()
  );
  const fallbackCooldownActive = telemetryConfigured && isUpstashQuotaCircuitOpenInProcess();

  const payload: AdminTrafficResponse = {
    success: true,
    generatedAt: new Date().toISOString(),
    days: safeDays,
    storageMode: redisUp ? "redis+db" : "db_only",
    telemetryConfigured,
    migrationPending,
    ...(fallbackActive ? { fallbackActive: true, fallbackPageViews } : {}),
    ...(fallbackCooldownActive ? { fallbackCooldownActive: true } : {}),
    ...(degraded ? { degraded: true } : {}),
    ...(truncated ? { truncated: true } : {}),
    totals: {
      pageViews,
      uniqueVisitorsEst,
      webViews,
      iosViews,
      androidViews,
      activeDays,
      topCountry: countries[0]?.countryCode || null,
      totalLanguageRequests,
    },
    dailySeries,
    countries,
    cities,
    languageRequests,
  };

  if (redisUp && !degraded) {
    redisConnection
      .set(cacheKey, JSON.stringify(payload), "EX", ADMIN_TRAFFIC_CACHE_TTL_SEC)
      .catch(() => {});
  }

  return payload;
}
