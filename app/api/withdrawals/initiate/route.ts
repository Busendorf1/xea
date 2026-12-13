import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getMinWithdrawalAmount } from "@/lib/utils/currency";
import { captureApiException } from "@/lib/logger";
import { initiateWithdrawalApiSchema } from "@/lib/validationSchemas";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";
import { verifyTransactionPin, resolveStoredWalletPinHash } from "@/lib/security/walletPinHelper";
import {
  acquireWithdrawalIdempotency,
  acquireWithdrawalMutex,
  checkWithdrawalSecurityGuards,
  fetchAndFlushWithdrawalUser,
  invalidateWithdrawalSyncCaches,
  isTerminalBankAccountError,
  releaseWithdrawalIdempotency,
  releaseWithdrawalMutex,
} from "@/lib/withdrawals/initiateGuards";
import { dispatchImmediateOrQueuedWithdrawal } from "@/lib/withdrawals/initiatePayoutDispatch";

export async function POST(req: NextRequest) {
  let email: string | null = null;
  let emailLower = "";
  let reference = "";
  let withdrawAmount = 0;
  let walletDeducted = false;
  let l1MutexAcquired = false;
  let redisMutexKey = "";
  let redisIdempotencyKey = "";
  let l1IdempotencyKey = "";
  let rollbackAtomicDebit: ((reason: string) => Promise<void>) | null = null;

  try {
    email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // 0. Per-user sliding-window rate limit + emergency circuit breaker check
    const emailClean = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 8,
      windowSeconds: 60,
      identifier: emailClean,
      identifierPrefix: "withdrawals_initiate",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const guardResponse = await checkWithdrawalSecurityGuards(emailClean);
    if (guardResponse) {
      return guardResponse;
    }

    // 0b. Atomic In-Flight Mutex (Fail closed on lock conflict or lock acquisition error in prod)
    const nowMs = Date.now();
    const mutexRes = await acquireWithdrawalMutex(emailClean, nowMs);
    l1MutexAcquired = mutexRes.l1Acquired;
    redisMutexKey = mutexRes.redisMutexKey;
    if (mutexRes.errorResponse) {
      return mutexRes.errorResponse;
    }

    const body = await req.json();
    const parsed = initiateWithdrawalApiSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid withdrawal parameters" },
        { status: 400 }
      );
    }
    const { bankCode, bankName, accountNumber, amount: parsedAmount, phone, pin, walletUnlockToken } = parsed.data;
    withdrawAmount = parsedAmount;

    // 0c. Strict Per-Submission Idempotency Key Enforcement
    const idemRes = await acquireWithdrawalIdempotency({
      emailClean,
      bankCode,
      accountNumber,
      withdrawAmount,
      nowMs,
      rawHeaderKey: req.headers.get("x-idempotency-key"),
      rawBodyKey: typeof body?.idempotencyKey === "string" ? body.idempotencyKey : null,
    });
    l1IdempotencyKey = idemRes.l1IdempotencyKey;
    redisIdempotencyKey = idemRes.redisIdempotencyKey;
    if (idemRes.errorResponse) {
      return idemRes.errorResponse;
    }
    const { suppliedIdempotencyKey, effectiveIdemToken } = idemRes;

    // 1. Flush any buffered/sharded affiliate yield first and fetch user's profile (including country)
    emailLower = email.toLowerCase().trim();
    const userRes = await fetchAndFlushWithdrawalUser(emailLower);
    if (userRes.errorResponse || !userRes.user) {
      return (
        userRes.errorResponse ||
        NextResponse.json({ error: "Failed to verify account balance" }, { status: 500 })
      );
    }
    const { user, flushedAgentCredit, isExemptFromBarriers } = userRes;

    const securityHoldMs = (user as any).security_hold_until
      ? Date.parse(String((user as any).security_hold_until))
      : NaN;
    if (Number.isFinite(securityHoldMs) && securityHoldMs > Date.now()) {
      const { formatSecurityHoldRemaining } = await import("@/lib/security/securityHoldHelper");
      const remaining = formatSecurityHoldRemaining(securityHoldMs);
      return NextResponse.json(
        {
          error: `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. Withdrawals are restricted until the hold expires (${remaining}).`,
          securityHoldUntil: new Date(securityHoldMs).toISOString(),
        },
        { status: 403 }
      );
    }

    const acctStatus = String((user as any).ad_account_status || "").toLowerCase().trim();
    const suspendedMs = (user as any).suspended_until
      ? Date.parse(String((user as any).suspended_until))
      : NaN;
    if (
      acctStatus === "banned" ||
      acctStatus === "perm_banned" ||
      acctStatus === "temp_blocked" ||
      acctStatus === "deactivated" ||
      (Number.isFinite(suspendedMs) && suspendedMs > Date.now())
    ) {
      return NextResponse.json(
        { error: "Your account is currently restricted from initiating withdrawals." },
        { status: 403 }
      );
    }

    // 2. Enforce 4-Digit Wallet PIN (fail closed when unset)
    const pinCheck = await verifyTransactionPin({
      email: emailLower,
      pin,
      walletUnlockToken,
      storedPinHash: resolveStoredWalletPinHash(user),
    });

    if (!pinCheck.valid) {
      // Release idempotency slot on pre-debit auth failure so user can correct PIN
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error: pinCheck.error,
          code: pinCheck.code,
          attemptsRemaining: pinCheck.attemptsRemaining,
          retryAfter: pinCheck.retryAfter,
        },
        { status: pinCheck.statusCode || 401 }
      );
    }

    const currentBalance =
      Math.round((parseFloat(user.balance || 0) + flushedAgentCredit) * 100) / 100;
    const currentWithdrawal = parseFloat(user.withdrawal || 0);
    const minWithdrawal = getMinWithdrawalAmount((user as any).country);
    const minWithdrawalNgn = minWithdrawal.amountNgn;
    const minWithdrawalDisplay =
      minWithdrawal.currency === "USD"
        ? `${minWithdrawal.formatted} (₦${minWithdrawalNgn.toLocaleString("en-NG")})`
        : minWithdrawal.formatted;

    const isAdmin = isAdminEmail(email) || isExemptFromBarriers(emailLower, user as any);

    // Rule 1: Localized minimum balance requirement (₦100 NGN / $1 = ₦1,500 USD; bypassed for Admins)
    if (!isAdmin && currentBalance < minWithdrawalNgn) {
      return NextResponse.json(
        {
          error: `Minimum wallet balance required to initiate a withdrawal is ${minWithdrawalDisplay}. Your current balance is ₦${currentBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
        },
        { status: 400 }
      );
    }

    // Rule 2: Localized minimum withdrawal amount per transaction (Bypassed for Admins)
    if (!isAdmin && (!Number.isFinite(withdrawAmount) || withdrawAmount < minWithdrawalNgn)) {
      return NextResponse.json(
        {
          error: `Minimum withdrawal amount per transaction is ${minWithdrawalDisplay}.`,
        },
        { status: 400 }
      );
    }

    if (!Number.isFinite(withdrawAmount) || withdrawAmount <= 0) {
      return NextResponse.json({ error: "Invalid withdrawal amount." }, { status: 400 });
    }

    // Rule 3: Users can withdraw ANY amount up to their full available balance (can empty account to ₦0)
    if (withdrawAmount > currentBalance) {
      return NextResponse.json(
        {
          error: `Insufficient available balance. Your total available balance is ₦${currentBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
        },
        { status: 400 }
      );
    }

    // Rule C: Registered phone verification (non-placeholder, >= 7 digits, last-10 match)
    const normalizePhone = (num: unknown) => {
      const cleaned = String(num || "").replace(/\D/g, "");
      return cleaned.slice(-10);
    };

    const decryptedProfilePhone = user.phone ? decryptSensitiveField(String(user.phone)) : "";
    const profileDigits = decryptedProfilePhone ? normalizePhone(decryptedProfilePhone) : "";
    const inputDigits = normalizePhone(phone);
    if (
      !decryptedProfilePhone ||
      decryptedProfilePhone.startsWith("PLACEHOLDER") ||
      profileDigits.length < 7 ||
      inputDigits.length < 7 ||
      profileDigits !== inputDigits
    ) {
      console.warn(`❌ Security Block: Registered phone verification failed for ${emailLower}`);
      return NextResponse.json(
        {
          error: "Verification failed. Phone number must match your registered account phone number.",
        },
        { status: 400 }
      );
    }

    // Attempt Bank Resolution with High-Volume Queue Fallback
    let accountName = "Verified Account";
    let shouldQueue = false;
    let queueReason = "";

    try {
      console.log(`🏦 Resolving bank account ${accountNumber} with code ${bankCode}`);
      const resolvedAccount = await PayoutProvider.resolveAccount(accountNumber, bankCode);
      if (resolvedAccount && resolvedAccount.account_name) {
        accountName = resolvedAccount.account_name;
      }
    } catch (netErr: any) {
      const errMsg = netErr?.message || "";
      if (isTerminalBankAccountError(errMsg)) {
        return NextResponse.json(
          {
            error: `Bank account verification failed: ${errMsg}. Your wallet balance was not deducted.`,
          },
          { status: 400 }
        );
      }
      console.warn(
        "⚠️ Gateway busy during bank resolution — queueing withdrawal instead of cancelling:",
        errMsg
      );
      accountName = "Verified Beneficiary";
      shouldQueue = true;
      queueReason = "High-volume payout queue (bank verification deferred to batch dispatch)";
    }

    // Dynamic Gateway Payout Fee Breakdown BEFORE debit so ₦0 net withdrawals are rejected upfront
    const activeGateway = PayoutProvider.getActiveGateway();
    const WITHDRAWAL_TRANSFER_FEE = PayoutProvider.calculateTransferFee(
      withdrawAmount,
      activeGateway
    );
    const netDisbursementAmount = Number(
      Math.max(0, withdrawAmount - WITHDRAWAL_TRANSFER_FEE).toFixed(2)
    );
    if (netDisbursementAmount <= 0) {
      return NextResponse.json(
        {
          error: `Withdrawal amount must exceed the ₦${WITHDRAWAL_TRANSFER_FEE} network transfer fee.`,
        },
        { status: 400 }
      );
    }

    // Deterministic unique transaction reference from per-submission idempotency key
    reference = suppliedIdempotencyKey
      ? `trsf_${crypto.createHash("sha256").update(`${emailLower}:${suppliedIdempotencyKey}`).digest("hex").slice(0, 24)}`
      : `trsf_${Date.now()}_${crypto.randomUUID().replace(/-/g, "").substring(0, 12)}`;

    // Deduct user's balance atomically via PostgreSQL FOR UPDATE row-lock RPC
    let newBalance = Math.max(0, Number((currentBalance - withdrawAmount).toFixed(2)));
    let newWithdrawal = Number((currentWithdrawal + withdrawAmount).toFixed(2));

    const { data: deductRes, error: deductErr } = await supabaseAdmin.rpc("deduct_wallet_atomic", {
      p_user_email: emailLower,
      p_amount: withdrawAmount,
      p_reason: "withdrawal_debit",
      p_reference: reference,
    });

    if (!deductErr && deductRes) {
      if (deductRes.already_processed === true) {
        return NextResponse.json(
          {
            error: "Duplicate withdrawal request detected. This withdrawal has already been processed.",
            already_processed: true,
            reference,
          },
          { status: 409 }
        );
      }
      if (deductRes.success === false) {
        return NextResponse.json(
          { error: deductRes.error || "Insufficient wallet balance for withdrawal." },
          { status: 400 }
        );
      }
      walletDeducted = true;
      newBalance = Number(deductRes.new_balance ?? newBalance);
      if (typeof deductRes.new_withdrawal === "number") {
        newWithdrawal = Number(deductRes.new_withdrawal);
      }
    } else {
      // Compatibility fallback to initiate_atomic_withdrawal if deduct_wallet_atomic is not yet deployed
      const { data: atomicResult, error: atomicErr } = await supabaseAdmin.rpc(
        "initiate_atomic_withdrawal",
        {
          p_email: emailLower,
          p_amount: withdrawAmount,
          p_min_amount: minWithdrawalNgn,
          p_is_admin: isAdmin,
        }
      );

      if (atomicErr || !atomicResult) {
        console.error(
          "❌ Atomic withdrawal RPC unavailable:",
          deductErr?.message || atomicErr?.message
        );
        return NextResponse.json(
          { error: "Unable to process withdrawal safely at this time. Please try again later." },
          { status: 503 }
        );
      }
      if (atomicResult.already_processed === true) {
        return NextResponse.json(
          {
            error: "Duplicate withdrawal request detected. This withdrawal has already been processed.",
            already_processed: true,
            reference,
          },
          { status: 409 }
        );
      }
      if (atomicResult.success === false) {
        return NextResponse.json(
          { error: atomicResult.error || "Withdrawal validation failed." },
          { status: 400 }
        );
      }
      walletDeducted = true;
      newBalance = Number(atomicResult.new_balance ?? newBalance);
      newWithdrawal = Number(atomicResult.new_withdrawal ?? newWithdrawal);
    }

    rollbackAtomicDebit = async (reason: string) => {
      if (!walletDeducted) return;
      walletDeducted = false;
      const refundRes =
        (await supabaseAdmin.rpc("refund_wallet_atomic", {
          p_user_email: emailLower,
          p_amount: withdrawAmount,
          p_reason: reason,
          p_reference: reference,
        })) || {};
      if ((refundRes as any).error) {
        await supabaseAdmin.rpc("refund_wallet_deduction_atomic", {
          p_user_email: emailLower,
          p_amount: withdrawAmount,
          p_reason: reason,
          p_reference: reference,
        });
      }
      await invalidateWithdrawalSyncCaches(emailLower);
    };

    // Record processing withdrawal in payments ledger
    const paymentMetadata = {
      bankCode,
      bankName,
      accountNumber,
      accountName,
      phone,
      provider: activeGateway,
      fee: WITHDRAWAL_TRANSFER_FEE,
      net_amount: netDisbursementAmount,
      fee_bearer: "user",
      idempotency_key: suppliedIdempotencyKey || effectiveIdemToken,
    };

    const { error: paymentInsertErr } = await supabaseAdmin.from("payments").insert({
      user_email: emailLower,
      reference,
      amount: withdrawAmount,
      status: "processing",
      type: "withdrawal",
      description: `Withdrawal to ${bankName} (${accountNumber})`,
      metadata: paymentMetadata,
    });

    if (paymentInsertErr) {
      console.error("❌ Error inserting payment ledger record:", paymentInsertErr);
      await rollbackAtomicDebit("withdrawal_ledger_insert_failed");
      return NextResponse.json(
        { error: "Failed to queue withdrawal record due to network error. Balance restored." },
        { status: 500 }
      );
    }

    return await dispatchImmediateOrQueuedWithdrawal({
      reference,
      emailLower,
      activeGateway,
      withdrawAmount,
      netDisbursementAmount,
      transferFee: WITHDRAWAL_TRANSFER_FEE,
      newBalance,
      bankCode,
      bankName,
      accountNumber,
      accountName,
      shouldQueue,
      queueReason,
      paymentMetadata,
      onDebitSettled: () => {
        walletDeducted = false;
      },
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/withdrawals/initiate:", err);
    if (walletDeducted && rollbackAtomicDebit) {
      await rollbackAtomicDebit("withdrawal_unexpected_error").catch(() => {});
    }
    captureApiException(err, {
      route: "POST /api/withdrawals/initiate",
      email: email || undefined,
    });
    return NextResponse.json(
      {
        error:
          "Failed to process withdrawal request. Disbursements are settled via Nigerian clearing rails; please verify your bank details or try again.",
      },
      { status: 500 }
    );
  } finally {
    await releaseWithdrawalMutex(email, l1MutexAcquired, redisMutexKey);
  }
}
