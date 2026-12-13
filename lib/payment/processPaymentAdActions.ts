// lib/payment/processPaymentAdActions.ts
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import { validateAdCtasForCategory } from "../ads/ctaRestrictions";
import { sendIdempotentNotification } from "./processPaymentHighlights";

export function verifyModerationWindowAndBuildActiveAd(
  adToPublish: Record<string, any>,
  isContinue: boolean,
  preservedBookmarkCount: number
): Record<string, any> {
  let approvedIso = adToPublish.approved_at || new Date().toISOString();
  if (!isContinue) {
    // Security (C-07): Re-verify moderation approval & 72h window before moving to active feed
    const adStmt = String(adToPublish.admin_statement || "");
    if (!adStmt.startsWith("APPROVED:")) {
      throw new Error("Campaign is not approved for publishing.");
    }
    const adApprovedTs = adStmt.replace("APPROVED:", "").trim();
    const adApprovedDate = new Date(adApprovedTs);
    if (
      adApprovedTs &&
      !isNaN(adApprovedDate.getTime()) &&
      adApprovedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000
    ) {
      throw new Error("Campaign approval has expired (exceeded 72 hours).");
    }
    if (!isNaN(adApprovedDate.getTime())) {
      approvedIso = adToPublish.approved_at || adApprovedDate.toISOString();
    }
  }

  // Strip review/approval queue specific fields that don't exist on addsactive
  const {
    status: _status,
    payment_status: _payStatus,
    completed_at: _oldComp,
    editing_id: _editingId,
    ...cleanAd
  } = adToPublish;

  return {
    ...cleanAd,
    approved_at: approvedIso,
    admin_statement: null,
    is_paused: false,
    completed_at: null,
    created_at: new Date().toISOString(),
    ...(isContinue
      ? {
          bookmark_count: preservedBookmarkCount,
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
  };
}

export async function persistExtendedSubmittedAdFields(
  adId: unknown,
  cleanOwnerEmail: string,
  extendedAdFields: Record<string, unknown>,
  hasPoll: boolean,
  pollFallbackFields: Record<string, unknown>
) {
  try {
    const { error: extErr } = await supabaseAdmin
      .from("adds")
      .update(extendedAdFields)
      .eq("id", adId)
      .eq("user_email", cleanOwnerEmail);
    if (extErr) {
      const { allow_bookmark: _omitBm, ...withoutBookmark } = extendedAdFields;
      const { error: retryErr } = await supabaseAdmin
        .from("adds")
        .update(withoutBookmark)
        .eq("id", adId)
        .eq("user_email", cleanOwnerEmail);
      if (retryErr && hasPoll) {
        await supabaseAdmin
          .from("adds")
          .update(pollFallbackFields)
          .eq("id", adId)
          .eq("user_email", cleanOwnerEmail);
      }
    }
  } catch {}
}

export async function finalizePublishedAdActivation(
  adId: string,
  user_email: string,
  publishedAd: Record<string, any>
) {
  await syncBiddedAdActivation(
    supabaseAdmin,
    {
      adId: String(adId),
      userEmail: user_email,
      adType: publishedAd.ad_type,
      industry: publishedAd.industry,
      costPerImpression: publishedAd.cost_per_impression,
      bidPrice: publishedAd.bid_price,
      isBidded: publishedAd.is_bidded,
      isAdminPost: publishedAd.is_admin_post,
    },
    { redis: redisConnection }
  );
  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof (cacheMod as any).evictAdFromL1FeedCaches === "function") {
      (cacheMod as any).evictAdFromL1FeedCaches(String(adId));
      // Full L1 shared pool + user feed clear so newly published ads appear immediately
      (cacheMod as any).evictAdFromL1FeedCaches();
    }
  } catch {}
  if (isRedisReady()) {
    await Promise.all([
      scanDeletePattern("feed:ads:*").catch(() => {}),
      scanDeletePattern("feed:ad_ids:*").catch(() => {}),
    ]);
  }
  const { dispatchFeedDropWebhook } = await import("@/lib/webhookDispatcher");
  dispatchFeedDropWebhook(publishedAd).catch(() => {});

  await sendIdempotentNotification(
    user_email,
    "Campaign Published & Live!",
    "Your approved campaign has been paid and is now live in the active feed!"
  );
}

export async function persistBoostedAdAndSync(params: {
  ad_id: string;
  user_email: string;
  ad: Record<string, any>;
  updatePayload: Record<string, any>;
  isCompletedTable: boolean;
  isBiddedBoost: boolean;
  effectiveCost: number;
}) {
  const { ad_id, user_email, ad, updatePayload, isCompletedTable, isBiddedBoost, effectiveCost } =
    params;

  if (isCompletedTable) {
    const reactivatedAd = {
      ...ad,
      ...updatePayload,
      completed_at: null,
      is_paused: false,
      created_at: new Date().toISOString(),
    };
    await Promise.all([
      supabaseAdmin.from("addsactive").upsert([reactivatedAd]),
      supabaseAdmin.from("adds").update(updatePayload).eq("id", ad_id).eq("user_email", user_email),
      supabaseAdmin.from("completed_ads").delete().eq("id", ad_id).eq("user_email", user_email),
    ]);
  } else {
    await Promise.all([
      supabaseAdmin.from("adds").update(updatePayload).eq("id", ad_id).eq("user_email", user_email),
      supabaseAdmin
        .from("addsactive")
        .update(updatePayload)
        .eq("id", ad_id)
        .eq("user_email", user_email),
    ]);
  }

  if (isBiddedBoost) {
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: String(ad_id),
        userEmail: user_email,
        adType: ad.ad_type,
        industry: ad.industry,
        costPerImpression: effectiveCost,
        bidPrice: effectiveCost,
        isBidded: true,
        isAdminPost: Boolean(ad.is_admin_post),
      },
      { redis: redisConnection }
    );
  }
}

export async function validateAndSubmitAdCampaignRpc(
  adData: Record<string, unknown>,
  user_email: string
) {
  const ctaValidation = validateAdCtasForCategory({
    adType: adData.adType as string | undefined,
    adActionButtons: adData.adActionButtons,
    actionPhone: adData.actionPhone,
    actionWhatsapp: adData.actionWhatsapp,
    actionWebsite: adData.actionWebsite,
    actionEmail: adData.actionEmail,
    actionIos: adData.actionIos,
    actionAndroid: adData.actionAndroid,
    actionWatchNow: adData.actionWatchNow,
    productCtaLink: adData.productCtaLink,
    productCtaType: adData.productCtaType,
    actionDetails: adData.actionDetails as Record<string, unknown> | undefined,
  });
  if (!ctaValidation.ok) {
    throw new Error(ctaValidation.error);
  }

  const isBidded = !!adData.isBidded;
  const bidPrice = adData.bidPrice ? parseFloat(adData.bidPrice as string) : null;
  const effectiveRate = isBidded && bidPrice ? bidPrice : adData.costPerImpression;
  const cleanOwnerEmail = String(user_email || "").toLowerCase().trim();

  // Defense-in-depth: verify existing campaign ownership before invoking `submit_ad_campaign`
  // so a supplied `adData.id` can never collide with or overwrite another advertiser's row.
  if (adData.id) {
    try {
      const [addsRes, activeRes] = await Promise.all([
        supabaseAdmin
          .from("adds")
          .select("user_email")
          .eq("id", adData.id)
          .maybeSingle(),
        supabaseAdmin
          .from("addsactive")
          .select("user_email")
          .eq("id", adData.id)
          .maybeSingle(),
      ]);
      const existingAddsOwner = String(addsRes?.data?.user_email || "").toLowerCase().trim();
      const existingActiveOwner = String(activeRes?.data?.user_email || "").toLowerCase().trim();
      if (
        (existingAddsOwner && existingAddsOwner !== cleanOwnerEmail) ||
        (existingActiveOwner && existingActiveOwner !== cleanOwnerEmail)
      ) {
        throw new Error("Unauthorized: campaign ID belongs to another account.");
      }
    } catch (ownerErr: any) {
      if (String(ownerErr?.message || "").includes("Unauthorized: campaign ID belongs")) {
        throw ownerErr;
      }
    }
  }

  // Call submit_ad_campaign RPC using supabaseAdmin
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
    p_total_cost: adData.totalCost,
    p_user_email: user_email,
    p_ad_media: (adData.adMedia as string) || (adData.ad_media as string) || null,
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
    console.error("❌ RPC submit_ad_campaign failed:", rpcError);
    throw rpcError;
  }

  // Ensure newly submitted ad is only in 'adds' review queue and not in addsactive (ownership-scoped)
  await supabaseAdmin
    .from("addsactive")
    .delete()
    .eq("id", adData.id)
    .eq("user_email", cleanOwnerEmail);

  return { isBidded, bidPrice, effectiveRate, cleanOwnerEmail };
}

export async function invalidatePostPaymentCaches(user_email: string) {
  try {
    const { invalidateCachedProfile, invalidateCachedUserCampaigns } = await import(
      "@/lib/utils/cache"
    );
    const emailKey = String(user_email).toLowerCase().trim();
    await Promise.all([
      invalidateCachedProfile(emailKey),
      invalidateCachedUserCampaigns(emailKey).catch(() => {}),
      redisConnection.incr(`statement:ver:${emailKey}`).catch(() => {}),
      redisConnection
        .del(`statement:payments:${emailKey}`, `statement:all:${emailKey}`)
        .catch(() => {}),
    ]);
  } catch (cacheErr) {
    console.warn("⚠️ Cache invalidation notice in processPayment:", cacheErr);
  }
}
