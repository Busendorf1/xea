import redisConnection from "../redis";
import supabaseAdmin from "../utils/dbAdmin";
import { invalidateCachedUserCampaigns } from "../utils/cache";
import {
  addL1InFlightClicks,
  addL1InFlightMutualSeen,
  addL1InFlightSeen,
  CanonicalClickType,
  CLICK_TYPE_TO_COLUMN,
  COALESCE_WINDOW_MS,
  isRedisAvailable,
  l1ActiveClickFlushers,
  l1ActiveMutualSeenFlushers,
  l1ActiveSeenFlushers,
  l1ClickOwnerEmails,
  l1LastKnownImpCount,
  l1LastKnownMutualImpCount,
  l1PendingClicks,
  l1PendingMutualSeen,
  l1PendingSeen,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
  removeL1InFlightClicks,
  removeL1InFlightMutualSeen,
  removeL1InFlightSeen,
  setL1LastKnownImpCount,
  setL1LastKnownMutualImpCount,
} from "./constants";
import { recordL1UserAdImpression } from "./l1UserCache";
import { bufferAdClick, bufferAdImpression, bufferAdMutualImpression } from "./bufferWrites";

const OWNER_CAMPAIGN_INVALIDATE_MIN_INTERVAL_MS = 15_000;
const MAX_OWNER_INVALIDATE_ENTRIES = 5_000;
const l1OwnerInvalidatedAt = new Map<string, number>();

function invalidateOwnerCampaignsThrottled(ownerEmail?: string | null): void {
  const key = String(ownerEmail || "").toLowerCase().trim();
  if (!key) return;
  const now = Date.now();
  const last = l1OwnerInvalidatedAt.get(key) || 0;
  if (now - last < OWNER_CAMPAIGN_INVALIDATE_MIN_INTERVAL_MS) return;
  if (!l1OwnerInvalidatedAt.has(key) && l1OwnerInvalidatedAt.size >= MAX_OWNER_INVALIDATE_ENTRIES) {
    const oldest = l1OwnerInvalidatedAt.keys().next().value;
    if (oldest !== undefined) l1OwnerInvalidatedAt.delete(oldest);
  }
  l1OwnerInvalidatedAt.set(key, now);
  invalidateCachedUserCampaigns(key).catch(() => {});
}

async function drainMutualSeenBufferForAd(adId: string): Promise<number | undefined> {
  const batch = l1PendingMutualSeen.get(adId);
  if (!batch || batch.delta <= 0) return l1LastKnownMutualImpCount.get(adId)?.count;
  l1PendingMutualSeen.delete(adId);
  addL1InFlightMutualSeen(adId, batch.delta);

  try {
    const updatedCount = await applyBatchedMutualSeenDeltaToAd(
      adId,
      batch.delta,
      batch.adOwnerEmail
    );
    if (typeof updatedCount === "number") {
      setL1LastKnownMutualImpCount(adId, updatedCount);
    }
    return updatedCount;
  } finally {
    removeL1InFlightMutualSeen(adId, batch.delta);
  }
}

async function drainSeenBufferForAd(adId: string): Promise<number | undefined> {
  const batch = l1PendingSeen.get(adId);
  if (!batch || batch.delta <= 0) return l1LastKnownImpCount.get(adId)?.count;
  l1PendingSeen.delete(adId);
  addL1InFlightSeen(adId, batch.delta);

  try {
    const updatedCount = await applyBatchedSeenDeltaToAd(
      adId,
      batch.delta,
      Boolean(batch.isPlatformPost),
      batch.adOwnerEmail
    );
    if (typeof updatedCount === "number") {
      setL1LastKnownImpCount(adId, updatedCount);
    }
    return updatedCount;
  } finally {
    removeL1InFlightSeen(adId, batch.delta);
  }
}

/**
 * Coalesces high-concurrency non-monetized Seen increments on the same adId so a viral ad
 * watched by 50,000 simultaneous users never causes PostgreSQL row-lock contention on addsactive.
 * - First view on an idle ad executes immediately (0ms latency) and opens a 1.5s hot-row shield.
 * - Concurrent views arriving during the 1.5s window record their user-level ad_impressions row
 *   (zero cross-user contention) and coalesce their addsactive.impression_count increment into 1 batch UPDATE.
 */
export async function recordCoalescedAdSeen(
  adId: string,
  emailKey: string,
  meta: {
    userCap: number;
    isPlatformPost: boolean;
    isMutualView?: boolean;
    adOwnerEmail?: string | null;
    dbImpressionsTarget?: number;
    dbImpressionCount?: number;
    dbMutualImpressionCount?: number;
    dbMutualTargetCount?: number;
    markSeenAds?: boolean;
  }
): Promise<number | undefined> {
  const nowIso = new Date().toISOString();
  const isMutualView = Boolean(meta.isMutualView);
  recordL1UserAdImpression(emailKey, adId, { nowIso });

  const redisAvailable = isRedisAvailable();

  // Synchronize Redis per-user frequency hashes AND buffer ad impression write-behind
  // (enabled even when VERCEL === "1" whenever Redis is ready)
  if (redisAvailable) {
    const todayUtc = nowIso.slice(0, 10);
    try {
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = redisConnection.pipeline();
        pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
        pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
        pipe.hincrby(`user:freq:${emailKey}:${todayUtc}`, adId, 1);
        pipe.expire(`user:freq:${emailKey}:${todayUtc}`, 86400 * 2);
        pipe.hincrby(`user:pacing:${emailKey}:${todayUtc}`, adId, 1);
        pipe.expire(`user:pacing:${emailKey}:${todayUtc}`, 86400);
        pipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
        pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 30);
        if (meta.markSeenAds) {
          pipe.sadd(`seen:ads:${emailKey}`, adId);
          pipe.expire(`seen:ads:${emailKey}`, 86400 * 30);
        }
        pipe.hincrby(isMutualView ? REDIS_KEY_MUTUAL_IMPRESSIONS : REDIS_KEY_IMPRESSIONS, adId, 1);
        await pipe.exec().catch(() => {});
      } else if (isMutualView) {
        await bufferAdMutualImpression(adId, 1).catch(() => {});
      } else {
        await bufferAdImpression(adId, 1).catch(() => {});
      }
    } catch {}
  }

  // Record user-level ad_impressions row asynchronously / concurrently (isolated per user, no hot-row lock)
  const userImpPromise = (async () => {
    try {
      const { error } = await supabaseAdmin.rpc("record_user_ad_impression_atomic", {
        p_ad_id: adId,
        p_user_email: emailKey,
      });
      if (error) {
        const { data: existingImp } = await supabaseAdmin
          .from("ad_impressions")
          .select("id, view_count, today_view_count, last_viewed_at")
          .eq("ad_id", adId)
          .eq("user_email", emailKey)
          .maybeSingle();

        const todayUtc = nowIso.slice(0, 10);
        const existingViews = existingImp ? Number(existingImp.view_count || 0) : 0;
        if (existingImp?.id) {
          const impLastDate = existingImp.last_viewed_at
            ? String(existingImp.last_viewed_at).slice(0, 10)
            : "";
          const nextTodayViews =
            impLastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
          await supabaseAdmin
            .from("ad_impressions")
            .update({
              view_count: existingViews + 1,
              today_view_count: nextTodayViews,
              last_viewed_at: nowIso,
            })
            .eq("id", existingImp.id);
        } else {
          await supabaseAdmin.from("ad_impressions").insert({
            ad_id: adId,
            user_email: emailKey,
            view_count: 1,
            today_view_count: 1,
            last_viewed_at: nowIso,
          });
        }
      }
    } catch {}
  })();

  if (redisAvailable) {
    // Redis atomic frequency counters & impression write-behind buffer are already updated synchronously above.
    // Fire the user-level Postgres upsert asynchronously so /api/seen never blocks on DB latency.
    void userImpPromise.catch(() => {});
    if (isMutualView) {
      const baseKnown =
        l1LastKnownMutualImpCount.get(adId)?.count ?? meta.dbMutualImpressionCount ?? 0;
      const cap = meta.dbMutualTargetCount ?? 0;
      const optimisticMutualCount = cap > 0 ? Math.min(cap, baseKnown + 1) : baseKnown + 1;
      setL1LastKnownMutualImpCount(adId, optimisticMutualCount);
      if (meta.adOwnerEmail) {
        invalidateOwnerCampaignsThrottled(meta.adOwnerEmail);
      }
      return optimisticMutualCount;
    }
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const optimisticCount = baseKnown + 1;
    setL1LastKnownImpCount(adId, optimisticCount);
    if (meta.adOwnerEmail) {
      invalidateOwnerCampaignsThrottled(meta.adOwnerEmail);
    }
    return optimisticCount;
  }

  // Fallback to L1 hot-row coalescer only when Redis is offline/unavailable
  if (isMutualView) {
    const existingMutualBatch = l1PendingMutualSeen.get(adId);
    if (existingMutualBatch) {
      existingMutualBatch.delta += 1;
      if (meta.adOwnerEmail && !existingMutualBatch.adOwnerEmail) {
        existingMutualBatch.adOwnerEmail = meta.adOwnerEmail;
      }
    } else {
      if (l1PendingMutualSeen.size >= 5000) {
        const oldest = l1PendingMutualSeen.keys().next().value;
        if (oldest !== undefined) l1PendingMutualSeen.delete(oldest);
      }
      l1PendingMutualSeen.set(adId, {
        delta: 1,
        adOwnerEmail: meta.adOwnerEmail,
        isPlatformPost: false,
      });
    }

    if (l1ActiveMutualSeenFlushers.has(adId)) {
      await userImpPromise;
      const baseKnown =
        l1LastKnownMutualImpCount.get(adId)?.count ?? meta.dbMutualImpressionCount ?? 0;
      const pendingDelta = l1PendingMutualSeen.get(adId)?.delta ?? 0;
      return baseKnown + pendingDelta;
    }

    l1ActiveMutualSeenFlushers.add(adId);
    try {
      const [, flushedMutualCount] = await Promise.all([
        userImpPromise,
        drainMutualSeenBufferForAd(adId),
      ]);
      if (process.env.VERCEL === "1") {
        l1ActiveMutualSeenFlushers.delete(adId);
      } else {
        setTimeout(async () => {
          try {
            if (l1PendingMutualSeen.has(adId)) {
              await drainMutualSeenBufferForAd(adId);
            }
          } finally {
            l1ActiveMutualSeenFlushers.delete(adId);
          }
        }, COALESCE_WINDOW_MS);
      }
      return flushedMutualCount;
    } catch (err) {
      l1ActiveMutualSeenFlushers.delete(adId);
      console.warn("⚠️ Fallback mutual seen record error:", err);
      return undefined;
    }
  }
  const existingBatch = l1PendingSeen.get(adId);
  if (existingBatch) {
    existingBatch.delta += 1;
    if (meta.adOwnerEmail && !existingBatch.adOwnerEmail) {
      existingBatch.adOwnerEmail = meta.adOwnerEmail;
    }
    existingBatch.isPlatformPost = existingBatch.isPlatformPost || meta.isPlatformPost;
  } else {
    if (l1PendingSeen.size >= 5000) {
      const oldest = l1PendingSeen.keys().next().value;
      if (oldest !== undefined) l1PendingSeen.delete(oldest);
    }
    l1PendingSeen.set(adId, {
      delta: 1,
      adOwnerEmail: meta.adOwnerEmail,
      isPlatformPost: meta.isPlatformPost,
    });
  }

  // If another request is already flushing/shielding this hot adId, return optimistic count in 0ms!
  if (l1ActiveSeenFlushers.has(adId)) {
    await userImpPromise;
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const pendingDelta = l1PendingSeen.get(adId)?.delta ?? 0;
    return baseKnown + pendingDelta;
  }

  l1ActiveSeenFlushers.add(adId);
  try {
    const [, flushedCount] = await Promise.all([userImpPromise, drainSeenBufferForAd(adId)]);
    if (process.env.VERCEL === "1") {
      // Serverless lambdas freeze immediately after response; never leave unflushed deltas on a deferred timer
      l1ActiveSeenFlushers.delete(adId);
    } else {
      setTimeout(async () => {
        try {
          if (l1PendingSeen.has(adId)) {
            await drainSeenBufferForAd(adId);
          }
        } finally {
          l1ActiveSeenFlushers.delete(adId);
        }
      }, COALESCE_WINDOW_MS);
    }
    return flushedCount;
  } catch (err) {
    l1ActiveSeenFlushers.delete(adId);
    console.warn("⚠️ Fallback seen record error:", err);
    return undefined;
  }
}

async function applyBatchedMutualSeenDeltaToAd(
  adId: string,
  delta: number,
  adOwnerEmail?: string | null
): Promise<number | undefined> {
  if (delta <= 0) return undefined;

  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_mutual_impressions_bulk", {
      p_ad_id: adId,
      p_delta: delta,
    });
    if (!rpcOut?.error && rpcOut?.data) {
      const row = Array.isArray(rpcOut.data) ? rpcOut.data[0] : rpcOut.data;
      const newCount = Number((row as any)?.new_mutual_impression_count ?? 0);
      if (adOwnerEmail) {
        invalidateOwnerCampaignsThrottled(adOwnerEmail);
      }
      return newCount;
    }
  } catch {}

  let targetTable: "addsactive" | "completed_ads" | "adds" = "addsactive";
  let targetRow: any = null;

  const { data: liveAd } = await supabaseAdmin
    .from("addsactive")
    .select("mutual_impression_count, mutual_targets, user_email")
    .eq("id", adId)
    .maybeSingle();

  if (liveAd) {
    targetRow = liveAd;
    targetTable = "addsactive";
  } else {
    const { data: compAd } = await supabaseAdmin
      .from("completed_ads")
      .select("mutual_impression_count, mutual_targets, user_email")
      .eq("id", adId)
      .maybeSingle();
    if (compAd) {
      targetRow = compAd;
      targetTable = "completed_ads";
    }
  }

  if (!targetRow) return undefined;

  const cap = Array.isArray(targetRow.mutual_targets) ? targetRow.mutual_targets.length : 0;
  const rawNext = Number(targetRow.mutual_impression_count || 0) + delta;
  const nextMutualCount = cap > 0 ? Math.min(cap, rawNext) : rawNext;
  const resolvedOwner = adOwnerEmail || targetRow.user_email || null;

  await supabaseAdmin
    .from(targetTable)
    .update({ mutual_impression_count: nextMutualCount })
    .eq("id", adId);

  if (targetTable === "addsactive") {
    supabaseAdmin
      .from("adds")
      .update({ mutual_impression_count: nextMutualCount })
      .eq("id", adId)
      .then(() => {}, () => {});
  }

  if (resolvedOwner) {
    invalidateOwnerCampaignsThrottled(resolvedOwner);
  }

  return nextMutualCount;
}

async function applyBatchedSeenDeltaToAd(
  adId: string,
  delta: number,
  isPlatformPost: boolean,
  adOwnerEmail?: string | null
): Promise<number | undefined> {
  if (delta <= 0) return undefined;

  // Prefer atomic PostgreSQL sharded increment RPC (handles concurrent flushes, daily rollover & archival)
  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
      p_ad_id: adId,
      p_count: delta,
    });
    if (!rpcOut?.error && rpcOut?.data) {
      const row = Array.isArray(rpcOut.data) ? rpcOut.data[0] : rpcOut.data;
      const newCount = Number((row as any)?.new_impression_count ?? 0);
      const isExhausted = Boolean((row as any)?.is_exhausted);
      if (isExhausted) {
        try {
          const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
          evictAdFromL1FeedCaches(adId);
        } catch {}
        if (isRedisAvailable()) {
          redisConnection
            .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
            .catch(() => {});
        }
      }
      if (adOwnerEmail) {
        invalidateOwnerCampaignsThrottled(adOwnerEmail);
      }
      return newCount;
    }
  } catch {}

  const nowIso = new Date().toISOString();

  let targetTable = "addsactive";
  let targetRow: any = null;

  const { data: liveAd } = await supabaseAdmin
    .from("addsactive")
    .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
    .eq("id", adId)
    .maybeSingle();

  if (liveAd) {
    targetRow = liveAd;
    targetTable = "addsactive";
  } else {
    const { data: addsRow } = await supabaseAdmin
      .from("adds")
      .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
      .eq("id", adId)
      .maybeSingle();
    if (addsRow) {
      targetRow = addsRow;
      targetTable = "adds";
    }
  }

  if (!targetRow) return undefined;

  const todayUtc = nowIso.slice(0, 10);
  const currentImpCount = Number(targetRow.impression_count || 0);
  const targetImps = Number(targetRow.impressions || 0);
  const resolvedOwner = adOwnerEmail || targetRow.user_email || null;
  const nextImpCount = currentImpCount + delta;
  const prevResetDate = targetRow.last_reset_date ? String(targetRow.last_reset_date).slice(0, 10) : "";
  const nextDailyImpCount =
    prevResetDate === todayUtc ? Number(targetRow.daily_impression_count || 0) + delta : delta;
  const isNowExhausted = !isPlatformPost && targetImps > 0 && nextImpCount >= targetImps;
  const completedIso = isNowExhausted ? nowIso : null;

  const { data: updatedAdRow } = await supabaseAdmin
    .from(targetTable)
    .update({
      impression_count: nextImpCount,
      daily_impression_count: nextDailyImpCount,
      last_reset_date: todayUtc,
      ...(completedIso ? { completed_at: completedIso } : {}),
    })
    .eq("id", adId)
    .select("*")
    .maybeSingle();

  // If active ad, also synchronize counter to public.adds for unified reporting
  if (targetTable === "addsactive") {
    supabaseAdmin
      .from("adds")
      .update({
        impression_count: nextImpCount,
        daily_impression_count: nextDailyImpCount,
        last_reset_date: todayUtc,
      })
      .eq("id", adId)
      .then(() => {}, () => {});
  }

  if (isNowExhausted) {
    if (updatedAdRow) {
      await supabaseAdmin.from("completed_ads").upsert([updatedAdRow], { onConflict: "id" });
      await supabaseAdmin
        .from("addscompleted")
        .upsert([updatedAdRow], { onConflict: "id" })
        .then(() => {}, () => {});
    }
    await supabaseAdmin.from("addsactive").delete().eq("id", adId);
    await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
    await supabaseAdmin
      .from("adds")
      .update({ completed_at: completedIso, impression_count: nextImpCount })
      .eq("id", adId);

    // Immediately evict exhausted ad from L1 in-memory caches and L2 Redis caches
    try {
      const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
      evictAdFromL1FeedCaches(adId);
    } catch {}
    if (isRedisAvailable()) {
      redisConnection
        .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
        .catch(() => {});
    }
  }

  if (resolvedOwner) {
    invalidateOwnerCampaignsThrottled(resolvedOwner);
  }

  return nextImpCount;
}

/**
 * Coalesces high-concurrency CTA clicks on the same adId into a single batched PostgreSQL write.
 * - First click on an idle ad flushes immediately (0ms latency) and opens a 1.5s hot-row shield.
 * - Any concurrent clicks arriving during the 1.5s window accumulate in O(1) RAM and flush in 1 SQL query.
 */
export async function recordCoalescedAdClick(
  adId: string,
  clickType: CanonicalClickType,
  adOwnerEmail?: string | null
): Promise<void> {
  if (isRedisAvailable()) {
    await bufferAdClick(adId, clickType);
    if (adOwnerEmail) {
      invalidateOwnerCampaignsThrottled(adOwnerEmail);
    }
    return;
  }

  if (!l1PendingClicks.has(adId) && l1PendingClicks.size >= 5000) {
    const oldest = l1PendingClicks.keys().next().value;
    if (oldest !== undefined) {
      l1PendingClicks.delete(oldest);
      l1ClickOwnerEmails.delete(oldest);
    }
  }
  const existing = l1PendingClicks.get(adId) || {};
  existing[clickType] = (existing[clickType] || 0) + 1;
  l1PendingClicks.set(adId, existing);
  if (adOwnerEmail) {
    l1ClickOwnerEmails.set(adId, adOwnerEmail);
  }

  if (l1ActiveClickFlushers.has(adId)) {
    // Another worker is already flushing/coalescing this hot adId; delta is safely queued in RAM
    return;
  }

  l1ActiveClickFlushers.add(adId);
  try {
    await drainClickBufferForAd(adId);
    if (process.env.VERCEL === "1") {
      l1ActiveClickFlushers.delete(adId);
    } else {
      setTimeout(async () => {
        try {
          if (l1PendingClicks.has(adId)) {
            await drainClickBufferForAd(adId);
          }
        } finally {
          l1ActiveClickFlushers.delete(adId);
        }
      }, COALESCE_WINDOW_MS);
    }
  } catch {
    l1ActiveClickFlushers.delete(adId);
  }
}

async function drainClickBufferForAd(adId: string): Promise<void> {
  const batch = l1PendingClicks.get(adId);
  if (!batch) return;
  l1PendingClicks.delete(adId);
  const knownOwnerEmail = l1ClickOwnerEmails.get(adId);
  l1ClickOwnerEmails.delete(adId);

  const entries = Object.entries(batch).filter(([, count]) => (count || 0) > 0) as Array<
    [CanonicalClickType, number]
  >;
  if (entries.length === 0) return;

  addL1InFlightClicks(adId, entries);
  try {
    let needsColumnFallback = false;
    for (const [clickType, count] of entries) {
      const { error: bulkErr } = await supabaseAdmin.rpc("increment_ad_clicks_bulk", {
        p_ad_id: adId,
        p_click_type: clickType,
        p_count: count,
      });
      if (bulkErr) {
        if (count === 1) {
          const { error: singleErr } = await supabaseAdmin.rpc("increment_ad_click", {
            p_ad_id: adId,
            p_click_type: clickType,
          });
          if (singleErr) needsColumnFallback = true;
        } else {
          needsColumnFallback = true;
        }
      }
    }

    if (needsColumnFallback) {
      try {
        const cols = entries.map(([ct]) => CLICK_TYPE_TO_COLUMN[ct]);
        const tables = ["addsactive", "adds", "completed_ads"] as const;
        let resolvedOwner = knownOwnerEmail || null;
        await Promise.allSettled(
          tables.map(async (table) => {
            const { data: adRow } = await supabaseAdmin
              .from(table)
              .select(`id, user_email, ${cols.join(", ")}`)
              .eq("id", adId)
              .maybeSingle();

            if (adRow) {
              const patch: Record<string, number> = {};
              for (const [ct, count] of entries) {
                const col = CLICK_TYPE_TO_COLUMN[ct];
                patch[col] = Number((adRow as any)[col] || 0) + count;
              }
              await supabaseAdmin.from(table).update(patch).eq("id", adId);
              if (!resolvedOwner && (adRow as any).user_email) {
                resolvedOwner = String((adRow as any).user_email);
              }
            }
          })
        );
        if (resolvedOwner) {
          invalidateOwnerCampaignsThrottled(resolvedOwner);
        }
      } catch {}
    } else if (knownOwnerEmail) {
      invalidateOwnerCampaignsThrottled(knownOwnerEmail);
    }
  } finally {
    removeL1InFlightClicks(adId, entries);
  }
}

/**
 * Drains any in-process coalesced L1 seen & click batches immediately (serverless-safe).
 */
export async function drainL1CoalescedBuffers(): Promise<void> {
  const seenIds = Array.from(l1PendingSeen.keys());
  if (seenIds.length > 0) {
    await Promise.all(seenIds.map((adId) => drainSeenBufferForAd(adId).catch(() => undefined)));
  }
  const mutualSeenIds = Array.from(l1PendingMutualSeen.keys());
  if (mutualSeenIds.length > 0) {
    await Promise.all(
      mutualSeenIds.map((adId) => drainMutualSeenBufferForAd(adId).catch(() => undefined))
    );
  }
  const clickIds = Array.from(l1PendingClicks.keys());
  if (clickIds.length > 0) {
    await Promise.all(clickIds.map((adId) => drainClickBufferForAd(adId).catch(() => {})));
  }
}
