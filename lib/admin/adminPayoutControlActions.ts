import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  acquirePayoutLock,
  invalidatePayoutCaches,
  releasePayoutLock,
  verifyKoraPayoutBeforeDispatch,
} from "./adminPayoutHelpers";

const HARD_LOCKED_SECURITY_STATUSES = new Set([
  "blocked",
  "ledger_mismatch",
  "expired_restored",
]);

const VALID_NON_HARDLOCKED_SECURITY_STATUSES = new Set([
  "cleared",
  "allow",
  "hold_review",
  "pending_recon",
  "unverified",
]);

function isAdminPausedRow(payment: any): boolean {
  return payment?.metadata?.admin_paused === true;
}

export async function handlePauseSinglePayout(params: {
  adminEmail: string;
  reference?: string;
  reason?: string;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, reference, reason, req } = params;
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
  }

  const refLockKey = `lock:admin_payout:${cleanRef}`;
  const refToken = await acquirePayoutLock(refLockKey, 60);
  if (!refToken) {
    return NextResponse.json(
      { error: `Payout "${cleanRef}" is currently locked by another operation.` },
      { status: 409 }
    );
  }

  try {
    const { data: payment, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("reference", cleanRef)
      .eq("type", "withdrawal")
      .maybeSingle();

    if (fetchErr || !payment) {
      return NextResponse.json(
        { error: `Withdrawal with reference "${cleanRef}" not found.` },
        { status: 404 }
      );
    }

    const currentStatus = String(payment.status || "").toLowerCase();
    if (currentStatus === "success") {
      return NextResponse.json(
        { error: `Withdrawal "${cleanRef}" is already completed and cannot be paused.` },
        { status: 409 }
      );
    }
    if (!["queued", "pending", "processing"].includes(currentStatus)) {
      return NextResponse.json(
        { error: `Withdrawal "${cleanRef}" with status "${payment.status}" cannot be paused.` },
        { status: 409 }
      );
    }

    const prevMeta = payment.metadata || {};
    if (prevMeta.admin_paused === true) {
      return NextResponse.json({
        success: true,
        alreadyPaused: true,
        reference: cleanRef,
        status: payment.status,
        message: `Withdrawal "${cleanRef}" is already paused.`,
      });
    }

    const nowIso = new Date().toISOString();
    const pauseReason = String(reason || "Manually paused by admin").trim().slice(0, 300);
    const prevSecStatus = String(prevMeta.security_status || "unverified");
    const nextSecStatus = HARD_LOCKED_SECURITY_STATUSES.has(prevSecStatus)
      ? prevSecStatus
      : "hold_review";

    const { error: updErr } = await supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...prevMeta,
          admin_paused: true,
          admin_paused_at: nowIso,
          admin_paused_by: adminEmail,
          admin_pause_reason: pauseReason,
          previous_security_status: prevSecStatus,
          security_status: nextSecStatus,
        },
      })
      .eq("id", payment.id)
      .in("status", ["queued", "pending", "processing"]);

    if (updErr) {
      return NextResponse.json(
        { error: "Failed to pause withdrawal in database." },
        { status: 500 }
      );
    }

    await invalidatePayoutCaches();
    await recordAdminAuditTrail({
      adminEmail,
      action: "admin_payout_paused",
      targetId: cleanRef,
      targetType: "withdrawal",
      reason: pauseReason,
      previousState: { status: currentStatus, admin_paused: false, security_status: prevSecStatus },
      newState: { status: currentStatus, admin_paused: true, security_status: nextSecStatus },
      req,
    });

    const isProcessing = currentStatus === "processing";
    return NextResponse.json({
      success: true,
      reference: cleanRef,
      status: payment.status,
      adminPaused: true,
      message: isProcessing
        ? `Paused "${cleanRef}". Automated retries are stopped — note: if Kora already sent this transfer to the bank, it may still settle.`
        : `Paused "${cleanRef}". It will be skipped by automated cron and manual payout batches until resumed.`,
    });
  } finally {
    await releasePayoutLock(refLockKey, refToken);
  }
}

export async function handleResumeSinglePayout(params: {
  adminEmail: string;
  reference?: string;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, reference, req } = params;
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
  }

  const refLockKey = `lock:admin_payout:${cleanRef}`;
  const refToken = await acquirePayoutLock(refLockKey, 60);
  if (!refToken) {
    return NextResponse.json(
      { error: `Payout "${cleanRef}" is currently locked by another operation.` },
      { status: 409 }
    );
  }

  try {
    const { data: payment, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("reference", cleanRef)
      .eq("type", "withdrawal")
      .maybeSingle();

    if (fetchErr || !payment) {
      return NextResponse.json(
        { error: `Withdrawal with reference "${cleanRef}" not found.` },
        { status: 404 }
      );
    }

    const currentStatus = String(payment.status || "").toLowerCase();
    if (!["queued", "pending", "processing"].includes(currentStatus)) {
      return NextResponse.json(
        { error: `Withdrawal "${cleanRef}" with status "${payment.status}" cannot be resumed.` },
        { status: 409 }
      );
    }

    const prevMeta = payment.metadata || {};
    if (!isAdminPausedRow(payment)) {
      return NextResponse.json({
        success: true,
        alreadyResumed: true,
        reference: cleanRef,
        status: payment.status,
        message: `Withdrawal "${cleanRef}" is not paused.`,
      });
    }

    const nowIso = new Date().toISOString();
    const curSecStatus = String(prevMeta.security_status || "").toLowerCase().trim();
    const prevSecStatus = String(prevMeta.previous_security_status || "").toLowerCase().trim();
    const restoredSecStatus = HARD_LOCKED_SECURITY_STATUSES.has(curSecStatus)
      ? curSecStatus
      : HARD_LOCKED_SECURITY_STATUSES.has(prevSecStatus)
      ? prevSecStatus
      : curSecStatus === "cleared" || curSecStatus === "allow"
      ? curSecStatus
      : prevSecStatus && VALID_NON_HARDLOCKED_SECURITY_STATUSES.has(prevSecStatus)
      ? prevSecStatus
      : curSecStatus && VALID_NON_HARDLOCKED_SECURITY_STATUSES.has(curSecStatus)
      ? curSecStatus
      : "unverified";

    const updateChain: any = supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...prevMeta,
          admin_paused: false,
          admin_resumed_at: nowIso,
          admin_resumed_by: adminEmail,
          security_status: restoredSecStatus,
        },
      })
      .eq("id", payment.id)
      .eq("status", currentStatus);

    const { data: updatedRow, error: updErr } =
      typeof updateChain?.select === "function"
        ? await updateChain.select("id").maybeSingle()
        : { data: { id: payment.id }, ...(await updateChain) };

    if (updErr) {
      return NextResponse.json(
        { error: "Failed to resume withdrawal in database." },
        { status: 500 }
      );
    }
    if (!updatedRow) {
      return NextResponse.json(
        { error: `Withdrawal "${cleanRef}" status changed concurrently and could not be resumed.` },
        { status: 409 }
      );
    }

    await invalidatePayoutCaches();
    await recordAdminAuditTrail({
      adminEmail,
      action: "admin_payout_resumed",
      targetId: cleanRef,
      targetType: "withdrawal",
      reason: "Admin resumed paused withdrawal",
      previousState: { status: payment.status, admin_paused: true, security_status: curSecStatus },
      newState: { status: payment.status, admin_paused: false, security_status: restoredSecStatus },
      req,
    });

    return NextResponse.json({
      success: true,
      reference: cleanRef,
      status: payment.status,
      adminPaused: false,
      message: `Resumed "${cleanRef}". It is eligible for processing again after Security Gate checks.`,
    });
  } finally {
    await releasePayoutLock(refLockKey, refToken);
  }
}

export async function handleDeleteSinglePayout(params: {
  adminEmail: string;
  reference?: string;
  reason?: string;
  isTestMode?: boolean;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, reference, reason, isTestMode = false, req } = params;
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
  }

  const refLockKey = `lock:admin_payout:${cleanRef}`;
  const refToken = await acquirePayoutLock(refLockKey, 90);
  if (!refToken) {
    return NextResponse.json(
      { error: `Payout "${cleanRef}" is currently locked by another operation.` },
      { status: 409 }
    );
  }

  try {
    const { data: payment, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("reference", cleanRef)
      .eq("type", "withdrawal")
      .maybeSingle();

    if (fetchErr || !payment) {
      return NextResponse.json(
        { error: `Withdrawal with reference "${cleanRef}" not found.` },
        { status: 404 }
      );
    }

    const currentStatus = String(payment.status || "").toLowerCase();
    if (currentStatus === "success") {
      return NextResponse.json(
        { error: `Completed payout "${cleanRef}" cannot be deleted for ledger audit safety.` },
        { status: 409 }
      );
    }
    if (currentStatus === "processing") {
      return NextResponse.json(
        {
          error: `In-flight payout "${cleanRef}" cannot be deleted yet. Pause or run Check first to confirm with Kora that it was not paid.`,
        },
        { status: 409 }
      );
    }

    const nowIso = new Date().toISOString();
    const deleteReason = String(reason || "Cancelled and removed from queue by admin")
      .trim()
      .slice(0, 300);
    const prevMeta = payment.metadata || {};

    // For unsettled queued/pending rows, verify with Kora first and atomically refund the user!
    if (currentStatus === "queued" || currentStatus === "pending") {
      if (!isTestMode) {
        const verifyRes = await verifyKoraPayoutBeforeDispatch(
          payment,
          adminEmail,
          "admin_delete_single",
          false
        );
        if (verifyRes.outcome === "already_settled") {
          await invalidatePayoutCaches();
          return NextResponse.json(
            {
              error: `Cannot delete "${cleanRef}" — Kora already settled this payout as "${verifyRes.status}".`,
              status: verifyRes.status,
            },
            { status: 409 }
          );
        }
        if (verifyRes.outcome === "still_processing" || verifyRes.outcome === "ambiguous_verify_error") {
          return NextResponse.json(
            {
              error: `Cannot safely delete "${cleanRef}" right now — Kora status is inconclusive. Pause it and retry shortly.`,
              status: "processing",
            },
            { status: 409 }
          );
        }
      }

      const settleRes = await settleWithdrawalByReference(
        cleanRef,
        "failed",
        deleteReason,
        {
          admin_paused: false,
          admin_deleted: true,
          admin_deleted_at: nowIso,
          admin_deleted_by: adminEmail,
          admin_delete_reason: deleteReason,
          failure_reason: deleteReason,
          security_status: "admin_cancelled",
          refunded_at: nowIso,
          ...(prevMeta.retry_deduct_reference ? { retry_refunded_at: nowIso } : {}),
        }
      );

      if (!settleRes.success) {
        return NextResponse.json(
          { error: settleRes.error || `Failed to safely cancel and refund "${cleanRef}".` },
          { status: 500 }
        );
      }

      const wasRefundedNow = !settleRes.alreadySettled;
      await invalidatePayoutCaches();
      await recordAdminAuditTrail({
        adminEmail,
        action: wasRefundedNow ? "admin_payout_deleted_refunded" : "admin_payout_deleted_archived",
        targetId: cleanRef,
        targetType: "withdrawal",
        reason: deleteReason,
        previousState: { status: currentStatus, amount: payment.amount },
        newState: { status: settleRes.status || "failed", admin_deleted: true, refunded: wasRefundedNow },
        req,
      });

      return NextResponse.json({
        success: true,
        reference: cleanRef,
        refunded: wasRefundedNow,
        alreadySettled: Boolean(settleRes.alreadySettled),
        message: wasRefundedNow
          ? `Cancelled & removed "${cleanRef}" from queue. ₦${Number(payment.amount || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })} has been refunded to the user's wallet.`
          : `Cancelled & removed "${cleanRef}" from queue. Withdrawal was already settled or refunded concurrently.`,
      });
    }

    // For already failed/reversed rows (balance already refunded), soft-hide from the queue
    // while preserving the immutable ledger row for accounting and audit trails.
    const archiveChain: any = supabaseAdmin
      .from("payments")
      .update({
        metadata: {
          ...prevMeta,
          admin_paused: false,
          admin_deleted: true,
          admin_deleted_at: nowIso,
          admin_deleted_by: adminEmail,
          admin_delete_reason: deleteReason,
        },
      })
      .eq("id", payment.id)
      .eq("status", currentStatus);

    const { data: archivedRow, error: updErr } =
      typeof archiveChain?.select === "function"
        ? await archiveChain.select("id").maybeSingle()
        : { data: { id: payment.id }, ...(await archiveChain) };

    if (updErr) {
      return NextResponse.json(
        { error: `Failed to remove "${cleanRef}" from queue.` },
        { status: 500 }
      );
    }
    if (!archivedRow) {
      return NextResponse.json(
        { error: `Withdrawal "${cleanRef}" status changed concurrently and could not be archived.` },
        { status: 409 }
      );
    }

    await invalidatePayoutCaches();
    await recordAdminAuditTrail({
      adminEmail,
      action: "admin_payout_deleted_archived",
      targetId: cleanRef,
      targetType: "withdrawal",
      reason: deleteReason,
      previousState: { status: currentStatus, admin_deleted: false },
      newState: { status: currentStatus, admin_deleted: true },
      req,
    });

    return NextResponse.json({
      success: true,
      reference: cleanRef,
      refunded: false,
      message: `Removed "${cleanRef}" from the admin queue (audit record preserved).`,
    });
  } finally {
    await releasePayoutLock(refLockKey, refToken);
  }
}

export async function handleReconcileSinglePayout(params: {
  adminEmail: string;
  reference?: string;
  req: NextRequest;
}): Promise<NextResponse> {
  const { adminEmail, reference, req } = params;
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
  }

  const refLockKey = `lock:admin_payout:${cleanRef}`;
  const refToken = await acquirePayoutLock(refLockKey, 90);
  if (!refToken) {
    return NextResponse.json(
      { error: `Payout "${cleanRef}" is currently locked by another operation.` },
      { status: 409 }
    );
  }

  try {
    const { data: payment, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("reference", cleanRef)
      .eq("type", "withdrawal")
      .maybeSingle();

    if (fetchErr || !payment) {
      return NextResponse.json(
        { error: `Withdrawal with reference "${cleanRef}" not found.` },
        { status: 404 }
      );
    }

    const currentStatus = String(payment.status || "").toLowerCase();
    if (currentStatus === "success") {
      return NextResponse.json({
        success: true,
        alreadySettled: true,
        status: "success",
        reference: cleanRef,
        message: `"${cleanRef}" is already marked Completed.`,
      });
    }

    const verifyRes = await verifyKoraPayoutBeforeDispatch(
      payment,
      adminEmail,
      "admin_reconcile_single",
      true
    );

    await invalidatePayoutCaches();

    if (verifyRes.outcome === "already_settled") {
      if (verifyRes.outOfOrderSuccessAfterRefund) {
        await recordAdminAuditTrail({
          adminEmail,
          action: "admin_payout_out_of_order_success_flagged",
          targetId: cleanRef,
          targetType: "withdrawal",
          reason: `Kora reported success after withdrawal was already refunded (prior_status=${verifyRes.priorStatus || verifyRes.status})`,
          previousState: { status: currentStatus },
          newState: {
            status: verifyRes.priorStatus || verifyRes.status,
            out_of_order_success_after_refund: true,
            needs_reconciliation: true,
          },
          req,
        });
        return NextResponse.json(
          {
            success: false,
            reconciled: false,
            needsReconciliation: true,
            outOfOrderSuccessAfterRefund: true,
            status: verifyRes.priorStatus || verifyRes.status,
            reference: cleanRef,
            message: `Alert: Kora reported "${cleanRef}" as successful after it was already refunded. Flagged for reconciliation.`,
          },
          { status: 409 }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "admin_payout_synced_with_kora",
        targetId: cleanRef,
        targetType: "withdrawal",
        reason: `Synced stuck ${currentStatus} payout with Kora -> ${verifyRes.status}`,
        previousState: { status: currentStatus },
        newState: { status: verifyRes.status },
        req,
      });
      return NextResponse.json({
        success: true,
        reconciled: true,
        status: verifyRes.status,
        reference: cleanRef,
        message:
          verifyRes.status === "success"
            ? `Synced "${cleanRef}" with Kora — now marked Completed.`
            : `Synced "${cleanRef}" with Kora — marked ${verifyRes.status} and wallet refunded.`,
      });
    }

    if (verifyRes.outcome === "safe_to_dispatch") {
      return NextResponse.json({
        success: true,
        reconciled: false,
        status: currentStatus,
        reference: cleanRef,
        message: `Kora has no completed transfer for "${cleanRef}" (404 / not dispatched).`,
      });
    }

    return NextResponse.json({
      success: true,
      reconciled: false,
      status: currentStatus,
      reference: cleanRef,
      message:
        verifyRes.outcome === "still_processing"
          ? `Kora reports "${cleanRef}" is still processing at the bank.`
          : `Could not confirm "${cleanRef}" with Kora right now. Kept as ${currentStatus} for safety.`,
    });
  } finally {
    await releasePayoutLock(refLockKey, refToken);
  }
}
