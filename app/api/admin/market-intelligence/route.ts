import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getOrComputeFallbackSnapshot } from "./snapshot";
import { handleSummaryView } from "./rollups";
import {
  handleAdvertiserAdsView,
  handleAdvertisersView,
  handleCampaignsView,
  handleListenersView,
} from "./views";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(req.url);
    const view = (searchParams.get("view") || "full").trim().toLowerCase();
    const fresh = searchParams.get("fresh") === "true" || searchParams.get("refresh") === "true";
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25", 10) || 25));
    const status = (searchParams.get("status") || "all").trim().toLowerCase();
    const category = (searchParams.get("category") || "all").trim().toLowerCase();
    const sort = (searchParams.get("sort") || "").trim().toLowerCase();
    const monetized = (searchParams.get("monetized") || "all").trim().toLowerCase();
    const search = searchParams.get("search") || "";
    const email = searchParams.get("email") || "";

    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    if (view === "summary") {
      const payload = await handleSummaryView(dbClient, fresh);
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "advertisers") {
      const payload = await handleAdvertisersView(dbClient, {
        page,
        limit,
        status,
        category,
        search,
        fresh,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "advertiser_ads") {
      const payload = await handleAdvertiserAdsView(dbClient, email);
      if (!payload.success) {
        return NextResponse.json(payload, { status: 400, headers: NO_STORE_HEADERS });
      }
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "campaigns") {
      const payload = await handleCampaignsView(dbClient, {
        page,
        limit,
        status,
        category,
        sort: sort || "spend",
        search,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "listeners") {
      const payload = await handleListenersView(dbClient, {
        page,
        limit,
        sort: sort || "earned",
        monetized,
        search,
        fresh,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    // Legacy "full" view retained for backwards compatibility
    const { snapshot, cached } = await getOrComputeFallbackSnapshot(dbClient, fresh);
    return NextResponse.json(
      {
        success: true,
        cached,
        ...snapshot,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Error in GET /api/admin/market-intelligence:", err);
    return NextResponse.json(
      { error: "Failed to load market intelligence" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
