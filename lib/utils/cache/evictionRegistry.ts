import redisConnection, { isRedisReady } from "../../redis";

// ----------------------------------------------------
// L1 FEED & HIGHLIGHTS POOL EVICTION CALLBACK REGISTRY
// ----------------------------------------------------
let l1FeedEvictionHandler: ((adId?: string) => void) | null = null;
let l1HighlightsEvictionHandler: (() => void) | null = null;

export function registerL1FeedEvictionHandler(fn: (adId?: string) => void) {
  l1FeedEvictionHandler = fn;
}

export function registerL1HighlightsEvictionHandler(fn: () => void) {
  l1HighlightsEvictionHandler = fn;
}

export function runL1HighlightsEvictionHandler() {
  if (l1HighlightsEvictionHandler) {
    try {
      l1HighlightsEvictionHandler();
    } catch {}
  }
}

export function evictAdFromL1FeedCaches(adId?: string) {
  if (l1FeedEvictionHandler) {
    try {
      l1FeedEvictionHandler(adId);
    } catch {}
  }
}

export function invalidateSharedHighlightsPool() {
  runL1HighlightsEvictionHandler();
  if (isRedisReady()) {
    redisConnection.del("highlights:active_pool:v3").catch(() => {});
  }
}
