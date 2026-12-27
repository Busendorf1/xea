"use client";

import type { AppSyncPayload } from "@/app/api/sync/route";

export type AppSyncListener = (
  payload: AppSyncPayload,
  meta: { status: 200 | 304; email: string }
) => void;

export const DEFAULT_SYNC_BASE_INTERVAL_MS = 60_000;
export const DEFAULT_SYNC_JITTER_FRACTION = 0.2;
export const DEFAULT_SYNC_VISIBILITY_STALE_MS = 30_000;
export const DEFAULT_SYNC_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_SYNC_INITIAL_DELAY_MS = 1_500;

interface SyncSubscriber {
  id: number;
  email: string;
  listener: AppSyncListener;
}

interface CoordinatorConfig {
  baseIntervalMs: number;
  jitterFraction: number;
  visibilityStaleMs: number;
  maxBackoffMs: number;
  initialDelayMs: number;
  randomFn: () => number;
}

const defaultConfig: CoordinatorConfig = {
  baseIntervalMs: DEFAULT_SYNC_BASE_INTERVAL_MS,
  jitterFraction: DEFAULT_SYNC_JITTER_FRACTION,
  visibilityStaleMs: DEFAULT_SYNC_VISIBILITY_STALE_MS,
  maxBackoffMs: DEFAULT_SYNC_MAX_BACKOFF_MS,
  initialDelayMs: DEFAULT_SYNC_INITIAL_DELAY_MS,
  randomFn: Math.random,
};

let config: CoordinatorConfig = { ...defaultConfig };
let nextSubscriberId = 1;
const subscribers = new Map<number, SyncSubscriber>();

let activeEmail = "";
let lastEtag: string | null = null;
let lastSnapshot: AppSyncPayload | null = null;
let lastSuccessAtMs = 0;
let consecutiveFailures = 0;
let nextAllowedAtMs = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightPromise: Promise<AppSyncPayload | null> | null = null;
let inFlightEmail = "";
let inFlightAbort: AbortController | null = null;
let lifecycleListenersAttached = false;
let stateGeneration = 0;
let lastBalanceMutationAtMs = 0;
let lastBalanceMutationEmail = "";
let lastAuthoritativeBalance: number | null = null;
let lastAuthoritativeEarnFloor: { email: string; balance: number; expiresAtMs: number } | null = null;
const EARN_REVERT_GUARD_MS = 30_000;

function normalizeEmail(email?: string | null): string {
  return String(email || "").toLowerCase().trim();
}

function isDocumentHidden(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof document.hidden === "boolean" && document.hidden) return true;
  return document.visibilityState === "hidden";
}

export function computeJitteredSyncDelayMs(
  baseMs: number = config.baseIntervalMs,
  jitterFraction: number = config.jitterFraction,
  randomFn: () => number = config.randomFn
): number {
  const safeBase = Math.max(1_000, baseMs);
  const clampedFraction = Math.max(0, Math.min(0.5, jitterFraction));
  const r = Math.max(0, Math.min(1, randomFn()));
  // Map [0, 1] -> [-clampedFraction, +clampedFraction]
  const factor = 1 + (r * 2 - 1) * clampedFraction;
  return Math.max(1_000, Math.round(safeBase * factor));
}

export function parseRetryAfterMs(
  headerVal: string | null,
  maxBackoffMs: number = config.maxBackoffMs
): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxBackoffMs, Math.max(1_000, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) {
      return Math.min(maxBackoffMs, Math.max(1_000, diff));
    }
  }
  return null;
}

function cancelScheduledTimer(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function resetAccountScopedState(): void {
  stateGeneration += 1;
  cancelScheduledTimer();
  if (inFlightAbort) {
    inFlightAbort.abort();
    inFlightAbort = null;
  }
  inFlightPromise = null;
  inFlightEmail = "";
  lastEtag = null;
  lastSnapshot = null;
  lastSuccessAtMs = 0;
  consecutiveFailures = 0;
  nextAllowedAtMs = 0;
  lastBalanceMutationAtMs = 0;
  lastBalanceMutationEmail = "";
  lastAuthoritativeBalance = null;
  lastAuthoritativeEarnFloor = null;
}

/**
 * Records an authoritative balance update from a completed earn, transfer, or withdrawal
 * so cached/in-flight `/api/sync` responses started before the mutation cannot revert the UI.
 */
export function patchClientSyncBalance(
  email: string | null | undefined,
  newBalance: number,
  options?: { clicks?: number; isEarn?: boolean }
): void {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !Number.isFinite(newBalance)) return;
  const now = Date.now();
  lastBalanceMutationEmail = cleanEmail;
  lastBalanceMutationAtMs = now;
  lastAuthoritativeBalance = newBalance;
  if (options?.isEarn) {
    const prevFloor =
      lastAuthoritativeEarnFloor &&
      lastAuthoritativeEarnFloor.email === cleanEmail &&
      lastAuthoritativeEarnFloor.expiresAtMs > now
        ? lastAuthoritativeEarnFloor.balance
        : 0;
    lastAuthoritativeEarnFloor = {
      email: cleanEmail,
      balance: Math.max(prevFloor, newBalance),
      expiresAtMs: now + EARN_REVERT_GUARD_MS,
    };
  } else {
    lastAuthoritativeEarnFloor = null;
  }

  // Drop ETag so the next sync fetches fresh server state rather than replaying a stale 304
  if (!activeEmail || activeEmail === cleanEmail) {
    lastEtag = null;
    if (lastSnapshot && normalizeEmail(lastSnapshot.email) === cleanEmail) {
      const nextProfile = lastSnapshot.profile
        ? {
            ...lastSnapshot.profile,
            balance: newBalance,
            ...(typeof options?.clicks === "number" && Number.isFinite(options.clicks)
              ? {
                  monetization_clicks: Math.max(
                    Number(lastSnapshot.profile.monetization_clicks || 0),
                    options.clicks
                  ),
                }
              : {}),
          }
        : lastSnapshot.profile;
      const nextWallet = lastSnapshot.wallet
        ? { ...lastSnapshot.wallet, balance: newBalance }
        : lastSnapshot.wallet;
      lastSnapshot = {
        ...lastSnapshot,
        ...(nextProfile ? { profile: nextProfile } : {}),
        ...(nextWallet ? { wallet: nextWallet } : {}),
      };
    }
  }
}

function computeFailureBackoffMs(retryAfterHeader: string | null): number {
  const expMs = Math.min(
    config.maxBackoffMs,
    config.baseIntervalMs * Math.pow(2, consecutiveFailures)
  );
  consecutiveFailures += 1;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, config.maxBackoffMs);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  return computeJitteredSyncDelayMs(expMs, config.jitterFraction, config.randomFn);
}

function notifySubscribers(payload: AppSyncPayload, status: 200 | 304, email: string): void {
  for (const sub of Array.from(subscribers.values())) {
    if (sub.email !== email) continue;
    try {
      sub.listener(payload, { status, email });
    } catch {
      // Isolate individual listener errors so fan-out always completes
    }
  }
}

function hasSubscribersForActiveEmail(): boolean {
  if (!activeEmail) return false;
  for (const sub of subscribers.values()) {
    if (sub.email === activeEmail) return true;
  }
  return false;
}

function scheduleNextPoll(explicitDelayMs?: number): void {
  cancelScheduledTimer();
  if (typeof window === "undefined") return;
  if (!hasSubscribersForActiveEmail()) return;
  if (isDocumentHidden()) return;

  const baseDelay =
    explicitDelayMs !== undefined
      ? Math.max(250, explicitDelayMs)
      : computeJitteredSyncDelayMs(config.baseIntervalMs, config.jitterFraction, config.randomFn);
  const backoffRemaining = nextAllowedAtMs > 0 ? Math.max(0, nextAllowedAtMs - Date.now()) : 0;
  const delayMs = Math.max(baseDelay, backoffRemaining);

  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!hasSubscribersForActiveEmail() || isDocumentHidden()) return;
    void triggerAppSyncNow().finally(() => {
      if (hasSubscribersForActiveEmail() && !isDocumentHidden()) {
        scheduleNextPoll();
      }
    });
  }, delayMs);
}

function onVisibilityChange(): void {
  if (isDocumentHidden()) {
    cancelScheduledTimer();
    return;
  }
  if (!hasSubscribersForActiveEmail()) return;
  const ageMs = lastSuccessAtMs > 0 ? Date.now() - lastSuccessAtMs : Infinity;
  const backoffRemaining = nextAllowedAtMs > 0 ? Math.max(0, nextAllowedAtMs - Date.now()) : 0;
  if (ageMs >= config.visibilityStaleMs && backoffRemaining <= 0) {
    // Small jittered debounce on tab wake so many tabs don't spike simultaneously
    const wakeJitterMs = Math.min(2_500, Math.round(config.randomFn() * 1_500));
    scheduleNextPoll(wakeJitterMs);
  } else {
    scheduleNextPoll();
  }
}

function onWindowFocus(): void {
  if (isDocumentHidden()) return;
  if (!hasSubscribersForActiveEmail()) return;
  const ageMs = lastSuccessAtMs > 0 ? Date.now() - lastSuccessAtMs : Infinity;
  const backoffRemaining = nextAllowedAtMs > 0 ? Math.max(0, nextAllowedAtMs - Date.now()) : 0;
  if (ageMs >= config.visibilityStaleMs && backoffRemaining <= 0) {
    const wakeJitterMs = Math.min(2_500, Math.round(config.randomFn() * 1_000));
    scheduleNextPoll(wakeJitterMs);
  }
}

function attachLifecycleListeners(): void {
  if (lifecycleListenersAttached) return;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", onWindowFocus);
  }
  lifecycleListenersAttached = true;
}

function detachLifecycleListeners(): void {
  if (!lifecycleListenersAttached) return;
  if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("focus", onWindowFocus);
  }
  lifecycleListenersAttached = false;
}

export async function triggerAppSyncNow(options?: {
  force?: boolean;
  bypassEtag?: boolean;
}): Promise<AppSyncPayload | null> {
  if (typeof window === "undefined") return null;
  if (!activeEmail) return null;

  const force = Boolean(options?.force);
  const bypassEtag = Boolean(options?.bypassEtag);

  if (!force && isDocumentHidden()) {
    return lastSnapshot;
  }

  if (!force && Date.now() < nextAllowedAtMs) {
    return lastSnapshot;
  }

  if (inFlightPromise && inFlightEmail === activeEmail) {
    return inFlightPromise;
  }

  const reqEmail = activeEmail;
  const reqGeneration = stateGeneration;
  const reqStartedAtMs = Date.now();
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  inFlightAbort = controller;
  inFlightEmail = reqEmail;

  let run: Promise<AppSyncPayload | null> | null = null;
  run = (async (): Promise<AppSyncPayload | null> => {
    try {
      const headers: Record<string, string> = {};
      if (!bypassEtag && lastEtag && reqEmail === activeEmail) {
        headers["If-None-Match"] = lastEtag;
      }
      const res = await fetch("/api/sync", {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers,
        ...(controller ? { signal: controller.signal } : {}),
      });

      // Ignore stale responses if viewer switched accounts or logged out mid-flight
      if (reqGeneration !== stateGeneration || reqEmail !== activeEmail) {
        return null;
      }

      if (res.status === 304) {
        consecutiveFailures = 0;
        nextAllowedAtMs = 0;
        lastSuccessAtMs = Date.now();
        const headerEtag = res.headers.get("etag");
        if (headerEtag) {
          lastEtag = headerEtag;
        }
        if (lastSnapshot) {
          notifySubscribers(lastSnapshot, 304, reqEmail);
        }
        return lastSnapshot;
      }

      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        const delayMs = computeFailureBackoffMs(res.headers.get("Retry-After"));
        nextAllowedAtMs = Date.now() + delayMs;
        return lastSnapshot;
      }

      if (res.status === 401 || res.status === 403) {
        // Stop hammering auth-rejected sessions until caller explicitly changes state
        nextAllowedAtMs = Date.now() + config.maxBackoffMs;
        cancelScheduledTimer();
        return null;
      }

      if (!res.ok) {
        const delayMs = computeFailureBackoffMs(res.headers.get("Retry-After"));
        nextAllowedAtMs = Date.now() + delayMs;
        return lastSnapshot;
      }

      const data = (await res.json().catch(() => null)) as AppSyncPayload | null;
      if (reqGeneration !== stateGeneration || reqEmail !== activeEmail) {
        return null;
      }
      if (!data || typeof data !== "object") {
        return lastSnapshot;
      }
      // Guard against any server/proxy cross-account response mismatch
      if (data.email && normalizeEmail(data.email) !== reqEmail) {
        return null;
      }

      consecutiveFailures = 0;
      nextAllowedAtMs = 0;
      lastSuccessAtMs = Date.now();

      // Prevent stale pre-mutation /api/sync responses or lagging read replicas from reverting a recent earn/tx balance
      let effectiveData: AppSyncPayload = data;
      const nowMs = Date.now();
      const staleByMutationTime =
        lastBalanceMutationEmail === reqEmail &&
        lastAuthoritativeBalance !== null &&
        reqStartedAtMs < lastBalanceMutationAtMs;
      const earnFloor =
        lastAuthoritativeEarnFloor &&
        lastAuthoritativeEarnFloor.email === reqEmail &&
        lastAuthoritativeEarnFloor.expiresAtMs > nowMs
          ? lastAuthoritativeEarnFloor.balance
          : null;

      if (effectiveData.profile && Number.isFinite(Number(effectiveData.profile.balance))) {
        const incomingBal = Number(effectiveData.profile.balance);
        if (staleByMutationTime && lastAuthoritativeBalance !== null) {
          effectiveData = {
            ...effectiveData,
            profile: { ...effectiveData.profile, balance: lastAuthoritativeBalance },
            ...(effectiveData.wallet
              ? { wallet: { ...effectiveData.wallet, balance: lastAuthoritativeBalance } }
              : {}),
          };
        } else if (earnFloor !== null && incomingBal < earnFloor) {
          effectiveData = {
            ...effectiveData,
            profile: { ...effectiveData.profile, balance: earnFloor },
            ...(effectiveData.wallet
              ? { wallet: { ...effectiveData.wallet, balance: earnFloor } }
              : {}),
          };
        }
      }

      const hasDegraded =
        Boolean(res.headers.get("x-sync-degraded")) ||
        (Array.isArray(effectiveData.degraded) && effectiveData.degraded.length > 0);
      const nextEtag = res.headers.get("etag");
      if (nextEtag && !hasDegraded && effectiveData === data) {
        lastEtag = nextEtag;
      }

      lastSnapshot = effectiveData;
      notifySubscribers(effectiveData, 200, reqEmail);
      return effectiveData;
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError") {
        return null;
      }
      if (reqGeneration !== stateGeneration || reqEmail !== activeEmail) {
        return null;
      }
      const delayMs = computeFailureBackoffMs(null);
      nextAllowedAtMs = Date.now() + delayMs;
      return lastSnapshot;
    } finally {
      if (inFlightPromise === run) {
        inFlightPromise = null;
        inFlightEmail = "";
        inFlightAbort = null;
      }
    }
  })();

  inFlightPromise = run;
  return run;
}

export function subscribeAppSync(
  email: string | null | undefined,
  listener: AppSyncListener,
  options?: { deliverCached?: boolean }
): () => void {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) {
    return () => {};
  }

  // Cross-account isolation (Rec #22): clear ETag/snapshot immediately on viewer email switch
  if (activeEmail && activeEmail !== cleanEmail) {
    resetAccountScopedState();
  }
  activeEmail = cleanEmail;

  const id = nextSubscriberId++;
  subscribers.set(id, { id, email: cleanEmail, listener });
  attachLifecycleListeners();

  // Immediately deliver cached snapshot for this exact email if caller wants instant hydration
  if (options?.deliverCached !== false && lastSnapshot && lastSnapshot.email === cleanEmail) {
    try {
      listener(lastSnapshot, { status: 304, email: cleanEmail });
    } catch {}
  }

  // Schedule a single jittered initial sync if none is already pending or in flight
  if (pollTimer === null && !inFlightPromise && !isDocumentHidden()) {
    const initialDelay = lastSuccessAtMs > 0
      ? computeJitteredSyncDelayMs(config.baseIntervalMs, config.jitterFraction, config.randomFn)
      : Math.max(0, config.initialDelayMs);
    scheduleNextPoll(initialDelay);
  }

  return () => {
    subscribers.delete(id);
    if (!hasSubscribersForActiveEmail()) {
      cancelScheduledTimer();
    }
    if (subscribers.size === 0) {
      detachLifecycleListeners();
      // Keep activeEmail/lastEtag cached across quick tab remounts for same user;
      // logout or email change explicitly wipes via clearClientSyncState().
    }
  };
}

export function clearClientSyncState(): void {
  subscribers.clear();
  detachLifecycleListeners();
  activeEmail = "";
  resetAccountScopedState();
}

export function getClientSyncDebugState(): {
  activeEmail: string;
  subscriberCount: number;
  lastEtag: string | null;
  lastSuccessAtMs: number;
  consecutiveFailures: number;
  nextAllowedAtMs: number;
  hasScheduledTimer: boolean;
  isInFlight: boolean;
} {
  return {
    activeEmail,
    subscriberCount: subscribers.size,
    lastEtag,
    lastSuccessAtMs,
    consecutiveFailures,
    nextAllowedAtMs,
    hasScheduledTimer: pollTimer !== null,
    isInFlight: inFlightPromise !== null,
  };
}

/**
 * Test-only helper to tune intervals/RNG without touching production defaults.
 */
export function __configureClientSyncForTests(
  overrides: Partial<CoordinatorConfig> | null
): void {
  config = overrides ? { ...defaultConfig, ...overrides } : { ...defaultConfig };
}
