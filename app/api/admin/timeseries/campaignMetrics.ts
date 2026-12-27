import { computeAdFinancials, computeHighlightFinancials } from "@/lib/admin/adminMarketMetrics";
import { findBucketIndexForTimestamp } from "@/lib/admin/adminTimeseriesDefs";
import { getAdDailyStatsSeriesFromClickHouse } from "@/lib/clickhouse";
import {
  AD_PENDING_FALLBACK_COLS,
  AD_PENDING_PRIMARY_COLS,
  AD_TS_FALLBACK_COLS,
  AD_TS_PRIMARY_COLS,
  HL_TS_FALLBACK_COLS,
  HL_TS_PRIMARY_COLS,
  applyCaseInsensitiveEmailFilter,
  matchesEmail,
  normalizeAdCategory,
  queryImpressionsByAdIds,
  round2,
  safeBoundedQuery,
  type TimeseriesQueryContext,
} from "./queryHelpers";

const CAMPAIGN_TS_GLOBAL_LIMIT = 2000;
const CAMPAIGN_TS_ENTITY_LIMIT = 1000;
const HIGHLIGHT_TS_GLOBAL_LIMIT = 2000;
const HIGHLIGHT_TS_ENTITY_LIMIT = 1000;
const ADVERTISER_VIEWS_AD_LIMIT = 500;
const ADVERTISER_VIEWS_IMP_LIMIT = 500;

export async function populateCampaignSpendAndHighlightMetrics(
  ctx: TimeseriesQueryContext
): Promise<boolean> {
  const {
    dbClient,
    metric,
    entityId,
    entityLower,
    spec,
    windowStartIso,
    values,
    counts,
    trackEntityActivity,
  } = ctx;

  if (
    metric === "gdp" ||
    metric === "circulation" ||
    metric === "ads_spend" ||
    metric === "bidding_pool" ||
    metric === "boosted_pool" ||
    metric === "bid_and_boost_pool" ||
    metric === "ads_count" ||
    metric === "category_spend" ||
    metric === "advertiser_spend" ||
    metric === "advertiser_ads_count" ||
    metric === "campaign_spend"
  ) {
    const isAdvertiserMetric =
      (metric === "advertiser_spend" || metric === "advertiser_ads_count") && Boolean(entityLower);
    const isSingleCampaign = metric === "campaign_spend" && Boolean(entityId);
    const isHighlightCategory =
      metric === "category_spend" &&
      (entityLower === "highlights" || entityLower === "business_highlights");
    const adWindowStart = isAdvertiserMetric || isSingleCampaign ? null : windowStartIso;
    const adLimit = isAdvertiserMetric || isSingleCampaign ? CAMPAIGN_TS_ENTITY_LIMIT : CAMPAIGN_TS_GLOBAL_LIMIT;

    const adFilter = (q: any) => {
      if (isSingleCampaign && entityId) return q.eq("id", entityId);
      if (isAdvertiserMetric && entityLower) {
        return applyCaseInsensitiveEmailFilter(q, "user_email", entityLower);
      }
      return q;
    };

    if (!isHighlightCategory) {
      const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
      // Bucket completed_ads consistently by created_at (with fallback to completed_at only
      // when created_at is absent) so booked spend never jumps forward to completion date.
      const adTableQueries = [
        safeBoundedQuery(
          dbClient,
          "addsactive",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "created_at",
          adWindowStart,
          adFilter,
          adLimit,
          qErrOpt
        ),
        safeBoundedQuery(
          dbClient,
          "completed_ads",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "created_at",
          adWindowStart,
          adFilter,
          adLimit,
          qErrOpt
        ),
        ...(isAdvertiserMetric || isSingleCampaign
          ? [
              safeBoundedQuery(
                dbClient,
                "addscompleted",
                AD_TS_PRIMARY_COLS,
                AD_TS_FALLBACK_COLS,
                "created_at",
                adWindowStart,
                adFilter,
                adLimit,
                qErrOpt
              ),
              safeBoundedQuery(
                dbClient,
                "adds",
                AD_PENDING_PRIMARY_COLS,
                AD_PENDING_FALLBACK_COLS,
                "created_at",
                adWindowStart,
                adFilter,
                adLimit,
                qErrOpt
              ),
            ]
          : []),
      ];

      const [activeRows, completedRows, legacyCompletedRows = [], pendingRows = []] =
        await Promise.all(adTableQueries);

      if (
        activeRows.length >= adLimit ||
        completedRows.length >= adLimit ||
        legacyCompletedRows.length >= adLimit ||
        pendingRows.length >= adLimit
      ) {
        ctx.markTruncated?.();
      }

      const seenIds = new Set<string>();
      const allAds: Array<{ row: Record<string, any>; src: string }> = [];
      const pushDeduped = (rows: Array<Record<string, any>>, src: string) => {
        for (const r of rows) {
          if (isAdvertiserMetric && entityLower && !matchesEmail(r.user_email, entityLower)) {
            continue;
          }
          const id = String(r.id || "");
          if (id) {
            if (seenIds.has(id)) continue;
            seenIds.add(id);
          }
          allAds.push({ row: r, src });
        }
      };
      pushDeduped(activeRows, "addsactive");
      pushDeduped(completedRows, "completed_ads");
      pushDeduped(legacyCompletedRows, "addscompleted");
      pushDeduped(pendingRows, "adds");

      for (const item of allAds) {
        const fin = computeAdFinancials(item.row, item.src);
        if (fin.isAdminPost) continue;
        if (metric === "category_spend" && entityLower) {
          if (normalizeAdCategory(fin.adType) !== entityLower) continue;
        }
        // Consistent cohort bucketing: use created_at first across all ad tables
        // (falling back to completed_at only when created_at is absent).
        const eventTs = item.row.created_at || item.row.completed_at;
        const contribution =
          metric === "ads_count" || metric === "advertiser_ads_count"
            ? 1
            : metric === "circulation"
            ? fin.remainingCirculation
            : metric === "bidding_pool"
            ? fin.isBidded
              ? fin.baseBudget
              : 0
            : metric === "boosted_pool"
            ? fin.boostedAmount
            : metric === "bid_and_boost_pool"
            ? (fin.isBidded ? fin.baseBudget : 0) + fin.boostedAmount
            : fin.totalBudget;

        if (contribution <= 0) continue;
        trackEntityActivity(eventTs, contribution);

        const idx = findBucketIndexForTimestamp(spec, eventTs);
        if (idx < 0) continue;

        if (metric === "ads_count" || metric === "advertiser_ads_count") {
          values[idx] += 1;
        } else {
          values[idx] = round2(values[idx] + contribution);
        }
        counts[idx] += 1;
      }
    }

    // Also include Highlights in GDP / bidding / boost pools / category highlights / advertiser_spend
    if (
      metric === "gdp" ||
      metric === "bidding_pool" ||
      metric === "boosted_pool" ||
      metric === "bid_and_boost_pool" ||
      isHighlightCategory ||
      (metric === "advertiser_spend" && Boolean(entityLower))
    ) {
      const isAdvHl = metric === "advertiser_spend" && Boolean(entityLower);
      const hlFilter =
        isAdvHl && entityLower
          ? (q: any) => applyCaseInsensitiveEmailFilter(q, "user_email", entityLower)
          : undefined;
      const hlWindowStart = isAdvHl ? null : windowStartIso;

      const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
      const hlLimit = isAdvHl ? HIGHLIGHT_TS_ENTITY_LIMIT : HIGHLIGHT_TS_GLOBAL_LIMIT;
      const paidPendingHlFilter = (q: any) => {
        let filtered = typeof q?.eq === "function" ? q.eq("payment_status", "paid") : q;
        if (isAdvHl && hlFilter) filtered = hlFilter(filtered);
        return filtered;
      };
      // Include active + unpurged expired highlights in `newsactive` plus paid highlights still in `news`
      const [activeHlRows, pendingHlRows = []] = await Promise.all([
        safeBoundedQuery(
          dbClient,
          "newsactive",
          HL_TS_PRIMARY_COLS,
          HL_TS_FALLBACK_COLS,
          "created_at",
          hlWindowStart,
          hlFilter,
          hlLimit,
          qErrOpt
        ),
        safeBoundedQuery(
          dbClient,
          "news",
          HL_TS_PRIMARY_COLS,
          HL_TS_FALLBACK_COLS,
          "created_at",
          hlWindowStart,
          paidPendingHlFilter,
          hlLimit,
          qErrOpt
        ),
      ]);
      if (activeHlRows.length >= hlLimit || pendingHlRows.length >= hlLimit) {
        ctx.markTruncated?.();
      }

      const seenHlIds = new Set<string>();
      for (const hl of [...activeHlRows, ...pendingHlRows]) {
        if (isAdvHl && entityLower && !matchesEmail(hl.user_email, entityLower)) continue;
        const id = String(hl.id || "");
        if (id) {
          if (seenHlIds.has(id)) continue;
          seenHlIds.add(id);
        }
        const hFin = computeHighlightFinancials(hl);
        if (hFin.isAdminPost) continue;
        const part =
          metric === "bidding_pool"
            ? hFin.isBidded
              ? hFin.baseSpend
              : 0
            : metric === "boosted_pool"
            ? hFin.boostedSpend
            : metric === "bid_and_boost_pool"
            ? (hFin.isBidded ? hFin.baseSpend : 0) + hFin.boostedSpend
            : hFin.spend;
        if (part <= 0) continue;
        trackEntityActivity(hl.created_at, part);
        const idx = findBucketIndexForTimestamp(spec, hl.created_at);
        if (idx < 0) continue;
        values[idx] = round2(values[idx] + part);
        counts[idx] += 1;
      }
    }
    return true;
  }

  if (
    metric === "highlights_spend" ||
    metric === "highlights_count" ||
    metric === "advertiser_highlights_count"
  ) {
    const isAdvHlCount = metric === "advertiser_highlights_count" && Boolean(entityLower);
    const hlFilter =
      isAdvHlCount && entityLower
        ? (q: any) => applyCaseInsensitiveEmailFilter(q, "user_email", entityLower)
        : undefined;
    const hlWindowStart = isAdvHlCount ? null : windowStartIso;

    const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
    const hlLimit = isAdvHlCount ? HIGHLIGHT_TS_ENTITY_LIMIT : HIGHLIGHT_TS_GLOBAL_LIMIT;
    const paidPendingHlFilter = (q: any) => {
      let filtered = typeof q?.eq === "function" ? q.eq("payment_status", "paid") : q;
      if (isAdvHlCount && hlFilter) filtered = hlFilter(filtered);
      return filtered;
    };
    const [activeHlRows, pendingHlRows = []] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "newsactive",
        HL_TS_PRIMARY_COLS,
        HL_TS_FALLBACK_COLS,
        "created_at",
        hlWindowStart,
        hlFilter,
        hlLimit,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "news",
        HL_TS_PRIMARY_COLS,
        HL_TS_FALLBACK_COLS,
        "created_at",
        hlWindowStart,
        paidPendingHlFilter,
        hlLimit,
        qErrOpt
      ),
    ]);
    if (activeHlRows.length >= hlLimit || pendingHlRows.length >= hlLimit) {
      ctx.markTruncated?.();
    }

    const seenHlIds = new Set<string>();
    for (const hl of [...activeHlRows, ...pendingHlRows]) {
      if (isAdvHlCount && entityLower && !matchesEmail(hl.user_email, entityLower)) continue;
      const id = String(hl.id || "");
      if (id) {
        if (seenHlIds.has(id)) continue;
        seenHlIds.add(id);
      }
      const hFin = computeHighlightFinancials(hl);
      if (hFin.isAdminPost) continue;
      const val = metric === "highlights_spend" ? hFin.spend : 1;
      trackEntityActivity(hl.created_at, val);
      const idx = findBucketIndexForTimestamp(spec, hl.created_at);
      if (idx < 0) continue;
      if (metric === "highlights_spend") {
        values[idx] = round2(values[idx] + hFin.spend);
      } else {
        values[idx] += 1;
      }
      counts[idx] += 1;
    }
    return true;
  }

  if (metric === "advertiser_views" && entityLower) {
    const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
    const advFilter = (q: any) => applyCaseInsensitiveEmailFilter(q, "user_email", entityLower);
    const [activeRows, completedRows, legacyRows] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "addsactive",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "created_at",
        null,
        advFilter,
        ADVERTISER_VIEWS_AD_LIMIT,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "completed_ads",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "created_at",
        null,
        advFilter,
        ADVERTISER_VIEWS_AD_LIMIT,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "addscompleted",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "created_at",
        null,
        advFilter,
        ADVERTISER_VIEWS_AD_LIMIT,
        qErrOpt
      ),
    ]);
    if (
      activeRows.length >= ADVERTISER_VIEWS_AD_LIMIT ||
      completedRows.length >= ADVERTISER_VIEWS_AD_LIMIT ||
      legacyRows.length >= ADVERTISER_VIEWS_AD_LIMIT
    ) {
      ctx.markTruncated?.();
    }

    const seenIds = new Set<string>();
    const advertiserAds: Array<{ row: Record<string, any>; src: string }> = [];
    const addAds = (rows: Array<Record<string, any>>, src: string) => {
      for (const r of rows) {
        if (!matchesEmail(r.user_email, entityLower)) continue;
        const id = String(r.id || "");
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        const fin = computeAdFinancials(r, src);
        if (fin.isAdminPost) continue;
        advertiserAds.push({ row: r, src });
      }
    };
    addAds(activeRows, "addsactive");
    addAds(completedRows, "completed_ads");
    addAds(legacyRows, "addscompleted");

    const adIds = advertiserAds.map((a) => String(a.row.id));
    const adsWithGranularImpressions = new Set<string>();

    // Prefer ClickHouse daily rollup series (no FINAL, zero Postgres ad_impressions scan)
    const chSeries =
      adIds.length > 0
        ? await getAdDailyStatsSeriesFromClickHouse(adIds, windowStartIso.slice(0, 10)).catch(
            () => null
          )
        : null;

    if (Array.isArray(chSeries) && chSeries.length > 0) {
      for (const row of chSeries) {
        const vCount = Math.max(0, Number(row.views || 0) + Number(row.mutual_views || 0));
        if (vCount <= 0) continue;
        if (row.ad_id) adsWithGranularImpressions.add(String(row.ad_id));
        const rowTs = `${row.event_date}T00:00:00.000Z`;
        trackEntityActivity(rowTs, vCount);
        const idx = findBucketIndexForTimestamp(spec, rowTs);
        if (idx < 0) continue;
        values[idx] += vCount;
        counts[idx] += vCount;
      }
    } else {
      const impRows = await queryImpressionsByAdIds(
        dbClient,
        adIds.slice(0, 200),
        "ad_id, view_count, last_viewed_at",
        undefined,
        null,
        ADVERTISER_VIEWS_IMP_LIMIT,
        ctx.markDegraded
      );
      if (adIds.length > 200 || impRows.length >= ADVERTISER_VIEWS_IMP_LIMIT) {
        ctx.markTruncated?.();
      }

      for (const imp of impRows) {
        const impAdId = String(imp.ad_id || "");
        if (impAdId) adsWithGranularImpressions.add(impAdId);
        const vCount = Math.max(1, Number(imp.view_count || 1));
        trackEntityActivity(imp.last_viewed_at, vCount);
        const idx = findBucketIndexForTimestamp(spec, imp.last_viewed_at);
        if (idx < 0) continue;
        values[idx] += vCount;
        counts[idx] += vCount;
      }
    }

    // Per-campaign fallback to aggregate view counters for any ads without granular rows
    for (const item of advertiserAds) {
      const id = String(item.row.id || "");
      if (id && adsWithGranularImpressions.has(id)) continue;
      const fin = computeAdFinancials(item.row, item.src);
      if (fin.totalViews <= 0) continue;
      const eventTs = item.row.created_at || item.row.completed_at;
      trackEntityActivity(eventTs, fin.totalViews);
      const idx = findBucketIndexForTimestamp(spec, eventTs);
      if (idx < 0) continue;
      values[idx] += fin.totalViews;
      counts[idx] += fin.totalViews;
    }
    return true;
  }

  return false;
}
