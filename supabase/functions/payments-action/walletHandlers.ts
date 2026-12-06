import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import {
  activatePaidResource,
  deductWalletAtomic,
  refundWalletAtomic,
  validatePayableResource,
} from "../_shared/paymentActivation.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";

export async function handleTransfer(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const recipientRaw = String(
    body?.recipientEmail || body?.recipient || body?.to || "",
  )
    .toLowerCase()
    .trim();
  const amount = Math.round(Number(body?.amount || 0) * 100) / 100;
  const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;

  if (!recipientRaw) {
    return errorResponse("Recipient email or username is required.", 400);
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return errorResponse("Transfer amount must be greater than zero.", 400);
  }
  if (recipientRaw === cleanEmail) {
    return errorResponse("You cannot transfer funds to yourself.", 400);
  }

  const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin);
  if (!pinCheck.valid) {
    return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
      attemptsLeft: pinCheck.attemptsLeft,
      retryAfter: pinCheck.retryAfter,
    });
  }

  const { data: tombstone } = await supabase
    .from("deactivated_users")
    .select("email")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (tombstone) {
    return errorResponse("This account has been deactivated.", 403);
  }

  const { data: sender } = await supabase
    .from("users")
    .select("email, username, balance, ad_account_status, suspended_until, security_hold_until")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (!sender) {
    return errorResponse("Sender account not found.", 404);
  }
  if (
    sender.ad_account_status === "banned" ||
    sender.ad_account_status === "perm_banned" ||
    sender.ad_account_status === "temp_blocked" ||
    sender.ad_account_status === "deactivated" ||
    (sender.suspended_until && new Date(sender.suspended_until).getTime() > Date.now())
  ) {
    return errorResponse("Your account is currently restricted from transfers.", 403);
  }
  if (
    sender.security_hold_until &&
    new Date(sender.security_hold_until).getTime() > Date.now()
  ) {
    const diffMs = Math.max(60_000, new Date(sender.security_hold_until).getTime() - Date.now());
    const mins = Math.ceil(diffMs / 60_000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const remLabel = h > 0 && m > 0 ? ` (about ${h}h ${m}m remaining)` : h > 0 ? ` (about ${h}h remaining)` : ` (about ${m}m remaining)`;
    return errorResponse(
      `Your account is on a temporary 24-hour security hold following a Wallet PIN reset or phone number change. Transfers are restricted until the hold expires${remLabel}.`,
      403,
      { securityHoldUntil: sender.security_hold_until },
    );
  }

  let recipientEmail = recipientRaw;
  let recipientUsername: string | null = null;
  if (!recipientRaw.includes("@") || recipientRaw.startsWith("@")) {
    const uname = recipientRaw.replace(/^@/, "").trim();
    const lowerUname = uname.toLowerCase();
    let { data: recByUname } = await supabase
      .from("users")
      .select("email, username")
      .eq("username", lowerUname)
      .maybeSingle();
    if (!recByUname?.email) {
      const variants = Array.from(
        new Set([uname, `@${lowerUname}`, `@${uname}`].filter((v) => v && v !== lowerUname)),
      );
      if (variants.length > 0) {
        const baseQ = supabase.from("users").select("email, username");
        const fallback = await (
          variants.length === 1 ? baseQ.eq("username", variants[0]) : baseQ.in("username", variants)
        ).maybeSingle();
        recByUname = fallback.data;
      }
    }
    if (!recByUname?.email) {
      return errorResponse("Recipient user not found.", 404);
    }
    recipientEmail = String(recByUname.email).toLowerCase().trim();
    recipientUsername = recByUname.username ? String(recByUname.username) : uname;
  } else {
    const { data: recByEmail } = await supabase
      .from("users")
      .select("username")
      .eq("email", recipientEmail)
      .maybeSingle();
    if (recByEmail?.username) {
      recipientUsername = String(recByEmail.username);
    }
  }

  if (recipientEmail === cleanEmail) {
    return errorResponse("You cannot transfer funds to yourself.", 400);
  }

  const { data: recTomb } = await supabase
    .from("deactivated_users")
    .select("email")
    .eq("email", recipientEmail)
    .maybeSingle();
  if (recTomb) {
    return errorResponse("Recipient account is deactivated and cannot receive funds.", 400);
  }

  const idempotencyKey =
    String(body?.idempotencyKey || body?.idempotency_key || body?.reference || "").trim() ||
    `tr_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const amountKobo = Math.round(amount * 100);

  let { data: rpcRes, error: rpcErr } = await supabase.rpc(
    "execute_p2p_transfer_atomic",
    {
      p_sender_email: cleanEmail,
      p_recipient_email: recipientEmail,
      p_amount_kobo: amountKobo,
      p_idempotency_key: idempotencyKey,
      p_sender_username: sender.username || null,
      p_recipient_username: recipientUsername,
    },
  );

  if (rpcErr && String(rpcErr.message || "").includes("execute_p2p_transfer_atomic")) {
    const legacyRes = await supabase.rpc("process_ledger_transfer", {
      p_sender_email: cleanEmail,
      p_recipient_email: recipientEmail,
      p_amount_kobo: amountKobo,
      p_idempotency_key: idempotencyKey,
    });
    rpcRes = legacyRes.data;
    rpcErr = legacyRes.error;
  }

  if (rpcErr || !rpcRes?.success) {
    return errorResponse(
      rpcRes?.error || rpcErr?.message || "Transfer failed. Please check balance.",
      400,
    );
  }

  const recipientDisplayHandle = String(
    rpcRes.recipient_handle ||
      (recipientUsername ? `@${recipientUsername.replace(/^@+/, "")}` : `@${recipientEmail.split("@")[0]}`),
  );

  return jsonResponse({
    success: true,
    alreadyProcessed: Boolean(rpcRes.already_processed),
    reference: rpcRes.reference || idempotencyKey,
    amount,
    recipient: recipientDisplayHandle,
    recipient_username: recipientDisplayHandle,
    newBalance: Number(rpcRes.new_sender_balance ?? rpcRes.sender_new_balance ?? rpcRes.new_balance ?? 0),
    message: `Successfully transferred ₦${amount.toLocaleString()} to ${recipientDisplayHandle}.`,
  });
}

export async function handleWalletPay(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const metadata = (body?.metadata as Record<string, unknown>) || {};
  const payType = String(body?.type || metadata?.type || "publish_ad").toLowerCase().trim();
  const requestedAmount = Number(body?.amount || 0);
  const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;

  if (!payType || payType === "wallet_fund") {
    return errorResponse("Direct wallet funding is disabled.", 400);
  }

  const isAdmin = isAdminEmail(cleanEmail);
  const { data: tomb } = await supabase
    .from("deactivated_users")
    .select("email")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (tomb) {
    return errorResponse("Account is deactivated.", 403);
  }

  const validation = await validatePayableResource(supabase, {
    payType,
    userEmail: cleanEmail,
    metadata,
    requestedAmount,
  });

  if (!validation.valid) {
    return errorResponse(
      validation.error || "Invalid campaign or payment resource.",
      validation.statusCode,
      validation.capacityCapped
        ? {
            capacityCapped: true,
            maxOrderableImpressions: validation.maxOrderableImpressions,
          }
        : {},
    );
  }

  const serverCost = validation.serverCost;
  if (!isAdmin && (!Number.isFinite(serverCost) || serverCost <= 0)) {
    return errorResponse("Calculated payment amount must be greater than zero.", 400);
  }
  if (!Number.isFinite(serverCost) || serverCost < 0) {
    return errorResponse("Calculated payment amount is invalid.", 400);
  }

  const effectiveCost = isAdmin && (serverCost === 0 || requestedAmount <= 0) ? 0 : serverCost;
  const skipPinForFreeAdmin = isAdmin && effectiveCost <= 0;

  if (!skipPinForFreeAdmin) {
    const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin);
    if (!pinCheck.valid) {
      return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
        attemptsLeft: pinCheck.attemptsLeft,
        retryAfter: pinCheck.retryAfter,
      });
    }
  }

  const payRef = `wpay_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  let newBalance: number | undefined = undefined;

  if (effectiveCost > 0) {
    const deduction = await deductWalletAtomic(
      supabase,
      cleanEmail,
      effectiveCost,
      payType,
      payRef,
    );
    if (!deduction.success) {
      return errorResponse(deduction.error || "Insufficient wallet balance.", 400);
    }
    newBalance = deduction.newBalance;
  }

  const activation = await activatePaidResource(
    supabase,
    payType,
    cleanEmail,
    effectiveCost,
    { ...metadata, is_admin_post: isAdmin || Boolean(metadata.is_admin_post), reference: payRef },
  );

  if (!activation.success) {
    if (effectiveCost > 0) {
      await refundWalletAtomic(
        supabase,
        cleanEmail,
        effectiveCost,
        `${payType}_activation_rollback`,
        `refund_${payRef}`,
      );
    }
    return errorResponse(
      activation.error ||
        (effectiveCost > 0
          ? "Activation failed; wallet balance has been refunded."
          : "Activation failed."),
      400,
    );
  }

  await supabase.from("payments").insert([
    {
      user_email: cleanEmail,
      reference: payRef,
      amount: effectiveCost,
      status: "success",
      type: payType,
      description: effectiveCost === 0 && isAdmin
        ? `Admin free publish (${payType})`
        : `Wallet payment (${payType})`,
      metadata: {
        ...metadata,
        type: payType,
        user_email: cleanEmail,
        activated_id: activation.activatedId || null,
        is_admin_post: isAdmin || undefined,
        via: effectiveCost === 0 && isAdmin ? "admin_free" : "wallet",
      },
    },
  ]);

  return jsonResponse({
    success: true,
    reference: payRef,
    amount: effectiveCost,
    newBalance,
    activatedId: activation.activatedId,
    message: activation.message || "Payment successful.",
  });
}
