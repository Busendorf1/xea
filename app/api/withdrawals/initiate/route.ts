import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { getMinWithdrawalAmount } from "@/lib/utils/currency";
import { captureApiException } from "@/lib/logger";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { initiateWithdrawalApiSchema } from "@/lib/validationSchemas";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";
import { verifyTransactionPin, resolveStoredWalletPinHash } from "@/lib/security/walletPinHelper";

const l1WithdrawalMutex = new Map<string, number>();
const l1WithdrawalIdempotency = new Map<string, number>();

function isTerminalBankAccountError(msg: string): boolean {
  const m = (msg || "").toLowerCase();
  return (
    m.includes("invalid account") ||
    (m.includes("account number") && m.includes("invalid")) ||
    m.includes("could not resolve account") ||
    m.includes("account closed") ||
    m.includes("no such account") ||
    m.includes("invalid bank") ||
    m.includes("unknown bank") ||
    m.includes("bvn") ||
    (m.includes("beneficiary") && m.includes("invalid"))
  );
}

function isExplicitPreDispatchQueueableError(msg: string): boolean {
  const m = (msg || "").toLowerCase();
  return (
    m.includes("insufficient float") ||
    m.includes("insufficient payout") ||
    m.includes("insufficient funds on merchant") ||
    m.includes("rate limit") ||
    m.includes("too many requests") ||
    m.includes("429")
  );
}

function isAmbiguousProviderError(err: any): boolean {
  const status = Number(err?.status || err?.statusCode || err?.response?.status || 0);
  if (status >= 500) return true;
  const m = String(err?.message || "").toLowerCase();
  return (
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("etimedout") ||
    m.includes("econnreset") ||
    m.includes("econnrefused") ||
    m.includes("enotfound") ||
    m.includes("epipe") ||
    m.includes("socket hang up") ||
    m.includes("aborted") ||
    m.includes("fetch failed") ||
    m.includes("network") ||
    m.includes("bad gateway") ||
    m.includes("service unavailable") ||
    m.includes("gateway timeout") ||
    m.includes("internal server error") ||
    /\b50[0-4]\b/.test(m)
  );
}

async function invalidateWithdrawalSyncCaches(emailLower: string): Promise<void> {
  const ops: Promise<unknown>[] = [
    invalidateCachedProfile(emailLower).catch(() => {}),
    invalidateUserNotificationCaches(emailLower).catch(() => {}),
  ];
  if (typeof (redisConnection as any).incr === "function") {
    ops.push(redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}));
  }
  if (typeof (redisConnection as any).del === "function") {
    ops.push(
      redisConnection
        .del(`statement:withdrawals:${emailLower}`, `statement:all:${emailLower}`)
        .catch(() => {})
    );
  }
  await Promise.all(ops);
}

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

    try {
      if (isRedisReady()) {
        const pausedFlag =
          typeof (redisConnection as any).get === "function"
            ? await redisConnection.get("system:transfers_paused").catch(() => null)
            : null;
        if (pausedFlag === "true" || pausedFlag === "1") {
          return NextResponse.json(
            { error: "Withdrawals are temporarily paused for security reconciliation." },
            { status: 503 }
          );
        }
        const securityHold =
          typeof (redisConnection as any).get === "function"
            ? await redisConnection.get(`security:hold:${emailClean}`).catch(() => null)
            : null;
        if (securityHold) {
          return NextResponse.json(
            { error: "Your account is on a temporary 24-hour security hold following a Wallet PIN reset. Withdrawals are restricted until the hold expires." },
            { status: 403 }
          );
        }
      }
      const auditorMod = await import("@/lib/security/discrepancyAuditor").catch(() => null);
      if (auditorMod && typeof auditorMod.isUserAccountFrozen === "function") {
        const frozen = await auditorMod.isUserAccountFrozen(emailClean);
        if (frozen?.frozen) {
          return NextResponse.json(
            { error: frozen.reason || "Your account is temporarily restricted from withdrawals." },
            { status: 403 }
          );
        }
      }
    } catch {}

    // 0b. Atomic In-Flight Mutex (Fail closed on lock conflict or lock acquisition error in prod)
    const nowMs = Date.now();
    const existingL1Lock = l1WithdrawalMutex.get(emailClean);
    if (existingL1Lock && existingL1Lock > nowMs) {
      return NextResponse.json(
        { error: "A withdrawal request is already processing for this account. Please wait a moment." },
        { status: 429 }
      );
    }
    l1WithdrawalMutex.set(emailClean, nowMs + 15_000);
    l1MutexAcquired = true;
    if (l1WithdrawalMutex.size > 2000) {
      for (const [k, exp] of l1WithdrawalMutex) {
        if (exp <= nowMs) l1WithdrawalMutex.delete(k);
      }
    }

    if (isRedisReady()) {
      const lockKey = `withdrawal:mutex:${emailClean}`;
      try {
        const res = await redisConnection.set(lockKey, "LOCKED", "EX", 15, "NX");
        if (!res) {
          return NextResponse.json(
            { error: "A withdrawal request is already processing for this account. Please wait a moment." },
            { status: 429 }
          );
        }
        redisMutexKey = lockKey;
      } catch (lockErr) {
        console.error("❌ Failed to acquire Redis withdrawal mutex:", lockErr);
        if (process.env.NODE_ENV === "production") {
          return NextResponse.json(
            { error: "Unable to acquire secure withdrawal lock. Please try again shortly." },
            { status: 503 }
          );
        }
      }
    }

    const body = await req.json();
    const parsed = initiateWithdrawalApiSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid withdrawal parameters" },
        { status: 400 }
      );
    }
    const { bankCode, bankName, accountNumber, amount: parsedAmount, phone, pin } = parsed.data;
    withdrawAmount = parsedAmount;

    // 0c. Strict Per-Submission Idempotency Key Enforcement
    const rawHeaderKey = req.headers.get("x-idempotency-key");
    const rawBodyKey = typeof body?.idempotencyKey === "string" ? body.idempotencyKey : null;
    const suppliedIdempotencyKey = (rawHeaderKey || rawBodyKey || "").trim();

    if ((rawHeaderKey !== null || rawBodyKey !== null) && suppliedIdempotencyKey.length < 8) {
      return NextResponse.json(
        { error: "Invalid 'x-idempotency-key'. Withdrawal submissions require a unique idempotency key (min 8 chars)." },
        { status: 400 }
      );
    }

    const effectiveIdemToken = suppliedIdempotencyKey
      ? suppliedIdempotencyKey
      : `auto_${crypto
          .createHash("sha256")
          .update(`${emailClean}|${bankCode}|${accountNumber}|${withdrawAmount}|${Math.floor(nowMs / 15_000)}`)
          .digest("hex")
          .slice(0, 24)}`;

    const idemTtlSeconds = suppliedIdempotencyKey ? 86400 : 15;
    l1IdempotencyKey = `${emailClean}:${effectiveIdemToken}`;
    const existingL1Idem = l1WithdrawalIdempotency.get(l1IdempotencyKey);
    if (existingL1Idem && existingL1Idem > nowMs) {
      return NextResponse.json(
        { error: "Duplicate withdrawal submission detected. This request is already being processed." },
        { status: 409 }
      );
    }
    l1WithdrawalIdempotency.set(l1IdempotencyKey, nowMs + idemTtlSeconds * 1000);
    if (l1WithdrawalIdempotency.size > 4000) {
      for (const [k, exp] of l1WithdrawalIdempotency) {
        if (exp <= nowMs) l1WithdrawalIdempotency.delete(k);
      }
    }

    if (isRedisReady()) {
      const idemKey = `idempotency:withdrawal:${emailClean}:${effectiveIdemToken}`;
      try {
        const acquiredIdem = await redisConnection.set(idemKey, "LOCKED", "EX", idemTtlSeconds, "NX");
        if (!acquiredIdem) {
          return NextResponse.json(
            { error: "Duplicate withdrawal submission detected. This request has already been submitted." },
            { status: 409 }
          );
        }
        redisIdempotencyKey = idemKey;
      } catch (idemErr) {
        console.error("❌ Redis withdrawal idempotency check failed:", idemErr);
        if (process.env.NODE_ENV === "production") {
          return NextResponse.json(
            { error: "Unable to verify withdrawal idempotency safely. Please try again shortly." },
            { status: 503 }
          );
        }
      }
    }

    // 1. Flush any buffered/sharded affiliate yield first and fetch user's profile (including country)
    emailLower = email.toLowerCase().trim();
    const { isExemptFromBarriersAndInactivity } = await import("@/lib/adminHelper");
    const { flushPendingAffiliateYield } = await import("@/lib/affiliateEngine");
    const isExemptPre = isExemptFromBarriersAndInactivity(emailLower);
    if (isExemptPre) {
      await flushPendingAffiliateYield(emailLower).catch(() => {});
    }

    let { data: user, error: userFetchErr } = await supabaseAdmin
      .from("users")
      .select("balance, withdrawal, phone, country, monetized, monetization_clicks, atw_tier, is_affiliate, is_career, is_agent, agent_invites_count, wallet_pin_hash, passphrase, ad_account_status, suspended_until, security_hold_until")
      .eq("email", emailLower)
      .maybeSingle();

    if (
      userFetchErr &&
      (userFetchErr.code === "42703" ||
        String(userFetchErr.message || "").includes("wallet_pin_hash") ||
        String(userFetchErr.message || "").includes("security_hold_until") ||
        String(userFetchErr.message || "").includes("agent_invites_count"))
    ) {
      const fb = await supabaseAdmin
        .from("users")
        .select("balance, withdrawal, phone, country, monetized, monetization_clicks, atw_tier, is_affiliate, is_career, passphrase, ad_account_status, suspended_until")
        .eq("email", emailLower)
        .maybeSingle();
      user = fb.data as any;
      userFetchErr = fb.error;
    }

    if (userFetchErr || !user) {
      console.error("❌ Error fetching user for withdrawal:", userFetchErr);
      return NextResponse.json({ error: "Failed to verify account balance" }, { status: 500 });
    }

    // Flush pending sharded agent commissions & DB-flagged affiliate yield before balance check
    let flushedAgentCredit = 0;
    const shouldFlushAgentShards =
      Boolean((user as any).is_agent) || Number((user as any).agent_invites_count || 0) > 0;
    const shouldFlushDbAffiliate =
      !isExemptPre && isExemptFromBarriersAndInactivity(emailLower, user as any);

    if (shouldFlushAgentShards || shouldFlushDbAffiliate) {
      const [agentFlushRes] = await Promise.all([
        shouldFlushAgentShards && typeof (supabaseAdmin as any)?.rpc === "function"
          ? Promise.resolve(
              supabaseAdmin.rpc("flush_agent_commission_shards_atomic", {
                p_target_email: emailLower,
              })
            ).catch(() => null)
          : Promise.resolve(null),
        shouldFlushDbAffiliate
          ? flushPendingAffiliateYield(emailLower).catch(() => {})
          : Promise.resolve(),
      ]);
      flushedAgentCredit = Number((agentFlushRes as any)?.data?.credited || 0);
      if (shouldFlushDbAffiliate) {
        const { data: refreshedBalRow } = await supabaseAdmin
          .from("users")
          .select("balance")
          .eq("email", emailLower)
          .maybeSingle();
        if (refreshedBalRow && refreshedBalRow.balance !== undefined) {
          user.balance = refreshedBalRow.balance;
          flushedAgentCredit = 0; // already included in refreshed DB balance
        }
      }
    }

    const securityHoldMs = (user as any).security_hold_until
      ? Date.parse(String((user as any).security_hold_until))
      : NaN;
    if (Number.isFinite(securityHoldMs) && securityHoldMs > Date.now()) {
      return NextResponse.json(
        { error: "Your account is on a temporary 24-hour security hold following a Wallet PIN reset. Withdrawals are restricted until the hold expires." },
        { status: 403 }
      );
    }

    const acctStatus = String((user as any).ad_account_status || "").toLowerCase().trim();
    const suspendedMs = (user as any).suspended_until ? Date.parse(String((user as any).suspended_until)) : NaN;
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
      storedPinHash: resolveStoredWalletPinHash(user),
    });

    if (!pinCheck.valid) {
      // Release idempotency slot on pre-debit auth failure so user can correct PIN
      l1WithdrawalIdempotency.delete(l1IdempotencyKey);
      if (redisIdempotencyKey && typeof (redisConnection as any).del === "function") {
        await redisConnection.del(redisIdempotencyKey).catch(() => {});
      }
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

    const currentBalance = Math.round((parseFloat(user.balance || 0) + flushedAgentCredit) * 100) / 100;
    const currentWithdrawal = parseFloat(user.withdrawal || 0);
    const minWithdrawal = getMinWithdrawalAmount((user as any).country);
    const minWithdrawalNgn = minWithdrawal.amountNgn;
    const minWithdrawalDisplay =
      minWithdrawal.currency === "USD"
        ? `${minWithdrawal.formatted} (₦${minWithdrawalNgn.toLocaleString("en-NG")})`
        : minWithdrawal.formatted;

    const isAdmin = isAdminEmail(email) || isExemptFromBarriersAndInactivity(emailLower, user as any);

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
        { error: "Verification failed. Phone number must match your registered account phone number." },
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
      console.warn("⚠️ Gateway busy during bank resolution — queueing withdrawal instead of cancelling:", errMsg);
      accountName = "Verified Beneficiary";
      shouldQueue = true;
      queueReason = "High-volume payout queue (bank verification deferred to batch dispatch)";
    }

    // Dynamic Gateway Payout Fee Breakdown BEFORE debit so ₦0 net withdrawals are rejected upfront
    const activeGateway = PayoutProvider.getActiveGateway();
    const WITHDRAWAL_TRANSFER_FEE = PayoutProvider.calculateTransferFee(withdrawAmount, activeGateway);
    const netDisbursementAmount = Number(Math.max(0, withdrawAmount - WITHDRAWAL_TRANSFER_FEE).toFixed(2));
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
      const { data: atomicResult, error: atomicErr } = await supabaseAdmin.rpc("initiate_atomic_withdrawal", {
        p_email: emailLower,
        p_amount: withdrawAmount,
        p_min_amount: minWithdrawalNgn,
        p_is_admin: isAdmin,
      });

      if (atomicErr || !atomicResult) {
        console.error("❌ Atomic withdrawal RPC unavailable:", deductErr?.message || atomicErr?.message);
        return NextResponse.json(
          { error: "Unable to process withdrawal safely at this time. Please try again later." },
          { status: 503 }
        );
      }
      if (atomicResult.success === false) {
        return NextResponse.json({ error: atomicResult.error || "Withdrawal validation failed." }, { status: 400 });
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

    // 4. Check available disbursement float balance before attempting immediate payout
    try {
      if (!shouldQueue && activeGateway === "kora") {
        const floatBal = await KoraService.getNairaBalance();
        if (floatBal < netDisbursementAmount) {
          shouldQueue = true;
          queueReason = "Scheduled payout window (batch processing)";
          console.log(
            `⏳ Kora float balance (₦${floatBal}) is below net withdrawal amount (₦${netDisbursementAmount}). Queuing ref=${reference}.`
          );
        }
      }
    } catch (checkErr) {
      console.warn("⚠️ Could not check gateway float balance:", checkErr);
    }

    if (shouldQueue) {
      await supabaseAdmin
        .from("payments")
        .update({
          status: "queued",
          metadata: {
            ...paymentMetadata,
            queued_reason: queueReason,
            queued_at: new Date().toISOString(),
          },
        })
        .eq("reference", reference);

      try {
        await redisConnection.rpush(
          "queue:payouts",
          JSON.stringify({
            reference,
            amount: netDisbursementAmount,
            grossAmount: withdrawAmount,
            fee: WITHDRAWAL_TRANSFER_FEE,
            email: emailLower,
            bankCode,
            bankName,
            accountNumber,
            accountName,
            queuedAt: new Date().toISOString(),
          })
        );
      } catch (redisErr) {
        console.warn("⚠️ Failed to push withdrawal to Redis payout queue:", redisErr);
      }

      await supabaseAdmin.from("notifications").insert({
        user_email: emailLower,
        title: "Withdrawal Queued",
        message: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (Net: ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} after ₦${WITHDRAWAL_TRANSFER_FEE} network transfer fee) has been queued for our scheduled payout window.`,
      });

      await invalidateWithdrawalSyncCaches(emailLower);

      walletDeducted = false;
      return NextResponse.json({
        success: true,
        queued: true,
        status: "queued",
        message: `Withdrawal queued! ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} will arrive during our scheduled payout window (₦${WITHDRAWAL_TRANSFER_FEE} transfer fee applied).`,
        reference,
        newBalance,
        fee: WITHDRAWAL_TRANSFER_FEE,
        netAmount: netDisbursementAmount,
      });
    }

    // Call payout provider immediately to disburse funds (disburse net amount so user bears fee)
    let payoutStatus = "processing";
    try {
      console.log(
        `🚀 Dispatching immediate payout via [${activeGateway.toUpperCase()}] ref=${reference} (Gross: ₦${withdrawAmount}, Net: ₦${netDisbursementAmount})`
      );
      const payoutRes = await PayoutProvider.initiatePayout({
        reference,
        amount: netDisbursementAmount,
        bankCode,
        accountNumber,
        accountName,
        customerEmail: emailLower,
        narration: `Paayh Withdrawal to ${accountName}`,
      });

      payoutStatus = payoutRes.status || "processing";
      console.log(`✅ Gateway payout accepted: status=${payoutStatus}, ref=${payoutRes.reference}`);

      await supabaseAdmin
        .from("payments")
        .update({
          status: payoutStatus === "success" ? "success" : "processing",
          metadata: {
            ...paymentMetadata,
            gateway_status: payoutStatus,
          },
        })
        .eq("reference", reference);
    } catch (payoutErr: any) {
      console.error("❌ Payout Gateway disbursement error:", payoutErr);
      const errMsg = payoutErr?.message || "Gateway disbursement error";

      // 1) Terminal beneficiary rejection ONLY: Atomically refund user's full gross balance
      if (isTerminalBankAccountError(errMsg)) {
        await settleWithdrawalByReference(reference, "failed", errMsg, {
          error: errMsg,
          refunded_at: new Date().toISOString(),
        });
        await invalidateWithdrawalSyncCaches(emailLower);
        walletDeducted = false;

        return NextResponse.json(
          {
            error: `Bank rejected beneficiary account (${errMsg}). Your full ₦${withdrawAmount.toLocaleString("en-NG")} balance has been restored to your wallet. Disbursements are settled via Nigerian clearing rails; please verify your bank details or try using a Nigerian bank account (NUBAN).`,
          },
          { status: 400 }
        );
      }

      // 2) Explicit pre-dispatch float depletion / 429 rate-limit: safe to queue for batch payout
      if (isExplicitPreDispatchQueueableError(errMsg) && !isAmbiguousProviderError(payoutErr)) {
        console.log(`⏳ Holding withdrawal [${reference}] in payout queue due to pre-dispatch rate/float status: ${errMsg}`);

        await supabaseAdmin
          .from("payments")
          .update({
            status: "queued",
            metadata: {
              ...paymentMetadata,
              queued_reason: errMsg || "Held for scheduled payout window",
              queued_at: new Date().toISOString(),
            },
          })
          .eq("reference", reference);

        try {
          await redisConnection.rpush(
            "queue:payouts",
            JSON.stringify({
              reference,
              amount: netDisbursementAmount,
              grossAmount: withdrawAmount,
              fee: WITHDRAWAL_TRANSFER_FEE,
              email: emailLower,
              bankCode,
              bankName,
              accountNumber,
              accountName,
              queuedAt: new Date().toISOString(),
            })
          );
        } catch (redisErr) {
          console.warn("⚠️ Failed to push withdrawal to Redis payout queue:", redisErr);
        }

        await supabaseAdmin.from("notifications").insert({
          user_email: emailLower,
          title: "Withdrawal Queued",
          message: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} has been safely queued and will be disbursed during our next payout batch window.`,
        });

        await invalidateWithdrawalSyncCaches(emailLower);
        walletDeducted = false;
        return NextResponse.json({
          success: true,
          queued: true,
          status: "queued",
          message: "Withdrawal received! Your request has been safely queued and will be disbursed during our next payout batch window.",
          reference,
          newBalance,
          fee: WITHDRAWAL_TRANSFER_FEE,
          netAmount: netDisbursementAmount,
        });
      }

      // 3) Ambiguous network / 5xx / unknown provider error AFTER calling initiatePayout:
      // NEVER auto-refund and NEVER blindly re-queue (could double-disburse if gateway accepted it).
      // Keep status="pending" with needs_reconciliation=true for webhook/admin verification!
      await supabaseAdmin
        .from("payments")
        .update({
          status: "pending",
          metadata: {
            ...paymentMetadata,
            needs_reconciliation: true,
            reconciliation_reason: errMsg,
            ambiguous_error_at: new Date().toISOString(),
          },
        })
        .eq("reference", reference);

      await supabaseAdmin.from("notifications").insert({
        user_email: emailLower,
        title: "Withdrawal Pending Verification",
        message: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} was submitted and is pending confirmation with our payment partner.`,
      });

      await invalidateWithdrawalSyncCaches(emailLower);
      walletDeducted = false;
      return NextResponse.json({
        success: true,
        status: "pending",
        needsReconciliation: true,
        message: "Your withdrawal was submitted and is being verified with our payment partner. We will update your balance automatically if it does not settle.",
        reference,
        newBalance,
        fee: WITHDRAWAL_TRANSFER_FEE,
        netAmount: netDisbursementAmount,
      });
    }

    walletDeducted = false;

    // Send user notification & immediately bump caches so notification + statement update live
    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      title: payoutStatus === "success" ? "Withdrawal Completed" : "Withdrawal Processing",
      message:
        payoutStatus === "success"
          ? `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (${accountNumber}) has completed.`
          : `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (${accountNumber}) has been sent to the bank and is processing.`,
    });

    await invalidateWithdrawalSyncCaches(emailLower);

    return NextResponse.json({
      success: true,
      message: "Withdrawal initiated successfully! The funds will arrive in your bank account shortly.",
      reference,
      status: payoutStatus,
      newBalance,
      fee: WITHDRAWAL_TRANSFER_FEE,
      netAmount: netDisbursementAmount,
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
        error: "Failed to process withdrawal request. Disbursements are settled via Nigerian clearing rails; please verify your bank details or try again.",
      },
      { status: 500 }
    );
  } finally {
    if (l1MutexAcquired && email) {
      l1WithdrawalMutex.delete(email.toLowerCase().trim());
    }
    if (redisMutexKey && typeof (redisConnection as any).del === "function") {
      await redisConnection.del(redisMutexKey).catch(() => {});
    }
  }
}
