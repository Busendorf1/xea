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
  const rawIdemKey = String(request.headers.get("x-idempotency-key") || body?.idempotencyKey || "").trim();
  if (rawIdemKey.length >= 8) {
    const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
    if (isRedisReady()) {
      const acquired = await redisConnection
        .set(
          `idempotency:bookmark_msg:${email.toLowerCase().trim()}:${rawIdemKey}`,
          "1",
          "EX",
          300,
          "NX"
        )
        .catch(() => "OUTAGE");
      if (!acquired && isRedisReady()) {
        return NextResponse.json(
          { success: false, error: "Duplicate message submission detected." },
          { status: 409 }
        );
      }
    }
  }
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const message = body?.message;
  const sendToken = body?.sendToken || body?.bookmark_send_token;

  const result = await sendBookmarkSalesMessage(email, adId, message, sendToken);
  if (!result.success) {
    const status = result.status || 400;
    return NextResponse.json(
      {
        success: false,
        code: result.code,
        error: result.error,
        ...(result.nextAllowedAt ? { nextAllowedAt: result.nextAllowedAt } : {}),
        ...(status === 503 ? { retryAfter: 15 } : {}),
      },
      {
        status,
        ...(status === 503 ? { headers: { "Retry-After": "15" } } : {}),
      }
    );
  }

  return NextResponse.json(result);
}
