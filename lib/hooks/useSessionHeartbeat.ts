"use client";

import { useEffect, useRef } from "react";
import { performGlobalLogout } from "@/lib/utils/clientLogout";

const FLUSH_INTERVAL_MS = 120_000; // 2 min client flush; server further buffers in Redis for 5 min
const IDLE_CHECK_INTERVAL_MS = 15_000;
const ACTIVITY_WRITE_THROTTLE_MS = 15_000;
export const WEB_INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
export const LAST_WEB_ACTIVITY_STORAGE_KEY = "paayh_last_web_activity_at";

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
 * and enforces the 1-hour web inactivity sign-out policy synced across tabs.
 */
export function useSessionHeartbeat(enabled: boolean): void {
  const activeSecondsRef = useRef(0);
  const pendingClicksRef = useRef(0);
  const lastTickRef = useRef<number>(Date.now());
  const lastActivityWriteRef = useRef<number>(0);
  const loggingOutRef = useRef(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const initNow = Date.now();
    lastTickRef.current = initNow;
    loggingOutRef.current = false;

    const existingLast = readLastActivityMs(initNow);
    if (initNow - existingLast >= WEB_INACTIVITY_TIMEOUT_MS) {
      loggingOutRef.current = true;
      void performGlobalLogout("/?reason=inactive");
      return;
    }
    writeLastActivityMs(initNow);
    lastActivityWriteRef.current = initNow;

    const forceSignOutForIdle = (reason: "inactive" | "expired" | "revoked") => {
      if (loggingOutRef.current) return;
      loggingOutRef.current = true;
      void performGlobalLogout(`/?reason=${reason}`);
    };

    const markActivity = () => {
      const now = Date.now();
      const stored = readLastActivityMs(now);
      if (now - stored >= WEB_INACTIVITY_TIMEOUT_MS) {
        forceSignOutForIdle("inactive");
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
      if (now - stored >= WEB_INACTIVITY_TIMEOUT_MS) {
        forceSignOutForIdle("inactive");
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
          if (res.status === 401) {
            const json = await res.json().catch(() => ({}));
            const code = String(json?.code || "");
            if (code === "SESSION_INACTIVE") forceSignOutForIdle("inactive");
            else if (code === "SESSION_EXPIRED") forceSignOutForIdle("expired");
            else forceSignOutForIdle("revoked");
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
  }, [enabled]);
}
