import { blindHashPIIEdge } from "./crypto.ts";

const PROD_ALLOWED_ORIGINS = new Set([
  "https://paayh.com",
  "https://www.paayh.com",
  "https://app.paayh.com",
  "https://xea.vercel.app",
]);

export const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "paayh",
  "paayhofficial",
  "paayh_official",
  "paayh_support",
  "paayh_admin",
  "support",
  "help",
  "helpcenter",
  "moderator",
  "mod",
  "staff",
  "official",
  "system",
  "security",
  "billing",
  "payments",
  "finance",
  "treasury",
  "root",
  "api",
  "auth",
  "login",
  "logout",
  "xea",
  "xea_admin",
  "xea_support",
  "noreply",
  "no-reply",
  "postmaster",
  "abuse",
]);

function isDevEnvironment(): boolean {
  const env = (
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("NODE_ENV") ||
    ""
  )
    .toLowerCase()
    .trim();
  if (env === "development" || env === "local" || env === "test") return true;
  if ((Deno.env.get("ALLOW_LOCALHOST_CORS") || "").toLowerCase().trim() === "true") {
    return true;
  }
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").toLowerCase();
  return (
    supaUrl.includes("localhost") ||
    supaUrl.includes("127.0.0.1") ||
    supaUrl.includes("host.docker.internal")
  );
}

function getExtraAllowedOrigins(): Set<string> {
  const extra = new Set<string>();
  const rawList = Deno.env.get("ALLOWED_CORS_ORIGINS") || "";
  for (const item of rawList.split(",")) {
    const clean = item.trim().replace(/\/+$/, "");
    if (clean) extra.add(clean);
  }
  const appBase = (Deno.env.get("APP_BASE_URL") || "").trim().replace(/\/+$/, "");
  if (appBase) extra.add(appBase);
  return extra;
}

export function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  const clean = origin.trim().replace(/\/+$/, "");
  if (PROD_ALLOWED_ORIGINS.has(clean) || getExtraAllowedOrigins().has(clean)) {
    return true;
  }
  if (isDevEnvironment()) {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean);
  }
  return false;
}

const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-auth, x-user-authorization, x-user-email, x-idempotency-key, x-device-id, x-client-platform, x-device-name, x-application-name, x-session-start, x-country-code, if-none-match",
  "Access-Control-Expose-Headers":
    "ETag, Retry-After, X-Cache, X-Guard, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Vary": "Origin",
};

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "https://paayh.com",
  ...BASE_CORS_HEADERS,
};

export function getCorsHeaders(req?: Request): Record<string, string> {
  const origin = req?.headers.get("origin") || null;
  if (origin && isAllowedOrigin(origin)) {
    return {
      "Access-Control-Allow-Origin": origin.trim().replace(/\/+$/, ""),
      ...BASE_CORS_HEADERS,
    };
  }
  // Native mobile requests carry no Origin header; untrusted browser origins receive no ACAO header.
  return { ...BASE_CORS_HEADERS };
}

export function handleCorsOptions(req: Request): Response {
  const origin = req.headers.get("origin");
  if (origin && !isAllowedOrigin(origin)) {
    return new Response("Origin not allowed", {
      status: 403,
      headers: { "Vary": "Origin" },
    });
  }
  return new Response("ok", { status: 200, headers: getCorsHeaders(req) });
}

export function withCors(res: Response, req: Request): Response {
  const headers = new Headers(res.headers);
  headers.delete("Access-Control-Allow-Origin");
  const cors = getCorsHeaders(req);
  for (const [k, v] of Object.entries(cors)) {
    headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
  req?: Request,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...getCorsHeaders(req),
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  message: string,
  status = 400,
  extra: Record<string, unknown> = {},
  req?: Request,
): Response {
  return jsonResponse({ error: message, ...extra }, status, {}, req);
}

export function isAdminEmail(email: string): boolean {
  const clean = email.toLowerCase().trim();
  if (!clean) return false;
  const configured = (Deno.env.get("ADMIN_EMAIL") || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(clean);
}

export const AFFILIATE_EMAILS = new Set<string>(
  (Deno.env.get("AFFILIATE_EMAILS") || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

export function sanitizeCsvArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((v) => String(v || "").trim()).filter(Boolean);
  }
  if (typeof val === "string") {
    return val
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeEmailHash(email: string): Promise<string> {
  return await blindHashPIIEdge(email);
}

export async function computePhoneHash(phone: string): Promise<string> {
  const raw = String(phone ?? "").trim();
  if (!raw || raw.toUpperCase().startsWith("PLACEHOLDER")) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return await blindHashPIIEdge(digits);
}
