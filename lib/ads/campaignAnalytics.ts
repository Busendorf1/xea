import { CanonicalClickType, CLICK_TYPE_TO_COLUMN } from "../impressionBuffer";
import { getCampaignDeliveryCounts } from "../clickhouse";
import { getMutualTargetCount } from "./mutualTargets";

export interface CampaignAnalyticsPoint {
  date: string;
  views: number;
  clicks: number;
  ctr: number;
}

export interface CampaignAnalyticsSummary {
  totalSpend: number;
  totalViews: number;
  totalClicks: number;
  avgCtr: number;
  effectiveCpc: number;
  effectiveCpv: number;
}

const CLICK_COLUMNS = Object.values(CLICK_TYPE_TO_COLUMN);

/**
 * Sums all canonical CTA click counters on an ad record.
 */
export function getTotalAdClicks(item: Record<string, any> | null | undefined): number {
  if (!item) return 0;
  let total = 0;
  for (const col of CLICK_COLUMNS) {
    total += Math.max(0, Number(item[col] || 0));
  }
  return total;
}

/**
 * Computes per-ad total spend (initial cost + boost spend, 0 for admin platform posts)
 * and effective CPC (`total_spend / totalClicks`, or `null` when 0 clicks).
 */
export function computeAdSpendMetrics(item: Record<string, any> | null | undefined): {
  total_spend: number;
  effective_cpc: number | null;
  total_clicks: number;
  ctr: number;
} {
  if (!item) {
    return { total_spend: 0, effective_cpc: null, total_clicks: 0, ctr: 0 };
  }
  const totalClicks = getTotalAdClicks(item);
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

interface DailyBucketCounts {
  paidViews: number;
  mutualViews: number;
  clicks: number;
}

function createEmptyBucketMap(dates: string[]): Map<string, DailyBucketCounts> {
  const map = new Map<string, DailyBucketCounts>();
  for (const date of dates) {
    map.set(date, { paidViews: 0, mutualViews: 0, clicks: 0 });
  }
  return map;
}

function bucketsToSeries(
  dates: string[],
  bucketMap: Map<string, DailyBucketCounts>
): CampaignAnalyticsPoint[] {
  return dates.map((date) => {
    const b = bucketMap.get(date)!;
    const views = b.paidViews + b.mutualViews;
    const ctr = views > 0 ? Number(((b.clicks / views) * 100).toFixed(2)) : 0;
    return {
      date,
      views,
      clicks: b.clicks,
      ctr,
    };
  });
}

interface DailyStatsBucketRow {
  ad_id?: string | null;
  day?: string | null;
  stat_date?: string | null;
  views?: number | string | null;
  mutual_views?: number | string | null;
  clicks?: number | string | null;
  clicks_share?: number | string | null;
}

export interface CampaignAnalyticsDailyRow {
  ad_id: string;
  date: string;
  paidViews: number;
  mutualViews: number;
  clicks: number;
}

export interface CampaignAnalyticsSnapshot {
  dates: string[];
  windowStartDate: string;
  clickhouseDeliveryCounts: Record<string, number>;
  dailyRows: CampaignAnalyticsDailyRow[];
}

function buildUtcDateWindow(now: Date = new Date()): {
  todayUtc: string;
  dates: string[];
  windowStartDate: string;
  windowStartIso: string;
  dateSet: Set<string>;
} {
  const todayUtc = now.toISOString().slice(0, 10);
  const dates: string[] = [];
  for (let offset = 13; offset >= 0; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    dates.push(d.toISOString().slice(0, 10));
  }
  const windowStartDate = dates[0];
  return {
    todayUtc,
    dates,
    windowStartDate,
    windowStartIso: `${windowStartDate}T00:00:00.000Z`,
    dateSet: new Set(dates),
  };
}

/**
 * Fetches the ClickHouse `ad_daily_stats` rollup delivery counts (no `FINAL`,
 * falling back to `ad_impressions_v2 FINAL` only on `UNKNOWN_TABLE`) and Postgres 14-day
 * `(ad_id, stat_date)` rollup snapshot once so Redis cache HITs can reuse it
 * without hammering ClickHouse or Postgres while still overlaying live deltas.
 */
export async function fetchCampaignAnalyticsSnapshot(params: {
  supabase: any;
  adIds: string[];
  now?: Date;
}): Promise<CampaignAnalyticsSnapshot> {
  const { dates, windowStartDate, windowStartIso, dateSet } = buildUtcDateWindow(params.now);
  let clickhouseDeliveryCounts: Record<string, number> = {};
  const dailyRows: CampaignAnalyticsDailyRow[] = [];

  if (params.adIds.length > 0) {
    const uniqueAdIds = Array.from(
      new Set(params.adIds.map((id) => String(id || "").trim()).filter(Boolean))
    );

    // Fast ClickHouse primary delivery count reader (non-blocking fail-open)
    const chPromise =
      typeof getCampaignDeliveryCounts === "function"
        ? getCampaignDeliveryCounts(uniqueAdIds).catch(() => ({} as Record<string, number>))
        : Promise.resolve({} as Record<string, number>);

    // 500M+ Scale Fast Path: read real (ad_id, stat_date) daily view & click rollups via RPC,
    // falling back to direct `ad_daily_stats` reads (never legacy `ad_impressions.last_viewed_at`).
    // Chunk size 50 keeps max rows per request at 50 * 14 = 700 <= PostgREST's 1,000-row default cap.
    const pgPromise = (async (): Promise<DailyStatsBucketRow[]> => {
      if (uniqueAdIds.length === 0) return [];
      const RPC_CHUNK_SIZE = 50;
      const chunks: string[][] = [];
      for (let i = 0; i < uniqueAdIds.length; i += RPC_CHUNK_SIZE) {
        chunks.push(uniqueAdIds.slice(i, i + RPC_CHUNK_SIZE));
      }

      if (typeof params.supabase?.rpc === "function") {
        try {
          const rpcResults = await Promise.all(
            chunks.map(async (adIdChunk) => {
              const { data: rpcBuckets, error: rpcErr } = await params.supabase.rpc(
                "get_campaign_daily_stats_buckets",
                {
                  p_ad_ids: adIdChunk,
                  p_window_start: windowStartIso,
                }
              );
              if (rpcErr || !Array.isArray(rpcBuckets)) {
                throw rpcErr || new Error("Invalid get_campaign_daily_stats_buckets response");
              }
              return rpcBuckets as DailyStatsBucketRow[];
            })
          );
          return rpcResults.flat();
        } catch {
          // Fall through to direct ad_daily_stats table read if RPC not yet deployed
        }
      }

      if (!params.supabase?.from) return [];
      const TABLE_CHUNK_SIZE = 50;
      const tableChunks: string[][] = [];
      for (let i = 0; i < uniqueAdIds.length; i += TABLE_CHUNK_SIZE) {
        tableChunks.push(uniqueAdIds.slice(i, i + TABLE_CHUNK_SIZE));
      }
      const chunkResults = await Promise.all(
        tableChunks.map(async (adIdChunk) => {
          try {
            const { data, error } = await params.supabase
              .from("ad_daily_stats")
              .select("ad_id, stat_date, views, mutual_views, clicks, clicks_share")
              .in("ad_id", adIdChunk)
              .gte("stat_date", windowStartDate)
              .limit(adIdChunk.length * 14);
            if (error || !Array.isArray(data)) return [] as DailyStatsBucketRow[];
            return data as DailyStatsBucketRow[];
          } catch {
            return [] as DailyStatsBucketRow[];
          }
        })
      );
      return chunkResults.flat();
    })();

    const [chRes, rawDailyRows] = await Promise.all([chPromise, pgPromise]);
    clickhouseDeliveryCounts = chRes || {};

    if (Array.isArray(rawDailyRows) && rawDailyRows.length > 0) {
      for (const row of rawDailyRows) {
        const adId = row?.ad_id ? String(row.ad_id).trim() : "";
        const rawDate = row?.day || row?.stat_date;
        if (!adId || !rawDate) continue;
        const dateKey = String(rawDate).slice(0, 10);
        if (!dateSet.has(dateKey)) continue;

        const paidViews = Math.max(0, Number(row.views || 0));
        const mutualViews = Math.max(0, Number(row.mutual_views || 0));
        const clicks = Math.max(0, Number(row.clicks || 0));
        if (paidViews <= 0 && mutualViews <= 0 && clicks <= 0) continue;

        dailyRows.push({
          ad_id: adId,
          date: dateKey,
          paidViews,
          mutualViews,
          clicks,
        });
      }
    }
  }

  return {
    dates,
    windowStartDate,
    clickhouseDeliveryCounts,
    dailyRows,
  };
}

/**
 * Pure synchronous assembler that combines a cached `CampaignAnalyticsSnapshot`
 * with live unflushed Redis/L1 deltas for `todayUtc` only. Zero DB/ClickHouse/Redis I/O.
 */
export function buildCampaignAnalyticsFromSnapshot(params: {
  snapshot: CampaignAnalyticsSnapshot;
  adsQueue: Array<Record<string, any>>;
  adsActive: Array<Record<string, any>>;
  pendingImpressionDeltas?: Record<string, number>;
  pendingMutualImpressionDeltas?: Record<string, number>;
  pendingClickDeltas?: Record<string, Partial<Record<CanonicalClickType, number>>>;
  now?: Date;
}): {
  analyticsSeries: CampaignAnalyticsPoint[];
  analyticsSummary: CampaignAnalyticsSummary;
  adAnalyticsMap: Record<string, CampaignAnalyticsPoint[]>;
} {
  const { todayUtc, dates, dateSet } = buildUtcDateWindow(params.now);
  const perAdBucketMap = new Map<string, Map<string, DailyBucketCounts>>();
  const clickhouseDeliveryCounts = params.snapshot?.clickhouseDeliveryCounts || {};

  if (Array.isArray(params.snapshot?.dailyRows)) {
    for (const row of params.snapshot.dailyRows) {
      if (!row?.ad_id || !row?.date || !dateSet.has(row.date)) continue;
      let adMap = perAdBucketMap.get(row.ad_id);
      if (!adMap) {
        adMap = createEmptyBucketMap(dates);
        perAdBucketMap.set(row.ad_id, adMap);
      }
      const adBucket = adMap.get(row.date);
      if (adBucket) {
        adBucket.paidViews += Math.max(0, Number(row.paidViews || 0));
        adBucket.mutualViews += Math.max(0, Number(row.mutualViews || 0));
        adBucket.clicks += Math.max(0, Number(row.clicks || 0));
      }
    }
  }

  // Deduplicate campaigns by id (preferring adsActive over adsQueue so active ads mirrored in `adds` are never double-counted)
  const dedupedCampaigns: Array<Record<string, any>> = [];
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
  const adAnalyticsMap: Record<string, CampaignAnalyticsPoint[]> = {};

  for (const ad of dedupedCampaigns) {
    if (!ad) continue;
    const adId = ad.id ? String(ad.id).trim() : "";
    const { total_spend, total_clicks } = computeAdSpendMetrics(ad);
    const chViews = adId ? Math.max(0, Number(clickhouseDeliveryCounts[adId] || 0)) : 0;
    const paidViews = Math.max(0, Number(ad.impression_count ?? ad.seen ?? 0));
    const mutualViews = Math.max(0, Number(ad.mutual_impression_count ?? 0));
    const adViews = Math.max(paidViews + mutualViews, chViews);
    totalSpend += total_spend;
    totalViews += adViews;
    totalClicks += total_clicks;

    const resetDate = ad.last_reset_date ? String(ad.last_reset_date).slice(0, 10) : "";
    const rawAdTodayDailyViews = resetDate === todayUtc ? Math.max(0, Number(ad.daily_impression_count || 0)) : 0;
    const adPendingViews = adId ? Math.max(0, Number(params.pendingImpressionDeltas?.[adId] || 0)) : 0;
    const adPendingMutualViews = adId ? Math.max(0, Number(params.pendingMutualImpressionDeltas?.[adId] || 0)) : 0;
    const adTodayEffectivePaidViews = ad._pendingMetricsOverlaid
      ? Math.max(rawAdTodayDailyViews, adPendingViews)
      : rawAdTodayDailyViews + adPendingViews;

    let adPendingClicks = 0;
    if (adId) {
      const adPendingClickObj = params.pendingClickDeltas?.[adId];
      if (adPendingClickObj) {
        for (const c of Object.values(adPendingClickObj)) {
          adPendingClicks += Math.max(0, Number(c || 0));
        }
      }
    }

    const adBuckets = (adId ? perAdBucketMap.get(adId) : undefined) || createEmptyBucketMap(dates);
    const adTodayBucket = adBuckets.get(todayUtc)!;
    // Merge live unflushed deltas strictly into todayUtc, keeping paid & mutual views separate
    // so daily_impression_count never masks mutual views and stale mutual deltas obey the mutual cap.
    adTodayBucket.paidViews = Math.max(adTodayBucket.paidViews + adPendingViews, adTodayEffectivePaidViews);
    const mutualCap = getMutualTargetCount(ad);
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
  const analyticsSummary: CampaignAnalyticsSummary = {
    totalSpend: roundedSpend,
    totalViews,
    totalClicks,
    avgCtr: totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0,
    effectiveCpc: totalClicks > 0 ? Number((roundedSpend / totalClicks).toFixed(2)) : 0,
    effectiveCpv: totalViews > 0 ? Number((roundedSpend / totalViews).toFixed(2)) : 0,
  };

  return { analyticsSeries, analyticsSummary, adAnalyticsMap };
}

/**
 * Builds 14-day UTC time-series analytics (`analyticsSeries`, per-ad `adAnalyticsMap`) and
 * summary KPIs (`analyticsSummary`) for `/api/campaigns`, combining real `(ad_id, stat_date)`
 * daily rollup rows from `public.ad_daily_stats` with live unflushed Redis/L1 deltas for
 * `todayUtc` only. Never fabricates historical daily curves or smears lifetime clicks across days.
 */
export async function buildCampaignAnalyticsPayload(params: {
  supabase: any;
  adIds: string[];
  adsQueue: Array<Record<string, any>>;
  adsActive: Array<Record<string, any>>;
  pendingImpressionDeltas?: Record<string, number>;
  pendingMutualImpressionDeltas?: Record<string, number>;
  pendingClickDeltas?: Record<string, Partial<Record<CanonicalClickType, number>>>;
}): Promise<{
  analyticsSeries: CampaignAnalyticsPoint[];
  analyticsSummary: CampaignAnalyticsSummary;
  adAnalyticsMap: Record<string, CampaignAnalyticsPoint[]>;
}> {
  const snapshot = await fetchCampaignAnalyticsSnapshot({
    supabase: params.supabase,
    adIds: params.adIds,
  });
  return buildCampaignAnalyticsFromSnapshot({
    snapshot,
    adsQueue: params.adsQueue,
    adsActive: params.adsActive,
    pendingImpressionDeltas: params.pendingImpressionDeltas,
    pendingMutualImpressionDeltas: params.pendingMutualImpressionDeltas,
    pendingClickDeltas: params.pendingClickDeltas,
  });
}
