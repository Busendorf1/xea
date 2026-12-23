// supabase/functions/_shared/rateLimit.ts
// Distributed Upstash REST rate limiter with bounded per-isolate fallback

const MAX_LOCAL_BUCKETS = 5000;
const localBuckets = new Map<string, { count: number; resetAt: number }>();
const UPSTASH_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
let upstashQuotaCooldownUntil = 0;

export function isUpstashQuotaCircuitOpen(): boolean {
  return Date.now() < upstashQuotaCooldownUntil;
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
  if (!wasOpen) {
    console.warn(
      `⚠️ Edge Upstash quota circuit-breaker active for 5m (${String(reason || "quota exceeded").slice(0, 140)}). Falling back cleanly.`,
    );
  }
}

export interface EdgeRateLimitResult {
  allowed: boolean;
  blockedIp?: boolean;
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
  options?: { clientIp?: string },
): Promise<EdgeRateLimitResult> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token || isUpstashQuotaCircuitOpen()) {
    return checkLocalRateLimit(key, limit, windowSeconds);
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const redisKey = `rl:edge:${key}`;
    const canonIp = canonicalizeIpEdge(options?.clientIp);
    const isRealIp =
      Boolean(canonIp) &&
      canonIp !== "127.0.0.1" &&
      canonIp !== "::1" &&
      canonIp !== "localhost" &&
      canonIp !== "unknown";
    const subnet24 = isRealIp ? ipv4Subnet24Edge(canonIp) : null;

    const commands: Array<Array<string | number>> = [
      ["INCR", redisKey],
      ["TTL", redisKey],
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
    clearTimeout(timeout);

    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      return checkLocalRateLimit(key, limit, windowSeconds);
    }
    const results = await res.json().catch(() => null);
    if (!Array.isArray(results)) {
      return checkLocalRateLimit(key, limit, windowSeconds);
    }
    const pipelineErr = results[0]?.error || results[1]?.error;
    if (pipelineErr) {
      if (isUpstashQuotaErrorMessage(pipelineErr)) {
        tripUpstashQuotaCircuit(pipelineErr);
      }
      return checkLocalRateLimit(key, limit, windowSeconds);
    }
    if (isRealIp) {
      const exactHit = Boolean(results?.[2]?.result);
      const subnetHit = Boolean(subnet24 && results?.[3]?.result);
      if (exactHit || subnetHit) {
        return { allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 };
      }
    }
    const count = Number(results?.[0]?.result ?? 0);
    let ttl = Number(results?.[1]?.result ?? -1);

    if (count === 1 || ttl < 0) {
      try {
        const expController = new AbortController();
        const expTimeout = setTimeout(() => expController.abort(), 1500);
        const expRes = await fetch(
          `${url.replace(/\/+$/, "")}/expire/${encodeURIComponent(redisKey)}/${Math.max(1, Math.floor(windowSeconds))}`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
            signal: expController.signal,
          },
        );
        clearTimeout(expTimeout);
        if (!expRes.ok && (expRes.status === 402 || expRes.status === 429 || expRes.status === 400)) {
          const errText = await expRes.text().catch(() => "");
          if (expRes.status === 402 || isUpstashQuotaErrorMessage(errText)) {
            tripUpstashQuotaCircuit(errText || `HTTP ${expRes.status}`);
          }
        } else if (expRes.ok) {
          const expJson = await expRes.json().catch(() => null);
          if (expJson?.error && isUpstashQuotaErrorMessage(expJson.error)) {
            tripUpstashQuotaCircuit(expJson.error);
          }
        }
      } catch {
        // Non-fatal timeout on EXPIRE; next check resets TTL if still -1
      }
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
  if (!url || !token || isUpstashQuotaCircuitOpen()) return null;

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
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function delEdgeRedisKeys(keys: string[]): Promise<void> {
  const cleanKeys = keys.filter(Boolean);
  if (cleanKeys.length === 0) return;
  await upstashPipeline(cleanKeys.map((k) => ["DEL", k])).catch(() => null);
}
