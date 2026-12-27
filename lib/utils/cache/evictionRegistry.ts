import redisConnection, { isRedisReady } from "../../redis";

// ----------------------------------------------------
// L1 FEED & HIGHLIGHTS POOL EVICTION CALLBACK REGISTRY
// ----------------------------------------------------
const l1FeedEvictionHandlers = new Set<(adId?: string) => void>();
let l1HighlightsEvictionHandler: (() => void) | null = null;
const l1HighlightMetaEvictionHandlers = new Set<(highlightId?: string) => void>();
let l1HighlightsResultEvictionHandler: (() => void) | null = null;

export function registerL1FeedEvictionHandler(fn: (adId?: string) => void) {
  l1FeedEvictionHandlers.add(fn);
}

export function registerL1HighlightsEvictionHandler(fn: () => void) {
  l1HighlightsEvictionHandler = fn;
}

export function registerL1HighlightMetaEvictionHandler(fn: (highlightId?: string) => void) {
  l1HighlightMetaEvictionHandlers.add(fn);
}

export function registerL1HighlightsResultEvictionHandler(fn: () => void) {
  l1HighlightsResultEvictionHandler = fn;
}

export function runL1HighlightsEvictionHandler(highlightId?: string) {
  if (l1HighlightsEvictionHandler) {
    try {
      l1HighlightsEvictionHandler();
    } catch {}
  }
  for (const handler of l1HighlightMetaEvictionHandlers) {
    try {
      handler(highlightId);
    } catch {}
  }
}

export function evictHighlightMetaFromL1Cache(highlightId?: string) {
  for (const handler of l1HighlightMetaEvictionHandlers) {
    try {
      handler(highlightId);
    } catch {}
  }
}

export function evictAdFromL1FeedCaches(adId?: string) {
  for (const handler of l1FeedEvictionHandlers) {
    try {
      handler(adId);
    } catch {}
  }
}

export function invalidateSharedHighlightsPool() {
  runL1HighlightsEvictionHandler();
  if (l1HighlightsResultEvictionHandler) {
    try {
      l1HighlightsResultEvictionHandler();
    } catch {}
  }
  if (isRedisReady()) {
    redisConnection.incr("highlights:v4:ver").catch(() => {});
    redisConnection.del("highlights:active_pool:v3").catch(() => {});
  }
}
