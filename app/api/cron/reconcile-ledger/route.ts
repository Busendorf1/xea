import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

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

    // 1. Primary: Authoritative SQL RPC aggregation (no 1000-row PostgREST truncation or OOM)
    const { data: rpcMetrics, error: rpcErr } = await supabaseAdmin.rpc("get_admin_reconciliation_metrics");

    if (!rpcErr && rpcMetrics) {
      totalSentKobo = Math.round(parseFloat(rpcMetrics.total_sent_naira || "0") * 100);
      totalRcvKobo = Math.round(parseFloat(rpcMetrics.total_received_naira || "0") * 100);
      if (rpcMetrics.total_user_wallets_naira !== undefined && rpcMetrics.total_user_wallets_naira !== null) {
        totalUserBalanceKobo = Math.round(parseFloat(rpcMetrics.total_user_wallets_naira || "0") * 100);
        hasWalletTotal = true;
      }
      varianceKobo = Math.round(parseFloat(rpcMetrics.variance_naira || "0") * 100);
      if (rpcMetrics.conservation_variance_naira !== undefined && rpcMetrics.conservation_variance_naira !== null) {
        conservationVarianceKobo = Math.round(parseFloat(rpcMetrics.conservation_variance_naira || "0") * 100);
      }
    } else {
      console.warn("⚠️ RPC get_admin_reconciliation_metrics unavailable, using bounded fallback:", rpcErr?.message);
      const [{ data: sentPayments }, { data: rcvPayments }, { data: walletAgg }] = await Promise.all([
        supabaseAdmin.from("payments").select("amount.sum()").eq("type", "transfer_sent").eq("status", "success"),
        supabaseAdmin.from("payments").select("amount.sum()").eq("type", "transfer_received").eq("status", "success"),
        supabaseAdmin.from("users").select("balance.sum()"),
      ]);

      const sentSum = Array.isArray(sentPayments) && sentPayments[0] ? parseFloat((sentPayments[0] as any).sum || "0") : 0;
      const rcvSum = Array.isArray(rcvPayments) && rcvPayments[0] ? parseFloat((rcvPayments[0] as any).sum || "0") : 0;
      const walletSum = Array.isArray(walletAgg) && walletAgg[0] ? parseFloat((walletAgg[0] as any).sum || "0") : NaN;
      totalSentKobo = Math.round(sentSum * 100);
      totalRcvKobo = Math.round(rcvSum * 100);
      if (Number.isFinite(walletSum)) {
        totalUserBalanceKobo = Math.round(walletSum * 100);
        hasWalletTotal = true;
      }
      varianceKobo = Math.abs(totalSentKobo - totalRcvKobo);
    }

    const totalVarianceKobo = Math.max(Math.abs(varianceKobo), Math.abs(conservationVarianceKobo));
    const varianceNaira = totalVarianceKobo / 100;
    const isHealthy = totalVarianceKobo === 0 && hasWalletTotal;
    const status = isHealthy ? "HEALTHY" : "FLAGGED";

    // 2. Automated Circuit Breaker Activation if Discrepancy Found (Durable Postgres + Redis)
    if (!isHealthy) {
      console.error(`🚨 FINANCIAL DISCREPANCY DETECTED! Total Sent: ₦${(totalSentKobo/100).toFixed(2)}, Total Received: ₦${(totalRcvKobo/100).toFixed(2)}, Wallets: ₦${(totalUserBalanceKobo/100).toFixed(2)}, Mismatch: ₦${varianceNaira.toFixed(2)}`);

      const pauseReason = !hasWalletTotal
        ? "Nightly ledger reconciliation missing total_user_wallets_naira conservation metric"
        : `Nightly ledger reconciliation discrepancy (₦${varianceNaira.toFixed(2)} variance)`;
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
              conservation_variance_naira: conservationVarianceKobo / 100,
              total_user_wallets_naira: totalUserBalanceKobo / 100,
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
      : `Discrepancy detected! Total Sent: ₦${(totalSentKobo/100).toFixed(2)} vs Received: ₦${(totalRcvKobo/100).toFixed(2)}, Wallets: ₦${(totalUserBalanceKobo/100).toFixed(2)}, Variance: ₦${varianceNaira.toFixed(2)}. Emergency pause activated.`;

    const { data: logEntry, error: logErr } = await supabaseAdmin
      .from("system_reconciliation_logs")
      .insert([
        {
          status,
          total_credits_kobo: totalRcvKobo,
          total_debits_kobo: totalSentKobo,
          variance_kobo: totalVarianceKobo,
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
      conservation_variance_naira: conservationVarianceKobo / 100,
      total_user_wallets_naira: totalUserBalanceKobo / 100,
      has_wallet_total: hasWalletTotal,
      transfers_paused: !isHealthy,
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
