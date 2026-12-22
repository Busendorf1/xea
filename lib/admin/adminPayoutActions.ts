import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { checkAdminVelocityLimit, recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { consumeWithdrawalClearanceTicket } from "@/lib/security/withdrawalSecurityGate";
import { sweepExpiredWithdrawalsForAutoRestore } from "@/lib/services/payoutAutoRestoreService";
import {
  acquirePayoutLock,
  classifyPayoutDispatchError,
  getNetDisburseAmount,
  handleDisbursementFailure,
  invalidatePayoutCaches,
  releasePayoutLock,
  runPreDispatchSecurityGateForPayment,
  verifyKoraPayoutBeforeDispatch,
} from "./adminPayoutHelpers";

export {
  parseSafeInt,
  acquirePayoutLock,
  releasePayoutLock,
  invalidatePayoutCaches,
  classifyPayoutDispatchError,
} from "./adminPayoutHelpers";
export { handleRetrySinglePayout, handleRetryBulkPayouts } from "./adminPayoutRetryActions";
export {
  handlePauseSinglePayout,
  handleResumeSinglePayout,
  handleDeleteSinglePayout,
  handleReconcileSinglePayout,
} from "./adminPayoutControlActions";

export async function handleProcessAllQueuedPayouts(params: {
  adminEmail: string;
  isTestMode: boolean;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, isTestMode, req } = params;

  const velocity = await checkAdminVelocityLimit(adminEmail, 0);
  if (!velocity.allowed) {
    return NextResponse.json(
      { error: velocity.reason || "Admin action velocity limit exceeded." },
      { status: 429 }
    );
  }

  const batchLockKey = "lock:admin_payout_batch";
  const batchLockToken = await acquirePayoutLock(batchLockKey, 180);
  if (!batchLockToken) {
    return NextResponse.json(
      { error: "Unable to acquire payout batch lock (batch already running or lock service unavailable)." },
      { status: 409 }
    );
  }

  try {
    let autoRestoredCount = 0;
    let reconciledCount = 0;
    let blockedBySecurityCount = 0;
    let heldForReviewCount = 0;

    // 1. Auto-restore any withdrawals older than 24h BEFORE checking float or dispatching
    if (!isTestMode) {
      const sweep = await sweepExpiredWithdrawalsForAutoRestore({
        limit: 100,
        actorEmail: adminEmail,
        source: "admin_batch_auto_restore",
      });
      autoRestoredCount += sweep.restoredCount;
      reconciledCount += sweep.settledSuccessCount;
    }

    let floatBalance = Infinity;
    if (!isTestMode) {
      try {
        floatBalance = await KoraService.getNairaBalance();
        if (floatBalance <= 0) {
          return NextResponse.json(
            {
              error: "Cannot process payouts: Kora float balance is ₦0.00. Please top up your Kora balance first.",
              floatBalance: 0,
              autoRestoredCount,
              canSimulate: process.env.NODE_ENV !== "production",
            },
            { status: 400 }
          );
        }
      } catch {
        return NextResponse.json(
          {
            error: "Could not verify Kora balance. Please retry shortly.",
            autoRestoredCount,
            canSimulate: process.env.NODE_ENV !== "production",
          },
          { status: 500 }
        );
      }
    }

    // Reconcile ALL non-paused in-flight processing rows (including ones whose Kora webhook
    // returned 500) via verifyPayout so completed transfers never stay stuck in "processing".
    if (!isTestMode) {
      const { data: needsReconRows } = await supabaseAdmin
        .from("payments")
        .select("*")
        .eq("type", "withdrawal")
        .eq("status", "processing")
        .order("created_at", { ascending: true })
        .limit(50);

      for (const reconRow of needsReconRows || []) {
        if (
          String(reconRow?.status || "").toLowerCase() !== "processing" ||
          reconRow?.metadata?.admin_paused === true
        ) {
          continue;
        }
        const refLockKey = `lock:admin_payout:${reconRow.reference}`;
        const refToken = await acquirePayoutLock(refLockKey, 120);
        if (!refToken) continue;
        try {
          const check = await verifyKoraPayoutBeforeDispatch(
            reconRow,
            adminEmail,
            "admin_batch_reconcile",
            true
          );
          if (check.outcome === "already_settled") {
            reconciledCount++;
          } else if (check.outcome === "safe_to_dispatch") {
            if (reconRow?.metadata?.needs_reconciliation === true) {
              // Kora confirmed 404 (never dispatched) — return to queued so this batch dispatches it cleanly
              await supabaseAdmin
                .from("payments")
                .update({
                  status: "queued",
                  metadata: {
                    ...(reconRow.metadata || {}),
                    needs_reconciliation: false,
                    reconciled_404_at: new Date().toISOString(),
                  },
                })
                .eq("id", reconRow.id)
                .eq("status", "processing");
            }
          }
        } finally {
          await releasePayoutLock(refLockKey, refToken);
        }
      }
    }

    const { data: queuedPayments, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("type", "withdrawal")
      .in("status", ["queued", "pending"])
      .order("created_at", { ascending: true })
      .limit(100);

    if (fetchErr || !queuedPayments || queuedPayments.length === 0) {
      await invalidatePayoutCaches();
      return NextResponse.json({
        success: true,
        reconciledCount,
        autoRestoredCount,
        blockedBySecurityCount,
        heldForReviewCount,
        message:
          reconciledCount > 0 || autoRestoredCount > 0
            ? `Reconciled ${reconciledCount} in-flight payouts and auto-restored ${autoRestoredCount} expired (>24h). No queued or pending payouts left.`
            : "No queued or pending payouts found to process.",
      });
    }

    const batchGrossEstimate = queuedPayments.reduce(
      (sum: number, p: any) => sum + (Number(p?.amount) || 0),
      0
    );
    const batchVelocity = await checkAdminVelocityLimit(adminEmail, batchGrossEstimate);
    if (!batchVelocity.allowed) {
      return NextResponse.json(
        { error: batchVelocity.reason || "Admin daily payout velocity limit exceeded." },
        { status: 429 }
      );
    }

    let processedCount = 0;
    let heldCount = 0;
    let skippedCount = 0;
    let needsReconciliationCount = 0;
    let rejectedCount = 0;
    const rejectionReasons: string[] = [];
    let runningTotal = 0;

    let approvalBlockedCount = 0;
    let cachedCapCfg: { instantMaxNgn?: number } | null = null;
    let cachedRoleAccess: { role: any } | null = null;
    if (!isTestMode) {
      const { getWithdrawalCapConfig } = await import("@/lib/security/withdrawalSecurityGate");
      const { resolveAdminRole } = await import("@/lib/security/adminRbac");
      [cachedCapCfg, cachedRoleAccess] = await Promise.all([
        getWithdrawalCapConfig(),
        resolveAdminRole(adminEmail),
      ]);
    }
    const { checkOrCreatePayoutApproval, markPayoutApprovalExecuted } = await import(
      "@/lib/security/payoutApprovals"
    );

    for (const payment of queuedPayments) {
      if (payment?.metadata?.admin_paused === true) {
        skippedCount++;
        continue;
      }
      const netDisburseAmount = getNetDisburseAmount(payment);
      const bankCode = String(payment.metadata?.bankCode || payment.metadata?.bank_code || "").trim();
      if (!bankCode) continue;

      if (runningTotal + netDisburseAmount > floatBalance) {
        heldCount++;
        continue;
      }

      const refLockKey = `lock:admin_payout:${payment.reference}`;
      const refToken = await acquirePayoutLock(refLockKey, 120);
      if (!refToken) {
        skippedCount++;
        continue;
      }

      try {
        // 1b. Enforce Maker-Checker dual approval on batch payouts before touching gateway
        let approvalRequestId: string | undefined;
        if (!isTestMode && cachedRoleAccess) {
          const approvalRes = await checkOrCreatePayoutApproval({
            reference: payment.reference,
            requestType: "bulk_payout",
            grossAmount: Number(payment.amount || 0),
            netAmount: netDisburseAmount,
            instantMaxNgn: Number(cachedCapCfg?.instantMaxNgn || 50_000),
            riskScore: Number(payment.metadata?.risk_score || 0),
            makerEmail: adminEmail,
            makerRole: cachedRoleAccess.role,
            reason: `Admin batch payout [${payment.reference}]`,
          });
          if (!approvalRes.readyToExecute) {
            approvalBlockedCount++;
            continue;
          }
          approvalRequestId = approvalRes.requestId;
        }

        // 2. Mandatory Pre-Dispatch Security Gate (includes 24h auto-restore, deferred verify, ledger & cap check)
        const gateRes = await runPreDispatchSecurityGateForPayment(
          payment,
          "admin_batch",
          adminEmail,
          { isTestMode }
        );

        if (gateRes.outcome === "auto_restored") {
          autoRestoredCount++;
          continue;
        }
        if (gateRes.outcome === "settled_success") {
          reconciledCount++;
          continue;
        }
        if (gateRes.outcome === "kept_processing") {
          needsReconciliationCount++;
          continue;
        }
        if (gateRes.outcome === "blocked") {
          blockedBySecurityCount++;
          continue;
        }
        if (gateRes.outcome === "hold_review") {
          heldForReviewCount++;
          continue;
        }

        const resolvedAccountNumber = gateRes.accountNumber;
        const resolvedAccountName = gateRes.resolvedAccountName || "Paayh User";
        const nowIso = new Date().toISOString();

        const { data: claimedRow } = await supabaseAdmin
          .from("payments")
          .update({
            status: "processing",
            metadata: {
              ...(payment.metadata || {}),
              accountName: resolvedAccountName,
              batch_claimed_at: nowIso,
              batch_claimed_by: adminEmail,
              last_dispatch_reference: payment.reference,
              security_status: "cleared",
              risk_score: gateRes.riskScore,
              security_checked_at: nowIso,
            },
          })
          .eq("id", payment.id)
          .in("status", ["queued", "pending"])
          .select("id")
          .maybeSingle();

        if (!claimedRow) {
          skippedCount++;
          continue;
        }

        if (!isTestMode) {
          const verifyRes = await verifyKoraPayoutBeforeDispatch(
            payment,
            adminEmail,
            "admin_manual_batch",
            false
          );
          if (verifyRes.outcome === "already_settled") {
            reconciledCount++;
            continue;
          }
          if (verifyRes.outcome === "still_processing" || verifyRes.outcome === "ambiguous_verify_error") {
            needsReconciliationCount++;
            continue;
          }

          if (gateRes.clearanceTicket) {
            const consumed = await consumeWithdrawalClearanceTicket(gateRes.clearanceTicket, {
              source: "admin_batch",
              reference: payment.reference,
              userEmail: String(payment.user_email || "").toLowerCase().trim(),
              grossAmount: Number(payment.amount || 0),
              netAmount: netDisburseAmount,
              bankCode,
              accountLast4: resolvedAccountNumber.slice(-4),
            });
            if (!consumed.valid) {
              await supabaseAdmin
                .from("payments")
                .update({
                  status: "queued",
                  metadata: {
                    ...(payment.metadata || {}),
                    security_status: "blocked",
                    security_reasons: [consumed.reason || "Clearance ticket invalid or replayed"],
                    security_checked_at: new Date().toISOString(),
                  },
                })
                .eq("id", payment.id)
                .eq("status", "processing");
              blockedBySecurityCount++;
              continue;
            }
          }
        }

        let pStatus = "processing";
        let gatewayRef = "";

        if (isTestMode) {
          pStatus = "success";
          gatewayRef = `test_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        } else {
          // Persist last_dispatch_reference & dispatched_at BEFORE hitting Kora
          await supabaseAdmin
            .from("payments")
            .update({
              metadata: {
                ...(payment.metadata || {}),
                accountName: resolvedAccountName,
                last_dispatch_reference: payment.reference,
                dispatched_at: nowIso,
                security_status: "cleared",
                risk_score: gateRes.riskScore,
              },
            })
            .eq("id", payment.id);

          const payoutRes = await PayoutProvider.initiatePayout({
            reference: payment.reference,
            amount: netDisburseAmount,
            bankCode,
            accountNumber: resolvedAccountNumber,
            accountName: resolvedAccountName,
            customerEmail: payment.user_email,
            narration: "Paayh Withdrawal",
          });
          pStatus = payoutRes.status === "success" ? "success" : "processing";
          gatewayRef = payoutRes.reference || payment.reference;
        }

        const dispatchMeta = {
          gateway_status: pStatus,
          gateway_reference: gatewayRef,
          last_dispatch_reference: payment.reference,
          manual_admin_dispatched_at: new Date().toISOString(),
          dispatched_by: adminEmail,
          simulated_test: isTestMode,
          needs_reconciliation: false,
          security_status: "cleared",
        };

        if (pStatus === "success") {
          await settleWithdrawalByReference(
            payment.reference,
            "success",
            "admin_manual_batch_dispatched",
            dispatchMeta
          );
        } else {
          await supabaseAdmin
            .from("payments")
            .update({
              status: pStatus,
              metadata: { ...(payment.metadata || {}), ...dispatchMeta },
            })
            .eq("id", payment.id);
        }

        if (approvalRequestId) {
          await markPayoutApprovalExecuted(approvalRequestId, adminEmail);
        }

        runningTotal += netDisburseAmount;
        processedCount++;
      } catch (payoutErr) {
        const fallbackStatus = await handleDisbursementFailure(
          payment,
          payoutErr,
          "Gateway rejected disbursement pre-dispatch"
        );
        if (fallbackStatus === "processing") {
          needsReconciliationCount++;
        } else {
          rejectedCount++;
          const reason = classifyPayoutDispatchError(payoutErr).message;
          if (reason && !rejectionReasons.includes(reason)) {
            rejectionReasons.push(reason);
          }
        }
      } finally {
        await releasePayoutLock(refLockKey, refToken);
      }
    }

    await invalidatePayoutCaches();
    await recordAdminAuditTrail({
      adminEmail,
      action: "admin_payout_batch",
      targetType: "payout_batch",
      reason: isTestMode ? "Manual test-mode payout batch" : "Manual live payout batch",
      newState: {
        processedCount,
        reconciledCount,
        autoRestoredCount,
        blockedBySecurityCount,
        heldForReviewCount,
        approvalBlockedCount,
        needsReconciliationCount,
        heldCount,
        skippedCount,
        runningTotal,
        isTestMode,
      },
      req,
    });

    const rejectionSummary =
      rejectionReasons.length > 0 ? ` Gateway reason: ${rejectionReasons.slice(0, 2).join("; ")}.` : "";

    return NextResponse.json({
      success: true,
      message: isTestMode
        ? `Manual test payout batch completed! Settled: ${processedCount} withdrawals in Test Simulation Mode.`
        : `Manual payout batch finished. Dispatched: ${processedCount}, Reconciled: ${reconciledCount}, Auto-Restored (>24h): ${autoRestoredCount}, Blocked: ${blockedBySecurityCount}, Review Hold: ${heldForReviewCount}, Pending Verification: ${needsReconciliationCount}, Held (Float): ${heldCount}, Re-queued: ${rejectedCount}.${rejectionSummary}`,
      processedCount,
      reconciledCount,
      autoRestoredCount,
      blockedBySecurityCount,
      heldForReviewCount,
      approvalBlockedCount,
      needsReconciliationCount,
      heldCount,
      rejectedCount,
      rejectionReasons,
      skippedCount,
      floatBalance,
      isTestMode,
    });
  } finally {
    await releasePayoutLock(batchLockKey, batchLockToken);
  }
}
