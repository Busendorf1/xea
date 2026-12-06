import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { sendBookmarkSalesMessage } from "@/lib/bookmarks/bookmarkService";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
  if (!email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rateLimit = await checkRateLimit(request, {
    limit: 20,
    windowSeconds: 60,
    identifierPrefix: "bookmark_message",
    identifier: email.toLowerCase().trim(),
  });
  if (!rateLimit.allowed && rateLimit.response) {
    return rateLimit.response;
  }

  const body = await request.json().catch(() => ({}));
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const message = body?.message;

  const result = await sendBookmarkSalesMessage(email, adId, message);
  if (!result.success) {
    return NextResponse.json(
      {
        success: false,
        code: result.code,
        error: result.error,
        ...(result.nextAllowedAt ? { nextAllowedAt: result.nextAllowedAt } : {}),
      },
      { status: result.status || 400 }
    );
  }

  return NextResponse.json(result);
}
