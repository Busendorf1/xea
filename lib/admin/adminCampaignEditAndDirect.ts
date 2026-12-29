import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import { dispatchFeedDropWebhook } from "../webhookDispatcher";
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
import { validatePhoneNumberInput } from "../utils/phoneFormat";
import {
  AUTO_BROADEN_REQUIRED_MESSAGE,
  isAutoBroadenDeclined,
  normalizeSavedAudienceSpec,
} from "../ads/savedAudience";
import { invalidateActiveRetargetAdvertisersCache } from "../ads/savedAudienceServer";
import { resolveUserIdByEmail } from "../auth/userIdResolver";

const MIGRATION_NEW_AD_COLUMNS = [
  "allow_bookmark",
  "retarget_spec",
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

const ADMIN_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validateAdminActionEmail(
  raw: unknown
): { ok: true; email: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, email: null };
  const trimmed = String(raw).trim();
  if (!trimmed) return { ok: true, email: null };
  if (hasAdminScriptInjection(trimmed)) {
    return { ok: false, error: "Action email contains disallowed script tags." };
  }
  if (trimmed.length > 254 || !ADMIN_EMAIL_RE.test(trimmed)) {
    return { ok: false, error: "Action email must be a valid email address." };
  }
  return { ok: true, email: trimmed.toLowerCase() };
}

function checkTextFieldsForScriptInjection(
  fields: ReadonlyArray<readonly [unknown, string]>
): string | null {
  for (const [val, label] of fields) {
    if (typeof val === "string" && hasAdminScriptInjection(val)) {
      return `${label} contains disallowed script or HTML tags.`;
    }
  }
  return null;
}

function checkPollOptionsForScriptInjection(rawOptions: unknown): string | null {
  let options: unknown[] = [];
  if (Array.isArray(rawOptions)) {
    options = rawOptions;
  } else if (typeof rawOptions === "string" && rawOptions.trim()) {
    try {
      const parsed = JSON.parse(rawOptions);
      if (Array.isArray(parsed)) options = parsed;
    } catch {
      return null;
    }
  }
  for (const opt of options) {
    if (typeof opt === "string" && hasAdminScriptInjection(opt)) {
      return "Poll options contain disallowed script or HTML tags.";
    }
  }
  return null;
}

export function isUndefinedColumnError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || err.details || "");
  return err.code === "42703" || msg.includes("does not exist") || msg.includes("schema cache");
}

export async function syncActiveAdBiddedState(adId: string, activeAd: any | null): Promise<void> {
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

function validateScheduledDateRange(
  rawStart: unknown,
  rawEnd: unknown
):
  | {
      ok: true;
      hasStart: boolean;
      hasEnd: boolean;
      startIso: string | null;
      endIso: string | null;
    }
  | { ok: false; error: string } {
  const hasStart = rawStart !== undefined;
  const hasEnd = rawEnd !== undefined;
  let startIso: string | null = null;
  if (hasStart && rawStart !== null && String(rawStart).trim() !== "") {
    const startMs = Date.parse(String(rawStart));
    if (!Number.isFinite(startMs)) {
      return { ok: false, error: "scheduled_start_at must be a valid date/time." };
    }
    startIso = new Date(startMs).toISOString();
  }
  let endIso: string | null = null;
  if (hasEnd && rawEnd !== null && String(rawEnd).trim() !== "") {
    const endMs = Date.parse(String(rawEnd));
    if (!Number.isFinite(endMs)) {
      return { ok: false, error: "scheduled_end_at must be a valid date/time." };
    }
    endIso = new Date(endMs).toISOString();
  }
  if (startIso && endIso && endIso <= startIso) {
    return { ok: false, error: "scheduled_end_at must be after scheduled_start_at." };
  }
  return { ok: true, hasStart, hasEnd, startIso, endIso };
}

export async function handleSaveAdEdit(
  adminEmail: string,
  id?: string,
  payload?: Record<string, any>
): Promise<NextResponse> {
  if (!id || !payload) {
    return NextResponse.json({ error: "Ad ID and payload are required" }, { status: 400 });
  }

  const normalizedEditPayload: Record<string, any> = { ...payload };

  const editScriptErr =
    checkTextFieldsForScriptInjection([
      [normalizedEditPayload.ad_content, "Ad content"],
      [normalizedEditPayload.product_name, "Product name"],
      [normalizedEditPayload.custom_brand_name, "Custom brand name"],
      [normalizedEditPayload.custom_sponsor_name, "Custom sponsor name"],
      [normalizedEditPayload.custom_sponsor_handle, "Custom sponsor handle"],
      [normalizedEditPayload.poll_question, "Poll question"],
      [normalizedEditPayload.admin_statement, "Admin statement"],
    ]) || checkPollOptionsForScriptInjection(normalizedEditPayload.poll_options);
  if (editScriptErr) {
    return NextResponse.json({ error: editScriptErr }, { status: 400 });
  }

  if (normalizedEditPayload.impressions !== undefined && normalizedEditPayload.impressions !== null) {
    const n = Number(normalizedEditPayload.impressions);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 10 || n > 50_000_000) {
      return NextResponse.json(
        { error: "Impressions must be an integer between 10 and 50,000,000." },
        { status: 400 }
      );
    }
  }
  if (normalizedEditPayload.campaign_days !== undefined && normalizedEditPayload.campaign_days !== null) {
    const n = Number(normalizedEditPayload.campaign_days);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 365) {
      return NextResponse.json(
        { error: "Campaign days must be an integer between 1 and 365." },
        { status: 400 }
      );
    }
  }
  if (
    normalizedEditPayload.daily_impression_cap !== undefined &&
    normalizedEditPayload.daily_impression_cap !== null
  ) {
    const n = Number(normalizedEditPayload.daily_impression_cap);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 50_000_000) {
      return NextResponse.json(
        { error: "Daily impression cap must be an integer between 1 and 50,000,000." },
        { status: 400 }
      );
    }
  }
  if (
    normalizedEditPayload.user_frequency_cap !== undefined &&
    normalizedEditPayload.user_frequency_cap !== null
  ) {
    const n = Number(normalizedEditPayload.user_frequency_cap);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1000) {
      return NextResponse.json(
        { error: "User frequency cap must be an integer between 1 and 1,000." },
        { status: 400 }
      );
    }
  }

  if (normalizedEditPayload.action_phone !== undefined) {
    const rawPhone = normalizedEditPayload.action_phone === null
      ? ""
      : String(normalizedEditPayload.action_phone).trim();
    if (!rawPhone) {
      normalizedEditPayload.action_phone = null;
    } else {
      const check = validatePhoneNumberInput(rawPhone, { label: "phone number" });
      if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
      normalizedEditPayload.action_phone = check.e164;
    }
  }

  if (normalizedEditPayload.action_whatsapp !== undefined) {
    const rawWa = normalizedEditPayload.action_whatsapp === null
      ? ""
      : String(normalizedEditPayload.action_whatsapp).trim();
    if (!rawWa) {
      normalizedEditPayload.action_whatsapp = null;
    } else {
      const check = validatePhoneNumberInput(rawWa, { label: "WhatsApp number" });
      if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
      normalizedEditPayload.action_whatsapp = check.e164;
    }
  }

  if (normalizedEditPayload.action_email !== undefined) {
    const emailRes = validateAdminActionEmail(normalizedEditPayload.action_email);
    if (!emailRes.ok) return NextResponse.json({ error: emailRes.error }, { status: 400 });
    normalizedEditPayload.action_email = emailRes.email;
  }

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

  if (normalizedEditPayload.custom_sponsor_name !== undefined && normalizedEditPayload.custom_brand_name === undefined) {
    const sponsorBrand = sanitizeAdminBrandName(
      normalizedEditPayload.custom_sponsor_name
    );
    normalizedEditPayload.custom_sponsor_name = sponsorBrand;
    normalizedEditPayload.custom_brand_name = sponsorBrand;
  }

  if (normalizedEditPayload.custom_sponsor_handle !== undefined) {
    normalizedEditPayload.custom_sponsor_handle = sanitizeAdminBrandName(
      normalizedEditPayload.custom_sponsor_handle
    );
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

  if (normalizedEditPayload.custom_sponsor_logo !== undefined && normalizedEditPayload.custom_logo_url === undefined) {
    const sponsorLogoRes = sanitizeAdminExternalUrl(
      normalizedEditPayload.custom_sponsor_logo,
      "Custom Sponsor Logo URL"
    );
    if (!sponsorLogoRes.ok) {
      return NextResponse.json({ error: sponsorLogoRes.error }, { status: 400 });
    }
    normalizedEditPayload.custom_sponsor_logo = sponsorLogoRes.url;
    normalizedEditPayload.custom_logo_url = sponsorLogoRes.url;
  }

  if (normalizedEditPayload.target_behavior_segments !== undefined) {
    const segs = sanitizeBehavioralSegments(normalizedEditPayload.target_behavior_segments);
    normalizedEditPayload.target_behavior_segments = segs.length > 0 ? segs : null;
  }

  if (normalizedEditPayload.target_user_emails !== undefined) {
    const emails = parseTargetEmailsInput(normalizedEditPayload.target_user_emails);
    normalizedEditPayload.target_user_emails = emails.length > 0 ? emails : null;
  }

  if (normalizedEditPayload.retarget_spec !== undefined) {
    if (normalizedEditPayload.retarget_spec === null) {
      normalizedEditPayload.retarget_spec = null;
    } else if (isAutoBroadenDeclined(normalizedEditPayload.retarget_spec)) {
      return NextResponse.json(
        { error: AUTO_BROADEN_REQUIRED_MESSAGE },
        { status: 400 }
      );
    } else {
      const [{ data: actOwner }, { data: pendOwner }] = await Promise.all([
        supabaseAdmin.from("addsactive").select("user_email").eq("id", id).maybeSingle(),
        supabaseAdmin.from("adds").select("user_email").eq("id", id).maybeSingle(),
      ]);
      const ownerEmail = String(actOwner?.user_email || pendOwner?.user_email || "").toLowerCase().trim();
      const ownerUuid = ownerEmail ? await resolveUserIdByEmail(ownerEmail).catch(() => null) : null;
      const normalizedSpec = normalizeSavedAudienceSpec(normalizedEditPayload.retarget_spec, {
        serverAdvertiserId: ownerUuid,
      });
      if (normalizedSpec && !normalizedSpec.advertiserId) {
        return NextResponse.json(
          { error: "Unable to resolve campaign owner for saved audience." },
          { status: 400 }
        );
      }
      normalizedEditPayload.retarget_spec = normalizedSpec;
    }
  }

  if (normalizedEditPayload.product_price !== undefined) {
    const rawPrice = normalizedEditPayload.product_price;
    if (
      rawPrice === null ||
      (typeof rawPrice === "string" && rawPrice.trim() === "")
    ) {
      normalizedEditPayload.product_price = null;
    } else if (typeof rawPrice === "boolean" || (typeof rawPrice !== "number" && typeof rawPrice !== "string")) {
      return NextResponse.json(
        { error: "Product price must be a non-negative number." },
        { status: 400 }
      );
    } else {
      const priceNum = Number(rawPrice);
      if (!Number.isFinite(priceNum) || priceNum < 0) {
        return NextResponse.json(
          { error: "Product price must be a non-negative number." },
          { status: 400 }
        );
      }
      normalizedEditPayload.product_price = priceNum;
    }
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

  if (
    normalizedEditPayload.scheduled_start_at !== undefined ||
    normalizedEditPayload.scheduled_end_at !== undefined
  ) {
    const schedCheck = validateScheduledDateRange(
      normalizedEditPayload.scheduled_start_at,
      normalizedEditPayload.scheduled_end_at
    );
    if (!schedCheck.ok) {
      return NextResponse.json({ error: schedCheck.error }, { status: 400 });
    }
    if (schedCheck.hasStart) normalizedEditPayload.scheduled_start_at = schedCheck.startIso;
    if (schedCheck.hasEnd) normalizedEditPayload.scheduled_end_at = schedCheck.endIso;
  }

  const fieldsToUpdate = pickAllowedFields(normalizedEditPayload, ALLOWED_AD_EDIT_FIELDS);
  if (Object.keys(fieldsToUpdate).length === 0) {
    return NextResponse.json({ error: "No valid editable ad fields provided" }, { status: 400 });
  }
  if (normalizedEditPayload.post_style === "plain" || normalizedEditPayload.post_style === "branded") {
    fieldsToUpdate.display_mutual_button = false;
  }

  let [activeRes, pendingRes] = await Promise.all([
    supabaseAdmin.from("addsactive").update(fieldsToUpdate).eq("id", id).select("*").maybeSingle(),
    supabaseAdmin.from("adds").update(fieldsToUpdate).eq("id", id).select("user_email").maybeSingle(),
  ]);

  if (
    (activeRes.error && isUndefinedColumnError(activeRes.error)) ||
    (pendingRes.error && isUndefinedColumnError(pendingRes.error))
  ) {
    if ("allow_bookmark" in fieldsToUpdate) {
      const withoutBookmarkFields = { ...fieldsToUpdate };
      delete withoutBookmarkFields.allow_bookmark;
      if (Object.keys(withoutBookmarkFields).length > 0) {
        [activeRes, pendingRes] = await Promise.all([
          supabaseAdmin.from("addsactive").update(withoutBookmarkFields).eq("id", id).select("*").maybeSingle(),
          supabaseAdmin.from("adds").update(withoutBookmarkFields).eq("id", id).select("user_email").maybeSingle(),
        ]);
      }
    }
    if (
      (activeRes.error && isUndefinedColumnError(activeRes.error)) ||
      (pendingRes.error && isUndefinedColumnError(pendingRes.error))
    ) {
      const fallbackFields = { ...fieldsToUpdate };
      for (const col of MIGRATION_NEW_AD_COLUMNS) delete fallbackFields[col];
      if (Object.keys(fallbackFields).length > 0) {
        [activeRes, pendingRes] = await Promise.all([
          supabaseAdmin.from("addsactive").update(fallbackFields).eq("id", id).select("*").maybeSingle(),
          supabaseAdmin.from("adds").update(fallbackFields).eq("id", id).select("user_email").maybeSingle(),
        ]);
      }
    }
  }

  if (activeRes.error || pendingRes.error) {
    console.error("❌ Error updating ad:", activeRes.error, pendingRes.error);
    return NextResponse.json({ error: "Failed to update ad campaign" }, { status: 500 });
  }

  if (!activeRes?.data && !pendingRes?.data) {
    return NextResponse.json({ error: "Ad not found" }, { status: 404 });
  }

  if (activeRes?.data) {
    if (activeRes.data.is_admin_post === true && activeRes.data.display_mutual_button === true) {
      await supabaseAdmin
        .from("addsactive")
        .update({ display_mutual_button: false })
        .eq("id", id)
        .then(() => {}, () => {});
    }
    if (
      fieldsToUpdate.retarget_spec !== undefined ||
      (activeRes.data.retarget_spec &&
        (fieldsToUpdate.is_paused !== undefined ||
          fieldsToUpdate.completed_at !== undefined ||
          fieldsToUpdate.admin_statement !== undefined))
    ) {
      invalidateActiveRetargetAdvertisersCache();
    }
    await syncActiveAdBiddedState(id, activeRes.data);
  }

  const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
  await invalidateAdminCampaignCache(
    adminEmail,
    "save_ad_edit",
    id,
    payload?.statement || payload?.reason,
    fieldsToUpdate,
    targetEmail
  );
  return NextResponse.json({ success: true, message: "Ad details updated successfully." });
}

export async function handleDirectPostAd(
  adminEmail: string,
  now: string,
  id?: string,
  payload?: Record<string, any>
): Promise<NextResponse> {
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
  const directScriptErr =
    checkTextFieldsForScriptInjection([
      [payload.product_name, "Product name"],
      [payload.custom_brand_name ?? payload.customBrandName ?? payload.custom_sponsor_name, "Custom brand name"],
      [payload.custom_sponsor_handle, "Custom sponsor handle"],
      [payload.poll_question ?? payload.pollQuestion, "Poll question"],
    ]) || checkPollOptionsForScriptInjection(payload.poll_options ?? payload.pollOptions);
  if (directScriptErr) {
    return NextResponse.json({ error: directScriptErr }, { status: 400 });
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

  const directSchedCheck = validateScheduledDateRange(
    payload.scheduled_start_at,
    payload.scheduled_end_at
  );
  if (!directSchedCheck.ok) {
    return NextResponse.json({ error: directSchedCheck.error }, { status: 400 });
  }
  const normalizedScheduledStart = directSchedCheck.startIso;
  const normalizedScheduledEnd = directSchedCheck.endIso;

  const rawDirectRetarget = payload.retarget_spec ?? payload.retargetSpec;
  let resolvedDirectRetarget = null;
  if (rawDirectRetarget !== undefined && rawDirectRetarget !== null) {
    if (isAutoBroadenDeclined(rawDirectRetarget)) {
      return NextResponse.json(
        { error: AUTO_BROADEN_REQUIRED_MESSAGE },
        { status: 400 }
      );
    }
    const directOwnerEmail = String(payload.user_email ?? payload.userEmail ?? "").toLowerCase().trim();
    const directOwnerUuid = directOwnerEmail
      ? await resolveUserIdByEmail(directOwnerEmail).catch(() => null)
      : null;
    const norm = normalizeSavedAudienceSpec(rawDirectRetarget, {
      serverAdvertiserId: directOwnerUuid,
    });
    if (norm && !norm.advertiserId) {
      return NextResponse.json(
        { error: "Unable to resolve campaign owner for saved audience." },
        { status: 400 }
      );
    }
    resolvedDirectRetarget = norm;
  }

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
    scheduled_start_at: normalizedScheduledStart,
    scheduled_end_at: normalizedScheduledEnd,
    target_behavior_segments: cleanTargetSegs.length > 0 ? cleanTargetSegs : null,
    target_user_emails: cleanTargetEmails.length > 0 ? cleanTargetEmails : null,
    ...(resolvedDirectRetarget ? { retarget_spec: resolvedDirectRetarget } : {}),
  };

  if (postStyle === "plain") {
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

    const rawActionPhone = payload.action_phone ? String(payload.action_phone).trim() : "";
    let actionPhone: string | null = null;
    if (rawActionPhone) {
      const check = validatePhoneNumberInput(rawActionPhone, { label: "phone number" });
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: 400 });
      }
      actionPhone = check.e164;
    }
    const rawActionWhatsapp = payload.action_whatsapp ? String(payload.action_whatsapp).trim() : "";
    let actionWhatsapp: string | null = null;
    if (rawActionWhatsapp) {
      const check = validatePhoneNumberInput(rawActionWhatsapp, { label: "WhatsApp number" });
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: 400 });
      }
      actionWhatsapp = check.e164;
    }
    const emailRes = validateAdminActionEmail(payload.action_email);
    if (!emailRes.ok) {
      return NextResponse.json({ error: emailRes.error }, { status: 400 });
    }
    const actionEmail = emailRes.email;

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
    const rawDirectPrice = payload.product_price;
    if (
      rawDirectPrice !== undefined &&
      rawDirectPrice !== null &&
      !(typeof rawDirectPrice === "string" && rawDirectPrice.trim() === "")
    ) {
      if (
        typeof rawDirectPrice === "boolean" ||
        (typeof rawDirectPrice !== "number" && typeof rawDirectPrice !== "string")
      ) {
        return NextResponse.json(
          { error: "Product price must be a non-negative number." },
          { status: 400 }
        );
      }
      const priceNum = Number(rawDirectPrice);
      if (!Number.isFinite(priceNum) || priceNum < 0) {
        return NextResponse.json(
          { error: "Product price must be a non-negative number." },
          { status: 400 }
        );
      }
      normalizedInput.product_price = priceNum;
    } else {
      normalizedInput.product_price = null;
    }
    normalizedInput.poll_question = pollCheck.poll_question;
    normalizedInput.poll_options = pollCheck.poll_options;
    normalizedInput.poll_vote_counts = pollCheck.poll_vote_counts;
    normalizedInput.poll_total_votes = 0;
    normalizedInput.clicks_poll = 0;
    normalizedInput.custom_brand_name = customBrandName;
    normalizedInput.custom_logo_url = logoRes.url;
    normalizedInput.custom_sponsor_name = customBrandName;
    normalizedInput.custom_sponsor_handle = sanitizeAdminBrandName(
      payload.custom_sponsor_handle
    );
    normalizedInput.custom_sponsor_logo = logoRes.url;
  }

  const cleanAd = pickAllowedFields(normalizedInput, ALLOWED_DIRECT_AD_FIELDS);
  // Security: always bind direct admin ad attribution to the authenticated admin
  cleanAd.user_email = adminEmail.toLowerCase().trim();

  const adRecord: Record<string, any> = {
    ...cleanAd,
    cost_per_impression: 0,
    total_cost: 0,
    impression_count: 0,
    seen_users: [],
    display_mutual_button: false,
    is_paused: false,
    is_admin_post: true,
    created_at: now,
  };

  let { data: insertedRows, error: directAdErr } = await supabaseAdmin
    .from("addsactive")
    .insert([adRecord])
    .select("*");

  if (directAdErr && isUndefinedColumnError(directAdErr) && "allow_bookmark" in adRecord) {
    const withoutBookmarkRecord = { ...adRecord };
    delete withoutBookmarkRecord.allow_bookmark;
    const retryBookmarkRes = await supabaseAdmin
      .from("addsactive")
      .insert([withoutBookmarkRecord])
      .select("*");
    insertedRows = retryBookmarkRes.data;
    directAdErr = retryBookmarkRes.error;
  }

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
  if (cleanAd.retarget_spec) {
    invalidateActiveRetargetAdvertisersCache();
  }

  const publishedAd = normalizeAdminAdRecord({
    ...adRecord,
    ...(insertedRows?.[0] || {}),
  });
  dispatchFeedDropWebhook(publishedAd).catch(() => {});

  await invalidateAdminCampaignCache(
    adminEmail,
    "direct_post_ad",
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
