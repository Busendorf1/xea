import {
  computeHighlightTierDailyNgnEdge,
  convertUsdToNgnEdge,
  getUserCurrencyEdge,
  MAX_AD_DURATION_DAYS,
  resolveUserPricingCountryEdge,
} from "../_shared/adPricing.ts";
import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { validateSafeMediaUrl, validateSafeUrl } from "../_shared/urlValidation.ts";
import { ensureActiveAdvertiser, checkCampaignQueueLimitEdge } from "./manageShared.ts";

const MAX_HIGHLIGHT_DAYS = MAX_AD_DURATION_DAYS;

export async function handleSubmitHighlight(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const advCheck = await ensureActiveAdvertiser(supabase, cleanEmail);
  if (!advCheck.ok) return errorResponse(advCheck.error!, advCheck.status);

  const h = (body?.highlightData as Record<string, unknown>) || body || {};

  const title = String(h?.title || "").trim();
  const content = String(h?.content || h?.description || "").trim();
  const editingId = String(h?.editingId || h?.editing_id || body?.editingId || body?.editing_id || "").trim() || null;

  if (!title || !content) {
    return errorResponse("Highlight title and content are required.", 400);
  }

  const mediaCheck = validateSafeMediaUrl(
    h?.image_url ?? h?.imageUrl ?? h?.media_url ?? h?.mediaUrl,
  );
  if (!mediaCheck.valid) return errorResponse(mediaCheck.error || "Invalid media URL.", 400);
  const linkCheck = validateSafeUrl(h?.link ?? h?.cta_link ?? h?.ctaLink, { allowRelativePath: false });
  if (!linkCheck.valid) return errorResponse(linkCheck.error || "Invalid link URL.", 400);

  const isAdmin = isAdminEmail(cleanEmail);
  let resolvedOwnerEmail = cleanEmail;

  if (editingId) {
    const [{ data: activeHl }, { data: draftHl }] = await Promise.all([
      supabase.from("newsactive").select("id, user_email").eq("id", editingId).maybeSingle(),
      supabase.from("news").select("id, user_email").eq("id", editingId).maybeSingle(),
    ]);
    const ownerRow = activeHl || draftHl;
    if (!ownerRow) {
      return errorResponse("Referenced highlight for editing was not found.", 404);
    }
    const existingOwner = String(ownerRow.user_email || "").toLowerCase().trim();
    if (existingOwner && existingOwner !== cleanEmail && !isAdmin) {
      return errorResponse("You do not own the highlight specified by editingId.", 403);
    }
    if (existingOwner) {
      resolvedOwnerEmail = existingOwner;
    }
  }

  if (!editingId) {
    const queueCheck = await checkCampaignQueueLimitEdge(supabase, cleanEmail, "highlight");
    if (!queueCheck.ok) {
      return errorResponse(queueCheck.error || "Highlight queue limit reached.", 400);
    }
  }

  const userCountry = await resolveUserPricingCountryEdge(supabase, resolvedOwnerEmail);
  const highlightType =
    String(h?.highlight_type ?? h?.highlightType ?? "").trim().toLowerCase() === "feed"
      ? "feed"
      : "status";
  const dailyRetargetCap =
    highlightType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(h?.daily_retarget_cap ?? h?.dailyRetargetCap ?? 1))))
      : 1;
  const floorDailyRateNgn = computeHighlightTierDailyNgnEdge(userCountry, highlightType, dailyRetargetCap);
  const explicitCurrency = String(h?.currency ?? body?.currency ?? "").trim().toUpperCase();
  const isExplicitUsdInput = explicitCurrency === "USD";
  const rawDays = Number(h?.campaign_days ?? h?.campaignDays ?? h?.days ?? 1);
  if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > MAX_HIGHLIGHT_DAYS) {
    return errorResponse(`Highlight duration must be between 1 and ${MAX_HIGHLIGHT_DAYS} days.`, 400);
  }
  const campaignDays = Math.floor(rawDays);
  const rawBidPrice = Number(h?.bid_price ?? h?.bidPrice ?? 0);
  const normalizedBidNgn = rawBidPrice > 0
    ? (isExplicitUsdInput ? convertUsdToNgnEdge(rawBidPrice) : rawBidPrice)
    : floorDailyRateNgn;
  const dailyRate = isAdmin ? 0 : Math.max(floorDailyRateNgn, normalizedBidNgn);
  const rawCustomPriority = Math.max(
    0,
    Number(h?.customPriorityBid ?? h?.custom_priority_bid ?? h?.bid_bonus ?? h?.bidBonus ?? 0),
  );
  const bidBonus = isAdmin
    ? 0
    : (isExplicitUsdInput && rawCustomPriority > 0
        ? convertUsdToNgnEdge(rawCustomPriority)
        : rawCustomPriority);
  const effectiveDailyRate = isAdmin ? 0 : Math.round((dailyRate + bidBonus) * 100) / 100;
  const totalCost = isAdmin ? 0 : Math.round(campaignDays * effectiveDailyRate * 100) / 100;
  const wantsBidded =
    !isAdmin &&
    (bidBonus > 0 || dailyRate > floorDailyRateNgn || Boolean(h?.is_bidded ?? h?.isBidded));

  const scheduledStartAt =
    h?.scheduled_start_at || h?.scheduledStartAt
      ? String(h?.scheduled_start_at ?? h?.scheduledStartAt)
      : null;
  const startMs = scheduledStartAt ? new Date(scheduledStartAt).getTime() : Date.now();
  const safeStartMs = Number.isFinite(startMs) && startMs > Date.now() ? startMs : Date.now();
  const expiresAt = new Date(safeStartMs + campaignDays * 86400 * 1000).toISOString();

  const customLogoCheck = validateSafeUrl(
    h?.custom_logo_url ?? h?.customLogoUrl ?? h?.custom_sponsor_logo ?? h?.customSponsorLogo,
    { allowRelativePath: true },
  );
  const rawPostStyle = String(h?.post_style ?? h?.postStyle ?? "standard").trim().toLowerCase();
  const safePostStyle =
    isAdmin && (rawPostStyle === "plain" || rawPostStyle === "branded")
      ? rawPostStyle
      : "standard";

  const rawTargetLocs = Array.isArray(h?.targetLocations ?? h?.target_locations)
    ? ((h?.targetLocations ?? h?.target_locations) as unknown[])
        .map((loc) => String(loc ?? "").trim())
        .filter(Boolean)
    : [];
  const cleanCountry = typeof h?.country === "string" && h.country.trim() ? h.country.trim() : null;
  const cleanState = typeof h?.state === "string" && h.state.trim() ? h.state.trim() : null;
  const rawProv =
    typeof h?.province === "string" && h.province.trim()
      ? h.province.trim()
      : typeof h?.location === "string" && h.location.trim()
        ? h.location.trim()
        : "";
  const cleanProvince = rawProv || (rawTargetLocs.length > 0 ? rawTargetLocs.join("; ") : null);
  const cleanInterest = String(h?.interest ?? h?.category ?? "").trim() || "General";

  const highlightPayload: Record<string, unknown> = {
    ...(editingId ? { id: editingId } : {}),
    user_email: resolvedOwnerEmail,
    title: title.slice(0, 160),
    content: content.slice(0, 4000),
    image_url: mediaCheck.sanitized,
    interest: cleanInterest,
    country: cleanCountry,
    state: cleanState,
    province: cleanProvince,
    campaign_days: campaignDays,
    highlight_type: highlightType,
    daily_retarget_cap: dailyRetargetCap,
    broadening_stage: 0,
    total_cost: totalCost,
    bid_price: wantsBidded ? effectiveDailyRate : null,
    is_bidded: wantsBidded,
    is_admin_post: isAdmin,
    admin_statement: "Status: Pending review",
    is_paused: false,
    post_style: safePostStyle,
    custom_brand_name:
      isAdmin && (h?.custom_brand_name ?? h?.customBrandName ?? h?.custom_sponsor_name ?? h?.customSponsorName)
        ? String(h?.custom_brand_name ?? h?.customBrandName ?? h?.custom_sponsor_name ?? h?.customSponsorName)
            .trim()
            .slice(0, 120)
        : null,
    custom_logo_url:
      isAdmin && customLogoCheck.valid && customLogoCheck.sanitized
        ? customLogoCheck.sanitized
        : null,
    custom_sponsor_name:
      isAdmin && (h?.custom_sponsor_name ?? h?.customSponsorName ?? h?.custom_brand_name ?? h?.customBrandName)
        ? String(h?.custom_sponsor_name ?? h?.customSponsorName ?? h?.custom_brand_name ?? h?.customBrandName)
            .trim()
            .slice(0, 120)
        : null,
    custom_sponsor_handle:
      isAdmin && (h?.custom_sponsor_handle ?? h?.customSponsorHandle)
        ? String(h?.custom_sponsor_handle ?? h?.customSponsorHandle).trim().slice(0, 80)
        : null,
    is_ai_content: Boolean(h?.is_ai_content ?? h?.isAiContent),
    ...(scheduledStartAt ? { scheduled_start_at: scheduledStartAt } : {}),
    expires_at: expiresAt,
    ...(editingId ? { editing_id: editingId } : {}),
    status: "pending_review",
  };

  const writeHighlight = async (row: Record<string, unknown>) =>
    editingId
      ? await supabase.from("news").upsert([row]).select("*").single()
      : await supabase.from("news").insert([row]).select("*").single();

  let { data: inserted, error } = await writeHighlight(highlightPayload);

  if (error && /column .* does not exist/i.test(error.message || "")) {
    const fallbackPayload = { ...highlightPayload };
    delete fallbackPayload.editing_id;
    if (safePostStyle === "standard") {
      delete fallbackPayload.post_style;
      delete fallbackPayload.custom_brand_name;
      delete fallbackPayload.custom_logo_url;
    }
    const retry = await writeHighlight(fallbackPayload);
    inserted = retry.data;
    error = retry.error;
  }

  if (error) {
    console.error("handleSubmitHighlight db error:", error.message || error);
    return errorResponse("Failed to submit highlight.", 400);
  }

  return jsonResponse({ success: true, highlight: inserted, totalCost });
}
