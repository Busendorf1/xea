import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeWeakEtag, isIfNoneMatchHit } from "@/lib/notifications/notificationCache";
import {
  getBookmarkedFeedForUser,
  getBookmarkSummaryForUser,
  toggleBookmarkForUser,
} from "@/lib/bookmarks/bookmarkService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const SUMMARY_CACHE_CONTROL = "private, no-cache, must-revalidate";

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
      const rawAdIdsParams = [
        ...url.searchParams.getAll("adIds"),
        ...url.searchParams.getAll("ad_ids"),
      ];
      const requestedAdIds = Array.from(
        new Set(
          rawAdIdsParams
            .flatMap((v) => String(v || "").split(","))
            .map((v) => v.trim())
            .filter(Boolean)
        )
      ).slice(0, 200);

      const summary = await getBookmarkSummaryForUser(email, {
        adIds: requestedAdIds.length > 0 ? requestedAdIds : undefined,
      });
      const etag =
        summary.etag ||
        computeWeakEtag({
          v: summary.version ?? 1,
          unreadCount: summary.unreadCount,
          totalBookmarks: summary.totalBookmarks,
          updatedAt: summary.updatedAt ?? 0,
          ...(summary.bookmarkedAdIds ? { bookmarkedAdIds: summary.bookmarkedAdIds } : {}),
        });
      const xCache = summary.cacheState || "MISS";
      const ifNoneMatch = request.headers.get("if-none-match");
      const skipCache = Boolean(summary.degraded || summary.membershipSkipped);

      if (!skipCache && isIfNoneMatchHit(ifNoneMatch, etag)) {
        return new NextResponse(null, {
          status: 304,
          headers: {
            ETag: etag,
            "Cache-Control": SUMMARY_CACHE_CONTROL,
            "X-Cache": xCache,
          },
        });
      }

      const headers: Record<string, string> = {
        ETag: etag,
        "Cache-Control": skipCache ? "no-store, no-cache, must-revalidate, max-age=0" : SUMMARY_CACHE_CONTROL,
        "X-Cache": xCache,
      };
      if (summary.degraded) {
        headers["Retry-After"] = "60";
        headers["X-Guard"] = "DB-SHED";
      }

      return NextResponse.json({ success: true, ...summary, etag }, { headers });
    }

    const markViewed = url.searchParams.get("peek") !== "1";
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit ? parseInt(rawLimit, 10) : 20;
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(50, parsedLimit)) : 20;
    const cursor = url.searchParams.get("cursor") || null;

    const feed = await getBookmarkedFeedForUser(email, { markViewed, limit, cursor });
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
      const status = result.status || 400;
      const headers: Record<string, string> = {
        ...NO_STORE_HEADERS,
        ...(status === 503 ? { "Retry-After": "15" } : {}),
      };
      return NextResponse.json(
        { success: false, code: result.code, error: result.error },
        { status, headers }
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
