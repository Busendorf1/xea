// Shared zero-DB-cost Upstash REST traffic telemetry writer for Supabase Edge Functions.
// Mirrors lib/analytics/trafficTelemetry.ts keys exactly so Web + iOS + Android aggregate seamlessly.
import { upstashPipeline } from "./rateLimit.ts";

const TRAFFIC_REDIS_TTL_SEC = 40 * 24 * 60 * 60;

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

function getPlatform(req: Request): "web" | "ios" | "android" {
  const p = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (p === "ios") return "ios";
  if (p === "android") return "android";
  return "web";
}

async function computeDailyVisitorHash(req: Request, dayKey: string, userIdHint?: string): Promise<string> {
  const ip =
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-real-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",").pop()?.trim() ||
    "";
  const ua = (req.headers.get("user-agent") || "").slice(0, 120);
  const raw = `${dayKey}|${userIdHint || ip}|${ua}`;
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

export function scheduleEdgeTrafficRecord(
  req: Request,
  userIdHint?: string,
): void {
  const task = (async () => {
    try {
      const dayKey = new Date().toISOString().slice(0, 10);
      const platform = getPlatform(req);
      const countryRaw =
        req.headers.get("cf-ipcountry") ||
        req.headers.get("x-vercel-ip-country") ||
        "XX";
      const country = (sanitizeGeoToken(countryRaw, 8).toUpperCase() || "XX").replace(/[^A-Z0-9-]/g, "") || "XX";
      const cityRaw =
        req.headers.get("cf-ipcity") ||
        req.headers.get("x-vercel-ip-city") ||
        "";
      const city = sanitizeGeoToken(cityRaw, 48);
      const visitorHash = await computeDailyVisitorHash(req, dayKey, userIdHint);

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

      await upstashPipeline(commands, 1200);
    } catch {
      // Telemetry must never disrupt Edge responses
    }
  })();

  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime && typeof runtime.waitUntil === "function") {
    try {
      runtime.waitUntil(task);
      return;
    } catch {
      // Fall through to detached promise
    }
  }
  task.catch(() => null);
}
