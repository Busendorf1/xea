import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { assessAdDeliveryCapacity } from "@/lib/ads/capacityEstimator";

export const dynamic = "force-dynamic";

function sanitizeForNonAdmin(assessment: any) {
  const canPublish = Boolean(assessment?.canPublish ?? assessment?.allowed);
  const availability: "available" | "tight" | "unavailable" =
    assessment?.availability ??
    (!assessment?.telemetryAvailable
      ? "available"
      : !canPublish
      ? "unavailable"
      : assessment?.status === "broadened_needed" || assessment?.broadeningApplied
      ? "tight"
      : "available");

  const safeMessage =
    typeof assessment?.message === "string" && !/\d/.test(assessment.message)
      ? assessment.message
      : !canPublish
      ? "Requested reach exceeds current availability for this target. Broaden your targeting or increase frequency per viewer to proceed."
      : availability === "tight"
      ? "Audience is tight for this target. Rollover will help deliver your campaign, or you can broaden targeting or increase frequency."
      : "Audience available — ready to publish.";

  const safeAdvice =
    typeof assessment?.locationAdvice === "string" && !/\d/.test(assessment.locationAdvice)
      ? assessment.locationAdvice
      : null;

  return {
    telemetryAvailable: Boolean(assessment?.telemetryAvailable),
    allowed: canPublish,
    canPublish,
    availability,
    status: availability,
    suggestBroadenTarget: Boolean(assessment?.suggestBroadenTarget),
    suggestIncreaseFrequency: Boolean(
      assessment?.suggestIncreaseFrequency ?? (!canPublish || availability === "tight")
    ),
    ...(assessment?.suggestChangeLocation !== undefined
      ? { suggestChangeLocation: Boolean(assessment.suggestChangeLocation) }
      : {}),
    ...(assessment?.locationPrecision ? { locationPrecision: assessment.locationPrecision } : {}),
    ...(safeAdvice ? { locationAdvice: safeAdvice } : {}),
    message: safeMessage,
  };
}

export async function POST(req: NextRequest) {
  // High pre-auth IP DDoS guard so 500M+ carrier CGNAT users never lock each other out
  const ipRateLimit = await checkRateLimit(req, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "ad_capacity_ip",
  });
  if (!ipRateLimit.allowed && ipRateLimit.response) {
    return ipRateLimit.response;
  }

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const emailLower = email.toLowerCase().trim();

    // Generous per-user slider rate limit so dynamic slider/input exploration stays responsive
    const userRateLimit = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "ad_capacity_user",
      identifier: emailLower,
    });
    if (!userRateLimit.allowed && userRateLimit.response) {
      return userRateLimit.response;
    }

    const isAdmin = isAdminEmail(emailLower);

    if (isAdmin && body?.bypassForAdmin === true) {
      return NextResponse.json({
        telemetryAvailable: true,
        allowed: true,
        canPublish: true,
        availability: "available",
        status: "available",
        suggestBroadenTarget: false,
        suggestIncreaseFrequency: false,
        message: "Admin delivery capacity verified.",
      });
    }

    const assessment = await assessAdDeliveryCapacity(supabaseAdmin, {
      requestedImpressions: Number(body?.impressions || body?.requestedImpressions || 0),
      userFrequencyCap: body?.userFrequencyCap ?? body?.user_frequency_cap ?? 1,
      campaignDays: body?.campaignDays ?? body?.campaign_days ?? 1,
      targetingAll: Boolean(body?.targetingAll ?? body?.targeting_all),
      country: body?.country ?? null,
      state: body?.state ?? null,
      province: body?.province ?? null,
      gender: body?.gender ?? null,
      ageRange: body?.ageRange ?? body?.age_range ?? null,
      employmentStatus: body?.employmentStatus ?? body?.employment_status ?? null,
      industry: body?.industry ?? null,
      interest: body?.interest ?? null,
      lifestyle: body?.lifestyle ?? null,
      behavior: body?.behavior ?? null,
      personality: body?.personality ?? null,
      advertiserEmail: emailLower,
      unmonetizedOnly: Boolean(body?.unmonetizedOnly ?? body?.unmonetized_only),
    });

    if (isAdmin && body?.includeInternalMetrics === true) {
      return NextResponse.json(assessment);
    }

    return NextResponse.json(sanitizeForNonAdmin(assessment));
  } catch (err: any) {
    console.error("❌ Error in POST /api/campaigns/capacity-check:", err);
    return NextResponse.json(
      { error: "Unable to verify delivery capacity." },
      { status: 500 }
    );
  }
}
