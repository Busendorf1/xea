import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";

const FRAUD_INTERCEPTED_BUFFER_KEY = "fraud:intercepted:buffer:v1";
const FRAUD_INTERCEPTED_FLUSH_LOCK_KEY = "lock:fraud:intercepted:flush:v1";

// Tracks per-ad deltas currently in-flight to Postgres so concurrent dashboard reads never jump backward mid-flush
const l1InFlightFraud = new Map<string, number>();

const LUA_RENAME_FRAUD_BUFFER = `
local exists = redis.call("EXISTS", KEYS[1])
if exists == 1 then
  redis.call("RENAME", KEYS[1], KEYS[2])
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
return true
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
 * using two-phase rename + in-flight L1 tracking so reads never dip mid-flush.
 */
export async function flushPendingFraudIntercepted(): Promise<number> {
  if (!isRedisReady()) return 0;

  let entries: Array<[string, number]> = [];
  let processingKey: string | null = null;
  try {
    if (typeof (redisConnection as any).eval === "function") {
      processingKey = `${FRAUD_INTERCEPTED_BUFFER_KEY}:processing:${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const rawPairs = (await (redisConnection as any).eval(
        LUA_RENAME_FRAUD_BUFFER,
        2,
        FRAUD_INTERCEPTED_BUFFER_KEY,
        processingKey
      )) as string[] | null;
      if (Array.isArray(rawPairs)) {
        for (let i = 0; i < rawPairs.length; i += 2) {
          const adId = String(rawPairs[i] || "").trim();
          const delta = Math.floor(Number(rawPairs[i + 1]) || 0);
          if (adId && delta > 0) entries.push([adId, delta]);
        }
      }
    } else if (typeof (redisConnection as any).hgetall === "function") {
      const buffered = await redisConnection.hgetall(FRAUD_INTERCEPTED_BUFFER_KEY);
      if (buffered && Object.keys(buffered).length > 0) {
        await redisConnection.del(FRAUD_INTERCEPTED_BUFFER_KEY);
        entries = Object.entries(buffered)
          .map(([id, count]) => [id.trim(), Math.floor(Number(count) || 0)] as [string, number])
          .filter(([id, count]) => Boolean(id) && count > 0);
      }
    }
  } catch {
    return 0;
  }

  if (entries.length === 0) {
    if (processingKey) {
      await redisConnection.del(processingKey).catch(() => {});
    }
    return 0;
  }

  for (const [adId, delta] of entries) {
    addInFlightFraud(adId, delta);
  }

  let flushedTotal = 0;
  try {
    const results = await Promise.allSettled(
      entries.map(async ([adId, delta]) => {
        const ok = await flushSingleAdFraudIntercepted(adId, delta);
        return { adId, delta, ok };
      })
    );

    const failedEntries: Array<[string, number]> = [];
    for (let i = 0; i < entries.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled" && r.value.ok) {
        flushedTotal += r.value.delta;
      } else {
        failedEntries.push(entries[i]);
      }
    }

    if (processingKey) {
      if (failedEntries.length === entries.length && typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(LUA_RESTORE_FRAUD_BUFFER, 2, processingKey, FRAUD_INTERCEPTED_BUFFER_KEY)
          .catch(() => {});
      } else {
        await redisConnection.del(processingKey).catch(() => {});
        if (failedEntries.length > 0 && typeof (redisConnection as any).hincrby === "function") {
          await Promise.allSettled(
            failedEntries.map(([adId, delta]) =>
              redisConnection.hincrby(FRAUD_INTERCEPTED_BUFFER_KEY, adId, delta)
            )
          );
        }
      }
    }
  } finally {
    for (const [adId, delta] of entries) {
      removeInFlightFraud(adId, delta);
    }
  }

  return flushedTotal;
}

/**
 * Records a blocked bot / fraud attempt against `adId`.
 * Coalesces in Redis (`HINCRBY`) under burst traffic and flushes immediately on a short 2s lock,
 * falling back directly to `increment_ad_fraud_intercepted_atomic` when Redis is offline.
 */
export async function recordFraudIntercepted(adId: string, delta = 1): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const safeDelta = Math.max(1, Math.floor(Number(delta) || 1));
  if (!cleanAdId) return;

  if (isRedisReady() && typeof (redisConnection as any).hincrby === "function") {
    try {
      await redisConnection.hincrby(FRAUD_INTERCEPTED_BUFFER_KEY, cleanAdId, safeDelta);
      const shouldFlush = await redisConnection
        .set(FRAUD_INTERCEPTED_FLUSH_LOCK_KEY, "1", "EX", 2, "NX")
        .catch(() => null);
      if (shouldFlush === "OK" || shouldFlush === 1) {
        await flushPendingFraudIntercepted();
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
 * for `/api/admin/stats` KPI parity.
 */
export async function getGlobalPendingFraudInterceptedTotal(): Promise<number> {
  let total = 0;
  for (const v of l1InFlightFraud.values()) {
    if (v > 0) total += v;
  }

  if (!isRedisReady()) return total;

  try {
    if (typeof (redisConnection as any).hgetall === "function") {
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
