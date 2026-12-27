/**
 * Shared Edge Financial Circuit Breaker & Account Freeze Guards.
 * Checks durable PostgreSQL `system_controls` (plus `admin_audit_logs` fallback)
 * AND Upstash Redis `system:transfers_paused` / `user:frozen:<email>` so mobile Edge
 * Functions never bypass emergency pauses or fraud account freezes.
 */

import { isUpstashQuotaCircuitOpen, upstashPipeline } from "./rateLimit.ts";

export type EdgeSecurityOperationKind = "read" | "mutation" | "earn" | "financial";

export interface EdgeSecurityGuardResult {
  allowed: boolean;
  statusCode: number;
  code?: string;
  error?: string;
}

function isSecurityRedisConfigured(): boolean {
  return Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
}

function isSecurityProdEdge(): boolean {
  const env = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  if (env === "development" || env === "dev" || env === "test" || env === "local") {
    return false;
  }
  if (env === "production" || env === "prod") return true;
  if (Deno.env.get("DENO_DEPLOYMENT_ID")) return true;
  return (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co");
}

function pausedMessageForOperation(
  kind: EdgeSecurityOperationKind,
  operation?: "withdrawal" | "transfer" | "wallet_pay",
): string {
  if (operation === "withdrawal") {
    return "Withdrawals are temporarily paused for security reconciliation.";
  }
  if (kind === "earn") {
    return "Reward payouts are temporarily paused for security reconciliation.";
  }
  return "Transfers and wallet payments are temporarily paused for security reconciliation.";
}

export async function checkEdgeSecurityControls(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  options: {
    kind: EdgeSecurityOperationKind;
    operation?: "withdrawal" | "transfer" | "wallet_pay";
  },
): Promise<EdgeSecurityGuardResult> {
  const { kind, operation } = options;
  if (kind === "read") {
    return { allowed: true, statusCode: 200 };
  }

  const emailLower = String(cleanEmail || "").toLowerCase().trim();
  const checkFinancialPause = kind === "financial" || kind === "earn";
  const hasRedisConfig = isSecurityRedisConfigured();
  const mustEnforceFailClosed = hasRedisConfig || isSecurityProdEdge();

  // 1. Check global read-only lockdown, per-user fraud freeze, and (for financial/earn) transfers pause in 1 RTT
  const cmds: Array<Array<string | number>> = [
    ["GET", "system:readonly_lockdown"],
  ];
  const frozenIdx = emailLower ? cmds.length : -1;
  if (emailLower) {
    cmds.push(["GET", `user:frozen:${emailLower}`]);
  }
  const pausedIdx = checkFinancialPause ? cmds.length : -1;
  if (checkFinancialPause) {
    cmds.push(["GET", "system:transfers_paused"]);
  }

  let redisHealthy = false;
  let redisLockdown: string | null = null;
  let redisFrozen: string | null = null;
  let redisPaused: string | null = null;

  if (hasRedisConfig && !isUpstashQuotaCircuitOpen()) {
    const pipeRes = await upstashPipeline(cmds, 2000).catch(() => null);
    if (
      Array.isArray(pipeRes) &&
      pipeRes.length === cmds.length &&
      pipeRes.every((entry) => entry && !entry.error)
    ) {
      redisHealthy = true;
      redisLockdown = pipeRes[0]?.result != null ? String(pipeRes[0].result) : null;
      redisFrozen =
        frozenIdx >= 0 && pipeRes[frozenIdx]?.result != null
          ? String(pipeRes[frozenIdx].result)
          : null;
      redisPaused =
        pausedIdx >= 0 && pipeRes[pausedIdx]?.result != null
          ? String(pipeRes[pausedIdx].result)
          : null;
    }
  }

  if (redisLockdown === "true" || redisLockdown === "1") {
    return {
      allowed: false,
      statusCode: 503,
      code: "READONLY_LOCKDOWN",
      error: "Paayh is temporarily in read-only security lockdown. Please try again shortly.",
    };
  }

  if (redisFrozen) {
    return {
      allowed: false,
      statusCode: 403,
      code: "USER_FROZEN",
      error:
        kind === "financial" || kind === "earn"
          ? "Your account is temporarily restricted from financial transactions pending security review."
          : "Your account is temporarily frozen pending security review.",
    };
  }

  if (checkFinancialPause && (redisPaused === "true" || redisPaused === "1")) {
    return {
      allowed: false,
      statusCode: 503,
      code: "TRANSFERS_PAUSED",
      error: pausedMessageForOperation(kind, operation),
    };
  }

  // For non-financial mutations, fail closed if Redis is unavailable/errored so lockdown & freezes cannot be bypassed
  if (!checkFinancialPause) {
    if (!redisHealthy && mustEnforceFailClosed) {
      return {
        allowed: false,
        statusCode: 503,
        code: "SECURITY_GUARD_UNAVAILABLE",
        error: "Security verification is temporarily unavailable. Please try again shortly.",
      };
    }
    return { allowed: true, statusCode: 200 };
  }

  // 2. When Redis is unavailable, also verify durable user freeze state in Postgres `users`
  //    so `user:frozen:<email>` holds cannot be bypassed during Upstash outages.
  if (!redisHealthy && emailLower) {
    try {
      const { data: userRow, error: userErr } = await supabase
        .from("users")
        .select("ad_account_status, suspended_until")
        .eq("email", emailLower)
        .maybeSingle();

      if (userErr) {
        if (mustEnforceFailClosed) {
          return {
            allowed: false,
            statusCode: 503,
            code: "SECURITY_GUARD_UNAVAILABLE",
            error: "Security verification is temporarily unavailable. Please try again shortly.",
          };
        }
      } else if (userRow) {
        const acctStatus = String(userRow.ad_account_status || "").toLowerCase().trim();
        const suspendedUntilMs = userRow.suspended_until
          ? new Date(String(userRow.suspended_until)).getTime()
          : NaN;
        const isFrozenInDb =
          ["banned", "perm_banned", "temp_blocked", "temp_banned", "suspended", "deactivated"].includes(
            acctStatus,
          ) ||
          (Number.isFinite(suspendedUntilMs) && suspendedUntilMs > Date.now());
        if (isFrozenInDb) {
          return {
            allowed: false,
            statusCode: 403,
            code: "USER_FROZEN",
            error:
              kind === "financial" || kind === "earn"
                ? "Your account is temporarily restricted from financial transactions pending security review."
                : "Your account is temporarily frozen pending security review.",
          };
        }
      }
    } catch {
      if (mustEnforceFailClosed) {
        return {
          allowed: false,
          statusCode: 503,
          code: "SECURITY_GUARD_UNAVAILABLE",
          error: "Security verification is temporarily unavailable. Please try again shortly.",
        };
      }
    }
  }

  // 3. Check durable PostgreSQL `system_controls` (source of truth across Web, Cron & Edge)
  let checkedDurableSource = false;
  try {
    let ctrlRes = await supabase
      .from("system_controls")
      .select("transfers_paused, withdrawals_paused, readonly_lockdown")
      .eq("id", "primary")
      .maybeSingle();

    if (
      ctrlRes?.error &&
      (ctrlRes.error.code === "42703" ||
        String(ctrlRes.error.message || "").toLowerCase().includes("readonly_lockdown"))
    ) {
      ctrlRes = await supabase
        .from("system_controls")
        .select("transfers_paused, withdrawals_paused")
        .eq("id", "primary")
        .maybeSingle();
    }

    const ctrl = ctrlRes?.data;
    const ctrlErr = ctrlRes?.error;

    if (!ctrlErr && ctrl) {
      checkedDurableSource = true;
      if (ctrl.readonly_lockdown === true) {
        return {
          allowed: false,
          statusCode: 503,
          code: "READONLY_LOCKDOWN",
          error: "Paayh is temporarily in read-only security lockdown. Please try again shortly.",
        };
      }
      const isPaused =
        Boolean(ctrl.transfers_paused) ||
        (operation === "withdrawal" && Boolean(ctrl.withdrawals_paused));
      if (isPaused) {
        return {
          allowed: false,
          statusCode: 503,
          code: "TRANSFERS_PAUSED",
          error: pausedMessageForOperation(kind, operation),
        };
      }
      return { allowed: true, statusCode: 200 };
    }
  } catch {
    // Fall through to admin_audit_logs fallback if system_controls migration is not yet applied
  }

  // 3. Fallback to durable admin_audit_logs if system_controls is absent
  if (!checkedDurableSource) {
    try {
      const { data: latestAudit, error: auditErr } = await supabase
        .from("admin_audit_logs")
        .select("new_state")
        .in("action", ["toggle_emergency_p2p_pause", "auto_trip_emergency_circuit_breaker"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!auditErr) {
        checkedDurableSource = true;
        if (latestAudit?.new_state?.transfers_paused === true) {
          return {
            allowed: false,
            statusCode: 503,
            code: "TRANSFERS_PAUSED",
            error: pausedMessageForOperation(kind, operation),
          };
        }
      }
    } catch {
      // Handled by fail-closed guard below
    }
  }

  if (!redisHealthy && !checkedDurableSource && mustEnforceFailClosed) {
    return {
      allowed: false,
      statusCode: 503,
      code: "SECURITY_GUARD_UNAVAILABLE",
      error: "Security circuit breaker status could not be verified. Please try again shortly.",
    };
  }

  return { allowed: true, statusCode: 200 };
}

export async function checkEdgeFinancialSecurityGuards(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  operation: "withdrawal" | "transfer" | "wallet_pay",
): Promise<EdgeSecurityGuardResult> {
  return checkEdgeSecurityControls(supabase, cleanEmail, {
    kind: "financial",
    operation,
  });
}

/**
 * Checks 24-hour account security hold across Postgres `users.security_hold_until`
 * and Upstash Redis `security:hold:<email>`. When Postgres explicitly confirms the
 * hold is cleared or expired, sync-deletes the stale Redis hold key (parity with Web
 * `resolveActiveSecurityHold`).
 */
export async function checkEdgeRedisSecurityHold(
  cleanEmail: string,
  dbSecurityHoldUntil: unknown,
  dbHasHoldColumn: boolean,
): Promise<{ active: boolean; holdUntilIso?: string }> {
  const emailLower = String(cleanEmail || "").toLowerCase().trim();
  const now = Date.now();
  const dbHoldRaw = dbHasHoldColumn ? dbSecurityHoldUntil : undefined;
  const dbHoldMs =
    typeof dbHoldRaw === "string" || typeof dbHoldRaw === "number"
      ? Date.parse(String(dbHoldRaw))
      : NaN;
  if (Number.isFinite(dbHoldMs) && dbHoldMs > now) {
    return { active: true, holdUntilIso: new Date(dbHoldMs).toISOString() };
  }

  if (!emailLower || !isSecurityRedisConfigured() || isUpstashQuotaCircuitOpen()) {
    return { active: false };
  }

  try {
    const res = await upstashPipeline([["GET", `security:hold:${emailLower}`]], 1500).catch(
      () => null,
    );
    const rawHold =
      Array.isArray(res) && res[0] && !res[0].error && res[0].result != null
        ? String(res[0].result).trim()
        : "";
    if (!rawHold) {
      return { active: false };
    }
    if (dbHasHoldColumn) {
      await upstashPipeline([["DEL", `security:hold:${emailLower}`]], 1500).catch(() => null);
      return { active: false };
    }
    const redisHoldMs = Date.parse(rawHold);
    if (Number.isFinite(redisHoldMs) && redisHoldMs <= now) {
      await upstashPipeline([["DEL", `security:hold:${emailLower}`]], 1500).catch(() => null);
      return { active: false };
    }
    return {
      active: true,
      holdUntilIso: Number.isFinite(redisHoldMs)
        ? new Date(redisHoldMs).toISOString()
        : rawHold,
    };
  } catch {
    return { active: false };
  }
}

export async function checkEdgeTransferVelocityAndRecipients(
  cleanEmail: string,
  recipientEmail: string,
): Promise<{ allowed: boolean; statusCode: number; error?: string }> {
  const url = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const token = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  const strictProd = isSecurityProdEdge();
  if (!url || !token) {
    if (strictProd) {
      return {
        allowed: false,
        statusCode: 503,
        error: "Transfer security checks are temporarily unavailable. Please try again shortly.",
      };
    }
    return { allowed: true, statusCode: 200 };
  }

  const sender = cleanEmail.toLowerCase().trim();
  const recipient = recipientEmail.toLowerCase().trim();
  const velocityKey = `ratelimit:transfer_velocity:${sender}`;
  const recipientSetKey = `ratelimit:send_money_recipients:${sender}`;

  try {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["INCR", velocityKey],
        ["EXPIRE", velocityKey, 60, "NX"],
        ["SISMEMBER", recipientSetKey, recipient],
        ["SCARD", recipientSetKey],
      ]),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) {
      return {
        allowed: false,
        statusCode: 503,
        error: "Transfer security checks are temporarily unavailable. Please try again shortly.",
      };
    }
    const results = await res.json();
    if (
      !Array.isArray(results) ||
      results.length < 4 ||
      results.slice(0, 4).some((entry) => !entry || Boolean(entry.error))
    ) {
      return {
        allowed: false,
        statusCode: 503,
        error: "Transfer security checks are temporarily unavailable. Please try again shortly.",
      };
    }
    const hits = Number(results[0]?.result);
    const isExisting = Number(results[2]?.result) === 1;
    const uniqueCount = Number(results[3]?.result);
    if (!Number.isFinite(hits) || !Number.isFinite(uniqueCount)) {
      return {
        allowed: false,
        statusCode: 503,
        error: "Transfer security checks are temporarily unavailable. Please try again shortly.",
      };
    }

    if (hits > 10) {
      return {
        allowed: false,
        statusCode: 429,
        error: "Transfer velocity limit exceeded. Please wait a minute before attempting another transfer.",
      };
    }
    if (!isExisting && uniqueCount >= 6) {
      return {
        allowed: false,
        statusCode: 429,
        error: "Daily limit reached. You can only send money to up to 6 unique users per day.",
      };
    }
  } catch {
    return {
      allowed: false,
      statusCode: 503,
      error: "Transfer security checks are temporarily unavailable. Please try again shortly.",
    };
  }
  return { allowed: true, statusCode: 200 };
}

export async function recordEdgeTransferRecipient(
  cleanEmail: string,
  recipientEmail: string,
): Promise<void> {
  const url = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const token = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  if (!url || !token) return;
  const recipientSetKey = `ratelimit:send_money_recipients:${cleanEmail.toLowerCase().trim()}`;
  try {
    await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["SADD", recipientSetKey, recipientEmail.toLowerCase().trim()],
        ["EXPIRE", recipientSetKey, 86400, "NX"],
      ]),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Best-effort
  }
}
