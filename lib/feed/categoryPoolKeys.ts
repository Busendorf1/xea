import {
  type AdCategory,
  categoryTargetingMap,
  TARGETING_DIMENSIONS,
} from "../categoryTargetingMap";
import type { ViewerTargetingProfile } from "../targetingEngine";

export const CANONICAL_AD_CATEGORIES: readonly AdCategory[] = [
  "individual",
  "creators_and_artist",
  "business",
  "product_sales",
  "government",
  "politics",
] as const;

export const POOL_EXTRA_CATEGORIES = ["platform", "general"] as const;

export type PoolCategory = AdCategory | (typeof POOL_EXTRA_CATEGORIES)[number];

export const ALL_POOL_CATEGORIES: readonly PoolCategory[] = [
  ...CANONICAL_AD_CATEGORIES,
  ...POOL_EXTRA_CATEGORIES,
] as const;

const CANONICAL_SET = new Set<string>(CANONICAL_AD_CATEGORIES);
const ALL_POOL_SET = new Set<string>(ALL_POOL_CATEGORIES);

function normalizeTargetingToken(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseProfileTokens(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map(normalizeTargetingToken).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map(normalizeTargetingToken).filter(Boolean);
        }
      } catch {
        // Fall through to delimiter parsing
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((s) => normalizeTargetingToken(s.replace(/^["']+|["']+$/g, "")))
      .filter(Boolean);
  }
  return [];
}

// Reverse index: dimension -> normalized token -> AdCategory[]
const DIMENSION_TOKEN_TO_CATEGORIES: Record<string, Map<string, AdCategory[]>> = (() => {
  const index: Record<string, Map<string, AdCategory[]>> = {};
  for (const dim of TARGETING_DIMENSIONS) {
    const dimMap = new Map<string, AdCategory[]>();
    for (const cat of CANONICAL_AD_CATEGORIES) {
      const tokens = categoryTargetingMap[cat]?.[dim] || [];
      for (const tok of tokens) {
        const norm = normalizeTargetingToken(tok);
        if (!norm) continue;
        const existing = dimMap.get(norm);
        if (existing) {
          if (!existing.includes(cat)) existing.push(cat);
        } else {
          dimMap.set(norm, [cat]);
        }
      }
    }
    index[dim] = dimMap;
  }
  return index;
})();

const ALL_TOKEN_TO_CATEGORIES: Map<string, AdCategory[]> = (() => {
  const flat = new Map<string, AdCategory[]>();
  for (const dim of TARGETING_DIMENSIONS) {
    for (const [tok, cats] of DIMENSION_TOKEN_TO_CATEGORIES[dim].entries()) {
      const existing = flat.get(tok);
      if (existing) {
        for (const cat of cats) {
          if (!existing.includes(cat)) existing.push(cat);
        }
      } else {
        flat.set(tok, [...cats]);
      }
    }
  }
  return flat;
})();

export function normalizeAdPoolCategory(
  rawAdType?: unknown,
  isAdminPost?: boolean | null
): PoolCategory {
  if (isAdminPost) return "platform";
  const cleaned = String(rawAdType ?? "")
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_");
  if (!cleaned) return "general";
  if (cleaned === "religion") return "politics";
  if (cleaned === "admin_broadcast") return "platform";
  if (CANONICAL_SET.has(cleaned)) return cleaned as AdCategory;
  if (
    cleaned === "creator" ||
    cleaned === "creators" ||
    cleaned === "creators_artist" ||
    cleaned === "creators_and_artists" ||
    cleaned === "creator_and_artist"
  ) {
    return "creators_and_artist";
  }
  if (cleaned === "product" || cleaned === "products" || cleaned === "product_sale") {
    return "product_sales";
  }
  return "general";
}

export function resolveAdPoolCategory(ad: { ad_type?: unknown; is_admin_post?: boolean | null } | null | undefined): PoolCategory {
  return normalizeAdPoolCategory(ad?.ad_type, ad?.is_admin_post);
}

export function getPoolCountryKey(viewerCountryRaw?: string | null): string {
  const cleanCountry = String(viewerCountryRaw || "").trim();
  return cleanCountry && cleanCountry.toUpperCase() !== "PLACEHOLDER"
    ? cleanCountry.toLowerCase()
    : "__global__";
}

export const FEED_POOL_VERSION_KEY = "feed:pool:version";

export function formatVersionedCacheKey(baseKey: string, version?: string | null): string {
  const cleanVer = version && /^\d+$/.test(String(version)) ? String(version) : "0";
  return cleanVer === "0" ? baseKey : `${baseKey}:v${cleanVer}`;
}

export function getUserFeedCacheKeys(emailKey: string, poolVersion?: string | null): string[] {
  const keys = [`feed:ad_ids:${emailKey}`, `feed:ads:${emailKey}`, `feed:profiles:${emailKey}`];
  const cleanVer = poolVersion && /^\d+$/.test(String(poolVersion)) ? String(poolVersion) : "0";
  if (cleanVer !== "0") {
    keys.push(
      formatVersionedCacheKey(`feed:ad_ids:${emailKey}`, cleanVer),
      formatVersionedCacheKey(`feed:profiles:${emailKey}`, cleanVer)
    );
  }
  return keys;
}

export async function resolveUserFeedCacheKeys(
  redis: { get?: (key: string) => Promise<string | null> } | null | undefined,
  emailKey: string
): Promise<string[]> {
  let poolVersion = "0";
  if (redis && typeof redis.get === "function") {
    try {
      const rawVer = await redis.get(FEED_POOL_VERSION_KEY);
      if (rawVer && /^\d+$/.test(String(rawVer))) {
        poolVersion = String(rawVer);
      }
    } catch {}
  }
  return getUserFeedCacheKeys(emailKey, poolVersion);
}

export function getCategoryPoolZsetKey(
  countryPoolKey: string,
  category: string,
  poolVersion?: string | null
): string {
  const safeCountry = (countryPoolKey || "__global__").trim().toLowerCase() || "__global__";
  const safeCategory = ALL_POOL_SET.has(category)
    ? category
    : normalizeAdPoolCategory(category);
  return formatVersionedCacheKey(`pool:cat:zset:${safeCountry}:${safeCategory}`, poolVersion);
}

export function getCategoryBidZsetKey(category: string): string {
  const safeCategory = ALL_POOL_SET.has(category)
    ? category
    : normalizeAdPoolCategory(category);
  return `bids:zset:${safeCategory}`;
}

export function getAllCategoryBidZsetKeys(): string[] {
  return ALL_POOL_CATEGORIES.map((cat) => getCategoryBidZsetKey(cat));
}

export function getEffectiveBidPrice(ad: any): number {
  const bid = Number(ad?.bid_price || 0);
  const cpi = Number(ad?.cost_per_impression || ad?.impression || 0);
  return bid > 0 ? bid : cpi;
}

export function isBiddedAdCandidate(ad: any): boolean {
  if (ad?.is_admin_post) return false;
  const bid = Number(ad?.bid_price || 0);
  const cpi = Number(ad?.cost_per_impression || ad?.impression || 0);
  return Boolean(ad?.is_bidded) || (bid > 0 && bid > cpi);
}

/**
 * Resolves a single canonical category string shared identically by `bidded_ads.industry`
 * and Redis `bids:zset:${category}` (avoiding drift when `adType` is omitted or legacy).
 */
export function resolveBidZsetCategory(
  adType?: unknown,
  industry?: unknown,
  isAdminPost?: boolean | null
): PoolCategory {
  if (isAdminPost) return "platform";
  if (adType !== undefined && adType !== null && String(adType).trim() !== "") {
    return normalizeAdPoolCategory(adType, isAdminPost);
  }
  const firstIndustry = Array.isArray(industry) ? industry[0] : industry;
  if (firstIndustry !== undefined && firstIndustry !== null && String(firstIndustry).trim() !== "") {
    const direct = normalizeAdPoolCategory(firstIndustry, false);
    if (direct !== "general") return direct;
    const tok = normalizeTargetingToken(firstIndustry);
    const inferred = DIMENSION_TOKEN_TO_CATEGORIES.industry?.get(tok) || ALL_TOKEN_TO_CATEGORIES.get(tok);
    if (inferred && inferred.length > 0) return inferred[0];
  }
  return "business";
}

/**
 * Strictly per-category auction score used ONLY inside a single category's Redis ZSET
 * (`pool:cat:zset:${country}:${category}`). Guarantees bidded ads outrank floor ads
 * inside their own category without ever competing across different categories.
 */
export function getCategoryAuctionPoolScore(ad: any): number {
  const effectiveBid = Math.max(0, getEffectiveBidPrice(ad));
  return (isBiddedAdCandidate(ad) ? 1_000_000_000 : 0) + effectiveBid;
}

/**
 * Category-neutral effective price score for cross-category comparisons and merged pool ordering.
 * NEVER adds a global bidded offset so a ₦26 Individual bid cannot outrank a ₦748 Politics floor.
 */
export function getAuctionPoolScore(ad: any): number {
  return Math.max(0, getEffectiveBidPrice(ad));
}

/**
 * Derives the viewer's relevant advert categories from their targeting profile
 * (`industry`, `interest`, `lifestyle`, `behavior`, `personality`), always
 * including `platform` (admin posts) and `general` (uncategorized/legacy ads).
 * When a viewer has no matching targeting tags yet, returns all pool categories.
 */
export function resolveViewerRelevantCategories(
  viewer?: Partial<ViewerTargetingProfile> | null
): PoolCategory[] {
  if (!viewer) return [...ALL_POOL_CATEGORIES];

  const matched = new Set<PoolCategory>();
  let sawAnyToken = false;

  for (const dim of TARGETING_DIMENSIONS) {
    const rawVal = (viewer as Record<string, unknown>)[dim];
    const tokens = parseProfileTokens(rawVal);
    if (tokens.length === 0) continue;
    sawAnyToken = true;
    const dimMap = DIMENSION_TOKEN_TO_CATEGORIES[dim];
    for (const tok of tokens) {
      if (tok === "all" || tok === "any" || tok === "everyone" || tok === "*") {
        return [...ALL_POOL_CATEGORIES];
      }
      const cats = dimMap?.get(tok) || ALL_TOKEN_TO_CATEGORIES.get(tok);
      if (cats) {
        for (const cat of cats) matched.add(cat);
      }
    }
  }

  if (!sawAnyToken || matched.size === 0) {
    return [...ALL_POOL_CATEGORIES];
  }

  matched.add("platform");
  matched.add("general");
  return Array.from(matched);
}

/**
 * Best-effort single-ad removal from category-sharded Redis ZSET pools & bid ZSETs
 * (avoids wiping unrelated active bids in the same or other categories).
 */
export async function evictAdFromRedisCategoryPools(
  redis: any,
  adId: string,
  options: {
    adType?: unknown;
    isAdminPost?: boolean | null;
    country?: string | string[] | null;
    poolVersion?: string | null;
  } = {}
): Promise<void> {
  if (!redis || !adId) return;
  const idStr = String(adId);
  const hasKnownType =
    options.isAdminPost === true ||
    (options.adType !== undefined && options.adType !== null && String(options.adType).trim() !== "");
  const categories: PoolCategory[] = hasKnownType
    ? [normalizeAdPoolCategory(options.adType, options.isAdminPost)]
    : [...ALL_POOL_CATEGORIES];

  const countryKeys = new Set<string>(["__global__"]);
  const rawCountries = Array.isArray(options.country)
    ? options.country
    : options.country !== undefined && options.country !== null
      ? [options.country]
      : [];
  for (const entry of rawCountries) {
    const rawCountry = String(entry ?? "").trim();
    if (!rawCountry) continue;
    for (const part of rawCountry.split(",")) {
      const key = getPoolCountryKey(part);
      if (key) countryKeys.add(key);
    }
  }

  let version = options.poolVersion ?? null;
  if (!version && typeof redis.get === "function") {
    try {
      const rawVer = await redis.get(FEED_POOL_VERSION_KEY);
      if (rawVer && /^\d+$/.test(String(rawVer))) version = String(rawVer);
    } catch {}
  }
  const versions = version && version !== "0" ? ["0", version] : ["0"];

  try {
    if (typeof redis.pipeline === "function") {
      const pipe = redis.pipeline();
      if (typeof pipe?.zrem === "function") {
        for (const cat of categories) {
          pipe.zrem(getCategoryBidZsetKey(cat), idStr);
          for (const ck of countryKeys) {
            for (const ver of versions) {
              pipe.zrem(getCategoryPoolZsetKey(ck, cat, ver), idStr);
            }
          }
          pipe.zrem(`pool:cat:zset:${cat}`, idStr);
        }
        for (const ver of versions) {
          pipe.zrem(formatVersionedCacheKey("pool:cat:zset:__global__:targeting_all", ver), idStr);
          for (const ck of countryKeys) {
            pipe.zrem(formatVersionedCacheKey(`pool:cat:zset:${ck}:targeting_all`, ver), idStr);
          }
        }
        await pipe.exec().catch(() => {});
        return;
      }
    }
    if (typeof redis.zrem === "function") {
      const tasks: Promise<unknown>[] = [];
      for (const cat of categories) {
        tasks.push(Promise.resolve(redis.zrem(getCategoryBidZsetKey(cat), idStr)).catch(() => {}));
        for (const ck of countryKeys) {
          for (const ver of versions) {
            tasks.push(
              Promise.resolve(redis.zrem(getCategoryPoolZsetKey(ck, cat, ver), idStr)).catch(() => {})
            );
          }
        }
        tasks.push(Promise.resolve(redis.zrem(`pool:cat:zset:${cat}`, idStr)).catch(() => {}));
      }
      for (const ver of versions) {
        tasks.push(
          Promise.resolve(
            redis.zrem(formatVersionedCacheKey("pool:cat:zset:__global__:targeting_all", ver), idStr)
          ).catch(() => {})
        );
        for (const ck of countryKeys) {
          tasks.push(
            Promise.resolve(
              redis.zrem(formatVersionedCacheKey(`pool:cat:zset:${ck}:targeting_all`, ver), idStr)
            ).catch(() => {})
          );
        }
      }
      await Promise.allSettled(tasks);
    }
  } catch {
    // Non-blocking best-effort Redis pool eviction
  }
}
