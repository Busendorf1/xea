import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  clearSavedAudienceForAdvertiser,
  getSavedAudienceFilteredCount,
  getSavedAudienceSummary,
} from "@/lib/ads/savedAudienceServer";
import { emptySavedAudienceSummary } from "@/lib/ads/savedAudience";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
};

/**
 * GET /api/campaigns/saved-audience
 * Returns O(1) privacy-safe counts only for the authenticated advertiser's saved audience history.
 * Zero emails, viewer IDs, names, or handles are ever returned.
 */
export async function GET(req: NextRequest) {
  const ipGuard = await checkRateLimit(req, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "saved_aud_ip",
  });
  if (!ipGuard.allowed && ipGuard.response) return ipGuard.response;

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
    }
    const cleanEmail = email.toLowerCase().trim();

    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "saved_aud_get",
      identifier: cleanEmail,
    });
    if (!rl.allowed && rl.response) return rl.response;

    const advertiserId = await resolveUserIdByEmail(cleanEmail);
    if (!advertiserId) {
      return NextResponse.json(
        { success: true, available: false, summary: emptySavedAudienceSummary() },
        { headers: NO_STORE_HEADERS }
      );
    }

    const { summary, available } = await getSavedAudienceSummary(advertiserId);
    return NextResponse.json(
      { success: true, available, summary },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("[GET /api/campaigns/saved-audience] error:", err);
    return NextResponse.json(
      { error: "Unable to load saved audience." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/campaigns/saved-audience
 * Computes privacy-safe matching count for multi-variable saved-audience filters.
 * Body: { includeMask, anyMask, excludeMask, ctaMask, categoryMask, recencyDays, minViews }
 * Strictly ignores any client-supplied advertiserId (always derived from authenticated session).
 */
export async function POST(req: NextRequest) {
  const ipGuard = await checkRateLimit(req, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "saved_aud_cnt_ip",
  });
  if (!ipGuard.allowed && ipGuard.response) return ipGuard.response;

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
    }
    const cleanEmail = email.toLowerCase().trim();

    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "saved_aud_cnt",
      identifier: cleanEmail,
    });
    if (!rl.allowed && rl.response) return rl.response;

    const body = await req.json().catch(() => ({}));
    const advertiserId = await resolveUserIdByEmail(cleanEmail);
    if (!advertiserId) {
      return NextResponse.json(
        { success: true, available: false, count: 0, isEstimate: false, capped: false },
        { headers: NO_STORE_HEADERS }
      );
    }

    const result = await getSavedAudienceFilteredCount(advertiserId, body?.filter ?? body);
    return NextResponse.json(
      {
        success: true,
        available: result.available,
        count: result.count,
        isEstimate: result.isEstimate,
        capped: result.capped,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("[POST /api/campaigns/saved-audience] error:", err);
    return NextResponse.json(
      { error: "Unable to count saved audience." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * DELETE /api/campaigns/saved-audience
 * O(1) instant Clear Saved Audience for the authenticated advertiser.
 * Sets logical cleared_at epoch, resets counters to 0, deletes <=16 shard rows,
 * and hides Saved Audience until the advertiser completes another paid ad.
 * Zero bulk DELETE on `advertiser_audience` and strictly scoped to session user.
 */
export async function DELETE(req: NextRequest) {
  const ipGuard = await checkRateLimit(req, {
    limit: 60,
    windowSeconds: 60,
    identifierPrefix: "saved_aud_clr_ip",
  });
  if (!ipGuard.allowed && ipGuard.response) return ipGuard.response;

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
    }
    const cleanEmail = email.toLowerCase().trim();

    const rl = await checkRateLimit(req, {
      limit: 10,
      windowSeconds: 60,
      identifierPrefix: "saved_aud_clr",
      identifier: cleanEmail,
    });
    if (!rl.allowed && rl.response) return rl.response;

    const advertiserId = await resolveUserIdByEmail(cleanEmail);
    if (!advertiserId) {
      return NextResponse.json(
        { error: "Unable to resolve advertiser account." },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const res = await clearSavedAudienceForAdvertiser(advertiserId);
    if (!res.success) {
      if (res.code === "MIGRATION_PENDING") {
        return NextResponse.json(
          { code: "MIGRATION_PENDING", error: "Clear audience update has not been applied yet." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { error: "Unable to clear saved audience right now. Please try again." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        clearedAt: res.clearedAt ?? null,
        audienceVersion: res.audienceVersion ?? 2,
        summary: res.summary ?? emptySavedAudienceSummary(),
        message: "Saved audience cleared. It will reappear after you complete a new ad.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("[DELETE /api/campaigns/saved-audience] error:", err);
    return NextResponse.json(
      { error: "Unable to clear saved audience right now. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
