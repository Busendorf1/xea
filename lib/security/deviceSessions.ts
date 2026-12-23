import crypto from "crypto";
import type { NextRequest, NextResponse } from "next/server";

export const DEVICE_COOKIE_NAME = "paayh_device_id";
export const DEVICE_HEADER_NAME = "x-device-id";
export const DEVICE_REVOKED_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
export const DEVICE_TOUCH_THROTTLE_SEC = 300; // 5 min per device (500M-scale safe)
export const SESSION_ABSOLUTE_MAX_SEC = 60 * 60 * 24; // 24 hours absolute expiry
export const WEB_IDLE_TIMEOUT_SEC = 60 * 60; // 1 hour web inactivity re-sign-in
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;

export interface DeviceSessionMetadata {
  deviceName: string;
  os: string;
  clientType: "web" | "ios" | "android";
  approxLocation: string | null;
  userAgentSummary: string | null;
}

export interface UserSessionRecord {
  id: string;
  deviceName: string;
  os: string;
  clientType: "web" | "ios" | "android";
  approxLocation: string | null;
  lastActiveAt: string;
  createdAt: string;
  isCurrent: boolean;
}

export function hashDeviceId(rawDeviceId: string): string {
  const clean = String(rawDeviceId || "").trim();
  if (!clean) return "";
  return crypto.createHash("sha256").update(`paayh_dev_v1:${clean}`).digest("hex");
}

export function getRawDeviceIdFromRequest(req: NextRequest): string | null {
  const hdr = (req.headers.get(DEVICE_HEADER_NAME) || "").trim();
  if (hdr && DEVICE_ID_RE.test(hdr)) return hdr;
  const cookieVal = (req.cookies?.get?.(DEVICE_COOKIE_NAME)?.value || "").trim();
  if (cookieVal && DEVICE_ID_RE.test(cookieVal)) return cookieVal;
  return null;
}

export function extractOrMintDeviceId(req: NextRequest): {
  rawDeviceId: string;
  deviceIdHash: string;
  needsCookie: boolean;
} {
  const existing = getRawDeviceIdFromRequest(req);
  if (existing) {
    return {
      rawDeviceId: existing,
      deviceIdHash: hashDeviceId(existing),
      needsCookie: false,
    };
  }
  const minted = crypto.randomUUID();
  return {
    rawDeviceId: minted,
    deviceIdHash: hashDeviceId(minted),
    needsCookie: true,
  };
}

export function attachDeviceIdCookie(res: NextResponse, rawDeviceId: string): void {
  const isProd = process.env.NODE_ENV === "production";
  res.cookies.set(DEVICE_COOKIE_NAME, rawDeviceId, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
}

function safeDecodeCity(raw: string | null): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw).replace(/[\u0000-\u001F\u007F]+/g, "").trim();
  } catch {
    return raw.replace(/[\u0000-\u001F\u007F]+/g, "").trim();
  }
}

export function parseDeviceMetadata(req: NextRequest): DeviceSessionMetadata {
  const ua = (req.headers.get("user-agent") || "").trim();
  const explicitClient = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  const explicitName = (req.headers.get("x-device-name") || "")
    .replace(/[\u0000-\u001F\u007F]+/g, "")
    .trim()
    .slice(0, 60);

  let os = "Unknown OS";
  if (/iPhone|iPad|iPod/i.test(ua) || explicitClient === "ios") os = "iOS";
  else if (/Android/i.test(ua) || explicitClient === "android") os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
  else if (/CrOS/i.test(ua)) os = "ChromeOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";

  const clientType: "web" | "ios" | "android" =
    explicitClient === "ios"
      ? "ios"
      : explicitClient === "android"
      ? "android"
      : "web";

  const deviceName =
    explicitName ||
    (clientType === "ios"
      ? "Paayh iOS App"
      : clientType === "android"
      ? "Paayh Android App"
      : `${browser} on ${os}`);

  const city = safeDecodeCity(
    req.headers.get("x-vercel-ip-city") || req.headers.get("cf-ipcity")
  );
  const country = safeDecodeCity(
    req.headers.get("x-vercel-ip-country") || req.headers.get("cf-ipcountry")
  );
  const approxLocation =
    city && country
      ? `${city}, ${country}`.slice(0, 80)
      : country
      ? country.slice(0, 80)
      : city
      ? city.slice(0, 80)
      : null;

  return {
    deviceName: deviceName.slice(0, 80),
    os: os.slice(0, 40),
    clientType,
    approxLocation,
    userAgentSummary: ua ? ua.slice(0, 120) : null,
  };
}

export function deviceRevokedRedisKey(emailLower: string, deviceIdHash: string): string {
  return `session:revoked_dev:${emailLower}:${deviceIdHash}`;
}

export async function isDeviceSessionRevoked(
  email: string,
  rawDeviceId: string | null | undefined
): Promise<boolean> {
  if (!email || !rawDeviceId) return false;
  const cleanEmail = email.toLowerCase().trim();
  const deviceIdHash = hashDeviceId(rawDeviceId);
  if (!cleanEmail || !deviceIdHash) return false;

  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (isRedisReady()) {
      const flag = await redisConnection
        .get(deviceRevokedRedisKey(cleanEmail, deviceIdHash))
        .catch(() => null);
      if (flag) return true;
    }
  } catch {}
  return false;
}

export async function recordActiveDeviceSession(
  req: NextRequest,
  email: string,
  rawDeviceId: string,
  options?: {
    reactivate?: boolean;
    force?: boolean;
    forceNew?: boolean;
    sessionEpoch?: number | null;
  }
): Promise<{ revoked: boolean; reason?: string }> {
  const cleanEmail = email.toLowerCase().trim();
  const deviceIdHash = hashDeviceId(rawDeviceId);
  if (!cleanEmail || !deviceIdHash) return { revoked: false };

  const throttleKey = `session:touch:${cleanEmail}:${deviceIdHash}`;
  let shouldWrite = Boolean(options?.force || options?.reactivate || options?.forceNew);

  if (!shouldWrite) {
    try {
      const { default: redisConnection, isRedisReady } = await import("../redis");
      if (isRedisReady()) {
        const locked = await redisConnection
          .set(throttleKey, "1", "EX", DEVICE_TOUCH_THROTTLE_SEC, "NX")
          .catch(() => "SKIP");
        shouldWrite = locked === "OK";
      } else {
        // Avoid hammering Postgres when Redis is offline unless explicitly requested
        shouldWrite = false;
      }
    } catch {
      shouldWrite = false;
    }
  }

  if (!shouldWrite) return { revoked: false };

  const meta = parseDeviceMetadata(req);
  const idleTimeoutSeconds = meta.clientType === "web" ? WEB_IDLE_TIMEOUT_SEC : null;
  try {
    const { default: supabaseAdmin } = await import("../utils/dbAdmin");
    const { data, error } = await supabaseAdmin.rpc("upsert_user_session_atomic", {
      p_email: cleanEmail,
      p_device_id: deviceIdHash,
      p_device_name: meta.deviceName,
      p_os: meta.os,
      p_client_type: meta.clientType,
      p_approx_location: meta.approxLocation,
      p_user_agent_summary: meta.userAgentSummary,
      p_reactivate: Boolean(options?.reactivate),
      p_session_epoch:
        typeof options?.sessionEpoch === "number" && Number.isFinite(options.sessionEpoch)
          ? Math.floor(options.sessionEpoch)
          : null,
      p_max_age_seconds: SESSION_ABSOLUTE_MAX_SEC,
      p_idle_timeout_seconds: idleTimeoutSeconds,
      p_force_new: Boolean(options?.forceNew),
    });

    if (error) {
      return { revoked: false };
    }

    if (data?.revoked === true) {
      try {
        const { default: redisConnection, isRedisReady } = await import("../redis");
        if (isRedisReady()) {
          await redisConnection
            .set(deviceRevokedRedisKey(cleanEmail, deviceIdHash), "1", "EX", DEVICE_REVOKED_TTL_SEC)
            .catch(() => {});
        }
      } catch {}
      return { revoked: true, reason: typeof data?.reason === "string" ? data.reason : "revoked" };
    }

    if (options?.reactivate || options?.forceNew || data?.isNew === true) {
      try {
        const { default: redisConnection, isRedisReady } = await import("../redis");
        if (isRedisReady()) {
          await redisConnection.del(deviceRevokedRedisKey(cleanEmail, deviceIdHash)).catch(() => {});
        }
      } catch {}
    }
  } catch {}
  return { revoked: false };
}

export async function endCurrentDeviceSession(
  email: string,
  rawDeviceId: string | null | undefined,
  endReason: "signout" | "expired_24h" | "inactive_1h" | "revoked" = "signout"
): Promise<void> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  const deviceIdHash = rawDeviceId ? hashDeviceId(rawDeviceId) : null;
  try {
    const { default: supabaseAdmin } = await import("../utils/dbAdmin");
    await supabaseAdmin.rpc("end_current_user_session_atomic", {
      p_email: cleanEmail,
      p_device_id: deviceIdHash || null,
      p_end_reason: endReason,
    });
  } catch {}
  if (deviceIdHash) {
    await markDevicesRevokedInRedis(cleanEmail, [deviceIdHash]);
  }
}

export async function markDevicesRevokedInRedis(
  email: string,
  deviceIdHashes: string[]
): Promise<void> {
  if (!email || deviceIdHashes.length === 0) return;
  const cleanEmail = email.toLowerCase().trim();
  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (!isRedisReady()) return;
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = (redisConnection as any).pipeline();
      for (const h of deviceIdHashes) {
        if (!h) continue;
        pipe.set(deviceRevokedRedisKey(cleanEmail, h), "1", "EX", DEVICE_REVOKED_TTL_SEC);
      }
      await pipe.exec().catch(() => {});
    } else {
      await Promise.all(
        deviceIdHashes
          .filter(Boolean)
          .map((h) =>
            redisConnection
              .set(deviceRevokedRedisKey(cleanEmail, h), "1", "EX", DEVICE_REVOKED_TTL_SEC)
              .catch(() => {})
          )
      );
    }
  } catch {}
}
