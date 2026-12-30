// supabase/functions/_shared/rateLimit.ts
// Distributed Upstash REST rate limiter with bounded per-isolate fallback

const MAX_LOCAL_BUCKETS = 5000;
const localBuckets = new Map<string, { count: number; resetAt: number }>();
const UPSTASH_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
const EDGE_QUOTA_GLOBAL_KEY = "__xeaEdgeRedisQuotaCooldownUntil";
let upstashQuotaCooldownUntil = 0;

export const ATOMIC_INCR_EXPIRE_LUA =
  "local c = redis.call('INCR', KEYS[1]); if c == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1])) end; local t = redis.call('TTL', KEYS[1]); return {c, t}";

export function isUpstashQuotaCircuitOpen(): boolean {
  const sharedUntil = Number(
    (globalThis as Record<string, unknown>)[EDGE_QUOTA_GLOBAL_KEY] || 0,
  );
  return Date.now() < Math.max(upstashQuotaCooldownUntil, Number.isFinite(sharedUntil) ? sharedUntil : 0);
}

export function isUpstashQuotaErrorMessage(message: unknown): boolean {
  const m = String(message || "").toLowerCase();
  return (
    m.includes("max requests limit exceeded") ||
    m.includes("max daily request limit") ||
    m.includes("quota exceeded") ||
    m.includes("oom command not allowed")
  );
}

export function tripUpstashQuotaCircuit(reason?: unknown): void {
  const wasOpen = isUpstashQuotaCircuitOpen();
  upstashQuotaCooldownUntil = Date.now() + UPSTASH_QUOTA_COOLDOWN_MS;
  (globalThis as Record<string, unknown>)[EDGE_QUOTA_GLOBAL_KEY] = upstashQuotaCooldownUntil;
  if (!wasOpen) {
    console.warn(
      `⚠️ Edge Upstash quota circuit-breaker active for 5m (${String(reason || "quota exceeded").slice(0, 140)}). Falling back cleanly.`,
    );
  }
}

export interface EdgeRateLimitResult {
  allowed: boolean;
  blockedIp?: boolean;
  degraded?: boolean;
  unavailable?: boolean;
  remaining: number;
  retryAfter: number;
}

export function canonicalizeIpEdge(rawIp: string | null | undefined): string {
  let clean = String(rawIp || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) clean = mapped;
  }
  return clean;
}

function ipv4Subnet24Edge(ip: string): string | null {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return null;
  const parts = ip.split(".");
  if (!parts.every((o) => Number(o) <= 255)) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

function checkLocalRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): EdgeRateLimitResult {
  const now = Date.now();
  const existing = localBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    if (localBuckets.size >= MAX_LOCAL_BUCKETS) {
      const oldest = localBuckets.keys().next().value;
      if (oldest) localBuckets.delete(oldest);
    }
    localBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    return { allowed: true, remaining: Math.max(0, limit - 1), retryAfter: 0 };
  }

  existing.count += 1;
  localBuckets.delete(key);
  localBuckets.set(key, existing);

  if (existing.count > limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.count),
    retryAfter: 0,
  };
}

export async function checkEdgeRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  options?: { clientIp?: string; failClosed?: boolean },
): Promise<EdgeRateLimitResult> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token || isUpstashQuotaCircuitOpen()) {
    if (options?.failClosed) {
      return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
    }
    return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const redisKey = `rl:edge:${key}`;
    const canonIp = canonicalizeIpEdge(options?.clientIp);
    const isRealIp =
      Boolean(canonIp) &&
      canonIp !== "127.0.0.1" &&
      canonIp !== "::1" &&
      canonIp !== "localhost" &&
      canonIp !== "unknown";
    const subnet24 = isRealIp ? ipv4Subnet24Edge(canonIp) : null;

    const safeWindowSeconds = Math.max(1, Math.floor(windowSeconds));
    const commands: Array<Array<string | number>> = [
      ["EVAL", ATOMIC_INCR_EXPIRE_LUA, 1, redisKey, safeWindowSeconds],
    ];
    if (isRealIp) {
      commands.push(["GET", `secsig:v1:blocked_ip:${canonIp}`]);
      if (subnet24) commands.push(["GET", `secsig:v1:blocked_ip:${subnet24}`]);
    }

    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(commands),
    });

    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      if (options?.failClosed) {
        return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
      }
      return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
    }
    const results = await res.json().catch(() => null);
    if (!Array.isArray(results) || results.length === 0) {
      if (options?.failClosed) {
        return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
      }
      return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
    }
    const evalErr = results[0]?.error;
    const pipelineErr = results.find((entry) => entry?.error)?.error;
    if (pipelineErr) {
      if (isUpstashQuotaErrorMessage(pipelineErr)) {
        tripUpstashQuotaCircuit(pipelineErr);
        if (options?.failClosed) {
          return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
        }
        return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
      }
      // Only fall back to INCR+TTL+EXPIRE when EVAL itself failed as unsupported.
      // If EVAL already succeeded and a subsequent GET blocked_ip errored, never double-INCR.
      const evalErrLower = String(evalErr || "").toLowerCase();
      const evalUnsupported =
        Boolean(evalErr) &&
        (evalErrLower.includes("unknown command") ||
          evalErrLower.includes("not allowed") ||
          evalErrLower.includes("noperm") ||
          evalErrLower.includes("eval"));
      if (!evalUnsupported) {
        if (options?.failClosed) {
          return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
        }
        return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
      }
      // Fallback for Upstash ACLs/mocks that disallow EVAL: INCR + TTL + EXPIRE
      const fbCmds: Array<Array<string | number>> = [
        ["INCR", redisKey],
        ["TTL", redisKey],
      ];
      if (isRealIp) {
        fbCmds.push(["GET", `secsig:v1:blocked_ip:${canonIp}`]);
        if (subnet24) fbCmds.push(["GET", `secsig:v1:blocked_ip:${subnet24}`]);
      }
      const fbResults = await upstashPipeline(fbCmds, 1500);
      if (!fbResults || fbResults.length < fbCmds.length || fbResults.some((e) => e?.error)) {
        if (options?.failClosed) {
          return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
        }
        return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
      }
      if (isRealIp) {
        const exactHit = Boolean(fbResults?.[2]?.result);
        const subnetHit = Boolean(subnet24 && fbResults?.[3]?.result);
        if (exactHit || subnetHit) {
          emitBlockedIpHitEdge(canonIp, key);
          return { allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 };
        }
      }
      const fbCount = Number(fbResults?.[0]?.result);
      if (!Number.isFinite(fbCount) || fbCount < 1) {
        if (options?.failClosed) {
          return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
        }
        return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
      }
      let fbTtl = Number(fbResults?.[1]?.result ?? -1);
      if (fbCount === 1 || fbTtl < 0) {
        await upstashPipeline([["EXPIRE", redisKey, safeWindowSeconds]], 1500).catch(() => null);
        fbTtl = safeWindowSeconds;
      }
      if (fbCount > limit) {
        return {
          allowed: false,
          remaining: 0,
          retryAfter: Math.max(1, fbTtl > 0 ? fbTtl : safeWindowSeconds),
        };
      }
      return {
        allowed: true,
        remaining: Math.max(0, limit - fbCount),
        retryAfter: 0,
      };
    }

    if (results.length < commands.length) {
      if (options?.failClosed) {
        return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
      }
      return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
    }

    if (isRealIp) {
      const exactHit = Boolean(results?.[1]?.result);
      const subnetHit = Boolean(subnet24 && results?.[2]?.result);
      if (exactHit || subnetHit) {
        emitBlockedIpHitEdge(canonIp, key);
        return { allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 };
      }
    }

    const evalOut = results?.[0]?.result;
    let count = NaN;
    let ttl = safeWindowSeconds;
    if (Array.isArray(evalOut) && evalOut.length >= 2) {
      count = Number(evalOut[0]);
      ttl = Number(evalOut[1] ?? safeWindowSeconds);
    } else if (typeof evalOut === "number" || typeof evalOut === "string") {
      count = Number(evalOut);
      ttl = safeWindowSeconds;
    }

    if (!Number.isFinite(count) || count < 1) {
      if (options?.failClosed) {
        return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
      }
      return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
    }

    if (!Number.isFinite(ttl) || ttl < 0) {
      ttl = safeWindowSeconds;
    }

    if (count > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfter: Math.max(1, ttl > 0 ? ttl : safeWindowSeconds),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - count),
      retryAfter: 0,
    };
  } catch {
    if (options?.failClosed) {
      return { allowed: false, degraded: true, unavailable: true, remaining: 0, retryAfter: 5 };
    }
    return { ...checkLocalRateLimit(key, limit, windowSeconds), degraded: true };
  } finally {
    clearTimeout(timeout);
  }
}

const blockedIpHitDedup = new Map<string, number>();

function emitBlockedIpHitEdge(canonIp: string, key: string): void {
  try {
    const now = Date.now();
    const prev = blockedIpHitDedup.get(canonIp);
    if (prev !== undefined && now >= prev && now - prev < 15_000) return;
    if (blockedIpHitDedup.size >= 2_000) {
      for (const [k, ts] of blockedIpHitDedup) {
        if (now < ts || now - ts >= 15_000) blockedIpHitDedup.delete(k);
      }
      if (blockedIpHitDedup.size >= 2_000) blockedIpHitDedup.clear();
    }
    blockedIpHitDedup.set(canonIp, now);
    const fiveIdx = Math.floor(now / 300_000);
    const hourIdx = Math.floor(now / 3_600_000);
    const fiveKey = `secsig:v1:5m:blocked_ip_hit:${fiveIdx}`;
    const hourKey = `secsig:v1:1h:blocked_ip_hit:${hourIdx}`;
    const zkey = `secsig:v1:ips:blocked_ip_hit:${hourIdx}`;
    const detail = `edge_rate_limiter_drop=${String(key || "edge").split(":")[0].slice(0, 80)}`;
    void upstashPipeline(
      [
        ["INCR", fiveKey],
        ["EXPIRE", fiveKey, 3900],
        ["INCR", hourKey],
        ["EXPIRE", hourKey, 90000],
        ["ZINCRBY", zkey, 1, canonIp],
        ["EXPIRE", zkey, 7200],
        [
          "LPUSH",
          "secsig:v1:recent",
          JSON.stringify({ type: "blocked_ip_hit", at: new Date(now).toISOString(), ip: canonIp, detail }),
        ],
        ["LTRIM", "secsig:v1:recent", 0, 99],
      ],
      1000,
    ).catch(() => null);
  } catch {
    // Telemetry must never break IP blocking
  }
}

export async function upstashPipeline(
  commands: Array<Array<string | number>>,
  timeoutMs = 1500,
  options?: { returnPartialOnQuota?: boolean },
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  if (!Array.isArray(commands) || commands.length === 0) return [];
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token || isUpstashQuotaCircuitOpen()) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(commands),
    });
    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!Array.isArray(data)) return null;
    const quotaErr = data.find((item) => item?.error && isUpstashQuotaErrorMessage(item.error));
    if (quotaErr) {
      tripUpstashQuotaCircuit(quotaErr.error);
      if (!options?.returnPartialOnQuota) {
        return null;
      }
    }
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function releaseEdgeLocalRateLimit(key: string): void {
  if (!key) return;
  localBuckets.delete(key);
}

export async function delEdgeRedisKeys(keys: string[]): Promise<void> {
  const cleanKeys = Array.from(new Set(keys.filter(Boolean)));
  if (cleanKeys.length === 0) return;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < cleanKeys.length; i += CHUNK_SIZE) {
    const chunk = cleanKeys.slice(i, i + CHUNK_SIZE);
    await upstashPipeline(chunk.map((k) => ["DEL", k])).catch(() => null);
  }
}
