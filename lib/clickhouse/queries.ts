import type { ClickHouseClient } from "@clickhouse/client";
import { mapDeliveryCountRows } from "./normalizers";
import {
  type ClickHouseAdDailySeriesRow,
  type ClickHousePlatformDailyPoint,
  type ClickHouseTrafficGeoSummary,
  getClickHouseDatabase,
  isClickHouseHllStatsEnabled,
  isMissingRollupTableError,
  isUnknownTableError,
  ROLLUP_MISSING_COOLDOWN_MS,
} from "./typesAndConfig";

export interface ClickHouseQueryDeps {
  getClickHouseClient: () => ClickHouseClient | null;
  resetClickHouseTransientBackoff: () => void;
  handleClickHouseOfflineError: (context: string, err: any) => void;
  rollupViewInteractionTypesSql: string;
}

let adDailyStatsHllCooldownUntil = 0;
let lastHllRollupMissingWarnTime = 0;
let adDailyStatsDedupCooldownUntil = 0;
let lastDedupRollupMissingWarnTime = 0;
let adDailyStatsRollupCooldownUntil = 0;
let lastRollupMissingWarnTime = 0;

export function resetClickHouseHllCooldownForTest(): void {
  adDailyStatsHllCooldownUntil = 0;
  lastHllRollupMissingWarnTime = 0;
}

function isFinalFallbackAllowed(): boolean {
  return String(process.env.CLICKHOUSE_ALLOW_FINAL_FALLBACK || "true").trim().toLowerCase() !== "false";
}

async function queryCampaignDeliveryCountsFallbackFinal(
  client: ClickHouseClient,
  db: string,
  deps: ClickHouseQueryDeps,
  cleanAdIds?: string[]
): Promise<Record<string, number>> {
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const whereClause = hasFilter
    ? `WHERE ad_id IN ({adIds:Array(String)}) AND ${deps.rollupViewInteractionTypesSql}`
    : `WHERE ${deps.rollupViewInteractionTypesSql}`;

  const resultSet = await client.query({
    query: `
      SELECT ad_id, sum(count_delta) AS total_delivered
      FROM ${db}.ad_impressions_v2 FINAL
      ${whereClause}
      GROUP BY ad_id
    `,
    query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
    format: "JSONEachRow",
  });

  const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
  deps.resetClickHouseTransientBackoff();
  return mapDeliveryCountRows(rows);
}

async function queryCampaignDeliveryCountsFromLegacyRollup(
  client: ClickHouseClient,
  db: string,
  deps: ClickHouseQueryDeps,
  cleanAdIds?: string[]
): Promise<Record<string, number>> {
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";
  const resultSet = await client.query({
    query: `
      SELECT ad_id, sum(views + mutual_views) AS total_delivered
      FROM ${db}.ad_daily_stats
      ${whereClause}
      GROUP BY ad_id
    `,
    query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
    format: "JSONEachRow",
  });

  const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
  deps.resetClickHouseTransientBackoff();
  return mapDeliveryCountRows(rows);
}

/**
 * Fast analytical query to retrieve campaign delivery counts from ClickHouse.
 */
export async function queryCampaignDeliveryCounts(
  deps: ClickHouseQueryDeps,
  adIds?: string[]
): Promise<Record<string, number>> {
  let cleanAdIds: string[] | undefined;
  if (Array.isArray(adIds)) {
    cleanAdIds = Array.from(
      new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean))
    );
    if (cleanAdIds.length === 0) return {};
  }

  const client = deps.getClickHouseClient();
  if (!client) return {};

  const db = getClickHouseDatabase();
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const allowFinalFallback = isFinalFallbackAllowed();

  if (isClickHouseHllStatsEnabled() && Date.now() >= adDailyStatsHllCooldownUntil) {
    const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";
    try {
      const resultSet = await client.query({
        query: `
          SELECT ad_id, toUInt64(uniqMerge(views_hll) + uniqMerge(mutual_views_hll)) AS total_delivered
          FROM ${db}.ad_daily_stats_hll
          ${whereClause}
          GROUP BY ad_id
        `,
        query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
        format: "JSONEachRow",
      });

      const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return mapDeliveryCountRows(rows);
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("delivery counts hll rollup query", err);
        return {};
      }
      adDailyStatsHllCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      const now = Date.now();
      if (now - lastHllRollupMissingWarnTime > 60_000) {
        lastHllRollupMissingWarnTime = now;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "clickhouse_hll_rollup_table_missing",
            table: `${db}.ad_daily_stats_hll`,
            fallback_table: `${db}.ad_daily_stats_dedup`,
            action: "Apply Section A of scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql before enabling CLICKHOUSE_USE_HLL_STATS=true.",
            ts: new Date().toISOString(),
          })
        );
      }
    }
  }

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";
    try {
      const resultSet = await client.query({
        query: `
          SELECT ad_id, uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state) AS total_delivered
          FROM ${db}.ad_daily_stats_dedup
          ${whereClause}
          GROUP BY ad_id
        `,
        query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
        format: "JSONEachRow",
      });

      const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return mapDeliveryCountRows(rows);
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("delivery counts dedup rollup query", err);
        return {};
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      const now = Date.now();
      if (now - lastDedupRollupMissingWarnTime > 60_000) {
        lastDedupRollupMissingWarnTime = now;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "clickhouse_dedup_rollup_table_missing",
            table: `${db}.ad_daily_stats_dedup`,
            fallback_table: `${db}.ad_daily_stats`,
            action: "Apply scripts/clickhouse/005_dedup_ad_daily_stats_views.sql (and historical backfill) for deduplicated view reads.",
            ts: new Date().toISOString(),
          })
        );
      }
    }
  }

  if (Date.now() < adDailyStatsRollupCooldownUntil) {
    if (!allowFinalFallback) return {};
    try {
      return await queryCampaignDeliveryCountsFallbackFinal(client, db, deps, cleanAdIds);
    } catch (err: any) {
      deps.handleClickHouseOfflineError("delivery counts FINAL fallback query", err);
      return {};
    }
  }

  try {
    return await queryCampaignDeliveryCountsFromLegacyRollup(client, db, deps, cleanAdIds);
  } catch (err: any) {
    if (isMissingRollupTableError(err)) {
      adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      const now = Date.now();
      if (now - lastRollupMissingWarnTime > 60_000) {
        lastRollupMissingWarnTime = now;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "clickhouse_rollup_table_missing",
            table: `${db}.ad_daily_stats`,
            final_fallback_enabled: allowFinalFallback,
            action: "Apply scripts/clickhouse/004_ad_daily_stats_mv.sql (and historical backfill) to eliminate FINAL reads.",
            ts: new Date().toISOString(),
          })
        );
      }
      if (!allowFinalFallback) return {};
      try {
        return await queryCampaignDeliveryCountsFallbackFinal(client, db, deps, cleanAdIds);
      } catch (fallbackErr: any) {
        deps.handleClickHouseOfflineError("delivery counts FINAL fallback query", fallbackErr);
        return {};
      }
    }
    deps.handleClickHouseOfflineError("delivery counts rollup query", err);
    return {};
  }
}

/**
 * Reads per-ad daily view counts from ClickHouse `ad_daily_stats_dedup` (or `ad_daily_stats`
 * when dedup table is absent). Returns `null` when ClickHouse is unconfigured or unavailable.
 */
export async function queryAdDailyStatsSeriesFromClickHouse(
  deps: ClickHouseQueryDeps,
  adIds: string[],
  windowStartDate: string
): Promise<ClickHouseAdDailySeriesRow[] | null> {
  const cleanAdIds = Array.from(
    new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean))
  ).slice(0, 500);
  if (cleanAdIds.length === 0) return [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(windowStartDate)) return null;

  const client = deps.getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();

  if (isClickHouseHllStatsEnabled() && Date.now() >= adDailyStatsHllCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            ad_id,
            toString(event_date) AS event_date,
            toUInt64(uniqMerge(views_hll)) AS views,
            toUInt64(uniqMerge(mutual_views_hll)) AS mutual_views,
            toUInt64(uniqMerge(earns_hll)) AS earns
          FROM ${db}.ad_daily_stats_hll
          WHERE ad_id IN ({adIds:Array(String)})
            AND event_date >= toDate({windowStart:String})
          GROUP BY ad_id, event_date
          ORDER BY event_date ASC
        `,
        query_params: { adIds: cleanAdIds, windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        ad_id: String(r.ad_id || ""),
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("ad daily series hll query", err);
        return null;
      }
      adDailyStatsHllCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            ad_id,
            toString(event_date) AS event_date,
            toUInt64(uniqExactMerge(views_state)) AS views,
            toUInt64(uniqExactMerge(mutual_views_state)) AS mutual_views,
            toUInt64(uniqExactMerge(earns_state)) AS earns
          FROM ${db}.ad_daily_stats_dedup
          WHERE ad_id IN ({adIds:Array(String)})
            AND event_date >= toDate({windowStart:String})
          GROUP BY ad_id, event_date
          ORDER BY event_date ASC
        `,
        query_params: { adIds: cleanAdIds, windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        ad_id: String(r.ad_id || ""),
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("ad daily series dedup query", err);
        return null;
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsRollupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            ad_id,
            toString(event_date) AS event_date,
            toUInt64(sum(views)) AS views,
            toUInt64(sum(mutual_views)) AS mutual_views,
            toUInt64(0) AS earns
          FROM ${db}.ad_daily_stats
          WHERE ad_id IN ({adIds:Array(String)})
            AND event_date >= toDate({windowStart:String})
          GROUP BY ad_id, event_date
          ORDER BY event_date ASC
        `,
        query_params: { adIds: cleanAdIds, windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        ad_id: String(r.ad_id || ""),
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: 0,
      }));
    } catch (err: any) {
      if (isMissingRollupTableError(err)) {
        adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      } else {
        deps.handleClickHouseOfflineError("ad daily series rollup query", err);
      }
    }
  }

  return null;
}

/**
 * Reads platform-wide daily view totals from ClickHouse rollup tables without `FINAL`.
 */
export async function queryPlatformDailyImpressionSeriesFromClickHouse(
  deps: ClickHouseQueryDeps,
  windowStartDate: string
): Promise<ClickHousePlatformDailyPoint[] | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(windowStartDate)) return null;
  const client = deps.getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();

  if (isClickHouseHllStatsEnabled() && Date.now() >= adDailyStatsHllCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            toString(event_date) AS event_date,
            toUInt64(sum(views_cnt)) AS views,
            toUInt64(sum(mutual_cnt)) AS mutual_views,
            toUInt64(sum(earns_cnt)) AS earns
          FROM (
            SELECT
              ad_id,
              event_date,
              uniqMerge(views_hll) AS views_cnt,
              uniqMerge(mutual_views_hll) AS mutual_cnt,
              uniqMerge(earns_hll) AS earns_cnt
            FROM ${db}.ad_daily_stats_hll
            WHERE event_date >= toDate({windowStart:String})
            GROUP BY ad_id, event_date
          )
          GROUP BY event_date
          ORDER BY event_date ASC
        `,
        query_params: { windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("platform daily impressions hll query", err);
        return null;
      }
      adDailyStatsHllCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            toString(event_date) AS event_date,
            toUInt64(sum(views_cnt)) AS views,
            toUInt64(sum(mutual_cnt)) AS mutual_views,
            toUInt64(sum(earns_cnt)) AS earns
          FROM (
            SELECT
              ad_id,
              event_date,
              uniqExactMerge(views_state) AS views_cnt,
              uniqExactMerge(mutual_views_state) AS mutual_cnt,
              uniqExactMerge(earns_state) AS earns_cnt
            FROM ${db}.ad_daily_stats_dedup
            WHERE event_date >= toDate({windowStart:String})
            GROUP BY ad_id, event_date
          )
          GROUP BY event_date
          ORDER BY event_date ASC
        `,
        query_params: { windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        deps.handleClickHouseOfflineError("platform daily impressions dedup query", err);
        return null;
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsRollupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            toString(event_date) AS event_date,
            toUInt64(sum(views)) AS views,
            toUInt64(sum(mutual_views)) AS mutual_views,
            toUInt64(0) AS earns
          FROM ${db}.ad_daily_stats
          WHERE event_date >= toDate({windowStart:String})
          GROUP BY event_date
          ORDER BY event_date ASC
        `,
        query_params: { windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      deps.resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: 0,
      }));
    } catch (err: any) {
      if (isMissingRollupTableError(err)) {
        adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      } else {
        deps.handleClickHouseOfflineError("platform daily impressions rollup query", err);
      }
    }
  }

  return null;
}

/**
 * Reads aggregated geo traffic rollups and TRUE global denominators from ClickHouse
 * `default.traffic_geo_daily`.
 */
export async function queryTrafficGeoRollupsFromClickHouse(
  deps: ClickHouseQueryDeps,
  startDate: string,
  endDate: string,
  limitCountries = 40,
  limitCities = 30
): Promise<ClickHouseTrafficGeoSummary | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return null;
  }
  if (startDate > endDate) {
    return { countries: [], cities: [], totalCountryVisits: 0, totalCityVisits: 0, coveredDays: 0 };
  }
  const client = deps.getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();
  const safeLimitCountries = Math.max(1, Math.min(200, Math.floor(limitCountries || 40)));
  const safeLimitCities = Math.max(1, Math.min(200, Math.floor(limitCities || 30)));

  try {
    const [countryRes, cityRes, totalsRes] = await Promise.all([
      client.query({
        query: `
          SELECT country_code, toUInt64(sum(day_visits)) AS visits
          FROM (
            SELECT day_date, country_code, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
              AND city = ''
            GROUP BY day_date, country_code
          )
          GROUP BY country_code
          ORDER BY visits DESC
          LIMIT {lim:UInt32}
        `,
        query_params: { startDate, endDate, lim: safeLimitCountries },
        format: "JSONEachRow",
      }),
      client.query({
        query: `
          SELECT country_code, city, toUInt64(sum(day_visits)) AS visits
          FROM (
            SELECT day_date, country_code, city, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
              AND city != ''
            GROUP BY day_date, country_code, city
          )
          GROUP BY country_code, city
          ORDER BY visits DESC
          LIMIT {lim:UInt32}
        `,
        query_params: { startDate, endDate, lim: safeLimitCities },
        format: "JSONEachRow",
      }),
      client.query({
        query: `
          SELECT
            toUInt64(sumIf(day_visits, city = '')) AS total_country_visits,
            toUInt64(sumIf(day_visits, city != '')) AS total_city_visits,
            toUInt64(uniqExact(day_date)) AS covered_days
          FROM (
            SELECT day_date, country_code, city, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
            GROUP BY day_date, country_code, city
          )
        `,
        query_params: { startDate, endDate },
        format: "JSONEachRow",
      }),
    ]);

    const [countryRows, cityRows, totalRows] = (await Promise.all([
      countryRes.json(),
      cityRes.json(),
      totalsRes.json(),
    ])) as [Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>];

    deps.resetClickHouseTransientBackoff();
    return {
      countries: countryRows.map((r) => ({
        country_code: String(r.country_code || "XX").toUpperCase(),
        visits: Math.max(0, Number(r.visits || 0)),
      })),
      cities: cityRows.map((r) => ({
        country_code: String(r.country_code || "XX").toUpperCase(),
        city: String(r.city || "").trim(),
        visits: Math.max(0, Number(r.visits || 0)),
      })),
      totalCountryVisits: Math.max(0, Number(totalRows?.[0]?.total_country_visits || 0)),
      totalCityVisits: Math.max(0, Number(totalRows?.[0]?.total_city_visits || 0)),
      coveredDays: Math.max(0, Number(totalRows?.[0]?.covered_days || 0)),
    };
  } catch (err: any) {
    if (!isUnknownTableError(err)) {
      deps.handleClickHouseOfflineError("traffic geo rollup query", err);
    }
    return null;
  }
}
