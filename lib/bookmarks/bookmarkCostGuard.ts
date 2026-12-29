import { isRedisDegradedOrCooldown } from "@/lib/redis";

export interface BookmarkGuardStatus {
  circuitOpen: boolean;
  redisDegraded: boolean;
}

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_FAILURE_WINDOW_MS = 30_000;
const CIRCUIT_OPEN_DURATION_MS = 30_000;

const MAX_IN_FLIGHT: Record<"read" | "write", number> = {
  read: 15,
  write: 8,
};

const MAX_PER_SECOND: Record<"read" | "write", number> = {
  read: 60,
  write: 25,
};

const SLIDING_WINDOW_MS = 1_000;
const L1_MAP_MAX_ENTRIES = 10_000;
const LAST_VIEWED_FALLBACK_THROTTLE_MS = 5 * 60 * 1_000;
const MESSAGE_COOLDOWN_TTL_MS = 24 * 60 * 60 * 1_000;

let consecutiveFailures = 0;
let firstFailureAtMs = 0;
let circuitOpenUntilMs = 0;
let halfOpenProbeInFlight = false;

const inFlightCounts: Record<"read" | "write", number> = {
  read: 0,
  write: 0,
};

const recentTimestamps: Record<"read" | "write", number[]> = {
  read: [],
  write: [],
};

const singleflightRequests = new Map<string, Promise<unknown>>();
const lastViewedFallbackThrottleMap = new Map<string, number>();
const l1MessageCooldownMap = new Map<string, { nextAllowedAtIso: string; expiresAtMs: number }>();

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize = L1_MAP_MAX_ENTRIES): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

/**
 * Returns true if the bookmark database circuit breaker is open (or a half-open probe is already running).
 */
export function isBookmarkDbCircuitOpen(): boolean {
  if (circuitOpenUntilMs === 0) {
    return false;
  }
  const now = Date.now();
  if (now < circuitOpenUntilMs) {
    return true;
  }
  // 30s elapsed: allow a single half-open probe while blocking concurrent stampedes
  return halfOpenProbeInFlight;
}

/**
 * Lightweight half-open probe gate for background write-behind workers.
 * - When the circuit is closed: returns a no-op release immediately (does NOT cap
 *   explicitly configured worker concurrency like `BOOKMARK_MSG_FLUSH_CONCURRENCY=16`).
 * - When the circuit is open: returns `null`.
 * - When the circuit transitions to half-open: grants exactly ONE probe at a time
 *   so parallel shard workers never stampede a recovering database.
 */
export function tryBeginBookmarkDbHalfOpenProbe(): (() => void) | null {
  if (circuitOpenUntilMs === 0) {
    return () => {};
  }
  const now = Date.now();
  if (now < circuitOpenUntilMs || halfOpenProbeInFlight) {
    return null;
  }
  halfOpenProbeInFlight = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    halfOpenProbeInFlight = false;
  };
}

/**
 * Records a successful bookmark DB call and closes the circuit breaker.
 */
export function recordBookmarkDbSuccess(): void {
  consecutiveFailures = 0;
  firstFailureAtMs = 0;
  circuitOpenUntilMs = 0;
  halfOpenProbeInFlight = false;
}

/**
 * Records a failed bookmark DB call and opens the circuit for 30s after 5 consecutive failures within 30s.
 */
export function recordBookmarkDbFailure(_err?: unknown): void {
  const now = Date.now();

  // Failure during half-open probe immediately re-opens for another 30s
  if (circuitOpenUntilMs > 0 && now >= circuitOpenUntilMs) {
    consecutiveFailures = CIRCUIT_FAILURE_THRESHOLD;
    firstFailureAtMs = now;
    circuitOpenUntilMs = now + CIRCUIT_OPEN_DURATION_MS;
    halfOpenProbeInFlight = false;
    return;
  }

  if (firstFailureAtMs === 0 || now - firstFailureAtMs > CIRCUIT_FAILURE_WINDOW_MS) {
    consecutiveFailures = 1;
    firstFailureAtMs = now;
  } else {
    consecutiveFailures += 1;
  }

  if (consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuitOpenUntilMs = now + CIRCUIT_OPEN_DURATION_MS;
    halfOpenProbeInFlight = false;
  }
}

/**
 * Returns combined circuit breaker and Redis degradation status.
 */
export function getBookmarkGuardStatus(): BookmarkGuardStatus {
  let redisDegraded = false;
  try {
    redisDegraded = Boolean(isRedisDegradedOrCooldown());
  } catch {
    redisDegraded = false;
  }
  return {
    circuitOpen: isBookmarkDbCircuitOpen(),
    redisDegraded,
  };
}

/**
 * Acquires a concurrency + 1s rate-limit slot for bookmark DB reads (15 in-flight, 60/s)
 * or writes (8 in-flight, 25/s). Returns a release callback or null if shed.
 */
export function tryAcquireBookmarkDbSlot(kind: "read" | "write"): (() => void) | null {
  const now = Date.now();
  let acquiredHalfOpenProbe = false;

  if (circuitOpenUntilMs > 0) {
    if (now < circuitOpenUntilMs || halfOpenProbeInFlight) {
      return null;
    }
    halfOpenProbeInFlight = true;
    acquiredHalfOpenProbe = true;
  }

  if (inFlightCounts[kind] >= MAX_IN_FLIGHT[kind]) {
    if (acquiredHalfOpenProbe) halfOpenProbeInFlight = false;
    return null;
  }

  const timestamps = recentTimestamps[kind];
  const cutoff = now - SLIDING_WINDOW_MS;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }

  if (timestamps.length >= MAX_PER_SECOND[kind]) {
    if (acquiredHalfOpenProbe) halfOpenProbeInFlight = false;
    return null;
  }

  timestamps.push(now);
  inFlightCounts[kind] += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightCounts[kind] = Math.max(0, inFlightCounts[kind] - 1);
    if (acquiredHalfOpenProbe) {
      halfOpenProbeInFlight = false;
    }
  };
}

/**
 * Coalesces concurrent identical in-flight async bookmark operations by key (singleflight).
 */
export function coalesceBookmarkRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = singleflightRequests.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }

  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (singleflightRequests.get(key) === promise) {
        singleflightRequests.delete(key);
      }
    });

  singleflightRequests.set(key, promise);
  return promise;
}

/**
 * Returns true if a direct DB fallback write for `bookmarks_last_viewed_at` was performed
 * for this user within the last 5 minutes.
 */
export function shouldThrottleLastViewedDbFallback(emailLower: string): boolean {
  const key = String(emailLower || "").toLowerCase().trim();
  if (!key) return false;
  const expiresAt = lastViewedFallbackThrottleMap.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    lastViewedFallbackThrottleMap.delete(key);
    return false;
  }
  return true;
}

/**
 * Marks that a direct DB fallback write for `bookmarks_last_viewed_at` occurred (5-minute throttle).
 */
export function markLastViewedDbFallbackWritten(emailLower: string): void {
  const key = String(emailLower || "").toLowerCase().trim();
  if (!key) return;
  setBoundedMap(
    lastViewedFallbackThrottleMap,
    key,
    Date.now() + LAST_VIEWED_FALLBACK_THROTTLE_MS
  );
}

/**
 * Returns a cached L1 24h sales-message cooldown timestamp (ISO string) if still active, or null.
 */
export function getL1MessageCooldown(adId: string): string | null {
  const key = String(adId || "").trim();
  if (!key) return null;
  const entry = l1MessageCooldownMap.get(key);
  if (!entry) return null;
  const now = Date.now();
  const nextAllowedMs = Date.parse(entry.nextAllowedAtIso);
  if (now >= entry.expiresAtMs || (Number.isFinite(nextAllowedMs) && now >= nextAllowedMs)) {
    l1MessageCooldownMap.delete(key);
    return null;
  }
  return entry.nextAllowedAtIso;
}

/**
 * Stores a 24h sales-message cooldown timestamp in the bounded L1 cache (max 10,000 entries).
 */
export function setL1MessageCooldown(adId: string, nextAllowedAtIso: string): void {
  const key = String(adId || "").trim();
  const iso = String(nextAllowedAtIso || "").trim();
  if (!key || !iso) return;
  const now = Date.now();
  const parsedMs = Date.parse(iso);
  const expiresAtMs = Number.isFinite(parsedMs)
    ? Math.min(parsedMs, now + MESSAGE_COOLDOWN_TTL_MS)
    : now + MESSAGE_COOLDOWN_TTL_MS;
  if (expiresAtMs <= now) {
    l1MessageCooldownMap.delete(key);
    return;
  }
  setBoundedMap(l1MessageCooldownMap, key, { nextAllowedAtIso: iso, expiresAtMs });
}

/**
 * Resets all circuit-breaker, semaphore, singleflight, and L1 throttle state (for unit tests).
 */
export function resetBookmarkGuardsForTest(): void {
  consecutiveFailures = 0;
  firstFailureAtMs = 0;
  circuitOpenUntilMs = 0;
  halfOpenProbeInFlight = false;
  inFlightCounts.read = 0;
  inFlightCounts.write = 0;
  recentTimestamps.read = [];
  recentTimestamps.write = [];
  singleflightRequests.clear();
  lastViewedFallbackThrottleMap.clear();
  l1MessageCooldownMap.clear();
}
