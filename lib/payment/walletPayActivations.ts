import { NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { syncBiddedAdActivation } from "@/lib/ads/biddedAdsSync";
import { assessAdDeliveryCapacity } from "@/lib/ads/capacityEstimator";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getUserCurrency,
} from "@/lib/utils/currency";
import { validateAdCtasForCategory } from "@/lib/ads/ctaRestrictions";

export function evaluateHighlightWalletCost(params: {
  campaignDays: number;
  highlightType?: "status" | "feed" | string | null;
  dailyRetargetCap?: number | null;
  isBidded: boolean;
  bidPrice: unknown;
  amountNum: number;
  userCountry?: string | null;
  isAdmin: boolean;
}): { ok: true; expectedCost: number; dailyRateNgn: number } | { ok: false; error: string } {
  const hlType = String(params.highlightType || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const baseFloorNgn = getCanonicalHighlightFloorRateNgn(params.userCountry, hlType);
  const isUsdUser = getUserCurrency(params.userCountry) === "USD";
  let floorRateNgn = baseFloorNgn;
  if (hlType === "feed") {
    const cap = Math.max(1, Math.min(3, Math.floor(Number(params.dailyRetargetCap || 1))));
    for (let i = 1; i < cap; i++) {
      floorRateNgn = Number((floorRateNgn * 2.75).toFixed(2));
    }
  }
  const usdThreshold = hlType === "feed" ? 2000 : 500;
  const rawBid = params.bidPrice ? parseFloat(String(params.bidPrice)) : 0;
  const bidNgn = rawBid > 0 ? (isUsdUser && rawBid < usdThreshold ? convertUsdToNgn(rawBid) : rawBid) : floorRateNgn;
  const dailyRateNgn = params.isBidded ? Math.max(floorRateNgn, bidNgn) : floorRateNgn;
  const expectedCost = Math.round(dailyRateNgn * params.campaignDays);
  const matchesDirect = Math.abs(params.amountNum - expectedCost) <= 1;
  const matchesFromUsd = isUsdUser && Math.abs(convertUsdToNgn(params.amountNum) - expectedCost) <= 750;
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
      { error: capacity.message, capacityCapped: true, maxOrderableImpressions: capacity.maxOrderableImpressions },
      { status: 400 }
    );
  }
  return null;
}

export function isApprovalValidWithin72Hours(adminStatement: string | null | undefined): {
  valid: boolean;
  reason?: string;
} {
  if (!adminStatement || !adminStatement.startsWith("APPROVED:")) {
    return { valid: false, reason: "Campaign has not been approved for publishing." };
  }
  const approvedTimestamp = adminStatement.replace("APPROVED:", "").trim();
  const approvedDate = new Date(approvedTimestamp);
  if (!approvedTimestamp || isNaN(approvedDate.getTime())) {
    return { valid: false, reason: "Approval timestamp is invalid." };
  }
  if (approvedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
    return { valid: false, reason: "Approval expired (exceeded 3 days)." };
  }
  return { valid: true };
}

export interface WalletActivationParams {
  type: "ad" | "highlight" | "publish_ad" | "publish_highlight" | "continue_campaign";
  email: string;
  emailLower: string;
  isAdmin: boolean;
  amountNum: number;
  reference: string;
  body: Record<string, any>;
  metadata: Record<string, any>;
  prevalidatedAd: Record<string, any> | null;
  prevalidatedHl: Record<string, any> | null;
  rollbackWallet: (reason: string) => Promise<void>;
  markDeductionCompleted: () => void;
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
    prevalidatedHl,
    rollbackWallet,
    markDeductionCompleted,
  } = params;

  if (type === "publish_ad" || type === "continue_campaign") {
    const adId = metadata?.adId || metadata?.ad_id || body.adId;
    const adToPublish = prevalidatedAd;
    if (!adId || !adToPublish) {
      await rollbackWallet(`${type}_missing`);
      return NextResponse.json(
        { error: type === "continue_campaign" ? "Completed campaign not found" : "Campaign not found in review queue" },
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

    const isFreeAdminAd = isAdmin || Boolean(adToPublish.is_admin_post) || amountNum <= 0;
    const isContinue = type === "continue_campaign";
    const activeAd = {
      ...cleanAd,
      approved_at: adToPublish.approved_at || new Date().toISOString(),
      admin_statement: null,
      is_paused: false,
      completed_at: null,
      created_at: new Date().toISOString(),
      ...(isContinue
        ? {
            is_rollover: false,
            broadening_stage: 0,
            rollover_started_at: null,
            rollover_notified_at: null,
            impression_count: 0,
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

    const { data: insertedRows, error: insertErr } = await supabaseAdmin
      .from("addsactive")
      .upsert([activeAd])
      .select("*");

    if (insertErr) {
      console.error("❌ Error activating ad in addsactive:", insertErr);
      await rollbackWallet(`${type}_insert_failed`);
      return NextResponse.json({ error: "Failed to publish ad. Balance has been restored." }, { status: 500 });
    }

    await Promise.all([
      supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower),
      isContinue
        ? supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower)
        : Promise.resolve(),
    ]);
    markDeductionCompleted();

    const publishedAd = insertedRows?.[0] || activeAd;
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: String(adId),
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

    const { dispatchFeedDropWebhook, dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
    dispatchFeedDropWebhook(publishedAd).catch(() => {});

    const notifRow = {
      user_email: emailLower,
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
      redisConnection.del(`statement:payments:${emailLower}`, `statement:all:${emailLower}`).catch(() => {}),
      isRedisReady() ? scanDeletePattern("feed:ads:*").catch(() => {}) : Promise.resolve(),
      isRedisReady() ? scanDeletePattern("feed:ad_ids:*").catch(() => {}) : Promise.resolve(),
    ]);
    if (typeof (cacheMod as any).evictAdFromL1FeedCaches === "function") {
      (cacheMod as any).evictAdFromL1FeedCaches(String(adId));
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
    const highlightId = metadata?.highlightId || body.highlightId;
    const hlToPublish = prevalidatedHl;
    if (!highlightId || !hlToPublish) {
      await rollbackWallet("publish_highlight_missing");
      return NextResponse.json({ error: "Highlight not found in review queue" }, { status: 404 });
    }

    const recheckHlApproval = isApprovalValidWithin72Hours(hlToPublish.admin_statement);
    if (!recheckHlApproval.valid) {
      await rollbackWallet("publish_highlight_approval_invalid");
      return NextResponse.json({ error: recheckHlApproval.reason }, { status: 400 });
    }

    const {
      status: _status,
      approved_at: _appAt,
      payment_status: _payStatus,
      editing_id: _editingId,
      ...cleanHl
    } = hlToPublish;

    const isFreeAdminHl = isAdmin || Boolean(cleanHl.is_admin_post) || amountNum <= 0;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const days = Math.max(1, Math.min(90, Math.floor(Number(cleanHl.campaign_days || 1))));
    const scheduledStartMs = cleanHl.scheduled_start_at ? new Date(cleanHl.scheduled_start_at).getTime() : NaN;
    const startMs = !Number.isNaN(scheduledStartMs) && scheduledStartMs > nowMs ? scheduledStartMs : nowMs;
    const existingEndMs = cleanHl.expires_at ? new Date(cleanHl.expires_at).getTime() : NaN;
    const computedEndIso =
      !Number.isNaN(existingEndMs) && existingEndMs > startMs
        ? new Date(existingEndMs).toISOString()
        : new Date(startMs + days * 86_400_000).toISOString();

    const activeHl = {
      ...cleanHl,
      admin_statement: null,
      is_paused: false,
      created_at: nowIso,
      campaign_days: days,
      expires_at: computedEndIso,
      impression_count: Number(cleanHl.impression_count || 0),
      ...(isFreeAdminHl
        ? {
            is_admin_post: true,
            bid_price: 0,
            is_bidded: false,
          }
        : {}),
    };

    const { data: insertedHlRows, error: insertErr } = await supabaseAdmin
      .from("newsactive")
      .upsert([activeHl])
      .select("*");

    if (insertErr) {
      console.error("❌ Error activating highlight in newsactive:", insertErr);
      await rollbackWallet("publish_highlight_insert_failed");
      return NextResponse.json({ error: "Failed to publish highlight. Balance has been restored." }, { status: 500 });
    }

    await supabaseAdmin.from("news").delete().eq("id", highlightId).eq("user_email", emailLower);
    markDeductionCompleted();

    const publishedHl = insertedHlRows?.[0] || activeHl;

    const notifRow = {
      user_email: emailLower,
      title: "Highlight Live",
      message: "Payment confirmed! Your highlight is now live in the feed.",
    };
    await supabaseAdmin.from("notifications").insert([notifRow]);
    const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
    dispatchNotificationWebhook(notifRow).catch(() => {});

    const cacheMod = await import("@/lib/utils/cache");
    await Promise.all([
      typeof cacheMod.invalidateCachedUserCampaigns === "function"
        ? cacheMod.invalidateCachedUserCampaigns(emailLower)
        : Promise.resolve(),
      typeof cacheMod.invalidateCachedProfile === "function"
        ? cacheMod.invalidateCachedProfile(emailLower)
        : Promise.resolve(),
      typeof cacheMod.invalidateAllHighlights === "function"
        ? cacheMod.invalidateAllHighlights().catch(() => {})
        : typeof cacheMod.invalidateSharedHighlightsPool === "function"
          ? Promise.resolve(cacheMod.invalidateSharedHighlightsPool())
          : Promise.resolve(),
      redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}),
      redisConnection.del(`statement:payments:${emailLower}`, `statement:all:${emailLower}`).catch(() => {}),
      isRedisReady() ? scanDeletePattern("highlights:*").catch(() => {}) : Promise.resolve(),
    ]);

    return NextResponse.json({
      success: true,
      message: "Highlight published and live in feed!",
      highlight: publishedHl,
    });
  }

  if (type === "highlight") {
    const {
      title,
      content,
      image_url,
      interest,
      country,
      state,
      province,
      campaign_days,
      is_bidded,
      bid_price,
      custom_sponsor_name,
      custom_sponsor_handle,
      is_ai_content: rawAiContent,
      isAiContent: rawAiContentAlt,
      editingId,
      highlight_type: rawHlType,
      highlightType: rawHlTypeAlt,
      daily_retarget_cap: rawRetargetCap,
      dailyRetargetCap: rawRetargetCapAlt,
    } = metadata;

    const isAiContent = !!(rawAiContent ?? rawAiContentAlt);
    const hlType = String(rawHlType ?? rawHlTypeAlt ?? "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const retargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(rawRetargetCap ?? rawRetargetCapAlt ?? 1)))) : 1;

    if (editingId) {
      const editLimitKey = `ratelimit:edit_highlight:${editingId}`;
      await redisConnection.set(editLimitKey, "1", "EX", 86400).catch(() => {});

      const [newsUpdateRes, newsActiveUpdateRes] = await Promise.all([
        supabaseAdmin.from("news").update({
          title,
          content,
          image_url,
          interest,
          country: country || null,
          state: state || null,
          province: province || null,
          campaign_days: campaign_days || 1,
          highlight_type: hlType,
          daily_retarget_cap: retargetCap,
          broadening_stage: 0,
          is_bidded: !!is_bidded,
          bid_price: bid_price ? parseFloat(bid_price) : null,
          custom_sponsor_name: custom_sponsor_name || null,
          custom_sponsor_handle: custom_sponsor_handle || null,
          is_ai_content: isAiContent,
        }).eq("id", editingId).eq("user_email", emailLower).select("id"),
        supabaseAdmin.from("newsactive").update({
          title,
          content,
          image_url,
          interest,
          country: country || null,
          state: state || null,
          province: province || null,
          campaign_days: campaign_days || 1,
          highlight_type: hlType,
          daily_retarget_cap: retargetCap,
          broadening_stage: 0,
          is_bidded: !!is_bidded,
          bid_price: bid_price ? parseFloat(bid_price) : null,
          custom_sponsor_name: custom_sponsor_name || null,
          custom_sponsor_handle: custom_sponsor_handle || null,
          is_ai_content: isAiContent,
        }).eq("id", editingId).eq("user_email", emailLower).select("id"),
      ]);

      const updatedCount = (newsUpdateRes.data?.length || 0) + (newsActiveUpdateRes.data?.length || 0);
      if (updatedCount === 0 || newsUpdateRes.error || newsActiveUpdateRes.error) {
        await rollbackWallet("highlight_edit_failed");
        return NextResponse.json({ error: "Failed to update highlight. Wallet balance has been restored." }, { status: 500 });
      }
    } else {
      const { error: insertHighlightError } = await supabaseAdmin.from("news").insert([
        {
          title,
          content,
          image_url,
          interest,
          country: country || null,
          state: state || null,
          province: province || null,
          campaign_days: campaign_days || 1,
          highlight_type: hlType,
          daily_retarget_cap: retargetCap,
          broadening_stage: 0,
          is_bidded: !!is_bidded,
          bid_price: bid_price ? parseFloat(bid_price) : null,
          custom_sponsor_name: custom_sponsor_name || null,
          custom_sponsor_handle: custom_sponsor_handle || null,
          user_email: emailLower,
          is_ai_content: isAiContent,
        },
      ]);

      if (insertHighlightError) {
        console.error("❌ Wallet pay: Error inserting news highlight:", insertHighlightError);
        await rollbackWallet("highlight_insert_failed");
        return NextResponse.json({ error: "Failed to post highlight. Wallet balance has been restored." }, { status: 500 });
      }
    }
    markDeductionCompleted();

    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      title: editingId ? "Highlight Updated" : "Highlight Posted",
      message: `Your highlight "${title}" has been ${editingId ? "updated" : "paid using your wallet balance"} and submitted for review. It will be published shortly!`,
    });
    return null;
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
      return NextResponse.json({ error: "Failed to submit ad campaign. Wallet balance has been restored." }, { status: 500 });
    }
    markDeductionCompleted();

    await supabaseAdmin.from("addsactive").delete().eq("id", adData.id).eq("user_email", emailLower);

    if (isAdmin) {
      try {
        await supabaseAdmin.from("adds").update({
          is_admin_post: true,
          cost_per_impression: 0,
        }).eq("id", adData.id).eq("user_email", emailLower);
      } catch {}
    }

    if (adData.isAiContent || adData.is_ai_content) {
      try {
        await supabaseAdmin.from("adds").update({
          is_ai_content: true,
        }).eq("id", adData.id).eq("user_email", emailLower);
      } catch {}
    }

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

    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      title: isBidded ? "Priority Ad Campaign Created" : "Ad Campaign Created",
      message: isBidded
        ? `Your priority bidded campaign with ${adData.impressions} attentions was paid using your wallet balance and submitted for priority delivery!`
        : `Your ad campaign with ${adData.impressions} attentions was paid using your wallet balance and submitted for review.`,
    });
  }

  return null;
}
