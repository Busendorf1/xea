import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import {
  safeBoundedQuery,
  withCoalescedCache,
} from "@/lib/analytics/clientAnalyticsCacheAndDb";
import type {
  SessionHistoryActivityItem,
  SessionHistoryEntry,
  SessionHistoryPinEvent,
  SessionHistoryPostItem,
  SessionHistoryResponse,
  SessionHistoryTab,
} from "./sessionHistoryDefs";

const EARNING_TYPES = new Set(["earning", "earn", "ad_earning", "poll_earning"]);
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 50;
const SESSION_HISTORY_L1_TTL_MS = 20_000;
const SESSION_HISTORY_REDIS_TTL_S = 60;

function toMs(raw?: string | null): number {
  if (!raw) return NaN;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : NaN;
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function isWithinWindow(tsRaw: string | null | undefined, startMs: number, endMs: number): boolean {
  const ms = toMs(tsRaw);
  if (!Number.isFinite(ms)) return false;
  return ms >= startMs - 60_000 && ms <= endMs + 60_000;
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

function clampLimit(raw?: number): number {
  const n = Math.floor(Number(raw) || DEFAULT_PAGE_LIMIT);
  return Math.max(1, Math.min(MAX_PAGE_LIMIT, n));
}

function sanitizeCursor(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = String(raw).trim();
  if (!clean) return null;
  const ms = Date.parse(clean);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function recordUserSecurityEvent(params: {
  email: string;
  eventType: "login" | "logout" | "pin_created" | "pin_changed" | "pin_reset" | "session_revoked";
  deviceIdHash?: string | null;
  deviceName?: string | null;
  approxLocation?: string | null;
  clientType?: "web" | "ios" | "android" | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    const cleanEmail = String(params.email || "").toLowerCase().trim();
    if (!cleanEmail) return;
    await supabaseAdmin.rpc("record_user_security_event_atomic", {
      p_email: cleanEmail,
      p_event_type: params.eventType,
      p_device_id_hash: params.deviceIdHash ?? null,
      p_device_name: params.deviceName ?? null,
      p_approx_location: params.approxLocation ?? null,
      p_client_type: params.clientType ?? null,
      p_metadata: params.metadata ?? {},
    });
  } catch {
    // Non-blocking audit write (safe before migration deploys)
  }
}

export interface SessionHistoryQueryOptions {
  tab?: SessionHistoryTab;
  limit?: number;
  cursor?: string | null;
  skipCache?: boolean;
}

function emptySummary(): SessionHistoryResponse["summary"] {
  return {
    totalSessions: 0,
    activeSessions: 0,
    totalTimeSpentSeconds: 0,
    totalEarningsNgn: null,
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

async function fetchUserMonetizedStatus(db: any, emailLower: string): Promise<boolean> {
  const userRows = await safeBoundedQuery(
    db,
    "users",
    "email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role",
    "email, monetized, monetization_clicks, has_cancelled_monetization",
    null,
    null,
    (q) => q.eq("email", emailLower),
    1
  );
  const uRow = userRows[0] || null;
  const monStatus = computeEffectiveMonetizationStatus({
    email: emailLower,
    monetized: uRow?.monetized,
    monetization_clicks: uRow?.monetization_clicks,
    has_cancelled_monetization: uRow?.has_cancelled_monetization,
    is_career: uRow?.is_career,
    is_affiliate: uRow?.is_affiliate,
    affiliate_role: uRow?.affiliate_role,
    isExempt: isExemptFromBarriersAndInactivity(emailLower, uRow as any),
  });
  return monStatus.isMonetized && !monStatus.hasCancelled;
}

async function fetchSessionRowsPage(
  db: any,
  emailLower: string,
  limit: number,
  cursorIso: string | null
): Promise<{ rows: Array<Record<string, any>>; migrationPending: boolean }> {
  const fetchWithCols = async (cols: string) => {
    let query = db
      .from("user_sessions")
      .select(cols)
      .eq("user_email", emailLower);
    if (cursorIso) {
      query = query.lt("last_active_at", cursorIso);
    }
    return query.order("last_active_at", { ascending: false }).limit(limit + 1);
  };

  try {
    const primaryRes = await fetchWithCols(
      "id, device_id, device_name, os, client_type, approx_location, created_at, last_active_at, expires_at, revoked_at, end_reason, session_duration_seconds, session_clicks_count"
    );
    if (!primaryRes.error && Array.isArray(primaryRes.data)) {
      return { rows: primaryRes.data, migrationPending: false };
    }
    const msg = String(primaryRes.error?.message || "").toLowerCase();
    if (
      primaryRes.error?.code === "42703" ||
      msg.includes("session_duration_seconds") ||
      msg.includes("expires_at") ||
      msg.includes("end_reason")
    ) {
      const fbRes = await fetchWithCols(
        "id, device_id, device_name, os, client_type, approx_location, created_at, last_active_at, revoked_at"
      );
      if (!fbRes.error && Array.isArray(fbRes.data)) {
        return { rows: fbRes.data, migrationPending: false };
      }
    }
    if (primaryRes.error?.code === "42P01" || msg.includes("does not exist")) {
      return { rows: [], migrationPending: true };
    }
  } catch {
    return { rows: [], migrationPending: true };
  }
  return { rows: [], migrationPending: false };
}

function mapPostedContent(
  activeAdRows: Array<Record<string, any>>,
  completedAdRows: Array<Record<string, any>>,
  pendingAdRows: Array<Record<string, any>>,
  activeHlRows: Array<Record<string, any>>,
  pendingHlRows: Array<Record<string, any>>,
  nowMs: number
): { postedAds: SessionHistoryPostItem[]; postedHighlights: SessionHistoryPostItem[]; postedContent: SessionHistoryPostItem[] } {
  const seenAdIds = new Set<string>();
  const postedAds: SessionHistoryPostItem[] = [];
  const pushAd = (row: Record<string, any>, fallbackStatus: string) => {
    const id = String(row.id || "");
    if (!id || seenAdIds.has(id)) return;
    seenAdIds.add(id);
    const titleRaw = String(row.product_name || row.content || "Ad Campaign").trim();
    postedAds.push({
      id,
      kind: "ad",
      title: titleRaw.length > 64 ? `${titleRaw.slice(0, 61)}...` : titleRaw,
      status: String(row.status || (row.completed_at ? "completed" : row.is_paused ? "paused" : fallbackStatus)),
      createdAt: String(row.created_at || new Date(nowMs).toISOString()),
    });
  };
  activeAdRows.forEach((r) => pushAd(r, "active"));
  completedAdRows.forEach((r) => pushAd(r, "completed"));
  pendingAdRows.forEach((r) => pushAd(r, "pending"));

  const seenHlIds = new Set<string>();
  const postedHighlights: SessionHistoryPostItem[] = [];
  const pushHl = (row: Record<string, any>, fallbackStatus: string) => {
    const id = String(row.id || "");
    if (!id || seenHlIds.has(id)) return;
    seenHlIds.add(id);
    const titleRaw = String(row.title || "Daily Highlight").trim();
    postedHighlights.push({
      id,
      kind: "highlight",
      title: titleRaw.length > 64 ? `${titleRaw.slice(0, 61)}...` : titleRaw,
      status: String(row.status || (row.completed_at ? "completed" : row.is_paused ? "paused" : fallbackStatus)),
      createdAt: String(row.created_at || new Date(nowMs).toISOString()),
    });
  };
  activeHlRows.forEach((r) => pushHl(r, "active"));
  pendingHlRows.forEach((r) => pushHl(r, "pending"));

  const postedContent = [...postedAds, ...postedHighlights].sort(
    (a, b) => (toMs(b.createdAt) || 0) - (toMs(a.createdAt) || 0)
  );
  return { postedAds, postedHighlights, postedContent };
}

function splitPayments(paymentRows: Array<Record<string, any>>, isMonetized: boolean, nowMs: number) {
  const withdrawals: SessionHistoryActivityItem[] = [];
  const transactions: SessionHistoryActivityItem[] = [];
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
  return { withdrawals, transactions, earningsRows, totalWithdrawalsNgn, totalTransactionsNgn, totalEarningsNgn };
}

async function computeSessionHistoryUncached(
  emailLower: string,
  currentDeviceIdHash: string | null,
  tab: SessionHistoryTab,
  limit: number,
  cursorIso: string | null
): Promise<SessionHistoryResponse> {
  const db = supabaseReadOnly || supabaseAdmin;
  const nowMs = Date.now();
  const emailEq = (q: any) => q.eq("user_email", emailLower);

  // Lazy per-tab queries: only read the tables required for the requested tab.
  if (tab === "finance") {
    const [isMonetized, paymentRows] = await Promise.all([
      fetchUserMonetizedStatus(db, emailLower),
      safeBoundedQuery(
        db,
        "payments",
        "id, reference, amount, status, type, description, created_at",
        "id, amount, status, type, created_at",
        "created_at",
        null,
        (q) => {
          const base = emailEq(q);
          return cursorIso ? base.lt("created_at", cursorIso) : base;
        },
        limit + 1
      ),
    ]);
    const hasMore = paymentRows.length > limit;
    const pageRows = paymentRows.slice(0, limit);
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]?.created_at || "") || null : null;
    const split = splitPayments(pageRows, isMonetized, nowMs);
    return {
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
  }

  if (tab === "pin") {
    const [isMonetized, secEventRows] = await Promise.all([
      fetchUserMonetizedStatus(db, emailLower),
      safeBoundedQuery(
        db,
        "user_security_events",
        "id, event_type, device_name, approx_location, created_at",
        undefined,
        "created_at",
        null,
        (q) => {
          const base = q
            .eq("user_email", emailLower)
            .in("event_type", ["pin_created", "pin_changed", "pin_reset"]);
          return cursorIso ? base.lt("created_at", cursorIso) : base;
        },
        limit + 1
      ),
    ]);

    const hasMore = secEventRows.length > limit;
    const pageRows = secEventRows.slice(0, limit);
    const pinHistory: SessionHistoryPinEvent[] = [];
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
    return {
      success: true,
      isMonetized,
      generatedAt: new Date(nowMs).toISOString(),
      tab,
      hasMore,
      nextCursor,
      summary: {
        ...emptySummary(),
        pinChangesCount: pinHistory.length,
      },
      sessions: [],
      withdrawals: [],
      transactions: [],
      pinHistory,
      postedContent: [],
    };
  }

  if (tab === "posts") {
    const withCursor = (q: any) => {
      const base = emailEq(q);
      return cursorIso ? base.lt("created_at", cursorIso) : base;
    };
    const [isMonetized, activeAdRows, completedAdRows, pendingAdRows, activeHlRows, pendingHlRows] =
      await Promise.all([
        fetchUserMonetizedStatus(db, emailLower),
        safeBoundedQuery(db, "addsactive", "id, product_name, content, is_paused, completed_at, created_at", "id, content, created_at", "created_at", null, withCursor, limit),
        safeBoundedQuery(db, "completed_ads", "id, product_name, content, completed_at, created_at", "id, content, created_at", "created_at", null, withCursor, limit),
        safeBoundedQuery(db, "adds", "id, product_name, content, status, created_at", "id, content, created_at", "created_at", null, withCursor, limit),
        safeBoundedQuery(db, "newsactive", "id, title, is_paused, completed_at, created_at", "id, title, created_at", "created_at", null, withCursor, limit),
        safeBoundedQuery(db, "news", "id, title, status, created_at", "id, title, created_at", "created_at", null, withCursor, limit),
      ]);
    const { postedAds, postedHighlights, postedContent } = mapPostedContent(
      activeAdRows,
      completedAdRows,
      pendingAdRows,
      activeHlRows,
      pendingHlRows,
      nowMs
    );
    const hasMore = postedContent.length > limit;
    const pageItems = postedContent.slice(0, limit);
    const nextCursor = hasMore ? pageItems[pageItems.length - 1]?.createdAt || null : null;
    return {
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
  }

  // `tab === "sessions"` (bounded, fast, cursor-paginated) OR `tab === "all"` (legacy callers/tests)
  const includeFullHistory = tab === "all";
  const sessRes = await fetchSessionRowsPage(db, emailLower, limit, cursorIso);
  const hasMoreSessions = sessRes.rows.length > limit;
  const sessionPage = sessRes.rows.slice(0, limit);
  const nextSessionCursor = hasMoreSessions
    ? String(sessionPage[sessionPage.length - 1]?.last_active_at || "") || null
    : null;

  // Short-circuit: when `tab === "sessions"` has zero sessions, skip all 11 correlation queries
  if (!includeFullHistory && sessionPage.length === 0) {
    const isMonetized = await fetchUserMonetizedStatus(db, emailLower);
    return {
      success: true,
      isMonetized,
      migrationPending: sessRes.migrationPending,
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
  }

  // Scope activity correlation strictly to the time span of the current session page (huge DB savings!)
  const pageStartMs = sessionPage.reduce((min, r) => {
    const ms = toMs(r.created_at);
    return Number.isFinite(ms) ? Math.min(min, ms) : min;
  }, Number.POSITIVE_INFINITY);
  const windowStartIso =
    Number.isFinite(pageStartMs) && !includeFullHistory
      ? new Date(pageStartMs - 60_000).toISOString()
      : null;

  const withWindow = (col: string) => (q: any) => {
    const base = emailEq(q);
    return windowStartIso ? base.gte(col, windowStartIso) : base;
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
    fetchUserMonetizedStatus(db, emailLower),
    safeBoundedQuery(db, "payments", "id, reference, amount, status, type, description, created_at", "id, amount, status, type, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 250 : 120),
    safeBoundedQuery(db, "ad_bookmarks", "id, ad_id, created_at", undefined, "created_at", windowStartIso, emailEq, includeFullHistory ? 250 : 120),
    safeBoundedQuery(db, "addsactive", "id, product_name, content, is_paused, completed_at, created_at", "id, content, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 100 : 40),
    safeBoundedQuery(db, "completed_ads", "id, product_name, content, completed_at, created_at", "id, content, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 100 : 40),
    safeBoundedQuery(db, "adds", "id, product_name, content, status, created_at", "id, content, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 100 : 40),
    safeBoundedQuery(db, "newsactive", "id, title, is_paused, completed_at, created_at", "id, title, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 100 : 40),
    safeBoundedQuery(db, "news", "id, title, status, created_at", "id, title, created_at", "created_at", windowStartIso, emailEq, includeFullHistory ? 100 : 40),
    safeBoundedQuery(db, "ad_impressions", "ad_id, view_count, total_focus_seconds, last_viewed_at", "ad_id, view_count, last_viewed_at", "last_viewed_at", windowStartIso, withWindow("last_viewed_at"), includeFullHistory ? 500 : 150),
    safeBoundedQuery(db, "ad_cta_clicks", "ad_id, click_count, last_clicked_at", undefined, "last_clicked_at", windowStartIso, withWindow("last_clicked_at"), includeFullHistory ? 250 : 100),
    safeBoundedQuery(
      db,
      "user_security_events",
      "id, event_type, device_name, approx_location, created_at",
      undefined,
      "created_at",
      windowStartIso,
      (q) => q.eq("user_email", emailLower).in("event_type", ["pin_created", "pin_changed", "pin_reset"]),
      includeFullHistory ? 100 : 30
    ),
  ]);

  // Only fall back to scanning notifications when user_security_events returned 0 rows in `all` mode
  let pinNotifRows: Array<Record<string, any>> = [];
  if (includeFullHistory || secEventRows.length === 0) {
    pinNotifRows = await safeBoundedQuery(
      db,
      "notifications",
      "id, title, created_at",
      undefined,
      "created_at",
      windowStartIso,
      (q) => q.eq("user_email", emailLower),
      30
    );
  }

  const { postedAds, postedHighlights, postedContent } = mapPostedContent(
    activeAdRows,
    completedAdRows,
    pendingAdRows,
    activeHlRows,
    pendingHlRows,
    nowMs
  );
  const split = splitPayments(paymentRows, isMonetized, nowMs);

  const pinHistory: SessionHistoryPinEvent[] = [];
  const pinTimestamps: number[] = [];
  for (const ev of secEventRows) {
    const evType = String(ev.event_type || "");
    if (evType !== "pin_created" && evType !== "pin_changed" && evType !== "pin_reset") continue;
    const ts = String(ev.created_at || "");
    const ms = toMs(ts);
    if (Number.isFinite(ms)) pinTimestamps.push(ms);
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
    if (Number.isFinite(ms) && pinTimestamps.some((existing) => Math.abs(existing - ms) < 120_000)) {
      continue;
    }
    if (Number.isFinite(ms)) pinTimestamps.push(ms);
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

  let totalImpClicks = 0;
  for (const imp of impRows) totalImpClicks += Math.max(1, Number(imp.view_count || 1));
  let totalCtaClicks = 0;
  for (const cta of ctaRows) totalCtaClicks += Math.max(1, Number(cta.click_count || 1));
  let totalTimeSpentSeconds = 0;
  let totalTrackedClicks = 0;

  const sessions: SessionHistoryEntry[] = sessionPage.map((row) => {
    const createdAt = String(row.created_at || new Date(nowMs).toISOString());
    const lastActiveAt = String(row.last_active_at || createdAt);
    const expiresAt = row.expires_at ? String(row.expires_at) : null;
    const revokedAt = row.revoked_at ? String(row.revoked_at) : null;
    const endReason = row.end_reason
      ? (String(row.end_reason) as SessionHistoryEntry["endReason"])
      : revokedAt
      ? "signout"
      : null;
    const startMs = toMs(createdAt) || nowMs;
    const endMs = revokedAt ? toMs(revokedAt) || toMs(lastActiveAt) || nowMs : toMs(lastActiveAt) || nowMs;
    const recordedSec = Math.max(0, Number(row.session_duration_seconds || 0));
    const spanSec = Math.max(0, Math.round((endMs - startMs) / 1000));
    const durationSeconds = recordedSec > 0 ? recordedSec : Math.min(spanSec, 86_400);
    totalTimeSpentSeconds += durationSeconds;

    let sWithdrawalsCount = 0;
    let sWithdrawalsNgn = 0;
    for (const w of split.withdrawals) {
      if (isWithinWindow(w.createdAt, startMs, endMs)) {
        sWithdrawalsCount += 1;
        sWithdrawalsNgn = round2(sWithdrawalsNgn + w.amountNgn);
      }
    }
    let sTxCount = 0;
    let sTxNgn = 0;
    for (const t of split.transactions) {
      if (isWithinWindow(t.createdAt, startMs, endMs)) {
        sTxCount += 1;
        sTxNgn = round2(sTxNgn + t.amountNgn);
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
    const sBookmarks = bookmarkRows.filter((b) => isWithinWindow(b.created_at, startMs, endMs)).length;
    const sAds = postedAds.filter((a) => isWithinWindow(a.createdAt, startMs, endMs)).length;
    const sHls = postedHighlights.filter((h) => isWithinWindow(h.createdAt, startMs, endMs)).length;

    let sClicksWindow = 0;
    for (const imp of impRows) {
      if (isWithinWindow(imp.last_viewed_at, startMs, endMs)) {
        sClicksWindow += Math.max(1, Number(imp.view_count || 1));
      }
    }
    for (const cta of ctaRows) {
      if (isWithinWindow(cta.last_clicked_at, startMs, endMs)) {
        sClicksWindow += Math.max(1, Number(cta.click_count || 1));
      }
    }
    const clicksCount = Math.max(Math.max(0, Number(row.session_clicks_count || 0)), sClicksWindow);
    totalTrackedClicks += clicksCount;

    return {
      id: String(row.id),
      deviceName: String(row.device_name || "Unknown device"),
      os: String(row.os || "Unknown OS"),
      clientType:
        row.client_type === "ios" || row.client_type === "android"
          ? row.client_type
          : "web",
      approxLocation: row.approx_location ? String(row.approx_location) : null,
      createdAt,
      lastActiveAt,
      expiresAt,
      revokedAt,
      endReason,
      isCurrent: Boolean(currentDeviceIdHash && row.device_id === currentDeviceIdHash),
      isActive: !revokedAt,
      durationSeconds,
      earningsNgn: sEarnNgn,
      withdrawalsCount: sWithdrawalsCount,
      withdrawalsNgn: sWithdrawalsNgn,
      transactionsCount: sTxCount,
      transactionsNgn: sTxNgn,
      bookmarksCount: sBookmarks,
      adsPostedCount: sAds,
      highlightsPostedCount: sHls,
      clicksCount,
    };
  });

  const fallbackImpTime = impRows.reduce(
    (acc, r) => acc + Math.max(0, Number(r.total_focus_seconds || 0)),
    0
  );

  return {
    success: true,
    isMonetized,
    migrationPending: sessRes.migrationPending,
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

export async function getUserSessionHistory(
  email: string,
  currentDeviceIdHash: string | null = null,
  options?: SessionHistoryQueryOptions
): Promise<SessionHistoryResponse> {
  const emailLower = email.toLowerCase().trim();
  const tab: SessionHistoryTab = options?.tab || "all";
  const limit = clampLimit(options?.limit);
  const cursorIso = sanitizeCursor(options?.cursor);

  // Skip caching only when explicitly requested (e.g. unit tests or manual refresh)
  if (options?.skipCache) {
    return computeSessionHistoryUncached(emailLower, currentDeviceIdHash, tab, limit, cursorIso);
  }

  const cacheSuffix = `${emailLower}:${tab}:${limit}:${cursorIso || "head"}:${currentDeviceIdHash || "none"}`;
  return withCoalescedCache<SessionHistoryResponse>(
    `session_history:${cacheSuffix}`,
    `session_history:v2:${cacheSuffix}`,
    () => computeSessionHistoryUncached(emailLower, currentDeviceIdHash, tab, limit, cursorIso),
    { l1TtlMs: SESSION_HISTORY_L1_TTL_MS, redisTtlSeconds: SESSION_HISTORY_REDIS_TTL_S }
  );
}
