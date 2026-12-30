import crypto from "crypto";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import {
  dbAcquireReplayGuard,
  dbIncrReplayGuard,
  dbReleaseReplayGuard,
} from "@/lib/security/replayGuardDb";

function runStrictRedis<T>(fn: () => Promise<T>): Promise<T> {
  let runner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
  try {
    runner = (redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> })
      .runWithRedisErrorsThrown;
  } catch {
    runner = undefined;
  }
  return typeof runner === "function" ? runner(fn) : fn();
}

export type AccessibleTriggerSource =
  | "assistive_tech"
  | "keyboard"
  | "no_pointer_coords";

const ALLOWED_ACCESSIBLE_TRIGGERS = new Set<AccessibleTriggerSource>([
  "assistive_tech",
  "keyboard",
  "no_pointer_coords",
]);

const ACCESSIBLE_LIMIT_PER_MIN = 6;
const ACCESSIBLE_LIMIT_PER_HOUR = 20;
const ACCESSIBLE_TOKEN_REPLAY_TTL_SEC = 7500;

const RATE_INCR_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
if c > tonumber(ARGV[2]) then
  redis.call('DECR', KEYS[1])
  return {0, c - 1}
end
return {1, c}
`;

const RELEASE_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export function parseAccessibleTrigger(body: unknown): AccessibleTriggerSource | null {
  if (!body || typeof body !== "object") return null;
  const rec = body as Record<string, unknown>;
  if (rec.isTrusted === false) return null;
  // Never let accessibleTrigger excuse malformed, synthetic, or non-empty telemetry arrays.
  if (
    rec.telemetry !== undefined &&
    (!Array.isArray(rec.telemetry) || rec.telemetry.length > 0)
  ) {
    return null;
  }
  if (typeof rec.accessibleTrigger !== "string") return null;
  const clean = rec.accessibleTrigger.trim().toLowerCase() as AccessibleTriggerSource;
  return ALLOWED_ACCESSIBLE_TRIGGERS.has(clean) ? clean : null;
}

export interface AccessibleTriggerGuardResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  intercepted?: boolean;
  release: () => Promise<void>;
}

const NOOP_RELEASE = async () => {};

/**
 * Protects non-coordinate assistive-technology / keyboard activations once a valid
 * HMAC feed token and authenticated user have already been verified:
 * - Enforces single-use replay protection per (email, tokenHash, channel) for 7500s
 * - Enforces strict per-user rate limits (6/min, 20/hr)
 * - Fails closed (503) when Redis is unavailable in strict production or errors
 */
export async function consumeAccessibleTriggerGuard(params: {
  emailLower: string;
  token: string;
  channel: string;
}): Promise<AccessibleTriggerGuardResult> {
  const { emailLower, token, channel } = params;
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;

  const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
  const replayKey = `used:accessible:${emailLower}:${tokenHash}:${channel}`;
  const minKey = `rl:accessible:m:${emailLower}`;
  const hrKey = `rl:accessible:h:${emailLower}`;
  const owner = crypto.randomUUID();
  let acquiredReplay = false;
  let acquiredInDb = false;

  const release = async () => {
    if (!acquiredReplay) return;
    acquiredReplay = false;
    if (acquiredInDb) {
      acquiredInDb = false;
      await dbReleaseReplayGuard([replayKey], owner);
      return;
    }
    if (!isRedisReady()) return;
    if (typeof (redisConnection as any).eval === "function") {
      await (redisConnection as any)
        .eval(RELEASE_OWNER_LUA, 1, replayKey, owner)
        .catch(() => {});
    } else if (typeof (redisConnection as any).del === "function") {
      await redisConnection.del(replayKey).catch(() => {});
    }
  };

  const tryDbAccessibleFallback = async (): Promise<AccessibleTriggerGuardResult> => {
    const dbReplay = await dbAcquireReplayGuard({
      setNx: [{ key: replayKey, value: owner, ttlSeconds: ACCESSIBLE_TOKEN_REPLAY_TTL_SEC }],
    });
    if (!dbReplay.ok) {
      if (dbReplay.unavailable) {
        return {
          ok: false,
          status: 503,
          code: "REPLAY_GUARD_UNAVAILABLE",
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
          release: NOOP_RELEASE,
        };
      }
      return {
        ok: false,
        status: 403,
        code: "FRAUD_INTERCEPTED",
        error: "Automated or fraudulent interaction blocked.",
        intercepted: true,
        release: NOOP_RELEASE,
      };
    }
    acquiredReplay = true;
    acquiredInDb = true;

    const [minRes, hrRes] = await Promise.all([
      dbIncrReplayGuard(minKey, 60, ACCESSIBLE_LIMIT_PER_MIN),
      dbIncrReplayGuard(hrKey, 3600, ACCESSIBLE_LIMIT_PER_HOUR),
    ]);
    if (!minRes.ok || !hrRes.ok) {
      await release();
      return {
        ok: false,
        status: 503,
        code: "REPLAY_GUARD_UNAVAILABLE",
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
        release: NOOP_RELEASE,
      };
    }
    if (!minRes.allowed || !hrRes.allowed) {
      await release();
      return {
        ok: false,
        status: 429,
        code: "ACCESSIBLE_RATE_LIMITED",
        error: "Too many rapid requests. Please wait a moment and try again.",
        release: NOOP_RELEASE,
      };
    }
    return { ok: true, release };
  };

  if (!isRedisReady()) {
    if (isStrictProd) {
      return await tryDbAccessibleFallback();
    }
    return { ok: true, release: NOOP_RELEASE };
  }

  try {
    const setRes = await runStrictRedis(() =>
      redisConnection.set(
        replayKey,
        owner,
        "EX",
        ACCESSIBLE_TOKEN_REPLAY_TTL_SEC,
        "NX"
      )
    );
    if (!setRes) {
      if (!isRedisReady() && isStrictProd) {
        return await tryDbAccessibleFallback();
      }
      return {
        ok: false,
        status: 403,
        code: "FRAUD_INTERCEPTED",
        error: "Automated or fraudulent interaction blocked.",
        intercepted: true,
        release: NOOP_RELEASE,
      };
    }
    acquiredReplay = true;

    if (typeof (redisConnection as any).eval === "function") {
      const [minRes, hrRes] = await runStrictRedis(() =>
        Promise.all([
          (redisConnection as any).eval(RATE_INCR_LUA, 1, minKey, 60, ACCESSIBLE_LIMIT_PER_MIN),
          (redisConnection as any).eval(RATE_INCR_LUA, 1, hrKey, 3600, ACCESSIBLE_LIMIT_PER_HOUR),
        ])
      );
      const minAllowed = Array.isArray(minRes) ? Number(minRes[0]) === 1 : Boolean(minRes);
      const hrAllowed = Array.isArray(hrRes) ? Number(hrRes[0]) === 1 : Boolean(hrRes);
      if (!minAllowed || !hrAllowed) {
        await release();
        return {
          ok: false,
          status: 429,
          code: "ACCESSIBLE_RATE_LIMITED",
          error: "Too many rapid requests. Please wait a moment and try again.",
          release: NOOP_RELEASE,
        };
      }
    }

    return { ok: true, release };
  } catch (err) {
    console.error("[accessibleTrigger] Redis guard error; trying DB fallback:", err);
    await release();
    return await tryDbAccessibleFallback();
  }
}
