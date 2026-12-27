"use client";

import { clearWebBookmarkClientCache } from "@/lib/hooks/useBookmarks";
import { clearHighlightsClientCache } from "@/lib/highlights/highlightClientCache";
import { clearClientSyncState } from "@/lib/sync/clientSyncCoordinator";
import { clearScopedAndLegacyUserStorage } from "@/lib/utils/scopedClientStorage";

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
    clearClientSyncState();
  } catch {
    // ignore app sync coordinator reset errors
  }

  try {
    clearWebBookmarkClientCache();
  } catch {
    // ignore in-memory bookmark reset errors
  }

  try {
    clearHighlightsClientCache();
  } catch {
    // ignore scoped highlight cache reset errors
  }

  try {
    clearScopedAndLegacyUserStorage();
  } catch {
    // ignore scoped client storage reset errors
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

export type LogoutScope = "device" | "global";
export type LogoutEndReason = "signout" | "expired_24h" | "inactive_1h" | "revoked";

export function mapSessionCodeToLogoutReason(code?: unknown): LogoutEndReason {
  const clean = String(code || "").toUpperCase().trim();
  if (clean === "SESSION_EXPIRED") return "expired_24h";
  if (clean === "SESSION_INACTIVE") return "inactive_1h";
  if (clean === "SESSION_REVOKED") return "revoked";
  return "signout";
}

async function performScopedLogout(options: {
  scope: LogoutScope;
  reason: LogoutEndReason;
  returnTo?: string;
}): Promise<void> {
  if (typeof window === "undefined") return;
  const scope: LogoutScope = options.scope === "device" ? "device" : "global";
  const reason: LogoutEndReason = options.reason || "signout";
  const rawReturnTo = options.returnTo ?? "/";
  const safeReturnTo =
    rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") ? rawReturnTo : "/";
  const qs =
    scope === "device"
      ? `?scope=device&reason=${encodeURIComponent(reason)}`
      : "";
  let directLogoutUrl: string | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`/auth/logout${qs}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, reason, returnTo: safeReturnTo }),
      credentials: "include",
      signal: controller.signal,
    }).catch(() => null);
    clearTimeout(timer);
    if (res?.ok) {
      const data = await res.json().catch(() => null);
      const candidate = typeof data?.logoutUrl === "string" ? data.logoutUrl.trim() : "";
      if (candidate) {
        try {
          const parsed = new URL(candidate, window.location.origin);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            directLogoutUrl = parsed.toString();
          }
        } catch {
          directLogoutUrl = null;
        }
      }
    }
  } catch {
    // Proceed with client wipe & fallback redirect below
  }
  clearClientAuthCaches();
  if (directLogoutUrl) {
    // Single round-trip: POST /auth/logout already revoked session & cleared cookies; go straight to Auth0 logout / returnTo
    window.location.replace(directLogoutUrl);
    return;
  }
  const redirectParams = new URLSearchParams();
  if (scope === "device") {
    redirectParams.set("scope", "device");
    redirectParams.set("reason", reason);
  }
  redirectParams.set("returnTo", safeReturnTo);
  window.location.replace(`/auth/logout?${redirectParams.toString()}`);
}

/**
 * Triggers single-device logout (POST /auth/logout?scope=device), clears all local
 * client caches/storage/cookies, and replaces location with /auth/logout?scope=device
 * so only the current browser session ends without logging out other devices.
 */
export async function performDeviceLogout(
  returnTo: string = "/",
  reason: LogoutEndReason = "signout"
): Promise<void> {
  return performScopedLogout({ scope: "device", reason, returnTo });
}

/**
 * Triggers server-side global multi-device revocation (POST /auth/logout), clears all
 * client caches/storage/cookies, and replaces location with /auth/logout to finish Auth0 sign-out.
 */
export async function performGlobalLogout(returnTo: string = "/"): Promise<void> {
  return performScopedLogout({ scope: "global", reason: "signout", returnTo });
}
