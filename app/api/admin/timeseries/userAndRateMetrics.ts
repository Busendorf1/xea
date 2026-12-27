import {
  computeAdFinancials,
  computeHighlightFinancials,
  normalizeMarketCategorySlug,
} from "@/lib/admin/adminMarketMetrics";
import { getCanonicalHighlightFloorRateNgn, NGN_AD_RATES } from "@/lib/utils/currency";
import { findBucketIndexForTimestamp, parseTimestampUtcMs } from "@/lib/admin/adminTimeseriesDefs";
import {
  AD_TS_FALLBACK_COLS,
  AD_TS_PRIMARY_COLS,
  HL_TS_FALLBACK_COLS,
  HL_TS_PRIMARY_COLS,
  applyCaseInsensitiveEmailFilter,
  matchesEmail,
  round2,
  safeBoundedQuery,
  type TimeseriesQueryContext,
} from "./queryHelpers";

export async function populatePaymentAndUserMetrics(
  ctx: TimeseriesQueryContext
): Promise<boolean> {
  const {
    dbClient,
    metric,
    entityLower,
    spec,
    windowStartIso,
    values,
    counts,
    trackEntityActivity,
  } = ctx;

  if (
    metric === "user_earnings" ||
    metric === "user_earnings_single" ||
    metric === "platform_revenue" ||
    metric === "payouts"
  ) {
    const isSingleUser = metric === "user_earnings_single" && Boolean(entityLower);
    // Primary 500M+-safe path: aggregate directly in Postgres via date_trunc RPC
    if (typeof (dbClient as any)?.rpc === "function") {
      try {
        const { data: rpcData, error: rpcErr } = await (dbClient as any).rpc(
          "get_admin_timeseries_bucketed_atomic",
          {
            p_metric: metric,
            p_start: isSingleUser ? null : windowStartIso,
            p_granularity: spec.granularity,
            p_email: isSingleUser ? entityLower : null,
          }
        );
        if (!rpcErr && rpcData?.success && Array.isArray(rpcData.buckets)) {
          for (const b of rpcData.buckets) {
            const val = Math.max(0, Number(b?.value || 0));
            const cnt = Math.max(0, Number(b?.count || 0));
            trackEntityActivity(b?.bucket, val);
            const idx = findBucketIndexForTimestamp(spec, b?.bucket);
            if (idx < 0) continue;
            values[idx] = round2(values[idx] + val);
            counts[idx] += cnt;
          }
          return true;
        }
      } catch {}
    }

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
      isSingleUser ? null : windowStartIso,
      (q) => {
        let nq = q.in("type", types);
        if (isSingleUser && entityLower) {
          nq = applyCaseInsensitiveEmailFilter(nq, "user_email", entityLower);
        }
        return nq;
      },
      isSingleUser ? 1000 : 2500,
      ctx.markDegraded ? { onError: ctx.markDegraded } : undefined
    );
    const ratio15 = 0.18 / 0.82;
    for (const p of payRows) {
      if (isSingleUser && entityLower && !matchesEmail(p.user_email, entityLower)) continue;
      const st = String(p.status || "").toLowerCase();
      if (metric !== "payouts" && st !== "success") continue;
      if (
        metric === "payouts" &&
        !["success", "completed", "paid", "pending", "processing", "queued"].includes(st)
      ) {
        continue;
      }
      const amt = Math.max(0, Number(p.amount || 0));
      const val = metric === "platform_revenue" ? round2(amt * ratio15) : amt;
      trackEntityActivity(p.created_at, val);
      const idx = findBucketIndexForTimestamp(spec, p.created_at);
      if (idx < 0) continue;
      values[idx] = round2(values[idx] + val);
      counts[idx] += 1;
    }
    return true;
  }

  if (metric === "signups" || metric === "user_growth") {
    if (typeof (dbClient as any)?.rpc === "function") {
      try {
        const { data: rpcData, error: rpcErr } = await (dbClient as any).rpc(
          "get_admin_timeseries_bucketed_atomic",
          {
            p_metric: metric,
            p_start: windowStartIso,
            p_granularity: spec.granularity,
            p_email: null,
          }
        );
        if (!rpcErr && rpcData?.success && Array.isArray(rpcData.buckets)) {
          for (const b of rpcData.buckets) {
            const cnt = Math.max(0, Number(b?.count || 0));
            const idx = findBucketIndexForTimestamp(spec, b?.bucket);
            if (idx >= 0) {
              values[idx] += cnt;
              counts[idx] += cnt;
            }
          }
          if (metric === "user_growth") {
            const estTotal = Math.max(
              values.reduce((a, b) => a + b, 0),
              Number(rpcData.estimatedTotalUsers || 0)
            );
            const windowSum = values.reduce((a, b) => a + b, 0);
            let running = Math.max(0, estTotal - windowSum);
            for (let i = 0; i < values.length; i++) {
              running += values[i];
              values[i] = running;
            }
          }
          return true;
        }
      } catch {}
    }

    const userRows = await safeBoundedQuery(
      dbClient,
      "users",
      "created_at",
      undefined,
      "created_at",
      windowStartIso,
      undefined,
      20000,
      ctx.markDegraded ? { onError: ctx.markDegraded } : undefined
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
          .select("id", { count: "estimated", head: true });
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
    return true;
  }

  if (metric === "deactivations") {
    let evFailed = false;
    let deactFailed = false;
    let forfeitFailed = false;
    const [evRows, deactRows, forfeitRows] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "account_deactivation_events",
        "user_pseudonym, created_at",
        undefined,
        "created_at",
        windowStartIso,
        undefined,
        20000,
        { onError: () => { evFailed = true; } }
      ),
      safeBoundedQuery(
        dbClient,
        "deactivated_users",
        "email, deactivated_at",
        undefined,
        "deactivated_at",
        windowStartIso,
        undefined,
        20000,
        { onError: () => { deactFailed = true; } }
      ),
      safeBoundedQuery(
        dbClient,
        "forfeited_balances",
        "user_email, created_at",
        undefined,
        "created_at",
        windowStartIso,
        undefined,
        20000,
        { onError: () => { forfeitFailed = true; } }
      ),
    ]);

    if (evFailed || (evRows.length === 0 && (deactFailed || forfeitFailed))) {
      ctx.markDegraded?.();
    }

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

    // Use account_deactivation_events as primary authoritative source so the same
    // deactivation (pseudonym vs raw email across 3 tables) is never double/triple-counted.
    if (!evFailed && evRows.length > 0) {
      evRows.forEach((r, i) =>
        addDeact(r.created_at, String(r.user_pseudonym || i).trim().toLowerCase())
      );
    } else {
      deactRows.forEach((r, i) =>
        addDeact(r.deactivated_at, String(r.email || `d:${i}`).trim().toLowerCase())
      );
      forfeitRows.forEach((r, i) =>
        addDeact(r.created_at, String(r.user_email || `f:${i}`).trim().toLowerCase())
      );
    }
    return true;
  }

  if (metric === "invite_signups") {
    const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
    const [refRows, referredUsers] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "referrals",
        "referee_email, created_at",
        undefined,
        "created_at",
        windowStartIso,
        undefined,
        20000,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "users",
        "email, created_at, referred_by",
        undefined,
        "created_at",
        windowStartIso,
        (q) => (typeof q.not === "function" ? q.not("referred_by", "is", null) : q),
        20000,
        qErrOpt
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
    return true;
  }

  return false;
}

export async function populateMarketRateMetrics(
  ctx: TimeseriesQueryContext
): Promise<boolean> {
  const { dbClient, metric, entityLower, spec, windowStartIso, values, counts } = ctx;

  if (metric === "category_bid_rate" && entityLower) {
    const catSlug = normalizeMarketCategorySlug(entityLower);
    const floorRate =
      catSlug === "highlights"
        ? getCanonicalHighlightFloorRateNgn("Nigeria", "status")
        : NGN_AD_RATES[catSlug] ?? 25;
    const bucketMaxRate = new Array<number>(spec.bucketCount).fill(0);
    let baselineRate = floorRate;

    if (catSlug === "highlights") {
      const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
      const [bidHlRows, activeHlRows] = await Promise.all([
        safeBoundedQuery(
          dbClient,
          "bidded_highlights",
          "id, bid_price, campaign_days, created_at",
          "id, bid_price, created_at",
          "created_at",
          null,
          undefined,
          5000,
          qErrOpt
        ),
        safeBoundedQuery(
          dbClient,
          "newsactive",
          HL_TS_PRIMARY_COLS,
          HL_TS_FALLBACK_COLS,
          "created_at",
          null,
          undefined,
          5000,
          qErrOpt
        ),
      ]);
      const seenHl = new Set<string>();
      for (const row of [...bidHlRows, ...activeHlRows]) {
        if (row?.is_admin_post) continue;
        const id = String(row?.id || "");
        if (id) {
          if (seenHl.has(id)) continue;
          seenHl.add(id);
        }
        const days = Math.max(1, Number(row?.campaign_days || 1) || 1);
        const hFin = computeHighlightFinancials(row);
        if (!hFin.isBidded && !(Number(row?.bid_price || 0) > 0)) continue;
        const rate = Math.max(
          floorRate,
          Number(row?.bid_price || 0) || round2(hFin.spend / days)
        );
        const idx = findBucketIndexForTimestamp(spec, row?.created_at);
        if (idx >= 0) {
          bucketMaxRate[idx] = Math.max(bucketMaxRate[idx], rate);
          counts[idx] += 1;
        } else {
          const ms = parseTimestampUtcMs(row?.created_at);
          if (Number.isFinite(ms) && ms < spec.windowStartMs) {
            baselineRate = Math.max(baselineRate, rate);
          }
        }
      }
    } else {
      const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
      const [bidAdRows, activeAdRows, completedAdRows] = await Promise.all([
        safeBoundedQuery(
          dbClient,
          "bidded_ads",
          "id, ad_id, industry, bid_price, is_active, created_at",
          "id, industry, bid_price, created_at",
          "created_at",
          null,
          undefined,
          5000,
          qErrOpt
        ),
        safeBoundedQuery(
          dbClient,
          "addsactive",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "created_at",
          null,
          undefined,
          5000,
          qErrOpt
        ),
        safeBoundedQuery(
          dbClient,
          "completed_ads",
          AD_TS_PRIMARY_COLS,
          AD_TS_FALLBACK_COLS,
          "completed_at",
          windowStartIso,
          undefined,
          5000,
          qErrOpt
        ),
      ]);

      const seenAdIds = new Set<string>();
      for (const bRow of bidAdRows) {
        if (normalizeMarketCategorySlug(bRow?.industry) !== catSlug) continue;
        const adId = String(bRow?.ad_id || bRow?.id || "");
        if (adId) seenAdIds.add(adId);
        const rate = Math.max(floorRate, Number(bRow?.bid_price || 0) || floorRate);
        const idx = findBucketIndexForTimestamp(spec, bRow?.created_at);
        if (idx >= 0) {
          bucketMaxRate[idx] = Math.max(bucketMaxRate[idx], rate);
          counts[idx] += 1;
        } else if (bRow?.is_active !== false) {
          const ms = parseTimestampUtcMs(bRow?.created_at);
          if (Number.isFinite(ms) && ms < spec.windowStartMs) {
            baselineRate = Math.max(baselineRate, rate);
          }
        }
      }

      const taggedAds = [
        ...activeAdRows.map((row) => ({ row, src: "addsactive" as const })),
        ...completedAdRows.map((row) => ({ row, src: "completed_ads" as const })),
      ];
      for (const { row: adRow, src } of taggedAds) {
        if (adRow?.is_admin_post) continue;
        if (normalizeMarketCategorySlug(adRow?.ad_type) !== catSlug) continue;
        const adId = String(adRow?.id || "");
        if (adId && seenAdIds.has(adId)) continue;
        if (adId) seenAdIds.add(adId);
        const fin = computeAdFinancials(adRow, src);
        if (!fin.isBidded && !(fin.bidPrice > 0)) continue;
        const rate = Math.max(floorRate, fin.bidPrice || fin.costPerImpression || floorRate);
        const ts =
          src === "completed_ads"
            ? adRow?.completed_at || adRow?.created_at
            : adRow?.created_at || adRow?.completed_at;
        const idx = findBucketIndexForTimestamp(spec, ts);
        if (idx >= 0) {
          bucketMaxRate[idx] = Math.max(bucketMaxRate[idx], rate);
          counts[idx] += 1;
        } else if (fin.status !== "concluded") {
          const ms = parseTimestampUtcMs(ts);
          if (Number.isFinite(ms) && ms < spec.windowStartMs) {
            baselineRate = Math.max(baselineRate, rate);
          }
        }
      }

      if (baselineRate === floorRate && typeof dbClient?.rpc === "function") {
        try {
          const { data: rpcRates } = await dbClient.rpc("get_industry_attention_prices");
          if (Array.isArray(rpcRates)) {
            const match = rpcRates.find(
              (r: any) => normalizeMarketCategorySlug(r?.industry_name) === catSlug
            );
            const rpcHighest = Number(match?.highest_bid || 0);
            if (Number(match?.total_active_bids || 0) > 0 && rpcHighest > floorRate) {
              baselineRate = round2(rpcHighest);
            }
          }
        } catch {}
      }
    }

    let lastKnown = round2(baselineRate);
    for (let i = 0; i < spec.bucketCount; i++) {
      if (bucketMaxRate[i] > 0) {
        lastKnown = round2(bucketMaxRate[i]);
      }
      values[i] = lastKnown;
    }
    return true;
  }

  if (metric === "highlight_boost_rate") {
    const floorRate = getCanonicalHighlightFloorRateNgn("Nigeria", "status");
    const bucketHlSum = new Array<number>(spec.bucketCount).fill(0);
    const bucketHlCnt = new Array<number>(spec.bucketCount).fill(0);
    const bucketAdBoostSum = new Array<number>(spec.bucketCount).fill(0);
    const bucketAdBoostCnt = new Array<number>(spec.bucketCount).fill(0);
    let baselineSum = 0;
    let baselineCnt = 0;

    const qErrOpt = ctx.markDegraded ? { onError: ctx.markDegraded } : undefined;
    const [activeHlRows, pendingHlRows, activeBoostAdRows] = await Promise.all([
      safeBoundedQuery(
        dbClient,
        "newsactive",
        HL_TS_PRIMARY_COLS,
        HL_TS_FALLBACK_COLS,
        "created_at",
        null,
        undefined,
        5000,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "news",
        HL_TS_PRIMARY_COLS,
        HL_TS_FALLBACK_COLS,
        "created_at",
        windowStartIso,
        undefined,
        2000,
        qErrOpt
      ),
      safeBoundedQuery(
        dbClient,
        "addsactive",
        AD_TS_PRIMARY_COLS,
        AD_TS_FALLBACK_COLS,
        "created_at",
        windowStartIso,
        undefined,
        5000,
        qErrOpt
      ),
    ]);

    const seenHlIds = new Set<string>();
    for (const hl of [...activeHlRows, ...pendingHlRows]) {
      const id = String(hl?.id || "");
      if (id) {
        if (seenHlIds.has(id)) continue;
        seenHlIds.add(id);
      }
      const hFin = computeHighlightFinancials(hl);
      if (hFin.isAdminPost) continue;
      const days = Math.max(1, Number(hl?.campaign_days || 1) || 1);
      const rate = round2(Math.max(floorRate, hFin.spend / days));
      const idx = findBucketIndexForTimestamp(spec, hl?.created_at);
      if (idx >= 0) {
        bucketHlSum[idx] += rate;
        bucketHlCnt[idx] += 1;
        counts[idx] += 1;
      } else {
        const ms = parseTimestampUtcMs(hl?.created_at);
        if (Number.isFinite(ms) && ms < spec.windowStartMs) {
          baselineSum += rate;
          baselineCnt += 1;
        }
      }
    }

    for (const ad of activeBoostAdRows) {
      if (ad?.is_admin_post) continue;
      const fin = computeAdFinancials(ad, "addsactive");
      if (fin.boostedAmount <= 0) continue;
      const idx = findBucketIndexForTimestamp(spec, ad?.created_at);
      if (idx >= 0) {
        let days = Number(ad?.campaign_days || 0);
        if (!(days > 0) && ad?.completed_at && ad?.created_at) {
          const cMs = parseTimestampUtcMs(ad.created_at);
          const eMs = parseTimestampUtcMs(ad.completed_at);
          if (Number.isFinite(cMs) && Number.isFinite(eMs) && eMs > cMs) {
            days = Math.ceil((eMs - cMs) / 86_400_000);
          }
        }
        const safeDays = Math.max(1, Number.isFinite(days) && days > 0 ? days : 1);
        bucketAdBoostSum[idx] += round2(floorRate + fin.boostedAmount / safeDays);
        bucketAdBoostCnt[idx] += 1;
        counts[idx] += 1;
      }
    }

    let lastKnown = baselineCnt > 0 ? round2(baselineSum / baselineCnt) : floorRate;
    for (let i = 0; i < spec.bucketCount; i++) {
      if (bucketHlCnt[i] > 0) {
        lastKnown = round2(bucketHlSum[i] / bucketHlCnt[i]);
      } else if (bucketAdBoostCnt[i] > 0) {
        lastKnown = round2(bucketAdBoostSum[i] / bucketAdBoostCnt[i]);
      }
      values[i] = lastKnown;
    }
    return true;
  }

  return false;
}
