import { hashHighlightViewerEmail } from "@/lib/highlights/highlightClientCache";
import { decodeSharedAdParam } from "@/lib/utils/adShare";

export const HIGHLIGHT_IMPRESSION_PREFIX = "hl_impression_";
export const FEED_HL_EXPOSURE_LEGACY_KEY = "paayh_feed_hl_exposure_24h_v1";
export const MONETIZE_CACHE_LEGACY_KEY = "paayh_monetize_cache";
export const MONETIZE_CACHE_V2_LEGACY_KEY = "paayh_monetize_cache_v2";
export const LOCATION_SKIPPED_LEGACY_KEY = "paayh_location_skipped";
export const MANUAL_LOCATION_PENDING_LEGACY_KEY = "paayh_manual_location_pending";
export const INACTIVITY_DISMISSED_LEGACY_KEY = "paayh_inactivity_dismissed";
export const SHARED_AD_ID_KEY = "sharedAdId";
export const SHARED_AD_TTL_MS = 15 * 60 * 1000;

const inMemoryAuthCacheClearers = new Set<() => void>();

export function registerInMemoryAuthCacheClearer(fn: () => void): void {
  inMemoryAuthCacheClearers.add(fn);
}

export function runInMemoryAuthCacheClearers(): void {
  for (const fn of inMemoryAuthCacheClearers) {
    try {
      fn();
    } catch {
      // Ignore in-memory reset errors
    }
  }
}

/**
 * Reuse Rec #21's deterministic dual 32-bit FNV-1a hex email hash so raw PII
 * emails are never exposed in client storage key names.
 */
export function hashViewerEmailForStorage(email?: string | null): string {
  return hashHighlightViewerEmail(email);
}

export function getScopedStorageKey(baseKey: string, email?: string | null): string {
  return `${baseKey}:${hashViewerEmailForStorage(email)}`;
}

export function getHighlightImpressionKey(highlightId: string, email?: string | null): string {
  const safeId = String(highlightId || "").trim();
  return `${HIGHLIGHT_IMPRESSION_PREFIX}${safeId}:${hashViewerEmailForStorage(email)}`;
}

export function getFeedHighlightExposureKey(email?: string | null): string {
  return getScopedStorageKey(FEED_HL_EXPOSURE_LEGACY_KEY, email);
}

export function getMonetizeCacheKey(email?: string | null): string {
  return getScopedStorageKey(MONETIZE_CACHE_V2_LEGACY_KEY, email);
}

export function getLocationSkippedKey(email?: string | null): string {
  return getScopedStorageKey(LOCATION_SKIPPED_LEGACY_KEY, email);
}

export function getManualLocationPendingKey(email?: string | null): string {
  return getScopedStorageKey(MANUAL_LOCATION_PENDING_LEGACY_KEY, email);
}

export function getInactivityDismissedKey(email?: string | null): string {
  return getScopedStorageKey(INACTIVITY_DISMISSED_LEGACY_KEY, email);
}

function safeGetStorage(kind: "local" | "session"): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return kind === "local" ? window.localStorage || null : window.sessionStorage || null;
  } catch {
    return null;
  }
}

export function removeLegacyMonetizeCacheKeys(): void {
  for (const kind of ["local", "session"] as const) {
    const store = safeGetStorage(kind);
    if (!store) continue;
    try {
      store.removeItem(MONETIZE_CACHE_LEGACY_KEY);
      store.removeItem(MONETIZE_CACHE_V2_LEGACY_KEY);
    } catch {}
  }
}

export function readLocationSkippedForViewer(email?: string | null): boolean {
  const store = safeGetStorage("session");
  if (!store) return false;
  try {
    // Always discard legacy unscoped flag so a prior account's skip never bleeds in
    store.removeItem(LOCATION_SKIPPED_LEGACY_KEY);
    if (!email || !String(email).trim()) return false;
    return store.getItem(getLocationSkippedKey(email)) === "true";
  } catch {
    return false;
  }
}

export function setLocationSkippedForViewer(email: string | null | undefined, skipped: boolean): void {
  const store = safeGetStorage("session");
  if (!store) return;
  try {
    store.removeItem(LOCATION_SKIPPED_LEGACY_KEY);
    const key = getLocationSkippedKey(email);
    if (skipped && email && String(email).trim()) {
      store.setItem(key, "true");
    } else {
      store.removeItem(key);
    }
  } catch {}
}

export function readManualLocationPendingForViewer(email?: string | null): boolean {
  const store = safeGetStorage("local");
  if (!store) return false;
  try {
    // Discard legacy unscoped key so a prior account's manual selection never bleeds across users
    store.removeItem(MANUAL_LOCATION_PENDING_LEGACY_KEY);
    if (!email || !String(email).trim()) return false;
    return store.getItem(getManualLocationPendingKey(email)) === "true";
  } catch {
    return false;
  }
}

export function setManualLocationPendingForViewer(
  email: string | null | undefined,
  pending: boolean
): void {
  const store = safeGetStorage("local");
  if (!store) return;
  try {
    store.removeItem(MANUAL_LOCATION_PENDING_LEGACY_KEY);
    if (!email || !String(email).trim()) return;
    const key = getManualLocationPendingKey(email);
    if (pending) {
      store.setItem(key, "true");
    } else {
      store.removeItem(key);
    }
  } catch {}
}

export function readInactivityDismissedForViewer(email?: string | null): boolean {
  const store = safeGetStorage("session");
  if (!store) return false;
  try {
    store.removeItem(INACTIVITY_DISMISSED_LEGACY_KEY);
    if (!email || !String(email).trim()) return false;
    return store.getItem(getInactivityDismissedKey(email)) === "true";
  } catch {
    return false;
  }
}

export function setInactivityDismissedForViewer(
  email: string | null | undefined,
  dismissed: boolean
): void {
  const store = safeGetStorage("session");
  if (!store) return;
  try {
    store.removeItem(INACTIVITY_DISMISSED_LEGACY_KEY);
    const key = getInactivityDismissedKey(email);
    if (dismissed && email && String(email).trim()) {
      store.setItem(key, "true");
    } else {
      store.removeItem(key);
    }
  } catch {}
}

interface PendingSharedAdEnvelope {
  id: string;
  ts: number;
  scope?: string;
}

/**
 * Stores a pending shared ad handoff with a short 15-minute TTL.
 * Intentionally allows an unscoped envelope when set *before* login on a public
 * `/ad/[id]` link so the unauthenticated -> login -> `/logged-in` flow keeps working,
 * while scoping to the viewer email hash when authenticated and expiring stale entries.
 */
export function writePendingSharedAdId(rawId: string | null | undefined, email?: string | null): void {
  const store = safeGetStorage("local");
  if (!store) return;
  const decoded = decodeSharedAdParam(rawId);
  if (!decoded) return;
  try {
    const envelope: PendingSharedAdEnvelope = {
      id: decoded,
      ts: Date.now(),
      ...(email && String(email).trim() ? { scope: hashViewerEmailForStorage(email) } : {}),
    };
    store.setItem(SHARED_AD_ID_KEY, JSON.stringify(envelope));
  } catch {}
}

export function readPendingSharedAdId(
  email?: string | null,
  nowMs: number = Date.now()
): string | null {
  const store = safeGetStorage("local");
  if (!store) return null;
  try {
    const raw = store.getItem(SHARED_AD_ID_KEY);
    if (!raw) return null;

    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) {
      // Legacy unscoped string without TTL: discard to prevent stale cross-account redirect hijacks
      store.removeItem(SHARED_AD_ID_KEY);
      return null;
    }

    const parsed = JSON.parse(trimmed) as Partial<PendingSharedAdEnvelope>;
    const ts = Number(parsed?.ts || 0);
    if (!parsed?.id || !Number.isFinite(ts) || ts <= 0 || ts > nowMs + 60_000 || nowMs - ts > SHARED_AD_TTL_MS) {
      store.removeItem(SHARED_AD_ID_KEY);
      return null;
    }

    if (parsed.scope) {
      if (!email || !String(email).trim()) {
        return null;
      }
      if (parsed.scope !== hashViewerEmailForStorage(email)) {
        store.removeItem(SHARED_AD_ID_KEY);
        return null;
      }
    }

    const decoded = decodeSharedAdParam(String(parsed.id));
    if (!decoded) {
      store.removeItem(SHARED_AD_ID_KEY);
      return null;
    }
    return decoded;
  } catch {
    try {
      store.removeItem(SHARED_AD_ID_KEY);
    } catch {}
    return null;
  }
}

export function clearPendingSharedAdId(): void {
  for (const kind of ["local", "session"] as const) {
    const store = safeGetStorage(kind);
    if (!store) continue;
    try {
      store.removeItem(SHARED_AD_ID_KEY);
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith(`${SHARED_AD_ID_KEY}:`)) toRemove.push(k);
      }
      toRemove.forEach((k) => store.removeItem(k));
    } catch {}
  }
}

/**
 * Wipes all Rec #22 legacy unscoped keys and scoped keys across localStorage & sessionStorage.
 * If `email` is omitted, clears entries for ALL viewer hashes (safe for logout / account switch).
 */
export function clearScopedAndLegacyUserStorage(email?: string | null): void {
  const targetSuffix = email && String(email).trim() ? `:${hashViewerEmailForStorage(email)}` : null;

  const exactLegacyKeys = new Set<string>([
    FEED_HL_EXPOSURE_LEGACY_KEY,
    MONETIZE_CACHE_LEGACY_KEY,
    MONETIZE_CACHE_V2_LEGACY_KEY,
    LOCATION_SKIPPED_LEGACY_KEY,
    MANUAL_LOCATION_PENDING_LEGACY_KEY,
    INACTIVITY_DISMISSED_LEGACY_KEY,
    SHARED_AD_ID_KEY,
  ]);

  const scopedPrefixes = [
    `${FEED_HL_EXPOSURE_LEGACY_KEY}:`,
    `${MONETIZE_CACHE_V2_LEGACY_KEY}:`,
    `${MONETIZE_CACHE_LEGACY_KEY}:`,
    `${LOCATION_SKIPPED_LEGACY_KEY}:`,
    `${MANUAL_LOCATION_PENDING_LEGACY_KEY}:`,
    `${INACTIVITY_DISMISSED_LEGACY_KEY}:`,
    `${SHARED_AD_ID_KEY}:`,
    HIGHLIGHT_IMPRESSION_PREFIX,
  ];

  for (const kind of ["local", "session"] as const) {
    const store = safeGetStorage(kind);
    if (!store) continue;
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key) continue;
        if (exactLegacyKeys.has(key)) {
          toRemove.push(key);
          continue;
        }
        const matchesPrefix = scopedPrefixes.some((p) => key.startsWith(p));
        if (!matchesPrefix) continue;

        if (!targetSuffix) {
          toRemove.push(key);
        } else if (key.startsWith(HIGHLIGHT_IMPRESSION_PREFIX)) {
          // Remove matching viewer hash entries AND legacy unscoped `hl_impression_<id>` entries (no `:`)
          if (key.endsWith(targetSuffix) || !key.includes(":")) {
            toRemove.push(key);
          }
        } else if (key.endsWith(targetSuffix)) {
          toRemove.push(key);
        }
      }
      toRemove.forEach((k) => store.removeItem(k));
    } catch {
      // Ignore storage access errors in private/restricted browsers
    }
  }

  runInMemoryAuthCacheClearers();
}
