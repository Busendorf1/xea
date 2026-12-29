// lib/payment/processPaymentAdActions.ts
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import { validateAdCtasForCategory } from "../ads/ctaRestrictions";
import { invalidateAdBudgetCache } from "../impressions/budgetReservation";
import { sendIdempotentNotification } from "./processPaymentHighlights";
import { resolveUserIdByEmail } from "../auth/userIdResolver";
import { isMissingRpcFunctionError } from "../ads/activeEditMerge";
import { invalidateActiveRetargetAdvertisersCache } from "../ads/savedAudienceServer";

export function verifyModerationWindowAndBuildActiveAd(
  adToPublish: Record<string, any>,
  isContinue: boolean,
  preservedBookmarkCount: number,
  preservedPinCount?: number
): Record<string, any> {
  const nowIso = new Date().toISOString();
  let approvedIso = isContinue ? nowIso : adToPublish.approved_at || nowIso;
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

  const prevExtUsed = isContinue
    ? Math.max(0, Math.min(30, Math.floor(Number(cleanAd.extension_days_used || 0))))
    : 0;
  const baseContinueDays = isContinue
    ? prevExtUsed > 0
      ? Math.max(1, Math.min(90, Math.floor(Number(cleanAd.campaign_days || 1)) - prevExtUsed))
      : Math.max(1, Number(cleanAd.campaign_days || 1))
    : undefined;

  return {
    ...cleanAd,
    approved_at: approvedIso,
    admin_statement: null,
    is_paused: false,
    completed_at: null,
    created_at: nowIso,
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
          ...("pin_count" in cleanAd && preservedPinCount !== undefined
            ? { pin_count: preservedPinCount }
            : {}),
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
  publishedAd: Record<string, any>,
  extraEvictIds?: string[]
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
  if (publishedAd?.retarget_spec) {
    invalidateActiveRetargetAdvertisersCache();
  }
  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof (cacheMod as any).evictAdFromL1FeedCaches === "function") {
      (cacheMod as any).evictAdFromL1FeedCaches(String(adId));
      for (const extraId of extraEvictIds || []) {
        if (extraId && extraId !== String(adId)) {
          (cacheMod as any).evictAdFromL1FeedCaches(String(extraId));
        }
      }
      // Full L1 shared pool + user feed clear so newly published ads appear immediately
      (cacheMod as any).evictAdFromL1FeedCaches();
    }
  } catch {}
  if (isRedisReady()) {
    const extraDelKeys = (extraEvictIds || [])
      .filter((extraId) => extraId && extraId !== String(adId))
      .flatMap((extraId) => [`ad:detail:${extraId}`, `ad:public:status:${extraId}`]);
    await Promise.all([
      invalidateAdBudgetCache(String(adId)),
      deleteRedisKeysClusterSafe(redisConnection, [
        `ad:detail:${adId}`,
        `ad:public:status:${adId}`,
        `rollover:notified:${adId}`,
        ...extraDelKeys,
        "campaigns:shared_pool:v1",
      ]),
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
  sourceTable?: "addsactive" | "completed_ads" | "adds";
  reference?: string;
  addImpressionsNum?: number;
  addDaysNum?: number;
  boostAmount?: number;
  patch?: Record<string, any>;
}) {
  const {
    ad_id,
    user_email,
    ad,
    updatePayload,
    isCompletedTable,
    isBiddedBoost,
    effectiveCost,
    sourceTable,
    reference,
    addImpressionsNum = 0,
    addDaysNum = 0,
    boostAmount = 0,
    patch = {},
  } = params;

  let authoritativeIndustry = updatePayload.industry ?? ad.industry;
  let authoritativeCost = effectiveCost;
  let authoritativeIsBidded = isBiddedBoost;
  let authoritativeIsAdmin = Boolean(ad.is_admin_post || updatePayload.is_admin_post);
  let authoritativeCountry = updatePayload.country ?? ad.country;
  let exitedRollover = Boolean(ad?.is_rollover) && updatePayload.is_rollover === false;
  let usedAtomicRpc = false;

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    const rpcRes = await supabaseAdmin.rpc("apply_ad_boost_atomic", {
      p_ad_id: ad_id,
      p_user_email: user_email,
      p_source_table: sourceTable || (isCompletedTable ? "completed_ads" : "addsactive"),
      p_add_impressions: Math.max(0, Math.floor(Number(addImpressionsNum || 0))),
      p_add_days: Math.max(0, Math.floor(Number(addDaysNum || 0))),
      p_boost_amount: Math.max(0, Number(boostAmount || 0)),
      p_new_cpi: Math.max(0, Number(effectiveCost || 0)),
      p_is_bidded: Boolean(isBiddedBoost),
      p_is_admin_post: Boolean(ad.is_admin_post),
      p_patch: patch,
      p_reference: reference || null,
    });
    if (!rpcRes?.error) {
      if (rpcRes?.data && rpcRes.data.success === false) {
        throw new Error(rpcRes.data.error || "Atomic campaign boost failed");
      }
      usedAtomicRpc = true;
      if (rpcRes?.data && typeof rpcRes.data === "object") {
        if (rpcRes.data.industry !== undefined) authoritativeIndustry = rpcRes.data.industry;
        if (rpcRes.data.bid_price !== undefined || rpcRes.data.cost_per_impression !== undefined) {
          authoritativeCost = Number(rpcRes.data.bid_price || rpcRes.data.cost_per_impression || effectiveCost);
        }
        if (rpcRes.data.is_bidded !== undefined) authoritativeIsBidded = Boolean(rpcRes.data.is_bidded);
        if (rpcRes.data.is_admin_post !== undefined) authoritativeIsAdmin = Boolean(rpcRes.data.is_admin_post);
        if (rpcRes.data.country !== undefined) authoritativeCountry = rpcRes.data.country;
        if (rpcRes.data.exited_rollover === true) exitedRollover = true;
      }
    } else if (!isMissingRpcFunctionError(rpcRes.error, "apply_ad_boost_atomic")) {
      throw rpcRes.error;
    }
  }

  if (!usedAtomicRpc) {
    if (isCompletedTable) {
      const ownerUserId = await resolveUserIdByEmail(user_email);
      const nowReactivateIso = new Date().toISOString();
      const prevExtUsed = Math.max(0, Math.min(30, Math.floor(Number(ad?.extension_days_used || 0))));
      const rawBaseDays = Math.max(1, Math.floor(Number(ad?.campaign_days || 1)));
      const baseReactivateDays =
        prevExtUsed > 0
          ? Math.max(1, Math.min(90, rawBaseDays - prevExtUsed))
          : Math.min(365, rawBaseDays);
      const reactivateAddDays = Math.max(0, Math.floor(Number(addDaysNum || 0)));
      const reactivateDays =
        reactivateAddDays > 0
          ? Math.min(prevExtUsed > 0 ? 90 : 365, baseReactivateDays + reactivateAddDays)
          : baseReactivateDays;
      const resetFields = {
        campaign_days: reactivateDays,
        scheduled_start_at: null,
        scheduled_end_at: new Date(Date.now() + reactivateDays * 86_400_000).toISOString(),
        extension_days_used: 0,
        allow_new_signups: false,
        allow_smart_broadening: true,
        broadening_control_updated_at: null,
        rollover_balance: 0,
        daily_impression_count: 0,
        last_reset_date: null,
        completed_at: null,
        is_paused: false,
        is_rollover: false,
        broadening_stage: 0,
        rollover_started_at: null,
        rollover_notified_at: null,
        approved_at: nowReactivateIso,
        created_at: nowReactivateIso,
      };
      const reactivatedAd = {
        ...ad,
        ...updatePayload,
        ...(ownerUserId ? { user_id: ownerUserId } : {}),
        ...resetFields,
      };
      const { error: upsertErr } = await supabaseAdmin.from("addsactive").upsert([reactivatedAd]);
      if (upsertErr) {
        throw upsertErr;
      }
      const [addsSettled, delCompletedSettled, delLegacyCompletedSettled] = await Promise.allSettled([
        Promise.resolve().then(() =>
          supabaseAdmin
            .from("adds")
            .update({ ...updatePayload, ...resetFields })
            .eq("id", ad_id)
            .eq("user_email", user_email)
        ),
        Promise.resolve().then(() =>
          supabaseAdmin.from("completed_ads").delete().eq("id", ad_id).eq("user_email", user_email)
        ),
        Promise.resolve().then(() =>
          supabaseAdmin.from("addscompleted").delete().eq("id", ad_id).eq("user_email", user_email)
        ),
      ]);
      const addsErr =
        addsSettled.status === "rejected" ? addsSettled.reason : addsSettled.value?.error;
      if (addsErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "payment_boost_completed_ad_mirror_update_failed",
            adId: ad_id,
            table: "adds",
            error: addsErr?.message || String(addsErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      const delCompletedErr =
        delCompletedSettled.status === "rejected"
          ? delCompletedSettled.reason
          : delCompletedSettled.value?.error;
      if (delCompletedErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "payment_boost_completed_ad_archive_delete_failed",
            adId: ad_id,
            table: "completed_ads",
            error: delCompletedErr?.message || String(delCompletedErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      const delLegacyErr =
        delLegacyCompletedSettled.status === "rejected"
          ? delLegacyCompletedSettled.reason
          : delLegacyCompletedSettled.value?.error;
      if (delLegacyErr && String((delLegacyErr as any)?.code || "") !== "42P01") {
        console.warn("⚠️ payment_boost addscompleted cleanup notice:", delLegacyErr);
      }
    } else {
      const primaryTable = sourceTable === "adds" ? "adds" : "addsactive";
      const peerTable = primaryTable === "addsactive" ? "adds" : "addsactive";
      const { error: primaryErr } = await supabaseAdmin
        .from(primaryTable)
        .update(updatePayload)
        .eq("id", ad_id)
        .eq("user_email", user_email);
      if (primaryErr) {
        throw primaryErr;
      }
      try {
        const { error: peerErr } = await supabaseAdmin
          .from(peerTable)
          .update(updatePayload)
          .eq("id", ad_id)
          .eq("user_email", user_email);
        if (peerErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "payment_boost_ad_peer_update_failed",
              adId: ad_id,
              sourceTable: primaryTable,
              peerTable,
              error: peerErr?.message || String(peerErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (peerThrow: any) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "payment_boost_ad_peer_update_failed",
            adId: ad_id,
            sourceTable: primaryTable,
            peerTable,
            error: peerThrow?.message || String(peerThrow),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
  }

  if (isCompletedTable && (ad?.retarget_spec || updatePayload?.retarget_spec)) {
    invalidateActiveRetargetAdvertisersCache();
  }

  // Evict stale L1/Redis caches, ad:budget_rem, ad:unavailable, ad:detail, and category pools
  // BEFORE re-ZADDing authoritative bid so boosted ads immediately resume delivering.
  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof (cacheMod as any).evictAdFromL1FeedCaches === "function") {
      (cacheMod as any).evictAdFromL1FeedCaches(String(ad_id));
      if (isCompletedTable) {
        (cacheMod as any).evictAdFromL1FeedCaches();
      }
    }
  } catch {}
  if (isRedisReady()) {
    const boostCountries = [ad.country, updatePayload.country, authoritativeCountry]
      .flatMap((c) => (Array.isArray(c) ? c : [c]))
      .map((c) => (typeof c === "string" ? c.trim() : ""))
      .filter(Boolean)
      .join(",");
    const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
    await Promise.all([
      invalidateAdBudgetCache(String(ad_id)),
      deleteRedisKeysClusterSafe(redisConnection, [
        `ad:detail:${ad_id}`,
        `ad:public:status:${ad_id}`,
        ...(exitedRollover ? [`rollover:notified:${ad_id}`] : []),
        "campaigns:shared_pool:v1",
      ]),
      typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("feed:pool:version").catch(() => {})
        : Promise.resolve(),
      typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("admin:campaigns:version").catch(() => {})
        : Promise.resolve(),
      evictAdFromRedisCategoryPools(redisConnection, String(ad_id), {
        adType: ad.ad_type,
        isAdminPost: authoritativeIsAdmin,
        country: boostCountries || null,
      }).catch(() => {}),
    ]);
  }

  if (authoritativeIsBidded && !authoritativeIsAdmin) {
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: String(ad_id),
        userEmail: user_email,
        adType: ad.ad_type,
        industry: authoritativeIndustry,
        costPerImpression: authoritativeCost,
        bidPrice: authoritativeCost,
        isBidded: true,
        isAdminPost: false,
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
      deleteRedisKeysClusterSafe(redisConnection, [
        `statement:payments:${emailKey}`,
        `statement:all:${emailKey}`,
      ]),
    ]);
  } catch (cacheErr) {
    console.warn("⚠️ Cache invalidation notice in processPayment:", cacheErr);
  }
}
