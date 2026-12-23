import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  attachDeviceIdCookie,
  extractOrMintDeviceId,
  recordActiveDeviceSession,
} from "@/lib/security/deviceSessions";
import { getUserSessionHistory } from "@/lib/security/sessionHistoryService";
import type { SessionHistoryTab } from "@/lib/security/sessionHistoryDefs";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  Expires: "0",
};

const VALID_TABS = new Set<SessionHistoryTab>(["all", "sessions", "finance", "pin", "posts"]);
const HB_FLUSH_INTERVAL_SEC = 300; // Flush buffered Redis heartbeat deltas to Postgres every 5 minutes
const HB_BUFFER_TTL_SEC = 3600;

const heartbeatSchema = z.object({
  secondsDelta: z.number().int().min(0).max(300).default(0),
  clicksDelta: z.number().int().min(0).max(50).default(0),
});

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json(
        { error: "Please sign in again to continue." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 40,
      windowSeconds: 60,
      identifierPrefix: "session_history_get",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const { rawDeviceId, deviceIdHash, needsCookie } = extractOrMintDeviceId(req);
    // Throttled touch (no forced Postgres write on every GET refresh)
    const touch = await recordActiveDeviceSession(req, emailLower, rawDeviceId, { force: false });
    if (touch.revoked) {
      const code =
        touch.reason === "expired_24h"
          ? "SESSION_EXPIRED"
          : touch.reason === "inactive_1h"
          ? "SESSION_INACTIVE"
          : "SESSION_REVOKED";
      return NextResponse.json(
        {
          error:
            code === "SESSION_EXPIRED"
              ? "Your session expired after 24 hours. Please sign in again."
              : code === "SESSION_INACTIVE"
              ? "Your session ended after 1 hour of inactivity. Please sign in again."
              : "This device session has been signed out. Please sign in again.",
          code,
        },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const sp = req.nextUrl?.searchParams;
    const rawTab = (sp?.get("tab") || "sessions").toLowerCase().trim() as SessionHistoryTab;
    const tab: SessionHistoryTab = VALID_TABS.has(rawTab) ? rawTab : "sessions";
    const limit = Math.max(1, Math.min(50, Math.floor(Number(sp?.get("limit") || 20) || 20)));
    const cursor = sp?.get("cursor") || null;
    const skipCache = sp?.get("refresh") === "1";

    const payload = await getUserSessionHistory(emailLower, deviceIdHash || null, {
      tab,
      limit,
      cursor,
      skipCache,
    });
    const res = NextResponse.json(payload, { status: 200, headers: NO_STORE_HEADERS });
    if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
    return res;
  } catch (err) {
    console.error("GET /api/profile/session-history error:", err);
    return NextResponse.json(
      { error: "Unable to load session history right now." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifierPrefix: "session_heartbeat_post",
      identifier: emailLower,
    });
    if (!rl.allowed) {
      return NextResponse.json({ success: false, throttled: true }, { status: 429, headers: NO_STORE_HEADERS });
    }

    const body = await req.json().catch(() => null);
    const parsed = heartbeatSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid heartbeat payload" }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const { secondsDelta, clicksDelta } = parsed.data;
    if (secondsDelta === 0 && clicksDelta === 0) {
      return NextResponse.json({ success: true, skipped: true }, { status: 200, headers: NO_STORE_HEADERS });
    }

    const { rawDeviceId, deviceIdHash, needsCookie } = extractOrMintDeviceId(req);

    // Check revocation/expiry via throttled helper (no DB write unless 5m elapsed)
    const touch = await recordActiveDeviceSession(req, emailLower, rawDeviceId, { force: false });
    if (touch.revoked) {
      const code =
        touch.reason === "expired_24h"
          ? "SESSION_EXPIRED"
          : touch.reason === "inactive_1h"
          ? "SESSION_INACTIVE"
          : "SESSION_REVOKED";
      return NextResponse.json(
        { error: "Session ended. Please sign in again.", code },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // Buffer deltas in Redis and flush to Postgres once every 5 minutes (cuts write load ~85-90% at scale).
    let flushSeconds = secondsDelta;
    let flushClicks = clicksDelta;
    if (isRedisReady()) {
      const bufKey = `session:hb_buf:${emailLower}:${deviceIdHash}`;
      const flushLockKey = `session:hb_flush:${emailLower}:${deviceIdHash}`;
      try {
        if (typeof (redisConnection as any).hincrby === "function") {
          const pipe =
            typeof (redisConnection as any).pipeline === "function"
              ? (redisConnection as any).pipeline()
              : null;
          if (pipe) {
            if (secondsDelta > 0) pipe.hincrby(bufKey, "sec", secondsDelta);
            if (clicksDelta > 0) pipe.hincrby(bufKey, "clk", clicksDelta);
            pipe.expire(bufKey, HB_BUFFER_TTL_SEC);
            await pipe.exec().catch(() => null);
          } else {
            if (secondsDelta > 0) await (redisConnection as any).hincrby(bufKey, "sec", secondsDelta);
            if (clicksDelta > 0) await (redisConnection as any).hincrby(bufKey, "clk", clicksDelta);
            await (redisConnection as any).expire?.(bufKey, HB_BUFFER_TTL_SEC);
          }

          const shouldFlush = await redisConnection
            .set(flushLockKey, "1", "EX", HB_FLUSH_INTERVAL_SEC, "NX")
            .catch(() => null);
          if (shouldFlush !== "OK") {
            const res = NextResponse.json(
              { success: true, buffered: true },
              { status: 200, headers: NO_STORE_HEADERS }
            );
            if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
            return res;
          }

          const snapshot =
            typeof (redisConnection as any).hgetall === "function"
              ? await (redisConnection as any).hgetall(bufKey).catch(() => null)
              : null;
          if (snapshot && (snapshot.sec || snapshot.clk)) {
            flushSeconds = Math.min(300, Math.max(0, Number(snapshot.sec || 0)));
            flushClicks = Math.min(50, Math.max(0, Number(snapshot.clk || 0)));
            const remSec = Math.max(0, Number(snapshot.sec || 0) - flushSeconds);
            const remClk = Math.max(0, Number(snapshot.clk || 0) - flushClicks);
            if (remSec === 0 && remClk === 0) {
              await redisConnection.del(bufKey).catch(() => {});
            } else if (typeof (redisConnection as any).hset === "function") {
              await (redisConnection as any).hset(bufKey, "sec", String(remSec), "clk", String(remClk)).catch(() => {});
            }
          }
        }
      } catch {
        // Fall through to direct bounded RPC write
      }
    }

    const { data, error } = await supabaseAdmin.rpc("increment_user_session_duration_atomic", {
      p_email: emailLower,
      p_device_id: deviceIdHash,
      p_seconds_delta: flushSeconds,
      p_clicks_delta: flushClicks,
    });

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42883" || msg.includes("does not exist")) {
        const res = NextResponse.json(
          { success: true, migrationPending: true },
          { status: 200, headers: NO_STORE_HEADERS }
        );
        if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
        return res;
      }
      return NextResponse.json({ success: false }, { status: 500, headers: NO_STORE_HEADERS });
    }

    const res = NextResponse.json(
      {
        success: Boolean(data?.success),
        updated: Boolean(data?.updated),
        sessionDurationSeconds: Number(data?.sessionDurationSeconds || 0),
        sessionClicksCount: Number(data?.sessionClicksCount || 0),
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
    if (needsCookie) attachDeviceIdCookie(res, rawDeviceId);
    return res;
  } catch (err) {
    console.error("POST /api/profile/session-history error:", err);
    return NextResponse.json({ success: false }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
