import {
  getAllCategoryBidZsetKeys,
  getCategoryBidZsetKey,
  resolveBidZsetCategory,
} from "../feed/categoryPoolKeys";

export interface SyncBiddedAdParams {
  adId: string;
  userEmail: string;
  adType?: string | null;
  industry?: unknown;
  costPerImpression?: number | string | null;
  bidPrice?: number | string | null;
  isBidded?: boolean | null;
  isAdminPost?: boolean | null;
}

export interface SyncBiddedAdOptions {
  redis?: any;
  isRedisReady?: () => boolean;
}

async function removeAdFromBidZsets(
  redis: any,
  ready: boolean,
  adId: string,
  keepKey?: string
): Promise<void> {
  if (!redis || !ready) return;
  const idStr = String(adId);
  const keysToRemove = getAllCategoryBidZsetKeys().filter((k) => k !== keepKey);
  try {
    if (typeof redis.pipeline === "function") {
      const pipe = redis.pipeline();
      if (typeof pipe?.zrem === "function") {
        for (const k of keysToRemove) {
          pipe.zrem(k, idStr);
        }
        if (!keepKey && typeof pipe?.del === "function") {
          pipe.del("attention:market_rates");
        }
        await pipe.exec().catch(() => {});
        return;
      }
    }
    if (typeof redis.zrem === "function") {
      const tasks: Promise<unknown>[] = keysToRemove.map((k) =>
        Promise.resolve(redis.zrem(k, idStr)).catch(() => {})
      );
      if (!keepKey && typeof redis.del === "function") {
        tasks.push(Promise.resolve(redis.del("attention:market_rates")).catch(() => {}));
      }
      await Promise.allSettled(tasks);
    }
  } catch (redisErr) {
    console.warn("⚠️ Redis bid ZSET cleanup warning:", redisErr);
  }
}

/**
 * Resolves the authoritative priority bid rate and keeps `bidded_ads` + per-category
 * Redis `bids:zset:${category}` in sync whenever a bidded campaign is activated, boosted,
 * resumed, demoted, or moved across categories.
 */
export async function syncBiddedAdActivation(
  supabaseAdmin: any,
  params: SyncBiddedAdParams,
  options: SyncBiddedAdOptions = {}
): Promise<{ synced: boolean; industry: string; bidPrice: number }> {
  const bidRate = Number(params.bidPrice || params.costPerImpression || 0);
  const isBidded =
    !params.isAdminPost &&
    Boolean(params.isBidded) &&
    Number.isFinite(bidRate) &&
    bidRate > 0;

  const industry = resolveBidZsetCategory(params.adType, params.industry, params.isAdminPost);
  const emailLower = String(params.userEmail || "").toLowerCase().trim();
  const redis = options.redis;
  const ready = options.isRedisReady ? options.isRedisReady() : Boolean(redis);

  if (!params.adId) {
    return { synced: false, industry, bidPrice: 0 };
  }

  // Demotion cleanup: remove stale bidded_ads rows and all category bids:zset:* entries
  if (!isBidded) {
    try {
      let deletedViaRpc = false;
      let shouldFallbackDelete = typeof supabaseAdmin?.rpc !== "function";
      if (!shouldFallbackDelete) {
        const rpcRes = await supabaseAdmin.rpc("upsert_bidded_ad_atomic", {
          p_ad_id: params.adId,
          p_user_email: emailLower,
          p_industry: industry,
          p_bid_price: 0,
          p_is_active: false,
        });
        const rpcErr = rpcRes?.error;
        if (!rpcErr) {
          deletedViaRpc = true;
        } else {
          const errCode = String(rpcErr?.code || "");
          const errMsg = String(rpcErr?.message || "");
          const isMissingRpc =
            /^(42883|PGRST202)$/i.test(errCode) ||
            /(?:could not find the function\b[^\n]*upsert_bidded_ad_atomic\b|function\s+(?:public\.)?upsert_bidded_ad_atomic\b[^\n]*does not exist|undefined function)/i.test(errMsg);
          if (isMissingRpc) {
            shouldFallbackDelete = true;
          } else {
            console.warn("⚠️ bidded_ads atomic demotion warning:", rpcErr);
          }
        }
      }
      if (!deletedViaRpc && shouldFallbackDelete && typeof supabaseAdmin?.from === "function") {
        const delChain = supabaseAdmin.from("bidded_ads").delete().eq("ad_id", params.adId);
        const delRes = await delChain;
        if (delRes?.error) {
          console.warn("⚠️ bidded_ads demotion delete warning:", delRes.error);
        }
      }
    } catch (dbErr) {
      console.warn("⚠️ bidded_ads demotion error:", dbErr);
    }

    await removeAdFromBidZsets(redis, ready, params.adId);
    return { synced: false, industry, bidPrice: 0 };
  }

  try {
    let usedAtomicRpc = false;
    let shouldFallbackToInsertFirst = typeof supabaseAdmin?.rpc !== "function";

    if (!shouldFallbackToInsertFirst) {
      const rpcRes = await supabaseAdmin.rpc("upsert_bidded_ad_atomic", {
        p_ad_id: params.adId,
        p_user_email: emailLower,
        p_industry: industry,
        p_bid_price: bidRate,
        p_is_active: true,
      });
      const rpcErr = rpcRes?.error;
      if (!rpcErr) {
        usedAtomicRpc = true;
      } else {
        const errCode = String(rpcErr?.code || "");
        const errMsg = String(rpcErr?.message || "");
        const isMissingRpc =
          /^(42883|PGRST202)$/i.test(errCode) ||
          /(?:could not find the function\b[^\n]*upsert_bidded_ad_atomic\b|function\s+(?:public\.)?upsert_bidded_ad_atomic\b[^\n]*does not exist|undefined function)/i.test(errMsg);
        if (isMissingRpc) {
          shouldFallbackToInsertFirst = true;
        } else {
          console.warn("⚠️ bidded_ads atomic sync warning:", rpcErr);
        }
      }
    }

    // Pre-migration fallback only (when upsert_bidded_ad_atomic is not yet deployed):
    // insert the new row FIRST so a failed write never wipes an existing live bid,
    // then prune older duplicate rows for this ad_id only if we received the new row id.
    if (!usedAtomicRpc && shouldFallbackToInsertFirst) {
      const insertChain = supabaseAdmin.from("bidded_ads").insert({
        ad_id: params.adId,
        user_email: emailLower,
        industry,
        bid_price: bidRate,
        is_active: true,
      });
      const insertRes =
        typeof insertChain?.select === "function"
          ? await insertChain.select("id").maybeSingle()
          : await insertChain;
      if (insertRes?.error) {
        console.warn("⚠️ bidded_ads sync warning:", insertRes.error);
      } else {
        const insertedId = insertRes?.data?.id ?? (Array.isArray(insertRes?.data) ? insertRes.data[0]?.id : undefined);
        if (insertedId) {
          const delBase = supabaseAdmin.from("bidded_ads").delete().eq("ad_id", params.adId);
          if (typeof delBase?.neq === "function") {
            const { error: cleanupErr } = await delBase.neq("id", insertedId);
            if (cleanupErr) {
              console.warn("⚠️ bidded_ads dedup cleanup warning:", cleanupErr);
            }
          }
        }
      }
    }
  } catch (dbErr) {
    console.warn("⚠️ bidded_ads sync error:", dbErr);
  }

  if (redis && ready) {
    const targetBidKey = getCategoryBidZsetKey(industry);
    await removeAdFromBidZsets(redis, ready, params.adId, targetBidKey);
    try {
      await Promise.allSettled([
        typeof redis.zadd === "function"
          ? redis.zadd(targetBidKey, bidRate, String(params.adId))
          : Promise.resolve(),
        typeof redis.del === "function"
          ? redis.del("attention:market_rates")
          : Promise.resolve(),
      ]);
    } catch (redisErr) {
      console.warn("⚠️ Redis ZSET sync warning:", redisErr);
    }
  }

  return { synced: true, industry, bidPrice: bidRate };
}
