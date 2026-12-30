import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  validateTrustedMediaUrl,
  validateTrustedMediaUrlList,
} from "@/lib/security/mediaUrlValidation";
import { assessAdDeliveryCapacity } from "../../../lib/ads/capacityEstimator";
import { validateAndComputeAdPricing } from "../../../lib/ads/pricingEnforcement";
import { validateAdCtasForCategory } from "../../../lib/ads/ctaRestrictions";
import {
  AUTO_BROADEN_REQUIRED_MESSAGE,
  isAutoBroadenDeclined,
  normalizeSavedAudienceSpec,
} from "../../../lib/ads/savedAudience";

export async function POST(request: NextRequest) {
  // Generous pre-auth IP DDoS shield (CGNAT-safe; per-user 15/min limit enforces below)
  const ipGuard = await checkRateLimit(request, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "adsubmit_ip_guard",
  });
  if (!ipGuard.allowed && ipGuard.response) {
    return ipGuard.response;
  }

  try {
    const email = await getAuthenticatedEmail(request);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    if (!emailLower) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = await checkRateLimit(request, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "adsubmit",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json();

    console.log("📥 Received ad submission request");

    const {
      adType,
      industry,
      interest,
      lifestyle,
      behavior,
      personality,
      ageRange,
      impressions,
      country,
      state,
      province,
      gender,
      employmentStatus,
      costPerImpression,
      totalCost,
      productCtaLink,
      isBidded,
      bidPrice,
      adContent,
      adMedia,
      hlsUrl,
      title
    } = body;

    const mediaCheck = validateTrustedMediaUrlList(adMedia ?? body?.ad_media);
    if (!mediaCheck.valid) {
      return NextResponse.json(
        { error: mediaCheck.error || "Invalid ad media URL." },
        { status: 400 }
      );
    }
    const hlsCheck = validateTrustedMediaUrl(hlsUrl ?? body?.hls_url);
    if (!hlsCheck.valid) {
      return NextResponse.json(
        { error: hlsCheck.error || "Invalid HLS stream URL." },
        { status: 400 }
      );
    }

    const isAdmin = isAdminEmail(emailLower);

    // Verify advertiser account status and pricing country before allowing ad creation
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("id, ad_account_status, ad_ban_until, ad_ban_reason, country")
      .eq("email", emailLower)
      .maybeSingle();
 
    if (userProfile) {
      const isRestricted =
        userProfile.ad_account_status === "perm_banned" ||
        userProfile.ad_account_status === "deactivated" ||
        (userProfile.ad_account_status === "temp_banned" &&
          userProfile.ad_ban_until &&
          new Date(userProfile.ad_ban_until) > new Date());
 
      if (isRestricted) {
        const reasonText = userProfile.ad_ban_reason ? ` (${userProfile.ad_ban_reason})` : "";
        const message =
          userProfile.ad_account_status === "temp_banned"
            ? `Your advertising access is temporarily paused${reasonText}. Please check back once the review period ends or reach out via Help Center.`
            : `Your advertising access is currently paused${reasonText}. Please contact our Help Center if you'd like to appeal or learn more.`;

        return NextResponse.json(
          {
            error: message,
            restricted: true,
            status: userProfile.ad_account_status,
          },
          { status: 403 }
        );
      }
    }

    const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
      adType,
      impressions,
      costPerImpression,
      isBidded,
      bidPrice,
      clientTotalCost: totalCost,
      productCtaLink,
      userCountry: userProfile?.country,
      isAdmin,
    });

    if (!pricing.ok) {
      return NextResponse.json({ error: pricing.error }, { status: pricing.status });
    }

    const ctaValidation = validateAdCtasForCategory({
      adType: pricing.adCategory,
      adActionButtons: body?.adActionButtons ?? body?.ad_action_buttons,
      actionPhone: body?.actionPhone ?? body?.action_phone,
      actionWhatsapp: body?.actionWhatsapp ?? body?.action_whatsapp,
      actionWebsite: body?.actionWebsite ?? body?.action_website,
      actionEmail: body?.actionEmail ?? body?.action_email,
      actionIos: body?.actionIos ?? body?.action_ios,
      actionAndroid: body?.actionAndroid ?? body?.action_android,
      actionWatchNow: body?.actionWatchNow ?? body?.action_watch_now,
      productCtaLink,
      productCtaType: body?.productCtaType ?? body?.product_cta_type,
      actionDetails: body?.actionDetails,
    });
    if (!ctaValidation.ok) {
      return NextResponse.json({ error: ctaValidation.error }, { status: ctaValidation.status });
    }

    const legacyTargetingAll = Boolean(body?.targetingAll ?? body?.targeting_all);

    if (!pricing.isAdminFreePost) {
      const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
        requestedImpressions: pricing.impressionsCount,
        userFrequencyCap: body?.userFrequencyCap ?? body?.user_frequency_cap ?? 1,
        campaignDays: body?.campaignDays ?? body?.campaign_days ?? 1,
        targetingAll: legacyTargetingAll,
        country: country || null,
        state: state || null,
        province: province || null,
        gender: gender || null,
        ageRange: ageRange || null,
        employmentStatus: employmentStatus || null,
        industry: industry || [],
        interest: interest || [],
        lifestyle: lifestyle || [],
        behavior: behavior || [],
        personality: personality || [],
        advertiserEmail: emailLower,
      });

      if (capacity.telemetryAvailable && !capacity.allowed) {
        return NextResponse.json(
          {
            error: capacity.message,
            capacityCapped: true,
            maxOrderableImpressions: capacity.maxOrderableImpressions,
          },
          { status: 400 }
        );
      }
    }

    const legacyFreqCap = Math.max(
      1,
      Math.min(5_000_000, Math.floor(Number(body?.userFrequencyCap ?? body?.user_frequency_cap ?? 1) || 1))
    );
    const legacyCampaignDays = Math.max(
      1,
      Math.min(90, Math.floor(Number(body?.campaignDays ?? body?.campaign_days ?? 1) || 1))
    );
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
            error: queueState.errorMessage || "Queue limit reached.",
            limitReached: true,
            limitType: queueState.blockReason,
          },
          { status: 400 }
        );
      }
    }

    const rawRetargetInput = body?.retargetSpec ?? body?.retarget_spec;
    const retargetDeclined = isAutoBroadenDeclined(rawRetargetInput);
    const preNormalizedRetarget = normalizeSavedAudienceSpec(rawRetargetInput);
    const ownerIdForRetarget =
      preNormalizedRetarget || retargetDeclined
        ? userProfile?.id
          ? String(userProfile.id)
          : null
        : null;
    let strippedStaleRetarget = false;
    let resolvedRetargetSpec = preNormalizedRetarget
      ? ownerIdForRetarget
        ? normalizeSavedAudienceSpec(rawRetargetInput, { serverAdvertiserId: ownerIdForRetarget })
        : null
      : null;

    if ((resolvedRetargetSpec || retargetDeclined) && ownerIdForRetarget) {
      try {
        const { getSavedAudienceSummary } = await import("@/lib/ads/savedAudienceServer");
        const audCheck = await getSavedAudienceSummary(ownerIdForRetarget);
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
    if (preNormalizedRetarget && !ownerIdForRetarget) {
      return NextResponse.json(
        { error: "Unable to resolve account for saved audience. Please try again." },
        { status: 503 }
      );
    }
    const effectiveLegacyFreqCap =
      resolvedRetargetSpec && !resolvedRetargetSpec.includeNew
        ? Math.max(legacyFreqCap, resolvedRetargetSpec.savedFrequencyCap)
        : legacyFreqCap;

    const adInsertRow: Record<string, any> = {
      user_email: emailLower,
      ad_type: pricing.adCategory,
      industry,
      interest,
      lifestyle,
      behavior,
      personality,
      age_range: ageRange,
      impressions: pricing.impressionsCount,
      user_frequency_cap: effectiveLegacyFreqCap,
      campaign_days: legacyCampaignDays,
      targeting_all: legacyTargetingAll,
      ...(resolvedRetargetSpec ? { retarget_spec: resolvedRetargetSpec } : {}),
      country,
      state,
      province,
      gender,
      employment_status: employmentStatus,
      cost_per_impression: pricing.canonicalRateNgn,
      total_cost: pricing.canonicalTotalCostNgn,
      is_bidded: pricing.isBidded,
      bid_price: pricing.isBidded ? pricing.canonicalRateNgn : null,
      ad_content: adContent || "",
      ad_media: mediaCheck.sanitized,
      hls_url: hlsCheck.sanitized,
      title: title || null,
      admin_statement: "Status: Pending review",
      status: "pending_review",
      payment_status: "unpaid",
      is_paused: false,
      is_admin_post: Boolean(pricing.isAdminFreePost),
      allow_bookmark: (body?.allow_bookmark ?? body?.allowBookmark) !== false,
      created_at: new Date().toISOString()
    };

    let { data, error } = await supabaseAdmin.from("adds").insert([adInsertRow]).select();
    if (
      error &&
      "retarget_spec" in adInsertRow &&
      (error.code === "42703" || /retarget_spec/i.test(String(error.message || "")))
    ) {
      const fallbackRow = { ...adInsertRow };
      delete fallbackRow.retarget_spec;
      const retryRes = await supabaseAdmin.from("adds").insert([fallbackRow]).select();
      data = retryRes.data;
      error = retryRes.error;
    }

    if (error) {
      console.error("❌ Supabase insert error:", JSON.stringify(error, null, 2));
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    console.log("✅ Ad inserted successfully for user:", emailLower);
    return NextResponse.json(
      { message: "Ad inserted successfully", data },
      { status: 200, headers: { Deprecation: "true" } }
    );
  } catch (error: any) {
    console.error("❌ Unexpected error in POST /api/adsubmit:", error);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
