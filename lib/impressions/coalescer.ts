import redisConnection from "../redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import supabaseAdmin from "../utils/dbAdmin";
import { invalidateCachedUserCampaigns } from "../utils/cache";
import {
  addL1InFlightClicks,
  addL1InFlightMutualSeen,
  addL1InFlightSeen,
  CanonicalClickType,
  CLICK_BUFFER_REDIS_KEYS,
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
  REDIS_KEY_USER_AD_IMPRESSIONS,
  removeL1InFlightClicks,
  removeL1InFlightMutualSeen,
  removeL1InFlightSeen,
  resolveBufferShardKey,
  setL1LastKnownImpCount,
  setL1LastKnownMutualImpCount,
} from "./constants";
import { recordL1UserAdImpression } from "./l1UserCache";
import {
  bufferAdClick,
  bufferAdImpression,
  bufferAdMutualImpression,
  bufferUserAdImpression,
} from "./bufferWrites";
import {
  type GeoDeltaPatch,
  type ViewerGeo,
  analyzeGeoPipelineTail,
  getGeoPipelinePlan,
  normalizeGeoCountryCode,
  normalizeGeoRegionCode,
  queueGeoCommandsOnPipe,
} from "../ads/geoDistribution";
import { scheduleAdGeoDelta, scheduleAdGeoPatch } from "../ads/adGeoBuffer";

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
    viewerGeo?: ViewerGeo | null;
  }
): Promise<number | undefined> {
  const nowIso = new Date().toISOString();
  const isMutualView = Boolean(meta.isMutualView);
  recordL1UserAdImpression(emailKey, adId, { nowIso });

  const redisAvailable = isRedisAvailable();

  // Synchronize Redis per-user frequency hashes, ad impression buffer, AND per-user
  // `ad_impressions` write-behind buffer (`buffer:{user_ad_impressions}`) in one awaited
  // Redis pipeline (zero unawaited Postgres RPC storm on the hot path!).
  // Let genuine Redis/buffer write failures throw so callers roll back progress & budget slots (Rec #6).
  if (redisAvailable) {
    const todayUtc = nowIso.slice(0, 10);
    const userImpField = `${adId}|${emailKey}`;
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = redisConnection.pipeline();
      let cmdCount = 0;
      pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
      cmdCount++;
      pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 60);
      cmdCount++;
      pipe.hincrby(`user:freq:${emailKey}:${todayUtc}`, adId, 1);
      cmdCount++;
      pipe.expire(`user:freq:${emailKey}:${todayUtc}`, 86400 * 2);
      cmdCount++;
      pipe.hincrby(`user:pacing:${emailKey}:${todayUtc}`, adId, 1);
      cmdCount++;
      pipe.expire(`user:pacing:${emailKey}:${todayUtc}`, 86400);
      cmdCount++;
      pipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
      cmdCount++;
      pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 60);
      cmdCount++;
      if (meta.markSeenAds) {
        pipe.sadd(`seen:ads:${emailKey}`, adId);
        cmdCount++;
        pipe.expire(`seen:ads:${emailKey}`, 86400 * 60);
        cmdCount++;
      }
      const adImpCmdIdx = cmdCount;
      const adImpKey = resolveBufferShardKey(
        isMutualView ? REDIS_KEY_MUTUAL_IMPRESSIONS : REDIS_KEY_IMPRESSIONS,
        adId
      );
      pipe.hincrby(adImpKey, adId, 1);
      cmdCount++;
      const userImpCmdIdx = cmdCount;
      const userImpKey = resolveBufferShardKey(REDIS_KEY_USER_AD_IMPRESSIONS, userImpField);
      pipe.hincrby(userImpKey, userImpField, 1);
      // Append non-blocking geo distribution commands AFTER userImpCmdIdx so index checks
      // and paid impression fail-closed guarantees are unaffected (0 extra RTTs!).
      const geoPlan = meta.viewerGeo
        ? getGeoPipelinePlan(adId, meta.viewerGeo, "view", 1)
        : null;
      let queuedGeo = false;
      if (meta.viewerGeo && geoPlan) {
        try {
          queuedGeo = queueGeoCommandsOnPipe(pipe, adId, meta.viewerGeo, "view", 1);
        } catch {}
      }
      const pipeRes = await pipe.exec();
      if (pipeRes === null) {
        throw new Error("Redis impression pipeline returned null (aborted)");
      }
      if (Array.isArray(pipeRes)) {
        if (pipeRes.length > 0) {
          const compensateSucceededGeo = () => {
            if (!queuedGeo || !geoPlan || !meta.viewerGeo || pipeRes.length <= userImpCmdIdx + 1) {
              return;
            }
            const geoCheck = analyzeGeoPipelineTail(
              geoPlan,
              pipeRes.slice(userImpCmdIdx + 1, userImpCmdIdx + 1 + geoPlan.cmdCount)
            );
            if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
              scheduleAdGeoPatch(adId, meta.viewerGeo, "view", {
                country: geoCheck.succeeded.country,
                region: geoCheck.succeeded.region,
                dirty: false,
                delta: -1,
              });
            }
          };
          const adImpResult = pipeRes[adImpCmdIdx];
          if (Array.isArray(adImpResult) && adImpResult[0]) {
            compensateSucceededGeo();
            throw adImpResult[0];
          }
          const userImpResult = pipeRes[userImpCmdIdx];
          if (Array.isArray(userImpResult) && userImpResult[0]) {
            compensateSucceededGeo();
            throw userImpResult[0];
          }
          // Handle shortened/mocked pipeline responses where errors sit at the tail
          if (pipeRes.length <= userImpCmdIdx) {
            const tailResult = pipeRes[pipeRes.length - 1];
            if (Array.isArray(tailResult) && tailResult[0]) {
              throw tailResult[0];
            }
          }
        }
        if (queuedGeo && geoPlan && meta.viewerGeo) {
          const geoTail =
            pipeRes.length > userImpCmdIdx + 1
              ? pipeRes.slice(userImpCmdIdx + 1, userImpCmdIdx + 1 + geoPlan.cmdCount)
              : [];
          const geoCheck = analyzeGeoPipelineTail(geoPlan, geoTail);
          if (!geoCheck.allCommitted) {
            if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
              scheduleAdGeoPatch(adId, meta.viewerGeo, "view", {
                country: geoCheck.missing.country,
                region: geoCheck.missing.region,
                dirty: geoCheck.missing.dirty,
                delta: 1,
              });
            } else {
              scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
            }
          }
        }
      }
    } else {
      if (isMutualView) {
        await bufferAdMutualImpression(adId, 1);
      } else {
        await bufferAdImpression(adId, 1);
      }
      await bufferUserAdImpression(adId, emailKey, 1);
      if (meta.viewerGeo) {
        scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
      }
    }

    // Both Redis frequency counters and durable write-behind buffers are committed synchronously above.
    // Never fire an unawaited per-request Postgres RPC on the Redis-ready hot path.
    if (isMutualView) {
      const baseKnown =
        l1LastKnownMutualImpCount.get(adId)?.count ?? meta.dbMutualImpressionCount ?? 0;
      const cap = meta.dbMutualTargetCount ?? 0;
      const optimisticMutualCount = cap > 0 ? Math.min(cap, baseKnown + 1) : baseKnown + 1;
      setL1LastKnownMutualImpCount(adId, optimisticMutualCount);
      // Do not invalidate owner's full campaigns cache on ordinary views;
      // Redis HITs overlay live unflushed mutual impression deltas directly.
      return optimisticMutualCount;
    }
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const optimisticCount = baseKnown + 1;
    setL1LastKnownImpCount(adId, optimisticCount);
    // Do not invalidate owner's full campaigns cache on ordinary views;
    // Redis HITs overlay live unflushed impression deltas directly.
    return optimisticCount;
  }

  // Fallback path (Redis offline/unavailable): execute single-row Postgres RPC safely (awaited).
  // Propagate errors so /api/seen rolls back progress & budget slots instead of silently dropping (Rec #6).
  const userImpPromise = (async () => {
    const { error } = await supabaseAdmin.rpc("record_user_ad_impression_atomic", {
      p_ad_id: adId,
      p_user_email: emailKey,
    });
    if (error) {
      const { data: existingImp, error: selErr } = await supabaseAdmin
        .from("ad_impressions")
        .select("id, view_count, today_view_count, last_viewed_at")
        .eq("ad_id", adId)
        .eq("user_email", emailKey)
        .maybeSingle();
      if (selErr) {
        throw selErr;
      }

      const todayUtc = nowIso.slice(0, 10);
      const existingViews = existingImp ? Number(existingImp.view_count || 0) : 0;
      if (existingImp?.id) {
        const impLastDate = existingImp.last_viewed_at
          ? String(existingImp.last_viewed_at).slice(0, 10)
          : "";
        const nextTodayViews =
          impLastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
        const { error: updErr } = await supabaseAdmin
          .from("ad_impressions")
          .update({
            view_count: existingViews + 1,
            today_view_count: nextTodayViews,
            last_viewed_at: nowIso,
          })
          .eq("id", existingImp.id);
        if (updErr) {
          throw updErr;
        }
      } else {
        const { error: insErr } = await supabaseAdmin.from("ad_impressions").insert({
          ad_id: adId,
          user_email: emailKey,
          view_count: 1,
          today_view_count: 1,
          last_viewed_at: nowIso,
        });
        if (insErr) {
          throw insErr;
        }
      }
    }
  })();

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
      if (meta.viewerGeo) {
        scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
      }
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
      if (meta.viewerGeo) {
        scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
      }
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
      throw err;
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
    if (meta.viewerGeo) {
      scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
    }
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const pendingDelta = l1PendingSeen.get(adId)?.delta ?? 0;
    return baseKnown + pendingDelta;
  }

  l1ActiveSeenFlushers.add(adId);
  try {
    const [, flushedCount] = await Promise.all([userImpPromise, drainSeenBufferForAd(adId)]);
    if (meta.viewerGeo) {
      scheduleAdGeoDelta(adId, meta.viewerGeo, "view");
    }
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
    throw err;
  }
}

async function applyBatchedMutualSeenDeltaToAd(
  adId: string,
  delta: number,
  _adOwnerEmail?: string | null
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
      return newCount;
    }
  } catch {}

  let targetTable: "addsactive" | "completed_ads" | "adds" = "addsactive";
  let targetRow: any = null;

  const { data: liveAd, error: liveMutualErr } = await supabaseAdmin
    .from("addsactive")
    .select("mutual_impression_count, mutual_targets, user_email")
    .eq("id", adId)
    .maybeSingle();

  if (liveAd) {
    targetRow = liveAd;
    targetTable = "addsactive";
  } else {
    const { data: compAd, error: compMutualErr } = await supabaseAdmin
      .from("completed_ads")
      .select("mutual_impression_count, mutual_targets, user_email")
      .eq("id", adId)
      .maybeSingle();
    if (compAd) {
      targetRow = compAd;
      targetTable = "completed_ads";
    } else if (liveMutualErr || compMutualErr) {
      throw liveMutualErr || compMutualErr;
    }
  }

  if (!targetRow) return undefined;

  const cap = Array.isArray(targetRow.mutual_targets) ? targetRow.mutual_targets.length : 0;
  const rawNext = Number(targetRow.mutual_impression_count || 0) + delta;
  const nextMutualCount = cap > 0 ? Math.min(cap, rawNext) : rawNext;

  const { error: mutualUpdateErr } = await supabaseAdmin
    .from(targetTable)
    .update({ mutual_impression_count: nextMutualCount })
    .eq("id", adId);
  if (mutualUpdateErr) {
    throw mutualUpdateErr;
  }

  if (targetTable === "addsactive") {
    supabaseAdmin
      .from("adds")
      .update({ mutual_impression_count: nextMutualCount })
      .eq("id", adId)
      .then(() => {}, () => {});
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
          deleteRedisKeysClusterSafe(redisConnection, [
            `ad:detail:${adId}`,
            `ad:public:status:${adId}`,
            "campaigns:shared_pool:v1",
          ]).catch(() => {});
          import("@/lib/feed/categoryPoolKeys")
            .then(({ evictAdFromRedisCategoryPools }) =>
              evictAdFromRedisCategoryPools(redisConnection, adId)
            )
            .catch(() => {});
        }
        // Status transition (exhausted/completed): invalidate owner's campaigns cache immediately.
        let exhaustedOwner = adOwnerEmail || (row as any)?.user_email || null;
        if (!exhaustedOwner) {
          try {
            const { data: liveOwnerRow } = await supabaseAdmin
              .from("addsactive")
              .select("user_email")
              .eq("id", adId)
              .maybeSingle();
            exhaustedOwner = liveOwnerRow?.user_email || null;
            if (!exhaustedOwner) {
              const { data: completedOwnerRow } = await supabaseAdmin
                .from("completed_ads")
                .select("user_email")
                .eq("id", adId)
                .maybeSingle();
              exhaustedOwner = completedOwnerRow?.user_email || null;
            }
          } catch {}
        }
        if (exhaustedOwner) {
          invalidateCachedUserCampaigns(exhaustedOwner).catch(() => {});
        }
      }
      return newCount;
    }
  } catch {}

  const nowIso = new Date().toISOString();

  let targetTable = "addsactive";
  let targetRow: any = null;

  const { data: liveAd, error: liveAdErr } = await supabaseAdmin
    .from("addsactive")
    .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
    .eq("id", adId)
    .maybeSingle();

  if (liveAd) {
    targetRow = liveAd;
    targetTable = "addsactive";
  } else {
    const { data: addsRow, error: addsErr } = await supabaseAdmin
      .from("adds")
      .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
      .eq("id", adId)
      .maybeSingle();
    if (addsRow) {
      targetRow = addsRow;
      targetTable = "adds";
    } else if (liveAdErr || addsErr) {
      throw liveAdErr || addsErr;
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

  const { data: updatedAdRow, error: seenUpdateErr } = await supabaseAdmin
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
  if (seenUpdateErr) {
    throw seenUpdateErr;
  }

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

  if (targetTable === "addsactive" && isNowExhausted) {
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

    let archivedSuccessfully = !archErr;
    if (archErr) {
      if (updatedAdRow) {
        const { buildCompletedAdSnapshot } = await import("@/lib/ads/completedAdSnapshot");
        const completedAdSnapshot = buildCompletedAdSnapshot(updatedAdRow, {
          completedAt: completedIso ?? nowIso,
          impressionCount: nextImpCount,
        });
        let compErr: unknown = null;
        try {
          const res = await supabaseAdmin
            .from("completed_ads")
            .upsert([completedAdSnapshot], { onConflict: "id" });
          if (res?.error) {
            compErr = res.error;
          }
        } catch (err) {
          compErr = err;
        }
        if (compErr) {
          console.error("[coalescer] Aborting live delete because completed_ads.upsert failed:", {
            adId,
            error: compErr,
          });
        } else {
          archivedSuccessfully = true;
          try {
            const { error: legacyErr } = await supabaseAdmin
              .from("addscompleted")
              .upsert([{ ...updatedAdRow, completed_at: completedIso ?? nowIso }], {
                onConflict: "id",
              });
            if (legacyErr) {
              console.error("[coalescer] addscompleted.upsert failed after completed_ads succeeded:", {
                adId,
                error: legacyErr,
              });
            }
          } catch (legacyThrow) {
            console.error("[coalescer] addscompleted.upsert threw after completed_ads succeeded:", {
              adId,
              error: legacyThrow,
            });
          }
        }
      }
      if (archivedSuccessfully) {
        await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
        await supabaseAdmin.from("addsactive").delete().eq("id", adId);
      }
    }

    if (archivedSuccessfully) {
      await supabaseAdmin
        .from("adds")
        .update({ completed_at: completedIso, impression_count: nextImpCount })
        .eq("id", adId);

      if (
        updatedAdRow?.user_email &&
        !updatedAdRow?.is_admin_post &&
        Number(updatedAdRow?.cost_per_impression ?? 0) > 0 &&
        Number(updatedAdRow?.impressions ?? 0) > 0
      ) {
        await import("@/lib/ads/savedAudienceServer")
          .then((m) => m.invalidateSavedAudienceCacheByEmail?.(String(updatedAdRow.user_email)))
          .catch(() => {});
      }

      // Immediately evict exhausted ad from L1 in-memory caches and L2 Redis caches
      try {
        const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
        evictAdFromL1FeedCaches(adId);
      } catch {}
      if (isRedisAvailable()) {
        deleteRedisKeysClusterSafe(redisConnection, [
          `ad:detail:${adId}`,
          `ad:public:status:${adId}`,
          "campaigns:shared_pool:v1",
        ]).catch(() => {});
        import("@/lib/feed/categoryPoolKeys")
          .then(({ evictAdFromRedisCategoryPools }) =>
            evictAdFromRedisCategoryPools(redisConnection, adId)
          )
          .catch(() => {});
      }
    }
  }

  if (targetTable === "addsactive" && isNowExhausted && resolvedOwner) {
    // Status transition (exhausted/completed): invalidate owner's campaigns cache immediately.
    invalidateCachedUserCampaigns(resolvedOwner).catch(() => {});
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
  adOwnerEmail?: string | null,
  viewerGeo?: ViewerGeo | null
): Promise<void> {
  if (isRedisAvailable()) {
    if (viewerGeo && typeof (redisConnection as any)?.pipeline === "function") {
      const safeCountry = normalizeGeoCountryCode(viewerGeo.country);
      const safeRegion = normalizeGeoRegionCode(safeCountry, viewerGeo.region);
      const normalizedGeo: ViewerGeo = { country: safeCountry, region: safeRegion };
      let geoAlreadyHandled = false;
      let pendingClickGeoPatch: GeoDeltaPatch | null = null;
      let succeededClickGeo: { country: boolean; region: boolean } | null = null;
      try {
        const redisKey = CLICK_BUFFER_REDIS_KEYS[clickType];
        if (redisKey) {
          const pipe = redisConnection.pipeline();
          pipe.hincrby(resolveBufferShardKey(redisKey, adId), adId, 1);
          const geoPlan = getGeoPipelinePlan(adId, normalizedGeo, "click", 1);
          const queuedGeo = geoPlan
            ? queueGeoCommandsOnPipe(pipe, adId, normalizedGeo, "click", 1)
            : false;
          const pipeRes = await pipe.exec();
          const clickEntry = Array.isArray(pipeRes) ? pipeRes[0] : null;
          const clickFailed =
            !Array.isArray(pipeRes) ||
            pipeRes.length === 0 ||
            (Array.isArray(clickEntry) && Boolean(clickEntry[0]));
          if (!clickFailed) {
            if (queuedGeo && geoPlan) {
              const geoTail =
                Array.isArray(pipeRes) && pipeRes.length > 1
                  ? pipeRes.slice(1, 1 + geoPlan.cmdCount)
                  : [];
              const geoCheck = analyzeGeoPipelineTail(geoPlan, geoTail);
              if (!geoCheck.allCommitted) {
                if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
                  scheduleAdGeoPatch(adId, normalizedGeo, "click", {
                    country: geoCheck.missing.country,
                    region: geoCheck.missing.region,
                    dirty: geoCheck.missing.dirty,
                    delta: 1,
                  });
                } else {
                  scheduleAdGeoDelta(adId, normalizedGeo, "click");
                }
              }
            }
            return;
          }
          if (queuedGeo && geoPlan && Array.isArray(pipeRes) && pipeRes.length > 1) {
            const geoCheck = analyzeGeoPipelineTail(
              geoPlan,
              pipeRes.slice(1, 1 + geoPlan.cmdCount)
            );
            if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
              succeededClickGeo = {
                country: geoCheck.succeeded.country,
                region: geoCheck.succeeded.region,
              };
            }
            if (geoCheck.allCommitted) {
              geoAlreadyHandled = true;
            } else if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
              pendingClickGeoPatch = {
                country: geoCheck.missing.country,
                region: geoCheck.missing.region,
                dirty: geoCheck.missing.dirty,
                delta: 1,
              };
              geoAlreadyHandled = true;
            }
          }
        }
      } catch {
        // Fall through to standard bufferAdClick + non-blocking geo delta
      }
      try {
        await bufferAdClick(adId, clickType);
      } catch (clickErr) {
        if (succeededClickGeo) {
          scheduleAdGeoPatch(adId, normalizedGeo, "click", {
            country: succeededClickGeo.country,
            region: succeededClickGeo.region,
            dirty: false,
            delta: -1,
          });
        }
        throw clickErr;
      }
      if (pendingClickGeoPatch) {
        scheduleAdGeoPatch(adId, normalizedGeo, "click", pendingClickGeoPatch);
      } else if (!geoAlreadyHandled) {
        scheduleAdGeoDelta(adId, normalizedGeo, "click");
      }
      return;
    }
    await bufferAdClick(adId, clickType);
    if (viewerGeo) {
      scheduleAdGeoDelta(adId, viewerGeo, "click");
    }
    // Do not invalidate owner's full campaigns cache on ordinary clicks;
    // Redis HITs overlay live unflushed click deltas directly.
    return;
  }
  if (viewerGeo) {
    scheduleAdGeoDelta(adId, viewerGeo, "click");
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
        await Promise.allSettled(
          tables.map(async (table) => {
            const { data: adRow } = await supabaseAdmin
              .from(table)
              .select(`id, ${cols.join(", ")}`)
              .eq("id", adId)
              .maybeSingle();

            if (adRow) {
              const patch: Record<string, number> = {};
              for (const [ct, count] of entries) {
                const col = CLICK_TYPE_TO_COLUMN[ct];
                patch[col] = Number((adRow as any)[col] || 0) + count;
              }
              await supabaseAdmin.from(table).update(patch).eq("id", adId);
            }
          })
        );
      } catch {}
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
