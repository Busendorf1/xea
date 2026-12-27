import { computeCampaignBroadeningPlanEdge } from "./targeting.ts";
import { upstashPipeline } from "./rateLimit.ts";

export const EIGHT_HOUR_WINDOW_SECONDS = 8 * 3600;

export function resolveDailyRetargetMultiplierEdge(
  ad: Record<string, unknown> | null | undefined,
): number {
  if (!ad) return 1;
  const plan = computeCampaignBroadeningPlanEdge(ad as any, Date.now());
  const explicitDaily = Math.floor(Number(ad.daily_retarget_cap ?? 0) || 0);
  const planDaily = Math.max(1, Math.floor(Number(plan?.dailyUserCap || 1)));
  return Math.max(1, explicitDaily > 0 ? Math.max(explicitDaily, planDaily) : planDaily);
}

export function computeEightHourWindowCapEdge(dailyRetargetMultiplier: number): number {
  const x = Math.max(1, Math.floor(Number(dailyRetargetMultiplier) || 1));
  return x * 2;
}

export function computeEarnRetargetSpacingMsEdge(dailyRetargetMultiplier: number): number {
  const x = Math.max(1, Math.floor(Number(dailyRetargetMultiplier) || 1));
  return Math.floor(86_400_000 / x);
}

export interface EightHourQuotaEdgeResult {
  allowed: boolean;
  count: number;
  limit: number;
  resetInSeconds: number;
  unavailable?: boolean;
}

/**
 * Enforces `2 * X` cap per `(user, ad, channel)` within an 8-hour window.
 * Uses Upstash Redis atomic Lua/pipeline first, falling back to `consume_ad_8h_window_quota` RPC.
 */
export async function consumeEightHourWindowQuotaEdge(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  userEmail: string;
  channel: string;
  dailyRetargetMultiplier?: number;
}): Promise<EightHourQuotaEdgeResult> {
  const cleanAdId = String(params.adId || "").trim();
  const emailLower = String(params.userEmail || "").toLowerCase().trim();
  const cleanChannel = String(params.channel || "").toLowerCase().trim() || "generic";
  const limit = computeEightHourWindowCapEdge(params.dailyRetargetMultiplier ?? 1);

  if (!cleanAdId || !emailLower) {
    return { allowed: false, count: 0, limit, resetInSeconds: EIGHT_HOUR_WINDOW_SECONDS };
  }

  const key = `ad:8h_win:${emailLower}:${cleanAdId}:${cleanChannel}`;

  const luaScript = `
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

  try {
    const evalRes = await upstashPipeline([
      ["EVAL", luaScript, 1, key, String(limit), String(EIGHT_HOUR_WINDOW_SECONDS)],
    ]);
    const entry = evalRes?.[0];
    const rawArr = entry && !entry.error ? entry.result : null;
    if (Array.isArray(rawArr) && rawArr.length >= 2) {
      const rawStatus = rawArr[0];
      const statusNum =
        typeof rawStatus === "number"
          ? rawStatus
          : typeof rawStatus === "string" && rawStatus.trim() !== ""
            ? Number(rawStatus)
            : NaN;
      if (statusNum === 0 || statusNum === 1) {
        return {
          allowed: statusNum === 1,
          count: Number(rawArr[1] || 0),
          limit,
          resetInSeconds: Math.max(1, Number(rawArr[2] || EIGHT_HOUR_WINDOW_SECONDS)),
        };
      }
    }
  } catch {
    // Fall back to DB RPC
  }

  try {
    const { data, error } = await params.supabase.rpc("consume_ad_8h_window_quota", {
      p_ad_id: cleanAdId,
      p_user_email: emailLower,
      p_channel: cleanChannel,
      p_limit: limit,
    });
    if (
      !error &&
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      typeof (data as Record<string, unknown>).allowed === "boolean"
    ) {
      return {
        allowed: Boolean((data as Record<string, unknown>).allowed),
        count: Number((data as Record<string, unknown>).count || 0),
        limit: Number((data as Record<string, unknown>).limit || limit),
        resetInSeconds: Math.max(
          1,
          Number((data as Record<string, unknown>).reset_in_seconds || EIGHT_HOUR_WINDOW_SECONDS),
        ),
      };
    }
  } catch {
    // Fail closed when both Redis and DB quota enforcement are unavailable
  }

  return { allowed: false, count: limit, limit, resetInSeconds: 60, unavailable: true };
}
