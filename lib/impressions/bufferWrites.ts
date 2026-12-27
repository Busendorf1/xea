import redisConnection from "../redis";
import supabaseAdmin from "../utils/dbAdmin";
import {
  CanonicalClickType,
  CLICK_BUFFER_REDIS_KEYS,
  CLICK_TYPE_TO_COLUMN,
  isRedisAvailable,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_ADDS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
  REDIS_KEY_POLL_VOTES,
  REDIS_KEY_USER_AD_IMPRESSIONS,
  REDIS_KEY_USER_CLICK_PROGRESS,
  resolveBufferShardKey,
} from "./constants";

/**
 * Record an ad view asynchronously in Redis (Sub-millisecond latency).
 */
export async function bufferAdImpression(adId: string, count: number = 1): Promise<void> {
  if (count <= 0) return;
  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(resolveBufferShardKey(REDIS_KEY_IMPRESSIONS, adId), adId, count);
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
    const { data: currentAd, error: fetchErr } = await supabaseAdmin
      .from("addsactive")
      .select("impression_count")
      .eq("id", adId)
      .maybeSingle();
    if (fetchErr) {
      throw fetchErr;
    }
    if (currentAd) {
      const { error: updateErr } = await supabaseAdmin
        .from("addsactive")
        .update({ impression_count: Number(currentAd.impression_count || 0) + count })
        .eq("id", adId);
      if (updateErr) {
        throw updateErr;
      }
    }
  }
}

/**
 * Record a separate mutual target view asynchronously in Redis (`buffer:ad_mutual_impressions`).
 * NEVER touches paid `impression_count` or campaign completion state.
 */
export async function bufferAdMutualImpression(adId: string, count: number = 1): Promise<void> {
  if (!adId || count <= 0) return;
  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(resolveBufferShardKey(REDIS_KEY_MUTUAL_IMPRESSIONS, adId), adId, count);
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis mutual impression buffer fallback to direct DB:", e);
  }

  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_bulk", {
      p_ad_id: adId,
      p_delta: count,
    });
    if (!rpcOut?.error) return;
  } catch {}

  const { data: currentAd, error: fetchErr } = await supabaseAdmin
    .from("addsactive")
    .select("mutual_impression_count, mutual_targets")
    .eq("id", adId)
    .maybeSingle();
  if (fetchErr) {
    throw fetchErr;
  }
  if (currentAd) {
    const cap = Array.isArray((currentAd as any).mutual_targets)
      ? (currentAd as any).mutual_targets.length
      : 0;
    const rawNext = Number((currentAd as any).mutual_impression_count || 0) + count;
    const nextCount = cap > 0 ? Math.min(cap, rawNext) : rawNext;
    const { error: updateErr } = await supabaseAdmin
      .from("addsactive")
      .update({ mutual_impression_count: nextCount })
      .eq("id", adId);
    if (updateErr) {
      throw updateErr;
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
      await redisConnection.hincrby(resolveBufferShardKey(redisKey, adId), adId, 1);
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
      const field = `${cleanAdId}:${safeOpt}`;
      await redisConnection.hincrby(resolveBufferShardKey(REDIS_KEY_POLL_VOTES, field), field, safeCount);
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
      await redisConnection.hincrby(resolveBufferShardKey(REDIS_KEY_MUTUAL_ADDS, cleanAdId), cleanAdId, safeCount);
      return true;
    }
  } catch (e) {
    console.warn("⚠️ Redis mutual add buffer fallback:", e);
  }
  return false;
}

/**
 * Buffers a per-user `(ad_id, user_email)` view delta into `buffer:{user_ad_impressions}`.
 * Throws on Redis failure so callers preserve Rec #6 fail-closed rollback guarantees.
 */
export async function bufferUserAdImpression(
  adId: string,
  userEmail: string,
  count: number = 1
): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(userEmail || "").toLowerCase().trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanAdId || !cleanEmail || safeCount <= 0) return;
  const field = `${cleanAdId}|${cleanEmail}`;
  await redisConnection.hincrby(
    resolveBufferShardKey(REDIS_KEY_USER_AD_IMPRESSIONS, field),
    field,
    safeCount
  );
}

/**
 * Buffers a per-user `monetization_clicks` progress delta into `buffer:{user_click_progress}`.
 * Throws on Redis failure so callers can safely fall back to direct DB RPC.
 */
export async function bufferUserClickProgress(
  email: string,
  count: number = 1
): Promise<void> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanEmail || safeCount <= 0) return;
  await redisConnection.hincrby(
    resolveBufferShardKey(REDIS_KEY_USER_CLICK_PROGRESS, cleanEmail),
    cleanEmail,
    safeCount
  );
}
