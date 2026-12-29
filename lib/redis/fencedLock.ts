import crypto from "crypto";
import redisConnection, * as redisModule from "../redis";

export const RELEASE_FENCED_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export const RENEW_FENCED_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

const inFlightLocalLocks = new Set<string>();

function isRedisLockClientReady(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function generateOwnerToken(): string {
  try {
    if (typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {}
  return `${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
}

export interface FencedLockContext {
  lockKey: string;
  lockOwner: string;
  isLockLost: () => boolean;
}

export interface FencedLockResult<T> {
  acquired: boolean;
  reason?: "in_flight_local" | "lock_held" | "redis_unavailable" | "acquire_error";
  error?: unknown;
  lockLost?: boolean;
  value?: T;
}

export interface FencedLockOptions {
  ttlMs?: number;
  renewIntervalMs?: number;
  failClosedInProd?: boolean;
  failClosedOnError?: boolean;
  allowWhenRedisUnavailable?: boolean;
  eventPrefix?: string;
}

export function resetInFlightFencedLocksForTest(): void {
  inFlightLocalLocks.clear();
}

/**
 * Executes `fn` under a distributed Redis lock with:
 * - In-process overlap guard (`inFlightLocalLocks`)
 * - Unique owner token (`SET lockKey owner PX ttlMs NX`)
 * - Periodic Lua compare-and-expire TTL renewal with fencing (`isLockLost`)
 *   covering owner mismatch, hung renewals, overdue ticks, Redis loss, and
 *   repeated transient renewal failures approaching TTL expiration
 * - Owner-token Lua compare-and-delete release (skipped if lock was already lost)
 */
export async function runWithFencedDistributedLock<T>(
  lockKey: string,
  fn: (ctx: FencedLockContext) => Promise<T>,
  options: FencedLockOptions = {}
): Promise<FencedLockResult<T>> {
  if (inFlightLocalLocks.has(lockKey)) {
    return { acquired: false, reason: "in_flight_local" };
  }

  const ttlMs = Math.max(3_000, Math.floor(options.ttlMs ?? 30_000));
  const renewIntervalMs = Math.max(
    1_000,
    Math.min(Math.floor(options.renewIntervalMs ?? 10_000), Math.floor(ttlMs / 3))
  );
  const failClosedInProd = options.failClosedInProd !== false;
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  const eventPrefix = options.eventPrefix || "fenced_lock";
  const lockOwner = generateOwnerToken();

  const redisReady = isRedisLockClientReady() && Boolean(redisConnection);
  let acquired = false;
  let lockUsedRedis = false;

  if (redisReady && typeof (redisConnection as any).set === "function") {
    try {
      const res = await (redisConnection as any).set(lockKey, lockOwner, "PX", ttlMs, "NX");
      if (!res) {
        return { acquired: false, reason: "lock_held" };
      }
      acquired = true;
      lockUsedRedis = true;
    } catch (err) {
      if (options.failClosedOnError || (isProdRuntime && failClosedInProd && !options.allowWhenRedisUnavailable)) {
        return { acquired: false, reason: "acquire_error", error: err };
      }
      if (!isProdRuntime || options.allowWhenRedisUnavailable) {
        acquired = true;
      } else {
        return { acquired: false, reason: "acquire_error", error: err };
      }
    }
  } else if (options.allowWhenRedisUnavailable || !isProdRuntime || !failClosedInProd) {
    acquired = true;
  } else {
    return { acquired: false, reason: "redis_unavailable" };
  }

  if (!acquired) {
    return { acquired: false, reason: "lock_held" };
  }

  inFlightLocalLocks.add(lockKey);

  let lockLost = false;
  let finished = false;
  let renewInFlight = false;
  let lastRenewedOkAt = Date.now();
  let renewTimer: NodeJS.Timeout | null = null;

  const markLost = (reason: string) => {
    if (lockLost) return;
    lockLost = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: `${eventPrefix}_lost`,
        reason,
        lockKey,
        timestamp: new Date().toISOString(),
      })
    );
  };

  if (lockUsedRedis && typeof (redisConnection as any).eval === "function") {
    renewTimer = setInterval(() => {
      if (lockLost || finished) return;
      const elapsedSinceRenewMs = Date.now() - lastRenewedOkAt;
      if (
        (renewInFlight && elapsedSinceRenewMs >= ttlMs - renewIntervalMs) ||
        elapsedSinceRenewMs >= ttlMs - renewIntervalMs / 2
      ) {
        markLost(
          renewInFlight ? "renewal_hung_past_ttl_margin" : "renewal_overdue_past_ttl_margin"
        );
        return;
      }
      if (renewInFlight) return;
      if (!isRedisLockClientReady() || !redisConnection) {
        markLost("redis_unavailable_during_renewal");
        return;
      }

      renewInFlight = true;
      Promise.resolve(
        (redisConnection as any).eval(
          RENEW_FENCED_LOCK_LUA,
          1,
          lockKey,
          lockOwner,
          String(ttlMs)
        )
      )
        .then((res) => {
          if (finished) return;
          if (Number(res) === 1) {
            lastRenewedOkAt = Date.now();
            return;
          }
          if (res !== undefined && res !== null && Number(res) === 0) {
            markLost("owner_token_mismatch_or_expired");
          }
        })
        .catch((renewErr) => {
          if (finished) return;
          console.warn(
            JSON.stringify({
              level: "warn",
              event: `${eventPrefix}_renew_error`,
              lockKey,
              error: renewErr instanceof Error ? renewErr.message : String(renewErr),
              timestamp: new Date().toISOString(),
            })
          );
          if (Date.now() - lastRenewedOkAt >= ttlMs - renewIntervalMs) {
            markLost("renewal_failures_exceeded_ttl_margin");
          }
        })
        .finally(() => {
          renewInFlight = false;
        });
    }, renewIntervalMs);

    if (typeof renewTimer.unref === "function") {
      renewTimer.unref();
    }
  }

  try {
    const value = await fn({
      lockKey,
      lockOwner,
      isLockLost: () => lockLost,
    });
    return { acquired: true, value, lockLost };
  } finally {
    finished = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    inFlightLocalLocks.delete(lockKey);
    if (lockUsedRedis && !lockLost && isRedisLockClientReady() && redisConnection) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_FENCED_LOCK_LUA, 1, lockKey, lockOwner)
          .catch(() => {});
      } else if (
        typeof (redisConnection as any).get === "function" &&
        typeof (redisConnection as any).del === "function"
      ) {
        const cur = await (redisConnection as any).get(lockKey).catch(() => null);
        if (cur === lockOwner) {
          await (redisConnection as any).del(lockKey).catch(() => {});
        }
      }
    }
  }
}
