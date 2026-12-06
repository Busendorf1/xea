import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { assessAdDeliveryCapacity } from "../../../lib/ads/capacityEstimator";
import { validateAndComputeAdPricing } from "../../../lib/ads/pricingEnforcement";
import { validateAdCtasForCategory } from "../../../lib/ads/ctaRestrictions";

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();

    console.log("📥 Received ad submission payload:", JSON.stringify(body, null, 2));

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

    const emailLower = email.toLowerCase().trim();
    const isAdmin = isAdminEmail(emailLower);

    // Verify advertiser account status and pricing country before allowing ad creation
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("ad_account_status, ad_ban_until, ad_ban_reason, country")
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

    if (!pricing.isAdminFreePost) {
      const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
        requestedImpressions: pricing.impressionsCount,
        userFrequencyCap: body?.userFrequencyCap ?? body?.user_frequency_cap ?? 1,
        campaignDays: body?.campaignDays ?? body?.campaign_days ?? 1,
        targetingAll: Boolean(body?.targetingAll),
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

    const legacyTargetingAll = Boolean(body?.targetingAll ?? body?.targeting_all);

    const { data, error } = await supabaseAdmin.from("adds").insert([
      {
        user_email: emailLower,
        ad_type: pricing.adCategory,
        industry,
        interest,
        lifestyle,
        behavior,
        personality,
        age_range: ageRange,
        impressions: pricing.impressionsCount,
        user_frequency_cap: legacyFreqCap,
        campaign_days: legacyCampaignDays,
        targeting_all: legacyTargetingAll,
        country,
        state,
        province,
        gender,
        employment_status: employmentStatus,
        cost_per_impression: pricing.canonicalRateNgn,
        cost: pricing.canonicalTotalCostNgn,
        is_bidded: pricing.isBidded,
        bid_price: pricing.isBidded ? pricing.canonicalRateNgn : null,
        ad_content: adContent || "",
        ad_media: adMedia || null,
        hls_url: hlsUrl || null,
        title: title || null,
        allow_bookmark: (body?.allow_bookmark ?? body?.allowBookmark) !== false,
        created_at: new Date().toISOString()
      },
    ]).select();

    if (error) {
      console.error("❌ Supabase insert error:", JSON.stringify(error, null, 2));
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    console.log("✅ Ad inserted successfully for user:", emailLower);
    return NextResponse.json({ message: "Ad inserted successfully", data }, { status: 200 });
  } catch (error: any) {
    console.error("❌ Unexpected error in POST /api/adsubmit:", error);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
