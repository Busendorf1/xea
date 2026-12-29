import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { pinBookmarkForUser } from "@/lib/bookmarks/bookmarkService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
    }

    const rateLimit = await checkRateLimit(request, {
      limit: 40,
      windowSeconds: 60,
      identifierPrefix: "bookmarks_pin",
      identifier: email.toLowerCase().trim(),
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json().catch(() => ({}));
    const adId = String(body?.adId || body?.ad_id || "").trim();
    const rawAction = String(body?.action || "toggle").toLowerCase().trim();
    const action =
      rawAction === "pin" ? "pin" : rawAction === "unpin" ? "unpin" : "toggle";

    const result = await pinBookmarkForUser(email, adId, action);
    if (!result.success) {
      const status = result.status || 400;
      const headers: Record<string, string> = {
        ...NO_STORE_HEADERS,
        ...(status === 503 ? { "Retry-After": "15" } : {}),
      };
      return NextResponse.json(
        {
          success: false,
          code: result.code,
          error: result.error,
          ...(typeof result.pinnedCount === "number" ? { pinnedCount: result.pinnedCount } : {}),
          ...(typeof result.maxPins === "number" ? { maxPins: result.maxPins } : {}),
          ...(Array.isArray(result.pinnedAdIds) ? { pinnedAdIds: result.pinnedAdIds } : {}),
        },
        { status, headers }
      );
    }

    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/bookmarks/pin:", err);
    return NextResponse.json(
      { success: false, error: "Unable to update pinned bookmark right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
