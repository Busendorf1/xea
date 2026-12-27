import { computeHighlightFinancials } from "@/lib/admin/adminMarketMetrics";
import { findBucketIndexForTimestamp } from "@/lib/admin/adminTimeseriesDefs";
import { getPlatformDailyImpressionSeriesFromClickHouse } from "@/lib/clickhouse";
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

// Matches claim_ad_earning_atomic base mandatory focus window (20 + bonus_seconds)
const BASE_FOCUS_SECONDS = 20;
// Authoritative 82% earner / 18% platform revenue share (see adminMarketAggregators & adminMarketAudience)
const EARNER_REVENUE_SHARE = 0.82;
const HIGHLIGHT_ATW_FALLBACK_LIMIT = 2000;
const IMPRESSION_FALLBACK_ROW_LIMIT = 1000;

const CATEGORY_AD_TYPE_ALIASES: Record<string, string[]> = {
  business: ["business", "corporate", "general"],
  creator: ["creator", "creators", "creators_artist", "creators_and_artist", "artist"],
  product_sales: ["product", "product_sales", "products", "sales"],
  individual: ["individual", "personal"],
  government: ["government", "gov"],
  politics: ["politics", "political"],
};

function applyCategoryAdTypeFilter(q: any, normalizedCategory: string) {
  const aliases = CATEGORY_AD_TYPE_ALIASES[normalizedCategory];
  let filtered = q;
  if (typeof filtered?.eq === "function") {
    filtered = filtered.eq("is_admin_post", false);
  }
  if (aliases && aliases.length > 1 && typeof filtered?.in === "function") {
    return filtered.in("ad_type", aliases);
  }
  const single = aliases?.[0] || normalizedCategory;
  if (typeof filtered?.eq === "function") {
    return filtered.eq("ad_type", single);
  }
  return filtered;
}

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
      windowStartIso,
      undefined,
      HIGHLIGHT_ATW_FALLBACK_LIMIT,
      ctx.markDegraded ? { onError: ctx.markDegraded } : undefined
    );
    if (hlRows.length >= HIGHLIGHT_ATW_FALLBACK_LIMIT) {
      ctx.markTruncated?.();
    }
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

  // 1. ClickHouse-first path for platform-wide daily/weekly/monthly/yearly views
  const isCoarseGranularity =
    spec.granularity === "days" ||
    spec.granularity === "weeks" ||
    spec.granularity === "months" ||
    spec.granularity === "years";
  if (metric === "views" && !entityLower && !entityId && isCoarseGranularity) {
    const chDaily = await getPlatformDailyImpressionSeriesFromClickHouse(
      windowStartIso.slice(0, 10)
    ).catch(() => null);
    if (Array.isArray(chDaily) && chDaily.length > 0) {
      for (const row of chDaily) {
        const vCount = Math.max(0, Number(row.views || 0) + Number(row.mutual_views || 0));
        if (vCount <= 0) continue;
        const rowTs = `${row.event_date}T00:00:00.000Z`;
        const idx = findBucketIndexForTimestamp(spec, rowTs);
        if (idx < 0) continue;
        values[idx] += vCount;
        counts[idx] += vCount;
      }
      return;
    }
  }

  // 2. Indexed user_monetization_daily rollup fast path for per-user views on coarse granularities
  if (metric === "user_views_single" && entityLower && isCoarseGranularity) {
    const dailyRows = await safeBoundedQuery(
      dbClient,
      "user_monetization_daily",
      "user_email, day_date, clicks_count, time_spent_seconds, amount_earned_ngn",
      undefined,
      "day_date",
      windowStartIso.slice(0, 10),
      (q) => applyCaseInsensitiveEmailFilter(q, "user_email", entityLower),
      400
    );
    const matchingDaily = dailyRows.filter((r) => matchesEmail(r.user_email, entityLower));
    const totalDailyClicks = matchingDaily.reduce(
      (sum, row) => sum + Math.max(0, Number(row.clicks_count || 0)),
      0
    );
    if (totalDailyClicks > 0) {
      if (dailyRows.length >= 400) {
        ctx.markTruncated?.();
      }
      for (const row of matchingDaily) {
        const vCount = Math.max(0, Number(row.clicks_count || 0));
        if (vCount <= 0) continue;
        const rowTs = `${String(row.day_date || "").slice(0, 10)}T00:00:00.000Z`;
        trackEntityActivity(rowTs, vCount);
        const idx = findBucketIndexForTimestamp(spec, rowTs);
        if (idx < 0) continue;
        values[idx] += vCount;
        counts[idx] += vCount;
      }
      return;
    }
  }

  let categoryAdIds: string[] | null = null;
  if (isCategoryAtw && entityLower) {
    const canonicalCategory = normalizeAdCategory(entityLower);
    // Push ad_type + is_admin_post filters directly into SQL instead of pulling 10k rows into JS
    const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
    const [catActive, catCompleted] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "addsactive",
        "id, ad_type, is_admin_post, created_at",
        undefined,
        "created_at",
        null,
        (q) => applyCategoryAdTypeFilter(q, canonicalCategory),
        500,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "completed_ads",
        "id, ad_type, is_admin_post, created_at",
        undefined,
        "created_at",
        null,
        (q) => applyCategoryAdTypeFilter(q, canonicalCategory),
        500,
        qErrOpt
      ),
    ]);
    const matchedIds = new Set<string>();
    for (const r of [...catActive, ...catCompleted]) {
      if (r.is_admin_post) continue;
      if (normalizeAdCategory(r.ad_type) === canonicalCategory && r.id) {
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
          IMPRESSION_FALLBACK_ROW_LIMIT,
          ctx.markDegraded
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
          IMPRESSION_FALLBACK_ROW_LIMIT,
          { onError: ctx.markDegraded }
        );

  if (impRows.length >= IMPRESSION_FALLBACK_ROW_LIMIT) {
    // Bounded Postgres ad_impressions fallback truncated — flag so callers & cache never treat it as exact
    ctx.markTruncated?.();
  }

  const bucketFocusSecs = new Array<number>(spec.bucketCount).fill(0);
  const bucketWorth = new Array<number>(spec.bucketCount).fill(0);

  for (const imp of impRows) {
    if (isUserImpMetric && entityLower && !matchesEmail(imp.user_email, entityLower)) {
      continue;
    }
    const vCount = Math.max(1, Number(imp.view_count || 1));
    const rawFocusSecs = Number(imp.total_focus_seconds || 0);
    const focusSecs = rawFocusSecs > 0 ? rawFocusSecs : vCount * BASE_FOCUS_SECONDS;
    const earned = Math.max(0, Number(imp.total_earned || 0));
    const retained = Math.max(0, Number(imp.platform_retained_revenue || 0));
    const estEarnedWorth = earned > 0 ? round2(earned / EARNER_REVENUE_SHARE) : 0;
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
