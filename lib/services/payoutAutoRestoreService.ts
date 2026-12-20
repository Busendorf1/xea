import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { KoraService } from "@/lib/payment/kora";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { isWithdrawalExpiredForAutoRestore } from "@/lib/security/withdrawalSecurityGate";
import { recordSecuritySignal } from "@/lib/security/securitySignals";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";

export type AutoRestoreOutcome =
  | "restored"
  | "settled_success"
  | "kept_processing"
  | "skipped_not_expired"
  | "skipped_already_settled"
  | "error";

export interface SingleAutoRestoreResult {
  reference: string;
  outcome: AutoRestoreOutcome;
  reason: string;
  restoredAmount?: number;
}

export interface AutoRestoreSweepResult {
  checkedCount: number;
  restoredCount: number;
  settledSuccessCount: number;
  keptProcessingCount: number;
  skippedCount: number;
  errorCount: number;
  restoredReferences: string[];
  details: SingleAutoRestoreResult[];
}

function isKoraNotFoundError(err: unknown): boolean {
  const anyErr = err as any;
  const status = Number(anyErr?.status ?? anyErr?.statusCode ?? anyErr?.response?.status);
  const msg = String(anyErr?.message || err || "").toLowerCase();
  return (
    status === 404 ||
    msg.includes("404") ||
    msg.includes("not found") ||
    msg.includes("does not exist")
  );
}

async function invalidatePayoutAndUserCaches(userEmail?: string): Promise<void> {
  const tasks: Promise<unknown>[] = [
    KoraService.invalidateBalanceCache?.().catch?.(() => {}) ?? Promise.resolve(),
  ];
  if (isRedisReady()) {
    tasks.push(redisConnection.del("admin:payouts:count_summaries").catch(() => {}));
  }
  const cleanEmail = String(userEmail || "").toLowerCase().trim();
  if (cleanEmail) {
    tasks.push(
      invalidateCachedProfile(cleanEmail).catch(() => {}),
      invalidateUserNotificationCaches(cleanEmail).catch(() => {})
    );
    if (isRedisReady()) {
      if (typeof (redisConnection as any).incr === "function") {
        tasks.push(redisConnection.incr(`statement:ver:${cleanEmail}`).catch(() => {}));
      }
      if (typeof (redisConnection as any).del === "function") {
        tasks.push(
          redisConnection
            .del(`statement:withdrawals:${cleanEmail}`, `statement:all:${cleanEmail}`)
            .catch(() => {})
        );
      }
    }
  }
  await Promise.all(tasks);
}

function hasAlreadyBeenRefundedOrSettled(payment: any): boolean {
  const meta = payment?.metadata || {};
  const status = String(payment?.status || "").toLowerCase().trim();
  if (status === "success" || status === "successful" || status === "completed") return true;
  if (meta.auto_restored_24h === true || Boolean(meta.auto_restored_at)) return true;
  if (Boolean(meta.refunded_at) || Boolean(meta.retry_refunded_at)) return true;
  if (String(meta.gateway_status || "").toLowerCase() === "success") return true;
  if (String(meta.security_status || "").toLowerCase() === "expired_restored") return true;
  return false;
}

async function hasUnrefundedWalletDebit(
  userEmail: string,
  deductRef: string
): Promise<{ checked: boolean; hasDeduct: boolean; hasRefund: boolean }> {
  try {
    const query = supabaseAdmin.from("wallet_atomic_ops");
    if (!query || typeof (query as any).select !== "function") {
      return { checked: false, hasDeduct: false, hasRefund: false };
    }
    const { data: ops, error } = await (query as any)
      .select("op_type")
      .eq("op_reference", deductRef)
      .eq("user_email", userEmail);
    if (error || !Array.isArray(ops)) {
      return { checked: false, hasDeduct: false, hasRefund: false };
    }
    const types = new Set(ops.map((o: any) => String(o?.op_type || "").toLowerCase()));
    return {
      checked: true,
      hasDeduct: types.has("deduct"),
      hasRefund: types.has("refund"),
    };
  } catch {
    return { checked: false, hasDeduct: false, hasRefund: false };
  }
}

async function verifyRemoteStatus(
  verifyRef: string
): Promise<
  | { state: "success"; gatewayRef?: string }
  | { state: "failed_or_missing"; reason: string; gatewayRef?: string }
  | { state: "in_flight"; reason: string }
> {
  if (typeof KoraService.hasLiveKey === "function" && !KoraService.hasLiveKey()) {
    return { state: "failed_or_missing", reason: "No live Kora key configured (never dispatched)" };
  }

  try {
    const verified = await KoraService.verifyPayout(verifyRef);
    const remoteStatus = String(verified?.status || "").toLowerCase().trim();
    if (remoteStatus === "success" || remoteStatus === "successful") {
      return { state: "success", gatewayRef: verified?.reference || verifyRef };
    }
    if (remoteStatus === "failed" || remoteStatus === "reversed") {
      return {
        state: "failed_or_missing",
        reason: `Kora confirmed ${remoteStatus}`,
        gatewayRef: verified?.reference || verifyRef,
      };
    }
    if (remoteStatus === "pending" || remoteStatus === "processing") {
      return {
        state: "in_flight",
        reason: `Kora reports payout is still ${remoteStatus}`,
      };
    }
    return {
      state: "in_flight",
      reason: `Kora returned unrecognized status "${remoteStatus || "unknown"}"`,
    };
  } catch (err: any) {
    if (isKoraNotFoundError(err)) {
      return {
        state: "failed_or_missing",
        reason: "Kora confirmed 404 (payout never dispatched)",
      };
    }
    return {
      state: "in_flight",
      reason: `Kora verification inconclusive: ${String(err?.message || err || "network error")}`,
    };
  }
}

async function insertAutoRestoreNotification(userEmail: string, grossAmount: number): Promise<void> {
  try {
    const formatted = grossAmount.toLocaleString("en-NG", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    await supabaseAdmin.from("notifications").insert({
      user_email: userEmail,
      title: "Withdrawal Expired - Balance Restored",
      message: `Your withdrawal of ₦${formatted} was not completed within 24 hours, so the full ₦${formatted} has been automatically restored to your wallet balance.`,
    });
  } catch {}
}

export interface AutoRestoreExpiryDetails {
  expired: boolean;
  anchorAt: string | null;
  ageHours: number;
}

/**
 * Computes authoritative expiry boolean via `isWithdrawalExpiredForAutoRestore`
 * alongside the earliest anchor timestamp and age in hours (never reset on retry).
 */
export function getAutoRestoreExpiryDetails(
  payment: {
    created_at?: string | null;
    metadata?: Record<string, any> | null;
  } | null | undefined,
  hours = 24,
  nowMs = Date.now()
): AutoRestoreExpiryDetails {
  const expired = isWithdrawalExpiredForAutoRestore(payment, hours, nowMs);
  if (!payment) return { expired: false, anchorAt: null, ageHours: 0 };

  const meta = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const primaryCandidates = [
    meta.failed_at,
    meta.queued_at,
    meta.ambiguous_error_at,
    payment.created_at,
  ];

  let earliestMs = Infinity;
  let anchorAt: string | null = null;
  for (const raw of primaryCandidates) {
    if (!raw) continue;
    const ms = Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > 0 && ms < earliestMs) {
      earliestMs = ms;
      anchorAt = new Date(ms).toISOString();
    }
  }

  if (!Number.isFinite(earliestMs) && meta.last_retry_at) {
    const ms = Date.parse(String(meta.last_retry_at));
    if (Number.isFinite(ms) && ms > 0) {
      earliestMs = ms;
      anchorAt = new Date(ms).toISOString();
    }
  }

  const ageHours = Number.isFinite(earliestMs) ? Math.max(0, (nowMs - earliestMs) / 3_600_000) : 0;
  return { expired, anchorAt, ageHours };
}

/**
 * Safely restores a single expired (>24h) withdrawal back to the user's wallet.
 *
 * SAFETY INVARIANTS:
 * - Never resets the 24h clock on admin retries (anchor is computed by isWithdrawalExpiredForAutoRestore).
 * - Never refunds an already-refunded or settled row.
 * - Never refunds an in-flight/ambiguous payout without verifying Kora via
 *   KoraService.verifyPayout(last_dispatch_reference || reference) first.
 *   If Kora confirms success -> settles as success. If pending/network error -> holds in processing.
 */
export async function restoreSingleExpiredWithdrawal(
  payment: any,
  actorEmail = "SYSTEM_AUTO_RESTORE",
  source = "auto_restore"
): Promise<SingleAutoRestoreResult> {
  const reference = String(payment?.reference || "").trim();
  if (!payment || !reference) {
    return { reference, outcome: "error", reason: "Missing payment record or reference." };
  }

  const status = String(payment.status || "").toLowerCase().trim();
  const meta = payment.metadata || {};
  const userEmail = String(payment.user_email || "").toLowerCase().trim();
  const grossAmount = Number(payment.amount || 0);

  if (hasAlreadyBeenRefundedOrSettled(payment)) {
    return {
      reference,
      outcome: "skipped_already_settled",
      reason: "Withdrawal already settled or refunded.",
    };
  }

  const expiry = getAutoRestoreExpiryDetails(payment, 24);
  if (!expiry.expired) {
    return {
      reference,
      outcome: "skipped_not_expired",
      reason: `Withdrawal has not yet exceeded 24h (${expiry.ageHours.toFixed(1)}h old).`,
    };
  }

  const nowIso = new Date().toISOString();
  const verifyRef = String(meta.last_dispatch_reference || reference).trim() || reference;
  const isAlreadyFailedRow = status === "failed" || status === "reversed";

  // Already-failed/reversed row recovery path: ONLY refund if settled_at & refunded_at are missing
  // AND wallet_atomic_ops confirms an un-refunded debit (prevents double-refunds!).
  if (isAlreadyFailedRow) {
    if (Boolean(meta.settled_at) && !meta.retry_deduct_reference) {
      return {
        reference,
        outcome: "skipped_already_settled",
        reason: "Failed withdrawal already has settlement timestamp.",
      };
    }

    const deductRef = String(meta.retry_deduct_reference || reference).trim();
    const debitState = await hasUnrefundedWalletDebit(userEmail, deductRef);
    if (!debitState.checked || !debitState.hasDeduct || debitState.hasRefund) {
      return {
        reference,
        outcome: "skipped_already_settled",
        reason: !debitState.checked
          ? "Could not verify wallet_atomic_ops debit state; skipping refund for safety."
          : debitState.hasRefund
            ? "Debit already refunded in wallet_atomic_ops."
            : "No un-refunded debit found in wallet_atomic_ops.",
      };
    }

    // Double-check Kora before refunding if there is any evidence of dispatch
    const mayHaveDispatched =
      Boolean(meta.dispatched_at) ||
      Boolean(meta.last_dispatch_reference) ||
      Boolean(meta.ambiguous_error_at) ||
      Boolean(meta.manual_admin_dispatched_at) ||
      Boolean(meta.admin_retried_at) ||
      Boolean(meta.admin_bulk_retried_at);

    if (mayHaveDispatched) {
      const koraCheck = await verifyRemoteStatus(verifyRef);
      if (koraCheck.state === "success") {
        await supabaseAdmin
          .from("payments")
          .update({
            status: "success",
            metadata: {
              ...meta,
              gateway_status: "success",
              gateway_reference: koraCheck.gatewayRef || verifyRef,
              kora_verified_at: nowIso,
              needs_reconciliation: false,
              auto_restore_checked_by: actorEmail,
              settled_at: nowIso,
            },
          })
          .eq("id", payment.id);
        await invalidatePayoutAndUserCaches(userEmail);
        return {
          reference,
          outcome: "settled_success",
          reason: "Kora confirmed failed-labeled withdrawal actually succeeded; marked success without refund.",
        };
      }
      if (koraCheck.state === "in_flight") {
        await supabaseAdmin
          .from("payments")
          .update({
            status: "processing",
            metadata: {
              ...meta,
              needs_reconciliation: true,
              reconciliation_reason: koraCheck.reason,
              kora_verified_at: nowIso,
              auto_restore_checked_by: actorEmail,
            },
          })
          .eq("id", payment.id);
        return {
          reference,
          outcome: "kept_processing",
          reason: koraCheck.reason,
        };
      }
    }

    const { data: refundRes, error: refundErr } = await supabaseAdmin.rpc("refund_wallet_atomic", {
      p_user_email: userEmail,
      p_amount: grossAmount,
      p_reason: "withdrawal_auto_restore_24h",
      p_reference: deductRef,
    });

    if (refundErr || !refundRes?.success) {
      return {
        reference,
        outcome: "error",
        reason: refundErr?.message || refundRes?.error || "Atomic refund RPC failed.",
      };
    }

    const alreadyRefundedInRpc = Boolean(refundRes.already_processed);
    await supabaseAdmin
      .from("payments")
      .update({
        status: "failed",
        metadata: {
          ...meta,
          auto_restored_24h: true,
          auto_restored_at: nowIso,
          refunded_at: meta.refunded_at || nowIso,
          ...(meta.retry_deduct_reference ? { retry_refunded_at: nowIso } : {}),
          security_status: "expired_restored",
          auto_restore_source: source,
          auto_restore_actor: actorEmail,
          needs_reconciliation: false,
          settled_at: meta.settled_at || nowIso,
        },
      })
      .eq("id", payment.id);

    if (!alreadyRefundedInRpc) {
      await insertAutoRestoreNotification(userEmail, grossAmount);
      recordSecuritySignal("withdrawal_auto_restored", {
        email: userEmail,
        detail: `ref=${reference} amount=₦${grossAmount} source=${source} actor=${actorEmail} (unrefunded failed row)`,
      }).catch(() => {});
    }

    await invalidatePayoutAndUserCaches(userEmail);
    return {
      reference,
      outcome: alreadyRefundedInRpc ? "skipped_already_settled" : "restored",
      reason: alreadyRefundedInRpc
        ? "wallet_atomic_ops already contained a refund for this debit."
        : "Un-refunded failed withdrawal (>24h) safely restored to wallet.",
      restoredAmount: alreadyRefundedInRpc ? 0 : grossAmount,
    };
  }

  // Only queued, pending, or processing rows can proceed through settleWithdrawalByReference
  if (!["queued", "pending", "processing"].includes(status)) {
    return {
      reference,
      outcome: "skipped_already_settled",
      reason: `Status "${status}" is not eligible for auto-restore.`,
    };
  }

  // ALWAYS verify Kora before refunding (checks last_dispatch_reference || reference)
  const koraCheck = await verifyRemoteStatus(verifyRef);
  if (koraCheck.state === "success") {
    await settleWithdrawalByReference(
      reference,
      "success",
      `${source}_kora_verified_success`,
      {
        gateway_status: "success",
        gateway_reference: koraCheck.gatewayRef || verifyRef,
        kora_verified_at: nowIso,
        verified_by: actorEmail,
        needs_reconciliation: false,
      }
    );
    await invalidatePayoutAndUserCaches(userEmail);
    return {
      reference,
      outcome: "settled_success",
      reason: "Kora confirmed withdrawal succeeded; settled as success (no refund).",
    };
  }

  if (koraCheck.state === "in_flight") {
    await supabaseAdmin
      .from("payments")
      .update({
        status: "processing",
        metadata: {
          ...meta,
          needs_reconciliation: true,
          reconciliation_reason: koraCheck.reason,
          kora_verified_at: nowIso,
          auto_restore_checked_by: actorEmail,
        },
      })
      .eq("id", payment.id)
      .in("status", ["processing", "queued", "pending"]);
    return {
      reference,
      outcome: "kept_processing",
      reason: koraCheck.reason,
    };
  }

  // Kora confirmed failed/reversed or 404 (never dispatched) — atomically refund full gross amount
  const extraMeta: Record<string, unknown> = {
    auto_restored_24h: true,
    auto_restored_at: nowIso,
    refunded_at: nowIso,
    security_status: "expired_restored",
    auto_restore_source: source,
    auto_restore_actor: actorEmail,
    auto_restore_reason: koraCheck.reason,
    kora_verified_at: nowIso,
    needs_reconciliation: false,
    ...(koraCheck.gatewayRef ? { gateway_reference: koraCheck.gatewayRef } : {}),
    ...(expiry.anchorAt ? { auto_restore_anchor_at: expiry.anchorAt } : {}),
  };

  const settlement = await settleWithdrawalByReference(
    reference,
    "failed",
    "auto_restored_after_24h",
    extraMeta
  );

  if (!settlement.success) {
    return {
      reference,
      outcome: "error",
      reason: settlement.error || "Failed to atomically settle expired withdrawal.",
    };
  }

  if (settlement.alreadySettled) {
    return {
      reference,
      outcome: "skipped_already_settled",
      reason: "Withdrawal was already settled concurrently.",
    };
  }

  recordSecuritySignal("withdrawal_auto_restored", {
    email: userEmail,
    detail: `ref=${reference} amount=₦${grossAmount} age=${expiry.ageHours.toFixed(1)}h source=${source} actor=${actorEmail}`,
  }).catch(() => {});

  await invalidatePayoutAndUserCaches(userEmail);

  return {
    reference,
    outcome: "restored",
    reason: `Automatically restored ₦${grossAmount.toLocaleString("en-NG")} after ${expiry.ageHours.toFixed(1)}h (${koraCheck.reason}).`,
    restoredAmount: grossAmount,
  };
}

/**
 * Sweeps queued, pending, processing, and potentially un-refunded failed withdrawals
 * whose 24h anchor timestamp has expired and restores eligible user balances safely.
 */
export async function sweepExpiredWithdrawalsForAutoRestore(options?: {
  limit?: number;
  actorEmail?: string;
  source?: string;
}): Promise<AutoRestoreSweepResult> {
  const limit = Math.min(Math.max(1, Number(options?.limit) || 100), 500);
  const actorEmail = options?.actorEmail || "SYSTEM_AUTO_RESTORE";
  const source = options?.source || "cron_auto_restore";

  const result: AutoRestoreSweepResult = {
    checkedCount: 0,
    restoredCount: 0,
    settledSuccessCount: 0,
    keptProcessingCount: 0,
    skippedCount: 0,
    errorCount: 0,
    restoredReferences: [],
    details: [],
  };

  try {
    const query: any = supabaseAdmin
      .from("payments")
      ?.select("*")
      ?.eq("type", "withdrawal")
      ?.in("status", ["queued", "pending", "processing", "failed"])
      ?.order("created_at", { ascending: true })
      ?.limit(limit);

    if (!query || typeof query.then !== "function") {
      return result;
    }

    const { data: candidates, error } = await query;
    if (error || !Array.isArray(candidates) || candidates.length === 0) {
      return result;
    }

    for (const payment of candidates) {
      if (!payment?.reference) continue;
      if (hasAlreadyBeenRefundedOrSettled(payment)) {
        result.skippedCount++;
        continue;
      }

      const expiry = getAutoRestoreExpiryDetails(payment, 24);
      if (!expiry.expired) {
        result.skippedCount++;
        continue;
      }

      // Guard with per-reference lock when Redis is ready to avoid racing with admin retry/webhook
      const refLockKey = `lock:admin_payout:${payment.reference}`;
      const lockOwner = `auto_restore_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let acquired = false;
      if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
        try {
          const ok = await redisConnection.set(refLockKey, lockOwner, "EX", 60, "NX");
          if (ok !== "OK") {
            result.skippedCount++;
            continue;
          }
          acquired = true;
        } catch {
          // If lock service hiccups during sweep, skip this row instead of risking a race
          result.skippedCount++;
          continue;
        }
      }

      try {
        result.checkedCount++;
        const single = await restoreSingleExpiredWithdrawal(payment, actorEmail, source);
        result.details.push(single);
        if (single.outcome === "restored") {
          result.restoredCount++;
          result.restoredReferences.push(single.reference);
        } else if (single.outcome === "settled_success") {
          result.settledSuccessCount++;
        } else if (single.outcome === "kept_processing") {
          result.keptProcessingCount++;
        } else if (single.outcome === "error") {
          result.errorCount++;
        } else {
          result.skippedCount++;
        }
      } finally {
        if (acquired && isRedisReady() && typeof (redisConnection as any)?.eval === "function") {
          await (redisConnection as any)
            .eval(
              `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end`,
              1,
              refLockKey,
              lockOwner
            )
            .catch(() => {});
        }
      }
    }
  } catch (err) {
    console.error("❌ sweepExpiredWithdrawalsForAutoRestore error:", err);
  }

  return result;
}
