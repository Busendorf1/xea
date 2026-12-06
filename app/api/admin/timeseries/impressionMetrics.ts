import { computeHighlightFinancials } from "@/lib/admin/adminMarketMetrics";
import { findBucketIndexForTimestamp } from "@/lib/admin/adminTimeseriesDefs";
import {
  HL_TS_FALLBACK_COLS,
  HL_TS_PRIMARY_COLS,
  applyCaseInsensitiveEmailFilter,
  getAttentionUnitSeconds,
  matchesEmail,
  normalizeAdCategory,
  queryImpressionsByAdIds,
  round2,
  safeBoundedQuery,
  type TimeseriesQueryContext,
} from "./queryHelpers";

export async function populateImpressionAndAttentionMetrics(
  ctx: TimeseriesQueryContext
): Promise<void> {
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

  // Views, unmonetized_revenue, attention_worth*, category_attention_worth, entity view/retained metrics
  const unitSecs = getAttentionUnitSeconds(metric);
  const isUserImpMetric =
    (metric === "user_views_single" || metric === "user_platform_retained") && Boolean(entityLower);
  const isCampaignImpMetric = metric === "campaign_views" && Boolean(entityId);
  const isCategoryAtw = metric === "category_attention_worth" && Boolean(entityLower);

  if (
    isCategoryAtw &&
    (entityLower === "highlights" || entityLower === "business_highlights")
  ) {
    const hlRows = await safeBoundedQuery(
      dbClient,
      "newsactive",
      HL_TS_PRIMARY_COLS,
      HL_TS_FALLBACK_COLS,
      "created_at",
      windowStartIso
    );
    for (const hl of hlRows) {
      const hFin = computeHighlightFinancials(hl);
      if (hFin.isAdminPost || hFin.spend <= 0) continue;
      trackEntityActivity(hl.created_at, hFin.spend);
      const idx = findBucketIndexForTimestamp(spec, hl.created_at);
      if (idx < 0) continue;
      values[idx] = round2(values[idx] + hFin.spend);
      counts[idx] += 1;
    }
    return;
  }

  let categoryAdIds: string[] | null = null;
  if (isCategoryAtw && entityLower) {
    const [catActive, catCompleted] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "addsactive",
        "id, ad_type, is_admin_post, created_at",
        undefined,
        "created_at",
        null,
        undefined,
        5000
      ),
      safeBoundedQuery(
        dbClient,
        "completed_ads",
        "id, ad_type, is_admin_post, created_at",
        undefined,
        "created_at",
        null,
        undefined,
        5000
      ),
    ]);
    const matchedIds = new Set<string>();
    for (const r of [...catActive, ...catCompleted]) {
      if (r.is_admin_post) continue;
      if (normalizeAdCategory(r.ad_type) === entityLower && r.id) {
        matchedIds.add(String(r.id));
      }
    }
    categoryAdIds = Array.from(matchedIds);
  }

  const impRows =
    categoryAdIds !== null
      ? await queryImpressionsByAdIds(
          dbClient,
          categoryAdIds,
          "ad_id, user_email, view_count, total_focus_seconds, total_earned, platform_retained_revenue, last_viewed_at",
          "ad_id, user_email, view_count, last_viewed_at",
          windowStartIso,
          20000
        )
      : await safeBoundedQuery(
          dbClient,
          "ad_impressions",
          "ad_id, user_email, view_count, total_focus_seconds, total_earned, platform_retained_revenue, last_viewed_at",
          "ad_id, user_email, view_count, last_viewed_at",
          "last_viewed_at",
          isUserImpMetric || isCampaignImpMetric ? null : windowStartIso,
          (q) => {
            if (isUserImpMetric && entityLower) {
              return applyCaseInsensitiveEmailFilter(q, "user_email", entityLower);
            }
            if (isCampaignImpMetric && entityId) {
              return q.eq("ad_id", entityId);
            }
            return q;
          },
          isUserImpMetric || isCampaignImpMetric ? 10000 : 20000
        );

  const bucketFocusSecs = new Array<number>(spec.bucketCount).fill(0);
  const bucketWorth = new Array<number>(spec.bucketCount).fill(0);

  for (const imp of impRows) {
    if (isUserImpMetric && entityLower && !matchesEmail(imp.user_email, entityLower)) {
      continue;
    }
    const vCount = Math.max(1, Number(imp.view_count || 1));
    const focusSecs = Math.max(vCount * 16, Number(imp.total_focus_seconds || 0));
    const earned = Math.max(0, Number(imp.total_earned || 0));
    const retained = Math.max(0, Number(imp.platform_retained_revenue || 0));
    const estEarnedWorth = earned > 0 ? round2(earned / 0.85) : 0;
    const impWorth = Math.max(estEarnedWorth + retained, retained);

    if (metric === "user_views_single" || metric === "campaign_views") {
      trackEntityActivity(imp.last_viewed_at, vCount);
    } else if (metric === "user_platform_retained") {
      trackEntityActivity(imp.last_viewed_at, retained);
    } else if (metric === "category_attention_worth") {
      trackEntityActivity(imp.last_viewed_at, impWorth);
    }

    const idx = findBucketIndexForTimestamp(spec, imp.last_viewed_at);
    if (idx < 0) continue;

    counts[idx] += vCount;
    bucketFocusSecs[idx] += focusSecs;
    bucketWorth[idx] = round2(bucketWorth[idx] + impWorth);

    if (metric === "views" || metric === "user_views_single" || metric === "campaign_views") {
      values[idx] += vCount;
    } else if (metric === "unmonetized_revenue" || metric === "user_platform_retained") {
      values[idx] = round2(values[idx] + retained);
    } else if (
      metric === "attention_worth" ||
      metric === "category_attention_worth"
    ) {
      values[idx] = round2(values[idx] + impWorth);
    }
  }

  if (unitSecs !== null) {
    // Compute rate per bucket in NGN / unitSecs, carrying forward baseline rate for smooth rate curve
    let baselineRate = 0;
    const sumWorth = bucketWorth.reduce((a, b) => a + b, 0);
    const sumSecs = bucketFocusSecs.reduce((a, b) => a + b, 0);
    if (sumSecs > 0 && sumWorth > 0) {
      baselineRate = round2((sumWorth / sumSecs) * unitSecs);
    } else {
      try {
        const sRes = await dbClient
          .from("admin_market_summary_rollup")
          .select("worth_per_second")
          .eq("id", 1)
          .maybeSingle();
        const wps = Number(sRes?.data?.worth_per_second || 0);
        if (!sRes?.error && wps > 0) {
          baselineRate = round2(wps * unitSecs);
        }
      } catch {}
    }

    let lastKnown = baselineRate;
    for (let i = 0; i < spec.bucketCount; i++) {
      if (bucketFocusSecs[i] > 0 && bucketWorth[i] > 0) {
        const rate = round2((bucketWorth[i] / bucketFocusSecs[i]) * unitSecs);
        values[i] = rate;
        lastKnown = rate;
      } else {
        values[i] = lastKnown;
      }
    }
  }
}
