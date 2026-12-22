import redisConnection, * as redisModule from "../redis";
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

// Two-Phase Atomic Lua Scripts:
// 1. Move active buffer to a dedicated processing key atomically
const LUA_RENAME_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

// 2. Rollback script: If DB write fails, re-merge remaining in-flight counts back to active buffer
const LUA_RESTORE_PROCESSING_BUFFER = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  return true
`;

const ORPHAN_PROCESSING_AGE_MS = 300_000; // 5m (> lock TTL + worst-case RPC latency)

/**
 * Recovers orphaned `*:processing:*` keys older than 2 minutes from crashed/timed-out workers.
 */
export async function recoverOrphanedProcessingKeys(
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

  let recovered = 0;
  let cursor = "0";
  let iterations = 0;
  const pattern = `${baseKey}:processing:*`;
  const prefix = `${baseKey}:processing:`;
  const now = Date.now();

  try {
    do {
      iterations++;
      const scanRes = (await (redisConnection as any).scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        100
      )) as [string, string[]] | undefined;
      if (!Array.isArray(scanRes) || scanRes.length < 2) break;
      cursor = String(scanRes[0] ?? "0");
      const keys = Array.isArray(scanRes[1]) ? scanRes[1] : [];

      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        const batchSuffix = key.slice(prefix.length);
        const ts = Number(batchSuffix.split("_")[0]);
        if (Number.isFinite(ts) && ts > 0 && now - ts > ORPHAN_PROCESSING_AGE_MS) {
          await (redisConnection as any).eval(restoreScript, 2, key, baseKey).catch(() => {});
          recovered++;
        }
      }
    } while (cursor !== "0" && iterations < 20);
  } catch {}

  return recovered;
}

async function hdelCommittedChunk(processingKey: string, fields: string[]): Promise<boolean> {
  if (fields.length === 0) return true;
  if (!redisConnection || typeof (redisConnection as any).hdel !== "function") {
    return false;
  }
  try {
    await (redisConnection as any).hdel(processingKey, ...fields);
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "impression_flush_hdel_failed",
        processingKey,
        fieldCount: fields.length,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      })
    );
    return false;
  }
}

async function evictExhaustedAdCaches(adId: string): Promise<void> {
  try {
    const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
    evictAdFromL1FeedCaches(adId);
  } catch {}
  if (isRedisFlushAvailable() && redisConnection) {
    redisConnection
      .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
      .catch(() => {});
  }
}

async function archiveExhaustedFallbackAd(adId: string, delta: number): Promise<boolean> {
  const { data: current } = await supabaseAdmin
    .from("addsactive")
    .select("*")
    .eq("id", adId)
    .maybeSingle();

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
    const archiveRow = updatedRow || {
      ...current,
      impression_count: newCount,
      completed_at: completedIso,
    };
    await supabaseAdmin.from("completed_ads").upsert([archiveRow], { onConflict: "id" });
    await supabaseAdmin
      .from("addscompleted")
      .upsert([archiveRow], { onConflict: "id" })
      .then(() => {}, () => {});
    await supabaseAdmin.from("addsactive").delete().eq("id", adId);
    await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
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
  chunk: Array<{ adId: string; delta: number }>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    await Promise.all(
      subChunk.map(async ({ adId, delta }) => {
        await incrementMutualAddsInTable("addsactive", adId, delta);
        await incrementMutualAddsInTable("adds", adId, delta);
        await incrementMutualAddsInTable("completed_ads", adId, delta);
      })
    );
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
  chunk: Array<{ adId: string; delta: number }>
): Promise<void> {
  const LEGACY_CHUNK_SIZE = 10;
  for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
    const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
    await Promise.all(
      subChunk.map(async ({ adId, delta }) => {
        const bulkOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_bulk", {
          p_ad_id: adId,
          p_delta: delta,
        });
        if (!bulkOut?.error) return;
        const activeUpdated = await incrementMutualImpressionsInTable("addsactive", adId, delta);
        if (activeUpdated) {
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        } else {
          await incrementMutualImpressionsInTable("completed_ads", adId, delta);
          await incrementMutualImpressionsInTable("adds", adId, delta).catch(() => {});
        }
      })
    );
  }
}

/**
 * Bulk Flush Worker: Flushes accumulated Redis impression, click, poll vote & mutual add counts
 * to PostgreSQL safely. Guarantees Zero Data Loss via orphan recovery, per-chunk HDEL, and rollback.
 */
export async function runTwoPhaseImpressionAndClickFlush(params: {
  drainL1: () => Promise<void>;
  redisKeyImpressions: string;
  redisKeyMutualImpressions?: string;
  clickBufferRedisKeys: Record<string, string>;
  redisKeyPollVotes?: string;
  redisKeyMutualAdds?: string;
}): Promise<{ flushedImpressions: number; flushedClicks: number }> {
  await params.drainL1().catch(() => {});

  if (!isRedisFlushAvailable() || !redisConnection) {
    return { flushedImpressions: 0, flushedClicks: 0 };
  }

  let flushedImpressions = 0;
  let flushedClicks = 0;
  const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const BATCH_CHUNK_SIZE = 100;

  try {
    // 1. Flush Impression Buffers with Orphan Recovery + Set-Based Batch RPC + Per-Chunk HDEL
    await recoverOrphanedProcessingKeys(params.redisKeyImpressions);
    const processingImpKey = `${params.redisKeyImpressions}:processing:${batchId}`;
    const rawImpressionPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      2,
      params.redisKeyImpressions,
      processingImpKey
    )) as string[];

    if (rawImpressionPairs && rawImpressionPairs.length > 0) {
      const impressionUpdates: Array<{ adId: string; delta: number }> = [];
      for (let i = 0; i < rawImpressionPairs.length; i += 2) {
        const adId = rawImpressionPairs[i];
        const delta = parseInt(rawImpressionPairs[i + 1], 10);
        if (adId && delta > 0) impressionUpdates.push({ adId, delta });
      }
      impressionUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

      try {
        for (let i = 0; i < impressionUpdates.length; i += BATCH_CHUNK_SIZE) {
          const chunk = impressionUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const batchOut = await supabaseAdmin.rpc("increment_ad_impressions_batch", {
            p_ad_ids: chunk.map((u) => u.adId),
            p_deltas: chunk.map((u) => u.delta),
          });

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
          } else if (batchOut?.error) {
            const errMsg = String((batchOut.error as any)?.message || "").toLowerCase();
            // Do NOT fall back to RMW on ambiguous timeout/network error (prevents double counting!)
            if (errMsg.includes("timeout") || errMsg.includes("timed out") || errMsg.includes("fetch failed") || errMsg.includes("connection")) {
              throw batchOut.error;
            }
            // Safe per-item fallback only when RPC is missing/unsupported
            const LEGACY_CHUNK_SIZE = 10;
            for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
              const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
              await Promise.all(
                subChunk.map(async ({ adId, delta }) => {
                  let rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
                    p_ad_id: adId,
                    p_count: delta,
                  });
                  if (rpcOut.error) {
                    const retryOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
                      p_ad_id: adId,
                      p_delta: delta,
                    });
                    if (!retryOut.error) {
                      rpcOut = retryOut;
                    } else {
                      const rMsg = String((retryOut.error as any)?.message || "").toLowerCase();
                      if (rMsg.includes("timeout") || rMsg.includes("timed out") || rMsg.includes("fetch failed")) {
                        throw retryOut.error;
                      }
                      if (await archiveExhaustedFallbackAd(adId, delta)) {
                        flushedImpressions += delta;
                      }
                      return;
                    }
                  }
                  const rawRpcRes = rpcOut.data;
                  const rpcRes = Array.isArray(rawRpcRes) ? rawRpcRes[0] : rawRpcRes;
                  flushedImpressions += delta;
                  if (
                    rpcRes &&
                    typeof rpcRes === "object" &&
                    ((rpcRes as any).completed || (rpcRes as any).is_exhausted)
                  ) {
                    await evictExhaustedAdCaches(adId);
                  }
                })
              );
            }
          }

          const impHdelOk = await hdelCommittedChunk(
            processingImpKey,
            chunk.map((u) => u.adId)
          );
          if (!impHdelOk) {
            throw new Error(`Committed chunk HDEL failed for ${processingImpKey}; aborting rollback/del to avoid double-count`);
          }
        }

        await redisConnection.del(processingImpKey);
      } catch (dbErr) {
        console.error("❌ DB error during impression flush, rolling back remaining items:", dbErr);
        await redisConnection
          .eval(LUA_RESTORE_PROCESSING_BUFFER, 2, processingImpKey, params.redisKeyImpressions)
          .catch(() => {});
      }
    }

    // 2. Flush Click Buffers across all canonical CTA hashes (Orphan Recovery + Set-Based Batch RPC + Per-Chunk HDEL)
    for (const [clickType, key] of Object.entries(params.clickBufferRedisKeys)) {
      await recoverOrphanedProcessingKeys(key);
      const processingClickKey = `${key}:processing:${batchId}`;
      const rawClickPairs = (await redisConnection.eval(
        LUA_RENAME_TO_PROCESSING,
        2,
        key,
        processingClickKey
      )) as string[];

      if (rawClickPairs && rawClickPairs.length > 0) {
        const clickUpdates: Array<{ adId: string; count: number }> = [];
        for (let i = 0; i < rawClickPairs.length; i += 2) {
          const adId = rawClickPairs[i];
          const count = parseInt(rawClickPairs[i + 1], 10);
          if (adId && count > 0) clickUpdates.push({ adId, count });
        }
        clickUpdates.sort((a, b) => a.adId.localeCompare(b.adId));

        try {
          for (let i = 0; i < clickUpdates.length; i += BATCH_CHUNK_SIZE) {
            const chunk = clickUpdates.slice(i, i + BATCH_CHUNK_SIZE);
            const batchClickOut = await supabaseAdmin.rpc("increment_ad_clicks_batch", {
              p_ad_ids: chunk.map((c) => c.adId),
              p_click_types: chunk.map(() => clickType),
              p_deltas: chunk.map((c) => c.count),
            });

            if (isBatchRpcSupportedResponse(batchClickOut)) {
              for (const c of chunk) {
                flushedClicks += c.count;
              }
            } else {
              const LEGACY_CHUNK_SIZE = 10;
              for (let j = 0; j < chunk.length; j += LEGACY_CHUNK_SIZE) {
                const subChunk = chunk.slice(j, j + LEGACY_CHUNK_SIZE);
                await Promise.all(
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
                  })
                );
              }
            }

            await hdelCommittedChunk(
              processingClickKey,
              chunk.map((c) => c.adId)
            );
          }

          await redisConnection.del(processingClickKey);
        } catch (dbErr) {
          console.error(`❌ DB error during ${clickType} click flush, rolling back remaining items:`, dbErr);
          await redisConnection
            .eval(LUA_RESTORE_PROCESSING_BUFFER, 2, processingClickKey, key)
            .catch(() => {});
        }
      }
    }

    // 3. Flush Poll Vote Buffers (`buffer:ad_poll_votes` with field `<adId>:<optionIndex>`)
    const pollVoteKey = params.redisKeyPollVotes || "buffer:ad_poll_votes";
    await recoverOrphanedProcessingKeys(pollVoteKey);
    const processingPollKey = `${pollVoteKey}:processing:${batchId}`;
    const rawPollPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      2,
      pollVoteKey,
      processingPollKey
    )) as string[];

    if (rawPollPairs && rawPollPairs.length > 0) {
      const pollUpdates: Array<{ field: string; adId: string; optionIndex: number; delta: number }> = [];
      for (let i = 0; i < rawPollPairs.length; i += 2) {
        const field = String(rawPollPairs[i] || "");
        const delta = parseInt(rawPollPairs[i + 1], 10);
        const sepIdx = field.lastIndexOf(":");
        if (sepIdx > 0 && delta > 0) {
          const adId = field.slice(0, sepIdx);
          const optionIndex = parseInt(field.slice(sepIdx + 1), 10);
          if (adId && Number.isInteger(optionIndex) && optionIndex >= 0 && optionIndex < 5) {
            pollUpdates.push({ field, adId, optionIndex, delta });
          }
        }
      }
      pollUpdates.sort((a, b) => a.adId.localeCompare(b.adId) || a.optionIndex - b.optionIndex);

      try {
        for (let i = 0; i < pollUpdates.length; i += BATCH_CHUNK_SIZE) {
          const chunk = pollUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const { error: pollRpcErr } = await supabaseAdmin.rpc("increment_ad_poll_votes_batch", {
            p_ad_ids: chunk.map((p) => p.adId),
            p_option_indices: chunk.map((p) => p.optionIndex),
            p_deltas: chunk.map((p) => p.delta),
          });
          if (pollRpcErr) {
            throw pollRpcErr;
          }
          await hdelCommittedChunk(
            processingPollKey,
            chunk.map((p) => p.field)
          );
        }
        await redisConnection.del(processingPollKey);
      } catch (dbErr) {
        console.error("❌ DB error during poll vote flush, rolling back remaining items:", dbErr);
        await redisConnection
          .eval(LUA_RESTORE_PROCESSING_BUFFER, 2, processingPollKey, pollVoteKey)
          .catch(() => {});
      }
    }

    // 4. Flush Mutual Adds Buffers (`buffer:ad_mutual_adds`)
    const mutualAddsKey = params.redisKeyMutualAdds || "buffer:ad_mutual_adds";
    await recoverOrphanedProcessingKeys(mutualAddsKey);
    const processingMutualKey = `${mutualAddsKey}:processing:${batchId}`;
    const rawMutualPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      2,
      mutualAddsKey,
      processingMutualKey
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

      try {
        for (let i = 0; i < mutualUpdates.length; i += BATCH_CHUNK_SIZE) {
          const chunk = mutualUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const { error: mutualRpcErr } = await supabaseAdmin.rpc("increment_ad_mutual_adds_batch", {
            p_ad_ids: chunk.map((m) => m.adId),
            p_deltas: chunk.map((m) => m.delta),
          });
          if (mutualRpcErr) {
            if (isMissingMutualAddsColumnError(mutualRpcErr)) {
              console.warn(
                "⚠️ increment_ad_mutual_adds_batch hit missing mutual_adds_count column (42703); falling back to direct table updates."
              );
              await flushMutualAddsChunkFallback(chunk);
            } else {
              throw mutualRpcErr;
            }
          }
          await hdelCommittedChunk(
            processingMutualKey,
            chunk.map((m) => m.adId)
          );
        }
        await redisConnection.del(processingMutualKey);
      } catch (dbErr) {
        console.error("❌ DB error during mutual adds flush, rolling back remaining items:", dbErr);
        await redisConnection
          .eval(LUA_RESTORE_PROCESSING_BUFFER, 2, processingMutualKey, mutualAddsKey)
          .catch(() => {});
      }
    }

    // 5. Flush Separate Mutual Impression Buffers (`buffer:ad_mutual_impressions`)
    // Never increments paid `impression_count` and never triggers paid completion/archival.
    const mutualImpKey = params.redisKeyMutualImpressions || "buffer:ad_mutual_impressions";
    await recoverOrphanedProcessingKeys(mutualImpKey);
    const processingMutualImpKey = `${mutualImpKey}:processing:${batchId}`;
    const rawMutualImpPairs = (await redisConnection.eval(
      LUA_RENAME_TO_PROCESSING,
      2,
      mutualImpKey,
      processingMutualImpKey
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

      try {
        for (let i = 0; i < mutualImpUpdates.length; i += BATCH_CHUNK_SIZE) {
          const chunk = mutualImpUpdates.slice(i, i + BATCH_CHUNK_SIZE);
          const batchMutualOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_batch", {
            p_ad_ids: chunk.map((m) => m.adId),
            p_deltas: chunk.map((m) => m.delta),
          });
          if (!isBatchRpcSupportedResponse(batchMutualOut)) {
            await flushMutualImpressionsChunkFallback(chunk);
          }
          await hdelCommittedChunk(
            processingMutualImpKey,
            chunk.map((m) => m.adId)
          );
        }
        await redisConnection.del(processingMutualImpKey);
      } catch (dbErr) {
        console.error("❌ DB error during mutual impression flush, rolling back remaining items:", dbErr);
        await redisConnection
          .eval(LUA_RESTORE_PROCESSING_BUFFER, 2, processingMutualImpKey, mutualImpKey)
          .catch(() => {});
      }
    }
  } catch (err) {
    console.error("❌ Error in flushImpressionBuffersToDB:", err);
  }

  return { flushedImpressions, flushedClicks };
}
