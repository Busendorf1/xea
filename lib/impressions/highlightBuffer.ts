import redisConnection from "../redis";
import supabaseAdmin from "../utils/dbAdmin";
import {
  isRedisAvailable,
  l1InFlightHighlightImpressions,
  REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
} from "./constants";

let l1HighlightFlushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleHighlightRedisFlush(): void {
  if (l1HighlightFlushTimer) return;
  l1HighlightFlushTimer = setTimeout(() => {
    l1HighlightFlushTimer = null;
    flushHighlightImpressionsBufferToDB().catch(() => 0);
  }, 8000);
  if (typeof (l1HighlightFlushTimer as any).unref === "function") {
    (l1HighlightFlushTimer as any).unref();
  }
}

/**
 * Record a campaign-level highlight impression asynchronously in Redis (with direct DB fallback).
 */
export async function bufferHighlightImpression(highlightId: string, count: number = 1): Promise<void> {
  const cleanId = String(highlightId || "").trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanId || safeCount <= 0) return;

  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      const bufferedVal = await redisConnection.hincrby(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, cleanId, safeCount);
      if (Number(bufferedVal) >= 50 && Number(bufferedVal) % 50 === 0) {
        await flushHighlightImpressionsBufferToDB().catch(() => 0);
      } else {
        scheduleHighlightRedisFlush();
      }
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis highlight impression buffer fallback to direct DB:", e);
  }

  l1InFlightHighlightImpressions.set(cleanId, (l1InFlightHighlightImpressions.get(cleanId) || 0) + safeCount);
  try {
    const { error: rpcErr } = await supabaseAdmin.rpc("increment_highlight_impressions_bulk", {
      p_highlight_id: cleanId,
      p_count: safeCount,
    });
    if (rpcErr) {
      for (const table of ["newsactive", "news"] as const) {
        const { data: row } = await supabaseAdmin
          .from(table)
          .select("id, impression_count")
          .eq("id", cleanId)
          .maybeSingle();
        if (row) {
          await supabaseAdmin
            .from(table)
            .update({ impression_count: Number((row as any).impression_count || 0) + safeCount })
            .eq("id", cleanId);
        }
      }
    }
  } catch {
    // Non-fatal fallback
  } finally {
    const rem = (l1InFlightHighlightImpressions.get(cleanId) || 0) - safeCount;
    if (rem <= 0) l1InFlightHighlightImpressions.delete(cleanId);
    else l1InFlightHighlightImpressions.set(cleanId, rem);
  }
}

/**
 * Reads un-flushed L1 + Redis highlight impression deltas for a list of highlight IDs.
 */
export async function getPendingHighlightImpressionDeltas(
  highlightIds: string[]
): Promise<Record<string, number>> {
  const cleanIds = Array.from(new Set((highlightIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanIds.length === 0) return {};

  const result: Record<string, number> = {};
  for (const id of cleanIds) {
    const inFlight = l1InFlightHighlightImpressions.get(id) || 0;
    if (inFlight > 0) result[id] = inFlight;
  }

  if (isRedisAvailable() && redisConnection && typeof (redisConnection as any).hmget === "function") {
    try {
      const vals = await redisConnection.hmget(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, ...cleanIds);
      if (Array.isArray(vals)) {
        for (let i = 0; i < cleanIds.length; i++) {
          const n = Math.floor(Number(vals[i]) || 0);
          if (n > 0) {
            result[cleanIds[i]] = (result[cleanIds[i]] || 0) + n;
          }
        }
      }
    } catch {}
  }

  return result;
}

export async function flushHighlightImpressionsBufferToDB(): Promise<number> {
  if (!isRedisAvailable() || !redisConnection || typeof (redisConnection as any).eval !== "function") {
    return 0;
  }
  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const processingKey = `${REDIS_KEY_HIGHLIGHT_IMPRESSIONS}:processing:${batchId}`;
  const luaRename = `
    local exists = redis.call('EXISTS', KEYS[1])
    if exists == 1 then
      redis.call('RENAME', KEYS[1], KEYS[2])
      return redis.call('HGETALL', KEYS[2])
    end
    return {}
  `;
  const luaRestore = `
    local inFlight = redis.call('HGETALL', KEYS[1])
    if #inFlight > 0 then
      for i = 1, #inFlight, 2 do
        redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
      end
      redis.call('DEL', KEYS[1])
    end
    return true
  `;

  try {
    const rawPairs = (await (redisConnection as any).eval(
      luaRename,
      2,
      REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
      processingKey
    )) as string[] | null;

    if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
      return 0;
    }

    const updates: Array<{ highlightId: string; delta: number }> = [];
    for (let i = 0; i < rawPairs.length; i += 2) {
      const highlightId = String(rawPairs[i] || "").trim();
      const delta = parseInt(rawPairs[i + 1], 10);
      if (highlightId && !isNaN(delta) && delta > 0) {
        updates.push({ highlightId, delta });
        l1InFlightHighlightImpressions.set(
          highlightId,
          (l1InFlightHighlightImpressions.get(highlightId) || 0) + delta
        );
      }
    }

    if (updates.length === 0) {
      await redisConnection.del(processingKey).catch(() => {});
      return 0;
    }

    let flushed = 0;
    try {
      await Promise.all(
        updates.map(async ({ highlightId, delta }) => {
          const { error: rpcErr } = await supabaseAdmin.rpc("increment_highlight_impressions_bulk", {
            p_highlight_id: highlightId,
            p_count: delta,
          });
          if (rpcErr) {
            for (const table of ["newsactive", "news"] as const) {
              const { data: row } = await supabaseAdmin
                .from(table)
                .select("id, impression_count")
                .eq("id", highlightId)
                .maybeSingle();
              if (row) {
                await supabaseAdmin
                  .from(table)
                  .update({ impression_count: Number((row as any).impression_count || 0) + delta })
                  .eq("id", highlightId);
              }
            }
          }
          flushed += delta;
        })
      );
      await redisConnection.del(processingKey).catch(() => {});
      return flushed;
    } catch {
      await (redisConnection as any)
        .eval(luaRestore, 2, processingKey, REDIS_KEY_HIGHLIGHT_IMPRESSIONS)
        .catch(() => {});
      return 0;
    } finally {
      for (const { highlightId, delta } of updates) {
        const rem = (l1InFlightHighlightImpressions.get(highlightId) || 0) - delta;
        if (rem <= 0) l1InFlightHighlightImpressions.delete(highlightId);
        else l1InFlightHighlightImpressions.set(highlightId, rem);
      }
    }
  } catch {
    return 0;
  }
}
