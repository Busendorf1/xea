import {
  computeHighlightTierDailyNgnEdge,
  convertUsdToNgnEdge,
  getUserCurrencyEdge,
  MAX_AD_DURATION_DAYS,
  resolveUserPricingCountryEdge,
} from "../_shared/adPricing.ts";
import {
  invalidateHighlightsPoolCacheEdge,
  invalidateUserCampaignsCacheEdge,
} from "../_shared/categoryPool.ts";
import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { validateTrustedMediaUrlEdge, validateSafeUrl } from "../_shared/urlValidation.ts";
import { invalidateEdgeHighlightsPoolL1 } from "./feedHighlights.ts";
import { ensureActiveAdvertiser, checkCampaignQueueLimitEdge } from "./manageShared.ts";

const MAX_HIGHLIGHT_DAYS = MAX_AD_DURATION_DAYS;
const MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN = 50_000_000;
const MAX_HIGHLIGHT_DAILY_RATE_NGN = 100_000_000;
const IDEMPOTENCY_TTL_SECONDS = 300;
const RELEASE_LOCK_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';

async function toSafeIdempotencySuffixEdge(rawKey: string): Promise<string> {
  if (/^[A-Za-z0-9_.:-]{8,128}$/.test(rawKey)) return rawKey;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawKey));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

export async function handleSubmitHighlight(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const h = (body?.highlightData as Record<string, unknown>) || body || {};
  const rawIdemKey = String(
    body?.idempotencyKey ?? body?.idempotency_key ?? h?.idempotencyKey ?? h?.idempotency_key ?? "",
  ).trim();

  let idemLockKey = "";
  let idemResultKey = "";
  let idemLockToken = "";
  let idemLockAcquired = false;
  let idemCommitted = false;

  if (rawIdemKey.length >= 8) {
    const suffix = await toSafeIdempotencySuffixEdge(rawIdemKey);
    idemLockKey = `idempotency:highlight_submit:${cleanEmail}:${suffix}`;
    idemResultKey = `idempotency:highlight_submit:result:${cleanEmail}:${suffix}`;
    idemLockToken = crypto.randomUUID();
    const acqRes = await upstashPipeline([
      ["SET", idemLockKey, idemLockToken, "EX", IDEMPOTENCY_TTL_SECONDS, "NX"],
    ]).catch(() => null);
    if (Array.isArray(acqRes) && acqRes.length > 0 && !acqRes[0]?.error) {
      if (acqRes[0]?.result === "OK") {
        idemLockAcquired = true;
      } else {
        const cachedRes = await upstashPipeline([["GET", idemResultKey]]).catch(() => null);
        const cachedRaw = cachedRes?.[0]?.result;
        if (typeof cachedRaw === "string" && cachedRaw) {
          try {
            const parsed = JSON.parse(cachedRaw);
            if (parsed && typeof parsed === "object") {
              return jsonResponse({ ...parsed, success: true, replayed: true }, 200);
            }
          } catch {}
        }
        return errorResponse("Duplicate highlight submission detected. Please wait a moment.", 409);
      }
    }
  }

  try {
    const advCheck = await ensureActiveAdvertiser(supabase, cleanEmail);
    if (!advCheck.ok) return errorResponse(advCheck.error!, advCheck.status);

    const title = String(h?.title || "").trim();
    const content = String(h?.content || h?.description || "").trim();
    const editingId = String(h?.editingId || h?.editing_id || body?.editingId || body?.editing_id || "").trim() || null;

    if (!title || !content) {
      return errorResponse("Highlight title and content are required.", 400);
    }

    const mediaCheck = validateTrustedMediaUrlEdge(
      h?.image_url ?? h?.imageUrl ?? h?.media_url ?? h?.mediaUrl,
    );
    if (!mediaCheck.valid) return errorResponse(mediaCheck.error || "Invalid media URL.", 400);
    const linkCheck = validateSafeUrl(h?.link ?? h?.cta_link ?? h?.ctaLink, { allowRelativePath: false });
    if (!linkCheck.valid) return errorResponse(linkCheck.error || "Invalid link URL.", 400);

    const isAdmin = isAdminEmail(cleanEmail);
    let resolvedOwnerEmail = cleanEmail;
    let preservedBoostedAmount = 0;
    let isActiveEdit = false;
    let activeHlRow: Record<string, unknown> | null = null;
    let existingDraftHl: Record<string, unknown> | null = null;

    if (editingId) {
      const [{ data: activeHl }, { data: draftHl }] = await Promise.all([
        supabase
          .from("newsactive")
          .select("id, user_email, campaign_days, bid_price, is_bidded, highlight_type, daily_retarget_cap, total_cost, boosted_amount, is_admin_post")
          .eq("id", editingId)
          .maybeSingle(),
        supabase.from("news").select("id, user_email, boosted_amount").eq("id", editingId).maybeSingle(),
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
      activeHlRow = activeHl || null;
      existingDraftHl = draftHl || null;
      isActiveEdit = Boolean(activeHl);
      preservedBoostedAmount = isAdmin
        ? 0
        : Math.max(
            0,
            Number(activeHl?.boosted_amount ?? 0),
            Number(draftHl?.boosted_amount ?? 0),
          );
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
    const rawBidInput = h?.bid_price ?? h?.bidPrice;
    const hasBidInput = rawBidInput !== undefined && rawBidInput !== null && rawBidInput !== "";
    const rawBidPrice = hasBidInput ? Number(rawBidInput) : 0;
    if (hasBidInput && (!Number.isFinite(rawBidPrice) || rawBidPrice < 0)) {
      return errorResponse("Invalid highlight bid price.", 400);
    }
    const normalizedBidNgn = rawBidPrice > 0
      ? (isExplicitUsdInput ? convertUsdToNgnEdge(rawBidPrice) : rawBidPrice)
      : floorDailyRateNgn;
    if (!isAdmin && rawBidPrice > 0 && normalizedBidNgn < floorDailyRateNgn - 0.01) {
      return errorResponse(`Highlight bid rate cannot be below floor rate of ${floorDailyRateNgn}.`, 400);
    }
    const dailyRate = isAdmin ? 0 : Math.max(floorDailyRateNgn, normalizedBidNgn);

    const rawCustomPriorityInput =
      h?.customPriorityBid ??
      h?.custom_priority_bid ??
      h?.bid_bonus ??
      h?.bidBonus ??
      body?.customPriorityBid ??
      body?.custom_priority_bid ??
      body?.bid_bonus ??
      body?.bidBonus;
    let bidBonus = 0;
    if (
      rawCustomPriorityInput !== undefined &&
      rawCustomPriorityInput !== null &&
      rawCustomPriorityInput !== ""
    ) {
      const rawCustomNum = Number(rawCustomPriorityInput);
      if (!Number.isFinite(rawCustomNum) || rawCustomNum < 0) {
        return errorResponse("Custom priority bid must be a valid non-negative number.", 400);
      }
      bidBonus = isAdmin
        ? 0
        : (isExplicitUsdInput && rawCustomNum > 0
            ? convertUsdToNgnEdge(rawCustomNum)
            : rawCustomNum);
      if (bidBonus > MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN) {
        return errorResponse(
          `Custom priority bid cannot exceed ${MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN}.`,
          400,
        );
      }
    }

    const effectiveDailyRate = isAdmin ? 0 : Math.round((dailyRate + bidBonus) * 100) / 100;
    if (!isAdmin && effectiveDailyRate > MAX_HIGHLIGHT_DAILY_RATE_NGN) {
      return errorResponse(
        `Highlight daily bid rate cannot exceed ${MAX_HIGHLIGHT_DAILY_RATE_NGN}.`,
        400,
      );
    }
    const computedTotalCost = isAdmin ? 0 : Math.round(campaignDays * effectiveDailyRate * 100) / 100;
    const wantsBidded =
      !isAdmin &&
      (bidBonus > 0 ||
        dailyRate > floorDailyRateNgn + 0.01 ||
        (Boolean(h?.is_bidded ?? h?.isBidded) && rawBidPrice > 0 && normalizedBidNgn >= floorDailyRateNgn));

    const scheduledStartAt =
      h?.scheduled_start_at || h?.scheduledStartAt
        ? String(h?.scheduled_start_at ?? h?.scheduledStartAt)
        : null;
    const startMs = scheduledStartAt ? new Date(scheduledStartAt).getTime() : Date.now();
    const safeStartMs = Number.isFinite(startMs) && startMs > Date.now() ? startMs : Date.now();
    const expiresAt = new Date(safeStartMs + campaignDays * 86400 * 1000).toISOString();

    const customLogoCheck = validateTrustedMediaUrlEdge(
      h?.custom_logo_url ?? h?.customLogoUrl ?? h?.custom_sponsor_logo ?? h?.customSponsorLogo,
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

    let isBudgetIncreased = false;
    if (isActiveEdit && activeHlRow) {
      const origDays = Math.max(1, Number(activeHlRow.campaign_days || 1));
      const origHlType =
        String(activeHlRow.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
      const origCap =
        origHlType === "feed"
          ? Math.max(1, Math.min(3, Math.floor(Number(activeHlRow.daily_retarget_cap || 1))))
          : 1;
      const origDefault = computeHighlightTierDailyNgnEdge(userCountry, origHlType, origCap);
      const origRate =
        activeHlRow.is_bidded && activeHlRow.bid_price ? Number(activeHlRow.bid_price) : origDefault;
      const storedOrigBase = Number(activeHlRow.total_cost);
      const origCost =
        Number.isFinite(storedOrigBase) && storedOrigBase > 0 ? storedOrigBase : origDays * origRate;
      isBudgetIncreased = !isAdmin && computedTotalCost > origCost + 0.01;
    }
    const totalCost =
      !isAdmin && isActiveEdit && !isBudgetIncreased && activeHlRow && Number(activeHlRow.total_cost || 0) > 0
        ? Math.max(0, Number(activeHlRow.total_cost || 0))
        : computedTotalCost;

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
      ...(editingId ? { boosted_amount: preservedBoostedAmount } : {}),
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
      ...(isActiveEdit && editingId ? { editing_id: editingId } : {}),
      status: "pending_review",
      approved_at: null,
      payment_status: isActiveEdit && !isBudgetIncreased ? "active_edit" : "unpaid",
    };

    const writeHighlight = async (row: Record<string, unknown>) => {
      if (editingId && existingDraftHl) {
        let q = supabase.from("news").update(row).eq("id", editingId);
        if (!isAdmin) q = q.eq("user_email", resolvedOwnerEmail);
        return await q.select("*").single();
      }
      return await supabase.from("news").insert([row]).select("*").single();
    };

    let { data: inserted, error } = await writeHighlight(highlightPayload);

    if (error && /column .* does not exist/i.test(error.message || "")) {
      const msg = String(error.message || "").toLowerCase();
      const fallbackPayload = { ...highlightPayload };
      if (msg.includes("editing_id")) delete fallbackPayload.editing_id;
      if (msg.includes("approved_at")) delete fallbackPayload.approved_at;
      if (msg.includes("payment_status")) delete fallbackPayload.payment_status;
      if (msg.includes("status") && !msg.includes("payment_status")) delete fallbackPayload.status;
      if (safePostStyle === "standard") {
        if (msg.includes("post_style")) delete fallbackPayload.post_style;
        if (msg.includes("custom_brand_name")) delete fallbackPayload.custom_brand_name;
        if (msg.includes("custom_logo_url")) delete fallbackPayload.custom_logo_url;
      }
      const retry = await writeHighlight(fallbackPayload);
      inserted = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error("handleSubmitHighlight db error:", error.message || error);
      return errorResponse("Failed to submit highlight.", 400);
    }
    idemCommitted = true;

    let deletedLiveRowsCount = 0;
    if (editingId && !isActiveEdit) {
      let delActive = supabase.from("newsactive").delete().eq("id", editingId);
      if (!isAdmin) delActive = delActive.eq("user_email", resolvedOwnerEmail);
      if (typeof delActive?.select === "function") {
        const delRes = await delActive.select("id");
        deletedLiveRowsCount = Array.isArray(delRes?.data) ? delRes.data.length : 0;
      } else {
        await delActive;
      }
    }

    try {
      await supabase.from("notifications").insert([
        {
          user_email: resolvedOwnerEmail,
          title: editingId ? "Highlight In Review" : "Highlight Submitted",
          message: editingId
            ? `Your updated highlight "${title.slice(0, 160)}" is in review.`
            : `"${title.slice(0, 160)}" is in review. Pay in My Highlights once approved.`,
        },
      ]);
    } catch {}

    if (editingId && (isActiveEdit || deletedLiveRowsCount > 0)) {
      invalidateEdgeHighlightsPoolL1();
      await invalidateHighlightsPoolCacheEdge(editingId);
    } else if (!editingId) {
      await upstashPipeline([["INCR", "admin:campaigns:version"]]).catch(() => null);
    } else {
      await upstashPipeline([
        ["DEL", `hl:meta:${editingId}`],
        ["INCR", "admin:campaigns:version"],
      ]).catch(() => null);
    }
    await invalidateUserCampaignsCacheEdge(resolvedOwnerEmail);
    if (resolvedOwnerEmail !== cleanEmail) {
      await invalidateUserCampaignsCacheEdge(cleanEmail);
    }

    const responsePayload = { success: true, highlight: inserted, totalCost };
    if (idemLockAcquired && idemResultKey) {
      await upstashPipeline([
        ["SET", idemResultKey, JSON.stringify(responsePayload), "EX", IDEMPOTENCY_TTL_SECONDS],
      ]).catch(() => null);
    }
    return jsonResponse(responsePayload);
  } finally {
    if (idemLockAcquired && !idemCommitted && idemLockKey && idemLockToken) {
      await upstashPipeline([["EVAL", RELEASE_LOCK_LUA, 1, idemLockKey, idemLockToken]]).catch(
        () => null,
      );
    }
  }
}
