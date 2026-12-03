import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { overlayPendingCampaignMetrics } from "@/lib/impressionBuffer";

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
      return NextResponse.json({ error: "Ad ID parameter is required" }, { status: 400 });
    }

    const emailLower = email.toLowerCase().trim();

    // Query adds (pending/review queue), addsactive (active), or completed_ads (archived)
    let isDeliveringActive = false;
    let { data: ad } = await supabaseAdmin
      .from("adds")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (!ad) {
      const { data: activeAd } = await supabaseAdmin
        .from("addsactive")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      ad = activeAd;
      if (activeAd) isDeliveringActive = true;
    } else {
      // If it exists in adds, check if it also exists in addsactive (an edit of an active ad)
      const { data: activeAd } = await supabaseAdmin
        .from("addsactive")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (activeAd) {
        isDeliveringActive = true;
        // Prefer live counter values from addsactive so edits never show stale zeroed metrics
        ad = {
          ...ad,
          impression_count: Math.max(Number(ad.impression_count || 0), Number(activeAd.impression_count || 0)),
          daily_impression_count: activeAd.daily_impression_count ?? ad.daily_impression_count,
          last_reset_date: activeAd.last_reset_date ?? ad.last_reset_date,
          fraud_intercepted_count: Math.max(
            Number(ad.fraud_intercepted_count || 0),
            Number(activeAd.fraud_intercepted_count || 0)
          ),
          clicks_phone: Math.max(Number(ad.clicks_phone || 0), Number(activeAd.clicks_phone || 0)),
          clicks_whatsapp: Math.max(Number(ad.clicks_whatsapp || 0), Number(activeAd.clicks_whatsapp || 0)),
          clicks_website: Math.max(Number(ad.clicks_website || 0), Number(activeAd.clicks_website || 0)),
          clicks_email: Math.max(Number(ad.clicks_email || 0), Number(activeAd.clicks_email || 0)),
          clicks_product_cta: Math.max(Number(ad.clicks_product_cta || 0), Number(activeAd.clicks_product_cta || 0)),
          clicks_ios: Math.max(Number(ad.clicks_ios || 0), Number(activeAd.clicks_ios || 0)),
          clicks_android: Math.max(Number(ad.clicks_android || 0), Number(activeAd.clicks_android || 0)),
          clicks_watch_now: Math.max(Number(ad.clicks_watch_now || 0), Number(activeAd.clicks_watch_now || 0)),
          clicks_read_more: Math.max(Number(ad.clicks_read_more || 0), Number(activeAd.clicks_read_more || 0)),
          clicks_poll: Math.max(Number(ad.clicks_poll || 0), Number(activeAd.clicks_poll || 0)),
          poll_vote_counts:
            Number(activeAd.poll_total_votes || 0) >= Number(ad.poll_total_votes || 0)
              ? (activeAd.poll_vote_counts ?? ad.poll_vote_counts)
              : ad.poll_vote_counts,
          poll_total_votes: Math.max(Number(ad.poll_total_votes || 0), Number(activeAd.poll_total_votes || 0)),
        };
      }
    }

    if (!ad) {
      const { data: completedAd } = await supabaseAdmin
        .from("completed_ads")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      ad = completedAd;
    }

    if (!ad) {
      return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    }

    if (ad.user_email?.toLowerCase().trim() !== emailLower) {
      return NextResponse.json({ error: "Access denied. You do not own this campaign." }, { status: 403 });
    }

    const [overlaidAdRaw] = await overlayPendingCampaignMetrics([ad], {
      includeFraud: true,
      includeL1: true,
    });
    const { _pendingMetricsOverlaid: _ignored, ...overlaidAd } = overlaidAdRaw as any;
    const originalTotalCost = Number(overlaidAd.total_cost || overlaidAd.cost || 0);

    return NextResponse.json(
      {
        success: true,
        ad: overlaidAd,
        isDeliveringActive,
        originalTotalCost,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );

  } catch (err: any) {
    console.error("❌ Error in GET /api/campaigns/details:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
