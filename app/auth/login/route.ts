import { NextRequest, NextResponse } from "next/server";
import { auth0 } from "@/lib/auth0";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import {
  checkRateLimit,
  LOGIN_RATE_LIMIT_MAX,
  LOGIN_RATE_LIMIT_WINDOW_SECONDS,
} from "@/lib/edgeRateLimit";

export const dynamic = "force-dynamic";

const ALLOWED_CONNECTIONS = new Set([
  "google-oauth2",
  "apple",
  "facebook",
  "twitter",
  "windowslive",
  "Username-Password-Authentication",
]);

const ALLOWED_SCREEN_HINTS = new Set(["login", "signup"]);
const ALLOWED_PROMPTS = new Set(["login", "consent", "select_account"]);
const DEFAULT_POST_LOGIN_PATH = "/logged-in?view=feed";

function sanitizeReturnTo(raw: string | null): string {
  if (!raw || typeof raw !== "string") return DEFAULT_POST_LOGIN_PATH;
  const trimmed = raw.trim();
  // Strictly allow only same-origin relative paths (reject //evil.com, https://, javascript:, backslashes)
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return DEFAULT_POST_LOGIN_PATH;
  }
  try {
    const parsed = new URL(trimmed, "https://paayh.com");
    if (parsed.origin !== "https://paayh.com") return DEFAULT_POST_LOGIN_PATH;
    if ((parsed.pathname === "/" || parsed.pathname === "/login") && !parsed.search && !parsed.hash) {
      return DEFAULT_POST_LOGIN_PATH;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return DEFAULT_POST_LOGIN_PATH;
  }
}

export async function GET(req: NextRequest) {
  if (process.env.NODE_ENV === "production") {
    const verifiedEmail = await getAuthenticatedEmail(req).catch(() => null);
    const isAdmin = Boolean(verifiedEmail && isAdminEmail(verifiedEmail));
    if (!isAdmin) {
      const rl = await checkRateLimit(req, {
        limit: LOGIN_RATE_LIMIT_MAX,
        windowSeconds: LOGIN_RATE_LIMIT_WINDOW_SECONDS,
        identifierPrefix: "login",
      });
      if (!rl.allowed) {
        const headers = {
          "Retry-After": String(rl.reset),
          "X-RateLimit-Limit": String(LOGIN_RATE_LIMIT_MAX),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(rl.reset),
          "Cache-Control": "no-store",
        };
        const accept = (req.headers.get("accept") || "").toLowerCase();
        if (accept.includes("text/html") && !accept.includes("application/json")) {
          const waitMins = Math.max(1, Math.ceil(rl.reset / 60));
          return new NextResponse(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Too Many Sign-In Attempts</title></head><body style="font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:64px auto;padding:24px;text-align:center;"><h2>Too many sign-in attempts</h2><p>You have reached the limit of ${LOGIN_RATE_LIMIT_MAX} sign-in attempts per hour. Please try again in about ${waitMins} minute(s).</p><p><a href="/">Back to Home</a></p></body></html>`,
            {
              status: 429,
              headers: {
                ...headers,
                "Content-Type": "text/html; charset=utf-8",
              },
            }
          );
        }
        return NextResponse.json(
          {
            error: "Too many sign-in attempts (limit: 5 per hour). Please try again later.",
            limit: LOGIN_RATE_LIMIT_MAX,
            retryAfter: rl.reset,
          },
          { status: 429, headers }
        );
      }
    }
  }

  const params = req.nextUrl.searchParams;
  const rawConnection = (params.get("connection") || "").trim();
  const rawScreenHint = (params.get("screen_hint") || "").trim().toLowerCase();
  const rawPrompt = (params.get("prompt") || "").trim().toLowerCase();
  const rawLoginHint = (params.get("login_hint") || "").trim();

  const authorizationParameters: Record<string, string> = {
    scope: "openid profile email",
  };

  if (rawConnection && ALLOWED_CONNECTIONS.has(rawConnection)) {
    authorizationParameters.connection = rawConnection;
  }
  if (rawScreenHint && ALLOWED_SCREEN_HINTS.has(rawScreenHint)) {
    authorizationParameters.screen_hint = rawScreenHint;
  }
  if (rawPrompt && ALLOWED_PROMPTS.has(rawPrompt)) {
    authorizationParameters.prompt = rawPrompt;
  } else {
    // Always ask the user to enter their email / re-authenticate instead of silently reusing
    // the previous browser/provider SSO session.
    authorizationParameters.prompt = "login";
  }
  authorizationParameters.max_age = "0";
  if (rawLoginHint && rawLoginHint.length <= 254 && rawLoginHint.includes("@")) {
    authorizationParameters.login_hint = rawLoginHint;
  }

  const loginOptions = {
    authorizationParameters,
    returnTo: sanitizeReturnTo(params.get("returnTo")),
  };

  try {
    return await auth0.startInteractiveLogin(loginOptions);
  } catch (err: any) {
    console.warn("Auth0 startInteractiveLogin first attempt failed, retrying:", err?.message || err);
    return await auth0.startInteractiveLogin(loginOptions);
  }
}
