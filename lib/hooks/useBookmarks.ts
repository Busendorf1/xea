"use client";

import { useState, useEffect, useCallback } from "react";

const BOOKMARK_EVENT = "xea:bookmarks-state-sync";
const BOOKMARK_BADGE_CLEARED_EVENT = "xea:bookmark-badge-cleared";
const BOOKMARK_MUTATED_EVENT = "xea:bookmark-mutated";

let globalBookmarkedIds = new Set<string>();
let globalUnreadCount = 0;
let globalSummaryLoaded = false;
let mutationVersion = 0;
let inFlightSummaryPromise: Promise<void> | null = null;
let inFlightSummaryVersion = -1;

function broadcastBookmarkState() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(BOOKMARK_EVENT, {
      detail: {
        bookmarkedIds: Array.from(globalBookmarkedIds),
        unreadCount: globalUnreadCount,
      },
    })
  );
}

export async function refreshBookmarkSummaryShared(force = false): Promise<{
  bookmarkedIds: Set<string>;
  unreadCount: number;
}> {
  if (typeof window === "undefined") {
    return { bookmarkedIds: globalBookmarkedIds, unreadCount: globalUnreadCount };
  }
  if (!force && inFlightSummaryPromise && inFlightSummaryVersion === mutationVersion) {
    await inFlightSummaryPromise;
    return { bookmarkedIds: globalBookmarkedIds, unreadCount: globalUnreadCount };
  }
  if (!force && globalSummaryLoaded && inFlightSummaryPromise === null) {
    return { bookmarkedIds: globalBookmarkedIds, unreadCount: globalUnreadCount };
  }

  const startVersion = mutationVersion;
  inFlightSummaryVersion = startVersion;
  const runPromise = (async () => {
    try {
      const res = await fetch("/api/bookmarks?mode=summary", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data && data.success !== false && startVersion === mutationVersion) {
        globalBookmarkedIds = new Set(
          Array.isArray(data.bookmarkedAdIds) ? data.bookmarkedAdIds.map((id: unknown) => String(id)) : []
        );
        globalUnreadCount = Math.max(0, Number(data.unreadCount || 0));
        globalSummaryLoaded = true;
        broadcastBookmarkState();
      }
    } catch {}
  })();
  inFlightSummaryPromise = runPromise;

  try {
    await runPromise;
  } finally {
    if (inFlightSummaryPromise === runPromise) {
      inFlightSummaryPromise = null;
    }
  }
  return { bookmarkedIds: globalBookmarkedIds, unreadCount: globalUnreadCount };
}

export function clearWebBookmarkClientCache(): void {
  mutationVersion += 1;
  globalBookmarkedIds = new Set<string>();
  globalUnreadCount = 0;
  globalSummaryLoaded = false;
  inFlightSummaryPromise = null;
  inFlightSummaryVersion = -1;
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

export function setGlobalBookmarkSummary(bookmarkedAdIds: string[], unreadCount: number): void {
  mutationVersion += 1;
  globalBookmarkedIds = new Set(bookmarkedAdIds.map((id) => String(id)));
  globalUnreadCount = Math.max(0, Number(unreadCount || 0));
  globalSummaryLoaded = true;
  broadcastBookmarkState();
}

export async function toggleAdBookmarkShared(
  adId: string,
  action: "toggle" | "add" | "remove" = "toggle"
): Promise<{ success: boolean; bookmarked: boolean; error?: string }> {
  const cleanId = String(adId || "").trim();
  if (!cleanId) return { success: false, bookmarked: false, error: "Invalid ad" };

  mutationVersion += 1;
  const wasBookmarked = globalBookmarkedIds.has(cleanId);
  const optimisticNext = action === "add" ? true : action === "remove" ? false : !wasBookmarked;

  if (optimisticNext) {
    globalBookmarkedIds.add(cleanId);
  } else {
    globalBookmarkedIds.delete(cleanId);
  }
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
    broadcastBookmarkState();
    return { success: false, bookmarked: wasBookmarked, error: "Network error" };
  }
}

export function useBookmarkSummary() {
  const [bookmarkedIds, setBookmarkedIds] = useState<Set<string>>(() => new Set(globalBookmarkedIds));
  const [unreadCount, setUnreadCount] = useState<number>(() => globalUnreadCount);

  useEffect(() => {
    const syncHandler = (evt: Event) => {
      const detail = (evt as CustomEvent<{ bookmarkedIds?: string[]; unreadCount?: number }>).detail;
      if (detail?.bookmarkedIds) {
        setBookmarkedIds(new Set(detail.bookmarkedIds));
      }
      if (typeof detail?.unreadCount === "number") {
        setUnreadCount(detail.unreadCount);
      }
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

  return { bookmarkedIds, unreadCount, toggleBookmark: toggle };
}
