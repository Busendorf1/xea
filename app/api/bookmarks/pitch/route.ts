import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  listPitchRequestsForAdvertiser,
  requestPitchForBuyer,
  sendPitchForAdvertiser,
} from "@/lib/bookmarks/pitchService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

export async function GET(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const rl = await checkRateLimit(request, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "pitch_list_get",
      identifier: email.toLowerCase().trim(),
    });
    if (!rl.allowed && rl.response) return rl.response;

    const url = new URL(request.url);
    const adId = url.searchParams.get("adId") || "";
    const cursor = url.searchParams.get("cursor") || null;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit ? parseInt(rawLimit, 10) : 30;

    const result = await listPitchRequestsForAdvertiser(email, adId, {
      limit: Number.isFinite(limit) ? limit : 30,
      cursor,
    });
    return NextResponse.json(result, { status: result.status, headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Error in GET /api/bookmarks/pitch:", err);
    return NextResponse.json(
      { success: false, error: "Unable to load pitch requests." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || "request").toLowerCase().trim();

    const rl = await checkRateLimit(request, {
      limit: action === "request" ? 25 : 30,
      windowSeconds: 60,
      identifierPrefix: `pitch_post_${action === "send" ? "send" : "request"}`,
      identifier: email.toLowerCase().trim(),
    });
    if (!rl.allowed && rl.response) return rl.response;

    if (action === "request") {
      const result = await requestPitchForBuyer(email, String(body?.adId || ""));
      return NextResponse.json(result, { status: result.status, headers: NO_STORE_HEADERS });
    }

    if (action === "send") {
      const result = await sendPitchForAdvertiser(
        email,
        String(body?.requestId || ""),
        body?.message
      );
      return NextResponse.json(result, { status: result.status, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(
      { success: false, error: "Unsupported pitch action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in POST /api/bookmarks/pitch:", err);
    return NextResponse.json(
      { success: false, error: "Unable to process pitch request." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
