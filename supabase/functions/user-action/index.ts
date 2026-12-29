import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  checkAccountBlockedEdge,
  getVerifiedUserIdentity,
  invalidateEdgeAuthCacheForUser,
} from "../_shared/auth.ts";
import {
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { checkEdgeSecurityControls } from "../_shared/securityControls.ts";
import { recordLocalWalletRevocationEdge } from "../_shared/walletPin.ts";

function sanitizeUserClientIp(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "unknown";
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(clean)) {
    if (clean === "0.0.0.0") return "unknown";
    return clean.split(".").every((o) => Number(o) <= 255) ? clean : "unknown";
  }
  if (!clean.includes(":") || clean.length > 45 || !/^[0-9a-f:.]+$/.test(clean)) {
    return "unknown";
  }
  try {
    const parsed = new URL(`http://[${clean}]/`).hostname;
    if (!parsed.startsWith("[") || !parsed.endsWith("]")) return "unknown";
    const ipv6 = parsed.slice(1, -1);
    if (ipv6 === "::") return "unknown";
    const mapped = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return v4 === "0.0.0.0" ? "unknown" : v4;
    }
    return ipv6;
  } catch {
    return "unknown";
  }
}

function getUserClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeUserClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeUserClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeUserClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}

const ALLOWED_USER_ACTIONS = new Set([
  "logout",
  "sign_out",
  "boot_bundle",
  "sync_state",
  "get_profile",
  "update_profile",
  "recalibrate_location",
  "wallet_pin_status",
  "wallet_pin_action",
  "setup",
  "verify",
  "change",
  "reset",
  "lock",
  "get_notifications",
  "mark_notifications_read",
  "delete_notifications",
  "get_statement",
  "get_monetization",
  "resume_monetization",
  "cancel_monetization",
  "deactivate_account",
  "agent_network",
  "agent_register",
  "register",
  "agent_opt_out",
  "opt_out",
  "list_sessions",
  "revoke_session",
  "get_session_history",
  "session_heartbeat",
  "get_monetization_analytics",
  "get_language_requests",
  "request_language",
  "withdraw_language_request",
  "get_help_tickets",
  "get_help_ticket_detail",
  "create_help_ticket",
  "reply_help_ticket",
  "reopen_help_ticket",
]);

const USER_ACTION_RL_ALIASES: Record<string, string> = {
  sign_out: "logout",
  register: "agent_register",
  opt_out: "agent_opt_out",
};

const USER_READ_OR_SIGNOUT_ACTIONS = new Set([
  "logout",
  "sign_out",
  "boot_bundle",
  "sync_state",
  "get_profile",
  "wallet_pin_status",
  "get_notifications",
  "get_statement",
  "get_monetization",
  "agent_network",
  "list_sessions",
  "get_session_history",
  "get_monetization_analytics",
  "get_language_requests",
  "get_help_tickets",
  "get_help_ticket_detail",
]);

const USER_SELF_REJOIN_OR_SIGNOUT_ACTIONS = new Set([
  "logout",
  "sign_out",
  "get_profile",
  "boot_bundle",
]);

const USER_HELP_CENTER_ACTIONS = new Set([
  "get_help_tickets",
  "get_help_ticket_detail",
  "create_help_ticket",
  "reply_help_ticket",
  "reopen_help_ticket",
]);

function isMissingRejoinedAtError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.toLowerCase().includes("rejoined_at") &&
      /does not exist|could not find|schema cache/i.test(msg))
  );
}

function normalizeUserAction(body: Record<string, unknown> | null | undefined): string {
  const raw = body?.action;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

async function hashBearerForRevocation(req: Request): Promise<string> {
  const raw =
    req.headers.get("x-user-authorization") ||
    req.headers.get("authorization") ||
    "";
  if (!raw.toLowerCase().startsWith("bearer ")) return "";
  const token = raw.slice(7).trim();
  if (!token) return "";
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}
import {
  handleAgentNetwork,
  handleAgentOptOut,
  handleAgentRegister,
} from "./agent.ts";
import { handleDeactivateAccount } from "./deactivation.ts";
import {
  fetchMonetizationData,
  handleCancelMonetization,
  handleGetMonetization,
  handleResumeMonetization,
} from "./monetization.ts";
import {
  fetchUnreadNotificationsCount,
  handleDeleteNotifications,
  handleGetNotifications,
  handleGetStatement,
  handleMarkNotificationsRead,
} from "./notificationsStatement.ts";
import { handleWalletPinAction, handleWalletPinStatus } from "./pin.ts";
import { handleGetSyncStateEdge } from "./syncState.ts";
import { handleListSessionsEdge, handleRevokeSessionEdge } from "./sessions.ts";
import { scheduleEdgeTrafficRecord } from "../_shared/trafficTelemetry.ts";
import { handleGetSessionHistoryEdge, handleSessionHeartbeatEdge } from "./sessionHistory.ts";
import { handleGetMonetizationAnalyticsEdge } from "./monetizeAnalytics.ts";
import {
  handleGetLanguageRequestsEdge,
  handleRequestLanguageEdge,
  handleWithdrawLanguageRequestEdge,
} from "./languageRequests.ts";
import {
  handleCreateHelpTicketEdge,
  handleGetHelpTicketDetailEdge,
  handleGetHelpTicketsEdge,
  handleReopenHelpTicketEdge,
  handleReplyHelpTicketEdge,
} from "./helpCenter.ts";
import {
  fetchProfileData,
  handleCheckUsername,
  handleGetProfile,
  handleRecalibrateLocation,
  handleUpdateProfile,
} from "./profile.ts";

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = normalizeUserAction(body);

    if (action === "check_username") {
      return withCors(await handleCheckUsername(supabase, req, body), req);
    }

    if (action === "member_count") {
      const ip = getUserClientIp(req);
      const countRl = await checkEdgeRateLimit(`user:ip:member_count:${ip}`, 60, 60);
      if (!countRl.allowed) {
        return withCors(
          errorResponse("Too many requests. Please wait a moment.", 429, {
            retryAfter: countRl.retryAfter,
          }),
          req,
        );
      }
      let count = 0;
      let updatedAt = new Date().toISOString();
      try {
        const rpcRes = await supabase.rpc("get_public_member_count");
        if (!rpcRes.error && rpcRes.data !== null && rpcRes.data !== undefined) {
          const raw = typeof rpcRes.data === "number"
            ? rpcRes.data
            : Number(rpcRes.data.member_count ?? rpcRes.data.count ?? NaN);
          if (Number.isFinite(raw) && raw >= 0) {
            count = Math.floor(raw);
            if (typeof rpcRes.data?.updated_at === "string") {
              updatedAt = rpcRes.data.updated_at;
            }
          }
        } else {
          const estRes = await supabase
            .from("users")
            .select("id", { count: "estimated", head: true });
          const est = typeof estRes.count === "number" ? estRes.count : null;
          if (est !== null && est >= 50000) {
            count = est;
          } else {
            const exactRes = await supabase
              .from("users")
              .select("id", { count: "exact", head: true });
            if (!exactRes.error && typeof exactRes.count === "number") {
              count = exactRes.count;
            } else if (est !== null && est >= 0) {
              count = est;
            }
          }
        }
      } catch {
        // Keep count = 0 on transient DB error
      }
      return withCors(
        jsonResponse({
          count,
          formatted: count.toLocaleString("en-US"),
          updatedAt,
        }),
        req,
      );
    }

    const identity = await getVerifiedUserIdentity(req);
    const verifiedEmail = identity?.email ?? null;
    const verifiedIatMs = identity?.iatMs;
    const requestedEmail = (
      req.headers.get("x-user-email") || (typeof body?.email === "string" ? body.email : "")
    )
      .toLowerCase()
      .trim();

    if (!verifiedEmail) {
      return withCors(errorResponse("Please sign in again to continue.", 401), req);
    }

    if (
      verifiedEmail !== "service_role" &&
      requestedEmail &&
      verifiedEmail !== requestedEmail
    ) {
      return withCors(errorResponse("Session mismatch. Please sign in again.", 403), req);
    }

    const cleanEmail =
      verifiedEmail === "service_role" ? requestedEmail : verifiedEmail;
    if (!cleanEmail) {
      return withCors(errorResponse("Authentication required.", 401), req);
    }

    if (!ALLOWED_USER_ACTIONS.has(action)) {
      return withCors(errorResponse("Unsupported user action.", 400), req);
    }

    const rlAction = USER_ACTION_RL_ALIASES[action] ?? action;

    if (verifiedEmail !== "service_role") {
      const clientIp = getUserClientIp(req);
      const secKind = USER_READ_OR_SIGNOUT_ACTIONS.has(action) ? "read" : "mutation";
      // Allow `logout`, `sign_out`, `get_profile`, and `boot_bundle` past `checkAccountBlockedEdge`
      // so self-deactivated users can sign out on Edge and `profileRead.ts` auto-rejoin is reachable.
      // `fetchProfileData` strictly rejects `perm_banned`, `admin_perm_banned`, `banned`, and active
      // `suspended`/`temp_banned`/`temp_blocked` users before returning data or auto-rejoining.
      const skipPreBlockCheck = USER_SELF_REJOIN_OR_SIGNOUT_ACTIONS.has(action);
      const [blockStatus, actionRl, secGuard] = await Promise.all([
        skipPreBlockCheck
          ? Promise.resolve({ blocked: false as const })
          : checkAccountBlockedEdge(supabase, cleanEmail),
        checkEdgeRateLimit(`user:${rlAction}:${cleanEmail}`, 90, 60, { clientIp }),
        checkEdgeSecurityControls(supabase, cleanEmail, { kind: secKind }),
      ]);
      if (actionRl.blockedIp) {
        return withCors(
          errorResponse("Access denied. This IP address is temporarily blocked for security reasons.", 403, {
            code: "IP_BLOCKED",
          }),
          req,
        );
      }
      const isHelpCenterAction = USER_HELP_CENTER_ACTIONS.has(action);
      const allowBlockedForHelpCenterAppeal =
        isHelpCenterAction &&
        blockStatus.blocked &&
        (blockStatus.accountState === "temp_blocked" ||
          blockStatus.accountState === "perm_banned");
      if (!skipPreBlockCheck && blockStatus.blocked && !allowBlockedForHelpCenterAppeal) {
        return withCors(
          errorResponse(
            blockStatus.message || "Your account is currently blocked from accessing Paayh.",
            403,
            {
              code: "ACCOUNT_BLOCKED",
              blocked: true,
              blockType: blockStatus.blockType || "permanent",
              blockedUntil: blockStatus.blockedUntil ?? null,
              reason: blockStatus.reason ?? null,
            },
          ),
          req,
        );
      }
      if (!actionRl.allowed) {
        return withCors(
          errorResponse("Too many requests. Please wait a moment.", 429, {
            retryAfter: actionRl.retryAfter,
          }),
          req,
        );
      }
      if (
        !secGuard.allowed &&
        !(isHelpCenterAction && secGuard.code === "USER_FROZEN")
      ) {
        return withCors(
          errorResponse(
            secGuard.error || "Service temporarily restricted.",
            secGuard.statusCode,
            secGuard.code ? { code: secGuard.code } : {},
          ),
          req,
        );
      }
    }

    if (action === "logout" || action === "sign_out") {
      const rawScope = String(body?.scope || "").toLowerCase().trim();
      const scope: "device" | "global" = rawScope === "device" ? "device" : "global";
      const rawReason = String(body?.reason || "").toLowerCase().trim();
      const reason: "signout" | "expired_24h" | "inactive_1h" | "revoked" =
        rawReason === "expired_24h" || rawReason === "expired"
          ? "expired_24h"
          : rawReason === "inactive_1h" || rawReason === "inactive"
          ? "inactive_1h"
          : rawReason === "revoked"
          ? "revoked"
          : "signout";

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const tokenDigest = await hashBearerForRevocation(req);
      let deviceIdHash = "";
      try {
        const { extractDeviceIdEdge, hashDeviceIdEdge } = await import("./sessions.ts");
        const rawDev = extractDeviceIdEdge(req);
        deviceIdHash = rawDev ? await hashDeviceIdEdge(rawDev) : "";
      } catch {
        deviceIdHash = "";
      }

      let revErr: { message?: string } | null = null;
      if (scope === "global") {
        const updateRes = await supabase
          .from("users")
          .update({ sessions_revoked_at: nowIso })
          .eq("email", cleanEmail);
        revErr = updateRes.error ?? null;
        if (revErr) {
          console.error("user-action logout sessions_revoked_at update error:", revErr.message || revErr);
        }
      }

      // Close the active user_sessions row.
      // Global scope passes p_device_id: null to close ALL active device rows.
      // CRITICAL: In device scope, NEVER call end_current_user_session_atomic with null p_device_id,
      // because the SQL RPC treats NULL as "end ALL active sessions for this user".
      if (scope === "global" || deviceIdHash) {
        try {
          await supabase.rpc("end_current_user_session_atomic", {
            p_email: cleanEmail,
            p_device_id: scope === "global" ? null : deviceIdHash,
            p_end_reason: reason,
          });
        } catch {
          // Non-blocking if migration 20261222030000 is pending
        }
      }

      const cmds: Array<Array<string | number>> = [
        ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(nowMs), "EX", 600],
        ["DEL", `auth:status:${cleanEmail}`],
      ];
      if (scope === "global") {
        cmds.push(["SET", `revoked_before:${cleanEmail}`, String(nowMs), "EX", 2592000]);
      } else if (deviceIdHash) {
        cmds.push(["SET", `session:revoked_dev:${cleanEmail}:${deviceIdHash}`, String(nowMs), "EX", 2592000]);
      }
      if (tokenDigest) {
        cmds.push(["SET", `auth:revoked_token:${tokenDigest}`, "1", "EX", 2592000]);
      }
      recordLocalWalletRevocationEdge(cleanEmail, nowMs);
      const pipeRes = await upstashPipeline(cmds, 2500).catch(() => null);
      if (
        scope === "device" &&
        deviceIdHash &&
        (!Array.isArray(pipeRes) ||
          pipeRes.length !== cmds.length ||
          pipeRes.some((entry) => !entry || Boolean(entry.error)))
      ) {
        console.warn(
          "[user-action] Failed to persist revoked device flag in Upstash on device logout; Postgres user_sessions.revoked_at remains authoritative.",
        );
      }
      invalidateEdgeAuthCacheForUser(cleanEmail);
      if (revErr) {
        return withCors(
          errorResponse("Failed to complete global sign-out.", 500),
          req,
        );
      }
      return withCors(jsonResponse({ success: true, scope, reason, revokedAt: nowIso }), req);
    }

    if (action === "boot_bundle") {
      const fetchBootDeact = async () => {
        let cols = "email, reason, deactivated_at, rejoined_at, rejoined_count";
        for (let i = 0; i < 3; i++) {
          const res = await supabase
            .from("deactivated_users")
            .select(cols)
            .eq("email", cleanEmail)
            .maybeSingle();
          if (!res?.error) return res;
          const msg = String((res.error as { message?: unknown }).message || "").toLowerCase();
          const code = String((res.error as { code?: unknown }).code || "").toUpperCase();
          const isMissingCol =
            code === "42703" ||
            code === "PGRST204" ||
            /does not exist|could not find|schema cache/i.test(msg);
          if (cols.includes("rejoined_count") && isMissingCol && msg.includes("rejoined_count")) {
            cols = "email, reason, deactivated_at, rejoined_at";
            continue;
          }
          if (cols.includes("rejoined_at") && isMissingRejoinedAtError(res.error)) {
            cols = "email, reason, deactivated_at";
            continue;
          }
          return res;
        }
        return { data: null, error: { message: "deactivated_users lookup failed" } };
      };
      const [deactRes, userRes, unreadCount] = await Promise.all([
        fetchBootDeact(),
        supabase.from("users").select("*").eq("email", cleanEmail).maybeSingle(),
        fetchUnreadNotificationsCount(supabase, cleanEmail),
      ]);
      if (deactRes?.error || userRes?.error) {
        return withCors(
          errorResponse("Unable to verify account status right now. Please try again shortly.", 503),
          req,
        );
      }

      const profRes = await fetchProfileData(supabase, cleanEmail, req, {
        hasDeact: true,
        deactRow: deactRes?.data ?? null,
        hasUser: true,
        userRow: userRes?.data ?? null,
      });
      if (!profRes.ok) return withCors(profRes.response, req);

      const monRes = await fetchMonetizationData(supabase, cleanEmail, {
        hasDeact: true,
        deactRow: null,
        hasUser: true,
        userRow: profRes.rawUserRow,
      });
      if (!monRes.ok) return withCors(monRes.response, req);
      return withCors(
        jsonResponse({
          profile: profRes.data,
          monetization: monRes.data,
          unreadCount,
        }),
        req,
      );
    }

    if (action === "sync_state") {
      return withCors(await handleGetSyncStateEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "get_profile") {
      return withCors(await handleGetProfile(supabase, cleanEmail, req), req);
    }
    if (action === "update_profile") {
      return withCors(await handleUpdateProfile(supabase, cleanEmail, body, req), req);
    }
    if (action === "recalibrate_location") {
      return withCors(await handleRecalibrateLocation(supabase, cleanEmail, body, req), req);
    }
    if (action === "wallet_pin_status") {
      return withCors(await handleWalletPinStatus(supabase, cleanEmail), req);
    }
    if (
      action === "wallet_pin_action" ||
      action === "setup" ||
      action === "verify" ||
      action === "change" ||
      action === "reset" ||
      action === "lock"
    ) {
      return withCors(await handleWalletPinAction(supabase, cleanEmail, action, body, req), req);
    }
    if (action === "get_notifications") {
      return withCors(await handleGetNotifications(supabase, cleanEmail), req);
    }
    if (action === "mark_notifications_read") {
      return withCors(await handleMarkNotificationsRead(supabase, cleanEmail, body), req);
    }
    if (action === "delete_notifications") {
      return withCors(await handleDeleteNotifications(supabase, cleanEmail, body), req);
    }
    if (action === "get_statement") {
      return withCors(await handleGetStatement(supabase, cleanEmail, body), req);
    }
    if (action === "get_monetization") {
      return withCors(await handleGetMonetization(supabase, cleanEmail), req);
    }
    if (action === "resume_monetization") {
      return withCors(await handleResumeMonetization(supabase, cleanEmail), req);
    }
    if (action === "cancel_monetization") {
      return withCors(await handleCancelMonetization(supabase, cleanEmail, body), req);
    }
    if (action === "deactivate_account") {
      return withCors(await handleDeactivateAccount(supabase, cleanEmail, body, req), req);
    }
    if (action === "agent_network") {
      return withCors(await handleAgentNetwork(supabase, cleanEmail, body), req);
    }
    if (action === "agent_register" || action === "register") {
      return withCors(await handleAgentRegister(supabase, cleanEmail, body), req);
    }
    if (action === "agent_opt_out" || action === "opt_out") {
      return withCors(await handleAgentOptOut(supabase, cleanEmail, body), req);
    }
    if (action === "list_sessions") {
      if (req.headers.get("x-session-start") === "1") {
        scheduleEdgeTrafficRecord(req, cleanEmail);
      }
      return withCors(
        await handleListSessionsEdge(supabase, cleanEmail, req, body, verifiedIatMs),
        req,
      );
    }
    if (action === "revoke_session") {
      return withCors(await handleRevokeSessionEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "get_session_history") {
      return withCors(await handleGetSessionHistoryEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "session_heartbeat") {
      return withCors(await handleSessionHeartbeatEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "get_monetization_analytics") {
      return withCors(await handleGetMonetizationAnalyticsEdge(supabase, cleanEmail, body), req);
    }
    if (action === "get_language_requests") {
      return withCors(await handleGetLanguageRequestsEdge(supabase, cleanEmail), req);
    }
    if (action === "request_language") {
      return withCors(await handleRequestLanguageEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "withdraw_language_request") {
      return withCors(await handleWithdrawLanguageRequestEdge(supabase, cleanEmail, body), req);
    }
    if (action === "get_help_tickets") {
      return withCors(await handleGetHelpTicketsEdge(supabase, cleanEmail, body), req);
    }
    if (action === "get_help_ticket_detail") {
      return withCors(await handleGetHelpTicketDetailEdge(supabase, cleanEmail, body), req);
    }
    if (action === "create_help_ticket") {
      return withCors(await handleCreateHelpTicketEdge(supabase, cleanEmail, req, body), req);
    }
    if (action === "reply_help_ticket") {
      return withCors(await handleReplyHelpTicketEdge(supabase, cleanEmail, body), req);
    }
    if (action === "reopen_help_ticket") {
      return withCors(await handleReopenHelpTicketEdge(supabase, cleanEmail, body), req);
    }

    return withCors(errorResponse("Unsupported user action.", 400), req);
  } catch (err: unknown) {
    console.error("user-action error:", err);
    return withCors(errorResponse("Try again later", 500), req);
  }
});
