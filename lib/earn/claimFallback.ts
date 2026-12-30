import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isAdminEmail } from "@/lib/authHelper";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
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
import {
  evaluateSavedAudienceDelivery,
  extractRetargetAdvertiserId,
  normalizeSavedAudienceSpec,
} from "@/lib/ads/savedAudience";
import {
  loadSavedAudienceEnrolledCounts,
  matchViewerSavedAudiences,
} from "@/lib/ads/savedAudienceServer";

export interface EarnClaimFallbackInput {
  adId: string;
  emailKey: string;
  adIdToUnlock: string | null;
  rawCpi: number;
  bonusSeconds: number;
  now: number;
  evictExhaustedAdCaches: (adId: string) => Promise<void>;
  progressAlreadyCounted?: boolean;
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
  dailyUserCap?: number;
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
  const progressAlreadyCounted = Boolean(input.progressAlreadyCounted);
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

  const { isMissingTombstoneColumnError, isTombstoneRowActive } = await import(
    "@/lib/security/deactivatedTombstone"
  );
  const fetchDeactivatedRow = async () => {
    const res = await supabaseAdmin
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", emailKey)
      .maybeSingle();
    if (res?.error && isMissingTombstoneColumnError(res.error, "rejoined_at")) {
      return await supabaseAdmin
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", emailKey)
        .maybeSingle();
    }
    return res;
  };
  const [{ data: dbUser, error: userFetchErr }, { data: deactivatedRow }] = await Promise.all([
    supabaseAdmin
      .from("users")
      .select(
        "id, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, atw_tier, attention_worth_score, is_affiliate, is_career, mutuals"
      )
      .eq("email", emailKey)
      .maybeSingle(),
    fetchDeactivatedRow(),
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

  if (dbUser.id) {
    primeUserIdCache(emailKey, String(dbUser.id));
  }
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const earnerUserId =
    typeof dbUser.id === "string" && UUID_RE.test(dbUser.id.trim())
      ? dbUser.id.trim().toLowerCase()
      : await resolveUserIdByEmail(emailKey);

  if (deactivatedRow && isTombstoneRowActive(deactivatedRow as any)) {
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

  // Fallback NEVER queries unapproved `adds` and NEVER pays when `!adRow`.
  // Load `addsactive` before enforcing MONETIZATION_REQUIRED so unmonetized viewers
  // can complete zero-cash ad-credit campaigns (+1 monetization_clicks).
  let { data: adRow, error: adFetchErr } = await supabaseAdmin
    .from("addsactive")
    .select(
      "user_id, cost_per_impression, user_frequency_cap, impressions, impression_count, completed_at, is_paused, is_admin_post, user_email, mutual_targets, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, ad_type, is_bidded, poll_options, custom_brand_name, custom_sponsor_name, product_name, retarget_spec, is_ad_credit_campaign, unmonetized_only"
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

  const isCreditAdDb =
    (adRow as any).is_ad_credit_campaign === true ||
    (adRow as any).unmonetized_only === true;
  if (isCreditAdDb) {
    const adCreditCap = Math.max(1, Number(adRow.user_frequency_cap || 1));
    if (progressAlreadyCounted) {
      return {
        rawCpi: 0,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: currentClicks,
        atomicViews: 1,
        atomicCap: adCreditCap,
        maxCap: adCreditCap,
        isEarnerNowMonetized: isMonetized,
        milestoneNotified: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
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
        creditRes = retry?.data;
        creditErr = retry?.error;
      }
      if (creditErr) {
        return emptyFailure(
          NextResponse.json(
            {
              success: false,
              code: "CREDIT_VIEW_ERROR",
              error: "Unable to record view right now. Please try again.",
            },
            { status: 500 }
          ),
          adCreditCap,
          adCreditCap
        );
      }
      if (!creditRes || creditRes.success === false) {
        const code = String(creditRes?.code || "AD_CREDIT_UNMONETIZED_ONLY");
        const status =
          code === "CREDIT_VIEW_RETRY"
            ? 503
            : code === "CREDIT_VIEW_ERROR"
            ? 500
            : code === "AD_CREDIT_UNMONETIZED_ONLY" || code === "ACCOUNT_DEACTIVATED"
            ? 403
            : code === "AD_NOT_FOUND"
            ? 404
            : 400;
        return emptyFailure(
          NextResponse.json(
            {
              success: false,
              code,
              error: String(creditRes?.error || "Unable to record ad-credit view."),
            },
            { status }
          ),
          adCreditCap,
          adCreditCap
        );
      }
      if (creditRes.campaignCompleted) {
        await evictExhaustedAdCaches(adId).catch(() => {});
      }
      try {
        const cacheMod = await import("@/lib/utils/cache");
        if (typeof cacheMod?.invalidateCachedProfile === "function") {
          await cacheMod.invalidateCachedProfile(emailKey).catch(() => {});
        }
      } catch {}
      return {
        rawCpi: 0,
        earnedRateNumber: 0,
        updatedBalance: null,
        liveClicks: Number(creditRes.liveClicks || 0),
        atomicViews: Number(creditRes.atomicViews || 1),
        atomicCap: Number(creditRes.atomicCap || adCreditCap),
        maxCap: Number(creditRes.atomicCap || adCreditCap),
        isEarnerNowMonetized: Boolean(creditRes.monetizationUnlocked),
        milestoneNotified: false,
        monetizationUnlocked: Boolean(creditRes.monetizationUnlocked),
        atwUpgraded: false,
      };
    } catch {
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "CREDIT_VIEW_ERROR",
            error: "Unable to record view right now.",
          },
          { status: 500 }
        ),
        adCreditCap,
        adCreditCap
      );
    }
  }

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
  const plan = computeCampaignBroadeningPlan(adRow as any, now);
  let userFreqCap = plan.effectiveUserCap;
  let maxCap = plan.maxPossibleUserCap ?? userFreqCap;
  const impressionsTarget = Number(adRow.impressions || 0);
  const impressionCount = Number(adRow.impression_count || 0);
  const completedAtMs = adRow.completed_at ? new Date(String(adRow.completed_at)).getTime() : NaN;
  const isFinalSeenCompletion = Boolean(
    progressAlreadyCounted &&
      !(adRow as any).is_paused &&
      !adRow.is_admin_post &&
      impressionsTarget > 0 &&
      impressionCount === impressionsTarget &&
      Number.isFinite(completedAtMs) &&
      now - completedAtMs <= 10 * 60_000
  );
  const adCompleted =
    Boolean(adRow.completed_at && !isFinalSeenCompletion) ||
    Boolean((adRow as any).is_paused === true) ||
    plan.isScheduledFuture ||
    plan.isExpiredPlatformPost ||
    (!progressAlreadyCounted && impressionsTarget > 0 && impressionCount >= impressionsTarget);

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

  const buildImpSelect = (cols: string) => {
    let q = supabaseAdmin.from("ad_impressions").select(cols).eq("ad_id", adId);
    q = earnerUserId ? q.eq("user_id", earnerUserId) : q.eq("user_email", emailKey);
    return q.maybeSingle();
  };
  let impQueryRes = await buildImpSelect(
    "id, view_count, today_view_count, last_viewed_at, earned_count, today_earned_count, last_earned_at, total_earned"
  );
  const isMissingEarnColErr = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const rec = err as Record<string, unknown>;
    const code = String(rec.code || "");
    const msg = String(rec.message || "").toLowerCase();
    return (
      code === "42703" ||
      code === "PGRST204" ||
      msg.includes("last_earned_at") ||
      msg.includes("earned_count") ||
      msg.includes("does not exist")
    );
  };
  let hasEarnCols = !impQueryRes?.error;
  if (impQueryRes?.error && isMissingEarnColErr(impQueryRes.error)) {
    hasEarnCols = false;
    impQueryRes = (await buildImpSelect(
      "id, view_count, today_view_count, last_viewed_at, total_earned"
    )) as any;
    if (impQueryRes?.error && isMissingEarnColErr(impQueryRes.error)) {
      impQueryRes = (await buildImpSelect(
        "id, view_count, today_view_count, last_viewed_at"
      )) as any;
    }
  }
  const existingImp = impQueryRes?.data as Record<string, any> | null | undefined;

  const existingViews = existingImp ? Number(existingImp.view_count || 0) : 0;
  const rawEarnedCount = Number(existingImp?.earned_count || 0);
  const rawTotalEarned = Number(existingImp?.total_earned || 0);
  const rawLastEarnedAt = existingImp?.last_earned_at || null;
  const effectiveLastEarnedAt =
    rawLastEarnedAt || (rawTotalEarned > 0 ? existingImp?.last_viewed_at || null : null);
  const hasPriorEarn = Boolean(
    rawLastEarnedAt || rawEarnedCount > 0 || (existingViews > 0 && rawTotalEarned > 0)
  );
  const effectiveEarnedCount =
    rawEarnedCount > 0
      ? rawEarnedCount
      : rawLastEarnedAt
      ? Math.max(1, existingViews)
      : existingViews > 0 && rawTotalEarned > 0
      ? Math.max(1, existingViews)
      : 0;

  let savedViewerMatched = false;
  let savedCapBoosted = false;
  if ((adRow as any)?.retarget_spec) {
    const normalizedSpec = normalizeSavedAudienceSpec((adRow as any).retarget_spec, {
      preserveStoredAdvertiserId: true,
    });
    const retargetAdvId = extractRetargetAdvertiserId(adRow as Record<string, unknown>);
    const cleanOwnerEmail = adOwnerEmail ? adOwnerEmail.toLowerCase().trim() : "";
    const adOwnerUserId =
      typeof (adRow as any).user_id === "string" && UUID_RE.test((adRow as any).user_id.trim())
        ? (adRow as any).user_id.trim().toLowerCase()
        : cleanOwnerEmail
        ? await resolveUserIdByEmail(cleanOwnerEmail).catch(() => null)
        : null;
    const ownerMatchesRetarget = Boolean(retargetAdvId && adOwnerUserId && adOwnerUserId === retargetAdvId);
    const validViewerId =
      ownerMatchesRetarget && earnerUserId && retargetAdvId && earnerUserId !== retargetAdvId
        ? earnerUserId
        : null;
    const [savedMatches, savedEnrolledMap] =
      validViewerId && retargetAdvId
        ? await Promise.all([
            matchViewerSavedAudiences(validViewerId, [retargetAdvId], supabaseAdmin),
            normalizedSpec?.mode === "custom" && existingViews === 0
              ? loadSavedAudienceEnrolledCounts([adId], supabaseAdmin)
              : Promise.resolve({} as Record<string, number>),
          ])
        : [new Map(), {} as Record<string, number>];
    const savedDecision = evaluateSavedAudienceDelivery({
      rawSpec: (adRow as any).retarget_spec,
      viewerMatch: retargetAdvId ? savedMatches.get(retargetAdvId) ?? null : null,
      alreadyEnrolledViews: existingViews,
      savedEnrolledCount: Math.max(0, Number(savedEnrolledMap[adId] || 0)),
      broadeningStage: plan.broadeningStage,
      nowMs: now,
      adCreatedAt: (adRow as any).created_at ?? null,
    });
    if (!savedDecision.eligible) {
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "RETARGET_ONLY",
            error: "This campaign is restricted to saved audience matches.",
          },
          { status: 403 }
        ),
        userFreqCap,
        maxCap,
      );
    }
    savedViewerMatched = savedDecision.isSavedViewer;
    if (savedDecision.effectiveCapOverride !== null) {
      const nextCap = Math.min(
        5_000_000,
        Math.max(userFreqCap, savedDecision.effectiveCapOverride)
      );
      if (nextCap > userFreqCap) {
        savedCapBoosted = true;
      }
      userFreqCap = nextCap;
      maxCap = Math.max(maxCap, nextCap);
    }
  }

  if (effectiveEarnedCount >= userFreqCap) {
    if (isRedisReady() && effectiveEarnedCount >= maxCap) {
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
  if (existingViews === 0 && !savedViewerMatched && userFreqCap > 1) {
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

  // Enforce strict daily cap & unified spacing (`24h / dailyUserCap`) based on EARNS (never /api/seen-only views)
  const nowIsoCheck = new Date(now).toISOString().slice(0, 10);
  const existingLastEarnDate = effectiveLastEarnedAt
    ? String(effectiveLastEarnedAt).slice(0, 10)
    : "";
  const existingTodayEarns =
    existingLastEarnDate === nowIsoCheck
      ? Number(existingImp?.today_earned_count || 0) > 0
        ? Number(existingImp?.today_earned_count || 0)
        : Number(existingImp?.today_view_count || 0)
      : 0;
  const safeCampaignDays = Math.max(
    1,
    Math.min(365, Math.floor(Number((adRow as any).campaign_days || 1) || 1))
  );
  const dailyUserCap = savedCapBoosted
    ? Math.max(
        1,
        Math.floor(Number(plan?.dailyUserCap || 1)),
        Math.ceil(userFreqCap / safeCampaignDays)
      )
    : Math.max(1, Math.floor(Number(plan?.dailyUserCap || 1)));

  if (hasPriorEarn && existingTodayEarns >= dailyUserCap) {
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

  if (hasPriorEarn && effectiveLastEarnedAt) {
    const lastMs = new Date(String(effectiveLastEarnedAt)).getTime();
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

  const atomicViews = progressAlreadyCounted ? Math.max(1, existingViews) : existingViews + 1;
  const atomicCap = userFreqCap;

  const currentBal = Number(dbUser.balance) || 0;
  const attentionWorthScore = (dbUser as any).attention_worth_score;

  const liveClicks = progressAlreadyCounted ? currentClicks : currentClicks + 1;
  const tierDetails = computeAtwTierDetails(
    liveClicks,
    dbUser.atw_tier,
    isExemptDbUser,
    attentionWorthScore
  );
  const holdingCap = tierDetails.isUnlimited ? Infinity : tierDetails.holdingCap;
  const clampedBonusSeconds = Math.min(
    20,
    Math.max(0, Math.floor(Number.isFinite(bonusSeconds) ? bonusSeconds : 0))
  );
  const dynamicFallbackShare = 0.492 + (clampedBonusSeconds / 20.0) * 0.328;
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
  const isNowExhausted = !progressAlreadyCounted && impressionsTarget > 0 && impressionCount + 1 >= impressionsTarget;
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
        const rbPayload: Record<string, unknown> = {
          ...(progressAlreadyCounted
            ? {}
            : {
                view_count: existingViews,
                today_view_count: Number((existingImp as any).today_view_count || 0),
                last_viewed_at: existingImp.last_viewed_at ?? null,
              }),
          ...(hasEarnCols
            ? {
                last_earned_at: existingImp.last_earned_at ?? null,
                earned_count: rawEarnedCount,
                today_earned_count: Number((existingImp as any).today_earned_count || 0),
              }
            : {}),
        };
        if (Object.keys(rbPayload).length > 0) {
          await supabaseAdmin
            .from("ad_impressions")
            .update(rbPayload)
            .eq("id", existingImp.id)
            .eq(hasEarnCols ? "last_earned_at" : "last_viewed_at", nowIso);
        }
      } else {
        let delImpQuery = supabaseAdmin
          .from("ad_impressions")
          .delete()
          .eq("ad_id", adId);
        delImpQuery = earnerUserId
          ? delImpQuery.eq("user_id", earnerUserId)
          : delImpQuery.eq("user_email", emailKey);
        await delImpQuery
          .eq("view_count", progressAlreadyCounted ? 0 : 1)
          .eq("last_viewed_at", nowIso);
      }
    } catch (rbErr) {
      console.error("❌ Failed to roll back ad_impressions record:", rbErr);
    }
  };

  let updatedAdRow: any = null;
  if (!redisReady && !progressAlreadyCounted) {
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
    const nextTodayViews = progressAlreadyCounted
      ? Math.max(1, Number((existingImp as any).today_view_count || 1))
      : impLastDate === todayUtc
      ? Number((existingImp as any).today_view_count || 0) + 1
      : 1;
    const nextTodayEarns =
      existingLastEarnDate === todayUtc ? existingTodayEarns + 1 : 1;
    const nextEarnedCount = Math.max(rawEarnedCount, effectiveEarnedCount) + 1;
    const impPatch: Record<string, any> = {
      ...(progressAlreadyCounted
        ? {}
        : {
            view_count: atomicViews,
            today_view_count: nextTodayViews,
            last_viewed_at: nowIso,
          }),
      ...(hasEarnCols
        ? {
            last_earned_at: nowIso,
            earned_count: nextEarnedCount,
            today_earned_count: nextTodayEarns,
          }
        : {}),
    };
    const res =
      Object.keys(impPatch).length > 0
        ? await supabaseAdmin
            .from("ad_impressions")
            .update(impPatch)
            .eq("id", existingImp.id)
            .eq("view_count", existingViews)
            .select("id")
            .maybeSingle()
        : { data: { id: existingImp.id }, error: null };
    impWriteErr = res?.error ?? (!res?.data ? new Error("CONCURRENT_IMPRESSION_UPDATE") : null);
  } else {
    const res = await supabaseAdmin.from("ad_impressions").insert({
      ad_id: adId,
      user_email: emailKey,
      ...(earnerUserId ? { user_id: earnerUserId } : {}),
      view_count: progressAlreadyCounted ? 0 : 1,
      today_view_count: progressAlreadyCounted ? 0 : 1,
      last_viewed_at: nowIso,
      ...(hasEarnCols
        ? {
            last_earned_at: nowIso,
            earned_count: 1,
            today_earned_count: 1,
          }
        : {}),
    });
    impWriteErr = res?.error ?? null;
  }

  if (impWriteErr) {
    if (!redisReady && !progressAlreadyCounted) {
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
      ...(!redisReady && !progressAlreadyCounted ? [rollbackWebAdSlot()] : []),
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

  const rollbackWebUserCredit = async () => {
    try {
      const rollbackPayload: Record<string, unknown> = {
        balance: dbUser.balance,
        monetization_clicks: dbUser.monetization_clicks,
        atw_tier: dbUser.atw_tier,
        monetized: dbUser.monetized,
      };
      if (nextMonetizedFallback && !prevMonetizedFallback) {
        rollbackPayload.monetized_at = null;
      }
      await supabaseAdmin
        .from("users")
        .update(rollbackPayload)
        .eq("email", emailKey)
        .eq("balance", updatedBalance)
        .eq("monetization_clicks", liveClicks);
    } catch (rbErr) {
      console.error("❌ Failed to roll back user balance after ledger failure:", rbErr);
    }
  };

  let fallbackTxRef: string | null = null;
  let fallbackEarningMeta: Record<string, any> | null = null;

  // MANDATORY statement + balanced double-entry ledger writes BEFORE side effects
  if (earnedRateNumber > 0) {
    const txRef = `earn_${adId.replace(/-/g, "").slice(0, 12)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    fallbackTxRef = txRef;
    const payerEmail = adOwnerEmail ? adOwnerEmail.toLowerCase().trim() : "platform@paayh.com";
    let ownerUserId: string | null = null;
    let brandName =
      (typeof (adRow as any).custom_brand_name === "string" && !/^enc:v[12]:/.test((adRow as any).custom_brand_name)
        ? (adRow as any).custom_brand_name.trim()
        : "") ||
      (typeof (adRow as any).custom_sponsor_name === "string" && !/^enc:v[12]:/.test((adRow as any).custom_sponsor_name)
        ? (adRow as any).custom_sponsor_name.trim()
        : "");

    let categoryLabel = "Business";
    try {
      const { getAdCategoryLabel } = await import("@/lib/utils/currency");
      categoryLabel = getAdCategoryLabel(
        String((adRow as any).ad_type || "business").toLowerCase().trim() || "business"
      );
    } catch {}

    if (adOwnerEmail) {
      try {
        const { data: advRow } = await supabaseAdmin
          .from("users")
          .select('id, business_name, "firstName", username')
          .eq("email", adOwnerEmail.toLowerCase().trim())
          .maybeSingle();
        if (advRow) {
          ownerUserId = (advRow as any).id ? String((advRow as any).id) : null;
          if (ownerUserId) {
            primeUserIdCache(adOwnerEmail.toLowerCase().trim(), ownerUserId);
          }
          if (!brandName) {
            const { decryptSensitiveField } = await import("@/lib/security/piiCrypto");
            const decFirst = decryptSensitiveField(advRow.firstName);
            brandName =
              (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name)) ? String(advRow.business_name).trim() : "") ||
              (decFirst && !/^enc:v[12]:/.test(decFirst) ? decFirst.trim() : "") ||
              (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
          }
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

    let ledgerFailure: unknown = null;
    try {
      const paymentRes = await supabaseAdmin.from("payments").insert({
        user_email: emailKey,
        ...(earnerUserId ? { user_id: earnerUserId } : {}),
        reference: txRef,
        amount: earnedRateNumber,
        currency: "NGN",
        status: "success",
        type: "earning",
        description,
        metadata,
      });
      if (paymentRes?.error) {
        ledgerFailure = paymentRes.error;
      }
    } catch (payErr) {
      ledgerFailure = payErr;
    }

    if (ledgerFailure) {
      console.error("❌ DB fallback payments.insert failed; rolling back earn credit:", ledgerFailure);
      await Promise.all([
        rollbackWebUserCredit(),
        rollbackWebImpressionRecord(),
        ...(!redisReady && !progressAlreadyCounted ? [rollbackWebAdSlot()] : []),
      ]);
      return emptyFailure(
        NextResponse.json(
          {
            success: false,
            code: "LEDGER_INSERT_FAILED",
            error: "Unable to record earning statement right now. Please retry.",
          },
          { status: 503 }
        ),
        atomicCap,
        maxCap,
        existingViews
      );
    }

    // Balanced double-entry ledger write (`_debit` + `_credit`)
    const amountKobo = Math.round(earnedRateNumber * 100);
    if (amountKobo > 0) {
      let doubleEntryFailure: unknown = null;
      try {
        const rpcRes =
          typeof (supabaseAdmin as any).rpc === "function"
            ? await (supabaseAdmin as any).rpc("write_double_entry_ledger_pair", {
                p_base_reference: txRef,
                p_sender_email: payerEmail,
                p_recipient_email: emailKey,
                p_amount_kobo: amountKobo,
                p_sender_user_id: ownerUserId,
                p_recipient_user_id: (dbUser as any).id ? String((dbUser as any).id) : null,
                p_sender_balance_kobo: null,
                p_recipient_balance_kobo: Math.round(updatedBalance * 100),
                p_metadata: { ...metadata, source_type: "ad_earning" },
              })
            : { data: null, error: { code: "42883", message: "rpc unavailable" } };

        const rpcErr: any = rpcRes?.error;
        if (rpcErr) {
          const rpcErrCode = String(rpcErr.code || "");
          const rpcErrMsg = String(rpcErr.message || "").toLowerCase();
          const isMissingHelper =
            rpcErrCode === "42883" ||
            rpcErrCode === "PGRST202" ||
            rpcErrMsg.includes("could not find the function") ||
            rpcErrMsg.includes("does not exist");

          if (!isMissingHelper) {
            doubleEntryFailure = rpcErr;
          } else {
            const directRes = await supabaseAdmin.from("ledger_entries").insert([
              {
                reference: `${txRef}_debit`,
                sender_email: payerEmail,
                recipient_email: emailKey,
                amount_kobo: amountKobo,
                entry_type: "DEBIT",
                status: "POSTED",
                metadata: { ...metadata, source_type: "ad_earning", leg: "debit", base_reference: txRef },
              },
              {
                reference: `${txRef}_credit`,
                sender_email: payerEmail,
                recipient_email: emailKey,
                amount_kobo: amountKobo,
                entry_type: "CREDIT",
                status: "POSTED",
                metadata: { ...metadata, source_type: "ad_earning", leg: "credit", base_reference: txRef },
              },
            ]);
            if (directRes?.error) {
              doubleEntryFailure = directRes.error;
            }
          }
        }
      } catch (leErr) {
        doubleEntryFailure = leErr;
      }

      if (doubleEntryFailure) {
        console.error(
          "❌ DB fallback double-entry ledger_entries write failed (statement row preserved):",
          doubleEntryFailure
        );
      }
    }
  }

  if (redisReady) {
    if (!progressAlreadyCounted) {
      bufferAdImpression(adId).catch(() => {});
    }
  } else if (!progressAlreadyCounted) {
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
              completedAt: completedIso ?? new Date().toISOString(),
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
              console.error("[claimFallback] Aborting live delete because completed_ads.upsert failed:", {
                adId,
                error: compErr,
              });
            } else {
              archivedSuccessfully = true;
              try {
                const { error: legacyErr } = await supabaseAdmin
                  .from("addscompleted")
                  .upsert([{ ...updatedAdRow, completed_at: completedIso ?? new Date().toISOString() }], {
                    onConflict: "id",
                  });
                if (legacyErr) {
                  console.error("[claimFallback] addscompleted.upsert failed after completed_ads succeeded:", {
                    adId,
                    error: legacyErr,
                  });
                }
              } catch (legacyThrow) {
                console.error("[claimFallback] addscompleted.upsert threw after completed_ads succeeded:", {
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
          await evictExhaustedAdCaches(adId);
          const ownerForReveal = updatedAdRow?.user_email || adOwnerEmail;
          if (ownerForReveal && !updatedAdRow?.is_admin_post && Number(updatedAdRow?.cost_per_impression ?? 1) > 0) {
            await import("@/lib/ads/savedAudienceServer")
              .then((m) => m.invalidateSavedAudienceCacheByEmail?.(String(ownerForReveal)))
              .catch(() => {});
          }
        }
      } catch {}
    }
  }

  const adOwnerToInvalidate = updatedAdRow?.user_email || adOwnerEmail;
  if (adOwnerToInvalidate) {
    const { invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    invalidateCachedUserCampaigns(adOwnerToInvalidate).catch(() => {});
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
    dailyUserCap,
    attentionWorthScore,
    isEarnerNowMonetized: isMonetized,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
    transactionReference: fallbackTxRef,
    earningMetadata: fallbackEarningMeta,
  };
}
