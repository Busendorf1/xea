import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { sanitizeAdminBrandName, sanitizeAdminExternalUrl } from "@/lib/admin/adminCampaignShared";
import { validateAndComputeAdPricing } from "../../../../lib/ads/pricingEnforcement";
import { validateAdCtasForCategory, validatePollPayload } from "../../../../lib/ads/ctaRestrictions";
import {
  assessAdDeliveryCapacity,
  toPublicAdCapacityResponse,
} from "../../../../lib/ads/capacityEstimator";
import { normalizeMutualTargets } from "../../../../lib/ads/mutualTargets";
import {
  AUTO_BROADEN_REQUIRED_MESSAGE,
  isAutoBroadenDeclined,
  normalizeSavedAudienceSpec,
} from "../../../../lib/ads/savedAudience";
import { invalidateActiveRetargetAdvertisersCache } from "@/lib/ads/savedAudienceServer";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { normalizePhoneToE164 } from "@/lib/utils/phoneFormat";

export const dynamic = "force-dynamic";

const IDEMPOTENCY_TTL_SECONDS = 300;
const RELEASE_IDEM_LOCK_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';

function toSafeIdempotencySuffix(rawKey: string): string {
  if (/^[A-Za-z0-9_.:-]{8,128}$/.test(rawKey)) return rawKey;
  return crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 32);
}

export async function POST(req: NextRequest) {
  let idemLockKey = "";
  let idemResultKey = "";
  let idemLockToken = "";
  let idemLockAcquired = false;
  let idemCommitted = false;
  let redisModRef: typeof import("@/lib/redis") | null = null;

  const releaseIdemLock = async () => {
    if (!idemLockAcquired || idemCommitted || !idemLockKey || !idemLockToken) return;
    try {
      const mod = redisModRef ?? (await import("@/lib/redis"));
      if (mod.isRedisReady() && typeof (mod.default as any).eval === "function") {
        await (mod.default as any)
          .eval(RELEASE_IDEM_LOCK_LUA, 1, idemLockKey, idemLockToken)
          .catch(() => {});
      }
    } catch {}
  };

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    // 1. Per-user rate limit (CGNAT-safe) to prevent retry storms / spam floods at 500M+ scale
    const rateLimit = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "campaign_submit",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    // 2. Check advertiser account status & resolve pricing country + mutuals from user record
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("id, ad_account_status, ad_ban_until, ad_ban_reason, country, mutuals")
      .eq("email", emailLower)
      .maybeSingle();
    if (userProfile?.id) {
      primeUserIdCache(emailLower, String(userProfile.id));
    }

    if (userProfile) {
      const isRestricted =
        userProfile.ad_account_status === "perm_banned" ||
        userProfile.ad_account_status === "deactivated" ||
        (userProfile.ad_account_status === "temp_banned" &&
          userProfile.ad_ban_until &&
          new Date(userProfile.ad_ban_until) > new Date());

      if (isRestricted) {
        const reasonText = userProfile.ad_ban_reason ? ` (${userProfile.ad_ban_reason})` : "";
        return NextResponse.json(
          {
            error: `Your advertising access is currently restricted${reasonText}. Please contact our Help Center.`,
          },
          { status: 403 }
        );
      }
    }

    const body = await req.json();
    const rawIdemKey = String(
      req.headers.get("x-idempotency-key") ||
        body?.idempotencyKey ||
        body?.idempotency_key ||
        ""
    ).trim();
    if (rawIdemKey.length >= 8) {
      redisModRef = await import("@/lib/redis").catch(() => null);
      if (redisModRef && redisModRef.isRedisReady()) {
        const suffix = toSafeIdempotencySuffix(rawIdemKey);
        idemLockKey = `idempotency:campaign_submit:${emailLower}:${suffix}`;
        idemResultKey = `idempotency:campaign_submit:result:${emailLower}:${suffix}`;
        idemLockToken = crypto.randomUUID();
        const acquired = await redisModRef.default
          .set(idemLockKey, idemLockToken, "EX", IDEMPOTENCY_TTL_SECONDS, "NX")
          .catch(() => "OUTAGE");
        if (acquired === "OK") {
          idemLockAcquired = true;
        } else if (!acquired && redisModRef.isRedisReady()) {
          const cachedRaw = await redisModRef.default.get(idemResultKey).catch(() => null);
          if (cachedRaw) {
            try {
              const cachedPayload = JSON.parse(cachedRaw);
              if (cachedPayload && typeof cachedPayload === "object") {
                return NextResponse.json(
                  { ...cachedPayload, success: true, replayed: true },
                  { status: 200 }
                );
              }
            } catch {}
          }
          return NextResponse.json(
            { error: "Duplicate campaign submission detected. Please wait a moment." },
            { status: 409 }
          );
        }
      }
    }
    const adData = body?.adData || body;
    const editingId = body?.editingId || body?.editing_id || adData?.editingId || adData?.editing_id || null;

    if (!adData || typeof adData !== "object") {
      return NextResponse.json({ error: "Missing campaign data." }, { status: 400 });
    }

    const normalizeTargetingList = (val: unknown): string[] => {
      if (Array.isArray(val)) {
        return Array.from(
          new Set(val.map((v) => String(v ?? "").trim()).filter(Boolean))
        );
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              return Array.from(
                new Set(parsed.map((v) => String(v ?? "").trim()).filter(Boolean))
              );
            }
          } catch {}
        }
        return Array.from(
          new Set(
            trimmed
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean)
          )
        );
      }
      return [];
    };

    const rawAdType = adData.adType ?? adData.ad_type ?? adData.category;
    const rawTargetLocations = Array.isArray(adData.targetLocations ?? adData.target_locations)
      ? (adData.targetLocations ?? adData.target_locations)
          .map((loc: unknown) => String(loc ?? "").trim())
          .filter(Boolean)
      : [];
    const resolvedCountry =
      typeof adData.country === "string" && adData.country.trim() ? adData.country.trim() : null;
    const resolvedState =
      typeof adData.state === "string" && adData.state.trim() ? adData.state.trim() : null;
    const rawProvince =
      typeof adData.province === "string" && adData.province.trim()
        ? adData.province.trim()
        : typeof adData.location === "string" && adData.location.trim()
          ? adData.location.trim()
          : "";
    const resolvedProvince =
      rawProvince || (rawTargetLocations.length > 0 ? rawTargetLocations.join("; ") : null);
    const resolvedGender =
      typeof adData.gender === "string" && adData.gender.trim() ? adData.gender.trim() : null;
    const rawEmployment = adData.employmentStatus ?? adData.employment_status ?? null;
    const resolvedEmploymentStatus = Array.isArray(rawEmployment)
      ? rawEmployment.map((e: unknown) => String(e ?? "").trim()).filter(Boolean).join(", ") || null
      : typeof rawEmployment === "string" && rawEmployment.trim()
        ? rawEmployment.trim()
        : null;
    const resolvedIndustry = normalizeTargetingList(adData.industry);
    const resolvedInterest = normalizeTargetingList(adData.interest);
    const resolvedLifestyle = normalizeTargetingList(adData.lifestyle);
    const resolvedBehavior = normalizeTargetingList(adData.behavior);
    const resolvedPersonality = normalizeTargetingList(adData.personality);
    const rawAgeRange = adData.ageRange ?? adData.age_range;
    const resolvedAgeRange =
      Array.isArray(rawAgeRange) && rawAgeRange.length >= 2 ? rawAgeRange : [18, 65];
    const resolvedTargetingAll = Boolean(adData.targetingAll ?? adData.targeting_all ?? false);
    const resolvedFreqCap = Math.max(
      1,
      Math.min(
        5_000_000,
        Math.floor(Number(adData.userFrequencyCap ?? adData.user_frequency_cap ?? 1) || 1)
      )
    );

    // 3. Enforce 2-Campaign Approved Payment Limit
    // Count campaigns approved by admin for payment, excluding newly submitted campaigns still awaiting review
    // Enforce review & approved unpaid queue limits (max 3 in review; max 2 approved unpaid before payment required)
    if (!editingId) {
      const { data: userPendingAds, error: pendingErr } = await supabaseAdmin
        .from("adds")
        .select("id, admin_statement, completed_at")
        .eq("user_email", emailLower)
        .is("completed_at", null);

      if (!pendingErr && userPendingAds) {
        const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
        const queueState = evaluateCampaignQueueLimits(userPendingAds, "ad");

        if (!queueState.canSubmitNew) {
          return NextResponse.json(
            {
              error:
                queueState.errorMessage ||
                "You have reached the review or approved payment queue limit.",
              limitReached: true,
              limitType: queueState.blockReason,
              pendingCount: queueState.approvedUnpaidCount,
              inReviewCount: queueState.inReviewCount,
            },
            { status: 400 }
          );
        }
      }
    }

    // Security (C-14): Never accept client-supplied adData.id for new submissions (prevents destructive IDOR)
    const adId = editingId || crypto.randomUUID();
    const isAdmin = isAdminEmail(emailLower);
    let resolvedOwnerEmail = emailLower;
    let ownerCountryForPricing: string | null = userProfile?.country || null;
    let preloadedActiveAd: any = null;
    let preloadedDraftAd: any = null;
    let preloadedCompletedAd: any = null;
    let prevCountryForEvict: string | null = null;
    if (editingId) {
      let activeLookup = await supabaseAdmin
        .from("addsactive")
        .select("id, user_email, country, total_cost, boosted_amount, is_boosted, boosted_at, impressions, cost_per_impression, campaign_days, scheduled_end_at, extension_days_used, allow_new_signups, allow_smart_broadening, broadening_control_updated_at, is_ad_credit_campaign, unmonetized_only")
        .eq("id", editingId)
        .maybeSingle();
      if (
        activeLookup.error &&
        (activeLookup.error.code === "42703" || /column .* does not exist/i.test(String(activeLookup.error.message || "")))
      ) {
        activeLookup = await supabaseAdmin
          .from("addsactive")
          .select("id, user_email, country, total_cost, boosted_amount, is_boosted, boosted_at, impressions, cost_per_impression, campaign_days")
          .eq("id", editingId)
          .maybeSingle();
      }
      const [{ data: draftAd }, { data: completedAd }] = await Promise.all([
        supabaseAdmin
          .from("adds")
          .select("id, user_email, country, is_ad_credit_campaign, unmonetized_only")
          .eq("id", editingId)
          .maybeSingle(),
        supabaseAdmin
          .from("completed_ads")
          .select("id, user_email, country, is_ad_credit_campaign, unmonetized_only")
          .eq("id", editingId)
          .maybeSingle(),
      ]);
      const activeAd = activeLookup.data;
      if (
        (activeAd as any)?.is_ad_credit_campaign === true ||
        (activeAd as any)?.unmonetized_only === true ||
        (draftAd as any)?.is_ad_credit_campaign === true ||
        (draftAd as any)?.unmonetized_only === true ||
        (completedAd as any)?.is_ad_credit_campaign === true ||
        (completedAd as any)?.unmonetized_only === true
      ) {
        return NextResponse.json(
          {
            error: "Ad-credit campaigns cannot be boosted, bid on, funded with ad funds, or converted into paid campaigns.",
            code: "AD_CREDIT_IMMUTABLE",
          },
          { status: 403 }
        );
      }
      preloadedActiveAd = activeAd;
      preloadedDraftAd = draftAd;
      preloadedCompletedAd = completedAd;
      const existingOwner =
        activeAd?.user_email || draftAd?.user_email || completedAd?.user_email || null;
      prevCountryForEvict =
        typeof (activeAd?.country ?? draftAd?.country ?? completedAd?.country) === "string"
          ? String(activeAd?.country ?? draftAd?.country ?? completedAd?.country)
          : null;
      if (!activeAd && !draftAd && !completedAd) {
        return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
      }
      if (existingOwner && String(existingOwner).toLowerCase().trim() !== emailLower && !isAdmin) {
        return NextResponse.json(
          { error: "Forbidden: You do not have permission to edit this campaign." },
          { status: 403 }
        );
      }
      if (existingOwner) {
        resolvedOwnerEmail = String(existingOwner).toLowerCase().trim();
      }
      if (isAdmin && resolvedOwnerEmail !== emailLower) {
        const { data: ownerProf } = await supabaseAdmin
          .from("users")
          .select("country")
          .eq("email", resolvedOwnerEmail)
          .maybeSingle();
        ownerCountryForPricing = ownerProf?.country ?? null;
      }
    }
    const resolvedProductCtaLink =
      typeof adData.productCtaType === "string" && adData.productCtaType.trim().toLowerCase() === "none"
        ? null
        : adData.productCtaLink || null;

    const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
      adType: rawAdType,
      impressions: adData.impressions,
      costPerImpression: adData.costPerImpression ?? adData.cost_per_impression,
      isBidded: adData.isBidded ?? adData.is_bidded,
      bidPrice: adData.bidPrice ?? adData.bid_price,
      clientTotalCost: adData.totalCost ?? adData.total_cost,
      productCtaLink: resolvedProductCtaLink,
      userCountry: ownerCountryForPricing,
      isAdmin,
    });

    if (!pricing.ok) {
      return NextResponse.json({ error: pricing.error }, { status: pricing.status });
    }

    const rawButtons = Array.isArray(adData.adActionButtons ?? adData.ad_action_buttons)
      ? (adData.adActionButtons ?? adData.ad_action_buttons)
      : [];

    const pollValidation = validatePollPayload({
      adActionButtons: rawButtons,
      pollQuestion: adData.pollQuestion ?? adData.poll_question,
      pollOptions: adData.pollOptions ?? adData.poll_options,
    });
    if (!pollValidation.ok) {
      return NextResponse.json(
        { error: pollValidation.error, field: pollValidation.field },
        { status: pollValidation.status }
      );
    }

    const ctaValidation = validateAdCtasForCategory({
      adType: pricing.adCategory,
      adActionButtons: rawButtons,
      actionPhone: adData.actionPhone ?? adData.action_phone,
      actionWhatsapp: adData.actionWhatsapp ?? adData.action_whatsapp,
      actionWebsite: adData.actionWebsite ?? adData.action_website,
      actionEmail: adData.actionEmail ?? adData.action_email,
      actionIos: adData.actionIos ?? adData.action_ios,
      actionAndroid: adData.actionAndroid ?? adData.action_android,
      actionWatchNow: adData.actionWatchNow ?? adData.action_watch_now,
      productCtaLink: resolvedProductCtaLink,
      productCtaType: adData.productCtaType ?? adData.product_cta_type,
      actionDetails: adData.actionDetails,
    });
    if (!ctaValidation.ok) {
      return NextResponse.json({ error: ctaValidation.error }, { status: ctaValidation.status });
    }

    const normalizedActionButtons = Array.from(
      new Set(
        [
          ...rawButtons
            .map((b: unknown) => String(b || "").trim().toLowerCase())
            .filter((b: string) => Boolean(b) && (pollValidation.hasPoll || b !== "poll")),
          ...(pollValidation.hasPoll ? ["poll"] : []),
        ]
      )
    );

    const activeExtUsedForValidation = preloadedActiveAd
      ? Math.max(0, Math.min(30, Math.floor(Number(preloadedActiveAd.extension_days_used || 0))))
      : 0;
    const maxAllowedCampaignDays = preloadedActiveAd ? 90 + activeExtUsedForValidation : 90;
    const campaignDaysNum = Number(adData.campaignDays ?? adData.campaign_days ?? 1);
    if (
      !Number.isFinite(campaignDaysNum) ||
      campaignDaysNum < 1 ||
      campaignDaysNum > maxAllowedCampaignDays
    ) {
      return NextResponse.json(
        {
          error:
            activeExtUsedForValidation > 0
              ? `Campaign duration must be between 1 and ${maxAllowedCampaignDays} days (90 base + ${activeExtUsedForValidation} extended days).`
              : "Campaign duration must be between 1 and 90 days.",
        },
        { status: 400 }
      );
    }
    const normalizedCampaignDays = Math.floor(campaignDaysNum);

    if (!pricing.isAdminFreePost) {
      const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
        requestedImpressions: pricing.impressionsCount,
        userFrequencyCap: resolvedFreqCap,
        campaignDays: normalizedCampaignDays,
        targetingAll: resolvedTargetingAll,
        country: resolvedCountry,
        state: resolvedState,
        province: resolvedProvince,
        gender: resolvedGender,
        ageRange: resolvedAgeRange,
        employmentStatus: resolvedEmploymentStatus,
        industry: resolvedIndustry,
        interest: resolvedInterest,
        lifestyle: resolvedLifestyle,
        behavior: resolvedBehavior,
        personality: resolvedPersonality,
        advertiserEmail: emailLower,
      });

      if (capacity.telemetryAvailable && !capacity.allowed) {
        const publicCap = toPublicAdCapacityResponse(capacity);
        return NextResponse.json(
          {
            error: publicCap.message,
            capacityCapped: true,
            canPublish: false,
            availability: "unavailable",
            suggestBroadenTarget: publicCap.suggestBroadenTarget,
            suggestIncreaseFrequency: publicCap.suggestIncreaseFrequency,
          },
          { status: 400 }
        );
      }
    }

    // Store canonically in NGN so gateways, wallet balance, and earner payouts stay 100% consistent (C-02)
    const isBidded = pricing.isBidded;
    const effectiveRate = pricing.canonicalRateNgn;
    const bidPrice = pricing.isBidded ? pricing.canonicalRateNgn : null;
    const adCategory = pricing.adCategory;
    const impressionsCount = pricing.impressionsCount;
    const computedTotalCost = pricing.canonicalTotalCostNgn;

    // Check if editing an active delivering, queued, or completed campaign & verify ownership (prevents IDOR)
    let isDeliveringActive = false;
    let isBudgetIncreased = false;
    let wasCompleted = false;
    let activeAdForPreserve: Record<string, any> | null = null;
    if (editingId) {
      const activeAd = preloadedActiveAd;
      const completedAd = preloadedCompletedAd;
      if (activeAd) {
        isDeliveringActive = true;
        activeAdForPreserve = activeAd;
        const activeFundedTotal =
          Math.max(0, Number(activeAd.total_cost || 0) || 0) +
          Math.max(0, Number(activeAd.boosted_amount || 0) || 0);
        const activeImps = Number(activeAd.impressions || 0);
        const activeCpi = Number(activeAd.cost_per_impression || 0);
        const activeDays = Number(activeAd.campaign_days || 1);
        const specsIncreased =
          impressionsCount > activeImps ||
          effectiveRate > activeCpi + 0.01 ||
          normalizedCampaignDays > activeDays;
        isBudgetIncreased =
          computedTotalCost > activeFundedTotal + 0.01 &&
          (specsIncreased || activeFundedTotal <= 0);
      } else if (completedAd) {
        wasCompleted = true;
      }

      // Clean up previous review draft from adds scoped by ownership
      let delDraft = supabaseAdmin.from("adds").delete().eq("id", adId);
      if (!isAdmin) delDraft = delDraft.eq("user_email", emailLower);
      await delDraft;
    }

    const displayMutualBtn = (adData.displayMutualButton ?? adData.display_mutual_button) !== false;
    let ownerMutualsRaw: unknown = userProfile?.mutuals;
    if (resolvedOwnerEmail !== emailLower) {
      const { data: ownerProf } = await supabaseAdmin
        .from("users")
        .select("mutuals")
        .eq("email", resolvedOwnerEmail)
        .maybeSingle();
      ownerMutualsRaw = ownerProf?.mutuals;
    }
    const resolvedMutualTargets = displayMutualBtn
      ? normalizeMutualTargets(ownerMutualsRaw, resolvedOwnerEmail)
      : [];

    let resolvedAdminBrandName: string | null = null;
    let resolvedAdminHandle: string | null = null;
    let resolvedAdminLogoUrl: string | null = null;
    if (isAdmin) {
      resolvedAdminBrandName = sanitizeAdminBrandName(
        adData.customBrandName ??
          adData.custom_brand_name ??
          adData.customSponsorName ??
          adData.custom_sponsor_name
      );
      resolvedAdminHandle = sanitizeAdminBrandName(
        adData.customSponsorHandle ?? adData.custom_sponsor_handle
      );
      const rawLogo =
        adData.customLogoUrl ??
        adData.custom_logo_url ??
        adData.customSponsorLogo ??
        adData.custom_sponsor_logo;
      const logoRes = sanitizeAdminExternalUrl(rawLogo, "Custom Logo URL");
      if (!logoRes.ok) {
        return NextResponse.json({ error: logoRes.error }, { status: 400 });
      }
      resolvedAdminLogoUrl = logoRes.url;
    }

    const rawRetargetInput = adData.retargetSpec ?? adData.retarget_spec;
    const retargetDeclined = isAutoBroadenDeclined(rawRetargetInput);
    const preNormalizedRetarget = normalizeSavedAudienceSpec(rawRetargetInput);
    const ownerUserIdForRetarget =
      preNormalizedRetarget || retargetDeclined
        ? resolvedOwnerEmail === emailLower && userProfile?.id
          ? String(userProfile.id)
          : await resolveUserIdByEmail(resolvedOwnerEmail)
        : null;
    let strippedStaleRetarget = false;
    let resolvedRetargetSpec = preNormalizedRetarget && ownerUserIdForRetarget
      ? normalizeSavedAudienceSpec(rawRetargetInput, { serverAdvertiserId: ownerUserIdForRetarget })
      : null;
    if ((resolvedRetargetSpec || retargetDeclined) && ownerUserIdForRetarget && !isDeliveringActive) {
      try {
        const { getSavedAudienceSummary } = await import("@/lib/ads/savedAudienceServer");
        const audCheck = await getSavedAudienceSummary(ownerUserIdForRetarget);
        if (
          !audCheck.available ||
          audCheck.summary.hidden === true ||
          audCheck.summary.hasCompletedAd === false ||
          audCheck.summary.totalCount <= 0
        ) {
          resolvedRetargetSpec = null;
          strippedStaleRetarget = true;
        }
      } catch {
        // Fail safe when migration/cache is unavailable
      }
    }
    if (!strippedStaleRetarget && retargetDeclined) {
      return NextResponse.json(
        { error: AUTO_BROADEN_REQUIRED_MESSAGE },
        { status: 400 }
      );
    }
    if (preNormalizedRetarget && !ownerUserIdForRetarget) {
      return NextResponse.json(
        { error: "Unable to resolve account for saved audience. Please try again." },
        { status: 503 }
      );
    }
    const effectiveSubmitFreqCap =
      resolvedRetargetSpec && !resolvedRetargetSpec.includeNew
        ? Math.max(resolvedFreqCap, resolvedRetargetSpec.savedFrequencyCap)
        : resolvedFreqCap;

    // 4. Submit directly to 'adds' table (Pending Moderation Queue) — never auto-insert into addsactive!
    const baseAdRow: Record<string, any> = {
      id: adId,
      ad_type: adCategory,
      industry: resolvedIndustry,
      interest: resolvedInterest,
      lifestyle: resolvedLifestyle,
      behavior: resolvedBehavior,
      personality: resolvedPersonality,
      age_range: resolvedAgeRange,
      targeting_all: resolvedTargetingAll,
      impressions: impressionsCount,
      campaign_days: normalizedCampaignDays,
      user_frequency_cap: effectiveSubmitFreqCap,
      country: resolvedCountry,
      state: resolvedState,
      province: resolvedProvince,
      gender: resolvedGender,
      employment_status: resolvedEmploymentStatus,
      ad_media_type: adData.adMediaType || adData.ad_media_type || "image",
      ad_content: adData.adContent || adData.ad_content || "",
      ad_action_buttons: normalizedActionButtons,
      action_phone: (() => {
        const raw = adData.actionPhone || adData.action_phone;
        return raw ? normalizePhoneToE164(String(raw), { defaultCountry: ownerCountryForPricing }) || null : null;
      })(),
      action_whatsapp: (() => {
        const raw = adData.actionWhatsapp || adData.action_whatsapp;
        return raw ? normalizePhoneToE164(String(raw), { defaultCountry: ownerCountryForPricing }) || null : null;
      })(),
      action_website: adData.actionWebsite || adData.action_website || null,
      action_email: adData.actionEmail || adData.action_email || null,
      cost_per_impression: effectiveRate,
      total_cost:
        isDeliveringActive && !isBudgetIncreased && activeAdForPreserve
          ? Math.max(0, Number(activeAdForPreserve.total_cost || 0) || 0)
          : computedTotalCost,
      ...(isDeliveringActive && !isBudgetIncreased && activeAdForPreserve
        ? {
            boosted_amount: Math.max(0, Number(activeAdForPreserve.boosted_amount || 0) || 0),
            is_boosted: Boolean(
              activeAdForPreserve.is_boosted ||
                Number(activeAdForPreserve.boosted_amount || 0) > 0
            ),
            ...(activeAdForPreserve.boosted_at
              ? { boosted_at: activeAdForPreserve.boosted_at }
              : {}),
          }
        : {}),
      is_bidded: isBidded,
      bid_price: bidPrice,
      user_email: resolvedOwnerEmail,
      ad_media: adData.adMedia || adData.ad_media || null,
      display_mutual_button: displayMutualBtn,
      mutual_targets: resolvedMutualTargets,
      allow_bookmark: (adData.allowBookmark ?? adData.allow_bookmark) !== false,
      product_price: adData.productPrice ?? adData.product_price ?? null,
      product_name: adData.productName ?? adData.product_name ?? null,
      product_cta_type: (() => {
        const raw = typeof (adData.productCtaType ?? adData.product_cta_type) === "string"
          ? String(adData.productCtaType ?? adData.product_cta_type).trim()
          : "";
        if (!raw || raw.toLowerCase() === "none") return null;
        const knownLongCtas = new Set(["Learn More", "Visit Website"]);
        return knownLongCtas.has(raw) ? raw : raw.slice(0, 10);
      })(),
      product_cta_link: resolvedProductCtaLink,
      action_ios: adData.actionIos || adData.action_ios || null,
      action_android: adData.actionAndroid || adData.action_android || null,
      action_watch_now: adData.actionWatchNow || adData.action_watch_now || null,
      admin_statement: "Status: Pending review",
      is_paused: false,
      is_admin_post: pricing.isAdminFreePost,
      ...(isAdmin
        ? {
            custom_brand_name: resolvedAdminBrandName,
            custom_sponsor_name: resolvedAdminBrandName,
            custom_sponsor_handle: resolvedAdminHandle,
            custom_logo_url: resolvedAdminLogoUrl,
            custom_sponsor_logo: resolvedAdminLogoUrl,
          }
        : {}),
    };

    const rawScheduledStart = adData.scheduledStartAt || adData.scheduled_start_at || null;
    let parsedScheduledStart: string | null = null;
    if (rawScheduledStart && typeof rawScheduledStart === "string" && rawScheduledStart !== "immediate") {
      const dt = new Date(rawScheduledStart);
      if (!isNaN(dt.getTime())) {
        parsedScheduledStart = dt.toISOString();
      }
    }

    const pollDbFields = pollValidation.hasPoll
      ? {
          poll_question: pollValidation.pollQuestion,
          poll_options: pollValidation.pollOptions,
          poll_vote_counts: pollValidation.pollOptions.map(() => 0),
          poll_total_votes: 0,
        }
      : {
          poll_question: null,
          poll_options: [],
          poll_vote_counts: wasCompleted ? null : [],
          poll_total_votes: 0,
        };

    const completedResetFields = wasCompleted
      ? {
          completed_at: null,
          scheduled_start_at: null,
          scheduled_end_at: null,
          extension_days_used: 0,
          allow_new_signups: false,
          allow_smart_broadening: true,
          broadening_control_updated_at: null,
          rollover_balance: 0,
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
          poll_vote_counts: pollValidation.hasPoll
            ? pollValidation.pollOptions.map(() => 0)
            : null,
          poll_total_votes: 0,
          is_rollover: false,
          broadening_stage: 0,
          rollover_started_at: null,
          rollover_notified_at: null,
        }
      : {};

    const preservedActiveDeliveryFields =
      isDeliveringActive && activeAdForPreserve
        ? {
            ...(activeAdForPreserve.scheduled_end_at
              ? { scheduled_end_at: activeAdForPreserve.scheduled_end_at }
              : {}),
            ...(activeAdForPreserve.extension_days_used !== undefined &&
            activeAdForPreserve.extension_days_used !== null
              ? {
                  extension_days_used: Math.max(
                    0,
                    Math.min(30, Math.floor(Number(activeAdForPreserve.extension_days_used) || 0))
                  ),
                }
              : {}),
            ...(Number(activeAdForPreserve.campaign_days || 0) > Number(baseAdRow.campaign_days || 0)
              ? { campaign_days: Math.floor(Number(activeAdForPreserve.campaign_days)) }
              : {}),
            ...(activeAdForPreserve.broadening_control_updated_at
              ? {
                  broadening_control_updated_at: activeAdForPreserve.broadening_control_updated_at,
                  allow_new_signups: Boolean(activeAdForPreserve.allow_new_signups),
                  allow_smart_broadening: activeAdForPreserve.allow_smart_broadening !== false,
                }
              : {}),
          }
        : {};

    const fullUpsertPayload: Record<string, any> = {
      ...baseAdRow,
      ...pollDbFields,
      ...completedResetFields,
      ...preservedActiveDeliveryFields,
      retarget_spec: resolvedRetargetSpec,
      status: "pending_review",
      approved_at: null,
      // Security: Never tag active-campaign creative edits as "paid" so completing the live campaign
      // before admin approval cannot republish a 0-impression campaign for free (TOCTOU fix).
      payment_status: isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid",
      ...(isDeliveringActive && editingId ? { editing_id: editingId } : {}),
      is_ai_content: !!(adData.isAiContent ?? adData.is_ai_content),
      ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
    };

    const { error: upsertErr } = await supabaseAdmin.from("adds").upsert(fullUpsertPayload);

    if (upsertErr) {
      const isMissingCol =
        upsertErr.code === "42703" || /column .* does not exist/i.test(String(upsertErr.message || ""));
      if (!isMissingCol) {
        console.error("❌ Direct insert to adds failed:", upsertErr);
        return NextResponse.json(
          { error: "Something went wrong, please try again." },
          { status: 500 }
        );
      }
      const errMsg = String(upsertErr.message || "").toLowerCase();
      const fallbackPayload: Record<string, any> = { ...fullUpsertPayload };
      if (errMsg.includes("editing_id")) delete fallbackPayload.editing_id;
      if (errMsg.includes("retarget_spec")) delete fallbackPayload.retarget_spec;
      if (errMsg.includes("allow_bookmark")) delete fallbackPayload.allow_bookmark;
      if (errMsg.includes("scheduled_start_at")) delete fallbackPayload.scheduled_start_at;
      if (errMsg.includes("custom_brand_name")) delete fallbackPayload.custom_brand_name;
      if (errMsg.includes("custom_logo_url")) delete fallbackPayload.custom_logo_url;
      if (errMsg.includes("custom_sponsor_logo")) delete fallbackPayload.custom_sponsor_logo;
      if (errMsg.includes("status") && !errMsg.includes("payment_status")) delete fallbackPayload.status;
      if (errMsg.includes("approved_at")) delete fallbackPayload.approved_at;
      if (errMsg.includes("payment_status")) delete fallbackPayload.payment_status;
      if (errMsg.includes("extension_days_used")) delete fallbackPayload.extension_days_used;
      if (errMsg.includes("allow_new_signups")) delete fallbackPayload.allow_new_signups;
      if (errMsg.includes("allow_smart_broadening")) delete fallbackPayload.allow_smart_broadening;
      if (errMsg.includes("broadening_control_updated_at")) delete fallbackPayload.broadening_control_updated_at;
      if (errMsg.includes("rollover_balance")) delete fallbackPayload.rollover_balance;
      const { error: fallbackErr } = await supabaseAdmin.from("adds").upsert(fallbackPayload);
      if (fallbackErr) {
        console.error("❌ Direct insert to adds failed:", fallbackErr);
        return NextResponse.json(
          { error: "Something went wrong, please try again." },
          { status: 500 }
        );
      }
    }
    idemCommitted = true;

    // If NOT an active delivering ad, guarantee it is removed from active feed strictly scoped to owner (C-14)
    if (!isDeliveringActive && editingId) {
      let delActive = supabaseAdmin.from("addsactive").delete().eq("id", adId);
      if (!isAdmin) delActive = delActive.eq("user_email", emailLower);
      await delActive;
      invalidateActiveRetargetAdvertisersCache();
    }

    // Remove stale completed_ads row once adjusted submission succeeds in adds
    if (wasCompleted && editingId) {
      let delCompleted = supabaseAdmin.from("completed_ads").delete().eq("id", adId);
      if (!isAdmin) delCompleted = delCompleted.eq("user_email", emailLower);
      await delCompleted;
    }

    const ownerUserId =
      resolvedOwnerEmail === emailLower && userProfile?.id
        ? String(userProfile.id)
        : await resolveUserIdByEmail(resolvedOwnerEmail);
    const notifRow = {
      user_email: resolvedOwnerEmail,
      ...(ownerUserId ? { user_id: ownerUserId } : {}),
      title: editingId ? "Ad In Review" : "Ad Submitted",
      message: editingId
        ? "Your updated ad is in review. Pay to publish once approved."
        : "Your ad is in review. Once approved, pay in My Ads to go live.",
    };
    if (editingId) {
      evictAdFromL1FeedCaches(String(adId));
    }
    const postWriteOps: Promise<unknown>[] = [
      Promise.resolve(supabaseAdmin.from("notifications").insert([notifRow])).catch(() => {}),
      invalidateCachedUserCampaigns(resolvedOwnerEmail).catch(() => {}),
      (async () => {
        try {
          const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady()) {
            const { deleteRedisKeysClusterSafe } = await import("@/lib/redis/clusterKeys");
            const delKeys = ["admin:overview:stats", "admin:overview:stats:v2"];
            if (editingId) {
              delKeys.push(`ad:detail:${adId}`, `ad:public:status:${adId}`);
            }
            const cacheTasks: Promise<unknown>[] = [
              typeof (redisConnection as any).incr === "function"
                ? redisConnection.incr("admin:campaigns:version")
                : redisConnection.del("admin:campaigns:ad-approvals:0:10:"),
              deleteRedisKeysClusterSafe(redisConnection, delKeys),
            ];
            if (editingId) {
              const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
              const countriesToEvict = [prevCountryForEvict, resolvedCountry]
                .filter((c): c is string => Boolean(c && c.trim()))
                .join(",");
              cacheTasks.push(
                evictAdFromRedisCategoryPools(redisConnection, String(adId), {
                  country: countriesToEvict || null,
                })
              );
            }
            await Promise.allSettled(cacheTasks);
          }
        } catch {}
      })(),
    ];
    if (resolvedOwnerEmail !== emailLower) {
      postWriteOps.push(invalidateCachedUserCampaigns(emailLower).catch(() => {}));
    }
    await Promise.all(postWriteOps);
    const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
    dispatchNotificationWebhook(notifRow).catch(() => {});
    const { recordUserConsent } = await import("@/lib/security/consentLog");
    void recordUserConsent({
      email: emailLower,
      policyType: "advertiser_guidelines",
      source: "campaign_submit",
      req,
      metadata: { adId: String(adId), isEdit: Boolean(editingId) },
    });

    const responsePayload = {
      success: true,
      message: editingId
        ? "Ad updated and placed in review. You will be notified once approved."
        : "Ad submitted for review. Once approved, complete payment in My Ads to go live.",
      adId,
      status: "pending_review",
      admin_statement: "Status: Pending review",
    };
    if (idemLockAcquired && idemResultKey && redisModRef?.isRedisReady()) {
      await redisModRef.default
        .set(idemResultKey, JSON.stringify(responsePayload), "EX", IDEMPOTENCY_TTL_SECONDS)
        .catch(() => {});
    }
    return NextResponse.json(responsePayload);
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/campaigns/submit:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    await releaseIdemLock();
  }
}
