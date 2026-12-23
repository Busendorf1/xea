import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";
import { scheduleEdgeTrafficRecord } from "../_shared/trafficTelemetry.ts";

function getCampaignClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return cfIp;
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return realIp;
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "unknown";
}
import {
  handlePauseOrCancel,
  handleRateListeners,
  handleRecordClick,
  handleRecordHighlightImpression,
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
import {
  handleGetBookmarkSummary,
  handleGetBookmarks,
  handleSendBookmarkMessage,
  handleToggleBookmark,
} from "./bookmarks.ts";
import {
  handleListPitchRequestsEdge,
  handleRequestPitchEdge,
  handleSendPitchEdge,
} from "./pitch.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SUPABASE_READONLY_URL =
  (Deno.env.get("SUPABASE_READONLY_URL") || "").trim() || SUPABASE_URL;
const SUPABASE_READONLY_SERVICE_ROLE_KEY =
  (Deno.env.get("SUPABASE_READONLY_SERVICE_ROLE_KEY") || "").trim() || SUPABASE_SERVICE_ROLE_KEY;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const supabaseReadOnly =
  SUPABASE_READONLY_URL === SUPABASE_URL &&
  SUPABASE_READONLY_SERVICE_ROLE_KEY === SUPABASE_SERVICE_ROLE_KEY
    ? supabaseAdmin
    : createClient(SUPABASE_READONLY_URL, SUPABASE_READONLY_SERVICE_ROLE_KEY);

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabase = supabaseAdmin;

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "list_campaigns").toLowerCase().trim();

    if (action === "get_feed") {
      const ip = getCampaignClientIp(req);
      const feedRl = await checkEdgeRateLimit(`campaigns:ip:get_feed:${ip}`, 120, 60);
      if (!feedRl.allowed) {
        return withCors(
          errorResponse("Too many feed requests. Please wait a moment.", 429, {
            retryAfter: feedRl.retryAfter,
          }),
          req,
        );
      }
      const offsetVal = Number(body?.offset ?? 0);
      if (!Number.isFinite(offsetVal) || offsetVal === 0) {
        scheduleEdgeTrafficRecord(req);
      }
      return withCors(await handleGetFeed(supabaseReadOnly, req, body), req);
    }
    if (action === "get_highlights") {
      const ip = getCampaignClientIp(req);
      const hlRl = await checkEdgeRateLimit(`campaigns:ip:get_highlights:${ip}`, 120, 60);
      if (!hlRl.allowed) {
        return withCors(
          errorResponse("Too many highlight requests. Please wait a moment.", 429, {
            retryAfter: hlRl.retryAfter,
          }),
          req,
        );
      }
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
      const [blockStatus, actionRl] = await Promise.all([
        checkAccountBlockedEdge(supabase, cleanEmail),
        checkEdgeRateLimit(`campaigns:${action}:${cleanEmail}`, 90, 60),
      ]);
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
      if (!actionRl.allowed) {
        return withCors(
          errorResponse("Too many requests. Please wait a moment.", 429, {
            retryAfter: actionRl.retryAfter,
          }),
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
      return withCors(await handleListCampaigns(supabaseReadOnly, cleanEmail), req);
    }
    if (action === "record_seen") {
      return withCors(await handleRecordSeen(supabase, cleanEmail, body), req);
    }
    if (action === "record_highlight_impression") {
      return withCors(await handleRecordHighlightImpression(supabase, cleanEmail, body), req);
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
    if (action === "get_bookmark_summary") {
      return withCors(await handleGetBookmarkSummary(supabaseReadOnly, cleanEmail, req), req);
    }
    if (action === "get_bookmarks") {
      return withCors(
        await handleGetBookmarks(supabaseReadOnly, cleanEmail, body, supabaseAdmin),
        req,
      );
    }
    if (action === "toggle_bookmark") {
      return withCors(
        await handleToggleBookmark(supabaseAdmin, cleanEmail, body, supabaseReadOnly),
        req,
      );
    }
    if (action === "send_bookmark_message") {
      return withCors(
        await handleSendBookmarkMessage(supabaseAdmin, cleanEmail, body, supabaseReadOnly),
        req,
      );
    }
    if (action === "request_pitch") {
      return withCors(
        await handleRequestPitchEdge(supabaseAdmin, cleanEmail, body),
        req,
      );
    }
    if (action === "list_pitch_requests") {
      return withCors(
        await handleListPitchRequestsEdge(supabaseReadOnly, cleanEmail, body),
        req,
      );
    }
    if (action === "send_pitch") {
      return withCors(
        await handleSendPitchEdge(supabaseAdmin, cleanEmail, body),
        req,
      );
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
