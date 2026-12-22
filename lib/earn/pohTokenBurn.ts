import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";

const MAX_POH_RETRIES = 2;
const MAX_POH_L1_ENTRIES = 5000;
const POH_CHALLENGE_TYPES = ["swipe", "hold", "tap"] as const;
export const l1PohRetries = new Map<string, { count: number; expiresAt: number }>();

const ATOMIC_POH_FAIL_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
if KEYS[2] ~= "" then
  redis.call("DEL", KEYS[2])
end
return count
`;

export const ATTENTION_PACE_TTL_SEC = 12;

export const ATOMIC_BURN_EARN_LUA = `
if KEYS[1] ~= "" then
  local tOk = redis.call("SET", KEYS[1], "1", "EX", 7500, "NX")
  if not tOk then
    if KEYS[2] ~= "" then
      redis.call("DEL", KEYS[2])
    end
    return "TELEMETRY_REPLAY"
  end
end
local paceOk = redis.call("SET", KEYS[3], "1", "EX", ${ATTENTION_PACE_TTL_SEC}, "NX")
if not paceOk then
  return "PACE_LOCKED"
end
local tokOk = redis.call("SET", KEYS[4], "1", "EX", 7500, "NX")
if not tokOk then
  return "TOKEN_REPLAYED"
end
redis.call("DEL", KEYS[5])
redis.call("SET", KEYS[6], "1", "EX", 7500, "NX")
redis.call("SET", KEYS[7], "1", "EX", 7500, "NX")
return "OK"
`;

export const ATOMIC_BURN_MUTUAL_LUA = `
local paceOk = redis.call("SET", KEYS[1], "1", "EX", 2, "NX")
if not paceOk then
  return "PACE_LOCKED"
end
local tokOk = redis.call("SET", KEYS[2], "1", "EX", 7500, "NX")
if not tokOk then
  return "TOKEN_REPLAYED"
end
redis.call("SET", KEYS[3], "1", "EX", 7500, "NX")
return "OK"
`;

export interface EarnSecurityCheckInput {
  adId: string;
  type: "earn" | "mutual";
  emailKey: string;
  rawEmail: string;
  userId?: string;
  resolveLegacyUserId?: () => Promise<string | null>;
  token?: unknown;
  servedAt?: unknown;
  viewToken?: unknown;
  viewStartedAt?: unknown;
  telemetry?: unknown;
  bonusSecondsInput?: unknown;
  rapidClickLockKey?: string;
  adDetail?: Record<string, any> | null;
  deferTokenBurn?: boolean;
}

export interface EarnTokenBurnContext {
  type: "earn" | "mutual";
  adId: string;
  emailKey: string;
  tokenHash: string;
  telemetryReplayKey: string;
  rapidClickLockKey?: string;
  verifiedViewDurationMs: number;
}

export interface EarnSecurityCheckResult {
  errorResponse?: NextResponse;
  verifiedViewDurationMs: number;
  bonusSeconds: number;
  attentionSharePercent: number;
  adDetail?: Record<string, any> | null;
  burnContext?: EarnTokenBurnContext;
}

export async function incrementPerAdPohRetry(
  emailKey: string,
  adId: string,
  rapidClickLockKey?: string
): Promise<number> {
  const retryKey = `user:poh_retries:${emailKey}:${adId}`;
  if (isRedisReady()) {
    try {
      if (typeof (redisConnection as any).eval === "function") {
        const luaCount = await (redisConnection as any).eval(
          ATOMIC_POH_FAIL_LUA,
          2,
          retryKey,
          rapidClickLockKey || "",
          300
        );
        return Number(luaCount || 1);
      }
      const count = await redisConnection.incr(retryKey);
      if (count === 1) {
        await redisConnection.expire(retryKey, 300);
      }
      if (rapidClickLockKey) {
        await redisConnection.del(rapidClickLockKey).catch(() => {});
      }
      return Number(count || 1);
    } catch {
      // Fall through to L1 fallback
    }
  }

  const now = Date.now();
  const existing = l1PohRetries.get(retryKey);
  const nextCount = existing && existing.expiresAt > now ? existing.count + 1 : 1;
  if (!l1PohRetries.has(retryKey) && l1PohRetries.size >= MAX_POH_L1_ENTRIES) {
    const oldestKey = l1PohRetries.keys().next().value;
    if (oldestKey !== undefined) l1PohRetries.delete(oldestKey);
  }
  l1PohRetries.set(retryKey, { count: nextCount, expiresAt: now + 300_000 });
  return nextCount;
}

export async function buildPohFailureResult(params: {
  adId: string;
  emailKey: string;
  reasons: string[];
  verifiedViewDurationMs: number;
  rapidClickLockKey?: string;
}): Promise<EarnSecurityCheckResult> {
  const retryAttempt = await incrementPerAdPohRetry(
    params.emailKey,
    params.adId,
    params.rapidClickLockKey
  );

  if (retryAttempt > MAX_POH_RETRIES) {
    await recordFraudIntercepted(params.adId, 1).catch(() => {});
    import("../security/securitySignals")
      .then((m) =>
        m.recordSecuritySignal("poh_fraud_spoofing", {
          email: params.emailKey,
          path: "/api/earn",
          detail: `poh retries exceeded ad=${params.adId} reasons=${params.reasons.slice(0, 3).join(",")}`,
        })
      )
      .catch(() => {});
    return {
      errorResponse: NextResponse.json(
        {
          success: false,
          error: "Automated or fraudulent interaction blocked for this ad.",
          code: "FRAUD_INTERCEPTED",
          retryable: false,
          intercepted: true,
          retryAttempt,
          maxRetries: MAX_POH_RETRIES,
          reasons: params.reasons,
        },
        { status: 403 }
      ),
      verifiedViewDurationMs: params.verifiedViewDurationMs,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
    };
  }

  const challengeType = POH_CHALLENGE_TYPES[retryAttempt % POH_CHALLENGE_TYPES.length];
  return {
    errorResponse: NextResponse.json(
      {
        success: false,
        error: "Verification incomplete. Please try the quick human check again.",
        code: "POH_RETRY",
        retryable: true,
        retryAttempt,
        maxRetries: MAX_POH_RETRIES,
        challengeType,
        reasons: params.reasons,
      },
      { status: 400 }
    ),
    verifiedViewDurationMs: params.verifiedViewDurationMs,
    bonusSeconds: 0,
    attentionSharePercent: 0.492,
  };
}

export async function burnEarnTokensAndPace(
  ctx?: EarnTokenBurnContext | null
): Promise<NextResponse | null> {
  if (!ctx) return null;
  const { type, adId, emailKey, tokenHash, telemetryReplayKey, rapidClickLockKey, verifiedViewDurationMs } = ctx;
  const tokenBurnKey = `used:feed_token:${tokenHash}`;
  const mutualTokenBurnKey = `used:mutual_token:${tokenHash}`;
  const legacyBurnKey = `used:earn_token:${tokenHash}`;
  const progressBurnKey = `used:feed_progress:${tokenHash}`;
  const globalPaceKey = `lock:attention_pace:${emailKey}`;
  const mutualPaceKey = `lock:mutual_pace:${emailKey}`;
  const retryKey = `user:poh_retries:${emailKey}:${adId}`;

  if (!isRedisReady()) {
    l1PohRetries.delete(retryKey);
    if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return NextResponse.json(
        {
          error: "Replay protection service temporarily unavailable. Please retry shortly.",
          code: "REPLAY_GUARD_UNAVAILABLE",
        },
        { status: 503 }
      );
    }
    return null;
  }

  try {
    if (type === "mutual") {
      if (typeof (redisConnection as any).eval === "function") {
        const mutualRes = await (redisConnection as any).eval(
          ATOMIC_BURN_MUTUAL_LUA,
          3,
          mutualPaceKey,
          mutualTokenBurnKey,
          progressBurnKey
        );
        if (mutualRes === "PACE_LOCKED") {
          return NextResponse.json(
            { error: "Please view one ad at a time before claiming the next action." },
            { status: 429 }
          );
        }
        if (mutualRes === "ALREADY_EARNED" || mutualRes === "TOKEN_REPLAYED") {
          return NextResponse.json(
            { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
            { status: 403 }
          );
        }
        if (mutualRes !== "OK") {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
      } else {
        const paceAcquired = await redisConnection.set(mutualPaceKey, "1", "EX", 2, "NX");
        if (!paceAcquired) {
          if (!isRedisReady()) {
            return NextResponse.json(
              {
                error: "Replay protection service temporarily unavailable. Please retry shortly.",
                code: "REPLAY_GUARD_UNAVAILABLE",
              },
              { status: 503 }
            );
          }
          return NextResponse.json(
            { error: "Please view one ad at a time before claiming the next action." },
            { status: 429 }
          );
        }
        const tokenFresh = await redisConnection.set(mutualTokenBurnKey, "1", "EX", 7500, "NX");
        if (!tokenFresh) {
          if (!isRedisReady()) {
            return NextResponse.json(
              {
                error: "Replay protection service temporarily unavailable. Please retry shortly.",
                code: "REPLAY_GUARD_UNAVAILABLE",
              },
              { status: 503 }
            );
          }
          return NextResponse.json(
            { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
            { status: 403 }
          );
        }
        await redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX").catch(() => {});
      }
      return null;
    }

    if (typeof (redisConnection as any).eval === "function") {
      const burnStatus = await (redisConnection as any).eval(
        ATOMIC_BURN_EARN_LUA,
        7,
        telemetryReplayKey,
        rapidClickLockKey || "",
        globalPaceKey,
        tokenBurnKey,
        retryKey,
        legacyBurnKey,
        progressBurnKey
      );
      if (burnStatus === "TELEMETRY_REPLAY") {
        console.warn("🚨 Telemetry replay attack blocked in /api/earn for user:", emailKey);
        const failRes = await buildPohFailureResult({
          adId,
          emailKey,
          reasons: ["Synthetic or replayed interaction detected."],
          verifiedViewDurationMs,
          rapidClickLockKey,
        });
        return failRes.errorResponse || null;
      }
      if (burnStatus === "PACE_LOCKED") {
        return NextResponse.json(
          { error: "Please view one ad at a time before claiming the next reward." },
          { status: 429 }
        );
      }
      if (burnStatus === "ALREADY_EARNED" || burnStatus === "TOKEN_REPLAYED") {
        return NextResponse.json(
          { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
          { status: 403 }
        );
      }
      if (burnStatus !== "OK") {
        return NextResponse.json(
          {
            error: "Replay protection service temporarily unavailable. Please retry shortly.",
            code: "REPLAY_GUARD_UNAVAILABLE",
          },
          { status: 503 }
        );
      }
    } else {
      await redisConnection.del(retryKey).catch(() => {});
      if (telemetryReplayKey) {
        const isFreshTelemetry = await redisConnection.set(telemetryReplayKey, "1", "EX", 7500, "NX");
        if (!isFreshTelemetry) {
          if (!isRedisReady()) {
            return NextResponse.json(
              {
                error: "Replay protection service temporarily unavailable. Please retry shortly.",
                code: "REPLAY_GUARD_UNAVAILABLE",
              },
              { status: 503 }
            );
          }
          console.warn("🚨 Telemetry replay attack blocked in /api/earn for user:", emailKey);
          const failRes = await buildPohFailureResult({
            adId,
            emailKey,
            reasons: ["Synthetic or replayed interaction detected."],
            verifiedViewDurationMs,
            rapidClickLockKey,
          });
          return failRes.errorResponse || null;
        }
      }
      const paceAcquired = await redisConnection.set(globalPaceKey, "1", "EX", ATTENTION_PACE_TTL_SEC, "NX");
      if (!paceAcquired) {
        if (!isRedisReady()) {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "Please view one ad at a time before claiming the next reward." },
          { status: 429 }
        );
      }
      const tokenFresh = await redisConnection.set(tokenBurnKey, "1", "EX", 7500, "NX");
      if (!tokenFresh) {
        if (!isRedisReady()) {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "This verification token has already been used. Please refresh your feed.", code: "TOKEN_REPLAYED" },
          { status: 403 }
        );
      }
      await Promise.all([
        redisConnection.set(legacyBurnKey, "1", "EX", 7500, "NX").catch(() => {}),
        redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX").catch(() => {}),
      ]);
    }
  } catch (burnErr) {
    console.error("❌ Replay guard error in burnEarnTokensAndPace (fail-closed):", burnErr);
    return NextResponse.json(
      {
        error: "Replay protection service temporarily unavailable. Please retry shortly.",
        code: "REPLAY_GUARD_UNAVAILABLE",
      },
      { status: 503 }
    );
  }
  return null;
}
