"use client";

import { useSyncExternalStore } from "react";

/**
 * Global single-active-ad focus lock for the feed.
 * When a user taps a glassmorphic-blurred ad to reveal it and start its 20s
 * countdown timer, no other earnable ad can be unblurred until the active ad
 * finishes its countdown, is seen/earned, enters cooldown/intercept, scrolls
 * away, or unmounts.
 */
let activeFocusAdId: string | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore listener errors so other subscribers remain synchronized.
    }
  });
}

export function getActiveFocusAdId(): string | null {
  return activeFocusAdId;
}

export function subscribeActiveFocusAd(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function tryAcquireAdFocus(adId: string): boolean {
  const normalized = String(adId || "").trim();
  if (!normalized) return false;
  if (activeFocusAdId === null || activeFocusAdId === normalized) {
    if (activeFocusAdId !== normalized) {
      activeFocusAdId = normalized;
      notifyListeners();
    }
    return true;
  }
  return false;
}

export function releaseAdFocus(adId: string): void {
  const normalized = String(adId || "").trim();
  if (!normalized || activeFocusAdId !== normalized) return;
  activeFocusAdId = null;
  notifyListeners();
}

export function resetAdFocusLock(): void {
  if (activeFocusAdId === null) return;
  activeFocusAdId = null;
  notifyListeners();
}

export function useActiveFocusAdId(): string | null {
  return useSyncExternalStore(
    subscribeActiveFocusAd,
    getActiveFocusAdId,
    () => null
  );
}
