import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { overlayPendingCampaignMetrics } from "@/lib/impressionBuffer";
import { mergeActiveAdEditCounters } from "@/lib/ads/activeEditMerge";
import {
  applyPitchShardDeltasToRows,
  getPendingPitchShardDeltas,
} from "@/lib/bookmarks/pitchService";
import {
  getPendingAdGeoDeltas,
  overlayPendingGeoMetrics,
} from "@/lib/ads/adGeoBuffer";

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
      // Verify draft ownership before merging any live counters from addsactive.
      if (ad.user_email?.toLowerCase().trim() !== emailLower) {
        return NextResponse.json({ error: "Access denied. You do not own this campaign." }, { status: 403 });
      }
      // Check addsactive by editing_id (if draft uses a distinct UUID) or by draft id.
      const activeLookupId = ad.editing_id ? String(ad.editing_id).trim() : id;
      let { data: activeAd } = await supabaseAdmin
        .from("addsactive")
        .select("*")
        .eq("id", activeLookupId)
        .maybeSingle();
      if (!activeAd && activeLookupId !== id) {
        const fb = await supabaseAdmin
          .from("addsactive")
          .select("*")
          .eq("id", id)
          .maybeSingle();
        activeAd = fb.data;
      }
      if (activeAd && activeAd.user_email?.toLowerCase().trim() === emailLower) {
        isDeliveringActive = true;
        // Prefer live counter values, rollover state, boost state, and created_at from addsactive
        // so edits never show stale zeroed metrics.
        ad = {
          ...mergeActiveAdEditCounters(ad, activeAd, {
            targetId: String(activeAd.id || ad.id),
            isFreeAdmin: Boolean(activeAd.is_admin_post || ad.is_admin_post),
          }),
          daily_impression_count: activeAd.daily_impression_count ?? ad.daily_impression_count,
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

    const [[overlaidAdRaw], pitchShardDeltas, geoDeltas] = await Promise.all([
      overlayPendingCampaignMetrics([ad], {
        includeFraud: true,
        includeL1: true,
      }),
      getPendingPitchShardDeltas([String(ad.id || id)], { usePrimary: true }).catch(() => ({})),
      getPendingAdGeoDeltas([String(ad.id || id)]).catch(() => ({})),
    ]);
    const { _pendingMetricsOverlaid: _ignored, ...overlaidAdBase } = overlaidAdRaw as any;
    const [overlaidAd] = overlayPendingGeoMetrics(
      applyPitchShardDeltasToRows([overlaidAdBase], pitchShardDeltas),
      geoDeltas
    );
    const originalTotalCost = overlaidAd.is_admin_post
      ? 0
      : Number(
          (
            Math.max(0, Number(overlaidAd.total_cost || overlaidAd.cost || 0) || 0) +
            Math.max(0, Number(overlaidAd.boosted_amount || 0) || 0)
          ).toFixed(2)
        );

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
