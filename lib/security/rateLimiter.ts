import redisConnection, { isRedisReady } from "../redis";
import supabaseAdmin from "../utils/dbAdmin";

export interface RateLimitResult {
  allowed: boolean;
  reason?: string;
  statusCode?: number;
}

/**
 * Checks if emergency system pause flag is active in Redis or durable Postgres (`system_controls` / `admin_audit_logs`).
 * Fails closed if BOTH Redis and Postgres checks fail unexpectedly.
 */
export async function checkEmergencyPause(): Promise<RateLimitResult> {
  let isPaused: string | null = null;
  let redisErrored = false;
  const hasRedisGet = typeof (redisConnection as any)?.get === "function";
  if (hasRedisGet) {
    try {
      isPaused = await redisConnection.get("system:transfers_paused");
    } catch (err) {
      redisErrored = true;
      console.warn("⚠️ Emergency pause Redis check error:", err);
    }
  }

  if (isPaused === "true" || isPaused === "1") {
    return {
      allowed: false,
      reason: "Transfers and payouts are temporarily paused for security reconciliation. Please try again shortly.",
      statusCode: 503,
    };
  }

  // Always verify durable Postgres `system_controls` when Redis returned null or errored
  if (isPaused === null || redisErrored) {
    let checkedDurableSource = false;
    try {
      const ctrlChain: any = supabaseAdmin.from("system_controls")?.select("transfers_paused, withdrawals_paused");
      if (ctrlChain && typeof ctrlChain.eq === "function") {
        const eqChain = ctrlChain.eq("id", "primary");
        if (eqChain && typeof eqChain.maybeSingle === "function") {
          const { data: ctrl, error: ctrlErr } = await eqChain.maybeSingle();
          if (!ctrlErr && ctrl) {
            checkedDurableSource = true;
            if (ctrl.transfers_paused === true || ctrl.withdrawals_paused === true) {
              return {
                allowed: false,
                reason: "Transfers and payouts are temporarily paused for security reconciliation. Please try again shortly.",
                statusCode: 503,
              };
            }
          }
        }
      }
    } catch {}

    if (!checkedDurableSource) {
      try {
        const auditSel: any = supabaseAdmin.from("admin_audit_logs")?.select("new_state");
        if (auditSel && typeof auditSel.in === "function") {
          const auditIn = auditSel.in("action", [
            "toggle_emergency_p2p_pause",
            "auto_trip_emergency_circuit_breaker",
          ]);
          const auditOrd =
            auditIn && typeof auditIn.order === "function"
              ? auditIn.order("created_at", { ascending: false })
              : null;
          const auditLim = auditOrd && typeof auditOrd.limit === "function" ? auditOrd.limit(1) : null;
          if (auditLim && typeof auditLim.maybeSingle === "function") {
            const { data: latestAudit, error: auditErr } = await auditLim.maybeSingle();
            if (!auditErr) {
              checkedDurableSource = true;
              if (latestAudit?.new_state?.transfers_paused === true) {
                return {
                  allowed: false,
                  reason: "Transfers and payouts are temporarily paused for security reconciliation. Please try again shortly.",
                  statusCode: 503,
                };
              }
            }
          }
        }
      } catch {}
    }

    if (redisErrored && !checkedDurableSource) {
      return {
        allowed: false,
        reason: "Security circuit breaker status could not be verified. Please try again shortly.",
        statusCode: 503,
      };
    }
  }

  return { allowed: true };
}

/**
 * Enforces Velocity & Daily Rate Limits for Sender
 * - Velocity Limit: Max 10 transfer attempts per minute per user
 * - Daily Limit: Max 6 unique recipients per 24 hours per user
 */
export async function checkSenderRateLimit(senderEmail: string, recipientEmail: string): Promise<RateLimitResult> {
  const cleanSender = senderEmail.toLowerCase().trim();
  const cleanRecipient = recipientEmail.toLowerCase().trim();

  const velocityKey = `ratelimit:transfer_velocity:${cleanSender}`;
  const recipientSetKey = `ratelimit:send_money_recipients:${cleanSender}`;

  try {
    // 1. Velocity check (10 requests / 60 seconds)
    const currentVelocity = await redisConnection.incr(velocityKey);
    if (currentVelocity === 1) {
      await redisConnection.expire(velocityKey, 60);
    }

    if (currentVelocity > 10) {
      import("./securitySignals")
        .then((mod) =>
          mod.recordSecuritySignal("transfer_velocity_abuse", {
            email: cleanSender,
            detail: `transfer velocity ${currentVelocity}/min (>10)`,
          })
        )
        .catch(() => {});
      return {
        allowed: false,
        reason: "Transfer velocity limit exceeded. Please wait a minute before attempting another transfer.",
        statusCode: 429,
      };
    }

    // 2. Unique recipient count check (Max 6 unique recipients per day)
    const [isExistingRecipient, uniqueCount] = await Promise.all([
      redisConnection.sismember(recipientSetKey, cleanRecipient),
      redisConnection.scard(recipientSetKey),
    ]);

    if (!isExistingRecipient && uniqueCount >= 6) {
      import("./securitySignals")
        .then((mod) =>
          mod.recordSecuritySignal("transfer_velocity_abuse", {
            email: cleanSender,
            detail: `daily unique recipient cap hit (${uniqueCount}/6)`,
          })
        )
        .catch(() => {});
      return {
        allowed: false,
        reason: "Daily limit reached. You can only send money to up to 6 unique users per day.",
        statusCode: 429,
      };
    }
  } catch (err) {
    console.warn("⚠️ Sender rate limit Redis check error:", err);
  }

  return { allowed: true };
}

/**
 * Enforces Inbound Velocity Rate Limit for Recipient
 * - Inbound Limit: Max 1,000 incoming transfer operations per minute per recipient
 */
export async function checkRecipientRateLimit(recipientEmail: string): Promise<RateLimitResult> {
  const cleanRecipient = recipientEmail.toLowerCase().trim();
  const inboundKey = `ratelimit:inbound_velocity:${cleanRecipient}`;

  try {
    const inboundCount = await redisConnection.incr(inboundKey);
    if (inboundCount === 1) {
      await redisConnection.expire(inboundKey, 60);
    }

    if (inboundCount > 1000) {
      return {
        allowed: false,
        reason: "Recipient account is currently receiving high volume transactions. Please retry in a few moments.",
        statusCode: 429,
      };
    }
  } catch (err) {
    console.warn("⚠️ Recipient rate limit Redis check error:", err);
  }

  return { allowed: true };
}

/**
 * Distributed Mutex Lock for Wallet Operations.
 * Prevents concurrent double-spending race conditions.
 */
export async function acquireWalletLock(senderEmail: string, ttlSeconds = 15): Promise<boolean> {
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  if (!isRedisReady()) {
    return !isProdRuntime;
  }
  const cleanSender = senderEmail.toLowerCase().trim();
  const lockKey = `lock:wallet:${cleanSender}`;
  try {
    const acquired = await redisConnection.set(lockKey, "LOCKED", "EX", ttlSeconds, "NX");
    return !!acquired;
  } catch (err) {
    console.warn("⚠️ Wallet lock acquisition error:", err);
    return !isProdRuntime; // Fail closed in production; degrade gracefully in local/test
  }
}

export async function releaseWalletLock(senderEmail: string): Promise<void> {
  const cleanSender = senderEmail.toLowerCase().trim();
  const lockKey = `lock:wallet:${cleanSender}`;
  try {
    await redisConnection.del(lockKey);
  } catch (err) {
    console.warn("⚠️ Wallet lock release error:", err);
  }
}

/**
 * Atomic Sender Balance Verification using Supabase verification
 */
export async function reserveSenderBalance(senderEmail: string, amountNaira: number): Promise<{ success: boolean; currentBalance: number; error?: string }> {
  const cleanSender = senderEmail.toLowerCase().trim();

  // Fetch real-time balance from DB
  const { data: user, error: fetchErr } = await supabaseAdmin
    .from("users")
    .select("balance")
    .eq("email", cleanSender)
    .maybeSingle();

  if (fetchErr || !user) {
    return { success: false, currentBalance: 0, error: "Sender profile not found" };
  }

  const currentBal = parseFloat(user.balance || 0);

  if (currentBal < amountNaira) {
    return { success: false, currentBalance: currentBal, error: "Insufficient wallet balance for this transfer" };
  }

  const { isAdminEmail } = await import("../authHelper");
  const isAdmin = isAdminEmail(cleanSender);

  if (!isAdmin) {
    const maxAllowed = currentBal * 0.20;
    if (amountNaira > maxAllowed + 0.01) {
      const formattedMax = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(maxAllowed);
      return {
        success: false,
        currentBalance: currentBal,
        error: `Transfer amount cannot exceed 20% of your total balance at a time. Maximum allowed is ${formattedMax}.`,
      };
    }
  }

  return { success: true, currentBalance: currentBal };
}
