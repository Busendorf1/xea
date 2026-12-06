import { NextRequest, NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import {
  checkRateLimit,
  clearInMemoryRateLimitPrefix,
  LOGIN_RATE_LIMIT_MAX,
  LOGIN_RATE_LIMIT_WINDOW_SECONDS,
} from "@/lib/edgeRateLimit";

async function clearRateLimitKeys(): Promise<number> {
  let deletedCount = clearInMemoryRateLimitPrefix("login");
  if (!isRedisReady()) return deletedCount;
  let cursor = "0";
  try {
    do {
      const [nextCursor, keys] = await redisConnection.scan(
        cursor,
        "MATCH",
        "ratelimit:*login:*",
        "COUNT",
        100
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        deletedCount += await redisConnection.del(...keys);
      }
    } while (cursor !== "0");
  } catch {}
  return deletedCount;
}

async function requireAdminResetAuth(req: NextRequest): Promise<NextResponse | null> {
  const authEmail = await getAuthenticatedEmail(req).catch(() => null);
  if (!authEmail || !isAdminEmail(authEmail)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return null;
}

// GET /api/auth/ratelimit?reset=all -> admin-only reset of login limits
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const reset = searchParams.get("reset");

    if (reset === "all" || reset === "true") {
      const denied = await requireAdminResetAuth(req);
      if (denied) return denied;
      const deletedCount = await clearRateLimitKeys();
      return NextResponse.json({
        success: true,
        message: `Successfully reset login limits for all accounts (${deletedCount} keys deleted).`,
        deletedCount,
      });
    }

    return NextResponse.json({
      success: true,
      limit: LOGIN_RATE_LIMIT_MAX,
      windowSeconds: LOGIN_RATE_LIMIT_WINDOW_SECONDS,
      message: "Login rate limit service active.",
    });
  } catch {
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

// POST /api/auth/ratelimit -> record attempt or admin reset
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({ action: "login" }));
    const action = typeof body?.action === "string" ? body.action : "login";

    // 1. Admin-only Explicit Reset Action
    if (action === "reset_all" || action === "reset") {
      const denied = await requireAdminResetAuth(req);
      if (denied) return denied;
      const deletedCount = await clearRateLimitKeys();
      return NextResponse.json({
        success: true,
        message: "Login limits reset for all accounts.",
        deletedCount,
      });
    }

    // Never prevent logout! Users must always be able to log out for security.
    if (action === "logout") {
      return NextResponse.json({ success: true, allowed: true });
    }

    // 2. Cryptographically verified admin sessions only (never trust unverified body.email)
    const verifiedEmail = await getAuthenticatedEmail(req).catch(() => null);
    if (verifiedEmail && isAdminEmail(verifiedEmail)) {
      return NextResponse.json({ success: true, allowed: true, exempt: true });
    }

    // 3. Non-production / local test environments are exempt
    if (process.env.NODE_ENV !== "production") {
      return NextResponse.json({ success: true, allowed: true, dev: true });
    }

    const rl = await checkRateLimit(req, {
      limit: LOGIN_RATE_LIMIT_MAX,
      windowSeconds: LOGIN_RATE_LIMIT_WINDOW_SECONDS,
      identifierPrefix: "login",
    });

    if (!rl.allowed) {
      return NextResponse.json(
        {
          error: "Too many sign-in attempts (limit: 5 per hour). Please try again later.",
          limit: LOGIN_RATE_LIMIT_MAX,
          retryAfter: rl.reset,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(rl.reset),
            "X-RateLimit-Limit": String(LOGIN_RATE_LIMIT_MAX),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(rl.reset),
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const attemptsUsed = Math.max(1, LOGIN_RATE_LIMIT_MAX - rl.remaining);
    return NextResponse.json({
      success: true,
      allowed: true,
      count: attemptsUsed,
      remaining: rl.remaining,
      limit: LOGIN_RATE_LIMIT_MAX,
    });
  } catch (err) {
    console.error("❌ Auth login rate limit error:", err);
    return NextResponse.json({ success: true, fallback: true });
  }
}
