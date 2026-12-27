import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";

const MAX_POH_RETRIES = 2;
const MAX_POH_L1_ENTRIES = 5000;
const POH_CHALLENGE_TYPES = ["swipe", "hold", "tap"] as const;
export const l1PohRetries = new Map<string, { count: number; expiresAt: number }>();

// Single-key atomic Lua scripts (Redis Cluster CROSSSLOT-free across arbitrary user/token keys).
const ATOMIC_INCR_EXPIRE_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
return count
`;

const RELEASE_OWNER_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export const ATTENTION_PACE_TTL_SEC = 12;

export const ATOMIC_POH_FAIL_LUA = ATOMIC_INCR_EXPIRE_LUA;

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
  telemetryReplayCoarseKey?: string;
  telemetryReplayExtraKeys?: string[];
  rapidClickLockKey?: string;
  verifiedViewDurationMs: number;
  lockOwner?: string;
  progWasNew?: boolean;
}

export interface EarnSecurityCheckResult {
  errorResponse?: NextResponse;
  verifiedViewDurationMs: number;
  bonusSeconds: number;
  attentionSharePercent: number;
  adDetail?: Record<string, any> | null;
  burnContext?: EarnTokenBurnContext;
  progressAlreadyCounted?: boolean;
  mutualOnlyProgress?: boolean;
  progressBurnedWithoutViewTelemetry?: boolean;
}

export class PohRetryUnavailableError extends Error {
  constructor(message = "PoH retry tracking service temporarily unavailable.") {
    super(message);
    this.name = "PohRetryUnavailableError";
  }
}

export async function incrementPerAdPohRetry(
  emailKey: string,
  adId: string,
  rapidClickLockKey?: string
): Promise<number> {
  const retryKey = `user:poh_retries:${emailKey}:${adId}`;
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  if (isRedisReady()) {
    try {
      if (typeof (redisConnection as any).eval === "function") {
        const luaCount = await (redisConnection as any).eval(
          ATOMIC_INCR_EXPIRE_LUA,
          1,
          retryKey,
          300
        );
        if (rapidClickLockKey) {
          await redisConnection.del(rapidClickLockKey).catch(() => {});
        }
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
    } catch (redisErr) {
      if (isStrictProd) {
        if (rapidClickLockKey) {
          await redisConnection.del(rapidClickLockKey).catch(() => {});
        }
        console.error("[pohTokenBurn] Redis retry counter error in strict prod (fail-closed):", redisErr);
        throw new PohRetryUnavailableError();
      }
      // Fall through to L1 fallback in dev/test only
    }
  } else if (isStrictProd) {
    console.error("[pohTokenBurn] Redis unavailable for PoH retry counter in strict prod (fail-closed).");
    throw new PohRetryUnavailableError();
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
  let retryAttempt: number;
  try {
    retryAttempt = await incrementPerAdPohRetry(
      params.emailKey,
      params.adId,
      params.rapidClickLockKey
    );
  } catch (err) {
    if (err instanceof PohRetryUnavailableError) {
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            error: "Replay protection service temporarily unavailable. Please retry shortly.",
            code: "REPLAY_GUARD_UNAVAILABLE",
          },
          { status: 503 }
        ),
        verifiedViewDurationMs: params.verifiedViewDurationMs,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
      };
    }
    throw err;
  }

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

export async function releaseMutualTokensAndProgress(
  tokenHash?: string,
  lockOwner?: string,
  releaseProgress?: boolean
): Promise<void> {
  if (!tokenHash || !lockOwner || !isRedisReady()) return;
  if (typeof (redisConnection as any).eval !== "function") return;
  const ops: Promise<unknown>[] = [
    (redisConnection as any)
      .eval(RELEASE_OWNER_LOCK_LUA, 1, `used:mutual_token:${tokenHash}`, lockOwner)
      .catch(() => {}),
  ];
  if (releaseProgress) {
    ops.push(
      (redisConnection as any)
        .eval(RELEASE_OWNER_LOCK_LUA, 1, `used:feed_progress:${tokenHash}`, lockOwner)
        .catch(() => {}),
      (redisConnection as any)
        .eval(RELEASE_OWNER_LOCK_LUA, 1, `used:feed_progress_mutual:${tokenHash}`, lockOwner)
        .catch(() => {})
    );
  }
  await Promise.allSettled(ops);
}

export async function burnEarnTokensAndPace(
  ctx?: EarnTokenBurnContext | null
): Promise<NextResponse | null> {
  if (!ctx) return null;
  const {
    type,
    adId,
    emailKey,
    tokenHash,
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    telemetryReplayExtraKeys,
    rapidClickLockKey,
    verifiedViewDurationMs,
  } = ctx;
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

  const releaseOwnedKey = async (key: string, owner: string) => {
    if (!key || !owner) return;
    if (typeof (redisConnection as any).eval === "function") {
      await (redisConnection as any).eval(RELEASE_OWNER_LOCK_LUA, 1, key, owner).catch(() => {});
    }
  };
  const lockOwner = crypto.randomUUID();
  const acquiredLocks: string[] = [];

  try {
    if (type === "mutual") {
      // Single-key atomic SET NX EX steps (zero CROSSSLOT across user pace key & token hash key)
      const paceAcquired = await redisConnection.set(mutualPaceKey, lockOwner, "EX", 2, "NX");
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
      acquiredLocks.push(mutualPaceKey);
      const tokenFresh = await redisConnection.set(mutualTokenBurnKey, lockOwner, "EX", 7500, "NX");
      if (!tokenFresh) {
        await releaseOwnedKey(mutualPaceKey, lockOwner);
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
          { status: 409 }
        );
      }
      acquiredLocks.push(mutualTokenBurnKey);
      const progRes = await redisConnection
        .set(progressBurnKey, lockOwner, "EX", 7500, "NX")
        .catch(() => "ERROR");
      if (progRes === "ERROR" && !isRedisReady()) {
        await Promise.allSettled([
          releaseOwnedKey(mutualPaceKey, lockOwner),
          releaseOwnedKey(mutualTokenBurnKey, lockOwner),
        ]);
        return NextResponse.json(
          {
            error: "Replay protection service temporarily unavailable. Please retry shortly.",
            code: "REPLAY_GUARD_UNAVAILABLE",
          },
          { status: 503 }
        );
      }
      ctx.lockOwner = lockOwner;
      if (progRes !== "ERROR") {
        ctx.progWasNew = progRes === "OK";
        if (ctx.progWasNew) {
          // Mark that Mutual+ (not /api/seen or a paid impression) created used:feed_progress
          // so a subsequent /api/seen or Earn+ still reserves ad:budget_rem & increments paid
          // impression_count exactly once while skipping duplicate monetization_clicks (+1).
          await redisConnection
            .set(`used:feed_progress_mutual:${tokenHash}`, lockOwner, "EX", 7500, "NX")
            .catch(() => {});
        }
      }
      return null;
    }

    // Single-key atomic earn replay/pace steps with owner-token rollback on conflict (zero CROSSSLOT)
    const telemetryKeys = [
      telemetryReplayKey,
      telemetryReplayCoarseKey || "",
      ...(Array.isArray(telemetryReplayExtraKeys) ? telemetryReplayExtraKeys : []),
    ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
    for (const tKey of telemetryKeys) {
      const isFreshTelemetry = await redisConnection.set(tKey, lockOwner, "EX", 7500, "NX");
      if (!isFreshTelemetry) {
        if (acquiredLocks.length > 0) {
          await Promise.allSettled(acquiredLocks.map((key) => releaseOwnedKey(key, lockOwner)));
        }
        if (rapidClickLockKey) {
          await redisConnection.del(rapidClickLockKey).catch(() => {});
        }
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
      acquiredLocks.push(tKey);
    }
    const paceAcquired = await redisConnection.set(
      globalPaceKey,
      lockOwner,
      "EX",
      ATTENTION_PACE_TTL_SEC,
      "NX"
    );
    if (!paceAcquired) {
      await Promise.allSettled(telemetryKeys.map((key) => releaseOwnedKey(key, lockOwner)));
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
    acquiredLocks.push(globalPaceKey);
    const tokenFresh = await redisConnection.set(tokenBurnKey, lockOwner, "EX", 7500, "NX");
    if (!tokenFresh) {
      await Promise.allSettled([
        releaseOwnedKey(globalPaceKey, lockOwner),
        ...telemetryKeys.map((key) => releaseOwnedKey(key, lockOwner)),
      ]);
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
        { status: 409 }
      );
    }
    acquiredLocks.push(tokenBurnKey);
    l1PohRetries.delete(retryKey);
    await Promise.all([
      redisConnection.del(retryKey).catch(() => {}),
      redisConnection.set(legacyBurnKey, "1", "EX", 7500, "NX").catch(() => {}),
      redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX").catch(() => {}),
    ]);
  } catch (burnErr) {
    if (acquiredLocks.length > 0) {
      await Promise.allSettled(acquiredLocks.map((key) => releaseOwnedKey(key, lockOwner)));
    }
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
