"use client";

import { clearWebBookmarkClientCache } from "@/lib/hooks/useBookmarks";

const PRESERVED_LOCAL_KEYS = new Set(["theme", "paayh_theme", "paayh_last_member_count_v1"]);

export function clearClientAuthCaches(): void {
  if (typeof window === "undefined") return;

  try {
    clearWebBookmarkClientCache();
  } catch {
    // ignore in-memory bookmark reset errors
  }

  try {
    sessionStorage.clear();
  } catch {
    // ignore storage errors
  }

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || PRESERVED_LOCAL_KEYS.has(key)) continue;
      keysToRemove.push(key);
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore storage errors
  }

  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      caches
        .keys()
        .then((names) => Promise.all(names.map((n) => caches.delete(n))))
        .catch(() => {});
    }
  } catch {
    // ignore CacheStorage errors
  }

  try {
    const existingCookies = document.cookie ? document.cookie.split(";") : [];
    for (const raw of existingCookies) {
      const name = raw.split("=")[0]?.trim();
      if (name) {
        document.cookie = `${name}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
      }
    }
    document.cookie = "paayh_active_tab=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    document.cookie = "xea_session=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  } catch {
    // ignore cookie errors
  }
}
