import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  evaluateExtendedReconciliationAlerts,
  type ExtendedReconciliationEvaluation,
} from "@/lib/admin/adminReconciliationActions";
import { triggerLockedMarketRollupsRefresh } from "@/app/api/admin/market-intelligence/rollups";
import { drainMissingBoostPaymentsQueue } from "@/lib/ads/missingBoostPaymentReconciler";

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function isTimingSafeCronMatch(actual: string, expected: string): boolean {
  const bufA = Buffer.from(actual, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function GET(req: NextRequest) {
  return handleReconciliation(req);
}

export async function POST(req: NextRequest) {
  return handleReconciliation(req);
}

async function handleReconciliation(req: NextRequest) {
  const lockKey = "REDIS_LOCK:cron:reconcile_ledger";
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

  try {
    const authHeader = req.headers.get("authorization") || "";
    const cronSecret = (process.env.CRON_SECRET || "").trim();
    if (!cronSecret || !isTimingSafeCronMatch(authHeader, `Bearer ${cronSecret}`)) {
      import("@/lib/security/securitySignals")
        .then((m) => m.recordSecuritySignal("cron_unauthorized_probe", { req, detail: "cron: reconcile-ledger" }))
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (isRedisReady() && typeof (redisConnection as any).set === "function") {
      const acquired = await redisConnection.set(lockKey, lockOwner, "EX", 300, "NX").catch(() => null);
      if (!acquired) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: "lock_held",
        });
      }
      lockAcquired = true;
    } else if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return NextResponse.json(
        { error: "Distributed reconciliation lock unavailable." },
        { status: 503 }
      );
    }

    console.log("🔍 Running Nightly Financial Ledger Reconciliation Audit...");

    let totalSentKobo = 0;
    let totalRcvKobo = 0;
    let totalUserBalanceKobo = 0;
    let varianceKobo = 0;
    let conservationVarianceKobo = 0;
    let hasWalletTotal = false;
    let reconciliationInProgress = false;
    let settlementLagSeconds = 120;
    let extendedAudit: ExtendedReconciliationEvaluation = evaluateExtendedReconciliationAlerts(null);

    // 1. Primary: Authoritative incremental SQL RPC aggregation (no full-table scans, >=60s settlement lag)
    const { data: rpcMetrics, error: rpcErr } = await supabaseAdmin.rpc("get_admin_reconciliation_metrics");

    if (!rpcErr && rpcMetrics) {
      if (rpcMetrics.settlement_lag_seconds !== undefined && rpcMetrics.settlement_lag_seconds !== null) {
        const parsedLag = Number(rpcMetrics.settlement_lag_seconds);
        if (Number.isFinite(parsedLag) && parsedLag > 0) {
          settlementLagSeconds = Math.round(parsedLag);
        }
      }

      // If the RPC deferred due to lock contention / degraded state, skip without writing a bogus HEALTHY log
      if (rpcMetrics.status === "DEGRADED" || rpcMetrics.error) {
        console.warn("⚠️ Reconciliation metrics RPC degraded:", rpcMetrics.error || "DEGRADED");
        return NextResponse.json({
          success: true,
          skipped: true,
          status: "DEGRADED",
          reason: String(rpcMetrics.error || "metrics_degraded"),
          reconciliation_in_progress: Boolean(rpcMetrics.reconciliation_in_progress),
          settlement_lag_seconds: settlementLagSeconds,
          transfers_paused: false,
        });
      }

      const parsedSent = parseFloat(String(rpcMetrics.total_sent_naira ?? "0"));
      const parsedRcv = parseFloat(String(rpcMetrics.total_received_naira ?? "0"));
      const parsedVariance = parseFloat(String(rpcMetrics.variance_naira ?? "0"));
      if (!Number.isFinite(parsedSent) || !Number.isFinite(parsedRcv) || !Number.isFinite(parsedVariance)) {
        console.error("❌ Reconciliation RPC returned non-finite numeric fields; circuit breaker not tripped.");
        return NextResponse.json(
          { error: "Invalid reconciliation metrics returned; circuit breaker not tripped." },
          { status: 503 }
        );
      }

      totalSentKobo = Math.round(parsedSent * 100);
      totalRcvKobo = Math.round(parsedRcv * 100);
      reconciliationInProgress = Boolean(rpcMetrics.reconciliation_in_progress);
      if (rpcMetrics.total_user_wallets_naira !== undefined && rpcMetrics.total_user_wallets_naira !== null) {
        const parsedWallets = parseFloat(String(rpcMetrics.total_user_wallets_naira));
        if (Number.isFinite(parsedWallets)) {
          totalUserBalanceKobo = Math.round(parsedWallets * 100);
          hasWalletTotal = true;
        }
      }
      varianceKobo = Math.round(Math.abs(parsedVariance) * 100);
      const rawConservationVariance =
        rpcMetrics.wallet_conservation_variance_naira ?? rpcMetrics.conservation_variance_naira;
      if (rawConservationVariance !== undefined && rawConservationVariance !== null) {
        const parsedConservation = parseFloat(String(rawConservationVariance));
        if (Number.isFinite(parsedConservation)) {
          conservationVarianceKobo = Math.round(Math.abs(parsedConservation) * 100);
        }
      }
      extendedAudit = evaluateExtendedReconciliationAlerts(rpcMetrics as Record<string, unknown>);
    } else {
      console.warn("⚠️ RPC get_admin_reconciliation_metrics unavailable, using settlement-lagged fallback:", rpcErr?.message);
      const cutoffIso = new Date(Date.now() - settlementLagSeconds * 1000).toISOString();
      const [
        { data: sentPayments, error: sentErr },
        { data: rcvPayments, error: rcvErr },
        { data: rollupRow, error: rollupErr },
      ] = await Promise.all([
        supabaseAdmin
          .from("payments")
          .select("amount.sum()")
          .eq("type", "transfer_sent")
          .eq("status", "success")
          .lt("created_at", cutoffIso),
        supabaseAdmin
          .from("payments")
          .select("amount.sum()")
          .eq("type", "transfer_received")
          .eq("status", "success")
          .lt("created_at", cutoffIso),
        supabaseAdmin
          .from("platform_stats_rollup")
          .select("total_balance")
          .eq("id", 1)
          .maybeSingle(),
      ]);

      if (sentErr || rcvErr) {
        console.error("❌ Reconciliation fallback query error:", sentErr?.message || rcvErr?.message);
        return NextResponse.json(
          { error: "Reconciliation metrics unavailable; circuit breaker not tripped." },
          { status: 503 }
        );
      }
      if (rollupErr) {
        console.warn("⚠️ Reconciliation fallback platform_stats_rollup query error:", rollupErr.message);
      }

      const sentRaw = Array.isArray(sentPayments) && sentPayments[0] ? (sentPayments[0] as any).sum : null;
      const rcvRaw = Array.isArray(rcvPayments) && rcvPayments[0] ? (rcvPayments[0] as any).sum : null;
      const sentSum = sentRaw === null || sentRaw === undefined ? 0 : parseFloat(String(sentRaw));
      const rcvSum = rcvRaw === null || rcvRaw === undefined ? 0 : parseFloat(String(rcvRaw));
      if (!Number.isFinite(sentSum) || !Number.isFinite(rcvSum)) {
        console.error("❌ Reconciliation fallback returned non-finite sums; circuit breaker not tripped.");
        return NextResponse.json(
          { error: "Invalid reconciliation fallback totals; circuit breaker not tripped." },
          { status: 503 }
        );
      }
      const hasRawRollupBalance =
        !rollupErr && rollupRow?.total_balance !== undefined && rollupRow?.total_balance !== null;
      const walletSum = hasRawRollupBalance ? parseFloat(String(rollupRow.total_balance)) : NaN;
      totalSentKobo = Math.round(sentSum * 100);
      totalRcvKobo = Math.round(rcvSum * 100);
      if (hasRawRollupBalance) {
        if (!Number.isFinite(walletSum)) {
          console.error("❌ Reconciliation fallback returned non-finite platform_stats_rollup.total_balance.");
          return NextResponse.json(
            { error: "Invalid platform wallet rollup balance; circuit breaker not tripped." },
            { status: 503 }
          );
        }
        totalUserBalanceKobo = Math.round(walletSum * 100);
        hasWalletTotal = true;
        // Sanity check only: total_balance aggregates all wallet flows (deposits, ad earnings, withdrawals),
        // so it cannot be compared to (sent - received), but a negative aggregate balance is impossible.
        if (totalUserBalanceKobo < 0) {
          conservationVarianceKobo = Math.abs(totalUserBalanceKobo);
        }
      }
      varianceKobo = Math.abs(totalSentKobo - totalRcvKobo);
    }

    const totalVarianceKobo = reconciliationInProgress
      ? 0
      : Math.max(Math.abs(varianceKobo), Math.abs(conservationVarianceKobo));
    const varianceNaira = totalVarianceKobo / 100;
    const isCoreHealthy = totalVarianceKobo === 0;
    const hasExtendedAnomalies = !reconciliationInProgress && extendedAudit.hasAnomalies;
    const isHealthy = isCoreHealthy && !hasExtendedAnomalies;
    const status = isHealthy ? "HEALTHY" : "FLAGGED";
    const loggedVarianceKobo = reconciliationInProgress
      ? 0
      : Math.max(totalVarianceKobo, extendedAudit.extendedVarianceKobo);
    const extendedAlertsSummary = extendedAudit.alerts.map((a) => a.message).join("; ");

    // 2. Automated Circuit Breaker Activation ONLY on verified non-partial P2P/conservation discrepancy
    let transfersPausedActivated = false;
    if (!isCoreHealthy) {
      console.error(`🚨 FINANCIAL DISCREPANCY DETECTED! Total Sent: ₦${(totalSentKobo/100).toFixed(2)}, Total Received: ₦${(totalRcvKobo/100).toFixed(2)}, Wallets: ${hasWalletTotal ? `₦${(totalUserBalanceKobo/100).toFixed(2)}` : "unavailable"}, Mismatch: ₦${varianceNaira.toFixed(2)}${hasExtendedAnomalies ? ` | Extended alerts: ${extendedAlertsSummary}` : ""}`);

      const pauseReason = `Nightly ledger reconciliation discrepancy (₦${varianceNaira.toFixed(2)} variance)`;
      const redisReadyAtTrip = isRedisReady();
      const tripResults = await Promise.allSettled([
        redisReadyAtTrip
          ? redisConnection.set("system:transfers_paused", "true")
          : Promise.reject(new Error("Redis not ready")),
        redisReadyAtTrip
          ? redisConnection.del("admin:reconciliation:metrics_cache")
          : Promise.reject(new Error("Redis not ready")),
        supabaseAdmin.from("system_controls").upsert(
          {
            id: "primary",
            transfers_paused: true,
            withdrawals_paused: true,
            updated_by: "system:reconcile-ledger",
            reason: pauseReason,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "id" }
        ),
        supabaseAdmin.from("admin_audit_logs").insert([
          {
            admin_email: "system:reconcile-ledger",
            action: "auto_trip_emergency_circuit_breaker",
            target_id: "global_transfers",
            target_type: "system_setting",
            reason: pauseReason,
            new_state: {
              transfers_paused: true,
              withdrawals_paused: true,
              variance_naira: varianceNaira,
              conservation_variance_naira: conservationVarianceKobo / 100,
              extended_variance_naira: extendedAudit.extendedVarianceNaira,
              extended_alerts: extendedAudit.alerts,
              total_user_wallets_naira: hasWalletTotal ? totalUserBalanceKobo / 100 : null,
            },
          },
        ]),
      ]);

      const [redisSetRes, cacheDelRes, controlsRes, auditRes] = tripResults;
      const redisOk =
        redisSetRes.status === "fulfilled" && redisSetRes.value === "OK" && isRedisReady();
      const cacheInvalidated = redisReadyAtTrip && cacheDelRes.status === "fulfilled";
      const controlsOk =
        controlsRes.status === "fulfilled" && !(controlsRes.value as { error?: unknown } | null)?.error;
      const auditOk =
        auditRes.status === "fulfilled" && !(auditRes.value as { error?: unknown } | null)?.error;
      transfersPausedActivated = redisOk || controlsOk;

      if (!redisOk) {
        console.error(
          "❌ Failed to set system:transfers_paused in Redis during auto-trip:",
          redisSetRes.status === "rejected" ? redisSetRes.reason : redisSetRes.value
        );
      }
      if (!cacheInvalidated) {
        console.warn(
          "⚠️ Failed to invalidate admin:reconciliation:metrics_cache during auto-trip:",
          cacheDelRes.status === "rejected" ? cacheDelRes.reason : undefined
        );
      }
      if (!controlsOk) {
        console.error(
          "❌ Failed to persist system_controls during auto-trip:",
          controlsRes.status === "rejected"
            ? controlsRes.reason
            : (controlsRes.value as { error?: unknown } | null)?.error
        );
      }
      if (!auditOk) {
        console.error(
          "❌ Failed to persist admin_audit_logs during auto-trip:",
          auditRes.status === "rejected"
            ? auditRes.reason
            : (auditRes.value as { error?: unknown } | null)?.error
        );
      }

      if (redisOk && controlsOk && auditOk) {
        console.log("🔒 Automated Circuit Breaker activated durably in system_controls, admin_audit_logs, and Redis.");
      } else {
        console.error(
          `🚨 Automated Circuit Breaker PARTIAL/FAILED activation (redisOk=${redisOk}, controlsOk=${controlsOk}, auditOk=${auditOk}). Manual verification required!`
        );
      }
    } else if (hasExtendedAnomalies) {
      console.error(
        `🚨 EXTENDED LEDGER RECONCILIATION ANOMALY DETECTED! (P2P balanced at ₦0.00; circuit breaker NOT tripped). Variance: ₦${extendedAudit.extendedVarianceNaira.toFixed(2)} | Alerts: ${extendedAlertsSummary}`
      );
      import("@/lib/security/securitySignals")
        .then((m) =>
          m.recordSecuritySignal("ledger_variance_alert", {
            detail: `extended_reconciliation_anomaly variance=₦${extendedAudit.extendedVarianceNaira.toFixed(2)} alerts=${extendedAlertsSummary}`.slice(0, 500),
          })
        )
        .catch(() => {});
      const [extAuditRes] = await Promise.allSettled([
        supabaseAdmin.from("admin_audit_logs").insert([
          {
            admin_email: "system:reconcile-ledger",
            action: "ledger_reconciliation_extended_variance",
            target_id: "ledger_reconciliation:extended",
            target_type: "system_setting",
            reason: `Extended ledger reconciliation anomaly (₦${extendedAudit.extendedVarianceNaira.toFixed(2)}): ${extendedAlertsSummary}`.slice(0, 500),
            new_state: {
              transfers_paused: false,
              extended_variance_naira: extendedAudit.extendedVarianceNaira,
              extended_alerts: extendedAudit.alerts,
              window_hours: extendedAudit.windowHours,
            },
          },
        ]),
      ]);
      if (
        extAuditRes.status === "rejected" ||
        (extAuditRes.value as { error?: unknown } | null)?.error
      ) {
        console.error(
          "❌ Failed to persist admin_audit_logs for extended reconciliation anomaly:",
          extAuditRes.status === "rejected"
            ? extAuditRes.reason
            : (extAuditRes.value as { error?: unknown } | null)?.error
        );
      }
    } else if (reconciliationInProgress) {
      console.log(
        extendedAudit.hasAnomalies
          ? "⏳ Reconciliation partial timestamp batch still in progress; extended anomaly alerts deferred and no HEALTHY log written."
          : "⏳ Reconciliation partial timestamp batch still in progress; skipping circuit breaker verdict."
      );
    } else {
      console.log("✅ Reconciliation Audit PASSED: System Ledgers 100% Balanced (₦0.00 Variance).");
    }

    // 3. Log Audit Result in Database (skip writing a bogus HEALTHY row when in-progress masks extended anomalies)
    const walletNote = hasWalletTotal
      ? `₦${(totalUserBalanceKobo / 100).toFixed(2)}`
      : "unavailable (rollup pending)";
    const skipHealthyLogDueToMaskedAnomalies =
      reconciliationInProgress && extendedAudit.hasAnomalies;
    const logNotes = reconciliationInProgress
      ? `Reconciliation partial timestamp batch in progress; circuit breaker deferred. Wallets: ${walletNote}.`
      : !isCoreHealthy
        ? `Discrepancy detected! Total Sent: ₦${(totalSentKobo/100).toFixed(2)} vs Received: ₦${(totalRcvKobo/100).toFixed(2)}, Wallets: ${walletNote}, Variance: ₦${varianceNaira.toFixed(2)}${hasExtendedAnomalies ? `, Extended alerts: ${extendedAlertsSummary}` : ""}. Emergency pause activated.`
        : hasExtendedAnomalies
          ? `P2P transfers balanced (₦0.00), but extended reconciliation anomaly detected (Variance: ₦${extendedAudit.extendedVarianceNaira.toFixed(2)}, Window: ${extendedAudit.windowHours ?? 24}h, Wallets: ${walletNote}): ${extendedAlertsSummary}`
          : `Nightly audit passed with 0.00 variance (lag: ${settlementLagSeconds}s, Wallets: ${walletNote}).`;

    let logEntry: unknown = null;
    if (!skipHealthyLogDueToMaskedAnomalies) {
      const { data: insertedLog, error: logErr } = await supabaseAdmin
        .from("system_reconciliation_logs")
        .insert([
          {
            status,
            total_credits_kobo: totalRcvKobo,
            total_debits_kobo: totalSentKobo,
            variance_kobo: loggedVarianceKobo,
            notes: logNotes,
          },
        ])
        .select()
        .single();

      if (logErr) {
        console.warn("⚠️ System reconciliation log table insert warning:", logErr.message);
      } else {
        logEntry = insertedLog;
      }
    }

    let rollupRefreshStatus: "ok" | "skipped" | "timeout" | "error" = "ok";
    try {
      const refreshRes = await triggerLockedMarketRollupsRefresh();
      if (refreshRes.refreshed) {
        rollupRefreshStatus = "ok";
      } else if (refreshRes.skipped) {
        rollupRefreshStatus = "skipped";
        console.log("ℹ️ Market rollup refresh skipped after reconciliation:", refreshRes.reason || "locked");
      } else if (refreshRes.reason === "rollup_refresh_timeout") {
        rollupRefreshStatus = "timeout";
        console.warn("⚠️ Market rollup refresh timed out after reconciliation.");
      } else {
        rollupRefreshStatus = "error";
        console.warn("⚠️ Market rollup refresh after reconciliation failed:", refreshRes.reason || "unknown");
      }
    } catch (refreshErr: any) {
      rollupRefreshStatus = "error";
      console.warn("⚠️ Market rollup refresh exception after reconciliation:", refreshErr?.message || refreshErr);
    }

    let missingBoostPaymentsResult: Awaited<ReturnType<typeof drainMissingBoostPaymentsQueue>> | null = null;
    try {
      missingBoostPaymentsResult = await drainMissingBoostPaymentsQueue({ maxItems: 100 });
    } catch (boostReconErr: any) {
      console.warn(
        "⚠️ Missing boost payment queue drain warning:",
        boostReconErr?.message || boostReconErr
      );
    }

    return NextResponse.json({
      success: true,
      status,
      reconciliation_in_progress: reconciliationInProgress,
      settlement_lag_seconds: settlementLagSeconds,
      total_sent_naira: totalSentKobo / 100,
      total_received_naira: totalRcvKobo / 100,
      variance_naira: varianceNaira,
      conservation_variance_naira: conservationVarianceKobo / 100,
      extended_variance_naira: extendedAudit.extendedVarianceNaira,
      extended_has_anomalies: hasExtendedAnomalies,
      extended_alerts: extendedAudit.alerts,
      streams: extendedAudit.streams,
      total_pending_shards_naira: extendedAudit.totalPendingShardsNaira,
      window_hours: extendedAudit.windowHours,
      total_user_wallets_naira: hasWalletTotal ? totalUserBalanceKobo / 100 : null,
      has_wallet_total: hasWalletTotal,
      transfers_paused: transfersPausedActivated,
      rollup_refresh_status: rollupRefreshStatus,
      missing_boost_payments: missingBoostPaymentsResult,
      log: logEntry || null,
    });
  } catch (err: any) {
    console.error("❌ Reconciliation cron error:", err);
    return NextResponse.json({ error: "Reconciliation failed" }, { status: 500 });
  } finally {
    if (lockAcquired && isRedisReady()) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any).eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwner).catch(() => {});
      } else if (typeof (redisConnection as any).get === "function") {
        const cur = await redisConnection.get(lockKey).catch(() => null);
        if (cur === lockOwner) {
          await redisConnection.del(lockKey).catch(() => {});
        }
      }
    }
  }
}
