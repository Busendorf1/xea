import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { sendBookmarkSalesMessage } from "@/lib/bookmarks/bookmarkService";

const RELEASE_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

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
  const emailLower = email.toLowerCase().trim();
  const rawIdemKey = String(request.headers.get("x-idempotency-key") || body?.idempotencyKey || "").trim();
  const idemRedisKey =
    rawIdemKey.length >= 8 ? `idempotency:bookmark_msg:${emailLower}:${rawIdemKey}` : "";
  const idemLockOwner = crypto.randomUUID();
  let acquiredIdemLock = false;
  if (idemRedisKey) {
    const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
    const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
    if (!isRedisReady()) {
      if (isStrictProd) {
        return NextResponse.json(
          {
            success: false,
            code: "IDEMPOTENCY_UNAVAILABLE",
            error: "Message idempotency guard is temporarily unavailable. Please retry shortly.",
            retryAfter: 15,
          },
          { status: 503, headers: { "Retry-After": "15" } }
        );
      }
    } else {
      const acquired = await redisConnection
        .set(idemRedisKey, idemLockOwner, "EX", 300, "NX")
        .catch(() => "OUTAGE");
      if (acquired === "OUTAGE") {
        return NextResponse.json(
          {
            success: false,
            code: "IDEMPOTENCY_UNAVAILABLE",
            error: "Message idempotency guard is temporarily unavailable. Please retry shortly.",
            retryAfter: 15,
          },
          { status: 503, headers: { "Retry-After": "15" } }
        );
      }
      if (!acquired) {
        return NextResponse.json(
          { success: false, error: "Duplicate message submission detected." },
          { status: 409 }
        );
      }
      acquiredIdemLock = true;
    }
  }
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const message = body?.message;
  const sendToken = body?.sendToken || body?.bookmark_send_token;

  const releaseIdemLock = async () => {
    if (!acquiredIdemLock) return;
    acquiredIdemLock = false;
    const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
    if (!isRedisReady()) return;
    if (typeof (redisConnection as any).eval === "function") {
      await (redisConnection as any)
        .eval(RELEASE_OWNER_LUA, 1, idemRedisKey, idemLockOwner)
        .catch(() => {});
    } else if (typeof (redisConnection as any).del === "function") {
      await redisConnection.del(idemRedisKey).catch(() => {});
    }
  };

  let result: Awaited<ReturnType<typeof sendBookmarkSalesMessage>>;
  try {
    result = await sendBookmarkSalesMessage(email, adId, message, sendToken);
  } catch (err) {
    console.error("[bookmark-message] Unexpected error:", err);
    await releaseIdemLock();
    return NextResponse.json(
      { success: false, code: "SEND_FAILED", error: "Unable to send bookmark message right now." },
      { status: 500 }
    );
  }
  if (!result.success) {
    const status = result.status || 400;
    if (
      status === 400 ||
      status === 403 ||
      status === 404 ||
      status === 429 ||
      status === 500 ||
      status === 503
    ) {
      await releaseIdemLock();
    }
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
