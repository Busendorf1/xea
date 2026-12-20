import { NextRequest, NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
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
import { syncPostEarnCaches, publishEarnSideEffects } from "./redisSync";
import { runEarnClaimFallback } from "./claimFallback";
import { bufferAdImpressionTelemetry } from "@/lib/admin/marketTelemetryBuffer";
import {
  checkPreEarnMonetizationGate,
  checkRetargetCooldownGate,
  evictExhaustedAdCaches,
  notifyAtomicEarnMilestones,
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

export async function processEarnClaim(input: EarnClaimInput): Promise<EarnClaimOutput> {
  const { request, adId, emailKey, deviceId, bonusSeconds, attentionSharePercent, now, logToTerminal } = input;
  let rawCpi = input.rawCpi;

  let earnedRateNumber = Math.round(rawCpi * attentionSharePercent * 100) / 100;
  if (earnedRateNumber <= 0) {
    earnedRateNumber = Math.round(25.0 * attentionSharePercent * 100) / 100;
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
    `\n========================================================================\n🟢 [EARN CLAIM INITIATED]\n   👤 User Email : ${emailKey}\n   📢 Ad ID      : ${adId}\n   📊 Base CPI   : ₦${rawCpi.toFixed(2)}\n   ⏱️ Focus Bonus: +${bonusSeconds}s (${Math.round(attentionSharePercent * 100)}% Rate: ₦${earnedRateNumber.toFixed(2)})\n========================================================================\n`
  );

  // 1a. Enforce unified strict retargeting cadence (`24h / dailyUserCap`) via Redis (or DB fallback)
  // matching Feed & SQL `minSpacingMs` so every ad shown in feed is earnable when shown.
  const detailRef = input.adDetail;
  const detailPlan = detailRef ? computeCampaignBroadeningPlan(detailRef as any, now) : null;
  const effectiveUserCapPre = detailPlan
    ? detailPlan.effectiveUserCap
    : Math.max(1, Number(detailRef?.user_frequency_cap || 1));
  const dailyRetargetCap = detailPlan
    ? detailPlan.dailyUserCap
    : Math.max(
        1,
        Math.ceil(
          Math.max(1, Number(detailRef?.user_frequency_cap || 1)) /
            Math.max(1, Number(detailRef?.campaign_days || 1))
        )
      );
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

  // 1b. Atomic Redis Budget Guard (C-05): Reserve 1 paid impression slot BEFORE allowing p_skip_ad_counter=true
  let budgetReservedInRedis = false;
  let reserveSlotFn: typeof impressionBuffer.reserveAdBudgetSlot | undefined;
  let releaseSlotFn: typeof impressionBuffer.releaseAdBudgetSlot | undefined;
  try {
    reserveSlotFn = impressionBuffer.reserveAdBudgetSlot;
    releaseSlotFn = impressionBuffer.releaseAdBudgetSlot;
  } catch {}

  if (isRedisReady() && typeof reserveSlotFn === "function") {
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
  const { data: atomicResult, error: atomicErr } = await supabaseAdmin.rpc("claim_ad_earning_atomic", {
    p_ad_id: adId,
    p_user_email: emailKey,
    p_expected_rate: earnedRateNumber,
    p_device_id: deviceId || null,
    p_skip_ad_counter: budgetReservedInRedis,
  });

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
      bonusSeconds,
      now,
      evictExhaustedAdCaches,
    });

    if (fb.errorResponse) {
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
    updatedBalance = Number(atomicResult.balance ?? atomicResult.new_balance);
    liveClicks = Number(atomicResult.clicks ?? atomicResult.new_clicks);
    earnedRateNumber = Number(
      atomicResult.net_credited ?? atomicResult.amount ?? atomicResult.earned_amount ?? 0
    );
    atomicViews = Number(atomicResult.views_used ?? atomicResult.views ?? atomicResult.ad_views ?? 1);
    attentionWorthScore = atomicResult.attention_worth_score;
    isEarnerNowMonetized = Boolean(
      atomicResult.is_monetized ?? atomicResult.monetized ?? liveClicks >= 500
    );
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
      await evictExhaustedAdCaches(adId);
    }
    // Only buffer impression in Redis when SQL skipped incrementing addsactive.impression_count
    if (budgetReservedInRedis && isRedisReady()) {
      bufferAdImpression(adId).catch(() => {});
    }
    if (atomicCap > 1 && isRedisReady()) {
      const resolvedDailyCap = Math.max(
        1,
        Number(atomicResult.daily_user_cap ?? dailyRetargetCap ?? 1)
      );
      const spacingMs = computeEarnRetargetSpacingMs(resolvedDailyCap);
      const spacingTtlSec = Math.max(60, Math.floor(spacingMs / 1000) - 120);
      const nextAtMs = now + spacingMs - 120_000;
      await redisConnection.set(earnCdKey, String(nextAtMs), "EX", spacingTtlSec).catch(() => {});
    }
    if (!atomicResult.affiliate_credited && isEarnerNowMonetized && earnedRateNumber > 0) {
      await creditAffiliatePlatformShare(rawCpi, adId, emailKey).catch(() => {});
    }

    const ua = request.headers.get("user-agent") || "";
    const deviceType = /Mobile|Android|iP(hone|od|ad)/i.test(ua) ? "mobile" : "desktop";
    const geoCountry =
      request.headers.get("x-vercel-ip-country") || request.headers.get("cf-ipcountry") || "Global";
    const { streamImpressionsToClickHouse } = await import("@/lib/clickhouse");
    streamImpressionsToClickHouse([
      {
        ad_id: adId,
        user_email: emailKey,
        cost_per_impression: rawCpi,
        interaction_type: "view",
        device_type: deviceType,
        country: geoCountry,
      },
    ]).catch(() => {});
  }

  // 3. Agent commission deduction & direct referrer credit
  const clampedBonusSeconds = Math.min(20, Math.max(0, Math.round(bonusSeconds || 0)));
  const focusDurationSeconds = 20 + clampedBonusSeconds;
  const txRef: string | null =
    (typeof atomicResult?.transaction_reference === "string" && atomicResult.transaction_reference.trim()
      ? atomicResult.transaction_reference.trim()
      : null) || fallbackTxRef;
  const resolvedEarningMeta =
    (atomicResult?.earning_metadata && typeof atomicResult.earning_metadata === "object"
      ? atomicResult.earning_metadata
      : null) || fallbackEarningMeta;
  let agentDeductedForLedger = 0;

  if (
    !atomicResult?.agent_commission_applied &&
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
  }

  // Non-blocking impression dwell-time & earned telemetry (for Admin Audience Intelligence)
  bufferAdImpressionTelemetry(
    adId,
    emailKey,
    focusDurationSeconds,
    Math.max(0, Number(earnedRateNumber) || 0),
    1
  ).catch(() => {});

  // Synchronize earning statement ledger row when agent commission applied or brand fell back to "Advertiser"
  await syncClaimLedgerRow({
    txRef,
    emailKey,
    agentDeductedForLedger,
    earnedRateNumber,
    focusDurationSeconds,
    clampedBonusSeconds,
    resolvedEarningMeta,
  });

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
  });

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
