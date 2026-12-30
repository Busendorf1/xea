"use client";

import { useEffect, useRef } from "react";
import { performDeviceLogout } from "@/lib/utils/clientLogout";

const FLUSH_INTERVAL_MS = 120_000; // 2 min client flush; server further buffers in Redis for 5 min
const IDLE_CHECK_INTERVAL_MS = 15_000;
const ACTIVITY_WRITE_THROTTLE_MS = 15_000;
export const WEB_INACTIVITY_TIMEOUT_MS = 24 * 60 * 60 * 1000; // Full 24 hours — do not end session mid-use
export const LAST_WEB_ACTIVITY_STORAGE_KEY = "paayh_last_web_activity_at";
export const LAST_WEB_ACTIVITY_SESSION_KEY = "paayh_last_web_activity_session";
export const LAST_WEB_SESSION_START_KEY = "paayh_web_session_started_at";
export const FRESH_LOGIN_COOKIE_NAME = "paayh_fresh_login";

function readAndConsumeFreshLoginCookie(): boolean {
  try {
    const cookieStr = document.cookie || "";
    const match = cookieStr.match(/(?:^|;\s*)paayh_fresh_login=([^;]+)/);
    if (!match?.[1]) return false;
    document.cookie = `${FRESH_LOGIN_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax`;
    return true;
  } catch {
    return false;
  }
}

function readStoredSessionMarker(): string | null {
  try {
    return window.localStorage.getItem(LAST_WEB_ACTIVITY_SESSION_KEY);
  } catch {
    return null;
  }
}

function writeStoredSessionMarker(marker: string): void {
  try {
    window.localStorage.setItem(LAST_WEB_ACTIVITY_SESSION_KEY, marker);
  } catch {}
}

function readStoredSessionStartMs(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_WEB_SESSION_START_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {}
  return null;
}

function writeStoredSessionStartMs(nowMs: number): void {
  try {
    window.localStorage.setItem(LAST_WEB_SESSION_START_KEY, String(nowMs));
  } catch {}
}

function readLastActivityMs(fallback: number): number {
  try {
    const raw = window.localStorage.getItem(LAST_WEB_ACTIVITY_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {}
  return fallback;
}

function writeLastActivityMs(nowMs: number): void {
  try {
    window.localStorage.setItem(LAST_WEB_ACTIVITY_STORAGE_KEY, String(nowMs));
  } catch {}
}

/**
 * Tracks active visible session seconds and click deltas for Session History,
 * and enforces the full 24-hour session expiry policy synced across tabs.
 */
export function useSessionHeartbeat(enabled: boolean, sessionLoginAtMs?: number | null): void {
  const activeSecondsRef = useRef(0);
  const pendingClicksRef = useRef(0);
  const lastTickRef = useRef<number>(Date.now());
  const lastActivityWriteRef = useRef<number>(0);
  const loggingOutRef = useRef(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let cancelled = false;
    let sessionStartReady = true;
    const initNow = Date.now();
    lastTickRef.current = initNow;
    loggingOutRef.current = false;

    const validLoginAtMs =
      typeof sessionLoginAtMs === "number" &&
      Number.isFinite(sessionLoginAtMs) &&
      sessionLoginAtMs > 0
        ? Math.floor(sessionLoginAtMs)
        : null;
    const freshLoginCookie = readAndConsumeFreshLoginCookie();
    const storedMarker = readStoredSessionMarker();
    const storedSessionStart = readStoredSessionStartMs();
    const loginMarker = validLoginAtMs ? String(validLoginAtMs) : null;
    const existingLast = readLastActivityMs(initNow);
    const isNewSession =
      freshLoginCookie ||
      Boolean(loginMarker && storedMarker && storedMarker !== loginMarker) ||
      Boolean(validLoginAtMs && existingLast < validLoginAtMs);

    // Track the actual app-session start time separately from SSO auth_time so a fresh
    // SSO login with an older id_token.auth_time (>24h ago) is never kicked out 15s later.
    let sessionStartMs = initNow;

    if (isNewSession) {
      // Fresh login starts a clean activity clock — never log the user back out
      // using a stale timestamp left behind by a previously expired session.
      sessionStartMs = initNow;
      writeLastActivityMs(initNow);
      writeStoredSessionStartMs(initNow);
      if (loginMarker) writeStoredSessionMarker(loginMarker);
      else writeStoredSessionMarker(String(initNow));
      lastActivityWriteRef.current = initNow;

      // Register the fresh session row immediately in user_sessions before treating
      // heartbeat 401 responses as a revoked/expired session.
      sessionStartReady = false;
      fetch("/api/profile/sessions?limit=1", {
        method: "GET",
        headers: { "x-session-start": "1" },
        credentials: "same-origin",
        cache: "no-store",
      })
        .catch(() => {})
        .finally(() => {
          sessionStartReady = true;
        });
    } else {
      sessionStartMs =
        storedSessionStart ??
        (validLoginAtMs && initNow - validLoginAtMs < WEB_INACTIVITY_TIMEOUT_MS
          ? validLoginAtMs
          : existingLast);
      if (
        initNow - sessionStartMs >= WEB_INACTIVITY_TIMEOUT_MS ||
        initNow - existingLast >= WEB_INACTIVITY_TIMEOUT_MS
      ) {
        loggingOutRef.current = true;
        void performDeviceLogout("/?reason=expired", "expired_24h");
        return;
      }
      writeLastActivityMs(initNow);
      if (!storedSessionStart) writeStoredSessionStartMs(sessionStartMs);
      if (loginMarker && !storedMarker) writeStoredSessionMarker(loginMarker);
      lastActivityWriteRef.current = initNow;
    }

    const forceSignOutForIdle = (reason: "inactive" | "expired" | "revoked") => {
      if (loggingOutRef.current) return;
      loggingOutRef.current = true;
      const endReason =
        reason === "inactive" || reason === "expired"
          ? "expired_24h"
          : "revoked";
      const targetReason = reason === "inactive" ? "expired" : reason;
      void performDeviceLogout(`/?reason=${targetReason}`, endReason);
    };

    const markActivity = () => {
      const now = Date.now();
      const stored = readLastActivityMs(now);
      if (
        now - sessionStartMs >= WEB_INACTIVITY_TIMEOUT_MS ||
        now - stored >= WEB_INACTIVITY_TIMEOUT_MS
      ) {
        forceSignOutForIdle("expired");
        return;
      }
      if (now - lastActivityWriteRef.current >= ACTIVITY_WRITE_THROTTLE_MS) {
        lastActivityWriteRef.current = now;
        writeLastActivityMs(now);
      }
    };

    const checkIdle = () => {
      const now = Date.now();
      const stored = readLastActivityMs(lastActivityWriteRef.current || now);
      if (
        now - sessionStartMs >= WEB_INACTIVITY_TIMEOUT_MS ||
        now - stored >= WEB_INACTIVITY_TIMEOUT_MS
      ) {
        forceSignOutForIdle("expired");
      }
    };

    const accumulateVisibleSeconds = () => {
      const now = Date.now();
      const elapsedSec = Math.max(0, Math.round((now - lastTickRef.current) / 1000));
      lastTickRef.current = now;
      if (document.visibilityState === "visible") {
        activeSecondsRef.current += Math.min(elapsedSec, 120);
      }
    };

    const flush = (useBeacon = false) => {
      if (loggingOutRef.current) return;
      accumulateVisibleSeconds();
      const secondsDelta = Math.min(300, Math.floor(activeSecondsRef.current));
      const clicksDelta = Math.min(50, Math.floor(pendingClicksRef.current));
      if (secondsDelta <= 0 && clicksDelta <= 0) return;

      activeSecondsRef.current = Math.max(0, activeSecondsRef.current - secondsDelta);
      pendingClicksRef.current = Math.max(0, pendingClicksRef.current - clicksDelta);

      const body = JSON.stringify({ secondsDelta, clicksDelta });
      if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        try {
          const blob = new Blob([body], { type: "application/json" });
          navigator.sendBeacon("/api/profile/session-history", blob);
          return;
        } catch {}
      }

      fetch("/api/profile/session-history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: useBeacon,
        body,
      })
        .then(async (res) => {
          if (cancelled || loggingOutRef.current || !sessionStartReady) return;
          if (res.status === 401) {
            const json = await res.json().catch(() => ({}));
            if (cancelled || loggingOutRef.current) return;
            const code = String(json?.code || "");
            if (code === "SESSION_INACTIVE") forceSignOutForIdle("inactive");
            else if (code === "SESSION_EXPIRED") forceSignOutForIdle("expired");
            else if (code === "SESSION_REVOKED") forceSignOutForIdle("revoked");
          }
        })
        .catch(() => {});
    };

    const onClickIncrement = (e: Event) => {
      markActivity();
      const delta = Number((e as CustomEvent)?.detail?.delta ?? 1);
      if (Number.isFinite(delta) && delta > 0) {
        pendingClicksRef.current += Math.min(10, Math.floor(delta));
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flush(true);
      } else {
        lastTickRef.current = Date.now();
        checkIdle();
      }
    };

    const onFocus = () => checkIdle();
    const onBeforeUnload = () => flush(true);

    const flushInterval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        flush(false);
      } else {
        lastTickRef.current = Date.now();
      }
    }, FLUSH_INTERVAL_MS);

    const idleInterval = window.setInterval(checkIdle, IDLE_CHECK_INTERVAL_MS);

    const activityEvents: Array<keyof WindowEventMap> = [
      "mousemove",
      "mousedown",
      "keydown",
      "scroll",
      "touchstart",
      "pointerdown",
    ];
    for (const ev of activityEvents) {
      window.addEventListener(ev, markActivity, { passive: true });
    }
    window.addEventListener("xea:click-increment", onClickIncrement);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onBeforeUnload);

    return () => {
      cancelled = true;
      window.clearInterval(flushInterval);
      window.clearInterval(idleInterval);
      for (const ev of activityEvents) {
        window.removeEventListener(ev, markActivity);
      }
      window.removeEventListener("xea:click-increment", onClickIncrement);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onBeforeUnload);
      flush(true);
    };
  }, [enabled, sessionLoginAtMs]);
}
