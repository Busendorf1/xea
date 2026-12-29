// supabase/functions/_shared/newSignupSupply.ts
// Zero-DB hot-path reader for per-ad eligible new sign-up supply counts on Edge.
// Mirrors Web lib/ads/newSignupSupply.ts (identical Redis keys & envelope format).

import { NEW_SIGNUP_WINDOW_DAYS } from "./deliveryControl.ts";
import { isUpstashQuotaCircuitOpen, upstashPipeline } from "./rateLimit.ts";

export const NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE = "new_signups:dirty_ads";
export const NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE = 1800; // 30m

const SUPPLY_CACHE_CAP_EDGE = 500;
const FRESH_WINDOW_MS_EDGE = 5 * 60 * 1000; // 5m fresh in Redis
const STALE_TTL_SEC_EDGE = 15 * 60; // 15m hard EX in Redis (SWR window: 5m..15m)
const L1_FRESH_TTL_MS_EDGE = 45 * 1000; // 45s fresh in isolate L1
const L1_STALE_TTL_MS_EDGE = 10 * 60 * 1000; // 10m SWR in isolate L1
const L1_MAX_ENTRIES_EDGE = 5000;
const ENQUEUE_COOLDOWN_MS_EDGE = 60 * 1000; // 1 enqueue per ad per 60s per isolate
const MAX_HOT_PATH_ADS_EDGE = 50;

interface L1SupplyEntryEdge {
  count: number;
  freshUntil: number;
  staleUntil: number;
}

interface ParsedRedisSupplyEdge {
  count: number;
  freshUntil: number;
  isFresh: boolean;
}

export interface NewSignupSupplyAdEdge {
  id?: string | null;
  country?: string | string[] | null;
  targeting_all?: boolean | null;
}

const l1AdSupplyCacheEdge = new Map<string, L1SupplyEntryEdge>();
const l1EnqueueCooldownEdge = new Map<string, number>();
let edgeClusterCrossslotDetected = false;

function sanitizeAdIdEdge(raw: unknown): string | null {
  const id = String(raw ?? "").trim();
  if (!id || id.length > 128 || /[\s:]/.test(id)) return null;
  return id;
}

export function getAdNewSignupCacheKeyEdge(adId: string): string {
  return `new_signups:ad:${adId}:${NEW_SIGNUP_WINDOW_DAYS}d`;
}

function setBoundedLruEdge<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries = L1_MAX_ENTRIES_EDGE,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getLruEntryEdge<V>(map: Map<string, V>, key: string): V | undefined {
  const entry = map.get(key);
  if (entry === undefined) return undefined;
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function writeL1SupplyEdge(
  adId: string,
  count: number,
  nowMs: number,
  redisFreshUntilMs?: number,
): void {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  const freshUntil =
    redisFreshUntilMs !== undefined
      ? Math.min(nowMs + L1_FRESH_TTL_MS_EDGE, redisFreshUntilMs)
      : nowMs + L1_FRESH_TTL_MS_EDGE;
  setBoundedLruEdge(l1AdSupplyCacheEdge, adId, {
    count: safeCount,
    freshUntil,
    staleUntil: nowMs + L1_STALE_TTL_MS_EDGE,
  });
}

function serializeRedisSupplyEdge(count: number, nowMs = Date.now()): string {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  return JSON.stringify({ c: safeCount, f: nowMs + FRESH_WINDOW_MS_EDGE });
}

function parseRedisSupplyEdge(raw: unknown, nowMs = Date.now()): ParsedRedisSupplyEdge | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    return {
      count: Math.max(0, Math.floor(Number(str))),
      freshUntil: nowMs + FRESH_WINDOW_MS_EDGE,
      isFresh: true,
    };
  }
  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str) as { c?: unknown; f?: unknown };
      const c = Number(parsed?.c);
      if (!Number.isFinite(c) || c < 0) return null;
      const f = Number(parsed?.f);
      const freshUntil = Number.isFinite(f) && f > 0 ? f : nowMs + FRESH_WINDOW_MS_EDGE;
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

function isCrossslotErrorEdge(err: unknown): boolean {
  return String(err || "").toUpperCase().includes("CROSSSLOT");
}

async function clusterSafeEdgeMget(keys: string[]): Promise<Array<string | null>> {
  if (keys.length === 0 || isUpstashQuotaCircuitOpen()) {
    return keys.map(() => null);
  }

  if (!edgeClusterCrossslotDetected) {
    try {
      const rows = await upstashPipeline([["MGET", ...keys]], 400);
      if (!Array.isArray(rows) || rows.length === 0) {
        return keys.map(() => null);
      }
      if (rows[0]?.error && isCrossslotErrorEdge(rows[0].error)) {
        edgeClusterCrossslotDetected = true;
      } else if (!rows[0]?.error && Array.isArray(rows[0]?.result)) {
        return (rows[0].result as unknown[]).map((v) =>
          v === null || v === undefined ? null : String(v),
        );
      } else {
        return keys.map(() => null);
      }
    } catch {
      return keys.map(() => null);
    }
  }

  // Cluster-safe single-key GET pipeline (1 HTTP round trip)
  try {
    const rows = await upstashPipeline(
      keys.map((k) => ["GET", k]),
      400,
    );
    if (!Array.isArray(rows)) return keys.map(() => null);
    return keys.map((_, i) => {
      const item = rows[i];
      if (!item || item.error || item.result === null || item.result === undefined) return null;
      return String(item.result);
    });
  } catch {
    return keys.map(() => null);
  }
}

export function enqueueDirtyNewSignupAdsEdge(
  adIds: ReadonlyArray<string>,
  nowMs = Date.now(),
): number {
  if (!Array.isArray(adIds) || adIds.length === 0 || isUpstashQuotaCircuitOpen()) {
    return 0;
  }
  const toEnqueue: string[] = [];
  const seen = new Set<string>();
  for (const raw of adIds) {
    const id = sanitizeAdIdEdge(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cooldownUntil = getLruEntryEdge(l1EnqueueCooldownEdge, id);
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) continue;
    setBoundedLruEdge(l1EnqueueCooldownEdge, id, nowMs + ENQUEUE_COOLDOWN_MS_EDGE);
    toEnqueue.push(id);
    if (toEnqueue.length >= MAX_HOT_PATH_ADS_EDGE) break;
  }
  if (toEnqueue.length === 0) return 0;

  upstashPipeline(
    [
      ["SADD", NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE, ...toEnqueue],
      ["EXPIRE", NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE, NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE],
    ],
    400,
  ).catch(() => null);
  return toEnqueue.length;
}

/**
 * Hot-path Edge reader ONLY — ZERO Postgres DB / RPC calls, ever.
 * Uses bounded L1 LRU cache + SWR, then 1 single batched Upstash `MGET` pipeline
 * (with automatic `CROSSSLOT` single-key GET pipeline fallback).
 * Missing/stale keys asynchronously enqueue into `new_signups:dirty_ads` (throttled
 * to 1 enqueue per ad per 60s) and immediately return stale value or `null`.
 */
export async function loadEligibleNewSignupCountsByAdIdsEdge(
  ads: ReadonlyArray<NewSignupSupplyAdEdge>,
): Promise<Record<string, number | null>> {
  const result: Record<string, number | null> = {};
  if (!Array.isArray(ads) || ads.length === 0) return result;

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const ad of ads) {
    const id = sanitizeAdIdEdge(ad?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= MAX_HOT_PATH_ADS_EDGE) break;
  }
  if (uniqueIds.length === 0) return result;

  const nowMs = Date.now();
  const l1MissIds: string[] = [];
  const dirtyToEnqueue: string[] = [];

  for (const adId of uniqueIds) {
    const l1 = getLruEntryEdge(l1AdSupplyCacheEdge, adId);
    if (l1 && nowMs <= l1.freshUntil) {
      result[adId] = l1.count;
      continue;
    }
    if (l1 && nowMs <= l1.staleUntil) {
      result[adId] = l1.count;
      dirtyToEnqueue.push(adId);
      continue;
    }
    l1MissIds.push(adId);
  }

  if (l1MissIds.length > 0) {
    if (!isUpstashQuotaCircuitOpen()) {
      const keys = l1MissIds.map((id) => getAdNewSignupCacheKeyEdge(id));
      const values = await clusterSafeEdgeMget(keys);
      for (let i = 0; i < l1MissIds.length; i++) {
        const adId = l1MissIds[i];
        const parsed = parseRedisSupplyEdge(values[i], nowMs);
        if (parsed) {
          result[adId] = parsed.count;
          writeL1SupplyEdge(adId, parsed.count, nowMs, parsed.freshUntil);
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
    enqueueDirtyNewSignupAdsEdge(dirtyToEnqueue, nowMs);
  }

  return result;
}

/**
 * Background-only warmup helper for delivery-control save path (`EdgeRuntime.waitUntil`).
 * Never call on the user-facing Edge feed hot path.
 */
export async function warmNewSignupSupplyForAdEdge(
  ad: NewSignupSupplyAdEdge,
  // deno-lint-ignore no-explicit-any
  supabase: any,
): Promise<number | null> {
  const adId = sanitizeAdIdEdge(ad?.id);
  if (!adId || !supabase || typeof supabase.rpc !== "function") return null;

  const nowMs = Date.now();
  const adCacheKey = getAdNewSignupCacheKeyEdge(adId);
  let missingEligibleRpc = false;

  try {
    const { data, error } = await supabase.rpc("count_eligible_new_signups_for_ad", {
      p_ad_id: adId,
      p_window_days: NEW_SIGNUP_WINDOW_DAYS,
      p_cap: SUPPLY_CACHE_CAP_EDGE,
    });
    if (!error && data !== null && data !== undefined) {
      const count = Math.max(0, Math.floor(Number(data) || 0));
      writeL1SupplyEdge(adId, count, nowMs, nowMs + FRESH_WINDOW_MS_EDGE);
      await upstashPipeline(
        [["SET", adCacheKey, serializeRedisSupplyEdge(count, nowMs), "EX", STALE_TTL_SEC_EDGE]],
        500,
      ).catch(() => null);
      return count;
    }
    if (error) {
      const code = String((error as { code?: unknown }).code || "").toUpperCase();
      const msg = String((error as { message?: unknown }).message || "").toLowerCase();
      if (
        code === "42883" ||
        code === "PGRST202" ||
        (msg.includes("count_eligible_new_signups_for_ad") &&
          (msg.includes("does not exist") || msg.includes("could not find")))
      ) {
        missingEligibleRpc = true;
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }

  if (!missingEligibleRpc) return null;

  const adCountry = ad.targeting_all
    ? ""
    : Array.isArray(ad.country)
    ? ad.country.length === 1
      ? String(ad.country[0] || "").trim().toLowerCase()
      : ""
    : typeof ad.country === "string" && !ad.country.includes(",")
    ? ad.country.trim().toLowerCase()
    : "";
  const countryCacheKey = `new_signups:count:${adCountry || "global"}:${NEW_SIGNUP_WINDOW_DAYS}d`;
  try {
    const { data, error } = await supabase.rpc("count_recent_new_signups", {
      p_country: adCountry || null,
      p_window_days: NEW_SIGNUP_WINDOW_DAYS,
      p_cap: SUPPLY_CACHE_CAP_EDGE,
    });
    if (error || data === null || data === undefined) return null;
    const count = Math.max(0, Math.floor(Number(data) || 0));
    const serialized = serializeRedisSupplyEdge(count, nowMs);
    writeL1SupplyEdge(adId, count, nowMs, nowMs + FRESH_WINDOW_MS_EDGE);
    await upstashPipeline(
      [
        ["SET", adCacheKey, serialized, "EX", STALE_TTL_SEC_EDGE],
        ["SET", countryCacheKey, serialized, "EX", STALE_TTL_SEC_EDGE],
      ],
      500,
    ).catch(() => null);
    return count;
  } catch {
    return null;
  }
}

export function resetNewSignupSupplyCachesEdgeForTest(): void {
  l1AdSupplyCacheEdge.clear();
  l1EnqueueCooldownEdge.clear();
  edgeClusterCrossslotDetected = false;
}
