import { NextRequest, NextResponse } from "next/server";
import { invalidateAuthStatusCache } from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import { getTrustedClientIp } from "@/lib/edgeRateLimit";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { freezeUserAccount } from "@/lib/security/discrepancyAuditor";
import {
  handleToggleEmergencyPause,
  readTransfersPausedState,
} from "@/lib/admin/adminReconciliationActions";
import * as securitySignalsMod from "@/lib/security/securitySignals";
import type { SecuritySignalType } from "@/lib/security/securitySignals";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

/**
 * GET /api/admin/security-signals
 * Live security telemetry for the admin overview: currently-online users, rolling counts of
 * suspicious events (1h / 24h) with thresholds + recommended actions, top offending IPs,
 * active IP blocks, circuit breaker state, and the most recent security events.
 */
import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const fresh = req.nextUrl.searchParams.get("fresh") === "true";

    // Ensure the active admin session itself is reflected on the very first dashboard poll.
    securitySignalsMod.markUserOnline(admin.email);

    const safeListBlockedIps = async () => {
      try {
        const fn = (securitySignalsMod as Record<string, any>).listBlockedIps;
        return typeof fn === "function" ? await fn().catch(() => []) : [];
      } catch {
        return [];
      }
    };

    const readPausedFn =
      typeof readTransfersPausedState === "function"
        ? () => readTransfersPausedState().catch(() => false)
        : async () => false;

    const [online, security, blockedIps, transfersPaused, readonlyLockdownRaw] = await Promise.all([
      securitySignalsMod.getOnlineUserCounts({ fresh }),
      securitySignalsMod.getSecuritySignalsSnapshot({ fresh }),
      safeListBlockedIps(),
      readPausedFn(),
      isRedisReady() ? redisConnection.get("system:readonly_lockdown").catch(() => null) : Promise.resolve(null),
    ]);
    const readonlyLockdown = readonlyLockdownRaw === "1" || readonlyLockdownRaw === "true";

    return NextResponse.json(
      { online, ...security, blockedIps, transfersPaused, readonlyLockdown },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/security-signals:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/admin/security-signals
 * Audited one-click incident containment & remediation controls for administrators:
 *  - emergency_pause: trigger emergency pause for P2P transfers & withdrawals (or queue dual-auth unpause)
 *  - block_ip: edge-block an offending IP address (HTTP 403) with TTL
 *  - unblock_ip: lift an active IP block
 *  - freeze_account: place a non-admin account on security hold & immediately revoke active sessions
 *  - revoke_sessions: immediately revoke all active JWT/sessions for a non-admin account
 *  - acknowledge_signal: reset rolling 1h/IP buckets for an investigated signal
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "system:emergency_pause");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const adminEmail = String(admin.email || "").toLowerCase().trim();
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").trim();
    const reason =
      typeof body?.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 300)
        : undefined;

    if (action === "emergency_pause") {
      return handleToggleEmergencyPause(adminEmail, req);
    }

    if (action === "toggle_readonly_lockdown") {
      if (!isRedisReady()) {
        return NextResponse.json(
          { error: "Redis unavailable — cannot broadcast cluster-wide read-only lockdown." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      const current = await redisConnection.get("system:readonly_lockdown").catch(() => null);
      const isCurrentlyActive = current === "1" || current === "true";
      const nextActive = typeof body?.enable === "boolean" ? body.enable : !isCurrentlyActive;

      if (nextActive) {
        await redisConnection.set("system:readonly_lockdown", "1", "EX", 24 * 3600);
      } else {
        await redisConnection.del("system:readonly_lockdown");
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_toggle_readonly_lockdown",
        targetId: "system:readonly_lockdown",
        targetType: "system_control",
        reason: reason || (nextActive ? "Emergency read-only lockdown enabled" : "Read-only lockdown lifted"),
        newState: { readonlyLockdown: nextActive },
        req,
      }).catch(() => {});

      return NextResponse.json(
        {
          success: true,
          readonlyLockdown: nextActive,
          message: nextActive
            ? "READ-ONLY LOCKDOWN ACTIVE — non-admin API mutations are blocked (auto-expires in 24h)."
            : "Read-only lockdown lifted. Normal writes restored.",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "block_ip") {
      const targetIp = String(body?.ip || "").trim();
      const callerIp = (() => {
        try {
          return getTrustedClientIp(req);
        } catch {
          return "";
        }
      })();

      if (!targetIp) {
        return NextResponse.json(
          { error: "IP address is required." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (callerIp && securitySignalsMod.canonicalizeIp(targetIp) === securitySignalsMod.canonicalizeIp(callerIp)) {
        return NextResponse.json(
          { error: "Cannot block your own current IP address." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const durationHours = Math.max(1, Math.min(24 * 30, Number(body?.durationHours) || 24));
      const blockReason = reason || "Blocked from Admin Security Signals watchout";
      const result = await securitySignalsMod.blockIpAddress({
        ip: targetIp,
        reason: blockReason,
        adminEmail,
        durationHours,
      });

      if (!result.success) {
        return NextResponse.json(
          { error: result.error || "Invalid or loopback IP address." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_block_ip",
        targetId: targetIp,
        targetType: "ip_address",
        reason: blockReason,
        newState: { ip: targetIp, durationHours, expiresAt: result.entry?.expiresAt },
        req,
      }).catch(() => {});

      const blockedIps =
        typeof securitySignalsMod.listBlockedIps === "function"
          ? await securitySignalsMod.listBlockedIps().catch(() => [])
          : [];

      const redisWarning =
        result.persistedToRedis === false
          ? " (Warning: Redis unavailable — block applies only to this server instance until Redis recovers.)"
          : "";

      return NextResponse.json(
        {
          success: true,
          persistedToRedis: result.persistedToRedis !== false,
          message: `IP ${result.entry?.ip || targetIp} blocked for ${durationHours}h.${redisWarning}`,
          entry: result.entry,
          blockedIps,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "unblock_ip") {
      const targetIp = String(body?.ip || "").trim();
      if (!targetIp) {
        return NextResponse.json(
          { error: "IP address is required." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const result = await securitySignalsMod.unblockIpAddress(targetIp);
      if (!result.success) {
        return NextResponse.json(
          { error: result.error || "Failed to unblock IP." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_unblock_ip",
        targetId: targetIp,
        targetType: "ip_address",
        reason: reason || "Unblocked from Admin Security Signals watchout",
        newState: { ip: targetIp, blocked: false },
        req,
      }).catch(() => {});

      const blockedIps =
        typeof securitySignalsMod.listBlockedIps === "function"
          ? await securitySignalsMod.listBlockedIps().catch(() => [])
          : [];

      const redisWarning =
        result.persistedToRedis === false
          ? " (Warning: Redis unavailable — other server instances may cache the block briefly.)"
          : "";

      return NextResponse.json(
        {
          success: true,
          persistedToRedis: result.persistedToRedis !== false,
          message: `IP ${targetIp} unblocked.${redisWarning}`,
          blockedIps,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "freeze_account") {
      const targetEmail = String(body?.email || "").toLowerCase().trim();
      if (!targetEmail || !targetEmail.includes("@")) {
        return NextResponse.json(
          { error: "Valid user email is required." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (isAdminEmail(targetEmail)) {
        return NextResponse.json(
          { error: "Cannot freeze an administrator account from security watchouts." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const durationHours = Math.max(1, Math.min(24 * 30, Number(body?.durationHours) || 24));
      const freezeReason = reason || `Manual security freeze initiated by ${adminEmail}`;
      const result = await freezeUserAccount(targetEmail, freezeReason, durationHours, adminEmail);
      if (!result.success) {
        return NextResponse.json(
          { error: result.message || "Failed to freeze account." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_freeze_account",
        targetId: targetEmail,
        targetType: "user",
        reason: freezeReason,
        newState: { durationHours, frozen: true },
        req,
      }).catch(() => {});

      return NextResponse.json(
        { success: true, message: result.message },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "revoke_sessions") {
      const targetEmail = String(body?.email || "").toLowerCase().trim();
      if (!targetEmail || !targetEmail.includes("@")) {
        return NextResponse.json(
          { error: "Valid user email is required." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (isAdminEmail(targetEmail)) {
        return NextResponse.json(
          { error: "Cannot revoke another administrator's sessions from this control." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const revokedAtMs = Date.now();
      const revokedAtIso = new Date(revokedAtMs).toISOString();
      const revokedAt = String(revokedAtMs);
      const { default: supabaseAdmin } = await import("@/lib/utils/dbAdmin");
      const { error: dbErr } = await supabaseAdmin
        .from("users")
        .update({ sessions_revoked_at: revokedAtIso })
        .eq("email", targetEmail);

      if (dbErr) {
        return NextResponse.json(
          { error: "Failed to persist session revocation in database." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      // Close active device session rows so Session History & Active Devices immediately reflect revocation
      try {
        const upd = supabaseAdmin
          .from("user_sessions")
          .update({ revoked_at: revokedAtIso, end_reason: "revoked" })
          .eq("user_email", targetEmail);
        await (typeof (upd as any)?.is === "function" ? (upd as any).is("revoked_at", null) : upd);
      } catch {
        // Safe before device-sessions migration deploys
      }

      let redisSynced = false;
      if (isRedisReady()) {
        const results = await Promise.allSettled([
          redisConnection.set(`revoked_before:${targetEmail}`, revokedAt, "EX", 30 * 24 * 3600),
          redisConnection.set(`wallet_unlock_revoked_before:${targetEmail}`, revokedAt, "EX", 30 * 24 * 3600),
        ]);
        redisSynced = results.every((r) => r.status === "fulfilled");
      }
      if (typeof invalidateAuthStatusCache === "function") {
        await invalidateAuthStatusCache(targetEmail).catch(() => {});
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_revoke_sessions",
        targetId: targetEmail,
        targetType: "user",
        reason: reason || `Sessions revoked by ${adminEmail} via Security Signals`,
        newState: { revokedBefore: revokedAt, walletUnlockRevoked: true, redisSynced },
        req,
      }).catch(() => {});

      return NextResponse.json(
        {
          success: true,
          message: `Active sessions & Wallet PIN unlock tokens revoked for ${targetEmail}.${
            redisSynced ? "" : " (Redis unavailable — synced via Postgres.)"
          }`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "acknowledge_signal") {
      const signalType = String(body?.signalType || "").trim() as SecuritySignalType;
      if (!signalType) {
        return NextResponse.json(
          { error: "signalType is required." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const ok = await securitySignalsMod.acknowledgeSecuritySignal(signalType);
      if (!ok) {
        return NextResponse.json(
          { error: "Unknown security signal type." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "security_acknowledge_signal",
        targetId: signalType,
        targetType: "security_signal",
        reason: reason || "Acknowledged and reset rolling 1h counter after remediation",
        newState: { acknowledged: true },
        req,
      }).catch(() => {});

      return NextResponse.json(
        {
          success: true,
          message: `Signal "${signalType}" acknowledged and rolling 1h window cleared.`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in POST /api/admin/security-signals:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
