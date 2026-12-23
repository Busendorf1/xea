import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { PAAYH_LANGUAGES } from "@/lib/i18n/languages";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  Expires: "0",
};

const COMING_SOON_CODES = new Set<string>(
  PAAYH_LANGUAGES.filter((l) => l.status === "coming_soon").map((l) => l.code)
);

const requestSchema = z.object({
  languageCode: z.string().trim().min(2).max(16),
});

function detectClientType(req: NextRequest): "web" | "ios" | "android" {
  const p = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (p === "ios") return "ios";
  if (p === "android") return "android";
  return "web";
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Please sign in again." }, { status: 401, headers: NO_STORE_HEADERS });
    }
    const emailLower = email.toLowerCase().trim();

    const { data, error } = await supabaseAdmin
      .from("language_requests")
      .select("language_code")
      .eq("user_email", emailLower)
      .limit(20);

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42P01" || msg.includes("does not exist")) {
        return NextResponse.json(
          { success: true, requestedCodes: [], migrationPending: true },
          { status: 200, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { error: "Unable to load language requests." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const requestedCodes = Array.isArray(data)
      ? data.map((r: any) => String(r.language_code || "")).filter(Boolean)
      : [];

    return NextResponse.json(
      { success: true, requestedCodes },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("GET /api/language-request error:", err);
    return NextResponse.json(
      { error: "Unable to load language requests." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json(
        { error: "Please sign in to request a language." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 12,
      windowSeconds: 60,
      identifierPrefix: "language_request_post",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success || !COMING_SOON_CODES.has(parsed.data.languageCode)) {
      return NextResponse.json(
        { error: "Select a valid upcoming language to request." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const languageCode = parsed.data.languageCode;
    const clientType = detectClientType(req);

    const { data, error } = await supabaseAdmin.rpc("submit_language_request_atomic", {
      p_email: emailLower,
      p_language_code: languageCode,
      p_client_type: clientType,
    });

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42883" || error.code === "42P01" || msg.includes("does not exist")) {
        return NextResponse.json(
          { success: false, migrationPending: true, error: "Language requests setup is pending migration." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { error: "Could not save your language request." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    // Invalidate cached admin traffic+language views on fresh requests only
    if (isRedisReady() && data?.alreadyRequested === false) {
      Promise.all([
        redisConnection.del("admin:traffic_lang:v1:7").catch(() => {}),
        redisConnection.del("admin:traffic_lang:v1:30").catch(() => {}),
        redisConnection.del("admin:traffic_lang:v1:90").catch(() => {}),
      ]).catch(() => {});
    }

    return NextResponse.json(
      {
        success: true,
        languageCode,
        alreadyRequested: Boolean(data?.alreadyRequested),
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("POST /api/language-request error:", err);
    return NextResponse.json(
      { error: "Could not save your language request." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json(
        { error: "Please sign in to manage language requests." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 12,
      windowSeconds: 60,
      identifierPrefix: "language_request_delete",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    const rawCode =
      body && typeof body === "object" && "languageCode" in body
        ? (body as Record<string, unknown>).languageCode
        : req.nextUrl.searchParams.get("languageCode");
    const parsed = requestSchema.safeParse({ languageCode: rawCode });
    if (!parsed.success || !COMING_SOON_CODES.has(parsed.data.languageCode)) {
      return NextResponse.json(
        { error: "Select a valid upcoming language to undo." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const languageCode = parsed.data.languageCode;
    const { data, error } = await supabaseAdmin.rpc("withdraw_language_request_atomic", {
      p_email: emailLower,
      p_language_code: languageCode,
    });

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42883" || error.code === "42P01" || msg.includes("does not exist")) {
        return NextResponse.json(
          { success: false, migrationPending: true, error: "Undo setup is pending migration." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { error: "Could not undo your language request." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    if (isRedisReady() && data?.removed === true) {
      Promise.all([
        redisConnection.del("admin:traffic_lang:v1:7").catch(() => {}),
        redisConnection.del("admin:traffic_lang:v1:30").catch(() => {}),
        redisConnection.del("admin:traffic_lang:v1:90").catch(() => {}),
      ]).catch(() => {});
    }

    return NextResponse.json(
      {
        success: true,
        languageCode,
        removed: Boolean(data?.removed),
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("DELETE /api/language-request error:", err);
    return NextResponse.json(
      { error: "Could not undo your language request." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
