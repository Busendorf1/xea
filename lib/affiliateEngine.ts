import supabaseAdmin from "./utils/dbAdmin";
import redisConnection, { isRedisReady } from "./redis";
import {
  getBufferReadKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
  resolveBufferShardKey,
} from "./redis/clusterKeys";
import { PRECONFIGURED_SPECIAL_ROLES } from "./adminHelper";

export const AFFILIATE_BUFFER_KEY = "xea:affiliate:{yield}:buffer:v1";
const AFFILIATE_FLUSH_LOCK_KEY = "xea:affiliate:yield:flush_lock:v1";
const AFFILIATE_ROSTER_REDIS_KEY = "paayh:affiliates:roster:v1";
// 10% of the 18% platform fee = 1.8% of raw CPI shared evenly across ALL active affiliates
// (82% max earner + 1.8% affiliates + 16.2% net platform reserve = 100%)
const AFFILIATE_TOTAL_POOL_SHARE = 0.018;

let l1AffiliateRoster: { emails: string[]; expiresAt: number } | null = null;

const AFFILIATE_ORPHAN_AGE_MS = 180_000;

// Two-phase atomic Redis Lua scripts (single-slot via `{yield}`, maintaining `:processing_index` SET):
// 1. Move active buffer to a dedicated :processing:<batchId> hash atomically and register in KEYS[3]
const LUA_RENAME_AFFILIATE_TO_PROCESSING = `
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

// 2. Rollback script: re-merge uncommitted fields back into active buffer and SREM from KEYS[3]
const LUA_RESTORE_AFFILIATE_BUFFER = `
local inFlight = redis.call("HGETALL", KEYS[1])
if #inFlight > 0 then
  for i = 1, #inFlight, 2 do
    local delta = tonumber(inFlight[i+1])
    if delta and delta > 0 then
      redis.call("HINCRBYFLOAT", KEYS[2], inFlight[i], delta)
    end
  end
  redis.call("DEL", KEYS[1])
end
if KEYS[3] and KEYS[3] ~= "" then
  redis.call("SREM", KEYS[3], KEYS[1])
end
return 1
`;

// 3. Selective rollback script: restore only fields NOT listed in ARGV (committed fields whose HDEL failed)
const LUA_RESTORE_AFFILIATE_EXCEPT_FIELDS = `
local skip = {}
for i = 1, #ARGV do
  skip[ARGV[i]] = true
end
local inFlight = redis.call("HGETALL", KEYS[1])
if #inFlight > 0 then
  for i = 1, #inFlight, 2 do
    local field = inFlight[i]
    if not skip[field] then
      local delta = tonumber(inFlight[i+1])
      if delta and delta > 0 then
        redis.call("HINCRBYFLOAT", KEYS[2], field, delta)
      end
    end
  end
  redis.call("DEL", KEYS[1])
end
if KEYS[3] and KEYS[3] ~= "" then
  redis.call("SREM", KEYS[3], KEYS[1])
end
return 1
`;

async function recoverOrphanedAffiliateProcessingKeys(
  baseKey: string = AFFILIATE_BUFFER_KEY
): Promise<void> {
  if (
    !isRedisReady() ||
    typeof (redisConnection as any).eval !== "function"
  ) {
    return;
  }
  const client = redisConnection as any;
  if (typeof client.sscan !== "function" && typeof client.smembers !== "function") {
    return;
  }
  const indexKey = getProcessingIndexKey(baseKey);
  const prefix = `${baseKey}:processing:`;
  const now = Date.now();
  const stale: string[] = [];
  const keys = new Set<string>();

  try {
    if (typeof client.sscan === "function") {
      let cursor = "0";
      let iterations = 0;
      do {
        iterations++;
        const res = (await client.sscan(indexKey, cursor, "COUNT", 50)) as
          | [string, string[]]
          | undefined;
        if (!Array.isArray(res) || res.length < 2) break;
        cursor = String(res[0] ?? "0");
        const batch = Array.isArray(res[1]) ? res[1] : [];
        for (const k of batch) {
          if (typeof k === "string" && k.length > 0) keys.add(k);
        }
      } while (cursor !== "0" && iterations < 10);
    } else {
      const members = await client.smembers(indexKey);
      if (Array.isArray(members)) {
        for (const k of members) {
          if (typeof k === "string" && k.length > 0) keys.add(k);
        }
      }
    }

    for (const key of keys) {
      if (!key.startsWith(prefix)) {
        stale.push(key);
        continue;
      }
      if (typeof client.exists === "function") {
        const exists = await client.exists(key).catch(() => 1);
        if (Number(exists) === 0) {
          stale.push(key);
          continue;
        }
      }
      const ts = Number(key.slice(prefix.length).split("_")[0]);
      if (Number.isFinite(ts) && ts > 0 && now - ts > AFFILIATE_ORPHAN_AGE_MS) {
        let restored = false;
        await client
          .eval(LUA_RESTORE_AFFILIATE_BUFFER, 3, key, baseKey, indexKey)
          .then(() => {
            restored = true;
          })
          .catch(() => {});
        if (restored && typeof client.srem === "function") {
          await client.srem(indexKey, key).catch(() => {});
        }
      }
    }

    if (stale.length > 0 && typeof client.srem === "function") {
      await client.srem(indexKey, ...stale).catch(() => {});
    }
  } catch {}
}

/**
 * Computes each active affiliate's equal share from the fixed 1.8% affiliate pool
 * (10% of the 18% platform fee), rounded to 4 decimals so small slices (e.g. ₦25 * 0.018 / 2 = 0.225)
 * are never truncated to 0.
 * Net platform reserve remains 16.2% (82% max earner + 1.8% affiliates + 16.2% company = 100%).
 */
export function calculateSharedAffiliateCut(rawCpi: number, affiliateCount: number): number {
  const safeCpi = Number(rawCpi);
  const safeCount = Math.floor(Number(affiliateCount));
  if (!Number.isFinite(safeCpi) || safeCpi <= 0 || !Number.isFinite(safeCount) || safeCount <= 0) {
    return 0;
  }
  return Math.round(((safeCpi * AFFILIATE_TOTAL_POOL_SHARE) / safeCount) * 10000) / 10000;
}

export function invalidateAffiliateRosterCache(): void {
  l1AffiliateRoster = null;
  if (isRedisReady()) {
    redisConnection.del(AFFILIATE_ROSTER_REDIS_KEY).catch(() => {});
  }
}

async function resolveActiveAffiliateEmails(): Promise<string[]> {
  const now = Date.now();
  if (l1AffiliateRoster && now < l1AffiliateRoster.expiresAt) {
    return l1AffiliateRoster.emails;
  }

  if (isRedisReady()) {
    try {
      const cached = await redisConnection.get(AFFILIATE_ROSTER_REDIS_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          l1AffiliateRoster = { emails: parsed, expiresAt: now + 60_000 };
          return parsed;
        }
      }
    } catch {}
  }

  const affiliateEmails = new Set<string>(
    Object.entries(PRECONFIGURED_SPECIAL_ROLES)
      .filter(([, cfg]) => cfg.isAffiliate)
      .map(([email]) => email.toLowerCase().trim())
  );

  let loadedFromRosterTable = false;
  try {
    // O(1) tiny roster table (never scans 500M rows in public.users)
    const { data: rosterRows, error: rosterErr } = await supabaseAdmin
      .from("platform_affiliates")
      .select("email")
      .eq("is_active", true)
      .limit(100);

    if (!rosterErr && Array.isArray(rosterRows)) {
      loadedFromRosterTable = true;
      for (const r of rosterRows) {
        if (r?.email) affiliateEmails.add(String(r.email).trim().toLowerCase());
      }
    }
  } catch {}

  if (!loadedFromRosterTable) {
    try {
      const { data: dbAffiliates } = await supabaseAdmin
        .from("users")
        .select("email")
        .eq("is_affiliate", true)
        .limit(100);

      if (Array.isArray(dbAffiliates)) {
        for (const r of dbAffiliates) {
          if (r?.email) affiliateEmails.add(String(r.email).trim().toLowerCase());
        }
      }
    } catch {
      // Preconfigured emails are still guaranteed
    }
  }

  const list = Array.from(affiliateEmails);
  l1AffiliateRoster = { emails: list, expiresAt: now + 60_000 };
  if (isRedisReady() && list.length > 0) {
    redisConnection
      .set(AFFILIATE_ROSTER_REDIS_KEY, JSON.stringify(list), "EX", 300)
      .catch(() => {});
  }
  return list;
}

/**
 * Ensures active Career + Affiliate accounts (sourced from DB `platform_affiliates` / `users.is_affiliate`)
 * have their pending shard/Redis affiliate yield flushed into their live balance.
 */
export async function flushPendingAffiliateYield(targetEmail?: string | null): Promise<void> {
  if (!supabaseAdmin) return;

  try {
    // 1. Two-phase atomic drain of Redis-buffered affiliate yields into Postgres:
    // drains the legacy unsharded key plus every shard (`s0..s{N-1}`) when `REDIS_BUFFER_SHARDS > 1`.
    // For each shard: move active buffer -> :processing:<batchId>, HDEL each field ONLY after DB commit
    // succeeds, restore remaining uncommitted fields on error, and recover orphaned :processing:* batches.
    if (isRedisReady()) {
      const bufferKeys = getBufferReadKeys(AFFILIATE_BUFFER_KEY);
      for (let shardIdx = 0; shardIdx < bufferKeys.length; shardIdx++) {
        const bufferKey = bufferKeys[shardIdx];
        const batchId = `${Date.now()}_${shardIdx}_${Math.random().toString(36).slice(2, 8)}`;
        const indexKey = getProcessingIndexKey(bufferKey);
        const processingKey = getProcessingBatchKey(bufferKey, batchId);
        let movedToProcessing = false;
        const committedFields: string[] = [];
        try {
          await recoverOrphanedAffiliateProcessingKeys(bufferKey);
          const entries: Array<[string, number]> = [];
          if (typeof (redisConnection as any).eval === "function") {
            const rawPairs = (await (redisConnection as any).eval(
              LUA_RENAME_AFFILIATE_TO_PROCESSING,
              3,
              bufferKey,
              processingKey,
              indexKey
            )) as string[] | null;
            if (Array.isArray(rawPairs) && rawPairs.length > 0) {
              movedToProcessing = true;
              for (let i = 0; i < rawPairs.length; i += 2) {
                const em = String(rawPairs[i] || "").trim().toLowerCase();
                const delta = Math.round((Number(rawPairs[i + 1]) || 0) * 10000) / 10000;
                if (em && delta > 0) entries.push([em, delta]);
              }
            }
          } else if (typeof (redisConnection as any).rename === "function") {
            const exists = await redisConnection.exists(bufferKey).catch(() => 0);
            if (exists) {
              await (redisConnection as any).rename(bufferKey, processingKey);
              if (typeof (redisConnection as any).sadd === "function") {
                await (redisConnection as any).sadd(indexKey, processingKey).catch(() => {});
              }
              movedToProcessing = true;
              const buffered = await redisConnection.hgetall(processingKey);
              for (const [emailKey, rawVal] of Object.entries(buffered || {})) {
                const cleanEmail = emailKey.trim().toLowerCase();
                const delta = Math.round((Number(rawVal) || 0) * 10000) / 10000;
                if (cleanEmail && delta > 0) entries.push([cleanEmail, delta]);
              }
            }
          } else {
            // Non-eval fallback (e.g. minimal mock): commit BEFORE deleting committed fields
            const buffered = await redisConnection.hgetall(bufferKey);
            for (const [emailKey, rawVal] of Object.entries(buffered || {})) {
              const cleanEmail = emailKey.trim().toLowerCase();
              const delta = Math.round((Number(rawVal) || 0) * 10000) / 10000;
              if (cleanEmail && delta > 0) {
                const ok = await creditSingleAffiliateDirect(cleanEmail, delta);
                if (ok && typeof (redisConnection as any).hdel === "function") {
                  await (redisConnection as any).hdel(bufferKey, emailKey).catch(() => {});
                }
              }
            }
          }

          if (movedToProcessing) {
            let allCommitted = true;
            for (const [cleanEmail, delta] of entries) {
              const committed = await creditSingleAffiliateDirect(cleanEmail, delta);
              if (committed) {
                committedFields.push(cleanEmail);
                if (typeof (redisConnection as any).hdel === "function") {
                  const hdelOk = await (redisConnection as any)
                    .hdel(processingKey, cleanEmail)
                    .then(() => true)
                    .catch(() => false);
                  if (!hdelOk) {
                    console.warn(`[AffiliateEngine] Failed HDEL for committed field in ${processingKey}`);
                  }
                }
              } else {
                allCommitted = false;
              }
            }
            if (allCommitted) {
              let deleted = false;
              await redisConnection
                .del(processingKey)
                .then(() => {
                  deleted = true;
                })
                .catch(() => {});
              if (deleted && typeof (redisConnection as any).srem === "function") {
                await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
              }
            } else if (typeof (redisConnection as any).eval === "function") {
              let restored = false;
              const restorePromise =
                committedFields.length > 0
                  ? (redisConnection as any).eval(
                      LUA_RESTORE_AFFILIATE_EXCEPT_FIELDS,
                      3,
                      processingKey,
                      bufferKey,
                      indexKey,
                      ...committedFields
                    )
                  : (redisConnection as any).eval(
                      LUA_RESTORE_AFFILIATE_BUFFER,
                      3,
                      processingKey,
                      bufferKey,
                      indexKey
                    );
              await restorePromise
                .then(() => {
                  restored = true;
                })
                .catch(() => {});
              if (restored && typeof (redisConnection as any).srem === "function") {
                await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
              }
            }
          }
        } catch (redisErr) {
          if (movedToProcessing && typeof (redisConnection as any).eval === "function") {
            let restored = false;
            const restorePromise =
              committedFields.length > 0
                ? (redisConnection as any).eval(
                    LUA_RESTORE_AFFILIATE_EXCEPT_FIELDS,
                    3,
                    processingKey,
                    bufferKey,
                    indexKey,
                    ...committedFields
                  )
                : (redisConnection as any).eval(
                    LUA_RESTORE_AFFILIATE_BUFFER,
                    3,
                    processingKey,
                    bufferKey,
                    indexKey
                  );
            await restorePromise
              .then(() => {
                restored = true;
              })
              .catch(() => {});
            if (restored && typeof (redisConnection as any).srem === "function") {
              await (redisConnection as any).srem(indexKey, processingKey).catch(() => {});
            }
          }
          console.warn(`[AffiliateEngine] Two-phase flush warning (${bufferKey}):`, redisErr);
        }
      }
    }

    // 2. Call Postgres RPC to flush any sharded overflow buckets if installed
    try {
      await supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", {
        p_target_email: targetEmail ? targetEmail.trim().toLowerCase() : null,
      });
    } catch {
      // Fallback if migration hasn't been applied yet
    }
  } catch (err) {
    console.warn("[AffiliateEngine] flushPendingAffiliateYield warning:", err);
  }
}

async function creditSingleAffiliateDirect(email: string, amount: number): Promise<boolean> {
  if (!supabaseAdmin || amount <= 0) return false;
  const cleanEmail = email.trim().toLowerCase();
  const preset = PRECONFIGURED_SPECIAL_ROLES[cleanEmail];

  // 1. Try atomic database increment RPC to eliminate read-modify-write race condition at 500M+ scale
  const { data: atomicResult, error: atomicErr } = await supabaseAdmin.rpc("increment_user_balance_atomic", {
    p_email: cleanEmail,
    p_amount: amount,
    p_source: "affiliate",
    p_is_affiliate: preset ? preset.isAffiliate : false,
    p_is_career: preset ? preset.isCareer : false,
    p_affiliate_role: preset ? preset.affiliateRole : null,
  });

  if (!atomicErr && atomicResult && (atomicResult as any).success) {
    return true;
  }

  const { data: row, error: fetchErr } = await supabaseAdmin
    .from("users")
    .select("id, balance, affiliate_earned_total, is_affiliate, is_career, affiliate_role")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (fetchErr || !row) return false;

  const prevBal = Number(row.balance) || 0;
  const nextBal = Math.round((prevBal + amount) * 10000) / 10000;
  const nextAffTotal = Math.round(((Number((row as any).affiliate_earned_total) || 0) + amount) * 10000) / 10000;

  const updatePayload: Record<string, any> = {
    balance: nextBal,
    monetized: "true",
  };

  if ("affiliate_earned_total" in row) {
    updatePayload.affiliate_earned_total = nextAffTotal;
  }
  if (preset && "is_affiliate" in row) {
    updatePayload.is_affiliate = true;
    updatePayload.is_career = preset.isCareer;
    if (!(row as any).affiliate_role) {
      updatePayload.affiliate_role = preset.affiliateRole;
    }
  }

  // Optimistic compare-and-swap on balance prevents silent lost updates if RPC is absent
  const { data: casRow, error } = await supabaseAdmin
    .from("users")
    .update(updatePayload)
    .eq("id", row.id)
    .eq("balance", row.balance)
    .select("id")
    .maybeSingle();

  if (!error && casRow) return true;

  if (error) {
    // Fallback minimal CAS update if new columns are not yet migrated
    const { data: minCasRow, error: minErr } = await supabaseAdmin
      .from("users")
      .update({ balance: nextBal, monetized: "true" })
      .eq("id", row.id)
      .eq("balance", row.balance)
      .select("id")
      .maybeSingle();
    return !minErr && Boolean(minCasRow);
  }
  return false;
}

/**
 * Credits a fixed 1.8% total pool of `rawCpi` (10% of the 18% platform fee) shared evenly across ALL active Affiliate accounts
 * (`1.8% / N`), keeping the company's 16.2% net platform reserve untouched (82% max earner + 1.8% affiliates + 16.2% company = 100%).
 * Designed for 500M+ scale:
 *  - Primary: Lock-free SQL RPC `credit_affiliate_platform_share_atomic` reading tiny `platform_affiliates` table.
 *  - Fallback: Cached roster + Redis HINCRBYFLOAT coalesced write-behind buffer with atomic Lua drain.
 */
export async function creditAffiliatePlatformShare(rawCpi: number, adId?: string | null, earnerEmail?: string | null): Promise<void> {
  if (!supabaseAdmin) return;
  const safeCpi = Number(rawCpi);
  if (!Number.isFinite(safeCpi) || safeCpi <= 0) return;

  // 1. Primary: Atomic Lock-Free PostgreSQL RPC (reads tiny platform_affiliates roster, divides 1.8% / N)
  try {
    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
      "credit_affiliate_platform_share_atomic",
      {
        p_raw_cpi: safeCpi,
        p_ad_id: adId || null,
        p_earner_email: earnerEmail ? earnerEmail.trim().toLowerCase() : null,
      }
    );

    if (!rpcErr && rpcRes && rpcRes.success) {
      return;
    }
  } catch {
    // Proceed to Redis / Direct fallback if RPC not yet applied
  }

  // 2. Resolve cached active affiliate roster (O(1) L1/L2 cached; zero scan on public.users)
  const affiliateEmails = await resolveActiveAffiliateEmails();
  if (affiliateEmails.length === 0) return;

  const perAffiliateCut = calculateSharedAffiliateCut(safeCpi, affiliateEmails.length);
  if (perAffiliateCut <= 0) return;

  // 3. High-Concurrency Coalescing via Redis + Atomic Periodic Flush
  if (isRedisReady()) {
    try {
      const pipe = redisConnection.pipeline();
      for (const email of affiliateEmails) {
        const cleanEmail = email.trim().toLowerCase();
        if (!cleanEmail) continue;
        const shardKey = resolveBufferShardKey(AFFILIATE_BUFFER_KEY, cleanEmail);
        pipe.hincrbyfloat(shardKey, cleanEmail, perAffiliateCut);
      }
      await pipe.exec();

      // Acquire short 2-second coalescing lock so under 500M+ traffic spikes we flush at most once per 2s,
      // while normal traffic flushes immediately on the same request!
      const shouldFlushNow = await redisConnection.set(AFFILIATE_FLUSH_LOCK_KEY, "1", "EX", 2, "NX");

      if (shouldFlushNow === "OK" || shouldFlushNow === 1) {
        await flushPendingAffiliateYield();
      }
      return;
    } catch {
      // Fall through to direct non-blocking update if Redis fails
    }
  }

  // 4. Direct Fallback
  await Promise.allSettled(
    affiliateEmails.map((email) => creditSingleAffiliateDirect(email, perAffiliateCut))
  );
}
