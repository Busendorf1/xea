import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import * as authHelper from "@/lib/authHelper";
import { revokeUserTokensLocally } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import {
  attachDeviceIdCookie,
  extractOrMintDeviceId,
  markDevicesRevokedInRedis,
  recordActiveDeviceSession,
  type UserSessionRecord,
} from "@/lib/security/deviceSessions";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  Expires: "0",
};

const revokeSchema = z
  .object({
    sessionId: z.string().uuid().optional(),
    revokeAllOthers: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.sessionId || v.revokeAllOthers), {
    message: "Specify a session to sign out or choose sign out all other devices.",
  });

export async function GET(req: NextRequest) {
  try {
    let email: string | null = null;
    let tokenIatMs: number | undefined;
    let getEmailWithBlockInfoFn: typeof authHelper.getAuthenticatedEmailWithBlockInfo | undefined;
    try {
      getEmailWithBlockInfoFn = authHelper.getAuthenticatedEmailWithBlockInfo;
    } catch {}
    if (typeof getEmailWithBlockInfoFn === "function") {
      const authRes = await getEmailWithBlockInfoFn(req);
      email = authRes?.email ?? null;
      tokenIatMs = authRes?.iatMs;
    } else {
      email = await authHelper.getAuthenticatedEmail(req);
    }
    if (!email) {
      return NextResponse.json(
        { error: "Please sign in again to continue." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "sessions_get",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const { rawDeviceId, deviceIdHash, needsCookie } = extractOrMintDeviceId(req);
    const forceNewSession = req.headers.get("x-session-start") === "1";
    const sp = req.nextUrl?.searchParams;
    const rawLimit = Math.floor(Number(sp?.get("limit") || 20) || 20);
    const limit = Math.max(1, Math.min(50, rawLimit));
    const rawCursor = sp?.get("cursor")?.trim() || "";
    const cursorIso = rawCursor && Number.isFinite(Date.parse(rawCursor)) ? new Date(Date.parse(rawCursor)).toISOString() : null;

    // Only write immediately on explicit fresh login (`x-session-start: 1`); regular GETs use the 5-min Redis touch throttle.
    // Pass the verified token issuance timestamp on non-start polls so Postgres can distinguish newer logins from revoked sessions.
    const touch = await recordActiveDeviceSession(req, emailLower, rawDeviceId, {
      force: forceNewSession,
      forceNew: forceNewSession,
      sessionEpoch: forceNewSession ? Date.now() : (tokenIatMs ?? null),
    });
    if (touch.revoked) {
      const code =
        touch.reason === "expired_24h"
          ? "SESSION_EXPIRED"
          : touch.reason === "inactive_1h"
          ? "SESSION_INACTIVE"
          : "SESSION_REVOKED";
      const message =
        touch.reason === "expired_24h"
          ? "Your session expired after 24 hours. Please sign in again."
          : touch.reason === "inactive_1h"
          ? "Your session ended after 1 hour of inactivity. Please sign in again."
          : "This device session has been signed out. Please sign in again.";
      return NextResponse.json(
        { error: message, code },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    let query = supabaseAdmin
      .from("user_sessions")
      .select("id, device_id, device_name, os, client_type, approx_location, last_active_at, created_at")
      .eq("user_email", emailLower)
      .is("revoked_at", null);
    if (cursorIso) {
      query = query.lt("last_active_at", cursorIso);
    }
    const { data, error } = await query
      .order("last_active_at", { ascending: false })
      .limit(limit + 1);

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42P01" || msg.includes("does not exist")) {
        const res = NextResponse.json(
          { sessions: [], nextCursor: null, hasMore: false, migrationPending: true },
          { status: 200, headers: NO_STORE_HEADERS }
        );
        if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
        return res;
      }
      return NextResponse.json(
        { error: "Unable to load active devices right now." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const rows = Array.isArray(data) ? data : [];
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]?.last_active_at || "") || null : null;

    const sessions: UserSessionRecord[] = pageRows.map((row: any) => ({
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

    const res = NextResponse.json(
      { sessions, nextCursor, hasMore },
      { status: 200, headers: NO_STORE_HEADERS }
    );
    if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
    return res;
  } catch (err) {
    console.error("GET /api/profile/sessions error:", err);
    return NextResponse.json(
      { error: "Unable to load active devices right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

async function handleRevoke(req: NextRequest) {
  try {
    const email = await authHelper.getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json(
        { error: "Please sign in again to continue." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifierPrefix: "sessions_revoke",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const rawBody = await req.json().catch(() => null);
    const parsed = revokeSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid session revocation request." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { rawDeviceId, deviceIdHash, needsCookie } = extractOrMintDeviceId(req);
    const { data, error } = await supabaseAdmin.rpc("revoke_user_session_atomic", {
      p_email: emailLower,
      p_session_id: parsed.data.sessionId ?? null,
      p_current_device_id: deviceIdHash || null,
      p_revoke_all_others: Boolean(parsed.data.revokeAllOthers),
    });

    if (error || !data?.success) {
      return NextResponse.json(
        { error: "Unable to sign out device right now." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const revokedDeviceIds: string[] = Array.isArray(data.revokedDeviceIds)
      ? data.revokedDeviceIds.map((v: unknown) => String(v || "")).filter(Boolean)
      : [];

    if (revokedDeviceIds.length > 0) {
      const revokedAtMs = Date.now();
      // Also revokes pre-existing wut:v1 unlock tokens locally and in Redis
      // so a revoked device cannot keep authorizing transfers/wallet-pay/withdrawals for 5m.
      await markDevicesRevokedInRedis(emailLower, revokedDeviceIds, revokedAtMs);
      revokeUserTokensLocally(emailLower);
    }

    const revokedCurrent = Boolean(deviceIdHash && revokedDeviceIds.includes(deviceIdHash));
    const res = NextResponse.json(
      {
        success: true,
        revokedCount: Number(data.revokedCount || 0),
        revokedCurrent,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
    if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
    return res;
  } catch (err) {
    console.error("POST/DELETE /api/profile/sessions error:", err);
    return NextResponse.json(
      { error: "Unable to sign out device right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleRevoke(req);
}

export async function DELETE(req: NextRequest) {
  return handleRevoke(req);
}
