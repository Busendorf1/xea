import redisConnection, * as redisModule from "@/lib/redis";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import type { UserBehavioralSnapshot } from "./behavioralSegmentDefs";

export * from "./behavioralSegmentDefs";

const L1_BEHAVIOR_TTL_MS = 60_000;
const L2_BEHAVIOR_TTL_SECONDS = 300;
const MAX_L1_BEHAVIOR_ENTRIES = 5000;
const l1BehaviorCache = new Map<string, { snapshot: UserBehavioralSnapshot; expiresAt: number }>();

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) return false;
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function emptySnapshot(email: string): UserBehavioralSnapshot {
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

/**
 * O(1) per-user behavioral snapshot loader (L1 -> L2 Redis -> PK lookup on listener + advertiser rollups).
 * Never scans large tables; returns safe zeroed defaults if rollup tables are not migrated yet.
 */
export async function getUserBehavioralSnapshot(
  rawEmail: string
): Promise<UserBehavioralSnapshot> {
  const email = String(rawEmail || "").trim().toLowerCase();
  if (!email) return emptySnapshot("");

  const now = Date.now();
  const l1 = l1BehaviorCache.get(email);
  if (l1 && now < l1.expiresAt) {
    return l1.snapshot;
  }

  const redisKey = `cache:user_behavior:${email}`;
  if (isRedisAvailable() && typeof (redisConnection as any)?.get === "function") {
    try {
      const cached = await redisConnection.get(redisKey);
      if (cached) {
        const parsed = JSON.parse(cached) as UserBehavioralSnapshot;
        if (parsed && typeof parsed.email === "string") {
          l1BehaviorCache.set(email, { snapshot: parsed, expiresAt: now + L1_BEHAVIOR_TTL_MS });
          return parsed;
        }
      }
    } catch {}
  }

  const snap = emptySnapshot(email);
  let hasListenerOk = false;
  let hasAdvertiserOk = false;
  let hadError = false;
  let onlyMissingTable = true;
  try {
    const [listenerRes, advertiserRes] = await Promise.all([
      supabaseReadOnly
        .from("admin_listener_rollup")
        .select(
          "is_monetized, total_earned, total_focus_seconds, total_views, total_clicks, buy_clicks, last_active_at"
        )
        .eq("user_email", email)
        .maybeSingle(),
      supabaseReadOnly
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
        const l = listenerRes.data as Record<string, any>;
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
        const a = advertiserRes.data as Record<string, any>;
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

  if (
    hasListenerOk &&
    hasAdvertiserOk &&
    !hadError &&
    isRedisAvailable() &&
    typeof (redisConnection as any)?.set === "function"
  ) {
    redisConnection
      .set(redisKey, JSON.stringify(snap), "EX", L2_BEHAVIOR_TTL_SECONDS)
      .catch(() => {});
  }

  return snap;
}
