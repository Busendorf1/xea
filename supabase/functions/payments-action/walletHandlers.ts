import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import {
  activatePaidResource,
  deductWalletAtomic,
  refundWalletAtomic,
  validatePayableResource,
} from "../_shared/paymentActivation.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  checkEdgeFinancialSecurityGuards,
  checkEdgeTransferVelocityAndRecipients,
  recordEdgeTransferRecipient,
} from "../_shared/securityControls.ts";

const EDGE_WALLET_UNLOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function acquireEdgeWalletMutex(
  cleanEmail: string,
  ttlSec = 60,
): Promise<
  | { acquired: true; lockKey: string; token: string; lockedInRedis: boolean }
  | { acquired: false; unavailable?: boolean }
> {
  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const lockKey = `lock:wallet:${cleanEmail}`;
  const token = crypto.randomUUID();
  const res = await upstashPipeline([["SET", lockKey, token, "NX", "EX", ttlSec]]).catch(() => null);
  if (!res || res[0]?.error) {
    if (hasRedisConfig) {
      return { acquired: false, unavailable: true };
    }
    return { acquired: true, lockKey, token, lockedInRedis: false };
  }
  if (res[0]?.result !== "OK") {
    return { acquired: false };
  }
  return { acquired: true, lockKey, token, lockedInRedis: true };
}

async function releaseEdgeWalletMutex(lock: {
  lockKey: string;
  token: string;
  lockedInRedis: boolean;
}): Promise<void> {
  if (!lock.lockedInRedis) return;
  await upstashPipeline([["EVAL", EDGE_WALLET_UNLOCK_LUA, 1, lock.lockKey, lock.token]]).catch(
    () => null,
  );
}

async function deriveDeterministicEdgeIdempotencyKey(prefix: string, seed: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
  return `${prefix}_${hex}`;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{2,30}$/;

function isEmailLikeEdge(val: unknown): boolean {
  if (typeof val !== "string") return false;
  const clean = val.trim().replace(/^@+/, "");
  return Boolean(clean && (clean.includes("@") || EMAIL_PATTERN.test(clean)));
}

function buildRecipientNotFoundMessageEdge(isEmailInput: boolean): string {
  if (isEmailInput) {
    return "User with this email does not exist. Please check the email address and try again.";
  }
  return "Username not found. Try their email instead.";
}

async function resolveTransferRecipientEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  recipientInputRaw: string,
  includeName = false,
): Promise<
  | {
      ok: true;
      email: string;
      username: string | null;
      firstName: string | null;
      isEmailInput: boolean;
    }
  | {
      ok: false;
      status: number;
      code: string;
      isEmailInput: boolean;
      suggestEmail: boolean;
      error: string;
    }
> {
  const trimmed = String(recipientInputRaw || "").trim();
  if (!trimmed) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_RECIPIENT",
      isEmailInput: false,
      suggestEmail: true,
      error: "Recipient email or username is required.",
    };
  }

  const isEmailInput =
    trimmed.includes("@") && trimmed.includes(".") && !trimmed.startsWith("@");
  const selectCols = includeName ? 'email, username, "firstName"' : "email, username";

  if (isEmailInput) {
    const cleanEmailTarget = trimmed.toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmailTarget)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_RECIPIENT",
        isEmailInput: true,
        suggestEmail: false,
        error: "Please enter a valid recipient email address.",
      };
    }

    let { data: recByEmail } = await supabase
      .from("users")
      .select(selectCols)
      .eq("email", cleanEmailTarget)
      .limit(1)
      .maybeSingle();

    if (!recByEmail?.email && typeof supabase.rpc === "function") {
      const rpcLookup = await supabase.rpc("resolve_transfer_recipient", {
        p_identifier: cleanEmailTarget,
      });
      if (!rpcLookup.error) {
        const row = Array.isArray(rpcLookup.data) ? rpcLookup.data[0] : rpcLookup.data;
        if (row?.email) {
          recByEmail = row;
        }
      }
    }

    if (!recByEmail?.email) {
      return {
        ok: false,
        status: 404,
        code: "RECIPIENT_NOT_FOUND",
        isEmailInput: true,
        suggestEmail: false,
        error: buildRecipientNotFoundMessageEdge(true),
      };
    }

    return {
      ok: true,
      email: String(recByEmail.email).toLowerCase().trim(),
      username: recByEmail.username ? String(recByEmail.username) : null,
      firstName: recByEmail.firstName ? String(recByEmail.firstName) : null,
      isEmailInput: true,
    };
  }

  const rawUname = trimmed.replace(/^@+/, "").trim();
  const lowerUname = rawUname.toLowerCase();
  if (!USERNAME_PATTERN.test(lowerUname)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_RECIPIENT",
      isEmailInput: false,
      suggestEmail: true,
      error: "Invalid username format. Usernames must be 2-30 alphanumeric characters.",
    };
  }

  let { data: recByUname } = await supabase
    .from("users")
    .select(selectCols)
    .eq("username", lowerUname)
    .limit(1)
    .maybeSingle();

  if (!recByUname?.email && typeof supabase.rpc === "function") {
    const rpcLookup = await supabase.rpc("resolve_transfer_recipient", {
      p_identifier: lowerUname,
    });
    if (!rpcLookup.error) {
      const row = Array.isArray(rpcLookup.data) ? rpcLookup.data[0] : rpcLookup.data;
      if (row?.email) {
        recByUname = row;
      }
    } else {
      const variants = Array.from(
        new Set(
          [
            lowerUname,
            `@${lowerUname}`,
            rawUname,
            `@${rawUname}`,
            rawUname.toUpperCase(),
            `@${rawUname.toUpperCase()}`,
          ].filter(Boolean),
        ),
      );
      if (variants.length > 0) {
        const baseQ = supabase.from("users").select(selectCols);
        const fallback = await (
          variants.length === 1 ? baseQ.eq("username", variants[0]) : baseQ.in("username", variants)
        )
          .limit(1)
          .maybeSingle();
        recByUname = fallback.data;
      }
    }
  }

  if (!recByUname?.email) {
    return {
      ok: false,
      status: 404,
      code: "RECIPIENT_NOT_FOUND",
      isEmailInput: false,
      suggestEmail: true,
      error: buildRecipientNotFoundMessageEdge(false),
    };
  }

  return {
    ok: true,
    email: String(recByUname.email).toLowerCase().trim(),
    username: recByUname.username ? String(recByUname.username) : lowerUname,
    firstName: recByUname.firstName ? String(recByUname.firstName) : null,
    isEmailInput: false,
  };
}

export async function handleResolveRecipient(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const recipientInputRaw = String(
    body?.recipient ??
      body?.recipientEmail ??
      body?.recipient_username ??
      body?.recipient_email ??
      body?.q ??
      "",
  ).trim();

  const res = await resolveTransferRecipientEdge(supabase, recipientInputRaw, true);
  if (!res.ok) {
    return errorResponse(res.error, res.status, {
      found: false,
      code: res.code,
      inputType: res.isEmailInput ? "email" : "username",
      suggestEmail: res.suggestEmail,
    });
  }

  if (res.email === cleanEmail) {
    return errorResponse("You cannot send money to your own account.", 400, {
      found: false,
      code: "SELF_TRANSFER",
      inputType: res.isEmailInput ? "email" : "username",
      suggestEmail: false,
    });
  }

  const rawUname = res.username ? res.username.trim().replace(/^@+/, "") : "";
  const hasUsername = Boolean(rawUname && !isEmailLikeEdge(rawUname));
  const handle = hasUsername ? `@${rawUname}` : null;

  let first = "";
  if (res.firstName) {
    try {
      const dec = /^enc:v[12]:/i.test(res.firstName)
        ? await decryptSensitiveFieldEdge(res.firstName)
        : res.firstName;
      const cleanFirst = String(dec || "").trim();
      if (
        cleanFirst &&
        !/^enc:v[12]:/i.test(cleanFirst) &&
        !isEmailLikeEdge(cleanFirst) &&
        cleanFirst.toLowerCase() !== "user"
      ) {
        first = cleanFirst;
      }
    } catch {
      first = "";
    }
  }

  const displayName =
    first || handle || (res.isEmailInput ? "Verified Paayh User" : "Paayh User");

  return jsonResponse({
    found: true,
    inputType: res.isEmailInput ? "email" : "username",
    displayName,
    handle,
    hasUsername,
  });
}

export async function handleTransfer(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const recipientInputRaw = String(
    body?.recipientEmail ||
      body?.recipient_username ||
      body?.recipient_email ||
      body?.recipient ||
      body?.to ||
      "",
  ).trim();
  const recipientRaw = recipientInputRaw.toLowerCase();
  const amount = Math.round(Number(body?.amount || 0) * 100) / 100;
  const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;
  const walletUnlockToken = body?.walletUnlockToken;

  if (!recipientRaw) {
    return errorResponse("Recipient email or username is required.", 400);
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return errorResponse("Transfer amount must be greater than zero.", 400);
  }
  if (recipientRaw === cleanEmail) {
    return errorResponse("You cannot transfer funds to yourself.", 400);
  }

  const securityGuard = await checkEdgeFinancialSecurityGuards(supabase, cleanEmail, "transfer");
  if (!securityGuard.allowed) {
    return errorResponse(securityGuard.error || "Transfers are temporarily restricted.", securityGuard.statusCode);
  }

  const [{ data: tombstone }, { data: sender }, recipientRes] = await Promise.all([
    supabase
      .from("deactivated_users")
      .select("email")
      .eq("email", cleanEmail)
      .maybeSingle(),
    supabase
      .from("users")
      .select("email, username, balance, ad_account_status, suspended_until, security_hold_until")
      .eq("email", cleanEmail)
      .maybeSingle(),
    resolveTransferRecipientEdge(supabase, recipientInputRaw, false),
  ]);
  if (tombstone) {
    return errorResponse("This account has been deactivated.", 403);
  }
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
      `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires${remLabel}.`,
      403,
      { securityHoldUntil: sender.security_hold_until },
    );
  }

  if (!recipientRes.ok) {
    return errorResponse(recipientRes.error, recipientRes.status, {
      code: recipientRes.code,
      suggestEmail: recipientRes.suggestEmail,
    });
  }
  const recipientEmail = recipientRes.email;
  const recipientUsername = recipientRes.username;

  if (recipientEmail === cleanEmail) {
    return errorResponse("You cannot transfer funds to yourself.", 400);
  }

  const [{ data: recTomb }, { data: recSecurityRow }] = await Promise.all([
    supabase
      .from("deactivated_users")
      .select("email")
      .eq("email", recipientEmail)
      .maybeSingle(),
    supabase
      .from("users")
      .select("security_hold_until, ad_account_status, suspended_until")
      .eq("email", recipientEmail)
      .maybeSingle(),
  ]);
  if (recTomb) {
    return errorResponse("This account is temporarily unavailable. Please try again later.", 403);
  }
  const recHoldMs = recSecurityRow?.security_hold_until
    ? new Date(recSecurityRow.security_hold_until).getTime()
    : 0;
  const recSuspMs = recSecurityRow?.suspended_until
    ? new Date(recSecurityRow.suspended_until).getTime()
    : 0;
  const recStatus = String(recSecurityRow?.ad_account_status || "").toLowerCase().trim();
  if (
    (Number.isFinite(recHoldMs) && recHoldMs > Date.now()) ||
    (Number.isFinite(recSuspMs) && recSuspMs > Date.now()) ||
    recStatus === "banned" ||
    recStatus === "perm_banned" ||
    recStatus === "temp_blocked" ||
    recStatus === "deactivated"
  ) {
    return errorResponse("This account is temporarily unavailable. Please try again later.", 403);
  }

  // Verify Wallet PIN only AFTER recipient existence & availability checks pass
  const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin, walletUnlockToken);
  if (!pinCheck.valid) {
    return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
      attemptsLeft: pinCheck.attemptsLeft,
      retryAfter: pinCheck.retryAfter,
    });
  }

  // Enforce per-minute velocity & 6-unique-recipient/24h cap (parity with web /api/payments/transfer)
  const velCheck = await checkEdgeTransferVelocityAndRecipients(cleanEmail, recipientEmail);
  if (!velCheck.allowed) {
    return errorResponse(velCheck.error || "Transfer limit exceeded.", velCheck.statusCode);
  }

  const amountKobo = Math.round(amount * 100);
  const providedIdemKey = String(
    body?.idempotencyKey || body?.idempotency_key || body?.reference || "",
  ).trim();
  const idempotencyKey =
    providedIdemKey.length >= 8
      ? await deriveDeterministicEdgeIdempotencyKey("tr", `${cleanEmail}:${providedIdemKey}`)
      : await deriveDeterministicEdgeIdempotencyKey(
          "tr_auto",
          `${cleanEmail}|${recipientEmail}|${amountKobo}|${Math.floor(Date.now() / 15_000)}`,
        );

  const walletMutex = await acquireEdgeWalletMutex(cleanEmail, 60);
  if (!walletMutex.acquired) {
    if (walletMutex.unavailable) {
      return errorResponse(
        "Transfer service is temporarily unavailable. Please try again in a moment.",
        503,
      );
    }
    return errorResponse(
      "Another wallet transaction is currently in progress. Please wait a few seconds and retry.",
      409,
    );
  }

  try {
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
      const rawErr = String(rpcRes?.error || rpcErr?.message || "Transfer failed. Please check balance.");
      const safeErr = /security\s*hold|temporary\s*hold|recipient.*(?:hold|frozen|blocked|suspended|deactivat)/i.test(rawErr)
        ? "This account is temporarily unavailable. Please try again later."
        : rawErr;
      return errorResponse(safeErr, 400);
    }

    if (!rpcRes.already_processed) {
      await recordEdgeTransferRecipient(cleanEmail, recipientEmail);
    }

    const recipientDisplayHandle = String(
      rpcRes.recipient_handle ||
        (recipientUsername ? `@${recipientUsername.replace(/^@+/, "")}` : "Paayh Member"),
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
  } finally {
    await releaseEdgeWalletMutex(walletMutex);
  }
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
  const walletUnlockToken = body?.walletUnlockToken;

  if (!payType || payType === "wallet_fund") {
    return errorResponse("Direct wallet funding is disabled.", 400);
  }

  const isAdmin = isAdminEmail(cleanEmail);
  const securityGuard = await checkEdgeFinancialSecurityGuards(supabase, cleanEmail, "wallet_pay");
  if (!securityGuard.allowed) {
    return errorResponse(securityGuard.error || "Wallet payments are temporarily restricted.", securityGuard.statusCode);
  }
  const { data: tomb } = await supabase
    .from("deactivated_users")
    .select("email")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (tomb) {
    return errorResponse("Account is deactivated.", 403);
  }

  const walletMutex = await acquireEdgeWalletMutex(cleanEmail, 60);
  if (!walletMutex.acquired) {
    if (walletMutex.unavailable) {
      return errorResponse(
        "Wallet payment service is temporarily unavailable. Please try again in a moment.",
        503,
      );
    }
    return errorResponse(
      "Another wallet payment is currently in progress. Please wait a few seconds and retry.",
      409,
    );
  }

  try {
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

    const effectiveCost = isAdmin && serverCost === 0 ? 0 : serverCost;
    const skipPinForFreeAdmin = isAdmin && effectiveCost <= 0;

    if (!skipPinForFreeAdmin) {
      const { data: holdRow } = await supabase
        .from("users")
        .select("security_hold_until")
        .eq("email", cleanEmail)
        .maybeSingle();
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

      const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin, walletUnlockToken);
      if (!pinCheck.valid) {
        return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
          attemptsLeft: pinCheck.attemptsLeft,
          retryAfter: pinCheck.retryAfter,
        });
      }
    }

    const providedIdemKey = String(body?.idempotencyKey || body?.idempotency_key || "").trim();
    const payRef =
      providedIdemKey.length >= 8
        ? await deriveDeterministicEdgeIdempotencyKey("wpay", `${cleanEmail}:${providedIdemKey}`)
        : `wpay_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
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
      if (deduction.alreadyProcessed) {
        return errorResponse("Duplicate wallet payment detected. This payment was already processed.", 409, {
          already_processed: true,
          reference: payRef,
        });
      }
      newBalance = deduction.newBalance;
    }

    const activationMeta = validation.validatedMeta
      ? { ...validation.validatedMeta, is_admin_post: isAdmin, reference: payRef }
      : { ...metadata, is_admin_post: isAdmin, reference: payRef };
    const activation = await activatePaidResource(
      supabase,
      payType,
      cleanEmail,
      effectiveCost,
      activationMeta,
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

    const { error: payInsErr } = await supabase.from("payments").insert([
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
          ...activationMeta,
          type: payType,
          user_email: cleanEmail,
          activated_id: activation.activatedId || null,
          is_admin_post: isAdmin || undefined,
          via: effectiveCost === 0 && isAdmin ? "admin_free" : "wallet",
        },
      },
    ]);
    if (payInsErr) {
      console.error("wallet_pay payments.insert failed:", payInsErr.message || payInsErr, {
        payRef,
        payType,
      });
    }

    return jsonResponse({
      success: true,
      reference: payRef,
      amount: effectiveCost,
      newBalance,
      activatedId: activation.activatedId,
      ...(payInsErr ? { ledgerSyncPending: true } : {}),
      message: activation.message || "Payment successful.",
    });
  } finally {
    await releaseEdgeWalletMutex(walletMutex);
  }
}

export async function handleGetBeneficiaries(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const { data: rows, error } = await supabase
    .from("payments")
    .select("id, reference, amount, status, type, description, metadata, created_at")
    .eq("user_email", cleanEmail)
    .eq("type", "transfer_sent")
    .order("created_at", { ascending: false })
    .limit(200);

  if (error) {
    return errorResponse("Could not load beneficiaries.", 500);
  }

  const transferRows = Array.isArray(rows) ? rows : [];
  const recipientEmails = new Set<string>();
  const descRe = /sent\s+(?:money|funds|reward)\s+to\s+([^\s,()]+)/i;

  const extractHints = (row: Record<string, unknown>) => {
    const meta = (row.metadata && typeof row.metadata === "object"
      ? row.metadata
      : {}) as Record<string, unknown>;
    const rawEmailCandidates = [
      meta.recipient_email,
      meta.recipientEmail,
      meta.counterparty_email,
    ];
    let email: string | null = null;
    for (const c of rawEmailCandidates) {
      if (typeof c === "string" && EMAIL_PATTERN.test(c.trim().toLowerCase())) {
        email = c.trim().toLowerCase();
        break;
      }
    }
    const rawHandleCandidates = [
      meta.recipient_username,
      meta.recipientUsername,
      meta.counterparty_username,
    ];
    let handle: string | null = null;
    for (const c of rawHandleCandidates) {
      if (typeof c === "string") {
        const clean = c.trim().replace(/^@+/, "");
        if (clean && !clean.includes("@") && USERNAME_PATTERN.test(clean)) {
          handle = `@${clean}`;
          break;
        }
      }
    }
    const desc = typeof row.description === "string" ? row.description.trim() : "";
    const match = desc.match(descRe);
    if (match && match[1]) {
      const tok = match[1].replace(/[.!?]+$/, "").trim();
      if (!email && EMAIL_PATTERN.test(tok.toLowerCase())) {
        email = tok.toLowerCase();
      }
      if (!handle) {
        const clean = tok.replace(/^@+/, "");
        if (clean && !clean.includes("@") && USERNAME_PATTERN.test(clean)) {
          handle = `@${clean}`;
        }
      }
    }
    return { email, handle };
  };

  const historicalHandleToEmail = new Map<string, string>();
  const unresolvedHandles = new Set<string>();
  const isSyntheticEmailHandle = (handleVal: string | null, emailVal: string | null): boolean => {
    if (!handleVal || !emailVal) return false;
    const localPart = emailVal.split("@")[0]?.toLowerCase().trim() || "";
    const strippedHandle = handleVal.replace(/^@+/, "").toLowerCase().trim();
    return Boolean(localPart && strippedHandle === localPart);
  };
  const normalizeAvatarUrlEdge = (raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    let trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    const lower = trimmed.toLowerCase();
    if (
      lower === "null" ||
      lower === "undefined" ||
      lower === "none" ||
      lower === "false" ||
      lower === "placeholder" ||
      lower.includes("cdn.auth0.com/avatars") ||
      lower.includes("auth0.com/avatars") ||
      (lower.includes("auth0.com") && lower.includes("avatar")) ||
      lower.includes("gravatar.com/avatar") ||
      lower.includes("ui-avatars.com") ||
      lower.includes("dicebear.com") ||
      lower.includes("avatar.vercel.sh") ||
      lower.includes("default-user") ||
      lower.includes("default_avatar") ||
      lower.includes("default-avatar")
    ) {
      return null;
    }
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      return /^\/(cdn\/storage|api\/media)\/[a-zA-Z0-9._/%-]+$/.test(trimmed) ? trimmed : null;
    }
    if (trimmed.startsWith("//")) {
      trimmed = `https:${trimmed}`;
    } else if (
      /^http:\/\//i.test(trimmed) &&
      !trimmed.includes("localhost") &&
      !trimmed.includes("127.0.0.1")
    ) {
      trimmed = trimmed.replace(/^http:\/\//i, "https://");
    }
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
  };

  for (const row of transferRows) {
    const statusNorm = String(row?.status || "success").toLowerCase().trim();
    if (statusNorm === "failed" || statusNorm === "cancelled" || statusNorm === "reversed") {
      continue;
    }
    const { email, handle } = extractHints(row);
    if (email && email !== cleanEmail) {
      recipientEmails.add(email);
      if (handle) {
        const hKey = handle.toLowerCase();
        if (!historicalHandleToEmail.has(hKey)) {
          historicalHandleToEmail.set(hKey, email);
        }
      }
    } else if (!email && handle) {
      unresolvedHandles.add(handle.replace(/^@+/, "").toLowerCase());
    }
  }

  const profilesByEmail = new Map<
    string,
    { username: string | null; firstName: string | null; profileImage: string | null; gender: string | null }
  >();
  const ingestEdgeUsers = async (rowsData: unknown) => {
    if (!Array.isArray(rowsData)) return;
    for (const u of rowsData) {
      if (u?.email) {
        const norm = String(u.email).toLowerCase().trim();
        let firstName: string | null = null;
        if (typeof u.firstName === "string" && u.firstName.trim()) {
          let dec = u.firstName.trim();
          if (/^enc:v[12]:/i.test(dec)) {
            try {
              dec = (await decryptSensitiveFieldEdge(dec)) || "";
            } catch {
              dec = "";
            }
          }
          if (dec && !/^enc:v[12]:/i.test(dec) && !isEmailLikeEdge(dec) && dec.toLowerCase() !== "user") {
            firstName = dec;
          }
        }
        profilesByEmail.set(norm, {
          username: typeof u.username === "string" ? u.username.trim().replace(/^@+/, "") : null,
          firstName,
          profileImage: normalizeAvatarUrlEdge(u.profileImage),
          gender: typeof u.gender === "string" && u.gender.trim() ? u.gender.trim() : null,
        });
      }
    }
  };
  const queryEdgeUsers = async (column: "email" | "username", values: string[]) => {
    if (values.length === 0) return;
    let userRes = await supabase
      .from("users")
      .select('email, username, "firstName", "profileImage", gender')
      .in(column, values);
    if (userRes.error) {
      userRes = await supabase
        .from("users")
        .select('email, username, "firstName", "profileImage"')
        .in(column, values);
      if (userRes.error) {
        userRes = await supabase
          .from("users")
          .select('email, username, "firstName"')
          .in(column, values);
      }
    }
    if (!userRes.error) {
      await ingestEdgeUsers(userRes.data);
    }
  };

  if (recipientEmails.size > 0) {
    await queryEdgeUsers("email", Array.from(recipientEmails).slice(0, 100));
  }
  const missingHandleList = Array.from(unresolvedHandles).filter(
    (h) => !historicalHandleToEmail.has(`@${h}`),
  );
  if (missingHandleList.length > 0) {
    const handleVariants = Array.from(
      new Set(missingHandleList.flatMap((h) => [h, `@${h}`])),
    ).slice(0, 100);
    await queryEdgeUsers("username", handleVariants);
  }

  type GroupAcc = {
    key: string;
    email: string | null;
    recordedHandle: string | null;
    transferCount: number;
    totalAmountSent: number;
    lastAmountSent: number;
    lastSentAt: string;
    lastSentMs: number;
    history: Array<{
      id: string;
      reference: string;
      amount: number;
      status: string;
      createdAt: string;
      description: string;
    }>;
  };

  const handleToEmail = new Map<string, string>();
  profilesByEmail.forEach((prof, normEmail) => {
    if (prof.username && !isEmailLikeEdge(prof.username)) {
      handleToEmail.set(`@${prof.username.toLowerCase()}`, normEmail);
    }
  });

  const groups = new Map<string, GroupAcc>();
  const seenRefs = new Set<string>();

  for (const row of transferRows) {
    const statusNorm = String(row?.status || "success").toLowerCase().trim();
    if (statusNorm === "failed" || statusNorm === "cancelled" || statusNorm === "reversed") {
      continue;
    }
    const amt = Number(row?.amount || 0);
    if (!Number.isFinite(amt) || amt <= 0) continue;

    const ref = String(row?.reference || row?.id || "").trim();
    if (ref) {
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
    }

    const hints = extractHints(row);
    let email = hints.email;
    const handle = hints.handle;
    if (!email && handle) {
      const hKey = handle.toLowerCase();
      email = handleToEmail.get(hKey) || historicalHandleToEmail.get(hKey) || null;
    }
    if (email && email === cleanEmail) continue;

    const key = email ? `email:${email}` : handle ? `handle:${handle.toLowerCase()}` : null;
    if (!key) continue;

    const createdAt = typeof row?.created_at === "string" ? row.created_at : new Date(0).toISOString();
    const ms = Date.parse(createdAt) || 0;
    const item = {
      id: String(row?.id ?? ref ?? `${key}_${ms}`),
      reference: ref || `trf_${ms}`,
      amount: Math.round(amt * 100) / 100,
      status: statusNorm || "success",
      createdAt,
      description: typeof row?.description === "string" && row.description.trim()
        ? row.description.trim()
        : `Sent money to ${handle || "Paayh User"}`,
    };

    let acc = groups.get(key);
    if (!acc) {
      acc = {
        key,
        email,
        recordedHandle: handle,
        transferCount: 0,
        totalAmountSent: 0,
        lastAmountSent: item.amount,
        lastSentAt: createdAt,
        lastSentMs: ms,
        history: [],
      };
      groups.set(key, acc);
    }
    if (!acc.email && email) acc.email = email;
    if (!acc.recordedHandle && handle) acc.recordedHandle = handle;
    acc.transferCount += 1;
    acc.totalAmountSent = Math.round((acc.totalAmountSent + item.amount) * 100) / 100;
    if (ms > acc.lastSentMs) {
      acc.lastSentMs = ms;
      acc.lastSentAt = createdAt;
      acc.lastAmountSent = item.amount;
    }
    acc.history.push(item);
  }

  const beneficiaries = Array.from(groups.values())
    .map((acc) => {
      acc.history.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
      const prof = acc.email ? profilesByEmail.get(acc.email) : undefined;
      let handle: string | null = null;
      let displayName = "Verified Paayh User";
      let recipientInput = "";

      if (prof) {
        const liveHandle = prof.username && !isEmailLikeEdge(prof.username) ? `@${prof.username}` : null;
        handle = liveHandle;
        displayName = prof.firstName || liveHandle || "Verified Paayh User";
        recipientInput = liveHandle || acc.email || "";
      } else if (acc.email) {
        const safeRecorded = isSyntheticEmailHandle(acc.recordedHandle, acc.email)
          ? null
          : acc.recordedHandle;
        handle = safeRecorded;
        displayName = safeRecorded || "Verified Paayh User";
        recipientInput = safeRecorded || acc.email;
      } else if (acc.recordedHandle) {
        handle = acc.recordedHandle;
        displayName = acc.recordedHandle;
        recipientInput = acc.recordedHandle;
      }

      return {
        id: acc.key,
        displayName,
        handle,
        recipientInput,
        avatarUrl: prof?.profileImage ?? null,
        gender: prof?.gender ?? null,
        transferCount: acc.transferCount,
        totalAmountSent: acc.totalAmountSent,
        lastAmountSent: acc.history[0]?.amount ?? acc.lastAmountSent,
        lastSentAt: acc.history[0]?.createdAt ?? acc.lastSentAt,
        history: acc.history.slice(0, 30),
      };
    })
    .filter((b) => Boolean(b.recipientInput))
    .sort((a, b) => (Date.parse(b.lastSentAt) || 0) - (Date.parse(a.lastSentAt) || 0))
    .slice(0, 50);

  const totalTransfers = beneficiaries.reduce((sum, b) => sum + b.transferCount, 0);

  return jsonResponse({
    beneficiaries,
    totalBeneficiaries: beneficiaries.length,
    totalTransfers,
  });
}
