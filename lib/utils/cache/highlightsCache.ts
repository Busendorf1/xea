import redisConnection, { isRedisReady } from "../../redis";
import { runL1HighlightsEvictionHandler } from "./evictionRegistry";

// ----------------------------------------------------
// TWO-TIER (L1 IN-MEMORY + L2 REDIS) HIGHLIGHTS CACHING
// ----------------------------------------------------

const l1HighlightsCache = new Map<string, { data: any[]; expiresAt: number }>();
const MAX_L1_HIGHLIGHT_KEYS = 500;
const L1_HIGHLIGHTS_TTL_MS = 60 * 1000;
let cachedHighlightsVer = { ver: "0", expiresAt: 0 };

async function getHighlightsCacheVersion(): Promise<string> {
  const now = Date.now();
  if (now < cachedHighlightsVer.expiresAt) return cachedHighlightsVer.ver;
  if (isRedisReady()) {
    try {
      const raw = await redisConnection.get("highlights:v3:ver");
      const ver = raw ? String(raw) : "0";
      cachedHighlightsVer = { ver, expiresAt: now + 5000 };
      return ver;
    } catch {}
  }
  return cachedHighlightsVer.ver;
}

export async function getCachedHighlights<T = Record<string, unknown>>(
  interests: string[],
  country?: string | null,
  state?: string | null
): Promise<T[] | null> {
  const ver = await getHighlightsCacheVersion();
  const sortedInterests = [...interests].map((s) => s.toLowerCase().trim()).sort();
  const key = `highlights:v3:${ver}:${(country || "all").toLowerCase()}:${(state || "all").toLowerCase()}:${sortedInterests.join(",")}`;

  const l1 = l1HighlightsCache.get(key);
  if (l1) {
    if (Date.now() <= l1.expiresAt) {
      return l1.data as T[];
    }
    l1HighlightsCache.delete(key);
  }

  if (!isRedisReady()) return null;
  try {
    const data = await redisConnection.get(key);
    if (data) {
      const parsed = JSON.parse(data) as T[];
      if (l1HighlightsCache.size >= MAX_L1_HIGHLIGHT_KEYS) {
        const firstKey = l1HighlightsCache.keys().next().value;
        if (firstKey) l1HighlightsCache.delete(firstKey);
      }
      l1HighlightsCache.set(key, { data: parsed, expiresAt: Date.now() + L1_HIGHLIGHTS_TTL_MS });
      return parsed;
    }
    return null;
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis getCachedHighlights notice:", err.message || err);
    }
    return null;
  }
}

export async function setCachedHighlights<T = Record<string, unknown>>(
  interests: string[],
  highlights: T[],
  country?: string | null,
  state?: string | null
): Promise<void> {
  const ver = await getHighlightsCacheVersion();
  const sortedInterests = [...interests].map((s) => s.toLowerCase().trim()).sort();
  const key = `highlights:v3:${ver}:${(country || "all").toLowerCase()}:${(state || "all").toLowerCase()}:${sortedInterests.join(",")}`;

  if (l1HighlightsCache.size >= MAX_L1_HIGHLIGHT_KEYS && !l1HighlightsCache.has(key)) {
    const firstKey = l1HighlightsCache.keys().next().value;
    if (firstKey) l1HighlightsCache.delete(firstKey);
  }
  l1HighlightsCache.set(key, { data: highlights, expiresAt: Date.now() + L1_HIGHLIGHTS_TTL_MS });

  if (!isRedisReady()) return;
  try {
    await redisConnection.set(
      key,
      JSON.stringify(highlights),
      "EX",
      300 // 5-Minute TTL for 100M+ Scale High-Performance Edge Offloading
    );
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis setCachedHighlights notice:", err.message || err);
    }
  }
}

// O(1) versioned invalidation — evicts L1 + bumps Redis highlights version without SCAN storms
export async function invalidateTargetedHighlightCache(
  _interest?: string,
  _country?: string | null,
  _state?: string | null
): Promise<void> {
  l1HighlightsCache.clear();
  cachedHighlightsVer = { ver: String(Date.now()), expiresAt: 0 };
  if (isRedisReady()) {
    await Promise.allSettled([
      redisConnection.del("highlights:active_pool:v3"),
      redisConnection.incr("highlights:v3:ver"),
    ]);
  }
}

export async function invalidateAllHighlights(): Promise<void> {
  l1HighlightsCache.clear();
  cachedHighlightsVer = { ver: String(Date.now()), expiresAt: 0 };
  runL1HighlightsEvictionHandler();
  if (isRedisReady()) {
    await Promise.allSettled([
      redisConnection.del("highlights:active_pool:v3"),
      redisConnection.incr("highlights:v3:ver"),
    ]);
  }
}
