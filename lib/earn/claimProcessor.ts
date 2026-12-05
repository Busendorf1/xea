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
import { syncPostEarnCaches, publishEarnSideEffects } from "./redisSync";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import { runEarnClaimFallback } from "./claimFallback";
import { bufferAdImpressionTelemetry } from "@/lib/admin/marketTelemetryBuffer";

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
  "PLATFORM_POST",
  "USER_NOT_FOUND",
  "POLL_REQUIRED",
  "MONETIZATION_REQUIRED",
]);

function isExplicitlyMonetized(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  const norm = value.trim().toLowerCase();
  return norm === "true" || norm === "yes" || norm === "1" || norm === "t";
}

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

async function evictExhaustedAdCaches(adId: string): Promise<void> {
  try {
    const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
    evictAdFromL1FeedCaches(adId);
  } catch {}
  if (isRedisReady()) {
    await redisConnection
      .del(`ad:detail:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
      .catch(() => {});
  }
}

export async function processEarnClaim(input: EarnClaimInput): Promise<EarnClaimOutput> {
  const { request, adId, emailKey, deviceId, bonusSeconds, attentionSharePercent, now, logToTerminal } = input;
  let rawCpi = input.rawCpi;

  let earnedRateNumber = Math.round(rawCpi * attentionSharePercent * 100) / 100;
  if (earnedRateNumber <= 0) {
    earnedRateNumber = Math.round(15.0 * attentionSharePercent * 100) / 100;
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

  // 0. Fast-fail unmonetized earn claims BEFORE acquiring earn lock or reserving/incrementing ad impressions
  const cachedProfPre =
    input.cachedProf !== undefined
      ? input.cachedProf
      : typeof cacheUtils.getCachedProfile === "function"
      ? await Promise.resolve(cacheUtils.getCachedProfile<any>(emailKey)).catch(() => null)
      : null;
  if (cachedProfPre && !isExemptFromBarriersAndInactivity(emailKey, cachedProfPre)) {
    const hasCancelledPre =
      cachedProfPre.has_cancelled_monetization === true ||
      String(cachedProfPre.has_cancelled_monetization ?? "").trim().toLowerCase() === "true";
    const effectiveClicksPre = Math.max(
      Number(cachedProfPre.monetization_clicks ?? 0) || 0,
      Number(input.liveClicksHint ?? 0) || 0
    );
    const isMonetizedPre =
      isExplicitlyMonetized(cachedProfPre.monetized) ||
      effectiveClicksPre >= 500;

    if (
      hasCancelledPre ||
      (cachedProfPre.monetized !== undefined &&
        cachedProfPre.monetized !== null &&
        !isMonetizedPre)
    ) {
      return {
        errorResponse: NextResponse.json(
          {
            success: false,
            code: "MONETIZATION_REQUIRED",
            error: "Account is not yet monetized.",
          },
          { status: 403 }
        ),
        adIdToUnlock: null,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: effectiveClicksPre,
        atomicViews: 1,
        atomicCap: 1,
      };
    }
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
    if (atomicResult.code === "ALREADY_EARNED" && isRedisReady()) {
      await redisConnection.sadd(earnedSetKey, adId).catch(() => {});
    }
    const statusCode =
      atomicResult.code === "CONCURRENT_CLAIM"
        ? 429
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
  const clampedBonusSeconds = Math.min(16, Math.max(0, Math.round(bonusSeconds || 0)));
  const focusDurationSeconds = 16 + clampedBonusSeconds;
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
  if (txRef && (agentDeductedForLedger > 0 || resolvedEarningMeta?.brand_name === "Advertiser")) {
    try {
      const baseMeta = resolvedEarningMeta ? { ...resolvedEarningMeta } : {};
      let resolvedBrand = typeof baseMeta.brand_name === "string" ? baseMeta.brand_name : "Advertiser";
      if (resolvedBrand === "Advertiser" && typeof baseMeta.advertiser_email === "string" && baseMeta.advertiser_email) {
        try {
          const { data: advRow } = await supabaseAdmin
            .from("users")
            .select('business_name, "firstName", username')
            .eq("email", baseMeta.advertiser_email.toLowerCase().trim())
            .maybeSingle();
          if (advRow) {
            const { decryptSensitiveField } = await import("@/lib/security/piiCrypto");
            const decFirst = decryptSensitiveField(advRow.firstName);
            const candidate =
              (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name)) ? String(advRow.business_name).trim() : "") ||
              (decFirst && !/^enc:v[12]:/.test(decFirst) ? decFirst.trim() : "") ||
              (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
            if (candidate) resolvedBrand = candidate;
          }
        } catch {}
      }
      const nextMeta = {
        ...baseMeta,
        brand_name: resolvedBrand,
        focus_duration_seconds: focusDurationSeconds,
        bonus_seconds: clampedBonusSeconds,
        ...(agentDeductedForLedger > 0
          ? {
              agent_commission_deducted: agentDeductedForLedger,
              net_amount: earnedRateNumber,
            }
          : {}),
      };
      const sourceLabel = typeof nextMeta.earning_source_label === "string" ? nextMeta.earning_source_label : "Ad View";
      const categoryLabel = typeof nextMeta.ad_category_label === "string" ? nextMeta.ad_category_label : "Business";
      await supabaseAdmin
        .from("payments")
        .update({
          ...(agentDeductedForLedger > 0 ? { amount: earnedRateNumber } : {}),
          description: `Earned from ${resolvedBrand} (${categoryLabel} • ${sourceLabel})`,
          metadata: nextMeta,
        })
        .eq("reference", txRef)
        .eq("user_email", emailKey);
    } catch {}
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

  if (atomicResult && atomicResult.success && !isExemptEarn) {
    const prevClicksApprox = Math.max(0, liveClicks - 1);
    const hasCancelledAtomic = hasCancelledResolved;
    const prevMonetizedAtomic =
      typeof atomicResult.prev_monetized === "boolean"
        ? atomicResult.prev_monetized
        : prevCachedProf?.monetized !== undefined
        ? prevCachedProf.monetized === true ||
          prevCachedProf.monetized === "true" ||
          prevCachedProf.monetized === "yes" ||
          prevCachedProf.monetized === "1" ||
          prevCachedProf.monetized === "t"
        : prevClicksApprox >= 500;
    const prevTierApprox =
      atomicResult.prev_atw_tier ??
      prevCachedProf?.atw_tier ??
      (prevClicksApprox > 0
        ? computeAtwTierDetails(prevClicksApprox, undefined, isExemptEarn, resolvedScore).tierCode
        : "ATW1");
    const atomicMilestoneRes = await checkAndNotifyClickAndAtwMilestones({
      email: emailKey,
      prevClicks: prevClicksApprox,
      prevMonetized: prevMonetizedAtomic,
      prevAtwTier: prevTierApprox,
      nextClicks: liveClicks,
      nextMonetized: !hasCancelledAtomic && (isEarnerNowMonetized || liveClicks >= 500),
      nextAtwTier: earnTier.tierCode,
      attentionWorthScore: resolvedScore,
      isExempt: isExemptEarn,
      hasCancelled: hasCancelledAtomic,
      sqlMonetizationNotified: Boolean(atomicResult.monetization_notified),
      sqlAtwNotified: Boolean(atomicResult.atw_notified),
    }).catch(() => null);
    if (atomicMilestoneRes) {
      monetizationUnlocked = Boolean(atomicMilestoneRes.monetizationNotified);
      atwUpgraded = Boolean(atomicMilestoneRes.atwNotified);
      milestoneNotified = monetizationUnlocked || atwUpgraded;
    }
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
