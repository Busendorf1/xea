import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isAdminEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { getCachedProfile, setCachedProfile, publishLiveBalanceUpdate } from "@/lib/utils/cache";
import { dispatchEarningWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";

export interface VelocityAndAdCheckResult {
  errorResponse?: NextResponse;
  rawCpi: number;
  isPlatformPost: boolean;
}

export async function checkVelocityAndAdCache(
  emailKey: string,
  adId: string,
  type: "earn" | "mutual",
  now: number
): Promise<VelocityAndAdCheckResult> {
  let rawCpi = 25.0;
  let isPlatformPost = false;

  if (!isRedisReady()) {
    return { rawCpi, isPlatformPost };
  }

  try {
    const cooldownKey = `user:cooldown:${emailKey}`;
    const historyKey = `user:earn_history:${emailKey}`;
    const violationsKey = `user:violations:${emailKey}`;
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
    let cachedAd: string | null = null;
    let cachedProf: any = null;

    if (canPipeline && prePipe) {
      prePipe.get(cooldownKey);
      prePipe.get(adDetailKey);
      if (type === "earn") {
        prePipe.lrange(historyKey, 0, 19);
        prePipe.get(violationsKey);
      }
      const [pipeRes, profRes] = await Promise.all([
        prePipe.exec().catch(() => null),
        getCachedProfile<any>(emailKey).catch(() => null),
      ]);
      cachedProf = profRes;
      if (Array.isArray(pipeRes)) {
        cachedCooldownRaw = (pipeRes[0]?.[1] as string | null) ?? null;
        cachedAd = (pipeRes[1]?.[1] as string | null) ?? null;
        if (type === "earn") {
          historyListRaw = Array.isArray(pipeRes[2]?.[1]) ? (pipeRes[2][1] as string[]) : [];
          violationsCountRaw = (pipeRes[3]?.[1] as string | null) ?? "0";
        }
      }
    } else {
      [cachedCooldownRaw, historyListRaw, violationsCountRaw, cachedAd, cachedProf] = await Promise.all([
        redisConnection.get(cooldownKey).catch(() => null),
        type === "earn" ? redisConnection.lrange(historyKey, 0, 19).catch(() => []) : Promise.resolve([]),
        type === "earn" ? redisConnection.get(violationsKey).catch(() => "0") : Promise.resolve("0"),
        redisConnection.get(adDetailKey).catch(() => null),
        getCachedProfile<any>(emailKey).catch(() => null),
      ]);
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
        };
      }

    if (canPipeline) {
      const pipe = redisConnection.pipeline();
      pipe.lpush(historyKey, String(now));
      pipe.ltrim(historyKey, 0, 19);
      pipe.expire(historyKey, 24 * 3600);
      pipe.exec().catch(() => {});
    }
    }

    if (cachedAd) {
      const parsed = JSON.parse(cachedAd);
      isPlatformPost = Boolean(
        isAdminEmail(parsed.user_email) ||
          parsed.is_admin_post ||
          !parsed.cost_per_impression ||
          Number(parsed.cost_per_impression) <= 0 ||
          !parsed.impressions ||
          Number(parsed.impressions) <= 0
      );
      if (parsed.cost_per_impression && Number(parsed.cost_per_impression) > 0) {
        rawCpi = parseFloat(String(parsed.cost_per_impression));
      }
    }
  } catch (botErr) {
    console.warn("⚠️ Pipelined earn Redis check warning:", botErr);
  }

  return { rawCpi, isPlatformPost };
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
}): Promise<void> {
  const { emailKey, adId, liveClicks, updatedBalance, atomicViews, atomicCap, maxCap, attentionWorthScore } = params;
  if (!isRedisReady()) return;

  try {
    const permanentCap = maxCap !== undefined ? Math.max(atomicCap, maxCap) : atomicCap;
    const reachedCap = atomicViews >= permanentCap;
    const nowIso = new Date().toISOString();
    const todayDate = nowIso.slice(0, 10);
    const earnedSetKey = `earned:ads:${emailKey}`;

    const profileKey = `user:profile:${emailKey}`;
    const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
    const canPipeline =
      Boolean(pipe) &&
      typeof (pipe as any).set === "function" &&
      typeof (pipe as any).del === "function" &&
      typeof (pipe as any).hincrby === "function" &&
      typeof (pipe as any).exec === "function";
    let cachedRaw: string | null = null;

    if (canPipeline && pipe) {
      pipe.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30);
      pipe.del(
        `monetize:status:v2:${emailKey}`,
        `monetize:status:${emailKey}`,
        `statement:payments:${emailKey}`,
        `statement:withdrawals:${emailKey}`,
        `statement:all:${emailKey}`
      );
      if (typeof (pipe as any).incr === "function") {
        (pipe as any).incr(`statement:ver:${emailKey}`);
      }
      pipe.hincrby(`user:freq:${emailKey}:${todayDate}`, adId, 1);
      pipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
      pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
      pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
      pipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
      pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 30);
      if (reachedCap) {
        pipe.sadd(earnedSetKey, adId);
        pipe.expire(earnedSetKey, 86400 * 30);
      }
      if (updatedBalance !== null) {
        pipe.get(profileKey);
      }
      const pipeRes = await pipe.exec().catch(() => null);
      if (updatedBalance !== null && Array.isArray(pipeRes) && pipeRes.length > 0) {
        cachedRaw = (pipeRes[pipeRes.length - 1]?.[1] as string | null) ?? null;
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
        redisConnection.hincrby(`user:freq:${emailKey}:${todayDate}`, adId, 1).catch(() => {}),
        redisConnection.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2).catch(() => {}),
        redisConnection.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1).catch(() => {}),
        redisConnection.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30).catch(() => {}),
        redisConnection.hset(`user:last_viewed:${emailKey}`, adId, nowIso).catch(() => {}),
        redisConnection.expire(`user:last_viewed:${emailKey}`, 86400 * 30).catch(() => {}),
      ];
      if (reachedCap) {
        syncPromises.push(
          redisConnection.sadd(earnedSetKey, adId).catch(() => null),
          redisConnection.expire(earnedSetKey, 86400 * 30).catch(() => null)
        );
      }
      await Promise.all(syncPromises);
      if (updatedBalance !== null) {
        cachedRaw = await redisConnection.get(profileKey).catch(() => null);
      }
    }

    let parsed: Record<string, any> | null = null;
    if (typeof cachedRaw === "string" && cachedRaw.trim().startsWith("{")) {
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
              'id, email, username, "firstName", "lastName", business_name, "profileImage", balance, withdrawal, monetized, monetization_clicks, atw_tier, attention_worth_score, country, state, location, interest, industry, gender, is_career, is_affiliate, is_agent, has_updated_profile, has_cancelled_monetization, ad_account_status, suspended_until, last_active_at'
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

      const isExemptSync = isExemptFromBarriersAndInactivity(emailKey, parsed);
      const effectiveScore = attentionWorthScore ?? parsed?.attention_worth_score;
      const syncTier = computeAtwTierDetails(liveClicks, parsed?.atw_tier, isExemptSync, effectiveScore);
      parsed.balance = updatedBalance;
      parsed.monetization_clicks = liveClicks;
      parsed.atw_tier = syncTier.tierCode;
      if (effectiveScore !== undefined && effectiveScore !== null) {
        parsed.attention_worth_score = effectiveScore;
      }
      if (liveClicks >= 500 || isExemptSync) parsed.monetized = "true";
      await setCachedProfile(emailKey, parsed).catch(() => {});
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
}): Promise<void> {
  const { emailKey, adId, earnedRateNumber, updatedBalance, liveClicks, atwTierCode, deviceId } = params;
  const isExemptEarn = isExemptFromBarriersAndInactivity(emailKey);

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
      monetized: liveClicks >= 500 || isExemptEarn,
      atwTier: atwTierCode,
      deviceId: deviceId || null,
    },
  }).catch(() => {});

  try {
    await supabaseAdmin.rpc("qualify_referral_on_interaction", { p_referee_email: emailKey });
  } catch {}
}
