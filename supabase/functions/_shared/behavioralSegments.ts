// supabase/functions/_shared/behavioralSegments.ts
// Edge parity for lib/targeting/behavioralSegmentDefs.ts + behavioralSegments.ts

import { upstashPipeline } from "./rateLimit.ts";

export interface EdgeUserBehavioralSnapshot {
  email: string;
  isMonetized: boolean;
  totalEarned: number;
  totalFocusSeconds: number;
  totalViews: number;
  totalClicks: number;
  buyClicks: number;
  lastActiveAtMs: number;
  isAdvertiser: boolean;
  isRunningAdvertiser: boolean;
  advertiserTotalSpend: number;
}

const L1_BEHAVIOR_TTL_MS = 60_000;
const L2_BEHAVIOR_TTL_SECONDS = 300;
const MAX_L1_BEHAVIOR_ENTRIES = 5000;
const l1BehaviorCache = new Map<
  string,
  { snapshot: EdgeUserBehavioralSnapshot; expiresAt: number }
>();

export function clearEdgeBehaviorCacheForTest(): void {
  l1BehaviorCache.clear();
}

export function emptyBehavioralSnapshotEdge(email: string): EdgeUserBehavioralSnapshot {
  return {
    email,
    isMonetized: false,
    totalEarned: 0,
    totalFocusSeconds: 0,
    totalViews: 0,
    totalClicks: 0,
    buyClicks: 0,
    lastActiveAtMs: 0,
    isAdvertiser: false,
    isRunningAdvertiser: false,
    advertiserTotalSpend: 0,
  };
}

export function parseTargetingListEdge(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean);
        }
      } catch {
        // Fall through to Postgres/CSV parsing
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(/[\s,;]+/)
      .map((s) => s.trim().replace(/^["']+|["']+$/g, "").toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function matchesSingleSegmentEdge(
  seg: string,
  isMonetized: boolean,
  snap: EdgeUserBehavioralSnapshot | null | undefined,
  nowMs: number,
): boolean {
  const s = seg.trim().toLowerCase();
  const effMonetized = Boolean(isMonetized || snap?.isMonetized);
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  switch (s) {
    case "all":
      return true;
    case "monetized":
      return effMonetized;
    case "unmonetized":
      return !effMonetized;
    case "clickers":
      return (snap?.totalClicks ?? 0) >= 1;
    case "top_clickers":
      return (snap?.totalClicks ?? 0) >= 5;
    case "buy_clickers":
      return (snap?.buyClicks ?? 0) >= 1;
    case "top_earners":
      return (snap?.totalEarned ?? 0) >= 500;
    case "high_attention":
      return (snap?.totalFocusSeconds ?? 0) >= 300;
    case "most_active":
      return (
        (snap?.totalViews ?? 0) >= 20 ||
        ((snap?.lastActiveAtMs ?? 0) > 0 && nowMs - (snap?.lastActiveAtMs ?? 0) <= sevenDaysMs)
      );
    case "advertisers_all":
      return Boolean(snap?.isAdvertiser);
    case "advertisers_running":
      return Boolean(snap?.isRunningAdvertiser);
    case "advertisers_top":
      return Boolean(snap?.isAdvertiser && (snap?.advertiserTotalSpend ?? 0) >= 10000);
    default:
      // Fail closed on unknown segment identifiers so future restricted cohorts never leak
      return false;
  }
}

/**
 * Evaluates whether a viewer matches behavioral segment(s) and/or an explicit email list.
 * Matches Web lib/targeting/behavioralSegmentDefs.ts (OR semantics across selected segments/emails).
 */
export function matchesBehavioralTargetingEdge(params: {
  segments?: unknown;
  targetEmails?: unknown;
  viewerEmail: string;
  isMonetized: boolean;
  snapshot?: EdgeUserBehavioralSnapshot | null;
  nowMs?: number;
}): boolean {
  const cleanViewer = String(params.viewerEmail || "").trim().toLowerCase();
  const segments = parseTargetingListEdge(params.segments);
  const emails = parseTargetingListEdge(params.targetEmails);

  if (segments.length === 0 && emails.length === 0) {
    return true;
  }

  if (cleanViewer && emails.includes(cleanViewer)) {
    return true;
  }

  const nowMs = params.nowMs ?? Date.now();
  return segments.some((seg) =>
    matchesSingleSegmentEdge(seg, params.isMonetized, params.snapshot, nowMs),
  );
}

/**
 * O(1) per-user behavioral snapshot loader (L1 -> L2 Upstash Redis -> PK lookup on rollups).
 * Never scans large tables; returns safe zeroed defaults if rollup tables are absent/unreachable.
 */
export async function getUserBehavioralSnapshotEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  rawEmail: string,
): Promise<EdgeUserBehavioralSnapshot> {
  const email = String(rawEmail || "").trim().toLowerCase();
  if (!email) return emptyBehavioralSnapshotEdge("");

  const now = Date.now();
  const l1 = l1BehaviorCache.get(email);
  if (l1 && now < l1.expiresAt) {
    return l1.snapshot;
  }

  const redisKey = `cache:user_behavior:${email}`;
  try {
    const rows = await upstashPipeline([["GET", redisKey]], 800);
    const raw = typeof rows?.[0]?.result === "string" ? rows[0].result : null;
    if (raw) {
      const parsed = JSON.parse(raw) as EdgeUserBehavioralSnapshot;
      if (parsed && typeof parsed.email === "string") {
        l1BehaviorCache.set(email, { snapshot: parsed, expiresAt: now + L1_BEHAVIOR_TTL_MS });
        return parsed;
      }
    }
  } catch {
    // Fall through to DB lookup
  }

  const snap = emptyBehavioralSnapshotEdge(email);
  let hasListenerOk = false;
  let hasAdvertiserOk = false;
  let hadError = false;
  let onlyMissingTable = true;
  try {
    const [listenerRes, advertiserRes] = await Promise.all([
      supabase
        .from("admin_listener_rollup")
        .select(
          "is_monetized, total_earned, total_focus_seconds, total_views, total_clicks, buy_clicks, last_active_at",
        )
        .eq("user_email", email)
        .maybeSingle(),
      supabase
        .from("admin_advertiser_rollup")
        .select("total_spend, total_ads_count, is_currently_running")
        .eq("user_email", email)
        .maybeSingle(),
    ]);

    if (listenerRes?.error) {
      hadError = true;
      if (listenerRes.error.code !== "42P01") onlyMissingTable = false;
    } else {
      hasListenerOk = true;
      if (listenerRes?.data) {
        const l = listenerRes.data as Record<string, unknown>;
        snap.isMonetized = Boolean(l.is_monetized);
        snap.totalEarned = Math.max(0, Number(l.total_earned || 0) || 0);
        snap.totalFocusSeconds = Math.max(0, Number(l.total_focus_seconds || 0) || 0);
        snap.totalViews = Math.max(0, Number(l.total_views || 0) || 0);
        snap.totalClicks = Math.max(0, Number(l.total_clicks || 0) || 0);
        snap.buyClicks = Math.max(0, Number(l.buy_clicks || 0) || 0);
        const ms = l.last_active_at ? Date.parse(String(l.last_active_at)) : 0;
        snap.lastActiveAtMs = Number.isFinite(ms) ? ms : 0;
      }
    }

    if (advertiserRes?.error) {
      hadError = true;
      if (advertiserRes.error.code !== "42P01") onlyMissingTable = false;
    } else {
      hasAdvertiserOk = true;
      if (advertiserRes?.data) {
        const a = advertiserRes.data as Record<string, unknown>;
        snap.advertiserTotalSpend = Math.max(0, Number(a.total_spend || 0) || 0);
        snap.isAdvertiser =
          Number(a.total_ads_count || 0) > 0 || snap.advertiserTotalSpend > 0;
        snap.isRunningAdvertiser = Boolean(a.is_currently_running);
      }
    }
  } catch {
    hadError = true;
    onlyMissingTable = false;
  }

  // Never poison L1 or shared L2 Redis with zeroed fallback snapshots during transient DB errors
  if (!hadError || onlyMissingTable) {
    if (l1BehaviorCache.size >= MAX_L1_BEHAVIOR_ENTRIES) {
      const firstKey = l1BehaviorCache.keys().next().value;
      if (firstKey) l1BehaviorCache.delete(firstKey);
    }
    l1BehaviorCache.set(email, { snapshot: snap, expiresAt: now + L1_BEHAVIOR_TTL_MS });
  }

  if (hasListenerOk && hasAdvertiserOk && !hadError) {
    upstashPipeline(
      [["SET", redisKey, JSON.stringify(snap), "EX", String(L2_BEHAVIOR_TTL_SECONDS)]],
      800,
    ).catch(() => {});
  }

  return snap;
}
