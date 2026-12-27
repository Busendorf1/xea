import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { extractDeviceIdEdge, hashDeviceIdEdge } from "./sessions.ts";

const USER_ID_INDEXED_TABLES = new Set([
  "payments",
  "ad_bookmarks",
  "addsactive",
  "ad_impressions",
  "ad_cta_clicks",
  "notifications",
]);

export type EdgeSessionHistoryTab = "all" | "sessions" | "finance" | "pin" | "posts";

const VALID_TABS = new Set<EdgeSessionHistoryTab>(["all", "sessions", "finance", "pin", "posts"]);
const EARNING_TYPES = new Set(["earning", "earn", "ad_earning", "poll_earning"]);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const HISTORY_CACHE_TTL_SEC = 60;
const HB_FLUSH_INTERVAL_SEC = 300;
const HB_BUFFER_TTL_SEC = 3600;
const HB_ATOMIC_DRAIN_LUA = `
local maxSec = tonumber(ARGV[1])
local maxClk = tonumber(ARGV[2])
local rawSec = tonumber(redis.call('HGET', KEYS[1], 'sec') or '0')
local rawClk = tonumber(redis.call('HGET', KEYS[1], 'clk') or '0')
if rawSec < 0 then rawSec = 0 end
if rawClk < 0 then rawClk = 0 end
local drainSec = math.min(maxSec, rawSec)
local drainClk = math.min(maxClk, rawClk)
local remSec = rawSec - drainSec
local remClk = rawClk - drainClk
if remSec <= 0 and remClk <= 0 then
  redis.call('DEL', KEYS[1])
else
  if remSec <= 0 then redis.call('HDEL', KEYS[1], 'sec') else redis.call('HSET', KEYS[1], 'sec', tostring(remSec)) end
  if remClk <= 0 then redis.call('HDEL', KEYS[1], 'clk') else redis.call('HSET', KEYS[1], 'clk', tostring(remClk)) end
end
return { drainSec, drainClk }
`;

function toMs(raw: unknown): number {
  if (!raw) return NaN;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : NaN;
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function isWithinWindow(tsRaw: unknown, startMs: number, endMs: number): boolean {
  const ms = toMs(tsRaw);
  if (!Number.isFinite(ms)) return false;
  return ms >= startMs - 60_000 && ms <= endMs + 60_000;
}

function isMonetizedFlagEdge(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === "string") {
    const n = val.trim().toLowerCase();
    return n === "true" || n === "yes" || n === "1" || n === "t";
  }
  return false;
}

function inferPinEventType(title: string): "pin_created" | "pin_changed" | "pin_reset" | null {
  const lower = title.toLowerCase();
  if (!lower.includes("wallet pin")) return null;
  if (lower.includes("reset")) return "pin_reset";
  if (lower.includes("changed") || lower.includes("updated")) return "pin_changed";
  if (lower.includes("created") || lower.includes("set")) return "pin_created";
  return null;
}

function pinEventLabel(type: "pin_created" | "pin_changed" | "pin_reset"): string {
  if (type === "pin_reset") return "Wallet PIN Reset";
  if (type === "pin_changed") return "Wallet PIN Changed";
  return "Wallet PIN Created";
}

function clampLimit(raw: unknown): number {
  const n = Math.floor(Number(raw) || DEFAULT_LIMIT);
  return Math.max(1, Math.min(MAX_LIMIT, n));
}

function sanitizeCursor(raw: unknown): string | null {
  if (!raw) return null;
  const clean = String(raw).trim();
  if (!clean) return null;
  const ms = Date.parse(clean);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function emptySummary() {
  return {
    totalSessions: 0,
    activeSessions: 0,
    totalTimeSpentSeconds: 0,
    totalEarningsNgn: null as number | null,
    totalWithdrawalsCount: 0,
    totalWithdrawalsNgn: 0,
    totalTransactionsCount: 0,
    totalTransactionsNgn: 0,
    totalBookmarks: 0,
    totalAdsPosted: 0,
    totalHighlightsPosted: 0,
    totalClicks: 0,
    pinChangesCount: 0,
  };
}

// deno-lint-ignore no-explicit-any
async function safeQueryEdge(promise: Promise<any>): Promise<Array<Record<string, any>>> {
  try {
    const res = await promise;
    if (res?.error || !Array.isArray(res?.data)) return [];
    return res.data;
  } catch {
    return [];
  }
}

async function fetchUserMonetizedEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<boolean> {
  const userRows = await safeQueryEdge(
    supabase
      .from("users")
      .select("id, email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate")
      .eq("email", cleanEmail)
      .limit(1),
  );
  const uRow = userRows[0] || null;
  if (uRow?.id) {
    primeUserIdCacheEdge(cleanEmail, String(uRow.id));
  }
  const hasCancelled = isMonetizedFlagEdge(uRow?.has_cancelled_monetization);
  const clicksCountU = Math.max(0, Number(uRow?.monetization_clicks || 0));
  const isExempt = Boolean(uRow?.is_career || uRow?.is_affiliate);
  return !hasCancelled && (isExempt || isMonetizedFlagEdge(uRow?.monetized) || clicksCountU >= 500);
}

function mapPostedContentEdge(
  // deno-lint-ignore no-explicit-any
  activeAdRows: Array<Record<string, any>>,
  // deno-lint-ignore no-explicit-any
  completedAdRows: Array<Record<string, any>>,
  // deno-lint-ignore no-explicit-any
  pendingAdRows: Array<Record<string, any>>,
  // deno-lint-ignore no-explicit-any
  activeHlRows: Array<Record<string, any>>,
  // deno-lint-ignore no-explicit-any
  pendingHlRows: Array<Record<string, any>>,
  nowMs: number,
) {
  const seenAdIds = new Set<string>();
  const postedAds: Array<{ id: string; kind: "ad"; title: string; status: string; createdAt: string }> = [];
  for (const [rows, fb] of [
    [activeAdRows, "active"],
    [completedAdRows, "completed"],
    [pendingAdRows, "pending"],
  ] as const) {
    for (const r of rows) {
      const id = String(r.id || "");
      if (!id || seenAdIds.has(id)) continue;
      seenAdIds.add(id);
      const rawTitle = String(r.product_name || r.content || "Ad Campaign").trim();
      postedAds.push({
        id,
        kind: "ad",
        title: rawTitle.length > 64 ? `${rawTitle.slice(0, 61)}...` : rawTitle,
        status: String(r.status || (r.completed_at ? "completed" : r.is_paused ? "paused" : fb)),
        createdAt: String(r.created_at || new Date(nowMs).toISOString()),
      });
    }
  }

  const seenHlIds = new Set<string>();
  const postedHighlights: Array<{ id: string; kind: "highlight"; title: string; status: string; createdAt: string }> = [];
  for (const [rows, fb] of [
    [activeHlRows, "active"],
    [pendingHlRows, "pending"],
  ] as const) {
    for (const r of rows) {
      const id = String(r.id || "");
      if (!id || seenHlIds.has(id)) continue;
      seenHlIds.add(id);
      const rawTitle = String(r.title || "Daily Highlight").trim();
      postedHighlights.push({
        id,
        kind: "highlight",
        title: rawTitle.length > 64 ? `${rawTitle.slice(0, 61)}...` : rawTitle,
        status: String(r.status || (r.completed_at ? "completed" : r.is_paused ? "paused" : fb)),
        createdAt: String(r.created_at || new Date(nowMs).toISOString()),
      });
    }
  }

  const postedContent = [...postedAds, ...postedHighlights].sort(
    (a, b) => (toMs(b.createdAt) || 0) - (toMs(a.createdAt) || 0),
  );
  return { postedAds, postedHighlights, postedContent };
}

function splitPaymentsEdge(
  // deno-lint-ignore no-explicit-any
  paymentRows: Array<Record<string, any>>,
  isMonetized: boolean,
  nowMs: number,
) {
  const withdrawals: Array<{
    id: string;
    reference?: string;
    type: string;
    status: string;
    amountNgn: number;
    description: string;
    createdAt: string;
  }> = [];
  const transactions: Array<{
    id: string;
    reference?: string;
    type: string;
    status: string;
    amountNgn: number;
    description: string;
    createdAt: string;
  }> = [];
  const earningsRows: Array<{ amount: number; createdAt: string }> = [];

  let totalWithdrawalsNgn = 0;
  let totalTransactionsNgn = 0;
  let totalEarningsNgn = 0;

  for (const p of paymentRows) {
    const pType = String(p.type || "").toLowerCase();
    const pStatus = String(p.status || "pending").toLowerCase();
    const amt = Math.max(0, Number(p.amount || 0));
    const createdAt = String(p.created_at || new Date(nowMs).toISOString());

    if (pType === "withdrawal") {
      totalWithdrawalsNgn = round2(totalWithdrawalsNgn + amt);
      withdrawals.push({
        id: String(p.id || ""),
        reference: p.reference ? String(p.reference) : undefined,
        type: pType,
        status: pStatus,
        amountNgn: amt,
        description: p.description ? String(p.description) : "Withdrawal",
        createdAt,
      });
    } else if (EARNING_TYPES.has(pType)) {
      if (pStatus === "success" && isMonetized) {
        totalEarningsNgn = round2(totalEarningsNgn + amt);
        earningsRows.push({ amount: amt, createdAt });
      }
    } else {
      totalTransactionsNgn = round2(totalTransactionsNgn + amt);
      transactions.push({
        id: String(p.id || ""),
        reference: p.reference ? String(p.reference) : undefined,
        type: pType || "transaction",
        status: pStatus,
        amountNgn: amt,
        description: p.description ? String(p.description) : pType.replace(/_/g, " "),
        createdAt,
      });
    }
  }
  return {
    withdrawals,
    transactions,
    earningsRows,
    totalWithdrawalsNgn,
    totalTransactionsNgn,
    totalEarningsNgn,
  };
}

export async function handleSessionHeartbeatEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const rawDev = extractDeviceIdEdge(req);
  const deviceIdHash = rawDev ? await hashDeviceIdEdge(rawDev) : "";
  if (!deviceIdHash) {
    return jsonResponse({ success: true, skipped: true });
  }
  const secondsDelta = Math.max(0, Math.min(300, Math.floor(Number(body?.secondsDelta || 0) || 0)));
  const clicksDelta = Math.max(0, Math.min(50, Math.floor(Number(body?.clicksDelta || 0) || 0)));
  if (secondsDelta === 0 && clicksDelta === 0) {
    return jsonResponse({ success: true, skipped: true });
  }

  let flushSeconds = secondsDelta;
  let flushClicks = clicksDelta;

  // Buffer heartbeat deltas in Upstash Redis and flush to Postgres every 5 minutes
  try {
    const bufKey = `session:hb_buf:${cleanEmail}:${deviceIdHash}`;
    const lockKey = `session:hb_flush:${cleanEmail}:${deviceIdHash}`;
    const cmds: Array<Array<string | number>> = [];
    if (secondsDelta > 0) cmds.push(["HINCRBY", bufKey, "sec", secondsDelta]);
    if (clicksDelta > 0) cmds.push(["HINCRBY", bufKey, "clk", clicksDelta]);
    cmds.push(["EXPIRE", bufKey, HB_BUFFER_TTL_SEC]);
    cmds.push(["SET", lockKey, "1", "EX", HB_FLUSH_INTERVAL_SEC, "NX"]);
    const pipeRes = await upstashPipeline(cmds, 2000).catch(() => null);
    if (Array.isArray(pipeRes)) {
      const lockResult = pipeRes[pipeRes.length - 1]?.result;
      if (lockResult !== "OK") {
        return jsonResponse({ success: true, buffered: true });
      }
      const drainRes = await upstashPipeline(
        [["EVAL", HB_ATOMIC_DRAIN_LUA, 1, bufKey, "300", "50"]],
        2000,
      ).catch(() => null);
      const drained = drainRes?.[0]?.result;
      if (Array.isArray(drained) && drained.length >= 2) {
        const dSec = Math.min(300, Math.max(0, Number(drained[0] || 0)));
        const dClk = Math.min(50, Math.max(0, Number(drained[1] || 0)));
        if (dSec === 0 && dClk === 0) {
          return jsonResponse({ success: true, buffered: true });
        }
        flushSeconds = dSec;
        flushClicks = dClk;
      } else {
        // Non-Lua fallback: subtract only drained deltas via HINCRBY and HDEL zeroed fields
        const getRes = await upstashPipeline([["HGETALL", bufKey]], 2000).catch(() => null);
        const flat = getRes?.[0]?.result;
        if (Array.isArray(flat) && flat.length >= 2) {
          let rawSec = 0;
          let rawClk = 0;
          for (let i = 0; i < flat.length - 1; i += 2) {
            if (flat[i] === "sec") rawSec = Math.max(0, Number(flat[i + 1] || 0));
            else if (flat[i] === "clk") rawClk = Math.max(0, Number(flat[i + 1] || 0));
          }
          if (rawSec > 0 || rawClk > 0) {
            flushSeconds = Math.min(300, rawSec);
            flushClicks = Math.min(50, rawClk);
            const decCmds: Array<Array<string | number>> = [];
            if (flushSeconds > 0) decCmds.push(["HINCRBY", bufKey, "sec", -flushSeconds]);
            if (flushClicks > 0) decCmds.push(["HINCRBY", bufKey, "clk", -flushClicks]);
            const decRes = await upstashPipeline(decCmds, 1500).catch(() => null);
            const fieldsToDel: string[] = [];
            let idx = 0;
            if (flushSeconds > 0) {
              if (Number(decRes?.[idx]?.result ?? 0) <= 0) fieldsToDel.push("sec");
              idx += 1;
            }
            if (flushClicks > 0) {
              if (Number(decRes?.[idx]?.result ?? 0) <= 0) fieldsToDel.push("clk");
            }
            if (fieldsToDel.length > 0) {
              await upstashPipeline([["HDEL", bufKey, ...fieldsToDel]], 1500).catch(() => null);
            }
          }
        }
      }
    }
  } catch {
    // Fall back to direct RPC write if Redis is unavailable
  }

  const { data, error } = await supabase.rpc("increment_user_session_duration_atomic", {
    p_email: cleanEmail,
    p_device_id: deviceIdHash,
    p_seconds_delta: flushSeconds,
    p_clicks_delta: flushClicks,
  });

  if (error) {
    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42883" || msg.includes("does not exist")) {
      return jsonResponse({ success: true, migrationPending: true });
    }
    return errorResponse("Failed to record session heartbeat.", 500);
  }

  return jsonResponse({
    success: Boolean(data?.success),
    updated: Boolean(data?.updated),
    sessionDurationSeconds: Number(data?.sessionDurationSeconds || 0),
    sessionClicksCount: Number(data?.sessionClicksCount || 0),
  });
}

export async function handleGetSessionHistoryEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body?: Record<string, unknown>,
): Promise<Response> {
  const nowMs = Date.now();
  const rawDev = extractDeviceIdEdge(req);
  const deviceIdHash = rawDev ? await hashDeviceIdEdge(rawDev) : "";

  const rawTab = String(body?.tab || "all").toLowerCase().trim() as EdgeSessionHistoryTab;
  const tab: EdgeSessionHistoryTab = VALID_TABS.has(rawTab) ? rawTab : "all";
  const limit = clampLimit(body?.limit);
  const cursorIso = sanitizeCursor(body?.cursor);
  const skipCache = body?.refresh === true || body?.refresh === "1";

  const cacheKey = `session_history:v2:${cleanEmail}:${tab}:${limit}:${cursorIso || "head"}:${deviceIdHash || "none"}`;
  if (!skipCache) {
    const cachedRes = await upstashPipeline([["GET", cacheKey]], 1200).catch(() => null);
    const rawCached = cachedRes?.[0]?.result;
    if (typeof rawCached === "string" && rawCached.startsWith("{")) {
      try {
        return jsonResponse(JSON.parse(rawCached));
      } catch {
        // Ignore corrupt entry and recompute
      }
    }
  }

  // deno-lint-ignore no-explicit-any
  let payload: Record<string, any>;

  const needUserId = tab === "finance" || tab === "posts" || tab === "all";
  const resolvedUserId = needUserId
    ? await resolveUserIdByEmailEdge(supabase, cleanEmail)
    : null;

  if (tab === "finance") {
    let q = supabase
      .from("payments")
      .select("id, reference, amount, status, type, description, created_at");
    q = resolvedUserId ? q.eq("user_id", resolvedUserId) : q.eq("user_email", cleanEmail);
    if (cursorIso) q = q.lt("created_at", cursorIso);
    const [isMonetized, paymentRows] = await Promise.all([
      fetchUserMonetizedEdge(supabase, cleanEmail),
      safeQueryEdge(q.order("created_at", { ascending: false }).limit(limit + 1)),
    ]);
    const hasMore = paymentRows.length > limit;
    const pageRows = paymentRows.slice(0, limit);
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]?.created_at || "") || null : null;
    const split = splitPaymentsEdge(pageRows, isMonetized, nowMs);
    payload = {
      success: true,
      isMonetized,
      generatedAt: new Date(nowMs).toISOString(),
      tab,
      hasMore,
      nextCursor,
      summary: {
        ...emptySummary(),
        totalEarningsNgn: isMonetized ? split.totalEarningsNgn : null,
        totalWithdrawalsCount: split.withdrawals.length,
        totalWithdrawalsNgn: split.totalWithdrawalsNgn,
        totalTransactionsCount: split.transactions.length,
        totalTransactionsNgn: split.totalTransactionsNgn,
      },
      sessions: [],
      withdrawals: split.withdrawals,
      transactions: split.transactions,
      pinHistory: [],
      postedContent: [],
    };
  } else if (tab === "pin") {
    let q = supabase
      .from("user_security_events")
      .select("id, event_type, device_name, approx_location, created_at")
      .eq("user_email", cleanEmail)
      .in("event_type", ["pin_created", "pin_changed", "pin_reset"]);
    if (cursorIso) q = q.lt("created_at", cursorIso);
    const [isMonetized, secEventRows] = await Promise.all([
      fetchUserMonetizedEdge(supabase, cleanEmail),
      safeQueryEdge(q.order("created_at", { ascending: false }).limit(limit + 1)),
    ]);
    const hasMore = secEventRows.length > limit;
    const pageRows = secEventRows.slice(0, limit);
    const pinHistory = [];
    for (const ev of pageRows) {
      const evType = String(ev.event_type || "");
      if (evType !== "pin_created" && evType !== "pin_changed" && evType !== "pin_reset") continue;
      pinHistory.push({
        id: String(ev.id || ev.created_at),
        eventType: evType,
        label: pinEventLabel(evType),
        deviceName: ev.device_name ? String(ev.device_name) : null,
        approxLocation: ev.approx_location ? String(ev.approx_location) : null,
        createdAt: String(ev.created_at || ""),
      });
    }
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]?.created_at || "") || null : null;
    payload = {
      success: true,
      isMonetized,
      generatedAt: new Date(nowMs).toISOString(),
      tab,
      hasMore,
      nextCursor,
      summary: { ...emptySummary(), pinChangesCount: pinHistory.length },
      sessions: [],
      withdrawals: [],
      transactions: [],
      pinHistory,
      postedContent: [],
    };
  } else if (tab === "posts") {
    const withCursor = (table: string, cols: string) => {
      let q = supabase.from(table).select(cols);
      q =
        resolvedUserId && USER_ID_INDEXED_TABLES.has(table)
          ? q.eq("user_id", resolvedUserId)
          : q.eq("user_email", cleanEmail);
      if (cursorIso) q = q.lt("created_at", cursorIso);
      return safeQueryEdge(q.order("created_at", { ascending: false }).limit(limit));
    };
    const [isMonetized, activeAdRows, completedAdRows, pendingAdRows, activeHlRows, pendingHlRows] =
      await Promise.all([
        fetchUserMonetizedEdge(supabase, cleanEmail),
        withCursor("addsactive", "id, product_name, content, is_paused, completed_at, created_at"),
        withCursor("completed_ads", "id, product_name, content, completed_at, created_at"),
        withCursor("adds", "id, product_name, content, status, created_at"),
        withCursor("newsactive", "id, title, is_paused, completed_at, created_at"),
        withCursor("news", "id, title, status, created_at"),
      ]);
    const { postedAds, postedHighlights, postedContent } = mapPostedContentEdge(
      activeAdRows,
      completedAdRows,
      pendingAdRows,
      activeHlRows,
      pendingHlRows,
      nowMs,
    );
    const hasMore = postedContent.length > limit;
    const pageItems = postedContent.slice(0, limit);
    const nextCursor = hasMore ? pageItems[pageItems.length - 1]?.createdAt || null : null;
    payload = {
      success: true,
      isMonetized,
      generatedAt: new Date(nowMs).toISOString(),
      tab,
      hasMore,
      nextCursor,
      summary: {
        ...emptySummary(),
        totalAdsPosted: postedAds.length,
        totalHighlightsPosted: postedHighlights.length,
      },
      sessions: [],
      withdrawals: [],
      transactions: [],
      pinHistory: [],
      postedContent: pageItems,
    };
  } else {
    const includeFullHistory = tab === "all";
    let migrationPending = false;
    // deno-lint-ignore no-explicit-any
    let sessionRows: Array<Record<string, any>> = [];
    try {
      let primaryQ = supabase
        .from("user_sessions")
        .select(
          "id, device_id, device_name, os, client_type, approx_location, created_at, last_active_at, expires_at, revoked_at, end_reason, session_duration_seconds, session_clicks_count",
        )
        .eq("user_email", cleanEmail);
      if (cursorIso) primaryQ = primaryQ.lt("last_active_at", cursorIso);
      const primaryRes = await primaryQ.order("last_active_at", { ascending: false }).limit(limit + 1);
      if (primaryRes.error) {
        const msg = String(primaryRes.error.message || "").toLowerCase();
        if (
          primaryRes.error.code === "42703" ||
          msg.includes("session_duration_seconds") ||
          msg.includes("expires_at") ||
          msg.includes("end_reason")
        ) {
          let fbQ = supabase
            .from("user_sessions")
            .select("id, device_id, device_name, os, client_type, approx_location, created_at, last_active_at, revoked_at")
            .eq("user_email", cleanEmail);
          if (cursorIso) fbQ = fbQ.lt("last_active_at", cursorIso);
          const fbRes = await fbQ.order("last_active_at", { ascending: false }).limit(limit + 1);
          if (!fbRes.error && Array.isArray(fbRes.data)) sessionRows = fbRes.data;
          else migrationPending = true;
        } else {
          migrationPending = true;
        }
      } else if (Array.isArray(primaryRes.data)) {
        sessionRows = primaryRes.data;
      }
    } catch {
      migrationPending = true;
    }

    const hasMoreSessions = sessionRows.length > limit;
    const sessionPage = sessionRows.slice(0, limit);
    const nextSessionCursor = hasMoreSessions
      ? String(sessionPage[sessionPage.length - 1]?.last_active_at || "") || null
      : null;

    // Short-circuit: when `tab === "sessions"` has zero sessions, skip all 11 correlation queries
    if (!includeFullHistory && sessionPage.length === 0) {
      const isMonetized = await fetchUserMonetizedEdge(supabase, cleanEmail);
      payload = {
        success: true,
        isMonetized,
        migrationPending,
        generatedAt: new Date(nowMs).toISOString(),
        tab,
        hasMore: false,
        nextCursor: null,
        summary: emptySummary(),
        sessions: [],
        withdrawals: [],
        transactions: [],
        pinHistory: [],
        postedContent: [],
      };
    } else {
    // Scope correlation queries to the time span of the current session page
    const pageStartMs = sessionPage.reduce((min, r) => {
      const ms = toMs(r.created_at);
      return Number.isFinite(ms) ? Math.min(min, ms) : min;
    }, Number.POSITIVE_INFINITY);
    const windowStartIso =
      Number.isFinite(pageStartMs) && !includeFullHistory
        ? new Date(pageStartMs - 60_000).toISOString()
        : null;

    const bounded = (table: string, cols: string, dateCol: string, maxRows: number) => {
      let q = supabase.from(table).select(cols);
      q =
        resolvedUserId && USER_ID_INDEXED_TABLES.has(table)
          ? q.eq("user_id", resolvedUserId)
          : q.eq("user_email", cleanEmail);
      if (windowStartIso) q = q.gte(dateCol, windowStartIso);
      return safeQueryEdge(q.order(dateCol, { ascending: false }).limit(maxRows));
    };

    const [
      isMonetized,
      paymentRows,
      bookmarkRows,
      activeAdRows,
      completedAdRows,
      pendingAdRows,
      activeHlRows,
      pendingHlRows,
      impRows,
      ctaRows,
      secEventRows,
    ] = await Promise.all([
      fetchUserMonetizedEdge(supabase, cleanEmail),
      bounded("payments", "id, reference, amount, status, type, description, created_at", "created_at", includeFullHistory ? 250 : 120),
      bounded("ad_bookmarks", "id, ad_id, created_at", "created_at", includeFullHistory ? 250 : 120),
      bounded("addsactive", "id, product_name, content, is_paused, completed_at, created_at", "created_at", includeFullHistory ? 100 : 40),
      bounded("completed_ads", "id, product_name, content, completed_at, created_at", "created_at", includeFullHistory ? 100 : 40),
      bounded("adds", "id, product_name, content, status, created_at", "created_at", includeFullHistory ? 100 : 40),
      bounded("newsactive", "id, title, is_paused, completed_at, created_at", "created_at", includeFullHistory ? 100 : 40),
      bounded("news", "id, title, status, created_at", "created_at", includeFullHistory ? 100 : 40),
      bounded("ad_impressions", "ad_id, view_count, total_focus_seconds, last_viewed_at", "last_viewed_at", includeFullHistory ? 500 : 150),
      bounded("ad_cta_clicks", "ad_id, click_count, last_clicked_at", "last_clicked_at", includeFullHistory ? 250 : 100),
      safeQueryEdge(
        (() => {
          let q = supabase
            .from("user_security_events")
            .select("id, event_type, device_name, approx_location, created_at")
            .eq("user_email", cleanEmail)
            .in("event_type", ["pin_created", "pin_changed", "pin_reset"]);
          if (windowStartIso) q = q.gte("created_at", windowStartIso);
          return q.order("created_at", { ascending: false }).limit(includeFullHistory ? 100 : 30);
        })(),
      ),
    ]);

    // Conditional notifications scan only when user_security_events returned 0 rows or legacy `all` mode
    // deno-lint-ignore no-explicit-any
    let pinNotifRows: Array<Record<string, any>> = [];
    if (includeFullHistory || secEventRows.length === 0) {
      let nq = supabase
        .from("notifications")
        .select("id, title, created_at");
      nq = resolvedUserId ? nq.eq("user_id", resolvedUserId) : nq.eq("user_email", cleanEmail);
      if (windowStartIso) nq = nq.gte("created_at", windowStartIso);
      pinNotifRows = await safeQueryEdge(nq.order("created_at", { ascending: false }).limit(30));
    }

    const { postedAds, postedHighlights, postedContent } = mapPostedContentEdge(
      activeAdRows,
      completedAdRows,
      pendingAdRows,
      activeHlRows,
      pendingHlRows,
      nowMs,
    );
    const split = splitPaymentsEdge(paymentRows, isMonetized, nowMs);

    const pinHistory: Array<{
      id: string;
      eventType: "pin_created" | "pin_changed" | "pin_reset";
      label: string;
      deviceName: string | null;
      approxLocation: string | null;
      createdAt: string;
    }> = [];
    const pinTs: number[] = [];

    for (const ev of secEventRows) {
      const evType = String(ev.event_type || "");
      if (evType !== "pin_created" && evType !== "pin_changed" && evType !== "pin_reset") continue;
      const ts = String(ev.created_at || "");
      const ms = toMs(ts);
      if (Number.isFinite(ms)) pinTs.push(ms);
      pinHistory.push({
        id: String(ev.id || ts),
        eventType: evType,
        label: pinEventLabel(evType),
        deviceName: ev.device_name ? String(ev.device_name) : null,
        approxLocation: ev.approx_location ? String(ev.approx_location) : null,
        createdAt: ts,
      });
    }
    for (const n of pinNotifRows) {
      const inferred = inferPinEventType(String(n.title || ""));
      if (!inferred) continue;
      const ts = String(n.created_at || "");
      const ms = toMs(ts);
      if (Number.isFinite(ms) && pinTs.some((t) => Math.abs(t - ms) < 120_000)) continue;
      if (Number.isFinite(ms)) pinTs.push(ms);
      pinHistory.push({
        id: `notif-${String(n.id || ts)}`,
        eventType: inferred,
        label: pinEventLabel(inferred),
        deviceName: null,
        approxLocation: null,
        createdAt: ts,
      });
    }
    pinHistory.sort((a, b) => (toMs(b.createdAt) || 0) - (toMs(a.createdAt) || 0));

    const totalImpClicks = impRows.reduce((a, r) => a + Math.max(1, Number(r.view_count || 1)), 0);
    const totalCtaClicks = ctaRows.reduce((a, r) => a + Math.max(1, Number(r.click_count || 1)), 0);
    let totalTimeSpentSeconds = 0;
    let totalTrackedClicks = 0;

    const sessions = sessionPage.map((row) => {
      const createdAt = String(row.created_at || new Date(nowMs).toISOString());
      const lastActiveAt = String(row.last_active_at || createdAt);
      const expiresAt = row.expires_at ? String(row.expires_at) : null;
      const revokedAt = row.revoked_at ? String(row.revoked_at) : null;
      const endReason = row.end_reason ? String(row.end_reason) : revokedAt ? "signout" : null;
      const startMs = toMs(createdAt) || nowMs;
      const endMs = revokedAt ? toMs(revokedAt) || toMs(lastActiveAt) || nowMs : toMs(lastActiveAt) || nowMs;
      const recSec = Math.max(0, Number(row.session_duration_seconds || 0));
      const spanSec = Math.max(0, Math.round((endMs - startMs) / 1000));
      const durationSeconds = recSec > 0 ? recSec : Math.min(spanSec, 86_400);
      totalTimeSpentSeconds += durationSeconds;

      let sWCount = 0;
      let sWNgn = 0;
      for (const w of split.withdrawals) {
        if (isWithinWindow(w.createdAt, startMs, endMs)) {
          sWCount += 1;
          sWNgn = round2(sWNgn + w.amountNgn);
        }
      }
      let sTCount = 0;
      let sTNgn = 0;
      for (const t of split.transactions) {
        if (isWithinWindow(t.createdAt, startMs, endMs)) {
          sTCount += 1;
          sTNgn = round2(sTNgn + t.amountNgn);
        }
      }
      let sEarnNgn: number | null = isMonetized ? 0 : null;
      if (isMonetized) {
        let sum = 0;
        for (const e of split.earningsRows) {
          if (isWithinWindow(e.createdAt, startMs, endMs)) sum += e.amount;
        }
        sEarnNgn = round2(sum);
      }
      const sBm = bookmarkRows.filter((b) => isWithinWindow(b.created_at, startMs, endMs)).length;
      const sAds = postedAds.filter((a) => isWithinWindow(a.createdAt, startMs, endMs)).length;
      const sHls = postedHighlights.filter((h) => isWithinWindow(h.createdAt, startMs, endMs)).length;
      let sClk = 0;
      for (const imp of impRows) {
        if (isWithinWindow(imp.last_viewed_at, startMs, endMs)) sClk += Math.max(1, Number(imp.view_count || 1));
      }
      for (const cta of ctaRows) {
        if (isWithinWindow(cta.last_clicked_at, startMs, endMs)) sClk += Math.max(1, Number(cta.click_count || 1));
      }
      const clicksCount = Math.max(Math.max(0, Number(row.session_clicks_count || 0)), sClk);
      totalTrackedClicks += clicksCount;

      return {
        id: String(row.id),
        deviceName: String(row.device_name || "Unknown device"),
        os: String(row.os || "Unknown OS"),
        clientType: row.client_type === "ios" || row.client_type === "android" ? row.client_type : "web",
        approxLocation: row.approx_location ? String(row.approx_location) : null,
        createdAt,
        lastActiveAt,
        expiresAt,
        revokedAt,
        endReason,
        isCurrent: Boolean(deviceIdHash && row.device_id === deviceIdHash),
        isActive: !revokedAt,
        durationSeconds,
        earningsNgn: sEarnNgn,
        withdrawalsCount: sWCount,
        withdrawalsNgn: sWNgn,
        transactionsCount: sTCount,
        transactionsNgn: sTNgn,
        bookmarksCount: sBm,
        adsPostedCount: sAds,
        highlightsPostedCount: sHls,
        clicksCount,
      };
    });

    const fallbackImpTime = impRows.reduce(
      (acc, r) => acc + Math.max(0, Number(r.total_focus_seconds || 0)),
      0,
    );

    payload = {
      success: true,
      isMonetized,
      migrationPending,
      generatedAt: new Date(nowMs).toISOString(),
      tab,
      hasMore: hasMoreSessions,
      nextCursor: nextSessionCursor,
      summary: {
        totalSessions: sessions.length,
        activeSessions: sessions.filter((s) => s.isActive).length,
        totalTimeSpentSeconds: totalTimeSpentSeconds > 0 ? totalTimeSpentSeconds : fallbackImpTime,
        totalEarningsNgn: isMonetized ? round2(split.totalEarningsNgn) : null,
        totalWithdrawalsCount: split.withdrawals.length,
        totalWithdrawalsNgn: round2(split.totalWithdrawalsNgn),
        totalTransactionsCount: split.transactions.length,
        totalTransactionsNgn: round2(split.totalTransactionsNgn),
        totalBookmarks: bookmarkRows.length,
        totalAdsPosted: postedAds.length,
        totalHighlightsPosted: postedHighlights.length,
        totalClicks: Math.max(totalTrackedClicks, totalImpClicks + totalCtaClicks),
        pinChangesCount: pinHistory.length,
      },
      sessions,
      withdrawals: includeFullHistory ? split.withdrawals.slice(0, 50) : [],
      transactions: includeFullHistory ? split.transactions.slice(0, 50) : [],
      pinHistory: includeFullHistory ? pinHistory.slice(0, 50) : [],
      postedContent: includeFullHistory ? postedContent.slice(0, 40) : [],
    };
    }
  }

  // Write back to Upstash Redis cache asynchronously (non-blocking)
  upstashPipeline([["SET", cacheKey, JSON.stringify(payload), "EX", HISTORY_CACHE_TTL_SEC]], 1500).catch(
    () => null,
  );

  return jsonResponse(payload);
}
