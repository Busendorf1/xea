import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    // Per-user rate limit (CGNAT-safe) to prevent retry storms / spam floods at 500M+ scale
    const rateLimit = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "highlight_submit",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    // Check advertiser account status
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("ad_account_status, ad_ban_until, ad_ban_reason")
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
        return NextResponse.json(
          {
            error: `Your advertising access is currently restricted${reasonText}. Please contact our Help Center.`,
          },
          { status: 403 }
        );
      }
    }

    const body = await req.json();
    const highlightData = body?.highlightData || body;
    const editingId =
      body?.editingId || body?.editing_id || highlightData?.editingId || highlightData?.editing_id || null;

    if (!highlightData || typeof highlightData !== "object") {
      return NextResponse.json({ error: "Missing highlight data." }, { status: 400 });
    }

    const rawHlTargetLocations = Array.isArray(
      highlightData.targetLocations ?? highlightData.target_locations
    )
      ? (highlightData.targetLocations ?? highlightData.target_locations)
          .map((loc: unknown) => String(loc ?? "").trim())
          .filter(Boolean)
      : [];
    const resolvedInterest = String(
      highlightData.interest ?? highlightData.category ?? ""
    ).trim() || "General";
    const resolvedCountry =
      typeof highlightData.country === "string" && highlightData.country.trim()
        ? highlightData.country.trim()
        : null;
    const resolvedState =
      typeof highlightData.state === "string" && highlightData.state.trim()
        ? highlightData.state.trim()
        : null;
    const rawHlProvince =
      typeof highlightData.province === "string" && highlightData.province.trim()
        ? highlightData.province.trim()
        : typeof highlightData.location === "string" && highlightData.location.trim()
          ? highlightData.location.trim()
          : "";
    const resolvedProvince =
      rawHlProvince || (rawHlTargetLocations.length > 0 ? rawHlTargetLocations.join("; ") : null);

    // Enforce 2-Campaign Approved Payment Limit
    // Enforce highlight queue limits (max 3 in review; max 2 approved unpaid before payment required)
    if (!editingId) {
      const { data: userPendingNews, error: pendingErr } = await supabaseAdmin
        .from("news")
        .select("id, admin_statement")
        .eq("user_email", emailLower)
        .limit(25);

      if (!pendingErr && userPendingNews) {
        const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
        const queueState = evaluateCampaignQueueLimits(userPendingNews, "highlight");

        if (!queueState.canSubmitNew) {
          return NextResponse.json(
            {
              error:
                queueState.errorMessage ||
                "You have reached the highlight review or payment queue limit.",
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

    const isBidded = !!(highlightData.isBidded ?? highlightData.is_bidded);
    const rawBidPrice = highlightData.bidPrice ?? highlightData.bid_price;
    const parsedBidPrice = rawBidPrice !== undefined && rawBidPrice !== null && rawBidPrice !== ""
      ? parseFloat(String(rawBidPrice))
      : null;
    if (parsedBidPrice !== null && (!Number.isFinite(parsedBidPrice) || parsedBidPrice < 0)) {
      return NextResponse.json({ error: "Invalid highlight bid price." }, { status: 400 });
    }
    const bidPrice = parsedBidPrice;
    const highlightType =
      String(highlightData.highlightType ?? highlightData.highlight_type ?? "").trim().toLowerCase() === "feed"
        ? "feed"
        : "status";
    const dailyRetargetCap =
      highlightType === "feed"
        ? Math.max(1, Math.min(3, Math.floor(Number(highlightData.dailyRetargetCap ?? highlightData.daily_retarget_cap ?? 1))))
        : 1;
    const rawCampaignDays = Number(highlightData.campaignDays ?? highlightData.campaign_days ?? 1);
    if (!Number.isFinite(rawCampaignDays) || rawCampaignDays < 1 || rawCampaignDays > 90) {
      return NextResponse.json({ error: "Campaign duration must be between 1 and 90 days." }, { status: 400 });
    }
    const campaignDays = Math.floor(rawCampaignDays);
    const finalImageUrl = highlightData.image_url || highlightData.imageUrl;
    const resolvedIsAiContent = !!(highlightData.isAiContent ?? highlightData.is_ai_content);
    const resolvedSponsorName =
      highlightData.customSponsorName || highlightData.custom_sponsor_name || null;
    const resolvedSponsorHandle =
      highlightData.customSponsorHandle || highlightData.custom_sponsor_handle || null;

    const rawScheduledStart = highlightData.scheduledStartAt || highlightData.scheduled_start_at || null;
    let parsedScheduledStart: string | null = null;
    if (rawScheduledStart && typeof rawScheduledStart === "string" && rawScheduledStart !== "immediate") {
      const dt = new Date(rawScheduledStart);
      if (!isNaN(dt.getTime())) {
        parsedScheduledStart = dt.toISOString();
      }
    }

    if (!finalImageUrl) {
      return NextResponse.json({ error: "Highlight cover image is required." }, { status: 400 });
    }

    const { isAdminEmail } = await import("@/lib/authHelper");
    const isAdmin = isAdminEmail(emailLower);

    if (editingId) {
      // Check ownership across BOTH newsactive and news BEFORE modifying (prevents IDOR)
      const [{ data: activeHl }, { data: draftHl }] = await Promise.all([
        supabaseAdmin
          .from("newsactive")
          .select("id, user_email, campaign_days, bid_price, is_bidded, highlight_type, daily_retarget_cap")
          .eq("id", editingId)
          .maybeSingle(),
        supabaseAdmin
          .from("news")
          .select("id, user_email")
          .eq("id", editingId)
          .maybeSingle(),
      ]);

      const existingOwner = activeHl?.user_email || draftHl?.user_email || null;
      if (!activeHl && !draftHl) {
        return NextResponse.json({ error: "Highlight not found." }, { status: 404 });
      }
      if (existingOwner && String(existingOwner).toLowerCase().trim() !== emailLower && !isAdmin) {
        return NextResponse.json(
          { error: "Forbidden: You do not have permission to edit this highlight." },
          { status: 403 }
        );
      }

      const isDeliveringActive = !!activeHl;
      let isBudgetIncreased = false;
      if (activeHl) {
        const computeRetargetTierRate = (typeRaw: unknown, capRaw: unknown) => {
          const isFeed = String(typeRaw || "").trim().toLowerCase() === "feed";
          if (!isFeed) return 1000;
          const cap = Math.max(1, Math.min(3, Math.floor(Number(capRaw || 1))));
          let fee = 25000;
          for (let i = 1; i < cap; i++) fee = Number((fee * 2.75).toFixed(2));
          return fee;
        };
        const origDays = activeHl.campaign_days || 1;
        const origDefaultRate = computeRetargetTierRate(
          (activeHl as any).highlight_type,
          (activeHl as any).daily_retarget_cap
        );
        const origRate =
          activeHl.is_bidded && activeHl.bid_price ? Number(activeHl.bid_price) : origDefaultRate;
        const origCost = origDays * origRate;
        const newDefaultRate = computeRetargetTierRate(highlightType, dailyRetargetCap);
        const newCost = campaignDays * (isBidded && bidPrice ? Math.max(newDefaultRate, bidPrice) : newDefaultRate);
        isBudgetIncreased = newCost > origCost;
      }

      // Upsert into news scoped to owner email so existing drafts cannot be hijacked
      const ownerEmailForUpdate = existingOwner ? String(existingOwner).toLowerCase().trim() : emailLower;
      const baseHighlightRow = {
        id: editingId,
        title: highlightData.title,
        content: highlightData.content,
        image_url: finalImageUrl,
        interest: resolvedInterest,
        country: resolvedCountry,
        state: resolvedState,
        province: resolvedProvince,
        campaign_days: campaignDays,
        highlight_type: highlightType,
        daily_retarget_cap: dailyRetargetCap,
        broadening_stage: 0,
        is_bidded: isBidded,
        bid_price: bidPrice,
        custom_sponsor_name: resolvedSponsorName,
        custom_sponsor_handle: resolvedSponsorHandle,
        admin_statement: "Status: Pending review",
        user_email: ownerEmailForUpdate,
        is_admin_post: isAdmin,
        is_paused: false,
      };

      if (draftHl) {
        let query = supabaseAdmin
          .from("news")
          .update({
            ...baseHighlightRow,
            is_ai_content: resolvedIsAiContent,
            status: "pending_review",
            approved_at: null,
            payment_status: isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid",
            ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
          })
          .eq("id", editingId);
        if (!isAdmin) {
          query = query.eq("user_email", emailLower);
        }
        const { error: updErr } = await query;
        if (updErr) {
          let fbQuery = supabaseAdmin
            .from("news")
            .update({ ...baseHighlightRow, is_ai_content: resolvedIsAiContent })
            .eq("id", editingId);
          if (!isAdmin) fbQuery = fbQuery.eq("user_email", emailLower);
          const { error: fallbackErr } = await fbQuery;
          if (fallbackErr) throw fallbackErr;
        }
      } else {
        const { error: insErr } = await supabaseAdmin.from("news").insert({
          ...baseHighlightRow,
          is_ai_content: resolvedIsAiContent,
          status: "pending_review",
          approved_at: null,
          payment_status: isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid",
          ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
        });
        if (insErr) {
          const { error: fallbackErr } = await supabaseAdmin
            .from("news")
            .insert({ ...baseHighlightRow, is_ai_content: resolvedIsAiContent });
          if (fallbackErr) throw fallbackErr;
        }
      }

      if (!isDeliveringActive) {
        let delQuery = supabaseAdmin.from("newsactive").delete().eq("id", editingId);
        if (!isAdmin) delQuery = delQuery.eq("user_email", emailLower);
        await delQuery;
      }

      const notifRow = {
        user_email: emailLower,
        title: "Highlight In Review",
        message: `Your updated highlight "${highlightData.title}" is in review.`,
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateCachedUserCampaigns(emailLower);
      return NextResponse.json({
        success: true,
        message: "Highlight updated and placed in review.",
        highlightId: editingId,
        status: "pending_review",
        admin_statement: "Status: Pending review",
      });
    }

    const baseInsertRow: Record<string, any> = {
      title: highlightData.title,
      content: highlightData.content,
      image_url: finalImageUrl,
      interest: resolvedInterest,
      country: resolvedCountry,
      state: resolvedState,
      province: resolvedProvince,
      campaign_days: campaignDays,
      highlight_type: highlightType,
      daily_retarget_cap: dailyRetargetCap,
      broadening_stage: 0,
      is_bidded: isBidded,
      bid_price: bidPrice,
      custom_sponsor_name: resolvedSponsorName,
      custom_sponsor_handle: resolvedSponsorHandle,
      user_email: emailLower,
      is_admin_post: isAdmin,
      is_ai_content: resolvedIsAiContent,
      admin_statement: "Status: Pending review",
      is_paused: false,
    };

    let { data: inserted, error: insertErr } = await supabaseAdmin
      .from("news")
      .insert([
        {
          ...baseInsertRow,
          ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
        },
      ])
      .select("id")
      .single();

    if (insertErr && parsedScheduledStart) {
      const fbInsert = await supabaseAdmin
        .from("news")
        .insert([baseInsertRow])
        .select("id")
        .single();
      inserted = fbInsert.data;
      insertErr = fbInsert.error;
    }

    if (insertErr) throw insertErr;

    if (inserted?.id) {
      await supabaseAdmin.from("newsactive").delete().eq("id", inserted.id);
    }

    const notifRow = {
      user_email: emailLower,
      title: "Highlight Submitted",
      message: `"${highlightData.title}" is in review. Pay in My Highlights once approved.`,
    };
    await Promise.all([
      Promise.resolve(supabaseAdmin.from("notifications").insert([notifRow])).catch(() => {}),
      invalidateCachedUserCampaigns(emailLower).catch(() => {}),
    ]);
    const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
    dispatchNotificationWebhook(notifRow).catch(() => {});
    const { recordUserConsent } = await import("@/lib/security/consentLog");
    void recordUserConsent({
      email: emailLower,
      policyType: "advertiser_guidelines",
      source: "highlight_submit",
      req,
      metadata: { highlightId: String(inserted?.id || "") },
    });

    return NextResponse.json({
      success: true,
      message: "Highlight submitted for review. Once approved, pay in My Highlights to go live.",
      highlightId: inserted?.id,
      status: "pending_review",
      admin_statement: "Status: Pending review",
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/highlights/submit:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
