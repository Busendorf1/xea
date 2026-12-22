"use client";

import { clearWebBookmarkClientCache } from "@/lib/hooks/useBookmarks";

const PRESERVED_LOCAL_KEYS = new Set(["theme", "paayh_theme", "paayh_last_member_count_v1"]);

const KNOWN_APP_COOKIES = [
  "paayh_active_tab",
  "paayh_edit_ad_id",
  "paayh_statement_cache",
  "xea_session",
  "auth0.is.authenticated",
];

function expireCookieEverywhere(name: string): void {
  const expired = "expires=Thu, 01 Jan 1970 00:00:00 GMT; max-age=0";
  document.cookie = `${name}=; path=/; ${expired}`;
  try {
    const host = window.location.hostname;
    if (host && host !== "localhost" && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      document.cookie = `${name}=; path=/; domain=${host}; ${expired}`;
      const parts = host.split(".");
      if (parts.length >= 2) {
        const rootDomain = `.${parts.slice(-2).join(".")}`;
        document.cookie = `${name}=; path=/; domain=${rootDomain}; ${expired}`;
      }
    }
  } catch {
    // ignore domain cookie errors
  }
}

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
    const names = new Set<string>(KNOWN_APP_COOKIES);
    for (const raw of existingCookies) {
      const idx = raw.indexOf("=");
      const name = (idx >= 0 ? raw.slice(0, idx) : raw).trim();
      if (name) names.add(name);
    }
    names.forEach((name) => expireCookieEverywhere(name));
  } catch {
    // ignore cookie errors
  }
}

/**
 * Triggers server-side global multi-device revocation (POST /auth/logout), clears all
 * client caches/storage/cookies, and replaces location with /auth/logout to finish Auth0 sign-out.
 */
export async function performGlobalLogout(returnTo: string = "/"): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    await fetch("/auth/logout", {
      method: "POST",
      credentials: "include",
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
  } catch {
    // Proceed with client wipe & redirect regardless
  }
  clearClientAuthCaches();
  const safeReturnTo = returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : "/";
  window.location.replace(`/auth/logout?returnTo=${encodeURIComponent(safeReturnTo)}`);
}
