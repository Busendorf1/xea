import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

const VALID_RANGES = new Set(["1H", "24H", "7D", "30D", "1Y", "ALL"]);
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BASE_MONETIZED_SHARE = 0.492;
const ANALYTICS_CACHE_TTL_SEC = 25; // Matches Web L2_REDIS_TTL_SECONDS for shared cache key

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function isMonetizedFlagEdge(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === "string") {
    const n = val.trim().toLowerCase();
    return n === "true" || n === "yes" || n === "1" || n === "t";
  }
  return false;
}

function buildBuckets(range: string, nowMs: number) {
  const buckets: Array<{ startMs: number; endMs: number; ts: string; label: string }> = [];
  if (range === "1H") {
    const step = 60_000;
    const end = Math.floor(nowMs / step) * step;
    const start = end - 59 * step;
    for (let i = 0; i < 60; i++) {
      const s = start + i * step;
      const d = new Date(s);
      buckets.push({ startMs: s, endMs: s + step, ts: d.toISOString(), label: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}` });
    }
    return { step, windowStartMs: start, buckets };
  }
  if (range === "24H") {
    const step = 3_600_000;
    const end = Math.floor(nowMs / step) * step;
    const start = end - 23 * step;
    for (let i = 0; i < 24; i++) {
      const s = start + i * step;
      const d = new Date(s);
      buckets.push({ startMs: s, endMs: s + step, ts: d.toISOString(), label: `${pad2(d.getUTCHours())}:00` });
    }
    return { step, windowStartMs: start, buckets };
  }
  if (range === "7D" || range === "30D") {
    const step = 86_400_000;
    const count = range === "7D" ? 7 : 30;
    const dNow = new Date(nowMs);
    const end = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth(), dNow.getUTCDate());
    const start = end - (count - 1) * step;
    for (let i = 0; i < count; i++) {
      const s = start + i * step;
      const d = new Date(s);
      buckets.push({ startMs: s, endMs: s + step, ts: d.toISOString(), label: `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}` });
    }
    return { step, windowStartMs: start, buckets };
  }
  if (range === "1Y") {
    const dNow = new Date(nowMs);
    const y = dNow.getUTCFullYear();
    const m = dNow.getUTCMonth();
    for (let i = 11; i >= 0; i--) {
      const s = Date.UTC(y, m - i, 1);
      const e = Date.UTC(y, m - i + 1, 1);
      const d = new Date(s);
      buckets.push({ startMs: s, endMs: e, ts: d.toISOString(), label: `${MONTH_NAMES[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(-2)}` });
    }
    return { step: 30 * 86_400_000, windowStartMs: buckets[0].startMs, buckets };
  }
  const curYear = new Date(nowMs).getUTCFullYear();
  for (let i = 4; i >= 0; i--) {
    const y = curYear - i;
    const s = Date.UTC(y, 0, 1);
    const e = Date.UTC(y + 1, 0, 1);
    buckets.push({ startMs: s, endMs: e, ts: new Date(s).toISOString(), label: String(y) });
  }
  return { step: 365 * 86_400_000, windowStartMs: buckets[0].startMs, buckets };
}

function findIdx(range: string, spec: ReturnType<typeof buildBuckets>, rawTs: unknown): number {
  const ms = rawTs ? Date.parse(String(rawTs)) : NaN;
  if (!Number.isFinite(ms)) return -1;
  const n = spec.buckets.length;
  if (ms >= spec.buckets[n - 1].endMs) return -1;
  if (ms < spec.windowStartMs) return range === "ALL" ? 0 : -1;
  if (range !== "1Y" && range !== "ALL") {
    const idx = Math.floor((ms - spec.windowStartMs) / spec.step);
    return idx >= 0 && idx < n ? idx : -1;
  }
  for (let i = 0; i < n; i++) {
    if (ms >= spec.buckets[i].startMs && ms < spec.buckets[i].endMs) return i;
  }
  return -1;
}

// deno-lint-ignore no-explicit-any
async function safeArr(promise: Promise<any>): Promise<Array<Record<string, any>>> {
  try {
    const res = await promise;
    return !res?.error && Array.isArray(res?.data) ? res.data : [];
  } catch {
    return [];
  }
}

function nextUtcDayStartIso(dayStr: string): string {
  const ms = Date.parse(`${dayStr}T00:00:00.000Z`);
  return new Date(ms + 86_400_000).toISOString();
}

export async function handleGetMonetizationAnalyticsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const emailLower = String(cleanEmail || "").trim().toLowerCase();
  const rl = await checkEdgeRateLimit(`monetize_analytics:${emailLower}`, 60, 60);
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }
  const rawRange = String(body?.range || "7D").trim().toUpperCase();
  const range = VALID_RANGES.has(rawRange) ? rawRange : "7D";
  const skipCache =
    body?.forceRefresh === true ||
    body?.forceRefresh === "1" ||
    body?.forceRefresh === "true" ||
    body?.refresh === true ||
    body?.refresh === "1" ||
    body?.refresh === "true";
  const cacheKey = `monetize:analytics:v1:${emailLower}:${range}`;

  if (!skipCache) {
    try {
      const cachedRes = await upstashPipeline([["GET", cacheKey]], 1200).catch(() => null);
      const rawCached = cachedRes?.[0]?.result;
      if (typeof rawCached === "string" && rawCached) {
        const parsed = JSON.parse(rawCached);
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.success === true &&
          parsed.range === range &&
          Array.isArray(parsed.points)
        ) {
          return jsonResponse(parsed);
        }
      }
    } catch {
      // Graceful fallback when Redis is unavailable or cached JSON is malformed
    }
  }

  const nowMs = Date.now();
  const spec = buildBuckets(range, nowMs);
  const windowStartIso = range === "ALL" ? null : new Date(spec.windowStartMs).toISOString();
  const windowStartDay = windowStartIso ? windowStartIso.slice(0, 10) : null;

  // For multi-day ranges, read compact O(days) rollup rows from user_monetization_daily first.
  // Pre-migration historical users with 0 rows fall back cleanly; partial transition-day rows
  // blend strictly disjoint raw history `< earliestRollupDayT00:00:00.000Z` with zero double-count.
  const rollupLimit = range === "ALL" ? 2000 : 400;
  let rollupQ = supabase
    .from("user_monetization_daily")
    .select("user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn")
    .eq("user_email", emailLower)
    .order("day_date", { ascending: false })
    .limit(rollupLimit);
  if (windowStartDay) {
    rollupQ = rollupQ.gte("day_date", windowStartDay);
  }

  const fetchUserRowWithAdmin = async () => {
    const primary = await supabase
      .from("users")
      .select("id, email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, is_admin")
      .eq("email", emailLower)
      .limit(2);
    if (
      primary?.error &&
      (String((primary.error as { code?: unknown }).code || "") === "42703" ||
        String((primary.error as { code?: unknown }).code || "") === "PGRST204")
    ) {
      return supabase
        .from("users")
        .select("id, email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate")
        .eq("email", emailLower)
        .limit(2);
    }
    return primary;
  };

  const [userRows, adminRoleRows, dailyRollupRows, marketRpc] = await Promise.all([
    safeArr(fetchUserRowWithAdmin()),
    safeArr(
      supabase
        .from("admin_roles")
        .select("email")
        .eq("email", emailLower)
        .eq("is_active", true)
        .limit(1),
    ),
    range === "1H" || range === "24H" ? Promise.resolve([]) : safeArr(rollupQ),
    Promise.resolve(supabase.rpc("get_industry_attention_prices")).catch(() => null),
  ]);

  const matchingRollupRows =
    range === "1H" || range === "24H"
      ? []
      : dailyRollupRows.filter(
          (r) => String(r?.user_email || "").trim().toLowerCase() === emailLower,
        );
  let earliestRollupDay = "";
  let latestRollupDay = "";
  for (const r of matchingRollupRows) {
    const d = String(r?.day_date || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      if (!earliestRollupDay || d < earliestRollupDay) earliestRollupDay = d;
      if (!latestRollupDay || d > latestRollupDay) latestRollupDay = d;
    }
  }
  const todayDay = new Date(nowMs).toISOString().slice(0, 10);
  const useDailyRollups = matchingRollupRows.length > 0 && Boolean(earliestRollupDay);
  const needPreRollupRaw =
    !useDailyRollups ||
    windowStartDay === null ||
    earliestRollupDay > windowStartDay;
  // Scan live post-rollup days (strictly after latestRollupDay through today) so recent activity is never invisible
  const needPostRollupRaw = useDailyRollups && Boolean(latestRollupDay) && latestRollupDay < todayDay;
  const preRollupEndIso =
    useDailyRollups && needPreRollupRaw ? `${earliestRollupDay}T00:00:00.000Z` : null;
  const preRollupEndMs = preRollupEndIso ? Date.parse(preRollupEndIso) : null;
  const postRollupStartIso =
    needPostRollupRaw ? nextUtcDayStartIso(latestRollupDay) : null;
  const postRollupStartMs = postRollupStartIso ? Date.parse(postRollupStartIso) : null;

  let impRows: Array<Record<string, unknown>> = [];
  let ctaRows: Array<Record<string, unknown>> = [];
  let payRows: Array<Record<string, unknown>> = [];

  if (needPreRollupRaw || needPostRollupRaw) {
    const userId = await resolveUserIdByEmailEdge(supabase, emailLower);
    const buildRawWindowQueries = (startIso: string | null, endIso: string | null) => {
      let impQ = supabase
        .from("ad_impressions")
        .select("user_email, view_count, total_focus_seconds, total_earned, last_viewed_at");
      impQ = (userId ? impQ.eq("user_id", userId) : impQ.eq("user_email", emailLower))
        .order("last_viewed_at", { ascending: false })
        .limit(5000);
      let ctaQ = supabase
        .from("ad_cta_clicks")
        .select("user_email, click_count, last_clicked_at");
      ctaQ = (userId ? ctaQ.eq("user_id", userId) : ctaQ.eq("user_email", emailLower))
        .order("last_clicked_at", { ascending: false })
        .limit(5000);
      let payQ = supabase
        .from("payments")
        .select("user_email, amount, status, type, created_at");
      payQ = (userId ? payQ.eq("user_id", userId) : payQ.eq("user_email", emailLower))
        .in("type", ["earning", "earn", "ad_earning", "poll_earning"])
        .order("created_at", { ascending: false })
        .limit(5000);

      if (startIso) {
        impQ = impQ.gte("last_viewed_at", startIso);
        ctaQ = ctaQ.gte("last_clicked_at", startIso);
        payQ = payQ.gte("created_at", startIso);
      }
      if (endIso) {
        if (typeof impQ.lt === "function") impQ = impQ.lt("last_viewed_at", endIso);
        if (typeof ctaQ.lt === "function") ctaQ = ctaQ.lt("last_clicked_at", endIso);
        if (typeof payQ.lt === "function") payQ = payQ.lt("created_at", endIso);
      }
      return { impQ, ctaQ, payQ };
    };

    const filterByBounds = (
      rows: Array<Record<string, unknown>>,
      tsKey: string,
      minMs: number | null,
      maxMsExclusive: number | null,
    ) =>
      rows.filter((r) => {
        const ms = Date.parse(String(r?.[tsKey] || ""));
        if (!Number.isFinite(ms)) return false;
        if (minMs !== null && ms < minMs) return false;
        if (maxMsExclusive !== null && ms >= maxMsExclusive) return false;
        return true;
      });

    const tasks: Array<Promise<Array<Record<string, unknown>>>> = [];
    if (needPreRollupRaw) {
      const pre = buildRawWindowQueries(windowStartIso, preRollupEndIso);
      const minMs = windowStartIso ? Date.parse(windowStartIso) : null;
      tasks.push(
        safeArr(pre.impQ).then((r) => filterByBounds(r, "last_viewed_at", minMs, preRollupEndMs)),
        safeArr(pre.ctaQ).then((r) => filterByBounds(r, "last_clicked_at", minMs, preRollupEndMs)),
        safeArr(pre.payQ).then((r) => filterByBounds(r, "created_at", minMs, preRollupEndMs)),
      );
    }
    if (needPostRollupRaw) {
      const post = buildRawWindowQueries(postRollupStartIso, null);
      tasks.push(
        safeArr(post.impQ).then((r) => filterByBounds(r, "last_viewed_at", postRollupStartMs, null)),
        safeArr(post.ctaQ).then((r) => filterByBounds(r, "last_clicked_at", postRollupStartMs, null)),
        safeArr(post.payQ).then((r) => filterByBounds(r, "created_at", postRollupStartMs, null)),
      );
    }
    const results = await Promise.all(tasks);
    if (needPreRollupRaw && needPostRollupRaw) {
      impRows = [...results[0], ...results[3]];
      ctaRows = [...results[1], ...results[4]];
      payRows = [...results[2], ...results[5]];
    } else {
      [impRows, ctaRows, payRows] = results;
    }
  }

  let avg20sNgn = 76;
  if (userRows[0]?.id) {
    primeUserIdCacheEdge(emailLower, String(userRows[0].id));
  }
  // deno-lint-ignore no-explicit-any
  const mData = (marketRpc as any)?.data;
  if (Array.isArray(mData) && mData.length > 0) {
    let wSum = 0;
    let wTot = 0;
    for (const r of mData) {
      const rate = Math.max(0, Number(r?.highest_bid || r?.floor_price || 0));
      if (rate <= 0) continue;
      const w = 1 + Math.max(0, Number(r?.total_active_bids || 0));
      wSum += rate * w;
      wTot += w;
    }
    if (wTot > 0 && wSum > 0) avg20sNgn = round2(wSum / wTot);
  }
  // Match Web 6-decimal precision (avoids ±₦12,960/mo rounding drift vs round2)
  const worthPerSecondNgn = Number((avg20sNgn / 20).toFixed(6));

  const uRow = userRows[0] || null;
  const hasCancelled = isMonetizedFlagEdge(uRow?.has_cancelled_monetization);
  const isExplicitlyDisabled =
    String(uRow?.monetized ?? "").trim().toLowerCase() === "no";
  const clicksCountU = Math.max(0, Number(uRow?.monetization_clicks || 0));
  const isExempt = Boolean(
    uRow?.is_career || uRow?.is_affiliate || uRow?.is_admin || adminRoleRows.length > 0,
  );
  const isMonetized =
    !hasCancelled &&
    !isExplicitlyDisabled &&
    (isExempt || isMonetizedFlagEdge(uRow?.monetized) || clicksCountU >= 500);

  const timeBuckets = new Array<number>(spec.buckets.length).fill(0);
  const clicksBuckets = new Array<number>(spec.buckets.length).fill(0);
  const ctaBuckets = new Array<number>(spec.buckets.length).fill(0);
  const rollupEarnedBuckets = new Array<number>(spec.buckets.length).fill(0);
  const rawPayEarnedBuckets = new Array<number>(spec.buckets.length).fill(0);
  const hasRawPayEarnByBucket = new Array<boolean>(spec.buckets.length).fill(false);
  const impEarnBuckets = new Array<number>(spec.buckets.length).fill(0);

  if (useDailyRollups) {
    for (const r of matchingRollupRows) {
      const dayStr = String(r?.day_date || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) continue;
      const idx = findIdx(range, spec, `${dayStr}T12:00:00Z`);
      if (idx < 0) continue;
      timeBuckets[idx] += Math.max(0, Number(r.time_spent_seconds || 0));
      clicksBuckets[idx] += Math.max(0, Number(r.clicks_count || 0));
      ctaBuckets[idx] += Math.max(0, Number(r.cta_clicks_count || 0));
      rollupEarnedBuckets[idx] = round2(
        rollupEarnedBuckets[idx] + Math.max(0, Number(r.amount_earned_ngn || 0)),
      );
    }
  }

  const isInDisjointRawWindow = (rawTs: unknown): boolean => {
    if (!useDailyRollups) return true;
    const tsMs = Date.parse(String(rawTs || ""));
    if (!Number.isFinite(tsMs)) return false;
    const inPre = preRollupEndMs !== null && tsMs < preRollupEndMs;
    const inPost = postRollupStartMs !== null && tsMs >= postRollupStartMs;
    return inPre || inPost;
  };

  for (const imp of impRows) {
    if (!isInDisjointRawWindow(imp.last_viewed_at)) continue;
    const idx = findIdx(range, spec, imp.last_viewed_at);
    if (idx < 0) continue;
    const views = Math.max(1, Number(imp.view_count || 1));
    timeBuckets[idx] += Math.max(views * 20, Number(imp.total_focus_seconds || 0));
    clicksBuckets[idx] += views;
    const ie = Math.max(0, Number(imp.total_earned || 0));
    if (ie > 0) impEarnBuckets[idx] = round2(impEarnBuckets[idx] + ie);
  }
  for (const cta of ctaRows) {
    if (!isInDisjointRawWindow(cta.last_clicked_at)) continue;
    const idx = findIdx(range, spec, cta.last_clicked_at);
    if (idx >= 0) ctaBuckets[idx] += Math.max(1, Number(cta.click_count || 1));
  }
  for (const p of payRows) {
    if (String(p.status || "").toLowerCase() !== "success") continue;
    if (!isInDisjointRawWindow(p.created_at)) continue;
    const amt = Math.max(0, Number(p.amount || 0));
    if (amt <= 0) continue;
    const idx = findIdx(range, spec, p.created_at);
    if (idx >= 0) {
      hasRawPayEarnByBucket[idx] = true;
      rawPayEarnedBuckets[idx] = round2(rawPayEarnedBuckets[idx] + amt);
    }
  }

  let totalTimeSpentSeconds = 0;
  let totalAmountNgn = 0;
  let totalClicks = 0;
  let totalCtaClicks = 0;
  let activeBuckets = 0;

  const points = spec.buckets.map((b, i) => {
    const secs = Math.round(timeBuckets[i]);
    const clicks = Math.round(clicksBuckets[i]);
    const ctaClicks = Math.round(ctaBuckets[i]);
    const mins = secs / 60;
    const amountNgn = isMonetized
      ? round2(
          rollupEarnedBuckets[i] +
            (hasRawPayEarnByBucket[i] ? rawPayEarnedBuckets[i] : impEarnBuckets[i]),
        )
      : round2(secs * worthPerSecondNgn * BASE_MONETIZED_SHARE);

    totalTimeSpentSeconds += secs;
    totalAmountNgn = round2(totalAmountNgn + amountNgn);
    totalClicks += clicks;
    totalCtaClicks += ctaClicks;
    if (secs > 0 || clicks > 0 || amountNgn > 0) activeBuckets += 1;

    return {
      ts: b.ts,
      label: b.label,
      timeSpentSeconds: secs,
      amountNgn,
      isProjected: !isMonetized,
      clicks,
      ctaClicks,
      amountPerMinNgn: mins > 0 ? round2(amountNgn / mins) : 0,
      clicksPerMin: mins > 0 ? round2(clicks / mins) : 0,
    };
  });

  const nonZero = points.filter((p) => p.timeSpentSeconds > 0 || p.clicks > 0 || p.amountNgn > 0);
  const scatterBase = nonZero.length > 0 ? nonZero : points.slice(-12);
  const totalMins = totalTimeSpentSeconds / 60;

  const payload = {
    success: true,
    range,
    baseCurrency: "NGN",
    generatedAt: new Date(nowMs).toISOString(),
    isMonetized,
    hasCancelled,
    worthPerSecondNgn,
    basePayoutSharePct: 49.2,
    totals: {
      totalTimeSpentSeconds,
      totalAmountNgn,
      totalClicks,
      totalCtaClicks,
      avgAmountPerMinNgn: totalMins > 0 ? round2(totalAmountNgn / totalMins) : 0,
      avgClicksPerMin: totalMins > 0 ? round2(totalClicks / totalMins) : 0,
      activeBuckets,
      totalBuckets: points.length,
    },
    points,
    scatterTimeVsAmount: [...scatterBase]
      .sort((a, b) => a.timeSpentSeconds - b.timeSpentSeconds)
      .map((p) => ({
        label: p.label,
        timeSpentSeconds: p.timeSpentSeconds,
        amountNgn: p.amountNgn,
        clicks: p.clicks,
      })),
    scatterTimeVsClicks: [...scatterBase]
      .sort((a, b) => a.timeSpentSeconds - b.timeSpentSeconds)
      .map((p) => ({
        label: p.label,
        timeSpentSeconds: p.timeSpentSeconds,
        clicks: p.clicks,
        ctaClicks: p.ctaClicks,
      })),
  };

  await upstashPipeline(
    [["SET", cacheKey, JSON.stringify(payload), "EX", ANALYTICS_CACHE_TTL_SEC]],
    1200,
  ).catch(() => null);

  return jsonResponse(payload);
}
