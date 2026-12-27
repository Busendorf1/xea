import redisConnection from "../redis";
import { getProcessingBatchKey, getProcessingIndexKey } from "../redis/clusterKeys";
import supabaseAdmin from "../utils/dbAdmin";
import {
  hdelCommittedChunk,
  LUA_RENAME_TO_PROCESSING,
  LUA_RESTORE_EXCEPT_FIELDS,
  LUA_RESTORE_PROCESSING_BUFFER,
  recoverOrphanedProcessingKeys,
} from "../ads/impressionFlushWorker";
import {
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  isRedisAvailable,
  l1InFlightHighlightImpressions,
  REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
  resolveBufferShardKey,
} from "./constants";

const HIGHLIGHT_FLUSH_CHUNK_SIZE = 25;

let l1HighlightFlushTimer: ReturnType<typeof setTimeout> | null = null;

function isPermanentHighlightDbError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code || "").toUpperCase();
  const msg = String((err as any)?.message || (err as any)?.details || err || "").toLowerCase();
  return (
    code === "22P02" || // invalid_text_representation (e.g. malformed UUID)
    code === "23503" || // foreign_key_violation
    code === "23502" || // not_null_violation
    code === "23514" || // check_violation
    msg.includes("invalid input syntax for type uuid") ||
    msg.includes("foreign key constraint")
  );
}

function isAmbiguousHighlightRpcError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code || "").toLowerCase();
  const msg = String((err as any)?.message || err || "").toLowerCase();
  return (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnaborted" ||
    code === "57014" ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("fetch failed") ||
    msg.includes("connection") ||
    msg.includes("network") ||
    msg.includes("aborted")
  );
}

type HighlightItemOutcome =
  | { status: "flushed"; highlightId: string; delta: number }
  | { status: "quarantined"; highlightId: string; delta: number; reason: string }
  | { status: "transient_error"; highlightId: string; delta: number; error: unknown };

async function applyHighlightImpressionDelta(
  highlightId: string,
  delta: number
): Promise<HighlightItemOutcome> {
  try {
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
      "increment_highlight_impressions_bulk",
      {
        p_highlight_id: highlightId,
        p_count: delta,
      }
    );

    if (!rpcErr) {
      if (rpcData && typeof rpcData === "object" && (rpcData as any).success === false) {
        return {
          status: "quarantined",
          highlightId,
          delta,
          reason: String((rpcData as any).error || "highlight_not_found"),
        };
      }
      return { status: "flushed", highlightId, delta };
    }

    if (isPermanentHighlightDbError(rpcErr)) {
      return {
        status: "quarantined",
        highlightId,
        delta,
        reason: String((rpcErr as any)?.message || (rpcErr as any)?.code || "permanent_db_error"),
      };
    }

    // Never fall back to read-modify-write on ambiguous timeout/network error (prevents double counting)
    if (isAmbiguousHighlightRpcError(rpcErr)) {
      return { status: "transient_error", highlightId, delta, error: rpcErr };
    }

    // Safe fallback only when RPC is unavailable/unsupported
    let updatedAny = false;
    for (const table of ["newsactive", "news"] as const) {
      const { data: row, error: selErr } = await supabaseAdmin
        .from(table)
        .select("id, impression_count")
        .eq("id", highlightId)
        .maybeSingle();
      if (selErr) {
        if (isPermanentHighlightDbError(selErr)) {
          return {
            status: "quarantined",
            highlightId,
            delta,
            reason: String((selErr as any)?.message || (selErr as any)?.code || "permanent_select_error"),
          };
        }
        return { status: "transient_error", highlightId, delta, error: selErr };
      }
      if (row) {
        const { error: updErr } = await supabaseAdmin
          .from(table)
          .update({ impression_count: Number((row as any).impression_count || 0) + delta })
          .eq("id", highlightId);
        if (updErr) {
          if (isPermanentHighlightDbError(updErr)) {
            return {
              status: "quarantined",
              highlightId,
              delta,
              reason: String((updErr as any)?.message || (updErr as any)?.code || "permanent_update_error"),
            };
          }
          return { status: "transient_error", highlightId, delta, error: updErr };
        }
        updatedAny = true;
      }
    }

    if (!updatedAny) {
      return { status: "quarantined", highlightId, delta, reason: "highlight_not_found" };
    }
    return { status: "flushed", highlightId, delta };
  } catch (err) {
    if (isPermanentHighlightDbError(err)) {
      return {
        status: "quarantined",
        highlightId,
        delta,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    return { status: "transient_error", highlightId, delta, error: err };
  }
}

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
export async function bufferHighlightImpression(
  highlightId: string,
  count: number = 1,
  options?: { throwOnError?: boolean }
): Promise<void> {
  const cleanId = String(highlightId || "").trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanId || safeCount <= 0) return;

  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      const targetKey = resolveBufferShardKey(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, cleanId);
      const bufferedVal = await redisConnection.hincrby(targetKey, cleanId, safeCount);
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
    const outcome = await applyHighlightImpressionDelta(cleanId, safeCount);
    if (outcome.status === "quarantined") {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "highlight_direct_impression_quarantined",
          highlightId: cleanId,
          delta: safeCount,
          reason: outcome.reason,
          timestamp: new Date().toISOString(),
        })
      );
      if (options?.throwOnError) {
        const err = new Error(outcome.reason || "highlight_not_found");
        (err as any).code = "HIGHLIGHT_UNAVAILABLE";
        throw err;
      }
    } else if (outcome.status === "transient_error") {
      console.error(
        JSON.stringify({
          level: "error",
          event: "highlight_direct_impression_failed",
          highlightId: cleanId,
          delta: safeCount,
          error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
          timestamp: new Date().toISOString(),
        })
      );
      if (options?.throwOnError) {
        throw outcome.error instanceof Error
          ? outcome.error
          : new Error(String(outcome.error || "highlight_impression_failed"));
      }
    }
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
      // Route each highlightId deterministically to its write shard + legacy key (2 keys max vs 17 broadcast)
      const keyToIds = new Map<string, string[]>();
      for (const id of cleanIds) {
        for (const sk of getBufferRoutedAndLegacyKeys(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, id)) {
          const list = keyToIds.get(sk);
          if (list) list.push(id);
          else keyToIds.set(sk, [id]);
        }
      }
      const ops = Array.from(keyToIds.entries());
      let rowsByOp: Array<Array<string | null> | null> = [];
      if (ops.length > 1 && typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const [sk, ids] of ops) pipe.hmget(sk, ...ids);
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByOp = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByOp = await Promise.all(
          ops.map(([sk, ids]) => redisConnection.hmget(sk, ...ids).catch(() => null))
        );
      }
      for (let opIdx = 0; opIdx < ops.length; opIdx++) {
        const ids = ops[opIdx][1];
        const vals = rowsByOp[opIdx];
        if (!Array.isArray(vals)) continue;
        for (let i = 0; i < ids.length; i++) {
          const n = Math.floor(Number(vals[i]) || 0);
          if (n > 0) {
            result[ids[i]] = (result[ids[i]] || 0) + n;
          }
        }
      }
    } catch {}
  }

  return result;
}

export async function flushHighlightImpressionsBufferToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<number> {
  if (!isRedisAvailable() || !redisConnection || typeof (redisConnection as any).eval !== "function") {
    return 0;
  }
  const checkAbort = () => Boolean(options?.shouldAbort && options.shouldAbort());
  if (checkAbort()) return 0;

  const shardKeys = getBufferReadKeys(REDIS_KEY_HIGHLIGHT_IMPRESSIONS);
  let totalFlushed = 0;
  for (const highlightKey of shardKeys) {
    if (checkAbort()) break;
    totalFlushed += await flushSingleHighlightBufferShard(highlightKey, checkAbort);
  }
  return totalFlushed;
}

async function flushSingleHighlightBufferShard(
  highlightKey: string,
  checkAbort: () => boolean
): Promise<number> {
  if (checkAbort()) return 0;

  // Recover any orphaned processing keys left behind by crashed/timed-out workers
  await recoverOrphanedProcessingKeys(highlightKey, LUA_RESTORE_PROCESSING_BUFFER);

  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const indexKey = getProcessingIndexKey(highlightKey);
  const processingKey = getProcessingBatchKey(highlightKey, batchId);

  try {
    const rawPairs = (await (redisConnection as any).eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      highlightKey,
      processingKey,
      indexKey
    )) as string[] | null;

    if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
      return 0;
    }

    const updates: Array<{ highlightId: string; rawField: string; delta: number }> = [];
    const invalidFieldsToDrop: string[] = [];
    for (let i = 0; i < rawPairs.length; i += 2) {
      const rawField = String(rawPairs[i] ?? "");
      const highlightId = rawField.trim();
      const delta = parseInt(rawPairs[i + 1], 10);
      if (highlightId && !isNaN(delta) && delta > 0) {
        updates.push({ highlightId, rawField, delta });
        l1InFlightHighlightImpressions.set(
          highlightId,
          (l1InFlightHighlightImpressions.get(highlightId) || 0) + delta
        );
      } else {
        invalidFieldsToDrop.push(rawField);
      }
    }

    if (invalidFieldsToDrop.length > 0) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "highlight_flush_invalid_fields_dropped",
          processingKey,
          count: invalidFieldsToDrop.length,
          sampleFields: invalidFieldsToDrop.slice(0, 20),
          timestamp: new Date().toISOString(),
        })
      );
      await hdelCommittedChunk(processingKey, invalidFieldsToDrop, "highlights:invalid");
    }

    if (updates.length === 0) {
      await redisConnection.del(processingKey).catch((delErr) => {
        console.error(
          JSON.stringify({
            level: "error",
            event: "highlight_flush_del_processing_failed",
            processingKey,
            error: delErr instanceof Error ? delErr.message : String(delErr),
            timestamp: new Date().toISOString(),
          })
        );
      });
      if (typeof (redisConnection as any).srem === "function") {
        await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
      }
      return 0;
    }

    let flushed = 0;
    let transientFailedCount = 0;
    let hasDeferredChunks = false;
    let hdelFailed = false;
    const unackedCommittedFields: string[] = [];
    const decrementedIndices = new Set<number>();

    const decrementL1At = (index: number) => {
      if (decrementedIndices.has(index)) return;
      decrementedIndices.add(index);
      const { highlightId, delta } = updates[index];
      const rem = (l1InFlightHighlightImpressions.get(highlightId) || 0) - delta;
      if (rem <= 0) l1InFlightHighlightImpressions.delete(highlightId);
      else l1InFlightHighlightImpressions.set(highlightId, rem);
    };

    try {
      for (let i = 0; i < updates.length; i += HIGHLIGHT_FLUSH_CHUNK_SIZE) {
        if (checkAbort()) {
          hasDeferredChunks = true;
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "highlight_flush_aborted_lock_lost",
              processingKey,
              deferredCount: updates.length - i,
              timestamp: new Date().toISOString(),
            })
          );
          break;
        }

        const chunk = updates.slice(i, i + HIGHLIGHT_FLUSH_CHUNK_SIZE);
        const outcomes = await Promise.allSettled(
          chunk.map(({ highlightId, delta }) => applyHighlightImpressionDelta(highlightId, delta))
        );

        const chunkAckFields: string[] = [];
        for (let idx = 0; idx < chunk.length; idx++) {
          const item = chunk[idx];
          const settled = outcomes[idx];
          if (settled.status === "rejected") {
            console.error(
              JSON.stringify({
                level: "error",
                event: "highlight_flush_item_transient_failure",
                highlightId: item.highlightId,
                delta: item.delta,
                error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
                timestamp: new Date().toISOString(),
              })
            );
            transientFailedCount++;
            continue;
          }

          const outcome = settled.value;
          if (outcome.status === "flushed") {
            flushed += outcome.delta;
            chunkAckFields.push(item.rawField);
          } else if (outcome.status === "quarantined") {
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "highlight_flush_item_quarantined",
                highlightId: outcome.highlightId,
                delta: outcome.delta,
                reason: outcome.reason,
                timestamp: new Date().toISOString(),
              })
            );
            chunkAckFields.push(item.rawField);
          } else {
            console.error(
              JSON.stringify({
                level: "error",
                event: "highlight_flush_item_transient_failure",
                highlightId: outcome.highlightId,
                delta: outcome.delta,
                error:
                  outcome.error instanceof Error
                    ? outcome.error.message
                    : String((outcome.error as any)?.message || outcome.error),
                timestamp: new Date().toISOString(),
              })
            );
            transientFailedCount++;
          }
        }

        // Acknowledge this chunk immediately after it settles (bounded HDEL + crash safety)
        let stopAfterChunk = false;
        if (chunkAckFields.length > 0) {
          const ack = await hdelCommittedChunk(processingKey, chunkAckFields, "highlights");
          if (!ack.ok) {
            hdelFailed = true;
            unackedCommittedFields.push(...ack.remainingFields);
            if (i + HIGHLIGHT_FLUSH_CHUNK_SIZE < updates.length) {
              hasDeferredChunks = true;
            }
            stopAfterChunk = true;
          }
        }

        for (let idx = 0; idx < chunk.length; idx++) {
          decrementL1At(i + idx);
        }

        if (stopAfterChunk) {
          break;
        }
      }

      const needsRestore = transientFailedCount > 0 || hasDeferredChunks;
      if (!needsRestore) {
        let deleted = false;
        await redisConnection
          .del(processingKey)
          .then(() => {
            deleted = true;
          })
          .catch((delErr) => {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "highlight_flush_del_processing_failed",
                processingKey,
                error: delErr instanceof Error ? delErr.message : String(delErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
        if (deleted && typeof (redisConnection as any).srem === "function") {
          await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
        }
      } else if (!hdelFailed) {
        // All committed/quarantined fields were HDEL'd; only transient/deferred items remain in processingKey
        let restored = false;
        await (redisConnection as any)
          .eval(
            LUA_RESTORE_PROCESSING_BUFFER,
            3,
            processingKey,
            highlightKey,
            indexKey
          )
          .then(() => {
            restored = true;
          })
          .catch((restoreErr: unknown) => {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "highlight_flush_restore_failed",
                processingKey,
                transientFailedCount,
                hasDeferredChunks,
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
        if (restored && typeof (redisConnection as any).srem === "function") {
          await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
        }
      } else {
        // Some committed/quarantined fields failed HDEL: restore ONLY transient/deferred items without double-counting
        let restored = false;
        await (redisConnection as any)
          .eval(
            LUA_RESTORE_EXCEPT_FIELDS,
            3,
            processingKey,
            highlightKey,
            indexKey,
            ...unackedCommittedFields
          )
          .then(() => {
            restored = true;
          })
          .catch((restoreErr: unknown) => {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "highlight_flush_selective_restore_failed",
                processingKey,
                transientFailedCount,
                hasDeferredChunks,
                unackedCommittedCount: unackedCommittedFields.length,
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
        if (restored && typeof (redisConnection as any).srem === "function") {
          await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
        }
      }

      return flushed;
    } catch (unexpectedErr) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "highlight_flush_batch_error",
          processingKey,
          flushedSoFar: flushed,
          error: unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr),
          timestamp: new Date().toISOString(),
        })
      );
      if (unackedCommittedFields.length > 0) {
        await (redisConnection as any)
          .eval(
            LUA_RESTORE_EXCEPT_FIELDS,
            3,
            processingKey,
            highlightKey,
            indexKey,
            ...unackedCommittedFields
          )
          .catch((restoreErr: unknown) => {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "highlight_flush_selective_restore_failed",
                processingKey,
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
      } else {
        await (redisConnection as any)
          .eval(
            LUA_RESTORE_PROCESSING_BUFFER,
            3,
            processingKey,
            highlightKey,
            indexKey
          )
          .catch((restoreErr: unknown) => {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "highlight_flush_restore_failed",
                processingKey,
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
      }
      if (typeof (redisConnection as any).srem === "function") {
        await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
      }
      return flushed;
    } finally {
      for (let i = 0; i < updates.length; i++) {
        decrementL1At(i);
      }
    }
  } catch (outerErr) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "highlight_flush_outer_error",
        processingKey,
        error: outerErr instanceof Error ? outerErr.message : String(outerErr),
        timestamp: new Date().toISOString(),
      })
    );
    return 0;
  }
}
