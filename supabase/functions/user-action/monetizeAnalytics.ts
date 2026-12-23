import { jsonResponse } from "../_shared/cors.ts";

const VALID_RANGES = new Set(["1H", "24H", "7D", "30D", "1Y", "ALL"]);
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BASE_MONETIZED_SHARE = 0.51;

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

export async function handleGetMonetizationAnalyticsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const rawRange = String(body?.range || "7D").trim().toUpperCase();
  const range = VALID_RANGES.has(rawRange) ? rawRange : "7D";
  const nowMs = Date.now();
  const spec = buildBuckets(range, nowMs);
  const windowStartIso = range === "ALL" ? null : new Date(spec.windowStartMs).toISOString();

  let impQ = supabase
    .from("ad_impressions")
    .select("user_email, view_count, total_focus_seconds, total_earned, last_viewed_at")
    .eq("user_email", cleanEmail)
    .order("last_viewed_at", { ascending: false })
    .limit(5000);
  let ctaQ = supabase
    .from("ad_cta_clicks")
    .select("user_email, click_count, last_clicked_at")
    .eq("user_email", cleanEmail)
    .order("last_clicked_at", { ascending: false })
    .limit(5000);
  let payQ = supabase
    .from("payments")
    .select("user_email, amount, status, type, created_at")
    .eq("user_email", cleanEmail)
    .in("type", ["earning", "earn", "ad_earning", "poll_earning"])
    .order("created_at", { ascending: false })
    .limit(5000);

  if (windowStartIso) {
    impQ = impQ.gte("last_viewed_at", windowStartIso);
    ctaQ = ctaQ.gte("last_clicked_at", windowStartIso);
    payQ = payQ.gte("created_at", windowStartIso);
  }

  const [userRows, impRows, ctaRows, payRows, marketRpc] = await Promise.all([
    safeArr(
      supabase
        .from("users")
        .select("email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate")
        .eq("email", cleanEmail)
        .limit(2),
    ),
    safeArr(impQ),
    safeArr(ctaQ),
    safeArr(payQ),
    Promise.resolve(supabase.rpc("get_industry_attention_prices")).catch(() => null),
  ]);

  let avg20sNgn = 76;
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
  const worthPerSecondNgn = round2(avg20sNgn / 20);

  const uRow = userRows[0] || null;
  const hasCancelled = isMonetizedFlagEdge(uRow?.has_cancelled_monetization);
  const clicksCountU = Math.max(0, Number(uRow?.monetization_clicks || 0));
  const isExempt = Boolean(uRow?.is_career || uRow?.is_affiliate);
  const isMonetized =
    !hasCancelled && (isExempt || isMonetizedFlagEdge(uRow?.monetized) || clicksCountU >= 500);

  const timeBuckets = new Array<number>(spec.buckets.length).fill(0);
  const clicksBuckets = new Array<number>(spec.buckets.length).fill(0);
  const ctaBuckets = new Array<number>(spec.buckets.length).fill(0);
  const earnedBuckets = new Array<number>(spec.buckets.length).fill(0);
  const impEarnBuckets = new Array<number>(spec.buckets.length).fill(0);

  for (const imp of impRows) {
    const idx = findIdx(range, spec, imp.last_viewed_at);
    if (idx < 0) continue;
    const views = Math.max(1, Number(imp.view_count || 1));
    timeBuckets[idx] += Math.max(views * 20, Number(imp.total_focus_seconds || 0));
    clicksBuckets[idx] += views;
    const ie = Math.max(0, Number(imp.total_earned || 0));
    if (ie > 0) impEarnBuckets[idx] = round2(impEarnBuckets[idx] + ie);
  }
  for (const cta of ctaRows) {
    const idx = findIdx(range, spec, cta.last_clicked_at);
    if (idx >= 0) ctaBuckets[idx] += Math.max(1, Number(cta.click_count || 1));
  }
  let hasPayEarn = false;
  for (const p of payRows) {
    if (String(p.status || "").toLowerCase() !== "success") continue;
    const amt = Math.max(0, Number(p.amount || 0));
    if (amt <= 0) continue;
    const idx = findIdx(range, spec, p.created_at);
    if (idx >= 0) {
      hasPayEarn = true;
      earnedBuckets[idx] = round2(earnedBuckets[idx] + amt);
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
      ? hasPayEarn
        ? round2(earnedBuckets[i])
        : round2(impEarnBuckets[i])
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

  return jsonResponse({
    success: true,
    range,
    baseCurrency: "NGN",
    generatedAt: new Date(nowMs).toISOString(),
    isMonetized,
    hasCancelled,
    worthPerSecondNgn,
    basePayoutSharePct: 51,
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
  });
}
