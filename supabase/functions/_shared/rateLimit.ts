// supabase/functions/_shared/rateLimit.ts
// Distributed Upstash REST rate limiter with bounded per-isolate fallback

const MAX_LOCAL_BUCKETS = 5000;
const localBuckets = new Map<string, { count: number; resetAt: number }>();

export interface EdgeRateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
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
): Promise<EdgeRateLimitResult> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) {
    return checkLocalRateLimit(key, limit, windowSeconds);
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const redisKey = `rl:edge:${key}`;
    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify([
        ["INCR", redisKey],
        ["TTL", redisKey],
      ]),
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return checkLocalRateLimit(key, limit, windowSeconds);
    }
    const results = await res.json().catch(() => null);
    const count = Number(results?.[0]?.result ?? 0);
    let ttl = Number(results?.[1]?.result ?? -1);

    if (count === 1 || ttl < 0) {
      await fetch(
        `${url.replace(/\/+$/, "")}/expire/${encodeURIComponent(redisKey)}/${Math.max(1, Math.floor(windowSeconds))}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        },
      ).catch(() => {});
      ttl = windowSeconds;
    }

    if (count > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfter: Math.max(1, ttl > 0 ? ttl : windowSeconds),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - count),
      retryAfter: 0,
    };
  } catch {
    return checkLocalRateLimit(key, limit, windowSeconds);
  }
}

export async function upstashPipeline(
  commands: Array<Array<string | number>>,
  timeoutMs = 1500,
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  if (!Array.isArray(commands) || commands.length === 0) return [];
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return null;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(commands),
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

export async function delEdgeRedisKeys(keys: string[]): Promise<void> {
  const cleanKeys = keys.filter(Boolean);
  if (cleanKeys.length === 0) return;
  await upstashPipeline(cleanKeys.map((k) => ["DEL", k])).catch(() => null);
}
