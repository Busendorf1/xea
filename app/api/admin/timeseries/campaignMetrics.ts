import { computeAdFinancials, computeHighlightFinancials } from "@/lib/admin/adminMarketMetrics";
import { findBucketIndexForTimestamp } from "@/lib/admin/adminTimeseriesDefs";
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
    const adLimit = isAdvertiserMetric || isSingleCampaign ? 5000 : 20000;

    const adFilter = (q: any) => {
      if (isSingleCampaign && entityId) return q.eq("id", entityId);
      if (isAdvertiserMetric && entityLower) {
        return applyCaseInsensitiveEmailFilter(q, "user_email", entityLower);
      }
      return q;
    };

    if (!isHighlightCategory) {
      const adTableQueries = [
        safeBoundedQuery(
          dbClient,
          "addsactive",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "created_at",
          adWindowStart,
          adFilter,
          adLimit
        ),
        safeBoundedQuery(
          dbClient,
          "completed_ads",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "completed_at",
          adWindowStart,
          adFilter,
          adLimit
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
                adLimit
              ),
              safeBoundedQuery(
                dbClient,
                "adds",
                AD_PENDING_PRIMARY_COLS,
                AD_PENDING_FALLBACK_COLS,
                "created_at",
                adWindowStart,
                adFilter,
                adLimit
              ),
            ]
          : []),
      ];

      const [activeRows, completedRows, legacyCompletedRows = [], pendingRows = []] =
        await Promise.all(adTableQueries);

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

      const [activeHlRows, pendingHlRows = []] = await Promise.all([
        safeBoundedQuery(
          dbClient,
          "newsactive",
          HL_TS_PRIMARY_COLS,
          HL_TS_FALLBACK_COLS,
          "created_at",
          hlWindowStart,
          hlFilter,
          isAdvHl ? 5000 : 20000
        ),
        ...(isAdvHl
          ? [
              safeBoundedQuery(
                dbClient,
                "news",
                HL_TS_PRIMARY_COLS,
                HL_TS_FALLBACK_COLS,
                "created_at",
                hlWindowStart,
                hlFilter,
                5000
              ),
            ]
          : []),
      ]);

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

    const [activeHlRows, pendingHlRows = []] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "newsactive",
        HL_TS_PRIMARY_COLS,
        HL_TS_FALLBACK_COLS,
        "created_at",
        hlWindowStart,
        hlFilter,
        isAdvHlCount ? 5000 : 20000
      ),
      ...(isAdvHlCount
        ? [
            safeBoundedQuery(
              dbClient,
              "news",
              HL_TS_PRIMARY_COLS,
              HL_TS_FALLBACK_COLS,
              "created_at",
              hlWindowStart,
              hlFilter,
              5000
            ),
          ]
        : []),
    ]);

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
        2000
      ),
      safeBoundedQuery(
        dbClient,
        "completed_ads",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "completed_at",
        null,
        advFilter,
        2000
      ),
      safeBoundedQuery(
        dbClient,
        "addscompleted",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "created_at",
        null,
        advFilter,
        2000
      ),
    ]);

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
    const impRows = await queryImpressionsByAdIds(
      dbClient,
      adIds,
      "ad_id, view_count, last_viewed_at",
      undefined,
      null,
      10000
    );

    const adsWithGranularImpressions = new Set<string>();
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

    // Per-campaign fallback to aggregate view counters for any ads without granular ad_impressions rows
    for (const item of advertiserAds) {
      const id = String(item.row.id || "");
      if (id && adsWithGranularImpressions.has(id)) continue;
      const fin = computeAdFinancials(item.row, item.src);
      if (fin.totalViews <= 0) continue;
      const eventTs = item.row.completed_at || item.row.created_at;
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
