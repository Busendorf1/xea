// Node-side traffic rollup flusher & cached admin reader.
// Combines Redis hot counters (zero DB round trips on reads) with bounded Postgres rollups.
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getUtcDayKey } from "./trafficTelemetry";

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
const MAX_CITIES_FLUSH_PER_DAY = 200;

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

async function readDayHotFromRedis(day: string): Promise<{
  daily: DailyTrafficPoint | null;
  countries: Record<string, number>;
  cities: Record<string, number>;
}> {
  if (!isRedisReady()) {
    return { daily: null, countries: {}, cities: {} };
  }
  try {
    const pipe = typeof (redisConnection as any).pipeline === "function"
      ? (redisConnection as any).pipeline()
      : null;
    let dailyHash: Record<string, string> | null = null;
    let countryHash: Record<string, string> | null = null;
    let cityHash: Record<string, string> | null = null;
    let uvCount = 0;

    if (pipe) {
      pipe.hgetall(`traffic:daily:${day}`);
      pipe.hgetall(`traffic:geo:country:${day}`);
      pipe.hgetall(`traffic:geo:city:${day}`);
      pipe.pfcount(`traffic:uv:${day}`);
      const results = await pipe.exec().catch(() => null);
      if (Array.isArray(results)) {
        dailyHash = (results[0]?.[1] as Record<string, string>) || null;
        countryHash = (results[1]?.[1] as Record<string, string>) || null;
        cityHash = (results[2]?.[1] as Record<string, string>) || null;
        uvCount = Math.max(0, Number(results[3]?.[1] || 0));
      }
    } else {
      dailyHash = await (redisConnection as any).hgetall?.(`traffic:daily:${day}`).catch(() => null);
      countryHash = await (redisConnection as any).hgetall?.(`traffic:geo:country:${day}`).catch(() => null);
      cityHash = await (redisConnection as any).hgetall?.(`traffic:geo:city:${day}`).catch(() => null);
      uvCount = Math.max(0, Number(await (redisConnection as any).pfcount?.(`traffic:uv:${day}`).catch(() => 0)));
    }

    const pv = Math.max(0, Number(dailyHash?.pv || 0));
    const web = Math.max(0, Number(dailyHash?.web || 0));
    const ios = Math.max(0, Number(dailyHash?.ios || 0));
    const android = Math.max(0, Number(dailyHash?.android || 0));

    const countries: Record<string, number> = {};
    if (countryHash) {
      for (const [k, v] of Object.entries(countryHash)) {
        const n = Math.max(0, Number(v || 0));
        if (n > 0) countries[k] = n;
      }
    }
    const cities: Record<string, number> = {};
    if (cityHash) {
      for (const [k, v] of Object.entries(cityHash)) {
        const n = Math.max(0, Number(v || 0));
        if (n > 0) cities[k] = n;
      }
    }

    return {
      daily:
        pv > 0 || uvCount > 0
          ? { day, pageViews: pv, uniqueVisitorsEst: uvCount, webViews: web, iosViews: ios, androidViews: android }
          : null,
      countries,
      cities,
    };
  } catch {
    return { daily: null, countries: {}, cities: {} };
  }
}

export async function flushTrafficRollupsToDB(daysToFlush = 3): Promise<{
  flushedDays: number;
  flushedGeoRows: number;
}> {
  if (!isRedisReady()) {
    return { flushedDays: 0, flushedGeoRows: 0 };
  }

  const days = listUtcDays(daysToFlush);
  const dailyRows: Array<Record<string, unknown>> = [];
  const geoRows: Array<{ day_date: string; country_code: string; city: string; visits: number }> = [];

  for (const day of days) {
    const hot = await readDayHotFromRedis(day);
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

  if (dailyRows.length === 0 && geoRows.length === 0) {
    return { flushedDays: 0, flushedGeoRows: 0 };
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

  const dayList = listUtcDays(safeDays);
  const startDate = dayList[0];
  const currentMonthStart = `${getUtcDayKey().slice(0, 7)}-01`;
  const startMonth = `${startDate.slice(0, 7)}-01`;
  const useMonthlyGeo = safeDays === 90 && startMonth < currentMonthStart;
  const db = supabaseReadOnly || supabaseAdmin;
  const redisUp = isRedisReady();
  let migrationPending = false;

  const [dbDailyRes, dbGeoMonthlyRes, dbGeoRes, langTotalsRes, hotPerDay] = await Promise.all([
    Promise.resolve(
      db
        .from("traffic_daily_totals")
        .select("day_date, page_views, unique_visitors_est, web_views, ios_views, android_views")
        .gte("day_date", startDate)
        .order("day_date", { ascending: true })
        .limit(120)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    useMonthlyGeo
      ? Promise.resolve(
          db
            .from("traffic_geo_monthly")
            .select("month_start, country_code, city, visits")
            .gte("month_start", startMonth)
            .lt("month_start", currentMonthStart)
            .order("visits", { ascending: false })
            .limit(1200)
        ).catch(() => ({ data: null, error: { code: "ERR" } }))
      : Promise.resolve({ data: null, error: null }),
    Promise.resolve(
      db
        .from("traffic_geo_daily")
        .select("day_date, country_code, city, visits")
        .gte("day_date", useMonthlyGeo ? currentMonthStart : startDate)
        .order("visits", { ascending: false })
        .limit(useMonthlyGeo ? 800 : 1500)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    Promise.resolve(
      db
        .from("language_request_totals")
        .select("language_code, request_count, updated_at")
        .order("request_count", { ascending: false })
        .limit(50)
    ).catch(() => ({ data: null, error: { code: "ERR" } })),
    // Only pull recent days from Redis (hot layer retains 40 days)
    redisUp
      ? Promise.all(dayList.slice(-40).map((d) => readDayHotFromRedis(d)))
      : Promise.resolve([]),
  ]);

  let monthlyGeoRows: Array<Record<string, any>> = [];
  let dailyGeoRows: Array<Record<string, any>> = ((dbGeoRes as any)?.data || []) as Array<
    Record<string, any>
  >;

  if (useMonthlyGeo) {
    if (!(dbGeoMonthlyRes as any)?.error && Array.isArray((dbGeoMonthlyRes as any)?.data)) {
      monthlyGeoRows = (dbGeoMonthlyRes as any).data as Array<Record<string, any>>;
    } else {
      // Fallback to bounded daily rows when traffic_geo_monthly migration is pending
      const fbRes = await Promise.resolve(
        db
          .from("traffic_geo_daily")
          .select("day_date, country_code, city, visits")
          .gte("day_date", startDate)
          .order("visits", { ascending: false })
          .limit(1500)
      ).catch(() => ({ data: null, error: { code: "ERR" } }));
      if (Array.isArray((fbRes as any)?.data)) {
        dailyGeoRows = (fbRes as any).data as Array<Record<string, any>>;
      }
    }
  }

  if (
    (dbDailyRes as any)?.error?.code === "42P01" ||
    (langTotalsRes as any)?.error?.code === "42P01"
  ) {
    migrationPending = true;
  }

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

  for (const r of ((dbDailyRes as any)?.data || []) as Array<Record<string, any>>) {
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

  // Track max visits per (day, country, city) so Redis + DB overlap never double-counts
  const geoMaxByDayCountry = new Map<string, number>();
  const geoMaxByDayCity = new Map<string, number>();
  const coveredPriorMonthCountry = new Map<string, number>();
  const coveredPriorMonthCity = new Map<string, number>();

  for (const r of monthlyGeoRows) {
    const cc = String(r.country_code || "XX").toUpperCase();
    const city = String(r.city || "").trim();
    const visits = Math.max(0, Number(r.visits || 0));
    if (visits <= 0) continue;
    if (!city) {
      coveredPriorMonthCountry.set(cc, (coveredPriorMonthCountry.get(cc) || 0) + visits);
    } else {
      const k = `${cc}|${city}`;
      coveredPriorMonthCity.set(k, (coveredPriorMonthCity.get(k) || 0) + visits);
    }
  }

  for (const r of dailyGeoRows) {
    const day = String(r.day_date || "").slice(0, 10);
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

  const hotDaysSlice = dayList.slice(-40);
  hotPerDay.forEach((hot, idx) => {
    const day = hotDaysSlice[idx];
    if (hot.daily) {
      const existing = dailyMap.get(day)!;
      dailyMap.set(day, {
        day,
        pageViews: Math.max(existing.pageViews, hot.daily.pageViews),
        uniqueVisitorsEst: Math.max(existing.uniqueVisitorsEst, hot.daily.uniqueVisitorsEst),
        webViews: Math.max(existing.webViews, hot.daily.webViews),
        iosViews: Math.max(existing.iosViews, hot.daily.iosViews),
        androidViews: Math.max(existing.androidViews, hot.daily.androidViews),
      });
    }
    // Skip prior-month hot overlay when prior months already come from traffic_geo_monthly
    if (monthlyGeoRows.length > 0 && day < currentMonthStart) {
      return;
    }
    for (const [cc, visits] of Object.entries(hot.countries)) {
      const k = `${day}|${cc.toUpperCase()}`;
      geoMaxByDayCountry.set(k, Math.max(geoMaxByDayCountry.get(k) || 0, visits));
    }
    for (const [pair, visits] of Object.entries(hot.cities)) {
      const sep = pair.indexOf("|");
      const cc = (sep > 0 ? pair.slice(0, sep) : "XX").toUpperCase();
      const city = sep > 0 ? pair.slice(sep + 1) : pair;
      if (!city) continue;
      const k = `${day}|${cc}|${city}`;
      geoMaxByDayCity.set(k, Math.max(geoMaxByDayCity.get(k) || 0, visits));
    }
  });

  const countryTotals = new Map<string, number>(coveredPriorMonthCountry);
  for (const [k, visits] of geoMaxByDayCountry.entries()) {
    const cc = k.split("|")[1] || "XX";
    countryTotals.set(cc, (countryTotals.get(cc) || 0) + visits);
  }

  const cityTotals = new Map<string, number>(coveredPriorMonthCity);
  for (const [k, visits] of geoMaxByDayCity.entries()) {
    const parts = k.split("|");
    const pairKey = `${parts[1] || "XX"}|${parts.slice(2).join("|")}`;
    cityTotals.set(pairKey, (cityTotals.get(pairKey) || 0) + visits);
  }

  const totalCountryVisits = Array.from(countryTotals.values()).reduce((a, b) => a + b, 0);
  const countries: GeoTrafficEntry[] = Array.from(countryTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([countryCode, visits]) => ({
      countryCode,
      visits,
      sharePct: totalCountryVisits > 0 ? Math.round((visits / totalCountryVisits) * 1000) / 10 : 0,
    }));

  const totalCityVisits = Array.from(cityTotals.values()).reduce((a, b) => a + b, 0);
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

  const payload: AdminTrafficResponse = {
    success: true,
    generatedAt: new Date().toISOString(),
    days: safeDays,
    storageMode: redisUp ? "redis+db" : "db_only",
    telemetryConfigured,
    migrationPending,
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

  if (redisUp) {
    redisConnection
      .set(cacheKey, JSON.stringify(payload), "EX", ADMIN_TRAFFIC_CACHE_TTL_SEC)
      .catch(() => {});
  }

  return payload;
}
