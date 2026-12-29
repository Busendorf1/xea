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
import { checkEdgeSecurityControls } from "../_shared/securityControls.ts";

function sanitizeEarnClientIp(raw: string): string {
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

function getEarnClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeEarnClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeEarnClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeEarnClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}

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

const ALLOWED_EARN_ACTION_TYPES = new Set([
  "earn",
  "mutual",
  "seen",
  "view_start",
  "view-start",
]);

function normalizeEarnActionType(body: Record<string, unknown> | null | undefined): string {
  const raw =
    body?.type !== undefined && body?.type !== null && body?.type !== ""
      ? body.type
      : body?.action !== undefined && body?.action !== null && body?.action !== ""
      ? body.action
      : "earn";
  return typeof raw === "string" ? raw.toLowerCase().trim() : "";
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabase = supabaseAdmin;

    const body = await req.json().catch(() => ({}));
    const actionType = normalizeEarnActionType(body);
    const adId = String(body?.adId || body?.ad_id || "").trim();

    const verifiedEmail = await getVerifiedUserEmail(req);
    const requestedEmail = (
      req.headers.get("x-user-email") ||
      (typeof body?.userEmail === "string"
        ? body.userEmail
        : typeof body?.email === "string"
          ? body.email
          : "")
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

    if (!ALLOWED_EARN_ACTION_TYPES.has(actionType)) {
      return withCors(errorResponse("Unsupported action type.", 400), req);
    }

    const rlActionType = actionType === "view-start" ? "view_start" : actionType;
    const clientIp = getEarnClientIp(req);

    if (verifiedEmail !== "service_role") {
      const secKind = actionType === "earn" ? "earn" : "mutation";
      const [rl, blockStatus, secGuard] = await Promise.all([
        checkEdgeRateLimit(`earn_action:${rlActionType}:${cleanEmail}`, 60, 60, { clientIp }),
        checkAccountBlockedEdge(supabase, cleanEmail),
        checkEdgeSecurityControls(supabase, cleanEmail, { kind: secKind }),
      ]);
      if (rl.blockedIp) {
        return withCors(
          errorResponse(
            "Access denied. This IP address is temporarily blocked for security reasons.",
            403,
            { code: "IP_BLOCKED" },
          ),
          req,
        );
      }
      if (!rl.allowed) {
        return withCors(
          errorResponse("Too many requests. Please wait a moment.", 429, {
            retryAfter: rl.retryAfter,
          }),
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
        await handleMutualAction(supabase, adId, cleanEmail, requestedEmail, body, req),
        req,
      );
    }

    if (actionType === "seen") {
      return withCors(
        await handleSeenAction(supabase, adId, cleanEmail, requestedEmail, body, req),
        req,
      );
    }

    if (actionType === "view_start" || actionType === "view-start") {
      return withCors(
        await handleViewStartAction(adId, cleanEmail, requestedEmail, body),
        req,
      );
    }

    if (actionType === "earn") {
      return withCors(
        await handleEarnClaim(supabase, adId, cleanEmail, requestedEmail, body, supabaseReadOnly, req),
        req,
      );
    }

    return withCors(errorResponse("Unsupported action type.", 400), req);
  } catch (err: unknown) {
    console.error("earn-payout error:", err);
    return withCors(errorResponse("Failed to process reward claim right now.", 500), req);
  }
});
