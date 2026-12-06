import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  getBookmarkedFeedForUser,
  getBookmarkSummaryForUser,
  toggleBookmarkForUser,
} from "@/lib/bookmarks/bookmarkService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function GET(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = await checkRateLimit(request, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "bookmarks_get",
      identifier: email.toLowerCase().trim(),
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const url = new URL(request.url);
    const mode = url.searchParams.get("mode");
    if (mode === "summary" || url.searchParams.get("summary") === "1") {
      const summary = await getBookmarkSummaryForUser(email);
      return NextResponse.json({ success: true, ...summary }, { headers: NO_STORE_HEADERS });
    }

    const markViewed = url.searchParams.get("peek") !== "1";
    const feed = await getBookmarkedFeedForUser(email, { markViewed });
    return NextResponse.json({ success: true, ...feed }, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/bookmarks:", err);
    return NextResponse.json(
      { success: false, error: "Unable to load bookmarks right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = await checkRateLimit(request, {
      limit: 40,
      windowSeconds: 60,
      identifierPrefix: "bookmarks_post",
      identifier: email.toLowerCase().trim(),
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json().catch(() => ({}));
    const adId = String(body?.adId || body?.ad_id || "").trim();
    const rawAction = String(body?.action || "toggle").toLowerCase().trim();
    const action =
      rawAction === "add" ? "add" : rawAction === "remove" ? "remove" : "toggle";

    const result = await toggleBookmarkForUser(email, adId, action);
    if (!result.success) {
      return NextResponse.json(
        { success: false, code: result.code, error: result.error },
        { status: result.status || 400, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/bookmarks:", err);
    return NextResponse.json(
      { success: false, error: "Unable to update bookmark right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
