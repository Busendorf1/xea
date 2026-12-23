/**
 * Shared Edge Financial Circuit Breaker & Account Freeze Guards.
 * Checks durable PostgreSQL `system_controls` (plus `admin_audit_logs` fallback)
 * AND Upstash Redis `system:transfers_paused` / `user:frozen:<email>` so mobile Edge
 * Functions never bypass emergency pauses or fraud account freezes.
 */

async function upstashGet(key: string): Promise<string | null> {
  const url = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const token = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  if (!url || !token) return null;
  try {
    const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.result != null ? String(data.result) : null;
  } catch {
    return null;
  }
}

export async function checkEdgeFinancialSecurityGuards(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  operation: "withdrawal" | "transfer" | "wallet_pay",
): Promise<{ allowed: boolean; statusCode: number; error?: string }> {
  const emailLower = String(cleanEmail || "").toLowerCase().trim();

  // 1. Check fast Upstash Redis circuit breaker, global read-only lockdown & per-user fraud freeze
  const [redisPaused, redisLockdown, redisFrozen] = await Promise.all([
    upstashGet("system:transfers_paused"),
    upstashGet("system:readonly_lockdown"),
    emailLower ? upstashGet(`user:frozen:${emailLower}`) : Promise.resolve(null),
  ]);

  if (redisLockdown === "true" || redisLockdown === "1") {
    return {
      allowed: false,
      statusCode: 503,
      error: "Paayh is temporarily in read-only security lockdown. Please try again shortly.",
    };
  }

  if (redisPaused === "true" || redisPaused === "1") {
    return {
      allowed: false,
      statusCode: 503,
      error:
        operation === "withdrawal"
          ? "Withdrawals are temporarily paused for security reconciliation."
          : "Transfers and wallet payments are temporarily paused for security reconciliation.",
    };
  }

  if (redisFrozen) {
    return {
      allowed: false,
      statusCode: 403,
      error:
        "Your account is temporarily restricted from financial transactions pending security review.",
    };
  }

  // 2. Check durable PostgreSQL `system_controls` (source of truth across Web, Cron & Edge)
  try {
    const { data: ctrl, error: ctrlErr } = await supabase
      .from("system_controls")
      .select("transfers_paused, withdrawals_paused")
      .eq("id", "primary")
      .maybeSingle();

    if (!ctrlErr && ctrl) {
      const isPaused =
        Boolean(ctrl.transfers_paused) ||
        (operation === "withdrawal" && Boolean(ctrl.withdrawals_paused));
      if (isPaused) {
        return {
          allowed: false,
          statusCode: 503,
          error:
            operation === "withdrawal"
              ? "Withdrawals are temporarily paused for security reconciliation."
              : "Transfers and wallet payments are temporarily paused for security reconciliation.",
        };
      }
      return { allowed: true, statusCode: 200 };
    }
  } catch {
    // Fall through to admin_audit_logs fallback if system_controls migration is not yet applied
  }

  // 3. Fallback to durable admin_audit_logs if Redis had no key and system_controls is absent
  if (redisPaused === null) {
    try {
      const { data: latestAudit } = await supabase
        .from("admin_audit_logs")
        .select("new_state")
        .in("action", ["toggle_emergency_p2p_pause", "auto_trip_emergency_circuit_breaker"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestAudit?.new_state?.transfers_paused === true) {
        return {
          allowed: false,
          statusCode: 503,
          error:
            operation === "withdrawal"
              ? "Withdrawals are temporarily paused for security reconciliation."
              : "Transfers and wallet payments are temporarily paused for security reconciliation.",
        };
      }
    } catch {
      // Best-effort fallback
    }
  }

  return { allowed: true, statusCode: 200 };
}

export async function checkEdgeTransferVelocityAndRecipients(
  cleanEmail: string,
  recipientEmail: string,
): Promise<{ allowed: boolean; statusCode: number; error?: string }> {
  const url = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const token = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  if (!url || !token) return { allowed: true, statusCode: 200 };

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
    if (!res.ok) return { allowed: true, statusCode: 200 };
    const results = await res.json();
    const hits = Number(results?.[0]?.result ?? 0);
    const isExisting = Number(results?.[2]?.result ?? 0) === 1;
    const uniqueCount = Number(results?.[3]?.result ?? 0);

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
    // SQL RPC execute_p2p_transfer_atomic enforces durable 24h recipient & volume caps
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
