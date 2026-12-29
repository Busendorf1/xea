import { after } from "next/server";
import redisConnection, * as redisModule from "../redis";
import supabaseAdmin from "../utils/dbAdmin";
import {
  type GeoCountMapBundle,
  type GeoDeltaPatch,
  type GeoEventKind,
  type ViewerGeo,
  analyzeGeoPipelineTail,
  getGeoPipelinePlan,
  getGeoReadTagsForAd,
  getGeoShardTags,
  mergeGeoCountMaps,
  normalizeGeoCountMap,
  normalizeGeoCountryCode,
  normalizeGeoRegionCode,
  queueGeoCommandsOnPipe,
  resolveGeoKeysForShardTag,
  sanitizeGeoCountryMap,
  sanitizeGeoRegionMap,
} from "./geoDistribution";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLUSH_BATCH_SIZE = 500;
const CLAIM_PIPE_CHUNK = 100;
const MAX_BATCHES_PER_SHARD = 10;
const ORPHAN_AGE_MS = 5 * 60 * 1000;
const ORPHAN_SWEEP_INTERVAL_MS = 60_000;
const ORPHAN_SAMPLE_LIMIT = 500;
const ORPHAN_MAX_PAIRS_PER_SWEEP = 100;
const ORPHAN_MAX_BATCHES_PER_SWEEP = 5;
const PROCESSING_KEY_TTL_SEC = 14 * 24 * 60 * 60;
const MISSING_RPC_TTL_SEC = 14 * 24 * 60 * 60;
// Strictly shorter than DB ad_geo_flush_batches 30-day retention so replays can never double-count.
const MAX_IDEM_REPLAY_AGE_MS = 21 * 24 * 60 * 60 * 1000;
const DEL_MAX_ATTEMPTS = 3;
const FALLBACK_MAX_INFLIGHT = 4;
const FALLBACK_MISSING_RPC_BACKOFF_MS = 30_000;
const FALLBACK_ERROR_BACKOFF_MS = 5_000;

function resolveProcessingBatchesKey(shardTag: string): string {
  return `buf:{${shardTag}}:processing_batches`;
}

function resolveBatchAdsKey(shardTag: string, batchId: string): string {
  return `buf:{${shardTag}}:batch_ads:${batchId}`;
}

export const AD_GEO_FLUSH_LOCK_KEY = "lock:flush:impressions:ad_geo";

const lastOrphanSweepByTag = new Map<string, number>();
let lastMissingRpcWarnAt = 0;
let fallbackInflight = 0;
let fallbackBackoffUntil = 0;

export function resetAdGeoOrphanSweepStateForTest(): void {
  lastOrphanSweepByTag.clear();
  lastMissingRpcWarnAt = 0;
  fallbackInflight = 0;
  fallbackBackoffUntil = 0;
}

function generateBatchId(): string {
  const ts = Date.now();
  try {
    const gCrypto = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
    if (gCrypto && typeof gCrypto.getRandomValues === "function") {
      const bytes = new Uint8Array(6);
      gCrypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${ts}_${hex}`;
    }
  } catch {}
  return `${ts}_${Math.random().toString(36).slice(2, 14)}`;
}

function isDefiniteRollbackError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "").trim().toUpperCase();
  return code === "BUSY" || code === "55P03" || code === "40P01" || code === "57014";
}

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) return false;
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function isMissingRpcError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

function isAmbiguousTimeoutError(err: any): boolean {
  const code = String(err?.code || "").toLowerCase();
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    code === "etimedout" ||
    code === "econnreset" ||
    /timeout|timed out|abort|econnreset|etimedout|502|503|504|network|fetch failed/.test(msg)
  );
}

function pairsToGeoMap(raw: unknown): Record<string, number> {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, number> = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const k = String(raw[i] ?? "").trim().toUpperCase();
      const n = Math.floor(Number(raw[i + 1]));
      if (k && Number.isFinite(n) && n > 0) out[k] = (out[k] || 0) + n;
    }
    return out;
  }
  return normalizeGeoCountMap(raw);
}

/**
 * Single-slot Redis Cluster-safe Lua claim (batch-level idempotency):
 * KEYS:
 *   1: dirtyKey
 *   2: processingBatchesKey
 *   3: viewsKey, 4: clicksKey, 5: regionViewsKey, 6: regionClicksKey
 *   7: procV,    8: procC,     9: procRv,        10: procRc
 *   11: batchAdsKey
 * ARGV:
 *   1: adId, 2: batchId, 3: procTtlSec
 */
const LUA_CLAIM_AD_GEO = `
  local out = {{}, {}, {}, {}}
  local moved = 0
  local ttl = tonumber(ARGV[3]) or 0
  for i = 0, 3 do
    local src = KEYS[3 + i]
    local dst = KEYS[7 + i]
    if redis.call('EXISTS', src) == 1 then
      redis.call('RENAME', src, dst)
      if ttl > 0 then
        redis.call('EXPIRE', dst, ttl)
      end
      out[i + 1] = redis.call('HGETALL', dst)
      moved = moved + 1
    end
  end
  if moved > 0 then
    redis.call('SADD', KEYS[11], ARGV[1])
    redis.call('SADD', KEYS[2], ARGV[2])
    if ttl > 0 then
      redis.call('EXPIRE', KEYS[11], ttl)
    end
  end
  redis.call('SREM', KEYS[1], ARGV[1])
  return out
`;

/**
 * Single-slot Redis Cluster-safe Lua restore:
 * KEYS:
 *   1: procKey, 2: liveKey, 3: processingIndexKey, 4: dirtyKey
 * ARGV:
 *   1: adId, 2: ttlSec ("0" for no TTL)
 */
const LUA_RESTORE_AD_GEO_KEY = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  local restored = 0
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i + 1]))
      restored = restored + 1
    end
    local ttl = tonumber(ARGV[2]) or 0
    if ttl > 0 then
      redis.call('EXPIRE', KEYS[2], ttl)
    end
    redis.call('SADD', KEYS[4], ARGV[1])
    redis.call('DEL', KEYS[1])
  end
  redis.call('SREM', KEYS[3], KEYS[1])
  return restored
`;

/**
 * Applies a targeted subset of geo Redis commands (partial retry on positive delta,
 * or compensation decrement on negative delta when a primary pipeline write failed).
 * Never emits `SADD dirty` or Postgres RPC fallbacks for negative compensation deltas.
 */
export async function recordAdGeoPatch(
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind,
  patch: GeoDeltaPatch
): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  const safeDelta = Math.trunc(Number(patch?.delta) || 0);
  if (!UUID_RE.test(cleanAdId) || !geo || safeDelta === 0) return false;
  const plan = getGeoPipelinePlan(cleanAdId, geo, kind, safeDelta);
  if (!plan) return false;

  const doCountry = Boolean(patch.country);
  const doRegion = Boolean(patch.region && plan.regionKey && plan.region);
  const doDirty = Boolean(safeDelta > 0 && patch.dirty);
  if (!doCountry && !doRegion && !doDirty) return false;

  let fallbackCountry = doCountry;
  let fallbackRegion = doRegion;

  if (isRedisAvailable() && redisConnection) {
    try {
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        if (doCountry) pipe.hincrby(plan.countryKey, plan.country, safeDelta);
        if (doRegion && plan.regionKey && plan.region) {
          pipe.hincrby(plan.regionKey, plan.region, safeDelta);
        }
        if (doDirty) pipe.sadd(plan.dirtyKey, plan.adId);
        const pipeRes = await pipe.exec();
        if (Array.isArray(pipeRes)) {
          const expected = (doCountry ? 1 : 0) + (doRegion ? 1 : 0) + (doDirty ? 1 : 0);
          if (
            pipeRes.length >= expected &&
            pipeRes.slice(0, expected).every((entry) => Array.isArray(entry) && !entry[0])
          ) {
            return true;
          }
          // If compensating, do not recurse infinitely or hit DB; return best-effort result.
          if (safeDelta < 0) return false;
          // Exclude any counter that already succeeded in Redis from the DB fallback
          // so failed siblings are recovered without double-incrementing succeeded counters.
          const countrySucceeded = doCountry && Array.isArray(pipeRes[0]) && !pipeRes[0][0];
          const regionIdx = doCountry ? 1 : 0;
          const regionSucceeded = doRegion && Array.isArray(pipeRes[regionIdx]) && !pipeRes[regionIdx][0];
          fallbackCountry = doCountry && !countrySucceeded;
          fallbackRegion = doRegion && !regionSucceeded;
          if (!fallbackCountry && !fallbackRegion) {
            return false;
          }
        } else if (safeDelta < 0) {
          return false;
        }
      } else {
        const ops: Promise<unknown>[] = [];
        if (doCountry) ops.push(redisConnection.hincrby(plan.countryKey, plan.country, safeDelta));
        if (doRegion && plan.regionKey && plan.region) {
          ops.push(redisConnection.hincrby(plan.regionKey, plan.region, safeDelta));
        }
        await Promise.all(ops);
        if (doDirty) {
          await redisConnection.sadd(plan.dirtyKey, plan.adId);
        }
        return true;
      }
    } catch {
      if (safeDelta < 0) return false;
      // Fall through to DB fallback only for positive counter patches
    }
  }

  if (safeDelta < 0 || (!fallbackCountry && !fallbackRegion)) {
    return false;
  }

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    const now = Date.now();
    if (now < fallbackBackoffUntil || fallbackInflight >= FALLBACK_MAX_INFLIGHT) {
      return false;
    }
    fallbackInflight += 1;
    try {
      const { error } = await (supabaseAdmin as any).rpc("flush_ad_geo_batch", {
        p_rows: [
          {
            ad_id: cleanAdId,
            views: kind === "view" && fallbackCountry ? { [plan.country]: safeDelta } : {},
            clicks: kind === "click" && fallbackCountry ? { [plan.country]: safeDelta } : {},
            region_views:
              kind === "view" && fallbackRegion && plan.region ? { [plan.region]: safeDelta } : {},
            region_clicks:
              kind === "click" && fallbackRegion && plan.region ? { [plan.region]: safeDelta } : {},
          },
        ],
      });
      if (error) {
        fallbackBackoffUntil =
          Date.now() +
          (isMissingRpcError(error) ? FALLBACK_MISSING_RPC_BACKOFF_MS : FALLBACK_ERROR_BACKOFF_MS);
        return false;
      }
      return true;
    } catch (err) {
      fallbackBackoffUntil =
        Date.now() +
        (isMissingRpcError(err) ? FALLBACK_MISSING_RPC_BACKOFF_MS : FALLBACK_ERROR_BACKOFF_MS);
      return false;
    } finally {
      fallbackInflight = Math.max(0, fallbackInflight - 1);
    }
  }
  return false;
}

/**
 * Durably defers a targeted geo patch (partial retry or rollback compensation) via Next.js `after()`.
 */
export function scheduleAdGeoPatch(
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind,
  patch: GeoDeltaPatch
): void {
  if (!adId || !geo || !patch || !patch.delta) return;
  if (!patch.country && !patch.region && !(patch.delta > 0 && patch.dirty)) return;
  const task = () => recordAdGeoPatch(adId, geo, kind, patch).then(() => undefined, () => undefined);
  try {
    if (typeof after === "function") {
      after(task);
      return;
    }
  } catch {
    // Outside Next.js request scope (e.g. standalone worker or unit test)
  }
  void task();
}

/**
 * Fast non-blocking write path for callers that do not already hold a Redis pipeline.
 * Falls back to a fire-and-forget direct DB RPC only when Redis is offline.
 */
export async function recordAdGeoDelta(
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind
): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  if (!UUID_RE.test(cleanAdId) || !geo) return false;
  const country = normalizeGeoCountryCode(geo.country);
  const region = normalizeGeoRegionCode(country, geo.region);
  const normalizedGeo: ViewerGeo = { country, region };

  if (isRedisAvailable() && redisConnection) {
    try {
      if (typeof (redisConnection as any).pipeline === "function") {
        const plan = getGeoPipelinePlan(cleanAdId, normalizedGeo, kind, 1);
        const pipe = (redisConnection as any).pipeline();
        if (plan && queueGeoCommandsOnPipe(pipe, cleanAdId, normalizedGeo, kind)) {
          const pipeRes = await pipe.exec();
          if (pipeRes === null) {
            throw new Error("Redis geo pipeline returned null");
          }
          if (!Array.isArray(pipeRes)) {
            return true;
          }
          const geoCheck = analyzeGeoPipelineTail(plan, pipeRes);
          if (geoCheck.allCommitted) return true;
          if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
            return recordAdGeoPatch(cleanAdId, normalizedGeo, kind, {
              country: geoCheck.missing.country,
              region: geoCheck.missing.region,
              dirty: geoCheck.missing.dirty,
              delta: 1,
            });
          }
          // Neither counter committed — fall through to DB fallback
        }
      } else {
        const { resolveGeoBucketKeys } = await import("./geoDistribution");
        const keys = resolveGeoBucketKeys(cleanAdId);
        const ops: Promise<unknown>[] = [
          redisConnection.hincrby(kind === "click" ? keys.clicksKey : keys.viewsKey, country, 1),
        ];
        if (region) {
          ops.push(
            redisConnection.hincrby(
              kind === "click" ? keys.regionClicksKey : keys.regionViewsKey,
              region,
              1
            )
          );
        }
        await Promise.all(ops);
        await redisConnection.sadd(keys.dirtyKey, cleanAdId);
        return true;
      }
    } catch {
      // Fall through to non-blocking DB fallback
    }
  }

  return recordAdGeoPatch(cleanAdId, normalizedGeo, kind, {
    country: true,
    region: Boolean(region),
    dirty: false,
    delta: 1,
  });
}

/**
 * Durably defers a non-blocking geo delta write via Next.js `after()` so serverless
 * invocations do not freeze and drop the write before it finishes.
 * Falls back to fire-and-forget when invoked outside a Next.js request lifecycle.
 */
export function scheduleAdGeoDelta(
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind
): void {
  if (!adId || !geo) return;
  const task = () => recordAdGeoDelta(adId, geo, kind).then(() => undefined, () => undefined);
  try {
    if (typeof after === "function") {
      after(task);
      return;
    }
  } catch {
    // Outside Next.js request scope (e.g. standalone worker or unit test)
  }
  void task();
}

/**
 * O(advertiser ads) single-pipeline Redis read of unflushed geo deltas.
 * Uses O(1) SCARD gates on each touched tag's `:dirty` SET so empty shards and
 * post-deploy legacy unsharded `ad_geo` incur ZERO HGETALL commands without ever
 * dropping in-flight rolling-deploy deltas.
 * ZERO Postgres queries, ZERO ClickHouse queries, ZERO global scans.
 */
export async function getPendingAdGeoDeltas(
  adIds: string[]
): Promise<Record<string, GeoCountMapBundle>> {
  const out: Record<string, GeoCountMapBundle> = {};
  if (!Array.isArray(adIds) || adIds.length === 0 || !isRedisAvailable() || !redisConnection) {
    return out;
  }
  const cleanIds = Array.from(
    new Set(adIds.map((id) => String(id || "").trim()).filter((id) => UUID_RE.test(id)))
  ).slice(0, 600);
  if (cleanIds.length === 0) return out;

  const client = redisConnection as any;
  const adReadTags = cleanIds.map((adId) => ({ adId, tags: getGeoReadTagsForAd(adId) }));
  const emptyTags = new Set<string>();

  if (typeof client.scard === "function") {
    const uniqueTags = Array.from(new Set(adReadTags.flatMap((item) => item.tags)));
    try {
      let scardVals: unknown[] | null = null;
      if (typeof client.pipeline === "function") {
        const scardPipe = client.pipeline();
        if (typeof scardPipe?.scard === "function") {
          for (const tag of uniqueTags) scardPipe.scard(`buf:{${tag}}:dirty`);
          const scardRes = (await scardPipe.exec()) as Array<[Error | null, unknown]> | null;
          if (Array.isArray(scardRes) && scardRes.length === uniqueTags.length) {
            scardVals = scardRes.map((entry) => (Array.isArray(entry) && !entry[0] ? entry[1] : null));
          }
        }
      }
      if (!scardVals) {
        scardVals = await Promise.all(
          uniqueTags.map((tag) => Promise.resolve(client.scard(`buf:{${tag}}:dirty`)).catch(() => null))
        );
      }
      for (let i = 0; i < uniqueTags.length; i++) {
        const val = scardVals[i];
        if (val !== null && val !== undefined && Number(val) === 0) {
          emptyTags.add(uniqueTags[i]);
        }
      }
    } catch {
      // Fail safe: read all tags if SCARD check fails
    }
  }

  const ops: Array<{ adId: string; field: keyof GeoCountMapBundle; key: string }> = [];
  for (const { adId, tags } of adReadTags) {
    for (const tag of tags) {
      if (emptyTags.has(tag)) continue;
      const keys = resolveGeoKeysForShardTag(tag, adId);
      ops.push({ adId, field: "views", key: keys.viewsKey });
      ops.push({ adId, field: "clicks", key: keys.clicksKey });
      ops.push({ adId, field: "regionViews", key: keys.regionViewsKey });
      ops.push({ adId, field: "regionClicks", key: keys.regionClicksKey });
    }
  }
  if (ops.length === 0) return out;

  try {
    const rawResults: Array<unknown> = [];
    if (typeof client.pipeline === "function") {
      // Chunk pipeline at 400 commands (<= 100 ads per RTT) to keep payload bounded.
      const OPS_CHUNK = 400;
      const chunks: Array<typeof ops> = [];
      for (let start = 0; start < ops.length; start += OPS_CHUNK) {
        chunks.push(ops.slice(start, start + OPS_CHUNK));
      }
      const chunkResponses = await Promise.all(
        chunks.map((chunk) => {
          const pipe = client.pipeline();
          for (const op of chunk) pipe.hgetall(op.key);
          return Promise.resolve(pipe.exec()).catch(() => null) as Promise<Array<[Error | null, unknown]> | null>;
        })
      );
      for (let c = 0; c < chunks.length; c++) {
        const chunkLen = chunks[c].length;
        const pipeRes = chunkResponses[c];
        if (!Array.isArray(pipeRes)) {
          // Pad with nulls so subsequent chunk indices stay aligned; preserve healthy sibling chunks.
          for (let k = 0; k < chunkLen; k++) rawResults.push(null);
          continue;
        }
        const bounded = pipeRes.slice(0, chunkLen);
        for (const entry of bounded) {
          rawResults.push(Array.isArray(entry) && !entry[0] ? entry[1] : null);
        }
        for (let k = bounded.length; k < chunkLen; k++) rawResults.push(null);
      }
    } else if (typeof client.hgetall === "function") {
      const fetched = await Promise.all(
        ops.map((op) => client.hgetall(op.key).catch(() => null))
      );
      rawResults.push(...fetched);
    } else {
      return out;
    }

    for (let i = 0; i < ops.length; i++) {
      const parsed = pairsToGeoMap(rawResults[i]);
      if (Object.keys(parsed).length === 0) continue;
      const { adId, field } = ops[i];
      if (!out[adId]) {
        out[adId] = { views: {}, clicks: {}, regionViews: {}, regionClicks: {} };
      }
      out[adId][field] = mergeGeoCountMaps(out[adId][field], parsed);
    }
  } catch {
    return out;
  }

  return out;
}

/**
 * Non-mutating overlay of unflushed Redis geo deltas onto campaign rows.
 */
export function overlayPendingGeoMetrics<T extends Record<string, any>>(
  items: T[],
  pendingGeoDeltas?: Record<string, GeoCountMapBundle> | null
): T[] {
  if (!Array.isArray(items) || items.length === 0) return items;
  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const adId = item.id ? String(item.id).trim() : "";
    const delta = adId && pendingGeoDeltas ? pendingGeoDeltas[adId] : undefined;
    const baseViews = normalizeGeoCountMap(item.geo_views);
    const baseClicks = normalizeGeoCountMap(item.geo_clicks);
    const baseRegionViews = normalizeGeoCountMap(item.geo_region_views);
    const baseRegionClicks = normalizeGeoCountMap(item.geo_region_clicks);

    if (!delta) {
      return {
        ...item,
        geo_views: baseViews,
        geo_clicks: baseClicks,
        geo_region_views: baseRegionViews,
        geo_region_clicks: baseRegionClicks,
      } as T;
    }

    return {
      ...item,
      geo_views: mergeGeoCountMaps(baseViews, delta.views),
      geo_clicks: mergeGeoCountMaps(baseClicks, delta.clicks),
      geo_region_views: sanitizeGeoRegionMap(mergeGeoCountMaps(baseRegionViews, delta.regionViews)),
      geo_region_clicks: sanitizeGeoRegionMap(mergeGeoCountMaps(baseRegionClicks, delta.regionClicks)),
    } as T;
  });
}

async function deleteBatchKeysSafe(
  shardTag: string,
  batchId: string,
  procKeys: string[],
  procIndexKey?: string
): Promise<boolean> {
  const client = redisConnection as any;
  const batchAdsKey = resolveBatchAdsKey(shardTag, batchId);
  const processingBatchesKey = resolveProcessingBatchesKey(shardTag);
  for (let attempt = 0; attempt < DEL_MAX_ATTEMPTS; attempt++) {
    try {
      if (typeof client.pipeline === "function") {
        const pipe = client.pipeline();
        for (const pk of procKeys) pipe.del(pk);
        pipe.del(batchAdsKey);
        pipe.srem(processingBatchesKey, batchId);
        if (procIndexKey && procKeys.length > 0) pipe.srem(procIndexKey, ...procKeys);
        await pipe.exec();
      } else {
        for (const pk of procKeys) await client.del?.(pk);
        await client.del?.(batchAdsKey);
        await client.srem?.(processingBatchesKey, batchId);
        if (procIndexKey && procKeys.length > 0) await client.srem?.(procIndexKey, ...procKeys);
      }
      return true;
    } catch {
      if (attempt === DEL_MAX_ATTEMPTS - 1) {
        console.error(
          `[adGeoBuffer] CRITICAL: Failed to DEL batch ${batchId} (${procKeys.length} keys) in ${processingBatchesKey}; leaving isolated to prevent double-count restore.`
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  return false;
}

async function readAllSiblingProcKeys(
  client: any,
  shardTag: string,
  pairList: Array<{ batchId: string; adId: string }>
): Promise<Array<{ err: unknown; val: unknown }> | null> {
  const readOps: Array<{ key: string }> = [];
  for (const pair of pairList) {
    const keys = resolveGeoKeysForShardTag(shardTag, pair.adId);
    for (const kind of ["v", "c", "rv", "rc"] as const) {
      readOps.push({ key: keys.procKey(pair.batchId, kind) });
    }
  }
  if (readOps.length === 0) return [];
  const readResults: Array<{ err: unknown; val: unknown }> = [];
  try {
    if (typeof client.pipeline === "function") {
      const OPS_CHUNK = 400;
      for (let start = 0; start < readOps.length; start += OPS_CHUNK) {
        const chunk = readOps.slice(start, start + OPS_CHUNK);
        const pipe = client.pipeline();
        for (const op of chunk) pipe.hgetall(op.key);
        const pipeRes = (await pipe.exec()) as Array<[Error | null, unknown]> | null;
        if (!Array.isArray(pipeRes) || pipeRes.length !== chunk.length) {
          return null;
        }
        for (const entry of pipeRes) {
          readResults.push(
            Array.isArray(entry) ? { err: entry[0], val: entry[1] } : { err: "bad_entry", val: null }
          );
        }
      }
    } else if (typeof client.hgetall === "function") {
      const fetched = await Promise.all(
        readOps.map((op) =>
          Promise.resolve(client.hgetall(op.key))
            .then((val) => ({ err: null, val }))
            .catch((err) => ({ err, val: null }))
        )
      );
      readResults.push(...fetched);
    } else {
      return null;
    }
    return readResults;
  } catch {
    return null;
  }
}

async function recoverOrphanedGeoBatchesForTag(
  shardTag: string
): Promise<{ recovered: number; migrationPending: boolean }> {
  const client = redisConnection as any;
  const now = Date.now();
  const processingBatchesKey = resolveProcessingBatchesKey(shardTag);
  const rawBatches =
    typeof client.srandmember === "function"
      ? ((await client.srandmember(processingBatchesKey, ORPHAN_MAX_BATCHES_PER_SWEEP * 4).catch(() => [])) as string[])
      : typeof client.smembers === "function"
      ? ((await client.smembers(processingBatchesKey).catch(() => [])) as string[])
      : [];
  const batchMembers = Array.from(
    new Set((Array.isArray(rawBatches) ? rawBatches : []).filter((b): b is string => typeof b === "string" && b.length > 0))
  );
  if (batchMembers.length === 0) return { recovered: 0, migrationPending: false };

  let recovered = 0;
  let processedBatches = 0;
  const invalidBatches: string[] = [];

  for (const batchId of batchMembers) {
    if (processedBatches >= ORPHAN_MAX_BATCHES_PER_SWEEP) break;
    const match = /^(\d+)_[a-z0-9]+$/i.exec(batchId);
    if (!match) {
      invalidBatches.push(batchId);
      continue;
    }
    const tsMs = Number(match[1]);
    if (!Number.isFinite(tsMs) || now - tsMs < ORPHAN_AGE_MS) continue;
    processedBatches += 1;

    const batchAdsKey = resolveBatchAdsKey(shardTag, batchId);
    if (now - tsMs > MAX_IDEM_REPLAY_AGE_MS) {
      console.error(
        `[adGeoBuffer] CRITICAL: Dropping orphaned geo batch ${batchId} older than ${MAX_IDEM_REPLAY_AGE_MS}ms (exceeds ledger replay guard) to prevent double-counting.`
      );
      await deleteBatchKeysSafe(shardTag, batchId, []);
      continue;
    }

    const rawAdIds =
      typeof client.smembers === "function"
        ? ((await client.smembers(batchAdsKey).catch(() => null)) as string[] | null)
        : null;
    if (!Array.isArray(rawAdIds)) continue;
    const validAdIds = Array.from(
      new Set(rawAdIds.map((id) => String(id || "").trim()).filter((id) => UUID_RE.test(id)))
    );
    if (validAdIds.length === 0) {
      await deleteBatchKeysSafe(shardTag, batchId, []);
      continue;
    }

    const pairList = validAdIds.map((adId) => ({ batchId, adId }));
    const readResults = await readAllSiblingProcKeys(client, shardTag, pairList);
    // Abort this batch if ANY read errored so we NEVER commit a partial batch under batch-level idem_id.
    if (!readResults || readResults.some((r) => Boolean(r.err))) continue;

    const orphanRecords: ClaimedAdGeoRecord[] = [];
    const orphanPayloadRows: Array<Record<string, unknown>> = [];
    const allBatchProcKeys: string[] = [];

    for (let i = 0; i < validAdIds.length; i++) {
      const adId = validAdIds[i];
      const keys = resolveGeoKeysForShardTag(shardTag, adId);
      const baseIdx = i * 4;
      const views = sanitizeGeoCountryMap(pairsToGeoMap(readResults[baseIdx].val));
      const clicks = sanitizeGeoCountryMap(pairsToGeoMap(readResults[baseIdx + 1].val));
      const regionViews = sanitizeGeoRegionMap(pairsToGeoMap(readResults[baseIdx + 2].val));
      const regionClicks = sanitizeGeoRegionMap(pairsToGeoMap(readResults[baseIdx + 3].val));

      const siblingKeys = {
        v: keys.procKey(batchId, "v"),
        c: keys.procKey(batchId, "c"),
        rv: keys.procKey(batchId, "rv"),
        rc: keys.procKey(batchId, "rc"),
      };
      allBatchProcKeys.push(siblingKeys.v, siblingKeys.c, siblingKeys.rv, siblingKeys.rc);

      if (
        Object.keys(views).length === 0 &&
        Object.keys(clicks).length === 0 &&
        Object.keys(regionViews).length === 0 &&
        Object.keys(regionClicks).length === 0
      ) {
        continue;
      }

      orphanRecords.push({
        adId,
        idemId: batchId,
        liveKeys: {
          v: keys.viewsKey,
          c: keys.clicksKey,
          rv: keys.regionViewsKey,
          rc: keys.regionClicksKey,
        },
        procKeys: siblingKeys,
        views,
        clicks,
        regionViews,
        regionClicks,
      });
      orphanPayloadRows.push({
        ad_id: adId,
        idem_id: batchId,
        views,
        clicks,
        region_views: regionViews,
        region_clicks: regionClicks,
      });
    }

    if (orphanRecords.length === 0) {
      await deleteBatchKeysSafe(shardTag, batchId, allBatchProcKeys);
      continue;
    }

    let rpcRes: any = null;
    let rpcErr: any = null;
    try {
      rpcRes = await (supabaseAdmin as any).rpc("flush_ad_geo_batch", {
        p_rows: orphanPayloadRows,
      });
      rpcErr = rpcRes?.error ?? null;
    } catch (err) {
      rpcErr = err;
    }

    if (rpcErr || (rpcRes?.data && rpcRes.data.success === false)) {
      const effErr = rpcErr || { code: rpcRes?.data?.code, message: rpcRes?.data?.error };
      if (isMissingRpcError(effErr)) {
        const allRestored = await restoreClaimedRecords(shardTag, orphanRecords, MISSING_RPC_TTL_SEC);
        if (allRestored) {
          await deleteBatchKeysSafe(shardTag, batchId, allBatchProcKeys);
        }
        return { recovered: recovered + orphanRecords.length, migrationPending: true };
      }
      // Leave intact in processing_batches on transient/ambiguous errors so next sweep retries idempotently.
      continue;
    }

    await deleteBatchKeysSafe(shardTag, batchId, allBatchProcKeys);
    recovered += orphanRecords.length;
  }

  if (invalidBatches.length > 0) {
    await client.srem?.(processingBatchesKey, ...invalidBatches)?.catch?.(() => {});
  }
  return { recovered, migrationPending: false };
}

async function recoverOrphanedGeoKeysForTag(
  shardTag: string
): Promise<{ recovered: number; migrationPending: boolean }> {
  const now = Date.now();
  const lastAt = lastOrphanSweepByTag.get(shardTag);
  if (lastAt !== undefined && now >= lastAt && now - lastAt < ORPHAN_SWEEP_INTERVAL_MS) {
    return { recovered: 0, migrationPending: false };
  }
  lastOrphanSweepByTag.set(shardTag, now);

  const client = redisConnection as any;
  if (!client) {
    return { recovered: 0, migrationPending: false };
  }

  // 1. Primary batch-level orphan recovery (processing_batches + batch_ads:<batchId>).
  const batchRes = await recoverOrphanedGeoBatchesForTag(shardTag);
  if (batchRes.migrationPending) {
    return batchRes;
  }

  // 2. Legacy rolling-deploy orphan drain (per-key processing_index with `${batchId}:${adId}`).
  const base = `buf:{${shardTag}}`;
  const procIndexKey = `${base}:processing_index`;
  const rawMembers =
    typeof client.srandmember === "function"
      ? ((await client.srandmember(procIndexKey, ORPHAN_SAMPLE_LIMIT).catch(() => [])) as string[])
      : typeof client.smembers === "function"
      ? ((await client.smembers(procIndexKey).catch(() => [])) as string[])
      : [];
  const members = Array.isArray(rawMembers) ? rawMembers : [];
  if (members.length === 0) return { recovered: batchRes.recovered, migrationPending: false };

  const prefix = `${base}:processing:`;
  const staleInvalidIndexMembers: string[] = [];
  const invalidKeysToDelete: string[] = [];
  const expiredKeysToDelete: string[] = [];
  const orphanPairs = new Map<string, { batchId: string; adId: string; seenKeys: Set<string> }>();

  for (const procKey of members.slice(0, ORPHAN_SAMPLE_LIMIT)) {
    if (typeof procKey !== "string" || !procKey.startsWith(prefix)) {
      if (typeof procKey === "string") staleInvalidIndexMembers.push(procKey);
      continue;
    }
    const rest = procKey.slice(prefix.length);
    // Format: <tsMs>_<rand>:<kind>:<adId>
    const match = /^(\d+_[a-z0-9]+):(v|c|rv|rc):(.+)$/i.exec(rest);
    if (!match) {
      staleInvalidIndexMembers.push(procKey);
      continue;
    }
    const batchId = match[1];
    const tsMs = Number(batchId.slice(0, batchId.indexOf("_")));
    if (!Number.isFinite(tsMs) || now - tsMs < ORPHAN_AGE_MS) continue;
    if (now - tsMs > MAX_IDEM_REPLAY_AGE_MS) {
      expiredKeysToDelete.push(procKey);
      continue;
    }
    const adId = match[3];
    if (!UUID_RE.test(adId)) {
      invalidKeysToDelete.push(procKey);
      continue;
    }
    const pairKey = `${batchId}:${adId}`;
    let entry = orphanPairs.get(pairKey);
    if (!entry) {
      if (orphanPairs.size >= ORPHAN_MAX_PAIRS_PER_SWEEP) continue;
      entry = { batchId, adId, seenKeys: new Set() };
      orphanPairs.set(pairKey, entry);
    }
    entry.seenKeys.add(procKey);
  }

  if (staleInvalidIndexMembers.length > 0) {
    await client.srem?.(procIndexKey, ...staleInvalidIndexMembers)?.catch?.(() => {});
  }
  if (invalidKeysToDelete.length > 0) {
    await deleteProcessingKeysSafe(procIndexKey, invalidKeysToDelete);
  }
  if (expiredKeysToDelete.length > 0) {
    console.error(
      `[adGeoBuffer] CRITICAL: Dropping ${expiredKeysToDelete.length} legacy orphaned geo keys older than ${MAX_IDEM_REPLAY_AGE_MS}ms (exceeds ledger replay guard) to prevent double-counting.`
    );
    await deleteProcessingKeysSafe(procIndexKey, expiredKeysToDelete);
  }
  if (orphanPairs.size === 0) return { recovered: batchRes.recovered, migrationPending: false };

  // Fetch all 4 sibling keys per (batchId, adId) so idem_id always represents the complete ad batch.
  const pairList = Array.from(orphanPairs.values());
  const readResults = await readAllSiblingProcKeys(client, shardTag, pairList);
  if (!readResults) {
    return { recovered: batchRes.recovered, migrationPending: false };
  }

  const emptyKeysToClean: string[] = [];
  const orphanRecords: ClaimedAdGeoRecord[] = [];
  const orphanPayloadRows: Array<Record<string, unknown>> = [];
  const orphanProcKeysToDelete: string[] = [];

  for (let i = 0; i < pairList.length; i++) {
    const pair = pairList[i];
    const keys = resolveGeoKeysForShardTag(shardTag, pair.adId);
    const baseIdx = i * 4;
    const resV = readResults[baseIdx];
    const resC = readResults[baseIdx + 1];
    const resRv = readResults[baseIdx + 2];
    const resRc = readResults[baseIdx + 3];
    if (resV.err || resC.err || resRv.err || resRc.err) continue;

    const views = sanitizeGeoCountryMap(pairsToGeoMap(resV.val));
    const clicks = sanitizeGeoCountryMap(pairsToGeoMap(resC.val));
    const regionViews = sanitizeGeoRegionMap(pairsToGeoMap(resRv.val));
    const regionClicks = sanitizeGeoRegionMap(pairsToGeoMap(resRc.val));

    const siblingKeys = {
      v: keys.procKey(pair.batchId, "v"),
      c: keys.procKey(pair.batchId, "c"),
      rv: keys.procKey(pair.batchId, "rv"),
      rc: keys.procKey(pair.batchId, "rc"),
    };
    const allHasData =
      Object.keys(views).length > 0 ||
      Object.keys(clicks).length > 0 ||
      Object.keys(regionViews).length > 0 ||
      Object.keys(regionClicks).length > 0;

    if (!allHasData) {
      for (const sk of pair.seenKeys) emptyKeysToClean.push(sk);
      continue;
    }

    const activeSiblingKeys: string[] = [];
    if (Object.keys(views).length > 0) activeSiblingKeys.push(siblingKeys.v);
    else if (pair.seenKeys.has(siblingKeys.v)) emptyKeysToClean.push(siblingKeys.v);
    if (Object.keys(clicks).length > 0) activeSiblingKeys.push(siblingKeys.c);
    else if (pair.seenKeys.has(siblingKeys.c)) emptyKeysToClean.push(siblingKeys.c);
    if (Object.keys(regionViews).length > 0) activeSiblingKeys.push(siblingKeys.rv);
    else if (pair.seenKeys.has(siblingKeys.rv)) emptyKeysToClean.push(siblingKeys.rv);
    if (Object.keys(regionClicks).length > 0) activeSiblingKeys.push(siblingKeys.rc);
    else if (pair.seenKeys.has(siblingKeys.rc)) emptyKeysToClean.push(siblingKeys.rc);

    orphanRecords.push({
      adId: pair.adId,
      idemId: `${pair.batchId}:${pair.adId}`,
      liveKeys: {
        v: keys.viewsKey,
        c: keys.clicksKey,
        rv: keys.regionViewsKey,
        rc: keys.regionClicksKey,
      },
      procKeys: siblingKeys,
      views,
      clicks,
      regionViews,
      regionClicks,
    });
    orphanPayloadRows.push({
      ad_id: pair.adId,
      idem_id: `${pair.batchId}:${pair.adId}`,
      views,
      clicks,
      region_views: regionViews,
      region_clicks: regionClicks,
    });
    orphanProcKeysToDelete.push(...activeSiblingKeys);
  }

  if (emptyKeysToClean.length > 0) {
    await deleteProcessingKeysSafe(procIndexKey, emptyKeysToClean);
  }

  if (orphanRecords.length === 0) {
    return { recovered: batchRes.recovered, migrationPending: false };
  }

  let rpcRes: any = null;
  let rpcErr: any = null;
  try {
    rpcRes = await (supabaseAdmin as any).rpc("flush_ad_geo_batch", {
      p_rows: orphanPayloadRows,
    });
    rpcErr = rpcRes?.error ?? null;
  } catch (err) {
    rpcErr = err;
  }

  if (rpcErr || (rpcRes?.data && rpcRes.data.success === false)) {
    const effErr = rpcErr || { code: rpcRes?.data?.code, message: rpcRes?.data?.error };
    if (isMissingRpcError(effErr)) {
      await restoreClaimedRecords(shardTag, orphanRecords, MISSING_RPC_TTL_SEC);
      return { recovered: batchRes.recovered + orphanRecords.length, migrationPending: true };
    }
    return { recovered: batchRes.recovered, migrationPending: false };
  }

  await deleteProcessingKeysSafe(procIndexKey, orphanProcKeysToDelete);
  return { recovered: batchRes.recovered + orphanRecords.length, migrationPending: false };
}

interface ClaimedAdGeoRecord {
  adId: string;
  idemId: string;
  procKeys: { v: string; c: string; rv: string; rc: string };
  liveKeys: { v: string; c: string; rv: string; rc: string };
  views: Record<string, number>;
  clicks: Record<string, number>;
  regionViews: Record<string, number>;
  regionClicks: Record<string, number>;
}

async function deleteProcessingKeysSafe(procIndexKey: string, procKeys: string[]): Promise<boolean> {
  if (procKeys.length === 0) return true;
  const client = redisConnection as any;
  for (let attempt = 0; attempt < DEL_MAX_ATTEMPTS; attempt++) {
    try {
      if (typeof client.pipeline === "function") {
        const pipe = client.pipeline();
        for (const pk of procKeys) pipe.del(pk);
        pipe.srem(procIndexKey, ...procKeys);
        await pipe.exec();
      } else {
        for (const pk of procKeys) await client.del?.(pk);
        await client.srem?.(procIndexKey, ...procKeys);
      }
      return true;
    } catch {
      if (attempt === DEL_MAX_ATTEMPTS - 1) {
        console.error(
          `[adGeoBuffer] CRITICAL: Failed to DEL ${procKeys.length} committed geo processing keys from ${procIndexKey}; leaving isolated to prevent double-count restore.`
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  return false;
}

async function restoreClaimedRecords(
  shardTag: string,
  records: ClaimedAdGeoRecord[],
  ttlSec = 0
): Promise<boolean> {
  const client = redisConnection as any;
  if (!client || typeof client.eval !== "function" || records.length === 0) return false;
  const base = `buf:{${shardTag}}`;
  const procIndexKey = `${base}:processing_index`;
  const dirtyKey = `${base}:dirty`;
  const ttlArg = ttlSec > 0 ? String(ttlSec) : "0";
  const ops: Promise<unknown>[] = [];
  for (const rec of records) {
    const kinds: Array<["v" | "c" | "rv" | "rc", Record<string, number>]> = [
      ["v", rec.views],
      ["c", rec.clicks],
      ["rv", rec.regionViews],
      ["rc", rec.regionClicks],
    ];
    for (const [k, map] of kinds) {
      if (Object.keys(map).length === 0) continue;
      ops.push(
        Promise.resolve(
          client.eval(
            LUA_RESTORE_AD_GEO_KEY,
            4,
            rec.procKeys[k],
            rec.liveKeys[k],
            procIndexKey,
            dirtyKey,
            rec.adId,
            ttlArg
          )
        )
      );
    }
  }
  const results = await Promise.allSettled(ops);
  return results.every((r) => r.status === "fulfilled");
}

/**
 * Two-phase crash-safe Redis -> Postgres batch flusher for ad viewer/click geo distribution.
 * Zero global SCAN: drains exclusively via per-shard `:dirty` SETs.
 */
export async function flushAdGeoBuffersToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{
  flushedAds: number;
  flushedViews: number;
  flushedClicks: number;
  recoveredOrphans: number;
  aborted?: boolean;
  migrationPending?: boolean;
}> {
  if (
    !isRedisAvailable() ||
    !redisConnection ||
    typeof (redisConnection as any).eval !== "function" ||
    typeof (redisConnection as any).srandmember !== "function"
  ) {
    return { flushedAds: 0, flushedViews: 0, flushedClicks: 0, recoveredOrphans: 0 };
  }

  const checkAbort = () => Boolean(options?.shouldAbort && options.shouldAbort());
  if (checkAbort()) {
    return { flushedAds: 0, flushedViews: 0, flushedClicks: 0, recoveredOrphans: 0, aborted: true };
  }

  const client = redisConnection as any;
  const shardTags = getGeoShardTags();
  let flushedAds = 0;
  let flushedViews = 0;
  let flushedClicks = 0;
  let recoveredOrphans = 0;
  let aborted = false;
  let migrationPending = false;

  for (const shardTag of shardTags) {
    if (aborted || checkAbort()) {
      aborted = true;
      break;
    }
    const sweepRes = await recoverOrphanedGeoKeysForTag(shardTag);
    recoveredOrphans += sweepRes.recovered;
    if (sweepRes.migrationPending) {
      migrationPending = true;
      return {
        flushedAds,
        flushedViews,
        flushedClicks,
        recoveredOrphans,
        migrationPending: true,
      };
    }

    const base = `buf:{${shardTag}}`;
    const dirtyKey = `${base}:dirty`;
    const processingBatchesKey = resolveProcessingBatchesKey(shardTag);
    const procTtlArg = String(PROCESSING_KEY_TTL_SEC);

    for (let batchIdx = 0; batchIdx < MAX_BATCHES_PER_SHARD; batchIdx++) {
      if (checkAbort()) {
        aborted = true;
        break;
      }

      const rawMembers = (await client.srandmember(dirtyKey, FLUSH_BATCH_SIZE).catch(() => [])) as string[];
      const adIds = Array.from(
        new Set((Array.isArray(rawMembers) ? rawMembers : []).map((id) => String(id || "").trim()).filter(Boolean))
      );
      if (adIds.length === 0) break;

      const batchId = generateBatchId();
      const batchAdsKey = resolveBatchAdsKey(shardTag, batchId);
      const claimed: ClaimedAdGeoRecord[] = [];
      const invalidIdsToRemove: string[] = [];
      const emptyProcKeysForBatch: string[] = [];
      let claimHadError = false;

      for (let i = 0; i < adIds.length; i += CLAIM_PIPE_CHUNK) {
        const chunk = adIds.slice(i, i + CLAIM_PIPE_CHUNK);
        const validChunk: string[] = [];
        for (const id of chunk) {
          if (UUID_RE.test(id)) validChunk.push(id);
          else invalidIdsToRemove.push(id);
        }
        if (validChunk.length === 0) continue;

        let evalResults: unknown[] = [];
        if (typeof client.pipeline === "function") {
          const pipe = client.pipeline();
          for (const adId of validChunk) {
            const keys = resolveGeoKeysForShardTag(shardTag, adId);
            pipe.eval(
              LUA_CLAIM_AD_GEO,
              11,
              keys.dirtyKey,
              processingBatchesKey,
              keys.viewsKey,
              keys.clicksKey,
              keys.regionViewsKey,
              keys.regionClicksKey,
              keys.procKey(batchId, "v"),
              keys.procKey(batchId, "c"),
              keys.procKey(batchId, "rv"),
              keys.procKey(batchId, "rc"),
              batchAdsKey,
              adId,
              batchId,
              procTtlArg
            );
          }
          let pipeRes: Array<[Error | null, unknown]> | null = null;
          try {
            pipeRes = (await pipe.exec()) as Array<[Error | null, unknown]> | null;
          } catch (claimErr) {
            console.error(
              `[adGeoBuffer] Claim pipeline threw for batch ${batchId} (${shardTag}); leaving batch_ads intact for orphan sweep:`,
              claimErr
            );
            claimHadError = true;
            break;
          }
          if (!Array.isArray(pipeRes) || pipeRes.length !== validChunk.length) {
            console.error(
              `[adGeoBuffer] Incomplete claim pipeline response for batch ${batchId} (${shardTag}); leaving batch_ads intact for orphan sweep.`
            );
            claimHadError = true;
            break;
          }
          for (let j = 0; j < pipeRes.length; j++) {
            const entry = pipeRes[j];
            if (!Array.isArray(entry) || entry[0]) {
              claimHadError = true;
              evalResults.push(null);
            } else {
              evalResults.push(entry[1]);
            }
          }
        } else {
          evalResults = await Promise.all(
            validChunk.map((adId) => {
              const keys = resolveGeoKeysForShardTag(shardTag, adId);
              return Promise.resolve(
                client.eval(
                  LUA_CLAIM_AD_GEO,
                  11,
                  keys.dirtyKey,
                  processingBatchesKey,
                  keys.viewsKey,
                  keys.clicksKey,
                  keys.regionViewsKey,
                  keys.regionClicksKey,
                  keys.procKey(batchId, "v"),
                  keys.procKey(batchId, "c"),
                  keys.procKey(batchId, "rv"),
                  keys.procKey(batchId, "rc"),
                  batchAdsKey,
                  adId,
                  batchId,
                  procTtlArg
                )
              ).catch(() => {
                claimHadError = true;
                return null;
              });
            })
          );
        }

        if (claimHadError) {
          // A failed/ambiguous LUA_CLAIM_AD_GEO may still have executed on Redis and added an ad
          // to batch_ads:<batchId>. Stop claiming and let orphan sweep replay the complete batch
          // under batchId (never commit/delete a partial batch under batch-level idem_id).
          break;
        }

        for (let j = 0; j < validChunk.length; j++) {
          const adId = validChunk[j];
          const res = evalResults[j];
          if (!Array.isArray(res) || res.length < 4) {
            claimHadError = true;
            break;
          }
          const keys = resolveGeoKeysForShardTag(shardTag, adId);
          const rawV = pairsToGeoMap(res[0]);
          const rawC = pairsToGeoMap(res[1]);
          const rawRv = pairsToGeoMap(res[2]);
          const rawRc = pairsToGeoMap(res[3]);
          const views = sanitizeGeoCountryMap(rawV);
          const clicks = sanitizeGeoCountryMap(rawC);
          const regionViews = sanitizeGeoRegionMap(rawRv);
          const regionClicks = sanitizeGeoRegionMap(rawRc);
          // Collect any processing keys that contained only zero/negative entries for batch cleanup.
          if (Array.isArray(res[0]) && res[0].length > 0 && Object.keys(views).length === 0) emptyProcKeysForBatch.push(keys.procKey(batchId, "v"));
          if (Array.isArray(res[1]) && res[1].length > 0 && Object.keys(clicks).length === 0) emptyProcKeysForBatch.push(keys.procKey(batchId, "c"));
          if (Array.isArray(res[2]) && res[2].length > 0 && Object.keys(regionViews).length === 0) emptyProcKeysForBatch.push(keys.procKey(batchId, "rv"));
          if (Array.isArray(res[3]) && res[3].length > 0 && Object.keys(regionClicks).length === 0) emptyProcKeysForBatch.push(keys.procKey(batchId, "rc"));
          if (
            Object.keys(views).length === 0 &&
            Object.keys(clicks).length === 0 &&
            Object.keys(regionViews).length === 0 &&
            Object.keys(regionClicks).length === 0
          ) {
            continue;
          }
          claimed.push({
            adId,
            idemId: batchId,
            liveKeys: {
              v: keys.viewsKey,
              c: keys.clicksKey,
              rv: keys.regionViewsKey,
              rc: keys.regionClicksKey,
            },
            procKeys: {
              v: keys.procKey(batchId, "v"),
              c: keys.procKey(batchId, "c"),
              rv: keys.procKey(batchId, "rv"),
              rc: keys.procKey(batchId, "rc"),
            },
            views,
            clicks,
            regionViews,
            regionClicks,
          });
        }
        if (claimHadError) break;
      }

      if (invalidIdsToRemove.length > 0) {
        await client.srem?.(dirtyKey, ...invalidIdsToRemove)?.catch?.(() => {});
      }

      if (claimHadError) {
        console.error(
          `[adGeoBuffer] Partial/errored claim on batch ${batchId} (${shardTag}); deferring entire batch to orphan sweep to prevent silent data loss.`
        );
        break;
      }

      if (claimed.length === 0) {
        if (emptyProcKeysForBatch.length > 0) {
          await deleteBatchKeysSafe(shardTag, batchId, emptyProcKeysForBatch);
        }
        if (adIds.length < FLUSH_BATCH_SIZE) break;
        continue;
      }

      const payloadRows = claimed.map((rec) => ({
        ad_id: rec.adId,
        idem_id: batchId,
        views: rec.views,
        clicks: rec.clicks,
        region_views: rec.regionViews,
        region_clicks: rec.regionClicks,
      }));

      const allProcKeys: string[] = [...emptyProcKeysForBatch];
      for (const rec of claimed) {
        if (Object.keys(rec.views).length > 0) allProcKeys.push(rec.procKeys.v);
        if (Object.keys(rec.clicks).length > 0) allProcKeys.push(rec.procKeys.c);
        if (Object.keys(rec.regionViews).length > 0) allProcKeys.push(rec.procKeys.rv);
        if (Object.keys(rec.regionClicks).length > 0) allProcKeys.push(rec.procKeys.rc);
      }

      if (checkAbort()) {
        const allRestored = await restoreClaimedRecords(shardTag, claimed);
        if (allRestored) {
          await deleteBatchKeysSafe(shardTag, batchId, emptyProcKeysForBatch);
        }
        aborted = true;
        break;
      }

      let rpcRes: any = null;
      let rpcErr: any = null;
      try {
        rpcRes = await (supabaseAdmin as any).rpc("flush_ad_geo_batch", {
          p_rows: payloadRows,
        });
        rpcErr = rpcRes?.error ?? null;
      } catch (err) {
        rpcErr = err;
      }

      if (rpcErr || (rpcRes?.data && rpcRes.data.success === false)) {
        const effErr = rpcErr || { code: rpcRes?.data?.code, message: rpcRes?.data?.error };
        if (isMissingRpcError(effErr)) {
          migrationPending = true;
          const allRestored = await restoreClaimedRecords(shardTag, claimed, MISSING_RPC_TTL_SEC);
          if (allRestored) {
            await deleteBatchKeysSafe(shardTag, batchId, emptyProcKeysForBatch);
          }
          const now = Date.now();
          if (now - lastMissingRpcWarnAt > 60_000) {
            lastMissingRpcWarnAt = now;
            console.warn(
              "[adGeoBuffer] flush_ad_geo_batch RPC missing; keeping geo deltas buffered in Redis (14d TTL) until 20261229040000_ad_geo_distribution.sql is applied."
            );
          }
          return {
            flushedAds,
            flushedViews,
            flushedClicks,
            recoveredOrphans,
            migrationPending: true,
          };
        }
        if (isDefiniteRollbackError(effErr)) {
          // Definite Postgres rollback (BUSY / lock_not_available / deadlock / explicit PG 57014): safe to restore.
          const allRestored = await restoreClaimedRecords(shardTag, claimed);
          if (allRestored) {
            await deleteBatchKeysSafe(shardTag, batchId, emptyProcKeysForBatch);
          }
          break;
        }
        if (isAmbiguousTimeoutError(effErr)) {
          console.error(
            "[adGeoBuffer] Ambiguous RPC timeout flushing geo batch; keeping processing batch for idempotent orphan replay:",
            effErr?.message || effErr
          );
          break;
        }
        // Any other unknown failure: leave in processing_batches for idempotent orphan replay (never double-count).
        console.error(
          "[adGeoBuffer] Unclassified RPC failure flushing geo batch; keeping processing batch for idempotent orphan replay:",
          effErr?.message || effErr
        );
        break;
      }

      await deleteBatchKeysSafe(shardTag, batchId, allProcKeys);
      flushedAds += claimed.length;
      for (const rec of claimed) {
        for (const v of Object.values(rec.views)) flushedViews += v;
        for (const c of Object.values(rec.clicks)) flushedClicks += c;
      }

      if (adIds.length < FLUSH_BATCH_SIZE) break;
    }
  }

  return {
    flushedAds,
    flushedViews,
    flushedClicks,
    recoveredOrphans,
    ...(aborted ? { aborted: true } : {}),
    ...(migrationPending ? { migrationPending: true } : {}),
  };
}
