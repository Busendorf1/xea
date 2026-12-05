import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { computeAdFinancials, computeHighlightFinancials } from "@/lib/admin/adminMarketMetrics";
import {
  buildEmptyTimeBuckets,
  computeSeriesStats,
  findBucketIndexForTimestamp,
  getMetricDisplayTitle,
  getMetricValueUnit,
  GRANULARITY_OPTIONS,
  type StockSeriesPoint,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import { readLiveRedisTicks } from "@/lib/admin/timeseriesBuffer";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const VALID_GRANULARITIES = new Set<string>(GRANULARITY_OPTIONS.map((g) => g.id));
const DB_GRANULARITY_MAP: Record<TimeseriesGranularity, string> = {
  seconds: "minute",
  minutes: "minute",
  hours: "hour",
  days: "day",
  weeks: "week",
  months: "month",
  years: "year",
};

const L1_TS_CACHE = new Map<string, { payload: TimeseriesResponse; expiresAt: number }>();

function getCacheTtlMs(g: TimeseriesGranularity): number {
  if (g === "seconds") return 2000;
  if (g === "minutes") return 8000;
  return 25000;
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function normalizeAdCategory(raw: unknown): string {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "business" || s === "corporate" || s === "general") return "business";
  if (["creator", "creators", "creators_artist", "creators_and_artist", "artist"].includes(s)) {
    return "creator";
  }
  if (["product", "product_sales", "products", "sales"].includes(s)) return "product_sales";
  if (s === "individual" || s === "personal") return "individual";
  if (s === "government" || s === "gov") return "government";
  if (s === "politics" || s === "political") return "politics";
  return s || "business";
}

function getAttentionUnitSeconds(metric: TimeseriesMetricKey): number | null {
  switch (metric) {
    case "attention_worth_1":
    case "attention_worth_16s":
      return 16;
    case "attention_worth_60s":
      return 60;
    case "attention_worth_1h":
      return 3600;
    case "attention_worth_1d":
      return 86400;
    case "attention_worth_1w":
      return 604800;
    case "attention_worth_1m":
      return 2592000;
    default:
      return null;
  }
}

async function safeBoundedQuery(
  dbClient: any,
  table: string,
  selectPrimary: string,
  selectFallback: string | undefined,
  tsCol: string,
  windowStartIso: string,
  extraFilter?: (q: any) => any
): Promise<Array<Record<string, any>>> {
  if (!dbClient || typeof dbClient.from !== "function") return [];
  const runSelect = async (cols: string) => {
    let q = dbClient.from(table).select(cols);
    if (typeof q.gte === "function") {
      q = q.gte(tsCol, windowStartIso);
    }
    if (extraFilter) q = extraFilter(q);
    if (typeof q.order === "function") q = q.order(tsCol, { ascending: false });
    if (typeof q.limit === "function") q = q.limit(20000);
    return q;
  };
  try {
    let res = await runSelect(selectPrimary);
    if (
      res?.error &&
      selectFallback &&
      (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
    ) {
      res = await runSelect(selectFallback);
    }
    if (res?.error || !Array.isArray(res?.data)) return [];
    return res.data;
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const sp = req.nextUrl.searchParams;
    const metric = (String(sp.get("metric") || "gdp").trim() || "gdp") as TimeseriesMetricKey;
    const rawGranularity = String(sp.get("granularity") || "days").trim().toLowerCase();
    const granularity: TimeseriesGranularity = VALID_GRANULARITIES.has(rawGranularity)
      ? (rawGranularity as TimeseriesGranularity)
      : "days";
    const entityId = sp.get("entityId") ? String(sp.get("entityId")).trim() : null;
    const fresh = sp.get("fresh") === "true";

    const cacheKey = `ts:${metric}:${granularity}:${entityId || "global"}`;
    const nowMs = Date.now();
    const ttlMs = getCacheTtlMs(granularity);

    if (!fresh) {
      const l1 = L1_TS_CACHE.get(cacheKey);
      if (l1 && nowMs < l1.expiresAt) {
        return NextResponse.json(l1.payload, { headers: NO_STORE_HEADERS });
      }
      if (isRedisReady() && granularity !== "seconds") {
        try {
          const cached = await redisConnection.get(`admin:${cacheKey}`);
          if (cached) {
            const parsed = JSON.parse(cached) as TimeseriesResponse;
            L1_TS_CACHE.set(cacheKey, { payload: parsed, expiresAt: nowMs + ttlMs });
            return NextResponse.json(parsed, { headers: NO_STORE_HEADERS });
          }
        } catch {}
      }
    }

    const dbClient = supabaseReadOnly || supabaseAdmin;
    const spec = buildEmptyTimeBuckets(granularity, nowMs);
    const windowStartIso = new Date(spec.windowStartMs).toISOString();
    const values = new Array<number>(spec.bucketCount).fill(0);
    const counts = new Array<number>(spec.bucketCount).fill(0);

    // 1. Optional pre-aggregated rollup bucket check for global historical metrics (hours..years)
    let usedRollupBuckets = false;
    if (!entityId && granularity !== "seconds") {
      try {
        const dbGran = DB_GRANULARITY_MAP[granularity];
        const bRes = await dbClient
          .from("admin_timeseries_buckets")
          .select("bucket_start, value, sample_count")
          .eq("metric_key", metric)
          .eq("granularity", dbGran)
          .gte("bucket_start", windowStartIso)
          .order("bucket_start", { ascending: true })
          .limit(200);
        if (!bRes?.error && Array.isArray(bRes?.data) && bRes.data.length > 0) {
          usedRollupBuckets = true;
          for (const row of bRes.data) {
            const idx = findBucketIndexForTimestamp(spec, row.bucket_start);
            if (idx >= 0) {
              values[idx] = round2(values[idx] + Number(row.value || 0));
              counts[idx] += Math.max(0, Number(row.sample_count || 0));
            }
          }
        }
      } catch {}
    }

    const entityLower = entityId ? entityId.toLowerCase() : null;

    if (!usedRollupBuckets) {
      // 2. Metric-specific bounded indexed time-window queries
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
        const adFilter = (q: any) => {
          if (metric === "campaign_spend" && entityId) return q.eq("id", entityId);
          if ((metric === "advertiser_spend" || metric === "advertiser_ads_count") && entityLower) {
            return q.eq("user_email", entityLower);
          }
          return q;
        };

        const [activeRows, completedRows] = await Promise.all([
          safeBoundedQuery(
            dbClient,
            "addsactive",
            "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, seen, impression_count, created_at, completed_at",
            "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, created_at, completed_at",
            "created_at",
            windowStartIso,
            adFilter
          ),
          safeBoundedQuery(
            dbClient,
            "completed_ads",
            "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, seen, impression_count, created_at, completed_at",
            "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, created_at, completed_at",
            "created_at",
            windowStartIso,
            adFilter
          ),
        ]);

        const seenIds = new Set<string>();
        const allAds: Array<{ row: Record<string, any>; src: string }> = [];
        for (const r of activeRows) {
          const id = String(r.id || "");
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            allAds.push({ row: r, src: "addsactive" });
          }
        }
        for (const r of completedRows) {
          const id = String(r.id || "");
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            allAds.push({ row: r, src: "completed_ads" });
          }
        }

        for (const item of allAds) {
          const fin = computeAdFinancials(item.row, item.src);
          if (fin.isAdminPost) continue;
          if (metric === "category_spend" && entityLower && entityLower !== "business_highlights") {
            if (normalizeAdCategory(fin.adType) !== entityLower) continue;
          }
          const idx = findBucketIndexForTimestamp(spec, item.row.created_at);
          if (idx < 0) continue;

          if (metric === "ads_count" || metric === "advertiser_ads_count") {
            values[idx] += 1;
            counts[idx] += 1;
          } else if (metric === "circulation") {
            values[idx] = round2(values[idx] + fin.remainingCirculation);
            counts[idx] += 1;
          } else if (metric === "bidding_pool") {
            if (fin.isBidded) {
              values[idx] = round2(values[idx] + fin.baseBudget);
              counts[idx] += 1;
            }
          } else if (metric === "boosted_pool") {
            if (fin.boostedAmount > 0) {
              values[idx] = round2(values[idx] + fin.boostedAmount);
              counts[idx] += 1;
            }
          } else if (metric === "bid_and_boost_pool") {
            const part = (fin.isBidded ? fin.baseBudget : 0) + fin.boostedAmount;
            if (part > 0) {
              values[idx] = round2(values[idx] + part);
              counts[idx] += 1;
            }
          } else {
            values[idx] = round2(values[idx] + fin.totalBudget);
            counts[idx] += 1;
          }
        }

        // Also include Highlights in GDP / bidding / boost pools when applicable
        if (
          metric === "gdp" ||
          metric === "bidding_pool" ||
          metric === "boosted_pool" ||
          metric === "bid_and_boost_pool" ||
          (metric === "category_spend" && entityLower === "business_highlights")
        ) {
          const hlRows = await safeBoundedQuery(
            dbClient,
            "newsactive",
            "id, user_email, is_admin_post, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, created_at",
            "id, user_email, is_admin_post, bid_price, total_cost, campaign_days, created_at",
            "created_at",
            windowStartIso
          );
          for (const hl of hlRows) {
            const hFin = computeHighlightFinancials(hl);
            if (hFin.isAdminPost) continue;
            const idx = findBucketIndexForTimestamp(spec, hl.created_at);
            if (idx < 0) continue;
            if (metric === "bidding_pool") {
              if (hFin.isBidded) {
                values[idx] = round2(values[idx] + hFin.baseSpend);
                counts[idx] += 1;
              }
            } else if (metric === "boosted_pool") {
              if (hFin.boostedSpend > 0) {
                values[idx] = round2(values[idx] + hFin.boostedSpend);
                counts[idx] += 1;
              }
            } else if (metric === "bid_and_boost_pool") {
              const part = (hFin.isBidded ? hFin.baseSpend : 0) + hFin.boostedSpend;
              if (part > 0) {
                values[idx] = round2(values[idx] + part);
                counts[idx] += 1;
              }
            } else {
              values[idx] = round2(values[idx] + hFin.spend);
              counts[idx] += 1;
            }
          }
        }
      } else if (
        metric === "highlights_spend" ||
        metric === "highlights_count" ||
        metric === "advertiser_highlights_count"
      ) {
        const hlRows = await safeBoundedQuery(
          dbClient,
          "newsactive",
          "id, user_email, is_admin_post, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, created_at",
          "id, user_email, is_admin_post, bid_price, total_cost, campaign_days, created_at",
          "created_at",
          windowStartIso,
          metric === "advertiser_highlights_count" && entityLower
            ? (q) => q.eq("user_email", entityLower)
            : undefined
        );
        for (const hl of hlRows) {
          const hFin = computeHighlightFinancials(hl);
          if (hFin.isAdminPost) continue;
          const idx = findBucketIndexForTimestamp(spec, hl.created_at);
          if (idx < 0) continue;
          if (metric === "highlights_spend") {
            values[idx] = round2(values[idx] + hFin.spend);
          } else {
            values[idx] += 1;
          }
          counts[idx] += 1;
        }
      } else if (
        metric === "user_earnings" ||
        metric === "user_earnings_single" ||
        metric === "platform_revenue" ||
        metric === "payouts"
      ) {
        const types =
          metric === "payouts"
            ? ["withdrawal"]
            : ["earning", "earn", "ad_earning", "poll_earning"];
        const payRows = await safeBoundedQuery(
          dbClient,
          "payments",
          "amount, status, type, user_email, created_at",
          undefined,
          "created_at",
          windowStartIso,
          (q) => {
            let nq = q.in("type", types);
            if (metric === "user_earnings_single" && entityLower) {
              nq = nq.eq("user_email", entityLower);
            }
            return nq;
          }
        );
        const ratio15 = 0.15 / 0.85;
        for (const p of payRows) {
          const st = String(p.status || "").toLowerCase();
          if (metric !== "payouts" && st !== "success") continue;
          if (
            metric === "payouts" &&
            !["success", "completed", "paid", "pending", "processing", "queued"].includes(st)
          ) {
            continue;
          }
          const amt = Math.max(0, Number(p.amount || 0));
          const idx = findBucketIndexForTimestamp(spec, p.created_at);
          if (idx < 0) continue;
          const val = metric === "platform_revenue" ? round2(amt * ratio15) : amt;
          values[idx] = round2(values[idx] + val);
          counts[idx] += 1;
        }
      } else if (metric === "signups" || metric === "user_growth") {
        const userRows = await safeBoundedQuery(
          dbClient,
          "users",
          "created_at",
          undefined,
          "created_at",
          windowStartIso
        );
        for (const u of userRows) {
          const idx = findBucketIndexForTimestamp(spec, u.created_at);
          if (idx >= 0) {
            values[idx] += 1;
            counts[idx] += 1;
          }
        }
        if (metric === "user_growth") {
          let totalUsers = userRows.length;
          try {
            const cntRes = await dbClient
              .from("users")
              .select("id", { count: "exact", head: true });
            if (!cntRes?.error && typeof cntRes?.count === "number") {
              totalUsers = Math.max(totalUsers, cntRes.count);
            }
          } catch {}
          const windowSum = values.reduce((a, b) => a + b, 0);
          let running = Math.max(0, totalUsers - windowSum);
          for (let i = 0; i < values.length; i++) {
            running += values[i];
            values[i] = running;
          }
        }
      } else if (metric === "deactivations") {
        const [evRows, deactRows, forfeitRows] = await Promise.all([
          safeBoundedQuery(
            dbClient,
            "account_deactivation_events",
            "user_pseudonym, created_at",
            undefined,
            "created_at",
            windowStartIso
          ),
          safeBoundedQuery(
            dbClient,
            "deactivated_users",
            "email, deactivated_at",
            undefined,
            "deactivated_at",
            windowStartIso
          ),
          safeBoundedQuery(
            dbClient,
            "forfeited_balances",
            "user_email, created_at",
            undefined,
            "created_at",
            windowStartIso
          ),
        ]);

        const seenEvents = new Set<string>();
        const addDeact = (ts: string, tag: string) => {
          const idx = findBucketIndexForTimestamp(spec, ts);
          if (idx < 0) return;
          const dedupKey = `${idx}:${tag}`;
          if (seenEvents.has(dedupKey)) return;
          seenEvents.add(dedupKey);
          values[idx] += 1;
          counts[idx] += 1;
        };

        evRows.forEach((r, i) => addDeact(r.created_at, String(r.user_pseudonym || i)));
        deactRows.forEach((r, i) => addDeact(r.deactivated_at, String(r.email || i)));
        forfeitRows.forEach((r, i) => addDeact(r.created_at, `f:${r.user_email || i}`));
      } else if (metric === "invite_signups") {
        const [refRows, referredUsers] = await Promise.all([
          safeBoundedQuery(
            dbClient,
            "referrals",
            "referee_email, created_at",
            undefined,
            "created_at",
            windowStartIso
          ),
          safeBoundedQuery(
            dbClient,
            "users",
            "email, created_at, referred_by",
            undefined,
            "created_at",
            windowStartIso
          ),
        ]);
        const seenRef = new Set<string>();
        for (const r of refRows) {
          const idx = findBucketIndexForTimestamp(spec, r.created_at);
          if (idx < 0) continue;
          const k = String(r.referee_email || r.created_at);
          if (seenRef.has(k)) continue;
          seenRef.add(k);
          values[idx] += 1;
          counts[idx] += 1;
        }
        for (const u of referredUsers) {
          if (!u.referred_by) continue;
          const idx = findBucketIndexForTimestamp(spec, u.created_at);
          if (idx < 0) continue;
          const k = String(u.email || u.created_at);
          if (seenRef.has(k)) continue;
          seenRef.add(k);
          values[idx] += 1;
          counts[idx] += 1;
        }
      } else {
        // Views, unmonetized_revenue, attention_worth*, category_attention_worth, entity view/retained metrics
        const unitSecs = getAttentionUnitSeconds(metric);
        const impRows = await safeBoundedQuery(
          dbClient,
          "ad_impressions",
          "ad_id, user_email, view_count, total_focus_seconds, total_earned, platform_retained_revenue, last_viewed_at",
          "ad_id, user_email, view_count, last_viewed_at",
          "last_viewed_at",
          windowStartIso,
          (q) => {
            if ((metric === "user_views_single" || metric === "user_platform_retained") && entityLower) {
              return q.eq("user_email", entityLower);
            }
            if (metric === "campaign_views" && entityId) {
              return q.eq("ad_id", entityId);
            }
            return q;
          }
        );

        const bucketFocusSecs = new Array<number>(spec.bucketCount).fill(0);
        const bucketWorth = new Array<number>(spec.bucketCount).fill(0);

        for (const imp of impRows) {
          const idx = findBucketIndexForTimestamp(spec, imp.last_viewed_at);
          if (idx < 0) continue;
          const vCount = Math.max(1, Number(imp.view_count || 1));
          const focusSecs = Math.max(vCount * 16, Number(imp.total_focus_seconds || 0));
          const earned = Math.max(0, Number(imp.total_earned || 0));
          const retained = Math.max(0, Number(imp.platform_retained_revenue || 0));
          const estEarnedWorth = earned > 0 ? round2(earned / 0.85) : 0;
          const impWorth = Math.max(estEarnedWorth + retained, retained);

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
          // Compute rate per bucket in NGN / unitSecs, carrying forward baseline rate for smooth ticker curve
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
    }

    // 3. Overlay live Redis high-resolution ticks for seconds/minutes views
    if (!entityId && (granularity === "seconds" || granularity === "minutes")) {
      const tickKey =
        metric === "deactivations" || metric === "views" || metric === "unmonetized_revenue"
          ? metric
          : null;
      if (tickKey) {
        const ticks = await readLiveRedisTicks(tickKey, granularity);
        for (const [bucketMsStr, deltaVal] of Object.entries(ticks)) {
          const idx = findBucketIndexForTimestamp(spec, Number(bucketMsStr));
          if (idx >= 0) {
            values[idx] = round2(Math.max(values[idx], deltaVal));
            counts[idx] = Math.max(counts[idx], Math.round(deltaVal));
          }
        }
      }
    }

    const points: StockSeriesPoint[] = spec.buckets.map((b, i) => ({
      ts: b.ts,
      label: b.label,
      value: round2(values[i]),
      count: counts[i],
    }));

    const stats = computeSeriesStats(points);
    const payload: TimeseriesResponse = {
      success: true,
      metric,
      granularity,
      entityId,
      unit: getMetricValueUnit(metric),
      title: getMetricDisplayTitle(metric, entityId),
      ...stats,
      points,
      generatedAt: new Date(nowMs).toISOString(),
    };

    L1_TS_CACHE.set(cacheKey, { payload, expiresAt: nowMs + ttlMs });
    if (isRedisReady() && granularity !== "seconds") {
      redisConnection
        .set(`admin:${cacheKey}`, JSON.stringify(payload), "EX", Math.ceil(ttlMs / 1000))
        .catch(() => {});
    }

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Error in GET /api/admin/timeseries:", err);
    return NextResponse.json(
      { error: "Failed to load timeseries metrics" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
