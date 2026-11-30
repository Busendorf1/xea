import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
import { handleEarnClaim } from "./claimProcessor.ts";
import {
  handleMutualAction,
  handleSeenAction,
  handleViewStartAction,
} from "./engagementActions.ts";

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const actionType = String(body?.type || body?.action || "earn").toLowerCase().trim();
    const adId = String(body?.adId || body?.ad_id || "").trim();

    const verifiedEmail = await getVerifiedUserEmail(req);
    const requestedEmail = (
      req.headers.get("x-user-email") || String(body?.userEmail || body?.email || "")
    )
      .toLowerCase()
      .trim();

    if (!verifiedEmail) {
      return withCors(
        errorResponse("Session expired or unauthorized. Please sign in again.", 401),
        req,
      );
    }

    if (
      verifiedEmail !== "service_role" &&
      requestedEmail &&
      verifiedEmail !== requestedEmail
    ) {
      return withCors(
        errorResponse("Session identity mismatch. Please sign in again.", 403),
        req,
      );
    }

    const cleanEmail =
      verifiedEmail === "service_role" ? requestedEmail : verifiedEmail;
    if (!adId || !cleanEmail) {
      return withCors(errorResponse("Missing campaign ID or user session.", 400), req);
    }

    const { data: tombstone } = await supabase
      .from("deactivated_users")
      .select("email")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (tombstone) {
      return withCors(
        jsonResponse(
          {
            success: false,
            code: "ACCOUNT_DEACTIVATED",
            error: "This account has been deactivated.",
          },
          403,
        ),
        req,
      );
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

    if (actionType === "mutual") {
      return withCors(
        await handleMutualAction(supabase, adId, cleanEmail, requestedEmail, body),
        req,
      );
    }

    if (actionType === "seen") {
      return withCors(
        await handleSeenAction(supabase, adId, cleanEmail, requestedEmail, body),
        req,
      );
    }

    if (actionType === "view_start" || actionType === "view-start") {
      return withCors(
        await handleViewStartAction(adId, cleanEmail, requestedEmail, body),
        req,
      );
    }

    return withCors(
      await handleEarnClaim(supabase, adId, cleanEmail, requestedEmail, body),
      req,
    );
  } catch (err: unknown) {
    console.error("earn-payout error:", err);
    return withCors(errorResponse("Failed to process reward claim right now.", 500), req);
  }
});
