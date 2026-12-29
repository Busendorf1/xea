import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import * as cacheUtils from "@/lib/utils/cache";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { computeEarnRetargetSpacingMs } from "@/lib/ads/eightHourWindowCap";
import type { EarnClaimOutput } from "./claimProcessor";

export function isExplicitlyMonetized(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  const norm = value.trim().toLowerCase();
  return norm === "true" || norm === "yes" || norm === "1" || norm === "t";
}

export async function evictExhaustedAdCaches(adId: string): Promise<void> {
  try {
    const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
    evictAdFromL1FeedCaches(adId);
  } catch {}
  if (isRedisReady()) {
    const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
    await Promise.allSettled([
      deleteRedisKeysClusterSafe(redisConnection, [
        `ad:detail:${adId}`,
        "campaigns:shared_pool:v1",
      ]),
      evictAdFromRedisCategoryPools(redisConnection, adId),
    ]);
  }
}

/**
 * Step 0: Fast-fail unmonetized earn claims BEFORE acquiring earn lock or reserving/incrementing ad impressions.
 */
export async function checkPreEarnMonetizationGate(params: {
  emailKey: string;
  cachedProf?: Record<string, any> | null;
  liveClicksHint?: number;
}): Promise<{
  cachedProfPre: Record<string, any> | null;
  errorOutput?: EarnClaimOutput;
}> {
  const { emailKey, liveClicksHint } = params;
  const cachedProfPre =
    params.cachedProf !== undefined
      ? params.cachedProf
      : typeof cacheUtils.getCachedProfile === "function"
      ? await Promise.resolve(cacheUtils.getCachedProfile<any>(emailKey)).catch(() => null)
      : null;

  if (cachedProfPre && !isExemptFromBarriersAndInactivity(emailKey, cachedProfPre)) {
    const hasCancelledPre =
      cachedProfPre.has_cancelled_monetization === true ||
      String(cachedProfPre.has_cancelled_monetization ?? "").trim().toLowerCase() === "true";
    const effectiveClicksPre = Math.max(
      Number(cachedProfPre.monetization_clicks ?? 0) || 0,
      Number(liveClicksHint ?? 0) || 0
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
        cachedProfPre,
        errorOutput: {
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
        },
      };
    }
  }

  return { cachedProfPre };
}

/**
 * Step 1a: Enforce well-spaced 24h Earn+ retargeting cadence (`24h / X`) via Redis (or DB fallback).
 */
export async function checkRetargetCooldownGate(params: {
  adId: string;
  emailKey: string;
  now: number;
  dailyRetargetCap: number;
  earnCdKey: string;
  adIdToUnlock: string | null;
}): Promise<EarnClaimOutput | null> {
  const { adId, emailKey, now, dailyRetargetCap, earnCdKey, adIdToUnlock } = params;
  let cdVal: string | null = null;
  if (isRedisReady()) {
    cdVal = await redisConnection.get(earnCdKey).catch(() => null);
    if (cdVal) {
      const nextAt = Number(cdVal);
      if (Number.isFinite(nextAt) && nextAt > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((nextAt - now) / 1000));
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "RETARGET_COOLDOWN",
              error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
              retryAfterSeconds,
            },
            { status: 429 }
          ),
          adIdToUnlock,
          earnedRateNumber: 0,
          updatedBalance: null,
          liveClicks: 0,
          atomicViews: 1,
          atomicCap: 1,
        };
      }
    }
  }
  if (!cdVal) {
    try {
      const cdUserId = await resolveUserIdByEmail(emailKey);
      let cdQ = supabaseAdmin
        .from("ad_impressions")
        .select("view_count, earned_count, last_earned_at, total_earned, last_viewed_at")
        .eq("ad_id", adId);
      cdQ = cdUserId ? cdQ.eq("user_id", cdUserId) : cdQ.eq("user_email", emailKey);
      let cdRes = await cdQ.maybeSingle();

      // Pre-migration fallback: if last_earned_at / earned_count columns do not exist yet,
      // fall back to total_earned > 0 && last_viewed_at so /api/seen-only rows NEVER deadlock!
      if (cdRes?.error) {
        let fbQ = supabaseAdmin
          .from("ad_impressions")
          .select("view_count, total_earned, last_viewed_at")
          .eq("ad_id", adId);
        fbQ = cdUserId ? fbQ.eq("user_id", cdUserId) : fbQ.eq("user_email", emailKey);
        cdRes = (await fbQ.maybeSingle()) as any;
      }

      const cdImp = cdRes?.data as Record<string, any> | null | undefined;
      const lastEarnedRaw =
        cdImp?.last_earned_at ||
        (Number(cdImp?.total_earned || 0) > 0 ? cdImp?.last_viewed_at : null);

      if (lastEarnedRaw) {
        const lastMs = new Date(String(lastEarnedRaw)).getTime();
        const spacingMs = computeEarnRetargetSpacingMs(dailyRetargetCap);
        const elapsedMs = now - lastMs;
        if (Number.isFinite(lastMs) && elapsedMs + 120_000 < spacingMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((lastMs + spacingMs - now) / 1000));
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "RETARGET_COOLDOWN",
                error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
                retryAfterSeconds,
              },
              { status: 429 }
            ),
            adIdToUnlock,
            earnedRateNumber: 0,
            updatedBalance: null,
            liveClicks: 0,
            atomicViews: 1,
            atomicCap: 1,
          };
        }
      }
    } catch {
      // Non-fatal: continue if ad_impressions lookup unavailable in degraded/mock state
    }
  }
  return null;
}

/**
 * Synchronizes earning statement ledger row when agent commission applied or brand fell back to "Advertiser".
 */
export async function syncClaimLedgerRow(params: {
  txRef: string | null;
  emailKey: string;
  agentDeductedForLedger: number;
  earnedRateNumber: number;
  focusDurationSeconds: number;
  clampedBonusSeconds: number;
  resolvedEarningMeta: Record<string, any> | null;
  skipAmountUpdate?: boolean;
}): Promise<void> {
  const {
    txRef,
    emailKey,
    agentDeductedForLedger,
    earnedRateNumber,
    focusDurationSeconds,
    clampedBonusSeconds,
    resolvedEarningMeta,
    skipAmountUpdate = false,
  } = params;

  const needsAmountSync = !skipAmountUpdate && agentDeductedForLedger > 0;
  const needsBrandSync = resolvedEarningMeta?.brand_name === "Advertiser";
  if (!txRef || (!needsAmountSync && !needsBrandSync)) {
    return;
  }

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
    const nextMeta: Record<string, any> = {
      ...baseMeta,
      brand_name: resolvedBrand,
      focus_duration_seconds: focusDurationSeconds,
      bonus_seconds: clampedBonusSeconds,
      ...(needsAmountSync
        ? {
            agent_commission_deducted: agentDeductedForLedger,
            net_amount: earnedRateNumber,
          }
        : {}),
    };
    const sourceLabel = typeof nextMeta.earning_source_label === "string" ? nextMeta.earning_source_label : "Ad View";
    const categoryLabel = typeof nextMeta.ad_category_label === "string" ? nextMeta.ad_category_label : "Business";
    const { error: updateErr } = await supabaseAdmin
      .from("payments")
      .update({
        ...(needsAmountSync ? { amount: earnedRateNumber } : {}),
        description: `Earned from ${resolvedBrand} (${categoryLabel} • ${sourceLabel})`,
        metadata: nextMeta,
      })
      .eq("reference", txRef)
      .eq("user_email", emailKey);
    if (updateErr) {
      console.error("❌ Failed to sync earning statement ledger row:", {
        txRef,
        emailKey,
        error: updateErr.message || updateErr,
      });
    }
  } catch (err: any) {
    console.error("❌ Exception syncing earning statement ledger row:", {
      txRef,
      emailKey,
      error: err?.message || err,
    });
  }
}

/**
 * Computes and persists an append-only chained HMAC-SHA-256 seal row into
 * `public.ledger_hmac_seals` with `op_type = 'earning'` after the final net
 * earn amount and agent commission fee are known.
 * Secret (`LEDGER_HMAC_SECRET`) remains strictly outside PostgreSQL.
 */
export async function recordEarningLedgerSealWeb(params: {
  txRef: string | null;
  emailKey: string;
  grossAmountNgn: number;
  netAmountNgn: number;
  agentFeeNgn: number;
}): Promise<boolean> {
  const { txRef, emailKey, grossAmountNgn, netAmountNgn, agentFeeNgn } = params;
  if (!txRef || !(grossAmountNgn > 0 || netAmountNgn > 0)) return false;

  try {
    const { recordLedgerSeal } = await import("@/lib/security/ledgerSeal");
    const seal = await recordLedgerSeal({
      reference: txRef,
      userEmail: emailKey,
      opType: "earning",
      grossAmountNgn: Math.max(grossAmountNgn, netAmountNgn),
      netAmountNgn: Math.max(0, netAmountNgn),
      totalFeeNgn: Math.max(0, agentFeeNgn),
      bankCode: "",
      accountLast4: "",
    });
    if (!seal || !seal.persisted) {
      console.error("[ledgerSeal] CRITICAL: Earning HMAC seal was not persisted.", {
        txRef,
        emailKey,
        hasSeal: Boolean(seal),
      });
      return false;
    }
    return true;
  } catch (err: any) {
    console.error("[ledgerSeal] CRITICAL: Exception recording earning HMAC seal:", {
      txRef,
      emailKey,
      error: err?.message || err,
    });
    return false;
  }
}

/**
 * Evaluates and dispatches click/monetization/ATW tier upgrade milestone notifications for atomic claims.
 */
export async function notifyAtomicEarnMilestones(params: {
  emailKey: string;
  atomicResult: any;
  prevCachedProf: Record<string, any> | null;
  liveClicks: number;
  hasCancelledResolved: boolean;
  isEarnerNowMonetized: boolean;
  isExemptEarn: boolean;
  resolvedScore: number | null | undefined;
  earnTierCode: string;
}): Promise<{ monetizationUnlocked: boolean; atwUpgraded: boolean; milestoneNotified: boolean } | null> {
  const {
    emailKey,
    atomicResult,
    prevCachedProf,
    liveClicks,
    hasCancelledResolved,
    isEarnerNowMonetized,
    isExemptEarn,
    resolvedScore,
    earnTierCode,
  } = params;

  if (!atomicResult || !atomicResult.success || isExemptEarn) return null;

  const prevClicksApprox = atomicResult.progress_skipped
    ? liveClicks
    : Math.max(0, liveClicks - 1);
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
    nextAtwTier: earnTierCode,
    attentionWorthScore: resolvedScore,
    isExempt: isExemptEarn,
    hasCancelled: hasCancelledAtomic,
    sqlMonetizationNotified: Boolean(atomicResult.monetization_notified),
    sqlAtwNotified: Boolean(atomicResult.atw_notified),
  }).catch(() => null);

  if (!atomicMilestoneRes) return null;
  const monetizationUnlocked = Boolean(atomicMilestoneRes.monetizationNotified);
  const atwUpgraded = Boolean(atomicMilestoneRes.atwNotified);
  return {
    monetizationUnlocked,
    atwUpgraded,
    milestoneNotified: monetizationUnlocked || atwUpgraded,
  };
}
