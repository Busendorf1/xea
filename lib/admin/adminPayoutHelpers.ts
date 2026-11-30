import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";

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
    await redisConnection.del("admin:payouts:count_summaries");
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

  try {
    const verified = await KoraService.verifyPayout(payment.reference);
    const remoteStatus = String(verified?.status || "").toLowerCase().trim();

    if (remoteStatus === "success" || remoteStatus === "successful") {
      await settleWithdrawalByReference(
        payment.reference,
        "success",
        `${sourceLabel}_kora_verified_success`,
        {
          gateway_status: "success",
          gateway_reference: verified?.reference || payment.reference,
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
          gateway_reference: verified?.reference || payment.reference,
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
    await supabaseAdmin
      .from("payments")
      .update({
        status: "processing",
        metadata: {
          ...(payment.metadata || {}),
          needs_reconciliation: true,
          reconciliation_reason: `Pre-dispatch verify inconclusive: ${classified.message}`,
          last_disburse_attempt_at: new Date().toISOString(),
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

  if (kind === "deterministic_4xx") {
    await supabaseAdmin
      .from("payments")
      .update({
        status: "queued",
        metadata: {
          ...(payment.metadata || {}),
          queued_reason: message || fallbackReason,
          disburse_error_kind: "deterministic_4xx",
          last_retry_at: new Date().toISOString(),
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
        last_disburse_attempt_at: new Date().toISOString(),
      },
    })
    .eq("id", payment.id)
    .eq("status", "processing");

  return "processing";
}
