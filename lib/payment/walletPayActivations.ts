import { NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import { syncBiddedAdActivation } from "@/lib/ads/biddedAdsSync";
import { assessAdDeliveryCapacity } from "@/lib/ads/capacityEstimator";
import { invalidateAdBudgetCache } from "@/lib/impressions/budgetReservation";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getUserCurrency,
} from "@/lib/utils/currency";
import { validateAdCtasForCategory } from "@/lib/ads/ctaRestrictions";
import { normalizeMutualTargets } from "@/lib/ads/mutualTargets";
import {
  executeWalletHighlightSubmission,
  executeWalletPublishHighlight,
  isApprovalValidWithin72Hours,
  type WalletActivationParams,
} from "./walletPayHighlightActivations";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  ACTIVE_AD_PRESERVED_SELECT_COLS,
  isMissingColumnSelectError,
  mergeActiveAdEditCounters,
} from "@/lib/ads/activeEditMerge";
import { invalidateActiveRetargetAdvertisersCache } from "@/lib/ads/savedAudienceServer";

export { isApprovalValidWithin72Hours, type WalletActivationParams };

export function evaluateHighlightWalletCost(params: {
  campaignDays: number;
  highlightType?: "status" | "feed" | string | null;
  dailyRetargetCap?: number | null;
  isBidded: boolean;
  bidPrice: unknown;
  currency?: unknown;
  amountNum: number;
  userCountry?: string | null;
  isAdmin: boolean;
}): { ok: true; expectedCost: number; dailyRateNgn: number } | { ok: false; error: string } {
  const hlType =
    String(params.highlightType || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const baseFloorNgn = getCanonicalHighlightFloorRateNgn(params.userCountry, hlType);
  const isUsdUser = getUserCurrency(params.userCountry) === "USD";
  const explicitCurrency = String(params.currency ?? "").trim().toUpperCase();
  const isExplicitUsdInput = explicitCurrency === "USD";
  let floorRateNgn = baseFloorNgn;
  if (hlType === "feed") {
    const cap = Math.max(1, Math.min(3, Math.floor(Number(params.dailyRetargetCap || 1))));
    for (let i = 1; i < cap; i++) {
      floorRateNgn = Number((floorRateNgn * 2.75).toFixed(2));
    }
  }
  const rawBid = params.bidPrice ? parseFloat(String(params.bidPrice)) : 0;
  const bidNgn =
    rawBid > 0
      ? isExplicitUsdInput
        ? convertUsdToNgn(rawBid)
        : rawBid
      : floorRateNgn;
  const dailyRateNgn = params.isBidded ? Math.max(floorRateNgn, bidNgn) : floorRateNgn;
  const expectedCost = Math.round(dailyRateNgn * params.campaignDays);
  const matchesDirect = Math.abs(params.amountNum - expectedCost) <= 1;
  // Tightened from 750 NGN ($0.50) to 16 NGN (~$0.0107 rounding) matching pricingEnforcement.ts
  const matchesFromUsd =
    isUsdUser && Math.abs(convertUsdToNgn(params.amountNum) - expectedCost) <= 16;
  if (!params.isAdmin && (expectedCost <= 0 || (!matchesDirect && !matchesFromUsd))) {
    return { ok: false, error: "Cost validation mismatch for highlight campaign." };
  }
  return { ok: true, expectedCost, dailyRateNgn };
}

export async function checkWalletAdCapacity(
  source: Record<string, any>,
  requestedImpressions: number,
  campaignDays: number,
  advertiserEmail: string
): Promise<NextResponse | null> {
  const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
    requestedImpressions,
    userFrequencyCap: source.userFrequencyCap ?? source.user_frequency_cap ?? 1,
    campaignDays,
    targetingAll: Boolean(source.targetingAll ?? source.targeting_all),
    country: source.country ?? null,
    state: source.state ?? null,
    province: source.province ?? null,
    gender: source.gender ?? null,
    ageRange: source.ageRange ?? source.age_range ?? null,
    employmentStatus: source.employmentStatus ?? source.employment_status ?? null,
    industry: source.industry ?? null,
    interest: source.interest ?? null,
    lifestyle: source.lifestyle ?? null,
    behavior: source.behavior ?? null,
    personality: source.personality ?? null,
    advertiserEmail,
  });
  if (capacity.telemetryAvailable && !capacity.allowed) {
    return NextResponse.json(
      {
        error: capacity.message,
        capacityCapped: true,
        maxOrderableImpressions: capacity.maxOrderableImpressions,
      },
      { status: 400 }
    );
  }
  return null;
}

/**
 * Executes post-deduction campaign activation for `/api/payments/wallet-pay`
 * (publish_ad, publish_highlight, highlight, ad) with atomic rollback on failure.
 */
export async function executeWalletActivation(
  params: WalletActivationParams
): Promise<NextResponse | null> {
  const {
    type,
    email,
    emailLower,
    isAdmin,
    amountNum,
    body,
    metadata,
    prevalidatedAd,
    rollbackWallet,
    markDeductionCompleted,
  } = params;

  if (type === "publish_ad" || type === "continue_campaign") {
    const adId = metadata?.adId || metadata?.ad_id || body.adId;
    const adToPublish = prevalidatedAd;
    if (!adId || !adToPublish) {
      await rollbackWallet(`${type}_missing`);
      return NextResponse.json(
        {
          error:
            type === "continue_campaign"
              ? "Completed campaign not found"
              : "Campaign not found in review queue",
        },
        { status: 404 }
      );
    }

    if (type === "publish_ad") {
      const recheckApproval = isApprovalValidWithin72Hours(adToPublish.admin_statement);
      if (!recheckApproval.valid) {
        await rollbackWallet("publish_ad_approval_invalid");
        return NextResponse.json({ error: recheckApproval.reason }, { status: 400 });
      }
    }

    const {
      status: _status,
      payment_status: _payStatus,
      completed_at: _oldComp,
      editing_id: _editingId,
      ...cleanAd
    } = adToPublish;

    const isFreeAdminAd = Boolean(adToPublish.is_admin_post) || (isAdmin && amountNum <= 0);
    const isContinue = type === "continue_campaign";
    let resolvedMutualTargets = normalizeMutualTargets(
      cleanAd.mutual_targets,
      cleanAd.user_email || emailLower
    );
    if (
      cleanAd.display_mutual_button !== false &&
      (resolvedMutualTargets.length === 0 || isContinue)
    ) {
      try {
        const ownerEmail = String(cleanAd.user_email || emailLower).toLowerCase().trim();
        const { data: ownerProf } = await supabaseAdmin
          .from("users")
          .select("mutuals")
          .eq("email", ownerEmail)
          .maybeSingle();
        const freshMutuals = normalizeMutualTargets(ownerProf?.mutuals, ownerEmail);
        if (freshMutuals.length > 0) {
          resolvedMutualTargets = freshMutuals;
        }
      } catch {}
    }
    let preservedBookmarkCount = Math.max(0, Number(cleanAd.bookmark_count || 0));
    let preservedPinCount = Math.max(0, Number(cleanAd.pin_count || 0));
    if (isContinue) {
      try {
        const { count: liveBmCount } = await supabaseAdmin
          .from("ad_bookmarks")
          .select("id", { count: "exact", head: true })
          .eq("ad_id", adId);
        if (typeof liveBmCount === "number") {
          preservedBookmarkCount = Math.max(preservedBookmarkCount, liveBmCount);
        }
      } catch {}
      try {
        if (typeof (supabaseAdmin as any)?.rpc === "function") {
          const { data: drainedPin, error: pinDrainErr } = await (supabaseAdmin as any).rpc(
            "drain_ad_pin_shards_for_ad",
            { p_ad_id: adId }
          );
          if (
            !pinDrainErr &&
            drainedPin &&
            typeof drainedPin === "object" &&
            (drainedPin as any).success !== false &&
            (drainedPin as any).found !== false &&
            typeof (drainedPin as any).pinCount === "number" &&
            Number.isFinite((drainedPin as any).pinCount)
          ) {
            preservedPinCount = Math.max(0, Number((drainedPin as any).pinCount));
          }
        }
      } catch {}
    }
    const prevExtUsedContinue = isContinue
      ? Math.max(0, Math.min(30, Math.floor(Number(cleanAd.extension_days_used || 0))))
      : 0;
    const baseContinueDays = isContinue
      ? prevExtUsedContinue > 0
        ? Math.max(1, Math.min(90, Math.floor(Number(cleanAd.campaign_days || 1)) - prevExtUsedContinue))
        : Math.max(1, Number(cleanAd.campaign_days || 1))
      : undefined;
    const freshContinueApprovedAt = new Date().toISOString();
    const activeAd: Record<string, any> = {
      ...cleanAd,
      mutual_targets: cleanAd.display_mutual_button !== false ? resolvedMutualTargets : [],
      approved_at: isContinue ? freshContinueApprovedAt : adToPublish.approved_at || freshContinueApprovedAt,
      admin_statement: null,
      is_paused: false,
      completed_at: null,
      created_at: freshContinueApprovedAt,
      ...(isContinue
        ? {
            campaign_days: baseContinueDays,
            scheduled_start_at: null,
            scheduled_end_at: null,
            extension_days_used: 0,
            allow_new_signups: false,
            allow_smart_broadening: true,
            broadening_control_updated_at: null,
            rollover_balance: 0,
            daily_impression_count: 0,
            last_reset_date: null,
            bookmark_count: preservedBookmarkCount,
            ...("pin_count" in cleanAd ? { pin_count: preservedPinCount } : {}),
            is_rollover: false,
            broadening_stage: 0,
            rollover_started_at: null,
            rollover_notified_at: null,
            impression_count: 0,
            mutual_impression_count: 0,
            clicks_phone: 0,
            clicks_whatsapp: 0,
            clicks_website: 0,
            clicks_email: 0,
            clicks_product_cta: 0,
            clicks_ios: 0,
            clicks_android: 0,
            clicks_watch_now: 0,
            clicks_read_more: 0,
            clicks_poll: 0,
          }
        : {}),
      ...(isFreeAdminAd
        ? {
            is_admin_post: true,
            total_cost: 0,
            cost_per_impression: 0,
            bid_price: 0,
            is_bidded: false,
          }
        : {}),
    };

    const ownerUserId = await resolveUserIdByEmail(emailLower);
    const targetActiveAdId =
      !isContinue && adToPublish.editing_id ? String(adToPublish.editing_id).trim() : String(adId);
    let existingActiveAd: Record<string, any> | null = null;
    if (!isContinue && targetActiveAdId) {
      let { data: activeLookup, error: activeLookupErr } = await supabaseAdmin
        .from("addsactive")
        .select(ACTIVE_AD_PRESERVED_SELECT_COLS)
        .eq("id", targetActiveAdId)
        .maybeSingle();
      if (activeLookupErr && isMissingColumnSelectError(activeLookupErr)) {
        const fbLookup = await supabaseAdmin
          .from("addsactive")
          .select("*")
          .eq("id", targetActiveAdId)
          .maybeSingle();
        activeLookup = fbLookup.data;
        activeLookupErr = fbLookup.error;
      }
      if (activeLookupErr) {
        console.error("❌ Error checking existing active ad before publish:", activeLookupErr);
        await rollbackWallet("publish_ad_active_lookup_failed");
        return NextResponse.json(
          { error: "Failed to verify existing live campaign. Balance has been restored." },
          { status: 500 }
        );
      }
      if (activeLookup && (activeLookup as any).id) {
        const existingOwner = String((activeLookup as any).user_email || "").toLowerCase().trim();
        if (existingOwner && existingOwner !== emailLower && !isAdmin) {
          await rollbackWallet("publish_ad_owner_mismatch");
          return NextResponse.json(
            { error: "Cannot edit another user's active campaign." },
            { status: 403 }
          );
        }
        existingActiveAd = activeLookup as Record<string, any>;
      }
    }

    const activeRowForWrite: Record<string, any> = existingActiveAd
      ? mergeActiveAdEditCounters(activeAd, existingActiveAd, {
          targetId: targetActiveAdId,
          isFreeAdmin: isFreeAdminAd,
          ownerUserId,
        })
      : {
          ...activeAd,
          ...(ownerUserId ? { user_id: ownerUserId } : {}),
        };

    const { data: insertedRows, error: insertErr } = existingActiveAd
      ? await supabaseAdmin
          .from("addsactive")
          .update(activeRowForWrite)
          .eq("id", targetActiveAdId)
          .select("*")
      : await supabaseAdmin
          .from("addsactive")
          .upsert([activeRowForWrite])
          .select("*");

    if (insertErr) {
      console.error("❌ Error activating ad in addsactive:", insertErr);
      await rollbackWallet(`${type}_insert_failed`);
      return NextResponse.json(
        { error: "Failed to publish ad. Balance has been restored." },
        { status: 500 }
      );
    }

    const [addsDelSettled, completedDelSettled] = await Promise.allSettled([
      Promise.resolve().then(() =>
        supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower)
      ),
      isContinue
        ? Promise.resolve().then(() =>
            supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower)
          )
        : Promise.resolve({ error: null }),
    ]);
    const addsDelErr =
      addsDelSettled.status === "rejected"
        ? addsDelSettled.reason
        : addsDelSettled.value?.error;
    if (addsDelErr) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "wallet_publish_ad_draft_delete_failed",
          adId,
          table: "adds",
          error: addsDelErr?.message || String(addsDelErr),
          timestamp: new Date().toISOString(),
        })
      );
    }
    const completedDelErr =
      completedDelSettled.status === "rejected"
        ? completedDelSettled.reason
        : completedDelSettled.value?.error;
    if (completedDelErr) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "wallet_continue_campaign_archive_delete_failed",
          adId,
          table: "completed_ads",
          error: completedDelErr?.message || String(completedDelErr),
          timestamp: new Date().toISOString(),
        })
      );
    }
    if (isContinue && isRedisReady()) {
      try {
        const { data: bmRecipients } = await supabaseAdmin
          .from("ad_bookmarks")
          .select("user_email")
          .eq("ad_id", adId)
          .limit(250);
        if (Array.isArray(bmRecipients) && bmRecipients.length > 0) {
          const bmKeys = bmRecipients
            .map((r: any) => String(r?.user_email || "").toLowerCase().trim())
            .filter(Boolean)
            .flatMap((em: string) => [`bookmark:summary:${em}`, `bookmark:ids:${em}`]);
          if (bmKeys.length > 0) {
            await deleteRedisKeysClusterSafe(redisConnection, bmKeys, 200);
          }
        }
      } catch {}
    }
    markDeductionCompleted();

    const publishedAd = insertedRows?.[0] || activeAd;
    const effectiveAdId = String(publishedAd?.id || targetActiveAdId || adId);
    if (existingActiveAd || publishedAd?.retarget_spec || (activeAd as any)?.retarget_spec) {
      invalidateActiveRetargetAdvertisersCache();
    }
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: effectiveAdId,
        userEmail: emailLower,
        adType: publishedAd.ad_type,
        industry: publishedAd.industry,
        costPerImpression: publishedAd.cost_per_impression,
        bidPrice: publishedAd.bid_price,
        isBidded: publishedAd.is_bidded,
        isAdminPost: publishedAd.is_admin_post,
      },
      { redis: redisConnection }
    );

    const { dispatchFeedDropWebhook, dispatchNotificationWebhook } = await import(
      "@/lib/webhookDispatcher"
    );
    dispatchFeedDropWebhook(publishedAd).catch(() => {});

    const notifRow = {
      user_email: emailLower,
      ...(ownerUserId ? { user_id: ownerUserId } : {}),
      title: "Ad Live",
      message: "Payment confirmed! Your ad is now live in the feed.",
    };
    await supabaseAdmin.from("notifications").insert([notifRow]);
    dispatchNotificationWebhook(notifRow).catch(() => {});

    const cacheMod = await import("@/lib/utils/cache");
    await Promise.all([
      typeof cacheMod.invalidateCachedUserCampaigns === "function"
        ? cacheMod.invalidateCachedUserCampaigns(emailLower)
        : Promise.resolve(),
      typeof cacheMod.invalidateCachedProfile === "function"
        ? cacheMod.invalidateCachedProfile(emailLower)
        : Promise.resolve(),
      redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}),
      deleteRedisKeysClusterSafe(redisConnection, [
        `statement:payments:${emailLower}`,
        `statement:all:${emailLower}`,
      ]),
      isRedisReady() ? invalidateAdBudgetCache(effectiveAdId) : Promise.resolve(),
      isRedisReady()
        ? deleteRedisKeysClusterSafe(redisConnection, [
            `ad:detail:${effectiveAdId}`,
            `ad:public:status:${effectiveAdId}`,
            ...(effectiveAdId !== String(adId)
              ? [`ad:detail:${adId}`, `ad:public:status:${adId}`]
              : []),
            "campaigns:shared_pool:v1",
          ])
        : Promise.resolve(),
      isRedisReady() && typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("admin:campaigns:version").catch(() => {})
        : Promise.resolve(),
      isRedisReady() ? scanDeletePattern("feed:ads:*").catch(() => {}) : Promise.resolve(),
      isRedisReady() ? scanDeletePattern("feed:ad_ids:*").catch(() => {}) : Promise.resolve(),
    ]);
    if (typeof (cacheMod as any).evictAdFromL1FeedCaches === "function") {
      (cacheMod as any).evictAdFromL1FeedCaches(effectiveAdId);
      if (effectiveAdId !== String(adId)) {
        (cacheMod as any).evictAdFromL1FeedCaches(String(adId));
      }
      // Full L1 shared pool + user feed clear so newly published ads appear immediately
      (cacheMod as any).evictAdFromL1FeedCaches();
    }

    return NextResponse.json({
      success: true,
      message: "Campaign published and live in feed!",
      ad: publishedAd,
    });
  }

  if (type === "publish_highlight") {
    return executeWalletPublishHighlight(params);
  }

  if (type === "highlight") {
    return executeWalletHighlightSubmission(params);
  }

  if (type === "ad") {
    const { adData } = metadata;
    const ctaValidation = validateAdCtasForCategory({
      adType: adData?.adType,
      adActionButtons: adData?.adActionButtons,
      actionPhone: adData?.actionPhone,
      actionWhatsapp: adData?.actionWhatsapp,
      actionWebsite: adData?.actionWebsite,
      actionEmail: adData?.actionEmail,
      actionIos: adData?.actionIos,
      actionAndroid: adData?.actionAndroid,
      actionWatchNow: adData?.actionWatchNow,
      productCtaLink: adData?.productCtaLink,
      productCtaType: adData?.productCtaType,
      actionDetails: adData?.actionDetails,
    });
    if (!ctaValidation.ok) {
      await rollbackWallet("ad_cta_restriction_failed");
      return NextResponse.json({ error: ctaValidation.error }, { status: ctaValidation.status });
    }
    if (adData.id) {
      try {
        const [addsOwnerRes, activeOwnerRes] = await Promise.all([
          supabaseAdmin.from("adds").select("user_email").eq("id", adData.id).maybeSingle(),
          supabaseAdmin.from("addsactive").select("user_email").eq("id", adData.id).maybeSingle(),
        ]);
        const addsOwner = String(addsOwnerRes?.data?.user_email || "").toLowerCase().trim();
        const activeOwner = String(activeOwnerRes?.data?.user_email || "").toLowerCase().trim();
        if (
          (addsOwner && addsOwner !== emailLower) ||
          (activeOwner && activeOwner !== emailLower)
        ) {
          await rollbackWallet("ad_owner_mismatch");
          return NextResponse.json(
            { error: "Unauthorized: campaign ID belongs to another account." },
            { status: 403 }
          );
        }
      } catch {}

      const editLimitKey = `ratelimit:edit_ad:${adData.id}`;
      await redisConnection.set(editLimitKey, "1", "EX", 86400).catch(() => {});
    }

    const isBidded = !!adData.isBidded;
    const bidPrice = adData.bidPrice ? parseFloat(adData.bidPrice) : null;
    const effectiveRate = isBidded && bidPrice ? bidPrice : adData.costPerImpression;

    const { error: rpcError } = await supabaseAdmin.rpc("submit_ad_campaign", {
      p_id: adData.id,
      p_ad_type: adData.adType,
      p_industry: adData.industry,
      p_interest: adData.interest,
      p_lifestyle: adData.lifestyle,
      p_behavior: adData.behavior,
      p_personality: adData.personality,
      p_age_range: adData.ageRange,
      p_targeting_all: adData.targetingAll ?? false,
      p_impressions: adData.impressions,
      p_campaign_days: adData.campaignDays,
      p_user_frequency_cap: adData.userFrequencyCap,
      p_country: adData.country || null,
      p_state: adData.state || null,
      p_province: adData.province || null,
      p_gender: adData.gender || null,
      p_employment_status: adData.employmentStatus || null,
      p_ad_media_type: adData.adMediaType,
      p_ad_content: adData.adContent,
      p_ad_action_buttons: adData.adActionButtons,
      p_action_phone: adData.actionPhone || null,
      p_action_whatsapp: adData.actionWhatsapp || null,
      p_action_website: adData.actionWebsite || null,
      p_action_email: adData.actionEmail || null,
      p_cost_per_impression: effectiveRate,
      p_total_cost: amountNum,
      p_user_email: email,
      p_ad_media: adData.adMedia || adData.ad_media || null,
      p_display_mutual_button: adData.displayMutualButton ?? true,
      p_product_price: adData.productPrice || null,
      p_product_name: adData.productName || null,
      p_product_cta_type: adData.productCtaType || null,
      p_product_cta_link: adData.productCtaLink || null,
      p_action_ios: adData.actionIos || null,
      p_action_android: adData.actionAndroid || null,
      p_action_watch_now: adData.actionWatchNow || null,
    });

    if (rpcError) {
      console.error("❌ Wallet pay: RPC submit_ad_campaign failed:", rpcError);
      await rollbackWallet("ad_rpc_failed");
      return NextResponse.json(
        { error: "Failed to submit ad campaign. Wallet balance has been restored." },
        { status: 500 }
      );
    }
    markDeductionCompleted();

    await supabaseAdmin
      .from("addsactive")
      .delete()
      .eq("id", adData.id)
      .eq("user_email", emailLower);

    if (isAdmin) {
      try {
        await supabaseAdmin
          .from("adds")
          .update({
            is_admin_post: true,
            cost_per_impression: 0,
          })
          .eq("id", adData.id)
          .eq("user_email", emailLower);
      } catch {}
    }

    const pollOptsRaw = Array.isArray(adData.pollOptions ?? adData.poll_options)
      ? (adData.pollOptions ?? adData.poll_options)
          .map((o: unknown) => String(o ?? "").trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];
    const hasPoll = pollOptsRaw.length >= 2;
    const extendedAdFields: Record<string, unknown> = {
      allow_bookmark: (adData.allowBookmark ?? adData.allow_bookmark) !== false,
      ...(adData.isAiContent || adData.is_ai_content ? { is_ai_content: true } : {}),
      ...(adData.postStyle || adData.post_style
        ? { post_style: adData.postStyle ?? adData.post_style }
        : {}),
      ...(adData.customBrandName ?? adData.custom_brand_name
        ? { custom_brand_name: adData.customBrandName ?? adData.custom_brand_name }
        : {}),
      ...(adData.customLogoUrl ?? adData.custom_logo_url
        ? { custom_logo_url: adData.customLogoUrl ?? adData.custom_logo_url }
        : {}),
      ...(adData.customSponsorName ?? adData.custom_sponsor_name
        ? { custom_sponsor_name: adData.customSponsorName ?? adData.custom_sponsor_name }
        : {}),
      ...(adData.customSponsorHandle ?? adData.custom_sponsor_handle
        ? { custom_sponsor_handle: adData.customSponsorHandle ?? adData.custom_sponsor_handle }
        : {}),
      ...(adData.customSponsorLogo ?? adData.custom_sponsor_logo
        ? { custom_sponsor_logo: adData.customSponsorLogo ?? adData.custom_sponsor_logo }
        : {}),
      ...(hasPoll
        ? {
            poll_question: String(adData.pollQuestion ?? adData.poll_question ?? "").trim() || null,
            poll_options: pollOptsRaw,
            poll_vote_counts: pollOptsRaw.map(() => 0),
            poll_total_votes: 0,
          }
        : {}),
    };
    try {
      const { error: extErr } = await supabaseAdmin
        .from("adds")
        .update(extendedAdFields)
        .eq("id", adData.id)
        .eq("user_email", emailLower);
      if (extErr) {
        const { allow_bookmark: _omitBm, ...withoutBookmark } = extendedAdFields;
        const { error: retryErr } = await supabaseAdmin
          .from("adds")
          .update(withoutBookmark)
          .eq("id", adData.id)
          .eq("user_email", emailLower);
        if (retryErr && hasPoll) {
          await supabaseAdmin
            .from("adds")
            .update({
              poll_question: String(adData.pollQuestion ?? adData.poll_question ?? "").trim() || null,
              poll_options: pollOptsRaw,
              poll_vote_counts: pollOptsRaw.map(() => 0),
              poll_total_votes: 0,
            })
            .eq("id", adData.id)
            .eq("user_email", emailLower);
        }
      }
    } catch {}

    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: String(adData.id),
        userEmail: emailLower,
        adType: adData.adType,
        industry: adData.industry,
        costPerImpression: effectiveRate,
        bidPrice,
        isBidded,
        isAdminPost: isAdmin,
      },
      { redis: redisConnection }
    );

    const submitUserId = await resolveUserIdByEmail(emailLower);
    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      ...(submitUserId ? { user_id: submitUserId } : {}),
      title: isBidded ? "Priority Ad Campaign Created" : "Ad Campaign Created",
      message: isBidded
        ? `Your priority bidded campaign with ${adData.impressions} attentions was paid using your wallet balance and submitted for priority delivery!`
        : `Your ad campaign with ${adData.impressions} attentions was paid using your wallet balance and submitted for review.`,
    });
  }

  return null;
}
