import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import { errorResponse, handleCorsOptions, withCors } from "../_shared/cors.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";
import { checkEdgeSecurityControls } from "../_shared/securityControls.ts";

function sanitizePaymentClientIp(raw: string): string {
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

function getPaymentClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizePaymentClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizePaymentClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizePaymentClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}
import {
  handleGetBeneficiaries,
  handleInitialize,
  handleResolveRecipient,
  handleTransfer,
  handleVerify,
  handleWalletPay,
} from "./handlers.ts";

const ALLOWED_PAYMENT_ACTIONS = new Set([
  "beneficiaries",
  "resolve_recipient",
  "transfer",
  "wallet_pay",
  "initialize",
  "verify",
]);

function normalizePaymentAction(body: Record<string, unknown> | null | undefined): string {
  const raw =
    body?.action !== undefined && body?.action !== null && body?.action !== ""
      ? body.action
      : "initialize";
  return typeof raw === "string" ? raw.toLowerCase().trim() : "";
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = normalizePaymentAction(body);

    const verifiedEmail = await getVerifiedUserEmail(req);
    const rawEmail = req.headers.get("x-user-email") || (typeof body?.email === "string" ? body.email : "");
    const requestedEmail = rawEmail.toLowerCase().trim();

    if (!verifiedEmail) {
      return withCors(
        errorResponse("Please sign in again to complete this transaction.", 401),
        req,
      );
    }

    if (
      verifiedEmail !== "service_role" &&
      requestedEmail &&
      verifiedEmail !== requestedEmail
    ) {
      return withCors(
        errorResponse("Session mismatch. Please sign in again.", 403),
        req,
      );
    }

    const cleanEmail =
      verifiedEmail === "service_role" ? requestedEmail : verifiedEmail;
    if (!cleanEmail) {
      return withCors(errorResponse("Authentication required.", 401), req);
    }

    if (!ALLOWED_PAYMENT_ACTIONS.has(action)) {
      return withCors(errorResponse("Unsupported payment action.", 400), req);
    }

    if (verifiedEmail !== "service_role") {
      const clientIp = getPaymentClientIp(req);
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

      const rl = await checkEdgeRateLimit(
        `payments:${action}:${cleanEmail}`,
        action === "transfer" ? 10 : 20,
        60,
        {
          clientIp,
        },
      );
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
          errorResponse("Too many payment requests. Please wait a moment.", 429, {
            retryAfter: rl.retryAfter,
          }),
          req,
        );
      }

      // Enforce global read-only lockdown & account freeze on checkout mutations
      // (transfer & wallet_pay already run checkEdgeFinancialSecurityGuards inside walletHandlers.ts)
      if (action === "initialize" || action === "verify") {
        const secGuard = await checkEdgeSecurityControls(supabase, cleanEmail, {
          kind: "mutation",
        });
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
    }

    const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
    const hasBodyIdemKey = Boolean(
      (body?.idempotencyKey !== undefined &&
        body?.idempotencyKey !== null &&
        String(body.idempotencyKey).trim() !== "") ||
        (body?.idempotency_key !== undefined &&
          body?.idempotency_key !== null &&
          String(body.idempotency_key).trim() !== ""),
    );
    const bodyWithHeaderIdem =
      headerIdemKey &&
      (action === "transfer" || action === "wallet_pay" || action === "initialize") &&
      !hasBodyIdemKey
        ? { ...body, idempotencyKey: headerIdemKey }
        : body;

    if (action === "beneficiaries") {
      return withCors(await handleGetBeneficiaries(supabase, cleanEmail), req);
    }
    if (action === "resolve_recipient") {
      return withCors(await handleResolveRecipient(supabase, cleanEmail, body), req);
    }
    if (action === "transfer") {
      return withCors(await handleTransfer(supabase, cleanEmail, bodyWithHeaderIdem), req);
    }
    if (action === "wallet_pay") {
      return withCors(await handleWalletPay(supabase, cleanEmail, bodyWithHeaderIdem), req);
    }
    if (action === "initialize") {
      return withCors(await handleInitialize(supabase, cleanEmail, bodyWithHeaderIdem), req);
    }
    if (action === "verify") {
      return withCors(await handleVerify(supabase, cleanEmail, verifiedEmail, body), req);
    }

    return withCors(errorResponse("Unsupported payment action.", 400), req);
  } catch (err: unknown) {
    console.error("payments-action error:", err);
    return withCors(
      errorResponse(
        "Unable to process payment request right now. Please try again.",
        500,
      ),
      req,
    );
  }
});
