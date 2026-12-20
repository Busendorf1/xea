import type { Ad } from "../ui/AdCard";
import type { AdvertiserProfileMap } from "./types";

const FEED_CACHE_TTL_MS = 5 * 60 * 1000;
const CAPPED_ADS_TTL_MS = 24 * 60 * 60 * 1000;

function getFeedCacheKey(email: string): string {
  return `paayh_feed_cache_${email.toLowerCase().trim()}`;
}

function getCappedAdsKey(email: string): string {
  return `paayh_feed_capped_ads_${email.toLowerCase().trim()}`;
}

interface CappedAdEntry {
  count: number;
  cap: number;
  capped: boolean;
  updatedAt: number;
  utcDay: string;
}

function getUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function readCappedMap(email?: string): Record<string, CappedAdEntry> {
  if (typeof window === "undefined" || !email) return {};
  try {
    const raw = sessionStorage.getItem(getCappedAdsKey(email));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const now = Date.now();
    const today = getUtcDayKey();
    const cleaned: Record<string, CappedAdEntry> = {};
    for (const [adId, entry] of Object.entries(parsed as Record<string, CappedAdEntry>)) {
      if (
        entry &&
        typeof entry === "object" &&
        entry.utcDay === today &&
        now - Number(entry.updatedAt || 0) <= CAPPED_ADS_TTL_MS
      ) {
        cleaned[adId] = entry;
      }
    }
    return cleaned;
  } catch {
    return {};
  }
}

function writeCappedMap(email: string, map: Record<string, CappedAdEntry>): void {
  if (typeof window === "undefined" || !email) return;
  try {
    sessionStorage.setItem(getCappedAdsKey(email), JSON.stringify(map));
  } catch {}
}

export function getCappedFeedAdIds(email?: string): Set<string> {
  const map = readCappedMap(email);
  const cappedIds = new Set<string>();
  for (const [adId, entry] of Object.entries(map)) {
    if (entry.capped || entry.count >= Math.max(1, entry.cap)) {
      cappedIds.add(adId);
    }
  }
  return cappedIds;
}

/**
 * Records a completed view/earn/seen interaction for refresh-time filtering ONLY.
 * Never removes the ad from the currently visible feed; instead updates the
 * client cache so capped ads do not flash in and disappear on refresh.
 */
export function recordFeedAdInteractionForRefresh(
  email: string | undefined,
  ad: Pick<Ad, "id" | "user_frequency_cap"> | null | undefined,
  forceCapped = false
): void {
  if (typeof window === "undefined" || !email || !ad?.id) return;
  try {
    const adId = String(ad.id);
    const cap = Math.max(1, Number(ad.user_frequency_cap || 1));
    const map = readCappedMap(email);
    const existing = map[adId];
    const nextCount = (existing?.count || 0) + 1;
    const isNowCapped = forceCapped || nextCount >= cap;
    map[adId] = {
      count: nextCount,
      cap,
      capped: isNowCapped,
      updatedAt: Date.now(),
      utcDay: getUtcDayKey(),
    };
    writeCappedMap(email, map);

    if (isNowCapped) {
      pruneFeedClientCache(email, (cachedAd) => String(cachedAd.id) !== adId);
    }
  } catch {}
}

export function updateFeedClientCacheAds(
  email: string | undefined,
  updater: (ad: Ad) => Ad
): void {
  if (typeof window === "undefined" || !email) return;
  try {
    const cacheKey = getFeedCacheKey(email);
    const raw = sessionStorage.getItem(cacheKey);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.ads)) {
      let changed = false;
      const nextAds = parsed.ads.map((item: Ad) => {
        const nextItem = updater(item);
        if (nextItem !== item) changed = true;
        return nextItem;
      });
      if (changed) {
        sessionStorage.setItem(
          cacheKey,
          JSON.stringify({
            ...parsed,
            ads: nextAds,
          })
        );
      }
    }
  } catch {}
}

export function updateFeedClientCacheAd(
  email: string | undefined,
  adId: string,
  updater: (ad: Ad) => Ad
): void {
  if (!adId) return;
  updateFeedClientCacheAds(email, (item: Ad) =>
    String(item.id) === String(adId) ? updater(item) : item
  );
}

export function readFeedClientCache(
  email?: string
): { ads: Ad[]; profiles: AdvertiserProfileMap } | null {
  if (typeof window === "undefined" || !email) return null;
  try {
    const raw = sessionStorage.getItem(getFeedCacheKey(email));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Ignore stale cache older than 5 minutes to prevent ghost ad flashes
    if (parsed?.timestamp && Date.now() - parsed.timestamp > FEED_CACHE_TTL_MS) {
      return null;
    }
    if (Array.isArray(parsed?.ads) && parsed.ads.length > 0) {
      const cappedIds = getCappedFeedAdIds(email);
      const filteredAds = parsed.ads.filter(
        (ad: Ad) => ad?.id && !cappedIds.has(String(ad.id))
      );
      if (filteredAds.length === 0) return null;
      return {
        ads: filteredAds,
        profiles: parsed.profiles || {},
      };
    }
  } catch {}
  return null;
}

export function writeFeedClientCache(
  email: string | undefined,
  ads: Ad[],
  profiles: Record<string, any>
): void {
  if (typeof window === "undefined" || !email || ads.length === 0) return;
  try {
    const cappedIds = getCappedFeedAdIds(email);
    const eligibleAds = ads.filter((ad) => ad?.id && !cappedIds.has(String(ad.id)));
    sessionStorage.setItem(
      getFeedCacheKey(email),
      JSON.stringify({
        ads: eligibleAds.slice(0, 15),
        profiles,
        timestamp: Date.now(),
      })
    );
  } catch {}
}

export function pruneFeedClientCache(
  email: string | undefined,
  shouldKeep: (ad: Ad) => boolean
): void {
  if (typeof window === "undefined" || !email) return;
  try {
    const cacheKey = getFeedCacheKey(email);
    const raw = sessionStorage.getItem(cacheKey);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.ads)) {
      sessionStorage.setItem(
        cacheKey,
        JSON.stringify({
          ...parsed,
          ads: parsed.ads.filter(shouldKeep),
        })
      );
    }
  } catch {}
}
