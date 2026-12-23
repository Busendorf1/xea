// Pure 24-hour even-spacing scheduler for in-feed bookmark reminder nudges.
// Each active bookmarked ad appears at most ONCE per 24 hours, spaced evenly across 24h.

export const BOOKMARK_NUDGE_DAY_MS = 24 * 60 * 60 * 1000;
export const BOOKMARK_NUDGE_MIN_SPACING_MS = 60 * 60 * 1000; // >= 1h between any two nudges
export const BOOKMARK_NUDGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // refresh cached details at most every 6h
export const BOOKMARK_NUDGE_STORAGE_PREFIX = "paayh_bookmark_nudge_v1:";

export interface BookmarkNudgeItem {
  id: string;
  brandName: string;
  avatarUrl: string | null;
  previewText: string;
  hasPinnedComment: boolean;
  pinnedCommentAt: string | null;
  bookmarkedAt: string | null;
}

export interface BookmarkNudgeState {
  shownAtMs: Record<string, number>;
  lastAnyShownAtMs: number;
  cachedItems: BookmarkNudgeItem[];
  cachedAtMs: number;
}

export function createEmptyBookmarkNudgeState(): BookmarkNudgeState {
  return {
    shownAtMs: {},
    lastAnyShownAtMs: 0,
    cachedItems: [],
    cachedAtMs: 0,
  };
}

export function computeBookmarkNudgeSpacingMs(activeBookmarkCount: number): number {
  const count = Math.max(1, Math.floor(Number(activeBookmarkCount) || 1));
  return Math.max(BOOKMARK_NUDGE_MIN_SPACING_MS, Math.floor(BOOKMARK_NUDGE_DAY_MS / count));
}

export function pruneBookmarkNudgeState(
  state: BookmarkNudgeState,
  activeIds: Set<string> | null,
  nowMs: number = Date.now()
): BookmarkNudgeState {
  const nextShown: Record<string, number> = {};
  for (const [id, ts] of Object.entries(state.shownAtMs || {})) {
    const numTs = Number(ts);
    if (!Number.isFinite(numTs) || numTs <= 0) continue;
    // Keep entries from the last 48h (and drop deleted bookmarks if we know active IDs)
    if (nowMs - numTs > BOOKMARK_NUDGE_DAY_MS * 2) continue;
    if (activeIds && activeIds.size > 0 && !activeIds.has(id)) continue;
    nextShown[id] = numTs;
  }

  const nextItems = (state.cachedItems || []).filter((item) => {
    if (!item?.id) return false;
    if (activeIds && activeIds.size > 0 && !activeIds.has(item.id)) return false;
    return true;
  });

  return {
    shownAtMs: nextShown,
    lastAnyShownAtMs: Number.isFinite(Number(state.lastAnyShownAtMs))
      ? Math.max(0, Number(state.lastAnyShownAtMs))
      : 0,
    cachedItems: nextItems,
    cachedAtMs: Number.isFinite(Number(state.cachedAtMs))
      ? Math.max(0, Number(state.cachedAtMs))
      : 0,
  };
}

/**
 * Selects at most ONE bookmarked ad due for a gentle in-feed reminder:
 * - Never exceeds once per 24h for any individual bookmark
 * - Spaces nudges evenly across 24 hours (`24h / activeCount`, min 1h gap)
 * - Prioritizes least-recently-nudged items, breaking ties by latest pinned advertiser comment
 */
export function selectDueBookmarkNudge(
  items: BookmarkNudgeItem[],
  state: BookmarkNudgeState,
  activeCountHint?: number,
  nowMs: number = Date.now()
): BookmarkNudgeItem | null {
  if (!Array.isArray(items) || items.length === 0) return null;

  const effectiveCount = Math.max(items.length, Math.floor(Number(activeCountHint) || 0));
  const spacingMs = computeBookmarkNudgeSpacingMs(effectiveCount);

  if (state.lastAnyShownAtMs > 0 && nowMs - state.lastAnyShownAtMs < spacingMs) {
    return null;
  }

  const eligible = items.filter((item) => {
    if (!item?.id) return false;
    const lastShown = Number(state.shownAtMs?.[item.id] || 0);
    return !Number.isFinite(lastShown) || lastShown <= 0 || nowMs - lastShown >= BOOKMARK_NUDGE_DAY_MS;
  });

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const aLast = Number(state.shownAtMs?.[a.id] || 0);
    const bLast = Number(state.shownAtMs?.[b.id] || 0);
    if (aLast !== bLast) return aLast - bLast;
    if (a.hasPinnedComment !== b.hasPinnedComment) {
      return a.hasPinnedComment ? -1 : 1;
    }
    const aPinnedMs = a.pinnedCommentAt ? Date.parse(a.pinnedCommentAt) || 0 : 0;
    const bPinnedMs = b.pinnedCommentAt ? Date.parse(b.pinnedCommentAt) || 0 : 0;
    if (aPinnedMs !== bPinnedMs) return bPinnedMs - aPinnedMs;
    const aBookMs = a.bookmarkedAt ? Date.parse(a.bookmarkedAt) || 0 : 0;
    const bBookMs = b.bookmarkedAt ? Date.parse(b.bookmarkedAt) || 0 : 0;
    return bBookMs - aBookMs;
  });

  return eligible[0] || null;
}

export function markBookmarkNudgeShown(
  state: BookmarkNudgeState,
  adId: string,
  nowMs: number = Date.now()
): BookmarkNudgeState {
  if (!adId) return state;
  return {
    ...state,
    shownAtMs: {
      ...(state.shownAtMs || {}),
      [adId]: nowMs,
    },
    lastAnyShownAtMs: nowMs,
  };
}
