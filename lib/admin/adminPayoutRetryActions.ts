import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { invalidateCachedProfile } from "@/lib/utils/cache";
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

export async function handleRetrySinglePayout(params: {
  adminEmail: string;
  reference?: string;
  isTestMode: boolean;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, reference, isTestMode, req } = params;
  if (!reference) {
    return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
  }

  const refLockKey = `lock:admin_payout:${reference}`;
  const refToken = await acquirePayoutLock(refLockKey, 120);
  if (!refToken) {
    return NextResponse.json(
      { error: `Payout "${reference}" is currently being processed or lock service is unavailable.` },
      { status: 409 }
    );
  }

  try {
    const { data: payment, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("reference", reference)
      .eq("type", "withdrawal")
      .maybeSingle();

    if (fetchErr || !payment) {
      return NextResponse.json({ error: `Withdrawal with reference "${reference}" not found.` }, { status: 404 });
    }

    const currentStatus = String(payment.status || "").toLowerCase();
    const needsReconciliation = Boolean(payment.metadata?.needs_reconciliation);

    if (currentStatus === "success") {
      return NextResponse.json(
        { error: `Withdrawal "${reference}" is already settled (success) and cannot be retried.` },
        { status: 409 }
      );
    }

    if (currentStatus === "processing" && !needsReconciliation) {
      return NextResponse.json(
        { error: `Withdrawal "${reference}" is currently processing at the gateway. Wait for webhook settlement before retrying.` },
        { status: 409 }
      );
    }

    // Reconciliation retry on an ambiguous "processing" row: verify Kora status first, never blindly re-disburse
    if (currentStatus === "processing" && needsReconciliation) {
      if (isTestMode) {
        return NextResponse.json({ error: "Reconciliation retry cannot run in test mode." }, { status: 400 });
      }
      const verifyRes = await verifyKoraPayoutBeforeDispatch(payment, adminEmail, "admin_single_reconcile", true);
      await invalidatePayoutCaches();
      if (verifyRes.outcome === "already_settled") {
        await recordAdminAuditTrail({
          adminEmail,
          action: "admin_payout_reconcile_single",
          targetId: reference,
          targetType: "withdrawal",
          reason: `Reconciled processing payout via Kora verify -> ${verifyRes.status}`,
          previousState: { status: currentStatus },
          newState: { status: verifyRes.status },
          req,
        });
        return NextResponse.json({
          success: true,
          reconciled: true,
          status: verifyRes.status,
          reference,
          message: `Payout [${reference}] verified with Kora and settled as ${verifyRes.status}.`,
        });
      }
      if (verifyRes.outcome === "still_processing" || verifyRes.outcome === "ambiguous_verify_error") {
        return NextResponse.json(
          {
            error:
              verifyRes.outcome === "still_processing"
                ? `Withdrawal "${reference}" is still processing at Kora.`
                : `Kora verification inconclusive for "${reference}". Kept in processing for safety.`,
            status: "processing",
            needsReconciliation: true,
          },
          { status: 409 }
        );
      }
    } else if (!["queued", "pending", "failed"].includes(currentStatus)) {
      return NextResponse.json(
        { error: `Withdrawal "${reference}" has non-retryable status "${payment.status}".` },
        { status: 409 }
      );
    }

    const withdrawAmount = parseFloat(payment.amount);
    const userEmail = payment.user_email.toLowerCase().trim();
    const { bankCode, accountNumber, accountName } = payment.metadata || {};
    if (!bankCode || !accountNumber) {
      return NextResponse.json({ error: "Missing destination bank details in payment record." }, { status: 400 });
    }

    if (!isTestMode && currentStatus !== "processing") {
      const preVerify = await verifyKoraPayoutBeforeDispatch(payment, adminEmail, "admin_single_retry_precheck", false);
      if (preVerify.outcome === "already_settled") {
        await invalidatePayoutCaches();
        return NextResponse.json({
          success: true,
          reconciled: true,
          status: preVerify.status,
          reference,
          message: `Payout [${reference}] was already completed at Kora and has been settled cleanly.`,
        });
      }
      if (preVerify.outcome === "still_processing" || preVerify.outcome === "ambiguous_verify_error") {
        await invalidatePayoutCaches();
        return NextResponse.json(
          {
            error: `Payout "${reference}" cannot be retried right now because Kora status is processing or inconclusive.`,
            status: "processing",
            needsReconciliation: true,
          },
          { status: 409 }
        );
      }
    }

    let dispatchRef = reference;
    if (currentStatus === "failed") {
      // Security & Gateway Integrity: mint a fresh gateway reference on retry so Kora does not reject duplicate reference
      dispatchRef = `${reference}_r${Date.now()}`;
      const retryDeductRef = `payout_retry_${reference}_${Date.now()}`;
      const { data: deductRes, error: deductErr } = await supabaseAdmin.rpc("deduct_wallet_atomic", {
        p_user_email: userEmail,
        p_amount: withdrawAmount,
        p_reason: "withdrawal_debit",
        p_reference: retryDeductRef,
      });

      if (deductErr || !deductRes?.success) {
        return NextResponse.json(
          { error: deductRes?.error || "Insufficient balance or concurrent update." },
          { status: 400 }
        );
      }

      const { data: transitioned, error: transErr } = await supabaseAdmin
        .from("payments")
        .update({
          status: "processing",
          metadata: {
            ...(payment.metadata || {}),
            retry_deduct_reference: retryDeductRef,
            retried_from_failed_at: new Date().toISOString(),
            claimed_by: adminEmail,
          },
        })
        .eq("id", payment.id)
        .eq("status", "failed")
        .select("id")
        .maybeSingle();

      if (transErr || !transitioned) {
        await supabaseAdmin.rpc("refund_wallet_atomic", {
          p_user_email: userEmail,
          p_amount: withdrawAmount,
          p_reason: `admin_payout_retry_conflict_rollback:${reference}`,
          p_reference: retryDeductRef,
        });
        return NextResponse.json(
          { error: "Payout status changed concurrently. Deducted amount was safely refunded." },
          { status: 409 }
        );
      }

      await invalidateCachedProfile(userEmail);
    } else if (currentStatus !== "processing") {
      const { data: claimedRow } = await supabaseAdmin
        .from("payments")
        .update({
          status: "processing",
          metadata: {
            ...(payment.metadata || {}),
            claimed_at: new Date().toISOString(),
            claimed_by: adminEmail,
          },
        })
        .eq("id", payment.id)
        .in("status", ["queued", "pending"])
        .select("id")
        .maybeSingle();

      if (!claimedRow) {
        return NextResponse.json(
          { error: `Payout "${reference}" status changed concurrently and can no longer be retried.` },
          { status: 409 }
        );
      }
    }

    const netDisburseAmount = getNetDisburseAmount(payment);
    try {
      let newStatus = "processing";
      let gatewayRef = "";

      if (isTestMode) {
        newStatus = "success";
        gatewayRef = `test_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      } else {
        const payoutRes = await PayoutProvider.initiatePayout({
          reference: dispatchRef,
          amount: netDisburseAmount,
          bankCode,
          accountNumber,
          accountName: accountName || "Paayh User",
          customerEmail: userEmail,
          narration: `Paayh Withdrawal to ${accountName || "User"}`,
        });
        newStatus = payoutRes.status === "success" ? "success" : "processing";
        gatewayRef = payoutRes.reference || dispatchRef;
      }

      const retryMeta = {
        gateway_status: newStatus,
        gateway_reference: gatewayRef,
        admin_retried_at: new Date().toISOString(),
        retried_by: adminEmail,
        simulated_test: isTestMode,
        needs_reconciliation: false,
      };

      if (newStatus === "success") {
        await settleWithdrawalByReference(reference, "success", "admin_single_retry_dispatched", retryMeta);
      } else {
        await supabaseAdmin
          .from("payments")
          .update({
            status: newStatus,
            metadata: { ...(payment.metadata || {}), ...retryMeta },
          })
          .eq("reference", reference);
      }

      await invalidatePayoutCaches();
      await recordAdminAuditTrail({
        adminEmail,
        action: "admin_payout_retry_single",
        targetId: reference,
        targetType: "withdrawal",
        reason: `Admin single payout retry (${currentStatus} -> ${newStatus})`,
        previousState: { status: currentStatus, amount: withdrawAmount },
        newState: { status: newStatus, netDisburseAmount, isTestMode },
        req,
      });

      return NextResponse.json({
        success: true,
        message: isTestMode
          ? `Payout [${reference}] settled successfully in Test Simulation Mode!`
          : `Payout successfully dispatched to bank! Current status: ${newStatus}.`,
        status: newStatus,
        reference,
        isTestMode,
      });
    } catch (payoutErr) {
      const nextStatus = await handleDisbursementFailure(payment, payoutErr, "Retry rejected pre-dispatch");
      await invalidatePayoutCaches();

      if (nextStatus === "processing") {
        return NextResponse.json({
          success: true,
          status: "processing",
          needsReconciliation: true,
          message: `Gateway returned an ambiguous response for [${reference}]. Kept as processing for verification.`,
          reference,
        });
      }

      return NextResponse.json({
        success: true,
        queued: true,
        status: "queued",
        message: `Disbursement [${reference}] was placed back in queue after pre-dispatch rejection.`,
        reference,
      });
    }
  } finally {
    await releasePayoutLock(refLockKey, refToken);
  }
}

export async function handleRetryBulkPayouts(params: {
  adminEmail: string;
  references?: unknown;
  isTestMode: boolean;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, references, isTestMode, req } = params;
  const targetRefs: string[] = Array.isArray(references) && references.length > 0 ? references : [];

  let query = supabaseAdmin
    .from("payments")
    .select("*")
    .eq("type", "withdrawal")
    .in("status", ["queued", "pending"]);

  if (targetRefs.length > 0) {
    query = query.in("reference", targetRefs);
  }

  const { data: targets, error: targetErr } = await query.limit(50);
  if (targetErr || !targets || targets.length === 0) {
    return NextResponse.json({
      success: true,
      message: "No eligible queued or pending payouts to retry (completed, processing, and refunded failed payouts are excluded).",
    });
  }

  let successCount = 0;
  let queuedCount = 0;
  let skippedCount = 0;
  let reconciledCount = 0;
  let needsReconciliationCount = 0;

  for (const t of targets) {
    if (!["queued", "pending"].includes(String(t.status || "").toLowerCase())) {
      skippedCount++;
      continue;
    }

    const netDisburseAmount = getNetDisburseAmount(t);
    const { bankCode, accountNumber, accountName } = t.metadata || {};
    if (!bankCode || !accountNumber) continue;

    const refLockKey = `lock:admin_payout:${t.reference}`;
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
            ...(t.metadata || {}),
            bulk_claimed_at: new Date().toISOString(),
            bulk_claimed_by: adminEmail,
          },
        })
        .eq("id", t.id)
        .in("status", ["queued", "pending"])
        .select("id")
        .maybeSingle();

      if (!claimedRow) {
        skippedCount++;
        continue;
      }

      if (!isTestMode) {
        const preVerify = await verifyKoraPayoutBeforeDispatch(t, adminEmail, "admin_bulk_retry", false);
        if (preVerify.outcome === "already_settled") {
          reconciledCount++;
          continue;
        }
        if (preVerify.outcome === "still_processing" || preVerify.outcome === "ambiguous_verify_error") {
          needsReconciliationCount++;
          continue;
        }
      }

      let pStatus = "processing";
      let gRef = "";

      if (isTestMode) {
        pStatus = "success";
        gRef = `test_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      } else {
        const payoutRes = await PayoutProvider.initiatePayout({
          reference: t.reference,
          amount: netDisburseAmount,
          bankCode,
          accountNumber,
          accountName: accountName || "Paayh User",
          customerEmail: t.user_email,
          narration: `Paayh Withdrawal to ${accountName || "User"}`,
        });
        pStatus = payoutRes.status === "success" ? "success" : "processing";
        gRef = payoutRes.reference || t.reference;
      }

      const bulkMeta = {
        gateway_status: pStatus,
        gateway_reference: gRef,
        admin_bulk_retried_at: new Date().toISOString(),
        retried_by: adminEmail,
        simulated_test: isTestMode,
        needs_reconciliation: false,
      };

      if (pStatus === "success") {
        await settleWithdrawalByReference(t.reference, "success", "admin_bulk_retry_dispatched", bulkMeta);
      } else {
        await supabaseAdmin
          .from("payments")
          .update({
            status: pStatus,
            metadata: { ...(t.metadata || {}), ...bulkMeta },
          })
          .eq("id", t.id);
      }

      successCount++;
    } catch (payoutErr) {
      const nextStatus = await handleDisbursementFailure(t, payoutErr, "Bulk retry rejected pre-dispatch");
      if (nextStatus === "processing") {
        needsReconciliationCount++;
      } else {
        queuedCount++;
      }
    } finally {
      await releasePayoutLock(refLockKey, refToken);
    }
  }

  await invalidatePayoutCaches();
  await recordAdminAuditTrail({
    adminEmail,
    action: "admin_payout_retry_bulk",
    targetType: "payout_batch",
    reason: `Admin bulk payout retry (${targetRefs.length || targets.length} requested)`,
    newState: { successCount, reconciledCount, needsReconciliationCount, queuedCount, skippedCount, isTestMode },
    req,
  });

  return NextResponse.json({
    success: true,
    message: isTestMode
      ? `Bulk retry complete in Test Mode. Settled: ${successCount}.`
      : `Bulk retry complete. Dispatched: ${successCount}, Reconciled: ${reconciledCount}, Pending Verification: ${needsReconciliationCount}, Queued: ${queuedCount}.`,
    successCount,
    reconciledCount,
    needsReconciliationCount,
    queuedCount,
    skippedCount,
    isTestMode,
  });
}
