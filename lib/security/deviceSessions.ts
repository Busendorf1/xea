import crypto from "crypto";
import type { NextRequest, NextResponse } from "next/server";

export const DEVICE_COOKIE_NAME = "paayh_device_id";
export const DEVICE_HEADER_NAME = "x-device-id";
export const DEVICE_REVOKED_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
export const DEVICE_TOUCH_THROTTLE_SEC = 300; // 5 min per device (500M-scale safe)
export const SESSION_ABSOLUTE_MAX_SEC = 60 * 60 * 24; // 24 hours absolute expiry
export const WEB_IDLE_TIMEOUT_SEC = SESSION_ABSOLUTE_MAX_SEC; // Keep sessions active for full 24h without mid-use idle logout
export const MIN_REVOCATION_EPOCH_MS = 1_000_000_000_000; // Sep 2001 — distinguishes real ms timestamps from legacy "1"
export const DEVICE_REV_L1_TTL_MS = 10_000; // 10s bounded L1 cache for Postgres fallback during Redis outage
const MAX_DEVICE_REV_CACHE = 5000;
const DEVICE_REV_DB_TIMEOUT_MS = 6000;
const MAX_DEVICE_COOKIE_CANDIDATES = 5;
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;

interface DeviceRevL1Entry {
  revokedAtMs: number | null;
  corrupt?: boolean;
  expiresAt: number;
}

const deviceRevL1Cache = new Map<string, DeviceRevL1Entry>();
const deviceRevEmailVersion = new Map<string, number>();
const inFlightDeviceRevLookups = new Map<
  string,
  Promise<{ checked: boolean; revokedAtMs: number | null; corrupt?: boolean }>
>();

function getDeviceRevEmailVersion(cleanEmail: string): number {
  return deviceRevEmailVersion.get(cleanEmail) || 0;
}

function bumpDeviceRevEmailVersion(cleanEmail: string): number {
  if (deviceRevEmailVersion.has(cleanEmail)) {
    const next = (deviceRevEmailVersion.get(cleanEmail) || 0) + 1;
    deviceRevEmailVersion.delete(cleanEmail);
    deviceRevEmailVersion.set(cleanEmail, next);
    return next;
  }
  if (deviceRevEmailVersion.size >= MAX_DEVICE_REV_CACHE) {
    const oldest = deviceRevEmailVersion.keys().next().value;
    if (oldest) deviceRevEmailVersion.delete(oldest);
  }
  deviceRevEmailVersion.set(cleanEmail, 1);
  return 1;
}

function setDeviceRevL1Cache(cacheKey: string, entry: Omit<DeviceRevL1Entry, "expiresAt">): void {
  if (deviceRevL1Cache.has(cacheKey)) {
    deviceRevL1Cache.delete(cacheKey);
  } else if (deviceRevL1Cache.size >= MAX_DEVICE_REV_CACHE) {
    const now = Date.now();
    for (const [k, v] of deviceRevL1Cache.entries()) {
      if (v.expiresAt <= now) deviceRevL1Cache.delete(k);
    }
    if (deviceRevL1Cache.size >= MAX_DEVICE_REV_CACHE) {
      const oldest = deviceRevL1Cache.keys().next().value;
      if (oldest) deviceRevL1Cache.delete(oldest);
    }
  }
  deviceRevL1Cache.set(cacheKey, {
    ...entry,
    expiresAt: Date.now() + DEVICE_REV_L1_TTL_MS,
  });
}

export function invalidateDeviceRevocationCache(email: string, deviceIdHashes?: string[]): void {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  bumpDeviceRevEmailVersion(cleanEmail);
  if (Array.isArray(deviceIdHashes) && deviceIdHashes.length > 0) {
    for (const h of deviceIdHashes) {
      if (!h) continue;
      const cacheKey = `${cleanEmail}|${h}`;
      deviceRevL1Cache.delete(cacheKey);
      inFlightDeviceRevLookups.delete(cacheKey);
    }
    return;
  }
  const prefix = `${cleanEmail}|`;
  for (const k of deviceRevL1Cache.keys()) {
    if (k.startsWith(prefix)) deviceRevL1Cache.delete(k);
  }
  for (const k of inFlightDeviceRevLookups.keys()) {
    if (k.startsWith(prefix)) inFlightDeviceRevLookups.delete(k);
  }
}

export function resetDeviceRevocationCacheForTest(): void {
  deviceRevL1Cache.clear();
  deviceRevEmailVersion.clear();
  inFlightDeviceRevLookups.clear();
}

export function resolveRevocationTimestampMs(raw?: number | string | null): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= MIN_REVOCATION_EPOCH_MS) {
    return Math.floor(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) {
      const asNum = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
      if (Number.isFinite(asNum) && asNum >= MIN_REVOCATION_EPOCH_MS) {
        return Math.floor(asNum);
      }
    }
  }
  return Date.now();
}

export function isDeviceRevocationValueActive(
  rawValue: string | null | undefined,
  tokenIatMs?: number | null
): boolean {
  if (rawValue == null) return false;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return false;
  if (!/^\d+$/.test(trimmed)) return true; // Fail closed on legacy/corrupt non-numeric values
  const revokedMs = Number(trimmed);
  if (!Number.isFinite(revokedMs) || revokedMs < MIN_REVOCATION_EPOCH_MS) {
    return true; // Fail closed on legacy boolean "1" (and any implausible timestamp)
  }
  if (typeof tokenIatMs !== "number" || !Number.isFinite(tokenIatMs) || tokenIatMs <= 0) {
    return true; // Fail closed when token issuance time is missing/unverifiable
  }
  return tokenIatMs <= revokedMs;
}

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

function extractCookieValuesFromHeader(cookieHeader: string, name: string): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    if (k === name) {
      const v = part.slice(eqIdx + 1).trim();
      if (v) values.push(v);
    }
  }
  return values;
}

function getAllDeviceCookieValues(req: NextRequest): string[] {
  const cookieHeader = req.headers?.get?.("cookie") || "";
  if (cookieHeader) {
    return extractCookieValuesFromHeader(cookieHeader, DEVICE_COOKIE_NAME);
  }
  if (typeof req.cookies?.getAll === "function") {
    return req.cookies
      .getAll(DEVICE_COOKIE_NAME)
      .map((c) => String(c?.value || "").trim())
      .filter(Boolean);
  }
  const single = (req.cookies?.get?.(DEVICE_COOKIE_NAME)?.value || "").trim();
  return single ? [single] : [];
}

export function getDeviceIdCandidatesFromRequest(req: NextRequest): {
  deviceIds: string[];
  invalidCookie: boolean;
} {
  // Always prefer server-set HttpOnly cookie(s) over client-supplied x-device-id so a browser
  // attacker cannot spoof a header or toss a duplicate cookie to bypass a revoked cookie.
  const cookieVals = getAllDeviceCookieValues(req);
  if (cookieVals.length > 0) {
    const uniqueValid = new Set<string>();
    for (const val of cookieVals) {
      if (!DEVICE_ID_RE.test(val)) {
        return { deviceIds: [], invalidCookie: true };
      }
      uniqueValid.add(val);
      if (uniqueValid.size > MAX_DEVICE_COOKIE_CANDIDATES) {
        return { deviceIds: [], invalidCookie: true };
      }
    }
    return { deviceIds: Array.from(uniqueValid), invalidCookie: false };
  }
  const hdr = (req.headers.get(DEVICE_HEADER_NAME) || "").trim();
  if (hdr && DEVICE_ID_RE.test(hdr)) {
    return { deviceIds: [hdr], invalidCookie: false };
  }
  return { deviceIds: [], invalidCookie: false };
}

export function getRawDeviceIdFromRequest(req: NextRequest): string | null {
  // Always prefer the server-set HttpOnly cookie over client-supplied x-device-id so a browser
  // attacker cannot spoof a random header to bypass checking their revoked paayh_device_id cookie.
  const cookieVals = getAllDeviceCookieValues(req);
  if (cookieVals.length > 0) {
    const first = cookieVals[0];
    return DEVICE_ID_RE.test(first) ? first : null;
  }
  const hdr = (req.headers.get(DEVICE_HEADER_NAME) || "").trim();
  if (hdr && DEVICE_ID_RE.test(hdr)) return hdr;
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

async function checkDeviceRevokedInPostgres(
  cleanEmail: string,
  deviceIdHash: string
): Promise<{ checked: boolean; revokedAtMs: number | null; corrupt?: boolean }> {
  const cacheKey = `${cleanEmail}|${deviceIdHash}`;
  const now = Date.now();
  const cached = deviceRevL1Cache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      deviceRevL1Cache.delete(cacheKey);
      deviceRevL1Cache.set(cacheKey, cached);
      return {
        checked: true,
        revokedAtMs: cached.revokedAtMs,
        corrupt: cached.corrupt,
      };
    }
    deviceRevL1Cache.delete(cacheKey);
  }

  const existing = inFlightDeviceRevLookups.get(cacheKey);
  if (existing) {
    return existing;
  }

  const capturedVersion = getDeviceRevEmailVersion(cleanEmail);
  const lookupPromise = (async (): Promise<{
    checked: boolean;
    revokedAtMs: number | null;
    corrupt?: boolean;
  }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAtMs = Date.now();
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      const queryPromise = supabaseAdmin
        .from("user_sessions")
        .select("revoked_at")
        .eq("user_email", cleanEmail)
        .eq("device_id", deviceIdHash)
        .not("revoked_at", "is", null)
        .order("revoked_at", { ascending: false })
        .limit(1);

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`user_sessions lookup timed out after ${Date.now() - startedAtMs}ms`)),
          DEVICE_REV_DB_TIMEOUT_MS
        );
      });

      const { data, error } = await Promise.race([queryPromise, timeoutPromise]);
      if (error) {
        const msg = String(error.message || "").toLowerCase();
        if (
          error.code === "42P01" ||
          error.code === "PGRST205" ||
          msg.includes('relation "public.user_sessions" does not exist') ||
          msg.includes('relation "user_sessions" does not exist') ||
          msg.includes("could not find the table 'public.user_sessions'")
        ) {
          if (getDeviceRevEmailVersion(cleanEmail) === capturedVersion) {
            setDeviceRevL1Cache(cacheKey, { revokedAtMs: null });
          }
          return { checked: true, revokedAtMs: null };
        }
        console.warn(
          "[deviceSessions] Postgres user_sessions fallback query failed (failing closed):",
          error.message || error.code || error
        );
        return { checked: false, revokedAtMs: null };
      }

      if (!Array.isArray(data)) {
        console.warn("[deviceSessions] Unexpected non-array user_sessions fallback response (failing closed).");
        return { checked: false, revokedAtMs: null };
      }

      if (data.length === 0) {
        if (getDeviceRevEmailVersion(cleanEmail) === capturedVersion) {
          setDeviceRevL1Cache(cacheKey, { revokedAtMs: null });
        }
        return { checked: true, revokedAtMs: null };
      }

      const rawRevoked = data[0]?.revoked_at;
      const trimmed = rawRevoked == null ? "" : String(rawRevoked).trim();
      const parsedMs = trimmed
        ? /^\d+$/.test(trimmed)
          ? Number(trimmed)
          : Date.parse(trimmed)
        : NaN;

      if (!Number.isFinite(parsedMs) || parsedMs < MIN_REVOCATION_EPOCH_MS) {
        if (getDeviceRevEmailVersion(cleanEmail) === capturedVersion) {
          setDeviceRevL1Cache(cacheKey, { revokedAtMs: null, corrupt: true });
        }
        return { checked: true, revokedAtMs: null, corrupt: true };
      }

      const revokedAtMs = Math.floor(parsedMs);
      if (getDeviceRevEmailVersion(cleanEmail) === capturedVersion) {
        setDeviceRevL1Cache(cacheKey, { revokedAtMs });
      }
      return { checked: true, revokedAtMs };
    } catch (err) {
      console.warn(
        "[deviceSessions] Postgres user_sessions fallback unavailable (failing closed):",
        err instanceof Error ? err.message : String(err)
      );
      return { checked: false, revokedAtMs: null };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })().finally(() => {
    if (inFlightDeviceRevLookups.get(cacheKey) === lookupPromise) {
      inFlightDeviceRevLookups.delete(cacheKey);
    }
  });

  if (inFlightDeviceRevLookups.size >= MAX_DEVICE_REV_CACHE) {
    const oldest = inFlightDeviceRevLookups.keys().next().value;
    if (oldest) inFlightDeviceRevLookups.delete(oldest);
  }
  inFlightDeviceRevLookups.set(cacheKey, lookupPromise);
  return lookupPromise;
}

export async function isDeviceSessionRevoked(
  email: string,
  rawDeviceId: string | null | undefined,
  tokenIatMs?: number | null
): Promise<boolean> {
  if (!email || !rawDeviceId) return false;
  const cleanEmail = email.toLowerCase().trim();
  const deviceIdHash = hashDeviceId(rawDeviceId);
  if (!cleanEmail || !deviceIdHash) return false;

  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (isRedisReady()) {
      let redisErrored = false;
      const flag = await redisConnection
        .get(deviceRevokedRedisKey(cleanEmail, deviceIdHash))
        .catch((err) => {
          redisErrored = true;
          console.warn(
            "[deviceSessions] Redis GET device revocation check failed; falling back to Postgres:",
            err instanceof Error ? err.message : String(err)
          );
          return null;
        });
      if (!redisErrored) {
        return isDeviceRevocationValueActive(flag, tokenIatMs);
      }
    }
  } catch (err) {
    console.warn(
      "[deviceSessions] Redis unavailable for device revocation check; falling back to Postgres:",
      err instanceof Error ? err.message : String(err)
    );
  }

  // Redis unavailable/offline/errored: bounded, singleflight, L1-cached Postgres fallback.
  const pgResult = await checkDeviceRevokedInPostgres(cleanEmail, deviceIdHash);
  if (!pgResult.checked || pgResult.corrupt) {
    return true; // Fail closed when neither Redis nor Postgres can safely confirm revocation state
  }
  if (pgResult.revokedAtMs === null) {
    return false;
  }
  return isDeviceRevocationValueActive(String(pgResult.revokedAtMs), tokenIatMs);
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
  // Only end sessions after the full 24-hour absolute expiry (never mid-use idle cutoff)
  const idleTimeoutSeconds: number | null = null;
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
      invalidateDeviceRevocationCache(cleanEmail, [deviceIdHash]);
      const revokedAtMsNum = resolveRevocationTimestampMs(data?.revokedAt);
      const revokedAtMs = String(revokedAtMsNum);
      // Revoke pre-existing wut:v1 unlock tokens immediately alongside device revocation/expiry
      try {
        const { revokeWalletUnlockTokens } = await import("./walletPinHelper");
        await revokeWalletUnlockTokens(cleanEmail, revokedAtMsNum).catch(() => {});
      } catch {}
      try {
        const { default: redisConnection, isRedisReady } = await import("../redis");
        if (isRedisReady()) {
          await redisConnection
            .set(
              deviceRevokedRedisKey(cleanEmail, deviceIdHash),
              revokedAtMs,
              "EX",
              DEVICE_REVOKED_TTL_SEC
            )
            .catch((err) => {
              console.warn(
                "[deviceSessions] Failed to persist device revocation flag in Redis:",
                err instanceof Error ? err.message : String(err)
              );
            });
        } else {
          console.warn("[deviceSessions] Redis not ready while recording revoked device session; Postgres remains authoritative.");
        }
      } catch (err) {
        console.warn(
          "[deviceSessions] Redis error while recording revoked device session:",
          err instanceof Error ? err.message : String(err)
        );
      }
      return { revoked: true, reason: typeof data?.reason === "string" ? data.reason : "revoked" };
    }
  } catch {}
  return { revoked: false };
}

export async function endCurrentDeviceSession(
  email: string,
  rawDeviceId: string | null | undefined,
  endReason: "signout" | "expired_24h" | "inactive_1h" | "revoked" = "signout",
  revokedAtMs?: number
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
    await markDevicesRevokedInRedis(cleanEmail, [deviceIdHash], revokedAtMs);
  }
}

export async function markDevicesRevokedInRedis(
  email: string,
  deviceIdHashes: string[],
  revokedAtMs?: number
): Promise<boolean> {
  if (!email || deviceIdHashes.length === 0) return false;
  const cleanEmail = email.toLowerCase().trim();
  const cleanHashes = deviceIdHashes.filter(Boolean);
  if (!cleanEmail || cleanHashes.length === 0) return false;

  invalidateDeviceRevocationCache(cleanEmail, cleanHashes);
  const resolvedRevokedAtMs = resolveRevocationTimestampMs(revokedAtMs);
  const revokedAtValue = String(resolvedRevokedAtMs);
  // Revoke pre-existing wut:v1 unlock tokens locally & in Redis for every caller of markDevicesRevokedInRedis.
  try {
    const { revokeWalletUnlockTokens } = await import("./walletPinHelper");
    await revokeWalletUnlockTokens(cleanEmail, resolvedRevokedAtMs).catch(() => {});
  } catch {}
  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (!isRedisReady()) {
      console.warn(
        "[deviceSessions] Redis not ready when marking devices revoked; Postgres user_sessions.revoked_at remains authoritative."
      );
      return false;
    }
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = (redisConnection as any).pipeline();
      for (const h of cleanHashes) {
        pipe.set(
          deviceRevokedRedisKey(cleanEmail, h),
          revokedAtValue,
          "EX",
          DEVICE_REVOKED_TTL_SEC
        );
      }
      const results = (await pipe.exec()) as Array<[Error | null, unknown]> | null;
      if (
        !Array.isArray(results) ||
        results.length !== cleanHashes.length ||
        results.some((tuple) => !Array.isArray(tuple) || Boolean(tuple[0]))
      ) {
        console.warn(
          "[deviceSessions] Redis pipeline reported errors while marking devices revoked; Postgres user_sessions.revoked_at remains authoritative."
        );
        return false;
      }
      return true;
    } else {
      let allOk = true;
      await Promise.all(
        cleanHashes.map((h) =>
          redisConnection
            .set(
              deviceRevokedRedisKey(cleanEmail, h),
              revokedAtValue,
              "EX",
              DEVICE_REVOKED_TTL_SEC
            )
            .catch((err) => {
              allOk = false;
              console.warn(
                "[deviceSessions] Redis SET failed while marking device revoked:",
                err instanceof Error ? err.message : String(err)
              );
            })
        )
      );
      return allOk;
    }
  } catch (err) {
    console.warn(
      "[deviceSessions] Failed to mark devices revoked in Redis; Postgres user_sessions.revoked_at remains authoritative:",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}
