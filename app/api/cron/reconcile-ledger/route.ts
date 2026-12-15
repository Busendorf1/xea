import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";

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
  try {
    const authHeader = req.headers.get("authorization") || "";
    const cronSecret = (process.env.CRON_SECRET || "").trim();
    if (!cronSecret || !isTimingSafeCronMatch(authHeader, `Bearer ${cronSecret}`)) {
      import("@/lib/security/securitySignals")
        .then((m) => m.recordSecuritySignal("cron_unauthorized_probe", { req, detail: "cron: reconcile-ledger" }))
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    console.log("🔍 Running Nightly Financial Ledger Reconciliation Audit...");

    let totalSentKobo = 0;
    let totalRcvKobo = 0;
    let totalUserBalanceKobo = 0;
    let varianceKobo = 0;

    // 1. Primary: Authoritative SQL RPC aggregation (no 1000-row PostgREST truncation or OOM)
    const { data: rpcMetrics, error: rpcErr } = await supabaseAdmin.rpc("get_admin_reconciliation_metrics");

    if (!rpcErr && rpcMetrics) {
      totalSentKobo = Math.round(parseFloat(rpcMetrics.total_sent_naira || "0") * 100);
      totalRcvKobo = Math.round(parseFloat(rpcMetrics.total_received_naira || "0") * 100);
      totalUserBalanceKobo = Math.round(parseFloat(rpcMetrics.total_user_wallets_naira || "0") * 100);
      varianceKobo = Math.round(parseFloat(rpcMetrics.variance_naira || "0") * 100);
    } else {
      console.warn("⚠️ RPC get_admin_reconciliation_metrics unavailable, using bounded fallback:", rpcErr?.message);
      const { data: sentPayments } = await supabaseAdmin
        .from("payments")
        .select("amount.sum()")
        .eq("type", "transfer_sent")
        .eq("status", "success");

      const { data: rcvPayments } = await supabaseAdmin
        .from("payments")
        .select("amount.sum()")
        .eq("type", "transfer_received")
        .eq("status", "success");

      const sentSum = Array.isArray(sentPayments) && sentPayments[0] ? parseFloat((sentPayments[0] as any).sum || "0") : 0;
      const rcvSum = Array.isArray(rcvPayments) && rcvPayments[0] ? parseFloat((rcvPayments[0] as any).sum || "0") : 0;
      totalSentKobo = Math.round(sentSum * 100);
      totalRcvKobo = Math.round(rcvSum * 100);
      varianceKobo = Math.abs(totalSentKobo - totalRcvKobo);
    }

    const varianceNaira = varianceKobo / 100;
    const isHealthy = varianceKobo === 0;
    const status = isHealthy ? "HEALTHY" : "FLAGGED";

    // 2. Automated Circuit Breaker Activation if Discrepancy Found (Durable Postgres + Redis)
    if (!isHealthy) {
      console.error(`🚨 FINANCIAL DISCREPANCY DETECTED! Total Sent: ₦${(totalSentKobo/100).toFixed(2)}, Total Received: ₦${(totalRcvKobo/100).toFixed(2)}, Mismatch: ₦${varianceNaira.toFixed(2)}`);

      const pauseReason = `Nightly ledger reconciliation discrepancy (₦${varianceNaira.toFixed(2)} variance)`;
      await Promise.allSettled([
        redisConnection.set("system:transfers_paused", "true"),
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
            },
          },
        ]),
      ]);
      console.log("🔒 Automated Circuit Breaker activated durably in system_controls, admin_audit_logs, and Redis.");
    } else {
      console.log("✅ Reconciliation Audit PASSED: System Ledgers 100% Balanced (₦0.00 Variance).");
    }

    // 3. Log Audit Result in Database
    const logNotes = isHealthy
      ? "Nightly audit passed with 0.00 variance."
      : `Discrepancy detected! Total Sent: ₦${(totalSentKobo/100).toFixed(2)} vs Received: ₦${(totalRcvKobo/100).toFixed(2)}. Emergency P2P transfer pause activated.`;

    const { data: logEntry, error: logErr } = await supabaseAdmin
      .from("system_reconciliation_logs")
      .insert([
        {
          status,
          total_credits_kobo: totalRcvKobo,
          total_debits_kobo: totalSentKobo,
          variance_kobo: varianceKobo,
          notes: logNotes,
        },
      ])
      .select()
      .single();

    if (logErr) {
      console.warn("⚠️ System reconciliation log table insert warning:", logErr.message);
    }

    Promise.resolve(supabaseAdmin.rpc("refresh_admin_market_rollups")).catch(() => {});

    return NextResponse.json({
      success: true,
      status,
      total_sent_naira: totalSentKobo / 100,
      total_received_naira: totalRcvKobo / 100,
      variance_naira: varianceNaira,
      total_user_wallets_naira: totalUserBalanceKobo / 100,
      transfers_paused: !isHealthy,
      log: logEntry || null,
    });
  } catch (err: any) {
    console.error("❌ Reconciliation cron error:", err);
    return NextResponse.json({ error: "Reconciliation failed" }, { status: 500 });
  }
}
