import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  checkAdminVelocityLimit,
  createPendingAdminRequest,
  recordAdminAuditTrail,
} from "@/lib/security/adminGuard";

export function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export interface ExtendedReconciliationAlert {
  stream: string;
  variance_naira: number;
  message: string;
  [key: string]: unknown;
}

export interface ExtendedReconciliationEvaluation {
  hasAnomalies: boolean;
  extendedVarianceNaira: number;
  extendedVarianceKobo: number;
  alerts: ExtendedReconciliationAlert[];
  streams: Record<string, Record<string, unknown>> | null;
  totalPendingShardsNaira: number | null;
  windowHours: number | null;
}

function toFiniteNonNegNumber(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function toFiniteAbsNumber(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
}

/**
 * Evaluates extended multi-stream reconciliation metrics returned by
 * `get_admin_reconciliation_metrics()` (MAM #4). Safe & backward-compatible
 * when connected to a legacy pre-MAM-#4 DB returning only P2P fields.
 */
export function evaluateExtendedReconciliationAlerts(
  rpcMetrics: Record<string, unknown> | null | undefined
): ExtendedReconciliationEvaluation {
  if (!rpcMetrics || typeof rpcMetrics !== "object") {
    return {
      hasAnomalies: false,
      extendedVarianceNaira: 0,
      extendedVarianceKobo: 0,
      alerts: [],
      streams: null,
      totalPendingShardsNaira: null,
      windowHours: null,
    };
  }

  const rawStreams =
    rpcMetrics.streams && typeof rpcMetrics.streams === "object" && !Array.isArray(rpcMetrics.streams)
      ? (rpcMetrics.streams as Record<string, Record<string, unknown>>)
      : null;

  const alerts: ExtendedReconciliationAlert[] = [];
  const seenStreams = new Set<string>();

  if (Array.isArray(rpcMetrics.extended_alerts)) {
    for (const item of rpcMetrics.extended_alerts) {
      if (!item || typeof item !== "object") continue;
      const alertObj = item as Record<string, unknown>;
      const stream = String(alertObj.stream || "extended").trim() || "extended";
      const varianceNaira = toFiniteAbsNumber(alertObj.variance_naira);
      const message =
        typeof alertObj.message === "string" && alertObj.message.trim()
          ? alertObj.message.trim()
          : `${stream} reconciliation anomaly (variance ₦${varianceNaira.toFixed(2)})`;
      seenStreams.add(stream);
      alerts.push({
        ...alertObj,
        stream,
        variance_naira: varianceNaira,
        message,
      });
    }
  }

  let maxStreamVarianceKobo = Math.round(toFiniteAbsNumber(rpcMetrics.extended_variance_naira) * 100);

  if (rawStreams) {
    const doubleEntry = rawStreams.double_entry;
    if (doubleEntry && typeof doubleEntry === "object") {
      const isDeferredPartial =
        Boolean(doubleEntry.partial_timestamp_batch) && doubleEntry.status === "DEFERRED";
      const varKobo = isDeferredPartial
        ? 0
        : Math.round(toFiniteAbsNumber(doubleEntry.variance_naira) * 100);
      const unbalancedCount = isDeferredPartial
        ? 0
        : Math.floor(toFiniteNonNegNumber(doubleEntry.unbalanced_pair_count));
      if (varKobo > maxStreamVarianceKobo) maxStreamVarianceKobo = varKobo;
      if (
        !isDeferredPartial &&
        (varKobo > 0 || unbalancedCount > 0 || doubleEntry.status === "FLAGGED") &&
        !seenStreams.has("double_entry")
      ) {
        seenStreams.add("double_entry");
        alerts.push({
          stream: "double_entry",
          variance_naira: varKobo / 100,
          unbalanced_pair_count: unbalancedCount,
          message: `Double-entry ledger_entries imbalance detected: ${unbalancedCount} unbalanced pair(s), variance ₦${(varKobo / 100).toFixed(2)}`,
        });
      }
    }

    const adEarnings = rawStreams.ad_earnings;
    if (adEarnings && typeof adEarnings === "object") {
      const varKobo = Math.round(toFiniteAbsNumber(adEarnings.variance_naira) * 100);
      const missingCount = Math.floor(toFiniteNonNegNumber(adEarnings.missing_ledger_count));
      const mismatchCount = Math.floor(toFiniteNonNegNumber(adEarnings.mismatch_count));
      const negativeCount = Math.floor(toFiniteNonNegNumber(adEarnings.negative_amount_count));
      if (varKobo > maxStreamVarianceKobo) maxStreamVarianceKobo = varKobo;
      if (
        (varKobo > 0 || missingCount > 0 || mismatchCount > 0 || negativeCount > 0 || adEarnings.status === "FLAGGED") &&
        !seenStreams.has("ad_earnings")
      ) {
        seenStreams.add("ad_earnings");
        alerts.push({
          stream: "ad_earnings",
          variance_naira: varKobo / 100,
          missing_ledger_count: missingCount,
          mismatch_count: mismatchCount,
          negative_amount_count: negativeCount,
          message: `Ad earnings <-> ledger_entries parity mismatch: ${missingCount} missing, ${mismatchCount} mismatched, ${negativeCount} negative, variance ₦${(varKobo / 100).toFixed(2)}`,
        });
      }
    }

    const agentComm = rawStreams.agent_commissions;
    if (agentComm && typeof agentComm === "object") {
      const varKobo = Math.round(toFiniteAbsNumber(agentComm.variance_naira) * 100);
      const missingCount = Math.floor(toFiniteNonNegNumber(agentComm.missing_ledger_count));
      const mismatchCount = Math.floor(toFiniteNonNegNumber(agentComm.mismatch_count));
      const negativeCount = Math.floor(toFiniteNonNegNumber(agentComm.negative_amount_count));
      if (varKobo > maxStreamVarianceKobo) maxStreamVarianceKobo = varKobo;
      if (
        (varKobo > 0 || missingCount > 0 || mismatchCount > 0 || negativeCount > 0 || agentComm.status === "FLAGGED") &&
        !seenStreams.has("agent_commissions")
      ) {
        seenStreams.add("agent_commissions");
        alerts.push({
          stream: "agent_commissions",
          variance_naira: varKobo / 100,
          missing_ledger_count: missingCount,
          mismatch_count: mismatchCount,
          negative_amount_count: negativeCount,
          message: `Agent commission <-> ledger_entries parity mismatch: ${missingCount} missing, ${mismatchCount} mismatched, ${negativeCount} negative, variance ₦${(varKobo / 100).toFixed(2)}`,
        });
      }
    }

    const withdrawals = rawStreams.withdrawals;
    if (withdrawals && typeof withdrawals === "object") {
      const varKobo = Math.round(toFiniteAbsNumber(withdrawals.variance_naira) * 100);
      const amountMismatchCount = Math.floor(toFiniteNonNegNumber(withdrawals.amount_mismatch_count));
      const statusMismatchCount = Math.floor(toFiniteNonNegNumber(withdrawals.status_mismatch_count));
      const negativeCount =
        Math.floor(toFiniteNonNegNumber(withdrawals.payments_negative_count)) +
        Math.floor(toFiniteNonNegNumber(withdrawals.legacy_negative_count));
      if (varKobo > maxStreamVarianceKobo) maxStreamVarianceKobo = varKobo;
      if (
        (varKobo > 0 ||
          amountMismatchCount > 0 ||
          statusMismatchCount > 0 ||
          negativeCount > 0 ||
          withdrawals.status === "FLAGGED") &&
        !seenStreams.has("withdrawals")
      ) {
        seenStreams.add("withdrawals");
        alerts.push({
          stream: "withdrawals",
          variance_naira: varKobo / 100,
          amount_mismatch_count: amountMismatchCount,
          status_mismatch_count: statusMismatchCount,
          negative_amount_count: negativeCount,
          message: `Withdrawals parity mismatch: ${amountMismatchCount} amount mismatch(es), ${statusMismatchCount} status mismatch(es), ${negativeCount} negative, variance ₦${(varKobo / 100).toFixed(2)}`,
        });
      }
    }
  }

  const flaggedFlag = Boolean(rpcMetrics.extended_has_anomalies);
  const hasAnomalies = flaggedFlag || maxStreamVarianceKobo > 0 || alerts.length > 0;
  if (hasAnomalies && alerts.length === 0) {
    alerts.push({
      stream: "extended",
      variance_naira: maxStreamVarianceKobo / 100,
      message: `Extended reconciliation anomaly detected (variance ₦${(maxStreamVarianceKobo / 100).toFixed(2)})`,
    });
  }

  const rawPendingShards = rpcMetrics.total_pending_shards_naira;
  const totalPendingShardsNaira =
    rawPendingShards !== null && rawPendingShards !== undefined && Number.isFinite(Number(rawPendingShards))
      ? Number(rawPendingShards)
      : null;

  const rawWindowHours = rpcMetrics.window_hours;
  const windowHours =
    rawWindowHours !== null && rawWindowHours !== undefined && Number.isFinite(Number(rawWindowHours))
      ? Math.round(Number(rawWindowHours))
      : null;

  return {
    hasAnomalies,
    extendedVarianceNaira: maxStreamVarianceKobo / 100,
    extendedVarianceKobo: maxStreamVarianceKobo,
    alerts,
    streams: rawStreams,
    totalPendingShardsNaira,
    windowHours,
  };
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
      redisConnection.incr("admin:dual_auth:ver").catch(() => 0),
      ...keysToDelete.map((k) => redisConnection.del(k).catch(() => 0)),
      redisConnection.incr("admin:lists:version").catch(() => 0),
    ]);
  } catch {}
}

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function executeDualAuthUnpauseApproval(params: {
  requestId: string;
  requestedBy: string;
  reason?: string | null;
  approverEmail: string;
  req: NextRequest;
}): Promise<NextResponse> {
  const cleanRequestId = typeof params.requestId === "string" ? params.requestId.trim().toLowerCase() : "";
  if (!STRICT_UUID_RE.test(cleanRequestId)) {
    return NextResponse.json(
      { error: "A valid UUID requestId is required." },
      { status: 400 }
    );
  }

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
    .eq("id", cleanRequestId)
    .eq("status", "PENDING")
    .eq("action_type", "unpause_circuit_breaker")
    .neq("requested_by", approverLower)
    .select("id")
    .maybeSingle();

  if (execErr) {
    if (String((execErr as { code?: string }).code || "") === "23514") {
      return NextResponse.json(
        { error: "Dual authorization violation: You cannot approve your own administrative request." },
        { status: 403 }
      );
    }
    console.error("❌ Failed to claim unpause_circuit_breaker request:", execErr);
    return NextResponse.json(
      { error: "Failed to claim pending unpause request." },
      { status: 500 }
    );
  }

  if (!execRow) {
    return NextResponse.json(
      { error: "Request is no longer PENDING (already executed or rejected)." },
      { status: 409 }
    );
  }

  const revertPendingRequest = async (): Promise<boolean> => {
    try {
      const { error: revertErr } = await supabaseAdmin
        .from("pending_admin_requests")
        .update({
          status: "PENDING",
          approved_by: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", cleanRequestId)
        .eq("status", "EXECUTED")
        .eq("approved_by", approverLower);
      if (revertErr) {
        console.error("❌ Failed to revert unpause_circuit_breaker request to PENDING:", revertErr);
        return false;
      }
      return true;
    } catch (revertEx) {
      console.error("❌ Exception reverting unpause_circuit_breaker request to PENDING:", revertEx);
      return false;
    }
  };

  // 1. Update durable Postgres state FIRST and verify success before clearing Redis cache flag
  let controlsError: unknown = null;
  try {
    const controlsRes = await supabaseAdmin.from("system_controls").upsert(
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
    if (controlsRes && controlsRes.error) {
      controlsError = controlsRes.error;
    }
  } catch (controlsEx) {
    controlsError = controlsEx;
  }

  if (controlsError) {
    console.error("❌ Failed to persist system_controls unpause state:", controlsError);
    const reverted = await revertPendingRequest();
    return NextResponse.json(
      {
        success: false,
        transfersPaused: true,
        reverted,
        error: reverted
          ? "Failed to update durable system_controls state. Pause remains active and request reverted to PENDING."
          : "Failed to update durable system_controls state and failed to revert request. Manual intervention required.",
      },
      { status: 503 }
    );
  }

  // 2. Clear Redis circuit breaker flag and verify readiness + strict "OK"; roll back durable state + request on failure
  let redisError: unknown = null;
  try {
    if (!isRedisReady()) {
      redisError = new Error("Redis is not ready to clear system:transfers_paused");
    } else {
      const redisRes = await redisConnection.set("system:transfers_paused", "false", "EX", 30);
      if (redisRes !== "OK") {
        redisError = new Error(`Unexpected Redis SET response: ${String(redisRes)}`);
      } else if (!isRedisReady()) {
        redisError = new Error("Redis disconnected or entered cooldown while clearing system:transfers_paused");
      }
    }
  } catch (redisEx) {
    redisError = redisEx;
  }

  if (redisError) {
    console.error("❌ Failed to clear system:transfers_paused in Redis:", redisError);
    let controlsRolledBack = false;
    try {
      const rollbackRes = await supabaseAdmin.from("system_controls").upsert(
        {
          id: "primary",
          transfers_paused: true,
          withdrawals_paused: true,
          updated_by: approverLower,
          reason: `Compensating rollback after Redis unpause failure (request ${cleanRequestId})`,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" }
      );
      controlsRolledBack = !rollbackRes?.error;
      if (rollbackRes?.error) {
        console.error("❌ Failed to roll back system_controls after Redis failure:", rollbackRes.error);
      }
    } catch (rollbackEx) {
      console.error("❌ Exception rolling back system_controls after Redis failure:", rollbackEx);
    }

    const reverted = await revertPendingRequest();
    return NextResponse.json(
      {
        success: false,
        transfersPaused: true,
        reverted,
        controlsRolledBack,
        error:
          reverted && controlsRolledBack
            ? "Failed to clear circuit breaker flag in Redis. Pause remains active and request reverted to PENDING."
            : "Failed to clear circuit breaker flag in Redis and rollback was incomplete. Manual intervention required.",
      },
      { status: 503 }
    );
  }

  await recordAdminAuditTrail({
    adminEmail: approverLower,
    action: "toggle_emergency_p2p_pause",
    targetId: cleanRequestId,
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
    requestId: cleanRequestId,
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

  let stalePermanentFalse = false;
  if (isPausedRaw === "false" && typeof (redisConnection as any)?.ttl === "function") {
    try {
      const ttl = Number(await redisConnection.ttl("system:transfers_paused"));
      if (Number.isFinite(ttl) && ttl < 0) {
        stalePermanentFalse = true;
        if (typeof (redisConnection as any)?.del === "function") {
          await redisConnection.del("system:transfers_paused").catch(() => 0);
        }
      }
    } catch {}
  }

  let transfersPaused = isPausedRaw === "true" || isPausedRaw === "1";

  if (isPausedRaw === null || stalePermanentFalse) {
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
    let redisOk = false;
    try {
      if (isRedisReady()) {
        const redisRes = await redisConnection.set("system:transfers_paused", "true");
        redisOk = redisRes === "OK" && isRedisReady();
        if (!redisOk) {
          console.warn("⚠️ Redis toggle_pause returned non-OK or disconnected:", redisRes);
        }
      } else {
        console.warn("⚠️ Redis toggle_pause skipped: Redis not ready");
      }
    } catch (redisErr) {
      console.warn("⚠️ Redis toggle_pause set warning:", redisErr);
    }

    let dbOk = false;
    try {
      const upsertRes = await supabaseAdmin.from("system_controls").upsert(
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
      if (upsertRes?.error) {
        console.error(
          "❌ Failed to persist emergency pause in system_controls:",
          upsertRes.error.message || upsertRes.error
        );
      } else {
        dbOk = true;
      }
    } catch (dbErr) {
      console.error("❌ Exception persisting emergency pause in system_controls:", dbErr);
    }

    if (!redisOk && !dbOk) {
      return NextResponse.json(
        {
          success: false,
          transfersPaused: false,
          redisPersisted: false,
          dbPersisted: false,
          error:
            "Failed to persist emergency pause to both Redis and database. Pause was NOT activated.",
        },
        { status: 503 }
      );
    }

    await recordAdminAuditTrail({
      adminEmail: userEmail,
      action: "toggle_emergency_p2p_pause",
      targetId: "system:transfers_paused",
      targetType: "circuit_breaker",
      reason: "Emergency Pause Triggered by Admin",
      previousState: { transfers_paused: false },
      newState: {
        transfers_paused: true,
        withdrawals_paused: true,
        redis_persisted: redisOk,
        db_persisted: dbOk,
      },
      req,
    });

    await invalidateReconciliationCaches();

    return NextResponse.json({
      success: true,
      transfersPaused: true,
      redisPersisted: redisOk,
      dbPersisted: dbOk,
      ...(redisOk && dbOk
        ? {}
        : {
            warning: !dbOk
              ? "Pause is active in Redis only; durable system_controls write failed."
              : "Pause is active in database only; Redis write failed.",
          }),
      message: "P2P Transfers and Withdrawals Emergency Paused",
    });
  }

  // Only enforce velocity limit when requesting to lift the emergency pause
  const velocity = await checkAdminVelocityLimit(userEmail, 0);
  if (!velocity.allowed) {
    return NextResponse.json(
      {
        error: velocity.reason,
        ...(velocity.code ? { code: velocity.code } : {}),
      },
      { status: velocity.statusCode || 429 }
    );
  }

  // Lifting emergency pause requires second-admin approval via pending_admin_requests
  const callerEmail = String(userEmail || "").toLowerCase().trim();
  const { data: existingPending, error: existingPendingErr } = await supabaseAdmin
    .from("pending_admin_requests")
    .select("id, requested_by, reason")
    .eq("action_type", "unpause_circuit_breaker")
    .eq("status", "PENDING")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existingPendingErr) {
    console.error(
      "❌ Failed to check existing pending unpause_circuit_breaker requests:",
      existingPendingErr.message || existingPendingErr
    );
    return NextResponse.json(
      { error: "Failed to verify existing pending unpause requests. Please retry." },
      { status: 500 }
    );
  }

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
      redisConnection.incr("admin:dual_auth:ver").catch(() => 0),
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
  const cleanLogId = typeof logId === "string" ? logId.trim() : "";
  if (!STRICT_UUID_RE.test(cleanLogId)) {
    return NextResponse.json({ error: "A valid UUID logId is required." }, { status: 400 });
  }
  const cleanNotes = typeof notes === "string" ? notes.trim() : "";

  const { data: existingLog, error: existingErr } = await supabaseAdmin
    .from("system_reconciliation_logs")
    .select("id, status, notes")
    .eq("id", cleanLogId)
    .maybeSingle();

  if (existingErr) {
    console.error("❌ Failed to load reconciliation log:", existingErr);
    return NextResponse.json({ error: "Failed to load reconciliation issue" }, { status: 500 });
  }

  if (!existingLog) {
    return NextResponse.json({ error: "Reconciliation issue not found." }, { status: 404 });
  }

  if (existingLog.status !== "FLAGGED") {
    return NextResponse.json(
      { error: "Only FLAGGED reconciliation issues can be resolved." },
      { status: 409 }
    );
  }

  const resolutionNote = `Resolved by ${userEmail}: ${cleanNotes || "No extra notes provided"}`;
  const existingNotes = typeof existingLog.notes === "string" ? existingLog.notes.trim() : "";
  const combinedNotes = existingNotes ? `${existingNotes}\n---\n${resolutionNote}` : resolutionNote;

  const { data: updatedRow, error: updateErr } = await supabaseAdmin
    .from("system_reconciliation_logs")
    .update({
      status: "RESOLVED",
      notes: combinedNotes,
    })
    .eq("id", cleanLogId)
    .eq("status", "FLAGGED")
    .select("id")
    .maybeSingle();

  if (updateErr) {
    console.error("❌ Failed to resolve reconciliation log:", updateErr);
    return NextResponse.json({ error: "Failed to resolve reconciliation issue" }, { status: 500 });
  }

  if (!updatedRow) {
    return NextResponse.json(
      { error: "Reconciliation issue is no longer FLAGGED (already resolved)." },
      { status: 409 }
    );
  }

  await recordAdminAuditTrail({
    adminEmail: userEmail,
    action: "resolve_reconciliation_log",
    targetId: cleanLogId,
    targetType: "reconciliation_log",
    reason: cleanNotes || "Discrepancy reviewed and resolved",
    previousState: { status: "FLAGGED" },
    newState: { status: "RESOLVED" },
    req,
  });

  await invalidateReconciliationCaches();

  return NextResponse.json({ success: true, message: "Reconciliation issue marked as resolved" });
}

export async function handleResolveForfeiture(
  userEmail: string,
  forfeitureId: unknown,
  notes: unknown,
  req: NextRequest
): Promise<NextResponse> {
  const cleanForfeitureId = typeof forfeitureId === "string" ? forfeitureId.trim() : "";
  if (!STRICT_UUID_RE.test(cleanForfeitureId)) {
    return NextResponse.json({ error: "Valid UUID forfeitureId parameter is required" }, { status: 400 });
  }
  const cleanNotes = typeof notes === "string" ? notes.trim() : "";

  // Strictly require the atomic double-entry Postgres RPC — never fall back to
  // non-atomic or single-sided ledger/treasury mutations.
  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("resolve_forfeited_balance", {
    p_admin_email: String(userEmail || "").toLowerCase().trim(),
    p_forfeiture_id: cleanForfeitureId,
    p_notes: cleanNotes || "Resolved to platform balance by admin",
  });

  if (rpcErr) {
    console.error("❌ resolve_forfeited_balance RPC failed (fail-closed):", rpcErr.message || rpcErr);
    return NextResponse.json(
      {
        error:
          "Atomic resolve_forfeited_balance RPC failed or is unavailable; no treasury or ledger mutation occurred.",
      },
      { status: 503 }
    );
  }

  if (!rpcRes || typeof rpcRes !== "object") {
    return NextResponse.json(
      {
        error:
          "Atomic resolve_forfeited_balance RPC returned an empty response; no treasury or ledger mutation occurred.",
      },
      { status: 503 }
    );
  }

  const rpcPayload = rpcRes as Record<string, any>;
  if (rpcPayload.success === true) {
    await recordAdminAuditTrail({
      adminEmail: userEmail,
      action: "resolve_forfeited_balance",
      targetId: cleanForfeitureId,
      targetType: "forfeited_balance",
      reason: cleanNotes || "Resolved deactivated account forfeited balance to platform treasury",
      newState: rpcPayload,
      req,
    });
    await invalidateReconciliationCaches();
    return NextResponse.json(rpcPayload);
  }

  const code = String(rpcPayload.code || "");
  const status =
    code === "NOT_FOUND"
      ? 404
      : code === "ALREADY_RESOLVED" || code === "LOCK_TIMEOUT"
      ? 409
      : 400;

  return NextResponse.json(
    {
      error: String(rpcPayload.error || "Failed to resolve forfeited balance."),
      ...(code ? { code } : {}),
    },
    { status }
  );
}
