import { evictAdFromRedisCategoryPoolsEdge } from "../_shared/categoryPool.ts";
import { buildCompletedAdSnapshot } from "../_shared/completedAdSnapshot.ts";
import { jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  dbAcquireReplayGuard,
  dbCheckReplayGuardKeys,
  dbReleaseReplayGuard,
} from "../_shared/replayGuardDb.ts";
import {
  invalidateActiveRetargetAdvertisersEdge,
  invalidateSavedAudienceCacheByEmailEdge,
} from "../_shared/savedAudience.ts";
import {
  buildEdgeTelemetryReplayKey,
  buildEdgeTelemetryReplayKeys,
  type EdgeTelemetryReplayKeys,
} from "../_shared/telemetryReplay.ts";

export {
  buildEdgeTelemetryReplayKey,
  buildEdgeTelemetryReplayKeys,
  type EdgeTelemetryReplayKeys,
};

export type EdgeFeedProgressBurnStatus = "ok" | "duplicate" | "unavailable";

function isEdgeRedisConfigured(): boolean {
  return Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
}

function isEdgeProduction(): boolean {
  const env = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  if (env === "development" || env === "dev" || env === "test" || env === "local") return false;
  if (env === "production" || env === "prod") return true;
  if (Deno.env.get("DENO_DEPLOYMENT_ID")) return true;
  return (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co");
}

function isValidUpstashEntry(entry: unknown): entry is { result?: unknown; error?: string } {
  return Boolean(
    entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      !(entry as { error?: unknown }).error &&
      "result" in entry,
  );
}

function isValidUpstashExistsEntry(entry: unknown): entry is { result: number | string } {
  if (!isValidUpstashEntry(entry)) return false;
  const val = entry.result;
  return (
    (typeof val === "number" || (typeof val === "string" && val.trim() !== "")) &&
    Number.isFinite(Number(val)) &&
    Number(val) >= 0
  );
}

export async function hashEdgeToken(token: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function tryBurnEdgeFeedProgressWithStatus(
  token: string,
  ttlSeconds = 7500,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
  outMeta?: { usedDb?: boolean },
): Promise<EdgeFeedProgressBurnStatus> {
  if (!token) return "unavailable";
  const tokenHash = await hashEdgeToken(token).catch(() => "");
  if (!tokenHash) return "unavailable";
  const safeTtl = Math.max(60, Math.floor(Number(ttlSeconds) || 7500));
  const progressKey = `used:feed_progress:${tokenHash}`;
  const tryDbFallback = async (): Promise<EdgeFeedProgressBurnStatus> => {
    if (!supabase) return "unavailable";
    const dbRes = await dbAcquireReplayGuard(supabase, {
      setNx: [{ key: progressKey, value: "1", ttlSeconds: safeTtl }],
    });
    if (dbRes.ok) {
      if (outMeta) outMeta.usedDb = true;
      return "ok";
    }
    return dbRes.unavailable ? "unavailable" : "duplicate";
  };
  if (!isEdgeRedisConfigured()) {
    return isEdgeProduction() ? await tryDbFallback() : "ok";
  }
  try {
    const res = await upstashPipeline([
      ["SET", progressKey, "1", "EX", safeTtl, "NX"],
    ]);
    if (!res || !Array.isArray(res) || res.length < 1 || !isValidUpstashEntry(res[0])) return await tryDbFallback();
    return res[0].result === "OK" ? "ok" : "duplicate";
  } catch {
    return await tryDbFallback();
  }
}

export async function tryBurnEdgeFeedProgress(
  token: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<boolean> {
  return (await tryBurnEdgeFeedProgressWithStatus(token, 7500, supabase)) === "ok";
}

export async function checkEdgeEarnTokenReplay(
  cleanEmail: string,
  token: string,
  telemetryReplayKey = "",
  telemetryReplayCoarseKey = "",
  extraTelemetryKeys: string[] = [],
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<
  | { ok: true; tokenHash: string; progressAlreadyCounted: boolean; mutualOnlyProgress: boolean; usedDb?: boolean }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!token) {
    return {
      ok: false,
      code: "TOKEN_REQUIRED",
      status: 403,
      error: "Verification token is required to claim reward.",
    };
  }
  const tokenHash = await hashEdgeToken(token).catch(() => "");
  if (!tokenHash) {
    return {
      ok: false,
      code: "REPLAY_GUARD_UNAVAILABLE",
      status: 503,
      error: "Replay verification temporarily unavailable. Please try again in a moment.",
    };
  }
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(extraTelemetryKeys) ? extraTelemetryKeys : []),
  ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
  const feedTokenKey = `used:feed_token:${tokenHash}`;
  const earnTokenKey = `used:earn_token:${tokenHash}`;
  const paceLockKey = `lock:attention_pace:${cleanEmail}`;
  const progressKey = `used:feed_progress:${tokenHash}`;
  const progressMutualKey = `used:feed_progress_mutual:${tokenHash}`;
  const progressPaidKey = `used:feed_progress_paid:${tokenHash}`;

  const tryDbCheckFallback = async (): Promise<
    | { ok: true; tokenHash: string; progressAlreadyCounted: boolean; mutualOnlyProgress: boolean; usedDb: true }
    | { ok: false; code: string; status: number; error: string }
  > => {
    if (!supabase) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    const dbRes = await dbCheckReplayGuardKeys(supabase, [
      feedTokenKey,
      earnTokenKey,
      paceLockKey,
      progressKey,
      progressMutualKey,
      progressPaidKey,
      ...telemetryKeys,
    ]);
    if (!dbRes.ok) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    if (feedTokenKey in dbRes.present || earnTokenKey in dbRes.present) {
      return {
        ok: false,
        code: "TOKEN_REPLAYED",
        status: 409,
        error: "Reward for this view session has already been claimed.",
      };
    }
    if (paceLockKey in dbRes.present) {
      return {
        ok: false,
        code: "RATE_PACING",
        status: 429,
        error: "Please spend time viewing this campaign before claiming again.",
      };
    }
    const progressAlreadyCounted = progressKey in dbRes.present;
    const progressFromMutual = progressMutualKey in dbRes.present;
    const progressPaidClaimed = progressPaidKey in dbRes.present;
    const mutualOnlyProgress = Boolean(progressAlreadyCounted && progressFromMutual && !progressPaidClaimed);
    for (const k of telemetryKeys) {
      if (k in dbRes.present) {
        return {
          ok: false,
          code: "TELEMETRY_REPLAY",
          status: 400,
          error: "Synthetic or replayed interaction detected.",
        };
      }
    }
    return { ok: true, tokenHash, progressAlreadyCounted, mutualOnlyProgress, usedDb: true };
  };

  if (!isEdgeRedisConfigured()) {
    if (isEdgeProduction()) {
      return await tryDbCheckFallback();
    }
    return { ok: true, tokenHash, progressAlreadyCounted: false, mutualOnlyProgress: false };
  }
  const cmds: Array<Array<string | number>> = [
    ["GET", feedTokenKey],
    ["GET", earnTokenKey],
    ["GET", paceLockKey],
    ["EXISTS", progressKey],
    ["EXISTS", progressMutualKey],
    ["EXISTS", progressPaidKey],
    ...telemetryKeys.map((k) => ["GET", k] as Array<string | number>),
  ];
  let res: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    res = await upstashPipeline(cmds);
  } catch {
    res = null;
  }
  if (
    !res ||
    !Array.isArray(res) ||
    res.length < cmds.length ||
    res.some((entry) => !isValidUpstashEntry(entry)) ||
    !isValidUpstashExistsEntry(res[3]) ||
    !isValidUpstashExistsEntry(res[4]) ||
    !isValidUpstashExistsEntry(res[5])
  ) {
    return await tryDbCheckFallback();
  }
  if (res[0]?.result != null || res[1]?.result != null) {
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "Reward for this view session has already been claimed.",
    };
  }
  if (res[2]?.result != null) {
    return {
      ok: false,
      code: "RATE_PACING",
      status: 429,
      error: "Please spend time viewing this campaign before claiming again.",
    };
  }
  const progressAlreadyCounted = Number(res[3]?.result || 0) > 0;
  const progressFromMutual = Number(res[4]?.result || 0) > 0;
  const progressPaidClaimed = Number(res[5]?.result || 0) > 0;
  const mutualOnlyProgress = Boolean(progressAlreadyCounted && progressFromMutual && !progressPaidClaimed);
  for (let i = 0; i < telemetryKeys.length; i++) {
    if (res[6 + i]?.result != null) {
      return {
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
        error: "Synthetic or replayed interaction detected.",
      };
    }
  }
  return { ok: true, tokenHash, progressAlreadyCounted, mutualOnlyProgress };
}

export const ATTENTION_PACE_TTL_SEC = 12;

// Single-key owner-verified lock release Lua (100% Redis Cluster CROSSSLOT-free).
const RELEASE_OWNER_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function acquireEdgeMutualLockAndPace(
  cleanEmail: string,
  tokenHash: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<
  | { ok: true; lockOwner: string; lockedInRedis: boolean; lockedInDb?: boolean; progWasNew: boolean }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!tokenHash) {
    return {
      ok: false,
      code: "REPLAY_GUARD_UNAVAILABLE",
      status: 503,
      error: "Replay verification temporarily unavailable. Please try again in a moment.",
    };
  }
  const lockOwner = crypto.randomUUID();
  const mutualPaceKey = `lock:mutual_pace:${cleanEmail}`;
  const mutualTokenKey = `used:mutual_token:${tokenHash}`;
  const progressKey = `used:feed_progress:${tokenHash}`;
  const progressMutualKey = `used:feed_progress_mutual:${tokenHash}`;

  const tryDbMutualFallback = async (): Promise<
    | { ok: true; lockOwner: string; lockedInRedis: false; lockedInDb: true; progWasNew: boolean }
    | { ok: false; code: string; status: number; error: string }
  > => {
    if (!supabase) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    const dbRes = await dbAcquireReplayGuard(supabase, {
      checkAbsent: [mutualTokenKey],
      setNx: [
        { key: mutualPaceKey, value: lockOwner, ttlSeconds: 2 },
        { key: mutualTokenKey, value: lockOwner, ttlSeconds: 7500 },
        { key: progressKey, value: lockOwner, ttlSeconds: 7500, optional: true },
        {
          key: progressMutualKey,
          value: lockOwner,
          ttlSeconds: 7500,
          optional: true,
          ifNewKey: progressKey,
        },
      ],
    });
    if (!dbRes.ok) {
      if (dbRes.unavailable) {
        return {
          ok: false,
          code: "REPLAY_GUARD_UNAVAILABLE",
          status: 503,
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
        };
      }
      if (dbRes.conflictKey === mutualPaceKey) {
        return {
          ok: false,
          code: "RATE_PACING",
          status: 429,
          error: "Please view one ad at a time before claiming the next action.",
        };
      }
      return {
        ok: false,
        code: "TOKEN_REPLAYED",
        status: 409,
        error: "This verification token has already been used. Please refresh your feed.",
      };
    }
    const progWasNew = dbRes.newKeys.includes(progressKey);
    return {
      ok: true,
      lockOwner,
      lockedInRedis: false,
      lockedInDb: true,
      progWasNew,
    };
  };

  if (!isEdgeRedisConfigured()) {
    if (isEdgeProduction()) {
      return await tryDbMutualFallback();
    }
    return { ok: true, lockOwner: "", lockedInRedis: false, lockedInDb: false, progWasNew: false };
  }

  // Single-key atomic steps (zero CROSSSLOT across user pace key & token hash key)
  let preRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    preRes = await upstashPipeline([["EXISTS", mutualTokenKey]]);
  } catch {
    preRes = null;
  }
  if (!preRes || !Array.isArray(preRes) || preRes.length < 1 || !isValidUpstashExistsEntry(preRes[0])) {
    return await tryDbMutualFallback();
  }
  if (Number(preRes[0].result) === 1) {
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "This verification token has already been used. Please refresh your feed.",
    };
  }

  let paceRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    paceRes = await upstashPipeline([["SET", mutualPaceKey, lockOwner, "EX", 2, "NX"]]);
  } catch {
    paceRes = null;
  }
  if (!paceRes || !Array.isArray(paceRes) || paceRes.length < 1 || !isValidUpstashEntry(paceRes[0])) {
    return await tryDbMutualFallback();
  }
  if (paceRes[0].result !== "OK") {
    return {
      ok: false,
      code: "RATE_PACING",
      status: 429,
      error: "Please view one ad at a time before claiming the next action.",
    };
  }

  let burnRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    burnRes = await upstashPipeline([
      ["SET", mutualTokenKey, lockOwner, "EX", 7500, "NX"],
      ["SET", progressKey, lockOwner, "EX", 7500, "NX"],
    ]);
  } catch {
    burnRes = null;
  }
  if (!burnRes || !Array.isArray(burnRes) || burnRes.length < 2 || burnRes.some((item) => !isValidUpstashEntry(item))) {
    await upstashPipeline([
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, mutualPaceKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, mutualTokenKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, progressKey, lockOwner],
    ]).catch(() => {});
    return await tryDbMutualFallback();
  }
  if (burnRes[0]?.result !== "OK") {
    const rollbackCmds: Array<Array<string | number>> = [
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, mutualPaceKey, lockOwner],
    ];
    if (burnRes[1]?.result === "OK") {
      rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, progressKey, lockOwner]);
    }
    await upstashPipeline(rollbackCmds).catch(() => {});
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "This verification token has already been used. Please refresh your feed.",
    };
  }
  const progWasNew = burnRes[1]?.result === "OK";
  if (progWasNew) {
    // Record that Mutual+ (not a paid impression) created used:feed_progress so a subsequent
    // Earn+ or seen call still reserves ad:budget_rem and increments paid impression_count once.
    await Promise.resolve(
      upstashPipeline([
        ["SET", progressMutualKey, lockOwner, "EX", 7500, "NX"],
      ]),
    ).catch(() => {});
  }
  return {
    ok: true,
    lockOwner,
    lockedInRedis: true,
    lockedInDb: false,
    progWasNew,
  };
}

export async function releaseEdgeMutualLock(
  tokenHash: string,
  lockOwner: string,
  releaseProgress: boolean,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
  lockedInDb = false,
): Promise<void> {
  if (!tokenHash || !lockOwner) return;
  const keys = [`used:mutual_token:${tokenHash}`];
  if (releaseProgress) {
    keys.push(`used:feed_progress:${tokenHash}`, `used:feed_progress_mutual:${tokenHash}`);
  }
  if (lockedInDb) {
    await dbReleaseReplayGuard(supabase, keys, lockOwner);
    return;
  }
  const cmds: Array<Array<string | number>> = keys.map((k) => [
    "EVAL",
    RELEASE_OWNER_LOCK_LUA,
    1,
    k,
    lockOwner,
  ]);
  await upstashPipeline(cmds).catch(() => {});
}

export async function acquireEdgeEarnClaimLockAndPace(
  cleanEmail: string,
  tokenHash: string,
  telemetryReplayKey = "",
  telemetryReplayCoarseKey = "",
  extraTelemetryKeys: string[] = [],
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<
  | { ok: true; lockOwner: string; lockedInRedis: boolean; lockedInDb?: boolean }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!tokenHash) {
    return {
      ok: false,
      code: "REPLAY_GUARD_UNAVAILABLE",
      status: 503,
      error: "Replay verification temporarily unavailable. Please try again in a moment.",
    };
  }
  const lockOwner = crypto.randomUUID();
  const feedTokenKey = `used:feed_token:${tokenHash}`;
  const earnTokenKey = `used:earn_token:${tokenHash}`;
  const claimLockKey = `lock:earn_claim:${tokenHash}`;
  const paceLockKey = `lock:attention_pace:${cleanEmail}`;
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(extraTelemetryKeys) ? extraTelemetryKeys : []),
  ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);

  const tryDbAcquireFallback = async (): Promise<
    | { ok: true; lockOwner: string; lockedInRedis: false; lockedInDb: true }
    | { ok: false; code: string; status: number; error: string }
  > => {
    if (!supabase) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    const dbRes = await dbAcquireReplayGuard(supabase, {
      checkAbsent: [feedTokenKey, earnTokenKey, ...telemetryKeys],
      setNx: [
        { key: claimLockKey, value: lockOwner, ttlSeconds: 30 },
        { key: paceLockKey, value: lockOwner, ttlSeconds: ATTENTION_PACE_TTL_SEC },
        ...telemetryKeys.map((k) => ({ key: k, value: lockOwner, ttlSeconds: 30 })),
      ],
    });
    if (!dbRes.ok) {
      if (dbRes.unavailable) {
        return {
          ok: false,
          code: "REPLAY_GUARD_UNAVAILABLE",
          status: 503,
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
        };
      }
      if (dbRes.conflictKey === feedTokenKey || dbRes.conflictKey === earnTokenKey) {
        return {
          ok: false,
          code: "TOKEN_REPLAYED",
          status: 409,
          error: "Reward for this view session has already been claimed.",
        };
      }
      if (telemetryKeys.includes(dbRes.conflictKey)) {
        return {
          ok: false,
          code: "TELEMETRY_REPLAY",
          status: 400,
          error: "Synthetic or replayed interaction detected.",
        };
      }
      if (dbRes.conflictKey === claimLockKey) {
        return {
          ok: false,
          code: "CONCURRENT_CLAIM",
          status: 409,
          error: "Reward claim already in progress. Please wait a moment.",
        };
      }
      return {
        ok: false,
        code: "RATE_PACING",
        status: 429,
        error: "Please spend time viewing this campaign before claiming again.",
      };
    }
    return { ok: true, lockOwner, lockedInRedis: false, lockedInDb: true };
  };

  const hasRedisConfig = isEdgeRedisConfigured();
  if (!hasRedisConfig) {
    if (isEdgeProduction()) {
      return await tryDbAcquireFallback();
    }
    return { ok: true, lockOwner: "", lockedInRedis: false, lockedInDb: false };
  }

  // Single-key atomic checks & SET NX EX locks with owner-token rollback (zero CROSSSLOT across user & token keys)
  let checkRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    const checkCmds: Array<Array<string | number>> = [
      ["EXISTS", feedTokenKey],
      ["EXISTS", earnTokenKey],
      ...telemetryKeys.map((k) => ["EXISTS", k] as Array<string | number>),
    ];
    checkRes = await upstashPipeline(checkCmds);
  } catch {
    checkRes = null;
  }
  const expectedCheckLen = 2 + telemetryKeys.length;
  if (
    !checkRes ||
    !Array.isArray(checkRes) ||
    checkRes.length < expectedCheckLen ||
    checkRes.some((item) => !isValidUpstashExistsEntry(item))
  ) {
    return await tryDbAcquireFallback();
  }
  if (Number(checkRes[0]?.result) === 1 || Number(checkRes[1]?.result) === 1) {
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "Reward for this view session has already been claimed.",
    };
  }
  for (let i = 0; i < telemetryKeys.length; i++) {
    if (Number(checkRes[2 + i]?.result) === 1) {
      return {
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
        error: "Synthetic or replayed interaction detected.",
      };
    }
  }

  let lockRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    const lockCmds: Array<Array<string | number>> = [
      ["SET", claimLockKey, lockOwner, "EX", 30, "NX"],
      ["SET", paceLockKey, lockOwner, "EX", ATTENTION_PACE_TTL_SEC, "NX"],
      ...telemetryKeys.map((k) => ["SET", k, lockOwner, "EX", 30, "NX"] as Array<string | number>),
    ];
    lockRes = await upstashPipeline(lockCmds);
  } catch {
    lockRes = null;
  }
  const expectedLockLen = 2 + telemetryKeys.length;
  if (
    !lockRes ||
    !Array.isArray(lockRes) ||
    lockRes.length < expectedLockLen ||
    lockRes.some((item) => !isValidUpstashEntry(item))
  ) {
    await upstashPipeline([
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, claimLockKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, paceLockKey, lockOwner],
      ...telemetryKeys.map(
        (k) => ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, k, lockOwner] as Array<string | number>,
      ),
    ]).catch(() => {});
    return await tryDbAcquireFallback();
  }

  const claimOk = lockRes[0]?.result === "OK";
  const paceOk = lockRes[1]?.result === "OK";
  const telemetryFlags = telemetryKeys.map((_, i) => lockRes![2 + i]?.result === "OK");
  const telemetryOk = telemetryFlags.every(Boolean);

  if (!claimOk || !paceOk || !telemetryOk) {
    const rollbackCmds: Array<Array<string | number>> = [];
    if (claimOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, claimLockKey, lockOwner]);
    if (paceOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, paceLockKey, lockOwner]);
    for (let i = 0; i < telemetryKeys.length; i++) {
      if (telemetryFlags[i]) {
        rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, telemetryKeys[i], lockOwner]);
      }
    }
    if (rollbackCmds.length > 0) {
      await upstashPipeline(rollbackCmds).catch(() => {});
    }
    if (!telemetryOk) {
      return {
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
        error: "Synthetic or replayed interaction detected.",
      };
    }
    if (!claimOk) {
      return {
        ok: false,
        code: "CONCURRENT_CLAIM",
        status: 409,
        error: "Reward claim already in progress. Please wait a moment.",
      };
    }
    return {
      ok: false,
      code: "RATE_PACING",
      status: 429,
      error: "Please spend time viewing this campaign before claiming again.",
    };
  }
  return { ok: true, lockOwner, lockedInRedis: true, lockedInDb: false };
}

export async function commitEdgeEarnTokens(
  cleanEmail: string,
  tokenHash: string,
  lockOwner: string,
  telemetryReplayKey = "",
  telemetryReplayCoarseKey = "",
  extraTelemetryKeys: string[] = [],
  // deno-lint-ignore no-explicit-any
  supabase?: any,
  lockedInDb = false,
): Promise<void> {
  if (!tokenHash) return;
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(extraTelemetryKeys) ? extraTelemetryKeys : []),
  ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
  const commitToDb = async () => {
    if (!supabase) return;
    await dbAcquireReplayGuard(supabase, {
      setNx: [
        { key: `used:feed_token:${tokenHash}`, value: cleanEmail, ttlSeconds: 7500, optional: true },
        { key: `used:earn_token:${tokenHash}`, value: cleanEmail, ttlSeconds: 7500, optional: true },
        { key: `used:feed_progress:${tokenHash}`, value: "1", ttlSeconds: 7500, optional: true },
      ],
      setEx: telemetryKeys.map((k) => ({ key: k, value: cleanEmail, ttlSeconds: 7500 })),
    }).catch(() => {});
    if (lockOwner) {
      await dbReleaseReplayGuard(supabase, [`lock:earn_claim:${tokenHash}`], lockOwner);
    }
  };
  if (lockedInDb) {
    await commitToDb();
    return;
  }
  const cmds: Array<Array<string | number>> = [
    ["SET", `used:feed_token:${tokenHash}`, cleanEmail, "EX", 7500, "NX"],
    ["SET", `used:earn_token:${tokenHash}`, cleanEmail, "EX", 7500, "NX"],
    ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 7500, "NX"],
    // Promote temporary 30s owner locks to permanent 7500s replay burns
    ...telemetryKeys.map((k) => ["SET", k, cleanEmail, "EX", 7500] as Array<string | number>),
  ];
  if (lockOwner) {
    cmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, `lock:earn_claim:${tokenHash}`, lockOwner]);
  }
  const commitRes = await upstashPipeline(cmds).catch(() => null);
  if (
    supabase &&
    (!commitRes ||
      !Array.isArray(commitRes) ||
      commitRes.length < cmds.length ||
      commitRes.some((e) => !isValidUpstashEntry(e)))
  ) {
    await commitToDb();
  }
}

export async function releaseEdgeEarnClaimLockAndPace(
  cleanEmail: string,
  tokenHash: string,
  lockOwner: string,
  telemetryReplayKey = "",
  telemetryReplayCoarseKey = "",
  extraTelemetryKeys: string[] = [],
  // deno-lint-ignore no-explicit-any
  supabase?: any,
  lockedInDb = false,
): Promise<void> {
  if (!tokenHash || !lockOwner) return;
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(extraTelemetryKeys) ? extraTelemetryKeys : []),
  ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
  const keys = [
    `lock:earn_claim:${tokenHash}`,
    `lock:attention_pace:${cleanEmail}`,
    ...telemetryKeys,
  ];
  if (lockedInDb) {
    await dbReleaseReplayGuard(supabase, keys, lockOwner);
    return;
  }
  const cmds: Array<Array<string | number>> = keys.map((k) => [
    "EVAL",
    RELEASE_OWNER_LOCK_LUA,
    1,
    k,
    lockOwner,
  ]);
  await upstashPipeline(cmds).catch(() => {});
}

export async function burnEdgeEarnTokensAndPace(
  cleanEmail: string,
  tokenHash: string,
  telemetryReplayKey = "",
  telemetryReplayCoarseKey = "",
  extraTelemetryKeys: string[] = [],
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<{ ok: true } | { ok: false; code: string; status: number; error: string }> {
  if (!tokenHash) {
    return {
      ok: false,
      code: "REPLAY_GUARD_UNAVAILABLE",
      status: 503,
      error: "Replay verification temporarily unavailable. Please try again in a moment.",
    };
  }
  const feedTokenKey = `used:feed_token:${tokenHash}`;
  const earnTokenKey = `used:earn_token:${tokenHash}`;
  const progressKey = `used:feed_progress:${tokenHash}`;
  const paceLockKey = `lock:attention_pace:${cleanEmail}`;
  const lockOwner = crypto.randomUUID();
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(extraTelemetryKeys) ? extraTelemetryKeys : []),
  ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);

  const tryDbBurnFallback = async (): Promise<
    { ok: true } | { ok: false; code: string; status: number; error: string }
  > => {
    if (!supabase) {
      return {
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      };
    }
    const dbRes = await dbAcquireReplayGuard(supabase, {
      checkAbsent: [feedTokenKey, earnTokenKey, ...telemetryKeys],
      setNx: [
        { key: paceLockKey, value: lockOwner, ttlSeconds: ATTENTION_PACE_TTL_SEC },
        { key: feedTokenKey, value: lockOwner, ttlSeconds: 7500 },
        { key: earnTokenKey, value: lockOwner, ttlSeconds: 7500 },
        { key: progressKey, value: lockOwner, ttlSeconds: 7500, optional: true },
        ...telemetryKeys.map((k) => ({ key: k, value: lockOwner, ttlSeconds: 7500 })),
      ],
    });
    if (!dbRes.ok) {
      if (dbRes.unavailable) {
        return {
          ok: false,
          code: "REPLAY_GUARD_UNAVAILABLE",
          status: 503,
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
        };
      }
      if (dbRes.conflictKey === feedTokenKey || dbRes.conflictKey === earnTokenKey) {
        return {
          ok: false,
          code: "TOKEN_REPLAYED",
          status: 409,
          error: "Reward for this view session has already been claimed.",
        };
      }
      if (telemetryKeys.includes(dbRes.conflictKey)) {
        return {
          ok: false,
          code: "TELEMETRY_REPLAY",
          status: 400,
          error: "Synthetic or replayed interaction detected.",
        };
      }
      if (dbRes.conflictKey === paceLockKey) {
        return {
          ok: false,
          code: "RATE_PACING",
          status: 429,
          error: "Please spend time viewing this campaign before claiming again.",
        };
      }
      return {
        ok: false,
        code: "TOKEN_REPLAYED",
        status: 409,
        error: "Reward for this view session has already been claimed.",
      };
    }
    return { ok: true };
  };

  const hasRedisConfig = isEdgeRedisConfigured();
  if (!hasRedisConfig) {
    if (isEdgeProduction()) {
      return await tryDbBurnFallback();
    }
    return { ok: true };
  }

  // Single-key atomic replay checks & SET NX EX burns with owner-token rollback (zero CROSSSLOT)
  let existsRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    const existsCmds: Array<Array<string | number>> = [
      ["EXISTS", feedTokenKey],
      ["EXISTS", earnTokenKey],
      ...telemetryKeys.map((k) => ["EXISTS", k] as Array<string | number>),
    ];
    existsRes = await upstashPipeline(existsCmds);
  } catch {
    existsRes = null;
  }
  const expectedExistsLen = 2 + telemetryKeys.length;
  if (
    !existsRes ||
    !Array.isArray(existsRes) ||
    existsRes.length < expectedExistsLen ||
    existsRes.some((item) => !isValidUpstashExistsEntry(item))
  ) {
    return await tryDbBurnFallback();
  }
  for (let i = 0; i < telemetryKeys.length; i++) {
    if (Number(existsRes[2 + i]?.result) === 1) {
      return {
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
        error: "Synthetic or replayed interaction detected.",
      };
    }
  }
  if (Number(existsRes[0]?.result) === 1 || Number(existsRes[1]?.result) === 1) {
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "Reward for this view session has already been claimed.",
    };
  }

  let burnRes: Array<{ result?: unknown; error?: string }> | null = null;
  try {
    const burnCmds: Array<Array<string | number>> = [
      ["SET", paceLockKey, lockOwner, "EX", ATTENTION_PACE_TTL_SEC, "NX"],
      ["SET", feedTokenKey, lockOwner, "EX", 7500, "NX"],
      ["SET", earnTokenKey, lockOwner, "EX", 7500, "NX"],
      ["SET", progressKey, lockOwner, "EX", 7500, "NX"],
      ...telemetryKeys.map((k) => ["SET", k, lockOwner, "EX", 7500, "NX"] as Array<string | number>),
    ];
    burnRes = await upstashPipeline(burnCmds);
  } catch {
    burnRes = null;
  }
  // Fall back to atomic PostgreSQL guard when Redis is unreachable/quota-exceeded; fail closed otherwise
  const expectedBurnLen = 4 + telemetryKeys.length;
  if (
    !burnRes ||
    !Array.isArray(burnRes) ||
    burnRes.length < expectedBurnLen ||
    burnRes.some((item) => !isValidUpstashEntry(item))
  ) {
    await upstashPipeline([
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, paceLockKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, feedTokenKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, earnTokenKey, lockOwner],
      ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, progressKey, lockOwner],
      ...telemetryKeys.map(
        (k) => ["EVAL", RELEASE_OWNER_LOCK_LUA, 1, k, lockOwner] as Array<string | number>,
      ),
    ]).catch(() => {});
    return await tryDbBurnFallback();
  }
  const paceOk = burnRes[0]?.result === "OK";
  const feedOk = burnRes[1]?.result === "OK";
  const earnOk = burnRes[2]?.result === "OK";
  const progressOk = burnRes[3]?.result === "OK";
  const telemetryFlags = telemetryKeys.map((_, i) => burnRes![4 + i]?.result === "OK");
  const telemetryOk = telemetryFlags.every(Boolean);

  if (!paceOk || !feedOk || !earnOk || !telemetryOk) {
    const rollbackCmds: Array<Array<string | number>> = [];
    if (paceOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, paceLockKey, lockOwner]);
    if (feedOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, feedTokenKey, lockOwner]);
    if (earnOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, earnTokenKey, lockOwner]);
    if (progressOk) rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, progressKey, lockOwner]);
    for (let i = 0; i < telemetryKeys.length; i++) {
      if (telemetryFlags[i]) {
        rollbackCmds.push(["EVAL", RELEASE_OWNER_LOCK_LUA, 1, telemetryKeys[i], lockOwner]);
      }
    }
    if (rollbackCmds.length > 0) {
      await upstashPipeline(rollbackCmds).catch(() => {});
    }
    if (!telemetryOk) {
      return {
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
        error: "Synthetic or replayed interaction detected.",
      };
    }
    if (!paceOk) {
      return {
        ok: false,
        code: "RATE_PACING",
        status: 429,
        error: "Please spend time viewing this campaign before claiming again.",
      };
    }
    return {
      ok: false,
      code: "TOKEN_REPLAYED",
      status: 409,
      error: "Reward for this view session has already been claimed.",
    };
  }
  return { ok: true };
}

let warnedEarnPayoutSecretFallback = false;
let warnedEarnPayoutSecretReuse = false;

export function getEarnSigningCandidateSecrets(): string[] {
  const dedicated = (Deno.env.get("EARN_TOKEN_SECRET") || "").trim();
  if (dedicated && dedicated !== "xea-default-auth0-secret-key-32ch") {
    const auth0Secret = (Deno.env.get("AUTH0_SECRET") || "").trim();
    const nextAuthSecret = (Deno.env.get("NEXTAUTH_SECRET") || "").trim();
    if (
      !warnedEarnPayoutSecretReuse &&
      ((auth0Secret && dedicated === auth0Secret) ||
        (nextAuthSecret && dedicated === nextAuthSecret))
    ) {
      warnedEarnPayoutSecretReuse = true;
      console.warn(
        "⚠️ SECURITY: EARN_TOKEN_SECRET matches AUTH0_SECRET/NEXTAUTH_SECRET in Edge earn-payout. Rotate EARN_TOKEN_SECRET to a distinct 32+ byte secret."
      );
    }
    return [dedicated];
  }
  const legacy = [
    Deno.env.get("AUTH0_SECRET"),
    Deno.env.get("NEXTAUTH_SECRET"),
  ]
    .map((val) => (val || "").trim())
    .filter((val): val is string => Boolean(val && val !== "xea-default-auth0-secret-key-32ch"));
  const unique = Array.from(new Set(legacy));
  if (unique.length > 0 && !warnedEarnPayoutSecretFallback) {
    warnedEarnPayoutSecretFallback = true;
    console.warn(
      "⚠️ DEPRECATION: EARN_TOKEN_SECRET is unset in Edge earn-payout; temporarily falling back to AUTH0_SECRET/NEXTAUTH_SECRET. Set a dedicated EARN_TOKEN_SECRET."
    );
  }
  return unique;
}

export function getEarnSigningSecret(): string {
  return getEarnSigningCandidateSecrets()[0] || "";
}

export async function signHmacToken(
  payload: string,
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyHmacToken(
  token: string,
  payload: string,
  secret: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const clean = String(token || "").trim();
    const hashAlgo =
      /^[0-9a-fA-F]{96}$/.test(clean)
        ? "SHA-384"
        : /^[0-9a-fA-F]{64}$/.test(clean)
        ? "SHA-256"
        : null;
    if (!hashAlgo) return false;
    const hexMatch = clean.match(/.{2}/g);
    if (!hexMatch) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: hashAlgo },
      false,
      ["verify"],
    );
    const sigBytes = new Uint8Array(hexMatch.map((byte) => parseInt(byte, 16)));
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  } catch {
    return false;
  }
}

export function extractFeedTokenParams(body: Record<string, unknown>): {
  token: string;
  servedAtRaw: unknown;
} {
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  return { token, servedAtRaw };
}

export async function verifyFeedTokenMandatory(params: {
  adId: string;
  cleanEmail: string;
  requestedEmail: string;
  body: Record<string, unknown>;
  minDwellMs: number;
}): Promise<Response | null> {
  const candidateSecrets = getEarnSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return jsonResponse(
      { success: false, code: "SERVER_MISCONFIGURED", error: "Verification secret is not configured." },
      500,
    );
  }
  const { token, servedAtRaw } = extractFeedTokenParams(params.body);
  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    return jsonResponse(
      { success: false, code: "TOKEN_REQUIRED", error: "Verification token and timestamp are required." },
      403,
    );
  }
  const parsedSAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  const age = nowMs - parsedSAt;
  if (!Number.isFinite(parsedSAt) || parsedSAt > nowMs + 60_000 || age > 7_200_000) {
    return jsonResponse(
      { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (2-hour limit exceeded)." },
      403,
    );
  }
  if (params.minDwellMs > 0 && age < params.minDwellMs) {
    return jsonResponse(
      { success: false, code: "DWELL_TOO_SHORT", error: "Minimum attention duration not met." },
      400,
    );
  }
  if (token.startsWith("bm:")) {
    return jsonResponse(
      {
        success: false,
        code: "BOOKMARK_NOT_EARNABLE",
        error: "Bookmarked ads do not support Earn+, Mutual+, or view verification.",
      },
      403,
    );
  }
  const isSharedScoped = token.startsWith("sh:");
  const verifySig = isSharedScoped ? token.slice(3) : token;
  const scopePrefix = isSharedScoped ? "sh:" : "";
  const payloads = [
    `${scopePrefix}${params.adId}:${params.cleanEmail}:${servedAtRaw}`,
    ...(params.requestedEmail ? [`${scopePrefix}${params.adId}:${params.requestedEmail}:${servedAtRaw}`] : []),
  ];
  for (const secret of candidateSecrets) {
    for (const p of payloads) {
      if (await verifyHmacToken(verifySig, p, secret)) {
        return null;
      }
    }
  }
  return jsonResponse(
    { success: false, code: "INVALID_TOKEN", error: "Cryptographic token verification failed." },
    403,
  );
}

export async function verifyEarnDwellAndTokens(params: {
  adId: string;
  cleanEmail: string;
  requestedEmail: string;
  body: Record<string, unknown>;
}): Promise<{ ok: true; viewDuration: number } | { ok: false; response: Response }> {
  const candidateSecrets = getEarnSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "SERVER_MISCONFIGURED", error: "Earn verification secret is not configured." },
        500,
      ),
    };
  }

  const { token, servedAtRaw } = extractFeedTokenParams(params.body);
  const viewToken = String(params.body?.viewToken || "").trim();
  const viewStartedAtRaw = params.body?.viewStartedAt;

  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_REQUIRED", error: "Verification token and timestamp are required to claim reward." },
        403,
      ),
    };
  }

  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  const batchAge = nowMs - parsedServedAt;
  if (!Number.isFinite(parsedServedAt) || batchAge > 7_200_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (2-hour limit exceeded). Please refresh your feed." },
        403,
      ),
    };
  }

  const payloads = [
    `${params.adId}:${params.cleanEmail}:${servedAtRaw}`,
    ...(params.requestedEmail ? [`${params.adId}:${params.requestedEmail}:${servedAtRaw}`] : []),
  ];
  let tokenValid = false;
  for (const secret of candidateSecrets) {
    for (const p of payloads) {
      if (await verifyHmacToken(token, p, secret)) {
        tokenValid = true;
        break;
      }
    }
    if (tokenValid) break;
  }
  if (!tokenValid) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_TOKEN", error: "Cryptographic token verification failed. Reward rejected." },
        403,
      ),
    };
  }

  if (!viewToken || viewStartedAtRaw === undefined || viewStartedAtRaw === null) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "VIEW_START_REQUIRED", error: "Per-card view verification required. Please view the ad completely before claiming." },
        403,
      ),
    };
  }

  const viewPayloads = [
    `view:${params.adId}:${params.cleanEmail}:${viewStartedAtRaw}:${servedAtRaw}`,
    ...(params.requestedEmail
      ? [`view:${params.adId}:${params.requestedEmail}:${viewStartedAtRaw}:${servedAtRaw}`]
      : []),
  ];
  let viewTokenValid = false;
  for (const secret of candidateSecrets) {
    for (const vp of viewPayloads) {
      if (await verifyHmacToken(viewToken, vp, secret)) {
        viewTokenValid = true;
        break;
      }
    }
    if (viewTokenValid) break;
  }
  if (!viewTokenValid) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_VIEW_TOKEN", error: "Per-card cryptographic view verification failed. Reward rejected." },
        403,
      ),
    };
  }

  const parsedViewStartedAt = Number.parseInt(String(viewStartedAtRaw), 10);
  if (
    !Number.isFinite(parsedViewStartedAt) ||
    parsedViewStartedAt > nowMs + 15_000 ||
    parsedViewStartedAt < parsedServedAt - 15_000
  ) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "INVALID_DWELL", error: "Invalid card view timestamp. Please refresh your feed." },
        400,
      ),
    };
  }

  let lastEarnAtMs = 0;
  try {
    const lastRes = await upstashPipeline([["GET", `user:last_earn_at:${params.cleanEmail}`]]);
    const rawLast = lastRes?.[0]?.result;
    const parsedLast = rawLast ? Number.parseInt(String(rawLast), 10) : NaN;
    if (Number.isFinite(parsedLast) && parsedLast > 0 && parsedLast <= nowMs) {
      lastEarnAtMs = parsedLast;
    }
  } catch {
    // Non-fatal read error; acquireEdgeEarnClaimLockAndPace remains fail-closed.
  }

  const effectiveStartMs = Math.max(parsedViewStartedAt, lastEarnAtMs);
  const viewDuration = Math.max(0, nowMs - effectiveStartMs);
  // Intentional 2s RTT/jitter grace below the 20s UI countdown (parity with web pohHmacChecks.ts and client 18_200ms guard).
  if (viewDuration < 18_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "DWELL_TOO_SHORT", error: "Minimum attention duration not met (20s required). Please view ad completely." },
        400,
      ),
    };
  }
  if (viewDuration > 7_200_000) {
    return {
      ok: false,
      response: jsonResponse(
        { success: false, code: "TOKEN_EXPIRED", error: "Ad session expired (2-hour limit exceeded). Please refresh your feed." },
        403,
      ),
    };
  }

  return { ok: true, viewDuration };
}

export async function archiveExhaustedAd(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adRow: Record<string, unknown>,
  finalImpressionCount: number,
): Promise<void> {
  const adId = String(adRow.id || "");
  if (!adId) return;

  let rpcErr: unknown = null;
  try {
    const { error: err } = await supabase.rpc("archive_completed_ad", { p_ad_id: adId });
    if (err) {
      rpcErr = err;
    }
  } catch (err) {
    rpcErr = err;
  }
  if (!rpcErr) {
    await evictAdFromRedisCategoryPoolsEdge(adId, {
      adType: adRow.ad_type,
      isAdminPost: Boolean(adRow.is_admin_post),
      country: typeof adRow.country === "string" ? adRow.country : null,
    });
    if (adRow.retarget_spec) {
      invalidateActiveRetargetAdvertisersEdge();
    }
    if (
      adRow.user_email &&
      !Boolean(adRow.is_admin_post) &&
      Number(adRow.cost_per_impression ?? 0) > 0 &&
      Number(adRow.impressions ?? 0) > 0
    ) {
      await invalidateSavedAudienceCacheByEmailEdge(supabase, String(adRow.user_email)).catch(() => {});
    }
    return;
  }

  // Re-read live addsactive row on RPC fallback so cached/partial adRow snapshots never zero out clicks or totals
  // deno-lint-ignore no-explicit-any
  let liveRow: Record<string, any> = adRow;
  try {
    const { data: freshAd, error: freshErr } = await supabase
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .maybeSingle();
    if (!freshErr && freshAd && typeof freshAd === "object") {
      liveRow = freshAd as Record<string, unknown>;
    }
  } catch {
    // Fall back to provided snapshot if live re-read fails
  }
  const effectiveFinalCount = Math.max(
    finalImpressionCount,
    Number(liveRow.impression_count ?? 0) || 0,
  );

  const nowIso = new Date().toISOString();
  const completedAdSnapshot = {
    ...buildCompletedAdSnapshot(liveRow, {
      completedAt: nowIso,
      impressionCount: effectiveFinalCount,
    }),
    boosted_amount: Number(liveRow.boosted_amount || 0),
    clicks_phone: Number(liveRow.clicks_phone ?? 0),
    clicks_read_more: Number(liveRow.clicks_read_more ?? 0),
  };

  // Sequential archive: completed_ads.upsert MUST succeed BEFORE deleting the live addsactive row!
  let completedUpsertErr: unknown = null;
  try {
    const { error: compErr } = await supabase
      .from("completed_ads")
      .upsert(completedAdSnapshot, { onConflict: "id" });
    if (compErr) {
      completedUpsertErr = compErr;
    }
  } catch (err) {
    completedUpsertErr = err;
  }

  if (completedUpsertErr) {
    console.error("[archiveExhaustedAd] Aborting live delete because completed_ads.upsert failed:", {
      adId,
      error: completedUpsertErr,
    });
    return;
  }

  try {
    const { error: legacyErr } = await supabase.from("addscompleted").upsert(
      { ...liveRow, impression_count: effectiveFinalCount, completed_at: nowIso },
      { onConflict: "id" },
    );
    if (legacyErr) {
      console.error("[archiveExhaustedAd] addscompleted.upsert failed after completed_ads succeeded:", {
        adId,
        error: legacyErr,
      });
    }
  } catch (err) {
    console.error("[archiveExhaustedAd] addscompleted.upsert threw after completed_ads succeeded:", {
      adId,
      error: err,
    });
  }

  await Promise.allSettled([
    supabase.from("bidded_ads").delete().eq("ad_id", adId),
    supabase.from("addsactive").delete().eq("id", adId),
  ]);
  await evictAdFromRedisCategoryPoolsEdge(adId, {
    adType: liveRow.ad_type,
    isAdminPost: Boolean(liveRow.is_admin_post),
    country: typeof liveRow.country === "string" ? liveRow.country : null,
  });
  if (liveRow.retarget_spec) {
    invalidateActiveRetargetAdvertisersEdge();
  }
  if (
    liveRow.user_email &&
    !Boolean(liveRow.is_admin_post) &&
    Number(liveRow.cost_per_impression ?? 0) > 0 &&
    Number(liveRow.impressions ?? 0) > 0
  ) {
    await invalidateSavedAudienceCacheByEmailEdge(supabase, String(liveRow.user_email)).catch(() => {});
  }
}
