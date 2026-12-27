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

/**
 * Increment a user's pending ATW score in Redis in < 0.5ms.
 */
export async function bufferUserAtwIncrement(userEmail: string, delta: number): Promise<void> {
  if (!userEmail || delta <= 0) return;
  const normalizedEmail = userEmail.toLowerCase().trim();

  try {
    if (isRedisAvailable()) {
      const targetKey = resolveBufferShardKey(REDIS_KEY_ATW_BUFFER, normalizedEmail);
      await redisConnection.hincrbyfloat(targetKey, normalizedEmail, delta);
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
    for (const { email, delta } of entries) {
      if (email && delta > 0) {
        const normalizedEmail = email.toLowerCase().trim();
        if (!normalizedEmail) continue;
        const targetKey = resolveBufferShardKey(REDIS_KEY_ATW_BUFFER, normalizedEmail);
        pipeline.hincrbyfloat(targetKey, normalizedEmail, delta);
      }
    }
    await pipeline.exec();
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
export async function flushAtwScoreBufferToDB(): Promise<{ flushedUsers: number; totalScoreFlushed: number }> {
  if (!isRedisAvailable()) {
    return { flushedUsers: 0, totalScoreFlushed: 0 };
  }

  const shardKeys = getBufferReadKeys(REDIS_KEY_ATW_BUFFER);
  const flushedEmails = new Set<string>();
  let totalScoreFlushed = 0;

  for (let shardIdx = 0; shardIdx < shardKeys.length; shardIdx++) {
    const shardKey = shardKeys[shardIdx];
    const batchId = `${Date.now()}_${shardIdx}_${Math.random().toString(36).substring(2, 7)}`;
    const indexKey = getProcessingIndexKey(shardKey);
    const processingKey = getProcessingBatchKey(shardKey, batchId);

    try {
      await recoverOrphanedProcessingKeys(shardKey, LUA_RESTORE_BUFFER);

      const rawPairs = (await redisConnection.eval(
        LUA_RENAME_BUFFER,
        3,
        shardKey,
        processingKey,
        indexKey
      )) as string[];

      if (!rawPairs || rawPairs.length === 0) {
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
        continue;
      }

      updates.sort((a, b) => a.email.localeCompare(b.email));

      for (const u of updates) {
        l1InFlightAtw.set(u.email, (l1InFlightAtw.get(u.email) || 0) + u.delta);
      }

      try {
        // Flush in chunks of 500 to keep SQL transactions fast and lock-free
        const BATCH_SIZE = 500;
        for (let i = 0; i < updates.length; i += BATCH_SIZE) {
          const batch = updates.slice(i, i + BATCH_SIZE);
          const emails = batch.map((u) => u.email);
          const deltas = batch.map((u) => u.delta);

          const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc("bulk_apply_atw_deltas", {
            p_emails: emails,
            p_deltas: deltas,
          });

          if (rpcErr) {
            console.error(`❌ DB flush error for batch ${i}-${i + batch.length} (${shardKey}):`, rpcErr);
            // Rollback uncommitted items back into the SAME shard key
            await redisConnection.eval(LUA_RESTORE_BUFFER, 3, processingKey, shardKey, indexKey);
            if (typeof (redisConnection as any).srem === "function") {
              await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
            }
            throw rpcErr;
          }

          if (typeof (redisConnection as any).hdel === "function") {
            await (redisConnection as any).hdel(processingKey, ...emails).catch(() => {});
          }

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

        // Successfully applied to DB: cleanup processing key & active SET index
        await redisConnection.del(processingKey);
        if (typeof (redisConnection as any).srem === "function") {
          await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
        }
        for (const u of updates) {
          flushedEmails.add(u.email);
        }
        totalScoreFlushed += shardTotalScore;
      } finally {
        for (const u of updates) {
          const rem = (l1InFlightAtw.get(u.email) || 0) - u.delta;
          if (rem <= 0.00001) l1InFlightAtw.delete(u.email);
          else l1InFlightAtw.set(u.email, rem);
        }
      }
    } catch (err: unknown) {
      console.error(`❌ Error in flushAtwScoreBufferToDB (${shardKey}):`, (err as Error)?.message || err);
    }
  }

  if (flushedEmails.size > 0) {
    console.log(
      `⚡ [Write-Behind Flusher] Flushed ATW scores for ${flushedEmails.size} unique user(s) across ${shardKeys.length} bucket(s) (Total score: +${totalScoreFlushed.toFixed(4)}).`
    );
  }

  return { flushedUsers: flushedEmails.size, totalScoreFlushed };
}
