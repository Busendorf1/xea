"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useBookmarkSummary } from "./useBookmarks";
import {
  BOOKMARK_NUDGE_CACHE_TTL_MS,
  BOOKMARK_NUDGE_STORAGE_PREFIX,
  createEmptyBookmarkNudgeState,
  markBookmarkNudgeShown,
  pruneBookmarkNudgeState,
  selectDueBookmarkNudge,
  type BookmarkNudgeItem,
  type BookmarkNudgeState,
} from "@/lib/bookmarks/bookmarkNudgeScheduler";
import { isEmailLikeString, resolvePublisherDisplayName } from "@/lib/utils/profileDisplay";

function readNudgeState(storageKey: string): BookmarkNudgeState {
  if (typeof window === "undefined" || !storageKey) {
    return createEmptyBookmarkNudgeState();
  }
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return createEmptyBookmarkNudgeState();
    const parsed = JSON.parse(raw) as Partial<BookmarkNudgeState>;
    return {
      shownAtMs: parsed?.shownAtMs && typeof parsed.shownAtMs === "object" ? parsed.shownAtMs : {},
      lastAnyShownAtMs: Number(parsed?.lastAnyShownAtMs || 0),
      cachedItems: Array.isArray(parsed?.cachedItems) ? parsed.cachedItems : [],
      cachedAtMs: Number(parsed?.cachedAtMs || 0),
    };
  } catch {
    return createEmptyBookmarkNudgeState();
  }
}

function writeNudgeState(storageKey: string, state: BookmarkNudgeState): void {
  if (typeof window === "undefined" || !storageKey) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {}
}

function mapAdToNudgeItem(
  ad: Record<string, any>,
  profiles: Record<string, any>
): BookmarkNudgeItem | null {
  const id = String(ad?.id || "").trim();
  if (!id) return null;
  const pubKey = String(ad?.publisher_key || "").trim();
  const ownerEmail = String(ad?.user_email || "").toLowerCase().trim();
  const profile = (pubKey && profiles[pubKey]) || (ownerEmail && profiles[ownerEmail]) || null;

  const customBrandRaw = String(ad?.custom_brand_name || ad?.custom_sponsor_name || "")
    .replace(/^@+/, "")
    .trim();
  const customBrandName =
    customBrandRaw && !isEmailLikeString(customBrandRaw) ? customBrandRaw : undefined;
  const brandName =
    customBrandName ||
    resolvePublisherDisplayName({
      customName: customBrandName,
      profile,
      fallbackName:
        (ad?.product_name && !isEmailLikeString(ad.product_name) ? String(ad.product_name) : null) ||
        (ad?.ad_type === "admin_broadcast" ? "Paayh" : "Saved offer"),
    })
      .replace(/^@+/, "")
      .trim() ||
    "Saved offer";

  const avatarUrl =
    (typeof ad?.custom_logo_url === "string" && ad.custom_logo_url) ||
    (typeof ad?.custom_sponsor_logo === "string" && ad.custom_sponsor_logo) ||
    (typeof profile?.profileImage === "string" && profile.profileImage) ||
    null;

  const pinnedMsg =
    typeof ad?.bookmark_message?.message === "string" ? ad.bookmark_message.message.trim() : "";
  const rawBody = String(ad?.ad_content || ad?.text || ad?.product_name || ad?.title || "")
    .replace(/\s+/g, " ")
    .trim();
  const previewText = (pinnedMsg || rawBody || "Tap to revisit this saved offer.").slice(0, 140);

  return {
    id,
    brandName,
    avatarUrl,
    previewText,
    hasPinnedComment: Boolean(pinnedMsg),
    pinnedCommentAt:
      typeof ad?.bookmark_message?.created_at === "string" ? ad.bookmark_message.created_at : null,
    bookmarkedAt: typeof ad?.bookmarked_at === "string" ? ad.bookmarked_at : null,
  };
}

export function useBookmarkFeedNudge(userEmail: string, disabled = false) {
  const { bookmarkedIds, totalBookmarks } = useBookmarkSummary();
  const [nudgeItem, setNudgeItem] = useState<BookmarkNudgeItem | null>(null);
  const nudgeItemRef = useRef<BookmarkNudgeItem | null>(null);
  nudgeItemRef.current = nudgeItem;
  const resolvedOnceRef = useRef(false);
  const persistedShownRef = useRef<string | null>(null);

  const normalizedEmail = String(userEmail || "").toLowerCase().trim();
  const storageKey = normalizedEmail ? `${BOOKMARK_NUDGE_STORAGE_PREFIX}${normalizedEmail}` : "";

  useEffect(() => {
    if (disabled || !storageKey || resolvedOnceRef.current) return;
    if (bookmarkedIds.size === 0 && totalBookmarks === 0) return;

    let cancelled = false;
    resolvedOnceRef.current = true;

    const run = async () => {
      const nowMs = Date.now();
      // Only prune cached nudge items when bookmarkedIds is a complete set (never against a partial page-scoped set)
      const completeActiveIds =
        bookmarkedIds.size > 0 && bookmarkedIds.size >= totalBookmarks ? bookmarkedIds : null;
      let state = pruneBookmarkNudgeState(readNudgeState(storageKey), completeActiveIds, nowMs);
      const countHint = Math.max(bookmarkedIds.size, totalBookmarks, state.cachedItems.length);

      // Zero extra DB round trip: check schedule first using cached items.
      let candidate = selectDueBookmarkNudge(state.cachedItems, state, countHint, nowMs);
      const cacheStale =
        state.cachedItems.length === 0 || nowMs - state.cachedAtMs >= BOOKMARK_NUDGE_CACHE_TTL_MS;

      if (!candidate && cacheStale && (bookmarkedIds.size > 0 || totalBookmarks > 0)) {
        try {
          const res = await fetch("/api/bookmarks?limit=20&peek=1", {
            credentials: "same-origin",
            cache: "no-store",
          });
          if (res.ok) {
            const data = await res.json().catch(() => null);
            const ads = Array.isArray(data?.ads) ? data.ads : [];
            const profiles =
              data?.profiles && typeof data.profiles === "object" ? data.profiles : {};
            const mapped = ads
              .map((ad: Record<string, any>) => mapAdToNudgeItem(ad, profiles))
              .filter((item: BookmarkNudgeItem | null): item is BookmarkNudgeItem => Boolean(item));
            state = pruneBookmarkNudgeState(
              { ...state, cachedItems: mapped, cachedAtMs: nowMs },
              completeActiveIds,
              nowMs
            );
            writeNudgeState(storageKey, state);
            candidate = selectDueBookmarkNudge(
              state.cachedItems,
              state,
              Math.max(bookmarkedIds.size, totalBookmarks, mapped.length),
              nowMs
            );
          }
        } catch {}
      }

      if (cancelled || !candidate) return;
      // Do NOT mark as shown on mount/selection; only mark shown once actually viewed in viewport.
      setNudgeItem(candidate);
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [bookmarkedIds, disabled, storageKey, totalBookmarks]);

  const markNudgeViewed = useCallback(
    (adId?: string) => {
      if (disabled || !storageKey) return;
      const targetId = String(adId || nudgeItemRef.current?.id || "").trim();
      if (!targetId || persistedShownRef.current === targetId) return;
      persistedShownRef.current = targetId;
      const currentState = readNudgeState(storageKey);
      const nextState = markBookmarkNudgeShown(currentState, targetId, Date.now());
      writeNudgeState(storageKey, nextState);
    },
    [disabled, storageKey]
  );

  const dismissNudge = useCallback(() => {
    setNudgeItem(null);
  }, []);

  return { nudgeItem, dismissNudge, markNudgeViewed };
}
