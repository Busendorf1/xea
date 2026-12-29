import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isAdminEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import * as cacheUtils from "@/lib/utils/cache";
import { getCachedProfile, setCachedProfile, publishLiveBalanceUpdate } from "@/lib/utils/cache";
import { dispatchEarningWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
  type ViewerGeo,
  analyzeGeoPipelineTail,
  getGeoPipelinePlan,
  queueGeoCommandsOnPipe,
} from "@/lib/ads/geoDistribution";
import { scheduleAdGeoPatch } from "@/lib/ads/adGeoBuffer";

export interface VelocityAndAdCheckResult {
  errorResponse?: NextResponse;
  rawCpi: number;
  isPlatformPost: boolean;
  adDetail?: Record<string, any> | null;
  cachedProf?: Record<string, any> | null;
  liveClicks?: number;
}

export async function recordEarnVelocityHistory(emailKey: string, now: number): Promise<void> {
  if (!isRedisReady()) return;
  try {
    const historyKey = `user:earn_history:${emailKey}`;
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = redisConnection.pipeline();
      pipe.lpush(historyKey, String(now));
      pipe.ltrim(historyKey, 0, 19);
      pipe.expire(historyKey, 24 * 3600);
      await pipe.exec().catch(() => {});
    } else {
      await Promise.all([
        redisConnection.lpush(historyKey, String(now)).catch(() => {}),
        redisConnection.ltrim(historyKey, 0, 19).catch(() => {}),
        redisConnection.expire(historyKey, 24 * 3600).catch(() => {}),
      ]);
    }
  } catch {}
}

export async function checkVelocityAndAdCache(
  emailKey: string,
  adId: string,
  type: "earn" | "mutual",
  now: number,
  options?: {
    preFetchedAdDetail?: Record<string, any> | null;
    deferHistoryPush?: boolean;
  }
): Promise<VelocityAndAdCheckResult> {
  let rawCpi = 25.0;
  let isPlatformPost = false;
  let resolvedAdDetail: Record<string, any> | null = options?.preFetchedAdDetail ?? null;
  let cachedProf: any = null;
  let liveClicksHint: number | undefined;

  if (!isRedisReady()) {
    cachedProf = await getCachedProfile<any>(emailKey).catch(() => null);
    return { rawCpi, isPlatformPost, adDetail: resolvedAdDetail, cachedProf, liveClicks: liveClicksHint };
  }

  try {
    const cooldownKey = `user:cooldown:${emailKey}`;
    const historyKey = `user:earn_history:${emailKey}`;
    const violationsKey = `user:violations:${emailKey}`;
    const liveClicksKey = `user:live_clicks:v2:${emailKey}`;
    const adDetailKey = `ad:detail:${adId}`;

    const prePipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
    const canPipeline =
      Boolean(prePipe) &&
      typeof (prePipe as any).get === "function" &&
      typeof (prePipe as any).lrange === "function" &&
      typeof (prePipe as any).exec === "function";
    let cachedCooldownRaw: string | null = null;
    let historyListRaw: string[] = [];
    let violationsCountRaw: string | null = "0";
    let liveClicksRaw: string | null = null;
    let cachedAd: string | null = null;

    if (canPipeline && prePipe) {
      prePipe.get(cooldownKey);
      const shouldFetchAd = !resolvedAdDetail;
      if (shouldFetchAd) {
        prePipe.get(adDetailKey);
      }
      if (type === "earn") {
        prePipe.lrange(historyKey, 0, 19);
        prePipe.get(violationsKey);
        prePipe.get(liveClicksKey);
      }
      const [pipeRes, profRes] = await Promise.all([
        prePipe.exec().catch(() => null),
        getCachedProfile<any>(emailKey).catch(() => null),
      ]);
      cachedProf = profRes;
      if (Array.isArray(pipeRes)) {
        let idx = 0;
        cachedCooldownRaw = (pipeRes[idx++]?.[1] as string | null) ?? null;
        if (shouldFetchAd) {
          cachedAd = (pipeRes[idx++]?.[1] as string | null) ?? null;
        }
        if (type === "earn") {
          historyListRaw = Array.isArray(pipeRes[idx]?.[1]) ? (pipeRes[idx][1] as string[]) : [];
          idx++;
          violationsCountRaw = (pipeRes[idx++]?.[1] as string | null) ?? "0";
          liveClicksRaw = (pipeRes[idx++]?.[1] as string | null) ?? null;
        }
      }
    } else {
      [cachedCooldownRaw, historyListRaw, violationsCountRaw, liveClicksRaw, cachedAd, cachedProf] = await Promise.all([
        redisConnection.get(cooldownKey).catch(() => null),
        type === "earn" ? redisConnection.lrange(historyKey, 0, 19).catch(() => []) : Promise.resolve([]),
        type === "earn" ? redisConnection.get(violationsKey).catch(() => "0") : Promise.resolve("0"),
        type === "earn" ? redisConnection.get(liveClicksKey).catch(() => null) : Promise.resolve(null),
        !resolvedAdDetail ? redisConnection.get(adDetailKey).catch(() => null) : Promise.resolve(null),
        getCachedProfile<any>(emailKey).catch(() => null),
      ]);
    }

    if (liveClicksRaw !== null && liveClicksRaw !== undefined) {
      const parsedLive = Number.parseInt(String(liveClicksRaw), 10);
      if (Number.isFinite(parsedLive) && parsedLive >= 0) {
        liveClicksHint = parsedLive;
      }
    }

    if (!resolvedAdDetail && cachedAd) {
      try {
        resolvedAdDetail = JSON.parse(cachedAd);
      } catch {}
    }

    if (resolvedAdDetail) {
      isPlatformPost = Boolean(
        isAdminEmail(resolvedAdDetail.user_email) ||
          resolvedAdDetail.is_admin_post ||
          !resolvedAdDetail.cost_per_impression ||
          Number(resolvedAdDetail.cost_per_impression) <= 0 ||
          !resolvedAdDetail.impressions ||
          Number(resolvedAdDetail.impressions) <= 0
      );
      if (resolvedAdDetail.cost_per_impression && Number(resolvedAdDetail.cost_per_impression) > 0) {
        rawCpi = parseFloat(String(resolvedAdDetail.cost_per_impression));
      }
    }

    const isExemptAccount = isExemptFromBarriersAndInactivity(emailKey, cachedProf);

    if (!isExemptAccount && cachedProf?.suspended_until && new Date(cachedProf.suspended_until).getTime() > now) {
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            code: "COOLDOWN_ACTIVE",
            cooldownUntil: cachedProf.suspended_until,
            cooldownType: "review_hours",
            error: "Account is currently under review or suspended.",
          },
          { status: 403 }
        ),
        rawCpi,
        isPlatformPost,
        adDetail: resolvedAdDetail,
        cachedProf,
      };
    }

    if (!isExemptAccount && cachedCooldownRaw) {
      const { cooldownUntil, cooldownType } = JSON.parse(cachedCooldownRaw);
      if (new Date(cooldownUntil).getTime() > now) {
        return {
          errorResponse: NextResponse.json({
            success: false,
            code: "COOLDOWN_ACTIVE",
            cooldownUntil,
            cooldownType: cooldownType || "pacing_15m",
            message: "Earning is currently in cooldown.",
          }),
          rawCpi,
          isPlatformPost,
          adDetail: resolvedAdDetail,
          cachedProf,
        };
      }
    }

    if (type === "earn" && !isExemptAccount) {
      const lastEarnTimestamps = (historyListRaw || [])
        .map((t) => parseInt(t, 10))
        .filter((n) => !isNaN(n))
        .reverse();
      const consecutivePacingViolations = parseInt(violationsCountRaw || "0", 10) || 0;

      const { evaluateEarningVelocity } = await import("@/lib/botDetection");
      const velocityResult = evaluateEarningVelocity(now, {
        lastEarnTimestamps,
        consecutivePacingViolations,
      });

      if (velocityResult.isBotSuspect && velocityResult.cooldownDurationMinutes) {
        const cooldownMinutes = velocityResult.cooldownDurationMinutes;
        const cooldownUntil = new Date(now + cooldownMinutes * 60 * 1000).toISOString();
        const cooldownType = velocityResult.cooldownType || "pacing_15m";

        if (canPipeline) {
          const coolPipe = redisConnection.pipeline();
          coolPipe.set(cooldownKey, JSON.stringify({ cooldownUntil, cooldownType }), "EX", cooldownMinutes * 60);
          coolPipe.incr(violationsKey);
          coolPipe.expire(violationsKey, 7 * 24 * 3600);
          await Promise.all([
            coolPipe.exec().catch(() => {}),
            cachedProf
              ? setCachedProfile(emailKey, {
                  ...cachedProf,
                  cooldown_until: cooldownUntil,
                  cooldown_type: cooldownType,
                }).catch(() => {})
              : Promise.resolve(),
          ]);
        } else {
          await Promise.all([
            redisConnection
              .set(cooldownKey, JSON.stringify({ cooldownUntil, cooldownType }), "EX", cooldownMinutes * 60)
              .catch(() => {}),
            redisConnection.incr(violationsKey).catch(() => {}),
            redisConnection.expire(violationsKey, 7 * 24 * 3600).catch(() => {}),
            cachedProf
              ? setCachedProfile(emailKey, {
                  ...cachedProf,
                  cooldown_until: cooldownUntil,
                  cooldown_type: cooldownType,
                }).catch(() => {})
              : Promise.resolve(),
          ]);
        }

        if (cooldownType === "review_hours") {
          supabaseAdmin
            .from("users")
            .update({ suspended_until: cooldownUntil })
            .eq("email", emailKey)
            .then(() => {});
        }

        return {
          errorResponse: NextResponse.json({
            success: false,
            code: "COOLDOWN_ACTIVE",
            cooldownUntil,
            cooldownType,
            message: "Pacing limit reached.",
          }),
          rawCpi,
          isPlatformPost,
          adDetail: resolvedAdDetail,
          cachedProf,
        };
      }

      if (!options?.deferHistoryPush && canPipeline) {
        const pipe = redisConnection.pipeline();
        pipe.lpush(historyKey, String(now));
        pipe.ltrim(historyKey, 0, 19);
        pipe.expire(historyKey, 24 * 3600);
        pipe.exec().catch(() => {});
      }
    }
  } catch (botErr) {
    console.warn("⚠️ Pipelined earn Redis check warning:", botErr);
  }

  return { rawCpi, isPlatformPost, adDetail: resolvedAdDetail, cachedProf, liveClicks: liveClicksHint };
}

export async function syncPostEarnCaches(params: {
  emailKey: string;
  adId: string;
  liveClicks: number;
  updatedBalance: number | null;
  atomicViews: number;
  atomicCap: number;
  maxCap?: number;
  attentionWorthScore?: number | null;
  cachedProf?: Record<string, any> | null;
  includePacingAndSeen?: boolean;
  hasCancelledMonetization?: boolean;
  skipImpressionFreqIncrement?: boolean;
  viewerGeo?: ViewerGeo | null;
  onGeoCommitted?: () => void;
}): Promise<void> {
  const {
    emailKey,
    adId,
    liveClicks,
    updatedBalance,
    atomicViews,
    atomicCap,
    maxCap,
    attentionWorthScore,
    cachedProf: suppliedProf,
    includePacingAndSeen,
    hasCancelledMonetization,
    skipImpressionFreqIncrement,
    viewerGeo,
    onGeoCommitted,
  } = params;
  // Always evict local L1 profile cache immediately (even when Redis is down or lagging)
  // so subsequent /api/sync and /api/profile reads cannot revert balance to a pre-earn snapshot.
  try {
    cacheUtils.evictL1ProfileCache?.(emailKey);
  } catch {}
  if (!isRedisReady()) return;

  try {
    const permanentCap = maxCap !== undefined ? Math.max(atomicCap, maxCap) : atomicCap;
    const reachedCap = atomicViews >= permanentCap;
    const nowIso = new Date().toISOString();
    const todayDate = nowIso.slice(0, 10);
    const earnedSetKey = `earned:ads:${emailKey}`;
    const seenSetKey = `seen:ads:${emailKey}`;
    const pacingHashKey = `user:pacing:${emailKey}:${todayDate}`;

    const profileKey = `user:profile:${emailKey}`;
    const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
    const canPipeline =
      Boolean(pipe) &&
      typeof (pipe as any).set === "function" &&
      typeof (pipe as any).del === "function" &&
      typeof (pipe as any).hincrby === "function" &&
      typeof (pipe as any).exec === "function";
    let cachedRaw: string | null = null;
    const shouldFetchProfile = updatedBalance !== null && !suppliedProf;

    if (canPipeline && pipe) {
      let cmdCount = 0;
      pipe.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30);
      cmdCount++;
      pipe.del(`monetize:status:v2:${emailKey}`);
      cmdCount++;
      pipe.del(`monetize:status:${emailKey}`);
      cmdCount++;
      pipe.del(`statement:payments:${emailKey}`);
      cmdCount++;
      pipe.del(`statement:withdrawals:${emailKey}`);
      cmdCount++;
      pipe.del(`statement:all:${emailKey}`);
      cmdCount++;
      if (typeof (pipe as any).incr === "function") {
        (pipe as any).incr(`statement:ver:${emailKey}`);
        cmdCount++;
      }
      if (!skipImpressionFreqIncrement) {
        pipe.hincrby(`user:freq:${emailKey}:${todayDate}`, adId, 1);
        cmdCount++;
        pipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
        cmdCount++;
        pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
        cmdCount++;
        pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 60);
        cmdCount++;
        pipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
        cmdCount++;
        pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 60);
        cmdCount++;
      }
      if (reachedCap) {
        pipe.sadd(earnedSetKey, adId);
        cmdCount++;
        pipe.expire(earnedSetKey, 86400 * 30);
        cmdCount++;
      }
      if (includePacingAndSeen) {
        if (!skipImpressionFreqIncrement) {
          pipe.hincrby(pacingHashKey, adId, 1);
          cmdCount++;
          pipe.expire(pacingHashKey, 86400);
          cmdCount++;
        }
        if (reachedCap) {
          pipe.sadd(seenSetKey, adId);
          cmdCount++;
          pipe.expire(seenSetKey, 86400 * 60);
          cmdCount++;
        }
      }
      const geoPlan = viewerGeo ? getGeoPipelinePlan(adId, viewerGeo, "view", 1) : null;
      const geoStartIdx = cmdCount;
      let queuedGeo = false;
      if (viewerGeo && geoPlan) {
        try {
          queuedGeo = queueGeoCommandsOnPipe(pipe, adId, viewerGeo, "view", 1);
          if (queuedGeo) {
            cmdCount += geoPlan.cmdCount;
          }
        } catch {}
      }
      let profileCmdIdx = -1;
      if (shouldFetchProfile) {
        profileCmdIdx = cmdCount;
        pipe.get(profileKey);
        cmdCount++;
      }
      const pipeRes = await pipe.exec().catch(() => null);
      if (shouldFetchProfile && Array.isArray(pipeRes) && profileCmdIdx >= 0 && profileCmdIdx < pipeRes.length) {
        cachedRaw = (pipeRes[profileCmdIdx]?.[1] as string | null) ?? null;
      }
      if (queuedGeo && geoPlan && viewerGeo && Array.isArray(pipeRes) && pipeRes.length >= geoStartIdx) {
        const geoTail =
          pipeRes.length > geoStartIdx
            ? pipeRes.slice(geoStartIdx, geoStartIdx + geoPlan.cmdCount)
            : [];
        const geoCheck = analyzeGeoPipelineTail(geoPlan, geoTail);
        if (geoCheck.allCommitted) {
          onGeoCommitted?.();
        } else if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
          scheduleAdGeoPatch(adId, viewerGeo, "view", {
            country: geoCheck.missing.country,
            region: geoCheck.missing.region,
            dirty: geoCheck.missing.dirty,
            delta: 1,
          });
          onGeoCommitted?.();
        }
      }
    } else {
      const syncPromises: Promise<any>[] = [
        redisConnection.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30).catch(() => {}),
        redisConnection.del(`monetize:status:v2:${emailKey}`).catch(() => {}),
        redisConnection.del(`monetize:status:${emailKey}`).catch(() => {}),
        redisConnection.del(`statement:payments:${emailKey}`).catch(() => {}),
        redisConnection.del(`statement:withdrawals:${emailKey}`).catch(() => {}),
        redisConnection.del(`statement:all:${emailKey}`).catch(() => {}),
        ...(typeof (redisConnection as any).incr === "function"
          ? [redisConnection.incr(`statement:ver:${emailKey}`).catch(() => {})]
          : []),
        ...(!skipImpressionFreqIncrement
          ? [
              redisConnection.hincrby(`user:freq:${emailKey}:${todayDate}`, adId, 1).catch(() => {}),
              redisConnection.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2).catch(() => {}),
              redisConnection.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1).catch(() => {}),
              redisConnection.expire(`user:freq_lifetime:${emailKey}`, 86400 * 60).catch(() => {}),
              redisConnection.hset(`user:last_viewed:${emailKey}`, adId, nowIso).catch(() => {}),
              redisConnection.expire(`user:last_viewed:${emailKey}`, 86400 * 60).catch(() => {}),
            ]
          : []),
      ];
      if (reachedCap) {
        syncPromises.push(
          redisConnection.sadd(earnedSetKey, adId).catch(() => null),
          redisConnection.expire(earnedSetKey, 86400 * 30).catch(() => null)
        );
      }
      if (includePacingAndSeen) {
        if (!skipImpressionFreqIncrement) {
          syncPromises.push(
            redisConnection.hincrby(pacingHashKey, adId, 1).catch(() => null),
            redisConnection.expire(pacingHashKey, 86400).catch(() => null)
          );
        }
        if (reachedCap) {
          syncPromises.push(
            redisConnection.sadd(seenSetKey, adId).catch(() => null),
            redisConnection.expire(seenSetKey, 86400 * 60).catch(() => null)
          );
        }
      }
      await Promise.all(syncPromises);
      if (shouldFetchProfile) {
        cachedRaw = await redisConnection.get(profileKey).catch(() => null);
      }
    }

    let parsed: Record<string, any> | null = suppliedProf ? { ...suppliedProf } : null;
    if (!parsed && typeof cachedRaw === "string" && cachedRaw.trim().startsWith("{")) {
      try {
        parsed = JSON.parse(cachedRaw);
      } catch {
        parsed = null;
      }
    }
    if (updatedBalance !== null) {
      if (!parsed) {
        try {
          const { data: freshUser } = await supabaseAdmin
            .from("users")
            .select(
              'id, email, username, "firstName", "lastName", business_name, "profileImage", balance, withdrawal, monetized, monetization_clicks, atw_tier, attention_worth_score, country, state, location, interest, industry, gender, is_career, is_affiliate, is_agent, has_updated_profile, has_cancelled_monetization, ad_account_status, suspended_until, last_active_at, mutuals, mutual_count'
            )
            .eq("email", emailKey)
            .maybeSingle();
          parsed = freshUser || { email: emailKey };
        } catch {
          parsed = { email: emailKey };
        }
      }
      // Strip sensitive secrets before writing to L1/L2 caches
      delete parsed.passphrase;
      delete parsed.wallet_pin_hash;
      delete parsed.bvn_hash;
      delete parsed.nin_hash;

      const hasCancelled = Boolean(hasCancelledMonetization ?? parsed.has_cancelled_monetization);
      const isExemptSync = isExemptFromBarriersAndInactivity(emailKey, parsed);
      const effectiveScore = attentionWorthScore ?? parsed?.attention_worth_score;
      const syncTier = computeAtwTierDetails(liveClicks, parsed?.atw_tier, isExemptSync, effectiveScore);
      parsed.balance = updatedBalance;
      parsed.monetization_clicks = liveClicks;
      parsed.atw_tier = syncTier.tierCode;
      if (effectiveScore !== undefined && effectiveScore !== null) {
        parsed.attention_worth_score = effectiveScore;
      }
      if (!hasCancelled && (liveClicks >= 500 || isExemptSync)) parsed.monetized = "true";
      await setCachedProfile(emailKey, parsed).catch(() => {});
    } else if (typeof (redisConnection as any).del === "function") {
      await Promise.allSettled([
        redisConnection.del(profileKey).catch(() => {}),
        redisConnection.del(`profile:${emailKey}`).catch(() => {}),
      ]);
    }
  } catch (rErr) {
    console.warn("⚠️ Redis sync warning in /api/earn:", rErr);
  }
}

export async function syncPacingAndSeenSet(
  emailKey: string,
  adId: string,
  atomicViews: number,
  atomicCap: number,
  maxCap?: number
): Promise<void> {
  if (!isRedisReady()) return;
  try {
    const todayDate = new Date().toISOString().slice(0, 10);
    const seenSetKey = `seen:ads:${emailKey}`;
    const pacingHashKey = `user:pacing:${emailKey}:${todayDate}`;
    const permanentCap = maxCap !== undefined ? Math.max(atomicCap, maxCap) : atomicCap;
    const reachedCap = atomicViews >= permanentCap;

    const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
    if (pipe && typeof (pipe as any).hincrby === "function" && typeof (pipe as any).exec === "function") {
      pipe.hincrby(pacingHashKey, adId, 1);
      pipe.expire(pacingHashKey, 86400);
      if (reachedCap) {
        pipe.sadd(seenSetKey, adId);
        pipe.expire(seenSetKey, 86400);
      }
      await pipe.exec().catch(() => null);
    } else {
      const pacingPromises: Promise<any>[] = [
        redisConnection.hincrby(pacingHashKey, adId, 1).catch(() => null),
        redisConnection.expire(pacingHashKey, 86400).catch(() => null),
      ];

      if (reachedCap) {
        pacingPromises.push(
          redisConnection.sadd(seenSetKey, adId).catch(() => null),
          redisConnection.expire(seenSetKey, 86400).catch(() => null)
        );
      }

      await Promise.all(pacingPromises);
    }
  } catch {}
}

export async function publishEarnSideEffects(params: {
  emailKey: string;
  adId: string;
  earnedRateNumber: number;
  updatedBalance: number;
  liveClicks: number;
  atwTierCode: string;
  deviceId?: string | null;
  viewerProfile?: Record<string, any> | null;
}): Promise<void> {
  const {
    emailKey,
    adId,
    earnedRateNumber,
    updatedBalance,
    liveClicks,
    atwTierCode,
    deviceId,
    viewerProfile,
  } = params;
  const isExemptEarn = isExemptFromBarriersAndInactivity(emailKey, viewerProfile);

  await publishLiveBalanceUpdate(emailKey, {
    delta: earnedRateNumber,
    newBalance: updatedBalance,
    clicks: liveClicks,
    earnedAdId: adId,
  }).catch(() => {});

  dispatchEarningWebhook({
    event: "ad.earned",
    timestamp: Date.now(),
    data: {
      userEmail: emailKey,
      adId,
      amount: earnedRateNumber,
      newBalance: updatedBalance,
      clicks: liveClicks,
      monetized: (!viewerProfile?.has_cancelled_monetization && liveClicks >= 500) || isExemptEarn,
      atwTier: atwTierCode,
      deviceId: deviceId || null,
    },
  }).catch(() => {});
}
