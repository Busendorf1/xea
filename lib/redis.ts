import { AsyncLocalStorage } from "node:async_hooks";
import Redis, { type ClusterOptions, type RedisOptions } from "ioredis";
import {
  groupRedisKeysByClusterShard,
  isClusterSlotPipelineError,
} from "./redis/clusterKeys";

export interface ParsedRedisClusterConfig {
  nodes: Array<{ host: string; port: number }>;
  username?: string;
  password?: string;
  useTls: boolean;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseClusterEntry(entry: string): {
  node: { host: string; port: number };
  username?: string;
  password?: string;
  useTls: boolean;
} | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;

  if (trimmed.includes("://")) {
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "redis:" && u.protocol !== "rediss:") return null;
      const host = u.hostname.replace(/^\[|\]$/g, "");
      if (!host) return null;
      const rawPort = u.port ? Number(u.port) : 6379;
      if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) return null;
      return {
        node: { host, port: rawPort },
        username: u.username ? safeDecodeURIComponent(u.username) : undefined,
        password: u.password ? safeDecodeURIComponent(u.password) : undefined,
        useTls: u.protocol === "rediss:",
      };
    } catch {
      return null;
    }
  }

  // Support bracketed IPv6 ([::1]:6379 or [::1]) and standard host[:port]
  let host = "";
  let portStr = "";
  const ipv6Match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (ipv6Match) {
    host = ipv6Match[1].trim();
    portStr = ipv6Match[2] || "";
  } else {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      host = trimmed.slice(0, lastColon).trim();
      portStr = trimmed.slice(lastColon + 1).trim();
      if (!/^\d+$/.test(portStr)) return null;
    } else if (firstColon === -1) {
      host = trimmed;
    } else {
      return null;
    }
  }

  if (!host) return null;
  const port = portStr ? Number(portStr) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { node: { host, port }, useTls: false };
}

/**
 * Parses opt-in Redis Cluster configuration from environment variables.
 * Returns `{ nodes: [], useTls: false }` when cluster mode is not enabled so
 * standalone Redis and Upstash URLs keep their exact default behavior.
 *
 * Supported opt-in env vars:
 * - `REDIS_CLUSTER_URLS`: comma-separated `redis://`, `rediss://`, or `host[:port]` seed nodes
 * - `REDIS_CLUSTER_MODE`: `"true"` / `"1"` to enable cluster mode from `REDIS_URL` or `REDIS_HOST`
 *   (setting `"false"` / `"0"` explicitly forces standalone mode even if `REDIS_CLUSTER_URLS` is set)
 */
export function parseRedisClusterNodes(
  env: Record<string, string | undefined> = process.env,
  fallbackUrl?: string
): ParsedRedisClusterConfig {
  const rawMode = String(env.REDIS_CLUSTER_MODE || "").trim().toLowerCase();
  if (rawMode === "false" || rawMode === "0") {
    return { nodes: [], useTls: false };
  }

  const modeEnabled = rawMode === "true" || rawMode === "1";
  const rawUrls = String(env.REDIS_CLUSTER_URLS || "").trim();

  if (!rawUrls && !modeEnabled) {
    return { nodes: [], useTls: false };
  }

  const candidates: string[] = rawUrls
    ? rawUrls.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  if (candidates.length === 0 && modeEnabled) {
    const singleUrl = String(env.REDIS_URL || fallbackUrl || "").trim();
    if (singleUrl) {
      candidates.push(singleUrl);
    } else if (env.REDIS_HOST) {
      const envPort = parseInt(env.REDIS_PORT || "6379", 10);
      const validPort = Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 ? envPort : 6379;
      candidates.push(`${env.REDIS_HOST}:${validPort}`);
    }
  }

  const nodes: Array<{ host: string; port: number }> = [];
  const seenNodes = new Set<string>();
  let username: string | undefined;
  let password: string | undefined;
  let useTls = env.REDIS_TLS === "true" || env.REDIS_TLS === "1";

  for (const entry of candidates) {
    const parsed = parseClusterEntry(entry);
    if (!parsed) continue;
    const dedupeKey = `${parsed.node.host}:${parsed.node.port}`;
    if (!seenNodes.has(dedupeKey)) {
      seenNodes.add(dedupeKey);
      nodes.push(parsed.node);
    }
    if (!username && parsed.username) username = parsed.username;
    if (!password && parsed.password) password = parsed.password;
    if (parsed.useTls) useTls = true;
  }

  if (nodes.length === 0) {
    return { nodes: [], useTls: false };
  }

  if (!password && env.REDIS_PASSWORD) {
    password = env.REDIS_PASSWORD;
  }

  return { nodes, username, password, useTls };
}

const redisHost = process.env.REDIS_HOST;
const redisPort = parseInt(process.env.REDIS_PORT || "6379", 10);
const redisPassword = process.env.REDIS_PASSWORD;
const redisTls = process.env.REDIS_TLS === "true" || process.env.REDIS_TLS === "1";

const isNextBuildPhase = (): boolean => process.env.NEXT_PHASE === "phase-production-build";

const redisUrl = process.env.REDIS_URL || (redisHost && redisPassword
  ? `${redisTls ? "rediss" : "redis"}://:${encodeURIComponent(redisPassword)}@${redisHost}:${redisPort}`
  : (redisHost
    ? `${redisTls ? "rediss" : "redis"}://${redisHost}:${redisPort}`
    : (process.env.NODE_ENV === "production" ? "" : "redis://127.0.0.1:6379")));

const clusterConfig = parseRedisClusterNodes(process.env, redisUrl);
const isClusterMode = clusterConfig.nodes.length > 0;
const hasExplicitRedisConfig = Boolean(process.env.REDIS_URL || redisHost || isClusterMode);

export const isRedisClusterConfigured = (): boolean => isClusterMode;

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
  lazyConnect: !process.env.RENDER || isNextBuildPhase(), // Eager on persistent Render workers, lazy on serverless/build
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
  let client: Redis;

  if (isClusterMode) {
    const ClusterCtor = (Redis as unknown as {
      Cluster?: new (nodes: Array<{ host: string; port: number }>, options?: ClusterOptions) => unknown;
    }).Cluster;
    if (typeof ClusterCtor !== "function") {
      throw new Error("Redis Cluster mode is enabled, but ioredis Cluster constructor is unavailable.");
    }

    const {
      retryStrategy: _omitRetry,
      enableOfflineQueue: _omitOfflineQueue,
      tls: _omitStandaloneTls,
      ...sharedClusterRedisOptions
    } = redisOptions;

    const clusterRedisOptions: NonNullable<ClusterOptions["redisOptions"]> = {
      ...sharedClusterRedisOptions,
    };
    if (clusterConfig.username && !clusterRedisOptions.username) {
      clusterRedisOptions.username = clusterConfig.username;
    }
    if (clusterConfig.password && !clusterRedisOptions.password) {
      clusterRedisOptions.password = clusterConfig.password;
    }
    if (clusterConfig.useTls) {
      clusterRedisOptions.tls = {
        rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED === "false" ? false : true,
      };
    }

    const clusterOptions: ClusterOptions = {
      redisOptions: clusterRedisOptions,
      lazyConnect: redisOptions.lazyConnect,
      enableOfflineQueue: false,
      enableReadyCheck: true,
      scaleReads: "master",
      slotsRefreshTimeout: 2500,
      clusterRetryStrategy(times: number) {
        return Math.min(times * 250, 3000);
      },
    };

    client = new ClusterCtor(clusterConfig.nodes, clusterOptions) as Redis;
  } else {
    client = new Redis(redisUrl, redisOptions);
  }

  let lastWarnTime = 0;
  const handleRedisError = (err: unknown) => {
    const errObj = err as { code?: string; message?: string } | null | undefined;
    const errMsg = String(errObj?.message || err || "");
    if (isQuotaError(errMsg)) {
      markQuotaExceeded(errMsg);
      return;
    }
    // Only log actionable network errors, not transient expected closed states or DNS lookups during reconnect
    const isTransient =
      errObj?.code === "ECONNREFUSED" ||
      errObj?.code === "ENOTFOUND" ||
      errObj?.code === "EAI_AGAIN" ||
      errObj?.code === "ETIMEDOUT" ||
      errObj?.message === "Connection is closed." ||
      errObj?.message?.includes("ETIMEDOUT") ||
      errObj?.message?.includes("ENOTFOUND");

    if (!isTransient) {
      console.warn("⚠️ Redis Connection Alert:", errObj?.message || err);
    } else {
      // Throttle transient warnings to once every 30 seconds
      const now = Date.now();
      if (now - lastWarnTime > 30000) {
        lastWarnTime = now;
        console.warn("⚠️ Redis offline / unreachable (transient):", errObj?.message || errObj?.code);
      }
    }
  };

  client.on("error", handleRedisError);
  if (isClusterMode) {
    client.on("node error", (err: unknown) => handleRedisError(err));
  }

  client.on("ready", () => {
    console.log(
      isClusterMode
        ? `⚡ Redis Cluster connected & ready (${clusterConfig.nodes.length} seed node${clusterConfig.nodes.length === 1 ? "" : "s"})`
        : "⚡ Upstash Redis connected & ready"
    );
    enforceRedisMemoryPolicy(client).catch(() => {});
  });

  // Warm the TCP/TLS handshake immediately on serverless cold starts whenever Redis is
  // explicitly configured, while keeping enableOfflineQueue: false and zero connect attempts
  // in environments/unit tests where REDIS_URL & REDIS_HOST are absent.
  if (
    hasExplicitRedisConfig &&
    !isNextBuildPhase() &&
    redisOptions.lazyConnect &&
    Date.now() >= quotaExceededUntil
  ) {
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
async function enforceSingleNodeMemoryPolicy(client: Pick<Redis, "config">): Promise<void> {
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

export async function enforceRedisMemoryPolicy(client: Redis): Promise<void> {
  if (typeof (client as unknown as { nodes?: unknown }).nodes === "function") {
    try {
      const masters = (client as unknown as { nodes: (role: string) => Redis[] }).nodes("master");
      if (Array.isArray(masters) && masters.length > 0) {
        await Promise.allSettled(
          masters
            .filter((node) => node && typeof node.config === "function")
            .map((node) => enforceSingleNodeMemoryPolicy(node))
        );
      }
    } catch {
      // Avoid falling back to Cluster#config() on a random/unready node
    }
    return;
  }
  await enforceSingleNodeMemoryPolicy(client);
}

const rawClient: Redis = globalForRedis.redisRaw ?? createRawRedisClient();

if (process.env.NODE_ENV !== "production") {
  globalForRedis.redisRaw = rawClient;
}

const strictRedisErrorsAls = new AsyncLocalStorage<boolean>();

/**
 * Runs an async Redis operation in strict error mode so transient connection,
 * timeout, or quota failures throw instead of returning `offlineFallback()` values
 * (e.g. `0` for `exists` or `null` for `set ... NX` while `status === "ready"`).
 * Default behavior outside this scope is unchanged.
 */
export function runWithRedisErrorsThrown<T>(fn: () => Promise<T>): Promise<T> {
  return strictRedisErrorsAls.run(true, fn);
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

        // Preserve synchronous Cluster#nodes(role) return value instead of wrapping in a Promise
        if (method === "nodes") {
          return (...args: any[]) => {
            try {
              const nodes = orig.apply(target, args);
              return Array.isArray(nodes) ? nodes : [];
            } catch {
              return [];
            }
          };
        }

        // Handle multi and pipeline chaining safely
        if (method === "multi" || method === "pipeline") {
          return (...args: any[]) => {
            const batch = orig.apply(target, args);
            if (batch && typeof batch.exec === "function") {
              const origExec = batch.exec;
              batch.exec = async (...execArgs: any[]) => {
                const strictErrors = strictRedisErrorsAls.getStore() === true;
                if (target.status !== "ready" || Date.now() < quotaExceededUntil) {
                  if (strictErrors) {
                    throw new Error("Redis unavailable");
                  }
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
                          if (strictErrors) {
                            throw item[0] instanceof Error ? item[0] : new Error(itemErrMsg);
                          }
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
                    if (strictErrors) throw err;
                    return [];
                  }
                  if (
                    msg.includes("Connection is closed") ||
                    msg.includes("closed") ||
                    msg.includes("Command timed out") ||
                    msg.includes("enableOfflineQueue")
                  ) {
                  if (
                    !isNextBuildPhase() &&
                    (target.status === "wait" || target.status === "close" || target.status === "end")
                  ) {
                    if (Date.now() >= quotaExceededUntil) {
                      try { target.connect().catch(() => {}); } catch {}
                    }
                  }
                    if (strictErrors) throw err;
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
          const isReady =
            !isNextBuildPhase() && status === "ready" && Date.now() >= quotaExceededUntil;

          // If client was uninitialized/closed/ended, automatically initiate reconnection
          if (!isNextBuildPhase() && (status === "wait" || status === "close" || status === "end")) {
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

          const strictErrors = strictRedisErrorsAls.getStore() === true;

          // If Redis is not ready or in quota cooldown, fail fast and return safe fallbacks instead of throwing
          if (!isReady) {
            if (strictErrors) {
              throw new Error("Redis unavailable");
            }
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
              if (strictErrors) throw err;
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
              if (strictErrors) throw err;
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
  return (
    !isNextBuildPhase() &&
    !!rawClient &&
    rawClient.status === "ready" &&
    Date.now() >= quotaExceededUntil
  );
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
  if (isNextBuildPhase() || !rawClient || Date.now() < quotaExceededUntil) return false;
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

async function scanSingleNode(
  node: Pick<Redis, "scan">,
  pattern: string,
  maxKeys: number,
  seen: Set<string>,
  collected: string[]
): Promise<void> {
  let cursor = "0";
  let iterations = 0;
  const maxIterations = 50;

  try {
    do {
      const res = await node.scan(cursor, "MATCH", pattern, "COUNT", 250);
      if (!res || !Array.isArray(res)) break;
      cursor = String(res[0] || "0");
      const batch = Array.isArray(res[1]) ? res[1] : [];
      for (const k of batch) {
        if (typeof k !== "string" || seen.has(k)) continue;
        seen.add(k);
        collected.push(k);
        if (collected.length >= maxKeys) return;
      }
      iterations++;
    } while (cursor !== "0" && iterations < maxIterations);
  } catch {}
}

/**
 * Non-blocking cursor-based SCAN replacement for Redis `KEYS`.
 * Prevents O(N) global event-loop stalls at 100M+ scale.
 * When connected to a Redis Cluster, scans every master node sequentially and deduplicates keys.
 */
export async function scanKeys(pattern: string, maxKeys = 2000): Promise<string[]> {
  if (!isRedisReady() || maxKeys <= 0) return [];
  const collected: string[] = [];
  const seen = new Set<string>();

  let masterNodes: Redis[] = [];
  if (typeof (rawClient as unknown as { nodes?: unknown }).nodes === "function") {
    try {
      const nodes = (rawClient as unknown as { nodes: (role: string) => Redis[] }).nodes("master");
      if (Array.isArray(nodes)) {
        masterNodes = nodes;
      }
    } catch {
      masterNodes = [];
    }
  }

  if (masterNodes.length > 0) {
    for (const node of masterNodes) {
      if (collected.length >= maxKeys) break;
      if (!node || typeof node.scan !== "function") continue;
      await scanSingleNode(node, pattern, maxKeys, seen, collected);
    }
    return collected;
  }

  await scanSingleNode(rawClient, pattern, maxKeys, seen, collected);
  return collected;
}

/**
 * Non-blocking pattern invalidation using cursor-based SCAN + cluster-safe per-shard pipelined
 * single-key DEL in chunks (falls back to single-key DEL if a pipeline rejects mid-reshard).
 */
export async function scanDeletePattern(pattern: string): Promise<number> {
  if (!isRedisReady()) return 0;
  const keys = Array.from(new Set((await scanKeys(pattern, 2000)).filter(Boolean)));
  if (keys.length === 0) return 0;

  let deleted = 0;
  const chunkSize = 200;
  const shardGroups = groupRedisKeysByClusterShard(redisConnection, keys);

  for (const groupKeys of shardGroups) {
    for (let i = 0; i < groupKeys.length; i += chunkSize) {
      const slice = groupKeys.slice(i, i + chunkSize);
      try {
        if (typeof (redisConnection as any).pipeline === "function") {
          let pipe: any = null;
          try {
            pipe = (redisConnection as any).pipeline();
          } catch {
            pipe = null;
          }
          if (pipe && typeof pipe.del === "function" && typeof pipe.exec === "function") {
            let queued = true;
            try {
              for (const key of slice) {
                pipe.del(key);
              }
            } catch {
              queued = false;
            }
            if (queued) {
              let execRes: unknown;
              let shouldFallbackToSingleDel = false;
              try {
                execRes = await pipe.exec();
              } catch (err) {
                shouldFallbackToSingleDel = isClusterSlotPipelineError(err);
              }
              if (!shouldFallbackToSingleDel) {
                if (Array.isArray(execRes)) {
                  for (const entry of execRes) {
                    if (Array.isArray(entry)) {
                      const [err, val] = entry;
                      if (!err && Number.isFinite(Number(val))) deleted += Number(val);
                    } else if (Number.isFinite(Number(entry))) {
                      deleted += Number(entry);
                    }
                  }
                }
                continue;
              }
            }
          }
        }
        const settled = await Promise.allSettled(
          slice.map((k) => Promise.resolve().then(() => redisConnection.del(k)))
        );
        for (const res of settled) {
          if (res.status === "fulfilled" && Number.isFinite(Number(res.value))) {
            deleted += Number(res.value);
          }
        }
      } catch {}
    }
  }
  return deleted;
}

export default redisConnection;


