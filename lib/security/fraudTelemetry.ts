import redisConnection, { isRedisReady } from "@/lib/redis";
import { getProcessingBatchKey, getProcessingIndexKey } from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";

const FRAUD_INTERCEPTED_BUFFER_KEY = "fraud:{intercepted}:buffer:v1";
const FRAUD_INTERCEPTED_FLUSH_LOCK_KEY = "lock:fraud:intercepted:flush:v1";
const FRAUD_HSCAN_COUNT = 200;
const FRAUD_HSCAN_MAX_ITERATIONS = 25;
const FRAUD_BUFFER_FLUSH_HLEN_THRESHOLD = 100;

// Tracks per-ad deltas currently in-flight to Postgres so concurrent dashboard reads never jump backward mid-flush
const l1InFlightFraud = new Map<string, number>();

const LUA_RENAME_FRAUD_BUFFER = `
local exists = redis.call("EXISTS", KEYS[1])
if exists == 1 then
  redis.call("RENAME", KEYS[1], KEYS[2])
  if KEYS[3] and KEYS[3] ~= "" then
    redis.call("SADD", KEYS[3], KEYS[2])
  end
  return redis.call("HGETALL", KEYS[2])
end
return {}
`;

const LUA_RESTORE_FRAUD_BUFFER = `
local inFlight = redis.call("HGETALL", KEYS[1])
if #inFlight > 0 then
  for i = 1, #inFlight, 2 do
    redis.call("HINCRBY", KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
  end
  redis.call("DEL", KEYS[1])
end
if KEYS[3] and KEYS[3] ~= "" then
  redis.call("SREM", KEYS[3], KEYS[1])
end
return true
`;

const LUA_FINALIZE_FRAUD_BUFFER = `
-- Atomically restore failed entries FIRST, then remove processingKey and index membership.
for i = 1, #ARGV, 2 do
  local delta = tonumber(ARGV[i + 1])
  if delta and delta > 0 then
    redis.call("HINCRBY", KEYS[2], ARGV[i], delta)
  end
end
redis.call("DEL", KEYS[1])
if KEYS[3] and KEYS[3] ~= "" then
  redis.call("SREM", KEYS[3], KEYS[1])
end
return true
`;

const LUA_RELEASE_FRAUD_LOCK = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function addInFlightFraud(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  l1InFlightFraud.set(adId, (l1InFlightFraud.get(adId) || 0) + delta);
}

function removeInFlightFraud(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  const remaining = (l1InFlightFraud.get(adId) || 0) - delta;
  if (remaining <= 0) {
    l1InFlightFraud.delete(adId);
  } else {
    l1InFlightFraud.set(adId, remaining);
  }
}

async function flushSingleAdFraudIntercepted(adId: string, delta: number): Promise<boolean> {
  if (!supabaseAdmin || !adId || delta <= 0) return false;
  const safeDelta = Math.max(1, Math.floor(delta));

  try {
    const { data, error } = await supabaseAdmin.rpc("increment_ad_fraud_intercepted_atomic", {
      p_ad_id: adId,
      p_delta: safeDelta,
    });
    if (!error && data && (data as any).success !== false) {
      return true;
    }
  } catch {
    // Fallback below if migration has not yet been applied
  }

  const tables = ["addsactive", "adds", "completed_ads", "addscompleted"] as const;
  let anyUpdated = false;
  await Promise.allSettled(
    tables.map(async (table) => {
      try {
        const { data: row } = await supabaseAdmin
          .from(table)
          .select("id, fraud_intercepted_count")
          .eq("id", adId)
          .maybeSingle();
        if (!row) return;
        const current = Math.max(0, Number((row as any).fraud_intercepted_count || 0));
        const { error: updErr } = await supabaseAdmin
          .from(table)
          .update({ fraud_intercepted_count: current + safeDelta })
          .eq("id", adId);
        if (!updErr) anyUpdated = true;
      } catch {
        // Non-blocking fallback
      }
    })
  );
  return anyUpdated;
}

/**
 * Drains Redis-coalesced fraud interception counters into PostgreSQL atomically
 * using an owner-token flush lock, two-phase rename, restore-before-delete semantics,
 * and in-flight L1 tracking so reads never dip mid-flush.
 */
export async function flushPendingFraudIntercepted(preAcquiredLockToken?: string): Promise<number> {
  if (!isRedisReady()) return 0;

  let lockToken: string | null = preAcquiredLockToken || null;
  let lockAcquired = Boolean(preAcquiredLockToken);

  if (!lockAcquired && typeof (redisConnection as any).set === "function") {
    const candidate = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const acquired = await redisConnection
      .set(FRAUD_INTERCEPTED_FLUSH_LOCK_KEY, candidate, "EX", 30, "NX")
      .catch(() => null);
    if (acquired !== "OK" && acquired !== 1) {
      return 0;
    }
    lockToken = candidate;
    lockAcquired = true;
  }

  let entries: Array<{ rawField: string; adId: string; delta: number }> = [];
  const indexKey = getProcessingIndexKey(FRAUD_INTERCEPTED_BUFFER_KEY);
  let processingKey: string | null = null;
  let usedLuaDrain = false;
  let renamedBuffer = false;

  try {
    try {
      if (typeof (redisConnection as any).eval === "function") {
        usedLuaDrain = true;
        processingKey = getProcessingBatchKey(
          FRAUD_INTERCEPTED_BUFFER_KEY,
          `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        );
        const rawPairs = (await (redisConnection as any).eval(
          LUA_RENAME_FRAUD_BUFFER,
          3,
          FRAUD_INTERCEPTED_BUFFER_KEY,
          processingKey,
          indexKey
        )) as string[] | null;
        if (Array.isArray(rawPairs) && rawPairs.length > 0) {
          renamedBuffer = true;
          for (let i = 0; i < rawPairs.length; i += 2) {
            const rawField = String(rawPairs[i] ?? "");
            const adId = rawField.trim();
            const delta = Math.floor(Number(rawPairs[i + 1]) || 0);
            if (adId && delta > 0) entries.push({ rawField, adId, delta });
          }
        }
      } else if (typeof (redisConnection as any).hgetall === "function") {
        // Non-Lua fallback: do NOT delete the buffer before DB flush succeeds.
        // We ack each successfully flushed entry via HINCRBY -delta using the exact raw field key
        // so concurrent increments are preserved.
        const buffered = await redisConnection.hgetall(FRAUD_INTERCEPTED_BUFFER_KEY);
        if (buffered && Object.keys(buffered).length > 0) {
          entries = Object.entries(buffered)
            .map(([rawField, count]) => ({
              rawField,
              adId: rawField.trim(),
              delta: Math.floor(Number(count) || 0),
            }))
            .filter(({ adId, delta }) => Boolean(adId) && delta > 0);
        }
      }
    } catch (drainErr: any) {
      if (processingKey && usedLuaDrain) {
        console.warn(
          "⚠️ FraudTelemetry: Buffer drain Lua eval error (processingKey retained if renamed):",
          processingKey,
          drainErr?.message || drainErr
        );
      }
      return 0;
    }

    if (entries.length === 0) {
      if (processingKey && renamedBuffer) {
        await redisConnection.del(processingKey).catch(() => {});
        await (redisConnection as any).srem?.(indexKey, processingKey)?.catch?.(() => {});
      }
      return 0;
    }

    for (const { adId, delta } of entries) {
      addInFlightFraud(adId, delta);
    }

    let flushedTotal = 0;
    try {
      const results = await Promise.allSettled(
        entries.map(async (entry) => {
          const ok = await flushSingleAdFraudIntercepted(entry.adId, entry.delta);
          return { ...entry, ok };
        })
      );

      const succeededEntries: Array<{ rawField: string; adId: string; delta: number }> = [];
      const failedEntries: Array<{ rawField: string; adId: string; delta: number }> = [];
      for (let i = 0; i < entries.length; i++) {
        const r = results[i];
        if (r.status === "fulfilled" && r.value.ok) {
          flushedTotal += r.value.delta;
          succeededEntries.push(entries[i]);
        } else {
          failedEntries.push(entries[i]);
        }
      }

      if (processingKey) {
        if (failedEntries.length === 0) {
          let deleted = false;
          await redisConnection
            .del(processingKey)
            .then(() => {
              deleted = true;
            })
            .catch(() => {});
          if (deleted) {
            await (redisConnection as any).srem?.(indexKey, processingKey)?.catch?.(() => {});
          }
        } else if (failedEntries.length === entries.length && typeof (redisConnection as any).eval === "function") {
          await (redisConnection as any)
            .eval(LUA_RESTORE_FRAUD_BUFFER, 3, processingKey, FRAUD_INTERCEPTED_BUFFER_KEY, indexKey)
            .catch(() => {});
        } else if (typeof (redisConnection as any).eval === "function") {
          const restoreArgs: string[] = [];
          for (const { rawField, delta } of failedEntries) {
            restoreArgs.push(rawField, String(delta));
          }
          await (redisConnection as any)
            .eval(
              LUA_FINALIZE_FRAUD_BUFFER,
              3,
              processingKey,
              FRAUD_INTERCEPTED_BUFFER_KEY,
              indexKey,
              ...restoreArgs
            )
            .catch(() => {});
        } else {
          // Non-Lua finalize for a renamed processingKey: restore failedEntries FIRST, then DEL processingKey.
          let allRestored = true;
          if (typeof (redisConnection as any).hincrby === "function") {
            const restoreResults = await Promise.allSettled(
              failedEntries.map(({ rawField, delta }) =>
                redisConnection.hincrby(FRAUD_INTERCEPTED_BUFFER_KEY, rawField, delta)
              )
            );
            allRestored = restoreResults.every((r) => r.status === "fulfilled");
          } else {
            allRestored = false;
          }
          if (allRestored) {
            let deleted = false;
            await redisConnection
              .del(processingKey)
              .then(() => {
                deleted = true;
              })
              .catch(() => {});
            if (deleted) {
              await (redisConnection as any).srem?.(indexKey, processingKey)?.catch?.(() => {});
            }
          }
        }
      } else if (!usedLuaDrain && succeededEntries.length > 0) {
        // Non-Lua fallback ack: decrement only flushed deltas so concurrent HINCRBY increments are never lost.
        if (typeof (redisConnection as any).hincrby === "function") {
          await Promise.allSettled(
            succeededEntries.map(({ rawField, delta }) =>
              redisConnection.hincrby(FRAUD_INTERCEPTED_BUFFER_KEY, rawField, -delta)
            )
          );
        }
      }
    } finally {
      for (const { adId, delta } of entries) {
        removeInFlightFraud(adId, delta);
      }
    }

    return flushedTotal;
  } finally {
    if (lockAcquired && lockToken && isRedisReady()) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(LUA_RELEASE_FRAUD_LOCK, 1, FRAUD_INTERCEPTED_FLUSH_LOCK_KEY, lockToken)
          .catch(() => {});
      } else if (typeof (redisConnection as any).get === "function") {
        const cur = await redisConnection.get(FRAUD_INTERCEPTED_FLUSH_LOCK_KEY).catch(() => null);
        if (cur === lockToken) {
          await redisConnection.del(FRAUD_INTERCEPTED_FLUSH_LOCK_KEY).catch(() => {});
        }
      }
    }
  }
}

/**
 * Records a blocked bot / fraud attempt against `adId`.
 * Coalesces in Redis (`HINCRBY`) on the hot earn/feed path and defers DB flushes
 * to the background flush worker (`flushImpressionBuffersToDB`) so request latency
 * stays O(1) without inline Postgres writes. Falls back to direct RPC only when
 * Redis is offline.
 */
export async function recordFraudIntercepted(adId: string, delta = 1): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const safeDelta = Math.max(1, Math.floor(Number(delta) || 1));
  if (!cleanAdId) return;

  if (isRedisReady() && typeof (redisConnection as any).hincrby === "function") {
    try {
      await redisConnection.hincrby(FRAUD_INTERCEPTED_BUFFER_KEY, cleanAdId, safeDelta);
      // Only kick a non-blocking flush if the buffer grows past the safety threshold
      if (typeof (redisConnection as any).hlen === "function") {
        const len = Number(await (redisConnection as any).hlen(FRAUD_INTERCEPTED_BUFFER_KEY).catch(() => 0));
        if (len >= FRAUD_BUFFER_FLUSH_HLEN_THRESHOLD) {
          const lockToken = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
          const shouldFlush = await redisConnection
            .set(FRAUD_INTERCEPTED_FLUSH_LOCK_KEY, lockToken, "EX", 30, "NX")
            .catch(() => null);
          if (shouldFlush === "OK" || shouldFlush === 1) {
            void flushPendingFraudIntercepted(lockToken).catch(() => {});
          }
        }
      }
      return;
    } catch {
      // Fall through to direct RPC flush
    }
  }

  addInFlightFraud(cleanAdId, safeDelta);
  try {
    await flushSingleAdFraudIntercepted(cleanAdId, safeDelta);
  } finally {
    removeInFlightFraud(cleanAdId, safeDelta);
  }
}

/**
 * Reads un-flushed L1 in-flight + Redis fraud interception deltas for a list of `adIds`
 * so dashboards (/myads, /admin) show 100% real-time totals without mid-flush flicker.
 */
export async function getPendingFraudInterceptedDeltas(
  adIds: string[]
): Promise<Record<string, number>> {
  const cleanIds = Array.from(new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanIds.length === 0) return {};

  const result: Record<string, number> = {};
  for (const id of cleanIds) {
    const inFlight = l1InFlightFraud.get(id) || 0;
    if (inFlight > 0) {
      result[id] = inFlight;
    }
  }

  if (!isRedisReady()) return result;

  try {
    if (typeof (redisConnection as any).hmget === "function") {
      const vals = await (redisConnection as any).hmget(FRAUD_INTERCEPTED_BUFFER_KEY, ...cleanIds);
      if (Array.isArray(vals)) {
        cleanIds.forEach((id, idx) => {
          const n = Math.floor(Number(vals[idx]) || 0);
          if (n > 0) result[id] = (result[id] || 0) + n;
        });
      }
    }
  } catch {
    // Non-fatal
  }
  return result;
}

/**
 * Returns global sum of all un-flushed fraud interception counts (L1 in-flight + Redis hash)
 * for `/api/admin/stats` KPI parity. Uses bounded `HSCAN` batching when available to avoid
 * unbounded `HGETALL` on large hashes.
 */
export async function getGlobalPendingFraudInterceptedTotal(): Promise<number> {
  let total = 0;
  for (const v of l1InFlightFraud.values()) {
    if (v > 0) total += v;
  }

  if (!isRedisReady()) return total;

  try {
    if (typeof (redisConnection as any).hscan === "function") {
      let cursor = "0";
      for (let iter = 0; iter < FRAUD_HSCAN_MAX_ITERATIONS; iter++) {
        const res = await (redisConnection as any)
          .hscan(FRAUD_INTERCEPTED_BUFFER_KEY, cursor, "COUNT", FRAUD_HSCAN_COUNT)
          .catch(() => null);
        if (!Array.isArray(res) || res.length < 2) break;
        const nextCursor = String(res[0] ?? "0");
        const pairs = Array.isArray(res[1]) ? res[1] : [];
        for (let i = 1; i < pairs.length; i += 2) {
          const n = Math.floor(Number(pairs[i]) || 0);
          if (n > 0) total += n;
        }
        if (nextCursor === "0") break;
        cursor = nextCursor;
      }
    } else if (typeof (redisConnection as any).hgetall === "function") {
      const all = await redisConnection.hgetall(FRAUD_INTERCEPTED_BUFFER_KEY);
      if (all && typeof all === "object") {
        for (const raw of Object.values(all)) {
          const n = Math.floor(Number(raw) || 0);
          if (n > 0) total += n;
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return total;
}

/**
 * Returns total intercepted fraud count (DB + pending Redis buffer) for a single ad.
 */
export async function getAdFraudInterceptedCount(adId: string): Promise<number> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId) return 0;

  let dbCount = 0;
  try {
    const [activeRes, queueRes, completedRes] = await Promise.all([
      supabaseAdmin.from("addsactive").select("fraud_intercepted_count").eq("id", cleanAdId).maybeSingle(),
      supabaseAdmin.from("adds").select("fraud_intercepted_count").eq("id", cleanAdId).maybeSingle(),
      supabaseAdmin.from("completed_ads").select("fraud_intercepted_count").eq("id", cleanAdId).maybeSingle(),
    ]);
    dbCount = Math.max(
      Number((activeRes.data as any)?.fraud_intercepted_count || 0),
      Number((queueRes.data as any)?.fraud_intercepted_count || 0),
      Number((completedRes.data as any)?.fraud_intercepted_count || 0)
    );
  } catch {
    dbCount = 0;
  }

  const pending = await getPendingFraudInterceptedDeltas([cleanAdId]);
  return dbCount + (pending[cleanAdId] || 0);
}
