import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { overlayPendingHighlightMetrics } from "@/lib/impressionBuffer";
import { getCanonicalHighlightFloorRateNgn } from "@/lib/utils/currency";
import {
  clampDailyRetargetCap,
  computeFeedRetargetDailyCost,
} from "@/lib/highlights/highlightLifecycle";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Highlight ID parameter is required" }, { status: 400 });
    }

    const emailLower = email.toLowerCase().trim();

    const toPositiveFinite = (value: unknown): number => {
      const num = Number(value || 0);
      return Number.isFinite(num) && num > 0 ? num : 0;
    };

    let isDeliveringActive = false;
    let { data: highlight } = await supabaseAdmin
      .from("news")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (!highlight) {
      const { data: activeHl } = await supabaseAdmin
        .from("newsactive")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      highlight = activeHl;
      if (activeHl) isDeliveringActive = true;
    }

    if (!highlight) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    if (highlight.user_email?.toLowerCase().trim() !== emailLower) {
      return NextResponse.json({ error: "Access denied. You do not own this highlight." }, { status: 403 });
    }

    if (!isDeliveringActive) {
      const { data: activeHl } = await supabaseAdmin
        .from("newsactive")
        .select("id, user_email, campaign_days, bid_price, is_bidded, impression_count, total_cost, boosted_amount")
        .eq("id", id)
        .maybeSingle();
      const hasActiveOwner =
        activeHl && Object.prototype.hasOwnProperty.call(activeHl, "user_email");
      const activeOwner =
        hasActiveOwner && typeof (activeHl as any).user_email === "string"
          ? (activeHl as any).user_email.toLowerCase().trim()
          : "";
      if (activeHl && (!hasActiveOwner || activeOwner === emailLower)) {
        isDeliveringActive = true;
        const draftTotalCost = toPositiveFinite((highlight as any).total_cost);
        const activeTotalCost = toPositiveFinite((activeHl as any).total_cost);
        const draftBoostedAmount = toPositiveFinite((highlight as any).boosted_amount);
        const activeBoostedAmount = toPositiveFinite((activeHl as any).boosted_amount);
        highlight = {
          ...highlight,
          impression_count: Math.max(
            toPositiveFinite((highlight as any).impression_count),
            toPositiveFinite((activeHl as any).impression_count)
          ),
          ...(draftTotalCost > 0 || activeTotalCost > 0
            ? { total_cost: Math.max(draftTotalCost, activeTotalCost) }
            : {}),
          ...(draftBoostedAmount > 0 || activeBoostedAmount > 0
            ? { boosted_amount: Math.max(draftBoostedAmount, activeBoostedAmount) }
            : {}),
        };
      }
    }

    const [overlaidHighlight] = await overlayPendingHighlightMetrics([highlight]);

    const days = Math.max(1, Number(overlaidHighlight.campaign_days || 1));
    const isFeedHl = String((overlaidHighlight as any).highlight_type || "").trim().toLowerCase() === "feed";
    let billingCountry: string | null = null;
    try {
      const { data: ownerProf } = await supabaseAdmin
        .from("users")
        .select("country")
        .eq("email", emailLower)
        .maybeSingle();
      billingCountry = typeof ownerProf?.country === "string" ? ownerProf.country : null;
    } catch {}
    const baseFloor = getCanonicalHighlightFloorRateNgn(
      billingCountry,
      isFeedHl ? "feed" : "status"
    );
    const defaultFloor = isFeedHl
      ? computeFeedRetargetDailyCost(
          clampDailyRetargetCap((overlaidHighlight as any).daily_retarget_cap),
          baseFloor
        )
      : baseFloor;
    const rate = overlaidHighlight.is_bidded && overlaidHighlight.bid_price
      ? Math.max(defaultFloor, Number(overlaidHighlight.bid_price))
      : defaultFloor;
    const baseCost = toPositiveFinite((overlaidHighlight as any).total_cost);
    const boostCost = toPositiveFinite((overlaidHighlight as any).boosted_amount);
    const originalTotalCost = overlaidHighlight.is_admin_post
      ? 0
      : baseCost > 0 || boostCost > 0
      ? Number((baseCost + boostCost).toFixed(2))
      : days * rate;

    return NextResponse.json(
      {
        success: true,
        highlight: overlaidHighlight,
        isDeliveringActive,
        originalTotalCost,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Error in GET /api/highlights/details:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
