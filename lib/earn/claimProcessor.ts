import { NextRequest, NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import * as cacheUtils from "@/lib/utils/cache";
import { atomicCheckAndAcquireEarnLock } from "@/lib/utils/cache";
import { creditAffiliatePlatformShare } from "@/lib/affiliateEngine";
import * as impressionBuffer from "@/lib/impressionBuffer";
import { bufferAdImpression } from "@/lib/impressionBuffer";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { isEmailInMutualTargets } from "@/lib/ads/mutualTargets";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { computeEarnRetargetSpacingMs } from "@/lib/ads/eightHourWindowCap";
import {
  MAX_SAVED_FREQUENCY_CAP,
  UUID_RE,
  evaluateSavedAudienceDelivery,
  extractRetargetAdvertiserId,
  normalizeSavedAudienceSpec,
} from "@/lib/ads/savedAudience";
import {
  loadSavedAudienceEnrolledCounts,
  matchViewerSavedAudiences,
} from "@/lib/ads/savedAudienceServer";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  EarnTokenBurnContext,
  releaseBurnedEarnTokensOnServerError,
} from "./pohTokenBurn";
import { syncPostEarnCaches, publishEarnSideEffects } from "./redisSync";
import { runEarnClaimFallback } from "./claimFallback";
import { bufferAdImpressionTelemetry } from "@/lib/admin/marketTelemetryBuffer";
import { resolveClickHouseCountry, resolveClickHouseDeviceType } from "@/lib/utils/deviceType";
import {
  analyzeGeoPipelineTail,
  extractViewerGeoFromHeaders,
  getGeoPipelinePlan,
  queueGeoCommandsOnPipe,
} from "@/lib/ads/geoDistribution";
import { scheduleAdGeoDelta, scheduleAdGeoPatch } from "@/lib/ads/adGeoBuffer";
import {
  checkPreEarnMonetizationGate,
  checkRetargetCooldownGate,
  evictExhaustedAdCaches,
  notifyAtomicEarnMilestones,
  recordEarningLedgerSealWeb,
  syncClaimLedgerRow,
} from "./claimPostProcess";

const LEGIT_REJECTION_CODES = new Set([
  "ALREADY_EARNED",
  "FREQUENCY_CAP_REACHED",
  "CONCURRENT_CLAIM",
  "CAMPAIGN_COMPLETED",
  "CAMPAIGN_NOT_FOUND",
  "AD_NOT_FOUND",
  "USER_SUSPENDED",
  "ACCOUNT_DEACTIVATED",
  "SELF_EARN_FORBIDDEN",
  "MUTUAL_AD_NOT_EARNABLE",
  "PLATFORM_POST",
  "USER_NOT_FOUND",
  "POLL_REQUIRED",
  "MONETIZATION_REQUIRED",
  "RETARGET_COOLDOWN",
  "SLOTS_RESERVED",
  "TOKEN_REPLAYED",
]);

export interface EarnClaimInput {
  request: NextRequest;
  adId: string;
  emailKey: string;
  deviceId?: string | null;
  rawCpi: number;
  bonusSeconds: number;
  attentionSharePercent: number;
  now: number;
  logToTerminal: (msg: string) => void;
  cachedProf?: Record<string, any> | null;
  adDetail?: Record<string, any> | null;
  liveClicksHint?: number;
  progressAlreadyCounted?: boolean;
  mutualOnlyProgress?: boolean;
  progressBurnedWithoutViewTelemetry?: boolean;
  tokenHash?: string;
  burnContext?: EarnTokenBurnContext | null;
}

export interface EarnClaimOutput {
  errorResponse?: NextResponse;
  adIdToUnlock: string | null;
  earnedRateNumber: number;
  updatedBalance: number | null;
  liveClicks: number;
  atomicViews: number;
  atomicCap: number;
  maxCap?: number;
  attentionWorthScore?: number | null;
  milestoneNotified?: boolean;
  monetizationUnlocked?: boolean;
  atwUpgraded?: boolean;
  pacingSynced?: boolean;
}

export function maskEmailForLog(email: string): string {
  const clean = String(email || "").trim().toLowerCase();
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "***";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const visible = local.length <= 2 ? local[0] || "*" : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export async function processEarnClaim(input: EarnClaimInput): Promise<EarnClaimOutput> {
  const { request, adId, emailKey, deviceId, bonusSeconds, attentionSharePercent, now, logToTerminal } = input;
  let rawCpi = input.rawCpi;

  const clampedBonusSeconds = Math.min(
    20,
    Math.max(0, Math.floor(Number.isFinite(bonusSeconds) ? bonusSeconds : 0))
  );
  // Derive expected share strictly from bounded integer bonusSeconds (never trust unchecked attentionSharePercent)
  const authoritativeShare = 0.492 + (clampedBonusSeconds / 20.0) * 0.328;
  void attentionSharePercent;
  let earnedRateNumber = Math.round(rawCpi * authoritativeShare * 100) / 100;
  if (earnedRateNumber <= 0) {
    earnedRateNumber = Math.round(35.0 * authoritativeShare * 100) / 100;
  }

  let adIdToUnlock: string | null = null;
  let updatedBalance: number | null = null;
  let liveClicks = 0;
  let atomicViews = 1;
  let atomicCap = 1;
  let maxCap = 3;
  let attentionWorthScore: number | null | undefined;
  let isEarnerNowMonetized = false;
  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;
  let fallbackTxRef: string | null = null;
  let fallbackEarningMeta: Record<string, any> | null = null;

  const earnedSetKey = `earned:ads:${emailKey}`;

  // 0a. Ad-credit campaigns are ALWAYS exclusive to unmonetized users:
  // zero cash payout, +1 monetization click toward unlocking monetization.
  const isCreditAd =
    input.adDetail?.is_ad_credit_campaign === true ||
    input.adDetail?.unmonetized_only === true;
  if (isCreditAd) {
    // If /api/seen already recorded this feed token's unmonetized ad-credit view, return idempotently without double-counting.
    if (input.progressAlreadyCounted) {
      return {
        adIdToUnlock: null,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: Math.max(0, Number(input.liveClicksHint || 0)),
        atomicViews: 1,
        atomicCap: Math.max(1, Number(input.adDetail?.user_frequency_cap || 1)),
        pacingSynced: true,
      };
    }
    try {
      let { data: creditRes, error: creditErr } = await (supabaseAdmin as any).rpc(
        "record_unmonetized_credit_ad_view_atomic",
        {
          p_ad_id: adId,
          p_viewer_email: emailKey,
          p_use_shards: true,
        }
      );
      if (
        creditErr &&
        (String(creditErr.code || "") === "PGRST202" ||
          String(creditErr.code || "") === "42883" ||
          String(creditErr.message || "").toLowerCase().includes("p_use_shards"))
      ) {
        const retry = await (supabaseAdmin as any).rpc(
          "record_unmonetized_credit_ad_view_atomic",
          {
            p_ad_id: adId,
            p_viewer_email: emailKey,
          }
        );
        creditRes = retry.data;
        creditErr = retry.error;
      }
      if (creditErr) {
        await releaseBurnedEarnTokensOnServerError(input.burnContext, {
          preserveProgress: Boolean(input.progressAlreadyCounted),
        }).catch(() => {});
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "CREDIT_VIEW_ERROR",
              error: "Unable to record view right now. Please try again.",
            },
            { status: 500 }
          ),
          adIdToUnlock: null,
          earnedRateNumber: 0,
          updatedBalance: null,
          liveClicks: 0,
          atomicViews: 1,
          atomicCap: 1,
        };
      }
      if (!creditRes || creditRes.success === false) {
        const code = String(creditRes?.code || "AD_CREDIT_UNMONETIZED_ONLY");
        const isRetryable = code === "CREDIT_VIEW_RETRY";
        const isServerErr = code === "CREDIT_VIEW_ERROR";
        if (isRetryable || isServerErr) {
          await releaseBurnedEarnTokensOnServerError(input.burnContext, {
            preserveProgress: Boolean(input.progressAlreadyCounted),
          }).catch(() => {});
        }
        const status =
          isRetryable
            ? 503
            : isServerErr
            ? 500
            : code === "AD_CREDIT_UNMONETIZED_ONLY" || code === "ACCOUNT_DEACTIVATED"
            ? 403
            : code === "AD_NOT_FOUND"
            ? 404
            : 400;
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code,
              error: String(creditRes?.error || "Unable to record ad-credit view."),
            },
            { status }
          ),
          adIdToUnlock: null,
          earnedRateNumber: 0,
          updatedBalance: null,
          liveClicks: 0,
          atomicViews: 1,
          atomicCap: 1,
        };
      }
      if (creditRes.campaignCompleted) {
        await evictExhaustedAdCaches(adId).catch(() => {});
      }
      if (typeof cacheUtils.invalidateCachedProfile === "function") {
        await cacheUtils.invalidateCachedProfile(emailKey).catch(() => {});
      }
      return {
        adIdToUnlock: null,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: Number(creditRes.liveClicks || 0),
        atomicViews: Number(creditRes.atomicViews || 1),
        atomicCap: Number(creditRes.atomicCap || 1),
        monetizationUnlocked: Boolean(creditRes.monetizationUnlocked),
        pacingSynced: true,
      };
    } catch {
      await releaseBurnedEarnTokensOnServerError(input.burnContext, {
        preserveProgress: Boolean(input.progressAlreadyCounted),
      }).catch(() => {});
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            code: "CREDIT_VIEW_ERROR",
            error: "Unable to record view right now.",
          },
          { status: 500 }
        ),
        adIdToUnlock: null,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: 0,
        atomicViews: 1,
        atomicCap: 1,
      };
    }
  }

  // 0. Fast-fail mutual target, existing mutual, or unmonetized earn claims BEFORE acquiring earn lock or reserving/incrementing ad impressions
  const adOwnerEmailPre = String(input.adDetail?.user_email || "").toLowerCase().trim();
  const buildMutualNotEarnableOutput = (): EarnClaimOutput => ({
    errorResponse: NextResponse.json(
      {
        success: false,
        code: "MUTUAL_AD_NOT_EARNABLE",
        error: "Mutual ads do not pay earning rewards.",
      },
      { status: 400 }
    ),
    adIdToUnlock: null,
    earnedRateNumber: 0,
    updatedBalance: null,
    liveClicks: 0,
    atomicViews: 1,
    atomicCap: 1,
  });

  if (
    isEmailInMutualTargets(input.adDetail?.mutual_targets, emailKey) ||
    (adOwnerEmailPre && isEmailInMutualTargets(input.cachedProf?.mutuals, adOwnerEmailPre))
  ) {
    return buildMutualNotEarnableOutput();
  }
  const preGate = await checkPreEarnMonetizationGate({
    emailKey,
    cachedProf: input.cachedProf,
    liveClicksHint: input.liveClicksHint,
  });
  const cachedProfPre = preGate.cachedProfPre;
  if (adOwnerEmailPre && isEmailInMutualTargets(cachedProfPre?.mutuals, adOwnerEmailPre)) {
    return buildMutualNotEarnableOutput();
  }
  if (adOwnerEmailPre && cachedProfPre?.mutuals === undefined) {
    try {
      const mQ = supabaseAdmin.from("users")?.select?.("mutuals");
      if (typeof (mQ as any)?.eq === "function") {
        const eqQ = (mQ as any).eq("email", emailKey);
        const { data: mutualRow } =
          typeof eqQ?.maybeSingle === "function" ? await eqQ.maybeSingle() : { data: null };
        if (mutualRow && isEmailInMutualTargets((mutualRow as any).mutuals, adOwnerEmailPre)) {
          return buildMutualNotEarnableOutput();
        }
      }
    } catch {}
  }
  if (preGate.errorOutput) {
    return preGate.errorOutput;
  }

  // 1. Atomic Redis Lua Lock: Verifies ad is NOT in earned:ads:<email> and acquires 30s lock
  if (isRedisReady()) {
    const lockResult = await atomicCheckAndAcquireEarnLock(emailKey, adId, 30);
    if (!lockResult.allowed) {
      if (lockResult.code === "ALREADY_EARNED") {
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "ALREADY_EARNED",
              error: "This ad reward has already been claimed on your account.",
            },
            { status: 400 }
          ),
          adIdToUnlock: null,
          earnedRateNumber: 0,
          updatedBalance: null,
          liveClicks: 0,
          atomicViews: 1,
          atomicCap: 1,
        };
      }
      if (lockResult.code === "CONCURRENT_CLAIM") {
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "CONCURRENT_CLAIM",
              error: "An earn transaction for this ad is currently being processed on another device.",
            },
            { status: 429 }
          ),
          adIdToUnlock: null,
          earnedRateNumber: 0,
          updatedBalance: null,
          liveClicks: 0,
          atomicViews: 1,
          atomicCap: 1,
        };
      }
    }
    adIdToUnlock = adId;
  }

  logToTerminal(
    `\n========================================================================\n🟢 [EARN CLAIM INITIATED]\n   👤 User       : ${maskEmailForLog(emailKey)}\n   📢 Ad ID      : ${adId}\n   📊 Base CPI   : ₦${rawCpi.toFixed(2)}\n   ⏱️ Focus Bonus: +${clampedBonusSeconds}s (${Math.round(authoritativeShare * 100)}% Rate: ₦${earnedRateNumber.toFixed(2)})\n========================================================================\n`
  );

  // 1a. Enforce unified strict retargeting cadence (`24h / dailyUserCap`) via Redis (or DB fallback)
  // matching Feed & SQL `minSpacingMs` so every ad shown in feed is earnable when shown.
  const detailRef = input.adDetail;
  const detailPlan = detailRef ? computeCampaignBroadeningPlan(detailRef as any, now) : null;
  let effectiveUserCapPre = detailPlan
    ? detailPlan.effectiveUserCap
    : Math.max(1, Number(detailRef?.user_frequency_cap || 1));
  let dailyRetargetCap = detailPlan
    ? detailPlan.dailyUserCap
    : Math.max(
        1,
        Math.ceil(
          Math.max(1, Number(detailRef?.user_frequency_cap || 1)) /
            Math.max(1, Number(detailRef?.campaign_days || 1))
        )
      );
  if (detailRef?.retarget_spec) {
    const normalizedSpec = normalizeSavedAudienceSpec(detailRef.retarget_spec, {
      preserveStoredAdvertiserId: true,
    });
    const retargetAdvId = extractRetargetAdvertiserId(detailRef);
    const adOwnerUserId =
      typeof detailRef.user_id === "string" && UUID_RE.test(detailRef.user_id.trim())
        ? detailRef.user_id.trim().toLowerCase()
        : adOwnerEmailPre
        ? await resolveUserIdByEmail(adOwnerEmailPre).catch(() => null)
        : null;
    const rawViewerId =
      typeof cachedProfPre?.id === "string" && UUID_RE.test(cachedProfPre.id.trim())
        ? cachedProfPre.id.trim().toLowerCase()
        : await resolveUserIdByEmail(emailKey).catch(() => null);
    if (
      retargetAdvId &&
      rawViewerId &&
      retargetAdvId !== rawViewerId &&
      adOwnerUserId &&
      adOwnerUserId === retargetAdvId
    ) {
      const [savedMatches, savedEnrolledMap] = await Promise.all([
        matchViewerSavedAudiences(rawViewerId, [retargetAdvId], supabaseAdmin).catch(() => new Map()),
        normalizedSpec?.mode === "custom"
          ? loadSavedAudienceEnrolledCounts([adId], supabaseAdmin).catch(
              () => ({} as Record<string, number>)
            )
          : Promise.resolve({} as Record<string, number>),
      ]);
      const savedEnrolledCount = Math.max(0, Number(savedEnrolledMap[adId] || 0));
      let alreadyEnrolledViewsPre = 0;
      if (normalizedSpec?.mode === "custom" && savedEnrolledCount >= (normalizedSpec.targetCount ?? 1)) {
        if (isRedisReady()) {
          const cachedV = await redisConnection
            .hget(`user:freq_lifetime:${emailKey}`, adId)
            .catch(() => null);
          const parsedV = Number(cachedV);
          if (Number.isFinite(parsedV) && parsedV > 0) {
            alreadyEnrolledViewsPre = Math.floor(parsedV);
          }
        }
        if (alreadyEnrolledViewsPre === 0) {
          try {
            let impQ = supabaseAdmin
              .from("ad_impressions")
              .select("view_count")
              .eq("ad_id", adId);
            impQ = rawViewerId ? impQ.eq("user_id", rawViewerId) : impQ.eq("user_email", emailKey);
            const { data: impRow } = await impQ.maybeSingle();
            if (impRow) {
              alreadyEnrolledViewsPre = Math.max(0, Math.floor(Number(impRow.view_count || 0)));
            }
          } catch {}
        }
      }
      const savedDecision = evaluateSavedAudienceDelivery({
        rawSpec: detailRef.retarget_spec,
        viewerMatch: savedMatches.get(retargetAdvId) ?? null,
        alreadyEnrolledViews: alreadyEnrolledViewsPre,
        savedEnrolledCount,
        broadeningStage: detailPlan?.broadeningStage ?? 0,
        nowMs: now,
        adCreatedAt: detailRef.created_at ?? null,
      });
      if (savedDecision.effectiveCapOverride !== null) {
        const safeDaysPre = Math.max(
          1,
          Math.min(365, Math.floor(Number(detailRef?.campaign_days || 1) || 1))
        );
        const boostedCap = Math.min(
          MAX_SAVED_FREQUENCY_CAP,
          Math.max(effectiveUserCapPre, savedDecision.effectiveCapOverride)
        );
        if (boostedCap > effectiveUserCapPre) {
          effectiveUserCapPre = boostedCap;
          dailyRetargetCap = Math.max(
            dailyRetargetCap,
            Math.ceil(effectiveUserCapPre / safeDaysPre)
          );
        }
      }
    }
  }
  const earnCdKey = `ad:earn_cd:${emailKey}:${adId}`;
  const retargetError =
    effectiveUserCapPre > 1
      ? await checkRetargetCooldownGate({
          adId,
          emailKey,
          now,
          dailyRetargetCap,
          earnCdKey,
          adIdToUnlock,
        })
      : null;
  if (retargetError) {
    return retargetError;
  }

  // 1b. Atomic Redis Budget Guard (C-05): Reserve 1 paid impression slot BEFORE allowing p_skip_ad_counter=true.
  // Rec #15: When used:feed_progress was already burned for this exact feed token (via /api/seen,
  // CTA click, or Poll vote), that action ALREADY reserved/decremented ad:budget_rem and counted
  // the impression + monetization_clicks — so skip reserving a second slot to avoid double-counting!
  // P0 #3: When Mutual+ burned used:feed_progress FIRST (`mutualOnlyProgress = true`), Mutual+ did NOT
  // reserve ad:budget_rem or increment paid impression_count — so Earn+ MUST still reserve budget and
  // increment paid impression_count (while keeping p_skip_progress_counter = true so clicks stay +1!).
  const progressAlreadyCounted = Boolean(input.progressAlreadyCounted);
  let geoViewCommitted = false;
  const earnViewerGeo = extractViewerGeoFromHeaders(request);
  const mutualOnlyProgress = Boolean(input.mutualOnlyProgress);
  const paidImpressionAlreadyCounted = progressAlreadyCounted && !mutualOnlyProgress;
  // True when /api/campaigns/click, /api/campaigns/poll/vote, or Mutual+ (NOT /api/seen) burned
  // used:feed_progress, so ClickHouse "view" & bufferAdImpressionTelemetry were never recorded yet.
  const shouldEmitViewTelemetry =
    !paidImpressionAlreadyCounted || Boolean(input.progressBurnedWithoutViewTelemetry);
  const setEarnCdWithOptionalGeo = async (resolvedDailyCap: number) => {
    const spacingMs = computeEarnRetargetSpacingMs(resolvedDailyCap);
    const spacingTtlSec = Math.max(60, Math.floor(spacingMs / 1000) - 120);
    const nextAtMs = now + spacingMs - 120_000;
    if (
      !paidImpressionAlreadyCounted &&
      !geoViewCommitted &&
      typeof (redisConnection as any).pipeline === "function"
    ) {
      const pipe = (redisConnection as any).pipeline();
      if (pipe && typeof pipe.set === "function" && typeof pipe.exec === "function") {
        pipe.set(earnCdKey, String(nextAtMs), "EX", spacingTtlSec);
        const geoPlan = getGeoPipelinePlan(adId, earnViewerGeo, "view", 1);
        const queued = geoPlan
          ? queueGeoCommandsOnPipe(pipe, adId, earnViewerGeo, "view", 1)
          : false;
        const pipeRes = await pipe.exec().catch(() => null);
        if (queued && geoPlan && Array.isArray(pipeRes) && pipeRes.length > 1) {
          const geoCheck = analyzeGeoPipelineTail(
            geoPlan,
            pipeRes.slice(1, 1 + geoPlan.cmdCount)
          );
          if (geoCheck.allCommitted) {
            geoViewCommitted = true;
          } else if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
            scheduleAdGeoPatch(adId, earnViewerGeo, "view", {
              country: geoCheck.missing.country,
              region: geoCheck.missing.region,
              dirty: geoCheck.missing.dirty,
              delta: 1,
            });
            geoViewCommitted = true;
          }
        }
        return;
      }
    }
    await redisConnection.set(earnCdKey, String(nextAtMs), "EX", spacingTtlSec).catch(() => {});
  };
  let budgetReservedInRedis = false;
  let reserveSlotFn: typeof impressionBuffer.reserveAdBudgetSlot | undefined;
  let releaseSlotFn: typeof impressionBuffer.releaseAdBudgetSlot | undefined;
  try {
    reserveSlotFn = impressionBuffer.reserveAdBudgetSlot;
    releaseSlotFn = impressionBuffer.releaseAdBudgetSlot;
  } catch {}

  if (!paidImpressionAlreadyCounted && isRedisReady() && typeof reserveSlotFn === "function") {
    const budgetCheck = await reserveSlotFn(adId);
    if (budgetCheck.exhausted) {
      await evictExhaustedAdCaches(adId);
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            code: "CAMPAIGN_COMPLETED",
            error: "This campaign has already reached its purchased impression limit.",
          },
          { status: 400 }
        ),
        adIdToUnlock,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: 0,
        atomicViews: 1,
        atomicCap: 1,
      };
    }
    budgetReservedInRedis = budgetCheck.reserved;
  }

  // 2. Authoritative Atomic Transaction in PostgreSQL (Single ACID RPC)
  // SQL computes payout strictly from addsactive.cost_per_impression + bounded p_bonus_seconds
  // and ignores p_expected_rate (passed as null on 7/6-arg calls; sent strictly on legacy 5-arg retry).
  const skipAdCounterArg = budgetReservedInRedis || paidImpressionAlreadyCounted;
  const isSignatureMismatchErr = (err: any): boolean => {
    const code = String(err?.code || "");
    const msg = String(err?.message || "").toLowerCase();
    return (
      code === "42883" ||
      code === "PGRST202" ||
      msg.includes("could not find the function")
    );
  };

  let { data: atomicResult, error: atomicErr } = progressAlreadyCounted
    ? await supabaseAdmin.rpc("claim_ad_earning_atomic", {
        p_ad_id: adId,
        p_user_email: emailKey,
        p_expected_rate: null,
        p_device_id: deviceId || null,
        p_skip_ad_counter: skipAdCounterArg,
        p_bonus_seconds: clampedBonusSeconds,
        p_skip_progress_counter: true,
      })
    : await supabaseAdmin.rpc("claim_ad_earning_atomic", {
        p_ad_id: adId,
        p_user_email: emailKey,
        p_expected_rate: null,
        p_device_id: deviceId || null,
        p_skip_ad_counter: skipAdCounterArg,
        p_bonus_seconds: clampedBonusSeconds,
      });

  // Pre-Rec #15 6-arg fallback if p_skip_progress_counter is not yet deployed
  if (atomicErr && progressAlreadyCounted && isSignatureMismatchErr(atomicErr)) {
    const retry6 = await supabaseAdmin.rpc("claim_ad_earning_atomic", {
      p_ad_id: adId,
      p_user_email: emailKey,
      p_expected_rate: null,
      p_device_id: deviceId || null,
      p_skip_ad_counter: skipAdCounterArg,
      p_bonus_seconds: clampedBonusSeconds,
    });
    atomicResult = retry6.data;
    atomicErr = retry6.error;
  }

  // Legacy pre-Rec #11 5-arg fallback
  if (atomicErr && isSignatureMismatchErr(atomicErr)) {
    const retryRes = await supabaseAdmin.rpc("claim_ad_earning_atomic", {
      p_ad_id: adId,
      p_user_email: emailKey,
      p_expected_rate: earnedRateNumber,
      p_device_id: deviceId || null,
      p_skip_ad_counter: skipAdCounterArg,
    });
    atomicResult = retryRes.data;
    atomicErr = retryRes.error;
  }

  if (budgetReservedInRedis && (atomicErr || !atomicResult || !atomicResult.success)) {
    if (typeof releaseSlotFn === "function") {
      await releaseSlotFn(adId).catch(() => {});
    }
    budgetReservedInRedis = false;
  }

  const isLegitRejection = Boolean(
    atomicResult && !atomicResult.success && LEGIT_REJECTION_CODES.has(String(atomicResult.code || ""))
  );
  const shouldUseFallback = Boolean(atomicErr || !atomicResult || (!atomicResult.success && !isLegitRejection));

  if (shouldUseFallback) {
    const errCode = String((atomicErr as any)?.code || "");
    const errMsg = String(atomicErr?.message || "").toLowerCase();
    const isMissingRpcFn =
      errCode === "42883" ||
      errCode === "PGRST202" ||
      errMsg.includes("could not find the function") ||
      (errMsg.includes("claim_ad_earning_atomic") && errMsg.includes("does not exist"));

    // Fail closed in production on transient RPC errors/timeouts to prevent non-atomic balance overwrites
    if (process.env.NODE_ENV === "production" && !process.env.VITEST && !isMissingRpcFn) {
      console.error(
        "❌ claim_ad_earning_atomic failed in production (failing closed):",
        atomicErr?.message || atomicResult?.error || "RPC error"
      );
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            code: "SERVICE_UNAVAILABLE",
            error: "Reward processing is temporarily busy. Please try again in a moment.",
          },
          { status: 503 }
        ),
        adIdToUnlock,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: 0,
        atomicViews: 0,
        atomicCap: 1,
        maxCap: 1,
      };
    }

    console.warn(
      "⚠️ Running direct DB fallback for earn claim:",
      atomicErr?.message || atomicResult?.error || "RPC unavailable"
    );

    const fb = await runEarnClaimFallback({
      adId,
      emailKey,
      adIdToUnlock,
      rawCpi,
      bonusSeconds: clampedBonusSeconds,
      now,
      evictExhaustedAdCaches,
      progressAlreadyCounted,
    });

    if (fb.errorResponse) {
      if (fb.errorResponse.status >= 500) {
        await releaseBurnedEarnTokensOnServerError(input.burnContext, {
          preserveProgress: Boolean(input.progressAlreadyCounted),
        }).catch(() => {});
      }
      return {
        errorResponse: fb.errorResponse,
        adIdToUnlock,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: 0,
        atomicViews: fb.atomicViews,
        atomicCap: fb.atomicCap,
        maxCap: fb.maxCap,
      };
    }

    rawCpi = fb.rawCpi;
    earnedRateNumber = fb.earnedRateNumber;
    updatedBalance = fb.updatedBalance;
    liveClicks = fb.liveClicks;
    atomicViews = fb.atomicViews;
    atomicCap = fb.atomicCap;
    maxCap = fb.maxCap;
    attentionWorthScore = fb.attentionWorthScore;
    isEarnerNowMonetized = fb.isEarnerNowMonetized;
    milestoneNotified = fb.milestoneNotified;
    monetizationUnlocked = fb.monetizationUnlocked;
    atwUpgraded = fb.atwUpgraded;
    fallbackTxRef = fb.transactionReference ?? null;
    fallbackEarningMeta = fb.earningMetadata ?? null;
    if (atomicCap > 1 && isRedisReady()) {
      const resolvedFbDailyCap = Math.max(
        1,
        Number(fb.dailyUserCap ?? dailyRetargetCap ?? 1)
      );
      await setEarnCdWithOptionalGeo(resolvedFbDailyCap);
    }
  } else if (atomicResult && !atomicResult.success) {
    console.warn("⚠️ [POST /api/earn] Atomic DB claim rejected:", atomicResult);
    const rejViews = Number(atomicResult.views ?? atomicResult.views_used ?? 0);
    const rejCap = Number(atomicResult.cap ?? atomicResult.max_views ?? 0);
    const rejStage = Number(atomicResult.broadening_stage ?? 0);
    const rejMaxPossible = rejCap > 0 ? rejCap + (rejStage >= 2 ? 0 : rejStage === 1 ? 1 : 2) : 0;
    if (
      isRedisReady() &&
      ((atomicResult.code === "ALREADY_EARNED" && rejCap <= 1) ||
        (atomicResult.code === "FREQUENCY_CAP_REACHED" && rejMaxPossible > 0 && rejViews >= rejMaxPossible))
    ) {
      await redisConnection.sadd(earnedSetKey, adId).catch(() => {});
    }
    const statusCode =
      atomicResult.code === "CONCURRENT_CLAIM" || atomicResult.code === "RETARGET_COOLDOWN"
        ? 429
        : atomicResult.code === "SLOTS_RESERVED"
        ? 409
        : atomicResult.code === "USER_SUSPENDED" ||
          atomicResult.code === "ACCOUNT_DEACTIVATED" ||
          atomicResult.code === "MONETIZATION_REQUIRED"
        ? 403
        : atomicResult.code === "CAMPAIGN_NOT_FOUND" || atomicResult.code === "AD_NOT_FOUND"
        ? 404
        : 400;
    return {
      errorResponse: NextResponse.json(
        {
          success: false,
          code: atomicResult.code || "ALREADY_EARNED",
          error: atomicResult.error || "Reward for this ad has already been credited.",
          views: atomicResult.views ?? atomicResult.views_used,
          cap: atomicResult.cap ?? atomicResult.max_views,
          ...(atomicResult.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: atomicResult.retryAfterSeconds }
            : {}),
        },
        { status: statusCode }
      ),
      adIdToUnlock,
      earnedRateNumber: 0,
      updatedBalance: null,
      liveClicks: 0,
      atomicViews: 1,
      atomicCap: 1,
    };
  } else if (atomicResult && atomicResult.success) {
    const rawAtomicBalance = atomicResult.balance ?? atomicResult.new_balance;
    const parsedAtomicBalance =
      typeof rawAtomicBalance === "number"
        ? Number.isFinite(rawAtomicBalance)
          ? rawAtomicBalance
          : null
        : typeof rawAtomicBalance === "string" && rawAtomicBalance.trim() !== ""
          ? Number.isFinite(Number(rawAtomicBalance))
            ? Number(rawAtomicBalance)
            : null
          : null;
    updatedBalance = parsedAtomicBalance;
    liveClicks = Number(atomicResult.clicks ?? atomicResult.new_clicks);
    earnedRateNumber = Number(
      atomicResult.net_credited ?? atomicResult.amount ?? atomicResult.earned_amount ?? 0
    );
    atomicViews = Number(atomicResult.views_used ?? atomicResult.views ?? atomicResult.ad_views ?? 1);
    attentionWorthScore = atomicResult.attention_worth_score;
    const atomicHasCancelled =
      atomicResult.has_cancelled_monetization === true ||
      String(atomicResult.has_cancelled_monetization ?? "").trim().toLowerCase() === "true";
    const rawAtomicMonetized = atomicResult.is_monetized ?? atomicResult.monetized;
    isEarnerNowMonetized =
      !atomicHasCancelled &&
      (rawAtomicMonetized === undefined || rawAtomicMonetized === null
        ? liveClicks >= 500
        : rawAtomicMonetized === true ||
          ["true", "yes", "1", "t"].includes(String(rawAtomicMonetized).trim().toLowerCase()));
    if (atomicResult.raw_cpi && Number(atomicResult.raw_cpi) > 0) {
      rawCpi = Number(atomicResult.raw_cpi);
    }
    if (atomicResult.max_views || atomicResult.cap) {
      atomicCap = Number(atomicResult.max_views ?? atomicResult.cap);
      const stage = Number(atomicResult.broadening_stage ?? 0);
      const remainingHeadroom = stage >= 2 ? 0 : stage === 1 ? 1 : 2;
      maxCap = Math.min(5_000_000, atomicCap + remainingHeadroom);
    }
    if (atomicResult.is_exhausted || atomicResult.completed) {
      const revealTask =
        adOwnerEmailPre && !input.adDetail?.is_admin_post && rawCpi > 0
          ? import("@/lib/ads/savedAudienceServer")
              .then((m) => m.invalidateSavedAudienceCacheByEmail?.(adOwnerEmailPre))
              .catch(() => {})
          : Promise.resolve();
      await Promise.allSettled([evictExhaustedAdCaches(adId), revealTask]);
    }
    // Only buffer impression in Redis when SQL skipped incrementing addsactive.impression_count
    // AND a paid impression was not already counted by /api/seen, CTA click, or Poll vote.
    if (budgetReservedInRedis && !paidImpressionAlreadyCounted && isRedisReady()) {
      bufferAdImpression(adId).catch(() => {});
    }
    if (mutualOnlyProgress && isRedisReady()) {
      const earnTokHash = String(input.tokenHash || "").trim();
      if (earnTokHash) {
        redisConnection
          .set(`used:feed_progress_paid:${earnTokHash}`, "1", "EX", 7500, "NX")
          .catch(() => {});
      }
    }
    if (atomicCap > 1 && isRedisReady()) {
      const resolvedDailyCap = Math.max(
        1,
        Number(atomicResult.daily_user_cap ?? dailyRetargetCap ?? 1)
      );
      await setEarnCdWithOptionalGeo(resolvedDailyCap);
    }
    if (!atomicResult.affiliate_credited && isEarnerNowMonetized && earnedRateNumber > 0) {
      await creditAffiliatePlatformShare(rawCpi, adId, emailKey).catch(() => {});
    }
  }

  // Emit ClickHouse telemetry on BOTH primary atomic RPC and direct DB fallback paths
  // (all rejection/error branches above returned early).
  // Viewer geo view rides on syncPostEarnCaches's single existing Redis pipeline (zero extra RTTs)
  // for atomicCap <= 1 (and any case where earnCd pipeline did not already commit it), falling back
  // to scheduleAdGeoDelta only if Redis is offline, mocked, or the pipeline fails.
  const deviceType = resolveClickHouseDeviceType(request);
  const geoCountry = resolveClickHouseCountry(request);
  const earnTokenHash = String(input.tokenHash || "").trim();
  const clickHouseEventId = earnTokenHash
    ? `${shouldEmitViewTelemetry ? "view" : "earn"}_${adId}_${earnTokenHash.slice(0, 32)}`
    : undefined;
  const { streamImpressionsToClickHouse } = await import("@/lib/clickhouse");
  streamImpressionsToClickHouse([
    {
      ...(clickHouseEventId ? { event_id: clickHouseEventId } : {}),
      ad_id: adId,
      user_email: emailKey,
      cost_per_impression: shouldEmitViewTelemetry ? rawCpi : 0,
      interaction_type: shouldEmitViewTelemetry ? "view" : "earn_claim",
      device_type: deviceType,
      country: geoCountry,
    },
  ]).catch(() => {});

  // 3. Agent commission deduction & direct referrer credit
  const authoritativeBonusSeconds =
    typeof atomicResult?.bonus_seconds === "number" && Number.isFinite(atomicResult.bonus_seconds)
      ? Math.min(20, Math.max(0, Math.floor(atomicResult.bonus_seconds)))
      : clampedBonusSeconds;
  const focusDurationSeconds = 20 + authoritativeBonusSeconds;
  const txRef: string | null =
    (typeof atomicResult?.transaction_reference === "string" && atomicResult.transaction_reference.trim()
      ? atomicResult.transaction_reference.trim()
      : null) || fallbackTxRef;
  const resolvedEarningMeta =
    (atomicResult?.earning_metadata && typeof atomicResult.earning_metadata === "object"
      ? atomicResult.earning_metadata
      : null) || fallbackEarningMeta;
  const commissionAppliedAtomically = Boolean(atomicResult?.agent_commission_applied);
  const rawAtomicCommAmount = Number(atomicResult?.agent_commission_amount ?? 0);
  const atomicCommAmount =
    commissionAppliedAtomically && Number.isFinite(rawAtomicCommAmount) && rawAtomicCommAmount > 0
      ? rawAtomicCommAmount
      : 0;
  const rawAtomicGross = Number(atomicResult?.gross_credited);
  const grossEarnedBeforeAgent =
    commissionAppliedAtomically && Number.isFinite(rawAtomicGross) && rawAtomicGross >= earnedRateNumber
      ? rawAtomicGross
      : commissionAppliedAtomically
      ? Math.round((earnedRateNumber + atomicCommAmount) * 100) / 100
      : earnedRateNumber;
  let agentDeductedForLedger = atomicCommAmount;

  if (
    !commissionAppliedAtomically &&
    isEarnerNowMonetized &&
    earnedRateNumber > 0 &&
    updatedBalance !== null &&
    !isNaN(updatedBalance)
  ) {
    try {
      const { applyAgentCommissionOnEarning } = await import("@/lib/agentSystem");
      const agentSplit = await applyAgentCommissionOnEarning({
        earnerEmail: emailKey,
        grossEarnedAmount: earnedRateNumber,
        currentEarnerBalance: updatedBalance,
        adId,
      });
      if ((agentSplit?.deductedAmount || 0) > 0) {
        agentDeductedForLedger = agentSplit.deductedAmount;
        earnedRateNumber = agentSplit.netEarnerAmount;
        updatedBalance = agentSplit.adjustedEarnerBalance;
      }
    } catch (agentSplitErr) {
      console.warn("⚠️ Agent earning split warning in /api/earn:", agentSplitErr);
    }
  } else if (
    commissionAppliedAtomically &&
    atomicCommAmount > 0 &&
    isRedisReady() &&
    typeof (redisConnection as any).set === "function"
  ) {
    const uplineEmailAtomic =
      typeof atomicResult?.agent_email === "string" && atomicResult.agent_email.trim()
        ? atomicResult.agent_email.toLowerCase().trim()
        : null;
    if (uplineEmailAtomic) {
      const gateOk = await redisConnection
        .set(`agent:inv_gate:${uplineEmailAtomic}`, "1", "EX", 5, "NX")
        .catch(() => null);
      if (gateOk === "OK") {
        await Promise.allSettled([
          typeof cacheUtils.invalidateCachedProfile === "function"
            ? Promise.resolve(cacheUtils.invalidateCachedProfile(uplineEmailAtomic)).catch(() => {})
            : Promise.resolve(),
          deleteRedisKeysClusterSafe(redisConnection, [
            `agent:upline_fast:${uplineEmailAtomic}`,
            `agent:net_cache:${uplineEmailAtomic}`,
          ]),
        ]);
      }
      await deleteRedisKeysClusterSafe(redisConnection, [
        `agent:upline_fast:${emailKey}`,
        `agent:net_cache:${emailKey}`,
      ]);
    }
  }

  // Non-blocking impression dwell-time & earned telemetry (for Admin Audience Intelligence).
  // When /api/seen already recorded this feed token (`!shouldEmitViewTelemetry`), do NOT
  // double-count the view delta or the 20s base dwell already buffered by /api/seen; still credit
  // `earnedDelta` and any incremental dwell time beyond 20s.
  // When CTA/Poll burned `used:feed_progress` without `/api/seen` (`progressBurnedWithoutViewTelemetry`),
  // record the full dwell time and viewDelta = 1 since neither CTA click nor Poll vote records them.
  const telemetryFocusDelta = shouldEmitViewTelemetry
    ? focusDurationSeconds
    : Math.max(0, focusDurationSeconds - 20);
  const telemetryViewDelta = shouldEmitViewTelemetry ? 1 : 0;
  bufferAdImpressionTelemetry(
    adId,
    emailKey,
    telemetryFocusDelta,
    Math.max(0, Number(earnedRateNumber) || 0),
    telemetryViewDelta
  ).catch(() => {});

  // Synchronize earning statement ledger row when legacy commission applied or brand fell back to "Advertiser".
  // When agent_commission_applied = true, SQL already wrote payments.amount = earner_net matching ledger_entries.
  await syncClaimLedgerRow({
    txRef,
    emailKey,
    agentDeductedForLedger,
    earnedRateNumber,
    focusDurationSeconds,
    clampedBonusSeconds: authoritativeBonusSeconds,
    resolvedEarningMeta,
    skipAmountUpdate: commissionAppliedAtomically,
  });

  // Record tamper-evident chained HMAC-SHA-256 seal (`op_type = 'earning'`)
  // after final net amount & agent commission fee are known.
  if (txRef && grossEarnedBeforeAgent > 0 && isEarnerNowMonetized) {
    await recordEarningLedgerSealWeb({
      txRef,
      emailKey,
      grossAmountNgn: grossEarnedBeforeAgent,
      netAmountNgn: earnedRateNumber,
      agentFeeNgn: agentDeductedForLedger,
    });
  }

  // Capture pre-update cached profile metadata before syncPostEarnCaches overwrites it
  const prevCachedProf =
    cachedProfPre ??
    (typeof cacheUtils.getCachedProfile === "function"
      ? await Promise.resolve(cacheUtils.getCachedProfile<any>(emailKey)).catch(() => null)
      : null);

  // 4. Sync Redis caches, statement/monetize invalidation & live broadcasts
  try {
    if (typeof impressionBuffer.recordL1UserAdImpression === "function") {
      impressionBuffer.recordL1UserAdImpression(emailKey, adId, {
        absoluteViewCount: atomicViews,
      });
    }
  } catch {}
  const hasCancelledResolved = Boolean(
    atomicResult?.has_cancelled_monetization ?? prevCachedProf?.has_cancelled_monetization
  );

  const shouldQueueGeoInSync = Boolean(
    !paidImpressionAlreadyCounted && !geoViewCommitted && isRedisReady()
  );
  await syncPostEarnCaches({
    emailKey,
    adId,
    liveClicks,
    updatedBalance,
    atomicViews,
    atomicCap,
    maxCap,
    attentionWorthScore: attentionWorthScore ?? prevCachedProf?.attention_worth_score,
    cachedProf: prevCachedProf,
    includePacingAndSeen: true,
    hasCancelledMonetization: hasCancelledResolved,
    skipImpressionFreqIncrement: paidImpressionAlreadyCounted,
    ...(shouldQueueGeoInSync
      ? {
          viewerGeo: earnViewerGeo,
          onGeoCommitted: () => {
            geoViewCommitted = true;
          },
        }
      : {}),
  });
  if (!paidImpressionAlreadyCounted && !geoViewCommitted) {
    scheduleAdGeoDelta(adId, earnViewerGeo, "view");
  }

  const isExemptEarn = isExemptFromBarriersAndInactivity(emailKey, prevCachedProf);
  const resolvedScore = attentionWorthScore ?? prevCachedProf?.attention_worth_score;
  const earnTier = computeAtwTierDetails(liveClicks, atomicResult?.atw_tier, isExemptEarn, resolvedScore);

  const milestoneRes = await notifyAtomicEarnMilestones({
    emailKey,
    atomicResult,
    prevCachedProf,
    liveClicks,
    hasCancelledResolved,
    isEarnerNowMonetized,
    isExemptEarn,
    resolvedScore,
    earnTierCode: earnTier.tierCode,
  });
  if (milestoneRes) {
    monetizationUnlocked = milestoneRes.monetizationUnlocked;
    atwUpgraded = milestoneRes.atwUpgraded;
    milestoneNotified = milestoneRes.milestoneNotified;
  }

  await publishEarnSideEffects({
    emailKey,
    adId,
    earnedRateNumber,
    updatedBalance: updatedBalance ?? 0,
    liveClicks,
    atwTierCode: earnTier.tierCode,
    deviceId,
    viewerProfile: prevCachedProf,
  });

  return {
    adIdToUnlock,
    earnedRateNumber,
    updatedBalance,
    liveClicks,
    atomicViews,
    atomicCap,
    maxCap,
    attentionWorthScore: resolvedScore,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
    pacingSynced: true,
  };
}
