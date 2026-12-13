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
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";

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

    if (verifiedEmail !== "service_role") {
      const rl = await checkEdgeRateLimit(`earn_action:${actionType}:${cleanEmail}`, 60, 60);
      if (!rl.allowed) {
        return withCors(
          errorResponse("Too many requests. Please wait a moment.", 429, {
            retryAfter: rl.retryAfter,
          }),
          req,
        );
      }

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

    const rawIncomingToken = String(
      body?.token || body?.verification_token || body?._token || body?.earnToken || "",
    ).trim();
    const isBookmarkToken = rawIncomingToken.startsWith("bm:");
    const isSharedUnverifiedToken = rawIncomingToken.startsWith("sh:");

    const isBookmarkSource =
      isBookmarkToken ||
      String(body?.source || "").toLowerCase().trim() === "bookmark" ||
      Boolean(body?.isBookmarkView);
    if (isBookmarkSource) {
      if (actionType === "seen") {
        return withCors(
          jsonResponse({
            success: true,
            duplicate: true,
            bookmarkViewsDisabled: true,
            windowCapped: true,
          }),
          req,
        );
      }
      return withCors(
        errorResponse(
          "Bookmarked ads do not support Earn+, Mutual+, or view verification.",
          403,
          { code: "BOOKMARK_NOT_EARNABLE" },
        ),
        req,
      );
    }

    if (
      isSharedUnverifiedToken &&
      actionType !== "seen" &&
      actionType !== "mutual"
    ) {
      return withCors(
        errorResponse(
          "Please verify your account location before earning from shared ads.",
          403,
          { code: "LOCATION_REQUIRED_FOR_EARN" },
        ),
        req,
      );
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
