import {
  assessAdDeliveryCapacityEdge,
  toPublicEdgeCapacityResponse,
} from "../_shared/adCapacity.ts";
import {
  MAX_AD_DURATION_DAYS,
  resolveUserPricingCountryEdge,
  validateAdCtasForCategoryEdge,
  validateAndComputeAdPricingEdge,
  validatePollPayloadEdge,
} from "../_shared/adPricing.ts";
import { errorResponse, isAdminEmail, jsonResponse, sanitizeCsvArray } from "../_shared/cors.ts";
import { validateSafeMediaUrl, validateSafeUrl } from "../_shared/urlValidation.ts";
import { normalizePhoneToE164Edge } from "../_shared/phoneFormat.ts";
import { ensureActiveAdvertiser, checkCampaignQueueLimitEdge } from "./manageShared.ts";

export async function handleSubmitAd(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const advCheck = await ensureActiveAdvertiser(supabase, cleanEmail);
  if (!advCheck.ok) return errorResponse(advCheck.error!, advCheck.status);

  const src = (body?.adData as Record<string, unknown>) || body || {};

  const adContentRaw = String(src?.ad_content ?? src?.adContent ?? src?.description ?? "").trim();
  const titleRaw = String(src?.title || "").trim();
  const adContent = adContentRaw || titleRaw;
  const adType = String(src?.ad_type ?? src?.adType ?? src?.category ?? "business").trim();
  const editingId = String(src?.editingId || src?.editing_id || body?.editingId || body?.editing_id || "").trim() || null;

  if (!adContent) {
    return errorResponse("Campaign content is required.", 400);
  }

  const mediaCheck = validateSafeMediaUrl(
    src?.ad_media ?? src?.adMedia ?? src?.image_url ?? src?.imageUrl ?? src?.media_url ?? src?.mediaUrl,
  );
  if (!mediaCheck.valid) {
    return errorResponse(mediaCheck.error || "Invalid media URL.", 400);
  }
  const ctaCheck = validateSafeUrl(
    src?.action_website ?? src?.actionWebsite ?? src?.cta_link ?? src?.ctaLink,
    { allowRelativePath: false },
  );
  if (!ctaCheck.valid) {
    return errorResponse(ctaCheck.error || "Invalid CTA link URL.", 400);
  }
  const prodCtaCheck = validateSafeUrl(src?.product_cta_link ?? src?.productCtaLink, {
    allowRelativePath: false,
  });
  if (!prodCtaCheck.valid) {
    return errorResponse(prodCtaCheck.error || "Invalid product CTA URL.", 400);
  }
  const hlsCheck = validateSafeUrl(src?.hls_url ?? src?.hlsUrl, { allowRelativePath: false });
  if (!hlsCheck.valid) {
    return errorResponse(hlsCheck.error || "Invalid HLS stream URL.", 400);
  }
  const iosCheck = validateSafeUrl(src?.action_ios ?? src?.actionIos, { allowRelativePath: false });
  if (!iosCheck.valid) {
    return errorResponse(iosCheck.error || "Invalid iOS store URL.", 400);
  }
  const androidCheck = validateSafeUrl(src?.action_android ?? src?.actionAndroid, {
    allowRelativePath: false,
  });
  if (!androidCheck.valid) {
    return errorResponse(androidCheck.error || "Invalid Android store URL.", 400);
  }
  const watchNowCheck = validateSafeUrl(src?.action_watch_now ?? src?.actionWatchNow, {
    allowRelativePath: false,
  });
  if (!watchNowCheck.valid) {
    return errorResponse(watchNowCheck.error || "Invalid Watch Now URL.", 400);
  }

  const isAdmin = isAdminEmail(cleanEmail);
  let wasCompleted = false;
  let isActiveEdit = false;
  let resolvedOwnerEmail = cleanEmail;

  if (editingId) {
    const [{ data: activeRow }, { data: draftRow }, { data: completedRow }] = await Promise.all([
      supabase.from("addsactive").select("id, user_email").eq("id", editingId).maybeSingle(),
      supabase.from("adds").select("id, user_email").eq("id", editingId).maybeSingle(),
      supabase.from("completed_ads").select("id, user_email").eq("id", editingId).maybeSingle(),
    ]);
    const ownerRow = activeRow || draftRow || completedRow;
    if (!ownerRow) {
      return errorResponse("Referenced campaign for editing was not found.", 404);
    }
    const existingOwner = String(ownerRow.user_email || "").toLowerCase().trim();
    if (existingOwner && existingOwner !== cleanEmail && !isAdmin) {
      return errorResponse("You do not own the campaign specified by editingId.", 403);
    }
    if (existingOwner) {
      resolvedOwnerEmail = existingOwner;
    }
    isActiveEdit = Boolean(activeRow);
    wasCompleted = Boolean(completedRow && !activeRow);
  }

  if (!editingId) {
    const queueCheck = await checkCampaignQueueLimitEdge(supabase, cleanEmail, "ad");
    if (!queueCheck.ok) {
      return errorResponse(queueCheck.error || "Campaign queue limit reached.", 400);
    }
  }

  const userCountry = await resolveUserPricingCountryEdge(supabase, resolvedOwnerEmail);
  const pricing = await validateAndComputeAdPricingEdge(supabase, {
    adType,
    impressions: src?.impressions,
    costPerImpression: src?.cost_per_impression ?? src?.costPerImpression,
    isBidded: src?.is_bidded ?? src?.isBidded,
    bidPrice: src?.bid_price ?? src?.bidPrice,
    clientTotalCost: src?.total_cost ?? src?.totalCost,
    productCtaLink: prodCtaCheck.sanitized,
    userCountry,
    isAdmin,
  });

  if (!pricing.ok) {
    return errorResponse(pricing.error, pricing.status);
  }

  const rawButtons = Array.isArray(src?.ad_action_buttons ?? src?.adActionButtons)
    ? ((src?.ad_action_buttons ?? src?.adActionButtons) as unknown[])
    : [];

  const pollValidation = validatePollPayloadEdge({
    adActionButtons: rawButtons,
    pollQuestion: src?.poll_question ?? src?.pollQuestion,
    pollOptions: src?.poll_options ?? src?.pollOptions,
  });
  if (!pollValidation.ok) {
    return errorResponse(pollValidation.error, pollValidation.status);
  }

  const ctaValidation = validateAdCtasForCategoryEdge({
    adType: pricing.adCategory,
    adActionButtons: rawButtons,
    actionPhone: src?.action_phone ?? src?.actionPhone,
    actionWhatsapp: src?.action_whatsapp ?? src?.actionWhatsapp,
    actionWebsite: ctaCheck.sanitized,
    actionEmail: src?.action_email ?? src?.actionEmail,
    actionIos: src?.action_ios ?? src?.actionIos,
    actionAndroid: src?.action_android ?? src?.actionAndroid,
    actionWatchNow: src?.action_watch_now ?? src?.actionWatchNow,
    productCtaLink: prodCtaCheck.sanitized,
    productCtaType: src?.product_cta_type ?? src?.productCtaType,
    actionDetails: (src?.actionDetails as Record<string, unknown> | undefined) ?? null,
  });
  if (!ctaValidation.ok) {
    return errorResponse(ctaValidation.error, ctaValidation.status);
  }

  const normalizedActionButtons = Array.from(
    new Set(
      [
        ...rawButtons
          .map((b) => String(b || "").trim().toLowerCase())
          .filter((b) => Boolean(b) && (pollValidation.hasPoll || b !== "poll")),
        ...(pollValidation.hasPoll ? ["poll"] : []),
      ],
    ),
  );

  const rawDays = Number(src?.campaign_days ?? src?.campaignDays ?? 5);
  if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > MAX_AD_DURATION_DAYS) {
    return errorResponse(`Campaign duration must be between 1 and ${MAX_AD_DURATION_DAYS} days.`, 400);
  }
  const campaignDays = Math.floor(rawDays);

  if (!isAdmin) {
    const capacity = await assessAdDeliveryCapacityEdge(supabase, {
      requestedImpressions: pricing.impressionsCount,
      userFrequencyCap: (src?.user_frequency_cap ?? src?.userFrequencyCap ?? src?.frequency_cap ?? 1) as number | string,
      campaignDays,
      targetingAll: Boolean(src?.targeting_all ?? src?.targetingAll),
      country: (src?.country as string | string[] | null) ?? null,
      state: (src?.state as string | string[] | null) ?? null,
      province: (src?.province ?? src?.location ?? null) as string | string[] | null,
      gender: (src?.gender as string | string[] | null) ?? null,
      ageRange: (src?.age_range ?? src?.ageRange ?? src?.age ?? null) as number[] | string[] | string | null,
      employmentStatus: (src?.employment_status ?? src?.employmentStatus ?? src?.employment ?? null) as string | string[] | null,
      industry: sanitizeCsvArray(src?.industry),
      interest: sanitizeCsvArray(src?.interest),
      lifestyle: sanitizeCsvArray(src?.lifestyle),
      behavior: sanitizeCsvArray(src?.behavior),
      personality: sanitizeCsvArray(src?.personality),
      advertiserEmail: cleanEmail,
    });
    if (capacity.telemetryAvailable && !capacity.allowed) {
      const publicCap = toPublicEdgeCapacityResponse(capacity);
      return errorResponse(publicCap.message, 400, {
        capacityCapped: true,
        canPublish: false,
        availability: "unavailable",
        suggestBroadenTarget: publicCap.suggestBroadenTarget,
        suggestIncreaseFrequency: publicCap.suggestIncreaseFrequency,
      });
    }
  }

  const impressions = pricing.impressionsCount;
  const cpi = pricing.canonicalRateNgn;
  const totalCost = pricing.canonicalTotalCostNgn;
  const isBidded = pricing.isBidded;

  const rawAge = src?.age_range ?? src?.ageRange ?? src?.age ?? null;
  const normalizedAgeRange = Array.isArray(rawAge)
    ? rawAge
    : typeof rawAge === "string" && rawAge.trim()
    ? rawAge.trim()
    : null;

  const customLogoCheck = validateSafeUrl(
    src?.custom_logo_url ?? src?.customLogoUrl ?? src?.custom_sponsor_logo ?? src?.customSponsorLogo,
    { allowRelativePath: true },
  );
  const rawPostStyle = String(src?.post_style ?? src?.postStyle ?? "standard").trim().toLowerCase();
  const safePostStyle =
    isAdmin && (rawPostStyle === "plain" || rawPostStyle === "branded")
      ? rawPostStyle
      : "standard";

  const rawTargetLocs = Array.isArray(src?.targetLocations ?? src?.target_locations)
    ? ((src?.targetLocations ?? src?.target_locations) as unknown[])
        .map((loc) => String(loc ?? "").trim())
        .filter(Boolean)
    : [];
  const cleanCountry = typeof src?.country === "string" && src.country.trim() ? src.country.trim() : null;
  const cleanState = typeof src?.state === "string" && src.state.trim() ? src.state.trim() : null;
  const rawProv =
    typeof src?.province === "string" && src.province.trim()
      ? src.province.trim()
      : typeof src?.location === "string" && src.location.trim()
        ? src.location.trim()
        : "";
  const cleanProvince = rawProv || (rawTargetLocs.length > 0 ? rawTargetLocs.join("; ") : null);
  const cleanGender = typeof src?.gender === "string" && src.gender.trim() ? src.gender.trim() : null;
  const rawEmp = src?.employment_status ?? src?.employmentStatus ?? src?.employment ?? null;
  const cleanEmployment = Array.isArray(rawEmp)
    ? rawEmp.map((e) => String(e ?? "").trim()).filter(Boolean).join(", ") || null
    : typeof rawEmp === "string" && rawEmp.trim()
      ? rawEmp.trim()
      : null;

  const displayMutualButton =
    (src?.display_mutual_button ?? src?.displayMutualButton) !== false;
  let resolvedMutualTargets: string[] = [];
  if (displayMutualButton) {
    try {
      const { data: ownerProf } = await supabase
        .from("users")
        .select("mutuals")
        .eq("email", resolvedOwnerEmail)
        .maybeSingle();
      const rawMutuals = Array.isArray(ownerProf?.mutuals)
        ? ownerProf.mutuals
        : typeof ownerProf?.mutuals === "string"
          ? ownerProf.mutuals.split(",")
          : [];
      const seenMutuals = new Set<string>();
      for (const m of rawMutuals) {
        const clean = String(m ?? "").toLowerCase().trim();
        if (!clean || clean === resolvedOwnerEmail || seenMutuals.has(clean)) continue;
        seenMutuals.add(clean);
        resolvedMutualTargets.push(clean);
        if (resolvedMutualTargets.length >= 50) break;
      }
    } catch {
      resolvedMutualTargets = [];
    }
  }

  const payload: Record<string, unknown> = {
    ...(editingId ? { id: editingId } : {}),
    user_email: resolvedOwnerEmail,
    ad_type: pricing.adCategory,
    title: src?.title ? String(src.title).trim().slice(0, 160) : null,
    ad_content: adContent.slice(0, 2000),
    ad_media_type: String(src?.ad_media_type ?? src?.adMediaType ?? "image"),
    ad_media: mediaCheck.sanitized,
    hls_url: hlsCheck.sanitized,
    custom_sponsor_name:
      isAdmin && (src?.custom_sponsor_name ?? src?.customSponsorName ?? src?.custom_brand_name ?? src?.customBrandName)
        ? String(src?.custom_sponsor_name ?? src?.customSponsorName ?? src?.custom_brand_name ?? src?.customBrandName)
            .trim()
            .slice(0, 120)
        : null,
    custom_sponsor_handle:
      isAdmin && (src?.custom_sponsor_handle ?? src?.customSponsorHandle)
        ? String(src?.custom_sponsor_handle ?? src?.customSponsorHandle).trim().slice(0, 80)
        : null,
    custom_sponsor_logo:
      isAdmin && customLogoCheck.valid && customLogoCheck.sanitized
        ? customLogoCheck.sanitized
        : null,
    post_style: safePostStyle,
    custom_brand_name:
      isAdmin && (src?.custom_brand_name ?? src?.customBrandName ?? src?.custom_sponsor_name ?? src?.customSponsorName)
        ? String(src?.custom_brand_name ?? src?.customBrandName ?? src?.custom_sponsor_name ?? src?.customSponsorName)
            .trim()
            .slice(0, 120)
        : null,
    custom_logo_url:
      isAdmin && customLogoCheck.valid && customLogoCheck.sanitized
        ? customLogoCheck.sanitized
        : null,
    product_name: src?.product_name ?? src?.productName ?? null,
    product_price: src?.product_price ?? src?.productPrice ?? null,
    ad_action_buttons: normalizedActionButtons.length > 0 ? normalizedActionButtons : null,
    action_phone: (() => {
      const raw = src?.action_phone ?? src?.actionPhone;
      return raw ? normalizePhoneToE164Edge(String(raw)) || null : null;
    })(),
    action_whatsapp: (() => {
      const raw = src?.action_whatsapp ?? src?.actionWhatsapp;
      return raw ? normalizePhoneToE164Edge(String(raw)) || null : null;
    })(),
    action_website: ctaCheck.sanitized,
    action_email: src?.action_email ?? src?.actionEmail ?? null,
    action_ios: iosCheck.sanitized,
    action_android: androidCheck.sanitized,
    action_watch_now: watchNowCheck.sanitized,
    product_cta_type: src?.product_cta_type ?? src?.productCtaType ?? null,
    product_cta_link: prodCtaCheck.sanitized,
    poll_question: pollValidation.hasPoll ? pollValidation.pollQuestion : null,
    poll_options: pollValidation.hasPoll ? pollValidation.pollOptions : [],
    poll_vote_counts: pollValidation.hasPoll
      ? pollValidation.pollOptions.map(() => 0)
      : wasCompleted
        ? null
        : [],
    poll_total_votes: 0,
    display_mutual_button: displayMutualButton,
    mutual_targets: resolvedMutualTargets,
    allow_bookmark: (src?.allow_bookmark ?? src?.allowBookmark) !== false,
    targeting_all: Boolean(src?.targeting_all ?? src?.targetingAll),
    is_ai_content: Boolean(src?.is_ai_content ?? src?.isAiContent),
    gender: cleanGender,
    age_range: normalizedAgeRange ?? [18, 65],
    country: cleanCountry,
    state: cleanState,
    province: cleanProvince,
    interest: sanitizeCsvArray(src?.interest),
    industry: sanitizeCsvArray(src?.industry),
    behavior: sanitizeCsvArray(src?.behavior),
    lifestyle: sanitizeCsvArray(src?.lifestyle),
    personality: sanitizeCsvArray(src?.personality),
    employment_status: cleanEmployment,
    user_frequency_cap: Math.max(
      1,
      Math.min(5_000_000, Math.floor(Number(src?.user_frequency_cap ?? src?.userFrequencyCap ?? src?.frequency_cap ?? 1))),
    ),
    impressions,
    campaign_days: campaignDays,
    cost_per_impression: cpi,
    bid_price: isBidded ? cpi : null,
    is_bidded: isBidded,
    total_cost: totalCost,
    is_admin_post: isAdmin,
    admin_statement: "Status: Pending review",
    is_paused: false,
    broadening_stage: 0,
    is_rollover: false,
    ...(wasCompleted
      ? {
          completed_at: null,
          impression_count: 0,
          mutual_impression_count: 0,
          daily_impression_count: 0,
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
          rollover_started_at: null,
          rollover_notified_at: null,
        }
      : {}),
    ...(src?.scheduled_start_at || src?.scheduledStartAt
      ? { scheduled_start_at: String(src?.scheduled_start_at ?? src?.scheduledStartAt) }
      : {}),
    ...(src?.scheduled_end_at || src?.scheduledEndAt
      ? { scheduled_end_at: String(src?.scheduled_end_at ?? src?.scheduledEndAt) }
      : {}),
    ...(isActiveEdit && editingId ? { editing_id: editingId } : {}),
    status: "pending_review",
  };

  const writeAd = async (row: Record<string, unknown>) =>
    editingId
      ? await supabase.from("adds").upsert([row]).select("*").single()
      : await supabase.from("adds").insert([row]).select("*").single();

  let { data: inserted, error } = await writeAd(payload);

  if (error && /column .* does not exist/i.test(error.message || "")) {
    const fallbackPayload = { ...payload };
    delete fallbackPayload.editing_id;
    delete fallbackPayload.hls_url;
    delete fallbackPayload.title;
    delete fallbackPayload.clicks_product_cta;
    delete fallbackPayload.mutual_impression_count;
    delete fallbackPayload.clicks_ios;
    delete fallbackPayload.clicks_android;
    delete fallbackPayload.clicks_watch_now;
    delete fallbackPayload.clicks_read_more;
    delete fallbackPayload.clicks_poll;
    if (!pollValidation.hasPoll) {
      delete fallbackPayload.poll_question;
      delete fallbackPayload.poll_options;
      delete fallbackPayload.poll_vote_counts;
      delete fallbackPayload.poll_total_votes;
    }
    if (safePostStyle === "standard") {
      delete fallbackPayload.post_style;
      delete fallbackPayload.custom_brand_name;
      delete fallbackPayload.custom_logo_url;
    }
    delete fallbackPayload.allow_bookmark;
    const retry = await writeAd(fallbackPayload);
    inserted = retry.data;
    error = retry.error;
  }

  if (error) {
    console.error("handleSubmitAd db error:", error.message || error);
    return errorResponse("Failed to submit campaign.", 400);
  }

  if (!isActiveEdit && editingId) {
    let delActive = supabase.from("addsactive").delete().eq("id", editingId);
    if (!isAdmin) delActive = delActive.eq("user_email", cleanEmail);
    await delActive;
  }

  if (wasCompleted && editingId) {
    let delCompleted = supabase.from("completed_ads").delete().eq("id", editingId);
    if (!isAdmin) delCompleted = delCompleted.eq("user_email", cleanEmail);
    await delCompleted;
  }

  return jsonResponse({ success: true, ad: inserted });
}
