/**
 * Shared client platform, device type, and geo country resolution helpers
 * for ClickHouse impression/interaction telemetry across Web API routes.
 */

type HeadersCarrier = Pick<Request, "headers"> | Headers | null | undefined;

function extractHeaders(input: HeadersCarrier): Headers | null {
  if (!input) return null;
  if (typeof (input as Headers).get === "function") {
    return input as Headers;
  }
  const maybeHeaders = (input as Pick<Request, "headers">).headers;
  if (maybeHeaders && typeof maybeHeaders.get === "function") {
    return maybeHeaders;
  }
  return null;
}

const MOBILE_UA_RE = /Mobile|Android|iP(hone|od|ad)/i;

/**
 * Resolves the ClickHouse `device_type` value for an incoming request.
 * Prioritizes the explicit `x-client-platform` header sent by mobile clients
 * (`ios` -> `"mobile_ios"`, `android` -> `"mobile_android"`, `web` -> UA check or `"desktop"`),
 * falling back to `user-agent` detection (or `"unknown"` when neither header is present).
 */
export function resolveClickHouseDeviceType(reqOrHeaders: HeadersCarrier): string {
  const headers = extractHeaders(reqOrHeaders);
  if (!headers) return "unknown";

  const platform = (headers.get("x-client-platform") || "").toLowerCase().trim();
  const ua = headers.get("user-agent") || "";

  if (platform === "ios") return "mobile_ios";
  if (platform === "android") return "mobile_android";
  if (platform === "web") {
    return ua && MOBILE_UA_RE.test(ua) ? "mobile" : "desktop";
  }

  if (!ua.trim()) return "unknown";
  return MOBILE_UA_RE.test(ua) ? "mobile" : "desktop";
}

/**
 * Resolves a standardized ISO-style country code for ClickHouse telemetry,
 * matching `traffic_geo_daily` (`lib/analytics/trafficTelemetry.ts`) conventions.
 * Checks `x-vercel-ip-country`, then `cf-ipcountry`, defaulting to `"XX"`.
 */
export function resolveClickHouseCountry(reqOrHeaders: HeadersCarrier): string {
  const headers = extractHeaders(reqOrHeaders);
  if (!headers) return "XX";

  const raw =
    headers.get("x-vercel-ip-country") ||
    headers.get("cf-ipcountry") ||
    "";
  if (!raw) return "XX";

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }

  const sanitized = decoded
    .replace(/[\u0000-\u001F\u007F|]+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 8);

  return sanitized || "XX";
}
