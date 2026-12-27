// supabase/functions/_shared/bookmarkCostGuard.ts
// Per-isolate DB circuit breaker, concurrency/rate shedder, singleflight coalescing,
// and bounded L1 caches for Supabase Edge Functions.

export interface EdgeBookmarkSummary {
  unreadCount: number;
  totalBookmarks: number;
  version?: number;
  updatedAt?: number;
  etag?: string;
  degraded?: boolean;
}

// ---------------------------------------------------------------------------
// 1. Per-isolate DB Circuit Breaker (5 consecutive failures in 30s -> 30s open)
// ---------------------------------------------------------------------------
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const CIRCUIT_OPEN_MS = 30_000;

let consecutiveDbFailures = 0;
let firstFailureAtMs = 0;
let circuitOpenUntilMs = 0;
let halfOpenProbeInFlight = false;

export function isEdgeDbCircuitOpen(): boolean {
  const now = Date.now();
  if (circuitOpenUntilMs <= 0) return false;
  if (now < circuitOpenUntilMs) return true;
  if (halfOpenProbeInFlight) return true;
  halfOpenProbeInFlight = true;
  return false;
}

export function recordEdgeDbSuccess(): void {
  consecutiveDbFailures = 0;
  firstFailureAtMs = 0;
  circuitOpenUntilMs = 0;
  halfOpenProbeInFlight = false;
}

export function recordEdgeDbFailure(_err?: unknown): void {
  const now = Date.now();
  if (halfOpenProbeInFlight) {
    halfOpenProbeInFlight = false;
    consecutiveDbFailures = CIRCUIT_FAILURE_THRESHOLD;
    firstFailureAtMs = now;
    circuitOpenUntilMs = now + CIRCUIT_OPEN_MS;
    return;
  }

  if (firstFailureAtMs === 0 || now - firstFailureAtMs > CIRCUIT_WINDOW_MS) {
    consecutiveDbFailures = 1;
    firstFailureAtMs = now;
  } else {
    consecutiveDbFailures += 1;
  }

  if (consecutiveDbFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuitOpenUntilMs = now + CIRCUIT_OPEN_MS;
  }
}

// ---------------------------------------------------------------------------
// 2. Per-isolate Concurrency / Rate Shedder
//    - read:  max 15 concurrent / 60 req/s
//    - write: max 8 concurrent  / 25 req/s
// ---------------------------------------------------------------------------
const READ_MAX_CONCURRENT = 15;
const READ_MAX_PER_SEC = 60;
const WRITE_MAX_CONCURRENT = 8;
const WRITE_MAX_PER_SEC = 25;

let readInFlight = 0;
let writeInFlight = 0;
const readWindowTimestamps: number[] = [];
const writeWindowTimestamps: number[] = [];

function pruneAndCheckRate(timestamps: number[], limit: number, now: number): boolean {
  const cutoff = now - 1000;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }
  return timestamps.length < limit;
}

export function tryAcquireEdgeDbSlot(kind: "read" | "write"): (() => void) | null {
  const now = Date.now();
  if (kind === "read") {
    if (readInFlight >= READ_MAX_CONCURRENT) return null;
    if (!pruneAndCheckRate(readWindowTimestamps, READ_MAX_PER_SEC, now)) return null;
    readInFlight += 1;
    readWindowTimestamps.push(now);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      readInFlight = Math.max(0, readInFlight - 1);
    };
  }

  if (writeInFlight >= WRITE_MAX_CONCURRENT) return null;
  if (!pruneAndCheckRate(writeWindowTimestamps, WRITE_MAX_PER_SEC, now)) return null;
  writeInFlight += 1;
  writeWindowTimestamps.push(now);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    writeInFlight = Math.max(0, writeInFlight - 1);
  };
}

// ---------------------------------------------------------------------------
// 3. Singleflight Coalescing
// ---------------------------------------------------------------------------
const inflightRequests = new Map<string, Promise<unknown>>();

export function coalesceEdgeRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflightRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      inflightRequests.delete(key);
    });
  inflightRequests.set(key, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// 4. Bounded L1 Summary Cache (MAX = 2000, soft TTL 15s, stale TTL 600s)
// ---------------------------------------------------------------------------
const MAX_EDGE_SUMMARY_CACHE = 2000;
const EDGE_SUMMARY_SOFT_TTL_MS = 15_000;
const EDGE_SUMMARY_STALE_TTL_MS = 600_000;

interface L1SummaryEntry {
  summary: EdgeBookmarkSummary;
  cachedAt: number;
}

const l1SummaryCache = new Map<string, L1SummaryEntry>();

export function getEdgeL1Summary(
  emailLower: string,
): { summary: EdgeBookmarkSummary; isFresh: boolean } | null {
  const entry = l1SummaryCache.get(emailLower);
  if (!entry) return null;
  const ageMs = Date.now() - entry.cachedAt;
  if (ageMs > EDGE_SUMMARY_STALE_TTL_MS) {
    l1SummaryCache.delete(emailLower);
    return null;
  }
  // Refresh LRU order
  l1SummaryCache.delete(emailLower);
  l1SummaryCache.set(emailLower, entry);
  return {
    summary: entry.summary,
    isFresh: ageMs <= EDGE_SUMMARY_SOFT_TTL_MS,
  };
}

export function setEdgeL1Summary(emailLower: string, summary: EdgeBookmarkSummary): void {
  if (!emailLower) return;
  if (l1SummaryCache.has(emailLower)) {
    l1SummaryCache.delete(emailLower);
  } else if (l1SummaryCache.size >= MAX_EDGE_SUMMARY_CACHE) {
    const oldest = l1SummaryCache.keys().next().value;
    if (oldest) l1SummaryCache.delete(oldest);
  }
  l1SummaryCache.set(emailLower, {
    summary,
    cachedAt: Date.now(),
  });
}

export function deleteEdgeL1Summary(emailLower: string): void {
  if (emailLower) l1SummaryCache.delete(emailLower);
}

// ---------------------------------------------------------------------------
// 5. Bounded L1 lastViewed 5-minute Write Throttle (MAX = 5000)
// ---------------------------------------------------------------------------
const MAX_EDGE_LAST_VIEWED = 5000;
const EDGE_LAST_VIEWED_THROTTLE_MS = 5 * 60 * 1000;
const lastViewedWriteThrottle = new Map<string, number>();

export function shouldThrottleEdgeLastViewedFallback(emailLower: string): boolean {
  const ts = lastViewedWriteThrottle.get(emailLower);
  if (ts === undefined) return false;
  if (Date.now() - ts >= EDGE_LAST_VIEWED_THROTTLE_MS) {
    lastViewedWriteThrottle.delete(emailLower);
    return false;
  }
  lastViewedWriteThrottle.delete(emailLower);
  lastViewedWriteThrottle.set(emailLower, ts);
  return true;
}

export function markEdgeLastViewedFallbackWritten(emailLower: string): void {
  if (!emailLower) return;
  if (lastViewedWriteThrottle.has(emailLower)) {
    lastViewedWriteThrottle.delete(emailLower);
  } else if (lastViewedWriteThrottle.size >= MAX_EDGE_LAST_VIEWED) {
    const oldest = lastViewedWriteThrottle.keys().next().value;
    if (oldest) lastViewedWriteThrottle.delete(oldest);
  }
  lastViewedWriteThrottle.set(emailLower, Date.now());
}

// ---------------------------------------------------------------------------
// 6. Bounded L1 24h Message Cooldown Cache (MAX = 5000)
// ---------------------------------------------------------------------------
const MAX_EDGE_MSG_COOLDOWN = 5000;
const EDGE_MSG_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const msgCooldownCache = new Map<string, { nextAllowedAt: string; expiresAtMs: number }>();

export function getEdgeL1MessageCooldown(adId: string): string | null {
  const entry = msgCooldownCache.get(adId);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    msgCooldownCache.delete(adId);
    return null;
  }
  msgCooldownCache.delete(adId);
  msgCooldownCache.set(adId, entry);
  return entry.nextAllowedAt;
}

export function setEdgeL1MessageCooldown(adId: string, nextAllowedAtIso: string): void {
  if (!adId || !nextAllowedAtIso) return;
  const parsedMs = Date.parse(nextAllowedAtIso);
  const expiresAtMs = Number.isFinite(parsedMs) ? parsedMs : Date.now() + EDGE_MSG_COOLDOWN_MS;
  if (expiresAtMs <= Date.now()) {
    msgCooldownCache.delete(adId);
    return;
  }
  if (msgCooldownCache.has(adId)) {
    msgCooldownCache.delete(adId);
  } else if (msgCooldownCache.size >= MAX_EDGE_MSG_COOLDOWN) {
    const oldest = msgCooldownCache.keys().next().value;
    if (oldest) msgCooldownCache.delete(oldest);
  }
  msgCooldownCache.set(adId, { nextAllowedAt: nextAllowedAtIso, expiresAtMs });
}

// ---------------------------------------------------------------------------
// 7. Helpers
// ---------------------------------------------------------------------------
export function isEdgeUpstashConfigured(): boolean {
  return Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
}

export function resetEdgeBookmarkGuardsForTest(): void {
  consecutiveDbFailures = 0;
  firstFailureAtMs = 0;
  circuitOpenUntilMs = 0;
  halfOpenProbeInFlight = false;
  readInFlight = 0;
  writeInFlight = 0;
  readWindowTimestamps.length = 0;
  writeWindowTimestamps.length = 0;
  inflightRequests.clear();
  l1SummaryCache.clear();
  lastViewedWriteThrottle.clear();
  msgCooldownCache.clear();
}
