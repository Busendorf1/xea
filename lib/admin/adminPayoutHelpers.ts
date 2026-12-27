import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { getPaayhPlatformFee } from "@/lib/utils/currency";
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

/**
 * Re-reads fresh `payments.metadata` before writing a metadata patch so stale
 * in-memory snapshots can never wipe `retry_deduct_reference`, `dispatched_at`,
 * `refunded_at`, `retry_refunded_at`, or claim fields written earlier in the flow.
 */
export async function mergeFreshPaymentMetadata(
  match: { id?: string; reference?: string },
  fallbackMeta: Record<string, any> | null | undefined,
  patch: Record<string, any>
): Promise<Record<string, any>> {
  const base = fallbackMeta && typeof fallbackMeta === "object" ? { ...fallbackMeta } : {};
  let fresh: Record<string, any> | null = null;
  try {
    const tbl: any = supabaseAdmin.from("payments");
    if (tbl && typeof tbl.select === "function") {
      let query: any = tbl.select("metadata");
      if (query && typeof query.eq === "function") {
        if (match.id) {
          query = query.eq("id", match.id);
        } else if (match.reference) {
          query = query.eq("reference", match.reference);
        } else {
          query = null;
        }
      }
      if (query && typeof query.maybeSingle === "function") {
        const { data, error } = await query.maybeSingle();
        if (!error && data?.metadata && typeof data.metadata === "object") {
          fresh = data.metadata as Record<string, any>;
        } else if (error) {
          console.warn("[adminPayoutHelpers] Failed to re-read fresh payment metadata:", {
            id: match.id,
            reference: match.reference,
            error: error.message || String(error),
          });
        }
      }
    }
  } catch {}

  const sanitizedPatch: Record<string, any> = {};
  if (patch && typeof patch === "object") {
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) sanitizedPatch[k] = v;
    }
  }

  const merged: Record<string, any> = fresh
    ? { ...base, ...fresh, ...sanitizedPatch }
    : { ...base, ...sanitizedPatch };
  if (fresh) {
    for (const key of [
      "retry_deduct_reference",
      "dispatched_at",
      "last_dispatch_reference",
      "refunded_at",
      "retry_refunded_at",
      "auto_restored_24h",
      "auto_restored_at",
      "needs_reconciliation",
      "security_status",
      "out_of_order_success_after_refund",
      "out_of_order_success_detected_at",
      "out_of_order_success_gateway_response",
      "reconciliation_reason",
      "pending_user_ledger_reconciliation",
      "cas_exhausted_at",
    ] as const) {
      if (fresh[key] !== undefined && fresh[key] !== null && patch[key] === undefined) {
        merged[key] = fresh[key];
      }
    }
  }
  return merged;
}

export function getNetDisburseAmount(payment: any): number {
  const rawAmount = parseFloat(payment.amount);
  const meta = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const explicitNet = meta.net_amount;
  if (explicitNet !== undefined && explicitNet !== null && String(explicitNet).trim() !== "") {
    const parsedNet = Number(explicitNet);
    if (Number.isFinite(parsedNet) && parsedNet >= 0) {
      return parsedNet;
    }
  }
  const parseFee = (v: unknown): number | null => {
    if (v === undefined || v === null || String(v).trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const explicitFee = parseFee(meta.fee);
  const explicitTransferFee = parseFee(meta.transfer_fee);
  const explicitKoraFee = parseFee(meta.kora_fee ?? meta.gateway_fee);
  const explicitPaayhFee = parseFee(meta.paayh_fee);
  const transferFeeIsKoraOnly =
    explicitFee === null &&
    explicitTransferFee !== null &&
    explicitKoraFee !== null &&
    explicitPaayhFee !== null &&
    explicitPaayhFee > 0 &&
    Math.abs(explicitTransferFee - explicitKoraFee) < 0.005;
  const resolvedFee =
    explicitFee !== null
      ? explicitFee
      : transferFeeIsKoraOnly
      ? Number((explicitTransferFee! + explicitPaayhFee!).toFixed(2))
      : explicitTransferFee !== null
      ? explicitTransferFee
      : (() => {
          const koraFee =
            explicitKoraFee ?? PayoutProvider.calculateTransferFee(rawAmount);
          const paayhFee =
            explicitPaayhFee ??
            getPaayhPlatformFee(meta.country || payment.country).amountNgn;
          return Number((koraFee + paayhFee).toFixed(2));
        })();
  return Math.max(0, Number((rawAmount - resolvedFee).toFixed(2)));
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
  | {
      outcome: "already_settled";
      status: "success" | "failed";
      outOfOrderSuccessAfterRefund?: boolean;
      needsReconciliation?: boolean;
      priorStatus?: string;
    }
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
      const settleRes = await settleWithdrawalByReference(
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
      if (settleRes && !settleRes.success) {
        return {
          outcome: "ambiguous_verify_error",
          message: settleRes.error || "Failed to settle verified successful payout",
        };
      }
      if (settleRes?.outOfOrderSuccessAfterRefund) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "verify_before_dispatch_out_of_order_success_after_refund",
            reference: payment.reference,
            source: sourceLabel,
            priorStatus: settleRes.status,
            needsReconciliation: true,
            timestamp: new Date().toISOString(),
          })
        );
        return {
          outcome: "already_settled",
          status: "failed",
          priorStatus: settleRes.status || "failed",
          outOfOrderSuccessAfterRefund: true,
          needsReconciliation: true,
        };
      }
      return { outcome: "already_settled", status: "success" };
    }

    if (remoteStatus === "pending" || remoteStatus === "processing") {
      const mergedMeta = await mergeFreshPaymentMetadata(
        { id: payment.id, reference: payment.reference },
        payment.metadata,
        {
          needs_reconciliation: true,
          kora_verified_status: remoteStatus,
          kora_verified_at: new Date().toISOString(),
        }
      );
      await supabaseAdmin
        .from("payments")
        .update({
          status: "processing",
          metadata: mergedMeta,
        })
        .eq("id", payment.id);
      return { outcome: "still_processing" };
    }

    if ((remoteStatus === "failed" || remoteStatus === "reversed") && allowFailedSettlement) {
      const nowIso = new Date().toISOString();
      const settleRes = await settleWithdrawalByReference(
        payment.reference,
        "failed",
        `${sourceLabel}_kora_verified_${remoteStatus}`,
        {
          gateway_status: remoteStatus,
          gateway_reference: verified?.reference || verifyRef,
          kora_verified_at: nowIso,
          verified_by: adminEmail,
          needs_reconciliation: false,
          refunded_at: nowIso,
          ...(payment?.metadata?.retry_deduct_reference ? { retry_refunded_at: nowIso } : {}),
        }
      );
      if (settleRes && !settleRes.success) {
        return {
          outcome: "ambiguous_verify_error",
          message: settleRes.error || `Failed to settle verified ${remoteStatus} payout`,
        };
      }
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
      const mergedMeta = await mergeFreshPaymentMetadata(
        { id: payment.id, reference: payment.reference },
        payment.metadata,
        {
          needs_reconciliation: false,
          queued_reason: `Pre-dispatch verify failed (${classified.message})`,
          last_verify_error_at: new Date().toISOString(),
        }
      );
      await supabaseAdmin
        .from("payments")
        .update({
          status: "queued",
          metadata: mergedMeta,
        })
        .eq("id", payment.id)
        .in("status", ["queued", "pending"]);

      return { outcome: "ambiguous_verify_error", message: classified.message };
    }

    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      payment.metadata,
      {
        needs_reconciliation: true,
        reconciliation_reason: `Pre-dispatch verify inconclusive: ${classified.message}`,
        last_disburse_attempt_at: new Date().toISOString(),
        ambiguous_error_at: payment.metadata?.ambiguous_error_at || new Date().toISOString(),
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        status: "processing",
        metadata: mergedMeta,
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
    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      payment.metadata,
      {
        queued_reason: message || fallbackReason,
        disburse_error_kind: "deterministic_4xx",
        last_retry_at: nowIso,
        queued_at: payment.metadata?.queued_at || nowIso,
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        status: "queued",
        metadata: mergedMeta,
      })
      .eq("id", payment.id)
      .eq("status", "processing");
    return "queued";
  }

  // Ambiguous timeout / 502 / 503 / 504 / network error: NEVER revert to queued
  const mergedMeta = await mergeFreshPaymentMetadata(
    { id: payment.id, reference: payment.reference },
    payment.metadata,
    {
      needs_reconciliation: true,
      disburse_error_kind: "ambiguous_gateway_error",
      reconciliation_reason: message || "Ambiguous gateway response during disbursement",
      last_disburse_attempt_at: nowIso,
      ambiguous_error_at: payment.metadata?.ambiguous_error_at || nowIso,
    }
  );
  await supabaseAdmin
    .from("payments")
    .update({
      status: "processing",
      metadata: mergedMeta,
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
    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      meta,
      {
        security_status: "blocked",
        security_reasons: [reason],
        security_checked_at: new Date().toISOString(),
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: mergedMeta,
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
  let currentMeta: Record<string, any> = { ...meta };
  const needsDeferredResolve =
    resolvedAccountName === "Verified Beneficiary" ||
    meta.deferred_verification === true;

  if (needsDeferredResolve && !options?.isTestMode) {
    try {
      const resolved = await PayoutProvider.resolveAccount(accountNumber, bankCode);
      if (resolved?.account_name) {
        resolvedAccountName = resolved.account_name;
        currentMeta = await mergeFreshPaymentMetadata(
          { id: payment.id, reference: payment.reference },
          currentMeta,
          {
            accountName: resolvedAccountName,
            deferred_verification: false,
            bank_resolved_at: new Date().toISOString(),
          }
        );
        await supabaseAdmin
          .from("payments")
          .update({
            metadata: currentMeta,
          })
          .eq("id", payment.id);
      }
    } catch (resolveErr: any) {
      const msg = String(resolveErr?.message || "Account name verification failed");
      const mergedMeta = await mergeFreshPaymentMetadata(
        { id: payment.id, reference: payment.reference },
        currentMeta,
        {
          security_status: "hold_review",
          security_reasons: [`Deferred bank verification failed: ${msg}`],
          security_checked_at: new Date().toISOString(),
        }
      );
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: mergedMeta,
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
      const mergedMeta = await mergeFreshPaymentMetadata(
        { id: payment.id, reference: payment.reference },
        currentMeta,
        {
          accountName: resolvedAccountName,
          security_status: "ledger_mismatch",
          security_reasons: [tamperReason],
          security_code: "LEDGER_HMAC_TAMPER",
          security_checked_at: new Date().toISOString(),
          security_checked_by: actorEmail,
        }
      );
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: mergedMeta,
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
  } catch (sealErr: any) {
    const errorReason = `Ledger HMAC seal verification error (fail-closed): ${String(
      sealErr?.message || sealErr || "unexpected error"
    )}`;
    console.error("[adminPayoutHelpers] CRITICAL: verifyWithdrawalLedgerSeal threw:", {
      reference: payment?.reference,
      source,
      error: sealErr?.message || String(sealErr),
    });
    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      currentMeta,
      {
        accountName: resolvedAccountName,
        security_status: "ledger_mismatch",
        security_reasons: [errorReason],
        security_code: "LEDGER_HMAC_CHECK_ERROR",
        security_checked_at: new Date().toISOString(),
        security_checked_by: actorEmail,
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: mergedMeta,
      })
      .eq("id", payment.id);

    recordSecuritySignal("withdrawal_gate_blocked", {
      email: userEmail,
      detail: `ref=${payment.reference} code=LEDGER_HMAC_CHECK_ERROR source=${source}`,
    }).catch(() => {});

    return {
      outcome: "blocked",
      reason: errorReason,
      reasons: [errorReason],
      code: "LEDGER_HMAC_CHECK_ERROR",
      riskScore: 100,
    };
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
    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      currentMeta,
      {
        accountName: resolvedAccountName,
        security_status: isLedgerMismatch ? "ledger_mismatch" : "blocked",
        security_reasons: reasons,
        risk_score: riskScore,
        security_code: gateRes.code || "SECURITY_BLOCKED",
        security_checked_at: checkedAt,
        security_checked_by: actorEmail,
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: mergedMeta,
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
    const mergedMeta = await mergeFreshPaymentMetadata(
      { id: payment.id, reference: payment.reference },
      currentMeta,
      {
        accountName: resolvedAccountName,
        security_status: "hold_review",
        security_reasons: reasons,
        risk_score: riskScore,
        security_code: gateRes.code || "HOLD_REVIEW",
        security_checked_at: checkedAt,
        security_checked_by: actorEmail,
      }
    );
    await supabaseAdmin
      .from("payments")
      .update({
        metadata: mergedMeta,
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
