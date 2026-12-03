// lib/payment/processPayment.ts
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { clampFrequencyCap } from "../ads/frequencyCap";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
} from "../utils/currency";
import { validateAdCtasForCategory } from "../ads/ctaRestrictions";

async function sendIdempotentNotification(userEmail: string, title: string, message: string) {
  try {
    const cleanEmail = userEmail.toLowerCase().trim();
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: recent } = await supabaseAdmin
      .from("notifications")
      .select("id")
      .eq("user_email", cleanEmail)
      .eq("title", title)
      .gte("created_at", fiveMinutesAgo)
      .limit(1);

    if (!recent || recent.length === 0) {
      const notifRow = {
        user_email: cleanEmail,
        title,
        message,
        created_at: new Date().toISOString(),
      };
      await supabaseAdmin.from("notifications").insert(notifRow);
      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      dispatchNotificationWebhook(notifRow).catch(() => {});
    }
  } catch (err) {
    console.warn("⚠️ Notification insert notice:", err);
  }
}

export async function processSuccessfulPayment(
  reference: string,
  metadata: Record<string, unknown>,
  paidAmount?: number
) {
  // Distributed Redis mutex to prevent race condition between webhook and client redirect verification
  const procLockKey = `lock:payment_proc:${reference}`;
  if (isRedisReady()) {
    const acquired = await redisConnection.set(procLockKey, "1", "EX", 30, "NX").catch(() => "OK");
    if (!acquired) {
      console.log(`ℹ️ Payment ${reference} is currently being processed by another worker.`);
      return { alreadyProcessed: true };
    }
  }

  let claimedByWorker = false;
  let completedSuccessfully = false;

  try {
    // 1. Fetch authoritative server-recorded payment row (fail closed if unknown reference)
    const { data: existingPayment, error: fetchError } = await supabaseAdmin
      .from("payments")
      .select("id, status, amount, user_email, type, metadata")
      .eq("reference", reference)
      .maybeSingle();

    if (fetchError) {
      console.error("❌ Error fetching payment status during processing:", fetchError);
      throw fetchError;
    }

    if (!existingPayment) {
      throw new Error(`Payment record not found for reference ${reference}`);
    }

    if (existingPayment.status === "success" || existingPayment.status === "processing") {
      console.log(`ℹ️ Payment with reference ${reference} has already been claimed/processed (${existingPayment.status}).`);
      return { alreadyProcessed: true };
    }

    // Verify gateway amount paid matches server-expected payment amount
    const expectedAmount = Number(existingPayment.amount || 0);
    if (expectedAmount > 0) {
      if (typeof paidAmount !== "number" || !Number.isFinite(paidAmount) || paidAmount <= 0 || paidAmount < expectedAmount - 0.01) {
        console.error(`❌ Payment amount mismatch in processSuccessfulPayment for ${reference}: paid=${paidAmount}, expected=${expectedAmount}`);
        throw new Error("Payment amount mismatch: gateway settled less than expected amount");
      }
    }

    // Atomic single-claim DB status transition: prevents double fulfillment if webhook & verify race without Redis
    const { data: claimedRow, error: claimError } = await supabaseAdmin
      .from("payments")
      .update({ status: "processing" })
      .eq("reference", reference)
      .in("status", ["pending", "failed"])
      .select("id")
      .maybeSingle();

    if (claimError) {
      throw claimError;
    }
    if (!claimedRow) {
      return { alreadyProcessed: true };
    }
    claimedByWorker = true;

  // Security (C-07): DB-recorded existingPayment.metadata is strictly authoritative over gateway metadata
  const mergedMetadata = { ...(metadata || {}), ...(existingPayment.metadata || {}) };
  const type = (existingPayment.type || mergedMetadata.type) as string | undefined;
  const rawUserEmail = (existingPayment.user_email || mergedMetadata.user_email || mergedMetadata.userEmail || mergedMetadata.email) as string | undefined;
  const user_email = rawUserEmail ? rawUserEmail.toLowerCase().trim() : undefined;
  if (!type || !user_email) {
    throw new Error("Invalid payment metadata: missing type or user_email");
  }

  console.log(`🚀 Processing successful payment for ${user_email}, type: ${type}, reference: ${reference}`);

    // 2.A: Publish Approved Ad (Post-Review Direct-to-Feed)
  if (type === "publish_ad" || type === "continue_campaign") {
    const adId = (mergedMetadata.adId || mergedMetadata.ad_id || mergedMetadata.id) as string;
    if (!adId) throw new Error(`Missing adId in ${type} payment metadata`);

    const isContinue = type === "continue_campaign";
    const { data: adToPublish, error: fetchErr } = await supabaseAdmin
      .from(isContinue ? "completed_ads" : "adds")
      .select("*")
      .eq("id", adId)
      .eq("user_email", user_email)
      .maybeSingle();

    if (fetchErr) {
      throw fetchErr;
    }

    let publishedAd: any = null;
    if (!adToPublish) {
      // Retry-safe check: if already moved to addsactive by an earlier partial attempt, treat as already published
      const { data: alreadyActiveAd } = await supabaseAdmin
        .from("addsactive")
        .select("*")
        .eq("id", adId)
        .eq("user_email", user_email)
        .maybeSingle();

      if (!alreadyActiveAd) {
        throw new Error(isContinue ? "Completed ad not found for continuation" : "Ad not found in review queue for publishing");
      }
      publishedAd = alreadyActiveAd;
    } else {
      let approvedIso = adToPublish.approved_at || new Date().toISOString();
      if (!isContinue) {
        // Security (C-07): Re-verify moderation approval & 72h window before moving to active feed
        const adStmt = String(adToPublish.admin_statement || "");
        if (!adStmt.startsWith("APPROVED:")) {
          throw new Error("Campaign is not approved for publishing.");
        }
        const adApprovedTs = adStmt.replace("APPROVED:", "").trim();
        const adApprovedDate = new Date(adApprovedTs);
        if (adApprovedTs && !isNaN(adApprovedDate.getTime()) && adApprovedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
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

      const activeAd = {
        ...cleanAd,
        approved_at: approvedIso,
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
      };

      const { data: insertedRows, error: insertErr } = await supabaseAdmin
        .from("addsactive")
        .upsert([activeAd])
        .select("*");

      if (insertErr) throw insertErr;

      await Promise.all([
        supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", user_email),
        isContinue
          ? supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", user_email)
          : Promise.resolve(),
      ]);
      publishedAd = insertedRows?.[0] || activeAd;
    }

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

  // 2.B: Publish Approved Highlight (Post-Review Direct-to-Feed)
  if (type === "publish_highlight") {
    const highlightId = (mergedMetadata.highlightId || mergedMetadata.highlight_id || mergedMetadata.id) as string;
    if (!highlightId) throw new Error("Missing highlightId in publish_highlight payment metadata");

    const { data: hlToPublish, error: fetchErr } = await supabaseAdmin
      .from("news")
      .select("*")
      .eq("id", highlightId)
      .eq("user_email", user_email)
      .maybeSingle();

    if (fetchErr) {
      throw fetchErr;
    }

    if (!hlToPublish) {
      // Retry-safe check: if already moved to newsactive by an earlier partial attempt, continue cleanly
      const { data: alreadyActiveHl } = await supabaseAdmin
        .from("newsactive")
        .select("id")
        .eq("id", highlightId)
        .eq("user_email", user_email)
        .maybeSingle();

      if (!alreadyActiveHl) {
        throw new Error("Highlight not found in review queue for publishing");
      }
    } else {
      // Security (C-07): Re-verify moderation approval & 72h window before publishing
      const hlStmt = String(hlToPublish.admin_statement || "");
      if (!hlStmt.startsWith("APPROVED:")) {
        throw new Error("Highlight is not approved for publishing.");
      }
      const hlApprovedTs = hlStmt.replace("APPROVED:", "").trim();
      const hlApprovedDate = new Date(hlApprovedTs);
      if (hlApprovedTs && !isNaN(hlApprovedDate.getTime()) && hlApprovedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
        throw new Error("Highlight approval has expired (exceeded 72 hours).");
      }

      // Strip review/approval queue specific fields that don't exist on newsactive
      const {
        status: _status,
        approved_at: _appAt,
        payment_status: _payStatus,
        editing_id: _editingId,
        ...cleanHl
      } = hlToPublish;

      const hlNowMs = Date.now();
      const hlNowIso = new Date(hlNowMs).toISOString();
      const hlDays = Math.max(1, Math.min(90, Math.floor(Number(cleanHl.campaign_days || 1))));
      const hlSchedStartMs = cleanHl.scheduled_start_at ? new Date(cleanHl.scheduled_start_at).getTime() : NaN;
      const hlStartMs = !Number.isNaN(hlSchedStartMs) && hlSchedStartMs > hlNowMs ? hlSchedStartMs : hlNowMs;
      const hlExistingEndMs = cleanHl.expires_at ? new Date(cleanHl.expires_at).getTime() : NaN;
      const hlExpiresIso =
        !Number.isNaN(hlExistingEndMs) && hlExistingEndMs > hlStartMs
          ? new Date(hlExistingEndMs).toISOString()
          : new Date(hlStartMs + hlDays * 86_400_000).toISOString();

      const activeHl = {
        ...cleanHl,
        admin_statement: null,
        is_paused: false,
        created_at: hlNowIso,
        campaign_days: hlDays,
        expires_at: hlExpiresIso,
        impression_count: Number(cleanHl.impression_count || 0),
        ...(Boolean(cleanHl.is_admin_post) || Number(existingPayment.amount || 0) <= 0
          ? { is_admin_post: true, bid_price: 0, is_bidded: false }
          : {}),
      };

      const { error: insertErr } = await supabaseAdmin
        .from("newsactive")
        .upsert([activeHl]);

      if (insertErr) {
        console.error("❌ Error activating highlight in newsactive via gateway:", insertErr);
        throw insertErr;
      }

      await supabaseAdmin.from("news").delete().eq("id", highlightId).eq("user_email", user_email);
    }

    try {
      const cacheMod = await import("@/lib/utils/cache");
      if (typeof cacheMod.invalidateAllHighlights === "function") {
        await cacheMod.invalidateAllHighlights().catch(() => {});
      } else {
        await cacheMod.invalidateSharedHighlightsPool?.();
      }
    } catch {}
    if (isRedisReady()) {
      await redisConnection.del("highlights:active_pool:v3").catch(() => {});
    }

    await sendIdempotentNotification(
      user_email,
      "Highlight Published & Live!",
      "Your approved highlight is now live in the active feed!"
    );
  }

  // 2. Perform business action based on type (Closed-loop non-refundable payments only: Ad, Highlight, Boost, Brand Subscription)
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
    } = mergedMetadata as any;

    const isAiContent = !!(rawAiContent ?? rawAiContentAlt);
    const hlType = String(rawHlType ?? rawHlTypeAlt ?? "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const retargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(rawRetargetCap ?? rawRetargetCapAlt ?? 1)))) : 1;

    if (editingId) {
      const [newsUpd, newsActiveUpd] = await Promise.all([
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
        }).eq("id", editingId).eq("user_email", user_email).select("id"),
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
        }).eq("id", editingId).eq("user_email", user_email).select("id"),
      ]);
      const updatedRows = (newsUpd.data?.length || 0) + (newsActiveUpd.data?.length || 0);
      if (updatedRows === 0) {
        throw new Error("Highlight not found or unauthorized for editing");
      }
    } else {
      const targetTable = "news";
      const { error: insertError } = await supabaseAdmin.from(targetTable).insert([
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
          user_email,
          is_ai_content: isAiContent,
        },
      ]);

      if (insertError) {
        console.error(`❌ Error inserting highlight to ${targetTable} table:`, insertError);
        throw insertError;
      }
    }

    await sendIdempotentNotification(
      user_email,
      editingId ? "Highlight In Review" : "Highlight Submitted",
      `"${title}" is in review. Pay in My Highlights once approved.`
    );
  } else if (type === "boost_campaign" || type === "boost" || type === "boost_highlight") {
    const {
      ad_id,
      additional_impressions = 0,
      additional_days = 0,
      cost_per_impression,
      user_frequency_cap,
      gender,
      country,
      state,
      province,
      industry,
      interest
    } = mergedMetadata as any;

    if (ad_id) {
      const cleanOwnerEmail = String(user_email || "").toLowerCase().trim();
      let isCompletedTable = false;
      let { data: ad } = await supabaseAdmin.from("addsactive").select("*").eq("id", ad_id).eq("user_email", cleanOwnerEmail).maybeSingle();
      if (!ad) {
        const { data: compAd } = await supabaseAdmin.from("completed_ads").select("*").eq("id", ad_id).eq("user_email", cleanOwnerEmail).maybeSingle();
        if (compAd) {
          ad = compAd;
          isCompletedTable = true;
        } else {
          const { data: queueAd } = await supabaseAdmin.from("adds").select("*").eq("id", ad_id).eq("user_email", cleanOwnerEmail).maybeSingle();
          ad = queueAd;
        }
      }

      if (ad) {
        const { data: advertiserRow } = await supabaseAdmin
          .from("users")
          .select("country")
          .eq("email", user_email)
          .maybeSingle();
        const advertiserCountry = advertiserRow?.country || ad.country || null;
        const localizedFloorRaw = getLocalizedAdFloorRate(String(ad.ad_type || "individual"), advertiserCountry);
        const categoryFloorNgn =
          getUserCurrency(advertiserCountry) === "USD" ? convertUsdToNgn(localizedFloorRaw) : localizedFloorRaw;

        const currentCost = Math.max(15, Number(ad.cost_per_impression || categoryFloorNgn));
        const effectiveCost = cost_per_impression && Number(cost_per_impression) > currentCost
          ? Number(cost_per_impression)
          : currentCost;
        const isBiddedBoost = Boolean(ad.is_bidded) || effectiveCost > categoryFloorNgn;

        const boostPaidAmount = Number(paidAmount ?? expectedAmount ?? 0);
        const updatePayload: Record<string, any> = {
          cost_per_impression: effectiveCost,
          ...(isBiddedBoost
            ? {
                bid_price: Math.max(Number(ad.bid_price || 0), effectiveCost),
                is_bidded: true,
              }
            : {}),
          ...(boostPaidAmount > 0
            ? { total_cost: Number((Number(ad.total_cost || 0) + boostPaidAmount).toFixed(2)) }
            : {}),
          completed_at: null,
          is_paused: false,
        };

        if (Number(additional_impressions) > 0) {
          updatePayload.impressions = Number(ad.impressions || 100) + Number(additional_impressions);
        }
        if (Number(additional_days) > 0) {
          updatePayload.campaign_days = Math.min(90, Number(ad.campaign_days || 1) + Number(additional_days));
        }
        if (user_frequency_cap !== undefined && Number.isFinite(Number(user_frequency_cap)) && Number(user_frequency_cap) > 0) {
          updatePayload.user_frequency_cap = clampFrequencyCap(user_frequency_cap, 1);
        }
        if (gender) updatePayload.gender = gender;
        if (country !== undefined) updatePayload.country = country;
        if (state !== undefined) updatePayload.state = state;
        if (province !== undefined) updatePayload.province = province;
        if (industry) updatePayload.industry = Array.isArray(industry) ? industry : [industry];
        if (interest) updatePayload.interest = Array.isArray(interest) ? interest : [interest];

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
            supabaseAdmin.from("addsactive").update(updatePayload).eq("id", ad_id).eq("user_email", user_email),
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
      } else {
        // Check highlight tables
        let { data: hl } = await supabaseAdmin.from("newsactive").select("*").eq("id", ad_id).eq("user_email", user_email).maybeSingle();
        if (!hl) {
          const { data: qHl } = await supabaseAdmin.from("news").select("*").eq("id", ad_id).eq("user_email", user_email).maybeSingle();
          hl = qHl;
        }

        if (hl) {
          const { data: hlUserRow } = await supabaseAdmin
            .from("users")
            .select("country")
            .eq("email", cleanOwnerEmail)
            .maybeSingle();
          const hlType = String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
          const curRetargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1)))) : 1;
          const nextRetargetCap = hlType === "feed"
            ? Math.max(1, Math.min(3, Math.floor(Number(mergedMetadata.dailyRetargetCap ?? mergedMetadata.daily_retarget_cap ?? curRetargetCap))))
            : 1;
          const hlPricingCountry = hlUserRow?.country || hl.country || null;
          let hlFloorNgn = getCanonicalHighlightFloorRateNgn(hlPricingCountry, hlType);
          if (hlType === "feed") {
            for (let i = 1; i < nextRetargetCap; i++) hlFloorNgn = Number((hlFloorNgn * 2.75).toFixed(2));
          }
          const currentRate = hl.is_bidded && hl.bid_price ? Math.max(hlFloorNgn, Number(hl.bid_price)) : hlFloorNgn;
          const customPriorityRaw = Number(mergedMetadata.customPriorityBid ?? mergedMetadata.custom_priority_bid ?? 0);
          const customPriorityLocal = Number.isFinite(customPriorityRaw) && customPriorityRaw > 0 ? customPriorityRaw : 0;
          const customPriorityNgn =
            customPriorityLocal > 0 && getUserCurrency(hlPricingCountry) === "USD"
              ? convertUsdToNgn(customPriorityLocal)
              : customPriorityLocal;
          const requestedRate = Number(mergedMetadata.newBidPrice ?? cost_per_impression ?? 0);
          const effectiveRate = customPriorityNgn > 0
            ? Math.max(currentRate + customPriorityNgn, Number(cost_per_impression || 0))
            : requestedRate > currentRate
            ? requestedRate
            : currentRate;

          const currentDays = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
          const addedDays = Math.max(0, Math.floor(Number(additional_days || 0)));
          const createdMs = hl.created_at ? new Date(hl.created_at).getTime() : Date.now();
          const schedStartMs = hl.scheduled_start_at ? new Date(hl.scheduled_start_at).getTime() : NaN;
          const startMs =
            !Number.isNaN(schedStartMs) && schedStartMs > 0
              ? Math.max(createdMs, schedStartMs)
              : Number.isNaN(createdMs)
              ? Date.now()
              : createdMs;
          const explicitEndRaw = hl.expires_at || hl.scheduled_end_at;
          const explicitEndMs = explicitEndRaw ? new Date(explicitEndRaw).getTime() : NaN;
          const baseExpiryMs = Math.max(
            Date.now(),
            !Number.isNaN(explicitEndMs) ? explicitEndMs : 0,
            startMs + currentDays * 86_400_000
          );

          const hlBoostPaid = Number(paidAmount ?? expectedAmount ?? 0);
          const hlUpdate: Record<string, any> = {
            is_paused: false,
            daily_retarget_cap: nextRetargetCap,
            total_cost: Number((Number(hl.total_cost || 0) + hlBoostPaid).toFixed(2)),
            is_boosted: true,
            boosted_amount: Number((Number(hl.boosted_amount || 0) + hlBoostPaid).toFixed(2)),
            boosted_at: new Date().toISOString(),
          };
          if (addedDays > 0) {
            const nextDays = Math.min(90, currentDays + addedDays);
            hlUpdate.campaign_days = nextDays;
            const nextEndIso = new Date(baseExpiryMs + addedDays * 86_400_000).toISOString();
            hlUpdate.expires_at = nextEndIso;
            hlUpdate.scheduled_end_at = nextEndIso;
          } else if (!hl.expires_at) {
            hlUpdate.expires_at = new Date(baseExpiryMs).toISOString();
          }
          if (effectiveRate > hlFloorNgn || hl.is_bidded) {
            hlUpdate.bid_price = Math.max(Number(hl.bid_price || 0), effectiveRate);
            hlUpdate.is_bidded = effectiveRate > hlFloorNgn || Boolean(hl.is_bidded);
          }
          if (country !== undefined) hlUpdate.country = country;
          if (state !== undefined) hlUpdate.state = state;
          if (province !== undefined) hlUpdate.province = province;
          if (interest) hlUpdate.interest = Array.isArray(interest) ? interest[0] : interest;

          await Promise.all([
            supabaseAdmin.from("news").update(hlUpdate).eq("id", ad_id).eq("user_email", user_email),
            supabaseAdmin.from("newsactive").update(hlUpdate).eq("id", ad_id).eq("user_email", user_email),
          ]);
          const { invalidateAllHighlights } = await import("@/lib/utils/cache");
          await invalidateAllHighlights().catch(() => {});
        }
      }

      await sendIdempotentNotification(
        user_email,
        type === "boost_highlight" ? "Highlight Boosted" : "Campaign Boosted",
        `Priority boost active at ₦${Number(cost_per_impression || 15).toLocaleString()}.`
      );
    }
  } else if (type === "ad") {
    const adData = mergedMetadata.adData as Record<string, unknown> | undefined;
    if (!adData) {
      throw new Error("Ad data missing from payment metadata");
    }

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
    const cleanOwnerEmail = String(user_email || "").toLowerCase().trim();
    await supabaseAdmin.from("addsactive").delete().eq("id", adData.id).eq("user_email", cleanOwnerEmail);

    if (adData.isAiContent || adData.is_ai_content) {
      try {
        await supabaseAdmin.from("adds").update({
          is_ai_content: true,
        }).eq("id", adData.id).eq("user_email", cleanOwnerEmail);
      } catch {}
    }

    // If ad is bidded, record in bidded_ads table and Redis ZSET for instant priority auction inclusion
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId: String(adData.id),
        userEmail: user_email,
        adType: adData.adType as string,
        industry: adData.industry,
        costPerImpression: effectiveRate as number,
        bidPrice,
        isBidded,
        isAdminPost: Boolean(adData.isAdminPost),
      },
      { redis: redisConnection }
    );

    // Insert user notification
    await sendIdempotentNotification(
      user_email,
      "Ad Submitted",
      `Your ad (${adData.impressions} attentions) is in review.`
    );
  }

  // 3. Update the payment record status in DB
  const { error: updateError } = await supabaseAdmin
    .from("payments")
    .update({ status: "success" })
    .eq("reference", reference);

  if (updateError) {
    console.error("❌ Error updating payment record status to success:", updateError);
    throw updateError;
  }
  completedSuccessfully = true;

  // 4. Invalidate cached profile, user campaigns, statement payments, and monetize status in Redis
  try {
    const { invalidateCachedProfile, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    const emailKey = String(user_email).toLowerCase().trim();
    await Promise.all([
      invalidateCachedProfile(emailKey),
      invalidateCachedUserCampaigns(emailKey).catch(() => {}),
      redisConnection.incr(`statement:ver:${emailKey}`).catch(() => {}),
      redisConnection.del(`statement:payments:${emailKey}`, `statement:all:${emailKey}`).catch(() => {}),
    ]);
  } catch (cacheErr) {
    console.warn("⚠️ Cache invalidation notice in processPayment:", cacheErr);
  }

  console.log(`✅ Payment successfully recorded and business actions completed for: ${reference}`);
  return { success: true };
  } finally {
    if (claimedByWorker && !completedSuccessfully) {
      try {
        await supabaseAdmin
          .from("payments")
          .update({ status: "pending" })
          .eq("reference", reference)
          .eq("status", "processing");
      } catch {}
    }
    await redisConnection.del(procLockKey).catch(() => {});
  }
}
