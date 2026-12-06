import redisConnection from "../redis";
import supabaseAdmin from "../utils/dbAdmin";
import {
  CanonicalClickType,
  CLICK_BUFFER_REDIS_KEYS,
  CLICK_TYPE_TO_COLUMN,
  isRedisAvailable,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_ADDS,
  REDIS_KEY_POLL_VOTES,
} from "./constants";

/**
 * Record an ad view asynchronously in Redis (Sub-millisecond latency).
 */
export async function bufferAdImpression(adId: string, count: number = 1): Promise<void> {
  if (count <= 0) return;
  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(REDIS_KEY_IMPRESSIONS, adId, count);
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis impression buffer fallback to direct DB:", e);
  }

  // Fallback to direct DB update if Redis is unavailable
  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", { p_ad_id: adId, p_count: count });
    if (rpcOut?.error) {
      const retryOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", { p_ad_id: adId, p_delta: count });
      if (retryOut?.error) {
        throw retryOut.error;
      }
    }
  } catch (_e) {
    const { data: currentAd } = await supabaseAdmin
      .from("addsactive")
      .select("impression_count")
      .eq("id", adId)
      .maybeSingle();
    if (currentAd) {
      await supabaseAdmin
        .from("addsactive")
        .update({ impression_count: Number(currentAd.impression_count || 0) + count })
        .eq("id", adId);
    }
  }
}

/**
 * Record an ad click asynchronously in Redis (with direct DB fallback when Redis is degraded/cooldown).
 */
export async function bufferAdClick(adId: string, clickType: CanonicalClickType): Promise<void> {
  const redisKey = CLICK_BUFFER_REDIS_KEYS[clickType];
  if (!redisKey) return;

  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(redisKey, adId, 1);
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis click buffer fallback to direct DB:", e);
  }

  // Direct DB fallback when Redis is unavailable or in quota cooldown
  try {
    const { error: rpcErr } = await supabaseAdmin.rpc("increment_ad_clicks_bulk", {
      p_ad_id: adId,
      p_click_type: clickType,
      p_count: 1,
    });
    if (rpcErr) {
      const col = CLICK_TYPE_TO_COLUMN[clickType];
      if (col) {
        const { data: adRow } = await supabaseAdmin
          .from("addsactive")
          .select(`id, ${col}`)
          .eq("id", adId)
          .maybeSingle();
        if (adRow) {
          await supabaseAdmin
            .from("addsactive")
            .update({ [col]: Number((adRow as any)[col] || 0) + 1 })
            .eq("id", adId);
        }
      }
    }
  } catch (dbErr) {
    console.warn("⚠️ Direct DB click fallback notice:", dbErr);
  }
}

/**
 * Buffer poll vote counts in Redis (`buffer:ad_poll_votes` with field `<adId>:<optionIndex>`)
 * when Redis is ready (even on VERCEL === "1").
 */
export async function bufferAdPollVote(
  adId: string,
  optionIndex: number,
  count: number = 1
): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  const safeOpt = Math.floor(Number(optionIndex));
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanAdId || !Number.isInteger(safeOpt) || safeOpt < 0 || safeOpt >= 5 || safeCount <= 0) {
    return false;
  }
  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      await redisConnection.hincrby(REDIS_KEY_POLL_VOTES, `${cleanAdId}:${safeOpt}`, safeCount);
      return true;
    }
  } catch (e) {
    console.warn("⚠️ Redis poll vote buffer fallback:", e);
  }
  return false;
}

/**
 * Buffer mutual_adds_count increments in Redis (`buffer:ad_mutual_adds`)
 * when Redis is ready (even on VERCEL === "1").
 */
export async function bufferAdMutualAdd(adId: string, count: number = 1): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanAdId || safeCount <= 0) return false;
  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      await redisConnection.hincrby(REDIS_KEY_MUTUAL_ADDS, cleanAdId, safeCount);
      return true;
    }
  } catch (e) {
    console.warn("⚠️ Redis mutual add buffer fallback:", e);
  }
  return false;
}
