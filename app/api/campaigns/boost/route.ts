import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { verifyTransactionPin, resolveStoredWalletPinHash } from "@/lib/security/walletPinHelper";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "@/lib/security/replayGuardDb";
import {
  assessAdDeliveryCapacity,
  isConcreteTargetingValue,
  toPublicAdCapacityResponse,
} from "../../../../lib/ads/capacityEstimator";
import {
  applyCampaignBoostDatabaseUpdates,
  checkAccountSecurityHold,
  computeBoostPricingAndPayload,
  resolveBoostTargetAndContext,
} from "../../../../lib/ads/boostHelpers";
import { getModerationFreezeMessage } from "../../../../lib/ads/moderationConstants";
import {
  executeBoostCardCheckout,
  executeBoostWalletPayment,
} from "../../../../lib/ads/boostPaymentHandlers";

export const dynamic = "force-dynamic";

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function POST(req: NextRequest) {
  let lockKey = "";
  let lockOwnerToken = "";
  let acquiredLock = false;
  let lockInDb = false;
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "boost",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const {
      adId: rawAdId,
      highlightId,
      additionalImpressions = 0,
      additionalDays = 0,
      newCostPerImpression,
      newBidPrice,
      dailyRetargetCap,
      customPriorityBid,
      currency,
      paymentMethod = "wallet", // "wallet" | "card"
      callbackUrl: clientCallbackUrl,
      idempotencyKey: bodyIdempotencyKey,
      idempotency_key: bodyIdempotencyKeySnake,
      userFrequencyCap,
      gender,
      country,
      state,
      province,
      industry,
      interest,
      pin,
      walletPin,
      transactionPin,
      walletUnlockToken,
    } = await req.json();

    const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
    const bodyIdemKey =
      bodyIdempotencyKey !== undefined && bodyIdempotencyKey !== null
        ? String(bodyIdempotencyKey).trim()
        : bodyIdempotencyKeySnake !== undefined && bodyIdempotencyKeySnake !== null
          ? String(bodyIdempotencyKeySnake).trim()
          : "";
    const rawIdemKey = headerIdemKey || bodyIdemKey;
    if (
      rawIdemKey &&
      (rawIdemKey.length < 8 || rawIdemKey.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(rawIdemKey))
    ) {
      return NextResponse.json(
        { error: "Invalid 'x-idempotency-key'. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'." },
        { status: 400 }
      );
    }

    const adId = String(rawAdId || highlightId || "").trim();
    if (!adId || adId.length > 256) {
      return NextResponse.json(
        { error: adId ? "Invalid Ad ID." : "Ad ID is required" },
        { status: 400 }
      );
    }

    lockKey = `lock:boost:${adId}`;
    lockOwnerToken = crypto.randomUUID();
    const acquireBoostLockFromDb = async (): Promise<NextResponse | null> => {
      const dbLock = await dbAcquireReplayGuard({
        setNx: [{ key: lockKey, value: lockOwnerToken, ttlSeconds: 60 }],
      });
      if (dbLock.ok) {
        acquiredLock = true;
        lockInDb = true;
        return null;
      }
      if (!dbLock.unavailable) {
        return NextResponse.json(
          { error: "A boost update for this campaign is already in progress. Please wait a moment." },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { error: "Boost lock service temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    };

    if (isRedisReady() && typeof redisConnection.set === "function") {
      try {
        let strictRunner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
        try {
          strictRunner = (
            redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> }
          ).runWithRedisErrorsThrown;
        } catch {
          strictRunner = undefined;
        }
        const doSet = () => redisConnection.set(lockKey, lockOwnerToken, "EX", 60, "NX");
        const setRes = await (typeof strictRunner === "function" ? strictRunner(doSet) : doSet());
        if (setRes === "OK") {
          acquiredLock = true;
        } else if (isRedisReady()) {
          return NextResponse.json(
            { error: "A boost update for this campaign is already in progress. Please wait a moment." },
            { status: 409 }
          );
        } else {
          const fallbackErr = await acquireBoostLockFromDb();
          if (fallbackErr) return fallbackErr;
        }
      } catch (lockErr) {
        console.error("❌ Redis boost lock error in /api/campaigns/boost; trying DB fallback:", lockErr);
        const fallbackErr = await acquireBoostLockFromDb();
        if (fallbackErr) return fallbackErr;
      }
    } else if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      const fallbackErr = await acquireBoostLockFromDb();
      if (fallbackErr) return fallbackErr;
    }

    const addImpressionsNum = Number(additionalImpressions || 0);
    const addDaysRaw = Number(additionalDays || 0);
    if (
      !Number.isFinite(addImpressionsNum) ||
      !Number.isInteger(addImpressionsNum) ||
      addImpressionsNum < 0 ||
      addImpressionsNum > 50_000_000 ||
      !Number.isFinite(addDaysRaw) ||
      addDaysRaw < 0 ||
      addDaysRaw > 90
    ) {
      return NextResponse.json(
        { error: "Additional impressions must be a non-negative integer and days must be between 0 and 90." },
        { status: 400 }
      );
    }
    const addDaysNum = Math.floor(addDaysRaw);

    const isAdmin = isAdminEmail(emailLower);

    // 1. Parallelized 5-table campaign lookup + single users query + moderation report check
    const {
      ad,
      sourceTable,
      isHighlight,
      userRow,
      userHasLockCols,
      userHasHoldCol,
      userFetchError,
      hasActiveReports,
      hasEscalatedReport,
      distinctPendingReporters,
    } = await resolveBoostTargetAndContext(String(adId), emailLower);

    if (!ad) {
      return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    }

    if (ad.user_email?.toLowerCase().trim() !== emailLower) {
      return NextResponse.json({ error: "Access denied. You do not own this campaign." }, { status: 403 });
    }

    if (ad.is_ad_credit_campaign === true || ad.unmonetized_only === true) {
      return NextResponse.json(
        {
          error: "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.",
          code: "AD_CREDIT_NO_BOOST",
        },
        { status: 403 }
      );
    }

    // 2. Moderation & draft guards (applied to BOTH paid boosts AND totalCost === 0 live targeting edits)
    if (hasActiveReports) {
      return NextResponse.json(
        {
          error: `Boosting Unavailable: ${getModerationFreezeMessage(
            distinctPendingReporters ?? 0,
            Boolean(hasEscalatedReport)
          )}`,
        },
        { status: 400 }
      );
    }

    if (sourceTable === "adds" || sourceTable === "news") {
      const stmtUpper = String(ad.admin_statement || "").toUpperCase().trim();
      const statusLower = String(ad.status || "").toLowerCase().trim();
      const payLower = String(ad.payment_status || "").toLowerCase().trim();
      if (
        stmtUpper.startsWith("REJECTED:") ||
        stmtUpper.startsWith("STATUS:") ||
        statusLower === "pending_review" ||
        statusLower === "rejected" ||
        statusLower === "approved_pending_publish" ||
        payLower === "unpaid" ||
        payLower === "pending" ||
        !ad.approved_at
      ) {
        return NextResponse.json(
          { error: "Boosting Unavailable: Only approved, paid, live (or completed) campaigns can be boosted." },
          { status: 400 }
        );
      }
    }

    const isPausedByAdmin = Boolean(
      ad.admin_statement &&
        typeof ad.admin_statement === "string" &&
        ad.admin_statement.trim() !== "" &&
        !ad.admin_statement.startsWith("APPROVED:") &&
        !ad.admin_statement.toLowerCase().startsWith("status:") &&
        !ad.admin_statement.startsWith("REJECTED:")
    );

    if (isPausedByAdmin) {
      return NextResponse.json(
        {
          error: `Boosting Unavailable: This campaign was paused by an administrator. Reason: "${ad.admin_statement}". Please resolve the notice or wait for admin review.`,
        },
        { status: 400 }
      );
    }

    if (ad.is_paused && sourceTable !== "completed_ads") {
      return NextResponse.json(
        {
          error: "Boosting Unavailable: This campaign is currently paused. Please resume the campaign first to boost it.",
        },
        { status: 400 }
      );
    }

    // 3. Enforce 24h security hold (PIN reset / phone change) on all boost & live targeting mutations
    const securityHold = await checkAccountSecurityHold(
      emailLower,
      userRow?.security_hold_until,
      userHasHoldCol
    );
    if (securityHold.active) {
      return NextResponse.json(
        {
          error:
            "For your security, campaign boosts and targeting changes are paused during your 24-hour account security hold.",
          code: "SECURITY_HOLD_ACTIVE",
          securityHoldUntil: securityHold.holdUntil,
        },
        { status: 403 }
      );
    }

    const normalizedUserFrequencyCap =
      userFrequencyCap !== undefined &&
      userFrequencyCap !== null &&
      userFrequencyCap !== "" &&
      Number.isFinite(Number(userFrequencyCap)) &&
      Number(userFrequencyCap) > 0
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(userFrequencyCap))))
        : undefined;

    // 4. Compute localized category floor rates, cost & update payload
    const pricing = await computeBoostPricingAndPayload({
      ad,
      isHighlight,
      userCountry: userRow?.country || null,
      currency,
      isAdmin,
      addImpressionsNum,
      addDaysNum,
      newCostPerImpression,
      newBidPrice,
      dailyRetargetCap,
      customPriorityBid,
      normalizedUserFrequencyCap,
      gender,
      country,
      state,
      province,
      industry,
      interest,
    });

    if (pricing.error) {
      return NextResponse.json({ error: pricing.error }, { status: 400 });
    }

    const {
      adFloorRate,
      highlightFloorNgn,
      currentCost,
      effectiveCost,
      customPriorityBidNgn,
      totalCost,
      updatePayload,
    } = pricing;

    // 5. Capacity enforcement for ads when adding impressions, lowering frequency cap, or narrowing targeting
    const existingFreqCap = Math.max(1, Math.min(5_000_000, Math.floor(Number(ad.user_frequency_cap || 1))));
    const freqCapLowered =
      normalizedUserFrequencyCap !== undefined && normalizedUserFrequencyCap < existingFreqCap;
    const hasTargetingSupplied =
      country !== undefined ||
      state !== undefined ||
      province !== undefined ||
      gender !== undefined ||
      industry !== undefined ||
      interest !== undefined;
    const nextRemainingTarget =
      Math.max(0, Number(ad.impressions || 0) - Number(ad.impression_count || 0)) + addImpressionsNum;

    if (!isAdmin && !isHighlight && nextRemainingTarget > 0 && (addImpressionsNum > 0 || freqCapLowered || hasTargetingSupplied)) {
      const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
        requestedImpressions: nextRemainingTarget,
        userFrequencyCap: normalizedUserFrequencyCap ?? existingFreqCap,
        campaignDays: Math.min(365, Math.max(1, Number(ad.campaign_days || 1)) + addDaysNum),
        targetingAll:
          Boolean(ad.targeting_all) &&
          !(
            isConcreteTargetingValue(country) ||
            isConcreteTargetingValue(state) ||
            isConcreteTargetingValue(province) ||
            isConcreteTargetingValue(gender)
          ),
        country: country !== undefined ? country : ad.country,
        state: state !== undefined ? state : ad.state,
        province: province !== undefined ? province : ad.province,
        gender: gender !== undefined ? gender : ad.gender,
        ageRange: ad.age_range ?? null,
        employmentStatus: ad.employment_status ?? null,
        industry: industry !== undefined ? industry : ad.industry,
        interest: interest !== undefined ? interest : ad.interest,
        lifestyle: ad.lifestyle ?? null,
        behavior: ad.behavior ?? null,
        personality: ad.personality ?? null,
        advertiserEmail: emailLower,
      });

      if (capacity.telemetryAvailable && !capacity.allowed) {
        const publicCap = toPublicAdCapacityResponse(capacity);
        return NextResponse.json(
          {
            error: publicCap.message,
            capacityCapped: true,
            canPublish: false,
            availability: publicCap.availability,
            status: publicCap.status,
            suggestBroadenTarget: publicCap.suggestBroadenTarget,
            suggestIncreaseFrequency: publicCap.suggestIncreaseFrequency,
          },
          { status: 400 }
        );
      }
    }

    // 6. Enforce Wallet PIN for non-admin wallet boosts AND non-admin zero-cost live targeting edits
    const requiresWalletPin = !(isAdmin && totalCost === 0) && (totalCost === 0 || paymentMethod === "wallet");
    if (requiresWalletPin) {
      if (userFetchError) {
        return NextResponse.json(
          { error: "Unable to verify Wallet PIN right now. Please try again." },
          { status: 503 }
        );
      }

      if (
        walletUnlockToken !== undefined &&
        walletUnlockToken !== null &&
        (typeof walletUnlockToken !== "string" || walletUnlockToken.length > 256)
      ) {
        return NextResponse.json(
          { error: "Invalid wallet unlock token." },
          { status: 400 }
        );
      }

      const providedPin = [pin, walletPin, transactionPin].find(
        (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "")
      );

      const storedPinHash = resolveStoredWalletPinHash(userRow);
      const directPinHash =
        typeof userRow?.wallet_pin_hash === "string" ? userRow.wallet_pin_hash.trim() : "";
      const pinCheck = await verifyTransactionPin({
        email: emailLower,
        pin: typeof providedPin === "string" ? providedPin : undefined,
        walletUnlockToken: typeof walletUnlockToken === "string" ? walletUnlockToken : undefined,
        storedPinHash,
        usePassphraseFallback: Boolean(storedPinHash && !directPinHash),
        userId: userRow?.id ? String(userRow.id) : null,
        dbLockState: userHasLockCols
          ? {
              wallet_pin_failed_attempts: userRow?.wallet_pin_failed_attempts,
              wallet_pin_locked_until: userRow?.wallet_pin_locked_until,
            }
          : undefined,
      });

      if (!pinCheck.valid) {
        return NextResponse.json(
          {
            error: pinCheck.error,
            code: pinCheck.code,
            attemptsRemaining: pinCheck.attemptsRemaining,
            retryAfter: pinCheck.retryAfter,
          },
          { status: pinCheck.statusCode || 401 }
        );
      }
    }

    // 7. Handle Zero-Cost Live Targeting / Spec Update (or Admin free reactivation boost)
    if (totalCost === 0) {
      if (sourceTable === "completed_ads" && !(isAdmin && (addImpressionsNum > 0 || addDaysNum > 0))) {
        return NextResponse.json(
          { error: "Completed campaigns require adding paid impressions to reactivate." },
          { status: 400 }
        );
      }
      if (!isAdmin && effectiveCost > currentCost + 0.01) {
        return NextResponse.json(
          { error: "Increasing a campaign's priority rate or bid requires active remaining impressions or adding paid impressions." },
          { status: 400 }
        );
      }
      await applyCampaignBoostDatabaseUpdates({
        ad,
        adId: String(adId),
        emailLower,
        isHighlight,
        sourceTable,
        updatePayload,
        effectiveCost,
        adFloorRate,
        hlFloorNgn: highlightFloorNgn,
        addImpressionsNum,
        addDaysNum,
        boostAmount: 0,
        dailyRetargetCap:
          dailyRetargetCap !== undefined
            ? Number(dailyRetargetCap)
            : updatePayload.daily_retarget_cap,
        isAdmin,
        patch: {
          ...(normalizedUserFrequencyCap !== undefined
            ? { user_frequency_cap: normalizedUserFrequencyCap }
            : {}),
          ...(gender ? { gender } : {}),
          ...(country !== undefined ? { country } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(province !== undefined ? { province } : {}),
          ...(industry ? { industry: Array.isArray(industry) ? industry : [industry] } : {}),
          ...(interest ? { interest: Array.isArray(interest) ? interest : [interest] } : {}),
        },
      });
      await invalidateCachedUserCampaigns(emailLower).catch(() => {});
      return NextResponse.json({
        success: true,
        message: "Campaign settings and priority rate updated successfully!",
      });
    }

    const paymentCtx = {
      req,
      ad,
      adId: String(adId),
      emailLower,
      isHighlight,
      sourceTable,
      updatePayload,
      effectiveCost,
      adFloorRate,
      hlFloorNgn: highlightFloorNgn,
      totalCost,
      addImpressionsNum,
      addDaysNum,
      normalizedUserFrequencyCap,
      dailyRetargetCap,
      customPriorityBid: customPriorityBidNgn,
      customPriorityBidNgn,
      clientCallbackUrl,
      idempotencyKey: rawIdemKey || undefined,
      gender,
      country,
      state,
      province,
      industry,
      interest,
    };

    if (paymentMethod === "wallet") {
      return executeBoostWalletPayment(paymentCtx);
    }

    if (paymentMethod === "card") {
      return executeBoostCardCheckout(paymentCtx);
    }

    return NextResponse.json({ error: "Invalid payment method" }, { status: 400 });
  } catch (err: any) {
    console.error("❌ Error in /api/campaigns/boost:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    if (acquiredLock && lockKey && lockOwnerToken) {
      if (lockInDb) {
        await dbReleaseReplayGuard([lockKey], lockOwnerToken);
      } else if (isRedisReady()) {
        if (typeof (redisConnection as any).eval === "function") {
          await (redisConnection as any)
            .eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwnerToken)
            .catch(() => {});
        } else {
          const cur = await redisConnection.get(lockKey).catch(() => null);
          if (cur === lockOwnerToken && typeof redisConnection.del === "function") {
            await redisConnection.del(lockKey).catch(() => {});
          }
        }
      }
    }
  }
}
