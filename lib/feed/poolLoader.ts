import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { cachePublisherBlockedState, l1BlockedPublisherCache } from "@/lib/ads/publisherBlockStatus";
import { fetchActiveDeactivatedEmailSet } from "@/lib/security/deactivatedTombstone";
import {
  AD_DETAIL_TTL_SECONDS,
  AD_SELECT_FIELDS,
  AD_SELECT_FIELDS_FALLBACK,
  AD_SELECT_FIELDS_MINIMAL,
  L1_SHARED_ADS_POOL_TTL_MS,
  getFeedPoolCacheVersion,
  inFlightCampaignPoolPromises,
  l1AdDetailsCache,
  l1SharedCampaignsPool,
} from "./feedCaches";
import {
  ALL_POOL_CATEGORIES,
  CANONICAL_AD_CATEGORIES,
  formatVersionedCacheKey,
  getAuctionPoolScore,
  getCategoryAuctionPoolScore,
  getCategoryPoolZsetKey,
  getEffectiveBidPrice,
  getPoolCountryKey,
  normalizeAdPoolCategory,
  resolveAdPoolCategory,
  resolveViewerRelevantCategories,
} from "./categoryPoolKeys";

export {
  l1PublisherProfilesCache,
  formatPublisherProfile,
  getOpaquePublisherKey,
  sanitizePublicPublisherProfile,
  sanitizePublicFeedItems,
  isPublisherAccountBlocked,
  hydratePublisherProfiles,
} from "./publisherProfiles";

export {
  getEffectiveBidPrice,
  getAuctionPoolScore,
  getCategoryAuctionPoolScore,
  getCategoryPoolZsetKey,
  resolveAdPoolCategory,
  resolveViewerRelevantCategories,
};

const POOL_ZSET_TTL_SEC = 30;
const TARGETING_ALL_SHARD_KEY = "targeting_all";
const MAX_POOL_ZSET_MEMBERS = 400;

// Single-key atomic ZSET refresh (100% Redis Cluster safe; eliminates DEL+ZADD empty-pool race window).
// KEYS[1] = zsetKey
// ARGV[1] = ttlSeconds, ARGV[2] = maxKeep, ARGV[3..] = score1, member1, ...
const ATOMIC_ZSET_SWAP_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1]) or 30
local maxKeep = tonumber(ARGV[2]) or 400
local unpackFn = unpack or table.unpack
local keep = {}
local addArgs = {}
for i = 3, #ARGV, 2 do
  local score = tonumber(ARGV[i])
  local member = ARGV[i + 1]
  if score and score == score and member then
    keep[member] = true
    addArgs[#addArgs + 1] = score
    addArgs[#addArgs + 1] = member
  end
end
if #addArgs == 0 then
  return 0
end
local existing = redis.call("ZRANGE", key, 0, -1)
local toRemove = {}
for _, m in ipairs(existing) do
  if not keep[m] then
    toRemove[#toRemove + 1] = m
  end
end
for i = 1, #toRemove, 100 do
  local chunk = {}
  for j = i, math.min(i + 99, #toRemove) do
    chunk[#chunk + 1] = toRemove[j]
  end
  redis.call("ZREM", key, unpackFn(chunk))
end
for i = 1, #addArgs, 200 do
  local chunk = {}
  for j = i, math.min(i + 199, #addArgs) do
    chunk[#chunk + 1] = addArgs[j]
  end
  redis.call("ZADD", key, unpackFn(chunk))
end
local card = redis.call("ZCARD", key)
if maxKeep > 0 and card > maxKeep then
  redis.call("ZREMRANGEBYRANK", key, 0, card - maxKeep - 1)
end
redis.call("EXPIRE", key, ttl)
return #addArgs / 2
`;

function isValidCachedAdForShard(raw: unknown, category: string): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const ad = raw as Record<string, any>;
  if (!ad.id) return false;
  if (ad.completed_at || ad.is_paused === true) return false;
  const stmt = String(ad.admin_statement || "").toUpperCase();
  if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:")) return false;
  const targetImp = Number(ad.impressions || 0);
  const currentImp = Number(ad.impression_count || 0);
  if (!ad.is_admin_post && targetImp > 0 && currentImp >= targetImp) return false;
  if (category === TARGETING_ALL_SHARD_KEY) {
    return Boolean(ad.targeting_all);
  }
  return resolveAdPoolCategory(ad) === category;
}

async function fetchAdsByIdsFromDb(
  ids: string[]
): Promise<{ rows: any[]; failed: boolean }> {
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id || "").trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { rows: [], failed: false };

  const CHUNK_SIZE = 200;
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    chunks.push(uniqueIds.slice(i, i + CHUNK_SIZE));
  }

  const runChunk = async (chunk: string[]) => {
    const primary = await supabaseReadOnly
      .from("addsactive")
      .select(AD_SELECT_FIELDS)
      .in("id", chunk);
    if (!primary.error && Array.isArray(primary.data)) {
      return { data: primary.data, error: null };
    }
    const fallback = await supabaseReadOnly
      .from("addsactive")
      .select(AD_SELECT_FIELDS_FALLBACK)
      .in("id", chunk);
    if (!fallback.error && Array.isArray(fallback.data)) {
      return { data: fallback.data, error: null };
    }
    const minimal = await supabaseReadOnly
      .from("addsactive")
      .select(AD_SELECT_FIELDS_MINIMAL)
      .in("id", chunk);
    return { data: Array.isArray(minimal.data) ? minimal.data : null, error: minimal.error || null };
  };

  try {
    const results = await Promise.all(chunks.map((c) => runChunk(c)));
    if (results.some((r) => r.error || !Array.isArray(r.data))) {
      return { rows: [], failed: true };
    }
    return { rows: results.flatMap((r) => r.data || []), failed: false };
  } catch {
    return { rows: [], failed: true };
  }
}

function removeStaleZsetMembers(zsetKey: string, staleIds: string[]): void {
  if (staleIds.length === 0 || !isRedisReady()) return;
  const uniqueStale = Array.from(new Set(staleIds.filter(Boolean)));
  if (uniqueStale.length === 0) return;
  if (typeof (redisConnection as any).zrem === "function") {
    void Promise.resolve((redisConnection as any).zrem(zsetKey, ...uniqueStale)).catch(() => {});
  } else if (typeof (redisConnection as any).pipeline === "function") {
    try {
      const p: any = (redisConnection as any).pipeline();
      if (typeof p?.zrem === "function") {
        p.zrem(zsetKey, ...uniqueStale);
        void Promise.resolve(p.exec?.()).catch(() => {});
      }
    } catch {}
  }
}

function applyCountryFilter(q: any, poolKey: string, cleanCountry: string): any {
  if (poolKey === "__global__") return q;
  const safeCountry = cleanCountry.replace(/[,()*%\\'"]/g, "").trim();
  if (!safeCountry) return q;
  const titleCountry = safeCountry
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ""))
    .join(" ");
  const countryVariants = Array.from(
    new Set(
      [
        safeCountry,
        safeCountry.toLowerCase(),
        safeCountry.toUpperCase(),
        titleCountry,
        "all",
        "All",
        "ALL",
        "global",
        "Global",
      ].filter(Boolean)
    )
  );
  return q.or(
    `targeting_all.eq.true,is_admin_post.eq.true,country.is.null,country.eq.,country.in.(${countryVariants.join(",")})`
  );
}

function applyCategoryFilter(q: any, category: string): any {
  if (!q) return q;
  if (category === TARGETING_ALL_SHARD_KEY) {
    return typeof q.eq === "function" ? q.eq("targeting_all", true) : q;
  }
  if (category === "platform") {
    return typeof q.or === "function"
      ? q.or("is_admin_post.eq.true,ad_type.eq.admin_broadcast,ad_type.eq.Admin Broadcast")
      : typeof q.eq === "function"
      ? q.eq("is_admin_post", true)
      : q;
  }
  if (category === "politics") {
    return typeof q.or === "function"
      ? q.or("ad_type.eq.politics,ad_type.eq.Politics,ad_type.eq.religion,ad_type.eq.Religion")
      : typeof q.eq === "function"
      ? q.eq("ad_type", "politics")
      : q;
  }
  if (category === "creators_and_artist") {
    return typeof q.or === "function"
      ? q.or(
          'ad_type.eq.creators_and_artist,ad_type.eq."Creators & Artist",ad_type.eq."Creators&Artist",ad_type.eq.creator,ad_type.eq.creators,ad_type.eq.creators_artist,ad_type.eq.creators_and_artists,ad_type.eq.creator_and_artist'
        )
      : typeof q.eq === "function"
      ? q.eq("ad_type", "creators_and_artist")
      : q;
  }
  if (category === "product_sales") {
    return typeof q.or === "function"
      ? q.or("ad_type.eq.product_sales,ad_type.eq.product,ad_type.eq.products,ad_type.eq.product_sale")
      : typeof q.eq === "function"
      ? q.eq("ad_type", "product_sales")
      : q;
  }
  if (category === "individual") {
    return typeof q.or === "function"
      ? q.or("ad_type.eq.individual,ad_type.eq.Individual")
      : typeof q.eq === "function"
      ? q.eq("ad_type", "individual")
      : q;
  }
  if (category === "business") {
    return typeof q.or === "function"
      ? q.or("ad_type.eq.business,ad_type.eq.Business")
      : typeof q.eq === "function"
      ? q.eq("ad_type", "business")
      : q;
  }
  if (category === "government") {
    return typeof q.or === "function"
      ? q.or("ad_type.eq.government,ad_type.eq.Government")
      : typeof q.eq === "function"
      ? q.eq("ad_type", "government")
      : q;
  }
  if (category === "general") {
    return typeof q.or === "function"
      ? q.or("ad_type.is.null,ad_type.eq.,ad_type.eq.general,ad_type.eq.General,ad_type.eq.other")
      : q;
  }
  return typeof q.eq === "function" ? q.eq("ad_type", category) : q;
}

function getSliceLimitsForCategory(category: string): {
  main: number;
  standard: number;
  rollover: number;
} {
  if (category === "platform") {
    return { main: 40, standard: 0, rollover: 0 };
  }
  if (category === TARGETING_ALL_SHARD_KEY) {
    return { main: 100, standard: 50, rollover: 30 };
  }
  if (category === "general") {
    return { main: 80, standard: 40, rollover: 30 };
  }
  // Bounded below MAX_POOL_ZSET_MEMBERS (400) while widening coverage for bidded ads #81-#150
  // and non-top-city geo targets without extra DB round-trips.
  return { main: 150, standard: 75, rollover: 50 };
}

async function filterDeactivatedOwnersFromPoolWithStatus(rows: any[]): Promise<{
  rows: any[];
  confirmedBlockedIds: string[];
  errored: boolean;
}> {
  if (rows.length === 0) return { rows, confirmedBlockedIds: [], errored: false };
  try {
    const ownerEmails = Array.from(
      new Set(
        rows
          .map((ad: any) => (ad.user_email || ad.email || "").toLowerCase().trim())
          .filter(Boolean)
      )
    );
    if (ownerEmails.length === 0) return { rows, confirmedBlockedIds: [], errored: false };

    const confirmedBlockedOwners = new Set<string>();
    const errorHiddenOwners = new Set<string>();
    const nowMs = Date.now();
    const uncachedForDb: string[] = [];

    for (const em of ownerEmails) {
      const cached = l1BlockedPublisherCache.get(em);
      if (cached && nowMs < cached.expiresAt) {
        if (cached.blocked) confirmedBlockedOwners.add(em);
      } else {
        uncachedForDb.push(em);
      }
    }

    const hasRedis = isRedisReady();
    const hasMget = hasRedis && typeof (redisConnection as any).mget === "function";
    const hasSmismember = hasRedis && typeof (redisConnection as any).smismember === "function";

    const keys = hasMget
      ? [
          ...ownerEmails.map((e) => `deactivated:${e}`),
          ...ownerEmails.map((e) => `perm_banned:${e}`),
        ]
      : [];

    const [flags, memberFlags, dbTombstoneRes] = await Promise.all([
      hasMget
        ? Promise.resolve((redisConnection as any).mget(...keys)).catch(() => [])
        : Promise.resolve([]),
      hasSmismember
        ? Promise.resolve(
            (redisConnection as any).smismember("deactivated:users", ...ownerEmails)
          ).catch(() => [])
        : Promise.resolve([]),
      uncachedForDb.length > 0
        ? fetchActiveDeactivatedEmailSet(supabaseReadOnly, uncachedForDb)
        : Promise.resolve({ set: new Set<string>(), errored: false }),
    ]);

    if (Array.isArray(flags) && flags.length === keys.length) {
      const half = ownerEmails.length;
      ownerEmails.forEach((em, idx) => {
        if (flags[idx] || flags[idx + half]) {
          confirmedBlockedOwners.add(em);
          cachePublisherBlockedState(em, true);
        }
      });
    }
    if (Array.isArray(memberFlags) && memberFlags.length === ownerEmails.length) {
      ownerEmails.forEach((em, idx) => {
        if (Number(memberFlags[idx]) === 1) {
          confirmedBlockedOwners.add(em);
          cachePublisherBlockedState(em, true);
        }
      });
    }
    for (const em of dbTombstoneRes.set) {
      confirmedBlockedOwners.add(em);
      cachePublisherBlockedState(em, true);
    }
    if (dbTombstoneRes.errored) {
      // Fail safely on deactivated_users lookup error: hide uncached owners for this request
      // WITHOUT marking them as confirmed-blocked or evicting them from Redis category ZSETs.
      for (const em of uncachedForDb) {
        if (!confirmedBlockedOwners.has(em)) {
          errorHiddenOwners.add(em);
        }
      }
    } else {
      for (const em of uncachedForDb) {
        if (!confirmedBlockedOwners.has(em)) {
          cachePublisherBlockedState(em, false);
        }
      }
    }

    if (confirmedBlockedOwners.size > 0 || errorHiddenOwners.size > 0) {
      const confirmedBlockedIds: string[] = [];
      const filteredRows = rows.filter((ad: any) => {
        const owner = (ad.user_email || ad.email || "").toLowerCase().trim();
        if (!owner) return true;
        if (confirmedBlockedOwners.has(owner)) {
          if (ad?.id) confirmedBlockedIds.push(String(ad.id));
          return false;
        }
        if (errorHiddenOwners.has(owner)) {
          return false;
        }
        return true;
      });
      return {
        rows: filteredRows,
        confirmedBlockedIds,
        errored: Boolean(dbTombstoneRes.errored),
      };
    }
    return { rows, confirmedBlockedIds: [], errored: Boolean(dbTombstoneRes.errored) };
  } catch {
    // Fail safely when block verification throws unexpectedly without evicting Redis ZSETs
    return { rows: [], confirmedBlockedIds: [], errored: true };
  }
}

async function filterDeactivatedOwnersFromPool(rows: any[]): Promise<{ rows: any[]; errored: boolean }> {
  const res = await filterDeactivatedOwnersFromPoolWithStatus(rows);
  return { rows: res.rows, errored: res.errored };
}

async function loadCategoryPoolFromDb(
  poolKey: string,
  cleanCountry: string,
  category: string
): Promise<{ rows: any[]; blockCheckErrored: boolean }> {
  const limits = getSliceLimitsForCategory(category);

  const buildQuery = async (
    fields: string,
    sliceMode: "main" | "standard" | "rollover" = "main"
  ) => {
    const sliceLimit = limits[sliceMode];
    if (sliceLimit <= 0) return { data: [], error: null };

    let q: any = supabaseReadOnly
      .from("addsactive")
      .select(fields)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false");

    q = applyCategoryFilter(q, category);

    if (sliceMode === "rollover") {
      if (typeof q?.eq !== "function") {
        return { data: [], error: null };
      }
      q = q.eq("is_rollover", true);
    } else if (sliceMode === "standard" && typeof q?.or === "function") {
      q = q.or("is_bidded.is.null,is_bidded.eq.false");
    }

    q = applyCountryFilter(q, poolKey, cleanCountry);

    return q
      .order("bid_price", { ascending: false, nullsFirst: false })
      .order("cost_per_impression", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(sliceLimit);
  };

  let activeFieldList = AD_SELECT_FIELDS;
  const primaryRes = await buildQuery(AD_SELECT_FIELDS, "main");
  let mainAds = primaryRes.data;

  if (primaryRes.error) {
    activeFieldList = AD_SELECT_FIELDS_FALLBACK;
    const fallbackRes = await buildQuery(AD_SELECT_FIELDS_FALLBACK, "main");
    mainAds = fallbackRes.data;
    if (fallbackRes.error) {
      activeFieldList = AD_SELECT_FIELDS_MINIMAL;
      const minimalRes = await buildQuery(AD_SELECT_FIELDS_MINIMAL, "main");
      mainAds = minimalRes.data;
    }
  }

  const [standardRes, rolloverRes] = await Promise.all([
    limits.standard > 0
      ? Promise.resolve(buildQuery(activeFieldList, "standard")).catch(() => ({
          data: null,
          error: null,
        }))
      : Promise.resolve({ data: [], error: null }),
    limits.rollover > 0
      ? Promise.resolve(buildQuery(activeFieldList, "rollover")).catch(() => ({
          data: null,
          error: null,
        }))
      : Promise.resolve({ data: [], error: null }),
  ]);

  const mergedById = new Map<string, any>();
  (mainAds || []).forEach((ad: any) => {
    if (ad?.id) mergedById.set(String(ad.id), ad);
  });
  if (!standardRes?.error && Array.isArray(standardRes?.data)) {
    standardRes.data.forEach((ad: any) => {
      if (ad?.id && !mergedById.has(String(ad.id))) {
        mergedById.set(String(ad.id), ad);
      }
    });
  }
  if (!rolloverRes?.error && Array.isArray(rolloverRes?.data)) {
    rolloverRes.data.forEach((ad: any) => {
      if (ad?.id && !mergedById.has(String(ad.id))) {
        mergedById.set(String(ad.id), ad);
      }
    });
  }

  let rows = Array.from(mergedById.values()).filter((ad: any) => {
    if (!ad || ad.completed_at || ad.is_paused === true) return false;
    const targetImp = Number(ad.impressions || 0);
    const currentImp = Number(ad.impression_count || 0);
    if (!ad.is_admin_post && targetImp > 0 && currentImp >= targetImp) return false;
    if (category === TARGETING_ALL_SHARD_KEY) {
      return Boolean(ad.targeting_all);
    }
    return resolveAdPoolCategory(ad) === category;
  });

  const deactFilterRes = await filterDeactivatedOwnersFromPool(rows);
  rows = deactFilterRes.rows;

  // Within this single category shard, bidded ads strictly lead unbidded floor ads.
  // For the cross-category `targeting_all` shard, sort by category-neutral effective bid.
  rows = [...rows].sort((a, b) =>
    category === TARGETING_ALL_SHARD_KEY
      ? getAuctionPoolScore(b) - getAuctionPoolScore(a)
      : getCategoryAuctionPoolScore(b) - getCategoryAuctionPoolScore(a)
  );

  return { rows, blockCheckErrored: deactFilterRes.errored };
}

async function loadSingleCategoryPool(
  poolKey: string,
  cleanCountry: string,
  category: string,
  poolVersion = "0"
): Promise<any[]> {
  const cacheKey = formatVersionedCacheKey(`${poolKey}:${category}`, poolVersion);
  const cachedPool = l1SharedCampaignsPool.get(cacheKey);
  if (cachedPool && Date.now() < cachedPool.expiresAt) {
    return cachedPool.ads;
  }

  const existingPromise = inFlightCampaignPoolPromises.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const zsetKey =
    category === TARGETING_ALL_SHARD_KEY
      ? formatVersionedCacheKey(`pool:cat:zset:${poolKey}:${TARGETING_ALL_SHARD_KEY}`, poolVersion)
      : getCategoryPoolZsetKey(poolKey, category, poolVersion);

  const fetchPromise = (async () => {
    try {
      // L2 Pre-Sharded Category ZSET Fast Path (O(log N + K) per category)
      if (
        isRedisReady() &&
        typeof (redisConnection as any).zrevrange === "function" &&
        typeof (redisConnection as any).mget === "function"
      ) {
        try {
          const limits = getSliceLimitsForCategory(category);
          const maxPull = Math.max(40, limits.main + limits.standard + limits.rollover - 1);
          const topIds: string[] = await (redisConnection as any).zrevrange(
            zsetKey,
            0,
            maxPull
          );
          if (Array.isArray(topIds) && topIds.length > 0) {
            const detailKeys = topIds.map((id) => `ad:detail:${id}`);
            const rawDetails: Array<string | null> = await (redisConnection as any).mget(
              ...detailKeys
            );
            if (Array.isArray(rawDetails) && rawDetails.length === topIds.length) {
              const hydratedById = new Map<string, any>();
              const missingIds: string[] = [];
              const staleZremIds: string[] = [];

              for (let i = 0; i < rawDetails.length; i++) {
                const id = String(topIds[i] || "").trim();
                if (!id) continue;
                const raw = rawDetails[i];
                if (!raw) {
                  missingIds.push(id);
                  continue;
                }
                try {
                  const parsed = JSON.parse(raw);
                  if (!isValidCachedAdForShard(parsed, category)) {
                    l1AdDetailsCache.delete(id);
                    staleZremIds.push(id);
                    continue;
                  }
                  hydratedById.set(String(parsed.id || id), parsed);
                } catch {
                  l1AdDetailsCache.delete(id);
                  staleZremIds.push(id);
                }
              }

              // Plain detail expiry with >= 1 valid hit (and bounded miss ratio): fetch ONLY missing IDs instead of discarding all cached hits!
              let fetchMissingFailed = false;
              const tooManyMissing =
                missingIds.length === topIds.length ||
                (topIds.length >= 20 && missingIds.length > topIds.length * 0.8);
              if (missingIds.length > 0 && !tooManyMissing) {
                const missingRes = await fetchAdsByIdsFromDb(missingIds);
                if (missingRes.failed) {
                  fetchMissingFailed = true;
                } else {
                  const foundIds = new Set<string>();
                  const validFetchedRows: any[] = [];
                  for (const row of missingRes.rows) {
                    const rid = String(row?.id || "").trim();
                    if (!rid) continue;
                    foundIds.add(rid);
                    if (!isValidCachedAdForShard(row, category)) {
                      l1AdDetailsCache.delete(rid);
                      staleZremIds.push(rid);
                      continue;
                    }
                    validFetchedRows.push(row);
                  }
                  for (const id of missingIds) {
                    if (!foundIds.has(id)) {
                      l1AdDetailsCache.delete(id);
                      staleZremIds.push(id);
                    }
                  }
                  const activeFetchedRes = await filterDeactivatedOwnersFromPoolWithStatus(validFetchedRows);
                  const activeFetchedRows = activeFetchedRes.rows;
                  for (const rid of activeFetchedRes.confirmedBlockedIds) {
                    l1AdDetailsCache.delete(rid);
                    staleZremIds.push(rid);
                  }
                  if (activeFetchedRows.length > 0) {
                    const detailExp = Date.now() + AD_DETAIL_TTL_SECONDS * 1000;
                    const backfillPipe =
                      typeof (redisConnection as any).pipeline === "function"
                        ? (redisConnection as any).pipeline()
                        : null;
                    for (const row of activeFetchedRows) {
                      const rid = String(row.id);
                      hydratedById.set(rid, row);
                      l1AdDetailsCache.set(rid, { ad: row, expiresAt: detailExp });
                      if (backfillPipe && typeof backfillPipe.set === "function") {
                        backfillPipe.set(
                          `ad:detail:${rid}`,
                          JSON.stringify(row),
                          "EX",
                          AD_DETAIL_TTL_SECONDS
                        );
                      }
                    }
                    if (backfillPipe && typeof backfillPipe.exec === "function") {
                      void Promise.resolve(backfillPipe.exec()).catch(() => {});
                    }
                  }
                }
              }

              let didFlushStaleZrem = false;
              if (!fetchMissingFailed && !tooManyMissing && hydratedById.size > 0) {
                const preFilterHydrated = Array.from(hydratedById.values());
                const activeHydratedRes = await filterDeactivatedOwnersFromPoolWithStatus(preFilterHydrated);
                const activeHydrated = activeHydratedRes.rows;
                for (const rid of activeHydratedRes.confirmedBlockedIds) {
                  l1AdDetailsCache.delete(rid);
                  staleZremIds.push(rid);
                }
                if (staleZremIds.length > 0) {
                  didFlushStaleZrem = true;
                  removeStaleZsetMembers(zsetKey, staleZremIds);
                }
                if (activeHydrated.length > 0) {
                  const hydrated = activeHydrated.sort((a, b) =>
                    category === TARGETING_ALL_SHARD_KEY
                      ? getAuctionPoolScore(b) - getAuctionPoolScore(a)
                      : getCategoryAuctionPoolScore(b) - getCategoryAuctionPoolScore(a)
                  );
                  if (!activeHydratedRes.errored) {
                    l1SharedCampaignsPool.set(cacheKey, {
                      ads: hydrated,
                      expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS,
                    });
                  }
                  const detailExp = Date.now() + AD_DETAIL_TTL_SECONDS * 1000;
                  hydrated.forEach((ad: any) => {
                    if (ad?.id) l1AdDetailsCache.set(ad.id, { ad, expiresAt: detailExp });
                  });
                  return hydrated;
                }
                return [];
              }

              if (!tooManyMissing && !didFlushStaleZrem && staleZremIds.length > 0) {
                removeStaleZsetMembers(zsetKey, staleZremIds);
              }
            }
          }
        } catch {}
      }

      const dbLoad = await loadCategoryPoolFromDb(poolKey, cleanCountry, category);
      const rows = dbLoad.rows;

      if (!dbLoad.blockCheckErrored) {
        l1SharedCampaignsPool.set(cacheKey, {
          ads: rows,
          expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS,
        });
      }

      const detailExp = Date.now() + AD_DETAIL_TTL_SECONDS * 1000;
      rows.forEach((ad: any) => {
        if (ad?.id) {
          l1AdDetailsCache.set(ad.id, { ad, expiresAt: detailExp });
        }
      });

      if (
        rows.length > 0 &&
        isRedisReady() &&
        typeof (redisConnection as any).pipeline === "function"
      ) {
        try {
          const zPipe: any = (redisConnection as any).pipeline();
          if (typeof zPipe?.eval === "function" || typeof zPipe?.zadd === "function") {
            const zArgs: Array<number | string> = [];
            for (const ad of rows) {
              if (!ad?.id) continue;
              const idStr = String(ad.id);
              const score =
                category === TARGETING_ALL_SHARD_KEY
                  ? getAuctionPoolScore(ad)
                  : getCategoryAuctionPoolScore(ad);
              zArgs.push(score, idStr);
              zPipe.set(`ad:detail:${idStr}`, JSON.stringify(ad), "EX", AD_DETAIL_TTL_SECONDS);
            }
            if (zArgs.length > 0) {
              const limits = getSliceLimitsForCategory(category);
              const maxKeep = Math.min(
                MAX_POOL_ZSET_MEMBERS,
                Math.max(40, limits.main + limits.standard + limits.rollover)
              );
              const usedLua = typeof zPipe.eval === "function";
              if (usedLua) {
                zPipe.eval(
                  ATOMIC_ZSET_SWAP_LUA,
                  1,
                  zsetKey,
                  String(POOL_ZSET_TTL_SEC),
                  String(maxKeep),
                  ...zArgs.map(String)
                );
              } else {
                // Non-Lua fallback: update in place with ZADD + ZREMRANGEBYRANK + EXPIRE (NO DEL before ZADD!)
                zPipe.zadd(zsetKey, ...zArgs);
                if (typeof zPipe.zremrangebyrank === "function") {
                  zPipe.zremrangebyrank(zsetKey, 0, -(maxKeep + 1));
                }
                if (typeof zPipe.expire === "function") {
                  zPipe.expire(zsetKey, POOL_ZSET_TTL_SEC);
                }
              }
              void Promise.resolve(zPipe.exec())
                .then((results: any) => {
                  if (!usedLua || !Array.isArray(results) || results.length === 0) return;
                  const last = results[results.length - 1];
                  const evalErr = Array.isArray(last) ? last[0] : last?.error;
                  const evalRes = Array.isArray(last) ? last[1] : last?.result;
                  const evalErrLower = String(evalErr?.message || evalErr || "").toLowerCase();
                  const evalUnsupported =
                    (Boolean(evalErr) &&
                      (evalErrLower.includes("unknown command") ||
                        evalErrLower.includes("not allowed") ||
                        evalErrLower.includes("noperm") ||
                        evalErrLower.includes("eval"))) ||
                    (!evalErr && evalRes === null);
                  if (evalUnsupported && typeof (redisConnection as any).pipeline === "function") {
                    const fbPipe: any = (redisConnection as any).pipeline();
                    if (typeof fbPipe?.zadd === "function") {
                      fbPipe.zadd(zsetKey, ...zArgs);
                      if (typeof fbPipe.zremrangebyrank === "function") {
                        fbPipe.zremrangebyrank(zsetKey, 0, -(maxKeep + 1));
                      }
                      if (typeof fbPipe.expire === "function") {
                        fbPipe.expire(zsetKey, POOL_ZSET_TTL_SEC);
                      }
                      void Promise.resolve(fbPipe.exec?.()).catch(() => {});
                    }
                  }
                })
                .catch(() => {});
            }
          }
        } catch {}
      }

      return rows;
    } finally {
      inFlightCampaignPoolPromises.delete(cacheKey);
    }
  })();

  inFlightCampaignPoolPromises.set(cacheKey, fetchPromise);
  return fetchPromise;
}

/**
 * Single-flight loader for active unpaused campaigns sharded strictly by
 * `(country, category)` (`pool:cat:zset:${country}:${category}`).
 * Prevents high-volume low-floor categories (e.g., Individual) from ever starving
 * higher-floor categories (e.g., Politics, Government, Business) out of the pool.
 */
export async function loadSharedActiveAdsForCountry(
  viewerCountryRaw: string,
  categories?: string[]
): Promise<any[]> {
  const cleanCountry = (viewerCountryRaw || "").trim();
  const poolKey = getPoolCountryKey(cleanCountry);

  const requestedCategories = new Set<string>();
  const hasNarrowedCategories = Array.isArray(categories) && categories.length > 0;
  if (hasNarrowedCategories) {
    for (const rawCat of categories!) {
      requestedCategories.add(normalizeAdPoolCategory(rawCat));
    }
    requestedCategories.add("platform");
    requestedCategories.add("general");
  } else {
    for (const cat of ALL_POOL_CATEGORIES) {
      requestedCategories.add(cat);
    }
  }

  const coversAllCanonical = CANONICAL_AD_CATEGORIES.every((c) => requestedCategories.has(c));
  const shardList = Array.from(requestedCategories);
  if (hasNarrowedCategories && !coversAllCanonical) {
    shardList.push(TARGETING_ALL_SHARD_KEY);
  }

  const poolVersion = await getFeedPoolCacheVersion();
  const categoryResults = await Promise.all(
    shardList.map((cat) =>
      loadSingleCategoryPool(poolKey, cleanCountry, cat, poolVersion).catch(() => [] as any[])
    )
  );

  const mergedById = new Map<string, any>();
  for (const ads of categoryResults) {
    for (const ad of ads) {
      if (ad?.id && !mergedById.has(String(ad.id))) {
        mergedById.set(String(ad.id), ad);
      }
    }
  }

  // Sort merged pool by category-neutral effective price (no cross-category bidded bias).
  return Array.from(mergedById.values()).sort(
    (a, b) => getAuctionPoolScore(b) - getAuctionPoolScore(a)
  );
}
