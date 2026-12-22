import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import {
  activatePaidResource,
  refundWalletAtomic,
  validatePayableResource,
} from "../_shared/paymentActivation.ts";
import {
  initializePayment,
  verifyPaymentWithProvider,
} from "../_shared/payoutProvider.ts";
import { validateSafeUrl } from "../_shared/urlValidation.ts";

const ALLOWED_WEB_CALLBACK_HOSTS = new Set([
  "paayh.com",
  "www.paayh.com",
  "app.paayh.com",
  "xea.vercel.app",
]);

function isProductionRuntime(): boolean {
  const env = (Deno.env.get("NODE_ENV") || Deno.env.get("DENO_ENV") || "").toLowerCase();
  if (env === "production") return true;
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").toLowerCase();
  return Boolean(supaUrl && !supaUrl.includes("localhost") && !supaUrl.includes("127.0.0.1"));
}

function isSafeCallbackUrl(url: unknown): string {
  const raw = String(url || "").trim();
  if (!raw || raw.includes("\\")) return "xea-auth://payment-callback";
  const isProd = isProductionRuntime();
  if (/^(?:xea-auth|xea|paayh):\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  if (!isProd && /^exp:\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  const checked = validateSafeUrl(raw, { allowRelativePath: false });
  if (checked.valid && checked.sanitized) {
    try {
      const parsed = new URL(checked.sanitized);
      const host = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "https:" && ALLOWED_WEB_CALLBACK_HOSTS.has(host)) ||
        (!isProd && (host === "localhost" || host === "127.0.0.1"))
      ) {
        return parsed.toString();
      }
    } catch {
      // Fall back below
    }
  }
  return "xea-auth://payment-callback";
}

function preserveCheckoutMetadata(
  payType: string,
  cleanEmail: string,
  metadata: Record<string, unknown>,
  validatedMeta?: Record<string, unknown>,
): Record<string, unknown> {
  const src = validatedMeta ?? metadata;
  const cleanMeta: Record<string, unknown> = {
    type: payType,
    user_email: cleanEmail,
  };

  const adId = src.ad_id ?? src.adId;
  if (adId) cleanMeta.ad_id = String(adId).slice(0, 64);

  const highlightId = src.highlight_id ?? src.highlightId;
  if (highlightId) cleanMeta.highlight_id = String(highlightId).slice(0, 64);

  const editingId = src.editingId ?? src.editing_id;
  if (editingId) cleanMeta.editingId = String(editingId).slice(0, 64);

  const addImps =
    src.additional_impressions ??
    src.additionalImpressions ??
    src.addImpressions ??
    src.add_impressions;
  if (addImps !== undefined && addImps !== null && addImps !== "") {
    cleanMeta.additional_impressions = Number(addImps);
    cleanMeta.addImpressions = Number(addImps);
  }

  const addDays =
    src.additional_days ?? src.addDays ?? src.additionalDays;
  if (addDays !== undefined && addDays !== null && addDays !== "") {
    cleanMeta.additional_days = Number(addDays);
    cleanMeta.addDays = Number(addDays);
  }

  // Security: for boost_campaign, ONLY persist server-validated newCostPerImpression (never raw cost_per_impression!)
  const newCpi = validatedMeta?.newCostPerImpression ?? (payType === "boost_campaign" ? undefined : (src.newCostPerImpression ?? src.new_cpi));
  if (newCpi !== undefined && newCpi !== null && newCpi !== "") {
    cleanMeta.newCostPerImpression = Number(newCpi);
  }
  if (validatedMeta?.validated_server_cost !== undefined) {
    cleanMeta.validated_server_cost = Number(validatedMeta.validated_server_cost);
  }

  const newBid = src.newBidPrice ?? src.new_bid_price;
  if (newBid !== undefined && newBid !== null && newBid !== "") {
    cleanMeta.newBidPrice = Number(newBid);
  }

  const hlType = src.highlight_type ?? src.highlightType;
  if (hlType !== undefined && hlType !== null && hlType !== "") {
    cleanMeta.highlight_type = String(hlType);
    cleanMeta.highlightType = String(hlType);
  }

  const retargetCap = src.daily_retarget_cap ?? src.dailyRetargetCap;
  if (retargetCap !== undefined && retargetCap !== null && retargetCap !== "") {
    cleanMeta.daily_retarget_cap = Number(retargetCap);
    cleanMeta.dailyRetargetCap = Number(retargetCap);
  }

  const customPriority = src.customPriorityBid ?? src.custom_priority_bid;
  if (customPriority !== undefined && customPriority !== null && customPriority !== "") {
    cleanMeta.customPriorityBid = Number(customPriority);
  }

  const freqCap = src.user_frequency_cap ?? src.userFrequencyCap;
  if (freqCap !== undefined && freqCap !== null && freqCap !== "") {
    cleanMeta.user_frequency_cap = Number(freqCap);
  }

  const currencyRaw = src.currency;
  if (typeof currencyRaw === "string" && currencyRaw.trim()) {
    cleanMeta.currency = currencyRaw.trim().toUpperCase() === "USD" ? "USD" : "NGN";
  }

  const targetingKeys = [
    "targeting_all",
    "targetingAll",
    "country",
    "state",
    "province",
    "gender",
    "age_range",
    "ageRange",
    "employment_status",
    "employmentStatus",
    "industry",
    "interest",
    "lifestyle",
    "behavior",
    "personality",
  ];
  for (const key of targetingKeys) {
    if (src[key] !== undefined && src[key] !== null) {
      cleanMeta[key] = src[key];
    }
  }

  return cleanMeta;
}

export async function handleInitialize(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const metadata = (body?.metadata as Record<string, unknown>) || {};
  const payType = String(body?.type || metadata?.type || "").toLowerCase().trim();
  const requestedAmount = Number(body?.amount || 0);
  const callbackUrl = isSafeCallbackUrl(body?.callbackUrl);

  if (!payType || payType === "wallet_fund") {
    return errorResponse(
      "Direct wallet funding is disabled. Please select a campaign to pay for.",
      400,
    );
  }

  if (!isAdminEmail(cleanEmail)) {
    const [{ data: deactRow }, { data: holdRow }] = await Promise.all([
      supabase.from("deactivated_users").select("email").eq("email", cleanEmail).maybeSingle(),
      supabase
        .from("users")
        .select("security_hold_until, ad_account_status, suspended_until")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);
    if (deactRow) {
      return errorResponse("This account has been deactivated.", 403);
    }
    const acctStatus = String(holdRow?.ad_account_status || "").toLowerCase().trim();
    if (
      acctStatus === "banned" ||
      acctStatus === "perm_banned" ||
      acctStatus === "temp_blocked" ||
      acctStatus === "temp_banned" ||
      acctStatus === "deactivated" ||
      (holdRow?.suspended_until && new Date(holdRow.suspended_until).getTime() > Date.now())
    ) {
      return errorResponse("Your account is currently restricted from making payments.", 403);
    }
    if (
      holdRow?.security_hold_until &&
      new Date(holdRow.security_hold_until).getTime() > Date.now()
    ) {
      const diffMs = Math.max(60_000, new Date(holdRow.security_hold_until).getTime() - Date.now());
      const mins = Math.ceil(diffMs / 60_000);
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      const remLabel =
        h > 0 && m > 0
          ? ` (about ${h}h ${m}m remaining)`
          : h > 0
            ? ` (about ${h}h remaining)`
            : ` (about ${m}m remaining)`;
      return errorResponse(
        `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires${remLabel}.`,
        403,
        { securityHoldUntil: holdRow.security_hold_until },
      );
    }
  }

  const validation = await validatePayableResource(supabase, {
    payType,
    userEmail: cleanEmail,
    metadata,
    requestedAmount,
  });

  if (!validation.valid) {
    return errorResponse(
      validation.error || "Invalid payable resource.",
      validation.statusCode,
      validation.capacityCapped
        ? {
            capacityCapped: true,
            maxOrderableImpressions: validation.maxOrderableImpressions,
          }
        : {},
    );
  }

  const finalAmount = validation.serverCost;
  const reference = `pay_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const cleanMeta = preserveCheckoutMetadata(payType, cleanEmail, metadata, validation.validatedMeta);

  const initRes = await initializePayment({
    email: cleanEmail,
    amount: finalAmount,
    reference,
    callbackUrl,
    metadata: cleanMeta,
    customerName: String(metadata.name || cleanEmail.split("@")[0] || "Paayh Customer").slice(0, 60),
  });

  if (!initRes.success || !initRes.authorization_url) {
    return errorResponse(
      initRes.error || "Could not initialize payment checkout right now.",
      503,
    );
  }

  const boundMeta = {
    ...cleanMeta,
    gateway_reference: initRes.reference,
    kora_reference: initRes.reference,
  };

  let { error: insErr } = await supabase.from("payments").insert([
    {
      user_email: cleanEmail,
      reference: initRes.reference,
      gateway_reference: initRes.reference,
      amount: finalAmount,
      status: "pending",
      type: payType,
      description: `${initRes.provider} checkout (${payType})`,
      metadata: boundMeta,
    },
  ]);

  if (insErr && String(insErr.message || "").includes("gateway_reference")) {
    const fb = await supabase.from("payments").insert([
      {
        user_email: cleanEmail,
        reference: initRes.reference,
        amount: finalAmount,
        status: "pending",
        type: payType,
        description: `${initRes.provider} checkout (${payType})`,
        metadata: boundMeta,
      },
    ]);
    insErr = fb.error;
  }

  if (insErr) {
    return errorResponse("Failed to create payment session record.", 500);
  }

  return jsonResponse({
    success: true,
    provider: initRes.provider,
    authorization_url: initRes.authorization_url,
    checkout_url: initRes.checkout_url,
    reference: initRes.reference,
    amount: finalAmount,
  });
}

export async function handleVerify(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  verifiedIdentity: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const reference = String(body?.reference || body?.tx_ref || "").trim();
  const gatewayRefParam = String(body?.gateway_reference || "").trim();
  if (!reference) {
    return errorResponse("Payment reference is required.", 400);
  }

  // deno-lint-ignore no-explicit-any
  let existingPayment: any = null;
  let lookupErr: { message?: string } | null = null;
  for (const cand of [reference, gatewayRefParam].filter((v, i, a) => Boolean(v) && a.indexOf(v) === i)) {
    const { data: d1, error: e1 } = await supabase
      .from("payments")
      .select("*")
      .eq("reference", cand)
      .maybeSingle();
    if (e1) {
      lookupErr = e1;
      break;
    }
    if (d1) {
      existingPayment = d1;
      break;
    }
    try {
      const { data: d2, error: e2 } = await supabase
        .from("payments")
        .select("*")
        .eq("gateway_reference", cand)
        .maybeSingle();
      if (!e2 && d2) {
        existingPayment = d2;
        break;
      }
    } catch {
      // Optional column
    }
    const [{ data: d3 }, { data: d4 }] = await Promise.all([
      supabase.from("payments").select("*").contains("metadata", { kora_reference: cand }).limit(1).maybeSingle(),
      supabase.from("payments").select("*").contains("metadata", { gateway_reference: cand }).limit(1).maybeSingle(),
    ]);
    if (d3 || d4) {
      existingPayment = d3 || d4;
      break;
    }
  }

  if (lookupErr || !existingPayment) {
    return errorResponse("Payment record not found for this reference.", 404);
  }

  const canonicalRef = String(existingPayment.reference || reference);
  const recordOwner = String(existingPayment.user_email || "").toLowerCase().trim();
  if (verifiedIdentity !== "service_role" && recordOwner !== cleanEmail) {
    return errorResponse("You do not own this payment reference.", 403);
  }

  const currentStatus = String(existingPayment.status || "").toLowerCase().trim();
  if (currentStatus === "success" || currentStatus === "completed") {
    return jsonResponse({
      success: true,
      status: "success",
      alreadyProcessed: true,
      reference: canonicalRef,
      message: "Payment has already been verified and applied.",
    });
  }
  if (currentStatus === "activating") {
    return jsonResponse(
      {
        success: false,
        status: "activating",
        reference: canonicalRef,
        message: "Payment verified. Campaign activation is currently in progress.",
      },
      202,
    );
  }

  const storedGatewayRef = String(
    existingPayment.metadata?.gateway_reference ||
      existingPayment.metadata?.kora_reference ||
      existingPayment.gateway_reference ||
      "",
  ).trim();

  if (gatewayRefParam) {
    const allowedRefs = new Set([canonicalRef, storedGatewayRef].filter(Boolean));
    if (!allowedRefs.has(gatewayRefParam)) {
      return errorResponse(
        "Gateway reference does not match the bound payment order.",
        403,
      );
    }
  }

  const targetGatewayRef = storedGatewayRef || canonicalRef;

  try {
    const { data: priorSettled } = await supabase
      .from("payments")
      .select("reference")
      .eq("gateway_reference", targetGatewayRef)
      .in("status", ["success", "completed", "activating"])
      .neq("reference", canonicalRef)
      .limit(1)
      .maybeSingle();
    if (priorSettled) {
      return errorResponse(
        "This gateway reference has already been settled for another order.",
        409,
      );
    }
  } catch {
    // Optional column in legacy schemas
  }

  const candidateGatewayRefs = Array.from(new Set([targetGatewayRef, canonicalRef].filter(Boolean)));
  let verified = await verifyPaymentWithProvider(candidateGatewayRefs[0], "kora");
  for (let i = 1; i < candidateGatewayRefs.length && !verified.success && verified.status === "pending"; i++) {
    const alt = await verifyPaymentWithProvider(candidateGatewayRefs[i], "kora");
    if (alt.success || alt.status !== "pending") {
      verified = alt;
      break;
    }
  }
  if (!verified.success || verified.status !== "success") {
    if (verified.status === "pending") {
      return jsonResponse({
        success: false,
        status: "pending",
        reference: canonicalRef,
        message: verified.error || "Payment is still confirming on gateway.",
      });
    }
    return errorResponse(verified.error || "Gateway payment verification failed.", 400);
  }

  const expectedAmount = Number(existingPayment.amount || 0);
  if (verified.currency !== "NGN" || !Number.isFinite(verified.amountPaid) || verified.amountPaid < expectedAmount - 0.5) {
    await supabase
      .from("payments")
      .update({
        status: "amount_mismatch",
        metadata: {
          ...(existingPayment.metadata || {}),
          gateway_paid: verified.amountPaid,
          gateway_currency: verified.currency,
        },
      })
      .eq("reference", canonicalRef)
      .eq("status", "pending");

    return errorResponse(
      `Paid amount (₦${verified.amountPaid}) does not match expected amount (₦${expectedAmount}).`,
      400,
    );
  }

  const { data: claimed, error: claimErr } = await supabase
    .from("payments")
    .update({
      status: "activating",
      verified_at: new Date().toISOString(),
    })
    .eq("reference", canonicalRef)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (claimErr || !claimed) {
    return jsonResponse(
      {
        success: false,
        status: "activating",
        alreadyProcessed: true,
        reference: canonicalRef,
        message: "Payment verification is already in progress.",
      },
      202,
    );
  }

  const payType = String(claimed.type || claimed.metadata?.type || "").toLowerCase().trim();
  if (!payType || payType === "wallet_fund") {
    await supabase
      .from("payments")
      .update({ status: "activation_failed" })
      .eq("reference", canonicalRef)
      .eq("status", "activating");
    return errorResponse("Unsupported payment type for activation.", 400);
  }

  const activation = await activatePaidResource(
    supabase,
    payType,
    recordOwner,
    expectedAmount,
    { ...(claimed.metadata || {}), reference: canonicalRef },
  );

  if (!activation.success) {
    // Closed-loop non-refundable policy: NEVER convert a failed inbound gateway charge into
    // withdrawable wallet cash (blocks draft-boost -> wallet-withdrawal laundering).
    await supabase
      .from("payments")
      .update({
        status: "activation_failed",
        metadata: {
          ...(claimed.metadata || {}),
          needs_manual_review: true,
          activation_error: activation.error || "Activation failed after gateway settlement",
          activation_failed_at: new Date().toISOString(),
        },
      })
      .eq("reference", canonicalRef);

    return errorResponse(
      `Payment was received, but campaign activation could not complete (${activation.error || "invalid target"}). Your payment reference (${canonicalRef}) has been flagged for support review.`,
      409,
      {
        reference: canonicalRef,
        needsManualReview: true,
      },
    );
  }

  const { error: settleErr } = await supabase
    .from("payments")
    .update({
      status: "success",
      metadata: {
        ...(claimed.metadata || {}),
        activated_id: activation.activatedId || null,
        activated_at: new Date().toISOString(),
      },
    })
    .eq("reference", canonicalRef)
    .eq("status", "activating");
  if (settleErr) {
    console.error("handleVerify failed to mark activating payment as success:", settleErr.message || settleErr, {
      canonicalRef,
    });
  }

  return jsonResponse({
    success: true,
    status: "success",
    provider: verified.provider,
    reference: canonicalRef,
    amount: expectedAmount,
    activatedId: activation.activatedId,
    ...(settleErr ? { ledgerSyncPending: true } : {}),
    message: activation.message || "Payment verified and applied successfully.",
  });
}
