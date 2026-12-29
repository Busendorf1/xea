import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  type SavedAudienceCountResult,
  type SavedAudienceFilter,
  type SavedAudienceMatchRow,
  type SavedAudienceSummary,
  UUID_RE,
  buildSavedAudienceFilterKey,
  emptySavedAudienceSummary,
  extractRetargetAdvertiserId,
  isSummaryFastPathEligible,
  normalizeSavedAudienceFilter,
  resolveSummaryFastPathCount,
} from "./savedAudience";

export { extractRetargetAdvertiserId };

const SUMMARY_REDIS_TTL_SEC = 60;
const COUNT_REDIS_TTL_SEC = 60;
const ACTIVE_RETARGET_REDIS_TTL_SEC = 30;
const ACTIVE_RETARGET_L1_TTL_MS = 15_000;
const ACTIVE_RETARGET_SET_TTL_SEC = 60;
const ACTIVE_RETARGET_SET_READY_TTL_SEC = 55;
const ACTIVE_RETARGET_SET_LOCK_TTL_SEC = 30;
const ACTIVE_RETARGET_SET_WARM_COOLDOWN_MS = 15_000;
const ACTIVE_RETARGET_HYBRID_THRESHOLD = 200;
const ACTIVE_RETARGET_SET_MAX_MEMBERS = 50_000;
const VIEWER_RECENT_ADV_LIMIT = 100;
const VIEWER_RECENT_REDIS_TTL_SEC = 30;
const VIEWER_RECENT_L1_TTL_MS = 15_000;
const MAX_L1_RECENT_ENTRIES = 5_000;
const MATCH_REDIS_TTL_SEC = 30;
const MATCH_L1_TTL_MS = 15_000;
const ENROLLED_REDIS_TTL_SEC = 10;
const ENROLLED_L1_TTL_MS = 5_000;
const L1_TTL_MS = 20_000;
const VERSION_L1_TTL_MS = 5_000;
const MAX_L1_ENTRIES = 2_000;
const MAX_L1_MATCH_ENTRIES = 5_000;
const ACTIVE_RETARGET_REDIS_KEY = "retarget:active_advs:v1";
const ACTIVE_RETARGET_META_REDIS_KEY = "retarget:active_advs:meta:v1";
const ACTIVE_RETARGET_SET_REDIS_KEY = "retarget:active_advs:set:v1";
const ACTIVE_RETARGET_SET_READY_REDIS_KEY = "retarget:active_advs:set:ready:v1";
const ACTIVE_RETARGET_SET_LOCK_REDIS_KEY = "retarget:active_advs:set:lock:v1";
const ACTIVE_RETARGET_GEN_REDIS_KEY = "retarget:active_advs:gen:v1";
const VER_REDIS_TTL_SEC = 86_400 * 30;
const REJECTED_OR_BLOCKED_STMT_RE = /^(REJECTED|BLOCKED|CANCELLED|DEACTIVATED|BANNED):/i;
const MONOTONIC_SET_VER_LUA =
  "local cur = tonumber(redis.call('GET', KEYS[1]) or '0') or 0; local nxt = tonumber(ARGV[1]) or 0; if nxt > cur then redis.call('SET', KEYS[1], tostring(nxt), 'EX', tonumber(ARGV[2]) or 2592000); return nxt end; return cur";

export type ActiveRetargetStatus =
  | { mode: "empty"; count: number; ids: string[] }
  | { mode: "list"; count: number; ids: string[] }
  | { mode: "set"; count: number; ids: string[] };

const l1SummaryCache = new Map<string, { value: SavedAudienceSummary; expiresAt: number }>();
const l1VersionCache = new Map<string, { value: number; expiresAt: number }>();
const l1CountCache = new Map<string, { value: SavedAudienceCountResult; expiresAt: number }>();
const l1MatchCache = new Map<string, { value: SavedAudienceMatchRow | null; expiresAt: number }>();
const l1EnrolledCache = new Map<string, { value: number; expiresAt: number }>();
const l1ViewerRecentAdvsCache = new Map<string, { value: string[]; expiresAt: number }>();
let l1ActiveRetargetAdvs: { value: string[]; expiresAt: number } | null = null;
let l1ActiveRetargetMeta: { value: ActiveRetargetStatus; expiresAt: number } | null = null;
let activeRetargetSetWarmPromise: Promise<boolean> | null = null;
let lastActiveRetargetSetWarmAttemptAt = 0;

function parsePositiveVersion(raw: unknown, fallback = 1): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function getFreshL1Summary(cleanAdvId: string, now = Date.now()): SavedAudienceSummary | null {
  const hit = l1SummaryCache.get(cleanAdvId);
  if (hit && now < hit.expiresAt) {
    const verHit = l1VersionCache.get(cleanAdvId);
    if (verHit && now < verHit.expiresAt && parsePositiveVersion(hit.value.audienceVersion, 1) < verHit.value) {
      l1SummaryCache.delete(cleanAdvId);
      return null;
    }
    return hit.value;
  }
  if (hit) l1SummaryCache.delete(cleanAdvId);
  return null;
}

function getFreshL1Version(cleanAdvId: string, now = Date.now()): number | null {
  const ver = l1VersionCache.get(cleanAdvId);
  const freshVer = ver && now < ver.expiresAt ? ver.value : null;
  if (ver && now >= ver.expiresAt) l1VersionCache.delete(cleanAdvId);
  const sum = getFreshL1Summary(cleanAdvId, now);
  if (sum) {
    const sumVer = parsePositiveVersion(sum.audienceVersion, 1);
    return freshVer !== null ? Math.max(sumVer, freshVer) : sumVer;
  }
  return freshVer;
}

function setL1VersionMonotonic(cleanAdvId: string, incoming: number): number {
  const parsed = parsePositiveVersion(incoming, 1);
  const existing = getFreshL1Version(cleanAdvId);
  const next = existing !== null ? Math.max(existing, parsed) : parsed;
  setBounded(l1VersionCache, cleanAdvId, next, VERSION_L1_TTL_MS);
  const sumHit = l1SummaryCache.get(cleanAdvId);
  if (sumHit && parsePositiveVersion(sumHit.value.audienceVersion, 1) < next) {
    l1SummaryCache.delete(cleanAdvId);
  }
  return next;
}

function setL1SummaryMonotonic(cleanAdvId: string, summary: SavedAudienceSummary): boolean {
  const incomingVer = parsePositiveVersion(summary.audienceVersion, 1);
  const existingVer = getFreshL1Version(cleanAdvId);
  if (existingVer !== null && incomingVer < existingVer) {
    return false;
  }
  setBounded(l1SummaryCache, cleanAdvId, summary);
  setL1VersionMonotonic(cleanAdvId, incomingVer);
  return true;
}

async function setRedisVersionMonotonic(cleanAdvId: string, version: number): Promise<void> {
  if (!isRedisReady()) return;
  const ver = parsePositiveVersion(version, 1);
  const verKey = `aud:ver:v1:${cleanAdvId}`;
  const conn = redisConnection as unknown as Record<string, unknown>;
  if (typeof conn?.eval === "function") {
    try {
      await (conn.eval as (...args: unknown[]) => Promise<unknown>)(
        MONOTONIC_SET_VER_LUA,
        1,
        verKey,
        String(ver),
        String(VER_REDIS_TTL_SEC)
      );
      return;
    } catch {
      return;
    }
  }
  if (typeof conn?.set === "function") {
    await Promise.resolve(
      (conn.set as (...args: unknown[]) => Promise<unknown>)(
        verKey,
        String(ver),
        "EX",
        VER_REDIS_TTL_SEC
      )
    ).catch(() => {});
  }
}

async function resolveAdvertiserAudienceVersion(cleanAdvId: string): Promise<number> {
  const fresh = getFreshL1Version(cleanAdvId);
  if (fresh !== null) return fresh;

  if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(`aud:ver:v1:${cleanAdvId}`);
      if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        const parsed = parsePositiveVersion(raw, 1);
        return setL1VersionMonotonic(cleanAdvId, parsed);
      }
    } catch {}
  }

  return 1;
}

async function resolveAdvertiserAudienceVersionsBatch(advIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const now = Date.now();
  const missing: string[] = [];
  for (const advId of advIds) {
    const fresh = getFreshL1Version(advId, now);
    if (fresh !== null) {
      out.set(advId, fresh);
    } else {
      missing.push(advId);
    }
  }
  if (missing.length > 0 && isRedisReady()) {
    const keys = missing.map((id) => `aud:ver:v1:${id}`);
    if (typeof (redisConnection as any)?.mget === "function") {
      try {
        const vals = await (redisConnection as any).mget(...keys);
        if (Array.isArray(vals) && vals.length === missing.length) {
          for (let i = 0; i < missing.length; i++) {
            const id = missing[i];
            const parsed =
              vals[i] !== null && vals[i] !== undefined && String(vals[i]).trim() !== ""
                ? parsePositiveVersion(vals[i], 1)
                : 1;
            out.set(id, setL1VersionMonotonic(id, parsed));
          }
        }
      } catch {}
    } else if (typeof (redisConnection as any)?.get === "function") {
      await Promise.all(
        missing.map(async (id) => {
          try {
            const raw = await redisConnection.get(`aud:ver:v1:${id}`);
            const parsed =
              raw !== null && raw !== undefined && String(raw).trim() !== ""
                ? parsePositiveVersion(raw, 1)
                : 1;
            out.set(id, setL1VersionMonotonic(id, parsed));
          } catch {}
        })
      );
    }
  }
  for (const advId of advIds) {
    if (!out.has(advId)) out.set(advId, 1);
  }
  return out;
}

function setBounded<T>(
  map: Map<string, { value: T; expiresAt: number }>,
  key: string,
  value: T,
  ttlMs = L1_TTL_MS,
  maxEntries = MAX_L1_ENTRIES
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function serializeMatchRow(row: SavedAudienceMatchRow | null): string {
  if (!row) return "0";
  return JSON.stringify([
    row.flags,
    row.ctaMask,
    row.categoryMask,
    row.viewCount,
    row.lastSeenAt,
    row.lastEngagedAt ?? null,
    row.firstSeenAt === undefined ? "__ABSENT__" : row.firstSeenAt,
  ]);
}

function deserializeMatchRow(advId: string, raw: string): SavedAudienceMatchRow | null | undefined {
  if (raw === "0") return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length < 5) return undefined;
    const base: SavedAudienceMatchRow = {
      advertiserId: advId,
      flags: Math.max(0, Number(arr[0] || 0) || 0),
      ctaMask: Math.max(0, Number(arr[1] || 0) || 0),
      categoryMask: Math.max(0, Number(arr[2] || 0) || 0),
      viewCount: Math.max(0, Number(arr[3] || 0) || 0),
      lastSeenAt: arr[4] ? String(arr[4]) : null,
      lastEngagedAt: arr[5] ? String(arr[5]) : null,
    };
    if (arr.length >= 7 && arr[6] !== "__ABSENT__") {
      base.firstSeenAt = arr[6] ? String(arr[6]) : null;
    }
    return base;
  } catch {
    return undefined;
  }
}

function isRealDbClient(dbClient: unknown): boolean {
  return dbClient === supabaseReadOnly || dbClient === supabaseAdmin;
}

/**
 * Clears cached active-retargeting metadata & marks any warmed Redis SET stale
 * via generation bump so concurrent warmers can never overwrite fresh DB state.
 * Call after publishing/editing/pausing/resuming/deactivating/deleting a retargeting campaign.
 */
export function invalidateActiveRetargetAdvertisersCache(): void {
  l1ActiveRetargetAdvs = null;
  l1ActiveRetargetMeta = null;
  if (!isRedisReady()) return;
  const conn = redisConnection as unknown as Record<string, unknown>;
  if (typeof conn?.pipeline === "function") {
    try {
      const pipe = (conn.pipeline as () => Record<string, (...a: unknown[]) => unknown>)();
      if (typeof pipe?.del === "function") {
        pipe.del(ACTIVE_RETARGET_META_REDIS_KEY);
        pipe.del(ACTIVE_RETARGET_REDIS_KEY);
        pipe.del(ACTIVE_RETARGET_SET_READY_REDIS_KEY);
      }
      if (typeof pipe?.incr === "function") {
        pipe.incr(ACTIVE_RETARGET_GEN_REDIS_KEY);
      }
      if (typeof pipe?.exec === "function") {
        Promise.resolve(pipe.exec()).catch(() => {});
        return;
      }
    } catch {}
  }
  if (typeof conn?.del === "function") {
    Promise.resolve(
      (conn.del as (...a: unknown[]) => Promise<unknown>)(
        ACTIVE_RETARGET_META_REDIS_KEY,
        ACTIVE_RETARGET_REDIS_KEY,
        ACTIVE_RETARGET_SET_READY_REDIS_KEY
      )
    ).catch(() => {});
  }
  if (typeof conn?.incr === "function") {
    Promise.resolve(
      (conn.incr as (...a: unknown[]) => Promise<unknown>)(ACTIVE_RETARGET_GEN_REDIS_KEY)
    ).catch(() => {});
  }
}

function normalizeActiveRetargetGen(raw: unknown): string {
  const s = String(raw ?? "").trim();
  return /^\d+$/.test(s) ? s : "0";
}

async function readActiveRetargetReadyAndGen(
  conn: Record<string, unknown>
): Promise<{ ready: string | null; gen: string }> {
  if (typeof conn?.mget === "function") {
    const vals = await (conn.mget as (...a: unknown[]) => Promise<unknown>)(
      ACTIVE_RETARGET_SET_READY_REDIS_KEY,
      ACTIVE_RETARGET_GEN_REDIS_KEY
    );
    if (Array.isArray(vals) && vals.length >= 2) {
      return {
        ready: typeof vals[0] === "string" && vals[0].trim() !== "" ? vals[0].trim() : null,
        gen: normalizeActiveRetargetGen(vals[1]),
      };
    }
  }
  if (typeof conn?.get === "function") {
    const [readyRaw, genRaw] = await Promise.all([
      (conn.get as (k: string) => Promise<unknown>)(ACTIVE_RETARGET_SET_READY_REDIS_KEY),
      (conn.get as (k: string) => Promise<unknown>)(ACTIVE_RETARGET_GEN_REDIS_KEY),
    ]);
    return {
      ready: typeof readyRaw === "string" && readyRaw.trim() !== "" ? readyRaw.trim() : null,
      gen: normalizeActiveRetargetGen(genRaw),
    };
  }
  return { ready: null, gen: "0" };
}

/**
 * Best-effort O(1) incremental sync for a single advertiser in the Redis SET
 * (only mutates the SET if it is currently marked ready for the active generation,
 * preventing partial sets or post-invalidation drift).
 */
export async function syncActiveRetargetAdvertiserRedis(
  advertiserId: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly
): Promise<void> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId) || !isRedisReady() || !dbClient || typeof dbClient.from !== "function") {
    return;
  }
  try {
    const conn = redisConnection as unknown as Record<string, unknown>;
    const { ready, gen } = await readActiveRetargetReadyAndGen(conn);
    if (ready === null || ready !== gen) return;
    const { data, error } = await dbClient
      .from("active_retarget_advertisers")
      .select("active_ad_count")
      .eq("advertiser_id", cleanAdvId)
      .maybeSingle();
    if (error) return;
    const isActive = Math.floor(Number(data?.active_ad_count || 0) || 0) > 0;
    if (isActive && typeof conn?.sadd === "function") {
      await (conn.sadd as (...a: unknown[]) => Promise<unknown>)(
        ACTIVE_RETARGET_SET_REDIS_KEY,
        cleanAdvId
      ).catch(() => {});
    } else if (!isActive && typeof conn?.srem === "function") {
      await (conn.srem as (...a: unknown[]) => Promise<unknown>)(
        ACTIVE_RETARGET_SET_REDIS_KEY,
        cleanAdvId
      ).catch(() => {});
    }
  } catch {
    // Non-fatal: DB PK lookup remains authoritative
  }
}

function normalizeActiveRetargetStatus(raw: unknown): ActiveRetargetStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  const rawCount = Math.max(0, Math.floor(Number(obj.count ?? obj.activeCount ?? 0) || 0));
  const rawIds = Array.isArray(obj.ids ?? obj.advertiserIds) ? (obj.ids ?? obj.advertiserIds) : [];
  const ids = Array.from(
    new Set(
      (rawIds as unknown[])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter((id) => UUID_RE.test(id))
    )
  );
  if (mode === "empty" || (obj.hasActive === false && rawCount === 0)) {
    return { mode: "empty", count: 0, ids: [] };
  }
  if (mode === "set" || obj.capped === true || rawCount > ACTIVE_RETARGET_HYBRID_THRESHOLD) {
    return {
      mode: "set",
      count: Math.max(rawCount, ACTIVE_RETARGET_HYBRID_THRESHOLD + 1),
      ids: [],
    };
  }
  if (mode === "list" || ids.length > 0) {
    return { mode: "list", count: ids.length, ids };
  }
  return { mode: "empty", count: 0, ids: [] };
}

function parseIdsToActiveStatus(ids: string[]): ActiveRetargetStatus {
  const unique = Array.from(
    new Set(ids.map((id) => String(id || "").trim().toLowerCase()).filter((id) => UUID_RE.test(id)))
  );
  if (unique.length === 0) return { mode: "empty", count: 0, ids: [] };
  if (unique.length <= ACTIVE_RETARGET_HYBRID_THRESHOLD) {
    return { mode: "list", count: unique.length, ids: unique };
  }
  return { mode: "set", count: unique.length, ids: [] };
}

/**
 * Bounded O(1)-cost status check driving the 2-tier hybrid retargeting switch:
 *   - `empty` (`count === 0`): fast exit with 0 downstream DB/Redis calls.
 *   - `list` (`1..200`): direct advertiser-list `MGET` / `matchViewerSavedAudiences`.
 *   - `set` (`> 200`): viewer-first intersection via Redis `SMISMEMBER` / table PK lookup.
 * Cached in L1 (15s) and Redis (30s) including `empty`.
 */
export async function getActiveRetargetStatus(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { bypassCache?: boolean; useCache?: boolean }
): Promise<ActiveRetargetStatus> {
  const useCache =
    options?.bypassCache === true
      ? false
      : typeof options?.useCache === "boolean"
      ? options.useCache
      : isRealDbClient(dbClient);

  if (useCache && l1ActiveRetargetMeta && Date.now() < l1ActiveRetargetMeta.expiresAt) {
    return l1ActiveRetargetMeta.value;
  }

  if (useCache && isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(ACTIVE_RETARGET_META_REDIS_KEY);
      if (raw) {
        const parsed = normalizeActiveRetargetStatus(JSON.parse(raw));
        if (parsed) {
          l1ActiveRetargetMeta = {
            value: parsed,
            expiresAt: Date.now() + ACTIVE_RETARGET_L1_TTL_MS,
          };
          return parsed;
        }
      }
    } catch {}
  }

  let status: ActiveRetargetStatus | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_active_retarget_status", {
        p_limit: ACTIVE_RETARGET_HYBRID_THRESHOLD,
      });
      if (rpcRes && !rpcRes.error && rpcRes.data && typeof rpcRes.data === "object") {
        status = normalizeActiveRetargetStatus(rpcRes.data);
      }
    } catch {}
  }

  // Pre-migration fallback: use legacy RPC / paginated addsactive scan
  if (status === null) {
    const legacyIds = await getActiveRetargetAdvertiserIds(dbClient, { bypassCache: true });
    status = parseIdsToActiveStatus(legacyIds);
  }

  if (useCache) {
    l1ActiveRetargetMeta = {
      value: status,
      expiresAt: Date.now() + ACTIVE_RETARGET_L1_TTL_MS,
    };
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      redisConnection
        .set(
          ACTIVE_RETARGET_META_REDIS_KEY,
          JSON.stringify(status),
          "EX",
          ACTIVE_RETARGET_REDIS_TTL_SEC
        )
        .catch(() => {});
    }
  }
  return status;
}

/**
 * Warms `retarget:active_advs:set:v1` using an atomic temp-key `RENAME` guarded by
 * a distributed NX lock and invalidation generation counter.
 * Bounded to `ACTIVE_RETARGET_SET_MAX_MEMBERS` (50,000); above that threshold feeds
 * rely directly on O(1) PK lookups via `filter_active_retarget_advertisers`.
 */
export async function warmActiveRetargetSet(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { force?: boolean }
): Promise<boolean> {
  if (!isRedisReady() || !dbClient || typeof dbClient.from !== "function") return false;
  const now = Date.now();
  if (
    !options?.force &&
    (activeRetargetSetWarmPromise ||
      now - lastActiveRetargetSetWarmAttemptAt < ACTIVE_RETARGET_SET_WARM_COOLDOWN_MS)
  ) {
    return activeRetargetSetWarmPromise ? activeRetargetSetWarmPromise : false;
  }
  lastActiveRetargetSetWarmAttemptAt = now;

  const task = (async (): Promise<boolean> => {
    const conn = redisConnection as unknown as Record<string, unknown>;
    if (
      typeof conn?.set !== "function" ||
      typeof conn?.get !== "function" ||
      typeof conn?.del !== "function" ||
      typeof conn?.rename !== "function" ||
      typeof conn?.sadd !== "function"
    ) {
      return false;
    }
    const lockToken = crypto.randomBytes(8).toString("hex");
    const locked = await (conn.set as (...a: unknown[]) => Promise<unknown>)(
      ACTIVE_RETARGET_SET_LOCK_REDIS_KEY,
      lockToken,
      "EX",
      ACTIVE_RETARGET_SET_LOCK_TTL_SEC,
      "NX"
    ).catch(() => null);
    if (locked !== "OK") return false;

    const tmpKey = `retarget:active_advs:set:tmp:${lockToken}`;
    try {
      const genBefore = normalizeActiveRetargetGen(
        await (conn.get as (k: string) => Promise<unknown>)(ACTIVE_RETARGET_GEN_REDIS_KEY).catch(
          () => "0"
        )
      );

      let lastId: string | null = null;
      let totalLoaded = 0;
      const pageSize = 1000;
      let abortedOverCap = false;

      while (true) {
        if (!isRedisReady()) {
          await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
          return false;
        }
        let q = dbClient
          .from("active_retarget_advertisers")
          .select("advertiser_id")
          .gt("active_ad_count", 0)
          .order("advertiser_id", { ascending: true })
          .limit(pageSize);
        if (lastId) {
          q = q.gt("advertiser_id", lastId);
        }
        const { data, error } = await q;
        if (error || !Array.isArray(data)) {
          await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
          return false;
        }
        if (data.length === 0) break;

        const batchIds: string[] = [];
        for (const row of data as Array<Record<string, unknown>>) {
          const id = String(row?.advertiser_id || "").trim().toLowerCase();
          if (UUID_RE.test(id)) batchIds.push(id);
        }
        totalLoaded += batchIds.length;
        if (totalLoaded > ACTIVE_RETARGET_SET_MAX_MEMBERS) {
          abortedOverCap = true;
          break;
        }
        if (batchIds.length > 0) {
          for (let i = 0; i < batchIds.length; i += 500) {
            const chunk = batchIds.slice(i, i + 500);
            const added = await (conn.sadd as (...a: unknown[]) => Promise<unknown>)(
              tmpKey,
              ...chunk
            );
            // Safe Redis proxy returns null on offline/timeout/quota without throwing.
            if (typeof added !== "number" || !Number.isFinite(added)) {
              await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
              return false;
            }
          }
        }
        const tail = String((data[data.length - 1] as Record<string, unknown>)?.advertiser_id || "")
          .trim()
          .toLowerCase();
        if (!UUID_RE.test(tail) || data.length < pageSize) break;
        lastId = tail;
      }

      if (abortedOverCap || totalLoaded === 0 || !isRedisReady()) {
        await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
        return false;
      }

      const genAfterRaw = await (conn.get as (k: string) => Promise<unknown>)(
        ACTIVE_RETARGET_GEN_REDIS_KEY
      ).catch(() => null);
      if (genAfterRaw === null && genBefore !== "0") {
        await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
        return false;
      }
      if (normalizeActiveRetargetGen(genAfterRaw) !== genBefore) {
        await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
        return false;
      }

      if (typeof conn?.expire === "function") {
        const expRes = await (conn.expire as (...a: unknown[]) => Promise<unknown>)(
          tmpKey,
          ACTIVE_RETARGET_SET_TTL_SEC
        ).catch(() => null);
        if (expRes === null || expRes === 0) {
          await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
          return false;
        }
      }
      const renameRes = await (conn.rename as (...a: unknown[]) => Promise<unknown>)(
        tmpKey,
        ACTIVE_RETARGET_SET_REDIS_KEY
      );
      if (renameRes !== "OK") {
        await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
        return false;
      }
      const readyRes = await (conn.set as (...a: unknown[]) => Promise<unknown>)(
        ACTIVE_RETARGET_SET_READY_REDIS_KEY,
        genBefore,
        "EX",
        ACTIVE_RETARGET_SET_READY_TTL_SEC
      );
      return readyRes === "OK";
    } catch {
      await (conn.del as (...a: unknown[]) => Promise<unknown>)(tmpKey).catch(() => {});
      return false;
    } finally {
      const curLock = await (conn.get as (k: string) => Promise<unknown>)(
        ACTIVE_RETARGET_SET_LOCK_REDIS_KEY
      ).catch(() => null);
      if (curLock === lockToken) {
        await (conn.del as (...a: unknown[]) => Promise<unknown>)(
          ACTIVE_RETARGET_SET_LOCK_REDIS_KEY
        ).catch(() => {});
      }
    }
  })().finally(() => {
    activeRetargetSetWarmPromise = null;
  });

  activeRetargetSetWarmPromise = task;
  return task;
}

/**
 * Intersects `<= 100` candidate advertiser IDs against active retargeting advertisers:
 *   1. Redis `SMISMEMBER retarget:active_advs:set:v1 ...ids` (when `ready === "1"`)
 *   2. Safe fallback to pipelined `SISMEMBER` if `SMISMEMBER` is unavailable/fails
 *   3. Authoritative DB PK lookup via `filter_active_retarget_advertisers` RPC
 *   4. Pre-migration passthrough when the RPC does not exist yet
 */
export async function intersectActiveRetargetAdvertisers(
  candidateIds: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { allowWarmTrigger?: boolean }
): Promise<string[]> {
  const uniqueIds = Array.from(
    new Set(
      (candidateIds || [])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter((id) => UUID_RE.test(id))
    )
  ).slice(0, VIEWER_RECENT_ADV_LIMIT);
  if (uniqueIds.length === 0) return [];

  let setWasReady = false;
  if (isRedisReady()) {
    const conn = redisConnection as unknown as Record<string, unknown>;
    try {
      const { ready, gen } = await readActiveRetargetReadyAndGen(conn);
      if (ready !== null && ready === gen) {
        setWasReady = true;
        if (typeof conn?.smismember === "function") {
          try {
            const flags = await (conn.smismember as (...a: unknown[]) => Promise<unknown>)(
              ACTIVE_RETARGET_SET_REDIS_KEY,
              ...uniqueIds
            );
            if (Array.isArray(flags) && flags.length === uniqueIds.length) {
              return uniqueIds.filter((_, i) => Number(flags[i]) === 1 || flags[i] === true);
            }
          } catch {
            // Fall through to SISMEMBER pipeline or DB PK lookup
          }
        }
        if (typeof conn?.pipeline === "function") {
          try {
            const pipe = (conn.pipeline as () => Record<string, (...a: unknown[]) => unknown>)();
            if (typeof pipe?.sismember === "function" && typeof pipe?.exec === "function") {
              for (const id of uniqueIds) {
                pipe.sismember(ACTIVE_RETARGET_SET_REDIS_KEY, id);
              }
              const res = await (pipe.exec as () => Promise<unknown>)();
              if (
                Array.isArray(res) &&
                res.length === uniqueIds.length &&
                res.every((item) => Array.isArray(item) && !item[0])
              ) {
                return uniqueIds.filter(
                  (_, i) => Number((res[i] as [unknown, unknown])[1]) === 1 || (res[i] as [unknown, unknown])[1] === true
                );
              }
            }
          } catch {
            // Fall through to DB PK lookup
          }
        }
      }
    } catch {
      // Fall through to DB PK lookup
    }
  }

  if (!setWasReady && options?.allowWarmTrigger !== false && isRealDbClient(dbClient)) {
    void warmActiveRetargetSet(dbClient).catch(() => {});
  }

  if (typeof dbClient?.rpc === "function") {
    try {
      const { data, error } = await dbClient.rpc("filter_active_retarget_advertisers", {
        p_advertiser_ids: uniqueIds,
      });
      if (!error && Array.isArray(data)) {
        const cleaned = data
          .map((id: unknown) => String(id || "").trim().toLowerCase())
          .filter((id: string) => UUID_RE.test(id));
        return Array.from<string>(new Set<string>(cleaned));
      }
      if (error && isMissingMigrationError(error)) {
        return uniqueIds;
      }
      return [];
    } catch {
      return [];
    }
  }

  return uniqueIds;
}

/**
 * Fetches the viewer's most recent `<= 100` interacted advertisers (excluding cleared
 * advertisers when `get_viewer_recent_advertiser_ids` RPC is available).
 * Cached briefly in L1 (15s) and Redis (30s) per viewer.
 */
export async function getViewerRecentAdvertiserIds(
  viewerId: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { bypassCache?: boolean; useCache?: boolean }
): Promise<string[]> {
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanViewer)) return [];

  const useCache =
    options?.bypassCache === true
      ? false
      : typeof options?.useCache === "boolean"
      ? options.useCache
      : isRealDbClient(dbClient);

  if (useCache) {
    const l1 = l1ViewerRecentAdvsCache.get(cleanViewer);
    if (l1 && Date.now() < l1.expiresAt) return l1.value;
    if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
      try {
        const raw = await redisConnection.get(`aud:recent_advs:v1:${cleanViewer}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const ids = parsed
              .map((id) => String(id || "").trim().toLowerCase())
              .filter((id) => UUID_RE.test(id))
              .slice(0, VIEWER_RECENT_ADV_LIMIT);
            setBounded(
              l1ViewerRecentAdvsCache,
              cleanViewer,
              ids,
              VIEWER_RECENT_L1_TTL_MS,
              MAX_L1_RECENT_ENTRIES
            );
            return ids;
          }
        }
      } catch {}
    }
  }

  let ids: string[] | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_viewer_recent_advertiser_ids", {
        p_viewer_id: cleanViewer,
        p_limit: VIEWER_RECENT_ADV_LIMIT,
      });
      if (rpcRes && !rpcRes.error && Array.isArray(rpcRes.data)) {
        const cleaned = rpcRes.data
          .map((id: unknown) => String(id || "").trim().toLowerCase())
          .filter((id: string) => UUID_RE.test(id));
        ids = Array.from<string>(new Set<string>(cleaned)).slice(0, VIEWER_RECENT_ADV_LIMIT);
      } else if (rpcRes?.error && !isMissingMigrationError(rpcRes.error)) {
        return [];
      }
    } catch {}
  }

  if (ids === null) {
    if (!dbClient || typeof dbClient.from !== "function") return [];
    try {
      const audQ = dbClient
        .from("advertiser_audience")
        .select("advertiser_id")
        .eq("viewer_id", cleanViewer)
        .order("last_seen_at", { ascending: false })
        .limit(VIEWER_RECENT_ADV_LIMIT);
      if (typeof audQ?.then !== "function") return [];
      const { data: audRows, error: audErr } = await audQ;
      if (audErr || !Array.isArray(audRows)) return [];
      ids = Array.from(
        new Set(
          audRows
            .map((r: Record<string, unknown>) => String(r?.advertiser_id || "").trim().toLowerCase())
            .filter((id: string) => UUID_RE.test(id))
        )
      ).slice(0, VIEWER_RECENT_ADV_LIMIT);
    } catch {
      return [];
    }
  }

  if (useCache) {
    setBounded(
      l1ViewerRecentAdvsCache,
      cleanViewer,
      ids,
      VIEWER_RECENT_L1_TTL_MS,
      MAX_L1_RECENT_ENTRIES
    );
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      redisConnection
        .set(
          `aud:recent_advs:v1:${cleanViewer}`,
          JSON.stringify(ids),
          "EX",
          VIEWER_RECENT_REDIS_TTL_SEC
        )
        .catch(() => {});
    }
  }
  return ids;
}

/**
 * Returns advertiser IDs that currently have at least one active retargeting campaign.
 * Cached in L1 (15s) and Redis (30s) — including empty array `[]` so feed loads hit 0 DB queries
 * when no retargeting campaigns exist.
 */
export async function getActiveRetargetAdvertiserIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { bypassCache?: boolean }
): Promise<string[]> {
  const useCache = !options?.bypassCache && isRealDbClient(dbClient);
  if (useCache && l1ActiveRetargetAdvs && Date.now() < l1ActiveRetargetAdvs.expiresAt) {
    return l1ActiveRetargetAdvs.value;
  }

  if (useCache && isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(ACTIVE_RETARGET_REDIS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const ids = parsed.filter((id): id is string => typeof id === "string" && UUID_RE.test(id));
          l1ActiveRetargetAdvs = { value: ids, expiresAt: Date.now() + ACTIVE_RETARGET_L1_TTL_MS };
          return ids;
        }
      }
    } catch {}
  }

  let ids: string[] | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_active_retarget_advertiser_ids");
      if (rpcRes && !rpcRes.error && Array.isArray(rpcRes.data)) {
        ids = Array.from(
          new Set(
            rpcRes.data
              .map((rawId: unknown) => String(rawId || "").trim().toLowerCase())
              .filter((id: string) => UUID_RE.test(id))
          )
        );
      }
    } catch {}
  }

  if (ids === null) {
    if (!dbClient || typeof dbClient.from !== "function") return [];
    const collected = new Set<string>();
    const pageSize = 1000;
    const maxPages = 10;
    let includeAdminStatement = true;
    try {
      for (let page = 0; page < maxPages; page++) {
        const fromIdx = page * pageSize;
        const toIdx = fromIdx + pageSize - 1;
        let baseQ = dbClient
          .from("addsactive")
          .select(includeAdminStatement ? "id, retarget_spec, admin_statement" : "retarget_spec")
          .is("completed_at", null)
          .or("is_paused.is.null,is_paused.eq.false")
          .not("retarget_spec", "is", null);
        if (typeof baseQ?.order === "function") {
          baseQ = baseQ.order("id", { ascending: true });
        }
        const q =
          typeof baseQ?.range === "function"
            ? baseQ.range(fromIdx, toIdx)
            : typeof baseQ?.limit === "function"
            ? baseQ.limit(pageSize)
            : baseQ;
        if (typeof q?.then !== "function") return [];
        const { data, error } = await q;
        if (error) {
          if (includeAdminStatement && isMissingMigrationError(error)) {
            includeAdminStatement = false;
            page--;
            continue;
          }
          if (collected.size === 0) return [];
          break;
        }
        if (!Array.isArray(data) || data.length === 0) break;
        for (const row of data as Array<Record<string, unknown>>) {
          const stmt = String(row?.admin_statement || "").trim();
          if (stmt && REJECTED_OR_BLOCKED_STMT_RE.test(stmt)) continue;
          const advId = extractRetargetAdvertiserId(row);
          if (advId) collected.add(advId);
        }
        if (data.length < pageSize || typeof baseQ?.range !== "function") break;
      }
      ids = Array.from(collected);
    } catch {
      return [];
    }
  }

  if (useCache) {
    l1ActiveRetargetAdvs = { value: ids, expiresAt: Date.now() + ACTIVE_RETARGET_L1_TTL_MS };
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      redisConnection
        .set(ACTIVE_RETARGET_REDIS_KEY, JSON.stringify(ids), "EX", ACTIVE_RETARGET_REDIS_TTL_SEC)
        .catch(() => {});
    }
  }
  return ids;
}

function isMissingMigrationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "");
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42883" ||
    code === "42703" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find")
  );
}

function mapRawSummary(raw: unknown): SavedAudienceSummary {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const n = (k1: string, k2: string) => Math.max(0, Math.floor(Number(obj[k1] ?? obj[k2] ?? 0) || 0));
  const totalCount = n("totalCount", "total_count");
  const rawHidden = obj.hidden ?? obj.hidden_until_completion;
  const hidden = typeof rawHidden === "boolean" ? rawHidden : totalCount <= 0;
  const rawHasCompleted = obj.hasCompletedAd ?? obj.has_completed_ad;
  const hasCompletedAd = typeof rawHasCompleted === "boolean" ? rawHasCompleted : totalCount > 0;
  const rawCleared = obj.clearedAt ?? obj.cleared_at;
  const clearedAt = typeof rawCleared === "string" && rawCleared.trim() ? rawCleared.trim() : null;
  const rawVer = Number(obj.audienceVersion ?? obj.audience_version ?? 1);
  const audienceVersion = Number.isFinite(rawVer) && rawVer >= 1 ? Math.floor(rawVer) : 1;
  return {
    totalCount,
    viewedCount: n("viewedCount", "viewed_count"),
    clickedCtaCount: n("clickedCtaCount", "clicked_cta_count"),
    noCtaClickCount: n("noCtaClickCount", "no_cta_click_count"),
    bookmarkedCount: n("bookmarkedCount", "bookmarked_count"),
    pinnedCount: n("pinnedCount", "pinned_count"),
    pitchRequestedCount: n("pitchRequestedCount", "pitch_requested_count"),
    pitchedCount: n("pitchedCount", "pitched_count"),
    inquiryBoughtCount: n("inquiryBoughtCount", "inquiry_bought_count"),
    inquiryTalkingCount: n("inquiryTalkingCount", "inquiry_talking_count"),
    inquiryNotYetCount: n("inquiryNotYetCount", "inquiry_not_yet_count"),
    polledCount: n("polledCount", "polled_count"),
    sharedCount: n("sharedCount", "shared_count"),
    hidden,
    hasCompletedAd,
    clearedAt,
    audienceVersion,
  };
}

function purgeAdvertiserL1Caches(cleanAdvId: string): void {
  l1SummaryCache.delete(cleanAdvId);
  l1VersionCache.delete(cleanAdvId);
  const countPrefix = `${cleanAdvId}:`;
  for (const key of l1CountCache.keys()) {
    if (key.startsWith(countPrefix)) l1CountCache.delete(key);
  }
  const matchToken = `:${cleanAdvId}:`;
  const matchSuffix = `:${cleanAdvId}`;
  for (const key of l1MatchCache.keys()) {
    if (key.includes(matchToken) || key.endsWith(matchSuffix)) l1MatchCache.delete(key);
  }
  l1ActiveRetargetAdvs = null;
  l1ActiveRetargetMeta = null;
}

/**
 * O(1) cache invalidation & refresh for an advertiser's saved-audience summary.
 * Never deletes `aud:ver:v1:${advId}` (deleting the monotonic version key could let cold
 * pods regress to `:v1:` and hit pre-clear count/match keys). Refreshes authoritative
 * summary + version from DB when available (called once per completed campaign).
 */
export async function invalidateSavedAudienceCacheForAdvertiser(
  advertiserId: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseAdmin
): Promise<void> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) return;
  const prevVer = getFreshL1Version(cleanAdvId);
  purgeAdvertiserL1Caches(cleanAdvId);
  if (prevVer !== null) {
    setL1VersionMonotonic(cleanAdvId, prevVer);
  }
  const summaryKey = `aud:summary:v1:${cleanAdvId}`;

  if (isRedisReady() && typeof (redisConnection as any)?.del === "function") {
    await Promise.resolve((redisConnection as any).del(summaryKey)).catch(() => {});
  }

  // Authoritative 1-row PK refresh so completion reveal updates both summary and version
  // immediately without ever regressing aud:ver:v1: to 1.
  if (dbClient && typeof dbClient.rpc === "function") {
    try {
      const res = await dbClient.rpc("get_advertiser_audience_summary", {
        p_advertiser_id: cleanAdvId,
      });
      if (res && !res.error && res.data && typeof res.data === "object") {
        const summary = mapRawSummary(res.data);
        const summaryVer = parsePositiveVersion(summary.audienceVersion, 1);
        const wroteSummary = setL1SummaryMonotonic(cleanAdvId, summary);
        const ops: Array<Promise<unknown>> = [setRedisVersionMonotonic(cleanAdvId, summaryVer)];
        if (wroteSummary && isRedisReady() && typeof (redisConnection as any)?.set === "function") {
          ops.push(
            Promise.resolve(
              redisConnection.set(summaryKey, JSON.stringify(summary), "EX", SUMMARY_REDIS_TTL_SEC)
            ).catch(() => {})
          );
        }
        await Promise.allSettled(ops);
      }
    } catch {
      // Non-fatal: aud:summary:v1: was already deleted and aud:ver:v1: stays safely intact
    }
  }
}

/**
 * Best-effort O(1) completion-reveal invalidation by owner email.
 * Safe/non-fatal on all completion paths.
 */
export async function invalidateSavedAudienceCacheByEmail(
  ownerEmail: string | null | undefined
): Promise<void> {
  const cleanEmail = String(ownerEmail || "").trim().toLowerCase();
  if (!cleanEmail) return;
  try {
    const { resolveUserIdByEmail } = await import("@/lib/auth/userIdResolver");
    const ownerId = await resolveUserIdByEmail(cleanEmail).catch(() => null);
    if (ownerId) {
      await invalidateSavedAudienceCacheForAdvertiser(ownerId);
    }
  } catch {
    // Non-fatal
  }
}

/**
 * O(1) instant Clear Saved Audience for a fresh start.
 * Resets summary counters + sets cleared_at epoch + hides Saved Audience until
 * the advertiser completes another paid ad. Zero bulk DELETE on advertiser_audience,
 * zero Redis SCAN/KEYS.
 */
export async function clearSavedAudienceForAdvertiser(
  advertiserId: string
): Promise<{
  success: boolean;
  code?: string;
  clearedAt?: string | null;
  audienceVersion?: number;
  summary?: SavedAudienceSummary;
}> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { success: false, code: "INVALID_ADVERTISER_ID" };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc("clear_advertiser_audience", {
      p_advertiser_id: cleanAdvId,
    });
    if (error) {
      if (isMissingMigrationError(error)) {
        return { success: false, code: "MIGRATION_PENDING" };
      }
      return { success: false, code: "CLEAR_FAILED" };
    }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    if (obj.success !== true) {
      return { success: false, code: String(obj.code || "CLEAR_FAILED") };
    }

    const clearedAt =
      typeof obj.clearedAt === "string" && obj.clearedAt.trim() ? obj.clearedAt.trim() : new Date().toISOString();
    const rawVer = Number(obj.audienceVersion ?? 2);
    const audienceVersion = Number.isFinite(rawVer) && rawVer >= 1 ? Math.floor(rawVer) : 2;
    const summary: SavedAudienceSummary = {
      ...emptySavedAudienceSummary(),
      hidden: true,
      hasCompletedAd: false,
      clearedAt,
      audienceVersion,
    };

    const prevVer = getFreshL1Version(cleanAdvId) ?? 1;
    const effectiveVer = Math.max(prevVer, audienceVersion);
    purgeAdvertiserL1Caches(cleanAdvId);
    setBounded(l1SummaryCache, cleanAdvId, summary);
    setL1VersionMonotonic(cleanAdvId, effectiveVer);

    if (isRedisReady()) {
      const ops: Array<Promise<unknown>> = [setRedisVersionMonotonic(cleanAdvId, audienceVersion)];
      if (typeof (redisConnection as any)?.set === "function") {
        ops.push(
          Promise.resolve(
            redisConnection.set(`aud:summary:v1:${cleanAdvId}`, JSON.stringify(summary), "EX", SUMMARY_REDIS_TTL_SEC)
          ).catch(() => {})
        );
      } else if (typeof (redisConnection as any)?.del === "function") {
        ops.push(Promise.resolve(redisConnection.del(`aud:summary:v1:${cleanAdvId}`)).catch(() => {}));
      }
      if (
        typeof (redisConnection as any)?.del === "function" ||
        typeof (redisConnection as any)?.pipeline === "function"
      ) {
        ops.push(
          deleteRedisKeysClusterSafe(redisConnection, [
            ACTIVE_RETARGET_META_REDIS_KEY,
            ACTIVE_RETARGET_REDIS_KEY,
          ])
        );
      }
      await Promise.allSettled(ops);
    }

    return { success: true, clearedAt, audienceVersion, summary };
  } catch {
    return { success: false, code: "CLEAR_FAILED" };
  }
}

/**
 * O(1) advertiser saved-audience summary (L1 -> Redis -> PK row + <=16 shards).
 * Never exposes viewer IDs, emails, or names.
 */
export async function getSavedAudienceSummary(
  advertiserId: string
): Promise<{ summary: SavedAudienceSummary; available: boolean }> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { summary: emptySavedAudienceSummary(), available: false };
  }

  const freshL1 = getFreshL1Summary(cleanAdvId);
  if (freshL1) {
    return { summary: freshL1, available: true };
  }

  const redisKey = `aud:summary:v1:${cleanAdvId}`;
  const verKey = `aud:ver:v1:${cleanAdvId}`;
  if (isRedisReady()) {
    try {
      let rawSummary: string | null = null;
      let rawVer: string | null = null;
      if (typeof (redisConnection as any)?.mget === "function") {
        const vals = await (redisConnection as any).mget(redisKey, verKey);
        if (Array.isArray(vals)) {
          rawSummary = typeof vals[0] === "string" ? vals[0] : null;
          rawVer = typeof vals[1] === "string" ? vals[1] : null;
        }
      } else if (typeof (redisConnection as any)?.get === "function") {
        rawSummary = await redisConnection.get(redisKey);
        rawVer = await redisConnection.get(verKey);
      }
      const knownVer = rawVer !== null && rawVer.trim() !== "" ? parsePositiveVersion(rawVer, 1) : null;
      if (knownVer !== null) {
        setL1VersionMonotonic(cleanAdvId, knownVer);
      }
      if (rawSummary) {
        const parsed = mapRawSummary(JSON.parse(rawSummary));
        const parsedVer = parsePositiveVersion(parsed.audienceVersion, 1);
        if (knownVer === null || parsedVer >= knownVer) {
          if (setL1SummaryMonotonic(cleanAdvId, parsed)) {
            return { summary: parsed, available: true };
          }
          const fresher = getFreshL1Summary(cleanAdvId);
          if (fresher) return { summary: fresher, available: true };
        }
      }
    } catch {}
  }

  const db = supabaseReadOnly || supabaseAdmin;
  try {
    const { data, error } = await db.rpc("get_advertiser_audience_summary", {
      p_advertiser_id: cleanAdvId,
    });
    if (error) {
      if (isMissingMigrationError(error)) {
        return { summary: emptySavedAudienceSummary(), available: false };
      }
      return { summary: emptySavedAudienceSummary(), available: false };
    }
    const summary = mapRawSummary(data);
    const summaryVer = parsePositiveVersion(summary.audienceVersion, 1);
    const wroteSummary = setL1SummaryMonotonic(cleanAdvId, summary);
    if (wroteSummary && isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      redisConnection.set(redisKey, JSON.stringify(summary), "EX", SUMMARY_REDIS_TTL_SEC).catch(() => {});
    }
    setRedisVersionMonotonic(cleanAdvId, summaryVer).catch(() => {});
    return { summary, available: true };
  } catch {
    return { summary: emptySavedAudienceSummary(), available: false };
  }
}

/**
 * Privacy-safe count query for arbitrary saved-audience filter combinations.
 * Uses O(1) summary fast-path whenever possible, cached in L1/Redis for 60s,
 * and falls back to bounded Index-Only Scan RPC (`<= 250k` rows) for multi-variable combos.
 */
export async function getSavedAudienceFilteredCount(
  advertiserId: string,
  rawFilter: unknown
): Promise<SavedAudienceCountResult & { available: boolean }> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { count: 0, isEstimate: false, capped: false, available: false };
  }

  const filter: SavedAudienceFilter = normalizeSavedAudienceFilter(rawFilter);
  const filterKey = buildSavedAudienceFilterKey(filter);
  const filterHash = crypto.createHash("sha256").update(filterKey).digest("hex").slice(0, 24);
  const makeCountL1Key = (ver: number) => `${cleanAdvId}:v${ver}:${filterKey}`;
  const makeCountRedisKey = (ver: number) => `aud:cnt:v1:${cleanAdvId}:v${ver}:${filterHash}`;

  // O(1) fast-path from unexpired summary cache (avoids even hashing/hitting DB on common presets)
  const freshSummary = getFreshL1Summary(cleanAdvId);
  if (freshSummary) {
    const fast = resolveSummaryFastPathCount(filter, freshSummary);
    if (fast !== null) {
      const ver = parsePositiveVersion(freshSummary.audienceVersion, 1);
      const result: SavedAudienceCountResult = { count: fast, isEstimate: false, capped: false };
      setBounded(l1CountCache, makeCountL1Key(ver), result);
      return { ...result, available: true };
    }
  }

  // Always check unexpired L1 or Redis `aud:ver:v1:` so cold pods never read/write stale :v1: keys
  const resolvedVer = await resolveAdvertiserAudienceVersion(cleanAdvId);
  const l1 = l1CountCache.get(makeCountL1Key(resolvedVer));
  if (l1 && Date.now() < l1.expiresAt) {
    return { ...l1.value, available: true };
  }

  const redisKey = makeCountRedisKey(resolvedVer);
  if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(redisKey);
      if (raw) {
        const parsed = JSON.parse(raw) as SavedAudienceCountResult;
        const cleanResult: SavedAudienceCountResult = {
          count: Math.max(0, Math.floor(Number(parsed?.count || 0) || 0)),
          isEstimate: Boolean(parsed?.isEstimate),
          capped: Boolean(parsed?.capped),
        };
        setBounded(l1CountCache, makeCountL1Key(resolvedVer), cleanResult);
        return { ...cleanResult, available: true };
      }
    } catch {}
  }

  // Only fetch summary when this filter can actually be answered in O(1) from stats
  // (avoids an extra DB round-trip for multi-variable combos).
  if (isSummaryFastPathEligible(filter)) {
    const summaryRes = await getSavedAudienceSummary(cleanAdvId);
    if (summaryRes.available) {
      const fast = resolveSummaryFastPathCount(filter, summaryRes.summary);
      if (fast !== null) {
        const freshVer = parsePositiveVersion(summaryRes.summary.audienceVersion, resolvedVer);
        const result: SavedAudienceCountResult = { count: fast, isEstimate: false, capped: false };
        setBounded(l1CountCache, makeCountL1Key(freshVer), result);
        if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
          redisConnection
            .set(makeCountRedisKey(freshVer), JSON.stringify(result), "EX", COUNT_REDIS_TTL_SEC)
            .catch(() => {});
        }
        return { ...result, available: true };
      }
    }
  }

  const db = supabaseReadOnly || supabaseAdmin;
  try {
    const { data, error } = await db.rpc("get_advertiser_audience_count", {
      p_advertiser_id: cleanAdvId,
      p_include_mask: filter.includeMask,
      p_any_mask: filter.anyMask,
      p_exclude_mask: filter.excludeMask,
      p_cta_mask: filter.ctaMask,
      p_category_mask: filter.categoryMask,
      p_recency_days: filter.recencyDays,
      p_min_views: filter.minViews,
    });
    if (error) {
      return { count: 0, isEstimate: false, capped: false, available: false };
    }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const authVer = parsePositiveVersion(obj.audienceVersion ?? obj.audience_version, resolvedVer);
    setL1VersionMonotonic(cleanAdvId, authVer);
    const result: SavedAudienceCountResult = {
      count: Math.max(0, Math.floor(Number(obj.count || 0) || 0)),
      isEstimate: Boolean(obj.isEstimate ?? obj.is_estimate),
      capped: Boolean(obj.capped),
    };
    setBounded(l1CountCache, makeCountL1Key(authVer), result);
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      redisConnection
        .set(makeCountRedisKey(authVer), JSON.stringify(result), "EX", COUNT_REDIS_TTL_SEC)
        .catch(() => {});
    }
    if (authVer !== resolvedVer) {
      setRedisVersionMonotonic(cleanAdvId, authVer).catch(() => {});
    }
    return { ...result, available: true };
  } catch {
    return { count: 0, isEstimate: false, capped: false, available: false };
  }
}

/**
 * Single batched Index-Only Scan lookup (`WHERE viewer_id = $1 AND advertiser_id = ANY($2)`).
 * Uses L1 (15s) -> Redis `MGET` (30s, including negative `"0"` sentinel) when running against
 * the real DB client, so warm feed requests incur 0 DB round trips.
 */
export async function matchViewerSavedAudiences(
  viewerId: string | null | undefined,
  advertiserIds: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { bypassCache?: boolean; useCache?: boolean }
): Promise<Map<string, SavedAudienceMatchRow>> {
  const out = new Map<string, SavedAudienceMatchRow>();
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  const uniqueAdv = Array.from(
    new Set(
      (advertiserIds || [])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter((id) => UUID_RE.test(id))
    )
  ).slice(0, 200);

  if (!UUID_RE.test(cleanViewer) || uniqueAdv.length === 0 || typeof dbClient?.rpc !== "function") {
    return out;
  }

  const useCache =
    options?.bypassCache === true
      ? false
      : typeof options?.useCache === "boolean"
      ? options.useCache
      : isRealDbClient(dbClient);

  const now = Date.now();
  const verMap = useCache
    ? await resolveAdvertiserAudienceVersionsBatch(uniqueAdv)
    : new Map<string, number>();
  const getVer = (advId: string) => verMap.get(advId) ?? 1;
  const makeMatchKey = (advId: string) => `${cleanViewer}:${advId}:v${getVer(advId)}`;
  const makeMatchRedisKey = (advId: string) => `aud:match:v1:${cleanViewer}:${advId}:v${getVer(advId)}`;

  let missAfterL1: string[] = uniqueAdv;
  if (useCache) {
    missAfterL1 = [];
    for (const advId of uniqueAdv) {
      const l1 = l1MatchCache.get(makeMatchKey(advId));
      if (l1 && now < l1.expiresAt) {
        if (l1.value) out.set(advId, l1.value);
      } else {
        missAfterL1.push(advId);
      }
    }
    if (missAfterL1.length === 0) return out;
  }

  let missAfterRedis = missAfterL1;
  if (useCache && isRedisReady() && typeof (redisConnection as any)?.mget === "function") {
    try {
      const keys = missAfterL1.map((advId) => makeMatchRedisKey(advId));
      const values = await (redisConnection as any).mget(...keys);
      if (Array.isArray(values) && values.length === missAfterL1.length) {
        missAfterRedis = [];
        for (let i = 0; i < missAfterL1.length; i++) {
          const advId = missAfterL1[i];
          const raw = values[i];
          if (typeof raw === "string") {
            const parsed = deserializeMatchRow(advId, raw);
            if (parsed !== undefined) {
              setBounded(l1MatchCache, makeMatchKey(advId), parsed, MATCH_L1_TTL_MS, MAX_L1_MATCH_ENTRIES);
              if (parsed) out.set(advId, parsed);
              continue;
            }
          }
          missAfterRedis.push(advId);
        }
      }
    } catch {}
  }

  if (missAfterRedis.length === 0) return out;

  try {
    const { data, error } = await dbClient.rpc("match_viewer_saved_audiences", {
      p_viewer_id: cleanViewer,
      p_advertiser_ids: missAfterRedis,
    });
    if (error || !Array.isArray(data)) return out;
    const fetched = new Map<string, SavedAudienceMatchRow>();
    for (const row of data as Array<Record<string, unknown>>) {
      const advId = String(row?.advertiser_id || "").trim().toLowerCase();
      if (!UUID_RE.test(advId)) continue;
      const hasFirstSeen = Object.prototype.hasOwnProperty.call(row, "first_seen_at");
      const mapped: SavedAudienceMatchRow = {
        advertiserId: advId,
        flags: Math.max(0, Number(row?.flags || 0) || 0),
        ctaMask: Math.max(0, Number(row?.cta_mask || 0) || 0),
        categoryMask: Math.max(0, Number(row?.category_mask || 0) || 0),
        viewCount: Math.max(0, Number(row?.view_count || 0) || 0),
        lastSeenAt: row?.last_seen_at ? String(row.last_seen_at) : null,
        lastEngagedAt: row?.last_engaged_at ? String(row.last_engaged_at) : null,
        ...(hasFirstSeen
          ? { firstSeenAt: row?.first_seen_at ? String(row.first_seen_at) : null }
          : {}),
      };
      fetched.set(advId, mapped);
      out.set(advId, mapped);
    }
    if (useCache) {
      const canPipeline = isRedisReady() && typeof (redisConnection as any)?.pipeline === "function";
      const pipe = canPipeline ? (redisConnection as any).pipeline() : null;
      for (const advId of missAfterRedis) {
        const entry = fetched.get(advId) ?? null;
        setBounded(l1MatchCache, makeMatchKey(advId), entry, MATCH_L1_TTL_MS, MAX_L1_MATCH_ENTRIES);
        if (pipe) {
          pipe.set(makeMatchRedisKey(advId), serializeMatchRow(entry), "EX", MATCH_REDIS_TTL_SEC);
        }
      }
      if (pipe) {
        Promise.resolve(pipe.exec()).catch(() => {});
      }
    }
  } catch {
    // Non-fatal while migration is pending
  }
  return out;
}

/**
 * Loads active saved-audience enrolled counts (base + <=16 shard rows) for `custom`-capped ads.
 * Cached in L1 (5s) -> Redis `MGET` (10s) for real DB clients to avoid shard storms on viral ads.
 */
export async function loadSavedAudienceEnrolledCounts(
  adIds: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { bypassCache?: boolean; useCache?: boolean }
): Promise<Record<string, number>> {
  const uniqueIds = Array.from(
    new Set((adIds || []).map((id) => String(id || "").trim()).filter((id) => UUID_RE.test(id)))
  ).slice(0, 200);
  if (uniqueIds.length === 0 || typeof dbClient?.rpc !== "function") return {};

  const useCache =
    options?.bypassCache === true
      ? false
      : typeof options?.useCache === "boolean"
      ? options.useCache
      : isRealDbClient(dbClient);

  const out: Record<string, number> = {};
  const now = Date.now();
  let missAfterL1 = uniqueIds;
  if (useCache) {
    missAfterL1 = [];
    for (const id of uniqueIds) {
      const l1 = l1EnrolledCache.get(id);
      if (l1 && now < l1.expiresAt) {
        out[id] = l1.value;
      } else {
        missAfterL1.push(id);
      }
    }
    if (missAfterL1.length === 0) return out;
  }

  let missAfterRedis = missAfterL1;
  if (useCache && isRedisReady() && typeof (redisConnection as any)?.mget === "function") {
    try {
      const keys = missAfterL1.map((id) => `aud:enrolled:v1:${id}`);
      const values = await (redisConnection as any).mget(...keys);
      if (Array.isArray(values) && values.length === missAfterL1.length) {
        missAfterRedis = [];
        for (let i = 0; i < missAfterL1.length; i++) {
          const id = missAfterL1[i];
          const raw = values[i];
          if (typeof raw === "string" && /^\d+$/.test(raw)) {
            const count = Math.max(0, Math.floor(Number(raw) || 0));
            setBounded(l1EnrolledCache, id, count, ENROLLED_L1_TTL_MS);
            out[id] = count;
            continue;
          }
          missAfterRedis.push(id);
        }
      }
    } catch {}
  }

  if (missAfterRedis.length === 0) return out;

  try {
    const { data, error } = await dbClient.rpc("get_saved_audience_enrolled_counts", {
      p_ad_ids: missAfterRedis,
    });
    if (error || !Array.isArray(data)) return out;
    const fetched = new Map<string, number>();
    for (const row of data as Array<Record<string, unknown>>) {
      const id = String(row?.ad_id || "").trim();
      if (id) {
        const count = Math.max(0, Math.floor(Number(row?.enrolled_count || 0) || 0));
        fetched.set(id, count);
        out[id] = count;
      }
    }
    if (useCache) {
      const canPipeline = isRedisReady() && typeof (redisConnection as any)?.pipeline === "function";
      const pipe = canPipeline ? (redisConnection as any).pipeline() : null;
      for (const id of missAfterRedis) {
        const count = fetched.get(id) ?? 0;
        setBounded(l1EnrolledCache, id, count, ENROLLED_L1_TTL_MS);
        if (pipe) pipe.set(`aud:enrolled:v1:${id}`, String(count), "EX", ENROLLED_REDIS_TTL_SEC);
      }
      if (pipe) Promise.resolve(pipe.exec()).catch(() => {});
    }
    return out;
  } catch {
    return out;
  }
}

/**
 * Fetches active retargeting ads targeting this viewer across all countries/shards
 * using the 2-tier viral-scale switch:
 *   - `activeCount === 0`: immediate `[]` (0 DB/Redis work when L1 warm).
 *   - `1 <= activeCount <= 200`: direct advertiser-list `MGET` / `matchViewerSavedAudiences`.
 *   - `activeCount > 200`: viewer-first — read viewer's most recent `<= 100` interacted
 *     advertisers, intersect against active retargeters via `SMISMEMBER` / table PK lookup,
 *     verify non-cleared match (`cleared_at`), then query `addsactive` only for matches.
 */
export async function fetchViewerRetargetCandidateAds(
  viewerId: string | null | undefined,
  selectFields: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseReadOnly,
  options?: { useCache?: boolean; forceHybrid?: boolean }
): Promise<any[]> {
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanViewer) || !dbClient || typeof dbClient.from !== "function") return [];

  const useHybrid = options?.forceHybrid === true || isRealDbClient(dbClient);
  const useCache =
    typeof options?.useCache === "boolean" ? options.useCache : isRealDbClient(dbClient);

  try {
    let advIds: string[];
    if (useHybrid) {
      const status = await getActiveRetargetStatus(dbClient, { useCache });
      if (status.mode === "empty") return [];

      if (status.mode === "list") {
        const matches = await matchViewerSavedAudiences(cleanViewer, status.ids, dbClient, {
          useCache,
        });
        if (matches.size === 0) return [];
        advIds = Array.from(matches.keys());
      } else {
        // Tier 2 (activeCount > 200): viewer-first intersection (O(<=100) regardless of 100K+ advertisers)
        const recentAdvIds = await getViewerRecentAdvertiserIds(cleanViewer, dbClient, {
          useCache,
        });
        if (recentAdvIds.length === 0) return [];
        const activeIntersect = await intersectActiveRetargetAdvertisers(recentAdvIds, dbClient, {
          allowWarmTrigger: useCache,
        });
        if (activeIntersect.length === 0) return [];
        if (typeof dbClient?.rpc === "function") {
          const matches = await matchViewerSavedAudiences(cleanViewer, activeIntersect, dbClient, {
            useCache,
          });
          if (matches.size === 0) return [];
          advIds = Array.from(matches.keys());
        } else {
          advIds = activeIntersect;
        }
      }
    } else {
      const recentAdvIds = await getViewerRecentAdvertiserIds(cleanViewer, dbClient, {
        useCache: false,
      });
      if (recentAdvIds.length === 0) return [];
      advIds = recentAdvIds;
    }

    const hasAdminStatement = /\badmin_statement\b/.test(selectFields);
    const querySelect = hasAdminStatement ? selectFields : `${selectFields}, admin_statement`;
    const adQ = dbClient
      .from("addsactive")
      .select(querySelect)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false")
      .not("retarget_spec", "is", null)
      .in("retarget_spec->>advertiserId", advIds)
      .limit(25);
    if (typeof adQ?.then !== "function") return [];
    const { data: adRows, error: adErr } = await adQ;
    if (adErr || !Array.isArray(adRows)) return [];
    return adRows
      .filter((row: Record<string, unknown>) => {
        const stmt = String(row?.admin_statement || "").trim();
        return !stmt || !REJECTED_OR_BLOCKED_STMT_RE.test(stmt);
      })
      .map((row: Record<string, unknown>) => {
        if (hasAdminStatement || !row || typeof row !== "object") return row;
        const copy = { ...row };
        delete copy.admin_statement;
        return copy;
      });
  } catch {
    return [];
  }
}

const GDPR_SAVED_AUDIENCE_BATCH_LIMIT = 5_000;
const GDPR_SAVED_AUDIENCE_MAX_BATCHES = 5;

/**
 * Bounded GDPR erasure of a user's `advertiser_audience` rows (both viewer and advertiser sides).
 * Calls `delete_advertiser_audience_for_user` so `advertiser_audience_stats_shards` decrements
 * stay consistent. Safe/non-fatal when the saved-audience migration is not yet applied.
 */
export async function deleteSavedAudienceForUserBounded(
  userId: string | null | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dbClient: any = supabaseAdmin
): Promise<{ deletedViewer: number; deletedAdvertiser: number; hasMore: boolean; available: boolean }> {
  const cleanUserId = String(userId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanUserId) || typeof dbClient?.rpc !== "function") {
    return { deletedViewer: 0, deletedAdvertiser: 0, hasMore: false, available: false };
  }

  let deletedViewer = 0;
  let deletedAdvertiser = 0;
  let hasMore = false;

  for (let i = 0; i < GDPR_SAVED_AUDIENCE_MAX_BATCHES; i++) {
    try {
      const { data, error } = await dbClient.rpc("delete_advertiser_audience_for_user", {
        p_user_id: cleanUserId,
        p_batch_limit: GDPR_SAVED_AUDIENCE_BATCH_LIMIT,
      });
      if (error) {
        if (isMissingMigrationError(error)) {
          return { deletedViewer, deletedAdvertiser, hasMore: false, available: false };
        }
        console.warn(
          "⚠️ delete_advertiser_audience_for_user RPC warning:",
          (error as { message?: unknown })?.message || error
        );
        return { deletedViewer, deletedAdvertiser, hasMore: true, available: true };
      }
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      deletedViewer += Math.max(0, Math.floor(Number(obj.deletedViewer ?? obj.deleted_viewer ?? 0) || 0));
      deletedAdvertiser += Math.max(
        0,
        Math.floor(Number(obj.deletedAdvertiser ?? obj.deleted_advertiser ?? 0) || 0)
      );
      hasMore = Boolean(obj.hasMore ?? obj.has_more);
      if (!hasMore) break;
    } catch {
      return { deletedViewer, deletedAdvertiser, hasMore: true, available: false };
    }
  }

  return { deletedViewer, deletedAdvertiser, hasMore, available: true };
}
