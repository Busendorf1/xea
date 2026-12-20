import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import * as edgeRateLimitMod from "@/lib/edgeRateLimit";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import {
  getMinWithdrawalAmount,
  getPaayhPlatformFee,
  KORA_MAX_PAYOUT_NGN,
  KORA_MIN_PAYOUT_NGN,
} from "@/lib/utils/currency";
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
  isRedisQuotaFallbackActive,
  isTerminalBankAccountError,
  releaseWithdrawalIdempotency,
  releaseWithdrawalMutex,
} from "@/lib/withdrawals/initiateGuards";
import { dispatchImmediateOrQueuedWithdrawal } from "@/lib/withdrawals/initiatePayoutDispatch";

async function emitWithdrawalSignal(
  type:
    | "withdrawal_gate_blocked"
    | "withdrawal_anomaly_review"
    | "withdrawal_bot_challenge_failed",
  req: NextRequest,
  email: string | undefined,
  detail: string
): Promise<void> {
  try {
    const mod = await import("@/lib/security/securitySignals");
    if (typeof mod.recordSecuritySignal === "function") {
      await mod.recordSecuritySignal(type as any, {
        req,
        email,
        detail: detail.slice(0, 240),
      });
    }
  } catch {}
}

function resolveTrustedIp(req: NextRequest): string {
  try {
    if ("getTrustedClientIp" in edgeRateLimitMod && typeof edgeRateLimitMod.getTrustedClientIp === "function") {
      return edgeRateLimitMod.getTrustedClientIp(req);
    }
  } catch {}
  return req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

async function checkCookieOriginSafe(req: NextRequest): Promise<boolean> {
  try {
    const guardsMod = await import("@/lib/withdrawals/initiateGuards");
    if ("isValidWithdrawalWebOrigin" in guardsMod && typeof guardsMod.isValidWithdrawalWebOrigin === "function") {
      return guardsMod.isValidWithdrawalWebOrigin(req);
    }
  } catch {}
  // Fallback defense-in-depth if module mock omitted helper in legacy unit test
  const secFetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;
  return true;
}

async function encryptAccountNumberForLedger(accountNumber: string): Promise<string> {
  const isProdStrict = process.env.NODE_ENV === "production" && !process.env.VITEST;
  try {
    const piiMod = await import("@/lib/security/piiCrypto");
    if ("encryptSensitiveField" in piiMod && typeof piiMod.encryptSensitiveField === "function") {
      const encrypted = piiMod.encryptSensitiveField(accountNumber);
      if (encrypted) return encrypted;
    }
  } catch (err) {
    if (isProdStrict) throw err;
  }
  if (isProdStrict) {
    throw new Error("Sensitive field encryption unavailable");
  }
  return accountNumber;
}

async function detectIsNewBankAccount(
  emailLower: string,
  bankCode: string,
  accountLast4: string,
  plainAccountNumber: string
): Promise<boolean> {
  try {
    const paymentsTable = supabaseAdmin.from("payments") as any;
    if (!paymentsTable || typeof paymentsTable.select !== "function") {
      return false;
    }
    const { data: priorRows, error } = await paymentsTable
      .select("status, metadata")
      .eq("user_email", emailLower)
      .eq("type", "withdrawal")
      .in("status", ["success", "paid", "processing"])
      .order("created_at", { ascending: false })
      .limit(20);
    if (error || !Array.isArray(priorRows)) {
      return true;
    }
    for (const row of priorRows) {
      const meta = (row?.metadata || {}) as Record<string, any>;
      const priorBankCode = String(meta.bankCode || meta.bank_code || "").trim();
      if (priorBankCode !== bankCode) continue;
      if (meta.account_last4 && String(meta.account_last4) === accountLast4) {
        return false;
      }
      const rawPriorAcct = [
        meta.accountNumber,
        meta.account_number_enc,
        meta.account_number,
      ].find((v) => v !== undefined && v !== null && String(v).trim() !== "");
      if (rawPriorAcct) {
        const decrypted = decryptSensitiveField(String(rawPriorAcct));
        if (decrypted && decrypted.trim() === plainAccountNumber) return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

export async function POST(req: NextRequest) {
  let email: string | null = null;
  let emailLower = "";
  let reference = "";
  let withdrawAmount = 0;
  let walletDeducted = false;
  let l1MutexAcquired = false;
  let redisMutexKey = "";
  let redisMutexToken = "";
  let redisIdempotencyKey = "";
  let l1IdempotencyKey = "";
  let rollbackAtomicDebit: ((reason: string) => Promise<void>) | null = null;

  const isProdStrict = process.env.NODE_ENV === "production" && !process.env.VITEST;

  try {
    // Defense-in-depth Same-Origin / Sec-Fetch-Site check for cookie-authenticated POSTs
    const originAllowed = await checkCookieOriginSafe(req);
    if (!originAllowed) {
      await emitWithdrawalSignal(
        "withdrawal_gate_blocked",
        req,
        undefined,
        `cross_site_origin origin=${req.headers.get("origin") || "none"} sfs=${req.headers.get("sec-fetch-site") || "none"}`
      );
      return NextResponse.json(
        { error: "Cross-site withdrawal requests are not allowed." },
        { status: 403 }
      );
    }

    email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailClean = email.toLowerCase().trim();
    const clientIp = resolveTrustedIp(req);

    // 0. IP-based burst rate limit (15/min, block 15m on burst) + Per-user rate limit (5/min) in parallel
    const [ipRl, rl] = await Promise.all([
      edgeRateLimitMod.checkRateLimit(req, {
        limit: 15,
        windowSeconds: 60,
        blockDurationSeconds: 900,
        identifier: clientIp,
        identifierPrefix: "withdrawals_initiate_ip",
      }),
      edgeRateLimitMod.checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifier: emailClean,
        identifierPrefix: "withdrawals_initiate",
      }),
    ]);
    if (!ipRl.allowed && ipRl.response) {
      return ipRl.response;
    }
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
    redisMutexToken = mutexRes.redisMutexToken || "";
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
    const {
      bankCode,
      bankName,
      accountNumber,
      amount: parsedAmount,
      phone,
      pin,
      walletUnlockToken,
      turnstileToken,
      withdrawalAuthToken,
    } = parsed.data;
    withdrawAmount = parsedAmount;
    const accountLast4 = accountNumber.slice(-4);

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

    // 0d. Adaptive Cloudflare Turnstile verification (when secret configured)
    const turnstileConfigured = Boolean(
      process.env.TURNSTILE_SECRET_KEY || process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY
    );
    if (turnstileConfigured) {
      let instantMaxNgn = 50_000;
      try {
        const gateMod = await import("@/lib/security/withdrawalSecurityGate");
        if (typeof gateMod.getWithdrawalCapConfig === "function") {
          const capCfg = await gateMod.getWithdrawalCapConfig();
          if (Number.isFinite(capCfg?.instantMaxNgn) && capCfg.instantMaxNgn > 0) {
            instantMaxNgn = capCfg.instantMaxNgn;
          }
        }
      } catch {}

      const authHeader = req.headers.get("Authorization") || "";
      const isBearerClient = authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 0;
      const hasSecFetchHeaders = Boolean(
        req.headers.get("sec-fetch-site") || req.headers.get("sec-fetch-mode")
      );
      const needsTurnstile =
        Boolean(turnstileToken) ||
        withdrawAmount >= instantMaxNgn ||
        (!isBearerClient && !hasSecFetchHeaders);

      if (needsTurnstile) {
        let turnstileOk = false;
        let turnstileReason = "missing_token";
        if (turnstileToken) {
          try {
            const { verifyTurnstileToken } = await import("@/lib/security/turnstile");
            const outcome = await verifyTurnstileToken(turnstileToken, clientIp);
            turnstileOk = Boolean(outcome.success);
            if (!turnstileOk) {
              turnstileReason = (outcome.errorCodes || ["invalid_token"]).join(",");
            }
          } catch {
            turnstileOk = false;
            turnstileReason = "verify_exception";
          }
        }
        if (!turnstileOk) {
          await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
          await emitWithdrawalSignal(
            "withdrawal_bot_challenge_failed",
            req,
            emailClean,
            `reason=${turnstileReason} amt=${withdrawAmount}`
          );
          return NextResponse.json(
            {
              requiresTurnstile: true,
              error: "Please complete the human verification check.",
            },
            { status: 403 }
          );
        }
      }
    }

    // 1. Flush any buffered/sharded affiliate yield first and fetch user's profile (including country)
    emailLower = email.toLowerCase().trim();
    const userRes = await fetchAndFlushWithdrawalUser(emailLower);
    if (userRes.errorResponse || !userRes.user) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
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
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      const { formatSecurityHoldRemaining } = await import("@/lib/security/securityHoldHelper");
      const remaining = formatSecurityHoldRemaining(securityHoldMs);
      return NextResponse.json(
        {
          error: `Account on a 24-hour security hold after a PIN or phone change. Withdrawals resume in ${remaining}.`,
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
      acctStatus === "suspended" ||
      acctStatus === "deactivated" ||
      (Number.isFinite(suspendedMs) && suspendedMs > Date.now())
    ) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        { error: "Your account is currently restricted from initiating withdrawals." },
        { status: 403 }
      );
    }

    // 2. Enforce strong transaction authentication: single-use withdrawalAuthToken OR Wallet PIN / walletUnlockToken
    let authVerifiedByToken = false;
    if (withdrawalAuthToken) {
      try {
        const authTokenMod = await import("@/lib/security/withdrawalAuthToken");
        const tokenCheck = await authTokenMod.verifyAndConsumeWithdrawalAuthToken(
          withdrawalAuthToken,
          {
            email: emailLower,
            amount: withdrawAmount,
            bankCode,
            accountNumber,
          }
        );
        authVerifiedByToken = Boolean(tokenCheck && tokenCheck.valid === true);
      } catch {
        authVerifiedByToken = false;
      }

      if (!authVerifiedByToken) {
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
        await emitWithdrawalSignal(
          "withdrawal_gate_blocked",
          req,
          emailLower,
          "invalid_withdrawal_auth_token"
        );
        return NextResponse.json(
          {
            error: "Withdrawal authorization token is invalid or expired. Please confirm with your Wallet PIN.",
            code: "WITHDRAWAL_AUTH_INVALID",
          },
          { status: 401 }
        );
      }
    }

    if (!authVerifiedByToken) {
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

    // Rule 1: Localized minimum balance requirement (₦120 NGN / $1 = ₦1,500 USD; bypassed for Admins)
    if (!isAdmin && currentBalance < minWithdrawalNgn) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error: `Minimum wallet balance required to initiate a withdrawal is ${minWithdrawalDisplay}. Your current balance is ₦${currentBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
        },
        { status: 400 }
      );
    }

    // Rule 2: Localized minimum withdrawal amount per transaction (Bypassed for Admins)
    if (!isAdmin && (!Number.isFinite(withdrawAmount) || withdrawAmount < minWithdrawalNgn)) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error: `Minimum withdrawal amount per transaction is ${minWithdrawalDisplay}.`,
        },
        { status: 400 }
      );
    }

    if (!Number.isFinite(withdrawAmount) || withdrawAmount <= 0) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json({ error: "Invalid withdrawal amount." }, { status: 400 });
    }

    // Rule 3: Users can withdraw ANY amount up to their full available balance (can empty account to ₦0)
    if (withdrawAmount > currentBalance) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error: `Insufficient available balance. Your total available balance is ₦${currentBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
        },
        { status: 400 }
      );
    }

    // Rule C: Registered phone verification with brute-force lockout (5 fails -> 45 min lock)
    let gateMod: typeof import("@/lib/security/withdrawalSecurityGate") | null = null;
    try {
      gateMod = await import("@/lib/security/withdrawalSecurityGate");
    } catch (gateLoadErr) {
      if (isProdStrict) {
        console.error("❌ Failed to load withdrawalSecurityGate:", gateLoadErr);
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
        return NextResponse.json(
          { error: "Security verification temporarily unavailable. Please try again shortly." },
          { status: 503 }
        );
      }
    }

    if (gateMod && typeof gateMod.checkPhoneAttemptLockout === "function") {
      const lockCheck = await gateMod.checkPhoneAttemptLockout(emailLower);
      if (lockCheck && (lockCheck as any).locked) {
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
        await emitWithdrawalSignal(
          "withdrawal_gate_blocked",
          req,
          emailLower,
          "phone_attempt_lockout_active"
        );
        const retryAfter = Number((lockCheck as any).retryAfterSeconds || (lockCheck as any).retryAfter || 2700);
        return NextResponse.json(
          {
            error: "Too many failed verification attempts. Please wait before trying again.",
            retryAfter,
          },
          { status: 429, headers: { "Retry-After": String(retryAfter) } }
        );
      }
    }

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
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      let lockoutInfo: any = null;
      if (gateMod && typeof gateMod.recordFailedPhoneAttempt === "function") {
        lockoutInfo = await gateMod.recordFailedPhoneAttempt(emailLower).catch(() => null);
      }
      await emitWithdrawalSignal(
        "withdrawal_gate_blocked",
        req,
        emailLower,
        `phone_verification_failed locked=${Boolean(lockoutInfo?.locked)}`
      );
      if (lockoutInfo?.locked) {
        const retryAfter = Number(lockoutInfo.retryAfterSeconds || lockoutInfo.retryAfter || 2700);
        return NextResponse.json(
          {
            error: "Too many failed phone verification attempts. Withdrawals are temporarily locked.",
            retryAfter,
          },
          { status: 429, headers: { "Retry-After": String(retryAfter) } }
        );
      }
      return NextResponse.json(
        {
          error: "Verification failed. Phone number must match your registered account phone number.",
          ...(typeof lockoutInfo?.remainingAttempts === "number"
            ? { attemptsRemaining: lockoutInfo.remainingAttempts }
            : {}),
        },
        { status: 400 }
      );
    }

    // Run phone-attempt cleanup, new-bank history lookup, and bank resolution in parallel
    // (saves 2 sequential network RTTs on the hot path while preserving fail-closed error handling)
    const shouldCheckSecurityGate = Boolean(
      gateMod && typeof gateMod.evaluateWithdrawalSecurityGate === "function"
    );
    const isNewBankPromise = shouldCheckSecurityGate
      ? detectIsNewBankAccount(emailLower, bankCode, accountLast4, accountNumber)
      : Promise.resolve(false);
    const clearPhonePromise =
      gateMod && typeof gateMod.clearFailedPhoneAttempts === "function"
        ? gateMod.clearFailedPhoneAttempts(emailLower).catch(() => {})
        : Promise.resolve();

    // Attempt Bank Resolution with High-Volume Queue Fallback
    let accountName = "Verified Account";
    let shouldQueue = false;
    let queueReason = "";
    let isNewBankAccount = false;

    const [resolvedOutcome, prefetchedIsNewBank] = await Promise.all([
      (async () => {
        console.log(`🏦 Resolving bank account ${bankCode}/••••${accountLast4}`);
        return await PayoutProvider.resolveAccount(accountNumber, bankCode);
      })()
        .then((resolved) => ({ ok: true as const, resolved }))
        .catch((err) => ({ ok: false as const, err })),
      isNewBankPromise,
      clearPhonePromise,
    ]);
    isNewBankAccount = prefetchedIsNewBank;

    if (resolvedOutcome.ok) {
      if (resolvedOutcome.resolved && resolvedOutcome.resolved.account_name) {
        accountName = resolvedOutcome.resolved.account_name;
      }
    } else {
      const netErr: any = resolvedOutcome.err;
      const errMsg = netErr?.message || "";
      if (isTerminalBankAccountError(errMsg)) {
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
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

    // Dynamic Gateway Payout Fee + Paayh Platform Fee (user bears ALL charges; zero cost to Paayh)
    const activeGateway = PayoutProvider.getActiveGateway();
    const koraTransferFee = PayoutProvider.calculateTransferFee(
      withdrawAmount,
      activeGateway
    );
    const paayhFeeSpec = getPaayhPlatformFee((user as any).country);
    const paayhPlatformFee = paayhFeeSpec.amountNgn;
    const WITHDRAWAL_TRANSFER_FEE = Number((koraTransferFee + paayhPlatformFee).toFixed(2));
    const netDisbursementAmount = Number(
      Math.max(0, withdrawAmount - WITHDRAWAL_TRANSFER_FEE).toFixed(2)
    );
    if (netDisbursementAmount < KORA_MIN_PAYOUT_NGN) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error:
            netDisbursementAmount <= 0
              ? `Withdrawal amount must exceed the ₦${WITHDRAWAL_TRANSFER_FEE.toFixed(2)} total fee (₦${koraTransferFee.toFixed(2)} Kora + ₦${paayhPlatformFee.toFixed(2)} Paayh).`
              : `Net payout amount after ₦${WITHDRAWAL_TRANSFER_FEE.toFixed(2)} total fee (₦${koraTransferFee.toFixed(2)} Kora + ₦${paayhPlatformFee.toFixed(2)} Paayh) must be at least ₦${KORA_MIN_PAYOUT_NGN.toLocaleString("en-NG")} (minimum gross withdrawal: ₦${Math.ceil(KORA_MIN_PAYOUT_NGN + WITHDRAWAL_TRANSFER_FEE).toLocaleString("en-NG")}).`,
        },
        { status: 400 }
      );
    }

    if (netDisbursementAmount > KORA_MAX_PAYOUT_NGN) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        {
          error: `Net payout amount cannot exceed ₦${KORA_MAX_PAYOUT_NGN.toLocaleString("en-NG")} per transfer.`,
        },
        { status: 400 }
      );
    }

    // Deterministic unique transaction reference from per-submission idempotency key.
    // When Redis is in quota fallback, also hash `effectiveIdemToken` (15s deterministic window)
    // so Postgres `wallet_atomic_ops` catches duplicate clicks even if the client omitted a key.
    const useDeterministicAutoRef =
      !suppliedIdempotencyKey &&
      typeof isRedisQuotaFallbackActive === "function" &&
      isRedisQuotaFallbackActive();
    reference = suppliedIdempotencyKey
      ? `trsf_${crypto.createHash("sha256").update(`${emailLower}:${suppliedIdempotencyKey}`).digest("hex").slice(0, 24)}`
      : useDeterministicAutoRef
      ? `trsf_auto_${crypto.createHash("sha256").update(`${emailLower}:${effectiveIdemToken}`).digest("hex").slice(0, 24)}`
      : `trsf_${Date.now()}_${crypto.randomUUID().replace(/-/g, "").substring(0, 12)}`;

    // 2b. Authoritative Pre-Debit Security Gate (BEFORE deduct_wallet_atomic)
    const nowIso = new Date().toISOString();
    let clearanceTicket: string | undefined;
    let securityMeta: Record<string, any> = {
      security_status: shouldQueue ? "pending_recon" : "cleared",
      last_dispatch_reference: reference,
    };

    if (gateMod && typeof gateMod.evaluateWithdrawalSecurityGate === "function") {
      const gateResult = await gateMod.evaluateWithdrawalSecurityGate({
        source: "web_initiate",
        mode: "initiate",
        reference,
        userEmail: emailLower,
        grossAmount: withdrawAmount,
        netAmount: netDisbursementAmount,
        bankCode,
        accountLast4,
        accountNumber,
        isNewBank: isNewBankAccount,
        deferredVerify: shouldQueue,
        ip: clientIp,
        userAgent: req.headers.get("user-agent") || "",
        headers: req.headers,
      });

      if (gateResult.decision === "block") {
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
        return NextResponse.json(
          {
            error:
              "This withdrawal request could not be completed due to security checks. Please contact support if you need assistance.",
            code: gateResult.code || "SECURITY_GATE_BLOCKED",
          },
          { status: 403 }
        );
      }

      if (gateResult.decision === "hold_review") {
        shouldQueue = true;
        queueReason = "Held for security review";
        securityMeta = {
          security_status: "hold_review",
          security_reasons: Array.isArray(gateResult.reasons) ? gateResult.reasons : [],
          risk_score: Number(gateResult.riskScore ?? 0),
          queued_at: nowIso,
          last_dispatch_reference: reference,
        };
      } else {
        clearanceTicket = gateResult.clearanceTicket;
        securityMeta = {
          security_status: "cleared",
          security_reasons: Array.isArray(gateResult.reasons) ? gateResult.reasons : [],
          risk_score: Number(gateResult.riskScore ?? 0),
          last_dispatch_reference: reference,
        };
      }
    } else if (isProdStrict) {
      await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
      return NextResponse.json(
        { error: "Security verification temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }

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
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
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
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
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
        await releaseWithdrawalIdempotency(l1IdempotencyKey, redisIdempotencyKey);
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

    // Encrypt accountNumber in place (enc:v2:) and never persist plaintext phone in payments.metadata
    const encryptedAccountNumber = await encryptAccountNumberForLedger(accountNumber);
    const phoneLast4 = inputDigits.slice(-4);

    // Compute chained server-side HMAC-SHA-256 ledger seal (secret lives only on Render/Edge);
    // persist to append-only ledger_hmac_seals ONLY after payments.insert succeeds so no orphan seals exist.
    let sealMeta: Record<string, any> = {};
    let preparedLedgerSeal: any = null;
    try {
      const { computeChainedWithdrawalSeal } = await import("@/lib/security/ledgerSeal");
      preparedLedgerSeal = await computeChainedWithdrawalSeal({
        reference,
        userEmail: emailLower,
        opType: "withdrawal",
        grossAmountNgn: withdrawAmount,
        netAmountNgn: netDisbursementAmount,
        totalFeeNgn: WITHDRAWAL_TRANSFER_FEE,
        bankCode,
        accountLast4,
      });
      if (preparedLedgerSeal) {
        sealMeta = {
          hmac_seal: preparedLedgerSeal.rowHash,
          hmac_prev_hash: preparedLedgerSeal.prevHash,
          hmac_seal_version: preparedLedgerSeal.sealVersion,
        };
      }
    } catch {
      // Never block withdrawal if seal helper fails in degraded dev/test mode
    }

    // Record processing withdrawal in payments ledger
    const paymentMetadata: Record<string, any> = {
      bankCode,
      bankName,
      accountNumber: encryptedAccountNumber,
      account_last4: accountLast4,
      accountName,
      phone_verified: true,
      phone_last4: phoneLast4,
      provider: activeGateway,
      kora_fee: koraTransferFee,
      paayh_fee: paayhPlatformFee,
      paayh_fee_currency: paayhFeeSpec.currency,
      fee: WITHDRAWAL_TRANSFER_FEE,
      net_amount: netDisbursementAmount,
      fee_bearer: "user",
      idempotency_key: suppliedIdempotencyKey || effectiveIdemToken,
      last_dispatch_reference: reference,
      ...sealMeta,
      ...securityMeta,
    };

    const { error: paymentInsertErr } = await supabaseAdmin.from("payments").insert({
      user_email: emailLower,
      reference,
      amount: withdrawAmount,
      status: shouldQueue ? "queued" : "processing",
      type: "withdrawal",
      description: `Withdrawal to ${bankName} (••••${accountLast4})`,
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

    if (preparedLedgerSeal) {
      try {
        const { persistWithdrawalLedgerSeal } = await import("@/lib/security/ledgerSeal");
        await persistWithdrawalLedgerSeal(preparedLedgerSeal);
      } catch {
        // Non-blocking if ledger_hmac_seals table is not yet migrated
      }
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
      clearanceTicket,
      securityMeta,
      deferredVerification: shouldQueue,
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
    await releaseWithdrawalMutex(email, l1MutexAcquired, redisMutexKey, redisMutexToken);
  }
}
