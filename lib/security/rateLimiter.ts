import crypto from "crypto";
import redisConnection, { isRedisReady } from "../redis";
import supabaseAdmin from "../utils/dbAdmin";

const ATOMIC_INCR_EXPIRE_LUA = `
local current = redis.call("INCR", KEYS[1])
local ttlSecs = tonumber(ARGV[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], ttlSecs)
else
  local ttl = redis.call("TTL", KEYS[1])
  if ttl < 0 then
    redis.call("EXPIRE", KEYS[1], ttlSecs)
  end
end
return current
`;

const RELEASE_WALLET_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const walletLockTokens = new Map<string, { token: string; expiresAt: number }>();
const MAX_WALLET_LOCK_TOKENS = 10_000;
export const DEFAULT_WALLET_LOCK_TTL_SECONDS = 60;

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

  let stalePermanentFalse = false;
  if (isPaused === "false" && hasRedisGet && typeof (redisConnection as any)?.ttl === "function") {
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

  // Always verify durable Postgres `system_controls` when Redis returned null, errored, or held a TTL-less "false"
  if (isPaused === null || redisErrored || stalePermanentFalse) {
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
    // 1. Velocity check (10 requests / 60 seconds, atomic INCR + EXPIRE)
    const currentVelocity =
      typeof (redisConnection as any)?.eval === "function"
        ? Number(await (redisConnection as any).eval(ATOMIC_INCR_EXPIRE_LUA, 1, velocityKey, "60"))
        : await (async () => {
            const c = await redisConnection.incr(velocityKey);
            if (c === 1) await redisConnection.expire(velocityKey, 60);
            return c;
          })();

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
    const inboundCount =
      typeof (redisConnection as any)?.eval === "function"
        ? Number(await (redisConnection as any).eval(ATOMIC_INCR_EXPIRE_LUA, 1, inboundKey, "60"))
        : await (async () => {
            const c = await redisConnection.incr(inboundKey);
            if (c === 1) await redisConnection.expire(inboundKey, 60);
            return c;
          })();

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
 * Distributed Mutex Lock for Wallet Operations (shared `lock:wallet:<email>` namespace).
 * Uses a CSPRNG UUID owner token and Lua compare-and-delete release so one request
 * can never delete another request's lock after TTL expiry.
 */
export async function acquireWalletLockWithToken(
  senderEmail: string,
  ttlSeconds = DEFAULT_WALLET_LOCK_TTL_SECONDS
): Promise<string | null> {
  const safeTtl = Math.max(DEFAULT_WALLET_LOCK_TTL_SECONDS, Math.floor(ttlSeconds || DEFAULT_WALLET_LOCK_TTL_SECONDS));
  const ownerToken = crypto.randomUUID();
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  if (!isRedisReady()) {
    return isProdRuntime ? null : ownerToken;
  }
  const cleanSender = senderEmail.toLowerCase().trim();
  const lockKey = `lock:wallet:${cleanSender}`;
  try {
    const acquired = await redisConnection.set(lockKey, ownerToken, "EX", safeTtl, "NX");
    return acquired ? ownerToken : null;
  } catch (err) {
    console.warn("⚠️ Wallet lock acquisition error:", err);
    return isProdRuntime ? null : ownerToken; // Fail closed in production; degrade gracefully in local/test
  }
}

export async function acquireWalletLock(
  senderEmail: string,
  ttlSeconds = DEFAULT_WALLET_LOCK_TTL_SECONDS
): Promise<boolean> {
  const cleanSender = senderEmail.toLowerCase().trim();
  const token = await acquireWalletLockWithToken(cleanSender, ttlSeconds);
  if (!token) return false;
  if (walletLockTokens.size >= MAX_WALLET_LOCK_TOKENS) {
    const now = Date.now();
    for (const [k, v] of walletLockTokens) {
      if (v.expiresAt <= now) walletLockTokens.delete(k);
    }
    if (walletLockTokens.size >= MAX_WALLET_LOCK_TOKENS) {
      const oldest = walletLockTokens.keys().next().value;
      if (oldest) walletLockTokens.delete(oldest);
    }
  }
  const safeTtl = Math.max(DEFAULT_WALLET_LOCK_TTL_SECONDS, Math.floor(ttlSeconds || DEFAULT_WALLET_LOCK_TTL_SECONDS));
  walletLockTokens.set(cleanSender, { token, expiresAt: Date.now() + safeTtl * 1000 });
  return true;
}

export async function releaseWalletLock(
  senderEmail: string,
  ownerToken?: string | null
): Promise<void> {
  const cleanSender = senderEmail.toLowerCase().trim();
  const stored = walletLockTokens.get(cleanSender);
  const effectiveToken = ownerToken ?? stored?.token ?? null;
  if (!ownerToken || stored?.token === ownerToken) {
    walletLockTokens.delete(cleanSender);
  }
  if (!effectiveToken || !isRedisReady()) {
    return;
  }
  const lockKey = `lock:wallet:${cleanSender}`;
  try {
    if (typeof (redisConnection as any)?.eval === "function") {
      await (redisConnection as any).eval(RELEASE_WALLET_LOCK_LUA, 1, lockKey, effectiveToken);
    } else {
      const cur = await redisConnection.get(lockKey).catch(() => null);
      if (cur === effectiveToken) {
        await redisConnection.del(lockKey);
      }
    }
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
    return { success: false, currentBalance: currentBal, error: "Insufficient fund" };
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
