import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isAdminEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { creditAffiliatePlatformShare } from "@/lib/affiliateEngine";
import { bufferAdImpression } from "@/lib/impressionBuffer";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { computeEarnRetargetSpacingMs } from "@/lib/ads/eightHourWindowCap";
import {
  evaluateFreshCohortEnrollment,
  loadReservedSlotsByAdIds,
} from "@/lib/ads/retargetCohort";
import { isEmailInMutualTargets } from "@/lib/ads/mutualTargets";

export interface EarnClaimFallbackInput {
  adId: string;
  emailKey: string;
  adIdToUnlock: string | null;
  rawCpi: number;
  bonusSeconds: number;
  now: number;
  evictExhaustedAdCaches: (adId: string) => Promise<void>;
}

export interface EarnClaimFallbackResult {
  errorResponse?: NextResponse;
  rawCpi: number;
  earnedRateNumber: number;
  updatedBalance: number | null;
  liveClicks: number;
  atomicViews: number;
  atomicCap: number;
  maxCap: number;
  attentionWorthScore?: number | null;
  isEarnerNowMonetized: boolean;
  milestoneNotified: boolean;
  monetizationUnlocked: boolean;
  atwUpgraded: boolean;
  transactionReference?: string | null;
  earningMetadata?: Record<string, any> | null;
}

export async function runEarnClaimFallback(
  input: EarnClaimFallbackInput
): Promise<EarnClaimFallbackResult> {
  const { adId, emailKey, adIdToUnlock, bonusSeconds, now, evictExhaustedAdCaches } = input;
  let rawCpi = input.rawCpi;
  const earnedSetKey = `earned:ads:${emailKey}`;

  const emptyFailure = (
    errorResponse: NextResponse,
    atomicCap = 1,
    maxCap = 3,
    atomicViews = 1
  ): EarnClaimFallbackResult => ({
    errorResponse,
    rawCpi,
    earnedRateNumber: 0,
    updatedBalance: null,
    liveClicks: 0,
    atomicViews,
    atomicCap,
    maxCap,
    isEarnerNowMonetized: false,
    milestoneNotified: false,
    monetizationUnlocked: false,
    atwUpgraded: false,
  });

  const [{ data: dbUser, error: userFetchErr }, { data: deactivatedRow }] = await Promise.all([
    supabaseAdmin
      .from("users")
      .select(
        "id, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, atw_tier, attention_worth_score, is_affiliate, is_career, mutuals"
      )
      .eq("email", emailKey)
      .maybeSingle(),
    supabaseAdmin.from("deactivated_users").select("email").eq("email", emailKey).maybeSingle(),
  ]);

  if (userFetchErr) {
    console.error("❌ DB fallback error fetching user:", userFetchErr);
  }

  if (!dbUser) {
    return emptyFailure(
      NextResponse.json(
        { success: false, code: "USER_NOT_FOUND", error: "User account not found." },
        { status: 404 }
      )
    );
  }

  if (deactivatedRow) {
    return emptyFailure(
      NextResponse.json(
        { success: false, code: "ACCOUNT_DEACTIVATED", error: "Account is deactivated." },
        { status: 403 }
      )
    );
  }

  const isExemptDbUser = isExemptFromBarriersAndInactivity(emailKey, dbUser as any);

  if (!isExemptDbUser && dbUser.suspended_until && new Date(dbUser.suspended_until).getTime() > now) {
    return emptyFailure(
      NextResponse.json(
        { success: false, code: "USER_SUSPENDED", error: "Account is currently suspended." },
        { status: 403 }
      )
    );
  }

  const currentClicks = Number(dbUser.monetization_clicks) || 0;
  const hasCancelled = Boolean((dbUser as any).has_cancelled_monetization);
  const monetizedStr = String(dbUser.monetized ?? "").trim().toLowerCase();
  const isMonetized = Boolean(
    !hasCancelled &&
      (isExemptDbUser ||
        dbUser.monetized === true ||
        monetizedStr === "true" ||
        monetizedStr === "yes" ||
        monetizedStr === "1" ||
        monetizedStr === "t" ||
        currentClicks >= 500)
  );

  if (!isMonetized) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "MONETIZATION_REQUIRED",
          error: "Account is not yet monetized.",
        },
        { status: 403 }
      )
    );
  }

  // Fallback NEVER queries unapproved `adds` and NEVER pays when `!adRow`
  let { data: adRow, error: adFetchErr } = await supabaseAdmin
    .from("addsactive")
    .select(
      "cost_per_impression, user_frequency_cap, impressions, impression_count, completed_at, is_paused, is_admin_post, user_email, mutual_targets, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, ad_type, is_bidded, poll_options, custom_brand_name, custom_sponsor_name, product_name"
    )
    .eq("id", adId)
    .maybeSingle();

  if (adFetchErr) {
    const fbAd = await supabaseAdmin
      .from("addsactive")
      .select(
        "cost_per_impression, user_frequency_cap, impressions, impression_count, completed_at, is_paused, is_admin_post, user_email, mutual_targets, campaign_days, created_at, approved_at, ad_type, is_bidded, poll_options, custom_brand_name, product_name"
      )
      .eq("id", adId)
      .maybeSingle();
    adRow = fbAd.data as any;
    adFetchErr = fbAd.error;
  }

  if (adFetchErr || !adRow) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "CAMPAIGN_NOT_FOUND",
          error: "Active advertisement not found or already completed.",
        },
        { status: 404 }
      )
    );
  }

  const adOwnerEmail: string | null = adRow.user_email || null;
  const isPlatformDb = Boolean(
    isAdminEmail(adRow.user_email) ||
      adRow.is_admin_post ||
      !adRow.cost_per_impression ||
      Number(adRow.cost_per_impression) <= 0 ||
      !adRow.impressions ||
      Number(adRow.impressions) <= 0
  );

  if (isPlatformDb) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "PLATFORM_POST",
          error: "This is a platform post without an earning budget. Users cannot earn from platform posts.",
        },
        { status: 400 }
      )
    );
  }

  if (adOwnerEmail && adOwnerEmail.toLowerCase().trim() === emailKey) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "SELF_EARN_FORBIDDEN",
          error: "You cannot earn from your own advertisement.",
        },
        { status: 400 }
      )
    );
  }

  if (
    isEmailInMutualTargets(adRow.mutual_targets, emailKey) ||
    (adOwnerEmail && isEmailInMutualTargets((dbUser as any).mutuals, adOwnerEmail))
  ) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "MUTUAL_AD_NOT_EARNABLE",
          error: "Mutual ads do not pay earning rewards.",
        },
        { status: 400 }
      )
    );
  }

  const adCpi = Number(adRow.cost_per_impression) || 0;
  const plan = computeCampaignBroadeningPlan(adRow as any);
  const userFreqCap = plan.effectiveUserCap;
  const maxCap = plan.maxPossibleUserCap ?? userFreqCap;
  const impressionsTarget = Number(adRow.impressions || 0);
  const impressionCount = Number(adRow.impression_count || 0);
  const adCompleted =
    Boolean(adRow.completed_at) ||
    Boolean((adRow as any).is_paused === true) ||
    plan.isScheduledFuture ||
    plan.isExpiredPlatformPost ||
    (impressionsTarget > 0 && impressionCount >= impressionsTarget);

  if (adCompleted) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "CAMPAIGN_COMPLETED",
          error: "This ad campaign has completed its impression budget.",
        },
        { status: 400 }
      ),
      userFreqCap,
      maxCap
    );
  }

  const { data: existingImp } = await supabaseAdmin
    .from("ad_impressions")
    .select("id, view_count, today_view_count, last_viewed_at")
    .eq("ad_id", adId)
    .eq("user_email", emailKey)
    .maybeSingle();

  const existingViews = existingImp ? Number(existingImp.view_count || 0) : 0;
  if (existingViews >= userFreqCap) {
    if (isRedisReady() && existingViews >= maxCap) {
      await redisConnection.sadd(earnedSetKey, adId).catch(() => {});
    }
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "FREQUENCY_CAP_REACHED",
          error: "Frequency cap reached for this campaign.",
          views: existingViews,
          cap: userFreqCap,
        },
        { status: 400 }
      ),
      userFreqCap,
      maxCap,
    );
  }

  // Cohort lock-in: fresh viewers cannot consume slots reserved for enrolled retarget viewers
  if (existingViews === 0 && userFreqCap > 1) {
    const reservedMap = await loadReservedSlotsByAdIds([adId], supabaseAdmin);
    const reservedSlots = Number(reservedMap[adId] || 0);
    const cohortCheck = evaluateFreshCohortEnrollment({
      impressionsTarget,
      impressionCount,
      effectiveUserCap: userFreqCap,
      broadeningStage: plan.broadeningStage,
      reservedSlots,
      isPlatformPost: plan.isPlatformPost,
    });
    if (!cohortCheck.allowed) {
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "SLOTS_RESERVED",
            error: "This campaign's remaining slots are currently reserved for enrolled viewers.",
            reserved_slots: cohortCheck.reservedSlots,
            unreserved_slots: cohortCheck.unreservedSlots,
            cap: userFreqCap,
          },
          { status: 409 }
        ),
        userFreqCap,
        maxCap,
        0
      );
    }
  }

  // Enforce strict daily cap & unified spacing (`24h / dailyUserCap`) matching Feed & SQL
  const nowIsoCheck = new Date(now).toISOString().slice(0, 10);
  const existingLastDate = existingImp?.last_viewed_at
    ? String(existingImp.last_viewed_at).slice(0, 10)
    : "";
  const existingTodayViews =
    existingLastDate === nowIsoCheck ? Number(existingImp?.today_view_count || 0) : 0;
  const dailyUserCap = Math.max(1, Math.floor(Number(plan?.dailyUserCap || 1)));

  if (existingViews > 0 && existingTodayViews >= dailyUserCap) {
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "RETARGET_COOLDOWN",
          error: "Daily retarget earn limit reached for this campaign. Please try again tomorrow.",
          views: existingViews,
          cap: userFreqCap,
          retryAfterSeconds: 3600,
        },
        { status: 429 }
      ),
      userFreqCap,
      maxCap,
    );
  }

  if (existingViews > 0 && existingImp?.last_viewed_at) {
    const lastMs = new Date(String(existingImp.last_viewed_at)).getTime();
    const spacingMs = computeEarnRetargetSpacingMs(dailyUserCap);
    const elapsedMs = now - lastMs;
    if (Number.isFinite(lastMs) && elapsedMs + 120_000 < spacingMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((lastMs + spacingMs - now) / 1000));
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "RETARGET_COOLDOWN",
            error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
            retryAfterSeconds,
          },
          { status: 429 }
        ),
        userFreqCap,
        maxCap,
      );
    }
  }

  const atomicViews = existingViews + 1;
  const atomicCap = userFreqCap;

  const currentBal = Number(dbUser.balance) || 0;
  const attentionWorthScore = (dbUser as any).attention_worth_score;

  const liveClicks = currentClicks + 1;
  const tierDetails = computeAtwTierDetails(
    liveClicks,
    dbUser.atw_tier,
    isExemptDbUser,
    attentionWorthScore
  );
  const holdingCap = tierDetails.isUnlimited ? Infinity : tierDetails.holdingCap;
  const dynamicFallbackShare = 0.492 + (bonusSeconds / 20.0) * 0.328;
  const uncappedEarn = isMonetized ? Math.round(adCpi * dynamicFallbackShare * 100) / 100 : 0;
  const remainingCapRoom =
    holdingCap === Infinity ? Infinity : Math.max(0, Math.round((holdingCap - currentBal) * 100) / 100);
  const netCredited =
    isMonetized && currentBal < holdingCap ? Math.min(uncappedEarn, remainingCapRoom) : 0;

  const updatedBalance = isMonetized
    ? Math.min(holdingCap, Math.round((currentBal + netCredited) * 100) / 100)
    : currentBal;
  const earnedRateNumber = netCredited;
  rawCpi = adCpi;

  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const redisReady = isRedisReady();
  const isNowExhausted = impressionsTarget > 0 && impressionCount + 1 >= impressionsTarget;
  const completedIso = isNowExhausted ? nowIso : null;
  const nextImpCount = impressionCount + 1;
  const previousImpCount = adRow.impression_count == null ? null : impressionCount;
  const previousCompletedAt = adRow.completed_at ?? null;
  const adLastReset = (adRow as any).last_reset_date
    ? String((adRow as any).last_reset_date).slice(0, 10)
    : "";
  const nextDailyImpCount =
    adLastReset === todayUtc ? Number((adRow as any).daily_impression_count || 0) + 1 : 1;

  const rollbackWebAdSlot = async () => {
    try {
      let expectedCount = nextImpCount;
      for (let attempt = 0; attempt < 3; attempt++) {
        const targetCount = expectedCount - 1;
        const nextImpVal =
          attempt === 0 && previousImpCount === null && targetCount === 0
            ? null
            : Math.max(0, targetCount);
        const shouldClearCompleted =
          previousCompletedAt === null &&
          (impressionsTarget <= 0 || targetCount < impressionsTarget);
        const payload: Record<string, unknown> = { impression_count: nextImpVal };
        if (attempt === 0) {
          payload.completed_at = previousCompletedAt;
        } else if (shouldClearCompleted) {
          payload.completed_at = null;
        }
        const { data: rb } = await supabaseAdmin
          .from("addsactive")
          .update(payload)
          .eq("id", adId)
          .eq("impression_count", expectedCount)
          .select("id")
          .maybeSingle();
        if (rb) return;
        const { data: latest } = await supabaseAdmin
          .from("addsactive")
          .select("impression_count")
          .eq("id", adId)
          .maybeSingle();
        const latestCount = Number(latest?.impression_count);
        if (!Number.isFinite(latestCount) || latestCount <= 0) return;
        expectedCount = latestCount;
      }
    } catch (rbErr) {
      console.error("❌ Failed to roll back addsactive impression slot:", rbErr);
    }
  };

  const rollbackWebImpressionRecord = async () => {
    try {
      if (existingImp) {
        await supabaseAdmin
          .from("ad_impressions")
          .update({
            view_count: existingViews,
            today_view_count: Number((existingImp as any).today_view_count || 0),
            last_viewed_at: existingImp.last_viewed_at ?? null,
          })
          .eq("id", existingImp.id)
          .eq("last_viewed_at", nowIso);
      } else {
        await supabaseAdmin
          .from("ad_impressions")
          .delete()
          .eq("ad_id", adId)
          .eq("user_email", emailKey)
          .eq("view_count", 1)
          .eq("last_viewed_at", nowIso);
      }
    } catch (rbErr) {
      console.error("❌ Failed to roll back ad_impressions record:", rbErr);
    }
  };

  let updatedAdRow: any = null;
  if (!redisReady) {
    let adCasQuery = supabaseAdmin
      .from("addsactive")
      .update({
        impression_count: nextImpCount,
        daily_impression_count: nextDailyImpCount,
        last_reset_date: todayUtc,
        completed_at: completedIso,
      })
      .eq("id", adId);
    adCasQuery =
      adRow.impression_count == null
        ? adCasQuery.is("impression_count", null)
        : adCasQuery.eq("impression_count", impressionCount);
    const adUpdateRes = await adCasQuery.select("*").maybeSingle();
    if (adUpdateRes.error || !adUpdateRes.data) {
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "CONCURRENT_CLAIM",
            error: "Impression slot claimed concurrently. Please refresh.",
          },
          { status: 409 }
        ),
        atomicCap,
        maxCap,
        existingViews
      );
    }
    updatedAdRow = adUpdateRes.data;
  }

  let impWriteErr: unknown = null;
  if (existingImp) {
    const impLastDate = existingImp.last_viewed_at
      ? String(existingImp.last_viewed_at).slice(0, 10)
      : "";
    const nextTodayViews =
      impLastDate === todayUtc ? Number((existingImp as any).today_view_count || 0) + 1 : 1;
    const res = await supabaseAdmin
      .from("ad_impressions")
      .update({
        view_count: atomicViews,
        today_view_count: nextTodayViews,
        last_viewed_at: nowIso,
      })
      .eq("id", existingImp.id)
      .eq("view_count", existingViews)
      .select("id")
      .maybeSingle();
    impWriteErr = res?.error ?? (!res?.data ? new Error("CONCURRENT_IMPRESSION_UPDATE") : null);
  } else {
    const res = await supabaseAdmin.from("ad_impressions").insert({
      ad_id: adId,
      user_email: emailKey,
      view_count: 1,
      today_view_count: 1,
      last_viewed_at: nowIso,
    });
    impWriteErr = res?.error ?? null;
  }

  if (impWriteErr) {
    if (!redisReady) {
      await rollbackWebAdSlot();
    }
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "CONCURRENT_CLAIM",
          error: "Impression slot claimed concurrently. Please refresh.",
        },
        { status: 409 }
      ),
      atomicCap,
      maxCap,
      existingViews
    );
  }

  const nextMonetizedFallback = !hasCancelled && (isMonetized || liveClicks >= 500 || isExemptDbUser);
  const prevMonetizedFallback = Boolean(
    !hasCancelled &&
      (dbUser.monetized === true ||
        dbUser.monetized === "true" ||
        dbUser.monetized === "yes" ||
        dbUser.monetized === "1" ||
        dbUser.monetized === "t" ||
        currentClicks >= 500)
  );

  let userCasQuery = supabaseAdmin
    .from("users")
    .update({
      balance: updatedBalance,
      monetization_clicks: liveClicks,
      atw_tier: tierDetails.tierCode,
      monetized: nextMonetizedFallback ? "true" : "false",
      ...(nextMonetizedFallback && !prevMonetizedFallback ? { monetized_at: nowIso } : {}),
      last_active_at: nowIso,
    })
    .eq("email", emailKey);
  userCasQuery =
    dbUser.balance == null
      ? userCasQuery.is("balance", null)
      : userCasQuery.eq("balance", dbUser.balance);
  userCasQuery =
    dbUser.monetization_clicks == null
      ? userCasQuery.is("monetization_clicks", null)
      : userCasQuery.eq("monetization_clicks", dbUser.monetization_clicks);
  const { data: casUpdatedUser, error: userUpdateErr } = await userCasQuery
    .select("id")
    .maybeSingle();

  if (userUpdateErr || !casUpdatedUser) {
    await Promise.all([
      rollbackWebImpressionRecord(),
      ...(!redisReady ? [rollbackWebAdSlot()] : []),
    ]);
    if (userUpdateErr) {
      console.error("❌ DB fallback error updating user balance:", userUpdateErr);
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "DB_ERROR",
            error: "Unable to update wallet balance right now. Please retry.",
          },
          { status: 503 }
        ),
        atomicCap,
        maxCap,
        existingViews
      );
    }
    return emptyFailure(
      NextResponse.json(
        {
          success: false,
          code: "BALANCE_CONFLICT",
          error: "Wallet balance changed concurrently. Please retry.",
        },
        { status: 409 }
      ),
      atomicCap,
      maxCap,
      existingViews
    );
  }

  if (redisReady) {
    bufferAdImpression(adId).catch(() => {});
  } else {
    await supabaseAdmin
      .from("adds")
      .update({
        impression_count: nextImpCount,
        daily_impression_count: nextDailyImpCount,
        last_reset_date: todayUtc,
      })
      .eq("id", adId);

    if (isNowExhausted) {
      try {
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
        await evictExhaustedAdCaches(adId);
      } catch {}
    }
  }

  const adOwnerToInvalidate = updatedAdRow?.user_email || adOwnerEmail;
  if (adOwnerToInvalidate) {
    const { invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    invalidateCachedUserCampaigns(adOwnerToInvalidate).catch(() => {});
  }

  let fallbackTxRef: string | null = null;
  let fallbackEarningMeta: Record<string, any> | null = null;

  if (earnedRateNumber > 0) {
    try {
      const txRef = `earn_${adId.replace(/-/g, "").slice(0, 12)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      fallbackTxRef = txRef;
      const { getAdCategoryLabel } = await import("@/lib/utils/currency");
      const { decryptSensitiveField } = await import("@/lib/security/piiCrypto");
      let brandName =
        (typeof (adRow as any).custom_brand_name === "string" && !/^enc:v[12]:/.test((adRow as any).custom_brand_name)
          ? (adRow as any).custom_brand_name.trim()
          : "") ||
        (typeof (adRow as any).custom_sponsor_name === "string" && !/^enc:v[12]:/.test((adRow as any).custom_sponsor_name)
          ? (adRow as any).custom_sponsor_name.trim()
          : "");

      if (!brandName && adOwnerEmail) {
        try {
          const { data: advRow } = await supabaseAdmin
            .from("users")
            .select('business_name, "firstName", username')
            .eq("email", adOwnerEmail.toLowerCase().trim())
            .maybeSingle();
          if (advRow) {
            const decFirst = decryptSensitiveField(advRow.firstName);
            brandName =
              (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name)) ? String(advRow.business_name).trim() : "") ||
              (decFirst && !/^enc:v[12]:/.test(decFirst) ? decFirst.trim() : "") ||
              (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
          }
        } catch {}
      }

      if (!brandName) {
        brandName =
          (typeof (adRow as any).product_name === "string" ? (adRow as any).product_name.trim() : "") ||
          (adRow.is_admin_post ? "Paayh" : "Advertiser");
      }

      let isBidded = Boolean((adRow as any).is_bidded);
      if (!isBidded) {
        try {
          const { data: bidRow } = await supabaseAdmin
            .from("bidded_ads")
            .select("id")
            .eq("ad_id", adId)
            .eq("is_active", true)
            .maybeSingle();
          if (bidRow?.id) isBidded = true;
        } catch {}
      }

      const pollOptsRaw = (adRow as any).poll_options;
      let isPoll = Array.isArray(pollOptsRaw) && pollOptsRaw.filter(Boolean).length >= 2;
      if (!isPoll) {
        try {
          const { data: voteRow } = await supabaseAdmin
            .from("ad_poll_votes")
            .select("option_index")
            .eq("ad_id", adId)
            .eq("user_email", emailKey)
            .maybeSingle();
          if (voteRow && typeof voteRow.option_index === "number") isPoll = true;
        } catch {}
      }

      const categoryKey = String((adRow as any).ad_type || "business").toLowerCase().trim() || "business";
      const categoryLabel = getAdCategoryLabel(categoryKey);
      const sourceKind =
        isBidded && isPoll ? "bidded_poll" : isBidded ? "bidded_ad" : isPoll ? "poll" : "ad";
      const sourceLabel =
        isBidded && isPoll
          ? "Bidded Ad • From Poll"
          : isBidded
          ? "Bidded Ad"
          : isPoll
          ? "From Poll"
          : "Ad View";

      const description = `Earned from ${brandName} (${categoryLabel} • ${sourceLabel})`;
      const metadata = {
        ad_id: adId,
        transaction_id: txRef,
        brand_name: brandName,
        advertiser_email: adOwnerEmail ? adOwnerEmail.toLowerCase().trim() : "",
        ad_category: categoryKey,
        ad_category_label: categoryLabel,
        is_bidded: isBidded,
        is_poll: isPoll,
        earning_source: sourceKind,
        earning_source_label: sourceLabel,
        raw_cpi: adCpi,
        gross_amount: earnedRateNumber,
      };
      fallbackEarningMeta = metadata;

      await supabaseAdmin.from("payments").insert({
        user_email: emailKey,
        reference: txRef,
        amount: earnedRateNumber,
        currency: "NGN",
        status: "success",
        type: "earning",
        description,
        metadata,
      });
    } catch {}
  }

  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;

  const fallbackMilestoneRes = await checkAndNotifyClickAndAtwMilestones({
    email: emailKey,
    prevClicks: currentClicks,
    prevMonetized: prevMonetizedFallback,
    prevAtwTier: dbUser.atw_tier,
    nextClicks: liveClicks,
    nextMonetized: nextMonetizedFallback,
    nextAtwTier: tierDetails.tierCode,
    attentionWorthScore,
    isExempt: isExemptDbUser,
    hasCancelled,
  }).catch(() => null);
  if (fallbackMilestoneRes) {
    monetizationUnlocked = Boolean(fallbackMilestoneRes.monetizationNotified);
    atwUpgraded = Boolean(fallbackMilestoneRes.atwNotified);
    milestoneNotified = monetizationUnlocked || atwUpgraded;
  }

  if (isMonetized && earnedRateNumber > 0) {
    await creditAffiliatePlatformShare(adCpi, adId, emailKey).catch(() => {});
  }

  void adIdToUnlock;
  return {
    rawCpi,
    earnedRateNumber,
    updatedBalance,
    liveClicks,
    atomicViews,
    atomicCap,
    maxCap,
    attentionWorthScore,
    isEarnerNowMonetized: isMonetized,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
    transactionReference: fallbackTxRef,
    earningMetadata: fallbackEarningMeta,
  };
}
