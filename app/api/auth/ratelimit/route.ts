import { NextRequest, NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import * as authHelper from "@/lib/authHelper";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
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
        const uniqueKeys: string[] = Array.from(new Set(keys.filter(Boolean)));
        if (typeof (redisConnection as any).pipeline === "function") {
          const pipe = (redisConnection as any).pipeline();
          if (pipe && typeof pipe.del === "function" && typeof pipe.exec === "function") {
            for (const key of uniqueKeys) {
              pipe.del(key);
            }
            const execRes = await pipe.exec();
            if (Array.isArray(execRes)) {
              for (const entry of execRes) {
                if (Array.isArray(entry)) {
                  const [err, val] = entry;
                  if (!err && Number.isFinite(Number(val))) deletedCount += Number(val);
                } else if (Number.isFinite(Number(entry))) {
                  deletedCount += Number(entry);
                }
              }
            }
            continue;
          }
        }
        const settled = await Promise.allSettled(
          uniqueKeys.map((k) => Promise.resolve().then(() => redisConnection.del(k)))
        );
        for (const res of settled) {
          if (res.status === "fulfilled" && Number.isFinite(Number(res.value))) {
            deletedCount += Number(res.value);
          }
        }
      }
    } while (cursor !== "0");
  } catch {}
  return deletedCount;
}

async function requireAdminResetAuth(
  req: NextRequest
): Promise<{ adminEmail: string | null; denied: NextResponse | null }> {
  let verifyFn: typeof authHelper.verifyAdminUser | undefined;
  try {
    verifyFn = authHelper.verifyAdminUser;
  } catch {
    verifyFn = undefined;
  }
  if (typeof verifyFn === "function") {
    const admin = await verifyFn(req).catch(() => null);
    if (!admin?.email) {
      return { adminEmail: null, denied: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    }
    return { adminEmail: admin.email, denied: null };
  }
  const email = await authHelper.getAuthenticatedEmail(req).catch(() => null);
  if (!email || !authHelper.isAdminEmail(email)) {
    return { adminEmail: null, denied: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { adminEmail: email.toLowerCase().trim(), denied: null };
}

// GET /api/auth/ratelimit?reset=all -> admin-only reset of login limits
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const reset = searchParams.get("reset");

    if (reset === "all" || reset === "true") {
      const { denied } = await requireAdminResetAuth(req);
      if (denied) return denied;
      return NextResponse.json(
        { error: "Method not allowed. Use POST /api/auth/ratelimit with { action: 'reset_all' }." },
        { status: 405, headers: { Allow: "POST" } }
      );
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
      const { adminEmail, denied } = await requireAdminResetAuth(req);
      if (denied || !adminEmail) return denied!;
      const deletedCount = await clearRateLimitKeys();
      await recordAdminAuditTrail({
        adminEmail,
        action: "reset_login_rate_limits",
        targetId: "global_login_ratelimit",
        targetType: "system_setting",
        reason: "Admin manually cleared login rate limit keys",
        newState: { deletedCount },
        req,
      }).catch(() => {});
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
    const verifiedEmail = await authHelper.getAuthenticatedEmail(req).catch(() => null);
    if (verifiedEmail && authHelper.isAdminEmail(verifiedEmail)) {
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
    if (process.env.NODE_ENV === "production") {
      return NextResponse.json(
        { error: "Rate limit service temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }
    return NextResponse.json({ success: true, fallback: true });
  }
}
