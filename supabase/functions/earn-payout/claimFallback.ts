import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { archiveExhaustedAd } from "./tokenAndArchive.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targetingRank.ts";
import {
  evaluateFreshCohortEnrollmentEdge,
  loadReservedSlotsByAdIdsEdge,
} from "../_shared/retargetCohort.ts";

export interface FallbackEarningPaymentContext {
  adId: string;
  cleanEmail: string;
  adOwnerEmail: string;
  brandName: string;
  categoryKey: string;
  isBidded: boolean;
  isPoll: boolean;
  rawCpi: number;
  netCredited: number;
}

async function rollbackEdgeAdImpressionSlot(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    adId: string;
    previousImpCount: number | null;
    previousCompletedAt: string | null;
    claimedImpCount: number;
    targetImpressions: number;
  },
): Promise<void> {
  try {
    let expectedCount = params.claimedImpCount;
    for (let attempt = 0; attempt < 3; attempt++) {
      const targetCount = expectedCount - 1;
      const nextImpVal =
        attempt === 0 && params.previousImpCount === null && targetCount === 0
          ? null
          : Math.max(0, targetCount);
      const shouldClearCompleted =
        params.previousCompletedAt === null &&
        (params.targetImpressions <= 0 || targetCount < params.targetImpressions);
      const payload: Record<string, unknown> = { impression_count: nextImpVal };
      if (attempt === 0) {
        payload.completed_at = params.previousCompletedAt;
      } else if (shouldClearCompleted) {
        payload.completed_at = null;
      }
      const { data: rb } = await supabase
        .from("addsactive")
        .update(payload)
        .eq("id", params.adId)
        .eq("impression_count", expectedCount)
        .select("id")
        .maybeSingle();
      if (rb) return;
      const { data: latest } = await supabase
        .from("addsactive")
        .select("impression_count")
        .eq("id", params.adId)
        .maybeSingle();
      const latestCount = Number(latest?.impression_count);
      if (!Number.isFinite(latestCount) || latestCount <= 0) return;
      expectedCount = latestCount;
    }
  } catch (err) {
    console.error("Failed to roll back addsactive impression slot:", err);
  }
}

async function rollbackEdgeAdImpressionRecord(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    adId: string;
    cleanEmail: string;
    existingImp: Record<string, unknown> | null | undefined;
    nowIso: string;
  },
): Promise<void> {
  try {
    if (params.existingImp?.id) {
      await supabase
        .from("ad_impressions")
        .update({
          view_count: Number(params.existingImp.view_count || 0),
          today_view_count: Number(params.existingImp.today_view_count || 0),
          last_viewed_at: params.existingImp.last_viewed_at ?? null,
        })
        .eq("id", params.existingImp.id)
        .eq("last_viewed_at", params.nowIso);
    } else {
      await supabase
        .from("ad_impressions")
        .delete()
        .eq("ad_id", params.adId)
        .eq("user_email", params.cleanEmail)
        .eq("view_count", 1)
        .eq("last_viewed_at", params.nowIso);
    }
  } catch (err) {
    console.error("Failed to roll back ad_impressions record:", err);
  }
}

export async function executeDirectDbEarnFallback(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>;
  currentImpCount: number;
  targetImpressions: number;
  rawCpi: number;
  earnedRate: number;
  onRecordPayment: (ctx: FallbackEarningPaymentContext) => Promise<void>;
}): Promise<Response> {
  const {
    supabase,
    adId,
    cleanEmail,
    adRow,
    currentImpCount,
    targetImpressions,
    rawCpi,
    earnedRate,
    onRecordPayment,
  } = params;

  const { data: user, error: userErr } = await supabase
    .from("users")
    .select(
      "id, email, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, ad_account_status, attention_worth_score, atw_tier, is_affiliate, is_career, mutuals",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (userErr || !user) return errorResponse("User profile not found.", 404);

  if (
    user.ad_account_status === "deactivated" ||
    user.ad_account_status === "banned" ||
    user.ad_account_status === "perm_banned" ||
    (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now())
  ) {
    return jsonResponse(
      { success: false, code: "USER_SUSPENDED", error: "Account is currently restricted." },
      403,
    );
  }

  const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const currentlyMonetized =
    !hasCancelled &&
    (isExempt ||
      ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim()) ||
      Number(user.monetization_clicks || 0) >= 500);

  if (!currentlyMonetized) {
    return jsonResponse(
      {
        success: false,
        code: "MONETIZATION_REQUIRED",
        error: "Account is not yet monetized.",
      },
      403,
    );
  }

  const adOwnerLower = String(adRow.user_email || "").toLowerCase().trim();
  const rawMutualTargets = Array.isArray(adRow.mutual_targets)
    ? adRow.mutual_targets
    : typeof adRow.mutual_targets === "string"
      ? adRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const rawViewerMutuals = Array.isArray(user.mutuals)
    ? user.mutuals
    : typeof user.mutuals === "string"
      ? user.mutuals
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  if (
    rawMutualTargets.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    ) ||
    (adOwnerLower &&
      rawViewerMutuals.some(
        (entry: unknown) => String(entry ?? "").toLowerCase().trim() === adOwnerLower,
      ))
  ) {
    return jsonResponse(
      {
        success: false,
        code: "MUTUAL_AD_NOT_EARNABLE",
        error: "Mutual ads do not pay earning rewards.",
      },
      400,
    );
  }

  const freqCap = Math.max(1, Number(adRow.user_frequency_cap ?? adRow.frequency_cap ?? 1));
  const { data: existingImp } = await supabase
    .from("ad_impressions")
    .select("id, view_count, today_view_count, last_viewed_at")
    .eq("ad_id", adId)
    .eq("user_email", cleanEmail)
    .maybeSingle();

  const existingViews = Number(existingImp?.view_count || 0);
  const edgePlan = computeCampaignBroadeningPlanEdge({ ...adRow, id: String(adRow.id ?? adId) });
  const effCap = Math.max(freqCap, edgePlan.effectiveUserCap);
  if (existingViews >= effCap) {
    return jsonResponse(
      {
        success: false,
        code: "FREQUENCY_CAP_REACHED",
        error: "Frequency cap reached for this campaign.",
        views: existingViews,
        cap: effCap,
      },
      400,
    );
  }

  // Cohort lock-in: fresh viewers cannot consume slots reserved for enrolled retarget viewers
  if (existingViews === 0 && effCap > 1) {
    const reservedMap = await loadReservedSlotsByAdIdsEdge([adId], supabase);
    const reservedSlots = Number(reservedMap[adId] || 0);
    const cohortCheck = evaluateFreshCohortEnrollmentEdge({
      impressionsTarget: targetImpressions,
      impressionCount: currentImpCount,
      effectiveUserCap: effCap,
      broadeningStage: edgePlan.broadeningStage,
      reservedSlots,
      isPlatformPost: edgePlan.isUnpaidPlatform,
    });
    if (!cohortCheck.allowed) {
      return jsonResponse(
        {
          success: false,
          code: "SLOTS_RESERVED",
          error: "This campaign's remaining slots are currently reserved for enrolled viewers.",
          reserved_slots: cohortCheck.reservedSlots,
          unreserved_slots: cohortCheck.unreservedSlots,
          cap: effCap,
        },
        409,
      );
    }
  }

  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastDate = existingImp?.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
  const todayViews = lastDate === todayUtc ? Number(existingImp?.today_view_count || 0) : 0;
  const dailyCap = Math.max(1, edgePlan.dailyUserCap);

  if (existingViews > 0 && todayViews >= dailyCap) {
    return jsonResponse(
      {
        success: false,
        code: "RETARGET_COOLDOWN",
        error: "Daily retarget earn limit reached for this campaign. Please try again tomorrow.",
        views: existingViews,
        cap: effCap,
        retryAfterSeconds: 3600,
      },
      429,
    );
  }

  if (existingViews > 0 && existingImp?.last_viewed_at) {
    const lastMs = new Date(String(existingImp.last_viewed_at)).getTime();
    const spacingMs = edgePlan.minSpacingMs;
    const elapsedMs = Date.now() - lastMs;
    if (Number.isFinite(lastMs) && elapsedMs + 120_000 < spacingMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((lastMs + spacingMs - Date.now()) / 1000));
      return jsonResponse(
        {
          success: false,
          code: "RETARGET_COOLDOWN",
          error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
          retryAfterSeconds,
        },
        429,
      );
    }
  }

  const nextImpCount = currentImpCount + 1;
  const previousImpCount = adRow.impression_count == null ? null : currentImpCount;
  const previousCompletedAt = adRow.completed_at ?? null;
  const isNowExhausted = targetImpressions > 0 && nextImpCount >= targetImpressions;
  const nowIso = new Date().toISOString();
  let adUpdQuery = supabase
    .from("addsactive")
    .update({
      impression_count: nextImpCount,
      completed_at: isNowExhausted ? nowIso : adRow.completed_at,
    })
    .eq("id", adId);
  adUpdQuery = adRow.impression_count == null
    ? adUpdQuery.is("impression_count", null)
    : adUpdQuery.eq("impression_count", currentImpCount);
  const { data: updatedAd, error: adUpdErr } = await adUpdQuery.select("id").maybeSingle();

  if (adUpdErr || !updatedAd) {
    return jsonResponse(
      { success: false, code: "CONCURRENT_CLAIM", error: "Impression slot claimed concurrently. Please refresh." },
      409,
    );
  }

  const todayIso = nowIso.slice(0, 10);
  const lastDay = existingImp?.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
  let impWriteErr: unknown = null;
  if (existingImp?.id) {
    const res = await supabase
      .from("ad_impressions")
      .update({
        view_count: existingViews + 1,
        today_view_count: lastDay === todayIso ? Number(existingImp.today_view_count || 0) + 1 : 1,
        last_viewed_at: nowIso,
      })
      .eq("id", existingImp.id)
      .eq("view_count", existingViews)
      .select("id")
      .maybeSingle();
    impWriteErr = res?.error ?? (!res?.data ? new Error("CONCURRENT_IMPRESSION_UPDATE") : null);
  } else {
    const res = await supabase.from("ad_impressions").insert([
      { ad_id: adId, user_email: cleanEmail, view_count: 1, today_view_count: 1, last_viewed_at: nowIso },
    ]);
    impWriteErr = res?.error ?? null;
  }

  if (impWriteErr) {
    await rollbackEdgeAdImpressionSlot(supabase, {
      adId,
      previousImpCount,
      previousCompletedAt,
      claimedImpCount: nextImpCount,
      targetImpressions,
    });
    return jsonResponse(
      { success: false, code: "CONCURRENT_CLAIM", error: "Impression slot claimed concurrently. Please refresh." },
      409,
    );
  }

  const nextClicks = Number(user.monetization_clicks || 0) + 1;
  const atwAfter = computeAtwTierDetails({
    email: cleanEmail,
    clicks: nextClicks,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  const currentBal = Number(user.balance || 0);
  let netCredited = 0;
  let isCapped = false;
  if (currentlyMonetized) {
    if (atwAfter.isUnlimited) {
      netCredited = earnedRate;
    } else {
      const room = Math.max(0, atwAfter.holdingCap - currentBal);
      netCredited = Math.round(Math.min(earnedRate, room) * 100) / 100;
      isCapped = netCredited < earnedRate;
    }
  }

  const nextBalance = Math.round((currentBal + netCredited) * 100) / 100;
  const nextMonetized = hasCancelled ? "false" : currentlyMonetized || nextClicks >= 500 ? "true" : "false";

  let userCasQuery = supabase
    .from("users")
    .update({
      balance: nextBalance,
      monetization_clicks: nextClicks,
      atw_tier: atwAfter.tier,
      monetized: nextMonetized,
      ...(nextMonetized === "true" && !currentlyMonetized ? { monetized_at: nowIso } : {}),
      last_active_at: nowIso,
    })
    .eq("id", user.id);
  userCasQuery = user.balance == null
    ? userCasQuery.is("balance", null)
    : userCasQuery.eq("balance", user.balance);
  userCasQuery = user.monetization_clicks == null
    ? userCasQuery.is("monetization_clicks", null)
    : userCasQuery.eq("monetization_clicks", user.monetization_clicks);
  const { data: casUpdatedUser, error: casErr } = await userCasQuery
    .select("id")
    .maybeSingle();

  if (casErr || !casUpdatedUser) {
    await Promise.all([
      rollbackEdgeAdImpressionRecord(supabase, { adId, cleanEmail, existingImp, nowIso }),
      rollbackEdgeAdImpressionSlot(supabase, {
        adId,
        previousImpCount,
        previousCompletedAt,
        claimedImpCount: nextImpCount,
        targetImpressions,
      }),
    ]);
    if (casErr) {
      return jsonResponse(
        {
          success: false,
          code: "DB_ERROR",
          error: "Unable to update wallet balance right now. Please retry.",
        },
        503,
      );
    }
    return jsonResponse(
      {
        success: false,
        code: "BALANCE_CONFLICT",
        error: "Wallet balance changed concurrently. Please retry.",
      },
      409,
    );
  }

  const fbMilestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks: Number(user.monetization_clicks || 0),
    prevMonetized: currentlyMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks,
    nextMonetized: nextMonetized === "true",
    nextAtwTier: atwAfter.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  if (currentlyMonetized && netCredited > 0) {
    await Promise.resolve(
      supabase.rpc("credit_affiliate_platform_share_atomic", {
        p_raw_cpi: rawCpi,
        p_ad_id: adId,
        p_earner_email: cleanEmail,
      }),
    ).catch(() => {});
  }

  if (isNowExhausted) {
    await archiveExhaustedAd(supabase, adRow, nextImpCount);
  }

  if (netCredited > 0) {
    try {
      const adOwnerEmail = String(adRow.user_email || "").toLowerCase().trim();
      let brandName =
        (typeof adRow.custom_brand_name === "string" && !/^enc:v[12]:/.test(adRow.custom_brand_name)
          ? adRow.custom_brand_name.trim()
          : "") ||
        (typeof adRow.custom_sponsor_name === "string" && !/^enc:v[12]:/.test(adRow.custom_sponsor_name)
          ? adRow.custom_sponsor_name.trim()
          : "");
      if (!brandName && adOwnerEmail) {
        const { data: advRow } = await supabase
          .from("users")
          .select('business_name, "firstName", username')
          .eq("email", adOwnerEmail)
          .maybeSingle();
        if (advRow) {
          brandName =
            (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name))
              ? String(advRow.business_name).trim()
              : "") ||
            (advRow.firstName && !/^enc:v[12]:/.test(String(advRow.firstName))
              ? String(advRow.firstName).trim()
              : "") ||
            (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
        }
      }
      if (!brandName) {
        brandName =
          (typeof adRow.product_name === "string" ? adRow.product_name.trim() : "") ||
          (adRow.is_admin_post ? "Paayh" : "Advertiser");
      }

      let isBidded = Boolean(adRow.is_bidded);
      if (!isBidded) {
        const { data: bidRow } = await supabase
          .from("bidded_ads")
          .select("id")
          .eq("ad_id", adId)
          .eq("is_active", true)
          .maybeSingle();
        if (bidRow?.id) isBidded = true;
      }

      let isPoll = Array.isArray(adRow.poll_options) && adRow.poll_options.filter(Boolean).length >= 2;
      if (!isPoll) {
        const { data: voteRow } = await supabase
          .from("ad_poll_votes")
          .select("option_index")
          .eq("ad_id", adId)
          .eq("user_email", cleanEmail)
          .maybeSingle();
        if (voteRow && typeof voteRow.option_index === "number") isPoll = true;
      }

      const categoryKey = String(adRow.ad_type || "business").toLowerCase().trim() || "business";
      await onRecordPayment({
        adId,
        cleanEmail,
        adOwnerEmail,
        brandName,
        categoryKey,
        isBidded,
        isPoll,
        rawCpi,
        netCredited,
      });
    } catch {}
  }

  return jsonResponse({
    success: true,
    code: "EARN_SUCCESS",
    amount: netCredited,
    net_credited: netCredited,
    raw_earn_rate: earnedRate,
    capped: isCapped,
    balance: nextBalance,
    clicks: nextClicks,
    atw_tier: atwAfter.tier,
    atw_level: atwAfter.tierLevel,
    holding_cap: atwAfter.isUnlimited ? null : atwAfter.holdingCap,
    attention_worth_score: atwAfter.score,
    monetized: nextMonetized === "true",
    milestoneNotified: fbMilestoneRes.monetizationNotified || fbMilestoneRes.atwNotified,
  });
}
