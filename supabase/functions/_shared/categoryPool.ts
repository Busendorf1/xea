// Edge mirror of lib/feed/categoryPoolKeys.ts & lib/categoryTargetingMap.ts
// Keep canonical categories and targeting tokens strictly in sync with Web.

import { upstashPipeline } from "./rateLimit.ts";

export type AdCategoryEdge =
  | "politics"
  | "business"
  | "government"
  | "individual"
  | "creators_and_artist"
  | "product_sales";

export const CANONICAL_AD_CATEGORIES_EDGE: readonly AdCategoryEdge[] = [
  "individual",
  "creators_and_artist",
  "business",
  "product_sales",
  "government",
  "politics",
] as const;

export const POOL_EXTRA_CATEGORIES_EDGE = ["platform", "general"] as const;

export type PoolCategoryEdge = AdCategoryEdge | (typeof POOL_EXTRA_CATEGORIES_EDGE)[number];

export const ALL_POOL_CATEGORIES_EDGE: readonly PoolCategoryEdge[] = [
  ...CANONICAL_AD_CATEGORIES_EDGE,
  ...POOL_EXTRA_CATEGORIES_EDGE,
] as const;

type TargetingDimEdge = "industry" | "interest" | "lifestyle" | "behavior" | "personality";
const TARGETING_DIMS_EDGE: readonly TargetingDimEdge[] = [
  "industry",
  "interest",
  "lifestyle",
  "behavior",
  "personality",
] as const;

const CATEGORY_TARGETING_TOKENS_EDGE: Record<AdCategoryEdge, Record<TargetingDimEdge, string[]>> = {
  individual: {
    industry: [],
    interest: ["Dating", "Photography", "Lifestyle"],
    lifestyle: ["Night Owl", "Homebody", "Budget-Conscious"],
    behavior: ["Daily App User", "Mobile-first", "Night User", "Watches How-To Videos"],
    personality: ["Introvert", "Pessimistic", "Follower", "Observer"],
  },
  business: {
    industry: [
      "Technology", "Finance", "Entertainment", "Construction", "Real Estate",
      "Telecommunications", "Marketing", "Insurance", "Logistics", "Consulting",
      "Diversity & Inclusion",
    ],
    interest: [
      "Jobs", "Business", "Investing", "Tech", "Finance", "Online Courses",
      "Movies", "Comedy", "Music", "News", "Shows",
    ],
    lifestyle: [
      "Career-Driven", "Tech-Savvy", "Urban Dweller", "Early Riser", "Remote Worker",
      "Frequent Flyer", "Workaholic", "Digital Nomad", "Balanced Life",
    ],
    behavior: [
      "Researcher", "Subscribes Newsletters", "Downloads Freebies", "Loyal Customer",
      "Early Adopter", "Prefers Premium", "Needs Instant Response",
    ],
    personality: [
      "Extrovert", "Analytical", "Innovative", "Confident", "Skeptical",
      "Cautious", "Meticulous", "Perfectionist",
    ],
  },
  product_sales: {
    industry: [
      "Retail", "Hospitality", "Entertainment", "Manufacturing", "Design",
      "Agriculture", "Automotive",
    ],
    interest: [
      "Shopping", "Fashion", "Beauty", "Home Decor", "Cars", "Cooking", "Sports",
      "Fitness", "Gaming", "Movies", "Music", "Books", "Parenting", "Travel",
    ],
    lifestyle: [
      "Luxury-Seeking", "Minimalist", "Fitness-Oriented", "Adventurous", "Pet Lover",
      "Art Enthusiast", "Foodie", "DIYer", "Health Nut", "Solo Traveler", "Collector", "Gamer",
    ],
    behavior: [
      "Online Shopper", "Window Shopper", "Impulsive Buyer", "Saves Products",
      "Abandons Cart", "Buys via Referral", "Searches Reviews", "Follows Brands",
      "Uses Coupons", "Buys in Sales", "Price-Sensitive", "Seeks Deals",
      "Reviews Often", "Follows Influencers", "Clicks Ads",
    ],
    personality: [
      "Creative", "Optimistic", "Spontaneous", "Adventurous", "Playful", "Flexible", "Curious",
    ],
  },
  politics: {
    industry: ["Media", "Politics", "NGO", "Environmental"],
    interest: ["Politics", "Volunteering"],
    lifestyle: ["Eco-Conscious", "Social Butterfly"],
    behavior: ["High Engagement", "Shares Content"],
    personality: ["Assertive", "Leader", "Strategic", "Ambitious", "Empathetic"],
  },
  government: {
    industry: [
      "Healthcare", "Education", "Transportation", "Energy", "Legal",
      "Government", "Security", "Mining",
    ],
    interest: ["Health", "Education", "Environment"],
    lifestyle: ["Countryside Living", "Volunteer-Minded"],
    behavior: ["Engages with Polls"],
    personality: ["Pragmatic", "Disciplined", "Serious", "Dependable"],
  },
  creators_and_artist: {
    industry: ["Arts & Culture", "Creator Economy", "Podcasting", "Publishing"],
    interest: ["Art", "Content Creation", "Podcasts", "Writing"],
    lifestyle: ["Creative-Driven", "Indie Spirit", "Studio Night Owl"],
    behavior: ["Follows Creators", "Streams Live", "Supports Artists"],
    personality: ["Artistic", "Expressive", "Original"],
  },
};

const CANONICAL_SET_EDGE = new Set<string>(CANONICAL_AD_CATEGORIES_EDGE);
const ALL_POOL_SET_EDGE = new Set<string>(ALL_POOL_CATEGORIES_EDGE);

function normalizeTargetingTokenEdge(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseProfileTokensEdge(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map(normalizeTargetingTokenEdge).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map(normalizeTargetingTokenEdge).filter(Boolean);
        }
      } catch {
        // Fall through
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((s) => normalizeTargetingTokenEdge(s.replace(/^["']+|["']+$/g, "")))
      .filter(Boolean);
  }
  return [];
}

const DIM_TOKEN_TO_CATS_EDGE: Record<string, Map<string, AdCategoryEdge[]>> = (() => {
  const index: Record<string, Map<string, AdCategoryEdge[]>> = {};
  for (const dim of TARGETING_DIMS_EDGE) {
    const m = new Map<string, AdCategoryEdge[]>();
    for (const cat of CANONICAL_AD_CATEGORIES_EDGE) {
      for (const tok of CATEGORY_TARGETING_TOKENS_EDGE[cat][dim]) {
        const norm = normalizeTargetingTokenEdge(tok);
        if (!norm) continue;
        const arr = m.get(norm);
        if (arr) {
          if (!arr.includes(cat)) arr.push(cat);
        } else {
          m.set(norm, [cat]);
        }
      }
    }
    index[dim] = m;
  }
  return index;
})();

const ALL_TOKEN_TO_CATS_EDGE: Map<string, AdCategoryEdge[]> = (() => {
  const flat = new Map<string, AdCategoryEdge[]>();
  for (const dim of TARGETING_DIMS_EDGE) {
    for (const [tok, cats] of DIM_TOKEN_TO_CATS_EDGE[dim].entries()) {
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

export function normalizeAdPoolCategoryEdge(
  rawAdType?: unknown,
  isAdminPost?: boolean | null,
): PoolCategoryEdge {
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
  if (CANONICAL_SET_EDGE.has(cleaned)) return cleaned as AdCategoryEdge;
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

export function resolveAdPoolCategoryEdge(
  ad: { ad_type?: unknown; is_admin_post?: boolean | null } | null | undefined,
): PoolCategoryEdge {
  return normalizeAdPoolCategoryEdge(ad?.ad_type, ad?.is_admin_post);
}

export function getPoolCountryKeyEdge(viewerCountryRaw?: string | null): string {
  const cleanCountry = String(viewerCountryRaw || "").trim();
  return cleanCountry && cleanCountry.toUpperCase() !== "PLACEHOLDER"
    ? cleanCountry.toLowerCase()
    : "__global__";
}

export const FEED_POOL_VERSION_KEY_EDGE = "feed:pool:version";

export function formatVersionedCacheKeyEdge(baseKey: string, version?: string | null): string {
  const cleanVer = version && /^\d+$/.test(String(version)) ? String(version) : "0";
  return cleanVer === "0" ? baseKey : `${baseKey}:v${cleanVer}`;
}

export function getCategoryPoolZsetKeyEdge(
  countryPoolKey: string,
  category: string,
  poolVersion?: string | null,
): string {
  const safeCountry = (countryPoolKey || "__global__").trim().toLowerCase() || "__global__";
  const safeCategory = ALL_POOL_SET_EDGE.has(category)
    ? category
    : normalizeAdPoolCategoryEdge(category);
  return formatVersionedCacheKeyEdge(`pool:cat:zset:${safeCountry}:${safeCategory}`, poolVersion);
}

export function getCategoryBidZsetKeyEdge(category: string): string {
  const safeCategory = ALL_POOL_SET_EDGE.has(category)
    ? category
    : normalizeAdPoolCategoryEdge(category);
  return `bids:zset:${safeCategory}`;
}

export function getEffectiveBidPriceEdge(ad: Record<string, unknown>): number {
  const bid = Number(ad?.bid_price || 0);
  const cpi = Number(ad?.cost_per_impression || ad?.impression || 0);
  return bid > 0 ? bid : cpi;
}

export function isBiddedAdCandidateEdge(ad: Record<string, unknown>): boolean {
  if (ad?.is_admin_post) return false;
  const bid = Number(ad?.bid_price || 0);
  const cpi = Number(ad?.cost_per_impression || ad?.impression || 0);
  return Boolean(ad?.is_bidded) || (bid > 0 && bid > cpi);
}

export function resolveBidZsetCategoryEdge(
  adType?: unknown,
  industry?: unknown,
  isAdminPost?: boolean | null,
): PoolCategoryEdge {
  if (isAdminPost) return "platform";
  if (adType !== undefined && adType !== null && String(adType).trim() !== "") {
    return normalizeAdPoolCategoryEdge(adType, isAdminPost);
  }
  const firstInd = Array.isArray(industry) ? industry[0] : industry;
  if (firstInd !== undefined && firstInd !== null && String(firstInd).trim() !== "") {
    const direct = normalizeAdPoolCategoryEdge(firstInd, false);
    if (direct !== "general") return direct;
    const tok = normalizeTargetingTokenEdge(firstInd);
    const inferred = DIM_TOKEN_TO_CATS_EDGE.industry?.get(tok) || ALL_TOKEN_TO_CATS_EDGE.get(tok);
    if (inferred && inferred.length > 0) return inferred[0];
  }
  return "business";
}

export function getCategoryAuctionPoolScoreEdge(ad: Record<string, unknown>): number {
  const effectiveBid = Math.max(0, getEffectiveBidPriceEdge(ad));
  return (isBiddedAdCandidateEdge(ad) ? 1_000_000_000 : 0) + effectiveBid;
}

export function getAuctionPoolScoreEdge(ad: Record<string, unknown>): number {
  return Math.max(0, getEffectiveBidPriceEdge(ad));
}

export function resolveViewerRelevantCategoriesEdge(
  viewer?: Record<string, unknown> | null,
): PoolCategoryEdge[] {
  if (!viewer) return [...ALL_POOL_CATEGORIES_EDGE];

  const matched = new Set<PoolCategoryEdge>();
  let sawAnyToken = false;

  for (const dim of TARGETING_DIMS_EDGE) {
    const tokens = parseProfileTokensEdge(viewer[dim]);
    if (tokens.length === 0) continue;
    sawAnyToken = true;
    const dimMap = DIM_TOKEN_TO_CATS_EDGE[dim];
    for (const tok of tokens) {
      if (tok === "all" || tok === "any" || tok === "everyone" || tok === "*") {
        return [...ALL_POOL_CATEGORIES_EDGE];
      }
      const cats = dimMap?.get(tok) || ALL_TOKEN_TO_CATS_EDGE.get(tok);
      if (cats) {
        for (const cat of cats) matched.add(cat);
      }
    }
  }

  if (!sawAnyToken || matched.size === 0) {
    return [...ALL_POOL_CATEGORIES_EDGE];
  }

  matched.add("platform");
  matched.add("general");
  return Array.from(matched);
}

/**
 * Best-effort single-ad removal from category-sharded Redis ZSET pools, bid ZSETs,
 * and `ad:detail:*` (mirrors Web `evictAdFromRedisCategoryPools` in lib/feed/categoryPoolKeys.ts).
 * Strictly O(1) per country/category — never runs SCAN storms.
 */
export async function evictAdFromRedisCategoryPoolsEdge(
  adId: string,
  options: { adType?: unknown; isAdminPost?: boolean | null; country?: string | string[] | null } = {},
): Promise<void> {
  if (!adId) return;
  const idStr = String(adId).trim();
  if (!idStr) return;

  const hasKnownType =
    options.isAdminPost === true ||
    (options.adType !== undefined && options.adType !== null && String(options.adType).trim() !== "");
  const categories: PoolCategoryEdge[] = hasKnownType
    ? [normalizeAdPoolCategoryEdge(options.adType, options.isAdminPost)]
    : [...ALL_POOL_CATEGORIES_EDGE];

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
      const key = getPoolCountryKeyEdge(part);
      if (key) countryKeys.add(key);
    }
  }

  let version = "0";
  try {
    const verRes = await upstashPipeline([["GET", FEED_POOL_VERSION_KEY_EDGE]], 400).catch(() => null);
    const rawVer = verRes?.[0]?.result;
    if (rawVer && /^\d+$/.test(String(rawVer))) version = String(rawVer);
  } catch {}
  const versions = version !== "0" ? ["0", version] : ["0"];

  const commands: Array<Array<string | number>> = [
    ["DEL", `ad:detail:${idStr}`],
    ["DEL", `ad:public:status:${idStr}`],
    ["INCR", "admin:campaigns:version"],
  ];
  for (const cat of categories) {
    commands.push(["ZREM", getCategoryBidZsetKeyEdge(cat), idStr]);
    for (const ck of countryKeys) {
      for (const ver of versions) {
        commands.push(["ZREM", getCategoryPoolZsetKeyEdge(ck, cat, ver), idStr]);
      }
    }
    commands.push(["ZREM", `pool:cat:zset:${cat}`, idStr]);
  }
  for (const ver of versions) {
    commands.push(["ZREM", formatVersionedCacheKeyEdge("pool:cat:zset:__global__:targeting_all", ver), idStr]);
    for (const ck of countryKeys) {
      commands.push(["ZREM", formatVersionedCacheKeyEdge(`pool:cat:zset:${ck}:targeting_all`, ver), idStr]);
    }
  }

  try {
    const CHUNK_SIZE = 200;
    for (let offset = 0; offset < commands.length; offset += CHUNK_SIZE) {
      await upstashPipeline(commands.slice(offset, offset + CHUNK_SIZE)).catch(() => null);
    }
  } catch {
    // Non-blocking best-effort Redis pool eviction
  }
}

/**
 * O(1) highlights pool invalidation matching Web `invalidateTargetedHighlightCache` /
 * `invalidateAllHighlights` (bumps `highlights:v4:ver` for all sharded pools & city-scoped results,
 * plus evicts legacy `highlights:active_pool:v3` / bumps `highlights:v3:ver`).
 */
export async function invalidateHighlightsPoolCacheEdge(highlightId?: string): Promise<void> {
  try {
    const evictors = (
      globalThis as unknown as {
        __xeaEdgeHighlightMetaEvictors?: Set<(id?: string) => void>;
      }
    ).__xeaEdgeHighlightMetaEvictors;
    if (evictors) {
      for (const fn of evictors) {
        try {
          fn(highlightId);
        } catch {}
      }
    }
    const cleanId = String(highlightId || "").trim();
    const commands: Array<Array<string | number>> = [
      ["INCR", "highlights:v4:ver"],
      ["DEL", "highlights:active_pool:v3"],
      ["INCR", "highlights:v3:ver"],
      ["INCR", "admin:campaigns:version"],
    ];
    if (cleanId) {
      commands.push(["DEL", `hl:meta:${cleanId}`]);
    }
    await upstashPipeline(commands).catch(() => null);
    // Best-effort SCAN+DEL of hl:highest_bid:* so top-bid guidance stays fresh
    let cursor = "0";
    for (let i = 0; i < 10; i++) {
      const scanRes = await upstashPipeline([
        ["SCAN", cursor, "MATCH", "hl:highest_bid:*", "COUNT", 100],
      ]).catch(() => null);
      const tuple = scanRes?.[0]?.result;
      if (!Array.isArray(tuple) || tuple.length < 2) break;
      cursor = String(tuple[0] ?? "0");
      const batch = Array.isArray(tuple[1])
        ? tuple[1].map((k) => String(k || "")).filter(Boolean)
        : [];
      if (batch.length > 0) {
        const uniqueBatch = Array.from(new Set(batch));
        const CHUNK_SIZE = 200;
        for (let offset = 0; offset < uniqueBatch.length; offset += CHUNK_SIZE) {
          const chunk = uniqueBatch.slice(offset, offset + CHUNK_SIZE);
          await upstashPipeline(chunk.map((k) => ["DEL", k])).catch(() => null);
        }
      }
      if (cursor === "0") break;
    }
  } catch {
    // Non-blocking best-effort Redis highlights invalidation
  }
}

export interface SyncBiddedAdEdgeParams {
  adId: string;
  userEmail: string;
  adType?: string | null;
  industry?: unknown;
  costPerImpression?: number | string | null;
  bidPrice?: number | string | null;
  isBidded?: boolean | null;
  isAdminPost?: boolean | null;
}

/**
 * Edge mirror of Web `syncBiddedAdActivation` (lib/ads/biddedAdsSync.ts).
 * Keeps `bidded_ads` + per-category Redis `bids:zset:${category}` + `attention:market_rates`
 * in sync whenever a bidded campaign is activated or boosted.
 */
export async function syncBiddedAdActivationEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  params: SyncBiddedAdEdgeParams,
): Promise<{ synced: boolean; industry: string; bidPrice: number }> {
  const bidRate = Number(params.bidPrice || params.costPerImpression || 0);
  const isBidded =
    !params.isAdminPost &&
    Boolean(params.isBidded) &&
    Number.isFinite(bidRate) &&
    bidRate > 0;

  const industry = resolveBidZsetCategoryEdge(
    params.adType,
    params.industry,
    Boolean(params.isAdminPost),
  );

  if (!isBidded || !params.adId) {
    return { synced: false, industry, bidPrice: 0 };
  }

  const emailLower = String(params.userEmail || "").toLowerCase().trim();

  try {
    let usedAtomicRpc = false;
    let shouldFallbackToInsertFirst = typeof supabaseAdmin?.rpc !== "function";

    if (!shouldFallbackToInsertFirst) {
      const rpcRes = await supabaseAdmin.rpc("upsert_bidded_ad_atomic", {
        p_ad_id: params.adId,
        p_user_email: emailLower,
        p_industry: industry,
        p_bid_price: bidRate,
        p_is_active: true,
      });
      const rpcErr = rpcRes?.error;
      if (!rpcErr) {
        usedAtomicRpc = true;
      } else {
        const errCode = String(rpcErr?.code || "");
        const errMsg = String(rpcErr?.message || "");
        const isMissingRpc =
          /^(42883|PGRST202)$/i.test(errCode) ||
          /(?:could not find the function\b[^\n]*upsert_bidded_ad_atomic\b|function\s+(?:public\.)?upsert_bidded_ad_atomic\b[^\n]*does not exist|undefined function)/i.test(errMsg);
        if (isMissingRpc) {
          shouldFallbackToInsertFirst = true;
        } else {
          console.warn("⚠️ bidded_ads atomic sync warning:", rpcErr);
        }
      }
    }

    // Pre-migration fallback only (when upsert_bidded_ad_atomic is not yet deployed):
    // insert the new row FIRST so a failed write never wipes an existing live bid,
    // then prune older duplicate rows for this ad_id only if we received the new row id.
    if (!usedAtomicRpc && shouldFallbackToInsertFirst) {
      const insertChain = supabaseAdmin.from("bidded_ads").insert([
        {
          ad_id: params.adId,
          user_email: emailLower,
          industry,
          bid_price: bidRate,
          is_active: true,
        },
      ]);
      const insRes =
        typeof insertChain?.select === "function"
          ? await insertChain.select("id").maybeSingle()
          : await insertChain;
      if (insRes?.error) {
        console.warn("⚠️ bidded_ads insert sync warning:", insRes.error);
      } else {
        const insertedId =
          insRes?.data?.id ?? (Array.isArray(insRes?.data) ? insRes.data[0]?.id : undefined);
        if (insertedId) {
          const delBase = supabaseAdmin.from("bidded_ads").delete().eq("ad_id", params.adId);
          if (typeof delBase?.neq === "function") {
            const delRes = await delBase.neq("id", insertedId);
            if (delRes?.error) {
              console.warn("⚠️ bidded_ads dedup cleanup warning:", delRes.error);
            }
          }
        }
      }
    }
  } catch (dbErr) {
    console.warn("⚠️ bidded_ads sync error:", dbErr);
  }

  try {
    const pipeRes = await upstashPipeline([
      ["ZADD", getCategoryBidZsetKeyEdge(industry), bidRate, String(params.adId)],
      ["DEL", "attention:market_rates"],
    ]);
    if (!pipeRes) {
      const hasRedisConfig = Boolean(
        (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
          (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
      );
      if (hasRedisConfig) {
        console.warn("⚠️ Redis ZSET sync warning: Upstash pipeline returned null", {
          adId: params.adId,
          industry,
        });
      }
    } else if (pipeRes.some((entry) => entry?.error)) {
      console.warn("⚠️ Redis ZSET sync warning:", {
        adId: params.adId,
        industry,
        errors: pipeRes.filter((entry) => entry?.error).map((entry) => entry.error),
      });
    }
  } catch (redisErr) {
    console.warn("⚠️ Redis ZSET sync warning:", redisErr);
  }

  return { synced: true, industry, bidPrice: bidRate };
}

/**
 * Invalidates cached Redis remaining impression budget (`ad:budget_rem:${adId}`)
 * and negative unavailability marker (`ad:unavailable:${adId}`) so boosts,
 * continuations, budget updates, or reactivations resume delivery immediately
 * instead of waiting for the 30-minute TTL to expire.
 */
export async function invalidateAdBudgetCacheEdge(adId: string): Promise<void> {
  const idStr = String(adId || "").trim();
  if (!idStr) return;
  try {
    await upstashPipeline([
      ["DEL", `ad:budget_rem:${idStr}`],
      ["DEL", `ad:unavailable:${idStr}`],
    ]).catch(() => null);
  } catch {
    // Non-blocking best-effort Redis budget cache invalidation
  }
}

/**
 * Invalidates the advertiser's My Ads & campaign analytics Redis cache keys
 * (`user:campaigns:${email}`, `user:campaign_analytics:${email}`) matching Web
 * `invalidateCachedUserCampaigns` (lib/utils/cache/campaignsCache.ts).
 */
export async function invalidateUserCampaignsCacheEdge(ownerEmail: string): Promise<void> {
  const emailLower = String(ownerEmail || "").toLowerCase().trim();
  if (!emailLower) return;
  try {
    await upstashPipeline([
      ["DEL", `user:campaigns:${emailLower}`],
      ["DEL", `edge:campaigns:v1:${emailLower}`],
      ["DEL", `user:campaign_analytics:${emailLower}`],
    ]).catch(() => null);
  } catch {
    // Non-blocking best-effort Redis cache invalidation
  }
}
