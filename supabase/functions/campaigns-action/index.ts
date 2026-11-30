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
  handlePauseOrCancel,
  handleRateListeners,
  handleRecordClick,
  handleRecordSeen,
  handleReportAd,
  handleVotePoll,
} from "./engagement.ts";
import { handleGetFeed, handleGetHighlights } from "./feed.ts";
import {
  handleBoostCampaignOrHighlight,
  handleCheckCapacity,
  handleListCampaigns,
  handleSubmitAd,
  handleSubmitHighlight,
} from "./manage.ts";

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "list_campaigns").toLowerCase().trim();

    if (action === "get_feed") {
      return withCors(await handleGetFeed(supabase, req, body), req);
    }
    if (action === "get_highlights") {
      return withCors(await handleGetHighlights(supabase, req, body), req);
    }

    // Zero-Trust caller verification for authenticated actions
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

    if (action === "check_capacity") {
      return withCors(await handleCheckCapacity(supabase, cleanEmail, body), req);
    }
    if (action === "submit_ad") {
      return withCors(await handleSubmitAd(supabase, cleanEmail, body), req);
    }
    if (action === "submit_highlight") {
      return withCors(await handleSubmitHighlight(supabase, cleanEmail, body), req);
    }
    if (
      action === "pause_ad" ||
      action === "pause_highlight" ||
      action === "cancel_ad" ||
      action === "delete_highlight"
    ) {
      return withCors(await handlePauseOrCancel(supabase, cleanEmail, action, body), req);
    }
    if (action === "boost_ad" || action === "boost_highlight") {
      return withCors(
        await handleBoostCampaignOrHighlight(supabase, cleanEmail, action, body),
        req,
      );
    }
    if (action === "list_campaigns") {
      return withCors(await handleListCampaigns(supabase, cleanEmail), req);
    }
    if (action === "record_seen") {
      return withCors(await handleRecordSeen(supabase, cleanEmail, body), req);
    }
    if (action === "record_click") {
      return withCors(await handleRecordClick(supabase, cleanEmail, body), req);
    }
    if (action === "vote_poll" || action === "poll_vote") {
      return withCors(await handleVotePoll(supabase, cleanEmail, body), req);
    }
    if (action === "rate_listeners") {
      return withCors(await handleRateListeners(supabase, cleanEmail, body), req);
    }
    if (action === "report_ad") {
      return withCors(await handleReportAd(supabase, cleanEmail, body), req);
    }
    if (action === "business_subscribe_status") {
      const { data } = await supabase
        .from("business_subscribers")
        .select("*")
        .eq("user_email", cleanEmail)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      return withCors(jsonResponse({ subscriber: data || null }), req);
    }
    if (action === "business_subscribe_submit") {
      const { business_name, domain, contact_email } = body;
      const { data, error } = await supabase
        .from("business_subscribers")
        .insert([
          {
            user_email: cleanEmail,
            business_name,
            domain,
            contact_email: contact_email || cleanEmail,
            status: "pending",
          },
        ])
        .select()
        .maybeSingle();
      if (error) {
        return withCors(
          errorResponse("Unable to submit business registration right now.", 400),
          req,
        );
      }
      return withCors(jsonResponse({ success: true, subscriber: data }), req);
    }

    return withCors(errorResponse("Unsupported campaign action.", 400), req);
  } catch (err: unknown) {
    console.error("campaigns-action error:", err);
    return withCors(
      errorResponse(
        "Unable to process campaign request right now. Please try again.",
        500,
      ),
      req,
    );
  }
});
