import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { verifyAdminUser } from "@/lib/authHelper";
import { overlayPendingCampaignMetrics } from "@/lib/impressionBuffer";
import { normalizeAdminAdRecord } from "@/lib/admin/adminCampaignShared";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Ad ID parameter is required" }, { status: 400 });
    }

    const cleanId = id.trim();
    const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    if (!UUID_RE.test(cleanId)) {
      return NextResponse.json({ error: "Invalid Ad ID format (must be a valid UUID)" }, { status: 400 });
    }

    // 1. Search in active ads table
    const { data: initialAd } = await supabaseAdmin
      .from("addsactive")
      .select("*")
      .eq("id", cleanId)
      .maybeSingle();

    let ad = initialAd;
    let table = "addsactive";

    // 2. If not found in addsactive, search in adds (pending review queue)
    if (!ad) {
      const { data: pendingAd } = await supabaseAdmin
        .from("adds")
        .select("*")
        .eq("id", cleanId)
        .maybeSingle();
      if (pendingAd) {
        ad = pendingAd;
        table = "adds";
      }
    }

    // 3. If not found in adds, search in completed_ads (archived)
    if (!ad) {
      const { data: completedAd } = await supabaseAdmin
        .from("completed_ads")
        .select("*")
        .eq("id", cleanId)
        .maybeSingle();
      if (completedAd) {
        ad = completedAd;
        table = "completed_ads";
      }
    }

    // 4. Fallback: search legacy addscompleted archive table
    if (!ad) {
      const { data: legacyCompletedAd } = await supabaseAdmin
        .from("addscompleted")
        .select("*")
        .eq("id", cleanId)
        .maybeSingle();
      if (legacyCompletedAd) {
        ad = legacyCompletedAd;
        table = "addscompleted";
      }
    }

    if (!ad) {
      return NextResponse.json(
        { error: `Ad campaign with ID '${cleanId}' was not found in database.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const [overlaidAd] = await overlayPendingCampaignMetrics([ad]);
    const normalizedAd = normalizeAdminAdRecord(overlaidAd || ad);

    return NextResponse.json(
      { success: true, ad: normalizedAd, table },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/ad-details:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
