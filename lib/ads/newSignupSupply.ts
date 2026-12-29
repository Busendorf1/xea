import crypto from "crypto";
import redisConnection, * as redisModule from "@/lib/redis";
import { NEW_SIGNUP_WINDOW_DAYS } from "@/lib/ads/deliveryControl";

export const NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY = "new_signups:dirty_ads";
export const NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC = 1800; // 30m
export const NEW_SIGNUP_SUPPLY_PROACTIVE_LOCK_KEY = "new_signups:proactive_last_run";
export const NEW_SIGNUP_SUPPLY_PROACTIVE_CURSOR_KEY = "new_signups:proactive_cursor";
export const NEW_SIGNUP_SUPPLY_PROACTIVE_INTERVAL_SEC = 240; // 4m

const SUPPLY_CACHE_CAP = 500;
const FRESH_WINDOW_MS = 5 * 60 * 1000; // 5m fresh in Redis
const STALE_TTL_SEC = 15 * 60; // 15m hard EX in Redis (SWR window: 5m..15m)
const L1_FRESH_TTL_MS = 45 * 1000; // 45s fresh in process L1
const L1_STALE_TTL_MS = 10 * 60 * 1000; // 10m SWR in process L1
const L1_MAX_ENTRIES = 5000;
const ENQUEUE_COOLDOWN_MS = 60 * 1000; // 1 enqueue per ad per 60s per process
const MAX_HOT_PATH_ADS = 50;
const MAX_DIRTY_BATCH_DEFAULT = 50;
const MAX_DIRTY_BATCH_HARD = 100;
const REFRESH_CONCURRENCY = 5;
const REFRESH_LOCK_KEY_PREFIX = "lock:{ns_supply}:refresh:";
const REFRESH_LOCK_TTL_MS = 15_000;

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

interface L1SupplyEntry {
  count: number;
  freshUntil: number;
  staleUntil: number;
}

interface ParsedRedisSupply {
  count: number;
  freshUntil: number;
  isFresh: boolean;
}

export interface NewSignupSupplyAdLike {
  id?: string | null;
  country?: string | string[] | null;
  targeting_all?: boolean | null;
  allow_new_signups?: boolean | null;
  allow_smart_broadening?: boolean | null;
  completed_at?: string | null;
  is_paused?: boolean | null;
}

export interface RefreshDirtyNewSignupSupplyResult {
  skipped: boolean;
  reason?: "redis_unavailable" | "no_db_client" | "idle";
  dirtyDrained: number;
  proactiveScanned: number;
  refreshed: number;
  skippedActiveCheck: number;
  errors: number;
  missingRpcFallback: boolean;
}

const l1AdSupplyCache = new Map<string, L1SupplyEntry>();
const l1CountrySupplyCache = new Map<string, L1SupplyEntry>();
const l1EnqueueCooldown = new Map<string, number>();
const inFlightRefreshes = new Map<string, Promise<number | null>>();
let clusterCrossslotDetected = false;
let lastProactiveCheckAtMs = 0;
const DIRTY_SKIP_FRESH_MARGIN_MS = 60 * 1000; // skip dirty ads refreshed within the last ~4m

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function isCrossslotError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toUpperCase();
  return msg.includes("CROSSSLOT");
}

function isMissingEligibleRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = String(rec.code || "").toUpperCase();
  const msg = String(rec.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    (msg.includes("count_eligible_new_signups_for_ad") &&
      (msg.includes("does not exist") || msg.includes("could not find")))
  );
}

function sanitizeAdId(raw: unknown): string | null {
  const id = String(raw ?? "").trim();
  if (!id || id.length > 128 || /[\s:]/.test(id)) return null;
  return id;
}

function normalizeCountryKey(country: string | string[] | null | undefined, targetingAll?: boolean | null): string {
  if (targetingAll) return "";
  if (Array.isArray(country)) {
    return country.length === 1 ? String(country[0] || "").trim().toLowerCase() : "";
  }
  if (typeof country === "string" && !country.includes(",")) {
    return country.trim().toLowerCase();
  }
  return "";
}

export function getAdNewSignupCacheKey(adId: string): string {
  return `new_signups:ad:${adId}:${NEW_SIGNUP_WINDOW_DAYS}d`;
}

export function getCountryNewSignupCacheKey(country: string | null | undefined): string {
  const normCountry = String(country || "").trim().toLowerCase();
  return `new_signups:count:${normCountry || "global"}:${NEW_SIGNUP_WINDOW_DAYS}d`;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = L1_MAX_ENTRIES): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getLruEntry<V>(map: Map<string, V>, key: string): V | undefined {
  const entry = map.get(key);
  if (entry === undefined) return undefined;
  // Touch for LRU ordering
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function writeL1Supply(
  map: Map<string, L1SupplyEntry>,
  key: string,
  count: number,
  nowMs: number,
  redisFreshUntilMs?: number
): void {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  const freshUntil =
    redisFreshUntilMs !== undefined
      ? Math.min(nowMs + L1_FRESH_TTL_MS, redisFreshUntilMs)
      : nowMs + L1_FRESH_TTL_MS;
  setBoundedLru(map, key, {
    count: safeCount,
    freshUntil,
    staleUntil: nowMs + L1_STALE_TTL_MS,
  });
}

function serializeRedisSupply(count: number, nowMs = Date.now()): string {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  return JSON.stringify({ c: safeCount, f: nowMs + FRESH_WINDOW_MS });
}

function parseRedisSupply(raw: unknown, nowMs = Date.now()): ParsedRedisSupply | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    return {
      count: Math.max(0, Math.floor(Number(str))),
      freshUntil: nowMs + FRESH_WINDOW_MS,
      isFresh: true,
    };
  }
  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str) as { c?: unknown; f?: unknown };
      const c = Number(parsed?.c);
      if (!Number.isFinite(c) || c < 0) return null;
      const f = Number(parsed?.f);
      const freshUntil = Number.isFinite(f) && f > 0 ? f : nowMs + FRESH_WINDOW_MS;
      return {
        count: Math.floor(c),
        freshUntil,
        isFresh: nowMs <= freshUntil,
      };
    } catch {
      return null;
    }
  }
  return null;
}

async function readRedisKeysSingleKeyPipeline(keys: string[]): Promise<Array<string | null>> {
  const client = redisConnection as any;
  if (typeof client?.pipeline === "function") {
    const pipe = client.pipeline();
    for (const k of keys) {
      pipe.get(k);
    }
    const rows = await pipe.exec();
    if (Array.isArray(rows)) {
      return rows.map((row: unknown) => {
        if (!Array.isArray(row)) return null;
        const [err, val] = row;
        return err || val === null || val === undefined ? null : String(val);
      });
    }
  }
  if (typeof client?.get === "function") {
    return await Promise.all(
      keys.map(async (k) => {
        try {
          const v = await client.get(k);
          return v === null || v === undefined ? null : String(v);
        } catch {
          return null;
        }
      })
    );
  }
  return keys.map(() => null);
}

/**
 * Cluster-safe batched Redis read: issues 1 single `MGET` command on standard Redis/Upstash,
 * and transparently switches to a single-round-trip `GET` pipeline on `CROSSSLOT`.
 */
async function clusterSafeMget(keys: string[]): Promise<Array<string | null>> {
  if (keys.length === 0 || !isRedisAvailable()) {
    return keys.map(() => null);
  }
  const client = redisConnection as any;
  if (!clusterCrossslotDetected && typeof client?.mget === "function") {
    try {
      const vals = await client.mget(...keys);
      if (Array.isArray(vals)) {
        return vals.map((v: unknown) => (v === null || v === undefined ? null : String(v)));
      }
      return keys.map(() => null);
    } catch (err) {
      if (isCrossslotError(err)) {
        clusterCrossslotDetected = true;
        return await readRedisKeysSingleKeyPipeline(keys);
      }
      return keys.map(() => null);
    }
  }
  return await readRedisKeysSingleKeyPipeline(keys);
}

/**
 * Fire-and-forget enqueue of dirty ad IDs into `new_signups:dirty_ads`.
 * Strictly deduped in-process via a bounded cooldown map (1 enqueue per ad per 60s),
 * and performs ZERO Redis writes when Redis is degraded/unavailable.
 */
export function enqueueNewSignupSupplyRefresh(adIds: ReadonlyArray<string>, nowMs = Date.now()): number {
  if (!Array.isArray(adIds) || adIds.length === 0 || !isRedisAvailable()) {
    return 0;
  }

  const toEnqueue: string[] = [];
  const seen = new Set<string>();
  for (const raw of adIds) {
    const id = sanitizeAdId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cooldownUntil = getLruEntry(l1EnqueueCooldown, id);
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) {
      continue;
    }
    setBoundedLru(l1EnqueueCooldown, id, nowMs + ENQUEUE_COOLDOWN_MS);
    toEnqueue.push(id);
    if (toEnqueue.length >= MAX_HOT_PATH_ADS) break;
  }

  if (toEnqueue.length === 0) return 0;

  const client = redisConnection as any;
  try {
    if (typeof client?.pipeline === "function") {
      // Single-key pipeline (SADD + EXPIRE on NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY) — 100% cluster safe
      const pipe = client.pipeline();
      pipe.sadd(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, ...toEnqueue);
      pipe.expire(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC);
      Promise.resolve(pipe.exec()).catch(() => {});
    } else if (typeof client?.sadd === "function") {
      Promise.resolve(client.sadd(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, ...toEnqueue))
        .then(() => {
          if (typeof client?.expire === "function") {
            return client.expire(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC);
          }
          return undefined;
        })
        .catch(() => {});
    }
  } catch {}

  return toEnqueue.length;
}

/**
 * Hot-path read ONLY — ZERO Postgres DB round trips, ever.
 * Reads bounded in-process L1 cache first, then 1 single cluster-safe Redis `MGET`
 * for remaining misses. On missing or stale keys, enqueues the ad ID asynchronously
 * (cooldown-throttled) and immediately returns the stale L1 value (SWR) or `null`.
 */
export async function loadRecentNewSignupCount(
  country: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _dbClient?: any
): Promise<number | null> {
  const cacheKey = getCountryNewSignupCacheKey(country);
  const nowMs = Date.now();
  const l1 = getLruEntry(l1CountrySupplyCache, cacheKey);
  if (l1 && nowMs <= l1.staleUntil) {
    return l1.count;
  }
  if (!isRedisAvailable()) return null;
  const [raw] = await clusterSafeMget([cacheKey]);
  const parsed = parseRedisSupply(raw, nowMs);
  if (!parsed) return null;
  writeL1Supply(l1CountrySupplyCache, cacheKey, parsed.count, nowMs, parsed.freshUntil);
  return parsed.count;
}

/**
 * Hot-path read ONLY — ZERO Postgres DB round trips, ever.
 * Returns bounded, cached counts of niche-matched AND unexhausted recent new sign-ups
 * per campaign ID:
 *   - 0 Redis/DB calls when `ads` is empty or all ads hit L1.
 *   - Returns stale L1 immediately via SWR while asynchronously enqueueing refresh.
 *   - 1 single cluster-safe Redis `MGET` for remaining L1 misses (never N `GET`s).
 *   - On Redis miss or stale Redis envelope, asynchronously enqueues the ad ID (deduped
 *     to 1 enqueue per ad per 60s) into `new_signups:dirty_ads` and returns `null` (or
 *     stale value) immediately so `GET /api/feed` never blocks on Postgres RPCs.
 */
export async function loadEligibleNewSignupCountsByAdIds(
  ads: ReadonlyArray<NewSignupSupplyAdLike>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _dbClient?: any
): Promise<Record<string, number | null>> {
  const result: Record<string, number | null> = {};
  if (!Array.isArray(ads) || ads.length === 0) return result;

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const ad of ads) {
    const id = sanitizeAdId(ad?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= MAX_HOT_PATH_ADS) break;
  }
  if (uniqueIds.length === 0) return result;

  const nowMs = Date.now();
  const l1MissIds: string[] = [];
  const dirtyToEnqueue: string[] = [];

  for (const adId of uniqueIds) {
    const l1 = getLruEntry(l1AdSupplyCache, adId);
    if (l1 && nowMs <= l1.freshUntil) {
      result[adId] = l1.count;
      continue;
    }
    if (l1 && nowMs <= l1.staleUntil) {
      // Stale-while-revalidate: serve immediately with 0 blocking I/O and refresh asynchronously
      result[adId] = l1.count;
      dirtyToEnqueue.push(adId);
      continue;
    }
    l1MissIds.push(adId);
  }

  if (l1MissIds.length > 0) {
    if (isRedisAvailable()) {
      const keys = l1MissIds.map((id) => getAdNewSignupCacheKey(id));
      const values = await clusterSafeMget(keys);
      for (let i = 0; i < l1MissIds.length; i++) {
        const adId = l1MissIds[i];
        const parsed = parseRedisSupply(values[i], nowMs);
        if (parsed) {
          result[adId] = parsed.count;
          writeL1Supply(l1AdSupplyCache, adId, parsed.count, nowMs, parsed.freshUntil);
          if (!parsed.isFresh) {
            dirtyToEnqueue.push(adId);
          }
        } else {
          result[adId] = null;
          dirtyToEnqueue.push(adId);
        }
      }
    } else {
      for (const adId of l1MissIds) {
        result[adId] = null;
      }
    }
  }

  if (dirtyToEnqueue.length > 0) {
    enqueueNewSignupSupplyRefresh(dirtyToEnqueue, nowMs);
  }

  return result;
}

async function storeCountInRedisAndL1(
  adId: string,
  count: number,
  nowMs = Date.now()
): Promise<void> {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  writeL1Supply(l1AdSupplyCache, adId, safeCount, nowMs, nowMs + FRESH_WINDOW_MS);
  if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
    try {
      await (redisConnection as any).set(
        getAdNewSignupCacheKey(adId),
        serializeRedisSupply(safeCount, nowMs),
        "EX",
        STALE_TTL_SEC
      );
    } catch {}
  }
}

async function runWithPerAdLock(
  adId: string,
  fn: () => Promise<number | null>
): Promise<number | null> {
  if (!isRedisAvailable() || typeof (redisConnection as any)?.set !== "function") {
    return await fn();
  }
  const lockKey = `${REFRESH_LOCK_KEY_PREFIX}${adId}`;
  const lockOwner = crypto.randomUUID();
  let acquired = false;
  try {
    const res = await (redisConnection as any).set(
      lockKey,
      lockOwner,
      "PX",
      REFRESH_LOCK_TTL_MS,
      "NX"
    );
    acquired = res === "OK" || res === 1 || res === true;
  } catch {
    acquired = true;
  }
  if (!acquired) return null;

  try {
    return await fn();
  } finally {
    if (isRedisAvailable()) {
      try {
        if (typeof (redisConnection as any)?.eval === "function") {
          await (redisConnection as any).eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwner);
        } else {
          const cur = await (redisConnection as any).get?.(lockKey).catch(() => null);
          if (cur === lockOwner) {
            await (redisConnection as any).del?.(lockKey).catch(() => {});
          }
        }
      } catch {}
    }
  }
}

/**
 * Background-only computation for country-level pre-migration fallback.
 * Never call from user-facing `GET /api/feed`.
 */
export async function computeAndStoreRecentNewSignupCount(
  country: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any
): Promise<number | null> {
  if (!dbClient || typeof dbClient.rpc !== "function") return null;
  const normCountry = String(country || "").trim().toLowerCase();
  const cacheKey = getCountryNewSignupCacheKey(normCountry);
  const nowMs = Date.now();
  try {
    const { data, error } = await dbClient.rpc("count_recent_new_signups", {
      p_country: normCountry || null,
      p_window_days: NEW_SIGNUP_WINDOW_DAYS,
      p_cap: SUPPLY_CACHE_CAP,
    });
    if (error || data === null || data === undefined) return null;
    const count = Math.max(0, Math.floor(Number(data) || 0));
    writeL1Supply(l1CountrySupplyCache, cacheKey, count, nowMs, nowMs + FRESH_WINDOW_MS);
    if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
      await (redisConnection as any)
        .set(cacheKey, serializeRedisSupply(count, nowMs), "EX", STALE_TTL_SEC)
        .catch(() => {});
    }
    return count;
  } catch {
    return null;
  }
}

/**
 * Background-only singleflight computation for one campaign ID.
 * Explicitly caches `0` so empty/exhausted niches never trigger repeated DB scans.
 * Never call synchronously inside user-facing `GET /api/feed`.
 */
export async function warmNewSignupSupplyForAd(
  ad: NewSignupSupplyAdLike,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any,
  options?: {
    skipLock?: boolean;
    countryBatchCache?: Map<string, Promise<number | null>>;
    state?: { eligibleRpcMissing: boolean };
  }
): Promise<number | null> {
  const adId = sanitizeAdId(ad?.id);
  if (!adId || !dbClient || typeof dbClient.rpc !== "function") return null;

  const existing = inFlightRefreshes.get(adId);
  if (existing) return existing;

  const task = (async (): Promise<number | null> => {
    const exec = async (): Promise<number | null> => {
      const nowMs = Date.now();
      const state = options?.state ?? { eligibleRpcMissing: false };
      if (!state.eligibleRpcMissing) {
        try {
          const { data, error } = await dbClient.rpc("count_eligible_new_signups_for_ad", {
            p_ad_id: adId,
            p_window_days: NEW_SIGNUP_WINDOW_DAYS,
            p_cap: SUPPLY_CACHE_CAP,
          });
          if (!error && data !== null && data !== undefined) {
            const count = Math.max(0, Math.floor(Number(data) || 0));
            await storeCountInRedisAndL1(adId, count, nowMs);
            return count;
          }
          if (error && isMissingEligibleRpcError(error)) {
            state.eligibleRpcMissing = true;
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }

      // Pre-migration fallback: strictly in background refresher only (singleflight per country within batch)
      const adCountry = normalizeCountryKey(ad.country, ad.targeting_all);
      let fallbackPromise = options?.countryBatchCache?.get(adCountry);
      if (!fallbackPromise) {
        fallbackPromise = computeAndStoreRecentNewSignupCount(adCountry, dbClient);
        options?.countryBatchCache?.set(adCountry, fallbackPromise);
      }
      const fallbackCount = await fallbackPromise;
      if (fallbackCount === null) return null;
      await storeCountInRedisAndL1(adId, fallbackCount, nowMs);
      return fallbackCount;
    };

    try {
      return options?.skipLock ? await exec() : await runWithPerAdLock(adId, exec);
    } finally {
      inFlightRefreshes.delete(adId);
    }
  })();

  inFlightRefreshes.set(adId, task);
  return task;
}

async function popDirtyAdIds(maxAds: number): Promise<string[]> {
  const client = redisConnection as any;
  if (typeof client?.spop === "function") {
    try {
      const popped = await client.spop(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, maxAds);
      if (Array.isArray(popped)) {
        return popped.map((x) => sanitizeAdId(x)).filter((x): x is string => Boolean(x));
      }
      const single = sanitizeAdId(popped);
      return single ? [single] : [];
    } catch {}
  }
  if (typeof client?.smembers === "function") {
    try {
      const members = await client.smembers(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY);
      if (!Array.isArray(members) || members.length === 0) return [];
      const slice = members
        .map((x) => sanitizeAdId(x))
        .filter((x): x is string => Boolean(x))
        .slice(0, maxAds);
      if (slice.length > 0 && typeof client?.srem === "function") {
        await client.srem(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, ...slice).catch(() => {});
      }
      return slice;
    } catch {}
  }
  return [];
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = String(rec.code || "").toUpperCase();
  const msg = String(rec.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    msg.includes("does not exist") ||
    msg.includes("could not find")
  );
}

async function loadDirtyAdsMetadata(
  adIds: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any
): Promise<{ ads: NewSignupSupplyAdLike[]; skippedCount: number }> {
  if (!dbClient || typeof dbClient.from !== "function") {
    return {
      ads: adIds.map((id) => ({ id })),
      skippedCount: 0,
    };
  }
  try {
    const query = dbClient
      .from("addsactive")
      .select("id, country, targeting_all, allow_new_signups, allow_smart_broadening, completed_at, is_paused")
      .in("id", adIds);
    const res = typeof query?.limit === "function" ? await query.limit(adIds.length) : await query;
    if (res?.error && isMissingColumnError(res.error)) {
      // Pre-migration fallback: preserve country/targeting_all and active filter so
      // count_recent_new_signups does not degrade to a global count.
      const fbQuery = dbClient
        .from("addsactive")
        .select("id, country, targeting_all, completed_at, is_paused")
        .in("id", adIds);
      const fbRes =
        typeof fbQuery?.limit === "function" ? await fbQuery.limit(adIds.length) : await fbQuery;
      if (!fbRes?.error && Array.isArray(fbRes?.data)) {
        const active = fbRes.data.filter(
          (row: NewSignupSupplyAdLike) =>
            Boolean(sanitizeAdId(row?.id)) && !row?.completed_at && row?.is_paused !== true
        );
        return {
          ads: active,
          skippedCount: Math.max(0, adIds.length - active.length),
        };
      }
    }
    if (res?.error || !Array.isArray(res?.data)) {
      return {
        ads: adIds.map((id) => ({ id })),
        skippedCount: 0,
      };
    }
    const active = res.data.filter(
      (row: NewSignupSupplyAdLike) =>
        Boolean(sanitizeAdId(row?.id)) &&
        !row?.completed_at &&
        row?.is_paused !== true &&
        Boolean(row?.allow_new_signups) &&
        row?.allow_smart_broadening === false
    );
    return {
      ads: active,
      skippedCount: Math.max(0, adIds.length - active.length),
    };
  } catch {
    return {
      ads: adIds.map((id) => ({ id })),
      skippedCount: 0,
    };
  }
}

async function fetchProactiveNewSignupOnlyAds(
  maxAds: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any
): Promise<NewSignupSupplyAdLike[]> {
  if (!dbClient || typeof dbClient.from !== "function") return [];
  const client = redisConnection as any;
  let cursor: string | null = null;
  try {
    const rawCursor = await client.get?.(NEW_SIGNUP_SUPPLY_PROACTIVE_CURSOR_KEY);
    cursor = sanitizeAdId(rawCursor);
  } catch {}

  try {
    let q = dbClient
      .from("addsactive")
      .select("id, country, targeting_all, allow_new_signups, allow_smart_broadening, completed_at, is_paused")
      .eq("allow_new_signups", true)
      .eq("allow_smart_broadening", false)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false")
      .order("id", { ascending: true });
    if (cursor && typeof q?.gt === "function") {
      q = q.gt("id", cursor);
    }
    const res = await q.limit(maxAds);
    if (res?.error || !Array.isArray(res?.data)) return [];

    const rows = res.data.filter((r: NewSignupSupplyAdLike) => Boolean(sanitizeAdId(r?.id)));
    if (rows.length >= maxAds) {
      const nextCursor = sanitizeAdId(rows[rows.length - 1]?.id);
      if (nextCursor) {
        client
          .set?.(NEW_SIGNUP_SUPPLY_PROACTIVE_CURSOR_KEY, nextCursor, "EX", 3600)
          ?.catch?.(() => {});
      }
    } else if (cursor) {
      client.del?.(NEW_SIGNUP_SUPPLY_PROACTIVE_CURSOR_KEY)?.catch?.(() => {});
    }

    if (rows.length === 0) return [];

    // Filter to only keys that are missing or stale in Redis so warm ads cost 0 RPCs
    const nowMs = Date.now();
    const keys = rows.map((r: NewSignupSupplyAdLike) => getAdNewSignupCacheKey(String(r.id)));
    const cached = await clusterSafeMget(keys);
    return rows.filter((_: NewSignupSupplyAdLike, idx: number) => {
      const parsed = parseRedisSupply(cached[idx], nowMs);
      return !parsed || !parsed.isFresh;
    });
  } catch {
    return [];
  }
}

/**
 * Background worker / cron refresher ONLY.
 * - Zero idle burn when Redis is offline/degraded.
 * - Zero Postgres queries when `new_signups:dirty_ads` is empty and proactive sweep is not due.
 * - Drains a bounded batch of dirty ad IDs, optionally scans a bounded cursor batch of active
 *   `allow_new_signups && !allow_smart_broadening` ads every 4m, deduplicates with singleflight
 *   + per-ad distributed lock, caches `0` explicitly, and handles pre-migration fallback safely.
 */
export async function refreshDirtyNewSignupSupplyCache(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any,
  options?: {
    maxAds?: number;
    includeProactiveActive?: boolean;
    shouldAbort?: () => boolean;
  }
): Promise<RefreshDirtyNewSignupSupplyResult> {
  const result: RefreshDirtyNewSignupSupplyResult = {
    skipped: false,
    dirtyDrained: 0,
    proactiveScanned: 0,
    refreshed: 0,
    skippedActiveCheck: 0,
    errors: 0,
    missingRpcFallback: false,
  };

  if (!isRedisAvailable()) {
    return { ...result, skipped: true, reason: "redis_unavailable" };
  }
  if (!dbClient || typeof dbClient.rpc !== "function") {
    return { ...result, skipped: true, reason: "no_db_client" };
  }

  const maxAds = Math.max(
    1,
    Math.min(MAX_DIRTY_BATCH_HARD, Math.floor(Number(options?.maxAds) || MAX_DIRTY_BATCH_DEFAULT))
  );
  const client = redisConnection as any;

  // 1 cheap O(1) SCARD check before popping or querying Postgres
  let dirtyCount = 0;
  try {
    if (typeof client?.scard === "function") {
      dirtyCount = Math.max(0, Number(await client.scard(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY)) || 0);
    }
  } catch {
    return { ...result, skipped: true, reason: "redis_unavailable" };
  }

  const nowMs = Date.now();
  const targetMap = new Map<string, NewSignupSupplyAdLike>();

  if (dirtyCount > 0) {
    const poppedDirtyIds = Array.from(new Set(await popDirtyAdIds(maxAds)));
    result.dirtyDrained = poppedDirtyIds.length;
    if (poppedDirtyIds.length > 0) {
      // Multi-pod dedupe: skip dirty ad IDs that another worker/save-warmup already
      // refreshed recently in Redis (single cluster-safe MGET, 0 extra DB RPCs).
      const dirtyKeys = poppedDirtyIds.map((id) => getAdNewSignupCacheKey(id));
      const cachedDirty = await clusterSafeMget(dirtyKeys);
      const staleOrMissingDirtyIds = poppedDirtyIds.filter((_, idx) => {
        const parsed = parseRedisSupply(cachedDirty[idx], nowMs);
        return !parsed || !parsed.isFresh || parsed.freshUntil - nowMs <= DIRTY_SKIP_FRESH_MARGIN_MS;
      });
      if (staleOrMissingDirtyIds.length > 0) {
        const { ads, skippedCount } = await loadDirtyAdsMetadata(staleOrMissingDirtyIds, dbClient);
        result.skippedActiveCheck = skippedCount;
        for (const ad of ads) {
          const id = sanitizeAdId(ad.id);
          if (id) targetMap.set(id, ad);
        }
      }
    }
  }

  // Only attempt the Redis proactive NX lock when local interval has elapsed AND batch still has room
  // (cuts idle 15s worker Redis overhead from 2 cmds to 1 SCARD, and never wastes the 4m window).
  let proactiveDue = false;
  if (
    options?.includeProactiveActive !== false &&
    targetMap.size < maxAds &&
    typeof client?.set === "function" &&
    (lastProactiveCheckAtMs === 0 ||
      nowMs - lastProactiveCheckAtMs >= NEW_SIGNUP_SUPPLY_PROACTIVE_INTERVAL_SEC * 1000)
  ) {
    lastProactiveCheckAtMs = nowMs;
    try {
      const claimed = await client.set(
        NEW_SIGNUP_SUPPLY_PROACTIVE_LOCK_KEY,
        String(nowMs),
        "EX",
        NEW_SIGNUP_SUPPLY_PROACTIVE_INTERVAL_SEC,
        "NX"
      );
      proactiveDue = claimed === "OK" || claimed === 1 || claimed === true;
    } catch {}
  }

  if (proactiveDue && targetMap.size < maxAds) {
    const remaining = maxAds - targetMap.size;
    const proactiveAds = await fetchProactiveNewSignupOnlyAds(remaining, dbClient);
    result.proactiveScanned = proactiveAds.length;
    for (const ad of proactiveAds) {
      const id = sanitizeAdId(ad.id);
      if (id && !targetMap.has(id)) targetMap.set(id, ad);
    }
  }

  if (targetMap.size === 0 && dirtyCount === 0 && !proactiveDue) {
    return { ...result, skipped: true, reason: "idle" };
  }

  const targets = Array.from(targetMap.values());
  if (targets.length === 0) {
    return result;
  }

  const state = { eligibleRpcMissing: false };
  const countryBatchCache = new Map<string, Promise<number | null>>();
  let cursor = 0;
  const workerCount = Math.min(REFRESH_CONCURRENCY, targets.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        if (options?.shouldAbort?.()) break;
        const ad = targets[cursor++];
        const count = await warmNewSignupSupplyForAd(ad, dbClient, {
          countryBatchCache,
          state,
        });
        if (count !== null) {
          result.refreshed += 1;
        } else {
          result.errors += 1;
        }
      }
    })
  );

  result.missingRpcFallback = state.eligibleRpcMissing;
  return result;
}

export function resetNewSignupSupplyCachesForTest(): void {
  l1AdSupplyCache.clear();
  l1CountrySupplyCache.clear();
  l1EnqueueCooldown.clear();
  inFlightRefreshes.clear();
  clusterCrossslotDetected = false;
  lastProactiveCheckAtMs = 0;
}
