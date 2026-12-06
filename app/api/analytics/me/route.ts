import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmailWithBlockInfo } from "@/lib/authHelper";
import { normalizeClientTimeframe } from "@/lib/analytics/clientAnalyticsDefs";
import { getClientPersonalAnalytics } from "@/lib/analytics/clientAnalyticsService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function GET(req: NextRequest) {
  try {
    const authRes = await getAuthenticatedEmailWithBlockInfo(req, {
      allowMobileHeader: true,
    });

    if (authRes.blocked) {
      return NextResponse.json(
        {
          code: "ACCOUNT_BLOCKED",
          blocked: true,
          blockType: authRes.blocked.blockType || "permanent",
          blockedUntil: authRes.blocked.blockedUntil ?? null,
          reason: authRes.blocked.reason ?? null,
          error:
            authRes.blocked.message ||
            "Your account is currently blocked from accessing Paayh.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (!authRes.email) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // Strictly scoped to authenticated session email; ignore any query email/userId params.
    const range = normalizeClientTimeframe(req.nextUrl?.searchParams?.get("range"));
    const payload = await getClientPersonalAnalytics(authRes.email, range);

    return NextResponse.json(payload, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("❌ Error in GET /api/analytics/me:", err);
    return NextResponse.json(
      { error: "Failed to load personal analytics" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
