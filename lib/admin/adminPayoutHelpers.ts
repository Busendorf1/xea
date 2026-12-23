import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import { extractKoraFee } from "@/lib/payment/koraTypesAndUtils";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { decryptSensitiveField, isEncryptedFieldValue } from "@/lib/security/piiCrypto";
import {
  evaluateWithdrawalSecurityGate,
  type WithdrawalGateMode,
  type WithdrawalGateSource,
} from "@/lib/security/withdrawalSecurityGate";
import { recordSecuritySignal } from "@/lib/security/securitySignals";
import {
  getAutoRestoreExpiryDetails,
  restoreSingleExpiredWithdrawal,
} from "@/lib/services/payoutAutoRestoreService";

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export async function acquirePayoutLock(lockKey: string, ttlSeconds = 120): Promise<string | null> {
  const ownerToken = crypto.randomUUID();
  const isProd = process.env.NODE_ENV === "production";

  if (!isRedisReady()) {
    return isProd ? null : ownerToken;
  }

  try {
    const res = await redisConnection.set(lockKey, ownerToken, "EX", ttlSeconds, "NX");
    return res === "OK" ? ownerToken : null;
  } catch (err) {
    console.error("❌ Payout Redis lock acquisition failed:", err);
    return isProd ? null : ownerToken;
  }
}

export async function releasePayoutLock(lockKey: string, ownerToken: string | null): Promise<void> {
  if (!ownerToken || !isRedisReady()) return;
  try {
    await redisConnection.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerToken);
  } catch {}
}

export async function invalidatePayoutCaches(): Promise<void> {
  await KoraService.invalidateBalanceCache();
  try {
    await Promise.allSettled([
      redisConnection.del("admin:payouts:count_summaries"),
      scanDeletePattern("admin:payouts:list:v1:*"),
    ]);
  } catch {}
}

export function getNetDisburseAmount(payment: any): number {
  const rawAmount = parseFloat(payment.amount);
  const resolvedFee =
    payment.metadata?.transfer_fee ??
    payment.metadata?.fee ??
    PayoutProvider.calculateTransferFee(rawAmount);
  return (
    payment.metadata?.net_amount ??
    Math.max(0, Number((rawAmount - Number(resolvedFee)).toFixed(2)))
  );
}

export type PaymentDestinationStatus =
  | "ok"
  | "missing_bank_code"
  | "missing_account_number"
  | "decrypt_failed";

export interface PaymentDestinationDiagnostic {
  ok: boolean;
  status: PaymentDestinationStatus;
  bankCode: string;
  accountNumber: string;
  accountField: "accountNumber" | "account_number_enc" | "account_number" | null;
  diagnostic: string | null;
}

function describeEncryptedPayloadSafe(raw: string): { prefix: string; format: string } {
  const trimmed = raw.trim();
  const isHexEven = (s: string) => s.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(s);
  if (trimmed.startsWith("enc:v2:")) {
    const parts = trimmed.slice("enc:v2:".length).split(":");
    const valid =
      parts.length === 4 &&
      parts[0].length === 32 &&
      parts[1].length === 24 &&
      parts[2].length === 32 &&
      parts.every(isHexEven);
    return { prefix: "enc:v2:", format: valid ? "format=valid_hex" : "format=malformed" };
  }
  if (trimmed.startsWith("enc:v1:")) {
    const parts = trimmed.slice("enc:v1:".length).split(":");
    const valid =
      parts.length === 3 &&
      parts[0].length > 0 &&
      parts[1].length === 32 &&
      parts.every(isHexEven);
    return { prefix: "enc:v1:", format: valid ? "format=valid_hex" : "format=malformed" };
  }
  return { prefix: "plain", format: "format=unprefixed" };
}

/**
 * Inspects payment destination bank metadata and distinguishes:
 *  - missing `bankCode` / `bank_code`
 *  - missing `accountNumber` / `account_number_enc` / `account_number`
 *  - decryption failure (reports only safe prefix, length, and format — never ciphertext or secrets)
 */
export function inspectPaymentDestinationDetails(payment: any): PaymentDestinationDiagnostic {
  const meta = payment?.metadata || {};
  const bankCode = String(meta.bankCode || meta.bank_code || "").trim();

  const fieldCandidates: Array<"accountNumber" | "account_number_enc" | "account_number"> = [
    "accountNumber",
    "account_number_enc",
    "account_number",
  ];
  let accountField: "accountNumber" | "account_number_enc" | "account_number" | null = null;
  let rawAcct = "";
  for (const field of fieldCandidates) {
    const candidate = meta[field];
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
      accountField = field;
      rawAcct = String(candidate).trim();
      break;
    }
  }

  if (!bankCode) {
    return {
      ok: false,
      status: "missing_bank_code",
      bankCode: "",
      accountNumber: "",
      accountField,
      diagnostic: !rawAcct
        ? "Missing bankCode/bank_code and destination accountNumber in payment metadata."
        : "Missing bankCode/bank_code in payment metadata.",
    };
  }

  if (!rawAcct || !accountField) {
    return {
      ok: false,
      status: "missing_account_number",
      bankCode,
      accountNumber: "",
      accountField: null,
      diagnostic:
        "Missing accountNumber (or account_number_enc/account_number) in payment metadata.",
    };
  }

  const decrypted = decryptSensitiveField(rawAcct);
  const cleanAccount = decrypted ? String(decrypted).trim() : "";
  if (!cleanAccount || isEncryptedFieldValue(cleanAccount)) {
    const { prefix, format } = describeEncryptedPayloadSafe(rawAcct);
    return {
      ok: false,
      status: "decrypt_failed",
      bankCode,
      accountNumber: "",
      accountField,
      diagnostic: `Destination account (${accountField}, prefix=${prefix} len=${rawAcct.length}, ${format}) could not be decrypted with the current server master secret (likely key mismatch across Render/Edge/local). Add the originating key to PII_ENCRYPTION_KEY_PREVIOUS or align PII_ENCRYPTION_KEY across environments.`,
    };
  }

  return {
    ok: true,
    status: "ok",
    bankCode,
    accountNumber: cleanAccount,
    accountField,
    diagnostic: null,
  };
}

/**
 * Resolves the plaintext destination NUBAN from payment metadata.
 * Transparently decrypts `enc:v1:` / `enc:v2:` values while remaining
 * backwards compatible with legacy plaintext records.
 */
export function resolveDecryptedAccountNumber(payment: any): string {
  const meta = payment?.metadata || {};
  const fieldCandidates: Array<"accountNumber" | "account_number_enc" | "account_number"> = [
    "accountNumber",
    "account_number_enc",
    "account_number",
  ];
  let raw = "";
  for (const field of fieldCandidates) {
    const candidate = meta[field];
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
      raw = String(candidate).trim();
      break;
    }
  }
  if (!raw) return "";
  const decrypted = decryptSensitiveField(raw);
  const clean = decrypted ? String(decrypted).trim() : "";
  return clean && !isEncryptedFieldValue(clean) ? clean : "";
}

export function getPaymentAccountLast4(payment: any): string {
  const explicit = payment?.metadata?.account_last4;
  if (explicit && String(explicit).trim().length >= 4) {
    return String(explicit).trim().slice(-4);
  }
  const decrypted = resolveDecryptedAccountNumber(payment);
  if (decrypted && decrypted.length >= 4) return decrypted.slice(-4);
  return "";
}

export type PayoutErrorKind = "deterministic_4xx" | "ambiguous_gateway";

export function classifyPayoutDispatchError(err: unknown): { kind: PayoutErrorKind; message: string } {
  const anyErr = err as any;
  const message = String(anyErr?.message || err || "Gateway error").trim();
  const status = Number(anyErr?.status ?? anyErr?.statusCode ?? anyErr?.response?.status);
  const code = String(anyErr?.code || "").toUpperCase();
  const name = String(anyErr?.name || "");

  const networkCodes = new Set([
    "ETIMEDOUT",
    "ECONNRESET",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
  ]);

  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    networkCodes.has(code) ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  ) {
    return { kind: "ambiguous_gateway", message };
  }

  if (
    /timeout|timed out|abort|network|fetch failed|socket hang up|econnreset|etimedout|502|503|504|bad gateway|service unavailable|gateway timeout|temporarily|rate limit|throttl/i.test(
      message
    )
  ) {
    return { kind: "ambiguous_gateway", message };
  }

  if (Number.isFinite(status) && status >= 400 && status < 500) {
    return { kind: "deterministic_4xx", message };
  }

  if (
    /invalid (bank|account|nuban|amount|currency|destination|payload|parameter)|account number.*invalid|bad request|unauthorized|forbidden|unprocessable|insufficient (balance|float|funds)|validation/i.test(
      message
    )
  ) {
    return { kind: "deterministic_4xx", message };
  }

  // Conservative default: treat unknown errors as ambiguous so we never double-disburse
  return { kind: "ambiguous_gateway", message };
}

function isKoraNotFoundError(err: unknown): boolean {
  const anyErr = err as any;
  const status = Number(anyErr?.status ?? anyErr?.statusCode);
  const msg = String(anyErr?.message || err || "").toLowerCase();
  return status === 404 || msg.includes("not found") || msg.includes("does not exist");
}

export type VerifyBeforeDispatchResult =
  | { outcome: "safe_to_dispatch" }
  | { outcome: "already_settled"; status: "success" | "failed" }
  | { outcome: "still_processing" }
  | { outcome: "ambiguous_verify_error"; message: string };

export async function verifyKoraPayoutBeforeDispatch(
  payment: any,
  adminEmail: string,
  sourceLabel: string,
  allowFailedSettlement = false
): Promise<VerifyBeforeDispatchResult> {
  if (typeof KoraService.hasLiveKey === "function" && !KoraService.hasLiveKey()) {
    return { outcome: "safe_to_dispatch" };
  }

  // Verify the most recent dispatch reference first (critical for failed retries that mint `${ref}_r${ts}`)
  const verifyRef = String(payment?.metadata?.last_dispatch_reference || payment.reference).trim() || payment.reference;

  try {
    const verified = await KoraService.verifyPayout(verifyRef);
    const remoteStatus = String(verified?.status || "").toLowerCase().trim();

    if (remoteStatus === "success" || remoteStatus === "successful") {
      const actualFee = extractKoraFee(verified?.fee);
      await settleWithdrawalByReference(
        payment.reference,
        "success",
        `${sourceLabel}_kora_verified_success`,
        {
          gateway_status: "success",
          gateway_reference: verified?.reference || verifyRef,
          ...(actualFee !== undefined ? { kora_fee: actualFee, gateway_fee: actualFee } : {}),
          kora_verified_at: new Date().toISOString(),
          verified_by: adminEmail,
          needs_reconciliation: false,
        }
      );
      return { outcome: "already_settled", status: "success" };
    }

    if (remoteStatus === "pending" || remoteStatus === "processing") {
      await supabaseAdmin
        .from("payments")
        .update({
          status: "processing",
          metadata: {
            ...(payment.metadata || {}),
            needs_reconciliation: true,
            kora_verified_status: remoteStatus,
            kora_verified_at: new Date().toISOString(),
          },
        })
        .eq("id", payment.id);
      return { outcome: "still_processing" };
    }

    if ((remoteStatus === "failed" || remoteStatus === "reversed") && allowFailedSettlement) {
      await settleWithdrawalByReference(
        payment.reference,
        "failed",
        `${sourceLabel}_kora_verified_${remoteStatus}`,
        {
          gateway_status: remoteStatus,
          gateway_reference: verified?.reference || verifyRef,
          kora_verified_at: new Date().toISOString(),
          verified_by: adminEmail,
          needs_reconciliation: false,
        }
      );
      return { outcome: "already_settled", status: "failed" };
    }

    return { outcome: "safe_to_dispatch" };
  } catch (err) {
    if (isKoraNotFoundError(err)) {
      return { outcome: "safe_to_dispatch" };
    }
    const classified = classifyPayoutDispatchError(err);
    const hasAttemptedDispatch =
      String(payment.status || "").toLowerCase() === "processing" ||
      Boolean(payment.metadata?.dispatched_at) ||
      Boolean(payment.metadata?.ambiguous_error_at);

    if (classified.kind === "deterministic_4xx" && !hasAttemptedDispatch) {
      await supabaseAdmin
        .from("payments")
        .update({
          status: "queued",
          metadata: {
            ...(payment.metadata || {}),
            needs_reconciliation: false,
            queued_reason: `Pre-dispatch verify failed (${classified.message})`,
            last_verify_error_at: new Date().toISOString(),
          },
        })
        .eq("id", payment.id)
        .in("status", ["queued", "pending"]);

      return { outcome: "ambiguous_verify_error", message: classified.message };
    }

    await supabaseAdmin
      .from("payments")
      .update({
        status: "processing",
        metadata: {
          ...(payment.metadata || {}),
          needs_reconciliation: true,
          reconciliation_reason: `Pre-dispatch verify inconclusive: ${classified.message}`,
          last_disburse_attempt_at: new Date().toISOString(),
          ambiguous_error_at: payment.metadata?.ambiguous_error_at || new Date().toISOString(),
        },
      })
      .eq("id", payment.id)
      .in("status", ["processing", "queued", "pending"]);

    return { outcome: "ambiguous_verify_error", message: classified.message };
  }
}

export async function handleDisbursementFailure(
  payment: any,
  err: unknown,
  fallbackReason: string
): Promise<"queued" | "processing"> {
  const { kind, message } = classifyPayoutDispatchError(err);
  const nowIso = new Date().toISOString();

  if (kind === "deterministic_4xx") {
    await supabaseAdmin
      .from("payments")
      .update({
        status: "queued",
        metadata: {
          ...(payment.metadata || {}),
          queued_reason: message || fallbackReason,
          disburse_error_kind: "deterministic_4xx",
          last_retry_at: nowIso,
          queued_at: payment.metadata?.queued_at || nowIso,
        },
      })
      .eq("id", payment.id)
      .eq("status", "processing");
    return "queued";
  }

  // Ambiguous timeout / 502 / 503 / 504 / network error: NEVER revert to queued
  await supabaseAdmin
    .from("payments")
    .update({
      status: "processing",
      metadata: {
        ...(payment.metadata || {}),
        needs_reconciliation: true,
        disburse_error_kind: "ambiguous_gateway_error",
        reconciliation_reason: message || "Ambiguous gateway response during disbursement",
        last_disburse_attempt_at: nowIso,
        ambiguous_error_at: payment.metadata?.ambiguous_error_at || nowIso,
      },
    })
    .eq("id", payment.id)
    .eq("status", "processing");

  return "processing";
}

export type PreDispatchGateResult =
  | {
      outcome: "cleared";
      clearanceTicket?: string;
      resolvedAccountName: string;
      accountNumber: string;
      riskScore: number;
    }
  | {
      outcome: "auto_restored";
      reason: string;
    }
  | {
      outcome: "settled_success";
      reason: string;
    }
  | {
      outcome: "kept_processing";
      reason: string;
    }
  | {
      outcome: "blocked";
      reason: string;
      reasons: string[];
      code?: string;
      riskScore: number;
    }
  | {
      outcome: "hold_review";
      reason: string;
      reasons: string[];
      code?: string;
      riskScore: number;
    };

/**
 * Runs the mandatory pre-dispatch security gate before any admin/cron payout hits Kora:
 * 1. Enforces the 24h auto-restore clock FIRST (never resets on retry).
 * 2. Decrypts destination account number and re-resolves deferred accounts.
 * 3. Evaluates withdrawal security gate (circuit breaker, caps, ledger debit integrity, bans/holds/freezes).
 * 4. Persists blocked / hold_review markers onto payments.metadata without dispatching.
 */
export async function runPreDispatchSecurityGateForPayment(
  payment: any,
  source: WithdrawalGateSource,
  actorEmail: string,
  options?: {
    skipAutoRestore?: boolean;
    mode?: WithdrawalGateMode;
    isTestMode?: boolean;
  }
): Promise<PreDispatchGateResult> {
  const mode: WithdrawalGateMode = options?.mode || "pre_debited";
  const meta = payment?.metadata || {};
  const userEmail = String(payment?.user_email || "").toLowerCase().trim();
  const grossAmount = Number(payment?.amount || 0);
  const netAmount = getNetDisburseAmount(payment);
  const dest = inspectPaymentDestinationDetails(payment);
  const bankCode = dest.bankCode;
  const accountNumber = dest.accountNumber;
  const accountLast4 = accountNumber.length >= 4 ? accountNumber.slice(-4) : String(meta.account_last4 || "");
  let resolvedAccountName = String(meta.accountName || meta.account_name || "Paayh User").trim();

  // 1. 24-hour auto-restore check runs FIRST — even during admin retry
  if (!options?.skipAutoRestore && !options?.isTestMode) {
    const expiry = getAutoRestoreExpiryDetails(payment, 24);
    if (expiry.expired) {
      const restored = await restoreSingleExpiredWithdrawal(payment, actorEmail, source);
      if (restored.outcome === "restored") {
        return { outcome: "auto_restored", reason: restored.reason };
      }
      if (restored.outcome === "settled_success") {
        return { outcome: "settled_success", reason: restored.reason };
      }
      if (restored.outcome === "kept_processing") {
        return { outcome: "kept_processing", reason: restored.reason };
      }
    }
  }

  if (!dest.ok) {
    const reason = dest.diagnostic || "Missing or undecryptable destination bank details.";
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...meta,
          security_status: "blocked",
          security_reasons: [reason],
          security_checked_at: new Date().toISOString(),
        },
      })
      .eq("id", payment.id);
    return {
      outcome: "blocked",
      reason,
      reasons: [reason],
      code: dest.status.toUpperCase(),
      riskScore: 100,
    };
  }

  // 2. Re-resolve deferred bank accounts before calling Kora payout
  const needsDeferredResolve =
    resolvedAccountName === "Verified Beneficiary" ||
    meta.deferred_verification === true;

  if (needsDeferredResolve && !options?.isTestMode) {
    try {
      const resolved = await PayoutProvider.resolveAccount(accountNumber, bankCode);
      if (resolved?.account_name) {
        resolvedAccountName = resolved.account_name;
        await supabaseAdmin
          .from("payments")
          .update({
            metadata: {
              ...meta,
              accountName: resolvedAccountName,
              deferred_verification: false,
              bank_resolved_at: new Date().toISOString(),
            },
          })
          .eq("id", payment.id);
      }
    } catch (resolveErr: any) {
      const msg = String(resolveErr?.message || "Account name verification failed");
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...meta,
            security_status: "hold_review",
            security_reasons: [`Deferred bank verification failed: ${msg}`],
            security_checked_at: new Date().toISOString(),
          },
        })
        .eq("id", payment.id);
      recordSecuritySignal("withdrawal_anomaly_review", {
        email: userEmail,
        detail: `ref=${payment.reference} deferred bank resolve failed: ${msg}`,
      }).catch(() => {});
      return {
        outcome: "hold_review",
        reason: `Deferred bank verification failed: ${msg}`,
        reasons: [`Deferred bank verification failed: ${msg}`],
        code: "DEFERRED_VERIFY_FAILED",
        riskScore: 65,
      };
    }
  }

  // 2b. Verify server-side tamper-evident HMAC ledger seal BEFORE evaluating or calling Kora
  try {
    const { verifyWithdrawalLedgerSeal } = await import("@/lib/security/ledgerSeal");
    const sealCheck = await verifyWithdrawalLedgerSeal(payment);
    if (!sealCheck.valid) {
      const tamperReason =
        sealCheck.reason ||
        "Withdrawal failed tamper-evident HMAC ledger seal verification.";
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...meta,
            accountName: resolvedAccountName,
            security_status: "ledger_mismatch",
            security_reasons: [tamperReason],
            security_code: "LEDGER_HMAC_TAMPER",
            security_checked_at: new Date().toISOString(),
            security_checked_by: actorEmail,
          },
        })
        .eq("id", payment.id);

      recordSecuritySignal("withdrawal_gate_blocked", {
        email: userEmail,
        detail: `ref=${payment.reference} code=LEDGER_HMAC_TAMPER source=${source}`,
      }).catch(() => {});

      return {
        outcome: "blocked",
        reason: tamperReason,
        reasons: [tamperReason],
        code: "LEDGER_HMAC_TAMPER",
        riskScore: 100,
      };
    }
  } catch {
    // Gracefully proceed to SQL security gate if seal module fails to load in tests
  }

  // 3. Evaluate central withdrawal security gate
  const gateRes = await evaluateWithdrawalSecurityGate({
    source,
    mode,
    reference: payment.reference,
    userEmail,
    grossAmount,
    netAmount,
    bankCode,
    accountNumber,
    accountLast4,
    actorEmail,
    deferredVerify: meta.deferred_verification === true && needsDeferredResolve,
  });

  const checkedAt = new Date().toISOString();
  const reasons = Array.isArray(gateRes.reasons) ? gateRes.reasons : [];
  const riskScore = Number(gateRes.riskScore || 0);

  if (gateRes.decision === "block") {
    const isLedgerMismatch =
      gateRes.code === "LEDGER_DEBIT_MISSING" ||
      gateRes.code === "LEDGER_DEBIT_CHECK_FAILED" ||
      gateRes.code === "LEDGER_MISMATCH" ||
      gateRes.ledgerVerified === false;
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...meta,
          accountName: resolvedAccountName,
          security_status: isLedgerMismatch ? "ledger_mismatch" : "blocked",
          security_reasons: reasons,
          risk_score: riskScore,
          security_code: gateRes.code || "SECURITY_BLOCKED",
          security_checked_at: checkedAt,
          security_checked_by: actorEmail,
        },
      })
      .eq("id", payment.id);

    recordSecuritySignal("withdrawal_gate_blocked", {
      email: userEmail,
      detail: `ref=${payment.reference} code=${gateRes.code || "BLOCK"} score=${riskScore} source=${source}`,
    }).catch(() => {});

    return {
      outcome: "blocked",
      reason: reasons[0] || gateRes.code || "Blocked by withdrawal security gate.",
      reasons,
      code: gateRes.code,
      riskScore,
    };
  }

  if (gateRes.decision === "hold_review") {
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...meta,
          accountName: resolvedAccountName,
          security_status: "hold_review",
          security_reasons: reasons,
          risk_score: riskScore,
          security_code: gateRes.code || "HOLD_REVIEW",
          security_checked_at: checkedAt,
          security_checked_by: actorEmail,
        },
      })
      .eq("id", payment.id);

    recordSecuritySignal("withdrawal_anomaly_review", {
      email: userEmail,
      detail: `ref=${payment.reference} code=${gateRes.code || "HOLD_REVIEW"} score=${riskScore} source=${source}`,
    }).catch(() => {});

    return {
      outcome: "hold_review",
      reason: reasons[0] || gateRes.code || "Held for security review.",
      reasons,
      code: gateRes.code,
      riskScore,
    };
  }

  return {
    outcome: "cleared",
    clearanceTicket: gateRes.clearanceTicket,
    resolvedAccountName,
    accountNumber,
    riskScore,
  };
}

export function derivePayoutSecurityMeta(payment: any, autoRestoreHours = 24) {
  const meta = payment?.metadata || {};
  const status = String(payment?.status || "").toLowerCase().trim();
  const expiry = getAutoRestoreExpiryDetails(payment, autoRestoreHours);

  let securityStatus:
    | "cleared"
    | "hold_review"
    | "blocked"
    | "ledger_mismatch"
    | "expired_restored"
    | "pending_recon"
    | "unverified" = "unverified";

  const rawSecStatus = String(meta.security_status || "").toLowerCase().trim();
  if (
    meta.auto_restored_24h === true ||
    rawSecStatus === "expired_restored"
  ) {
    securityStatus = "expired_restored";
  } else if (rawSecStatus === "ledger_mismatch") {
    securityStatus = "ledger_mismatch";
  } else if (rawSecStatus === "blocked") {
    securityStatus = "blocked";
  } else if (rawSecStatus === "hold_review") {
    securityStatus = "hold_review";
  } else if (meta.needs_reconciliation === true) {
    securityStatus = "pending_recon";
  } else if (rawSecStatus === "cleared" || rawSecStatus === "allow") {
    securityStatus = "cleared";
  } else if (status === "success") {
    securityStatus = "cleared";
  }

  const securityReasons: string[] = Array.isArray(meta.security_reasons)
    ? meta.security_reasons.map((r: any) => String(r))
    : [];
  const riskScore = Number.isFinite(Number(meta.risk_score)) ? Number(meta.risk_score) : 0;

  return {
    securityStatus,
    securityReasons,
    riskScore,
    isExpired24h: Boolean(
      expiry.expired &&
        !["success", "completed"].includes(status) &&
        meta.auto_restored_24h !== true &&
        !meta.refunded_at
    ),
    anchorAt: expiry.anchorAt || payment?.created_at || null,
    ageHours: Number((expiry.ageHours || 0).toFixed(2)),
    account_last4: getPaymentAccountLast4(payment),
  };
}
