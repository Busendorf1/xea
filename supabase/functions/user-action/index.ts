import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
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
    const action = String(body?.action || "").trim().toLowerCase();

    if (action === "check_username") {
      return withCors(await handleCheckUsername(supabase, req, body), req);
    }

    if (action === "member_count") {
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

    const verifiedEmail = await getVerifiedUserEmail(req);
    const requestedEmail = (
      req.headers.get("x-user-email") || String(body?.email || "")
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

    if (verifiedEmail !== "service_role") {
      const blockStatus = await checkAccountBlockedEdge(supabase, cleanEmail);
      if (blockStatus.blocked) {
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
    }

    if (action === "boot_bundle") {
      const [{ data: deactRow }, { data: initialUserRow }, unreadCount] = await Promise.all([
        supabase
          .from("deactivated_users")
          .select("email, reason, deactivated_at")
          .eq("email", cleanEmail)
          .maybeSingle(),
        supabase.from("users").select("*").eq("email", cleanEmail).maybeSingle(),
        fetchUnreadNotificationsCount(supabase, cleanEmail),
      ]);

      const profRes = await fetchProfileData(supabase, cleanEmail, req, {
        hasDeact: true,
        deactRow: deactRow ?? null,
        hasUser: true,
        userRow: initialUserRow ?? null,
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

    if (action === "get_profile") {
      return withCors(await handleGetProfile(supabase, cleanEmail, req), req);
    }
    if (action === "update_profile") {
      return withCors(await handleUpdateProfile(supabase, cleanEmail, body), req);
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
      return withCors(await handleWalletPinAction(supabase, cleanEmail, action, body), req);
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
      return withCors(await handleGetStatement(supabase, cleanEmail), req);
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
      return withCors(await handleDeactivateAccount(supabase, cleanEmail, body), req);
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

    return withCors(errorResponse("Unsupported user action.", 400), req);
  } catch (err: unknown) {
    console.error("user-action error:", err);
    return withCors(errorResponse("Try again later", 500), req);
  }
});
