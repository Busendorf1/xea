import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  acquirePayoutLock,
  getNetDisburseAmount,
  handleDisbursementFailure,
  invalidatePayoutCaches,
  releasePayoutLock,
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

export async function handleProcessAllQueuedPayouts(params: {
  adminEmail: string;
  isTestMode: boolean;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, isTestMode, req } = params;
  const batchLockKey = "lock:admin_payout_batch";
  const batchLockToken = await acquirePayoutLock(batchLockKey, 180);
  if (!batchLockToken) {
    return NextResponse.json(
      { error: "Unable to acquire payout batch lock (batch already running or lock service unavailable)." },
      { status: 409 }
    );
  }

  try {
    let floatBalance = Infinity;
    if (!isTestMode) {
      try {
        floatBalance = await KoraService.getNairaBalance();
        if (floatBalance <= 0) {
          return NextResponse.json(
            {
              error: "Cannot process payouts: Kora float balance is ₦0.00. Please top up your Kora balance first.",
              floatBalance: 0,
              canSimulate: process.env.NODE_ENV !== "production",
            },
            { status: 400 }
          );
        }
      } catch {
        return NextResponse.json(
          {
            error: "Could not verify Kora balance. Please retry shortly.",
            canSimulate: process.env.NODE_ENV !== "production",
          },
          { status: 500 }
        );
      }
    }

    // Reconcile any processing rows flagged with needs_reconciliation via verifyPayout first
    let reconciledCount = 0;
    if (!isTestMode) {
      const { data: needsReconRows } = await supabaseAdmin
        .from("payments")
        .select("*")
        .eq("type", "withdrawal")
        .eq("status", "processing")
        .contains("metadata", { needs_reconciliation: true })
        .order("created_at", { ascending: true })
        .limit(50);

      for (const reconRow of needsReconRows || []) {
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
        message:
          reconciledCount > 0
            ? `Reconciled ${reconciledCount} in-flight payouts. No queued or pending payouts left.`
            : "No queued or pending payouts found to process.",
      });
    }

    let processedCount = 0;
    let heldCount = 0;
    let skippedCount = 0;
    let needsReconciliationCount = 0;
    let runningTotal = 0;

    for (const payment of queuedPayments) {
      const netDisburseAmount = getNetDisburseAmount(payment);
      const { bankCode, accountNumber, accountName } = payment.metadata || {};
      if (!bankCode || !accountNumber) continue;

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
        const { data: claimedRow } = await supabaseAdmin
          .from("payments")
          .update({
            status: "processing",
            metadata: {
              ...(payment.metadata || {}),
              batch_claimed_at: new Date().toISOString(),
              batch_claimed_by: adminEmail,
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
        }

        let pStatus = "processing";
        let gatewayRef = "";

        if (isTestMode) {
          pStatus = "success";
          gatewayRef = `test_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        } else {
          const payoutRes = await PayoutProvider.initiatePayout({
            reference: payment.reference,
            amount: netDisburseAmount,
            bankCode,
            accountNumber,
            accountName: accountName || "Paayh User",
            customerEmail: payment.user_email,
            narration: `Paayh Withdrawal to ${accountName || "User"}`,
          });
          pStatus = payoutRes.status === "success" ? "success" : "processing";
          gatewayRef = payoutRes.reference || payment.reference;
        }

        const dispatchMeta = {
          gateway_status: pStatus,
          gateway_reference: gatewayRef,
          manual_admin_dispatched_at: new Date().toISOString(),
          dispatched_by: adminEmail,
          simulated_test: isTestMode,
          needs_reconciliation: false,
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
        needsReconciliationCount,
        heldCount,
        skippedCount,
        runningTotal,
        isTestMode,
      },
      req,
    });

    return NextResponse.json({
      success: true,
      message: isTestMode
        ? `Manual test payout batch completed! Settled: ${processedCount} withdrawals in Test Simulation Mode.`
        : `Manual payout batch finished. Dispatched: ${processedCount}, Reconciled: ${reconciledCount}, Pending Verification: ${needsReconciliationCount}, Held: ${heldCount}.`,
      processedCount,
      reconciledCount,
      needsReconciliationCount,
      heldCount,
      skippedCount,
      floatBalance,
      isTestMode,
    });
  } finally {
    await releasePayoutLock(batchLockKey, batchLockToken);
  }
}
