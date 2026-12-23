import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import {
  checkAdminVelocityLimit,
  createPendingAdminRequest,
  recordAdminAuditTrail,
} from "@/lib/security/adminGuard";

export function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export async function invalidateDualAuthAndReconciliationCaches(): Promise<void> {
  try {
    const keysToDelete = [
      "admin:dual_auth:summary",
      "admin:dual_auth:page_PENDING_10",
      "admin:dual_auth:page_PENDING_20",
      "admin:dual_auth:page_APPROVED_10",
      "admin:dual_auth:page_APPROVED_20",
      "admin:dual_auth:page_EXECUTED_10",
      "admin:dual_auth:page_EXECUTED_20",
      "admin:dual_auth:page_REJECTED_10",
      "admin:dual_auth:page_REJECTED_20",
      "admin:dual_auth:page_ALL_10",
      "admin:dual_auth:page_ALL_20",
      "admin:reconciliation:metrics_cache",
      "admin:reconciliation:treasury_and_summary",
      "admin:reconciliation:forfeited_page_ALL_10",
      "admin:reconciliation:forfeited_page_ALL_20",
      "admin:reconciliation:forfeited_page_PENDING_10",
      "admin:reconciliation:forfeited_page_PENDING_20",
      "admin:reconciliation:forfeited_page_RESOLVED_10",
      "admin:reconciliation:forfeited_page_RESOLVED_20",
      "admin:overview:stats",
      "admin:overview:stats:v2",
    ];
    await Promise.all([
      ...keysToDelete.map((k) => redisConnection.del(k).catch(() => 0)),
      redisConnection.incr("admin:lists:version").catch(() => 0),
    ]);
  } catch {}
}

export async function executeDualAuthUnpauseApproval(params: {
  requestId: string;
  requestedBy: string;
  reason?: string | null;
  approverEmail: string;
  req: NextRequest;
}): Promise<NextResponse> {
  const approverLower = String(params.approverEmail || "").toLowerCase().trim();
  const requesterLower = String(params.requestedBy || "").toLowerCase().trim();

  if (!approverLower || !requesterLower || requesterLower === approverLower) {
    return NextResponse.json(
      { error: "Dual authorization violation: You cannot approve your own administrative request." },
      { status: 403 }
    );
  }

  const nowIso = new Date().toISOString();
  const { data: execRow, error: execErr } = await supabaseAdmin
    .from("pending_admin_requests")
    .update({
      status: "EXECUTED",
      approved_by: approverLower,
      updated_at: nowIso,
    })
    .eq("id", params.requestId)
    .eq("status", "PENDING")
    .select("id")
    .maybeSingle();

  if (execErr || !execRow) {
    return NextResponse.json(
      { error: "Request is no longer PENDING (already executed or rejected)." },
      { status: 409 }
    );
  }

  try {
    await redisConnection.set("system:transfers_paused", "false");
  } catch (redisErr) {
    console.warn("⚠️ Redis unpause set warning:", redisErr);
  }

  try {
    await supabaseAdmin.from("system_controls").upsert(
      {
        id: "primary",
        transfers_paused: false,
        withdrawals_paused: false,
        updated_by: approverLower,
        reason: `Dual-Approved unpause by ${approverLower} (requested by ${requesterLower})`,
        updated_at: nowIso,
      },
      { onConflict: "id" }
    );
  } catch {}

  await recordAdminAuditTrail({
    adminEmail: approverLower,
    action: "toggle_emergency_p2p_pause",
    targetId: params.requestId,
    targetType: "pending_admin_request",
    reason: `Dual-Approved [Req by ${requesterLower}]: ${params.reason || "Emergency P2P pause lifted"}`,
    previousState: { transfers_paused: true, requested_by: requesterLower },
    newState: { transfers_paused: false, approved_by: approverLower },
    req: params.req,
  });

  await invalidateDualAuthAndReconciliationCaches();

  return NextResponse.json({
    success: true,
    transfersPaused: false,
    approvedDualAuth: true,
    requestId: params.requestId,
    message: `Emergency P2P transfer & withdrawal pause lifted after dual authorization (co-signed by ${requesterLower} and ${approverLower}).`,
  });
}

export async function invalidateReconciliationCaches(): Promise<void> {
  try {
    const keysToDelete = [
      "admin:reconciliation:metrics_cache",
      "admin:reconciliation:treasury_and_summary",
      "admin:reconciliation:forfeited_page_ALL_10",
      "admin:reconciliation:forfeited_page_ALL_20",
      "admin:reconciliation:forfeited_page_PENDING_10",
      "admin:reconciliation:forfeited_page_PENDING_20",
      "admin:reconciliation:forfeited_page_RESOLVED_10",
      "admin:reconciliation:forfeited_page_RESOLVED_20",
    ];
    await Promise.all(keysToDelete.map((k) => redisConnection.del(k).catch(() => 0)));
  } catch {}
}

export async function readTransfersPausedState(): Promise<boolean> {
  let isPausedRaw: string | null = null;
  try {
    isPausedRaw = await redisConnection.get("system:transfers_paused");
  } catch {
    isPausedRaw = null;
  }

  let transfersPaused = isPausedRaw === "true" || isPausedRaw === "1";

  if (isPausedRaw === null) {
    try {
      const { data: ctrl, error: ctrlErr } = await supabaseAdmin
        .from("system_controls")
        .select("transfers_paused, withdrawals_paused")
        .eq("id", "primary")
        .maybeSingle();

      if (!ctrlErr && ctrl) {
        const paused = Boolean(ctrl.transfers_paused || ctrl.withdrawals_paused);
        try {
          await redisConnection.set("system:transfers_paused", paused ? "true" : "false", "EX", 30);
        } catch {}
        return paused;
      }
    } catch {}

    try {
      const { data: latestAudit } = await supabaseAdmin
        .from("admin_audit_logs")
        .select("new_state")
        .in("action", ["toggle_emergency_p2p_pause", "auto_trip_emergency_circuit_breaker"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestAudit?.new_state?.transfers_paused !== undefined) {
        transfersPaused = Boolean(latestAudit.new_state.transfers_paused);
      }
    } catch {}
  }

  return transfersPaused;
}

export async function handleToggleEmergencyPause(
  userEmail: string,
  req: NextRequest
): Promise<NextResponse> {
  const currentState = await readTransfersPausedState();

  // Pausing transfers & withdrawals is an immediate emergency kill switch:
  // NEVER block pausing behind admin velocity caps during an active incident!
  if (!currentState) {
    try {
      await redisConnection.set("system:transfers_paused", "true");
    } catch (redisErr) {
      console.warn("⚠️ Redis toggle_pause set warning:", redisErr);
    }

    try {
      await supabaseAdmin.from("system_controls").upsert(
        {
          id: "primary",
          transfers_paused: true,
          withdrawals_paused: true,
          updated_by: userEmail,
          reason: "Emergency Pause Triggered by Admin",
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" }
      );
    } catch {}

    await recordAdminAuditTrail({
      adminEmail: userEmail,
      action: "toggle_emergency_p2p_pause",
      targetId: "system:transfers_paused",
      targetType: "circuit_breaker",
      reason: "Emergency Pause Triggered by Admin",
      previousState: { transfers_paused: false },
      newState: { transfers_paused: true, withdrawals_paused: true },
      req,
    });

    await invalidateReconciliationCaches();

    return NextResponse.json({
      success: true,
      transfersPaused: true,
      message: "P2P Transfers and Withdrawals Emergency Paused",
    });
  }

  // Only enforce velocity limit when requesting to lift the emergency pause
  const velocity = await checkAdminVelocityLimit(userEmail, 0);
  if (!velocity.allowed) {
    return NextResponse.json({ error: velocity.reason }, { status: 429 });
  }

  // Lifting emergency pause requires second-admin approval via pending_admin_requests
  const callerEmail = String(userEmail || "").toLowerCase().trim();
  const { data: existingPending } = await supabaseAdmin
    .from("pending_admin_requests")
    .select("id, requested_by, reason")
    .eq("action_type", "unpause_circuit_breaker")
    .eq("status", "PENDING")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existingPending) {
    const requesterEmail = String(existingPending.requested_by || "").toLowerCase().trim();
    // If a DIFFERENT authorized admin clicks Unpause while a request is pending,
    // treat it directly as the four-eyes second-admin co-sign and execute immediately.
    if (requesterEmail && requesterEmail !== callerEmail) {
      return executeDualAuthUnpauseApproval({
        requestId: existingPending.id,
        requestedBy: requesterEmail,
        reason: existingPending.reason,
        approverEmail: callerEmail,
        req,
      });
    }

    return NextResponse.json({
      success: true,
      transfersPaused: true,
      pendingDualAuth: true,
      requestId: existingPending.id,
      message: `Your unpause request (${existingPending.id.slice(0, 8)}) is still pending approval by a different admin email (requested by ${requesterEmail || callerEmail}).`,
    });
  }

  const pendingReq = await createPendingAdminRequest({
    actionType: "unpause_circuit_breaker",
    requestedBy: userEmail,
    targetIdentifier: "system:transfers_paused",
    amountNaira: 0,
    payload: { transfers_paused: false },
    reason: "Emergency P2P pause lift requested by admin",
  });

  await recordAdminAuditTrail({
    adminEmail: userEmail,
    action: "request_unpause_circuit_breaker",
    targetId: pendingReq.id,
    targetType: "pending_admin_request",
    reason: "Requested dual authorization to lift emergency P2P pause",
    previousState: { transfers_paused: true },
    newState: { transfers_paused: true, pending_request_id: pendingReq.id },
    req,
  });

  try {
    await Promise.all([
      redisConnection.del("admin:dual_auth:summary").catch(() => 0),
      redisConnection.del("admin:dual_auth:page_PENDING_10").catch(() => 0),
      redisConnection.del("admin:dual_auth:page_PENDING_20").catch(() => 0),
    ]);
  } catch {}

  return NextResponse.json({
    success: true,
    transfersPaused: true,
    pendingDualAuth: true,
    requestId: pendingReq.id,
    message: "Dual authorization required: Unpause request queued for second-admin approval.",
  });
}

export async function handleResolveReconciliationIssue(
  userEmail: string,
  logId: unknown,
  notes: unknown,
  req: NextRequest
): Promise<NextResponse> {
  if (typeof logId !== "string" || !logId.trim()) {
    return NextResponse.json({ error: "Missing logId" }, { status: 400 });
  }
  const cleanLogId = logId.trim();
  const cleanNotes = typeof notes === "string" ? notes.trim() : "";

  const { error: updateErr } = await supabaseAdmin
    .from("system_reconciliation_logs")
    .update({
      status: "RESOLVED",
      notes: `Resolved by ${userEmail}: ${cleanNotes || "No extra notes provided"}`,
    })
    .eq("id", cleanLogId);

  if (updateErr) {
    console.error("❌ Failed to resolve reconciliation log:", updateErr);
    return NextResponse.json({ error: "Failed to resolve reconciliation issue" }, { status: 500 });
  }

  await recordAdminAuditTrail({
    adminEmail: userEmail,
    action: "resolve_reconciliation_log",
    targetId: cleanLogId,
    targetType: "reconciliation_log",
    reason: cleanNotes || "Discrepancy reviewed and resolved",
    newState: { status: "RESOLVED" },
    req,
  });

  await invalidateReconciliationCaches();

  return NextResponse.json({ success: true, message: "Reconciliation issue marked as resolved" });
}

async function applyTreasuryCreditWithOCC(amountNum: number): Promise<{
  success: boolean;
  oldBal: number;
  newBal: number;
}> {
  const MAX_RETRIES = 5;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const { data: prevTreasury, error: readErr } = await supabaseAdmin
      .from("platform_treasury")
      .select("balance, total_forfeited_absorbed")
      .eq("id", "primary")
      .maybeSingle();

    if (readErr) {
      return { success: false, oldBal: 0, newBal: 0 };
    }

    const now = new Date().toISOString();

    if (!prevTreasury) {
      const initialBal = Math.round(amountNum * 100) / 100;
      const { error: insertErr } = await supabaseAdmin
        .from("platform_treasury")
        .insert({
          id: "primary",
          balance: initialBal,
          total_forfeited_absorbed: initialBal,
          updated_at: now,
        });

      if (!insertErr) {
        return { success: true, oldBal: 0, newBal: initialBal };
      }
      // If another writer inserted simultaneously, loop and perform OCC update
      continue;
    }

    const oldBal = parseFloat(String(prevTreasury.balance ?? 0)) || 0;
    const oldAbsorbed = parseFloat(String(prevTreasury.total_forfeited_absorbed ?? 0)) || 0;
    const newBal = Math.round((oldBal + amountNum) * 100) / 100;
    const newAbsorbed = Math.round((oldAbsorbed + amountNum) * 100) / 100;

    const { data: updatedRow, error: updateErr } = await supabaseAdmin
      .from("platform_treasury")
      .update({
        balance: newBal,
        total_forfeited_absorbed: newAbsorbed,
        updated_at: now,
      })
      .eq("id", "primary")
      .eq("balance", prevTreasury.balance)
      .select("balance")
      .maybeSingle();

    if (!updateErr && updatedRow) {
      return { success: true, oldBal, newBal };
    }
  }

  return { success: false, oldBal: 0, newBal: 0 };
}

export async function handleResolveForfeiture(
  userEmail: string,
  forfeitureId: unknown,
  notes: unknown,
  req: NextRequest
): Promise<NextResponse> {
  if (typeof forfeitureId !== "string" || !/^[0-9a-fA-F-]{8,64}$/.test(forfeitureId.trim())) {
    return NextResponse.json({ error: "Valid forfeitureId parameter is required" }, { status: 400 });
  }
  const cleanForfeitureId = forfeitureId.trim();
  const cleanNotes = typeof notes === "string" ? notes.trim() : "";

  // 1. Try atomic Postgres RPC first
  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("resolve_forfeited_balance", {
    p_admin_email: userEmail,
    p_forfeiture_id: cleanForfeitureId,
    p_notes: cleanNotes || "Resolved to platform balance by admin",
  });

  if (!rpcErr && rpcRes) {
    if (rpcRes.success) {
      await recordAdminAuditTrail({
        adminEmail: userEmail,
        action: "resolve_forfeited_balance",
        targetId: cleanForfeitureId,
        targetType: "forfeited_balance",
        reason: cleanNotes || "Resolved deactivated account forfeited balance to platform treasury",
        newState: rpcRes,
        req,
      });
      await invalidateReconciliationCaches();
      return NextResponse.json(rpcRes);
    }
    return NextResponse.json(
      { error: rpcRes.error || "Failed to resolve forfeited balance." },
      { status: 400 }
    );
  }

  if (
    rpcErr &&
    rpcErr.message &&
    !rpcErr.message.includes("does not exist") &&
    !rpcErr.message.includes("could not find function")
  ) {
    return NextResponse.json({ error: "Failed to resolve forfeited balance." }, { status: 400 });
  }

  // 2. Optimistic-concurrency fallback ONLY if RPC is not deployed
  const { data: claimedForfeiture, error: claimErr } = await supabaseAdmin
    .from("forfeited_balances")
    .update({
      status: "RESOLVED",
      resolved_at: new Date().toISOString(),
      resolved_by: userEmail.toLowerCase().trim(),
      resolution_notes: cleanNotes || "Resolved to platform balance by admin",
    })
    .eq("id", cleanForfeitureId)
    .eq("status", "PENDING")
    .select("*")
    .maybeSingle();

  if (claimErr) {
    console.error("❌ Failed to claim forfeited balance:", claimErr);
    return NextResponse.json({ error: "Failed to claim forfeited balance record" }, { status: 500 });
  }

  if (!claimedForfeiture) {
    return NextResponse.json(
      { error: "Forfeited balance record not found or has already been resolved." },
      { status: 409 }
    );
  }

  const amountNum = parseFloat(claimedForfeiture.amount) || 0;
  const occResult = await applyTreasuryCreditWithOCC(amountNum);

  if (!occResult.success) {
    // Roll back claimed forfeiture row cleanly on OCC failure
    await supabaseAdmin
      .from("forfeited_balances")
      .update({
        status: "PENDING",
        resolved_at: null,
        resolved_by: null,
        resolution_notes: null,
      })
      .eq("id", cleanForfeitureId)
      .eq("status", "RESOLVED");

    return NextResponse.json(
      { error: "Concurrent platform treasury update detected. Please retry." },
      { status: 409 }
    );
  }

  const { oldBal, newBal } = occResult;
  const ref = `FORFEIT-RES-${cleanForfeitureId.slice(0, 8)}-${Date.now()}`;

  try {
    await supabaseAdmin.from("payments").insert([{
      user_email: "platform@paayh.com",
      amount: amountNum,
      type: "forfeited_balance_resolution",
      status: "success",
      reference: ref,
      metadata: {
        forfeiture_id: cleanForfeitureId,
        source_user_email: claimedForfeiture.user_email,
        resolved_by: userEmail.toLowerCase().trim(),
        notes: cleanNotes || "Resolved to platform balance",
      },
    }]);
  } catch {}

  try {
    await supabaseAdmin.from("ledger_entries").insert([{
      reference: ref,
      sender_email: claimedForfeiture.user_email,
      recipient_email: "platform@paayh.com",
      amount_kobo: Math.round(amountNum * 100),
      entry_type: "CREDIT",
      status: "POSTED",
      metadata: {
        forfeiture_id: cleanForfeitureId,
        resolved_by: userEmail.toLowerCase().trim(),
        notes: cleanNotes,
      },
    }]);
  } catch {}

  await recordAdminAuditTrail({
    adminEmail: userEmail,
    action: "resolve_forfeited_balance",
    targetId: cleanForfeitureId,
    targetType: "forfeited_balance",
    reason: cleanNotes || "Resolved deactivated account forfeited balance to platform treasury",
    previousState: {
      status: "PENDING",
      amount: amountNum,
      user_email: claimedForfeiture.user_email,
      platform_treasury_before: oldBal,
    },
    newState: {
      status: "RESOLVED",
      amount: amountNum,
      resolved_by: userEmail.toLowerCase().trim(),
      resolved_at: new Date().toISOString(),
      platform_treasury_after: newBal,
      reference: ref,
    },
    req,
  });

  await invalidateReconciliationCaches();

  return NextResponse.json({
    success: true,
    message: `Forfeited balance of ₦${amountNum.toLocaleString("en-NG", { minimumFractionDigits: 2 })} successfully resolved to platform balance.`,
    forfeiture_id: cleanForfeitureId,
    amount: amountNum,
    platform_balance: newBal,
    reference: ref,
  });
}
