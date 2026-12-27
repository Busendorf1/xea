import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { invalidateEdgeAuthCacheForUser } from "../_shared/auth.ts";
import { recordLocalWalletRevocationEdge } from "../_shared/walletPin.ts";

const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const DEVICE_COOKIE_NAME = "paayh_device_id";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_REVOKED_TTL_SEC = 60 * 60 * 24 * 30;
const DEVICE_TOUCH_THROTTLE_SEC = 300;
const MIN_REVOCATION_EPOCH_MS = 1_000_000_000_000;

function resolveRevocationTimestampMsEdge(raw?: unknown): number {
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

export async function hashDeviceIdEdge(rawDeviceId: string): Promise<string> {
  const clean = String(rawDeviceId || "").trim();
  if (!clean) return "";
  try {
    const buf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`paayh_dev_v1:${clean}`),
    );
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

function extractCookieValuesEdge(cookieHeader: string, name: string): string[] {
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

export function extractDeviceIdEdge(req: Request): string {
  const cookieVals = extractCookieValuesEdge(req.headers.get("cookie") || "", DEVICE_COOKIE_NAME);
  if (cookieVals.length > 0) {
    const unique = new Set(cookieVals);
    if (unique.size !== 1) return "";
    const cookieVal = cookieVals[0];
    return DEVICE_ID_RE.test(cookieVal) ? cookieVal : "";
  }
  const raw = (req.headers.get("x-device-id") || "").trim();
  return raw && DEVICE_ID_RE.test(raw) ? raw : "";
}

function parseDeviceMetaEdge(req: Request) {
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
  else if (/Linux/i.test(ua)) os = "Linux";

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
      : `Browser on ${os}`);

  const city = (req.headers.get("x-vercel-ip-city") || req.headers.get("cf-ipcity") || "")
    .replace(/[\u0000-\u001F\u007F]+/g, "")
    .trim();
  const country = (req.headers.get("x-vercel-ip-country") || req.headers.get("cf-ipcountry") || "")
    .replace(/[\u0000-\u001F\u007F]+/g, "")
    .trim();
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

export async function handleListSessionsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body?: Record<string, unknown>,
  tokenIatMs?: number,
): Promise<Response> {
  const rawDev = extractDeviceIdEdge(req);
  const deviceIdHash = rawDev ? await hashDeviceIdEdge(rawDev) : "";
  const rawLimit = Math.floor(Number(body?.limit || 20) || 20);
  const limit = Math.max(1, Math.min(50, rawLimit));
  const rawCursor = typeof body?.cursor === "string" ? body.cursor.trim() : "";
  const cursorIso =
    rawCursor && Number.isFinite(Date.parse(rawCursor))
      ? new Date(Date.parse(rawCursor)).toISOString()
      : null;

  if (deviceIdHash && req.headers.get("x-session-start") === "1") {
    const meta = parseDeviceMetaEdge(req);
    const { data: upsertRes } = await supabase.rpc("upsert_user_session_atomic", {
      p_email: cleanEmail,
      p_device_id: deviceIdHash,
      p_device_name: meta.deviceName,
      p_os: meta.os,
      p_client_type: meta.clientType,
      p_approx_location: meta.approxLocation,
      p_user_agent_summary: meta.userAgentSummary,
      p_reactivate: false,
      p_session_epoch: Date.now(),
      p_max_age_seconds: 86400,
      p_idle_timeout_seconds: meta.clientType === "web" ? 3600 : null,
      p_force_new: true,
    });
    if (upsertRes?.revoked === true) {
      return jsonResponse({ error: "Session ended. Please sign in again.", code: "SESSION_REVOKED" }, 401);
    }
  } else if (deviceIdHash) {
    const throttleKey = `session:touch:${cleanEmail}:${deviceIdHash}`;
    const lockRes = await upstashPipeline([
      ["SET", throttleKey, "1", "EX", DEVICE_TOUCH_THROTTLE_SEC, "NX"],
    ]).catch(() => null);
    const shouldTouch = lockRes?.[0]?.result === "OK";
    if (shouldTouch) {
      const meta = parseDeviceMetaEdge(req);
      const { data: upsertRes } = await supabase.rpc("upsert_user_session_atomic", {
        p_email: cleanEmail,
        p_device_id: deviceIdHash,
        p_device_name: meta.deviceName,
        p_os: meta.os,
        p_client_type: meta.clientType,
        p_approx_location: meta.approxLocation,
        p_user_agent_summary: meta.userAgentSummary,
        p_reactivate: false,
        p_session_epoch:
          typeof tokenIatMs === "number" && Number.isFinite(tokenIatMs) && tokenIatMs > 0
            ? Math.floor(tokenIatMs)
            : null,
        p_max_age_seconds: 86400,
        p_idle_timeout_seconds: meta.clientType === "web" ? 3600 : null,
        p_force_new: false,
      });
      if (upsertRes?.revoked === true) {
        const code =
          upsertRes?.reason === "expired_24h"
            ? "SESSION_EXPIRED"
            : upsertRes?.reason === "inactive_1h"
            ? "SESSION_INACTIVE"
            : "SESSION_REVOKED";
        const revokedAtMsNum = resolveRevocationTimestampMsEdge(upsertRes?.revokedAt);
        const revokedAtMs = String(revokedAtMsNum);
        recordLocalWalletRevocationEdge(cleanEmail, revokedAtMsNum);
        const touchCmds: Array<Array<string | number>> = [
          ["SET", `session:revoked_dev:${cleanEmail}:${deviceIdHash}`, revokedAtMs, "EX", DEVICE_REVOKED_TTL_SEC],
          ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, revokedAtMs, "EX", 600],
        ];
        const pipeRes = await upstashPipeline(touchCmds).catch(() => null);
        if (
          !Array.isArray(pipeRes) ||
          pipeRes.length !== touchCmds.length ||
          pipeRes.some((entry) => !entry || Boolean(entry.error))
        ) {
          console.warn(
            "[sessions] Failed to persist revoked device flag or wallet unlock revocation in Upstash on touch; Postgres user_sessions.revoked_at remains authoritative.",
          );
        }
        invalidateEdgeAuthCacheForUser(cleanEmail);
        return jsonResponse(
          {
            error:
              code === "SESSION_EXPIRED"
                ? "Your session expired after 24 hours. Please sign in again."
                : code === "SESSION_INACTIVE"
                ? "Your session ended after 1 hour of inactivity. Please sign in again."
                : "This device session has been signed out. Please sign in again.",
            code,
          },
          401,
        );
      }
    }
  }

  let listQuery = supabase
    .from("user_sessions")
    .select("id, device_id, device_name, os, client_type, approx_location, last_active_at, created_at")
    .eq("user_email", cleanEmail)
    .is("revoked_at", null);
  if (cursorIso) {
    listQuery = listQuery.lt("last_active_at", cursorIso);
  }
  const { data, error } = await listQuery
    .order("last_active_at", { ascending: false })
    .limit(limit + 1);

  if (error) {
    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42P01" || msg.includes("does not exist")) {
      return jsonResponse({ sessions: [], nextCursor: null, hasMore: false, migrationPending: true });
    }
    return errorResponse("Unable to load active devices right now.", 500);
  }

  const rows = Array.isArray(data) ? data : [];
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const nextCursor = hasMore
    ? String(pageRows[pageRows.length - 1]?.last_active_at || "") || null
    : null;

  // deno-lint-ignore no-explicit-any
  const sessions = pageRows.map((row: any) => ({
    id: String(row.id),
    deviceName: String(row.device_name || "Unknown device"),
    os: String(row.os || "Unknown OS"),
    clientType:
      row.client_type === "ios" || row.client_type === "android" ? row.client_type : "web",
    approxLocation: row.approx_location ? String(row.approx_location) : null,
    lastActiveAt: String(row.last_active_at || row.created_at || new Date().toISOString()),
    createdAt: String(row.created_at || new Date().toISOString()),
    isCurrent: Boolean(deviceIdHash && row.device_id === deviceIdHash),
  }));

  return jsonResponse({ sessions, nextCursor, hasMore });
}

export async function handleRevokeSessionEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const sessionIdRaw = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  const revokeAllOthers = body?.revokeAllOthers === true;
  if (!revokeAllOthers && !UUID_RE.test(sessionIdRaw)) {
    return errorResponse("Specify a valid sessionId or revokeAllOthers.", 400);
  }

  const rawDev = extractDeviceIdEdge(req);
  const deviceIdHash = rawDev ? await hashDeviceIdEdge(rawDev) : "";

  const { data, error } = await supabase.rpc("revoke_user_session_atomic", {
    p_email: cleanEmail,
    p_session_id: revokeAllOthers ? null : sessionIdRaw,
    p_current_device_id: deviceIdHash || null,
    p_revoke_all_others: revokeAllOthers,
  });

  if (error || !data?.success) {
    return errorResponse("Unable to sign out device right now.", 500);
  }

  const revokedDeviceIds: string[] = Array.isArray(data.revokedDeviceIds)
    ? data.revokedDeviceIds.map((v: unknown) => String(v || "")).filter(Boolean)
    : [];

  if (revokedDeviceIds.length > 0) {
    const revokedAtMsNum = Date.now();
    const revokedAtMs = String(revokedAtMsNum);
    // Revoke pre-existing wut:v1 unlock tokens immediately on this isolate and in shared Upstash
    // so a revoked device cannot keep authorizing transfers/wallet-pay/withdrawals for 5m.
    recordLocalWalletRevocationEdge(cleanEmail, revokedAtMsNum);
    const cmds: Array<Array<string | number>> = revokedDeviceIds.map((h) => [
      "SET",
      `session:revoked_dev:${cleanEmail}:${h}`,
      revokedAtMs,
      "EX",
      DEVICE_REVOKED_TTL_SEC,
    ]);
    cmds.push([
      "SET",
      `wallet_unlock_revoked_before:${cleanEmail}`,
      revokedAtMs,
      "EX",
      600,
    ]);
    const pipeRes = await upstashPipeline(cmds, 2500).catch(() => null);
    if (
      !Array.isArray(pipeRes) ||
      pipeRes.length !== cmds.length ||
      pipeRes.some((entry) => !entry || Boolean(entry.error))
    ) {
      console.warn(
        "[sessions] Failed to persist revoked device flag(s) or wallet unlock revocation in Upstash; Postgres user_sessions.revoked_at remains authoritative.",
      );
    }
    invalidateEdgeAuthCacheForUser(cleanEmail);
  }

  return jsonResponse({
    success: true,
    revokedCount: Number(data.revokedCount || 0),
    revokedCurrent: Boolean(deviceIdHash && revokedDeviceIds.includes(deviceIdHash)),
  });
}
