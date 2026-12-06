import type { Ad } from "../ui/AdCard";
import { isVideoUrl } from "../ui/MediaCarousel";
import { decodeSharedAdParam, extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";

export function mergeFeedAdsList(
  prev: Ad[],
  feedAds: Ad[],
  isLoadMore: boolean,
  isSilentRefresh: boolean,
  isExplicitRefresh: boolean
): { nextAds: Ad[]; exhaustedInventory: boolean } {
  if (!isLoadMore) {
    // Explicit refresh (pull-to-refresh or manual reload) gracefully replaces the list
    // so seen / capped ads leave only on refresh and never abruptly vanish mid-scroll.
    if (isExplicitRefresh) {
      return { nextAds: feedAds, exhaustedInventory: false };
    }
    // Preserve existing visible feed if a background refresh returns empty
    if (feedAds.length === 0 && prev.length > 0) {
      return { nextAds: prev, exhaustedInventory: false };
    }
    if (isSilentRefresh && prev.length > 0) {
      const incomingById = new Map(feedAds.map((a) => [String(a.id), a]));
      // Keep existing cards in place (updating fresh poll/metric metadata without jumping order)
      // and append any newly discovered ads cleanly without abruptly disappearing visible items.
      const now = Date.now();
      const preserved = prev.map((existing) => {
        const fresh = incomingById.get(String(existing.id));
        if (!fresh) return existing;
        const existingServedAt = Number((existing as any).served_at ?? (existing as any)._served_at ?? 0);
        const keepSessionToken =
          Boolean((existing as any).verification_token || (existing as any)._token) &&
          Number.isFinite(existingServedAt) &&
          existingServedAt > 0 &&
          now - existingServedAt < 25 * 60 * 1000;
        return keepSessionToken
          ? {
              ...existing,
              ...fresh,
              verification_token: (existing as any).verification_token ?? (fresh as any).verification_token,
              _token: (existing as any)._token ?? (fresh as any)._token,
              served_at: (existing as any).served_at ?? (fresh as any).served_at,
              _served_at: (existing as any)._served_at ?? (fresh as any)._served_at,
            }
          : { ...existing, ...fresh };
      });
      const existingIds = new Set(prev.map((a) => String(a.id)));
      const brandNew = feedAds.filter((a) => !existingIds.has(String(a.id)));
      return { nextAds: [...preserved, ...brandNew], exhaustedInventory: false };
    }
    return { nextAds: feedAds, exhaustedInventory: false };
  }

  const existingIds = new Set(prev.map((a) => a.id));
  const newUnique = feedAds.filter((a) => !existingIds.has(a.id));
  return {
    nextAds: [...prev, ...newUnique],
    exhaustedInventory: newUnique.length === 0,
  };
}

export function readSharedAdUrlState(ssrSharedAdId: string | null): {
  urlSharedId: string | null;
  urlUnavailable: boolean;
} {
  if (typeof window === "undefined") {
    return { urlSharedId: ssrSharedAdId, urlUnavailable: false };
  }
  try {
    const searchParams = new URLSearchParams(window.location.search);
    return {
      urlUnavailable: searchParams.get("adStatus") === "unavailable",
      urlSharedId:
        extractSharedAdIdFromSearchParams(searchParams) ||
        decodeSharedAdParam(localStorage.getItem("sharedAdId")),
    };
  } catch {
    return { urlSharedId: ssrSharedAdId, urlUnavailable: false };
  }
}

export async function retryTransientFeedFetch(
  fetchUrl: string,
  headers: Record<string, string>,
  initialResponse: Response
): Promise<Response> {
  await new Promise((r) => setTimeout(r, 900));
  let response = await fetch(fetchUrl, { headers, credentials: "same-origin" });
  if (!response.ok && (response.status >= 500 || response.status === 408 || response.status === 429)) {
    await new Promise((r) => setTimeout(r, 1600));
    response = await fetch(fetchUrl, { headers, credentials: "same-origin" });
  }
  return response || initialResponse;
}

export function matchSharedAdFromFeed(feedAds: Ad[], normalizedTarget: string): Ad[] {
  try {
    localStorage.removeItem("sharedAdId");
  } catch {}
  return feedAds
    .filter((a) => String(a?.id || "").toLowerCase() === String(normalizedTarget).toLowerCase())
    .slice(0, 1);
}

export function scheduleIdlePrewarm(fn: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if ("requestIdleCallback" in window) {
    const id = (window as any).requestIdleCallback(fn, { timeout: 600 });
    return () => {
      if ("cancelIdleCallback" in window) (window as any).cancelIdleCallback(id);
    };
  }
  const timer = setTimeout(fn, 200);
  return () => clearTimeout(timer);
}

export function collectNearbyVideoUrls(
  displayFeed: Ad[],
  visibleStartIndex: number,
  visibleEndIndex: number,
  prewarmed: Set<string>,
  maxCount: number
): string[] {
  const upwardStart = Math.max(0, visibleStartIndex - 1);
  const upwardEnd = visibleStartIndex;
  const downwardStart = visibleEndIndex + 1;
  const downwardEnd = Math.min(displayFeed.length, visibleEndIndex + 4);

  const itemsToPrewarm = [
    ...displayFeed.slice(downwardStart, downwardEnd),
    ...displayFeed.slice(upwardStart, upwardEnd),
  ];

  const candidateUrls: string[] = [];
  for (const item of itemsToPrewarm) {
    if (!item?.ad_media) continue;
    const urls = item.ad_media.split(",").map((u: string) => u.trim());
    for (const url of urls) {
      if (!url || prewarmed.has(url)) continue;
      if (isVideoUrl(url) && !url.includes(".m3u8")) {
        candidateUrls.push(url);
        if (candidateUrls.length >= maxCount) return candidateUrls;
      }
    }
  }
  return candidateUrls;
}
