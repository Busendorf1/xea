"use client";

import { useState, useEffect, useCallback } from "react";

const BOOKMARK_EVENT = "xea:bookmarks-state-sync";
const BOOKMARK_BADGE_CLEARED_EVENT = "xea:bookmark-badge-cleared";
const BOOKMARK_MUTATED_EVENT = "xea:bookmark-mutated";
const MAX_BOOKMARK_OVERRIDES = 500;
const BASE_POLL_BACKOFF_MS = 60_000;
const MAX_POLL_BACKOFF_MS = 300_000;

let globalBookmarkedIds = new Set<string>();
let globalUnreadCount = 0;
let globalTotalBookmarks = 0;
let globalSummaryLoaded = false;
let mutationVersion = 0;
let inFlightSummaryPromise: Promise<void> | null = null;
let inFlightSummaryVersion = -1;
let lastSummaryEtag: string | null = null;
let nextAllowedPollAtMs = 0;
let consecutivePollFailures = 0;
const bookmarkOverrides = new Map<string, boolean>();
const inFlightBookmarkToggles = new Set<string>();

function setBookmarkOverride(adId: string, bookmarked: boolean): void {
  const cleanId = String(adId || "").trim();
  if (!cleanId) return;
  if (bookmarkOverrides.has(cleanId)) {
    bookmarkOverrides.delete(cleanId);
  } else if (bookmarkOverrides.size >= MAX_BOOKMARK_OVERRIDES) {
    const oldestKey = bookmarkOverrides.keys().next().value;
    if (oldestKey !== undefined) {
      bookmarkOverrides.delete(oldestKey);
    }
  }
  bookmarkOverrides.set(cleanId, bookmarked);
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_POLL_BACKOFF_MS, Math.max(1_000, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) {
      return Math.min(MAX_POLL_BACKOFF_MS, diff);
    }
  }
  return null;
}

function applySummaryPollBackoff(retryAfterHeader: string | null): void {
  const expBackoffMs = Math.min(
    MAX_POLL_BACKOFF_MS,
    BASE_POLL_BACKOFF_MS * Math.pow(2, consecutivePollFailures)
  );
  consecutivePollFailures += 1;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  nextAllowedPollAtMs = Date.now() + (retryAfterMs !== null ? retryAfterMs : expBackoffMs);
}

function resetSummaryPollBackoff(): void {
  consecutivePollFailures = 0;
  nextAllowedPollAtMs = 0;
}

function broadcastBookmarkState() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(BOOKMARK_EVENT, {
      detail: {
        bookmarkedIds: Array.from(globalBookmarkedIds),
        unreadCount: globalUnreadCount,
        totalBookmarks: globalTotalBookmarks,
      },
    })
  );
}

export function getNextBookmarkPollDelayMs(): number {
  if (nextAllowedPollAtMs <= 0) return 0;
  return Math.max(0, nextAllowedPollAtMs - Date.now());
}

export function resolveIsAdBookmarked(adId: string, serverIsBookmarked?: boolean): boolean {
  const cleanId = String(adId || "").trim();
  if (!cleanId) return false;
  if (bookmarkOverrides.has(cleanId)) {
    return bookmarkOverrides.get(cleanId) === true;
  }
  if (globalBookmarkedIds.has(cleanId)) {
    return true;
  }
  return Boolean(serverIsBookmarked);
}

export async function refreshBookmarkSummaryShared(force = false): Promise<{
  bookmarkedIds: Set<string>;
  unreadCount: number;
  totalBookmarks: number;
}> {
  if (typeof window === "undefined") {
    return {
      bookmarkedIds: globalBookmarkedIds,
      unreadCount: globalUnreadCount,
      totalBookmarks: globalTotalBookmarks,
    };
  }
  if (!force && Date.now() < nextAllowedPollAtMs) {
    return {
      bookmarkedIds: globalBookmarkedIds,
      unreadCount: globalUnreadCount,
      totalBookmarks: globalTotalBookmarks,
    };
  }
  if (!force && inFlightSummaryPromise && inFlightSummaryVersion === mutationVersion) {
    await inFlightSummaryPromise;
    return {
      bookmarkedIds: globalBookmarkedIds,
      unreadCount: globalUnreadCount,
      totalBookmarks: globalTotalBookmarks,
    };
  }
  if (!force && globalSummaryLoaded && inFlightSummaryPromise === null) {
    return {
      bookmarkedIds: globalBookmarkedIds,
      unreadCount: globalUnreadCount,
      totalBookmarks: globalTotalBookmarks,
    };
  }

  const startVersion = mutationVersion;
  inFlightSummaryVersion = startVersion;
  const runPromise = (async () => {
    try {
      const headers: Record<string, string> = {};
      if (lastSummaryEtag) {
        headers["If-None-Match"] = lastSummaryEtag;
      }
      const res = await fetch("/api/bookmarks?mode=summary", {
        cache: "no-store",
        credentials: "same-origin",
        headers,
      });
      if (res.status === 304) {
        resetSummaryPollBackoff();
        const nextEtag = res.headers.get("etag");
        if (nextEtag) lastSummaryEtag = nextEtag;
        globalSummaryLoaded = true;
        return;
      }
      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        applySummaryPollBackoff(res.headers.get("Retry-After"));
        return;
      }
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data?.degraded === true) {
        applySummaryPollBackoff(res.headers.get("Retry-After"));
        return;
      }
      if (data && data.success !== false) {
        resetSummaryPollBackoff();
        const nextEtag = res.headers.get("etag");
        if (nextEtag) lastSummaryEtag = nextEtag;
        if (startVersion === mutationVersion) {
          const ids = Array.isArray(data.bookmarkedAdIds)
            ? data.bookmarkedAdIds.map((id: unknown) => String(id))
            : [];
          globalBookmarkedIds = new Set(ids);
          globalUnreadCount = Math.max(0, Number(data.unreadCount || 0));
          globalTotalBookmarks = Math.max(0, Number(data.totalBookmarks ?? ids.length));
          globalSummaryLoaded = true;
          broadcastBookmarkState();
        }
      }
    } catch {
      applySummaryPollBackoff(null);
    }
  })();
  inFlightSummaryPromise = runPromise;

  try {
    await runPromise;
  } finally {
    if (inFlightSummaryPromise === runPromise) {
      inFlightSummaryPromise = null;
    }
  }
  return {
    bookmarkedIds: globalBookmarkedIds,
    unreadCount: globalUnreadCount,
    totalBookmarks: globalTotalBookmarks,
  };
}

export function clearWebBookmarkClientCache(): void {
  mutationVersion += 1;
  globalBookmarkedIds = new Set<string>();
  globalUnreadCount = 0;
  globalTotalBookmarks = 0;
  globalSummaryLoaded = false;
  inFlightSummaryPromise = null;
  inFlightSummaryVersion = -1;
  lastSummaryEtag = null;
  resetSummaryPollBackoff();
  bookmarkOverrides.clear();
  broadcastBookmarkState();
}

export function clearGlobalBookmarkUnreadBadge(): void {
  mutationVersion += 1;
  globalUnreadCount = 0;
  broadcastBookmarkState();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(BOOKMARK_BADGE_CLEARED_EVENT));
  }
}

export function setGlobalBookmarkSummary(
  bookmarkedAdIds: string[],
  unreadCount: number,
  totalBookmarks?: number
): void {
  mutationVersion += 1;
  globalBookmarkedIds = new Set(bookmarkedAdIds.map((id) => String(id)));
  globalUnreadCount = Math.max(0, Number(unreadCount || 0));
  globalTotalBookmarks = Math.max(0, Number(totalBookmarks ?? bookmarkedAdIds.length));
  globalSummaryLoaded = true;
  broadcastBookmarkState();
}

export async function toggleAdBookmarkShared(
  adId: string,
  action: "toggle" | "add" | "remove" = "toggle"
): Promise<{ success: boolean; bookmarked: boolean; error?: string }> {
  const cleanId = String(adId || "").trim();
  if (!cleanId) return { success: false, bookmarked: false, error: "Invalid ad" };

  if (inFlightBookmarkToggles.has(cleanId)) {
    const current = resolveIsAdBookmarked(cleanId);
    return { success: true, bookmarked: current };
  }
  inFlightBookmarkToggles.add(cleanId);

  mutationVersion += 1;
  const hadPrevOverride = bookmarkOverrides.has(cleanId);
  const prevOverride = bookmarkOverrides.get(cleanId);
  const wasBookmarked = hadPrevOverride
    ? Boolean(prevOverride)
    : globalBookmarkedIds.has(cleanId);
  const optimisticNext = action === "add" ? true : action === "remove" ? false : !wasBookmarked;

  if (optimisticNext) {
    globalBookmarkedIds.add(cleanId);
  } else {
    globalBookmarkedIds.delete(cleanId);
  }
  setBookmarkOverride(cleanId, optimisticNext);
  broadcastBookmarkState();

  try {
    const res = await fetch("/api/bookmarks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ adId: cleanId, action }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.success === false) {
      mutationVersion += 1;
      if (wasBookmarked && data?.code !== "AD_EXPIRED") {
        globalBookmarkedIds.add(cleanId);
      } else {
        globalBookmarkedIds.delete(cleanId);
      }
      if (data?.code === "AD_EXPIRED") {
        setBookmarkOverride(cleanId, false);
      } else if (hadPrevOverride) {
        setBookmarkOverride(cleanId, Boolean(prevOverride));
      } else {
        bookmarkOverrides.delete(cleanId);
      }
      broadcastBookmarkState();
      const errMsg =
        res.status === 401
          ? "Please sign in to bookmark ads."
          : data?.error || "Could not update bookmark.";
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: errMsg, type: "warning" } }));
      }
      return { success: false, bookmarked: wasBookmarked, error: errMsg };
    }

    mutationVersion += 1;
    const isNowBookmarked =
      typeof data.bookmarked === "boolean" ? data.bookmarked : optimisticNext;
    const nextSet = new Set<string>(
      Array.isArray(data.bookmarkedAdIds)
        ? data.bookmarkedAdIds.map((id: unknown) => String(id))
        : Array.from(globalBookmarkedIds)
    );
    if (isNowBookmarked) {
      nextSet.add(cleanId);
    } else {
      nextSet.delete(cleanId);
    }
    globalBookmarkedIds = nextSet;
    setBookmarkOverride(cleanId, isNowBookmarked);
    if (typeof data.totalBookmarks === "number" && Number.isFinite(data.totalBookmarks)) {
      globalTotalBookmarks = Math.max(0, Number(data.totalBookmarks));
    } else if (isNowBookmarked !== wasBookmarked) {
      globalTotalBookmarks = Math.max(0, globalTotalBookmarks + (isNowBookmarked ? 1 : -1));
    }
    globalSummaryLoaded = true;
    broadcastBookmarkState();

    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(BOOKMARK_MUTATED_EVENT, {
          detail: { adId: cleanId, bookmarked: isNowBookmarked },
        })
      );
      window.dispatchEvent(
        new CustomEvent("xea:toast", {
          detail: {
            message: isNowBookmarked ? "Saved to Bookmarks" : "Removed from Bookmarks",
          },
        })
      );
    }
    return { success: true, bookmarked: isNowBookmarked };
  } catch {
    mutationVersion += 1;
    if (wasBookmarked) {
      globalBookmarkedIds.add(cleanId);
    } else {
      globalBookmarkedIds.delete(cleanId);
    }
    if (hadPrevOverride) {
      setBookmarkOverride(cleanId, Boolean(prevOverride));
    } else {
      bookmarkOverrides.delete(cleanId);
    }
    broadcastBookmarkState();
    return { success: false, bookmarked: wasBookmarked, error: "Network error" };
  } finally {
    inFlightBookmarkToggles.delete(cleanId);
  }
}

export function useBookmarkSummary() {
  const [bookmarkedIds, setBookmarkedIds] = useState<Set<string>>(() => new Set(globalBookmarkedIds));
  const [unreadCount, setUnreadCount] = useState<number>(() => globalUnreadCount);
  const [totalBookmarks, setTotalBookmarks] = useState<number>(() => globalTotalBookmarks);
  const [, setOverrideTick] = useState(0);

  useEffect(() => {
    const syncHandler = (evt: Event) => {
      const detail = (
        evt as CustomEvent<{
          bookmarkedIds?: string[];
          unreadCount?: number;
          totalBookmarks?: number;
        }>
      ).detail;
      if (detail?.bookmarkedIds) {
        setBookmarkedIds(new Set(detail.bookmarkedIds));
      }
      if (typeof detail?.unreadCount === "number") {
        setUnreadCount(detail.unreadCount);
      }
      if (typeof detail?.totalBookmarks === "number") {
        setTotalBookmarks(detail.totalBookmarks);
      }
      setOverrideTick((v) => v + 1);
    };
    window.addEventListener(BOOKMARK_EVENT, syncHandler);
    void refreshBookmarkSummaryShared(false);
    return () => {
      window.removeEventListener(BOOKMARK_EVENT, syncHandler);
    };
  }, []);

  const toggle = useCallback(async (adId: string, action: "toggle" | "add" | "remove" = "toggle") => {
    return toggleAdBookmarkShared(adId, action);
  }, []);

  const resolveBookmarked = useCallback((adId: string, serverIsBookmarked?: boolean) => {
    return resolveIsAdBookmarked(adId, serverIsBookmarked);
  }, []);

  return {
    bookmarkedIds,
    unreadCount,
    totalBookmarks,
    toggleBookmark: toggle,
    resolveIsAdBookmarked: resolveBookmarked,
  };
}
