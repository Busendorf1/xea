import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import {
  checkAdminVelocityLimit,
  requiresDualApproval,
  createPendingAdminRequest,
  recordAdminAuditTrail,
} from "@/lib/security/adminGuard";

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "transfers:reverse");
    if (gate.response) return gate.response;
    const adminEmail = gate.admin.email;

    const body = await req.json();
    const { reference, reason } = body;

    if (!reference || typeof reference !== "string" || reference.trim().length === 0) {
      return NextResponse.json({ error: "Transaction reference is required for reversal" }, { status: 400 });
    }

    if (!reason || typeof reason !== "string" || reason.trim().length < 5) {
      return NextResponse.json(
        { error: "A detailed audit reason (at least 5 characters) is required for transfer reversals" },
        { status: 400 }
      );
    }

    const cleanRef = reference.trim();

    // 1. Fetch original transfer details
    const { data: originalTransfer, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("id, reference, amount, user_email, status, type, metadata")
      .eq("reference", cleanRef)
      .eq("type", "transfer_sent")
      .eq("status", "success")
      .maybeSingle();

    if (fetchErr || !originalTransfer) {
      return NextResponse.json(
        { error: "Original successful transfer record not found for reference: " + cleanRef },
        { status: 404 }
      );
    }

    const amountNaira = parseFloat(originalTransfer.amount || "0");

    // 2. Compromised Admin Protection: Velocity & Blast Radius Cap Check
    const velocityCheck = await checkAdminVelocityLimit(adminEmail, amountNaira);
    if (!velocityCheck.allowed) {
      return NextResponse.json(
        {
          error: velocityCheck.reason,
          ...(velocityCheck.code ? { code: velocityCheck.code } : {}),
        },
        { status: velocityCheck.statusCode || 403 }
      );
    }

    // 3. Compromised Admin Protection: Dual-Authorization (Four-Eyes Principle) for > ₦50,000
    if (requiresDualApproval(amountNaira)) {
      const pendingReq = await createPendingAdminRequest({
        actionType: "transfer_reversal",
        requestedBy: adminEmail,
        targetIdentifier: cleanRef,
        amountNaira,
        payload: {
          reference: cleanRef,
          original_sender: originalTransfer.user_email,
          recipient_email: originalTransfer.metadata?.recipient_email,
          amount_naira: amountNaira,
        },
        reason,
      });

      return NextResponse.json({
        success: true,
        requiresDualApproval: true,
        requestId: pendingReq.id,
        message: `Reversal of ₦${amountNaira.toLocaleString("en-NG")} exceeds ₦50,000 threshold. Request created and awaiting approval by a second administrator.`,
      });
    }

    // 4. Atomic Execution of Reversal RPC (< ₦50,000 threshold)
    const { data: reversalResult, error: rpcErr } = await supabaseAdmin.rpc("reverse_user_transfer", {
      p_admin_email: adminEmail,
      p_reference: cleanRef,
      p_reason: reason,
    });

    if (rpcErr || !reversalResult?.success) {
      return NextResponse.json(
        { error: reversalResult?.error || rpcErr?.message || "Transfer reversal failed" },
        { status: 400 }
      );
    }

    // 5. Invalidate Profile, Notification & Statement Caches for both Sender and Recipient
    if (reversalResult.sender_email && reversalResult.recipient_email) {
      const senderLower = String(reversalResult.sender_email).toLowerCase().trim();
      const recipientLower = String(reversalResult.recipient_email).toLowerCase().trim();
      const canIncrStatement =
        isRedisReady() && typeof (redisConnection as any)?.incr === "function";
      const canDel =
        isRedisReady() && typeof (redisConnection as any)?.del === "function";
      await Promise.all([
        invalidateCachedProfile(senderLower),
        invalidateCachedProfile(recipientLower),
        invalidateUserNotificationCaches(senderLower).catch(() => {}),
        invalidateUserNotificationCaches(recipientLower).catch(() => {}),
        canIncrStatement
          ? redisConnection.incr(`statement:ver:${senderLower}`).catch(() => {})
          : Promise.resolve(),
        canIncrStatement
          ? redisConnection.incr(`statement:ver:${recipientLower}`).catch(() => {})
          : Promise.resolve(),
        canDel
          ? redisConnection.del(`statement:payments:${senderLower}`).catch(() => {})
          : Promise.resolve(),
        canDel
          ? redisConnection.del(`statement:all:${senderLower}`).catch(() => {})
          : Promise.resolve(),
        canDel
          ? redisConnection.del(`statement:payments:${recipientLower}`).catch(() => {})
          : Promise.resolve(),
        canDel
          ? redisConnection.del(`statement:all:${recipientLower}`).catch(() => {})
          : Promise.resolve(),
      ]);
    }

    // 6. Record Audit Trail
    await recordAdminAuditTrail({
      adminEmail,
      action: "reverse_user_transfer",
      targetId: cleanRef,
      targetType: "transfer",
      reason,
      newState: {
        ...(typeof reversalResult === "object" && reversalResult ? reversalResult : {}),
        amountNaira,
      },
      req,
    });

    return NextResponse.json({
      success: true,
      requiresDualApproval: false,
      reversal: reversalResult,
      message: `Transfer of ₦${amountNaira.toLocaleString("en-NG")} [Ref: ${cleanRef}] successfully reversed and restored to sender.`,
    });
  } catch (err: any) {
    console.error("❌ POST /api/admin/transfers/reverse error:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
