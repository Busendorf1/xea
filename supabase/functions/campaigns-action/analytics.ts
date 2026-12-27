export interface EdgeAnalyticsPoint {
  date: string;
  views: number;
  clicks: number;
  ctr: number;
}

export interface EdgeAnalyticsSummary {
  totalSpend: number;
  totalViews: number;
  totalClicks: number;
  avgCtr: number;
  effectiveCpc: number;
  effectiveCpv: number;
}

const CLICK_COLUMNS = [
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
] as const;

export function getTotalAdClicksEdge(item: Record<string, unknown> | null | undefined): number {
  if (!item) return 0;
  let total = 0;
  for (const col of CLICK_COLUMNS) {
    total += Math.max(0, Number(item[col] || 0));
  }
  return total;
}

export function computeAdSpendMetricsEdge(item: Record<string, unknown> | null | undefined): {
  total_spend: number;
  effective_cpc: number | null;
  total_clicks: number;
  ctr: number;
} {
  if (!item) {
    return { total_spend: 0, effective_cpc: null, total_clicks: 0, ctr: 0 };
  }
  const totalClicks = getTotalAdClicksEdge(item);
  const paidViews = Math.max(0, Number(item.impression_count ?? item.seen ?? 0));
  const mutualViews = Math.max(0, Number(item.mutual_impression_count ?? 0));
  const views = paidViews + mutualViews;
  const ctr = views > 0 ? Number(((totalClicks / views) * 100).toFixed(2)) : 0;
  if (item.is_admin_post) {
    return { total_spend: 0, effective_cpc: null, total_clicks: totalClicks, ctr };
  }
  const baseCost = Math.max(0, Number(item.total_cost || 0));
  const boostedCost = Math.max(0, Number(item.boosted_amount || 0));
  const totalSpend = Number((baseCost + boostedCost).toFixed(2));
  const effectiveCpc = totalClicks > 0 ? Number((totalSpend / totalClicks).toFixed(2)) : null;

  return {
    total_spend: totalSpend,
    effective_cpc: effectiveCpc,
    total_clicks: totalClicks,
    ctr,
  };
}

interface EdgeDailyBucketCounts {
  paidViews: number;
  mutualViews: number;
  clicks: number;
}

function getMutualTargetCountEdge(ad: Record<string, unknown> | null | undefined): number {
  if (!ad || typeof ad !== "object") return 0;
  if (
    typeof ad.mutual_target_count === "number" &&
    Number.isFinite(ad.mutual_target_count) &&
    ad.mutual_target_count >= 0
  ) {
    return Math.min(50, Math.floor(ad.mutual_target_count));
  }
  if (Array.isArray(ad.mutual_targets)) {
    const ownerClean = String(ad.user_email || "").toLowerCase().trim();
    const seen = new Set<string>();
    for (const entry of ad.mutual_targets) {
      const clean = String(entry ?? "").toLowerCase().trim();
      if (!clean || clean === ownerClean) continue;
      seen.add(clean);
      if (seen.size >= 50) break;
    }
    return seen.size;
  }
  return 0;
}

function createEmptyBucketMap(dates: string[]): Map<string, EdgeDailyBucketCounts> {
  const map = new Map<string, EdgeDailyBucketCounts>();
  for (const date of dates) {
    map.set(date, { paidViews: 0, mutualViews: 0, clicks: 0 });
  }
  return map;
}

function bucketsToSeries(
  dates: string[],
  bucketMap: Map<string, EdgeDailyBucketCounts>,
): EdgeAnalyticsPoint[] {
  return dates.map((date) => {
    const b = bucketMap.get(date)!;
    const views = b.paidViews + b.mutualViews;
    const ctr = views > 0 ? Number(((b.clicks / views) * 100).toFixed(2)) : 0;
    return { date, views, clicks: b.clicks, ctr };
  });
}

interface EdgeDailyStatsBucketRow {
  ad_id?: string | null;
  day?: string | null;
  stat_date?: string | null;
  views?: number | string | null;
  mutual_views?: number | string | null;
  clicks?: number | string | null;
  clicks_share?: number | string | null;
}

const EDGE_CH_TIMEOUT_MS = 5000;
const EDGE_CH_CHUNK_SIZE = 100;
const EDGE_CH_DEDUP_COOLDOWN_MS = 10 * 60 * 1000;
let edgeDedupRollupCooldownUntil = 0;

function formatClickHouseStringArrayParam(values: string[]): string {
  return `[${values
    .map(
      (v) =>
        `'${v
          .replace(/\\/g, "\\\\")
          .replace(/'/g, "\\'")
          .replace(/\r/g, "\\r")
          .replace(/\n/g, "\\n")
          .replace(/\0/g, "")}'`,
    )
    .join(",")}]`;
}

function isEdgeClickHouseUnknownTableResponse(res: Response, bodyText: string): boolean {
  const excCode = (res.headers.get("x-clickhouse-exception-code") || "").trim();
  if (excCode === "60") return true;
  if (excCode && excCode !== "60") return false;
  const lower = bodyText.toLowerCase();
  if (
    lower.includes("unknown database") ||
    lower.includes("access denied") ||
    lower.includes("not enough privileges") ||
    /\b(column|identifier|database|function)\b.*\bdoes not exist\b/.test(lower)
  ) {
    return false;
  }
  return (
    lower.includes("unknown_table") ||
    lower.includes("unknown table") ||
    /\bcode:\s*60\b/.test(lower) ||
    /\btable\b[^.]*(?:\.[^ ]+)?\s+(?:doesn't|does not) exist\b/.test(lower)
  );
}

function parseEdgeClickHouseDeliveryRows(text: string, out: Record<string, number>): void {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as { ad_id?: string; total_delivered?: string | number };
      const id = row?.ad_id ? String(row.ad_id).trim() : "";
      if (!id) continue;
      const count = Number(row.total_delivered || 0);
      if (Number.isFinite(count) && count > 0) {
        out[id] = Math.floor(count);
      }
    } catch {}
  }
}

/**
 * Queries ClickHouse `ad_daily_stats_dedup` rollup delivery counts via HTTP bound parameters
 * (`param_adIds` / `{adIds:Array(String)}`) using
 * `uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)`.
 * Falls back to `ad_daily_stats` ONLY when `ad_daily_stats_dedup` returns `UNKNOWN_TABLE` (code `60`).
 * Gracefully returns `{}` when `CLICKHOUSE_HOST` / `CLICKHOUSE_PASSWORD` are unset or unreachable.
 */
export async function fetchEdgeClickHouseDeliveryCounts(
  adIds: string[],
): Promise<Record<string, number>> {
  const uniqueAdIds = Array.from(
    new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean)),
  );
  if (uniqueAdIds.length === 0) return {};

  const host = (typeof Deno !== "undefined" ? Deno.env.get("CLICKHOUSE_HOST") || "" : "").trim();
  const password = (typeof Deno !== "undefined" ? Deno.env.get("CLICKHOUSE_PASSWORD") || "" : "").trim();
  if (!host || !password) return {};

  const user = (typeof Deno !== "undefined" ? Deno.env.get("CLICKHOUSE_USER") || "default" : "default").trim() || "default";
  const rawDb = (typeof Deno !== "undefined" ? Deno.env.get("CLICKHOUSE_DATABASE") || "default" : "default").trim() || "default";
  const db = /^[a-zA-Z0-9_]+$/.test(rawDb) ? rawDb : "default";
  const baseUrl = host.replace(/\/+$/, "");
  const authHeader = `Basic ${btoa(`${user}:${password}`)}`;

  const dedupSql = `SELECT ad_id, uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state) AS total_delivered FROM ${db}.ad_daily_stats_dedup WHERE ad_id IN ({adIds:Array(String)}) GROUP BY ad_id FORMAT JSONEachRow`;
  const legacySql = `SELECT ad_id, sum(views + mutual_views) AS total_delivered FROM ${db}.ad_daily_stats WHERE ad_id IN ({adIds:Array(String)}) GROUP BY ad_id FORMAT JSONEachRow`;

  const out: Record<string, number> = {};
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EDGE_CH_TIMEOUT_MS);
  try {
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueAdIds.length; i += EDGE_CH_CHUNK_SIZE) {
      chunks.push(uniqueAdIds.slice(i, i + EDGE_CH_CHUNK_SIZE));
    }

    const executeQuery = (sql: string, adIdChunk: string[]) => {
      const paramAdIds = formatClickHouseStringArrayParam(adIdChunk);
      const url = `${baseUrl}/?database=${encodeURIComponent(db)}&param_adIds=${encodeURIComponent(paramAdIds)}`;
      return fetch(url, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: sql,
        signal: controller.signal,
      });
    };

    for (const chunk of chunks) {
      let res: Response | null = null;
      if (Date.now() >= edgeDedupRollupCooldownUntil) {
        const dedupRes = await executeQuery(dedupSql, chunk);
        if (dedupRes.ok) {
          parseEdgeClickHouseDeliveryRows(await dedupRes.text(), out);
          continue;
        }
        const errBody = await dedupRes.text().catch(() => "");
        if (!isEdgeClickHouseUnknownTableResponse(dedupRes, errBody)) {
          return out;
        }
        edgeDedupRollupCooldownUntil = Date.now() + EDGE_CH_DEDUP_COOLDOWN_MS;
      }

      res = await executeQuery(legacySql, chunk);
      if (!res.ok) return out;
      parseEdgeClickHouseDeliveryRows(await res.text(), out);
    }

    return out;
  } catch {
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Builds 14-day UTC time-series analytics (`analyticsSeries`, per-ad `adAnalyticsMap`) and
 * summary KPIs (`analyticsSummary`) from real `(ad_id, stat_date)` rollup rows in
 * `public.ad_daily_stats`, optionally enriched with ClickHouse delivery counts and live
 * unflushed Redis pending deltas for `todayUtc` (matching Web `campaignAnalytics.ts`).
 */
export async function buildEdgeCampaignAnalyticsPayload(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adIds: string[];
  adsQueue: Array<Record<string, unknown>>;
  adsActive: Array<Record<string, unknown>>;
  clickhouseDeliveryCounts?: Record<string, number>;
  pendingImpressionDeltas?: Record<string, number>;
  pendingMutualImpressionDeltas?: Record<string, number>;
  pendingClickDeltas?: Record<string, Record<string, number>>;
  now?: Date;
}): Promise<{
  analyticsSeries: EdgeAnalyticsPoint[];
  analyticsSummary: EdgeAnalyticsSummary;
  adAnalyticsMap: Record<string, EdgeAnalyticsPoint[]>;
}> {
  const now = params.now || new Date();
  const todayUtc = now.toISOString().slice(0, 10);
  const dates: string[] = [];
  for (let offset = 13; offset >= 0; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    dates.push(d.toISOString().slice(0, 10));
  }
  const windowStartDate = dates[0];
  const windowStartIso = `${windowStartDate}T00:00:00.000Z`;
  const dateSet = new Set(dates);

  const perAdBucketMap = new Map<string, Map<string, EdgeDailyBucketCounts>>();
  let clickhouseDeliveryCounts: Record<string, number> = params.clickhouseDeliveryCounts || {};

  if (params.adIds.length > 0) {
    const uniqueAdIds = Array.from(new Set(params.adIds.map((id) => String(id || "").trim()).filter(Boolean)));
    const chPromise =
      params.clickhouseDeliveryCounts !== undefined
        ? Promise.resolve(params.clickhouseDeliveryCounts)
        : fetchEdgeClickHouseDeliveryCounts(uniqueAdIds).catch(() => ({} as Record<string, number>));

    const pgPromise = (async (): Promise<void> => {
      if (!params.supabase) return;
      try {
        let dailyRows: EdgeDailyStatsBucketRow[] = [];
        let usedRpc = false;

        // Chunk size 50 keeps max rows per request at 50 * 14 = 700 <= PostgREST's 1,000-row default cap.
        if (uniqueAdIds.length > 0 && typeof params.supabase.rpc === "function") {
          const RPC_CHUNK_SIZE = 50;
          const chunks: string[][] = [];
          for (let i = 0; i < uniqueAdIds.length; i += RPC_CHUNK_SIZE) {
            chunks.push(uniqueAdIds.slice(i, i + RPC_CHUNK_SIZE));
          }
          try {
            const rpcResults = await Promise.all(
              chunks.map(async (adIdChunk) => {
                const { data: rpcBuckets, error: rpcErr } = await params.supabase.rpc(
                  "get_campaign_daily_stats_buckets",
                  {
                    p_ad_ids: adIdChunk,
                    p_window_start: windowStartIso,
                  },
                );
                if (rpcErr || !Array.isArray(rpcBuckets)) {
                  throw rpcErr || new Error("Invalid get_campaign_daily_stats_buckets response");
                }
                return rpcBuckets as EdgeDailyStatsBucketRow[];
              }),
            );
            dailyRows = rpcResults.flat();
            usedRpc = true;
          } catch {
            // Fall through to direct ad_daily_stats table read if RPC not yet deployed
          }
        }

        if (!usedRpc && uniqueAdIds.length > 0 && params.supabase.from) {
          const TABLE_CHUNK_SIZE = 50;
          const tableChunks: string[][] = [];
          for (let i = 0; i < uniqueAdIds.length; i += TABLE_CHUNK_SIZE) {
            tableChunks.push(uniqueAdIds.slice(i, i + TABLE_CHUNK_SIZE));
          }
          const chunkResults = await Promise.all(
            tableChunks.map(async (adIdChunk) => {
              try {
                const { data: rawRows, error } = await params.supabase
                  .from("ad_daily_stats")
                  .select("ad_id, stat_date, views, mutual_views, clicks, clicks_share")
                  .in("ad_id", adIdChunk)
                  .gte("stat_date", windowStartDate)
                  .limit(adIdChunk.length * 14);
                if (error || !Array.isArray(rawRows)) return [] as EdgeDailyStatsBucketRow[];
                return rawRows as EdgeDailyStatsBucketRow[];
              } catch {
                return [] as EdgeDailyStatsBucketRow[];
              }
            }),
          );
          dailyRows = chunkResults.flat();
        }

        if (dailyRows.length > 0) {
          for (const row of dailyRows) {
            const adId = row?.ad_id ? String(row.ad_id).trim() : "";
            const rawDate = row?.day || row?.stat_date;
            if (!adId || !rawDate) continue;
            const dateKey = String(rawDate).slice(0, 10);
            if (!dateSet.has(dateKey)) continue;

            const paidViews = Math.max(0, Number(row.views || 0));
            const mutualViews = Math.max(0, Number(row.mutual_views || 0));
            const clicks = Math.max(0, Number(row.clicks || 0));
            if (paidViews <= 0 && mutualViews <= 0 && clicks <= 0) continue;

            let adMap = perAdBucketMap.get(adId);
            if (!adMap) {
              adMap = createEmptyBucketMap(dates);
              perAdBucketMap.set(adId, adMap);
            }
            const adBucket = adMap.get(dateKey);
            if (adBucket) {
              adBucket.paidViews += paidViews;
              adBucket.mutualViews += mutualViews;
              adBucket.clicks += clicks;
            }
          }
        }
      } catch {
        // Fail open to zeroed unrecorded daily buckets with honest summary totals
      }
    })();

    const [chRes] = await Promise.all([chPromise, pgPromise]);
    clickhouseDeliveryCounts = chRes || {};
  }

  // Deduplicate campaigns by id (preferring adsActive over adsQueue so active ads mirrored in `adds` are never double-counted)
  const dedupedCampaigns: Array<Record<string, unknown>> = [];
  const seenCampaignIds = new Set<string>();
  for (const ad of [...params.adsActive, ...params.adsQueue]) {
    if (!ad) continue;
    const adId = ad.id ? String(ad.id).trim() : "";
    if (adId) {
      if (seenCampaignIds.has(adId)) continue;
      seenCampaignIds.add(adId);
    }
    dedupedCampaigns.push(ad);
  }

  const totalBucketMap = createEmptyBucketMap(dates);
  let totalSpend = 0;
  let totalViews = 0;
  let totalClicks = 0;
  const adAnalyticsMap: Record<string, EdgeAnalyticsPoint[]> = {};

  for (const ad of dedupedCampaigns) {
    if (!ad) continue;
    const adId = ad.id ? String(ad.id).trim() : "";
    const { total_spend, total_clicks } = computeAdSpendMetricsEdge(ad);
    const chViews = adId ? Math.max(0, Number(clickhouseDeliveryCounts[adId] || 0)) : 0;
    const paidViews = Math.max(0, Number(ad.impression_count ?? ad.seen ?? 0));
    const mutualViews = Math.max(0, Number(ad.mutual_impression_count ?? 0));

    const adPendingViews = adId ? Math.max(0, Number(params.pendingImpressionDeltas?.[adId] || 0)) : 0;
    const adPendingMutualViews = adId ? Math.max(0, Number(params.pendingMutualImpressionDeltas?.[adId] || 0)) : 0;
    let adPendingClicks = 0;
    if (adId) {
      const adPendingClickObj = params.pendingClickDeltas?.[adId];
      if (adPendingClickObj) {
        for (const c of Object.values(adPendingClickObj)) {
          adPendingClicks += Math.max(0, Number(c || 0));
        }
      }
    }

    const effectivePaid = ad._pendingMetricsOverlaid ? paidViews : paidViews + adPendingViews;
    const mutualCap = getMutualTargetCountEdge(ad);
    const effectiveMutual = ad._pendingMetricsOverlaid
      ? mutualViews
      : mutualCap > 0
      ? Math.min(mutualCap, mutualViews + adPendingMutualViews)
      : mutualViews + adPendingMutualViews;
    const effectiveClicks = ad._pendingMetricsOverlaid ? total_clicks : total_clicks + adPendingClicks;
    const adViews = Math.max(effectivePaid + effectiveMutual, chViews);

    totalSpend += total_spend;
    totalViews += adViews;
    totalClicks += effectiveClicks;

    const resetDate = ad.last_reset_date ? String(ad.last_reset_date).slice(0, 10) : "";
    const rawAdTodayDailyViews = resetDate === todayUtc ? Math.max(0, Number(ad.daily_impression_count || 0)) : 0;
    const adTodayEffectivePaidViews = ad._pendingMetricsOverlaid
      ? Math.max(rawAdTodayDailyViews, adPendingViews)
      : rawAdTodayDailyViews + adPendingViews;

    const adBuckets = (adId ? perAdBucketMap.get(adId) : undefined) || createEmptyBucketMap(dates);
    const adTodayBucket = adBuckets.get(todayUtc)!;
    // Merge live unflushed deltas strictly into todayUtc, keeping paid & mutual views separate
    adTodayBucket.paidViews = Math.max(adTodayBucket.paidViews + adPendingViews, adTodayEffectivePaidViews);
    adTodayBucket.mutualViews =
      mutualCap > 0
        ? ad._pendingMetricsOverlaid
          ? Math.min(mutualCap, adTodayBucket.mutualViews + adPendingMutualViews)
          : adTodayBucket.mutualViews + Math.min(adPendingMutualViews, Math.max(0, mutualCap - mutualViews))
        : adTodayBucket.mutualViews + adPendingMutualViews;
    adTodayBucket.clicks += adPendingClicks;

    for (const date of dates) {
      const ab = adBuckets.get(date)!;
      const tb = totalBucketMap.get(date)!;
      tb.paidViews += ab.paidViews;
      tb.mutualViews += ab.mutualViews;
      tb.clicks += ab.clicks;
    }

    if (adId) {
      adAnalyticsMap[adId] = bucketsToSeries(dates, adBuckets);
    }
  }

  const analyticsSeries = bucketsToSeries(dates, totalBucketMap);
  const roundedSpend = Number(totalSpend.toFixed(2));
  const analyticsSummary: EdgeAnalyticsSummary = {
    totalSpend: roundedSpend,
    totalViews,
    totalClicks,
    avgCtr: totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0,
    effectiveCpc: totalClicks > 0 ? Number((roundedSpend / totalClicks).toFixed(2)) : 0,
    effectiveCpv: totalViews > 0 ? Number((roundedSpend / totalViews).toFixed(2)) : 0,
  };

  return { analyticsSeries, analyticsSummary, adAnalyticsMap };
}
