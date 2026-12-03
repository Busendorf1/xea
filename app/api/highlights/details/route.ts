import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { overlayPendingHighlightMetrics } from "@/lib/impressionBuffer";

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
    } else {
      const { data: activeHl } = await supabaseAdmin
        .from("newsactive")
        .select("id, campaign_days, bid_price, is_bidded, impression_count")
        .eq("id", id)
        .maybeSingle();
      if (activeHl) {
        isDeliveringActive = true;
        highlight = {
          ...highlight,
          impression_count: Math.max(
            Number((highlight as any).impression_count || 0),
            Number((activeHl as any).impression_count || 0)
          ),
        };
      }
    }

    if (!highlight) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    if (highlight.user_email?.toLowerCase().trim() !== emailLower) {
      return NextResponse.json({ error: "Access denied. You do not own this highlight." }, { status: 403 });
    }

    const [overlaidHighlight] = await overlayPendingHighlightMetrics([highlight]);

    const days = overlaidHighlight.campaign_days || 1;
    const rate = overlaidHighlight.is_bidded && overlaidHighlight.bid_price ? Number(overlaidHighlight.bid_price) : 1000;
    const originalTotalCost = days * rate;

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
