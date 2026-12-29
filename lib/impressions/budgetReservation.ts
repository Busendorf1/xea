import redisConnection from "../redis";
import { deleteRedisKeysClusterSafe, getProcessingIndexKey } from "../redis/clusterKeys";
import supabaseAdmin from "../utils/dbAdmin";
import {
  getBufferRoutedAndLegacyKeys,
  isRedisAvailable,
  REDIS_BUDGET_PREFIX,
  REDIS_KEY_IMPRESSIONS,
} from "./constants";

// Atomic Lua reservation: decrements remaining impression budget only if > 0.
// Returns {1, nextRemaining} on success, {0, 0} if exhausted, {-1, 0} if uninitialized.
const ATOMIC_RESERVE_BUDGET_LUA = `
local cur = redis.call("GET", KEYS[1])
if not cur then
  return {-1, 0}
end
local rem = tonumber(cur)
if not rem or rem <= 0 then
  return {0, 0}
end
local nextRem = redis.call("DECR", KEYS[1])
return {1, nextRem}
`;

const ATOMIC_RELEASE_IF_EXISTS_LUA = `
if redis.call("EXISTS", KEYS[1]) == 1 then
  return redis.call("INCR", KEYS[1])
end
return 0
`;

async function listActiveProcessingKeys(indexKey: string, prefix: string): Promise<string[]> {
  const client = redisConnection as any;
  const collected = new Set<string>();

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
        if (typeof k === "string" && k.length > 0) collected.add(k);
      }
    } while (cursor !== "0" && iterations < 10);
  } else if (typeof client.smembers === "function") {
    const members = await client.smembers(indexKey);
    if (Array.isArray(members)) {
      for (const k of members) {
        if (typeof k === "string" && k.length > 0) collected.add(k);
      }
    }
  } else {
    return [];
  }

  const valid: string[] = [];
  const stale: string[] = [];
  for (const key of collected) {
    if (!key.startsWith(prefix)) {
      stale.push(key);
    } else {
      valid.push(key);
    }
  }

  if (stale.length > 0 && typeof client.srem === "function") {
    client.srem(indexKey, ...stale).catch(() => {});
  }
  return valid;
}

async function getInFlightProcessingCount(adId: string): Promise<number> {
  const client = redisConnection as any;
  const targetKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_IMPRESSIONS, adId);
  let total = 0;
  for (const baseKey of targetKeys) {
    const indexKey = getProcessingIndexKey(baseKey);
    const prefix = `${baseKey}:processing:`;
    try {
      const keys = await listActiveProcessingKeys(indexKey, prefix);
      if (keys.length === 0) continue;

      const staleKeys: string[] = [];
      const results = await Promise.all(
        keys.map(async (k) => {
          const raw = await client.hget(k, adId).catch(() => "0");
          if (raw === null && typeof client.exists === "function") {
            const exists = await client.exists(k).catch(() => 1);
            if (Number(exists) === 0) {
              staleKeys.push(k);
            }
            return 0;
          }
          return Math.max(0, Number(raw || 0));
        })
      );
      for (const c of results) {
        total += c;
      }
      if (staleKeys.length > 0 && typeof client.srem === "function") {
        client.srem(indexKey, ...staleKeys).catch(() => {});
      }
    } catch {}
  }
  return total;
}

/**
 * Atomically reserves 1 paid impression slot in Redis BEFORE allowing `p_skip_ad_counter: true` (C-05).
 * Prevents concurrent earn claims from overshooting a campaign's purchased impression budget.
 */
export async function reserveAdBudgetSlot(adId: string): Promise<{
  reserved: boolean;
  exhausted: boolean;
  fallbackToDbCounter: boolean;
}> {
  if (!adId || !isRedisAvailable() || typeof (redisConnection as any).eval !== "function") {
    return { reserved: false, exhausted: false, fallbackToDbCounter: true };
  }

  const budgetKey = `${REDIS_BUDGET_PREFIX}${adId}`;
  try {
    let res = (await (redisConnection as any).eval(ATOMIC_RESERVE_BUDGET_LUA, 1, budgetKey)) as [
      number,
      number,
    ];

    // Lazy-initialize remaining budget key from DB once per 30m TTL using SET NX
    // accounting for BOTH active buffer AND in-flight :processing:* batches
    if (Array.isArray(res) && Number(res[0]) === -1) {
      const { data: adRow } = await supabaseAdmin
        .from("addsactive")
        .select("impressions, impression_count, is_admin_post, completed_at, is_paused")
        .eq("id", adId)
        .maybeSingle();

      if (!adRow || adRow.completed_at || adRow.is_paused === true) {
        return { reserved: false, exhausted: true, fallbackToDbCounter: false };
      }
      if (adRow.is_admin_post || Number(adRow.impressions || 0) <= 0) {
        return { reserved: false, exhausted: false, fallbackToDbCounter: true };
      }

      const impReadKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_IMPRESSIONS, adId);
      const [bufferedRaws, inFlightCount] = await Promise.all([
        Promise.all(impReadKeys.map((k) => redisConnection.hget(k, adId).catch(() => "0"))),
        getInFlightProcessingCount(adId),
      ]);
      const bufferedCount = bufferedRaws.reduce((sum, raw) => sum + Math.max(0, Number(raw || 0)), 0);
      const remaining = Math.max(
        0,
        Number(adRow.impressions || 0) -
          (Number(adRow.impression_count || 0) + bufferedCount + inFlightCount)
      );

      await redisConnection.set(budgetKey, String(remaining), "EX", 1800, "NX").catch(() => null);
      res = (await (redisConnection as any).eval(ATOMIC_RESERVE_BUDGET_LUA, 1, budgetKey)) as [
        number,
        number,
      ];
    }

    if (Array.isArray(res)) {
      const status = Number(res[0]);
      if (status === 1) {
        return { reserved: true, exhausted: false, fallbackToDbCounter: false };
      }
      if (status === 0) {
        return { reserved: false, exhausted: true, fallbackToDbCounter: false };
      }
    }
  } catch {
    // Fall back to authoritative Postgres row counter if Redis fails mid-flight
  }

  return { reserved: false, exhausted: false, fallbackToDbCounter: true };
}

/**
 * Releases a previously reserved Redis impression slot if the downstream DB claim is rejected.
 * Uses atomic Lua EXISTS+INCR so it NEVER creates a TTL-less key "1" if the key expired mid-flight.
 */
export async function releaseAdBudgetSlot(adId: string): Promise<void> {
  if (!adId || !isRedisAvailable()) return;
  const budgetKey = `${REDIS_BUDGET_PREFIX}${adId}`;
  try {
    if (typeof (redisConnection as any).eval === "function") {
      await (redisConnection as any).eval(ATOMIC_RELEASE_IF_EXISTS_LUA, 1, budgetKey);
    }
  } catch {}
}

/**
 * Invalidates the cached Redis remaining impression budget (`ad:budget_rem:${adId}`)
 * and negative unavailability marker (`ad:unavailable:${adId}`) so boosts,
 * continuations, budget edits, or reactivations resume delivery immediately instead
 * of waiting for the 30-minute TTL to expire.
 * Safe against concurrent reservations because the next `reserveAdBudgetSlot` call
 * re-seeds from Postgres minus active & in-flight buffers via SET NX.
 */
export async function invalidateAdBudgetCache(adId: string): Promise<void> {
  if (!adId || !isRedisAvailable()) return;
  const idStr = String(adId).trim();
  if (!idStr) return;
  try {
    await deleteRedisKeysClusterSafe(redisConnection, [
      `${REDIS_BUDGET_PREFIX}${idStr}`,
      `ad:unavailable:${idStr}`,
    ]);
  } catch {}
}
