import redisConnection, { isRedisReady } from "@/lib/redis";
import { computeCampaignBroadeningPlan } from "@/lib/targeting/broadeningPlan";

export const EIGHT_HOUR_WINDOW_SECONDS = 8 * 3600; // 28,800 seconds
export const EIGHT_HOUR_WINDOW_MS = EIGHT_HOUR_WINDOW_SECONDS * 1000;

/**
 * Resolves the campaign's daily retargeting multiplier `X`:
 * - Default is `1` (1 view/day -> cap = 2 per 8h window).
 * - If retargeted `X` times/day (e.g. `3x/day`), returns `X` (`3` -> cap = `6` per 8h window).
 */
export function resolveDailyRetargetMultiplier(ad: Record<string, any> | null | undefined): number {
  if (!ad) return 1;
  const plan = computeCampaignBroadeningPlan(ad as any);
  const explicitDaily = Math.floor(Number((ad as any).daily_retarget_cap ?? 0) || 0);
  const planDaily = Math.max(1, Math.floor(Number(plan?.dailyUserCap || 1)));
  return Math.max(1, explicitDaily > 0 ? Math.max(explicitDaily, planDaily) : planDaily);
}

/**
 * Computes the 8-hour window cap per channel (`2 * X`).
 * - Default (X = 1): 2 clicks per CTA channel / 2 seen impressions per 8h.
 * - Retargeted (e.g. X = 3): 6 clicks per CTA channel / 6 seen impressions per 8h.
 */
export function computeEightHourWindowCap(dailyRetargetMultiplier: number): number {
  const x = Math.max(1, Math.floor(Number(dailyRetargetMultiplier) || 1));
  return x * 2;
}

/**
 * Computes well-spaced Earn+ interval across 24 hours for `X` daily retargets:
 * - X = 1 -> 24h (86,400,000 ms)
 * - X = 2 -> 12h (43,200,000 ms)
 * - X = 3 ->  8h (28,800,000 ms)
 */
export function computeEarnRetargetSpacingMs(dailyRetargetMultiplier: number): number {
  const x = Math.max(1, Math.floor(Number(dailyRetargetMultiplier) || 1));
  const raw = Math.floor(86_400_000 / x);
  return x > 12 ? Math.max(5 * 60_000, raw) : Math.max(2 * 3600_000, Math.min(86_400_000, raw));
}

export interface EightHourQuotaResult {
  allowed: boolean;
  count: number;
  limit: number;
  resetInSeconds: number;
}

const CONSUME_8H_QUOTA_LUA = `
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
local lim = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
if c >= lim then
  local rem = tonumber(redis.call('TTL', KEYS[1]) or ttl)
  if rem < 1 then rem = ttl end
  return {0, c, rem}
end
local nextc = redis.call('INCR', KEYS[1])
if nextc == 1 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
local rem = tonumber(redis.call('TTL', KEYS[1]) or ttl)
if rem < 1 then rem = ttl end
return {1, nextc, rem}
`;

// Bounded in-process L1 guard for environments where Redis & RPC are mocked/offline
const l1WindowCache = new Map<string, { count: number; expiresAt: number }>();
const L1_WINDOW_MAX = 50_000;

function consumeL1Fallback(key: string, limit: number, nowMs = Date.now()): EightHourQuotaResult {
  if (l1WindowCache.size > L1_WINDOW_MAX) {
    l1WindowCache.clear();
  }
  const existing = l1WindowCache.get(key);
  if (!existing || existing.expiresAt <= nowMs) {
    l1WindowCache.set(key, { count: 1, expiresAt: nowMs + EIGHT_HOUR_WINDOW_MS });
    return { allowed: true, count: 1, limit, resetInSeconds: EIGHT_HOUR_WINDOW_SECONDS };
  }
  const resetInSeconds = Math.max(1, Math.ceil((existing.expiresAt - nowMs) / 1000));
  if (existing.count >= limit) {
    return { allowed: false, count: existing.count, limit, resetInSeconds };
  }
  existing.count += 1;
  return { allowed: true, count: existing.count, limit, resetInSeconds };
}

/**
 * Atomically checks and consumes 1 slot in the user's 8-hour window for `(adId, channel)`.
 * Each CTA/contact channel and `"seen"` gets its own fair allocation of `2 * X`.
 * When `allowed === false`, callers MUST NOT increment advertiser campaign metrics
 * or user monetization progress counters.
 */
export async function consumeEightHourWindowQuota(params: {
  adId: string;
  userEmail: string;
  channel: string;
  dailyRetargetMultiplier?: number;
  supabaseAdmin?: any;
}): Promise<EightHourQuotaResult> {
  const cleanAdId = String(params.adId || "").trim();
  const emailLower = String(params.userEmail || "").toLowerCase().trim();
  const cleanChannel = String(params.channel || "").toLowerCase().trim() || "generic";
  const limit = computeEightHourWindowCap(params.dailyRetargetMultiplier ?? 1);

  if (!cleanAdId || !emailLower) {
    return { allowed: false, count: 0, limit, resetInSeconds: EIGHT_HOUR_WINDOW_SECONDS };
  }

  const redisKey = `ad:8h_win:${emailLower}:${cleanAdId}:${cleanChannel}`;

  if (isRedisReady()) {
    try {
      if (typeof (redisConnection as any).eval === "function") {
        const res = await (redisConnection as any).eval(
          CONSUME_8H_QUOTA_LUA,
          1,
          redisKey,
          String(limit),
          String(EIGHT_HOUR_WINDOW_SECONDS)
        );
        if (Array.isArray(res) && res.length >= 2) {
          return {
            allowed: Number(res[0]) === 1,
            count: Number(res[1] || 0),
            limit,
            resetInSeconds: Math.max(1, Number(res[2] || EIGHT_HOUR_WINDOW_SECONDS)),
          };
        }
      }
      // Fallback if Redis mock/client lacks eval
      const curRaw = await redisConnection.get(redisKey).catch(() => null);
      const curCount = Math.max(0, Math.floor(Number(curRaw || 0) || 0));
      if (curCount >= limit) {
        return {
          allowed: false,
          count: curCount,
          limit,
          resetInSeconds: EIGHT_HOUR_WINDOW_SECONDS,
        };
      }
      const nextCount = await redisConnection.incr(redisKey).catch(() => curCount + 1);
      if (nextCount === 1) {
        await redisConnection.expire(redisKey, EIGHT_HOUR_WINDOW_SECONDS).catch(() => {});
      }
      return {
        allowed: nextCount <= limit,
        count: nextCount,
        limit,
        resetInSeconds: EIGHT_HOUR_WINDOW_SECONDS,
      };
    } catch {
      // Fall through to DB RPC / L1
    }
  }

  if (params.supabaseAdmin && typeof params.supabaseAdmin.rpc === "function") {
    try {
      const { data, error } = await params.supabaseAdmin.rpc("consume_ad_8h_window_quota", {
        p_ad_id: cleanAdId,
        p_user_email: emailLower,
        p_channel: cleanChannel,
        p_limit: limit,
      });
      if (!error && data && typeof data === "object") {
        return {
          allowed: Boolean((data as any).allowed),
          count: Number((data as any).count || 0),
          limit: Number((data as any).limit || limit),
          resetInSeconds: Math.max(1, Number((data as any).reset_in_seconds || EIGHT_HOUR_WINDOW_SECONDS)),
        };
      }
    } catch {
      // Fall through to L1
    }
  }

  return consumeL1Fallback(redisKey, limit);
}

/**
 * Checks whether a user is allowed to claim another Earn+ reward on a retargeted ad
 * under well-spaced 24-hour intervals (`24h / X`, e.g., every 8 hours for `3x/day`).
 */
export function evaluateEarnRetargetCooldown(params: {
  lastEarnedOrViewedAtMs?: number | null;
  viewCount?: number;
  effectiveUserCap?: number;
  dailyRetargetMultiplier?: number;
  nowMs?: number;
}): { allowed: boolean; earnSpacingMs: number; retryAfterSeconds: number; nextEarnAtMs: number | null } {
  const nowMs = params.nowMs ?? Date.now();
  const viewCount = Math.max(0, Math.floor(Number(params.viewCount || 0)));
  const dailyRetargets = Math.max(1, Math.floor(Number(params.dailyRetargetMultiplier || 1)));
  const earnSpacingMs = computeEarnRetargetSpacingMs(dailyRetargets);

  if (viewCount <= 0 || !params.lastEarnedOrViewedAtMs || !Number.isFinite(params.lastEarnedOrViewedAtMs)) {
    return { allowed: true, earnSpacingMs, retryAfterSeconds: 0, nextEarnAtMs: null };
  }

  // 2-minute tolerance at boundary so scheduled reminders / slight clock skew don't falsely reject
  const toleranceMs = 120_000;
  const elapsedMs = Math.max(0, nowMs - params.lastEarnedOrViewedAtMs);
  if (elapsedMs + toleranceMs < earnSpacingMs) {
    const nextEarnAtMs = params.lastEarnedOrViewedAtMs + earnSpacingMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((nextEarnAtMs - nowMs) / 1000));
    return { allowed: false, earnSpacingMs, retryAfterSeconds, nextEarnAtMs };
  }

  return { allowed: true, earnSpacingMs, retryAfterSeconds: 0, nextEarnAtMs: null };
}
