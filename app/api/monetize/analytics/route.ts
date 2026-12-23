import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmailWithBlockInfo } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { normalizeClientTimeframe } from "@/lib/analytics/clientAnalyticsDefs";
import { getMonetizationAnalytics } from "@/lib/monetization/monetizationAnalytics";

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

    const emailLower = authRes.email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "monetize_analytics_get",
      identifier: emailLower,
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const range = normalizeClientTimeframe(req.nextUrl?.searchParams?.get("range"));
    const payload = await getMonetizationAnalytics(emailLower, range);

    return NextResponse.json(payload, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("GET /api/monetize/analytics error:", err);
    return NextResponse.json(
      { error: "Failed to load monetization analytics" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
