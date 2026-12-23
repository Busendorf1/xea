// Edge-safe, zero-DB-cost traffic telemetry writer using Upstash REST Redis pipelines.
// Stores ONLY coarse geo counts (country, decoded city) and HyperLogLog unique visitor estimates (12 KB/day).
// Never stores raw IP addresses or blocks TTFB.
import type { NextRequest } from "next/server";

const STATIC_EXT_RE =
  /\.(?:js|css|map|png|jpg|jpeg|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|xml|txt|webmanifest)$/i;
const BOT_UA_RE =
  /bot|crawler|spider|preview|lighthouse|headless|uptime|pingdom|curl|wget|python-requests/i;
const TRAFFIC_REDIS_TTL_SEC = 40 * 24 * 60 * 60; // 40 days retention in Redis hot layer
const UPSTASH_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;

let quotaCircuitOpenUntil = 0;

function sanitizeGeoToken(raw: string | null, maxLen: number): string {
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return decoded
    .replace(/[\u0000-\u001F\u007F|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function getUtcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getClientPlatformFromRequest(request: NextRequest): "web" | "ios" | "android" {
  const explicit = (request.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (explicit === "ios") return "ios";
  if (explicit === "android") return "android";
  return "web";
}

export function shouldRecordTrafficRequest(request: NextRequest): boolean {
  if (request.method !== "GET") return false;

  const { pathname, searchParams } = request.nextUrl;
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/auth") ||
    pathname.startsWith("/cdn") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/api/admin") ||
    pathname.startsWith("/api/cron") ||
    STATIC_EXT_RE.test(pathname)
  ) {
    return false;
  }

  // Skip Next.js / browser prefetch & bot requests to avoid inflating traffic metrics or Redis quota
  if (
    request.headers.get("purpose") === "prefetch" ||
    request.headers.get("next-router-prefetch") === "1" ||
    request.headers.get("x-middleware-prefetch") === "1"
  ) {
    return false;
  }
  const ua = request.headers.get("user-agent") || "";
  if (ua && BOT_UA_RE.test(ua)) return false;

  // For API routes, ONLY sample mobile initial app-open requests (offset=0 or explicit session start)
  // so scroll pagination and polling never spam Redis.
  if (pathname.startsWith("/api/")) {
    const platform = getClientPlatformFromRequest(request);
    if (platform === "web") return false;
    if (pathname === "/api/feed") {
      const off = searchParams.get("offset");
      return !off || off === "0";
    }
    if (pathname === "/api/profile/sessions") {
      return request.headers.get("x-session-start") === "1";
    }
    return false;
  }

  // Require HTML navigation Accept header for web pageviews (or empty in tests/edge proxies)
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (accept && !accept.includes("text/html") && !accept.includes("*/*")) {
    return false;
  }

  return true;
}

async function computeDailyVisitorHash(request: NextRequest, dayKey: string): Promise<string> {
  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-real-ip") ||
    (request.headers.get("x-vercel-forwarded-for") || "").split(",").pop()?.trim() ||
    (request.headers.get("x-forwarded-for") || "").split(",").pop()?.trim() ||
    "";
  const ua = (request.headers.get("user-agent") || "").slice(0, 120);
  const raw = `${dayKey}|${ip}|${ua}`;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    const bytes = new Uint8Array(digest);
    let out = "";
    for (let i = 0; i < 8; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  } catch {
    return "";
  }
}

export async function recordEdgeTrafficNonBlocking(request: NextRequest): Promise<void> {
  try {
    if (!shouldRecordTrafficRequest(request)) return;
    if (Date.now() < quotaCircuitOpenUntil) return;

    const url = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
    const token = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
    if (!url || !token) return;

    const dayKey = getUtcDayKey();
    const platform = getClientPlatformFromRequest(request);
    const countryRaw =
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") ||
      "XX";
    const country = (sanitizeGeoToken(countryRaw, 8).toUpperCase() || "XX").replace(/[^A-Z0-9-]/g, "") || "XX";
    const cityRaw =
      request.headers.get("x-vercel-ip-city") ||
      request.headers.get("cf-ipcity") ||
      "";
    const city = sanitizeGeoToken(cityRaw, 48);
    const visitorHash = await computeDailyVisitorHash(request, dayKey);

    const dailyKey = `traffic:daily:${dayKey}`;
    const countryKey = `traffic:geo:country:${dayKey}`;
    const cityKey = `traffic:geo:city:${dayKey}`;
    const uvKey = `traffic:uv:${dayKey}`;

    const commands: Array<Array<string | number>> = [
      ["HINCRBY", dailyKey, "pv", 1],
      ["HINCRBY", dailyKey, platform, 1],
      ["EXPIRE", dailyKey, TRAFFIC_REDIS_TTL_SEC],
      ["HINCRBY", countryKey, country, 1],
      ["EXPIRE", countryKey, TRAFFIC_REDIS_TTL_SEC],
    ];
    if (city) {
      commands.push(["HINCRBY", cityKey, `${country}|${city}`, 1]);
      commands.push(["EXPIRE", cityKey, TRAFFIC_REDIS_TTL_SEC]);
    }
    if (visitorHash) {
      commands.push(["PFADD", uvKey, visitorHash]);
      commands.push(["EXPIRE", uvKey, TRAFFIC_REDIS_TTL_SEC]);
    }

    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(1200),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const lower = txt.toLowerCase();
      if (
        res.status === 429 ||
        lower.includes("quota") ||
        lower.includes("max requests") ||
        lower.includes("oom")
      ) {
        quotaCircuitOpenUntil = Date.now() + UPSTASH_CIRCUIT_COOLDOWN_MS;
      }
    }
  } catch {
    // Telemetry must NEVER disrupt user requests
  }
}
