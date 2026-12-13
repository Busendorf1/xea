import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import { campaignsQueue } from "@/lib/queue";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { validateAndComputeAdPricing } from "@/lib/ads/pricingEnforcement";
import { validateAdCtasForCategory, validatePollPayload } from "@/lib/ads/ctaRestrictions";
import {
  assessAdDeliveryCapacity,
  toPublicAdCapacityResponse,
} from "@/lib/ads/capacityEstimator";
import { getCanonicalHighlightFloorRateNgn, getUserCurrency, convertUsdToNgn } from "@/lib/utils/currency";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { normalizeMutualTargets } from "@/lib/ads/mutualTargets";

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await checkRateLimit(request, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "campaigns_create",
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { type, payload } = body;

    if (!type || !payload || typeof payload !== "object") {
      return NextResponse.json({ error: "Missing type or payload" }, { status: 400 });
    }

    if (type !== "ad" && type !== "highlight") {
      return NextResponse.json({ error: "Invalid type. Must be 'ad' or 'highlight'" }, { status: 400 });
    }

    const cleanEmail = email.toLowerCase().trim();
    const userIsAdmin = isAdminEmail(cleanEmail);

    // Check advertiser account restrictions, country, and mutuals
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("ad_account_status, ad_ban_until, ad_ban_reason, country, mutuals")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (!userIsAdmin && userProfile) {
      const isRestricted =
        userProfile.ad_account_status === "perm_banned" ||
        userProfile.ad_account_status === "deactivated" ||
        (userProfile.ad_account_status === "temp_banned" &&
          userProfile.ad_ban_until &&
          new Date(userProfile.ad_ban_until) > new Date());
      if (isRestricted) {
        return NextResponse.json(
          { error: "Your advertising access is currently restricted." },
          { status: 403 }
        );
      }
    }

    // Enforce 3-in-review / 2-approved unpaid drafts queue limits
    if (!userIsAdmin) {
      const table = type === "ad" ? "adds" : "news";
      const { data: pendingRows } = await supabaseAdmin
        .from(table)
        .select("id, admin_statement")
        .eq("user_email", cleanEmail)
        .limit(10);
      const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
      const queueState = evaluateCampaignQueueLimits(
        pendingRows,
        type === "ad" ? "ad" : "highlight"
      );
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

    // Strict allowlist sanitization (C-15): strip admin_statement, approved_at, is_admin_post, total_cost, etc.
    const sanitizedPayload: Record<string, unknown> = {
      id: crypto.randomUUID(),
      user_email: cleanEmail,
      admin_statement: "Status: Pending review",
      status: "pending_review",
      payment_status: "unpaid",
      approved_at: null,
      is_paused: false,
      is_admin_post: false,
    };

    if (type === "ad") {
      const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
        adType: payload.ad_type ?? payload.adType,
        impressions: payload.impressions,
        costPerImpression: payload.cost_per_impression ?? payload.costPerImpression,
        isBidded: payload.is_bidded ?? payload.isBidded,
        bidPrice: payload.bid_price ?? payload.bidPrice,
        clientTotalCost: payload.total_cost ?? payload.totalCost,
        productCtaLink: payload.product_cta_link ?? payload.productCtaLink,
        userCountry: userProfile?.country,
        isAdmin: userIsAdmin,
      });
      if (!pricing.ok) {
        return NextResponse.json({ error: pricing.error }, { status: pricing.status });
      }

      const rawButtons = Array.isArray(payload.ad_action_buttons ?? payload.adActionButtons)
        ? (payload.ad_action_buttons ?? payload.adActionButtons)
        : [];

      const pollValidation = validatePollPayload({
        adActionButtons: rawButtons,
        pollQuestion: payload.poll_question ?? payload.pollQuestion,
        pollOptions: payload.poll_options ?? payload.pollOptions,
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
        actionPhone: payload.action_phone ?? payload.actionPhone,
        actionWhatsapp: payload.action_whatsapp ?? payload.actionWhatsapp,
        actionWebsite: payload.action_website ?? payload.actionWebsite,
        actionEmail: payload.action_email ?? payload.actionEmail,
        actionIos: payload.action_ios ?? payload.actionIos,
        actionAndroid: payload.action_android ?? payload.actionAndroid,
        actionWatchNow: payload.action_watch_now ?? payload.actionWatchNow,
        productCtaLink: payload.product_cta_link ?? payload.productCtaLink,
        productCtaType: payload.product_cta_type ?? payload.productCtaType,
        actionDetails: payload.actionDetails,
      });
      if (!ctaValidation.ok) {
        return NextResponse.json({ error: ctaValidation.error }, { status: ctaValidation.status });
      }

      const days = Number(payload.campaign_days ?? payload.campaignDays ?? 1);
      if (!Number.isFinite(days) || days < 1 || days > 90) {
        return NextResponse.json({ error: "Campaign duration must be between 1 and 90 days." }, { status: 400 });
      }
      const normalizedDays = Math.floor(days);
      const normalizedFreqCap = Math.max(
        1,
        Math.min(5_000_000, Math.floor(Number(payload.user_frequency_cap ?? payload.userFrequencyCap ?? 1)))
      );

      if (!pricing.isAdminFreePost) {
        const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
          requestedImpressions: pricing.impressionsCount,
          userFrequencyCap: normalizedFreqCap,
          campaignDays: normalizedDays,
          targetingAll: Boolean(payload.targeting_all ?? payload.targetingAll),
          country: payload.country ?? null,
          state: payload.state ?? null,
          province: payload.province ?? null,
          gender: payload.gender ?? null,
          ageRange: payload.age_range ?? payload.ageRange ?? [18, 65],
          employmentStatus: payload.employment_status ?? payload.employmentStatus ?? null,
          industry: Array.isArray(payload.industry) ? payload.industry : [],
          interest: Array.isArray(payload.interest) ? payload.interest : [],
          lifestyle: Array.isArray(payload.lifestyle) ? payload.lifestyle : [],
          behavior: Array.isArray(payload.behavior) ? payload.behavior : [],
          personality: Array.isArray(payload.personality) ? payload.personality : [],
          advertiserEmail: cleanEmail,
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

      const displayMutualBtn =
        (payload.display_mutual_button ?? payload.displayMutualButton) !== false;
      const resolvedMutualTargets = displayMutualBtn
        ? normalizeMutualTargets(userProfile?.mutuals, cleanEmail)
        : [];

      Object.assign(sanitizedPayload, {
        ad_type: pricing.adCategory,
        ad_content: String(payload.ad_content ?? payload.adContent ?? "").slice(0, 2000),
        ad_media_type: String(payload.ad_media_type ?? payload.adMediaType ?? "image"),
        ad_media: payload.ad_media ?? payload.adMedia ?? null,
        ad_action_buttons: normalizedActionButtons,
        action_phone: payload.action_phone ?? payload.actionPhone ?? null,
        action_whatsapp: payload.action_whatsapp ?? payload.actionWhatsapp ?? null,
        action_website: payload.action_website ?? payload.actionWebsite ?? null,
        action_email: payload.action_email ?? payload.actionEmail ?? null,
        action_ios: payload.action_ios ?? payload.actionIos ?? null,
        action_android: payload.action_android ?? payload.actionAndroid ?? null,
        action_watch_now: payload.action_watch_now ?? payload.actionWatchNow ?? null,
        impressions: pricing.impressionsCount,
        campaign_days: normalizedDays,
        user_frequency_cap: normalizedFreqCap,
        cost_per_impression: pricing.canonicalRateNgn,
        bid_price: pricing.isBidded ? pricing.canonicalRateNgn : null,
        is_bidded: pricing.isBidded,
        total_cost: pricing.canonicalTotalCostNgn,
        is_admin_post: pricing.isAdminFreePost,
        display_mutual_button: displayMutualBtn,
        mutual_targets: resolvedMutualTargets,
        targeting_all: Boolean(payload.targeting_all ?? payload.targetingAll),
        country: payload.country ?? null,
        state: payload.state ?? null,
        province: payload.province ?? null,
        gender: payload.gender ?? null,
        industry: Array.isArray(payload.industry) ? payload.industry : [],
        interest: Array.isArray(payload.interest) ? payload.interest : [],
        lifestyle: Array.isArray(payload.lifestyle) ? payload.lifestyle : [],
        behavior: Array.isArray(payload.behavior) ? payload.behavior : [],
        personality: Array.isArray(payload.personality) ? payload.personality : [],
        product_cta_type: payload.product_cta_type ?? payload.productCtaType ?? null,
        product_cta_link: payload.product_cta_link ?? payload.productCtaLink ?? null,
        poll_question: pollValidation.hasPoll ? pollValidation.pollQuestion : null,
        poll_options: pollValidation.hasPoll ? pollValidation.pollOptions : [],
        poll_vote_counts: pollValidation.hasPoll ? pollValidation.pollOptions.map(() => 0) : [],
        poll_total_votes: 0,
        allow_bookmark: (payload.allow_bookmark ?? payload.allowBookmark) !== false,
        is_ai_content: Boolean(payload.is_ai_content ?? payload.isAiContent),
      });
    } else {
      const title = String(payload.title || "").trim().slice(0, 160);
      const content = String(payload.content || "").trim().slice(0, 4000);
      if (!title || !content) {
        return NextResponse.json({ error: "Highlight title and content are required." }, { status: 400 });
      }
      const days = Math.max(1, Math.min(90, Math.floor(Number(payload.campaign_days ?? 1))));
      const floorNgn = getCanonicalHighlightFloorRateNgn(userProfile?.country);
      const isUsd = getUserCurrency(userProfile?.country) === "USD";
      const rawBid = payload.bid_price ? Number(payload.bid_price) : 0;
      const bidNgn = rawBid > 0 ? (isUsd && rawBid < 500 ? convertUsdToNgn(rawBid) : rawBid) : floorNgn;
      const dailyRateNgn = userIsAdmin ? 0 : Math.max(floorNgn, bidNgn);
      Object.assign(sanitizedPayload, {
        title,
        content,
        image_url: payload.image_url ?? null,
        interest: payload.interest ?? null,
        country: payload.country ?? null,
        state: payload.state ?? null,
        province: payload.province ?? null,
        campaign_days: days,
        is_bidded: !userIsAdmin && dailyRateNgn > floorNgn,
        bid_price: dailyRateNgn,
        total_cost: Math.round(dailyRateNgn * days),
        is_ai_content: Boolean(payload.is_ai_content ?? payload.isAiContent),
      });
    }

    const queuedJob = await campaignsQueue.add(`create-${type}`, {
      type,
      payload: sanitizedPayload,
    });

    if (!queuedJob) {
      // Fail-safe fallback when Redis/BullMQ is unavailable on serverless cold start (never silently drop submissions)
      const targetTable = type === "ad" ? "adds" : "news";
      const { error: directErr } = await supabaseAdmin.from(targetTable).insert([sanitizedPayload]);
      if (directErr) {
        console.error(`❌ Direct fallback insert to ${targetTable} failed:`, directErr);
        return NextResponse.json(
          { error: "Submission queue temporarily unavailable. Please try again." },
          { status: 503 }
        );
      }
    }

    // Invalidate Admin Approval Panel caches so newly submitted items appear immediately
    try {
      const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
      if (isRedisReady()) {
        await redisConnection
          .del(
            "admin:campaigns:ad-approvals:0:10:",
            "admin:campaigns:highlight-approvals:0:10:",
            "admin:overview:stats",
            "admin:overview:stats:v2"
          )
          .catch(() => {});
      }
    } catch {}

    return NextResponse.json({ success: true, queued: Boolean(queuedJob) });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/campaigns/create:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
