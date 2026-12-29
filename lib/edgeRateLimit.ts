import { NextRequest, NextResponse } from "next/server";
import * as redisModule from "./redis";
import redisConnection from "./redis";
import { getTrustedClientIpFromHeaders } from "./security/clientIp";

export const ATOMIC_INCR_EXPIRE_LUA =
  "local c = redis.call('INCR', KEYS[1]); if c == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1])) end; local t = redis.call('TTL', KEYS[1]); return {c, t}";

function checkRedisAvailable(): boolean {
  try {
    if (typeof redisModule.isRedisReady === "function") {
      return redisModule.isRedisReady();
    }
  } catch {}
  return (redisConnection as any)?.status === "ready";
}

export interface RateLimitConfig {
  limit: number;                 // Maximum allowed requests in window
  windowSeconds: number;         // Sliding window in seconds
  identifierPrefix: string;
  identifier?: string;           // Optional explicit key (e.g. authenticated user email) instead of IP
  blockDurationSeconds?: number; // Optional penalty lockout duration (e.g. 6 hours = 21600s) on violation
}

const MAX_MEMORY_RATE_ENTRIES = 10_000;

/**
 * Extracts the canonical, validated client IP using the unified proxy header priority
 * shared with `middleware.ts` (`lib/security/clientIp.ts`):
 *   cf-connecting-ip -> x-real-ip -> x-vercel-forwarded-for (rightmost) -> x-forwarded-for (rightmost).
 */
export function getTrustedClientIp(request: NextRequest): string {
  return getTrustedClientIpFromHeaders(request.headers) || "127.0.0.1";
}

export function getClientIp(request: NextRequest): string {
  return getTrustedClientIp(request);
}

// ---------------------------------------------------------------------------
// IN-MEMORY FALLBACK STORE (Bounded LRU to prevent serverless OOM)
// ---------------------------------------------------------------------------
interface MemoryRateRecord {
  count: number;
  windowStart: number;
  blockedUntil?: number;
}

const memoryStore = new Map<string, MemoryRateRecord>();

function pruneMemoryStoreIfNeeded(now: number) {
  if (memoryStore.size < MAX_MEMORY_RATE_ENTRIES) return;
  for (const [k, v] of memoryStore.entries()) {
    if ((v.blockedUntil && v.blockedUntil < now) || now - v.windowStart > 3600000) {
      memoryStore.delete(k);
    }
    if (memoryStore.size < MAX_MEMORY_RATE_ENTRIES * 0.8) break;
  }
  while (memoryStore.size >= MAX_MEMORY_RATE_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (!oldestKey) break;
    memoryStore.delete(oldestKey);
  }
}

// Routine cleanup every 10 minutes to prevent memory leaks
if (typeof setInterval !== "undefined") {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of memoryStore.entries()) {
      if ((v.blockedUntil && v.blockedUntil < now) || now - v.windowStart > 86400000) {
        memoryStore.delete(k);
      }
    }
  }, 600000);
  if (typeof (timer as any).unref === "function") {
    (timer as any).unref();
  }
}

export const LOGIN_RATE_LIMIT_MAX = 5;
export const LOGIN_RATE_LIMIT_WINDOW_SECONDS = 3600;

export function clearInMemoryRateLimitPrefix(identifierPrefix: string): number {
  const prefix = `ratelimit:${identifierPrefix}:`;
  const blockPrefix = `ratelimit:block:${identifierPrefix}:`;
  let deleted = 0;
  for (const key of Array.from(memoryStore.keys())) {
    if (key.startsWith(prefix) || key.startsWith(blockPrefix)) {
      memoryStore.delete(key);
      deleted += 1;
    }
  }
  return deleted;
}

/**
 * Non-mutating check to see whether a rate-limit bucket has already reached or exceeded
 * its ceiling (without incrementing it). Useful to short-circuit expensive auth calls on
 * public endpoints when an IP is already flooding invalid credentials.
 */
export async function isRateLimitExceeded(
  request: NextRequest,
  config: Pick<RateLimitConfig, "limit" | "windowSeconds" | "identifierPrefix" | "identifier">
): Promise<boolean> {
  const clientIp = getClientIp(request);
  const normalizedId =
    typeof config.identifier === "string" ? config.identifier.toLowerCase().trim() : "";
  const subject = normalizedId || clientIp;
  const key = `ratelimit:${config.identifierPrefix}:${subject}`;

  if (!checkRedisAvailable()) {
    const now = Date.now();
    const record = memoryStore.get(key);
    if (!record) return false;
    if (record.blockedUntil && record.blockedUntil > now) return true;
    if (now - record.windowStart > config.windowSeconds * 1000) return false;
    return record.count >= config.limit;
  }

  try {
    const raw = await redisConnection.get(key);
    const count = Number(raw || 0);
    return Number.isFinite(count) && count >= config.limit;
  } catch {
    const now = Date.now();
    const record = memoryStore.get(key);
    if (!record) return false;
    if (record.blockedUntil && record.blockedUntil > now) return true;
    if (now - record.windowStart > config.windowSeconds * 1000) return false;
    return record.count >= config.limit;
  }
}

function checkInMemoryRateLimit(
  key: string,
  config: RateLimitConfig
): { allowed: boolean; remaining: number; reset: number; response?: NextResponse } {
  const now = Date.now();
  let record = memoryStore.get(key);

  if (record && record.blockedUntil && record.blockedUntil > now) {
    const reset = Math.ceil((record.blockedUntil - now) / 1000);
    const response = NextResponse.json(
      {
        error: "Too many requests. Temporary security lockout active.",
        message: `Your IP has been restricted for ${Math.ceil(reset / 3600)} hour(s) due to excessive requests. Please retry later.`,
        retryAfter: reset,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(reset),
          "X-RateLimit-Limit": String(config.limit),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(reset),
        },
      }
    );
    return { allowed: false, remaining: 0, reset, response };
  }

  if (!record || now - record.windowStart > config.windowSeconds * 1000) {
    pruneMemoryStoreIfNeeded(now);
    record = { count: 1, windowStart: now };
    memoryStore.set(key, record);
    return { allowed: true, remaining: config.limit - 1, reset: config.windowSeconds };
  }

  record.count += 1;
  const remaining = Math.max(0, config.limit - record.count);
  const reset = Math.ceil((record.windowStart + config.windowSeconds * 1000 - now) / 1000);

  if (record.count > config.limit) {
    let blockSeconds = reset;
    if (config.blockDurationSeconds && config.blockDurationSeconds > 0) {
      record.blockedUntil = now + config.blockDurationSeconds * 1000;
      blockSeconds = config.blockDurationSeconds;
    }

    const response = NextResponse.json(
      {
        error: "Too many requests. Rate limit exceeded.",
        message: config.blockDurationSeconds
          ? `Excessive requests detected. Rate limited for ${Math.round(blockSeconds / 3600)} hour(s). Please retry in ${blockSeconds}s.`
          : `Rate limit of ${config.limit} requests per minute reached. Please retry in ${reset}s.`,
        retryAfter: blockSeconds,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(blockSeconds),
          "X-RateLimit-Limit": String(config.limit),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(blockSeconds),
        },
      }
    );
    return { allowed: false, remaining: 0, reset: blockSeconds, response };
  }

  return { allowed: true, remaining, reset };
}

/**
 * High-performance edge/route rate limiter.
 * Drops malicious traffic bursts before database operations occur.
 * Features dual-layer protection: Redis RAM + In-Memory process fallback with penalty lockout.
 */
export async function checkRateLimit(
  request: NextRequest,
  config: RateLimitConfig = { limit: 60, windowSeconds: 60, identifierPrefix: "rl" }
): Promise<{ allowed: boolean; remaining: number; reset: number; response?: NextResponse }> {
  const result = await checkRateLimitInner(request, config);
  if (!result.allowed && result.response?.status !== 403) {
    // Fire-and-forget security telemetry (lazy import avoids a module cycle with securitySignals).
    // Skip when response is 403 (IP block already logged `blocked_ip_hit`).
    const isAuthOrPinLimiter =
      /^(?:login|auth|wallet_pin_action|wallet_pin_reset_rl|wallet_pin)/i.test(
        config.identifierPrefix || ""
      );
    import("./security/securitySignals")
      .then((mod) => {
        void mod.recordSecuritySignal("rate_limit_exceeded", {
          req: request,
          email: config.identifier && config.identifier.includes("@") ? config.identifier : undefined,
          detail: `limiter=${config.identifierPrefix}`,
        });
        if (isAuthOrPinLimiter && typeof mod.recordAuthBurstAndMaybeStuffing === "function") {
          mod.recordAuthBurstAndMaybeStuffing({
            req: request,
            path: request.nextUrl?.pathname,
            detail: `limiter=${config.identifierPrefix}`,
          });
        }
      })
      .catch(() => {});
  }
  return result;
}

async function checkRateLimitInner(
  request: NextRequest,
  config: RateLimitConfig
): Promise<{ allowed: boolean; remaining: number; reset: number; response?: NextResponse }> {
  const clientIp = getClientIp(request);

  // Enforce admin-initiated IP containment blocks immediately across all rate-limited endpoints
  if (clientIp && clientIp !== "127.0.0.1" && clientIp !== "::1") {
    try {
      const { isIpBlocked, recordSecuritySignal } = await import("./security/securitySignals");
      if (await isIpBlocked(clientIp)) {
        void Promise.resolve(
          recordSecuritySignal("blocked_ip_hit", {
            req: request,
            detail: `rate_limiter_drop=${config.identifierPrefix}`,
          })
        ).catch(() => {});
        const response = NextResponse.json(
          {
            error: "Access denied. This IP address is temporarily blocked for security reasons.",
          },
          { status: 403 }
        );
        return { allowed: false, remaining: 0, reset: 3600, response };
      }
    } catch {}
  }

  const normalizedId =
    typeof config.identifier === "string" ? config.identifier.toLowerCase().trim() : "";
  const subject = normalizedId || clientIp;
  const key = `ratelimit:${config.identifierPrefix}:${subject}`;
  const blockKey = `ratelimit:block:${config.identifierPrefix}:${subject}`;

  // Layer 1: In-Memory Fallback if Redis is disabled or offline before an attack begins
  if (!checkRedisAvailable()) {
    return checkInMemoryRateLimit(key, config);
  }

  try {
    // 1. Check if IP is currently under an active penalty block window (e.g. 6-hour lockout)
    if (config.blockDurationSeconds && config.blockDurationSeconds > 0) {
      const blockTtl = await redisConnection.ttl(blockKey).catch(() => -2);
      if (blockTtl > 0) {
        const response = NextResponse.json(
          {
            error: "Too many requests. Temporary security lockout active.",
            message: `Your IP has been restricted for ${Math.ceil(blockTtl / 3600)} hour(s) due to excessive requests. Please retry later.`,
            retryAfter: blockTtl,
          },
          {
            status: 429,
            headers: {
              "Retry-After": String(blockTtl),
              "X-RateLimit-Limit": String(config.limit),
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(blockTtl),
            },
          }
        );
        return { allowed: false, remaining: 0, reset: blockTtl, response };
      }
    }

    // 2. Atomic INCR + EXPIRE via Lua script (prevents permanent TTL-less lockouts on mid-flight crash/timeout)
    const safeWindowSeconds = Math.max(1, Math.floor(config.windowSeconds));
    let currentCount: number | null = null;
    let ttl = safeWindowSeconds;
    const evalFn = (redisConnection as any)?.eval;

    if (typeof evalFn === "function") {
      try {
        const evalRes = await evalFn.call(
          redisConnection,
          ATOMIC_INCR_EXPIRE_LUA,
          1,
          key,
          String(safeWindowSeconds)
        );
        if (Array.isArray(evalRes) && evalRes.length >= 2) {
          const parsedCount = Number(evalRes[0]);
          if (Number.isFinite(parsedCount) && parsedCount >= 1) {
            currentCount = parsedCount;
            ttl = Number(evalRes[1] ?? safeWindowSeconds);
            if (!Number.isFinite(ttl) || ttl < 0) ttl = safeWindowSeconds;
          }
        }
      } catch (evalErr: any) {
        const msg = String(evalErr?.message || "").toLowerCase();
        const unsupportedEval =
          msg.includes("unknown command") ||
          msg.includes("not supported") ||
          msg.includes("not implemented") ||
          msg.includes("not allowed") ||
          msg.includes("noperm") ||
          msg.includes("eval is not a function");
        if (!unsupportedEval) {
          throw evalErr;
        }
      }
    }

    // Fallback for Redis mocks/servers lacking EVAL support
    if (currentCount === null) {
      if (typeof (redisConnection as any)?.pipeline !== "function") {
        return checkInMemoryRateLimit(key, config);
      }
      const pipeline = redisConnection.pipeline();
      pipeline.incr(key);
      pipeline.ttl(key);

      const results = await pipeline.exec();
      if (!results || results.length < 2) {
        return checkInMemoryRateLimit(key, config);
      }

      currentCount = Number(results[0][1] || 1);
      ttl = Number(results[1][1] ?? -1);

      if (currentCount === 1 || ttl < 0) {
        await redisConnection.expire(key, safeWindowSeconds);
        ttl = safeWindowSeconds;
      }
    }

    const remaining = Math.max(0, config.limit - currentCount);
    const reset = Math.max(0, ttl);

    if (currentCount > config.limit) {
      let penaltySeconds = reset;

      // Apply penalty lockout if configured (e.g. 6 hours = 21,600s)
      if (config.blockDurationSeconds && config.blockDurationSeconds > 0) {
        await redisConnection.set(blockKey, "1", "EX", config.blockDurationSeconds).catch(() => {});
        penaltySeconds = config.blockDurationSeconds;
      }

      const response = NextResponse.json(
        {
          error: "Too many requests. High traffic rate limit exceeded.",
          message: config.blockDurationSeconds
            ? `Excessive requests detected. Rate limited for ${Math.round(penaltySeconds / 3600)} hour(s). Please retry in ${penaltySeconds}s.`
            : `Rate limit of ${config.limit} requests per minute reached. Please retry in ${reset}s.`,
          retryAfter: penaltySeconds,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(penaltySeconds),
            "X-RateLimit-Limit": String(config.limit),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(penaltySeconds),
          },
        }
      );
      return { allowed: false, remaining: 0, reset: penaltySeconds, response };
    }

    return { allowed: true, remaining, reset };
  } catch (err) {
    console.warn("⚠️ Redis rate limiter error, falling back to In-Memory protection:", err);
    return checkInMemoryRateLimit(key, config);
  }
}
