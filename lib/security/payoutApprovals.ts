import type { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { hasAdminPermission, type AdminRoleTier } from "./adminRbac";
import { recordAdminAuditTrail } from "./adminGuard";
import { recordSecuritySignal } from "./securitySignals";

function isApprovalExpired(expiresAt: unknown, nowMs = Date.now()): boolean {
  if (expiresAt === null || expiresAt === undefined || expiresAt === "") return true;
  const ms = Date.parse(String(expiresAt));
  if (!Number.isFinite(ms)) return true;
  return ms <= nowMs;
}

async function logApprovalAudit(params: Parameters<typeof recordAdminAuditTrail>[0]): Promise<void> {
  const res = await recordAdminAuditTrail(params);
  if (res && !res.ok) {
    console.error("[payoutApprovals] CRITICAL: Failed to record admin audit trail:", {
      action: params.action,
      targetId: params.targetId,
      adminEmail: params.adminEmail,
      error: res.error,
    });
  }
}

export type ApprovalTier = "tier_0_auto" | "tier_1_l2" | "tier_2_dual" | "tier_3_triple";

export const TIER_3_TRIPLE_APPROVAL_NGN = 500_000;

/**
 * Computes required approval tier from gross amount, risk score, and admin-adjustable
 * `instantMaxNgn` (default ₦50,000):
 * - `< instantMaxNgn` & risk < 60      -> tier_0_auto (automated fast path)
 * - `< instantMaxNgn` & risk >= 60     -> tier_1_l2 (1 L2+ officer)
 * - `>= instantMaxNgn` .. ₦500,000     -> tier_2_dual (L2 Maker + L3 Checker, distinct emails)
 * - `> ₦500,000`                       -> tier_3_triple (L2 Maker + L3 Checker + L4 Super Admin Ack)
 */
export function determineApprovalTier(
  grossAmountNgn: number,
  instantMaxNgn: number = 50_000,
  riskScore: number = 0
): ApprovalTier {
  const amt = Number(grossAmountNgn || 0);
  const threshold = Number(instantMaxNgn > 0 ? instantMaxNgn : 50_000);
  if (amt > TIER_3_TRIPLE_APPROVAL_NGN) {
    return "tier_3_triple";
  }
  if (amt >= threshold) {
    return "tier_2_dual";
  }
  if (Number(riskScore || 0) >= 60) {
    return "tier_1_l2";
  }
  return "tier_0_auto";
}

export interface ApprovalActionResult {
  success: boolean;
  status: string;
  requestId?: string;
  readyToExecute?: boolean;
  error?: string;
  httpStatus?: number;
}

/**
 * Creates a Maker request or checks whether an existing request is already fully
 * approved for execution. Enforces strict `maker !== checker` and distinct `L4` ack.
 */
export async function checkOrCreatePayoutApproval(params: {
  reference: string;
  requestType?: "single_payout" | "bulk_payout" | "cap_change" | "manual_adjustment";
  grossAmount: number;
  netAmount: number;
  instantMaxNgn: number;
  riskScore?: number;
  makerEmail: string;
  makerRole: AdminRoleTier;
  reason: string;
  metadata?: Record<string, unknown>;
  req?: NextRequest;
}): Promise<ApprovalActionResult> {
  const requiredTier = determineApprovalTier(
    params.grossAmount,
    params.instantMaxNgn,
    params.riskScore
  );

  if (requiredTier === "tier_0_auto") {
    return { success: true, status: "auto_cleared", readyToExecute: true };
  }
  if (requiredTier === "tier_1_l2" && hasAdminPermission(params.makerRole, "payouts:approve_l2")) {
    return { success: true, status: "l2_cleared", readyToExecute: true };
  }

  const reqType = params.requestType || "single_payout";
  const makerLower = params.makerEmail.toLowerCase().trim();

  // Check if an approved or in-flight request already exists for this reference
  try {
    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("payout_approval_requests")
      .select("*")
      .eq("reference", params.reference)
      .eq("request_type", reqType)
      .in("status", ["pending_checker", "pending_l4", "approved"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (fetchErr) {
      const msg = String(fetchErr.message || "").toLowerCase();
      if (fetchErr.code === "42P01" || msg.includes("does not exist")) {
        // Fail closed in production runtime; allow break-glass L4 only in non-prod/test bootstrap
        const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
        if (!isStrictProd && params.makerRole === "L4_SUPER_ADMIN") {
          return { success: true, status: "migration_pending_l4", readyToExecute: true };
        }
        return {
          success: false,
          status: "approval_table_missing",
          error: "Dual-approval table is not migrated yet. Apply the RBAC migration before executing gated payouts.",
          httpStatus: 503,
        };
      }
      return { success: false, status: "error", error: fetchErr.message, httpStatus: 500 };
    }

    if (existing) {
      const existingRow = existing as Record<string, any>;
      const nowIso = new Date().toISOString();

      if (isApprovalExpired(existingRow.expires_at)) {
        const expireUpdate = supabaseAdmin
          .from("payout_approval_requests")
          .update({
            status: "expired",
            updated_at: nowIso,
          })
          .eq("id", existingRow.id)
          .in("status", ["pending_checker", "pending_l4", "approved"]);
        const { data: expiredRow, error: expErr } = await expireUpdate
          .select("id")
          .maybeSingle();

        if (expErr) {
          return { success: false, status: "error", error: expErr.message, httpStatus: 500 };
        }
        if (expiredRow) {
          await logApprovalAudit({
            adminEmail: makerLower,
            action: "payout_approval_expired",
            targetId: params.reference,
            targetType: "payout_approval_requests",
            reason: "Previous active approval request expired before execution",
            previousState: { status: existingRow.status, requestId: existingRow.id },
            newState: { status: "expired", requestId: existingRow.id },
            req: params.req,
          });
        }
      } else if (existingRow.status === "approved") {
        // Enforce amount binding between approved request and live payout execution
        const approvedGrossKobo = Math.round(Number(existingRow.gross_amount || 0) * 100);
        const requestedGrossKobo = Math.round(Number(params.grossAmount || 0) * 100);
        const approvedNetKobo = Math.round(Number(existingRow.net_amount || 0) * 100);
        const requestedNetKobo = Math.round(Number(params.netAmount || 0) * 100);
        if (approvedGrossKobo !== requestedGrossKobo || approvedNetKobo !== requestedNetKobo) {
          return {
            success: false,
            status: "amount_mismatch",
            requestId: existingRow.id,
            readyToExecute: false,
            error: `Approved payout amount mismatch for [${params.reference}]. Create a fresh approval request.`,
            httpStatus: 409,
          };
        }
        return {
          success: true,
          status: "approved",
          requestId: existingRow.id,
          readyToExecute: true,
        };
      } else {
        return {
          success: false,
          status: String(existingRow.status),
          requestId: existingRow.id,
          error:
            existingRow.status === "pending_l4"
              ? `Payout [${params.reference}] is awaiting L4 Super Admin acknowledgment.`
              : `Payout [${params.reference}] is awaiting a second admin (Checker) approval.`,
          httpStatus: 202,
        };
      }
    }

    const { data: inserted, error: insertErr } = await supabaseAdmin
      .from("payout_approval_requests")
      .insert({
        reference: params.reference,
        request_type: reqType,
        required_tier: requiredTier,
        status: "pending_checker",
        gross_amount: Number(params.grossAmount || 0),
        net_amount: Number(params.netAmount || 0),
        currency: "NGN",
        maker_email: makerLower,
        maker_role: params.makerRole,
        maker_reason: params.reason || `Approval required (${requiredTier})`,
        metadata: params.metadata || {},
      })
      .select("id, status")
      .single();

    if (insertErr) {
      if ((insertErr as any)?.code === "23505") {
        return {
          success: false,
          status: "conflict",
          readyToExecute: false,
          error: `An active approval request already exists for [${params.reference}].`,
          httpStatus: 409,
        };
      }
      return { success: false, status: "error", error: insertErr.message, httpStatus: 500 };
    }

    await logApprovalAudit({
      adminEmail: makerLower,
      action: "payout_approval_requested",
      targetId: params.reference,
      targetType: "payout_approval_requests",
      reason: params.reason,
      newState: { requiredTier, grossAmount: params.grossAmount, requestId: inserted.id },
      req: params.req,
    });

    void recordSecuritySignal("withdrawal_anomaly_review", {
      email: makerLower,
      detail: `DUAL_APPROVAL_REQUESTED ref=${params.reference} tier=${requiredTier} amt=₦${params.grossAmount}`,
    });

    return {
      success: false,
      status: inserted.status,
      requestId: inserted.id,
      readyToExecute: false,
      error: `Payout of ₦${Number(params.grossAmount).toLocaleString("en-NG")} meets or exceeds the ₦${Number(params.instantMaxNgn).toLocaleString("en-NG")} threshold and requires ${requiredTier === "tier_3_triple" ? "L3 Checker + L4 Super Admin" : "L3 Checker"} approval. Request created.`,
      httpStatus: 202,
    };
  } catch (err: any) {
    return {
      success: false,
      status: "error",
      error: err?.message || "Failed to evaluate payout approval.",
      httpStatus: 500,
    };
  }
}

export async function decidePayoutApprovalRequest(params: {
  requestId: string;
  actorEmail: string;
  actorRole: AdminRoleTier;
  decision: "approve" | "reject";
  reason: string;
  req?: NextRequest;
}): Promise<ApprovalActionResult> {
  const actorLower = params.actorEmail.toLowerCase().trim();
  const { data: row, error } = await supabaseAdmin
    .from("payout_approval_requests")
    .select("*")
    .eq("id", params.requestId)
    .maybeSingle();

  if (error || !row) {
    return { success: false, status: "not_found", error: "Approval request not found.", httpStatus: 404 };
  }

  const r = row as Record<string, any>;
  if (!["pending_checker", "pending_l4"].includes(String(r.status))) {
    return {
      success: false,
      status: String(r.status),
      error: `Approval request is already ${r.status}.`,
      httpStatus: 409,
    };
  }

  const nowIso = new Date().toISOString();

  if (isApprovalExpired(r.expires_at)) {
    const { data: expiredRow, error: expErr } = await supabaseAdmin
      .from("payout_approval_requests")
      .update({
        status: "expired",
        updated_at: nowIso,
      })
      .eq("id", params.requestId)
      .in("status", ["pending_checker", "pending_l4"])
      .select("id")
      .maybeSingle();

    if (expErr) {
      return { success: false, status: "error", error: expErr.message, httpStatus: 500 };
    }
    if (expiredRow) {
      await logApprovalAudit({
        adminEmail: actorLower,
        action: "payout_approval_expired",
        targetId: String(r.reference),
        targetType: "payout_approval_requests",
        reason: "Approval request expired before decision",
        previousState: { status: r.status, requestId: params.requestId },
        newState: { status: "expired", requestId: params.requestId },
        req: params.req,
      });
    }
    return {
      success: false,
      status: "expired",
      requestId: params.requestId,
      readyToExecute: false,
      error: "Approval request has expired. Create a fresh approval request.",
      httpStatus: 409,
    };
  }

  // Hard Maker != Checker enforcement in code for BOTH approve and reject
  if (String(r.maker_email || "").toLowerCase().trim() === actorLower) {
    return {
      success: false,
      status: String(r.status),
      error:
        params.decision === "reject"
          ? "Dual-approval violation: Maker cannot reject their own payout request."
          : "Dual-approval violation: Maker cannot approve their own payout request.",
      httpStatus: 403,
    };
  }

  if (params.decision === "reject") {
    if (
      r.status === "pending_l4"
        ? !hasAdminPermission(params.actorRole, "payouts:approve_l4")
        : !hasAdminPermission(params.actorRole, "payouts:approve_l3")
    ) {
      return {
        success: false,
        status: String(r.status),
        error: "Insufficient RBAC role to reject this payout approval request.",
        httpStatus: 403,
      };
    }
    const { data: rejectedRow, error: rejErr } = await supabaseAdmin
      .from("payout_approval_requests")
      .update({
        status: "rejected",
        checker_email: r.checker_email || actorLower,
        checker_role: r.checker_role || params.actorRole,
        checker_reason: params.reason,
        checker_at: r.checker_at || nowIso,
        updated_at: nowIso,
      })
      .eq("id", params.requestId)
      .eq("status", r.status)
      .neq("maker_email", actorLower)
      .gt("expires_at", nowIso)
      .select("id")
      .maybeSingle();

    if (rejErr) {
      return { success: false, status: "error", error: rejErr.message, httpStatus: 500 };
    }
    if (!rejectedRow) {
      return {
        success: false,
        status: "conflict",
        error: "Approval request was already decided, expired, or belongs to the maker.",
        httpStatus: 409,
      };
    }
    await logApprovalAudit({
      adminEmail: actorLower,
      action: "payout_approval_rejected",
      targetId: String(r.reference),
      targetType: "payout_approval_requests",
      reason: params.reason,
      req: params.req,
    });
    return { success: true, status: "rejected", requestId: params.requestId, readyToExecute: false };
  }

  if (r.status === "pending_checker") {
    if (!hasAdminPermission(params.actorRole, "payouts:approve_l3")) {
      return {
        success: false,
        status: String(r.status),
        error: "L3 Finance/Risk or L4 Super Admin role required for Checker approval.",
        httpStatus: 403,
      };
    }
    const nextStatus = r.required_tier === "tier_3_triple" ? "pending_l4" : "approved";
    const { data: approvedRow, error: upErr } = await supabaseAdmin
      .from("payout_approval_requests")
      .update({
        status: nextStatus,
        checker_email: actorLower,
        checker_role: params.actorRole,
        checker_reason: params.reason,
        checker_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", params.requestId)
      .eq("status", "pending_checker")
      .neq("maker_email", actorLower)
      .gt("expires_at", nowIso)
      .select("id")
      .maybeSingle();

    if (upErr) {
      return { success: false, status: "error", error: upErr.message, httpStatus: 500 };
    }
    if (!approvedRow) {
      return {
        success: false,
        status: "conflict",
        error: "Approval request was already decided, expired, or belongs to the maker.",
        httpStatus: 409,
      };
    }
    await logApprovalAudit({
      adminEmail: actorLower,
      action: "payout_approval_checker_approved",
      targetId: String(r.reference),
      targetType: "payout_approval_requests",
      reason: params.reason,
      newState: { nextStatus, requestId: params.requestId },
      req: params.req,
    });
    return {
      success: true,
      status: nextStatus,
      requestId: params.requestId,
      readyToExecute: nextStatus === "approved",
    };
  }

  // pending_l4
  if (!hasAdminPermission(params.actorRole, "payouts:approve_l4")) {
    return {
      success: false,
      status: String(r.status),
      error: "L4 Super Admin role required for Tier 3 final acknowledgment.",
      httpStatus: 403,
    };
  }
  if (r.checker_email && String(r.checker_email).toLowerCase().trim() === actorLower) {
    return {
      success: false,
      status: String(r.status),
      error: "Dual-approval violation: L4 acknowledger must be distinct from the L3 Checker.",
      httpStatus: 403,
    };
  }

  const { data: l4ApprovedRow, error: l4Err } = await supabaseAdmin
    .from("payout_approval_requests")
    .update({
      status: "approved",
      l4_ack_email: actorLower,
      l4_ack_reason: params.reason,
      l4_ack_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", params.requestId)
    .eq("status", "pending_l4")
    .neq("maker_email", actorLower)
    .neq("checker_email", actorLower)
    .gt("expires_at", nowIso)
    .select("id")
    .maybeSingle();

  if (l4Err) {
    return { success: false, status: "error", error: l4Err.message, httpStatus: 500 };
  }
  if (!l4ApprovedRow) {
    return {
      success: false,
      status: "conflict",
      error: "Approval request was already decided, expired, or violates distinct approver rules.",
      httpStatus: 409,
    };
  }
  await logApprovalAudit({
    adminEmail: actorLower,
    action: "payout_approval_l4_approved",
    targetId: String(r.reference),
    targetType: "payout_approval_requests",
    reason: params.reason,
    newState: { nextStatus: "approved", requestId: params.requestId },
    req: params.req,
  });
  return { success: true, status: "approved", requestId: params.requestId, readyToExecute: true };
}

/**
 * Transitions an approved payout request to `executed` atomically so an approval
 * cannot be replayed across multiple payout dispatches.
 */
export async function markPayoutApprovalExecuted(
  requestId: string | undefined,
  actorEmail: string,
  req?: NextRequest
): Promise<boolean> {
  if (!requestId) return true;
  try {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from("payout_approval_requests")
      .update({
        status: "executed",
        executed_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", requestId)
      .eq("status", "approved")
      .select("id")
      .maybeSingle();

    if (error || !data) {
      return false;
    }
    await logApprovalAudit({
      adminEmail: actorEmail.toLowerCase().trim(),
      action: "payout_approval_executed",
      targetId: requestId,
      targetType: "payout_approval_requests",
      reason: "Approval consumed upon payout execution",
      req,
    });
    return true;
  } catch {
    return false;
  }
}
