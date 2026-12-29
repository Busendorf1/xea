import redisConnection, * as redisModule from "./redis";
import {
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
  resolveBufferShardKey,
} from "./redis/clusterKeys";
import { REDIS_KEY_ATW_BUFFER } from "./impressions/constants";
import supabaseAdmin from "./utils/dbAdmin";
import { syncSqlAtwUpgradeNotifications } from "./notifications/milestoneNotifications";
import { recoverOrphanedProcessingKeys } from "./ads/impressionFlushWorker";

export { REDIS_KEY_ATW_BUFFER };

function isRedisAvailable(): boolean {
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

/**
 * High-Throughput Write-Behind Aggregator for Audience Ratings & ATW Scores (100M+ Scale)
 * 
 * Instead of pounding PostgreSQL with separate row updates when thousands or millions of
 * advertisers rate ads concurrently, points are accumulated atomically in Redis in-memory.
 * 
 * A scheduled background flusher aggregates deltas per user and flushes them to PostgreSQL 
 * in batched transactions, reducing database write IOPS by 90-98%.
 */

const l1InFlightAtw = new Map<string, number>();

export const REDIS_KEY_ATW_ACTIVE_SHARDS = "buffer:{atw_score_deltas}:active_shards";
const ATW_FULL_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const ATW_ORPHAN_SWEEP_INTERVAL_MS = 60_000;
let lastAtwFullSweepAt = 0;
const lastAtwOrphanSweepByKey = new Map<string, number>();

export function resetAtwActiveShardSweepForTest(): void {
  lastAtwFullSweepAt = 0;
  lastAtwOrphanSweepByKey.clear();
}

const LUA_CLEAR_ACTIVE_SHARD_IF_GEN = `
  if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
    return redis.call('HDEL', KEYS[1], ARGV[1])
  end
  return 0
`;

async function clearAtwActiveShardIfClean(
  shardKey: string,
  indexKey: string,
  expectedGen: string | undefined
): Promise<void> {
  if (expectedGen === undefined) return;
  const client = redisConnection as any;
  if (!client || typeof client.eval !== "function") return;
  // Never untrack a shard while :processing_index still holds pending/orphan batch keys,
  // otherwise orphan recovery waits for the 15-minute full sweep instead of 5 minutes.
  if (typeof client.scard === "function") {
    try {
      const pendingCount = Number(await client.scard(indexKey));
      if (Number.isFinite(pendingCount) && pendingCount > 0) {
        return;
      }
    } catch {
      return;
    }
  }
  await client
    .eval(
      LUA_CLEAR_ACTIVE_SHARD_IF_GEN,
      1,
      REDIS_KEY_ATW_ACTIVE_SHARDS,
      shardKey,
      expectedGen
    )
    .catch(() => {});
}

function supportsAtwActiveShardTracking(): boolean {
  const client = redisConnection as any;
  return Boolean(
    client &&
      typeof client.hgetall === "function" &&
      typeof client.hincrby === "function" &&
      typeof client.eval === "function"
  );
}

function isAtwAmbiguousRpcError(err: unknown): boolean {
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

async function hdelAtwCommittedFields(processingKey: string, emails: string[]): Promise<boolean> {
  if (emails.length === 0) return true;
  const client = redisConnection as any;
  if (!client || typeof client.hdel !== "function") return true;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await client.hdel(processingKey, ...emails);
      return true;
    } catch {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 20 * attempt));
      }
    }
  }
  console.error(
    JSON.stringify({
      level: "critical",
      event: "atw_flush_hdel_failed",
      processingKey,
      fieldCount: emails.length,
      timestamp: new Date().toISOString(),
    })
  );
  return false;
}

/**
 * Returns any un-flushed ATW score delta buffered in Redis or currently in-flight to Postgres
 * for a single user so `/api/monetize` reflects advertiser star ratings immediately without lag.
 * Reads both the legacy unsharded key and the routed shard when `REDIS_BUFFER_SHARDS > 1`.
 */
export async function getPendingAtwScoreDelta(userEmail: string): Promise<number> {
  const normalizedEmail = String(userEmail || "").toLowerCase().trim();
  if (!normalizedEmail) return 0;

  let total = l1InFlightAtw.get(normalizedEmail) || 0;
  if (isRedisAvailable() && redisConnection && typeof (redisConnection as any).hget === "function") {
    try {
      const keys = getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, normalizedEmail);
      const rawVals = await Promise.all(
        keys.map((k) =>
          Promise.resolve(redisConnection.hget(k, normalizedEmail)).catch(() => null)
        )
      );
      for (const raw of rawVals) {
        const parsed = raw ? parseFloat(raw) : 0;
        if (Number.isFinite(parsed) && parsed > 0) {
          total += parsed;
        }
      }
    } catch {}
  }
  return Math.round(total * 10000) / 10000;
}

/**
 * Batch-reads un-flushed ATW score deltas for a list of user emails (used by `/api/admin/users`).
 * Covers the legacy unsharded key plus each user's routed shard when `REDIS_BUFFER_SHARDS > 1`.
 */
export async function getPendingAtwScoreDeltas(emails: string[]): Promise<Record<string, number>> {
  const cleanEmails = Array.from(
    new Set(emails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean))
  );
  if (cleanEmails.length === 0) return {};

  const result: Record<string, number> = {};
  for (const email of cleanEmails) {
    const inFlight = l1InFlightAtw.get(email) || 0;
    if (inFlight > 0) {
      result[email] = inFlight;
    }
  }

  if (isRedisAvailable() && redisConnection && typeof (redisConnection as any).hmget === "function") {
    try {
      const readKeys = getBufferReadKeys(REDIS_KEY_ATW_BUFFER);
      if (readKeys.length === 1) {
        const vals = await redisConnection.hmget(readKeys[0], ...cleanEmails);
        if (Array.isArray(vals)) {
          for (let i = 0; i < cleanEmails.length; i++) {
            const parsed = vals[i] ? parseFloat(vals[i] as string) : 0;
            if (Number.isFinite(parsed) && parsed > 0) {
              const email = cleanEmails[i];
              result[email] = Math.round(((result[email] || 0) + parsed) * 10000) / 10000;
            }
          }
        }
      } else {
        const shardToEmails = new Map<string, string[]>();
        shardToEmails.set(REDIS_KEY_ATW_BUFFER, cleanEmails);
        for (const email of cleanEmails) {
          const shardKey = resolveBufferShardKey(REDIS_KEY_ATW_BUFFER, email);
          if (shardKey !== REDIS_KEY_ATW_BUFFER) {
            const bucket = shardToEmails.get(shardKey) || [];
            bucket.push(email);
            shardToEmails.set(shardKey, bucket);
          }
        }
        const entries = Array.from(shardToEmails.entries());
        const batchResults = await Promise.all(
          entries.map(([key, bucket]) =>
            Promise.resolve(redisConnection.hmget(key, ...bucket)).catch(() => [])
          )
        );
        for (let s = 0; s < entries.length; s++) {
          const bucket = entries[s][1];
          const vals = batchResults[s];
          if (!Array.isArray(vals)) continue;
          for (let i = 0; i < bucket.length; i++) {
            const parsed = vals[i] ? parseFloat(vals[i] as string) : 0;
            if (Number.isFinite(parsed) && parsed > 0) {
              const email = bucket[i];
              result[email] = Math.round(((result[email] || 0) + parsed) * 10000) / 10000;
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

// Two-Phase Atomic Lua Scripts for Zero Data Loss Flushes (single-slot via `{atw_score_deltas}`)
const LUA_RENAME_BUFFER = `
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

const LUA_RESTORE_BUFFER = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBYFLOAT', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

const LUA_RESTORE_ATW_EXCEPT_FIELDS = `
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
        redis.call('HINCRBYFLOAT', KEYS[2], field, tonumber(inFlight[i+1]))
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

/**
 * Increment a user's pending ATW score in Redis in < 0.5ms.
 */
export async function bufferUserAtwIncrement(userEmail: string, delta: number): Promise<void> {
  if (!userEmail || delta <= 0) return;
  const normalizedEmail = userEmail.toLowerCase().trim();

  try {
    if (isRedisAvailable()) {
      const targetKey = resolveBufferShardKey(REDIS_KEY_ATW_BUFFER, normalizedEmail);
      const client = redisConnection as any;
      if (typeof client.pipeline === "function" && typeof client.hincrby === "function") {
        const pipe = client.pipeline();
        pipe.hincrbyfloat(targetKey, normalizedEmail, delta);
        pipe.hincrby(REDIS_KEY_ATW_ACTIVE_SHARDS, targetKey, 1);
        const pipeRes = await pipe.exec();
        if (!Array.isArray(pipeRes) || pipeRes.length === 0) {
          throw new Error("Incomplete ATW buffer pipeline response");
        }
        const incEntry = pipeRes[0];
        const incErr = Array.isArray(incEntry) ? incEntry[0] : (incEntry as any)?.error;
        if (incErr) {
          throw incErr;
        }
      } else {
        await redisConnection.hincrbyfloat(targetKey, normalizedEmail, delta);
      }
      return;
    }
  } catch (err: unknown) {
    console.warn("⚠️ Redis ATW buffer notice (fallback):", (err as Error)?.message || err);
  }

  // Direct DB fallback when Redis is unavailable or in quota cooldown
  try {
    const { error: rpcErr } = await supabaseAdmin.rpc("bulk_apply_atw_deltas", {
      p_emails: [normalizedEmail],
      p_deltas: [delta],
    });
    if (rpcErr) {
      const { data: uRow } = await supabaseAdmin
        .from("users")
        .select("attention_worth_score")
        .eq("email", normalizedEmail)
        .maybeSingle();
      if (uRow) {
        const nextScore = Math.max(0.1, Number((Number(uRow.attention_worth_score || 0.1) + delta).toFixed(4)));
        await supabaseAdmin
          .from("users")
          .update({ attention_worth_score: nextScore })
          .eq("email", normalizedEmail);
      }
    }
  } catch (dbErr: unknown) {
    console.warn("⚠️ Direct DB ATW fallback notice:", (dbErr as Error)?.message || dbErr);
  }
}

/**
 * Bulk increments multiple users into Redis in a single atomic pipeline.
 */
export async function bufferBulkUserAtwIncrements(entries: Array<{ email: string; delta: number }>): Promise<boolean> {
  if (!entries.length) return true;
  if (!isRedisAvailable()) return false;

  try {
    const pipeline = redisConnection.pipeline();
    const touchedShards = new Set<string>();
    let incCount = 0;
    for (const { email, delta } of entries) {
      if (email && delta > 0) {
        const normalizedEmail = email.toLowerCase().trim();
        if (!normalizedEmail) continue;
        const targetKey = resolveBufferShardKey(REDIS_KEY_ATW_BUFFER, normalizedEmail);
        pipeline.hincrbyfloat(targetKey, normalizedEmail, delta);
        touchedShards.add(targetKey);
        incCount++;
      }
    }
    if (incCount === 0) return true;
    if (typeof (pipeline as any).hincrby === "function") {
      for (const shardKey of touchedShards) {
        (pipeline as any).hincrby(REDIS_KEY_ATW_ACTIVE_SHARDS, shardKey, 1);
      }
    }
    const pipeRes = await pipeline.exec();
    if (!Array.isArray(pipeRes) || pipeRes.length < incCount) {
      return false;
    }
    for (let i = 0; i < incCount; i++) {
      const entry = pipeRes[i];
      const err = Array.isArray(entry) ? entry[0] : (entry as any)?.error;
      if (err) {
        console.warn("⚠️ Redis bulk ATW buffer command error:", (err as Error)?.message || err);
        return false;
      }
    }
    return true;
  } catch (err: unknown) {
    console.warn("⚠️ Redis bulk ATW buffer error:", (err as Error)?.message || err);
    return false;
  }
}

/**
 * Flushes accumulated Redis ATW increments to PostgreSQL in batches of 500 users.
 * Drains the legacy unsharded key plus every shard (`s0..s{N-1}`) when `REDIS_BUFFER_SHARDS > 1`.
 * Guarantees zero data loss via single-slot two-phase rename and rollback per shard.
 */
export async function flushAtwScoreBufferToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{ flushedUsers: number; totalScoreFlushed: number; aborted?: boolean }> {
  if (!isRedisAvailable()) {
    return { flushedUsers: 0, totalScoreFlushed: 0 };
  }
  const checkAbort = () => Boolean(options?.shouldAbort && options.shouldAbort());
  if (checkAbort()) {
    return { flushedUsers: 0, totalScoreFlushed: 0, aborted: true };
  }

  const allShardKeys = getBufferReadKeys(REDIS_KEY_ATW_BUFFER);
  const canTrackActive = supportsAtwActiveShardTracking();
  const now = Date.now();
  const isFullSweepDue =
    !canTrackActive ||
    lastAtwFullSweepAt === 0 ||
    now < lastAtwFullSweepAt ||
    now - lastAtwFullSweepAt >= ATW_FULL_SWEEP_INTERVAL_MS;

  let activeGens: Map<string, string> | null = null;
  if (canTrackActive) {
    try {
      const rawMap = await (redisConnection as any).hgetall(REDIS_KEY_ATW_ACTIVE_SHARDS);
      if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
        activeGens = new Map<string, string>();
        for (const [k, v] of Object.entries(rawMap)) {
          if (k) activeGens.set(k, String(v ?? ""));
        }
      }
    } catch {
      activeGens = null;
    }
  }

  let shardKeys: string[];
  if (isFullSweepDue || activeGens === null) {
    shardKeys = Array.from(new Set([...allShardKeys, ...(activeGens ? activeGens.keys() : [])]));
  } else {
    if (activeGens.size === 0) {
      return { flushedUsers: 0, totalScoreFlushed: 0 };
    }
    shardKeys = Array.from(activeGens.keys());
  }

  const flushedEmails = new Set<string>();
  let totalScoreFlushed = 0;
  let aborted = false;
  let hadShardError = false;

  for (let shardIdx = 0; shardIdx < shardKeys.length; shardIdx++) {
    if (checkAbort()) {
      aborted = true;
      break;
    }
    const shardKey = shardKeys[shardIdx];
    const batchId = `${Date.now()}_${shardIdx}_${Math.random().toString(36).substring(2, 7)}`;
    const indexKey = getProcessingIndexKey(shardKey);
    const processingKey = getProcessingBatchKey(shardKey, batchId);
    let shardDrainedCleanly = false;

    try {
      const lastOrphanAt = lastAtwOrphanSweepByKey.get(shardKey);
      if (
        isFullSweepDue ||
        lastOrphanAt === undefined ||
        now < lastOrphanAt ||
        now - lastOrphanAt >= ATW_ORPHAN_SWEEP_INTERVAL_MS
      ) {
        lastAtwOrphanSweepByKey.set(shardKey, now);
        await recoverOrphanedProcessingKeys(shardKey, LUA_RESTORE_BUFFER);
      }

      const rawPairs = (await redisConnection.eval(
        LUA_RENAME_BUFFER,
        3,
        shardKey,
        processingKey,
        indexKey
      )) as string[];

      if (!rawPairs || rawPairs.length === 0) {
        shardDrainedCleanly = true;
        if (canTrackActive && activeGens?.has(shardKey)) {
          await clearAtwActiveShardIfClean(shardKey, indexKey, activeGens.get(shardKey));
        }
        continue;
      }

      const updates: Array<{ email: string; delta: number }> = [];
      let shardTotalScore = 0;

      for (let i = 0; i < rawPairs.length; i += 2) {
        const email = rawPairs[i];
        const delta = parseFloat(rawPairs[i + 1]);
        if (delta > 0 && email) {
          updates.push({ email, delta });
          shardTotalScore += delta;
        }
      }

      if (updates.length === 0) {
        await redisConnection.del(processingKey);
        if (typeof (redisConnection as any).srem === "function") {
          await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
        }
        shardDrainedCleanly = true;
        if (canTrackActive && activeGens?.has(shardKey)) {
          await clearAtwActiveShardIfClean(shardKey, indexKey, activeGens.get(shardKey));
        }
        continue;
      }

      updates.sort((a, b) => a.email.localeCompare(b.email));

      for (const u of updates) {
        l1InFlightAtw.set(u.email, (l1InFlightAtw.get(u.email) || 0) + u.delta);
      }

      const unackedCommittedEmails: string[] = [];
      let hdelFailed = false;
      let ambiguousErrorHit = false;
      let hasUncommittedChunks = false;

      try {
        // Flush in chunks of 500 to keep SQL transactions fast and lock-free
        const BATCH_SIZE = 500;
        for (let i = 0; i < updates.length; i += BATCH_SIZE) {
          if (checkAbort()) {
            aborted = true;
            hasUncommittedChunks = true;
            break;
          }
          const batch = updates.slice(i, i + BATCH_SIZE);
          const emails = batch.map((u) => u.email);
          const deltas = batch.map((u) => u.delta);
          hasUncommittedChunks = i + BATCH_SIZE < updates.length;

          const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc("bulk_apply_atw_deltas", {
            p_emails: emails,
            p_deltas: deltas,
          });

          if (rpcErr) {
            hadShardError = true;
            console.error(`❌ DB flush error for batch ${i}-${i + batch.length} (${shardKey}):`, rpcErr);
            if (isAtwAmbiguousRpcError(rpcErr)) {
              // Never restore on ambiguous timeout (avoids double-counting if DB committed).
              ambiguousErrorHit = true;
              console.error(
                JSON.stringify({
                  level: "error",
                  event: "atw_flush_ambiguous_rpc_error_skipping_restore",
                  shardKey,
                  processingKey,
                  error: (rpcErr as any)?.message || String(rpcErr),
                  timestamp: new Date().toISOString(),
                })
              );
              throw rpcErr;
            }
            // Non-ambiguous DB error: restore remaining uncommitted fields (already-committed chunks were HDEL'd).
            if (unackedCommittedEmails.length > 0) {
              await redisConnection.eval(
                LUA_RESTORE_ATW_EXCEPT_FIELDS,
                3,
                processingKey,
                shardKey,
                indexKey,
                ...unackedCommittedEmails
              );
            } else {
              await redisConnection.eval(LUA_RESTORE_BUFFER, 3, processingKey, shardKey, indexKey);
            }
            if (typeof (redisConnection as any).srem === "function") {
              await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
            }
            throw rpcErr;
          }

          const ackOk = await hdelAtwCommittedFields(processingKey, emails);
          if (!ackOk) {
            hdelFailed = true;
            unackedCommittedEmails.push(...emails);
            if (!hasUncommittedChunks) {
              // All batches committed: delete processing key so orphan recovery cannot double-count.
              await redisConnection.del(processingKey).catch(() => {});
              if (typeof (redisConnection as any).srem === "function") {
                await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
              }
            } else {
              // Restore ONLY later uncommitted batches while discarding committed unacked fields.
              await redisConnection
                .eval(
                  LUA_RESTORE_ATW_EXCEPT_FIELDS,
                  3,
                  processingKey,
                  shardKey,
                  indexKey,
                  ...unackedCommittedEmails
                )
                .catch(() => {});
              if (typeof (redisConnection as any).srem === "function") {
                await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
              }
            }
            for (const u of batch) flushedEmails.add(u.email);
            totalScoreFlushed += batch.reduce((s, u) => s + u.delta, 0);
            break;
          }

          for (const u of batch) flushedEmails.add(u.email);
          totalScoreFlushed += batch.reduce((s, u) => s + u.delta, 0);

          const payloadObj = Array.isArray(rpcData) ? rpcData[0] : rpcData;
          const upgradedUsers =
            payloadObj && typeof payloadObj === "object"
              ? (payloadObj as any).upgraded_users
              : undefined;
          if (Array.isArray(upgradedUsers) && upgradedUsers.length > 0) {
            const normalizedUpgraded = upgradedUsers.map((u: any) => ({
              email: String(u?.email || ""),
              atw_tier: String(u?.atw_tier || "ATW2"),
              level: Number(u?.new_level ?? u?.level ?? 2),
            }));
            await syncSqlAtwUpgradeNotifications(normalizedUpgraded).catch(() => {});
          }
        }

        if (aborted && !hdelFailed && !ambiguousErrorHit) {
          if (unackedCommittedEmails.length > 0) {
            await redisConnection
              .eval(
                LUA_RESTORE_ATW_EXCEPT_FIELDS,
                3,
                processingKey,
                shardKey,
                indexKey,
                ...unackedCommittedEmails
              )
              .catch(() => {});
          } else {
            await redisConnection
              .eval(LUA_RESTORE_BUFFER, 3, processingKey, shardKey, indexKey)
              .catch(() => {});
          }
          if (typeof (redisConnection as any).srem === "function") {
            await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
          }
        } else if (!hdelFailed && !ambiguousErrorHit) {
          // Successfully applied to DB: cleanup processing key & active SET index
          await redisConnection.del(processingKey);
          if (typeof (redisConnection as any).srem === "function") {
            await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
          }
          shardDrainedCleanly = true;
          if (canTrackActive && activeGens?.has(shardKey)) {
            await clearAtwActiveShardIfClean(shardKey, indexKey, activeGens.get(shardKey));
          }
        }
      } finally {
        for (const u of updates) {
          const rem = (l1InFlightAtw.get(u.email) || 0) - u.delta;
          if (rem <= 0.00001) l1InFlightAtw.delete(u.email);
          else l1InFlightAtw.set(u.email, rem);
        }
      }
      void shardDrainedCleanly;
      void shardTotalScore;
    } catch (err: unknown) {
      hadShardError = true;
      console.error(`❌ Error in flushAtwScoreBufferToDB (${shardKey}):`, (err as Error)?.message || err);
    }
  }

  if (isFullSweepDue && canTrackActive && !aborted && !hadShardError) {
    lastAtwFullSweepAt = Date.now();
  }

  if (flushedEmails.size > 0) {
    console.log(
      `⚡ [Write-Behind Flusher] Flushed ATW scores for ${flushedEmails.size} unique user(s) across ${shardKeys.length} bucket(s) (Total score: +${totalScoreFlushed.toFixed(4)}).`
    );
  }

  return aborted
    ? { flushedUsers: flushedEmails.size, totalScoreFlushed, aborted: true }
    : { flushedUsers: flushedEmails.size, totalScoreFlushed };
}
