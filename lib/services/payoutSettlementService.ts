import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";

export type WithdrawalOutcome = "success" | "failed" | "reversed";

async function invalidateWalletAndNotificationCaches(userEmail: string): Promise<void> {
  const cleanEmail = String(userEmail || "").toLowerCase().trim();
  if (!cleanEmail) return;
  const ops: Promise<unknown>[] = [
    invalidateCachedProfile(cleanEmail).catch(() => {}),
    invalidateUserNotificationCaches(cleanEmail).catch(() => {}),
  ];
  if (isRedisReady()) {
    if (typeof (redisConnection as any).incr === "function") {
      ops.push(redisConnection.incr(`statement:ver:${cleanEmail}`).catch(() => {}));
    }
    if (
      typeof (redisConnection as any).del === "function" ||
      typeof (redisConnection as any).pipeline === "function"
    ) {
      ops.push(
        deleteRedisKeysClusterSafe(redisConnection, [
          `statement:withdrawals:${cleanEmail}`,
          `statement:all:${cleanEmail}`,
        ])
      );
    }
  }
  await Promise.all(ops);
}

export interface SettlementResult {
  success: boolean;
  alreadySettled: boolean;
  status: string;
  userEmail?: string;
  grossAmount?: number;
  metadataPersisted?: boolean;
  outOfOrderSuccessAfterRefund?: boolean;
  needsReconciliation?: boolean;
  error?: string;
}

function isProdLikeEnv(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true"
  );
}

async function emitOutOfOrderSuccessAlert(params: {
  reference: string;
  priorStatus: string;
  userEmail?: string;
  grossAmount: number;
  gatewayResponse?: string;
}): Promise<void> {
  const detail = `OUT_OF_ORDER_SUCCESS_AFTER_REFUND ref=${params.reference} prior_status=${params.priorStatus} amount=₦${params.grossAmount.toFixed(2)}`;
  console.error(
    JSON.stringify({
      level: "critical",
      event: "withdrawal_out_of_order_success_after_refund",
      reference: params.reference,
      priorStatus: params.priorStatus,
      userEmail: params.userEmail,
      grossAmount: params.grossAmount,
      gatewayResponse: params.gatewayResponse || "success",
      needsReconciliation: true,
      timestamp: new Date().toISOString(),
    })
  );
  try {
    const signalsMod = await import("@/lib/security/securitySignals");
    if (typeof signalsMod.recordSecuritySignal === "function") {
      await signalsMod
        .recordSecuritySignal("ledger_variance_alert", {
          email: params.userEmail,
          detail,
        })
        .catch(() => {});
    }
  } catch {
    // Non-fatal: DB metadata + system_reconciliation_logs + critical log already persist the alert
  }
}

async function recordWithdrawalPlatformFeeDurable(params: {
  reference: string;
  userEmail: string;
  grossAmountNgn: number;
  koraFeeNgn?: number;
}): Promise<void> {
  try {
    const { recordPaayhPlatformFee } = await import("@/lib/payment/platformFeeService");
    const feeRes = await recordPaayhPlatformFee({
      reference: params.reference,
      feeType: "withdrawal",
      userEmail: params.userEmail,
      grossAmountNgn: params.grossAmountNgn,
      koraFeeNgn: params.koraFeeNgn,
    });
    if (!feeRes?.recorded && !feeRes?.duplicate) {
      console.error(
        JSON.stringify({
          level: "critical",
          event: "withdrawal_platform_fee_record_failed",
          reference: params.reference,
          userEmail: params.userEmail,
          grossAmountNgn: params.grossAmountNgn,
          feeAmountNgn: feeRes?.feeAmountNgn ?? null,
          timestamp: new Date().toISOString(),
        })
      );
      const signalsMod = await import("@/lib/security/securitySignals").catch(() => null);
      if (signalsMod && typeof signalsMod.recordSecuritySignal === "function") {
        await signalsMod
          .recordSecuritySignal("ledger_variance_alert", {
            email: params.userEmail,
            detail: `withdrawal_platform_fee_not_recorded ref=${params.reference} gross=${params.grossAmountNgn}`,
          })
          .catch(() => {});
      }
    }
  } catch (feeErr) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "withdrawal_platform_fee_record_exception",
        reference: params.reference,
        userEmail: params.userEmail,
        grossAmountNgn: params.grossAmountNgn,
        error: feeErr instanceof Error ? feeErr.message : String(feeErr),
        timestamp: new Date().toISOString(),
      })
    );
    const signalsMod = await import("@/lib/security/securitySignals").catch(() => null);
    if (signalsMod && typeof signalsMod.recordSecuritySignal === "function") {
      await signalsMod
        .recordSecuritySignal("ledger_variance_alert", {
          email: params.userEmail,
          detail: `withdrawal_platform_fee_exception ref=${params.reference}`,
        })
        .catch(() => {});
    }
  }
}

function isMissingRpcError(err: unknown, rpcName = "settle_withdrawal_atomic"): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim();
  if (code === "42883" || code === "PGRST202") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    (msg.includes(rpcName.toLowerCase()) && msg.includes("does not exist"))
  );
}

function parseFiniteFee(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "boolean") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function sanitizeExtraMetadata(extraMetadata?: Record<string, unknown>): Record<string, unknown> {
  if (!extraMetadata || typeof extraMetadata !== "object") return {};
  const copy: Record<string, unknown> = { ...extraMetadata };
  // Never allow callers to spoof/clobber the authoritative retry_deduct_reference stored in DB
  delete copy.retry_deduct_reference;
  return copy;
}

/**
 * Atomically settles a withdrawal record ('success' | 'failed' | 'reversed')
 * using the authoritative gross ledger amount (`payments.amount`) and row-level
 * locking (`settle_withdrawal_atomic` RPC), merging `extraMetadata` inside the
 * same Postgres transaction. Falls back to the legacy 3-arg RPC signature (with
 * checked metadata persistence) or optimistic-concurrency JS fallback ONLY when
 * the RPC signature is missing (`42883` / `PGRST202`).
 */
export async function settleWithdrawalByReference(
  reference: string,
  outcome: WithdrawalOutcome,
  gatewayResponse?: string,
  extraMetadata?: Record<string, unknown>
): Promise<SettlementResult> {
  if (!reference) {
    return {
      success: false,
      alreadySettled: false,
      status: "invalid",
      error: "Missing withdrawal reference",
    };
  }

  if (outcome !== "success" && outcome !== "failed" && outcome !== "reversed") {
    return {
      success: false,
      alreadySettled: false,
      status: "invalid",
      error: "Invalid withdrawal settlement outcome",
    };
  }

  const safeExtraMetadata = sanitizeExtraMetadata(extraMetadata);
  const hasExtraMetadata = Object.keys(safeExtraMetadata).length > 0;

  // 1. Primary path: PostgreSQL atomic RPC (FOR UPDATE row lock on payments & users)
  let usedLegacyRpc = false;
  let { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
    "settle_withdrawal_atomic",
    {
      p_reference: reference,
      p_outcome: outcome,
      p_gateway_response: gatewayResponse || null,
      p_extra_metadata: safeExtraMetadata,
    }
  );

  // Backward-compat retry if DB migration adding p_extra_metadata has not been applied yet
  if (rpcErr && isMissingRpcError(rpcErr)) {
    const legacyCall = await supabaseAdmin.rpc("settle_withdrawal_atomic", {
      p_reference: reference,
      p_outcome: outcome,
      p_gateway_response: gatewayResponse || null,
    });
    rpcResult = legacyCall.data;
    rpcErr = legacyCall.error;
    usedLegacyRpc = !rpcErr;
  }

  if (!rpcErr && rpcResult && rpcResult.success) {
    const userEmail = rpcResult.user_email as string | undefined;
    const grossAmount = Number(rpcResult.gross_amount || 0);
    const alreadySettled = Boolean(rpcResult.already_settled);
    const outOfOrderSuccessAfterRefund = Boolean(rpcResult.out_of_order_success_after_refund);
    const needsReconciliation = Boolean(rpcResult.needs_reconciliation) || outOfOrderSuccessAfterRefund;
    let metadataPersisted = true;
    let metadataError: string | undefined;

    if (outOfOrderSuccessAfterRefund) {
      await emitOutOfOrderSuccessAlert({
        reference,
        priorStatus: String(rpcResult.status || "failed"),
        userEmail,
        grossAmount,
        gatewayResponse,
      });
    }

    if (!alreadySettled && userEmail) {
      if (usedLegacyRpc && (hasExtraMetadata || outcome !== "success")) {
        const nowIso = new Date().toISOString();
        const { data: currentPayment, error: metaFetchErr } = await supabaseAdmin
          .from("payments")
          .select("metadata")
          .eq("reference", reference)
          .maybeSingle();

        if (metaFetchErr) {
          metadataPersisted = false;
          metadataError = `Settlement committed, but failed to load metadata for update: ${metaFetchErr.message}`;
          console.error(
            JSON.stringify({
              level: "critical",
              event: "withdrawal_settlement_metadata_fetch_failed",
              reference,
              outcome,
              error: metaFetchErr.message,
              timestamp: nowIso,
            })
          );
        } else {
          const currentMeta =
            currentPayment?.metadata && typeof currentPayment.metadata === "object"
              ? (currentPayment.metadata as Record<string, unknown>)
              : {};
          const refundMarkers: Record<string, unknown> =
            outcome === "success"
              ? {}
              : {
                  refunded_at: currentMeta.refunded_at || nowIso,
                  ...(currentMeta.retry_deduct_reference
                    ? { retry_refunded_at: nowIso }
                    : {}),
                };

          const { error: metaUpdateErr } = await supabaseAdmin
            .from("payments")
            .update({
              metadata: {
                ...currentMeta,
                ...safeExtraMetadata,
                ...refundMarkers,
              },
            })
            .eq("reference", reference);

          if (metaUpdateErr) {
            metadataPersisted = false;
            metadataError = `Settlement committed, but failed to persist metadata: ${metaUpdateErr.message}`;
            console.error(
              JSON.stringify({
                level: "critical",
                event: "withdrawal_settlement_metadata_update_failed",
                reference,
                outcome,
                error: metaUpdateErr.message,
                timestamp: nowIso,
              })
            );
          }
        }
      }

      if (outcome === "success") {
        await recordWithdrawalPlatformFeeDurable({
          reference,
          userEmail,
          grossAmountNgn: grossAmount,
          koraFeeNgn: parseFiniteFee(safeExtraMetadata.kora_fee),
        });
      }

      await sendSettlementNotification(userEmail, grossAmount, outcome);
      await invalidateWalletAndNotificationCaches(userEmail);
    }

    return {
      success: true,
      alreadySettled,
      status: rpcResult.status || outcome,
      userEmail,
      grossAmount,
      metadataPersisted,
      ...(outOfOrderSuccessAfterRefund ? { outOfOrderSuccessAfterRefund: true } : {}),
      ...(needsReconciliation ? { needsReconciliation: true } : {}),
      ...(metadataError ? { error: metadataError } : {}),
    };
  }

  // If the RPC ran and explicitly returned a business/validation failure, do NOT fall through to JS fallback
  if (!rpcErr && rpcResult && !rpcResult.success) {
    return {
      success: false,
      alreadySettled: false,
      status: "rejected",
      error: rpcResult.error || "Withdrawal settlement rejected by atomic RPC",
    };
  }

  // Never run JS fallback on arbitrary RPC errors (timeout, lock conflict, connection drop)
  // because the Postgres transaction may still commit and cause a double-refund.
  if (rpcErr && !isMissingRpcError(rpcErr)) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "withdrawal_settlement_rpc_error",
        reference,
        outcome,
        code: (rpcErr as { code?: string })?.code,
        error: rpcErr.message || String(rpcErr),
        timestamp: new Date().toISOString(),
      })
    );
    return {
      success: false,
      alreadySettled: false,
      status: "rpc_error",
      error: rpcErr.message || "Withdrawal settlement RPC failed",
    };
  }

  // 2. Fallback path (ONLY when settle_withdrawal_atomic is missing: 42883 / PGRST202):
  // Optimistic concurrency guard on payments.status IN ('processing', 'queued', 'pending')
  // + compare-and-swap (CAS) retry loop on users balance/withdrawal (never blind RMW overwrite)
  const { data: payment, error: fetchErr } = await supabaseAdmin
    .from("payments")
    .select("id, user_email, amount, status, metadata")
    .eq("reference", reference)
    .eq("type", "withdrawal")
    .maybeSingle();

  if (fetchErr || !payment) {
    return {
      success: false,
      alreadySettled: false,
      status: "not_found",
      error: fetchErr?.message || "Withdrawal payment record not found",
    };
  }

  if (
    payment.status === "success" ||
    payment.status === "failed" ||
    payment.status === "reversed"
  ) {
    const existingMeta =
      payment.metadata && typeof payment.metadata === "object"
        ? (payment.metadata as Record<string, unknown>)
        : {};
    const existingRetryDeductRef =
      typeof existingMeta.retry_deduct_reference === "string"
        ? existingMeta.retry_deduct_reference.trim()
        : "";
    const alreadyRefundedAny =
      payment.status === "failed" ||
      payment.status === "reversed" ||
      (existingRetryDeductRef
        ? Boolean(existingMeta.retry_refunded_at)
        : Boolean(existingMeta.refunded_at) ||
          existingMeta.auto_restored_24h === true ||
          Boolean(existingMeta.auto_restored_at));

    if (outcome === "success" && alreadyRefundedAny) {
      const grossAmt = Number(payment.amount || 0);
      const alertNowIso = new Date().toISOString();
      const alertNote = `OUT_OF_ORDER_SUCCESS_AFTER_REFUND: ref=${reference} prior_status=${payment.status} email=${payment.user_email} amount_ngn=${grossAmt.toFixed(2)} gateway_response=${gatewayResponse || "success"}`;
      const wasAlreadyFlagged = existingMeta.out_of_order_success_after_refund === true;
      const preservedRefundMarkers: Record<string, unknown> = {};
      for (const k of ["refunded_at", "retry_refunded_at", "auto_restored_24h", "auto_restored_at"] as const) {
        if (existingMeta[k] !== undefined && existingMeta[k] !== null) {
          preservedRefundMarkers[k] = existingMeta[k];
        }
      }
      const { error: oooMetaErr } = await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...existingMeta,
            ...safeExtraMetadata,
            ...preservedRefundMarkers,
            out_of_order_success_after_refund: true,
            out_of_order_success_detected_at:
              existingMeta.out_of_order_success_detected_at || alertNowIso,
            out_of_order_success_gateway_response: gatewayResponse || "success",
            needs_reconciliation: true,
            reconciliation_reason: alertNote,
          },
        })
        .eq("id", payment.id);
      if (oooMetaErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "withdrawal_ooo_metadata_persist_failed",
            reference,
            error: oooMetaErr.message || String(oooMetaErr),
            timestamp: alertNowIso,
          })
        );
      }

      if (!wasAlreadyFlagged) {
        try {
          const reconTbl = supabaseAdmin.from("system_reconciliation_logs");
          if (reconTbl && typeof (reconTbl as any).insert === "function") {
            const kobo = Math.round(Math.max(0, grossAmt) * 100);
            const reconInsRes = await (reconTbl as any).insert({
              status: "FLAGGED",
              total_credits_kobo: kobo,
              total_debits_kobo: 0,
              variance_kobo: kobo,
              notes: alertNote,
            });
            if (reconInsRes?.error) {
              console.error(
                JSON.stringify({
                  level: "critical",
                  event: "withdrawal_ooo_recon_log_insert_failed",
                  reference,
                  error: reconInsRes.error.message || String(reconInsRes.error),
                  timestamp: alertNowIso,
                })
              );
            }
          }
        } catch (reconErr) {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "withdrawal_ooo_recon_log_insert_exception",
              reference,
              error: reconErr instanceof Error ? reconErr.message : String(reconErr),
              timestamp: alertNowIso,
            })
          );
        }
      }

      await emitOutOfOrderSuccessAlert({
        reference,
        priorStatus: payment.status,
        userEmail: payment.user_email,
        grossAmount: grossAmt,
        gatewayResponse,
      });

      return {
        success: true,
        alreadySettled: true,
        outOfOrderSuccessAfterRefund: true,
        needsReconciliation: true,
        status: payment.status,
        userEmail: payment.user_email,
        grossAmount: grossAmt,
      };
    }

    return {
      success: true,
      alreadySettled: true,
      status: payment.status,
      userEmail: payment.user_email,
      grossAmount: Number(payment.amount || 0),
    };
  }

  // Always use payment.amount (gross ledger deduction), NEVER gateway net amount
  const grossAmount = Number(payment.amount || 0);
  const userEmail = String(payment.user_email || "").toLowerCase().trim();
  const paymentMeta =
    payment.metadata && typeof payment.metadata === "object"
      ? (payment.metadata as Record<string, unknown>)
      : {};
  const retryDeductRef =
    typeof paymentMeta.retry_deduct_reference === "string"
      ? paymentMeta.retry_deduct_reference.trim()
      : "";
  const debitRef = retryDeductRef || reference;
  const nowIso = new Date().toISOString();

  // Legacy non-retry idempotency guard: avoid double-refunding if refund marker already exists
  const alreadyRefundedLegacy =
    outcome !== "success" &&
    !retryDeductRef &&
    (Boolean(paymentMeta.refunded_at) ||
      paymentMeta.auto_restored_24h === true ||
      Boolean(paymentMeta.auto_restored_at));

  const fallbackRefundMarkers: Record<string, unknown> =
    outcome === "success"
      ? {}
      : {
          refunded_at: paymentMeta.refunded_at || nowIso,
          ...(retryDeductRef ? { retry_refunded_at: nowIso } : {}),
        };

  // Conditional status transition to prevent concurrent webhook + verify double-settlement
  const { data: updatedPayment, error: updatePaymentErr } = await supabaseAdmin
    .from("payments")
    .update({
      status: outcome,
      metadata: {
        ...paymentMeta,
        ...safeExtraMetadata,
        ...fallbackRefundMarkers,
        settled_at: nowIso,
        gateway_response: gatewayResponse || outcome,
      },
    })
    .eq("id", payment.id)
    .in("status", ["processing", "queued", "pending"])
    .select("id")
    .maybeSingle();

  if (updatePaymentErr) {
    console.error(
      JSON.stringify({
        level: "critical",
        event: "withdrawal_settlement_fallback_payment_update_failed",
        reference,
        outcome,
        error: updatePaymentErr.message,
        timestamp: nowIso,
      })
    );
    return {
      success: false,
      alreadySettled: false,
      status: "error",
      userEmail,
      grossAmount,
      error: updatePaymentErr.message || "Failed to update withdrawal payment record",
    };
  }

  if (!updatedPayment) {
    return {
      success: true,
      alreadySettled: true,
      status: outcome,
      userEmail,
      grossAmount,
    };
  }

  if (alreadyRefundedLegacy) {
    return {
      success: true,
      alreadySettled: true,
      status: outcome,
      userEmail,
      grossAmount,
    };
  }

  // Guard against duplicate refund in wallet_atomic_ops when the table exists
  let refundOpRecorded = false;
  if (outcome !== "success" && grossAmount > 0) {
    const opsTable = supabaseAdmin.from("wallet_atomic_ops");
    if (opsTable && typeof (opsTable as any).insert === "function") {
      const { error: opsInsertErr } = await (opsTable as any).insert({
        op_reference: debitRef,
        op_type: "refund",
        user_email: userEmail,
        amount: grossAmount,
        reason: `withdrawal_settlement_${outcome}`,
      });
      if (opsInsertErr) {
        const errCode = String((opsInsertErr as any)?.code || "");
        if (errCode === "23505") {
          return {
            success: true,
            alreadySettled: true,
            status: outcome,
            userEmail,
            grossAmount,
          };
        }
        if (errCode !== "42P01" || isProdLikeEnv()) {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "withdrawal_settlement_fallback_ops_insert_failed",
              reference,
              debitRef,
              outcome,
              code: errCode,
              error: opsInsertErr.message,
              timestamp: nowIso,
            })
          );
          const revertMeta: Record<string, unknown> = {
            ...paymentMeta,
            needs_reconciliation: true,
            reconciliation_reason: `Fallback refund idempotency op insert failed: ${opsInsertErr.message}`,
            reconciliation_flagged_at: nowIso,
          };
          const { error: revertErr } = await supabaseAdmin
            .from("payments")
            .update({
              status: payment.status,
              metadata: revertMeta,
            })
            .eq("id", payment.id)
            .eq("status", outcome);
          if (revertErr) {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "withdrawal_settlement_fallback_revert_failed",
                reference,
                outcome,
                error: revertErr.message,
                timestamp: nowIso,
              })
            );
          }
          return {
            success: false,
            alreadySettled: false,
            status: "needs_reconciliation",
            userEmail,
            grossAmount,
            error: opsInsertErr.message || "Failed to record refund idempotency op",
          };
        }
      } else {
        refundOpRecorded = true;
      }
    }
  }

  let userLedgerUpdated = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: user, error: userFetchErr } = await supabaseAdmin
      .from("users")
      .select("balance, withdrawal")
      .eq("email", userEmail)
      .maybeSingle();

    if (userFetchErr || !user) {
      break;
    }

    const currentBalance = Number(user.balance || 0);
    const currentWithdrawal = Number(user.withdrawal || 0);
    const newWithdrawal = Math.max(0, Number((currentWithdrawal - grossAmount).toFixed(2)));
    const patch =
      outcome === "success"
        ? { withdrawal: newWithdrawal }
        : {
            balance: Number((currentBalance + grossAmount).toFixed(2)),
            withdrawal: newWithdrawal,
          };

    const { data: casUpdated, error: casErr } = await supabaseAdmin
      .from("users")
      .update(patch)
      .eq("email", userEmail)
      .eq("balance", user.balance)
      .eq("withdrawal", user.withdrawal)
      .select("email")
      .maybeSingle();

    if (!casErr && casUpdated) {
      userLedgerUpdated = true;
      break;
    }
  }
  if (!userLedgerUpdated) {
    const exhaustedAt = new Date().toISOString();
    console.error(
      JSON.stringify({
        level: "critical",
        event: "withdrawal_settlement_cas_exhausted",
        reference,
        outcome,
        grossAmount,
        refundOpRecorded,
        timestamp: exhaustedAt,
      })
    );

    if (refundOpRecorded) {
      // Append-only wallet_atomic_ops already recorded the refund idempotency key;
      // keep terminal status to prevent silent double-refund retries, and flag loudly
      // for manual balance reconciliation.
      const { error: flagErr } = await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...paymentMeta,
            ...safeExtraMetadata,
            ...fallbackRefundMarkers,
            settled_at: nowIso,
            gateway_response: gatewayResponse || outcome,
            needs_reconciliation: true,
            pending_user_ledger_reconciliation: true,
            cas_exhausted_at: exhaustedAt,
            reconciliation_reason:
              "CAS exhausted after refund idempotency op recorded; manual balance credit required",
          },
        })
        .eq("id", payment.id)
        .eq("status", outcome);
      if (flagErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "withdrawal_settlement_cas_flag_failed",
            reference,
            outcome,
            error: flagErr.message,
            timestamp: exhaustedAt,
          })
        );
      }
    } else {
      // No append-only refund op was recorded: revert payments.status back to its prior
      // non-terminal status AND stamp needs_reconciliation = true without leaking refund/auto-restore
      // markers from safeExtraMetadata so the row is never permanently stranded.
      const revertMeta: Record<string, unknown> = {
        ...paymentMeta,
        needs_reconciliation: true,
        cas_exhausted_at: exhaustedAt,
        reconciliation_reason:
          "Concurrent balance update prevented atomic settlement fallback",
      };
      const { error: revertErr } = await supabaseAdmin
        .from("payments")
        .update({
          status: payment.status,
          metadata: revertMeta,
        })
        .eq("id", payment.id)
        .eq("status", outcome);
      if (revertErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "withdrawal_settlement_cas_revert_failed",
            reference,
            outcome,
            error: revertErr.message,
            timestamp: exhaustedAt,
          })
        );
      }
    }

    return {
      success: false,
      alreadySettled: false,
      status: "needs_reconciliation",
      userEmail,
      grossAmount,
      error: "Concurrent balance update prevented atomic settlement fallback",
    };
  }

  if (outcome === "success") {
    await recordWithdrawalPlatformFeeDurable({
      reference,
      userEmail,
      grossAmountNgn: grossAmount,
      koraFeeNgn: parseFiniteFee(safeExtraMetadata.kora_fee),
    });
  }

  await sendSettlementNotification(userEmail, grossAmount, outcome);
  await invalidateWalletAndNotificationCaches(userEmail);

  return {
    success: true,
    alreadySettled: false,
    status: outcome,
    userEmail,
    grossAmount,
    metadataPersisted: true,
  };
}

async function sendSettlementNotification(
  userEmail: string,
  grossAmount: number,
  outcome: WithdrawalOutcome
): Promise<void> {
  const formattedAmount = grossAmount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  if (outcome === "success") {
    await supabaseAdmin.from("notifications").insert({
      user_email: userEmail,
      title: "Withdrawal Completed Successfully",
      message: `Your withdrawal of ₦${formattedAmount} has been processed and deposited into your bank account.`,
    });
  } else {
    await supabaseAdmin.from("notifications").insert({
      user_email: userEmail,
      title: "Withdrawal Failed - Balance Restored",
      message: `Your withdrawal of ₦${formattedAmount} could not be completed by the bank. The full ₦${formattedAmount} has been refunded to your wallet balance.`,
    });
  }
}

/**
 * Atomically deducts `amount` from a user's wallet balance using `spend_wallet_balance_atomic`
 * RPC (FOR UPDATE row lock + `wallet_atomic_ops` idempotency). Fails closed on any RPC
 * error or timeout — never falls back to a non-atomic JS balance update.
 */
export async function spendWalletBalanceAtomic(
  userEmail: string,
  amount: number,
  reason: string,
  reference: string
): Promise<{
  success: boolean;
  alreadyProcessed?: boolean;
  previousBalance?: number;
  newBalance?: number;
  code?: string;
  error?: string;
  isAmbiguousTimeout?: boolean;
  rpcFailed?: boolean;
}> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const normalizedAmount = Number(amount.toFixed(2));

  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid spend amount" };
  }

  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
    "spend_wallet_balance_atomic",
    {
      p_user_email: cleanEmail,
      p_amount: normalizedAmount,
      p_reason: reason,
      p_reference: reference,
    }
  );

  if (!rpcErr && rpcRes) {
    if (rpcRes.success !== true) {
      if (rpcRes.success === false) {
        return {
          success: false,
          code: typeof rpcRes.code === "string" ? rpcRes.code : undefined,
          error: rpcRes.error || "Insufficient fund",
        };
      }
      // Malformed non-boolean response: fail closed as ambiguous RPC failure
      return {
        success: false,
        code: "RPC_ERROR",
        error: "Wallet transaction status is temporarily uncertain. Please check your statement before retrying.",
        isAmbiguousTimeout: true,
        rpcFailed: true,
      };
    }
    return {
      success: true,
      alreadyProcessed: Boolean(rpcRes.already_processed),
      previousBalance: Number(rpcRes.previous_balance ?? 0),
      newBalance: Number(rpcRes.new_balance ?? 0),
    };
  }

  const missingRpc = isMissingRpcError(rpcErr, "spend_wallet_balance_atomic");
  const errCode =
    rpcErr && typeof (rpcErr as { code?: unknown }).code === "string"
      ? String((rpcErr as { code?: unknown }).code).trim()
      : undefined;
  const errMsg = rpcErr?.message || "Wallet debit RPC returned empty response";
  const lowerMsg = String(errMsg).toLowerCase();
  const isAmbiguousTimeout =
    !missingRpc &&
    Boolean(
      !rpcErr ||
        errCode === "57014" ||
        errCode === "08006" ||
        errCode === "08003" ||
        lowerMsg.includes("timeout") ||
        lowerMsg.includes("timed out") ||
        lowerMsg.includes("connection") ||
        lowerMsg.includes("fetch failed") ||
        lowerMsg.includes("network") ||
        lowerMsg.includes("aborted") ||
        lowerMsg.includes("econnreset")
    );

  console.error(
    JSON.stringify({
      level: "critical",
      event: "spend_wallet_balance_rpc_failed",
      reference,
      reason,
      code: errCode,
      missingRpc,
      isAmbiguousTimeout,
      error: errMsg,
      timestamp: new Date().toISOString(),
    })
  );

  return {
    success: false,
    code: missingRpc ? "RPC_UNAVAILABLE" : errCode || "RPC_ERROR",
    error: missingRpc
      ? "Wallet payment service is temporarily unavailable. Please try again shortly."
      : isAmbiguousTimeout
        ? "Wallet transaction status is temporarily uncertain. Please check your statement before retrying."
        : "Unable to process wallet payment safely right now. Please try again shortly.",
    isAmbiguousTimeout,
    rpcFailed: true,
  };
}

/**
 * Atomically refunds a wallet deduction if a downstream operation fails.
 * Fails closed on both SQL rejections (`rpcRes.success === false`) and RPC
 * errors/timeouts — never runs a non-idempotent JS CAS refund loop.
 */
export async function refundWalletDeductionAtomic(
  userEmail: string,
  amount: number,
  reason: string,
  reference: string
): Promise<{
  success: boolean;
  alreadyProcessed?: boolean;
  newBalance?: number;
  code?: string;
  error?: string;
  needsReconciliation?: boolean;
}> {
  const cleanEmail = userEmail.toLowerCase().trim();
  const normalizedAmount = Number(amount.toFixed(2));
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid refund amount" };
  }

  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
    "refund_wallet_deduction_atomic",
    {
      p_user_email: cleanEmail,
      p_amount: normalizedAmount,
      p_reason: reason,
      p_reference: reference,
    }
  );

  if (!rpcErr && rpcRes) {
    if (rpcRes.success !== true) {
      if (rpcRes.success === false) {
        return {
          success: false,
          code: typeof rpcRes.code === "string" ? rpcRes.code : undefined,
          error: rpcRes.error || "Wallet refund rejected",
          needsReconciliation: false,
        };
      }
      return {
        success: false,
        code: "RPC_ERROR",
        error: "Wallet refund RPC returned malformed response",
        needsReconciliation: true,
      };
    }
    return {
      success: true,
      alreadyProcessed: Boolean(rpcRes.already_processed),
      newBalance: rpcRes.new_balance !== undefined ? Number(rpcRes.new_balance) : undefined,
    };
  }

  const missingRpc = isMissingRpcError(rpcErr, "refund_wallet_deduction_atomic");
  const errCode =
    rpcErr && typeof (rpcErr as { code?: unknown }).code === "string"
      ? String((rpcErr as { code?: unknown }).code).trim()
      : undefined;
  const errMsg = rpcErr?.message || "Wallet refund RPC returned empty response";

  console.error(
    JSON.stringify({
      level: "critical",
      event: "refund_wallet_deduction_rpc_failed",
      reference,
      reason,
      code: errCode,
      missingRpc,
      error: errMsg,
      timestamp: new Date().toISOString(),
    })
  );

  return {
    success: false,
    code: missingRpc ? "RPC_UNAVAILABLE" : errCode || "RPC_ERROR",
    error: errMsg,
    needsReconciliation: true,
  };
}
