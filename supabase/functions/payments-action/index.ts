import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import { errorResponse, handleCorsOptions, withCors } from "../_shared/cors.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";
import {
  handleGetBeneficiaries,
  handleInitialize,
  handleResolveRecipient,
  handleTransfer,
  handleVerify,
  handleWalletPay,
} from "./handlers.ts";

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "initialize").toLowerCase().trim();

    const verifiedEmail = await getVerifiedUserEmail(req);
    const rawEmail = req.headers.get("x-user-email") || String(body?.email || "");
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

      const rl = await checkEdgeRateLimit(`payments:${action}:${cleanEmail}`, 20, 60);
      if (!rl.allowed) {
        return withCors(
          errorResponse("Too many payment requests. Please wait a moment.", 429, {
            retryAfter: rl.retryAfter,
          }),
          req,
        );
      }
    }

    if (action === "beneficiaries") {
      return withCors(await handleGetBeneficiaries(supabase, cleanEmail), req);
    }
    if (action === "resolve_recipient") {
      return withCors(await handleResolveRecipient(supabase, cleanEmail, body), req);
    }
    if (action === "transfer") {
      return withCors(await handleTransfer(supabase, cleanEmail, body), req);
    }
    if (action === "wallet_pay") {
      return withCors(await handleWalletPay(supabase, cleanEmail, body), req);
    }
    if (action === "initialize") {
      return withCors(await handleInitialize(supabase, cleanEmail, body), req);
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
