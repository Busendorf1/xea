import { NextRequest, NextResponse } from "next/server";
import { auth0 } from "@/lib/auth0";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "../../../lib/adminHelper";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import { releaseEarnLock } from "@/lib/utils/cache";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
  validateEarnSecurityAndPoh,
  burnEarnTokensAndPace,
} from "../../../lib/earn/pohValidator";
import { releaseMutualTokensAndProgress } from "../../../lib/earn/pohTokenBurn";
import { checkVelocityAndAdCache, recordEarnVelocityHistory, syncPacingAndSeenSet } from "../../../lib/earn/redisSync";
import { processEarnClaim } from "../../../lib/earn/claimProcessor";
import { processMutualClaim } from "../../../lib/earn/mutualHandler";
import { isEmailInMutualTargets } from "@/lib/ads/mutualTargets";

function logToTerminal(message: string) {
  if (process.env.NODE_ENV !== "production") {
    console.info(message);
  }
}

export async function POST(request: NextRequest) {
  let emailKey = "";
  let adIdToUnlock: string | null = null;
  let atomicViews = 1;
  let atomicCap = 1;
  let maxCap = 3;

  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    emailKey = email.toLowerCase().trim();
    const rateLimit = await checkRateLimit(request, {
      limit: 60,
      windowSeconds: 60,
      identifier: emailKey,
      identifierPrefix: "earn",
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json();
    const {
      adId,
      token,
      servedAt,
      viewToken,
      viewStartedAt,
      type,
      deviceId,
      telemetry,
      bonusSeconds: bodyBonusSeconds,
    } = body;

    if (!adId || !type) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }
    if (type !== "earn" && type !== "mutual") {
      return NextResponse.json({ error: "Invalid type" }, { status: 400 });
    }

    const tokenStr = typeof token === "string" ? token.trim() : "";
    const isBookmarkToken = tokenStr.startsWith("bm:");
    const isSharedUnverifiedToken = tokenStr.startsWith("sh:");
    const isBookmarkSource =
      isBookmarkToken ||
      String((body as any)?.source || "").toLowerCase().trim() === "bookmark" ||
      Boolean((body as any)?.isBookmarkView);
    if (isBookmarkSource) {
      return NextResponse.json(
        {
          success: false,
          code: "BOOKMARK_NOT_EARNABLE",
          error: "Bookmarked ads do not support Earn+, Mutual+, or view verification.",
        },
        { status: 403 }
      );
    }
    if (isSharedUnverifiedToken && type === "earn") {
      return NextResponse.json(
        {
          success: false,
          code: "LOCATION_REQUIRED_FOR_EARN",
          error: "Please verify your location in your profile before earning on shared ads.",
        },
        { status: 403 }
      );
    }

    const rapidClickLockKey = `lock:click:${emailKey}:${adId}:${type}`;

    if (isRedisReady()) {
      try {
        let strictRunner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
        try {
          strictRunner = (
            redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> }
          ).runWithRedisErrorsThrown;
        } catch {
          strictRunner = undefined;
        }
        const doSet = () => redisConnection.set(rapidClickLockKey, "1", "EX", 3, "NX");
        const rapidAcquired = await (typeof strictRunner === "function" ? strictRunner(doSet) : doSet());
        if (!rapidAcquired && isRedisReady()) {
          return NextResponse.json({ error: "Duplicate action detected. Please wait." }, { status: 429 });
        }
      } catch {}
    }

    const now = Date.now();

    // 1. Validate HMAC, dwell time, Poll gate & PoH kinematics WITHOUT burning token/pace yet
    const securityResult = await validateEarnSecurityAndPoh({
      adId,
      type,
      emailKey,
      rawEmail: email,
      resolveLegacyUserId: async () => {
        try {
          const session = await auth0.getSession();
          return session?.user?.sub || null;
        } catch {
          return null;
        }
      },
      token,
      servedAt,
      viewToken,
      viewStartedAt,
      telemetry,
      bonusSecondsInput: bodyBonusSeconds,
      rapidClickLockKey,
      deferTokenBurn: true,
    });
    if (securityResult.errorResponse) {
      return securityResult.errorResponse;
    }

    // 2. Check velocity, cooldown, ad detail & cached profile WITHOUT polluting user:earn_history yet
    const velocityResult = await checkVelocityAndAdCache(emailKey, adId, type, now, {
      preFetchedAdDetail: securityResult.adDetail,
      deferHistoryPush: true,
    });
    if (velocityResult.errorResponse) {
      return velocityResult.errorResponse;
    }

    const isCreditAdReq =
      velocityResult.adDetail?.is_ad_credit_campaign === true ||
      velocityResult.adDetail?.unmonetized_only === true;

    if (type === "earn") {
      if (velocityResult.isPlatformPost && !isCreditAdReq) {
        return NextResponse.json(
          {
            success: false,
            error: "This is a platform post without an earning budget. Users cannot earn from platform posts.",
          },
          { status: 400 }
        );
      }
      const adOwner = String(velocityResult.adDetail?.user_email || "").toLowerCase().trim();
      if (adOwner && adOwner === emailKey) {
        return NextResponse.json(
          {
            success: false,
            code: "SELF_EARN_FORBIDDEN",
            error: "You cannot earn from your own advertisement.",
          },
          { status: 400 }
        );
      }
      if (
        isEmailInMutualTargets(velocityResult.adDetail?.mutual_targets, emailKey) ||
        (adOwner && isEmailInMutualTargets(velocityResult.cachedProf?.mutuals, adOwner))
      ) {
        return NextResponse.json(
          {
            success: false,
            code: "MUTUAL_AD_NOT_EARNABLE",
            error: "Mutual ads do not pay earning rewards.",
          },
          { status: 400 }
        );
      }
      const cp = velocityResult.cachedProf;
      if (cp && !isExemptFromBarriersAndInactivity(emailKey, cp)) {
        const hasCancelled =
          cp.has_cancelled_monetization === true ||
          String(cp.has_cancelled_monetization ?? "").trim().toLowerCase() === "true";
        const monetizedStr = String(cp.monetized ?? "").trim().toLowerCase();
        const effectiveClicks = Math.max(
          Number(cp.monetization_clicks ?? 0) || 0,
          Number(velocityResult.liveClicks ?? 0) || 0
        );
        const isMonetizedVal =
          cp.monetized === true ||
          monetizedStr === "true" ||
          monetizedStr === "yes" ||
          monetizedStr === "1" ||
          monetizedStr === "t" ||
          effectiveClicks >= 500;
        if (
          !isCreditAdReq &&
          (hasCancelled ||
            (cp.monetized !== undefined && cp.monetized !== null && !isMonetizedVal))
        ) {
          return NextResponse.json(
            {
              success: false,
              code: "MONETIZATION_REQUIRED",
              error: "Account is not yet monetized.",
            },
            { status: 403 }
          );
        }
      }
    }

    // 3. Burn feed/earn token & acquire attention pace lock ONLY after eligibility & cooldown checks pass
    const burnErrorResponse = await burnEarnTokensAndPace(securityResult.burnContext);
    if (burnErrorResponse) {
      return burnErrorResponse;
    }

    if (type === "earn" && !isExemptFromBarriersAndInactivity(emailKey, velocityResult.cachedProf)) {
      recordEarnVelocityHistory(emailKey, now).catch(() => {});
    }

    let updatedBalance: number | null = null;
    let liveClicks = 0;
    let earnedRateNumber = 0;
    let attentionWorthScore: number | null | undefined;
    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;
    let pacingSyncedInClaim = false;

    if (type === "earn") {
      const claimResult = await processEarnClaim({
        request,
        adId,
        emailKey,
        deviceId,
        rawCpi: velocityResult.rawCpi,
        bonusSeconds: securityResult.bonusSeconds,
        attentionSharePercent: securityResult.attentionSharePercent,
        now,
        logToTerminal,
        cachedProf: velocityResult.cachedProf,
        adDetail: velocityResult.adDetail,
        liveClicksHint: velocityResult.liveClicks,
        progressAlreadyCounted: Boolean(securityResult.progressAlreadyCounted),
        mutualOnlyProgress: Boolean(securityResult.mutualOnlyProgress),
        progressBurnedWithoutViewTelemetry: Boolean(securityResult.progressBurnedWithoutViewTelemetry),
        tokenHash: securityResult.burnContext?.tokenHash,
        burnContext: securityResult.burnContext,
      });
      adIdToUnlock = claimResult.adIdToUnlock;
      if (claimResult.errorResponse) {
        return claimResult.errorResponse;
      }
      if (isRedisReady()) {
        await redisConnection
          .set(`user:last_earn_at:${emailKey}`, String(Date.now()), "EX", 1800)
          .catch(() => {});
      }
      earnedRateNumber = claimResult.earnedRateNumber;
      updatedBalance = claimResult.updatedBalance;
      liveClicks = claimResult.liveClicks;
      atomicViews = claimResult.atomicViews;
      atomicCap = claimResult.atomicCap;
      maxCap = claimResult.maxCap ?? claimResult.atomicCap;
      attentionWorthScore = claimResult.attentionWorthScore;
      milestoneNotified = Boolean(claimResult.milestoneNotified);
      monetizationUnlocked = Boolean(claimResult.monetizationUnlocked);
      atwUpgraded = Boolean(claimResult.atwUpgraded);
      pacingSyncedInClaim = Boolean(claimResult.pacingSynced);
    } else {
      const effectiveProgressAlreadyCounted = Boolean(
        securityResult.progressAlreadyCounted ||
          securityResult.burnContext?.progWasNew === false
      );
      const mutualResult = await processMutualClaim({
        request,
        adId,
        emailKey,
        deviceId,
        cachedProf: velocityResult.cachedProf,
        adDetail: velocityResult.adDetail,
        progressAlreadyCounted: effectiveProgressAlreadyCounted,
        tokenHash: securityResult.burnContext?.tokenHash,
      });
      if (mutualResult.errorResponse) {
        await releaseMutualTokensAndProgress(
          securityResult.burnContext?.tokenHash,
          securityResult.burnContext?.lockOwner,
          Boolean(securityResult.burnContext?.progWasNew),
          Boolean(securityResult.burnContext?.lockedInDb)
        );
        return mutualResult.errorResponse;
      }
      updatedBalance = mutualResult.updatedBalance;
      liveClicks = mutualResult.liveClicks;
      atomicCap = mutualResult.atomicCap ?? 1;
      maxCap = mutualResult.maxCap ?? atomicCap;
      attentionWorthScore = mutualResult.attentionWorthScore;
      milestoneNotified = Boolean(mutualResult.milestoneNotified);
      monetizationUnlocked = Boolean(mutualResult.monetizationUnlocked);
      atwUpgraded = Boolean(mutualResult.atwUpgraded);
      if (effectiveProgressAlreadyCounted || mutualResult.pacingSynced) {
        pacingSyncedInClaim = true;
      }
    }

    if (!pacingSyncedInClaim) {
      await syncPacingAndSeenSet(emailKey, adId, atomicViews, atomicCap, maxCap);
    }

    const isExemptFinal = isExemptFromBarriersAndInactivity(emailKey, velocityResult.cachedProf);
    const finalTier = computeAtwTierDetails(liveClicks, undefined, isExemptFinal, attentionWorthScore);

    return NextResponse.json(
      {
        success: true,
        result: earnedRateNumber,
        amount: earnedRateNumber,
        balance: updatedBalance,
        clicks: liveClicks,
        clicksCount: liveClicks,
        atwTier: finalTier.tierCode,
        atwLevel: finalTier.level,
        holdingCap: finalTier.isUnlimited ? null : finalTier.holdingCap,
        views: atomicViews,
        cap: atomicCap,
        milestoneNotified,
        monetizationUnlocked,
        atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/earn:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  } finally {
    if (emailKey && adIdToUnlock) {
      await releaseEarnLock(emailKey, adIdToUnlock).catch(() => {});
    }
  }
}
