"use client";

const PRESERVED_LOCAL_KEYS = new Set([
  "theme",
  "paayh_theme",
  "paayh_language",
  "paayh_language_interest",
  "paayh_last_member_count_v1",
  "paayh_last_web_activity_at",
  "paayh_last_web_activity_session",
]);

export interface WebStorageEstimate {
  localStorageBytes: number;
  sessionStorageBytes: number;
  cacheBytes: number;
  cacheEntries: number;
  totalBytes: number;
  formattedTotal: string;
}

export function formatStorageBytes(bytes: number): string {
  const safe = Math.max(0, Math.round(Number(bytes) || 0));
  if (safe < 1024) return `${safe} B`;
  const kb = safe / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function measureSessionStorageBytes(): number {
  if (typeof window === "undefined" || !window.sessionStorage) return 0;
  let bytes = 0;
  try {
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      if (!k || k === "paayh_active_tab") continue;
      const v = window.sessionStorage.getItem(k) || "";
      bytes += (k.length + v.length) * 2;
    }
  } catch {
    return 0;
  }
  return bytes;
}

export async function measureWebCacheUsage(): Promise<WebStorageEstimate> {
  if (typeof window === "undefined") {
    return {
      localStorageBytes: 0,
      sessionStorageBytes: 0,
      cacheBytes: 0,
      cacheEntries: 0,
      totalBytes: 0,
      formattedTotal: "0 B",
    };
  }
  let localBytes = 0;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || PRESERVED_LOCAL_KEYS.has(k)) continue;
      const v = window.localStorage.getItem(k) || "";
      localBytes += (k.length + v.length) * 2;
    }
  } catch {}
  const sessionBytes = measureSessionStorageBytes();

  let cacheEntries = 0;
  let cacheBytes = 0;
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const names = await caches.keys();
      cacheEntries = names.length;
      for (const name of names.slice(0, 12)) {
        try {
          const cache = await caches.open(name);
          const keys = await cache.keys();
          for (const req of keys.slice(0, 40)) {
            const resp = await cache.match(req);
            if (!resp) continue;
            const lenHdr = Number(resp.headers.get("content-length") || 0);
            if (lenHdr > 0) {
              cacheBytes += lenHdr;
            } else {
              const blob = await resp.clone().blob().catch(() => null);
              if (blob) cacheBytes += blob.size;
            }
          }
        } catch {}
      }
    }
    if (cacheBytes === 0 && typeof navigator !== "undefined" && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === "number" && est.usage > 0) {
        cacheBytes = est.usage;
      }
    }
  } catch {}

  const totalBytes = Math.max(localBytes + sessionBytes + cacheBytes, 0);
  return {
    localStorageBytes: localBytes,
    sessionStorageBytes: sessionBytes,
    cacheBytes,
    cacheEntries,
    totalBytes,
    formattedTotal: formatStorageBytes(totalBytes),
  };
}

/**
 * Safely clears non-auth local/session/CacheStorage caches while preserving
 * the user's session, device ID cookie, theme preference, and language choice.
 */
export async function clearNonAuthWebCaches(): Promise<{
  removedLocalKeys: number;
  removedSessionKeys: number;
  removedCaches: number;
}> {
  if (typeof window === "undefined") {
    return { removedLocalKeys: 0, removedSessionKeys: 0, removedCaches: 0 };
  }

  let removedLocalKeys = 0;
  let removedSessionKeys = 0;
  let removedCaches = 0;

  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || PRESERVED_LOCAL_KEYS.has(k)) continue;
      toRemove.push(k);
    }
    toRemove.forEach((k) => window.localStorage.removeItem(k));
    removedLocalKeys = toRemove.length;
  } catch {}

  try {
    const preservedActiveTab = window.sessionStorage.getItem("paayh_active_tab");
    removedSessionKeys = Math.max(
      0,
      window.sessionStorage.length - (preservedActiveTab ? 1 : 0)
    );
    window.sessionStorage.clear();
    if (preservedActiveTab) {
      window.sessionStorage.setItem("paayh_active_tab", preservedActiveTab);
    }
  } catch {}

  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
      removedCaches = names.length;
    }
  } catch {}

  return { removedLocalKeys, removedSessionKeys, removedCaches };
}
