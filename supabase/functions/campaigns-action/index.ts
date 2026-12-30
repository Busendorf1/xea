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
import { checkEdgeSecurityControls } from "../_shared/securityControls.ts";
import { scheduleEdgeTrafficRecord } from "../_shared/trafficTelemetry.ts";

function sanitizeCampaignClientIp(raw: string): string {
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

function getCampaignClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeCampaignClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeCampaignClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeCampaignClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}
import {
  handleInquiryOutcome,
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
  handleUpdateDeliveryControl,
} from "./manage.ts";
import {
  handleGetBookmarkSummary,
  handleGetBookmarks,
  handlePinBookmark,
  handleSendBookmarkMessage,
  handleToggleBookmark,
} from "./bookmarks.ts";
import {
  handleListPitchRequestsEdge,
  handleRequestPitchEdge,
  handleSendPitchEdge,
} from "./pitch.ts";
import {
  handleSavedAudienceCountEdge,
  handleClearSavedAudienceEdge,
  handleSavedAudienceSummaryEdge,
} from "./savedAudience.ts";
import {
  handleGetAdCreditEdge,
  handleSubmitAdCreditAdEdge,
} from "./adCredits.ts";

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

const ALLOWED_CAMPAIGN_ACTIONS = new Set([
  "check_capacity",
  "submit_ad",
  "submit_highlight",
  "pause_ad",
  "pause_highlight",
  "cancel_ad",
  "delete_highlight",
  "update_delivery_control",
  "boost_ad",
  "boost_highlight",
  "list_campaigns",
  "record_seen",
  "record_highlight_impression",
  "record_click",
  "vote_poll",
  "poll_vote",
  "rate_listeners",
  "report_ad",
  "inquiry_outcome",
  "get_bookmark_summary",
  "get_bookmarks",
  "toggle_bookmark",
  "saved_audience_summary",
  "saved_audience_count",
  "saved_audience_clear",
  "get_ad_credit",
  "submit_ad_credit_ad",
  "pin_bookmark",
  "send_bookmark_message",
  "request_pitch",
  "list_pitch_requests",
  "send_pitch",
]);

const CAMPAIGN_READ_ACTIONS = new Set([
  "list_campaigns",
  "check_capacity",
  "get_bookmark_summary",
  "get_bookmarks",
  "list_pitch_requests",
  "saved_audience_summary",
  "saved_audience_count",
  "get_ad_credit",
]);

const CAMPAIGN_FINANCIAL_ACTIONS = new Set([
  "submit_ad",
  "submit_highlight",
  "boost_ad",
  "boost_highlight",
]);

function normalizeCampaignAction(body: Record<string, unknown> | null | undefined): string {
  const raw =
    body?.action !== undefined && body?.action !== null && body?.action !== ""
      ? body.action
      : "list_campaigns";
  return typeof raw === "string" ? raw.toLowerCase().trim() : "";
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabase = supabaseAdmin;

    const body = await req.json().catch(() => ({}));
    const action = normalizeCampaignAction(body);

    if (action === "get_feed") {
      const ip = getCampaignClientIp(req);
      const feedRl = await checkEdgeRateLimit(`campaigns:ip:get_feed:${ip}`, 120, 60, {
        clientIp: ip,
      });
      if (feedRl.blockedIp) {
        return withCors(
          errorResponse(
            "Access denied. This IP address is temporarily blocked for security reasons.",
            403,
            { code: "IP_BLOCKED" },
          ),
          req,
        );
      }
      if (!feedRl.allowed) {
        return withCors(
          errorResponse("Too many feed requests. Please wait a moment.", 429, {
            retryAfter: feedRl.retryAfter,
          }),
          req,
        );
      }
      const verifiedFeedEmail = await getVerifiedUserEmail(req);
      if (!verifiedFeedEmail) {
        return withCors(errorResponse("Please sign in again to continue.", 401), req);
      }
      const requestedFeedEmail = (
        req.headers.get("x-user-email") || (typeof body?.email === "string" ? body.email : "")
      )
        .toLowerCase()
        .trim();
      if (
        verifiedFeedEmail !== "service_role" &&
        requestedFeedEmail &&
        verifiedFeedEmail !== requestedFeedEmail
      ) {
        return withCors(errorResponse("Session mismatch. Please sign in again.", 403), req);
      }
      const offsetVal = Number(body?.offset ?? 0);
      if (!Number.isFinite(offsetVal) || offsetVal === 0) {
        scheduleEdgeTrafficRecord(
          req,
          verifiedFeedEmail !== "service_role" ? verifiedFeedEmail : undefined,
        );
      }
      return withCors(await handleGetFeed(supabaseReadOnly, req, body), req);
    }
    if (action === "get_highlights") {
      const ip = getCampaignClientIp(req);
      // Generous pre-auth IP DDoS shield (CGNAT-safe; per-user 120/min limit enforced after auth below)
      const hlRl = await checkEdgeRateLimit(`campaigns:ip:get_highlights:${ip}`, 3000, 60, {
        clientIp: ip,
      });
      if (hlRl.blockedIp) {
        return withCors(
          errorResponse(
            "Access denied. This IP address is temporarily blocked for security reasons.",
            403,
            { code: "IP_BLOCKED" },
          ),
          req,
        );
      }
      if (!hlRl.allowed) {
        return withCors(
          errorResponse("Too many highlight requests. Please wait a moment.", 429, {
            retryAfter: hlRl.retryAfter,
          }),
          req,
        );
      }
      const verifiedHlEmail = await getVerifiedUserEmail(req);
      if (!verifiedHlEmail) {
        return withCors(errorResponse("Please sign in again to continue.", 401), req);
      }
      const hlEmailKey =
        verifiedHlEmail === "service_role"
          ? "service_role"
          : verifiedHlEmail.toLowerCase().trim();
      if (!hlEmailKey) {
        return withCors(errorResponse("Please sign in again to continue.", 401), req);
      }
      const requestedHlEmail = (
        req.headers.get("x-user-email") || (typeof body?.email === "string" ? body.email : "")
      )
        .toLowerCase()
        .trim();
      if (
        hlEmailKey !== "service_role" &&
        requestedHlEmail &&
        hlEmailKey !== requestedHlEmail
      ) {
        return withCors(errorResponse("Session mismatch. Please sign in again.", 403), req);
      }
      if (hlEmailKey !== "service_role") {
        const [hlBlock, userHlRl] = await Promise.all([
          checkAccountBlockedEdge(supabase, hlEmailKey),
          checkEdgeRateLimit(`campaigns:get_highlights:${hlEmailKey}`, 120, 60, {
            clientIp: ip,
          }),
        ]);
        if (userHlRl.blockedIp) {
          return withCors(
            errorResponse(
              "Access denied. This IP address is temporarily blocked for security reasons.",
              403,
              { code: "IP_BLOCKED" },
            ),
            req,
          );
        }
        if (hlBlock.blocked) {
          return withCors(
            errorResponse(
              hlBlock.message || "Your account is currently blocked from accessing Paayh.",
              403,
              {
                code: "ACCOUNT_BLOCKED",
                blocked: true,
                blockType: hlBlock.blockType || "permanent",
                blockedUntil: hlBlock.blockedUntil ?? null,
                reason: hlBlock.reason ?? null,
              },
            ),
            req,
          );
        }
        if (!userHlRl.allowed) {
          return withCors(
            errorResponse("Too many highlight requests. Please wait a moment.", 429, {
              retryAfter: userHlRl.retryAfter,
            }),
            req,
          );
        }
      }
      return withCors(
        await handleGetHighlights(supabaseReadOnly, req, body, { blockChecked: true }),
        req,
      );
    }

    // Zero-Trust caller verification for authenticated actions
    const verifiedEmail = await getVerifiedUserEmail(req);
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

    if (!ALLOWED_CAMPAIGN_ACTIONS.has(action)) {
      return withCors(errorResponse("Unsupported campaign action.", 400), req);
    }

    const rlAction = action === "poll_vote" ? "vote_poll" : action;

    if (verifiedEmail !== "service_role") {
      const clientIp = getCampaignClientIp(req);
      const secKind = CAMPAIGN_READ_ACTIONS.has(action)
        ? "read"
        : CAMPAIGN_FINANCIAL_ACTIONS.has(action)
          ? "financial"
          : "mutation";
      const actionRlLimit = action === "saved_audience_clear" ? 10 : 90;
      const [blockStatus, actionRl, secGuard] = await Promise.all([
        checkAccountBlockedEdge(supabase, cleanEmail),
        checkEdgeRateLimit(`campaigns:${rlAction}:${cleanEmail}`, actionRlLimit, 60, { clientIp }),
        checkEdgeSecurityControls(supabase, cleanEmail, {
          kind: secKind,
          ...(secKind === "financial" ? { operation: "wallet_pay" as const } : {}),
        }),
      ]);
      if (actionRl.blockedIp) {
        return withCors(
          errorResponse(
            "Access denied. This IP address is temporarily blocked for security reasons.",
            403,
            { code: "IP_BLOCKED" },
          ),
          req,
        );
      }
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
      if (!secGuard.allowed) {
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

    if (action === "check_capacity") {
      return withCors(await handleCheckCapacity(supabase, cleanEmail, body), req);
    }
    if (action === "submit_ad") {
      return withCors(await handleSubmitAd(supabase, cleanEmail, body), req);
    }
    if (action === "submit_highlight") {
      const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
      const hasBodyIdemKey = Boolean(
        (body?.idempotencyKey !== undefined &&
          body?.idempotencyKey !== null &&
          String(body.idempotencyKey).trim() !== "") ||
          (body?.idempotency_key !== undefined &&
            body?.idempotency_key !== null &&
            String(body.idempotency_key).trim() !== ""),
      );
      const submitHlBody =
        headerIdemKey && !hasBodyIdemKey
          ? { ...body, idempotencyKey: headerIdemKey }
          : body;
      return withCors(await handleSubmitHighlight(supabase, cleanEmail, submitHlBody), req);
    }
    if (action === "update_delivery_control") {
      return withCors(await handleUpdateDeliveryControl(supabase, cleanEmail, body), req);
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
      const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
      const hasBodyIdemKey = Boolean(
        (body?.idempotencyKey !== undefined &&
          body?.idempotencyKey !== null &&
          String(body.idempotencyKey).trim() !== "") ||
          (body?.idempotency_key !== undefined &&
            body?.idempotency_key !== null &&
            String(body.idempotency_key).trim() !== ""),
      );
      const boostBody =
        headerIdemKey && !hasBodyIdemKey
          ? { ...body, idempotencyKey: headerIdemKey }
          : body;
      return withCors(
        await handleBoostCampaignOrHighlight(supabase, cleanEmail, action, boostBody),
        req,
      );
    }
    if (action === "list_campaigns") {
      return withCors(await handleListCampaigns(supabaseReadOnly, cleanEmail, req, body), req);
    }
    if (action === "record_seen") {
      return withCors(await handleRecordSeen(supabase, cleanEmail, body, req), req);
    }
    if (action === "record_highlight_impression") {
      return withCors(await handleRecordHighlightImpression(supabase, cleanEmail, body), req);
    }
    if (action === "record_click") {
      return withCors(await handleRecordClick(supabase, cleanEmail, body, req), req);
    }
    if (action === "vote_poll" || action === "poll_vote") {
      return withCors(await handleVotePoll(supabase, cleanEmail, body, req), req);
    }
    if (action === "rate_listeners") {
      return withCors(await handleRateListeners(supabase, cleanEmail, body), req);
    }
    if (action === "report_ad") {
      return withCors(await handleReportAd(supabase, cleanEmail, body), req);
    }
    if (action === "inquiry_outcome") {
      return withCors(
        await handleInquiryOutcome(supabaseAdmin, cleanEmail, body, supabaseReadOnly),
        req,
      );
    }
    if (action === "get_bookmark_summary") {
      return withCors(await handleGetBookmarkSummary(supabaseReadOnly, cleanEmail, req, body), req);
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
    if (action === "pin_bookmark") {
      return withCors(
        await handlePinBookmark(supabaseAdmin, cleanEmail, body),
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
    if (action === "saved_audience_summary") {
      return withCors(
        await handleSavedAudienceSummaryEdge(supabaseReadOnly, cleanEmail),
        req,
      );
    }
    if (action === "saved_audience_count") {
      return withCors(
        await handleSavedAudienceCountEdge(supabaseReadOnly, cleanEmail, body),
        req,
      );
    }
    if (action === "saved_audience_clear") {
      return withCors(
        await handleClearSavedAudienceEdge(supabaseAdmin, cleanEmail),
        req,
      );
    }
    if (action === "get_ad_credit") {
      return withCors(
        await handleGetAdCreditEdge(supabaseAdmin, cleanEmail),
        req,
      );
    }
    if (action === "submit_ad_credit_ad") {
      const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
      const hasBodyIdemKey = Boolean(
        (body?.idempotencyKey !== undefined &&
          body?.idempotencyKey !== null &&
          String(body.idempotencyKey).trim() !== "") ||
          (body?.idempotency_key !== undefined &&
            body?.idempotency_key !== null &&
            String(body.idempotency_key).trim() !== ""),
      );
      const submitCreditBody =
        headerIdemKey && !hasBodyIdemKey
          ? { ...body, idempotencyKey: headerIdemKey }
          : body;
      return withCors(
        await handleSubmitAdCreditAdEdge(supabaseAdmin, cleanEmail, submitCreditBody),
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
