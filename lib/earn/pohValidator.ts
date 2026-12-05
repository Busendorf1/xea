import crypto from "crypto";
import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { env } from "@/lib/env";
import { getEarnTokenSecret, verifyHmacSignature } from "../targetingEngine";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { l1AdDetailsCache } from "@/lib/feed/feedCaches";
import { getUserPollVoteOption, normalizePollOptionsArray } from "@/lib/feed/pollVoteCache";

const MAX_POH_RETRIES = 2;
const MAX_POH_L1_ENTRIES = 5000;
const POH_CHALLENGE_TYPES = ["swipe", "hold", "tap"] as const;
const l1PohRetries = new Map<string, { count: number; expiresAt: number }>();

async function incrementPerAdPohRetry(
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

async function buildPohFailureResult(params: {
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
      attentionSharePercent: 0.51,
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
    attentionSharePercent: 0.51,
  };
}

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

const ATOMIC_BURN_EARN_LUA = `
if KEYS[1] ~= "" then
  local tOk = redis.call("SET", KEYS[1], "1", "EX", 2100, "NX")
  if not tOk then
    if KEYS[2] ~= "" then
      redis.call("DEL", KEYS[2])
    end
    return "TELEMETRY_REPLAY"
  end
end
local paceOk = redis.call("SET", KEYS[3], "1", "EX", 10, "NX")
if not paceOk then
  return "PACE_LOCKED"
end
local tokOk = redis.call("SET", KEYS[4], "1", "EX", 2100, "NX")
if not tokOk then
  return "ALREADY_EARNED"
end
redis.call("DEL", KEYS[5])
redis.call("SET", KEYS[6], "1", "EX", 2100, "NX")
redis.call("SET", KEYS[7], "1", "EX", 2100, "NX")
return "OK"
`;

const ATOMIC_BURN_MUTUAL_LUA = `
local paceOk = redis.call("SET", KEYS[1], "1", "EX", 10, "NX")
if not paceOk then
  return "PACE_LOCKED"
end
local tokOk = redis.call("SET", KEYS[2], "1", "EX", 2100, "NX")
if not tokOk then
  return "ALREADY_EARNED"
end
redis.call("SET", KEYS[3], "1", "EX", 2100, "NX")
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

export async function burnEarnTokensAndPace(
  ctx?: EarnTokenBurnContext | null
): Promise<NextResponse | null> {
  if (!ctx) return null;
  const { type, adId, emailKey, tokenHash, telemetryReplayKey, rapidClickLockKey, verifiedViewDurationMs } = ctx;
  const tokenBurnKey = `used:feed_token:${tokenHash}`;
  const legacyBurnKey = `used:earn_token:${tokenHash}`;
  const progressBurnKey = `used:feed_progress:${tokenHash}`;
  const globalPaceKey = `lock:attention_pace:${emailKey}`;
  const retryKey = `user:poh_retries:${emailKey}:${adId}`;

  if (!isRedisReady()) {
    l1PohRetries.delete(retryKey);
    return null;
  }

  try {
    if (type === "mutual") {
      if (typeof (redisConnection as any).eval === "function") {
        const mutualRes = await (redisConnection as any)
          .eval(ATOMIC_BURN_MUTUAL_LUA, 3, globalPaceKey, tokenBurnKey, progressBurnKey)
          .catch(() => null);
        if (mutualRes === "PACE_LOCKED") {
          return NextResponse.json(
            { error: "Please view one ad at a time before claiming the next action." },
            { status: 429 }
          );
        }
        if (mutualRes === "ALREADY_EARNED") {
          return NextResponse.json(
            { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
            { status: 403 }
          );
        }
      } else {
        const paceAcquired = await redisConnection.set(globalPaceKey, "1", "EX", 10, "NX").catch(() => null);
        if (!paceAcquired) {
          return NextResponse.json(
            { error: "Please view one ad at a time before claiming the next action." },
            { status: 429 }
          );
        }
        const tokenFresh = await redisConnection.set(tokenBurnKey, "1", "EX", 2100, "NX").catch(() => null);
        if (!tokenFresh) {
          return NextResponse.json(
            { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
            { status: 403 }
          );
        }
        await redisConnection.set(progressBurnKey, "1", "EX", 2100, "NX").catch(() => {});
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
      if (burnStatus === "ALREADY_EARNED") {
        return NextResponse.json(
          { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
          { status: 403 }
        );
      }
    } else {
      await redisConnection.del(retryKey).catch(() => {});
      if (telemetryReplayKey) {
        const isFreshTelemetry = await redisConnection.set(telemetryReplayKey, "1", "EX", 2100, "NX");
        if (!isFreshTelemetry) {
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
      const paceAcquired = await redisConnection.set(globalPaceKey, "1", "EX", 10, "NX");
      if (!paceAcquired) {
        return NextResponse.json(
          { error: "Please view one ad at a time before claiming the next reward." },
          { status: 429 }
        );
      }
      const tokenFresh = await redisConnection.set(tokenBurnKey, "1", "EX", 2100, "NX");
      if (!tokenFresh) {
        return NextResponse.json(
          { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
          { status: 403 }
        );
      }
      await Promise.all([
        redisConnection.set(legacyBurnKey, "1", "EX", 2100, "NX").catch(() => {}),
        redisConnection.set(progressBurnKey, "1", "EX", 2100, "NX").catch(() => {}),
      ]);
    }
  } catch {}
  return null;
}

/**
 * Validates HMAC earn tokens, dwell duration, Proof-of-Human kinematics,
 * telemetry replay protection, and pacing locks.
 *
 * Critically evaluates PoH kinematics and telemetry replay BEFORE burning
 * `used:earn_token` or acquiring `lock:attention_pace`, so legitimate
 * `POH_RETRY` attempts can succeed without hitting a self-inflicted replay
 * or pacing lockout.
 */
export async function validateEarnSecurityAndPoh(
  input: EarnSecurityCheckInput
): Promise<EarnSecurityCheckResult> {
  const {
    adId,
    type,
    emailKey,
    rawEmail,
    userId,
    resolveLegacyUserId,
    token,
    servedAt,
    viewToken,
    viewStartedAt,
    telemetry,
    bonusSecondsInput,
    rapidClickLockKey,
    adDetail: inputAdDetail,
    deferTokenBurn,
  } = input;
  let resolvedAdDetail: Record<string, any> | null = inputAdDetail ?? null;

  const secretKey = getEarnTokenSecret();
  const fallbackAuth0Key = env.AUTH0_SECRET || process.env.AUTH0_SECRET || "";
  if (!secretKey) {
    console.error("❌ CRITICAL: Earn token secret is not configured in production for /api/earn.");
    return {
      errorResponse: NextResponse.json({ error: "Server configuration error" }, { status: 500 }),
      verifiedViewDurationMs: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
    };
  }

  const now = Date.now();
  let verifiedViewDurationMs = 0;

  // 1. Cryptographic HMAC token & dwell verification (MANDATORY for BOTH "earn" and "mutual" — C-16)
  if (!token || !servedAt) {
    return {
      errorResponse: NextResponse.json(
        { error: "Verification token and timestamp required to claim reward." },
        { status: 403 }
      ),
      verifiedViewDurationMs: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
    };
  }

  {
    let resolvedLegacyUserId: string | undefined = userId;
    const getLegacyUserId = async (): Promise<string | undefined> => {
      if (resolvedLegacyUserId !== undefined) return resolvedLegacyUserId;
      if (!resolveLegacyUserId) return undefined;
      try {
        resolvedLegacyUserId = (await resolveLegacyUserId()) || undefined;
      } catch {
        resolvedLegacyUserId = undefined;
      }
      return resolvedLegacyUserId;
    };

    const primaryPayloads = [
      `${adId}:${emailKey}:${servedAt}`,
      `${adId}:${rawEmail.trim()}:${servedAt}`,
    ];
    if (resolvedLegacyUserId && resolvedLegacyUserId !== emailKey && resolvedLegacyUserId !== rawEmail.trim()) {
      primaryPayloads.unshift(`${adId}:${resolvedLegacyUserId}:${servedAt}`);
    }
    const candidateKeys = Array.from(new Set([secretKey, fallbackAuth0Key].filter(Boolean)));
    let isValidToken = verifyHmacSignature(primaryPayloads, String(token), candidateKeys);

    if (!isValidToken && resolvedLegacyUserId === undefined && resolveLegacyUserId) {
      const legacyId = await getLegacyUserId();
      if (legacyId && legacyId !== emailKey && legacyId !== rawEmail.trim()) {
        isValidToken = verifyHmacSignature([`${adId}:${legacyId}:${servedAt}`], String(token), candidateKeys);
      }
    }

    if (!isValidToken) {
      console.warn("🚨 Potential ad fraud: HMAC Token mismatch in /api/earn for user:", emailKey, "Ad:", adId);
      await recordFraudIntercepted(adId, 1).catch(() => {});
      return {
        errorResponse: NextResponse.json(
          { error: "Cryptographic token verification failed. Reward rejected." },
          { status: 403 }
        ),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.51,
      };
    }

    const parsedServedAt = parseInt(String(servedAt), 10);
    const batchDuration = now - parsedServedAt;
    if (isNaN(parsedServedAt) || parsedServedAt > now + 60000 || batchDuration > 1800000) {
      return {
        errorResponse: NextResponse.json(
          { error: "Ad session expired (Max 30m). Please refresh feed." },
          { status: 400 }
        ),
        verifiedViewDurationMs: 0,
        bonusSeconds: 0,
        attentionSharePercent: 0.51,
      };
    }

    if (type === "earn") {
      // Strictly require a per-card viewport-entry HMAC token so batch wait time cannot unlock subsequent ads
      if (!viewToken || viewStartedAt === undefined || viewStartedAt === null) {
        return {
          errorResponse: NextResponse.json(
            {
              error: "Per-card view verification required. Please view the ad completely before claiming.",
              code: "VIEW_START_REQUIRED",
            },
            { status: 403 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }

      const viewPayloads = [
        `view:${adId}:${emailKey}:${viewStartedAt}:${servedAt}`,
        `view:${adId}:${rawEmail.trim()}:${viewStartedAt}:${servedAt}`,
      ];
      if (resolvedLegacyUserId && resolvedLegacyUserId !== emailKey && resolvedLegacyUserId !== rawEmail.trim()) {
        viewPayloads.splice(1, 0, `view:${adId}:${resolvedLegacyUserId}:${viewStartedAt}:${servedAt}`);
      }
      let isValidViewToken = verifyHmacSignature(viewPayloads, String(viewToken), candidateKeys);
      if (!isValidViewToken && resolvedLegacyUserId === undefined && resolveLegacyUserId) {
        const legacyId = await getLegacyUserId();
        if (legacyId && legacyId !== emailKey && legacyId !== rawEmail.trim()) {
          isValidViewToken = verifyHmacSignature(
            [`view:${adId}:${legacyId}:${viewStartedAt}:${servedAt}`],
            String(viewToken),
            candidateKeys
          );
        }
      }
      if (!isValidViewToken) {
        console.warn("🚨 Invalid viewToken HMAC in /api/earn for user:", emailKey, "Ad:", adId);
        await recordFraudIntercepted(adId, 1).catch(() => {});
        return {
          errorResponse: NextResponse.json(
            { error: "Per-card cryptographic view verification failed. Reward rejected." },
            { status: 403 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }

      const parsedViewStartedAt = Number.parseInt(String(viewStartedAt), 10);
      if (
        !Number.isFinite(parsedViewStartedAt) ||
        parsedViewStartedAt > now + 15000 ||
        parsedViewStartedAt < parsedServedAt - 15000
      ) {
        return {
          errorResponse: NextResponse.json(
            { error: "Invalid card view timestamp. Please refresh feed." },
            { status: 400 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }

      if (now - parsedViewStartedAt > 1800000) {
        return {
          errorResponse: NextResponse.json(
            { error: "Ad view session expired (Max 30m). Please refresh feed." },
            { status: 400 }
          ),
          verifiedViewDurationMs: 0,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }

      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
      const tokenBurnKey = `used:feed_token:${tokenHash}`;
      const legacyBurnKey = `used:earn_token:${tokenHash}`;

      // Pre-PoH RTT 1: Fetch last_earn_at + token burn checks in a single Redis pipeline
      let lastEarnAtMs = 0;
      let alreadyBurned = 0;
      let alreadyBurnedLegacy = 0;
      if (isRedisReady()) {
        try {
          if (typeof (redisConnection as any).pipeline === "function") {
            const prePipe = redisConnection.pipeline();
            prePipe.get(`user:last_earn_at:${emailKey}`);
            prePipe.exists(tokenBurnKey);
            prePipe.exists(legacyBurnKey);
            const preRes = await prePipe.exec().catch(() => null);
            if (Array.isArray(preRes)) {
              const lastEarnRaw = preRes[0]?.[1] as string | null | undefined;
              const parsedLastEarn = lastEarnRaw ? Number.parseInt(lastEarnRaw, 10) : NaN;
              if (Number.isFinite(parsedLastEarn) && parsedLastEarn > 0 && parsedLastEarn <= now) {
                lastEarnAtMs = parsedLastEarn;
              }
              alreadyBurned = Number(preRes[1]?.[1] || 0);
              alreadyBurnedLegacy = Number(preRes[2]?.[1] || 0);
            }
          } else {
            const [lastEarnRaw, b1, b2] = await Promise.all([
              redisConnection.get(`user:last_earn_at:${emailKey}`).catch(() => null),
              redisConnection.exists(tokenBurnKey).catch(() => 0),
              redisConnection.exists(legacyBurnKey).catch(() => 0),
            ]);
            const parsedLastEarn = lastEarnRaw ? Number.parseInt(lastEarnRaw, 10) : NaN;
            if (Number.isFinite(parsedLastEarn) && parsedLastEarn > 0 && parsedLastEarn <= now) {
              lastEarnAtMs = parsedLastEarn;
            }
            alreadyBurned = Number(b1 || 0);
            alreadyBurnedLegacy = Number(b2 || 0);
          }
        } catch {}
      }

      const effectiveStartMs = Math.max(parsedViewStartedAt, lastEarnAtMs);
      verifiedViewDurationMs = Math.max(0, now - effectiveStartMs);

      if (verifiedViewDurationMs < 14000) {
        return {
          errorResponse: NextResponse.json(
            { error: "Minimum attention duration not met. Please view the ad completely before claiming." },
            { status: 400 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }

      if (alreadyBurned || alreadyBurnedLegacy) {
        return {
          errorResponse: NextResponse.json(
            { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
            { status: 403 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }
    } else {
      // Mutual requires minimum dwell + unified feed token burn & pacing lock (C-16)
      verifiedViewDurationMs = isNaN(batchDuration) ? 0 : batchDuration;
      if (verifiedViewDurationMs < 14000) {
        return {
          errorResponse: NextResponse.json(
            { error: "Minimum attention duration not met. Please view the ad completely before claiming." },
            { status: 400 }
          ),
          verifiedViewDurationMs,
          bonusSeconds: 0,
          attentionSharePercent: 0.51,
        };
      }
      if (isRedisReady()) {
        const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
        const unifiedTokenKey = `used:feed_token:${tokenHash}`;
        if (deferTokenBurn) {
          const alreadyUsed = await redisConnection.exists(unifiedTokenKey).catch(() => 0);
          if (alreadyUsed) {
            return {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
                { status: 403 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          return {
            verifiedViewDurationMs,
            bonusSeconds: 0,
            attentionSharePercent: 0.51,
            adDetail: resolvedAdDetail,
            burnContext: {
              type: "mutual",
              adId,
              emailKey,
              tokenHash,
              telemetryReplayKey: "",
              rapidClickLockKey,
              verifiedViewDurationMs,
            },
          };
        }

        const progressBurnKey = `used:feed_progress:${tokenHash}`;
        const mutualPaceKey = `lock:attention_pace:${emailKey}`;

        if (typeof (redisConnection as any).eval === "function") {
          const mutualRes = await (redisConnection as any)
            .eval(ATOMIC_BURN_MUTUAL_LUA, 3, mutualPaceKey, unifiedTokenKey, progressBurnKey)
            .catch(() => null);
          if (mutualRes === "PACE_LOCKED") {
            return {
              errorResponse: NextResponse.json(
                { error: "Please view one ad at a time before claiming the next action." },
                { status: 429 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          if (mutualRes === "ALREADY_EARNED") {
            return {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
                { status: 403 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
        } else {
          const paceAcquired = await redisConnection.set(mutualPaceKey, "1", "EX", 10, "NX").catch(() => null);
          if (!paceAcquired) {
            return {
              errorResponse: NextResponse.json(
                { error: "Please view one ad at a time before claiming the next action." },
                { status: 429 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          const tokenFresh = await redisConnection.set(unifiedTokenKey, "1", "EX", 2100, "NX").catch(() => null);
          if (!tokenFresh) {
            return {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
                { status: 403 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          await redisConnection.set(progressBurnKey, "1", "EX", 2100, "NX").catch(() => {});
        }
      }
    }
  }

  // 2. Earn-specific PoH kinematics BEFORE burning unified feed_token / attention_pace (C-16)
  if (type === "earn") {
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
    const tokenBurnKey = `used:feed_token:${tokenHash}`;
    const legacyBurnKey = `used:earn_token:${tokenHash}`;
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    const globalPaceKey = `lock:attention_pace:${emailKey}`;

    // Proof of Human: Kinematic Motor Biometrics
    let isKinematicsHuman = true;
    let kinematicScore = 0;
    let kinematicReasons: string[] = [];

    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const { evaluateKinematics } = await import("@/lib/security/kinematicsEvaluator");
      const evalResult = evaluateKinematics(telemetry);
      isKinematicsHuman = evalResult.isHuman;
      kinematicScore = evalResult.score;
      kinematicReasons = evalResult.reasons;
    } else {
      isKinematicsHuman = false;
      kinematicScore = 100;
      kinematicReasons = ["No physical interaction telemetry provided (bypassed UI)"];
    }

    if (!isKinematicsHuman) {
      console.warn(
        "🚨 Proof of Human retry check in /api/earn for user:",
        emailKey,
        "Ad:",
        adId,
        "Score:",
        kinematicScore,
        "Reasons:",
        kinematicReasons
      );

      return await buildPohFailureResult({
        adId,
        emailKey,
        reasons: kinematicReasons,
        verifiedViewDurationMs,
        rapidClickLockKey,
      });
    }

    // Server-Side Poll Gate: Before burning earn_token / attention_pace, ensure viewer voted if ad has a poll
    try {
      let pollOptions: string[] | null = null;
      if (resolvedAdDetail && "poll_options" in resolvedAdDetail) {
        pollOptions = normalizePollOptionsArray(resolvedAdDetail.poll_options);
      } else {
        const l1Detail = l1AdDetailsCache.get(adId);
        if (l1Detail?.ad && "poll_options" in (l1Detail.ad as any)) {
          resolvedAdDetail = l1Detail.ad as Record<string, any>;
          pollOptions = normalizePollOptionsArray((l1Detail.ad as any).poll_options);
        }
      }
      if (pollOptions === null && isRedisReady()) {
        const cachedRaw = await redisConnection.get(`ad:detail:${adId}`).catch(() => null);
        if (cachedRaw) {
          try {
            const parsed = JSON.parse(cachedRaw);
            if (parsed && typeof parsed === "object") {
              resolvedAdDetail = parsed;
              if ("poll_options" in parsed) {
                pollOptions = normalizePollOptionsArray(parsed.poll_options);
              }
            }
          } catch {}
        }
      }
      if (pollOptions === null && typeof (supabaseAdmin as any)?.from === "function") {
        const adTable = (supabaseAdmin as any).from("addsactive");
        if (adTable && typeof adTable.select === "function") {
          const sel = adTable.select("id, poll_options");
          if (sel && typeof sel.eq === "function") {
            const eqRes = sel.eq("id", adId);
            const { data: pollRow, error: pollErr } =
              eqRes && typeof eqRes.maybeSingle === "function"
                ? await eqRes.maybeSingle()
                : { data: null, error: null };
            if (!pollErr && pollRow) {
              pollOptions = normalizePollOptionsArray(pollRow.poll_options);
            }
          }
        }
      }

      if (pollOptions && pollOptions.length >= 2) {
        const votedOption = await getUserPollVoteOption(supabaseAdmin, adId, emailKey);
        if (votedOption === null) {
          if (rapidClickLockKey && isRedisReady()) {
            await redisConnection.del(rapidClickLockKey).catch(() => {});
          }
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "POLL_REQUIRED",
                error: "Vote to earn",
              },
              { status: 400 }
            ),
            verifiedViewDurationMs,
            bonusSeconds: 0,
            attentionSharePercent: 0.51,
          };
        }
      }
    } catch {
      // Fail open only if DB schema does not yet have poll columns
    }

    let telemetryReplayKey = "";
    if (Array.isArray(telemetry) && telemetry.length > 0) {
      const normalizedSig = `${adId}::${telemetry
        .slice(0, 24)
        .map(
          (pt: any) =>
            `${Math.round(Number(pt.x || 0))},${Math.round(Number(pt.y || 0))},${Math.round(Number(pt.p || 0) * 100)},${Math.round(Number(pt.t || 0) / 10)}`
        )
        .join("|")}`;
      const telemetryHash = crypto.createHash("sha256").update(normalizedSig).digest("hex").slice(0, 24);
      telemetryReplayKey = `used:telemetry:${emailKey}:${telemetryHash}`;
    }

    if (deferTokenBurn) {
      if (isRedisReady() && telemetryReplayKey) {
        const alreadyReplayed = await redisConnection.exists(telemetryReplayKey).catch(() => 0);
        if (alreadyReplayed) {
          return await buildPohFailureResult({
            adId,
            emailKey,
            reasons: ["Synthetic or replayed interaction detected."],
            verifiedViewDurationMs,
            rapidClickLockKey,
          });
        }
      }
      const clientBonusSeconds =
        typeof bonusSecondsInput === "number" && Number.isFinite(bonusSecondsInput) ? bonusSecondsInput : 0;
      const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 16);
      const bonusSeconds = Math.max(0, Math.min(16, clientBonusSeconds, serverMaxBonusSeconds));
      const attentionSharePercent = 0.51 + (bonusSeconds / 16.0) * 0.34;
      return {
        verifiedViewDurationMs,
        bonusSeconds,
        attentionSharePercent,
        adDetail: resolvedAdDetail,
        burnContext: {
          type: "earn",
          adId,
          emailKey,
          tokenHash,
          telemetryReplayKey,
          rapidClickLockKey,
          verifiedViewDurationMs,
        },
      };
    }

    // Post-PoH RTT 2: Telemetry replay check, pacing lock, and atomic token burn in 1 single Redis Lua RTT
    if (isRedisReady()) {
      const retryKey = `user:poh_retries:${emailKey}:${adId}`;

      try {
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
            return await buildPohFailureResult({
              adId,
              emailKey,
              reasons: ["Synthetic or replayed interaction detected."],
              verifiedViewDurationMs,
              rapidClickLockKey,
            });
          }
          if (burnStatus === "PACE_LOCKED") {
            return {
              errorResponse: NextResponse.json(
                { error: "Please view one ad at a time before claiming the next reward." },
                { status: 429 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          if (burnStatus === "ALREADY_EARNED") {
            return {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
                { status: 403 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
        } else {
          await redisConnection.del(retryKey).catch(() => {});
          if (telemetryReplayKey) {
            const isFreshTelemetry = await redisConnection.set(telemetryReplayKey, "1", "EX", 2100, "NX");
            if (!isFreshTelemetry) {
              console.warn("🚨 Telemetry replay attack blocked in /api/earn for user:", emailKey);
              return await buildPohFailureResult({
                adId,
                emailKey,
                reasons: ["Synthetic or replayed interaction detected."],
                verifiedViewDurationMs,
                rapidClickLockKey,
              });
            }
          }
          const paceAcquired = await redisConnection.set(globalPaceKey, "1", "EX", 10, "NX");
          if (!paceAcquired) {
            return {
              errorResponse: NextResponse.json(
                { error: "Please view one ad at a time before claiming the next reward." },
                { status: 429 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          const tokenFresh = await redisConnection.set(tokenBurnKey, "1", "EX", 2100, "NX");
          if (!tokenFresh) {
            return {
              errorResponse: NextResponse.json(
                { error: "This verification token has already been used.", code: "ALREADY_EARNED" },
                { status: 403 }
              ),
              verifiedViewDurationMs,
              bonusSeconds: 0,
              attentionSharePercent: 0.51,
            };
          }
          await Promise.all([
            redisConnection.set(legacyBurnKey, "1", "EX", 2100, "NX").catch(() => {}),
            redisConnection.set(progressBurnKey, "1", "EX", 2100, "NX").catch(() => {}),
          ]);
        }
      } catch {}
    } else {
      l1PohRetries.delete(`user:poh_retries:${emailKey}:${adId}`);
    }
  }

  const clientBonusSeconds =
    typeof bonusSecondsInput === "number" && Number.isFinite(bonusSecondsInput) ? bonusSecondsInput : 0;
  const serverMaxBonusSeconds = Math.max(0, Math.floor(verifiedViewDurationMs / 1000) - 16);
  const bonusSeconds = Math.max(0, Math.min(16, clientBonusSeconds, serverMaxBonusSeconds));
  const attentionSharePercent = 0.51 + (bonusSeconds / 16.0) * 0.34;

  return {
    verifiedViewDurationMs,
    bonusSeconds,
    attentionSharePercent,
  };
}
