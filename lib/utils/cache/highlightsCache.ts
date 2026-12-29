import redisConnection, { isRedisReady } from "../../redis";
import { deleteRedisKeysClusterSafe } from "../../redis/clusterKeys";
import { ALL_INTERESTS } from "@/lib/categoryTargetingMap";
import {
  HIGHLIGHTS_POOL_VERSION_KEY,
  type HighlightSurfaceFilter,
  getHighlightResultCacheKey,
} from "@/lib/highlights/highlightLifecycle";
import {
  registerL1HighlightsResultEvictionHandler,
  runL1HighlightsEvictionHandler,
} from "./evictionRegistry";

// ----------------------------------------------------
// TWO-TIER (L1 IN-MEMORY + L2 REDIS) HIGHLIGHTS CACHING
// ----------------------------------------------------

const l1HighlightsCache = new Map<string, { data: any[]; expiresAt: number }>();
const MAX_L1_HIGHLIGHT_KEYS = 500;
const L1_HIGHLIGHTS_TTL_MS = 60 * 1000;
const MAX_CACHED_INTERESTS = 20;
let cachedHighlightsVer = { ver: "0", expiresAt: 0 };

const CANONICAL_INTEREST_KEYS = new Set<string>([
  ...ALL_INTERESTS.map((item) => item.toLowerCase().trim()),
  "all",
  "general",
]);

function normalizeAndValidateCacheInterests(interests: string[]): string[] | null {
  if (!Array.isArray(interests) || interests.length === 0) return [];
  if (interests.length > MAX_CACHED_INTERESTS) return null;
  const normalized: string[] = [];
  for (const raw of interests) {
    const clean = String(raw || "").toLowerCase().trim();
    if (!clean) continue;
    if (!CANONICAL_INTEREST_KEYS.has(clean)) {
      return null;
    }
    normalized.push(clean);
  }
  return Array.from(new Set(normalized)).sort();
}

registerL1HighlightsResultEvictionHandler(() => {
  l1HighlightsCache.clear();
  cachedHighlightsVer = { ver: String(Date.now()), expiresAt: 0 };
});

export async function getHighlightsCacheVersion(): Promise<string> {
  const now = Date.now();
  if (now < cachedHighlightsVer.expiresAt) return cachedHighlightsVer.ver;
  if (isRedisReady()) {
    try {
      const raw = await redisConnection.get(HIGHLIGHTS_POOL_VERSION_KEY);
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
  state?: string | null,
  city?: string | null,
  surfaceType: HighlightSurfaceFilter = "all"
): Promise<T[] | null> {
  // Skip unbounded result-cache keys when callers supply arbitrary/non-canonical interests
  const safeInterests = normalizeAndValidateCacheInterests(interests);
  if (safeInterests === null) return null;

  const ver = await getHighlightsCacheVersion();
  const key = getHighlightResultCacheKey(ver, country, state, city, safeInterests, surfaceType);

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
  state?: string | null,
  city?: string | null,
  surfaceType: HighlightSurfaceFilter = "all"
): Promise<void> {
  // Prevent unbounded L1/L2 Redis key creation from arbitrary/unwhitelisted interest parameters
  const safeInterests = normalizeAndValidateCacheInterests(interests);
  if (safeInterests === null) return;

  const ver = await getHighlightsCacheVersion();
  const key = getHighlightResultCacheKey(ver, country, state, city, safeInterests, surfaceType);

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

// O(1) versioned invalidation — evicts L1 + bumps Redis v4 & legacy v3 highlights versions without SCAN storms
export async function invalidateTargetedHighlightCache(
  _interest?: string,
  _country?: string | null,
  _state?: string | null
): Promise<void> {
  l1HighlightsCache.clear();
  cachedHighlightsVer = { ver: String(Date.now()), expiresAt: 0 };
  runL1HighlightsEvictionHandler();
  if (isRedisReady()) {
    await Promise.allSettled([
      redisConnection.incr(HIGHLIGHTS_POOL_VERSION_KEY),
      redisConnection.del("highlights:active_pool:v3"),
      redisConnection.incr("highlights:v3:ver"),
    ]);
  }
}

async function scanDeleteHighestBidKeysSafe(): Promise<void> {
  if (!isRedisReady()) return;
  try {
    const conn = redisConnection as unknown as {
      scan?: (cursor: string, ...args: unknown[]) => Promise<[string, string[]]>;
    };
    if (typeof conn.scan !== "function") return;
    let cursor = "0";
    for (let i = 0; i < 10; i++) {
      const tuple = await conn.scan(cursor, "MATCH", "hl:highest_bid:*", "COUNT", 100);
      if (!Array.isArray(tuple) || tuple.length < 2) break;
      cursor = String(tuple[0] ?? "0");
      const batch = Array.isArray(tuple[1]) ? tuple[1].filter(Boolean) : [];
      if (batch.length > 0) {
        await deleteRedisKeysClusterSafe(redisConnection, batch, 200);
      }
      if (cursor === "0") break;
    }
  } catch {}
}

export async function invalidateAllHighlights(): Promise<void> {
  l1HighlightsCache.clear();
  cachedHighlightsVer = { ver: String(Date.now()), expiresAt: 0 };
  runL1HighlightsEvictionHandler();
  if (isRedisReady()) {
    await Promise.allSettled([
      redisConnection.incr(HIGHLIGHTS_POOL_VERSION_KEY),
      redisConnection.del("highlights:active_pool:v3"),
      redisConnection.incr("highlights:v3:ver"),
      scanDeleteHighestBidKeysSafe(),
    ]);
  }
}
