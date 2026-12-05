import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import { purgeStorageMedia } from "../utils/storageCleaner";
import { dispatchFeedDropWebhook, dispatchNotificationWebhook } from "../webhookDispatcher";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import {
  ALLOWED_AD_EDIT_FIELDS,
  ALLOWED_DIRECT_AD_FIELDS,
  hasAdminScriptInjection,
  invalidateAdminCampaignCache,
  normalizeAdminAdRecord,
  normalizeAdminPostStyle,
  pickAllowedFields,
  sanitizeAdminBrandName,
  sanitizeAdminExternalUrl,
  validateAndNormalizeAdminPoll,
} from "./adminCampaignShared";
import {
  parseTargetEmailsInput,
  sanitizeBehavioralSegments,
} from "../targeting/behavioralSegments";

const MIGRATION_NEW_AD_COLUMNS = [
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "poll_question",
  "poll_options",
  "poll_vote_counts",
  "poll_total_votes",
  "clicks_poll",
  "target_behavior_segments",
  "target_user_emails",
] as const;

function isUndefinedColumnError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || err.details || "");
  return err.code === "42703" || msg.includes("does not exist") || msg.includes("schema cache");
}

async function syncActiveAdBiddedState(adId: string, activeAd: any | null): Promise<void> {
  if (!adId) return;
  if (
    activeAd &&
    !activeAd.is_paused &&
    !activeAd.completed_at &&
    activeAd.is_bidded &&
    Number(activeAd.bid_price || activeAd.cost_per_impression || 0) > 0
  ) {
    await syncBiddedAdActivation(
      supabaseAdmin,
      {
        adId,
        userEmail: activeAd.user_email,
        adType: activeAd.ad_type,
        industry: activeAd.industry,
        costPerImpression: activeAd.cost_per_impression,
        bidPrice: activeAd.bid_price,
        isBidded: activeAd.is_bidded,
        isAdminPost: activeAd.is_admin_post,
      },
      { redis: redisConnection, isRedisReady }
    );
    return;
  }
  await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
}

export async function handleAdminAdCampaignAction(
  action: string,
  adminEmail: string,
  now: string,
  id?: string,
  payload?: Record<string, any>
): Promise<NextResponse> {
  if (action === "approve_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const { data: pendingAd, error: fetchErr } = await supabaseAdmin
      .from("adds")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr || !pendingAd) {
      return NextResponse.json({ error: "Ad not found in pending review queue" }, { status: 404 });
    }

    if (pendingAd.admin_statement?.startsWith("APPROVED:") || pendingAd.status === "approved") {
      return NextResponse.json({
        success: true,
        message: "Ad campaign has already been approved and is awaiting payment.",
      });
    }

    const { data: activeAd } = await supabaseAdmin
      .from("addsactive")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    const isDeliveringActive = !!activeAd;
    const isBudgetIncreased =
      pendingAd.payment_status === "unpaid" &&
      Number(pendingAd.total_cost || 0) > Number(activeAd?.total_cost || 0);

    if (isDeliveringActive && !isBudgetIncreased) {
      const updatedFields = pickAllowedFields(pendingAd, ALLOWED_AD_EDIT_FIELDS);
      const { data: updatedActiveAd, error: updateActiveErr } = await supabaseAdmin
        .from("addsactive")
        .update(updatedFields)
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (updateActiveErr) throw updateActiveErr;

      await syncActiveAdBiddedState(id, updatedActiveAd);
      await supabaseAdmin.from("adds").delete().eq("id", id);

      const notifRow = {
        user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
        title: "Ad Edit Live",
        message: "Your ad edit was approved and applied to your live campaign.",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingAd.user_email);
      return NextResponse.json({
        success: true,
        message: "Active ad edit approved! Applied directly to live campaign without requiring payment.",
      });
    }

    const advertiserEmail = String(pendingAd.user_email || "").toLowerCase().trim();
    if (advertiserEmail) {
      const { data: existingQueue } = await supabaseAdmin
        .from("adds")
        .select("id, admin_statement, completed_at")
        .eq("user_email", advertiserEmail)
        .is("completed_at", null);
      const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
      const queueState = evaluateCampaignQueueLimits(existingQueue, "ad", id);
      if (!queueState.canApproveMore) {
        return NextResponse.json(
          {
            error:
              "Advertiser already has 2 approved unpaid ads awaiting payment. They must pay or delete one before another can be approved.",
          },
          { status: 400 }
        );
      }
    }

    const approvedStatement = `APPROVED:${now}`;
    await supabaseAdmin
      .from("adds")
      .update({
        admin_statement: approvedStatement,
        is_paused: false,
      })
      .eq("id", id);

    const notifRow = {
      user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
      title: "Ad Approved",
      message: "Your ad is approved! Complete payment in My Ads within 3 days to go live.",
    };
    await supabaseAdmin.from("notifications").insert([notifRow]);
    await invalidateUserNotificationCaches(notifRow.user_email);
    dispatchNotificationWebhook(notifRow).catch(() => {});

    await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingAd.user_email);
    return NextResponse.json({
      success: true,
      message: "Ad campaign approved! Advertiser has 3 days to publish and pay.",
    });
  }

  if (action === "reject_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const { data: adToReject } = await supabaseAdmin
      .from("adds")
      .select("user_email, total_cost, ad_media, ad_media_url")
      .eq("id", id)
      .maybeSingle();

    if (!adToReject) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    const feedbackReason = payload?.statement || payload?.reason || "Did not meet advertising guidelines.";
    const rejectStatement = `REJECTED:${feedbackReason}`;

    await supabaseAdmin
      .from("adds")
      .update({
        admin_statement: rejectStatement,
        is_paused: true,
      })
      .eq("id", id);

    const rejectNotif = {
      user_email: String(adToReject.user_email || "").toLowerCase().trim(),
      title: "Ad Revision Requested",
      message: `Admin feedback: "${feedbackReason}". Please visit My Ads to edit and re-submit your campaign.`,
    };
    await supabaseAdmin.from("notifications").insert([rejectNotif]);
    await invalidateUserNotificationCaches(rejectNotif.user_email);
    dispatchNotificationWebhook(rejectNotif).catch(() => {});

    await invalidateAdminCampaignCache(adminEmail, action, id, feedbackReason, payload, adToReject.user_email);
    return NextResponse.json({ success: true, message: "Feedback dropped. Advertiser can now review and adjust the campaign." });
  }

  if (action === "pause_ad" || action === "resume_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const isPaused = action === "pause_ad";
    const activeUpdateData: Record<string, any> = { is_paused: isPaused };
    const pendingUpdateData: Record<string, any> = { is_paused: isPaused };

    if (isPaused) {
      if (payload?.statement !== undefined && payload?.statement !== null) {
        const cleanStmt = String(payload.statement).trim() || null;
        activeUpdateData.admin_statement = cleanStmt;
        pendingUpdateData.admin_statement = cleanStmt;
      }
    } else {
      activeUpdateData.admin_statement = null;

      const { data: existingPending } = await supabaseAdmin
        .from("adds")
        .select("admin_statement")
        .eq("id", id)
        .maybeSingle();

      const pendingStmt = String(existingPending?.admin_statement || "").trim();
      if (
        pendingStmt &&
        !pendingStmt.startsWith("APPROVED:") &&
        !pendingStmt.startsWith("REJECTED:") &&
        !pendingStmt.toLowerCase().startsWith("status:")
      ) {
        pendingUpdateData.admin_statement = null;
      }
    }

    const [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(activeUpdateData).eq("id", id).select("*").maybeSingle(),
      supabaseAdmin.from("adds").update(pendingUpdateData).eq("id", id).select("user_email").maybeSingle(),
    ]);

    if (isPaused) {
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id).then(() => {}, () => {});
    } else if (activeRes?.data) {
      await syncActiveAdBiddedState(id, activeRes.data);
      dispatchFeedDropWebhook(activeRes.data).catch(() => {});
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
      payload,
      targetEmail
    );
    return NextResponse.json({
      success: true,
      is_paused: isPaused,
      ad: activeRes?.data ? normalizeAdminAdRecord(activeRes.data) : null,
      message: `Ad campaign ${isPaused ? "paused" : "resumed"} successfully.`,
    });
  }

  if (action === "deactivate_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const updateData: Record<string, any> = {
      completed_at: now,
      is_paused: true,
    };
    if (payload?.statement) {
      updateData.admin_statement = String(payload.statement);
    }

    const [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(updateData).eq("id", id).select("user_email").maybeSingle(),
      supabaseAdmin.from("adds").update(updateData).eq("id", id).select("user_email").maybeSingle(),
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
    ]);

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
      payload,
      targetEmail
    );
    return NextResponse.json({ success: true, message: "Ad campaign deactivated successfully." });
  }

  if (action === "delete_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const [{ data: activeAd }, { data: pendingAd }] = await Promise.all([
      supabaseAdmin.from("addsactive").select("ad_media, ad_media_url, user_email").eq("id", id).maybeSingle(),
      supabaseAdmin.from("adds").select("ad_media, ad_media_url, user_email").eq("id", id).maybeSingle(),
    ]);

    const targetEmail = activeAd?.user_email || pendingAd?.user_email;
    const mediaUrls = activeAd?.ad_media || activeAd?.ad_media_url || pendingAd?.ad_media || pendingAd?.ad_media_url;
    if (mediaUrls) {
      await purgeStorageMedia(mediaUrls, "ad-media").catch(() => {});
    }

    await Promise.allSettled([
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
      supabaseAdmin.from("ad_reports").delete().eq("ad_id", id),
      supabaseAdmin.from("blocked_ads").delete().eq("ad_id", id),
      supabaseAdmin.from("completed_ads").delete().eq("id", id),
      supabaseAdmin.from("addscompleted").delete().eq("id", id),
    ]);

    const [delActive, delPending] = await Promise.all([
      supabaseAdmin.from("addsactive").delete().eq("id", id),
      supabaseAdmin.from("adds").delete().eq("id", id),
    ]);

    if (delActive.error && delPending.error) {
      console.error("❌ Error deleting ad:", delActive.error, delPending.error);
      return NextResponse.json({ error: "Failed to delete ad campaign" }, { status: 500 });
    }

    await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, targetEmail);
    return NextResponse.json({ success: true, message: "Ad campaign deleted permanently." });
  }

  if (action === "save_ad_edit") {
    if (!id || !payload) return NextResponse.json({ error: "Ad ID and payload are required" }, { status: 400 });

    const normalizedEditPayload: Record<string, any> = { ...payload };

    if (normalizedEditPayload.post_style !== undefined) {
      normalizedEditPayload.post_style = normalizeAdminPostStyle(
        normalizedEditPayload.post_style,
        "standard"
      );
    }

    if (normalizedEditPayload.custom_brand_name !== undefined) {
      const brand = sanitizeAdminBrandName(normalizedEditPayload.custom_brand_name);
      normalizedEditPayload.custom_brand_name = brand;
      normalizedEditPayload.custom_sponsor_name = brand;
    }

    if (normalizedEditPayload.custom_logo_url !== undefined) {
      const logoRes = sanitizeAdminExternalUrl(
        normalizedEditPayload.custom_logo_url,
        "Custom Logo URL"
      );
      if (!logoRes.ok) {
        return NextResponse.json({ error: logoRes.error }, { status: 400 });
      }
      normalizedEditPayload.custom_logo_url = logoRes.url;
      normalizedEditPayload.custom_sponsor_logo = logoRes.url;
    }

    for (const [urlKey, label] of [
      ["action_website", "Website URL"],
      ["action_ios", "iOS App URL"],
      ["action_android", "Android App URL"],
      ["action_watch_now", "Video URL"],
      ["product_cta_link", "Product CTA URL"],
    ] as const) {
      if (normalizedEditPayload[urlKey] !== undefined) {
        const res = sanitizeAdminExternalUrl(normalizedEditPayload[urlKey], label);
        if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
        normalizedEditPayload[urlKey] = res.url;
      }
    }

    if (
      normalizedEditPayload.poll_options !== undefined ||
      normalizedEditPayload.poll_question !== undefined
    ) {
      const pollCheck = validateAndNormalizeAdminPoll({
        adActionButtons: normalizedEditPayload.ad_action_buttons,
        pollQuestion: normalizedEditPayload.poll_question,
        pollOptions: normalizedEditPayload.poll_options,
      });
      if (!pollCheck.ok) {
        return NextResponse.json({ error: pollCheck.error }, { status: 400 });
      }
      normalizedEditPayload.poll_question = pollCheck.poll_question;
      normalizedEditPayload.poll_options = pollCheck.poll_options;
    }

    if (normalizedEditPayload.post_style === "plain") {
      normalizedEditPayload.ad_action_buttons = [];
      normalizedEditPayload.action_phone = null;
      normalizedEditPayload.action_whatsapp = null;
      normalizedEditPayload.action_website = null;
      normalizedEditPayload.action_email = null;
      normalizedEditPayload.action_ios = null;
      normalizedEditPayload.action_android = null;
      normalizedEditPayload.action_watch_now = null;
      normalizedEditPayload.product_cta_type = null;
      normalizedEditPayload.product_cta_link = null;
      normalizedEditPayload.product_name = null;
      normalizedEditPayload.product_price = null;
      normalizedEditPayload.poll_question = null;
      normalizedEditPayload.poll_options = [];
      normalizedEditPayload.custom_brand_name = null;
      normalizedEditPayload.custom_logo_url = null;
      normalizedEditPayload.custom_sponsor_name = null;
      normalizedEditPayload.custom_sponsor_handle = null;
      normalizedEditPayload.custom_sponsor_logo = null;
    }

    const fieldsToUpdate = pickAllowedFields(normalizedEditPayload, ALLOWED_AD_EDIT_FIELDS);
    if (Object.keys(fieldsToUpdate).length === 0) {
      return NextResponse.json({ error: "No valid editable ad fields provided" }, { status: 400 });
    }

    let [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(fieldsToUpdate).eq("id", id).select("*").maybeSingle(),
      supabaseAdmin.from("adds").update(fieldsToUpdate).eq("id", id).select("user_email").maybeSingle(),
    ]);

    if (activeRes.error && isUndefinedColumnError(activeRes.error)) {
      const fallbackFields = { ...fieldsToUpdate };
      for (const col of MIGRATION_NEW_AD_COLUMNS) delete fallbackFields[col];
      if (Object.keys(fallbackFields).length > 0) {
        [activeRes, pendingRes] = await Promise.all([
          supabaseAdmin.from("addsactive").update(fallbackFields).eq("id", id).select("*").maybeSingle(),
          supabaseAdmin.from("adds").update(fallbackFields).eq("id", id).select("user_email").maybeSingle(),
        ]);
      }
    }

    if (activeRes.error && pendingRes.error) {
      console.error("❌ Error updating ad:", activeRes.error, pendingRes.error);
      return NextResponse.json(
        { error: "Failed to update ad campaign" },
        { status: 500 }
      );
    }

    if (activeRes?.data) {
      await syncActiveAdBiddedState(id, activeRes.data);
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
      fieldsToUpdate,
      targetEmail
    );
    return NextResponse.json({ success: true, message: "Ad details updated successfully." });
  }

  if (action === "direct_post_ad") {
    if (!payload) return NextResponse.json({ error: "Payload is required" }, { status: 400 });

    const postStyle = normalizeAdminPostStyle(
      payload.post_style ?? payload.postStyle,
      "branded"
    );
    const adContent = String(
      payload.ad_content ?? payload.content ?? payload.headline ?? ""
    ).trim();

    if (adContent.length < 3) {
      return NextResponse.json(
        { error: "Ad content must be at least 3 characters." },
        { status: 400 }
      );
    }
    if (adContent.length > 15_000) {
      return NextResponse.json(
        { error: "Ad content cannot exceed 15,000 characters." },
        { status: 400 }
      );
    }
    if (hasAdminScriptInjection(adContent)) {
      return NextResponse.json(
        { error: "Ad content contains disallowed script or HTML tags." },
        { status: 400 }
      );
    }

    const safeImpressions = Math.min(
      50_000_000,
      Math.max(10, Math.floor(Number(payload.impressions ?? 1000) || 1000))
    );
    const safeCampaignDays = Math.min(
      365,
      Math.max(1, Math.floor(Number(payload.campaign_days ?? payload.campaignDays ?? 5) || 5))
    );
    const safeFreqCap = Math.min(
      1000,
      Math.max(1, Math.floor(Number(payload.user_frequency_cap ?? payload.userFrequencyCap ?? 1) || 1))
    );
    const safeDailyCap = Math.ceil(safeImpressions / Math.max(1, safeCampaignDays));

    const mediaVal = payload.ad_media ?? payload.media_url ?? payload.ad_media_url ?? null;
    const rawTargetSegs = payload.target_behavior_segments ?? payload.targetBehaviorSegments;
    const rawTargetEmails = payload.target_user_emails ?? payload.targetUserEmails;
    const cleanTargetSegs = sanitizeBehavioralSegments(rawTargetSegs);
    const cleanTargetEmails = parseTargetEmailsInput(rawTargetEmails);

    const normalizedInput: Record<string, any> = {
      ...payload,
      ad_content: adContent,
      ad_type: String(payload.ad_type ?? payload.adType ?? "business").trim() || "business",
      ad_media_type: String(payload.ad_media_type ?? payload.adMediaType ?? (mediaVal ? "image" : "text")),
      ad_media: mediaVal,
      ad_media_url: payload.ad_media_url ?? payload.media_url ?? mediaVal,
      impressions: safeImpressions,
      campaign_days: safeCampaignDays,
      daily_impression_cap: safeDailyCap,
      daily_impression_count: 0,
      user_frequency_cap: safeFreqCap,
      post_style: postStyle,
      target_behavior_segments: cleanTargetSegs.length > 0 ? cleanTargetSegs : null,
      target_user_emails: cleanTargetEmails.length > 0 ? cleanTargetEmails : null,
    };

    if (postStyle === "plain") {
      // Plain Announcement: strictly zero CTAs, zero logo, zero brand/username, zero poll, zero earn
      normalizedInput.ad_action_buttons = [];
      normalizedInput.action_phone = null;
      normalizedInput.action_whatsapp = null;
      normalizedInput.action_website = null;
      normalizedInput.action_email = null;
      normalizedInput.action_ios = null;
      normalizedInput.action_android = null;
      normalizedInput.action_watch_now = null;
      normalizedInput.product_name = null;
      normalizedInput.product_price = null;
      normalizedInput.product_cta_type = null;
      normalizedInput.product_cta_link = null;
      normalizedInput.poll_question = null;
      normalizedInput.poll_options = [];
      normalizedInput.poll_vote_counts = [];
      normalizedInput.poll_total_votes = 0;
      normalizedInput.clicks_poll = 0;
      normalizedInput.custom_brand_name = null;
      normalizedInput.custom_logo_url = null;
      normalizedInput.custom_sponsor_name = null;
      normalizedInput.custom_sponsor_handle = null;
      normalizedInput.custom_sponsor_logo = null;
    } else {
      // Branded Platform Ad: full CTAs, links, Poll (2..5 options), Custom Brand Name + Custom Logo, zero earn
      const websiteRes = sanitizeAdminExternalUrl(
        payload.action_website ?? payload.cta_link ?? null,
        "Website URL"
      );
      if (!websiteRes.ok) return NextResponse.json({ error: websiteRes.error }, { status: 400 });

      const iosRes = sanitizeAdminExternalUrl(payload.action_ios ?? null, "iOS App URL");
      if (!iosRes.ok) return NextResponse.json({ error: iosRes.error }, { status: 400 });

      const androidRes = sanitizeAdminExternalUrl(payload.action_android ?? null, "Android App URL");
      if (!androidRes.ok) return NextResponse.json({ error: androidRes.error }, { status: 400 });

      const watchNowRes = sanitizeAdminExternalUrl(payload.action_watch_now ?? null, "Watch Now URL");
      if (!watchNowRes.ok) return NextResponse.json({ error: watchNowRes.error }, { status: 400 });

      const productLinkRes = sanitizeAdminExternalUrl(
        payload.product_cta_link ?? null,
        "Product CTA URL"
      );
      if (!productLinkRes.ok) return NextResponse.json({ error: productLinkRes.error }, { status: 400 });

      const logoRes = sanitizeAdminExternalUrl(
        payload.custom_logo_url ?? payload.customLogoUrl ?? payload.custom_sponsor_logo ?? null,
        "Custom Logo URL"
      );
      if (!logoRes.ok) return NextResponse.json({ error: logoRes.error }, { status: 400 });

      const pollCheck = validateAndNormalizeAdminPoll({
        enablePoll: payload.enable_poll ?? payload.enablePoll,
        adActionButtons: payload.ad_action_buttons ?? payload.adActionButtons,
        pollQuestion: payload.poll_question ?? payload.pollQuestion,
        pollOptions: payload.poll_options ?? payload.pollOptions,
      });
      if (!pollCheck.ok) {
        return NextResponse.json({ error: pollCheck.error }, { status: 400 });
      }

      const customBrandName = sanitizeAdminBrandName(
        payload.custom_brand_name ?? payload.customBrandName ?? payload.custom_sponsor_name
      );

      const actionPhone = payload.action_phone ? String(payload.action_phone).trim() || null : null;
      const actionWhatsapp = payload.action_whatsapp
        ? String(payload.action_whatsapp).trim() || null
        : null;
      const actionEmail = payload.action_email ? String(payload.action_email).trim() || null : null;

      const requestedButtons = Array.isArray(payload.ad_action_buttons)
        ? payload.ad_action_buttons.map((b: any) => String(b || "").trim().toLowerCase()).filter(Boolean)
        : [];
      const buttonSet = new Set<string>(requestedButtons);
      if (actionPhone) buttonSet.add("phone");
      if (actionWhatsapp) buttonSet.add("whatsapp");
      if (websiteRes.url) buttonSet.add("website");
      if (actionEmail) buttonSet.add("email");
      if (iosRes.url) buttonSet.add("ios");
      if (androidRes.url) buttonSet.add("android");
      if (watchNowRes.url) buttonSet.add("watch_now");
      if (pollCheck.hasPoll) buttonSet.add("poll");
      else buttonSet.delete("poll");

      normalizedInput.ad_action_buttons = Array.from(buttonSet);
      normalizedInput.action_phone = actionPhone;
      normalizedInput.action_whatsapp = actionWhatsapp;
      normalizedInput.action_website = websiteRes.url;
      normalizedInput.action_email = actionEmail;
      normalizedInput.action_ios = iosRes.url;
      normalizedInput.action_android = androidRes.url;
      normalizedInput.action_watch_now = watchNowRes.url;
      normalizedInput.product_cta_link = productLinkRes.url;
      normalizedInput.product_cta_type = productLinkRes.url
        ? String(payload.product_cta_type || "buy_now").trim()
        : null;
      normalizedInput.product_name = payload.product_name
        ? String(payload.product_name).trim().slice(0, 80) || null
        : null;
      normalizedInput.product_price =
        payload.product_price !== undefined &&
        payload.product_price !== null &&
        String(payload.product_price).trim() !== ""
          ? Number(payload.product_price) || null
          : null;
      normalizedInput.poll_question = pollCheck.poll_question;
      normalizedInput.poll_options = pollCheck.poll_options;
      normalizedInput.poll_vote_counts = pollCheck.poll_vote_counts;
      normalizedInput.poll_total_votes = 0;
      normalizedInput.clicks_poll = 0;
      normalizedInput.custom_brand_name = customBrandName;
      normalizedInput.custom_logo_url = logoRes.url;
      normalizedInput.custom_sponsor_name = customBrandName;
      normalizedInput.custom_sponsor_handle = payload.custom_sponsor_handle
        ? String(payload.custom_sponsor_handle).trim().replace(/^@+/, "") || null
        : null;
      normalizedInput.custom_sponsor_logo = logoRes.url;
    }

    const cleanAd = pickAllowedFields(normalizedInput, ALLOWED_DIRECT_AD_FIELDS);
    cleanAd.user_email = String(cleanAd.user_email || adminEmail).toLowerCase().trim();

    const adRecord: Record<string, any> = {
      ...cleanAd,
      cost_per_impression: 0,
      total_cost: 0,
      impression_count: 0,
      seen_users: [],
      is_paused: false,
      is_admin_post: true,
      created_at: now,
    };

    let { data: insertedRows, error: directAdErr } = await supabaseAdmin
      .from("addsactive")
      .insert([adRecord])
      .select("*");

    if (directAdErr && isUndefinedColumnError(directAdErr)) {
      const legacyRecord = { ...adRecord };
      for (const col of MIGRATION_NEW_AD_COLUMNS) delete legacyRecord[col];
      const retryRes = await supabaseAdmin
        .from("addsactive")
        .insert([legacyRecord])
        .select("*");
      insertedRows = retryRes.data;
      directAdErr = retryRes.error;
    }

    if (directAdErr) throw directAdErr;

    const publishedAd = normalizeAdminAdRecord({
      ...adRecord,
      ...(insertedRows?.[0] || {}),
    });
    dispatchFeedDropWebhook(publishedAd).catch(() => {});

    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      publishedAd?.id || id,
      payload?.statement || payload?.reason,
      cleanAd,
      cleanAd.user_email
    );
    return NextResponse.json({
      success: true,
      ad: publishedAd,
      message:
        postStyle === "plain"
          ? "Plain announcement published directly to active feed!"
          : "Branded platform ad published directly to active feed!",
    });
  }

  return NextResponse.json({ error: "Unhandled ad action" }, { status: 400 });
}
