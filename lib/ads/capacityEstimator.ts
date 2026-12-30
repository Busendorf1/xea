import crypto from "crypto";
import redisConnection, { isRedisReady } from "../redis";
import { clampFrequencyCap } from "./frequencyCap";
import {
  type AdCapacityAssessment,
  type AdCapacityInput,
  type CachedAudienceCounts,
  MAX_TOKEN_LEN,
  WILDCARDS,
  normalizeTokenList,
  parseAgeSpan,
} from "./capacityEstimatorTypes";
import {
  evaluateCapacityVerdict,
  fetchFallbackAudienceCounts,
} from "./capacityQueryHelpers";

export {
  type AdCapacityInput,
  type AdCapacityStatus,
  type PublicCapacityAvailability,
  type PublicAdCapacityResponse,
  type AdCapacityAssessment,
  toPublicAdCapacityResponse,
  CAPACITY_LADDER,
  isConcreteTargetingValue,
  quantizeDeliverableCapacity,
  adjustOwnerPoolCount,
} from "./capacityEstimatorTypes";

const L1_CACHE_TTL_MS = 60_000;
const L1_SMALL_POOL_TTL_MS = 15_000;
const L1_MAX_ENTRIES = 2_000;
const L2_REDIS_TTL_SECONDS = 120;

const audienceCountsCacheByClient = new WeakMap<
  object,
  Map<string, { expiresAt: number; value: CachedAudienceCounts }>
>();
const audienceCountsCacheByUrl = new Map<
  string,
  Map<string, { expiresAt: number; value: CachedAudienceCounts }>
>();

function getClientUrlKey(client: unknown): string | null {
  if (!client || typeof client !== "object") return null;
  const rawUrl = (client as { supabaseUrl?: unknown }).supabaseUrl;
  if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
    return rawUrl.trim().toLowerCase();
  }
  return null;
}

function getL1ClientMap(
  client: unknown,
  createIfMissing: boolean
): Map<string, { expiresAt: number; value: CachedAudienceCounts }> | null {
  if (!client || typeof client !== "object") return null;
  const urlKey = getClientUrlKey(client);
  if (urlKey) {
    let map = audienceCountsCacheByUrl.get(urlKey);
    if (!map && createIfMissing) {
      map = new Map();
      audienceCountsCacheByUrl.set(urlKey, map);
    }
    return map || null;
  }
  let map = audienceCountsCacheByClient.get(client);
  if (!map && createIfMissing) {
    map = new Map();
    audienceCountsCacheByClient.set(client, map);
  }
  return map || null;
}

function getL1CachedCounts(client: unknown, cacheKey: string): CachedAudienceCounts | null {
  const map = getL1ClientMap(client, false);
  if (!map) return null;
  const entry = map.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(cacheKey);
    return null;
  }
  return entry.value;
}

function setL1CachedCounts(client: unknown, cacheKey: string, value: CachedAudienceCounts): void {
  const map = getL1ClientMap(client, true);
  if (!map) return;
  if (map.size >= L1_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  const ttlMs = value.globalCount < 1000 ? L1_SMALL_POOL_TTL_MS : L1_CACHE_TTL_MS;
  map.set(cacheKey, {
    expiresAt: Date.now() + ttlMs,
    value,
  });
}

/**
 * Estimates broadening-aware deliverable capacity without ever returning
 * or enabling exact inference of platform or segment user counts.
 */
export async function assessAdDeliveryCapacity(
  supabaseAdmin: any,
  input: AdCapacityInput
): Promise<AdCapacityAssessment> {
  const requested = Math.max(0, Math.floor(Number(input.requestedImpressions) || 0));
  const baseCap = clampFrequencyCap(input.userFrequencyCap, 1);
  const days = Math.max(1, Math.min(365, Math.floor(Number(input.campaignDays) || 1)));
  const isTargetingAll = Boolean(input.targetingAll);
  const unmonetizedOnly = Boolean(input.unmonetizedOnly);

  const countries = normalizeTokenList(input.country);
  const states = [
    ...normalizeTokenList(input.state),
    ...(typeof input.province === "string" && !input.province.includes(";") && !input.province.includes(",")
      ? normalizeTokenList(input.province)
      : []),
  ];
  const hasMultiLocations =
    typeof input.province === "string" &&
    (input.province.includes(";") || input.province.includes(","));
  const genders = normalizeTokenList(input.gender);

  const industries = normalizeTokenList(input.industry);
  const interests = normalizeTokenList(input.interest);
  const lifestyles = normalizeTokenList(input.lifestyle);
  const behaviors = normalizeTokenList(input.behavior);
  const personalities = normalizeTokenList(input.personality);
  const employmentFilters = normalizeTokenList(input.employmentStatus);

  let primaryCountry: string | null = null;
  if (!isTargetingAll && countries.length === 1) {
    primaryCountry = countries[0];
  } else if (
    !isTargetingAll &&
    typeof input.province === "string" &&
    input.province.includes(";")
  ) {
    const countryTokens = Array.from(
      new Set(
        input.province
          .slice(0, 1000)
          .split(";")
          .slice(0, 50)
          .map((e) => e.split(",").pop()?.trim().toLowerCase().slice(0, MAX_TOKEN_LEN) || "")
          .filter((c) => c && !WILDCARDS.has(c))
      )
    );
    if (countryTokens.length === 1) {
      primaryCountry = countryTokens[0];
    }
  }

  const primaryState = !isTargetingAll && states.length === 1 ? states[0] : null;
  const primaryGender = !isTargetingAll && genders.length === 1 ? genders[0] : null;
  const hasNarrowFilters =
    !isTargetingAll &&
    (countries.length > 0 ||
      states.length > 0 ||
      genders.length > 0 ||
      hasMultiLocations ||
      interests.length > 0 ||
      industries.length > 0 ||
      lifestyles.length > 0 ||
      behaviors.length > 0 ||
      personalities.length > 0 ||
      employmentFilters.length > 0 ||
      parseAgeSpan(input.ageRange) <= 40);

  const sortTokens = (arr: string[]) => [...arr].sort();
  const filterCacheHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        isTargetingAll,
        unmonetizedOnly,
        primaryCountry,
        primaryState,
        primaryGender,
        interests: isTargetingAll ? [] : sortTokens(interests),
        industries: isTargetingAll ? [] : sortTokens(industries),
        lifestyles: isTargetingAll ? [] : sortTokens(lifestyles),
        behaviors: isTargetingAll ? [] : sortTokens(behaviors),
        personalities: isTargetingAll ? [] : sortTokens(personalities),
      })
    )
    .digest("hex");

  let counts: CachedAudienceCounts | null = getL1CachedCounts(supabaseAdmin, filterCacheHash);

  // L2 Redis cache (shared across warm serverless instances, no PII in key)
  const redisCacheKey = `ad_cap_v3:${filterCacheHash}`;
  const canUseRedis =
    typeof supabaseAdmin?.rpc === "function" &&
    typeof isRedisReady === "function" &&
    isRedisReady() &&
    typeof redisConnection?.get === "function" &&
    typeof redisConnection?.set === "function";

  if (!counts && canUseRedis) {
    try {
      const rawCached = await redisConnection.get(redisCacheKey);
      if (typeof rawCached === "string" && rawCached.length > 0) {
        const parsed = JSON.parse(rawCached);
        if (
          parsed &&
          typeof parsed.globalCount === "number" &&
          typeof parsed.countryCount === "number" &&
          typeof parsed.strictCount === "number"
        ) {
          counts = {
            globalCount: Math.max(0, Math.floor(parsed.globalCount)),
            countryCount: Math.max(0, Math.floor(parsed.countryCount)),
            strictCount: Math.max(0, Math.floor(parsed.strictCount)),
          };
          setL1CachedCounts(supabaseAdmin, filterCacheHash, counts);
        }
      }
    } catch {
      // Fail open to RPC/DB if Redis read fails
    }
  }

  // O(1) Precomputed Rollup RPC fast-path (avoids O(N) table scans & DB locks at 500M+ users)
  if (!counts && typeof supabaseAdmin?.rpc === "function") {
    try {
      const rpcParams: Record<string, unknown> = {
        p_country: primaryCountry,
        p_state: primaryState,
        p_gender: primaryGender,
        p_interest: !isTargetingAll && interests.length > 0 ? interests : null,
        p_industry: !isTargetingAll && industries.length > 0 ? industries : null,
        p_lifestyle: !isTargetingAll && lifestyles.length > 0 ? lifestyles : null,
        p_behavior: !isTargetingAll && behaviors.length > 0 ? behaviors : null,
        p_personality: !isTargetingAll && personalities.length > 0 ? personalities : null,
      };
      if (unmonetizedOnly) {
        rpcParams.p_unmonetized_only = true;
      }
      let { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
        "get_ad_capacity_counts",
        rpcParams
      );
      let usedLegacyAllUsersFallback = false;
      if (
        rpcErr &&
        unmonetizedOnly &&
        (String(rpcErr.code || "") === "PGRST202" ||
          String(rpcErr.code || "") === "42883" ||
          String(rpcErr.message || "").toLowerCase().includes("p_unmonetized_only"))
      ) {
        delete rpcParams.p_unmonetized_only;
        const retry = await supabaseAdmin.rpc("get_ad_capacity_counts", rpcParams);
        rpcData = retry.data;
        rpcErr = retry.error;
        usedLegacyAllUsersFallback = true;
      }

      if (
        !rpcErr &&
        rpcData &&
        rpcData.available === true &&
        typeof rpcData.global_users === "number" &&
        Number.isFinite(rpcData.global_users)
      ) {
        const globalCount = Math.max(0, Math.floor(rpcData.global_users));
        const countryCount = Math.max(
          0,
          Math.floor(typeof rpcData.country_users === "number" ? rpcData.country_users : globalCount)
        );
        const strictCount = Math.max(
          0,
          Math.floor(typeof rpcData.strict_users === "number" ? rpcData.strict_users : countryCount)
        );
        counts = { globalCount, countryCount, strictCount };
        if (!usedLegacyAllUsersFallback) {
          setL1CachedCounts(supabaseAdmin, filterCacheHash, counts);
          if (canUseRedis) {
            try {
              const ttl = counts.globalCount < 1000 ? 15 : L2_REDIS_TTL_SECONDS;
              await redisConnection.set(redisCacheKey, JSON.stringify(counts), "EX", ttl);
            } catch {
              // Non-fatal
            }
          }
        }
      }
    } catch {
      // Fall back to direct head count query if RPC is not yet deployed
    }
  }

  // Fallback path (when RPC is not yet deployed or using a test mock client without .rpc)
  if (!counts) {
    const fallbackCounts = await fetchFallbackAudienceCounts({
      supabaseAdmin,
      isTargetingAll,
      primaryCountry,
      countries,
      states,
      genders,
      interests,
      industries,
      lifestyles,
      behaviors,
      personalities,
      unmonetizedOnly,
    });
    if (!fallbackCounts) {
      return {
        telemetryAvailable: false,
        allowed: true,
        canPublish: true,
        availability: "available",
        status: "unavailable",
        requestedImpressions: requested,
        maxOrderableImpressions: 5_000_000,
        strictTierImpressions: 5_000_000,
        broadeningApplied: false,
        suggestBroadenTarget: false,
        suggestIncreaseFrequency: false,
        message: "Audience availability check temporarily unavailable.",
      };
    }

    counts = fallbackCounts;
    setL1CachedCounts(supabaseAdmin, filterCacheHash, counts);
    if (canUseRedis) {
      try {
        const ttl = counts.globalCount < 1000 ? 15 : L2_REDIS_TTL_SECONDS;
        await redisConnection.set(redisCacheKey, JSON.stringify(counts), "EX", ttl);
      } catch {
        // Non-fatal
      }
    }
  }

  return evaluateCapacityVerdict({
    counts,
    input,
    requested,
    baseCap,
    days,
    isTargetingAll,
    states,
    hasMultiLocations,
    employmentFilters,
    hasNarrowFilters,
  });
}
