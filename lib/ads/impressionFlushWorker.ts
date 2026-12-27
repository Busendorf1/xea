import redisConnection, * as redisModule from "../redis";
import {
  getBufferReadKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
} from "../redis/clusterKeys";
import supabaseAdmin from "../utils/dbAdmin";

function isRedisFlushAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && redisConnection.status === "ready");
}

// Two-Phase Atomic Lua Scripts (Redis Cluster single-slot safe when baseKey carries `{hash_tag}`):
// 1. Move active buffer to a dedicated processing key atomically and register it in KEYS[3] SET index
export const LUA_RENAME_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    if KEYS[3] and KEYS[3] ~= '' then
      redis.call('SADD', KEYS[3], KEYS[2])
    end
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

// 2. Rollback script: re-merge remaining in-flight counts back to active buffer, DEL, and SREM from index
export const LUA_RESTORE_PROCESSING_BUFFER = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

// 3. Selective rollback script: Restore only fields NOT listed in ARGV (committed fields whose HDEL failed)
// so uncommitted items are preserved without double-counting already-committed items.
export const LUA_RESTORE_EXCEPT_FIELDS = `
  local skip = {}
  for i = 1, #ARGV do
    skip[ARGV[i]] = true
  end
  local inFlight = redis.call('HGETALL', KEYS[1])
  local restored = 0
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      local field = inFlight[i]
      if not skip[field] then
        redis.call('HINCRBY', KEYS[2], field, tonumber(inFlight[i+1]))
        restored = restored + 1
      end
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return restored
`;

const ORPHAN_PROCESSING_AGE_MS = 300_000; // 5m (> lock TTL + worst-case RPC latency)
const HDEL_MAX_ATTEMPTS = 3;

function isAmbiguousRpcError(err: unknown): boolean {
  const errMsg = String((err as any)?.message || err || "").toLowerCase();
  const code = String((err as any)?.code || "").toLowerCase();
  return (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnaborted" ||
    code === "57014" ||
    errMsg.includes("timeout") ||
    errMsg.includes("timed out") ||
    errMsg.includes("fetch failed") ||
    errMsg.includes("connection") ||
    errMsg.includes("network") ||
    errMsg.includes("aborted")
  );
}

class HdelAckError extends Error {
  readonly metric: string;
  readonly processingKey: string;
  readonly remainingFields: string[];

  constructor(metric: string, processingKey: string, remainingFields: string[]) {
    super(
      `Committed chunk HDEL failed for ${metric} (${processingKey}); refusing full rollback to avoid double-count`
    );
    this.name = "HdelAckError";
    this.metric = metric;
    this.processingKey = processingKey;
    this.remainingFields = remainingFields;
  }
}

class FlushAbortedError extends Error {
  readonly metric: string;

  constructor(metric: string) {
    super(`Flush aborted due to lock loss during ${metric}`);
    this.name = "FlushAbortedError";
    this.metric = metric;
  }
}

export interface HdelChunkResult {
  ok: boolean;
  partial: boolean;
  removed: number;
  remainingFields: string[];
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads active in-flight processing keys from the `:processing_index` SET (SSCAN, fallback SMEMBERS)
 * without touching the global Redis keyspace via `SCAN MATCH`.
 */
async function readIndexedProcessingKeys(indexKey: string): Promise<string[]> {
  const client = redisConnection as any;
  const members = new Set<string>();
  if (typeof client.sscan === "function") {
    let cursor = "0";
    let iterations = 0;
    do {
      iterations++;
      const sscanRes = (await client.sscan(indexKey, cursor, "COUNT", 100)) as
        | [string, string[]]
        | undefined;
      if (!Array.isArray(sscanRes) || sscanRes.length < 2) break;
      cursor = String(sscanRes[0] ?? "0");
      const batch = Array.isArray(sscanRes[1]) ? sscanRes[1] : [];
      for (const item of batch) {
        if (typeof item === "string" && item.length > 0) {
          members.add(item);
        }
      }
    } while (cursor !== "0" && iterations < 20);
    return Array.from(members);
  }
  if (typeof client.smembers === "function") {
    const raw = await client.smembers(indexKey);
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.length > 0) {
          members.add(item);
        }
      }
    }
  }
  return Array.from(members);
}

/**
 * Recovers orphaned `*:processing:*` keys older than 5 minutes using the active `:processing_index`
 * SET (zero global keyspace `SCAN MATCH` on the hot path) and prunes stale/missing entries.
 */
export async function recoverOrphanedProcessingKeys(
  baseKey: string,
  restoreScript: string = LUA_RESTORE_PROCESSING_BUFFER
): Promise<number> {
  if (
    !isRedisFlushAvailable() ||
    !redisConnection ||
    typeof (redisConnection as any).eval !== "function"
  ) {
    return 0;
  }

  const client = redisConnection as any;
  if (typeof client.sscan !== "function" && typeof client.smembers !== "function") {
    return 0;
  }

  let recovered = 0;
  const indexKey = getProcessingIndexKey(baseKey);
  const prefix = `${baseKey}:processing:`;
  const now = Date.now();
  const staleMembers: string[] = [];

  try {
    const keys = await readIndexedProcessingKeys(indexKey);
    for (const key of keys) {
      if (!key.startsWith(prefix)) {
        staleMembers.push(key);
        continue;
      }

      if (typeof client.exists === "function") {
        const exists = await client.exists(key).catch(() => 1);
        if (Number(exists) === 0) {
          staleMembers.push(key);
          continue;
        }
      }

      const batchSuffix = key.slice(prefix.length);
      const ts = Number(batchSuffix.split("_")[0]);
      if (Number.isFinite(ts) && ts > 0 && now - ts > ORPHAN_PROCESSING_AGE_MS) {
        try {
          await client.eval(restoreScript, 3, key, baseKey, indexKey);
          if (typeof client.srem === "function") {
            await client.srem(indexKey, key).catch(() => {});
          }
          recovered++;
        } catch (evalErr) {
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "orphan_processing_key_recover_failed",
              baseKey,
              processingKey: key,
              error: evalErr instanceof Error ? evalErr.message : String(evalErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      }
    }

    if (staleMembers.length > 0 && typeof client.srem === "function") {
      await client.srem(indexKey, ...staleMembers).catch(() => {});
    }
  } catch (indexErr) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "orphan_processing_key_index_read_failed",
        baseKey,
        indexKey,
        error: indexErr instanceof Error ? indexErr.message : String(indexErr),
        timestamp: new Date().toISOString(),
      })
    );
  }

  return recovered;
}

/**
 * Explicit one-time migration helper for draining pre-Rec-#31 unindexed `:processing:*` keys
 * during rollout. NEVER invoked on the steady-state hot path.
 */
export async function legacyScanOrphanedProcessingKeysOnce(
  baseKey: string,
  restoreScript: string = LUA_RESTORE_PROCESSING_BUFFER
): Promise<number> {
  if (
    !isRedisFlushAvailable() ||
    !redisConnection ||
    typeof (redisConnection as any).scan !== "function" ||
    typeof (redisConnection as any).eval !== "function"
  ) {
    return 0;
  }

  const client = redisConnection as any;
  const indexKey = getProcessingIndexKey(baseKey);
  const pattern = `${baseKey}:processing:*`;
  const prefix = `${baseKey}:processing:`;
  const now = Date.now();
  let recovered = 0;
  let cursor = "0";
  let iterations = 0;

  try {
    do {
      iterations++;
      const scanRes = (await client.scan(cursor, "MATCH", pattern, "COUNT", 100)) as
        | [string, string[]]
        | undefined;
      if (!Array.isArray(scanRes) || scanRes.length < 2) break;
      cursor = String(scanRes[0] ?? "0");
      const keys = Array.isArray(scanRes[1]) ? scanRes[1] : [];

      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        const ts = Number(key.slice(prefix.length).split("_")[0]);
        if (Number.isFinite(ts) && ts > 0 && now - ts > ORPHAN_PROCESSING_AGE_MS) {
          await client.eval(restoreScript, 3, key, baseKey, indexKey);
          recovered++;
        } else if (typeof client.sadd === "function") {
          await client.sadd(indexKey, key).catch(() => {});
        }
      }
    } while (cursor !== "0" && iterations < 20);
  } catch {}

  return recovered;
}

export async function hdelCommittedChunk(
  processingKey: string,
  fields: string[],
  metric: string = "unknown"
): Promise<HdelChunkResult> {
  if (fields.length === 0) {
    return { ok: true, partial: false, removed: 0, remainingFields: [] };
  }
  if (!redisConnection || typeof (redisConnection as any).hdel !== "function") {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_hdel_unavailable",
        metric,
        processingKey,
        fieldCount: fields.length,
        timestamp: new Date().toISOString(),
      })
    );
    return { ok: false, partial: false, removed: 0, remainingFields: [...fields] };
  }

  let pendingFields = [...fields];
  let totalRemoved = 0;
  let sawPartial = false;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= HDEL_MAX_ATTEMPTS; attempt++) {
    try {
      const removedRaw = await (redisConnection as any).hdel(processingKey, ...pendingFields);
      if (typeof removedRaw !== "number" || !Number.isFinite(removedRaw) || removedRaw < 0 || removedRaw > pendingFields.length) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "impression_flush_hdel_invalid_response",
            metric,
            processingKey,
            expectedCount: pendingFields.length,
            rawResult: String(removedRaw),
            attempt,
            timestamp: new Date().toISOString(),
          })
        );
        return { ok: false, partial: sawPartial, removed: totalRemoved, remainingFields: pendingFields };
      }

      totalRemoved += removedRaw;
      if (removedRaw === pendingFields.length) {
        return { ok: true, partial: sawPartial, removed: totalRemoved, remainingFields: [] };
      }

      // Partial removal reported by Redis: verify which fields (if any) are still present.
      sawPartial = true;
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "impression_flush_hdel_partial",
          metric,
          processingKey,
          expectedCount: pendingFields.length,
          removedCount: removedRaw,
          attempt,
          timestamp: new Date().toISOString(),
        })
      );

      if (typeof (redisConnection as any).hmget !== "function") {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "impression_flush_hdel_partial_unverified",
            metric,
            processingKey,
            expectedCount: pendingFields.length,
            removedCount: removedRaw,
            sampleFields: pendingFields.slice(0, 50),
            timestamp: new Date().toISOString(),
          })
        );
        return { ok: false, partial: true, removed: totalRemoved, remainingFields: pendingFields };
      }

      let hmgetVals: unknown;
      try {
        hmgetVals = await (redisConnection as any).hmget(processingKey, ...pendingFields);
      } catch (hmgetErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "impression_flush_hdel_partial_verify_failed",
            metric,
            processingKey,
            expectedCount: pendingFields.length,
            removedCount: removedRaw,
            error: hmgetErr instanceof Error ? hmgetErr.message : String(hmgetErr),
            timestamp: new Date().toISOString(),
          })
        );
        return { ok: false, partial: true, removed: totalRemoved, remainingFields: pendingFields };
      }

      if (!Array.isArray(hmgetVals)) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "impression_flush_hdel_partial_unverified",
            metric,
            processingKey,
            expectedCount: pendingFields.length,
            removedCount: removedRaw,
            timestamp: new Date().toISOString(),
          })
        );
        return { ok: false, partial: true, removed: totalRemoved, remainingFields: pendingFields };
      }

      const stillPresent: string[] = [];
      for (let i = 0; i < pendingFields.length; i++) {
        if (hmgetVals[i] !== null && hmgetVals[i] !== undefined) {
          stillPresent.push(pendingFields[i]);
        }
      }

      if (stillPresent.length === 0) {
        // External actor (e.g. orphan recovery) already removed the missing fields; nothing unacked remains.
        return { ok: true, partial: true, removed: totalRemoved, remainingFields: [] };
      }

      pendingFields = stillPresent;
      if (attempt < HDEL_MAX_ATTEMPTS) {
        await sleepMs(20 * attempt);
      }
    } catch (err) {
      lastError = err;
      if (attempt < HDEL_MAX_ATTEMPTS) {
        await sleepMs(20 * attempt);
      }
    }
  }

  console.error(
    JSON.stringify({
      level: "critical",
      event: sawPartial ? "impression_flush_hdel_partial_unresolved" : "impression_flush_hdel_failed",
      metric,
      processingKey,
      fieldCount: fields.length,
      removedCount: totalRemoved,
      remainingCount: pendingFields.length,
      sampleFields: pendingFields.slice(0, 50),
      error: lastError ? (lastError instanceof Error ? lastError.message : String(lastError)) : "fields_remained_after_hdel",
      timestamp: new Date().toISOString(),
    })
  );
  return { ok: false, partial: sawPartial, removed: totalRemoved, remainingFields: pendingFields };
}

async function safeDeleteProcessingKey(
  processingKey: string,
  metric: string,
  indexKey?: string
): Promise<boolean> {
  if (!redisConnection || typeof (redisConnection as any).del !== "function") {
    return false;
  }
  try {
    await redisConnection.del(processingKey);
    if (indexKey && typeof (redisConnection as any).srem === "function") {
      await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
    }
    return true;
  } catch (delErr) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_del_processing_failed",
        metric,
        processingKey,
        error: delErr instanceof Error ? delErr.message : String(delErr),
        timestamp: new Date().toISOString(),
      })
    );
    return false;
  }
}

async function safeRestoreProcessingBuffer(
  processingKey: string,
  baseKey: string,
  metric: string
): Promise<boolean> {
  if (!redisConnection || typeof (redisConnection as any).eval !== "function") {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_restore_unavailable",
        metric,
        processingKey,
        baseKey,
        timestamp: new Date().toISOString(),
      })
    );
    return false;
  }
  const indexKey = getProcessingIndexKey(baseKey);
  try {
    await redisConnection.eval(LUA_RESTORE_PROCESSING_BUFFER, 3, processingKey, baseKey, indexKey);
    if (typeof (redisConnection as any).srem === "function") {
      await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
    }
    return true;
  } catch (restoreErr) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_restore_failed",
        metric,
        processingKey,
        baseKey,
        error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
        timestamp: new Date().toISOString(),
      })
    );
    return false;
  }
}

async function handleHdelAckFailure(
  processingKey: string,
  baseKey: string,
  metric: string,
  committedUnackedFields: string[],
  hasUncommittedChunks: boolean
): Promise<void> {
  const indexKey = getProcessingIndexKey(baseKey);
  if (!hasUncommittedChunks) {
    // Every valid field in this processing key was already committed to DB.
    // Delete the processing key directly so orphan recovery cannot double-count it.
    await safeDeleteProcessingKey(processingKey, metric, indexKey);
    return;
  }

  // Later uncommitted chunks are still inside processingKey.
  // Restore ONLY uncommitted fields and delete processingKey so committed fields are never double-counted.
  if (!redisConnection || typeof (redisConnection as any).eval !== "function") {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_selective_restore_unavailable",
        metric,
        processingKey,
        baseKey,
        committedUnackedCount: committedUnackedFields.length,
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }

  try {
    await (redisConnection as any).eval(
      LUA_RESTORE_EXCEPT_FIELDS,
      3,
      processingKey,
      baseKey,
      indexKey,
      ...committedUnackedFields
    );
    if (typeof (redisConnection as any).srem === "function") {
      await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
    }
  } catch (restoreErr) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_selective_restore_failed",
        metric,
        processingKey,
        baseKey,
        committedUnackedCount: committedUnackedFields.length,
        error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
        timestamp: new Date().toISOString(),
      })
    );
  }
}

async function evictExhaustedAdCaches(adId: string): Promise<void> {
  try {
    const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
    evictAdFromL1FeedCaches(adId);
  } catch {}
  if (isRedisFlushAvailable() && redisConnection) {
    redisConnection
      .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1")
      .catch(() => {});
    import("@/lib/feed/categoryPoolKeys")
      .then(({ evictAdFromRedisCategoryPools }) => evictAdFromRedisCategoryPools(redisConnection, adId))
      .catch(() => {});
  }
}

async function archiveExhaustedFallbackAd(adId: string, delta: number): Promise<boolean> {
  const { data: current, error: selErr } = await supabaseAdmin
    .from("addsactive")
    .select("*")
    .eq("id", adId)
    .maybeSingle();

  if (selErr) {
    throw selErr;
  }
  if (!current) return false;

  const newCount = Number(current.impression_count || 0) + delta;
  const targetImps = Number(current.impressions || 0);
  const isPlatform = Boolean(
    current.is_admin_post ||
      !current.cost_per_impression ||
      Number(current.cost_per_impression) <= 0 ||
      targetImps <= 0
  );
  const isNowExhausted = !isPlatform && targetImps > 0 && newCount >= targetImps;
  const completedIso = isNowExhausted ? new Date().toISOString() : null;

  const { data: updatedRow, error: updErr } = await supabaseAdmin
    .from("addsactive")
    .update({
      impression_count: newCount,
      ...(completedIso ? { completed_at: completedIso } : {}),
    })
    .eq("id", adId)
    .eq("impression_count", current.impression_count)
    .select("*")
    .maybeSingle();

  if (updErr) {
    throw updErr;
  }
  if (!updatedRow) {
    throw new Error(`CAS conflict while updating impression_count for ad ${adId}`);
  }

  await supabaseAdmin
    .from("adds")
    .update({
      impression_count: newCount,
      ...(completedIso ? { completed_at: completedIso } : {}),
    })
    .eq("id", adId);

  if (isNowExhausted) {
    let archErr: unknown = null;
    try {
      const { error: rpcErr } = await supabaseAdmin.rpc("archive_completed_ad", {
        p_ad_id: adId,
      });
      if (rpcErr) {
        archErr = rpcErr;
      }
    } catch (err) {
      archErr = err;
    }

    if (archErr) {
      const archiveRow = updatedRow || {
        ...current,
        impression_count: newCount,
        completed_at: completedIso,
      };
      const { buildCompletedAdSnapshot } = await import("@/lib/ads/completedAdSnapshot");
      const completedAdSnapshot = buildCompletedAdSnapshot(archiveRow, {
        completedAt: completedIso ?? new Date().toISOString(),
        impressionCount: newCount,
      });
      const { error: archiveErr } = await supabaseAdmin
        .from("completed_ads")
        .upsert([completedAdSnapshot], { onConflict: "id" });
      if (archiveErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "impression_flush_archive_completed_ads_failed",
            adId,
            error: archiveErr.message || String(archiveErr),
            timestamp: new Date().toISOString(),
          })
        );
        throw archiveErr;
      }
      try {
        const { error: legacyErr } = await supabaseAdmin
          .from("addscompleted")
          .upsert([{ ...archiveRow, completed_at: completedIso ?? new Date().toISOString() }], {
            onConflict: "id",
          });
        if (legacyErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "impression_flush_archive_addscompleted_failed",
              adId,
              error: legacyErr.message || String(legacyErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (legacyThrow) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "impression_flush_archive_addscompleted_threw",
            adId,
            error: legacyThrow instanceof Error ? legacyThrow.message : String(legacyThrow),
            timestamp: new Date().toISOString(),
          })
        );
      }
      const { error: delActiveErr } = await supabaseAdmin.from("addsactive").delete().eq("id", adId);
      if (delActiveErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "impression_flush_archive_delete_active_failed",
            adId,
            error: delActiveErr.message || String(delActiveErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
    }
    await evictExhaustedAdCaches(adId);
  }

  return true;
}

function isBatchRpcSupportedResponse(res: { data?: unknown; error?: unknown } | null | undefined): boolean {
  if (!res || res.error) return false;
  if (Array.isArray(res.data)) return true;
  if (
    res.data &&
    typeof res.data === "object" &&
    ("updated_count" in res.data || "success" in res.data)
  ) {
    return true;
  }
  return false;
}

function isMissingMutualAddsColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  return code === "42703" || msg.includes("mutual_adds_count");
}

async function incrementMutualAddsInTable(
  table: "addsactive" | "adds" | "completed_ads",
  adId: string,
  delta: number
): Promise<void> {
  const { data: row, error: selErr } = await supabaseAdmin
    .from(table)
    .select("mutual_adds_count")
    .eq("id", adId)
    .maybeSingle();

  if (selErr) {
    if (isMissingMutualAddsColumnError(selErr)) return;
    throw selErr;
  }
  if (!row) return;

  const nextCount = Math.max(0, Number((row as any).mutual_adds_count || 0)) + delta;
  const { error: updErr } = await supabaseAdmin
    .from(table)
    .update({ mutual_adds_count: nextCount })
    .eq("id", adId);

  if (updErr && !isMissingMutualAddsColumnError(updErr)) {
    throw updErr;
  }
}

async function flushMutualAddsChunkFallback(
  chunk: Array<{ adId: string; delta: number }>,
  onSubChunkCommitted?: (adIds: string[]) => Promise<void>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async ({ adId, delta }) => {
        await incrementMutualAddsInTable("addsactive", adId, delta);
        await incrementMutualAddsInTable("adds", adId, delta);
        await incrementMutualAddsInTable("completed_ads", adId, delta);
        return adId;
      })
    );
    const succeededIds: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") succeededIds.push(s.value);
      else if (!firstErr) firstErr = s.reason;
    }
    if (onSubChunkCommitted && succeededIds.length > 0) {
      await onSubChunkCommitted(succeededIds);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
}

async function incrementMutualImpressionsInTable(
  table: "addsactive" | "adds" | "completed_ads",
  adId: string,
  delta: number
): Promise<boolean> {
  const { data: row, error: selErr } = await supabaseAdmin
    .from(table)
    .select("mutual_impression_count, mutual_targets")
    .eq("id", adId)
    .maybeSingle();

  if (selErr) {
    const code = String((selErr as any).code || "");
    const msg = String((selErr as any).message || "");
    if (code === "42703" || msg.includes("mutual_impression_count")) return false;
    throw selErr;
  }
  if (!row) return false;

  const cap = Array.isArray((row as any).mutual_targets) ? (row as any).mutual_targets.length : 0;
  const rawNext = Math.max(0, Number((row as any).mutual_impression_count || 0)) + delta;
  const nextCount = cap > 0 ? Math.min(cap, rawNext) : rawNext;
  const { error: updErr } = await supabaseAdmin
    .from(table)
    .update({ mutual_impression_count: nextCount })
    .eq("id", adId);

  if (updErr) {
    const code = String((updErr as any).code || "");
    const msg = String((updErr as any).message || "");
    if (code === "42703" || msg.includes("mutual_impression_count")) return false;
    throw updErr;
  }
  return true;
}

async function flushMutualImpressionsChunkFallback(
  chunk: Array<{ adId: string; delta: number }>,
  onSubChunkCommitted?: (adIds: string[]) => Promise<void>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async ({ adId, delta }) => {
        const bulkOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_bulk", {
          p_ad_id: adId,
          p_delta: delta,
        });
        if (!bulkOut?.error) return adId;
        if (isAmbiguousRpcError(bulkOut.error)) {
          throw bulkOut.error;
        }
        const activeUpdated = await incrementMutualImpressionsInTable("addsactive", adId, delta);
        if (activeUpdated) {
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        } else {
          await incrementMutualImpressionsInTable("completed_ads", adId, delta);
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        }
        return adId;
      })
    );
    const succeededIds: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") succeededIds.push(s.value);
      else if (!firstErr) firstErr = s.reason;
    }
    if (onSubChunkCommitted && succeededIds.length > 0) {
      await onSubChunkCommitted(succeededIds);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
}

async function flushUserAdImpressionsChunkFallback(
  chunk: Array<{ field: string; adId: string; userEmail: string; delta: number }>,
  onSubChunkCommitted?: (fields: string[]) => Promise<void>
): Promise<number> {
  const LEGACY_CHUNK_SIZE = 10;
  let flushedCount = 0;
  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);

  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async (item) => {
        if (item.delta === 1) {
          const singleOut = await supabaseAdmin.rpc("record_user_ad_impression_atomic", {
            p_ad_id: item.adId,
            p_user_email: item.userEmail,
          });
          if (!singleOut?.error) {
            return item;
          }
          if (isAmbiguousRpcError(singleOut.error)) {
            throw singleOut.error;
          }
        }
        const { data: existingImp, error: selErr } = await supabaseAdmin
          .from("ad_impressions")
          .select("id, view_count, today_view_count, last_viewed_at")
          .eq("ad_id", item.adId)
          .eq("user_email", item.userEmail)
          .maybeSingle();
        if (selErr) {
          throw selErr;
        }
        if (existingImp?.id) {
          const impLastDate = existingImp.last_viewed_at
            ? String(existingImp.last_viewed_at).slice(0, 10)
            : "";
          const nextTodayViews =
            impLastDate === todayUtc
              ? Number(existingImp.today_view_count || 0) + item.delta
              : item.delta;
          const { error: updErr } = await supabaseAdmin
            .from("ad_impressions")
            .update({
              view_count: Number(existingImp.view_count || 0) + item.delta,
              today_view_count: nextTodayViews,
              last_viewed_at: nowIso,
            })
            .eq("id", existingImp.id);
          if (updErr) {
            throw updErr;
          }
        } else {
          const { error: insErr } = await supabaseAdmin.from("ad_impressions").insert({
            ad_id: item.adId,
            user_email: item.userEmail,
            view_count: item.delta,
            today_view_count: item.delta,
            last_viewed_at: nowIso,
          });
          if (insErr) {
            throw insErr;
          }
        }
        return item;
      })
    );
    const succeededFields: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        succeededFields.push(s.value.field);
        flushedCount += s.value.delta;
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (onSubChunkCommitted && succeededFields.length > 0) {
      await onSubChunkCommitted(succeededFields);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
  return flushedCount;
}

async function syncUserClickProgressBatchSideEffects(results: unknown): Promise<void> {
  if (!Array.isArray(results) || results.length === 0) return;

  const cacheOps: Promise<unknown>[] = [];
  const milestoneTasks: Promise<unknown>[] = [];

  for (const raw of results) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, any>;
    if (row.success === false) continue;

    const emailLower = String(row.email || "").toLowerCase().trim();
    if (!emailLower) continue;

    const prevMonetized = Boolean(row.prev_monetized);
    const isNowMonetized = Boolean(row.is_now_monetized);
    const prevTier = row.prev_atw_tier ? String(row.prev_atw_tier) : undefined;
    const nextTier = row.atw_tier ? String(row.atw_tier) : undefined;
    const wasReset = Boolean(row.was_reset);
    const sqlMonNotified = Boolean(row.monetization_notified);
    const sqlAtwNotified = Boolean(row.atw_notified);

    const statusChanged =
      wasReset ||
      prevMonetized !== isNowMonetized ||
      Boolean(prevTier && nextTier && prevTier !== nextTier);

    if (statusChanged) {
      try {
        const cacheMod = await import("@/lib/utils/cache");
        if (typeof (cacheMod as any).evictL1ProfileCache === "function") {
          (cacheMod as any).evictL1ProfileCache(emailLower);
        }
      } catch {}
      if (isRedisFlushAvailable() && redisConnection && typeof (redisConnection as any).del === "function") {
        const keysToDel = [
          `monetize:status:v2:${emailLower}`,
          `monetize:status:${emailLower}`,
          `user:profile:${emailLower}`,
          `profile:${emailLower}`,
        ];
        // On a 30-day inactivity reset, drop live_clicks so next read re-seeds cleanly from DB.
        // On ordinary non-reset flushes, NEVER overwrite live_clicks (prevents clobbering concurrent INCRBYs).
        if (wasReset) {
          keysToDel.push(`user:live_clicks:v2:${emailLower}`);
        }
        cacheOps.push(redisConnection.del(...keysToDel).catch(() => {}));
      }
    }

    if (sqlMonNotified || sqlAtwNotified) {
      milestoneTasks.push(
        import("@/lib/notifications/milestoneNotifications")
          .then(({ checkAndNotifyClickAndAtwMilestones }) =>
            checkAndNotifyClickAndAtwMilestones({
              email: emailLower,
              prevClicks: Number(row.prev_clicks ?? 0),
              prevMonetized,
              prevAtwTier: prevTier,
              nextClicks: Number(row.new_click_count ?? 0),
              nextMonetized: isNowMonetized,
              nextAtwTier: nextTier,
              attentionWorthScore: Number(row.attention_worth_score ?? 0.1),
              isExempt: Boolean(row.is_exempt),
              hasCancelled: Boolean(row.has_cancelled),
              sqlMonetizationNotified: sqlMonNotified,
              sqlAtwNotified,
            })
          )
          .catch(() => {})
      );
    }
  }

  if (cacheOps.length > 0 || milestoneTasks.length > 0) {
    await Promise.allSettled([...cacheOps, ...milestoneTasks]);
  }
}

async function flushUserClickProgressChunkFallback(
  chunk: Array<{ email: string; delta: number }>,
  onSubChunkCommitted?: (emails: string[]) => Promise<void>
): Promise<number> {
  const LEGACY_CHUNK_SIZE = 10;
  let flushedCount = 0;

  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    const settled = await Promise.allSettled(
      subChunk.map(async (item) => {
        const rpcOut = await supabaseAdmin.rpc("increment_user_click_progress", {
          p_email: item.email,
          p_count: item.delta,
        });
        if (rpcOut?.error) {
          throw rpcOut.error;
        }
        const rawData = rpcOut?.data;
        const firstItem = Array.isArray(rawData) ? rawData[0] : rawData;
        if (firstItem && typeof firstItem === "object") {
          await syncUserClickProgressBatchSideEffects([
            { ...(firstItem as Record<string, any>), email: item.email },
          ]).catch(() => {});
        }
        return item;
      })
    );
    const succeededEmails: string[] = [];
    let firstErr: unknown = null;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        succeededEmails.push(s.value.email);
        flushedCount += s.value.delta;
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (onSubChunkCommitted && succeededEmails.length > 0) {
      await onSubChunkCommitted(succeededEmails);
    }
    if (firstErr) {
      throw firstErr;
    }
  }
  return flushedCount;
}

/**
 * Bulk Flush Worker: Flushes accumulated Redis impression, click, poll vote, mutual add,
 * per-user `ad_impressions`, and per-user click progress buffers to PostgreSQL safely.
 * Guarantees Zero Data Loss via orphan recovery, per-chunk HDEL, and rollback.
 */
export async function runTwoPhaseImpressionAndClickFlush(params: {
  drainL1: () => Promise<void>;
  redisKeyImpressions: string;
  redisKeyMutualImpressions?: string;
  clickBufferRedisKeys: Record<string, string>;
  redisKeyPollVotes?: string;
  redisKeyMutualAdds?: string;
  redisKeyUserAdImpressions?: string;
  redisKeyUserClickProgress?: string;
  shouldAbort?: () => boolean;
}): Promise<{
  flushedImpressions: number;
  flushedClicks: number;
  flushedUserAdImpressions: number;
  flushedUserClickProgress: number;
  aborted?: boolean;
}> {
  await params.drainL1().catch(() => {});

  if (!isRedisFlushAvailable() || !redisConnection) {
    return {
      flushedImpressions: 0,
      flushedClicks: 0,
      flushedUserAdImpressions: 0,
      flushedUserClickProgress: 0,
    };
  }

  const checkAbort = () => Boolean(params.shouldAbort && params.shouldAbort());
  let flushedImpressions = 0;
  let flushedClicks = 0;
  let flushedUserAdImpressions = 0;
  let flushedUserClickProgress = 0;
  let aborted = false;
  const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const BATCH_CHUNK_SIZE = 100;

  try {
    if (checkAbort()) {
      return {
        flushedImpressions,
        flushedClicks,
        flushedUserAdImpressions,
        flushedUserClickProgress,
        aborted: true,
      };
    }

    // 0. Flush Per-User `ad_impressions` Buffer (`buffer:{user_ad_impressions}` — legacy + all shards)
    // Runs BEFORE impression counter flush (Step 4 / P0-5) so `ad_impressions` seen proof and
    // `ad_cohort_counters` (JOIN addsactive) commit BEFORE `archive_completed_ad` removes the row.
    for (const userAdImpKey of getBufferReadKeys(params.redisKeyUserAdImpressions || "buffer:{user_ad_impressions}")) {
    if (checkAbort()) {
      return {
        flushedImpressions,
        flushedClicks,
        flushedUserAdImpressions,
        flushedUserClickProgress,
        aborted: true,
      };
    }
    const userAdImpIndexKey = getProcessingIndexKey(userAdImpKey);
    await recoverOrphanedProcessingKeys(userAdImpKey);
    const processingUserAdImpKey = getProcessingBatchKey(userAdImpKey, batchId);
    const rawUserAdImpPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      userAdImpKey,
      processingUserAdImpKey,
      userAdImpIndexKey
    )) as string[];

    if (rawUserAdImpPairs && rawUserAdImpPairs.length > 0) {
      const userAdImpUpdates: Array<{
        field: string;
        adId: string;
        userEmail: string;
        delta: number;
      }> = [];
      const invalidUserAdImpFields: string[] = [];
      for (let i = 0; i < rawUserAdImpPairs.length; i += 2) {
        const field = String(rawUserAdImpPairs[i] || "");
        const delta = parseInt(rawUserAdImpPairs[i + 1], 10);
        const sepIdx = field.indexOf("|");
        if (sepIdx > 0 && delta > 0) {
          const adId = field.slice(0, sepIdx).trim();
          const userEmail = field.slice(sepIdx + 1).toLowerCase().trim();
          if (adId && userEmail) {
            userAdImpUpdates.push({ field, adId, userEmail, delta });
          } else {
            invalidUserAdImpFields.push(field);
          }
        } else {
          invalidUserAdImpFields.push(field);
        }
      }
      if (invalidUserAdImpFields.length > 0) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "user_ad_impressions_invalid_fields_dropped",
            count: invalidUserAdImpFields.length,
            sampleFields: invalidUserAdImpFields.slice(0, 20),
            timestamp: new Date().toISOString(),
          })
        );
        await hdelCommittedChunk(
          processingUserAdImpKey,
          invalidUserAdImpFields,
          "user_ad_impressions:invalid"
        );
      }
      userAdImpUpdates.sort(
        (a, b) => a.adId.localeCompare(b.adId) || a.userEmail.localeCompare(b.userEmail)
      );

      let hasUncommittedChunks = false;
      try {
        for (let i = 0; i < userAdImpUpdates.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            throw new FlushAbortedError("user_ad_impressions");
          }
          const chunk = userAdImpUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const chunkFields = chunk.map((u) => u.field);
          hasUncommittedChunks = i + BATCH_CHUNK_SIZE < userAdImpUpdates.length;

          const batchUserImpOut = await supabaseAdmin.rpc("record_user_ad_impressions_batch", {
            p_ad_ids: chunk.map((u) => u.adId),
            p_user_emails: chunk.map((u) => u.userEmail),
            p_deltas: chunk.map((u) => u.delta),
          });
          let userImpChunkAlreadyAcked = false;
          if (isBatchRpcSupportedResponse(batchUserImpOut)) {
            for (const u of chunk) {
              flushedUserAdImpressions += u.delta;
            }
          } else {
            if (batchUserImpOut?.error && isAmbiguousRpcError(batchUserImpOut.error)) {
              throw batchUserImpOut.error;
            }
            const fallbackFlushed = await flushUserAdImpressionsChunkFallback(
              chunk,
              async (succeededFields) => {
                hasUncommittedChunks =
                  i + BATCH_CHUNK_SIZE < userAdImpUpdates.length ||
                  succeededFields.length < chunk.length;
                const subAck = await hdelCommittedChunk(
                  processingUserAdImpKey,
                  succeededFields,
                  "user_ad_impressions"
                );
                if (!subAck.ok) {
                  throw new HdelAckError(
                    "user_ad_impressions",
                    processingUserAdImpKey,
                    subAck.remainingFields
                  );
                }
              }
            );
            flushedUserAdImpressions += fallbackFlushed;
            userImpChunkAlreadyAcked = true;
          }
          if (!userImpChunkAlreadyAcked) {
            const userImpAck = await hdelCommittedChunk(
              processingUserAdImpKey,
              chunkFields,
              "user_ad_impressions"
            );
            if (!userImpAck.ok) {
              throw new HdelAckError(
                "user_ad_impressions",
                processingUserAdImpKey,
                userImpAck.remainingFields
              );
            }
          }
        }
        await safeDeleteProcessingKey(
          processingUserAdImpKey,
          "user_ad_impressions",
          userAdImpIndexKey
        );
      } catch (dbErr) {
        if (dbErr instanceof HdelAckError) {
          await handleHdelAckFailure(
            processingUserAdImpKey,
            userAdImpKey,
            "user_ad_impressions",
            dbErr.remainingFields,
            hasUncommittedChunks
          );
        } else if (dbErr instanceof FlushAbortedError) {
          aborted = true;
          console.warn(
            "⚠️ User ad impressions flush aborted due to lock loss; restoring uncommitted items."
          );
          await safeRestoreProcessingBuffer(
            processingUserAdImpKey,
            userAdImpKey,
            "user_ad_impressions"
          );
          return {
            flushedImpressions,
            flushedClicks,
            flushedUserAdImpressions,
            flushedUserClickProgress,
            aborted: true,
          };
        } else {
          console.error(
            "❌ DB error during user ad impressions flush, rolling back remaining items:",
            dbErr
          );
          await safeRestoreProcessingBuffer(
            processingUserAdImpKey,
            userAdImpKey,
            "user_ad_impressions"
          );
        }
      }
    }
    }

    // 1. Flush Impression Buffers (legacy + all shards) with Orphan Recovery + Set-Based Batch RPC + Per-Chunk HDEL
    for (const impKey of getBufferReadKeys(params.redisKeyImpressions)) {
      if (checkAbort()) {
        return {
          flushedImpressions,
          flushedClicks,
          flushedUserAdImpressions,
          flushedUserClickProgress,
          aborted: true,
        };
      }
      const impIndexKey = getProcessingIndexKey(impKey);
      await recoverOrphanedProcessingKeys(impKey);
      const processingImpKey = getProcessingBatchKey(impKey, batchId);
      const rawImpressionPairs = (await redisConnection.eval(
        LUA_RENAME_TO_PROCESSING,
        3,
        impKey,
        processingImpKey,
        impIndexKey
      )) as string[];

      if (rawImpressionPairs && rawImpressionPairs.length > 0) {
        const impressionUpdates: Array<{ adId: string; delta: number }> = [];
        for (let i = 0; i < rawImpressionPairs.length; i += 2) {
          const adId = rawImpressionPairs[i];
          const delta = parseInt(rawImpressionPairs[i + 1], 10);
          if (adId && delta > 0) impressionUpdates.push({ adId, delta });
        }
        impressionUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

        let hasUncommittedChunks = false;
        try {
          for (let i = 0; i < impressionUpdates.length; i += BATCH_CHUNK_SIZE) {
            if (checkAbort()) {
              throw new FlushAbortedError("impressions");
            }
            const chunk = impressionUpdates.slice(i, i + BATCH_CHUNK_SIZE);
            const chunkFields = chunk.map((u) => u.adId);
            hasUncommittedChunks = i + BATCH_CHUNK_SIZE < impressionUpdates.length;

            const batchOut = await supabaseAdmin.rpc("increment_ad_impressions_batch", {
              p_ad_ids: chunkFields,
              p_deltas: chunk.map((u) => u.delta),
            });

            let chunkAlreadyAcked = false;
            if (isBatchRpcSupportedResponse(batchOut)) {
              const rows = Array.isArray(batchOut.data) ? batchOut.data : [];
              for (const row of rows) {
                if (row && typeof row === "object" && (row as any).is_exhausted && (row as any).ad_id) {
                  await evictExhaustedAdCaches(String((row as any).ad_id));
                }
              }
              for (const u of chunk) {
                flushedImpressions += u.delta;
              }
            } else {
              // Do NOT fall back to RMW on ambiguous timeout/network error (prevents double counting!)
              if (batchOut?.error && isAmbiguousRpcError(batchOut.error)) {
                throw batchOut.error;
              }
              // Safe per-item fallback when batch RPC is missing/unsupported or returned an unexpected non-error shape
              const LEGACY_CHUNK_SIZE = 10;
              for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
                const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
                const settled = await Promise.allSettled(
                  subChunk.map(async ({ adId, delta }) => {
                    let rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
                      p_ad_id: adId,
                      p_count: delta,
                    });
                    if (rpcOut?.error) {
                      const retryOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
                        p_ad_id: adId,
                        p_delta: delta,
                      });
                      if (!retryOut?.error) {
                        rpcOut = retryOut;
                      } else {
                        if (isAmbiguousRpcError(retryOut.error)) {
                          throw retryOut.error;
                        }
                        if (await archiveExhaustedFallbackAd(adId, delta)) {
                          flushedImpressions += delta;
                        }
                        return adId;
                      }
                    }
                    const rawRpcRes = rpcOut?.data;
                    const rpcRes = Array.isArray(rawRpcRes) ? rawRpcRes[0] : rawRpcRes;
                    flushedImpressions += delta;
                    if (
                      rpcRes &&
                      typeof rpcRes === "object" &&
                      ((rpcRes as any).completed || (rpcRes as any).is_exhausted)
                    ) {
                      await evictExhaustedAdCaches(adId);
                    }
                    return adId;
                  })
                );
                const succeededIds: string[] = [];
                let firstErr: unknown = null;
                for (const s of settled) {
                  if (s.status === "fulfilled") succeededIds.push(s.value);
                  else if (!firstErr) firstErr = s.reason;
                }
                if (succeededIds.length > 0) {
                  hasUncommittedChunks =
                    i + BATCH_CHUNK_SIZE < impressionUpdates.length ||
                    j + LEGACY_CHUNK_SIZE < chunk.length ||
                    succeededIds.length < subChunk.length;
                  const subAck = await hdelCommittedChunk(processingImpKey, succeededIds, "impressions");
                  if (!subAck.ok) {
                    throw new HdelAckError("impressions", processingImpKey, subAck.remainingFields);
                  }
                }
                if (firstErr) {
                  throw firstErr;
                }
              }
              chunkAlreadyAcked = true;
            }

            if (!chunkAlreadyAcked) {
              const impAck = await hdelCommittedChunk(processingImpKey, chunkFields, "impressions");
              if (!impAck.ok) {
                throw new HdelAckError("impressions", processingImpKey, impAck.remainingFields);
              }
            }
          }

          await safeDeleteProcessingKey(processingImpKey, "impressions", impIndexKey);
        } catch (dbErr) {
          if (dbErr instanceof HdelAckError) {
            await handleHdelAckFailure(
              processingImpKey,
              impKey,
              "impressions",
              dbErr.remainingFields,
              hasUncommittedChunks
            );
          } else if (dbErr instanceof FlushAbortedError) {
            aborted = true;
            console.warn("⚠️ Impression flush aborted due to lock loss; restoring uncommitted items.");
            await safeRestoreProcessingBuffer(processingImpKey, impKey, "impressions");
            return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
          } else {
            console.error("❌ DB error during impression flush, rolling back remaining items:", dbErr);
            await safeRestoreProcessingBuffer(processingImpKey, impKey, "impressions");
          }
        }
      }
    }

    // 2. Flush Click Buffers across all canonical CTA hashes (legacy + all shards)
    for (const [clickType, baseClickKey] of Object.entries(params.clickBufferRedisKeys)) {
      for (const key of getBufferReadKeys(baseClickKey)) {
      if (checkAbort()) {
        return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
      }
      const clickIndexKey = getProcessingIndexKey(key);
      await recoverOrphanedProcessingKeys(key);
      const processingClickKey = getProcessingBatchKey(key, batchId);
      const rawClickPairs = (await redisConnection.eval(
        LUA_RENAME_TO_PROCESSING,
        3,
        key,
        processingClickKey,
        clickIndexKey
      )) as string[];

      if (rawClickPairs && rawClickPairs.length > 0) {
        const clickUpdates: Array<{ adId: string; count: number }> = [];
        for (let i = 0; i < rawClickPairs.length; i += 2) {
          const adId = rawClickPairs[i];
          const count = parseInt(rawClickPairs[i + 1], 10);
          if (adId && count > 0) clickUpdates.push({ adId, count });
        }
        clickUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

        let hasUncommittedChunks = false;
        const clickMetric = `clicks:${clickType}`;
        try {
          for (let i = 0; i < clickUpdates.length; i += BATCH_CHUNK_SIZE) {
            if (checkAbort()) {
              throw new FlushAbortedError(clickMetric);
            }
            const chunk = clickUpdates.slice(i, i + BATCH_CHUNK_SIZE);
            const chunkFields = chunk.map((c) => c.adId);
            hasUncommittedChunks = i + BATCH_CHUNK_SIZE < clickUpdates.length;

            const batchClickOut = await supabaseAdmin.rpc("increment_ad_clicks_batch", {
              p_ad_ids: chunkFields,
              p_click_types: chunk.map(() => clickType),
              p_deltas: chunk.map((c) => c.count),
            });

            let clickChunkAlreadyAcked = false;
            if (isBatchRpcSupportedResponse(batchClickOut)) {
              for (const c of chunk) {
                flushedClicks += c.count;
              }
            } else {
              if (batchClickOut?.error && isAmbiguousRpcError(batchClickOut.error)) {
                throw batchClickOut.error;
              }
              const LEGACY_CHUNK_SIZE = 10;
              for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
                const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
                const settled = await Promise.allSettled(
                  subChunk.map(async ({ adId, count }) => {
                    const { error: clickRpcErr } = await supabaseAdmin.rpc("increment_ad_clicks_bulk", {
                      p_ad_id: adId,
                      p_click_type: clickType,
                      p_count: count,
                    });
                    if (clickRpcErr) {
                      throw clickRpcErr;
                    }
                    flushedClicks += count;
                    return adId;
                  })
                );
                const succeededIds: string[] = [];
                let firstErr: unknown = null;
                for (const s of settled) {
                  if (s.status === "fulfilled") succeededIds.push(s.value);
                  else if (!firstErr) firstErr = s.reason;
                }
                if (succeededIds.length > 0) {
                  hasUncommittedChunks =
                    i + BATCH_CHUNK_SIZE < clickUpdates.length ||
                    j + LEGACY_CHUNK_SIZE < chunk.length ||
                    succeededIds.length < subChunk.length;
                  const subAck = await hdelCommittedChunk(processingClickKey, succeededIds, clickMetric);
                  if (!subAck.ok) {
                    throw new HdelAckError(clickMetric, processingClickKey, subAck.remainingFields);
                  }
                }
                if (firstErr) {
                  throw firstErr;
                }
              }
              clickChunkAlreadyAcked = true;
            }

            if (!clickChunkAlreadyAcked) {
              const clickAck = await hdelCommittedChunk(processingClickKey, chunkFields, clickMetric);
              if (!clickAck.ok) {
                throw new HdelAckError(clickMetric, processingClickKey, clickAck.remainingFields);
              }
            }
          }

          await safeDeleteProcessingKey(processingClickKey, clickMetric, clickIndexKey);
        } catch (dbErr) {
          if (dbErr instanceof HdelAckError) {
            await handleHdelAckFailure(
              processingClickKey,
              key,
              clickMetric,
              dbErr.remainingFields,
              hasUncommittedChunks
            );
          } else if (dbErr instanceof FlushAbortedError) {
            aborted = true;
            console.warn(`⚠️ ${clickMetric} flush aborted due to lock loss; restoring uncommitted items.`);
            await safeRestoreProcessingBuffer(processingClickKey, key, clickMetric);
            return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
          } else {
            console.error(`❌ DB error during ${clickType} click flush, rolling back remaining items:`, dbErr);
            await safeRestoreProcessingBuffer(processingClickKey, key, clickMetric);
          }
        }
      }
      }
    }

    // 3. Flush Poll Vote Buffers (`buffer:{ad_poll_votes}` — legacy + all shards)
    for (const pollVoteKey of getBufferReadKeys(params.redisKeyPollVotes || "buffer:{ad_poll_votes}")) {
    if (checkAbort()) {
      return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
    }
    const pollIndexKey = getProcessingIndexKey(pollVoteKey);
    await recoverOrphanedProcessingKeys(pollVoteKey);
    const processingPollKey = getProcessingBatchKey(pollVoteKey, batchId);
    const rawPollPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      pollVoteKey,
      processingPollKey,
      pollIndexKey
    )) as string[];

    if (rawPollPairs && rawPollPairs.length > 0) {
      const pollUpdates: Array<{ field: string; adId: string; optionIndex: number; delta: number }> = [];
      const invalidPollFields: string[] = [];
      for (let i = 0; i < rawPollPairs.length; i += 2) {
        const field = String(rawPollPairs[i] || "");
        const delta = parseInt(rawPollPairs[i + 1], 10);
        const sepIdx = field.lastIndexOf(":");
        if (sepIdx > 0 && delta > 0) {
          const adId = field.slice(0, sepIdx);
          const optionIndex = parseInt(field.slice(sepIdx + 1), 10);
          if (adId && Number.isInteger(optionIndex) && optionIndex >= 0 && optionIndex < 5) {
            pollUpdates.push({ field, adId, optionIndex, delta });
          } else {
            invalidPollFields.push(field);
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "poll_vote_buffer_invalid_field_dropped",
                field,
                delta,
                timestamp: new Date().toISOString(),
              })
            );
          }
        } else {
          invalidPollFields.push(field);
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "poll_vote_buffer_invalid_field_dropped",
              field,
              delta,
              timestamp: new Date().toISOString(),
            })
          );
        }
      }
      if (invalidPollFields.length > 0) {
        await hdelCommittedChunk(processingPollKey, invalidPollFields, "poll_votes:invalid");
      }
      pollUpdates.sort((a, b) => a.adId.localeCompare(b.adId) || a.optionIndex - b.optionIndex);

      let hasUncommittedChunks = false;
      try {
        for (let i = 0; i < pollUpdates.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            throw new FlushAbortedError("poll_votes");
          }
          const chunk = pollUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const chunkFields = chunk.map((p) => p.field);
          hasUncommittedChunks = i + BATCH_CHUNK_SIZE < pollUpdates.length;

          const { error: pollRpcErr } = await supabaseAdmin.rpc("increment_ad_poll_votes_batch", {
            p_ad_ids: chunk.map((p) => p.adId),
            p_option_indices: chunk.map((p) => p.optionIndex),
            p_deltas: chunk.map((p) => p.delta),
          });
          if (pollRpcErr) {
            throw pollRpcErr;
          }
          const pollAck = await hdelCommittedChunk(processingPollKey, chunkFields, "poll_votes");
          if (!pollAck.ok) {
            throw new HdelAckError("poll_votes", processingPollKey, pollAck.remainingFields);
          }
        }
        await safeDeleteProcessingKey(processingPollKey, "poll_votes", pollIndexKey);
      } catch (dbErr) {
        if (dbErr instanceof HdelAckError) {
          await handleHdelAckFailure(
            processingPollKey,
            pollVoteKey,
            "poll_votes",
            dbErr.remainingFields,
            hasUncommittedChunks
          );
        } else if (dbErr instanceof FlushAbortedError) {
          aborted = true;
          console.warn("⚠️ Poll vote flush aborted due to lock loss; restoring uncommitted items.");
          await safeRestoreProcessingBuffer(processingPollKey, pollVoteKey, "poll_votes");
          return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
        } else {
          console.error("❌ DB error during poll vote flush, rolling back remaining items:", dbErr);
          await safeRestoreProcessingBuffer(processingPollKey, pollVoteKey, "poll_votes");
        }
      }
    }
    }

    // 4. Flush Mutual Adds Buffers (`buffer:{ad_mutual_adds}` — legacy + all shards)
    for (const mutualAddsKey of getBufferReadKeys(params.redisKeyMutualAdds || "buffer:{ad_mutual_adds}")) {
    if (checkAbort()) {
      return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
    }
    const mutualIndexKey = getProcessingIndexKey(mutualAddsKey);
    await recoverOrphanedProcessingKeys(mutualAddsKey);
    const processingMutualKey = getProcessingBatchKey(mutualAddsKey, batchId);
    const rawMutualPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      mutualAddsKey,
      processingMutualKey,
      mutualIndexKey
    )) as string[];

    if (rawMutualPairs && rawMutualPairs.length > 0) {
      const mutualUpdates: Array<{ adId: string; delta: number }> = [];
      for (let i = 0; i < rawMutualPairs.length; i += 2) {
        const adId = String(rawMutualPairs[i] || "").trim();
        const delta = parseInt(rawMutualPairs[i + 1], 10);
        if (adId && delta > 0) {
          mutualUpdates.push({ adId, delta });
        }
      }
      mutualUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

      let hasUncommittedChunks = false;
      try {
        for (let i = 0; i < mutualUpdates.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            throw new FlushAbortedError("mutual_adds");
          }
          const chunk = mutualUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const chunkFields = chunk.map((m) => m.adId);
          hasUncommittedChunks = i + BATCH_CHUNK_SIZE < mutualUpdates.length;

          const { error: mutualRpcErr } = await supabaseAdmin.rpc("increment_ad_mutual_adds_batch", {
            p_ad_ids: chunkFields,
            p_deltas: chunk.map((m) => m.delta),
          });
          let mutualChunkAlreadyAcked = false;
          if (mutualRpcErr) {
            if (isMissingMutualAddsColumnError(mutualRpcErr)) {
              console.warn(
                "⚠️ increment_ad_mutual_adds_batch hit missing mutual_adds_count column (42703); falling back to direct table updates."
              );
              await flushMutualAddsChunkFallback(chunk, async (succeededIds) => {
                hasUncommittedChunks =
                  i + BATCH_CHUNK_SIZE < mutualUpdates.length ||
                  succeededIds.length < chunk.length;
                const subAck = await hdelCommittedChunk(processingMutualKey, succeededIds, "mutual_adds");
                if (!subAck.ok) {
                  throw new HdelAckError("mutual_adds", processingMutualKey, subAck.remainingFields);
                }
              });
              mutualChunkAlreadyAcked = true;
            } else {
              throw mutualRpcErr;
            }
          }
          if (!mutualChunkAlreadyAcked) {
            const mutualAck = await hdelCommittedChunk(processingMutualKey, chunkFields, "mutual_adds");
            if (!mutualAck.ok) {
              throw new HdelAckError("mutual_adds", processingMutualKey, mutualAck.remainingFields);
            }
          }
        }
        await safeDeleteProcessingKey(processingMutualKey, "mutual_adds", mutualIndexKey);
      } catch (dbErr) {
        if (dbErr instanceof HdelAckError) {
          await handleHdelAckFailure(
            processingMutualKey,
            mutualAddsKey,
            "mutual_adds",
            dbErr.remainingFields,
            hasUncommittedChunks
          );
        } else if (dbErr instanceof FlushAbortedError) {
          aborted = true;
          console.warn("⚠️ Mutual adds flush aborted due to lock loss; restoring uncommitted items.");
          await safeRestoreProcessingBuffer(processingMutualKey, mutualAddsKey, "mutual_adds");
          return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
        } else {
          console.error("❌ DB error during mutual adds flush, rolling back remaining items:", dbErr);
          await safeRestoreProcessingBuffer(processingMutualKey, mutualAddsKey, "mutual_adds");
        }
      }
    }
    }

    // 5. Flush Separate Mutual Impression Buffers (`buffer:{ad_mutual_impressions}` — legacy + all shards)
    // Never increments paid `impression_count` and never triggers paid completion/archival.
    for (const mutualImpKey of getBufferReadKeys(params.redisKeyMutualImpressions || "buffer:{ad_mutual_impressions}")) {
    if (checkAbort()) {
      return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
    }
    const mutualImpIndexKey = getProcessingIndexKey(mutualImpKey);
    await recoverOrphanedProcessingKeys(mutualImpKey);
    const processingMutualImpKey = getProcessingBatchKey(mutualImpKey, batchId);
    const rawMutualImpPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      mutualImpKey,
      processingMutualImpKey,
      mutualImpIndexKey
    )) as string[];

    if (rawMutualImpPairs && rawMutualImpPairs.length > 0) {
      const mutualImpUpdates: Array<{ adId: string; delta: number }> = [];
      for (let i = 0; i < rawMutualImpPairs.length; i += 2) {
        const adId = String(rawMutualImpPairs[i] || "").trim();
        const delta = parseInt(rawMutualImpPairs[i + 1], 10);
        if (adId && delta > 0) {
          mutualImpUpdates.push({ adId, delta });
        }
      }
      mutualImpUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

      let hasUncommittedChunks = false;
      try {
        for (let i = 0; i < mutualImpUpdates.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            throw new FlushAbortedError("mutual_impressions");
          }
          const chunk = mutualImpUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const chunkFields = chunk.map((m) => m.adId);
          hasUncommittedChunks = i + BATCH_CHUNK_SIZE < mutualImpUpdates.length;

          const batchMutualOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_batch", {
            p_ad_ids: chunkFields,
            p_deltas: chunk.map((m) => m.delta),
          });
          let mutualImpChunkAlreadyAcked = false;
          if (!isBatchRpcSupportedResponse(batchMutualOut)) {
            if (batchMutualOut?.error && isAmbiguousRpcError(batchMutualOut.error)) {
              throw batchMutualOut.error;
            }
            await flushMutualImpressionsChunkFallback(chunk, async (succeededIds) => {
              hasUncommittedChunks =
                i + BATCH_CHUNK_SIZE < mutualImpUpdates.length ||
                succeededIds.length < chunk.length;
              const subAck = await hdelCommittedChunk(
                processingMutualImpKey,
                succeededIds,
                "mutual_impressions"
              );
              if (!subAck.ok) {
                throw new HdelAckError(
                  "mutual_impressions",
                  processingMutualImpKey,
                  subAck.remainingFields
                );
              }
            });
            mutualImpChunkAlreadyAcked = true;
          }
          if (!mutualImpChunkAlreadyAcked) {
            const mutualImpAck = await hdelCommittedChunk(
              processingMutualImpKey,
              chunkFields,
              "mutual_impressions"
            );
            if (!mutualImpAck.ok) {
              throw new HdelAckError(
                "mutual_impressions",
                processingMutualImpKey,
                mutualImpAck.remainingFields
              );
            }
          }
        }
        await safeDeleteProcessingKey(processingMutualImpKey, "mutual_impressions", mutualImpIndexKey);
      } catch (dbErr) {
        if (dbErr instanceof HdelAckError) {
          await handleHdelAckFailure(
            processingMutualImpKey,
            mutualImpKey,
            "mutual_impressions",
            dbErr.remainingFields,
            hasUncommittedChunks
          );
        } else if (dbErr instanceof FlushAbortedError) {
          aborted = true;
          console.warn(
            "⚠️ Mutual impression flush aborted due to lock loss; restoring uncommitted items."
          );
          await safeRestoreProcessingBuffer(
            processingMutualImpKey,
            mutualImpKey,
            "mutual_impressions"
          );
          return { flushedImpressions, flushedClicks, flushedUserAdImpressions, flushedUserClickProgress, aborted: true };
        } else {
          console.error("❌ DB error during mutual impression flush, rolling back remaining items:", dbErr);
          await safeRestoreProcessingBuffer(
            processingMutualImpKey,
            mutualImpKey,
            "mutual_impressions"
          );
        }
      }
    }
    }
    // 7. Flush Per-User Click Progress Buffer (`buffer:{user_click_progress}` — legacy + all shards)
    // Eliminates per-request `public.users FOR UPDATE` row locks on `/api/seen` (Rec #19 + Rec #8).
    for (const userClickProgressKey of getBufferReadKeys(
      params.redisKeyUserClickProgress || "buffer:{user_click_progress}"
    )) {
    if (checkAbort()) {
      return {
        flushedImpressions,
        flushedClicks,
        flushedUserAdImpressions,
        flushedUserClickProgress,
        aborted: true,
      };
    }
    const userClickProgressIndexKey = getProcessingIndexKey(userClickProgressKey);
    await recoverOrphanedProcessingKeys(userClickProgressKey);
    const processingUserClickProgressKey = getProcessingBatchKey(userClickProgressKey, batchId);
    const rawUserClickProgressPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      3,
      userClickProgressKey,
      processingUserClickProgressKey,
      userClickProgressIndexKey
    )) as string[];

    if (rawUserClickProgressPairs && rawUserClickProgressPairs.length > 0) {
      const progressUpdates: Array<{ email: string; delta: number }> = [];
      const invalidProgressFields: string[] = [];
      for (let i = 0; i < rawUserClickProgressPairs.length; i += 2) {
        const email = String(rawUserClickProgressPairs[i] || "").toLowerCase().trim();
        const delta = parseInt(rawUserClickProgressPairs[i + 1], 10);
        if (email && delta > 0) {
          progressUpdates.push({ email, delta });
        } else {
          invalidProgressFields.push(String(rawUserClickProgressPairs[i] || ""));
        }
      }
      if (invalidProgressFields.length > 0) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "user_click_progress_invalid_fields_dropped",
            count: invalidProgressFields.length,
            sampleFields: invalidProgressFields.slice(0, 20),
            timestamp: new Date().toISOString(),
          })
        );
        await hdelCommittedChunk(
          processingUserClickProgressKey,
          invalidProgressFields,
          "user_click_progress:invalid"
        );
      }
      progressUpdates.sort((a, b) => a.email.localeCompare(b.email));

      // Snapshot per-user flush-generation epochs & reset timestamps so any user who cancels/resumes
      // monetization before or while this `:processing:*` batch is in flight is dropped instead of
      // resurrecting stale clicks (closes both T0->T1 rename window and T1->T2 chunk window).
      const batchRenameTsRaw = Number(String(batchId || "").split("_")[0]);
      const batchRenameTs =
        Number.isFinite(batchRenameTsRaw) && batchRenameTsRaw > 0 ? batchRenameTsRaw : 0;
      const snapshotProgressEpochs = new Map<string, string>();
      const readProgressFenceMap = async (
        emails: string[]
      ): Promise<Map<string, { epoch: string; resetAtMs: number }> | null> => {
        if (emails.length === 0 || !isRedisFlushAvailable() || !redisConnection) return null;
        if (typeof (redisConnection as any).mget !== "function") return null;
        try {
          const keys = [
            ...emails.map((e) => `user:progress_epoch:${e}`),
            ...emails.map((e) => `user:progress_reset_at:${e}`),
          ];
          const vals = await (redisConnection as any).mget(keys);
          if (!Array.isArray(vals)) return null;
          const out = new Map<string, { epoch: string; resetAtMs: number }>();
          for (let k = 0; k < emails.length; k++) {
            const rawEpoch = vals[k];
            const epoch =
              rawEpoch !== null && rawEpoch !== undefined && String(rawEpoch).trim() !== ""
                ? String(rawEpoch).trim()
                : "0";
            const rawResetAt = vals[emails.length + k];
            const parsedResetAt =
              rawResetAt !== null && rawResetAt !== undefined && String(rawResetAt).trim() !== ""
                ? Number(rawResetAt)
                : 0;
            out.set(emails[k], {
              epoch,
              resetAtMs: Number.isFinite(parsedResetAt) && parsedResetAt > 0 ? parsedResetAt : 0,
            });
          }
          return out;
        } catch {
          return null;
        }
      };

      const initialFences = await readProgressFenceMap(progressUpdates.map((u) => u.email));
      if (initialFences) {
        for (const [e, fence] of initialFences.entries()) {
          snapshotProgressEpochs.set(e, fence.epoch);
        }
      }

      let hasUncommittedChunks = false;
      try {
        for (let i = 0; i < progressUpdates.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            throw new FlushAbortedError("user_click_progress");
          }
          const rawChunk = progressUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const rawChunkFields = rawChunk.map((u) => u.email);
          hasUncommittedChunks = i + BATCH_CHUNK_SIZE < progressUpdates.length;

          const staleEpochEmails: string[] = [];
          let chunk = rawChunk;
          if (snapshotProgressEpochs.size > 0) {
            const currentFences = await readProgressFenceMap(rawChunkFields);
            if (currentFences) {
              chunk = rawChunk.filter((u) => {
                const startEp = snapshotProgressEpochs.get(u.email) ?? "0";
                const curFence = currentFences.get(u.email);
                const curEp = curFence?.epoch ?? "0";
                const resetAtMs = curFence?.resetAtMs ?? 0;
                const resetAfterRename =
                  resetAtMs > 0 && batchRenameTs > 0 && batchRenameTs <= resetAtMs;
                if (curEp !== startEp || resetAfterRename) {
                  staleEpochEmails.push(u.email);
                  return false;
                }
                return true;
              });
            }
          }

          if (staleEpochEmails.length > 0) {
            await hdelCommittedChunk(
              processingUserClickProgressKey,
              staleEpochEmails,
              "user_click_progress:stale_epoch"
            );
          }
          if (chunk.length === 0) {
            continue;
          }
          const chunkFields = chunk.map((u) => u.email);

          const batchProgressOut = await supabaseAdmin.rpc("increment_user_click_progress_batch", {
            p_emails: chunkFields,
            p_deltas: chunk.map((u) => u.delta),
          });
          let progressChunkAlreadyAcked = false;
          if (isBatchRpcSupportedResponse(batchProgressOut)) {
            const batchData = batchProgressOut?.data as Record<string, any> | undefined;
            if (batchData && Array.isArray(batchData.results)) {
              await syncUserClickProgressBatchSideEffects(batchData.results).catch(() => {});
            }
            for (const u of chunk) {
              flushedUserClickProgress += u.delta;
            }
          } else {
            if (batchProgressOut?.error && isAmbiguousRpcError(batchProgressOut.error)) {
              throw batchProgressOut.error;
            }
            const fallbackFlushed = await flushUserClickProgressChunkFallback(
              chunk,
              async (succeededEmails) => {
                hasUncommittedChunks =
                  i + BATCH_CHUNK_SIZE < progressUpdates.length ||
                  succeededEmails.length < chunk.length;
                const subAck = await hdelCommittedChunk(
                  processingUserClickProgressKey,
                  succeededEmails,
                  "user_click_progress"
                );
                if (!subAck.ok) {
                  throw new HdelAckError(
                    "user_click_progress",
                    processingUserClickProgressKey,
                    subAck.remainingFields
                  );
                }
              }
            );
            flushedUserClickProgress += fallbackFlushed;
            progressChunkAlreadyAcked = true;
          }
          if (!progressChunkAlreadyAcked) {
            const progressAck = await hdelCommittedChunk(
              processingUserClickProgressKey,
              chunkFields,
              "user_click_progress"
            );
            if (!progressAck.ok) {
              throw new HdelAckError(
                "user_click_progress",
                processingUserClickProgressKey,
                progressAck.remainingFields
              );
            }
          }
        }
        await safeDeleteProcessingKey(
          processingUserClickProgressKey,
          "user_click_progress",
          userClickProgressIndexKey
        );
      } catch (dbErr) {
        if (dbErr instanceof HdelAckError) {
          await handleHdelAckFailure(
            processingUserClickProgressKey,
            userClickProgressKey,
            "user_click_progress",
            dbErr.remainingFields,
            hasUncommittedChunks
          );
        } else if (dbErr instanceof FlushAbortedError) {
          aborted = true;
          console.warn(
            "⚠️ User click progress flush aborted due to lock loss; restoring uncommitted items."
          );
          await safeRestoreProcessingBuffer(
            processingUserClickProgressKey,
            userClickProgressKey,
            "user_click_progress"
          );
          return {
            flushedImpressions,
            flushedClicks,
            flushedUserAdImpressions,
            flushedUserClickProgress,
            aborted: true,
          };
        } else {
          console.error(
            "❌ DB error during user click progress flush, rolling back remaining items:",
            dbErr
          );
          await safeRestoreProcessingBuffer(
            processingUserClickProgressKey,
            userClickProgressKey,
            "user_click_progress"
          );
        }
      }
    }
    }
  } catch (err) {
    console.error("❌ Error in flushImpressionBuffersToDB:", err);
  }

  return aborted
    ? {
        flushedImpressions,
        flushedClicks,
        flushedUserAdImpressions,
        flushedUserClickProgress,
        aborted: true,
      }
    : {
        flushedImpressions,
        flushedClicks,
        flushedUserAdImpressions,
        flushedUserClickProgress,
      };
}
