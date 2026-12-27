import Redis, { RedisOptions } from "ioredis";

const redisHost = process.env.REDIS_HOST;
const redisPort = parseInt(process.env.REDIS_PORT || "6379", 10);
const redisPassword = process.env.REDIS_PASSWORD;
const redisTls = process.env.REDIS_TLS === "true" || process.env.REDIS_TLS === "1";

const hasExplicitRedisConfig = Boolean(process.env.REDIS_URL || redisHost);

const redisUrl = process.env.REDIS_URL || (redisHost && redisPassword
  ? `${redisTls ? "rediss" : "redis"}://:${encodeURIComponent(redisPassword)}@${redisHost}:${redisPort}`
  : (redisHost
    ? `${redisTls ? "rediss" : "redis"}://${redisHost}:${redisPort}`
    : (process.env.NODE_ENV === "production" ? "" : "redis://127.0.0.1:6379")));

const globalForRedis = global as unknown as {
  redisRaw: Redis | undefined;
  redisSafe: Redis | undefined;
  redisQuotaExceededUntil: number | undefined;
};

let quotaExceededUntil = globalForRedis.redisQuotaExceededUntil || 0;
let lastQuotaWarnTime = 0;

function markQuotaExceeded(errMessage: string) {
  const now = Date.now();
  quotaExceededUntil = now + 5 * 60 * 1000; // 5-minute circuit breaker cooldown
  globalForRedis.redisQuotaExceededUntil = quotaExceededUntil;
  if (now - lastQuotaWarnTime > 60000) {
    lastQuotaWarnTime = now;
    console.warn(`⚠️ Upstash Redis quota limit reached (${errMessage}). Circuit-breaker active for 5m; falling back to direct DB/memory.`);
  }
}

function isQuotaError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("max requests limit exceeded") ||
    lower.includes("max daily request limit exceeded") ||
    lower.includes("quota exceeded") ||
    lower.includes("oom command not allowed")
  );
}

const useTls = redisTls || (!!redisUrl && redisUrl.startsWith("rediss://"));

const redisOptions: RedisOptions = {
  maxRetriesPerRequest: 2,
  connectTimeout: 4000, // Fail fast on network/DNS timeout instead of freezing requests for 10s
  commandTimeout: 2500,
  keepAlive: 15000,      // Keep TCP socket alive over NAT firewalls and idle connections
  autoResubscribe: true,
  enableOfflineQueue: false, // Handled via safe proxy below so offline calls fail fast without queuing
  lazyConnect: !process.env.RENDER, // Eager on persistent Render workers, lazy on serverless functions
  retryStrategy(times: number) {
    // Continual exponential backoff with max 3s delay - NEVER stop reconnecting
    return Math.min(times * 250, 3000);
  },
  reconnectOnError(err: Error) {
    const targetError = "READONLY";
    if (err.message.includes(targetError)) {
      return true;
    }
    return false;
  },
};

if (useTls) {
  redisOptions.tls = {
    rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED === "false" ? false : true,
  };
}

function createRawRedisClient(): Redis {
  const client = new Redis(redisUrl, redisOptions);

  let lastWarnTime = 0;
  client.on("error", (err: any) => {
    const errMsg = String(err?.message || err || "");
    if (isQuotaError(errMsg)) {
      markQuotaExceeded(errMsg);
      return;
    }
    // Only log actionable network errors, not transient expected closed states or DNS lookups during reconnect
    const isTransient =
      err?.code === "ECONNREFUSED" ||
      err?.code === "ENOTFOUND" ||
      err?.code === "EAI_AGAIN" ||
      err?.code === "ETIMEDOUT" ||
      err?.message === "Connection is closed." ||
      err?.message?.includes("ETIMEDOUT") ||
      err?.message?.includes("ENOTFOUND");

    if (!isTransient) {
      console.warn("⚠️ Redis Connection Alert:", err.message || err);
    } else {
      // Throttle transient warnings to once every 30 seconds
      const now = Date.now();
      if (now - lastWarnTime > 30000) {
        lastWarnTime = now;
        console.warn("⚠️ Redis offline / unreachable (transient):", err?.message || err?.code);
      }
    }
  });

  client.on("ready", () => {
    console.log("⚡ Upstash Redis connected & ready");
    enforceRedisMemoryPolicy(client).catch(() => {});
  });

  // Warm the TCP/TLS handshake immediately on serverless cold starts whenever Redis is
  // explicitly configured, while keeping enableOfflineQueue: false and zero connect attempts
  // in environments/unit tests where REDIS_URL & REDIS_HOST are absent.
  if (hasExplicitRedisConfig && redisOptions.lazyConnect && Date.now() >= quotaExceededUntil) {
    try {
      const connectPromise = client.connect();
      if (connectPromise && typeof connectPromise.catch === "function") {
        connectPromise.catch(() => {});
      }
    } catch {}
  }

  return client;
}

/**
 * Verifies and configures Redis memory policy on boot/reconnect.
 * Enforces 'volatile-lru' or 'noeviction' (never 'allkeys-lru') so persistent
 * financial audit keys and idempotency locks are NEVER evicted under memory pressure.
 */
export async function enforceRedisMemoryPolicy(client: Redis): Promise<void> {
  try {
    const rawPolicy = await client.config("GET", "maxmemory-policy");
    let currentPolicy = "";
    if (Array.isArray(rawPolicy) && rawPolicy.length >= 2) {
      currentPolicy = String(rawPolicy[1]).toLowerCase();
    } else if (rawPolicy && typeof rawPolicy === "object") {
      currentPolicy = String((rawPolicy as any)["maxmemory-policy"] || "").toLowerCase();
    }

    if (
      currentPolicy === "allkeys-lru" ||
      currentPolicy === "allkeys-random" ||
      currentPolicy === "allkeys-lfu"
    ) {
      console.warn(
        `⚠️ Redis maxmemory-policy is currently '${currentPolicy}'. In fintech applications, allkeys-* policies risk evicting financial locks! Attempting to harden to 'volatile-lru'...`
      );
      try {
        await client.config("SET", "maxmemory-policy", "volatile-lru");
        console.log("🛡️ Successfully hardened Redis maxmemory-policy to 'volatile-lru'. Persistent financial audit and idempotency keys are now exempt from eviction.");
        return;
      } catch (cfgSetErr: any) {
        console.error(
          `🚨 CRITICAL REDIS ARCHITECTURE ALERT: Redis server is using '${currentPolicy}', which evicts ALL keys! ` +
          `CONFIG SET was restricted by provider: ${cfgSetErr?.message || cfgSetErr}. ` +
          `Please configure maxmemory-policy to 'volatile-lru' or 'noeviction' in your Redis dashboard immediately!`
        );
      }
    } else if (currentPolicy === "volatile-lru" || currentPolicy === "noeviction") {
      console.log(`✅ Redis maxmemory-policy verified as '${currentPolicy}'. Persistent financial and audit keys are exempt from eviction.`);
    }
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (
      msg.includes("unknown command") ||
      msg.includes("ERR unknown") ||
      msg.includes("NOPERM") ||
      msg.includes("disabled") ||
      msg.includes("Stream isn't writeable") ||
      msg.includes("enableOfflineQueue")
    ) {
      // Managed Redis providers (like Upstash) restrict CONFIG command by default
      return;
    }
    console.warn("ℹ️ Redis memory policy inspection note:", err?.message || err);
  }
}

const rawClient: Redis = globalForRedis.redisRaw ?? createRawRedisClient();

if (process.env.NODE_ENV !== "production") {
  globalForRedis.redisRaw = rawClient;
}

/**
 * Creates a fail-safe Proxy around ioredis that guarantees callers NEVER crash
 * with "Error: Connection is closed."
 * - If Redis is ready: executes the command immediately.
 * - If Redis is connecting or disconnected: safe reads return null, safe writes return null/0,
 *   and it triggers background reconnection without blocking or throwing.
 */
function createSafeRedisProxy(client: Redis): Redis {
  return new Proxy(client, {
    get(target: any, prop: string | symbol, receiver: any) {
      const orig = Reflect.get(target, prop, receiver);

      if (typeof orig === "function") {
        const method = String(prop).toLowerCase();

        // Handle multi and pipeline chaining safely
        if (method === "multi" || method === "pipeline") {
          return (...args: any[]) => {
            const batch = orig.apply(target, args);
            if (batch && typeof batch.exec === "function") {
              const origExec = batch.exec;
              batch.exec = async (...execArgs: any[]) => {
                if (target.status !== "ready" || Date.now() < quotaExceededUntil) {
                  return [];
                }
                try {
                  const res = await origExec.apply(batch, execArgs);
                  if (Array.isArray(res)) {
                    for (const item of res) {
                      if (Array.isArray(item) && item[0]) {
                        const itemErrMsg = String(item[0]?.message || item[0] || "");
                        if (isQuotaError(itemErrMsg)) {
                          markQuotaExceeded(itemErrMsg);
                          return [];
                        }
                      }
                    }
                  }
                  return res;
                } catch (err: any) {
                  const msg = String(err?.message || "");
                  if (isQuotaError(msg)) {
                    markQuotaExceeded(msg);
                    return [];
                  }
                  if (
                    msg.includes("Connection is closed") ||
                    msg.includes("closed") ||
                    msg.includes("Command timed out") ||
                    msg.includes("enableOfflineQueue")
                  ) {
                  if (target.status === "wait" || target.status === "close" || target.status === "end") {
                    if (Date.now() >= quotaExceededUntil) {
                      try { target.connect().catch(() => {}); } catch {}
                    }
                  }
                    return [];
                  }
                  throw err;
                }
              };
            }
            return batch;
          };
        }

        // Intercept async redis commands
        return async (...args: any[]) => {
          const status = target.status;
          const isReady = status === "ready" && Date.now() >= quotaExceededUntil;

          // If client was uninitialized/closed/ended, automatically initiate reconnection
          if (status === "wait" || status === "close" || status === "end") {
            if (Date.now() >= quotaExceededUntil) {
              try {
                target.connect().catch(() => {});
              } catch {}
            }
          }

          // Helper for safe offline/error return values — CRITICAL: SET NX locks and the emergency
          // circuit breaker key MUST fail closed (null), never fake "OK"!
          const isCriticalSet =
            method === "set" &&
            (args.some((a) => typeof a === "string" && a.toUpperCase() === "NX") ||
              args[0] === "system:transfers_paused");

          const offlineFallback = () => {
            if (method === "hgetall") return {};
            if (method === "mget") {
              const keys = Array.isArray(args[0]) ? args[0] : args;
              return keys.map(() => null);
            }
            if (method === "get" || method === "hget" || method === "lrange" || method === "smembers") {
              return null;
            }
            if (
              method === "exists" ||
              method === "del" ||
              method === "hdel" ||
              method === "publish" ||
              method === "srem" ||
              method === "scard" ||
              method === "hlen" ||
              method === "sismember" ||
              method === "incr" ||
              method === "incrby" ||
              method === "hincrby" ||
              method === "decr" ||
              method === "decrby"
            ) {
              return 0;
            }
            if (method === "set") {
              // Fail closed for NX distributed locks, idempotency gates, and circuit breaker flags
              // so Redis outages/timeouts never grant duplicate locks or fake unpause success.
              return isCriticalSet ? null : "OK";
            }
            if (method === "hset" || method === "setex" || method === "expire") {
              return null;
            }
            return null;
          };

          // If Redis is not ready or in quota cooldown, fail fast and return safe fallbacks instead of throwing
          if (!isReady) {
            return offlineFallback();
          }

          // Never allow blocking O(N) KEYS command in production; transparently route to cursor-based SCAN
          if (method === "keys") {
            const pattern = String(args[0] || "*");
            return scanKeys(pattern);
          }

          // Redis is ready: execute command with protection against mid-flight disconnects & quota exhaustion
          try {
            return await orig.apply(target, args);
          } catch (err: any) {
            const errMsg = String(err?.message || "");
            if (isQuotaError(errMsg)) {
              markQuotaExceeded(errMsg);
              return offlineFallback();
            }
            const isConnectionError =
              errMsg.includes("Connection is closed") ||
              errMsg.includes("closed") ||
              errMsg.includes("Command timed out") ||
              errMsg.includes("enableOfflineQueue") ||
              errMsg.includes("Stream isn't writeable") ||
              errMsg.includes("not writeable") ||
              err?.code === "ECONNREFUSED" ||
              err?.code === "ECONNRESET" ||
              err?.code === "ETIMEDOUT";

            if (isConnectionError) {
              if (target.status === "close" || target.status === "end") {
                try {
                  target.connect().catch(() => {});
                } catch {}
              }
              return offlineFallback();
            }
            throw err;
          }
        };
      }

      return orig;
    },
  });
}

// Always wrap rawClient with the fail-safe proxy
export const redisConnection: Redis = createSafeRedisProxy(rawClient);

export const isRedisReady = (): boolean => {
  return !!rawClient && rawClient.status === "ready" && Date.now() >= quotaExceededUntil;
};

export const isRedisQuotaExceeded = (): boolean => {
  return Date.now() < quotaExceededUntil;
};

export const isRedisDegradedOrCooldown = (): boolean => {
  return Date.now() < quotaExceededUntil || !rawClient || rawClient.status !== "ready";
};

/**
 * Lightweight cold-start helper for serverless routes/crons:
 * - Returns `true` immediately when Redis is already ready.
 * - Returns `false` immediately when Redis is unconfigured or in quota cooldown (zero test/offline delay).
 * - Otherwise triggers a non-blocking `connect()` if idle and awaits up to `timeoutMs` for the
 *   handshake to reach `"ready"`, preserving `enableOfflineQueue: false` safety.
 */
export async function ensureRedisConnected(timeoutMs = 300): Promise<boolean> {
  if (!rawClient || Date.now() < quotaExceededUntil) return false;
  if (rawClient.status === "ready") return true;
  if (!hasExplicitRedisConfig && !process.env.RENDER) return false;

  const safeTimeoutMs = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 300, 5000));

  if (rawClient.status === "wait" || rawClient.status === "close" || rawClient.status === "end") {
    try {
      const connectPromise = rawClient.connect();
      if (connectPromise && typeof connectPromise.catch === "function") {
        connectPromise.catch(() => {});
      }
    } catch {
      return false;
    }
  }

  if (isRedisReady()) return true;
  if (safeTimeoutMs === 0) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof rawClient.off === "function") {
        rawClient.off("ready", onReady);
        rawClient.off("error", onFail);
        rawClient.off("close", onFail);
        rawClient.off("end", onFail);
      } else if (typeof rawClient.removeListener === "function") {
        rawClient.removeListener("ready", onReady);
        rawClient.removeListener("error", onFail);
        rawClient.removeListener("close", onFail);
        rawClient.removeListener("end", onFail);
      }
    };

    const settle = (connected: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(connected);
    };

    const onReady = () => settle(isRedisReady());
    const onFail = () => settle(false);

    rawClient.once("ready", onReady);
    rawClient.once("error", onFail);
    rawClient.once("close", onFail);
    rawClient.once("end", onFail);

    if (isRedisReady()) {
      settle(true);
      return;
    }

    timer = setTimeout(() => {
      settle(isRedisReady());
    }, safeTimeoutMs);
    if (typeof (timer as NodeJS.Timeout).unref === "function") {
      (timer as NodeJS.Timeout).unref();
    }
  });
}

/**
 * Non-blocking cursor-based SCAN replacement for Redis `KEYS`.
 * Prevents O(N) global event-loop stalls at 100M+ scale.
 */
export async function scanKeys(pattern: string, maxKeys = 2000): Promise<string[]> {
  if (!isRedisReady()) return [];
  const collected: string[] = [];
  let cursor = "0";
  let iterations = 0;
  const maxIterations = 50;

  try {
    do {
      const res = await rawClient.scan(cursor, "MATCH", pattern, "COUNT", 250);
      if (!res || !Array.isArray(res)) break;
      cursor = String(res[0] || "0");
      const batch = Array.isArray(res[1]) ? res[1] : [];
      for (const k of batch) {
        collected.push(k);
        if (collected.length >= maxKeys) return collected;
      }
      iterations++;
    } while (cursor !== "0" && iterations < maxIterations);
  } catch {}

  return collected;
}

/**
 * Non-blocking pattern invalidation using cursor-based SCAN + UNLINK/DEL in chunks.
 */
export async function scanDeletePattern(pattern: string): Promise<number> {
  if (!isRedisReady()) return 0;
  const keys = await scanKeys(pattern, 2000);
  if (keys.length === 0) return 0;

  let deleted = 0;
  const chunkSize = 200;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const slice = keys.slice(i, i + chunkSize);
    try {
      const count = await redisConnection.del(...slice);
      deleted += Number(count || 0);
    } catch {}
  }
  return deleted;
}

export default redisConnection;


