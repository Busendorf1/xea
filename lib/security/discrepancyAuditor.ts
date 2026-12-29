import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { isProtectedAdminAccount } from "@/lib/security/adminRbac";
import { invalidateAuthStatusCache } from "@/lib/authHelper";

// Hash tag `{audit:live}` co-locates both keys in the same Redis Cluster slot so MULTI/MGET/DEL/EVAL never CROSSSLOT.
export const REDIS_AUDIT_DEBITS_KEY = "{audit:live}:debits_kobo";
export const REDIS_AUDIT_CREDITS_KEY = "{audit:live}:credits_kobo";

const REDIS_DEBITS_KEY = REDIS_AUDIT_DEBITS_KEY;
const REDIS_CREDITS_KEY = REDIS_AUDIT_CREDITS_KEY;

// Rotate balanced counters well below Number.MAX_SAFE_INTEGER (2^53 - 1) and signed INT64_MAX
export const REDIS_AUDIT_ROTATE_THRESHOLD = BigInt("4000000000000000");

// Exact arbitrary-length unsigned integer comparison avoids Lua double precision loss past 2^53 - 1.
const LUA_ROTATE_AUDIT_DELTAS = `
local amt = ARGV[1]
local function gte_uint(a, b)
  if not a or not b then return false end
  if not string.match(a, "^%d+$") or not string.match(b, "^%d+$") then return false end
  local na = string.gsub(a, "^0+", "")
  local nb = string.gsub(b, "^0+", "")
  if na == "" then na = "0" end
  if nb == "" then nb = "0" end
  if #na ~= #nb then return #na > #nb end
  return na >= nb
end
local d = redis.call("GET", KEYS[1]) or "0"
local c = redis.call("GET", KEYS[2]) or "0"
if gte_uint(d, amt) and gte_uint(c, amt) then
  redis.call("DECRBY", KEYS[1], amt)
  redis.call("DECRBY", KEYS[2], amt)
  return 1
end
return 0
`;

function parseBigIntSafe(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return BigInt(0);
  const trimmed = String(raw).trim();
  if (!trimmed) return BigInt(0);
  if (!/^-?\d+$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function bigIntKoboToNaira(kobo: bigint): number {
  const abs = kobo < BigInt(0) ? -kobo : kobo;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (abs <= maxSafe) {
    return Number(abs) / 100;
  }
  const wholeNaira = abs / BigInt(100);
  return wholeNaira <= maxSafe ? Number(wholeNaira) : Number.MAX_SAFE_INTEGER;
}

export interface AuditorAuditContext {
  ip?: string | null;
  userAgent?: string | null;
}

function buildSecurityContext(context?: AuditorAuditContext) {
  return {
    ip: String(context?.ip || "unknown").trim() || "unknown",
    user_agent: String(context?.userAgent || "unknown").trim() || "unknown",
    timestamp: new Date().toISOString(),
  };
}

/**
 * High-Volume In-Flight Delta Tracking
 * Records atomic debit and credit values in Redis without touching disk.
 */
export async function recordLiveTransferDelta(amountKobo: number): Promise<void> {
  if (!isRedisReady()) return;
  const numericAmount = Number(amountKobo);
  const safeAmount = Math.trunc(numericAmount);
  if (!Number.isFinite(numericAmount) || safeAmount <= 0 || safeAmount > Number.MAX_SAFE_INTEGER) {
    if (numericAmount > 0) {
      console.warn("⚠️ DiscrepancyAuditor: Rejected invalid or overflowing live delta:", amountKobo);
    }
    return;
  }
  try {
    const multi = redisConnection.multi();
    multi.incrby(REDIS_DEBITS_KEY, safeAmount);
    multi.incrby(REDIS_CREDITS_KEY, safeAmount);
    // Keys are stored WITHOUT TTL to guarantee they are 100% exempt from eviction under volatile-lru
    const execRes = await multi.exec();
    if (Array.isArray(execRes)) {
      const firstErr = execRes.find((entry) => Array.isArray(entry) && entry[0]);
      if (firstErr) {
        console.warn("⚠️ DiscrepancyAuditor: Partial Redis error recording live delta:", firstErr[0]);
      }
    }
  } catch (err: any) {
    console.warn("⚠️ DiscrepancyAuditor: Failed to record live delta:", err?.message || err);
  }
}

/**
 * Resets live audit delta counters after authoritative nightly database reconciliation.
 */
export async function resetLiveTransferDeltas(): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await deleteRedisKeysClusterSafe(redisConnection, [REDIS_DEBITS_KEY, REDIS_CREDITS_KEY]);
  } catch (err: any) {
    console.warn("⚠️ DiscrepancyAuditor: Failed to reset live deltas:", err?.message || err);
  }
}

/**
 * Automated Discrepancy & Circuit Breaker Trigger
 * Inspects both real-time Redis delta balance and database reconciliation metrics.
 * Automatically trips the global circuit breaker if core variance is detected.
 */
export async function runAutomatedDiscrepancyCheck(
  context?: AuditorAuditContext
): Promise<{
  healthy: boolean;
  varianceNaira: number;
  circuitBreakerTripped: boolean;
  message: string;
  status?: "HEALTHY" | "DEGRADED" | "IN_PROGRESS" | "VARIANCE_DETECTED";
  reconciliationError?: string;
}> {
  try {
    // 1. Inspect live Redis in-flight balance delta atomically via MGET using BigInt (safe past 2^53-1)
    let redisVarianceKobo = BigInt(0);
    let redisDebits = BigInt(0);
    let redisCredits = BigInt(0);
    if (isRedisReady()) {
      const mgetResult = await redisConnection.mget(REDIS_DEBITS_KEY, REDIS_CREDITS_KEY);
      const [debitsRaw, creditsRaw] = Array.isArray(mgetResult) ? mgetResult : [null, null];
      const parsedDebits = parseBigIntSafe(debitsRaw);
      const parsedCredits = parseBigIntSafe(creditsRaw);
      if (parsedDebits === null || parsedCredits === null) {
        console.error("❌ DiscrepancyAuditor: Invalid non-integer Redis audit delta:", {
          debitsRaw,
          creditsRaw,
        });
        return {
          healthy: false,
          status: "DEGRADED",
          reconciliationError: "invalid_redis_audit_delta",
          varianceNaira: 0,
          circuitBreakerTripped: false,
          message: "Invalid Redis live audit delta detected.",
        };
      }
      redisDebits = parsedDebits;
      redisCredits = parsedCredits;
      redisVarianceKobo =
        redisDebits >= redisCredits ? redisDebits - redisCredits : redisCredits - redisDebits;
    }

    // 2. Fetch authoritative database reconciliation metrics (fail closed on RPC error or DEGRADED)
    let dbVarianceNaira = 0;
    let conservationVarianceNaira = 0;
    let extendedHasAnomalies = false;
    let extendedVarianceNaira = 0;
    let extendedAlerts: Array<Record<string, unknown>> = [];
    let reconciliationDegraded = false;
    let reconciliationError: string | undefined;
    let reconciliationInProgress = false;
    let reconciliationFlaggedStatus = false;
    const { data: rpcMetrics, error: rpcErr } = await supabaseAdmin.rpc("get_admin_reconciliation_metrics");
    if (rpcErr) {
      reconciliationDegraded = true;
      reconciliationError = String((rpcErr as { message?: unknown })?.message || rpcErr || "rpc_error");
      console.error("❌ DiscrepancyAuditor: get_admin_reconciliation_metrics RPC failed:", reconciliationError);
    } else if (!rpcMetrics || typeof rpcMetrics !== "object" || Array.isArray(rpcMetrics)) {
      reconciliationDegraded = true;
      reconciliationError = "get_admin_reconciliation_metrics returned invalid or empty response";
      console.error("❌ DiscrepancyAuditor:", reconciliationError);
    } else {
      const rpcStatus = String(rpcMetrics.status ?? "").trim().toUpperCase();
      if (rpcStatus === "DEGRADED" || rpcStatus === "ERROR" || Boolean(rpcMetrics.error)) {
        reconciliationDegraded = true;
        reconciliationError = String(rpcMetrics.error || rpcMetrics.message || "reconciliation_degraded");
        console.error("❌ DiscrepancyAuditor: Reconciliation metrics reported DEGRADED:", reconciliationError);
      } else if (rpcMetrics.reconciliation_in_progress) {
        reconciliationInProgress = true;
      } else {
        reconciliationFlaggedStatus = rpcStatus === "FLAGGED";
        const rawVar = rpcMetrics.variance_naira;
        if (rawVar === undefined || rawVar === null || String(rawVar).trim() === "") {
          reconciliationDegraded = true;
          reconciliationError = "get_admin_reconciliation_metrics missing variance_naira";
          console.error("❌ DiscrepancyAuditor:", reconciliationError);
        } else {
          const parsedVar = Number(rawVar);
          if (!Number.isFinite(parsedVar)) {
            reconciliationDegraded = true;
            reconciliationError = "get_admin_reconciliation_metrics returned non-finite variance_naira";
            console.error("❌ DiscrepancyAuditor:", reconciliationError, rawVar);
          } else {
            dbVarianceNaira = Math.abs(parsedVar);
          }
        }

        const rawConservation =
          rpcMetrics.wallet_conservation_variance_naira ?? rpcMetrics.conservation_variance_naira;
        if (rawConservation !== undefined && rawConservation !== null && String(rawConservation).trim() !== "") {
          const parsedConservation = Number(rawConservation);
          if (!Number.isFinite(parsedConservation)) {
            reconciliationDegraded = true;
            reconciliationError = reconciliationError || "get_admin_reconciliation_metrics returned non-finite conservation_variance_naira";
            console.error("❌ DiscrepancyAuditor:", reconciliationError, rawConservation);
          } else {
            conservationVarianceNaira = Math.abs(parsedConservation);
          }
        }

        const rawExtVar = rpcMetrics.extended_variance_naira;
        if (rawExtVar !== undefined && rawExtVar !== null && String(rawExtVar).trim() !== "") {
          const parsedExtVar = Number(rawExtVar);
          if (!Number.isFinite(parsedExtVar)) {
            reconciliationDegraded = true;
            reconciliationError = reconciliationError || "get_admin_reconciliation_metrics returned non-finite extended_variance_naira";
            console.error("❌ DiscrepancyAuditor:", reconciliationError, rawExtVar);
          } else {
            extendedVarianceNaira = Math.abs(parsedExtVar);
          }
        }
        extendedAlerts = Array.isArray(rpcMetrics.extended_alerts)
          ? (rpcMetrics.extended_alerts as Array<Record<string, unknown>>)
          : [];
        extendedHasAnomalies =
          Boolean(rpcMetrics.extended_has_anomalies) ||
          extendedVarianceNaira > 0 ||
          extendedAlerts.length > 0;
        if (reconciliationFlaggedStatus && dbVarianceNaira === 0 && conservationVarianceNaira === 0 && !extendedHasAnomalies) {
          reconciliationDegraded = true;
          reconciliationError = reconciliationError || "reconciliation_flagged_without_variance";
          console.error("❌ DiscrepancyAuditor:", reconciliationError);
        }
      }
    }

    const redisVarianceNaira = bigIntKoboToNaira(redisVarianceKobo);
    const totalVarianceNaira = Math.max(
      dbVarianceNaira,
      conservationVarianceNaira,
      redisVarianceNaira
    );

    if (totalVarianceNaira > 0) {
      // 🚨 AUTOMATED CIRCUIT BREAKER ACTIVATION
      console.error(`🚨 AUTOMATED FINANCIAL VARIANCE DETECTED: ₦${totalVarianceNaira.toFixed(2)}. Activating Circuit Breaker!`);
      import("./securitySignals")
        .then((mod) =>
          mod.recordSecuritySignal("ledger_variance_alert", {
            detail: `variance=₦${totalVarianceNaira.toFixed(2)} (circuit breaker tripped)`,
          })
        )
        .catch(() => {});

      let redisOk = false;
      if (isRedisReady()) {
        try {
          const pauseSetRes = await redisConnection.set("system:transfers_paused", "true");
          redisOk = pauseSetRes === "OK" && isRedisReady();
          if (pauseSetRes !== "OK") {
            console.error(
              "❌ DiscrepancyAuditor: Unexpected Redis SET response for system:transfers_paused:",
              pauseSetRes
            );
          }
          await redisConnection.del("admin:reconciliation:metrics_cache").catch((delErr: any) => {
            console.warn(
              "⚠️ DiscrepancyAuditor: Failed to invalidate admin:reconciliation:metrics_cache:",
              delErr?.message || delErr
            );
          });
        } catch (redisErr: any) {
          console.error(
            "❌ DiscrepancyAuditor: Failed to set circuit breaker in Redis:",
            redisErr?.message || redisErr
          );
        }
      }

      // Persist durable circuit breaker state in PostgreSQL so Edge Functions & DB RPCs enforce it even without Redis
      let controlsOk = false;
      try {
        const controlsRes = await supabaseAdmin.from("system_controls").upsert(
          {
            id: "primary",
            transfers_paused: true,
            withdrawals_paused: true,
            updated_by: "SYSTEM_AUTOMATED_AUDITOR",
            reason: `Automated variance detected: ₦${totalVarianceNaira.toFixed(2)}`,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "id" }
        );
        if (controlsRes?.error) {
          console.error(
            "❌ DiscrepancyAuditor: Failed to persist system_controls circuit breaker:",
            controlsRes.error.message || controlsRes.error
          );
        } else {
          controlsOk = true;
        }
      } catch (controlsErr: any) {
        console.error(
          "❌ DiscrepancyAuditor: Exception persisting system_controls circuit breaker:",
          controlsErr?.message || controlsErr
        );
      }

      // Log in system_reconciliation_logs
      try {
        const reconLogRes = await supabaseAdmin.from("system_reconciliation_logs").insert([{
          total_debits_kobo: Math.round((rpcMetrics?.total_sent_naira || 0) * 100),
          total_credits_kobo: Math.round((rpcMetrics?.total_received_naira || 0) * 100),
          variance_kobo: Math.round(totalVarianceNaira * 100),
          status: "FLAGGED",
          notes: `AUTOMATED CIRCUIT BREAKER TRIPPED: Discrepancy of ₦${totalVarianceNaira.toFixed(2)} detected by real-time auditor.`,
        }]);
        if (reconLogRes?.error) {
          console.error(
            "❌ DiscrepancyAuditor: Failed to persist system_reconciliation_logs:",
            reconLogRes.error.message || reconLogRes.error
          );
        }
      } catch (reconErr: any) {
        console.error(
          "❌ DiscrepancyAuditor: Exception inserting system_reconciliation_logs:",
          reconErr?.message || reconErr
        );
      }

      // Record in admin_audit_logs
      try {
        const auditRes = await supabaseAdmin.from("admin_audit_logs").insert([{
          admin_email: "SYSTEM_AUTOMATED_AUDITOR",
          action: "auto_trip_emergency_circuit_breaker",
          target_id: "system:transfers_paused",
          target_type: "circuit_breaker",
          reason: `Automated variance detected: ₦${totalVarianceNaira.toFixed(2)}`,
          new_state: {
            transfers_paused: true,
            variance: totalVarianceNaira,
            conservation_variance_naira: conservationVarianceNaira,
            extended_variance_naira: extendedVarianceNaira,
            extended_alerts: extendedAlerts,
            _security_context: buildSecurityContext(context),
          },
        }]);
        if (auditRes?.error) {
          console.error(
            "❌ DiscrepancyAuditor: Failed to persist admin_audit_logs for auto_trip_emergency_circuit_breaker:",
            auditRes.error.message || auditRes.error
          );
        }
      } catch (auditErr: any) {
        console.error(
          "❌ DiscrepancyAuditor: Exception inserting admin_audit_logs for auto_trip_emergency_circuit_breaker:",
          auditErr?.message || auditErr
        );
      }

      const tripped = redisOk || controlsOk;
      if (!tripped) {
        console.error(
          `❌ DiscrepancyAuditor: Circuit breaker FAILED to persist in both Redis and system_controls for variance ₦${totalVarianceNaira.toFixed(2)}!`
        );
      }

      return {
        healthy: false,
        status: reconciliationDegraded ? "DEGRADED" : "VARIANCE_DETECTED",
        ...(reconciliationError ? { reconciliationError } : {}),
        varianceNaira: totalVarianceNaira,
        circuitBreakerTripped: tripped,
        message: tripped
          ? `Financial discrepancy detected (₦${totalVarianceNaira.toFixed(2)}). Circuit breaker automatically tripped.`
          : `Financial discrepancy detected (₦${totalVarianceNaira.toFixed(2)}), but failed to persist circuit breaker in both Redis and database.`,
      };
    }

    if (reconciliationDegraded) {
      return {
        healthy: false,
        status: "DEGRADED",
        reconciliationError: reconciliationError || "reconciliation_unavailable",
        varianceNaira: 0,
        circuitBreakerTripped: false,
        message: `Reconciliation metrics unavailable or degraded: ${reconciliationError || "unknown error"}`,
      };
    }

    if (reconciliationInProgress) {
      return {
        healthy: true,
        status: "IN_PROGRESS",
        varianceNaira: 0,
        circuitBreakerTripped: false,
        message: "Database reconciliation is currently in progress.",
      };
    }

    // Safe atomic rotation when balanced counters grow large (prevents approaching 2^53-1 / INT64_MAX)
    if (
      isRedisReady() &&
      redisVarianceKobo === BigInt(0) &&
      redisDebits >= REDIS_AUDIT_ROTATE_THRESHOLD &&
      redisCredits >= REDIS_AUDIT_ROTATE_THRESHOLD &&
      typeof (redisConnection as any).eval === "function"
    ) {
      await (redisConnection as any)
        .eval(
          LUA_ROTATE_AUDIT_DELTAS,
          2,
          REDIS_DEBITS_KEY,
          REDIS_CREDITS_KEY,
          REDIS_AUDIT_ROTATE_THRESHOLD.toString()
        )
        .catch((rotErr: any) => {
          console.warn("⚠️ DiscrepancyAuditor: Failed to rotate live deltas:", rotErr?.message || rotErr);
        });
    }

    // Extended multi-stream anomaly: alert & audit without tripping the global P2P circuit breaker
    if (extendedHasAnomalies) {
      const alertDetail = `extended_reconciliation_anomaly variance=₦${extendedVarianceNaira.toFixed(2)} alerts=${extendedAlerts.length}`;
      console.error(`🚨 DiscrepancyAuditor: ${alertDetail} (P2P balanced; circuit breaker NOT tripped)`);
      import("./securitySignals")
        .then((mod) => mod.recordSecuritySignal("ledger_variance_alert", { detail: alertDetail }))
        .catch(() => {});

      try {
        const auditRes = await supabaseAdmin.from("admin_audit_logs").insert([{
          admin_email: "SYSTEM_AUTOMATED_AUDITOR",
          action: "ledger_reconciliation_extended_variance",
          target_id: "ledger_reconciliation:extended",
          target_type: "system_setting",
          reason: `Automated extended stream anomaly detected: ₦${extendedVarianceNaira.toFixed(2)}`,
          new_state: {
            transfers_paused: false,
            extended_variance_naira: extendedVarianceNaira,
            extended_alerts: extendedAlerts,
            _security_context: buildSecurityContext(context),
          },
        }]);
        if (auditRes?.error) {
          console.error(
            "❌ DiscrepancyAuditor: Failed to persist admin_audit_logs for ledger_reconciliation_extended_variance:",
            auditRes.error.message || auditRes.error
          );
        }
      } catch (auditErr: any) {
        console.error(
          "❌ DiscrepancyAuditor: Exception inserting admin_audit_logs for ledger_reconciliation_extended_variance:",
          auditErr?.message || auditErr
        );
      }

      return {
        healthy: false,
        varianceNaira: extendedVarianceNaira,
        circuitBreakerTripped: false,
        message: `Extended reconciliation anomaly detected (₦${extendedVarianceNaira.toFixed(2)}). Circuit breaker not tripped.`,
      };
    }

    return {
      healthy: true,
      varianceNaira: 0,
      circuitBreakerTripped: false,
      message: "Ledger and in-flight deltas are 100% healthy and balanced.",
    };
  } catch (err: any) {
    console.error("❌ DiscrepancyAuditor: Automated audit check error:", err?.message || err);
    return {
      healthy: false,
      varianceNaira: 0,
      circuitBreakerTripped: false,
      message: err?.message || "Internal auditor error",
    };
  }
}

/**
 * Targeted Account Security Freeze
 * Isolates a suspicious account (e.g. race condition attempts, velocity attacks)
 * without shutting down the entire platform for legitimate users.
 */
export async function freezeUserAccount(
  email: string,
  reason: string,
  durationHours = 24,
  initiatedBy = "SYSTEM_SECURITY_MONITOR",
  context?: AuditorAuditContext
): Promise<{ success: boolean; message: string }> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { success: false, message: "Email required" };
  if (await isProtectedAdminAccount(cleanEmail)) {
    return { success: false, message: "Cannot automatically freeze an administrator account." };
  }

  try {
    const safeHours = Math.max(1, Math.min(24 * 30, Number(durationHours) || 24));
    const ttlSeconds = Math.round(safeHours * 3600);
    const nowMs = Date.now();
    const suspendedUntil = new Date(nowMs + ttlSeconds * 1000).toISOString();

    // 1. Update durable database state FIRST — fail cleanly without touching Redis on DB error
    const { error: userUpdateErr } = await supabaseAdmin
      .from("users")
      .update({
        suspended_until: suspendedUntil,
        ad_account_status: "temp_blocked",
        ad_ban_reason: reason.slice(0, 500),
        sessions_revoked_at: new Date(nowMs).toISOString(),
      })
      .eq("email", cleanEmail);

    if (userUpdateErr) {
      console.error(
        "❌ DiscrepancyAuditor: Failed to persist account security hold in public.users:",
        { email: cleanEmail, message: userUpdateErr.message || userUpdateErr }
      );
      return {
        success: false,
        message: "Failed to persist account security hold in database.",
      };
    }

    // 2. Only AFTER Postgres succeeds: fast Redis lock + immediate session revocation + Wallet PIN unlock revocation
    if (isRedisReady()) {
      const redisResults = await Promise.allSettled([
        redisConnection.set(`user:frozen:${cleanEmail}`, "true", "EX", ttlSeconds),
        redisConnection.set(`revoked_before:${cleanEmail}`, String(nowMs), "EX", ttlSeconds),
        redisConnection.set(`wallet_unlock_revoked_before:${cleanEmail}`, String(nowMs), "EX", ttlSeconds),
      ]);
      for (const r of redisResults) {
        if (r.status === "rejected" || r.value !== "OK") {
          console.warn(
            "⚠️ DiscrepancyAuditor: Partial Redis write while freezing account:",
            cleanEmail,
            r.status === "rejected" ? r.reason?.message || r.reason : r.value
          );
        }
      }
    }

    // Best-effort close active user_sessions rows so devices immediately reflect revocation
    try {
      const upd = supabaseAdmin
        .from("user_sessions")
        .update({ revoked_at: new Date(nowMs).toISOString(), end_reason: "revoked" })
        .eq("user_email", cleanEmail);
      const sessRes = await (typeof (upd as any)?.is === "function" ? (upd as any).is("revoked_at", null) : upd);
      if (sessRes?.error) {
        console.warn(
          "⚠️ DiscrepancyAuditor: Failed to close active user_sessions during freeze:",
          cleanEmail,
          sessRes.error.message || sessRes.error
        );
      }
    } catch {
      // Safe before device-sessions migration deploys
    }

    // 3. Invalidate BOTH profile cache AND auth status L1/L2 cache immediately
    await Promise.allSettled([
      invalidateCachedProfile(cleanEmail),
      invalidateAuthStatusCache(cleanEmail),
    ]);

    // 4. Record audit log with true initiator (durable freeze already applied in public.users)
    try {
      const freezeAuditRes = await supabaseAdmin.from("admin_audit_logs").insert([{
        admin_email: initiatedBy,
        action: initiatedBy === "SYSTEM_SECURITY_MONITOR" ? "auto_freeze_account" : "manual_freeze_account",
        target_id: cleanEmail,
        target_type: "user",
        reason: `Security Hold (${safeHours}h): ${reason}`,
        new_state: {
          suspended_until: suspendedUntil,
          ad_account_status: "temp_blocked",
          _security_context: buildSecurityContext(context),
        },
      }]);
      if (freezeAuditRes?.error) {
        console.error(
          "❌ DiscrepancyAuditor: Failed to persist admin_audit_logs for account freeze:",
          {
            email: cleanEmail,
            initiatedBy,
            message: freezeAuditRes.error.message || freezeAuditRes.error,
          }
        );
      }
    } catch (auditErr: any) {
      console.error(
        "❌ DiscrepancyAuditor: Exception inserting admin_audit_logs for account freeze:",
        { email: cleanEmail, initiatedBy, message: auditErr?.message || auditErr }
      );
    }

    // 5. Notify user (best-effort after durable freeze)
    try {
      const notifRes = await supabaseAdmin.from("notifications").insert([{
        user_email: cleanEmail,
        title: "Security Hold Applied",
        message: `Your account has been temporarily placed on a security hold for ${safeHours} hours. Reason: ${reason}. Contact support if this is unexpected.`,
      }]);
      if (notifRes?.error) {
        console.warn(
          "⚠️ DiscrepancyAuditor: Failed to insert security hold notification:",
          cleanEmail,
          notifRes.error.message || notifRes.error
        );
      }
    } catch (notifErr: any) {
      console.warn(
        "⚠️ DiscrepancyAuditor: Exception inserting security hold notification:",
        cleanEmail,
        notifErr?.message || notifErr
      );
    }

    console.log(`🔒 Targeted Security Freeze applied to: ${cleanEmail} for ${safeHours}h (${reason})`);
    return { success: true, message: `Account ${cleanEmail} placed on ${safeHours}h security hold.` };
  } catch (err: any) {
    console.error(`❌ DiscrepancyAuditor: Failed to freeze account ${cleanEmail}:`, err?.message || err);
    return { success: false, message: err?.message || "Failed to freeze account" };
  }
}

/**
 * Check if a specific user account is on security hold
 */
export async function isUserAccountFrozen(email: string): Promise<{ frozen: boolean; reason?: string }> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { frozen: false };

  // Fast Redis check (<1ms)
  if (isRedisReady()) {
    try {
      const isFrozen = await redisConnection.get(`user:frozen:${cleanEmail}`);
      if (isFrozen === "true" || isFrozen === "1") {
        return { frozen: true, reason: "Account is on security hold." };
      }
    } catch {}
  }

  // Fallback to DB suspended_until
  try {
    const { data: user } = await supabaseAdmin
      .from("users")
      .select("suspended_until")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (user?.suspended_until) {
      const suspendedMs = new Date(user.suspended_until).getTime();
      const nowMs = Date.now();
      if (Number.isFinite(suspendedMs) && suspendedMs > nowMs) {
        const remainingSeconds = Math.max(
          1,
          Math.min(3600, Math.ceil((suspendedMs - nowMs) / 1000))
        );
        if (isRedisReady()) {
          await redisConnection
            .set(`user:frozen:${cleanEmail}`, "true", "EX", remainingSeconds)
            .catch(() => {});
        }
        return {
          frozen: true,
          reason: `Account suspended until ${new Date(suspendedMs).toLocaleTimeString()}`,
        };
      }
    }
  } catch {}

  return { frozen: false };
}
