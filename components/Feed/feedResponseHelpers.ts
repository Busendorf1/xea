import type { Ad } from "../ui/AdCard";
import { isVideoUrl } from "../ui/MediaCarousel";
import { toVercelCdnUrl } from "@/lib/utils/cdnUrl";
import { extractSharedAdIdFromSearchParams } from "@/lib/utils/adShare";
import { parseMediaUrls } from "@/lib/utils/parsers";
import {
  clearPendingSharedAdId,
  readPendingSharedAdId,
} from "@/lib/utils/scopedClientStorage";

export const MAX_FALLBACK_TOKEN_AGE_MS = 5 * 60 * 1000;

function readNonEmptyToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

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
      // Always prefer fresh server tokens; never pin stale/expired tokens from older responses.
      const now = Date.now();
      const preserved = prev.map((existing) => {
        const fresh = incomingById.get(String(existing.id));
        if (!fresh) return existing;

        const freshVerificationToken = readNonEmptyToken((fresh as any).verification_token);
        const freshLegacyToken = readNonEmptyToken((fresh as any)._token);
        const hasFreshToken = Boolean(freshVerificationToken || freshLegacyToken);

        if (hasFreshToken) {
          return {
            ...existing,
            ...fresh,
            verification_token: freshVerificationToken ?? freshLegacyToken,
            _token: freshLegacyToken ?? freshVerificationToken,
            served_at: (fresh as any).served_at ?? (fresh as any)._served_at,
            _served_at: (fresh as any)._served_at ?? (fresh as any).served_at,
          };
        }

        const existingVerificationToken = readNonEmptyToken((existing as any).verification_token);
        const existingLegacyToken = readNonEmptyToken((existing as any)._token);
        const existingServedAt = Number((existing as any).served_at ?? (existing as any)._served_at ?? 0);
        const existingTokenAgeMs = now - existingServedAt;
        const canKeepExistingToken =
          Boolean(existingVerificationToken || existingLegacyToken) &&
          Number.isFinite(existingServedAt) &&
          existingServedAt > 0 &&
          existingTokenAgeMs >= -60_000 &&
          existingTokenAgeMs < MAX_FALLBACK_TOKEN_AGE_MS;

        if (canKeepExistingToken) {
          return {
            ...existing,
            ...fresh,
            verification_token: existingVerificationToken,
            _token: existingLegacyToken,
            served_at: (existing as any).served_at,
            _served_at: (existing as any)._served_at,
          };
        }

        const merged = { ...existing, ...fresh } as Record<string, any>;
        delete merged.verification_token;
        delete merged._token;
        delete merged.served_at;
        delete merged._served_at;
        return merged as Ad;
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

export function readSharedAdUrlState(
  ssrSharedAdId: string | null,
  viewerEmail?: string | null
): {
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
        readPendingSharedAdId(viewerEmail),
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
  clearPendingSharedAdId();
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
  if (maxCount <= 0) return [];

  const upwardStart = Math.max(0, visibleStartIndex - 1);
  const upwardEnd = visibleStartIndex;
  const downwardStart = visibleEndIndex + 1;
  const downwardEnd = Math.min(displayFeed.length, visibleEndIndex + 4);

  const itemsToPrewarm = [
    ...displayFeed.slice(downwardStart, downwardEnd),
    ...displayFeed.slice(upwardStart, upwardEnd),
  ];

  const candidateUrls: string[] = [];
  const seenCandidates = new Set<string>();
  for (const item of itemsToPrewarm) {
    if (typeof item?.ad_media !== "string" || !item.ad_media) continue;
    const urls = parseMediaUrls(item.ad_media);
    for (const rawUrl of urls) {
      if (!rawUrl) continue;
      const lowerRaw = rawUrl.toLowerCase();
      if (
        lowerRaw.startsWith("blob:") ||
        lowerRaw.startsWith("data:") ||
        lowerRaw.startsWith("file:") ||
        lowerRaw.startsWith("about:") ||
        lowerRaw.startsWith("javascript:")
      ) {
        continue;
      }
      if (!isVideoUrl(rawUrl) || lowerRaw.split("?")[0].split("#")[0].endsWith(".m3u8")) continue;
      const normalizedUrl = toVercelCdnUrl(rawUrl);
      if (
        !normalizedUrl ||
        normalizedUrl.toLowerCase().split("?")[0].split("#")[0].endsWith(".m3u8") ||
        prewarmed.has(normalizedUrl) ||
        prewarmed.has(rawUrl) ||
        seenCandidates.has(normalizedUrl)
      ) {
        continue;
      }
      seenCandidates.add(normalizedUrl);
      candidateUrls.push(normalizedUrl);
      if (candidateUrls.length >= maxCount) return candidateUrls;
    }
  }
  return candidateUrls;
}
