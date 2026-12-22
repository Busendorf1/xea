import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { checkAdminVelocityLimit, recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  consumeWithdrawalClearanceTicket,
} from "@/lib/security/withdrawalSecurityGate";
import {
  getAutoRestoreExpiryDetails,
  restoreSingleExpiredWithdrawal,
  sweepExpiredWithdrawalsForAutoRestore,
} from "@/lib/services/payoutAutoRestoreService";
import {
  acquirePayoutLock,
  classifyPayoutDispatchError,
  getNetDisburseAmount,
  handleDisbursementFailure,
  inspectPaymentDestinationDetails,
  invalidatePayoutCaches,
  releasePayoutLock,
  resolveDecryptedAccountNumber,
  runPreDispatchSecurityGateForPayment,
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

  const velocity = await checkAdminVelocityLimit(adminEmail, 0);
  if (!velocity.allowed) {
    return NextResponse.json(
      { error: velocity.reason || "Admin action velocity limit exceeded." },
      { status: 429 }
    );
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

    if (payment.metadata?.admin_paused === true) {
      return NextResponse.json(
        { error: `Withdrawal "${reference}" is paused by admin. Click Resume before retrying.` },
        { status: 409 }
      );
    }

    // 1. 24-hour auto-restore check runs FIRST — NEVER allow admin retry to bypass or reset the 24h clock!
    if (!isTestMode) {
      const expiry = getAutoRestoreExpiryDetails(payment, 24);
      if (expiry.expired) {
        const restored = await restoreSingleExpiredWithdrawal(
          payment,
          adminEmail,
          "admin_single_retry_expired"
        );
        if (restored.outcome === "restored") {
          await recordAdminAuditTrail({
            adminEmail,
            action: "admin_payout_auto_restore_24h",
            targetId: reference,
            targetType: "withdrawal",
            reason: `Retry blocked: withdrawal exceeded 24h (${expiry.ageHours.toFixed(1)}h); balance auto-restored`,
            previousState: { status: currentStatus },
            newState: { status: "failed", auto_restored_24h: true, restoredAmount: restored.restoredAmount },
            req,
          });
          return NextResponse.json(
            {
              success: true,
              autoRestored: true,
              status: "failed",
              reference,
              message: restored.reason,
            },
            { status: 200 }
          );
        }
        if (restored.outcome === "settled_success") {
          return NextResponse.json({
            success: true,
            reconciled: true,
            status: "success",
            reference,
            message: restored.reason,
          });
        }
        if (restored.outcome === "kept_processing") {
          return NextResponse.json(
            {
              error: restored.reason,
              status: "processing",
              needsReconciliation: true,
              reference,
            },
            { status: 409 }
          );
        }
        if (restored.outcome === "error") {
          return NextResponse.json(
            { error: `Expired (>24h) auto-restore failed: ${restored.reason}` },
            { status: 500 }
          );
        }
      }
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
    const netDisburseAmount = getNetDisburseAmount(payment);
    const userEmail = payment.user_email.toLowerCase().trim();

    // Enforce real NGN admin velocity cap & Maker-Checker dual approval for >= instantMaxNgn (default ₦50,000)
    let singleApprovalRequestId: string | undefined;
    if (!isTestMode) {
      const { getWithdrawalCapConfig } = await import("@/lib/security/withdrawalSecurityGate");
      const { resolveAdminRole } = await import("@/lib/security/adminRbac");
      const { checkOrCreatePayoutApproval } = await import("@/lib/security/payoutApprovals");
      const [capCfg, roleAccess] = await Promise.all([
        getWithdrawalCapConfig(),
        resolveAdminRole(adminEmail),
      ]);
      const approvalRes = await checkOrCreatePayoutApproval({
        reference,
        requestType: "single_payout",
        grossAmount: withdrawAmount,
        netAmount: netDisburseAmount,
        instantMaxNgn: Number(capCfg?.instantMaxNgn || 50_000),
        makerEmail: adminEmail,
        makerRole: roleAccess.role,
        reason: `Admin retry single payout [${reference}]`,
      });
      if (!approvalRes.readyToExecute) {
        return NextResponse.json(
          {
            success: false,
            requiresApproval: true,
            approvalStatus: approvalRes.status,
            requestId: approvalRes.requestId,
            error: approvalRes.error || "Dual admin approval required before executing this payout.",
          },
          { status: approvalRes.httpStatus || 202 }
        );
      }
      singleApprovalRequestId = approvalRes.requestId;
      const amtVelocity = await checkAdminVelocityLimit(adminEmail, withdrawAmount);
      if (!amtVelocity.allowed) {
        return NextResponse.json(
          { error: amtVelocity.reason || "Admin daily velocity limit exceeded." },
          { status: 429 }
        );
      }
    }
    const dest = inspectPaymentDestinationDetails(payment);
    if (!dest.ok) {
      return NextResponse.json(
        {
          error:
            dest.diagnostic ||
            "Missing or undecryptable destination bank details in payment record.",
          code: dest.status.toUpperCase(),
        },
        { status: 400 }
      );
    }
    const bankCode = dest.bankCode;
    const decryptedAccountNumber = dest.accountNumber;

    // 2. Security gate BEFORE pre-verify / wallet deduction (for 'failed' rows, checks standing/bans/holds/caps BEFORE deducting!)
    const gateRes = await runPreDispatchSecurityGateForPayment(
      payment,
      "admin_single",
      adminEmail,
      {
        skipAutoRestore: true, // Already checked above
        mode: currentStatus === "failed" ? "initiate" : "pre_debited",
        isTestMode,
      }
    );

    if (gateRes.outcome === "auto_restored") {
      return NextResponse.json({ success: true, autoRestored: true, status: "failed", reference, message: gateRes.reason });
    }
    if (gateRes.outcome === "settled_success") {
      return NextResponse.json({ success: true, reconciled: true, status: "success", reference, message: gateRes.reason });
    }
    if (gateRes.outcome === "kept_processing") {
      return NextResponse.json({ error: gateRes.reason, status: "processing", needsReconciliation: true }, { status: 409 });
    }
    if (gateRes.outcome === "blocked") {
      await invalidatePayoutCaches();
      return NextResponse.json(
        {
          error: `Security gate blocked retry for "${reference}": ${gateRes.reason}`,
          securityStatus: "blocked",
          reasons: gateRes.reasons,
          code: gateRes.code,
          riskScore: gateRes.riskScore,
        },
        { status: 403 }
      );
    }
    if (gateRes.outcome === "hold_review") {
      await invalidatePayoutCaches();
      return NextResponse.json(
        {
          error: `Retry held for security review on "${reference}": ${gateRes.reason}`,
          securityStatus: "hold_review",
          reasons: gateRes.reasons,
          code: gateRes.code,
          riskScore: gateRes.riskScore,
        },
        { status: 409 }
      );
    }

    const resolvedAccountName = gateRes.resolvedAccountName || "Paayh User";
    const resolvedAccountNumber = gateRes.accountNumber || decryptedAccountNumber;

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

    // Consume single-use clearanceTicket immediately before wallet debit / dispatch
    if (!isTestMode && gateRes.clearanceTicket) {
      const consumed = await consumeWithdrawalClearanceTicket(gateRes.clearanceTicket, {
        source: "admin_single",
        reference,
        userEmail,
        grossAmount: withdrawAmount,
        netAmount: netDisburseAmount,
        bankCode,
        accountLast4: resolvedAccountNumber.slice(-4),
      });
      if (!consumed.valid) {
        return NextResponse.json(
          { error: consumed.reason || "Security clearance ticket invalid or already used." },
          { status: 403 }
        );
      }
    }

    let dispatchRef = reference;
    const nowIso = new Date().toISOString();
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
            accountName: resolvedAccountName,
            retry_deduct_reference: retryDeductRef,
            last_dispatch_reference: dispatchRef,
            retried_from_failed_at: nowIso,
            dispatched_at: nowIso,
            claimed_by: adminEmail,
            security_status: "cleared",
            risk_score: gateRes.riskScore,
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
            accountName: resolvedAccountName,
            last_dispatch_reference: dispatchRef,
            claimed_at: nowIso,
            dispatched_at: nowIso,
            claimed_by: adminEmail,
            security_status: "cleared",
            risk_score: gateRes.riskScore,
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
    } else {
      // Reconciliation 404 row already in processing: persist last_dispatch_reference before calling Kora
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...(payment.metadata || {}),
            accountName: resolvedAccountName,
            last_dispatch_reference: dispatchRef,
            dispatched_at: nowIso,
            security_status: "cleared",
            risk_score: gateRes.riskScore,
          },
        })
        .eq("id", payment.id);
    }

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
          accountNumber: resolvedAccountNumber,
          accountName: resolvedAccountName,
          customerEmail: userEmail,
          narration: "Paayh Withdrawal",
        });
        newStatus = payoutRes.status === "success" ? "success" : "processing";
        gatewayRef = payoutRes.reference || dispatchRef;
      }

      const retryMeta = {
        gateway_status: newStatus,
        gateway_reference: gatewayRef,
        last_dispatch_reference: dispatchRef,
        admin_retried_at: new Date().toISOString(),
        retried_by: adminEmail,
        simulated_test: isTestMode,
        needs_reconciliation: false,
        security_status: "cleared",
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

      if (singleApprovalRequestId) {
        const { markPayoutApprovalExecuted } = await import("@/lib/security/payoutApprovals");
        await markPayoutApprovalExecuted(singleApprovalRequestId, adminEmail);
      }

      await invalidatePayoutCaches();
      await recordAdminAuditTrail({
        adminEmail,
        action: "admin_payout_retry_single",
        targetId: reference,
        targetType: "withdrawal",
        reason: `Admin single payout retry (${currentStatus} -> ${newStatus})`,
        previousState: { status: currentStatus, amount: withdrawAmount },
        newState: { status: newStatus, netDisburseAmount, dispatchRef, isTestMode },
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
      const nextStatus = await handleDisbursementFailure(
        { ...payment, metadata: { ...(payment.metadata || {}), last_dispatch_reference: dispatchRef } },
        payoutErr,
        "Retry rejected pre-dispatch"
      );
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

      const reason = classifyPayoutDispatchError(payoutErr).message;
      return NextResponse.json({
        success: true,
        queued: true,
        status: "queued",
        reason,
        message: `Disbursement [${reference}] was placed back in queue after pre-dispatch rejection: ${reason}`,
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

  const velocity = await checkAdminVelocityLimit(adminEmail, 0);
  if (!velocity.allowed) {
    return NextResponse.json(
      { error: velocity.reason || "Admin action velocity limit exceeded." },
      { status: 429 }
    );
  }

  // Acquire global batch mutex matching handleProcessAllQueuedPayouts
  const batchLockKey = "lock:admin_payout_batch";
  const batchLockToken = await acquirePayoutLock(batchLockKey, 180);
  if (!batchLockToken) {
    return NextResponse.json(
      { error: "Unable to acquire payout batch lock (another batch operation is currently running)." },
      { status: 409 }
    );
  }

  try {
    let autoRestoredCount = 0;
    let reconciledCount = 0;
    let blockedBySecurityCount = 0;
    let heldForReviewCount = 0;

    if (!isTestMode) {
      const sweep = await sweepExpiredWithdrawalsForAutoRestore({
        limit: 100,
        actorEmail: adminEmail,
        source: "admin_bulk_retry_auto_restore",
      });
      autoRestoredCount += sweep.restoredCount;
      reconciledCount += sweep.settledSuccessCount;
    }

    const targetRefs: string[] = Array.isArray(references) && references.length > 0 ? references : [];

    let query = supabaseAdmin
      .from("payments")
      .select("*")
      .eq("type", "withdrawal")
      .in("status", isTestMode ? ["queued", "pending"] : ["queued", "pending", "processing"]);

    if (targetRefs.length > 0) {
      query = query.in("reference", targetRefs);
    }

    const { data: rawTargets, error: targetErr } = await query.limit(50);
    const targets = (rawTargets || []).filter((t: any) => {
      if (t?.metadata?.admin_paused === true) return false;
      const st = String(t.status || "").toLowerCase();
      if (st === "queued" || st === "pending") return true;
      return !isTestMode && st === "processing" && Boolean(t.metadata?.needs_reconciliation);
    });

    if (targetErr || targets.length === 0) {
      await invalidatePayoutCaches();
      return NextResponse.json({
        success: true,
        autoRestoredCount,
        reconciledCount,
        blockedBySecurityCount,
        heldForReviewCount,
        message:
          autoRestoredCount > 0 || reconciledCount > 0
            ? `Auto-restored ${autoRestoredCount} expired (>24h) and reconciled ${reconciledCount} payouts. No eligible queued or pending payouts left.`
            : "No eligible queued or pending payouts to retry (completed, processing, and refunded failed payouts are excluded).",
      });
    }

    let successCount = 0;
    let queuedCount = 0;
    let skippedCount = 0;
    let approvalBlockedCount = 0;
    let needsReconciliationCount = 0;
    const rejectionReasons: string[] = [];

    let bulkCapCfg: { instantMaxNgn?: number } | null = null;
    let bulkRoleAccess: { role: any } | null = null;
    if (!isTestMode) {
      const { getWithdrawalCapConfig } = await import("@/lib/security/withdrawalSecurityGate");
      const { resolveAdminRole } = await import("@/lib/security/adminRbac");
      [bulkCapCfg, bulkRoleAccess] = await Promise.all([
        getWithdrawalCapConfig(),
        resolveAdminRole(adminEmail),
      ]);
    }
    const { checkOrCreatePayoutApproval, markPayoutApprovalExecuted } = await import(
      "@/lib/security/payoutApprovals"
    );

    for (const t of targets) {
      const st = String(t.status || "").toLowerCase();
      const isReconcileProcessing = !isTestMode && st === "processing" && Boolean(t.metadata?.needs_reconciliation);
      if (!["queued", "pending"].includes(st) && !isReconcileProcessing) {
        skippedCount++;
        continue;
      }

      const netDisburseAmount = getNetDisburseAmount(t);
      const bankCode = String(t.metadata?.bankCode || t.metadata?.bank_code || "").trim();
      if (!bankCode) continue;

      const refLockKey = `lock:admin_payout:${t.reference}`;
      const refToken = await acquirePayoutLock(refLockKey, 120);
      if (!refToken) {
        skippedCount++;
        continue;
      }

      try {
        // Enforce Maker-Checker dual approval on bulk retry payouts before dispatch
        let bulkApprovalRequestId: string | undefined;
        if (!isTestMode && bulkRoleAccess) {
          const approvalRes = await checkOrCreatePayoutApproval({
            reference: t.reference,
            requestType: "bulk_payout",
            grossAmount: Number(t.amount || 0),
            netAmount: netDisburseAmount,
            instantMaxNgn: Number(bulkCapCfg?.instantMaxNgn || 50_000),
            riskScore: Number(t.metadata?.risk_score || 0),
            makerEmail: adminEmail,
            makerRole: bulkRoleAccess.role,
            reason: `Admin bulk retry payout [${t.reference}]`,
          });
          if (!approvalRes.readyToExecute) {
            approvalBlockedCount++;
            continue;
          }
          bulkApprovalRequestId = approvalRes.requestId;
        }

        // 24h auto-restore & security gate check on every row
        const gateRes = await runPreDispatchSecurityGateForPayment(
          t,
          "admin_bulk",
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

        const resolvedAccountNumber = gateRes.accountNumber || resolveDecryptedAccountNumber(t);
        const resolvedAccountName = gateRes.resolvedAccountName || "Paayh User";
        const nowIso = new Date().toISOString();

        if (!isReconcileProcessing) {
          const { data: claimedRow } = await supabaseAdmin
            .from("payments")
            .update({
              status: "processing",
              metadata: {
                ...(t.metadata || {}),
                accountName: resolvedAccountName,
                bulk_claimed_at: nowIso,
                bulk_claimed_by: adminEmail,
                last_dispatch_reference: t.reference,
                security_status: "cleared",
                risk_score: gateRes.riskScore,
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
        }

        if (!isTestMode) {
          const preVerify = await verifyKoraPayoutBeforeDispatch(
            t,
            adminEmail,
            isReconcileProcessing ? "admin_bulk_reconcile" : "admin_bulk_retry",
            isReconcileProcessing
          );
          if (preVerify.outcome === "already_settled") {
            reconciledCount++;
            continue;
          }
          if (preVerify.outcome === "still_processing" || preVerify.outcome === "ambiguous_verify_error") {
            needsReconciliationCount++;
            continue;
          }

          if (gateRes.clearanceTicket) {
            const consumed = await consumeWithdrawalClearanceTicket(gateRes.clearanceTicket, {
              source: "admin_bulk",
              reference: t.reference,
              userEmail: String(t.user_email || "").toLowerCase().trim(),
              grossAmount: Number(t.amount || 0),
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
                    ...(t.metadata || {}),
                    security_status: "blocked",
                    security_reasons: [consumed.reason || "Clearance ticket invalid or replayed"],
                    security_checked_at: new Date().toISOString(),
                  },
                })
                .eq("id", t.id)
                .eq("status", "processing");
              blockedBySecurityCount++;
              continue;
            }
          }
        }

        let pStatus = "processing";
        let gRef = "";

        if (isTestMode) {
          pStatus = "success";
          gRef = `test_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        } else {
          // Persist last_dispatch_reference & dispatched_at BEFORE hitting Kora
          await supabaseAdmin
            .from("payments")
            .update({
              metadata: {
                ...(t.metadata || {}),
                accountName: resolvedAccountName,
                last_dispatch_reference: t.reference,
                dispatched_at: nowIso,
                security_status: "cleared",
                risk_score: gateRes.riskScore,
              },
            })
            .eq("id", t.id);

          const payoutRes = await PayoutProvider.initiatePayout({
            reference: t.reference,
            amount: netDisburseAmount,
            bankCode,
            accountNumber: resolvedAccountNumber,
            accountName: resolvedAccountName,
            customerEmail: t.user_email,
            narration: "Paayh Withdrawal",
          });
          pStatus = payoutRes.status === "success" ? "success" : "processing";
          gRef = payoutRes.reference || t.reference;
        }

        const bulkMeta = {
          gateway_status: pStatus,
          gateway_reference: gRef,
          last_dispatch_reference: t.reference,
          admin_bulk_retried_at: new Date().toISOString(),
          retried_by: adminEmail,
          simulated_test: isTestMode,
          needs_reconciliation: false,
          security_status: "cleared",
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

        if (bulkApprovalRequestId) {
          await markPayoutApprovalExecuted(bulkApprovalRequestId, adminEmail);
        }

        successCount++;
      } catch (payoutErr) {
        const nextStatus = await handleDisbursementFailure(t, payoutErr, "Bulk retry rejected pre-dispatch");
        if (nextStatus === "processing") {
          needsReconciliationCount++;
        } else {
          queuedCount++;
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
      action: "admin_payout_retry_bulk",
      targetType: "payout_batch",
      reason: `Admin bulk payout retry (${targetRefs.length || targets.length} requested)`,
      newState: {
        successCount,
        reconciledCount,
        autoRestoredCount,
        blockedBySecurityCount,
        heldForReviewCount,
        needsReconciliationCount,
        queuedCount,
        skippedCount,
        isTestMode,
      },
      req,
    });

    const rejectionSummary =
      rejectionReasons.length > 0 ? ` Gateway reason: ${rejectionReasons.slice(0, 2).join("; ")}.` : "";

    return NextResponse.json({
      success: true,
      message: isTestMode
        ? `Bulk retry complete in Test Mode. Settled: ${successCount}.`
        : `Bulk retry complete. Dispatched: ${successCount}, Reconciled: ${reconciledCount}, Auto-Restored (>24h): ${autoRestoredCount}, Blocked: ${blockedBySecurityCount}, Review Hold: ${heldForReviewCount}, Pending Verification: ${needsReconciliationCount}, Queued: ${queuedCount}.${rejectionSummary}`,
      successCount,
      reconciledCount,
      autoRestoredCount,
      blockedBySecurityCount,
      heldForReviewCount,
      needsReconciliationCount,
      queuedCount,
      rejectionReasons,
      skippedCount,
      isTestMode,
    });
  } finally {
    await releasePayoutLock(batchLockKey, batchLockToken);
  }
}
