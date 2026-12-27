import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, * as redisMod from "@/lib/redis";

function safeIsRedisReady(): boolean {
  try {
    return typeof redisMod.isRedisReady === "function" ? Boolean(redisMod.isRedisReady()) : false;
  } catch {
    return false;
  }
}

function safeIsRedisQuotaExceeded(): boolean {
  try {
    return typeof (redisMod as any).isRedisQuotaExceeded === "function"
      ? Boolean((redisMod as any).isRedisQuotaExceeded())
      : false;
  } catch {
    return false;
  }
}
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { resolveTransferRecipientAccount } from "@/lib/payments/recipientResolver";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { paymentQueue } from "@/lib/queue";
import {
  checkEmergencyPause,
  checkSenderRateLimit,
  checkRecipientRateLimit,
  reserveSenderBalance,
  acquireWalletLock,
  acquireWalletLockWithToken,
  releaseWalletLock,
} from "@/lib/security/rateLimiter";
import { getTrustedClientIpFromHeaders } from "@/lib/security/clientIp";
import {
  recordLiveTransferDelta,
  runAutomatedDiscrepancyCheck,
  freezeUserAccount,
  isUserAccountFrozen,
} from "@/lib/security/discrepancyAuditor";
import { captureApiException } from "@/lib/logger";
import { transferApiSchema } from "@/lib/validationSchemas";
import {
  verifyTransactionPin,
  resolveStoredWalletPinHash,
} from "@/lib/security/walletPinHelper";

const RELEASE_OWNED_KEY_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const ATOMIC_INCR_EXPIRE_LUA = `
local c = redis.call("INCR", KEYS[1])
if c == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
return c
`;

export async function POST(req: NextRequest) {
  let senderEmail = "";
  let walletLockAcquired = false;
  let walletLockToken: string | null = null;
  let clientKey = "";
  let idempotencyRedisKey = "";
  let idempotencyPayloadHash = "";
  let idempotencyAcquiredInRedis = false;

  const releaseIdempotencyIfOwned = async () => {
    if (!idempotencyAcquiredInRedis || !idempotencyRedisKey) return;
    idempotencyAcquiredInRedis = false;
    if (!safeIsRedisReady()) return;
    try {
      if (typeof (redisConnection as any).eval === "function" && idempotencyPayloadHash) {
        await (redisConnection as any).eval(RELEASE_OWNED_KEY_LUA, 1, idempotencyRedisKey, idempotencyPayloadHash);
      } else if (typeof (redisConnection as any).del === "function") {
        await redisConnection.del(idempotencyRedisKey);
      }
    } catch {}
  };
  try {
    senderEmail = (await getAuthenticatedEmail(req)) || "";
    if (!senderEmail) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // 1. Check System Emergency Circuit Breaker Flag
    const pauseCheck = await checkEmergencyPause();
    if (!pauseCheck.allowed) {
      return NextResponse.json({ error: pauseCheck.reason }, { status: pauseCheck.statusCode || 503 });
    }

    const body = await req.json();
    const parsed = transferApiSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid transfer details" },
        { status: 400 }
      );
    }
    const { recipientEmail, beneficiaryReference, amount: amountNum, idempotencyKey, pin, walletUnlockToken } = parsed.data;

    const cleanSender = senderEmail.toLowerCase().trim();

    // Verify Sender 4-Digit Wallet PIN (fail closed when unset) & 24h PIN-reset security hold
    const senderPinRes = await supabaseAdmin
      .from("users")
      .select("id, username, wallet_pin_hash, passphrase, security_hold_until, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanSender)
      .maybeSingle();
    let senderPinData = senderPinRes.data;
    let senderPinErr = senderPinRes.error;
    let senderHasLockCols = !senderPinErr;

    if (
      senderPinErr &&
      (senderPinErr.code === "42703" ||
        String(senderPinErr.message || "").includes("wallet_pin_") ||
        String(senderPinErr.message || "").includes("security_hold_until"))
    ) {
      senderHasLockCols = false;
      const errMsg = String(senderPinErr.message || "").toLowerCase();
      const missingPinHash = errMsg.includes("wallet_pin_hash");
      const missingHold = errMsg.includes("security_hold_until");
      const fbCols = [
        "id",
        "username",
        ...(missingPinHash ? [] : ["wallet_pin_hash"]),
        "passphrase",
        ...(missingHold ? [] : ["security_hold_until"]),
      ].join(", ");
      const fb = await supabaseAdmin
        .from("users")
        .select(fbCols)
        .eq("email", cleanSender)
        .maybeSingle();
      senderPinData = fb.data as any;
      senderPinErr = fb.error;
      if (senderPinErr && senderPinErr.code === "42703") {
        const fbMin = await supabaseAdmin
          .from("users")
          .select("id, username, passphrase")
          .eq("email", cleanSender)
          .maybeSingle();
        senderPinData = fbMin.data as any;
        senderPinErr = fbMin.error;
      }
    }

    const dbHasHoldColumn = Boolean(
      !senderPinErr && senderPinData && "security_hold_until" in senderPinData
    );
    const { resolveActiveSecurityHold } = await import("@/lib/security/securityHoldHelper");
    const holdStatus = await resolveActiveSecurityHold({
      emailLower: cleanSender,
      dbUser: senderPinData as any,
      dbHasHoldColumn,
      redisConnection,
      actionLabel: "Transfers",
    });
    if (holdStatus.active) {
      return NextResponse.json(
        {
          error: holdStatus.errorMessage,
          ...(holdStatus.holdUntilIso ? { securityHoldUntil: holdStatus.holdUntilIso } : {}),
        },
        { status: 403 }
      );
    }

    const storedPinHash = resolveStoredWalletPinHash(senderPinData);
    const directPinHash =
      typeof senderPinData?.wallet_pin_hash === "string"
        ? senderPinData.wallet_pin_hash.trim()
        : "";
    const pinCheck = await verifyTransactionPin({
      email: cleanSender,
      pin,
      walletUnlockToken,
      storedPinHash,
      usePassphraseFallback: Boolean(storedPinHash && !directPinHash),
      userId: (senderPinData as any)?.id ? String((senderPinData as any).id) : null,
      dbLockState:
        senderHasLockCols &&
        senderPinData &&
        ("wallet_pin_failed_attempts" in senderPinData || "wallet_pin_locked_until" in senderPinData)
          ? {
              wallet_pin_failed_attempts: (senderPinData as any).wallet_pin_failed_attempts,
              wallet_pin_locked_until: (senderPinData as any).wallet_pin_locked_until,
            }
          : undefined,
    });

    if (!pinCheck.valid) {
      return NextResponse.json(
        {
          error: pinCheck.error,
          code: pinCheck.code,
          attemptsRemaining: pinCheck.attemptsRemaining,
          retryAfter: pinCheck.retryAfter,
        },
        { status: pinCheck.statusCode || 401 }
      );
    }

    // 1. Verify Recipient Account Existence (Sub-millisecond Read-Through Cache + O(log N) B-Tree/RPC)
    let effectiveRecipientInput = (recipientEmail || "").trim();
    if (beneficiaryReference) {
      const { data: priorTransferRow } = await supabaseAdmin
        .from("payments")
        .select("metadata, user_email, type, status")
        .eq("reference", beneficiaryReference)
        .eq("user_email", cleanSender)
        .eq("type", "transfer_sent")
        .eq("status", "success")
        .maybeSingle();
      const meta = (priorTransferRow?.metadata || {}) as Record<string, any>;
      const resolvedPriorEmail = String(
        meta.recipient_email || meta.recipientEmail || meta.counterparty_email || ""
      )
        .trim()
        .toLowerCase();
      if (!resolvedPriorEmail || !resolvedPriorEmail.includes("@")) {
        return NextResponse.json(
          {
            error: "Saved beneficiary reference could not be verified. Please enter the recipient's username or email.",
            code: "RECIPIENT_NOT_FOUND",
          },
          { status: 404 }
        );
      }
      effectiveRecipientInput = resolvedPriorEmail;
    }

    const recipientRes = await resolveTransferRecipientAccount({
      dbClient: supabaseAdmin,
      rawInput: effectiveRecipientInput,
    });
    if (!recipientRes.ok) {
      return NextResponse.json(
        {
          error: recipientRes.error,
          code: recipientRes.code,
          suggestEmail: recipientRes.suggestEmail,
        },
        { status: recipientRes.status }
      );
    }
    const recipientUser = recipientRes.user;

    const cleanRecipient = recipientUser.email.toLowerCase().trim();

    if (cleanSender === cleanRecipient) {
      return NextResponse.json({ error: "You cannot send money to your own account." }, { status: 400 });
    }

    // 2. Targeted Security Freeze & Recipient 24h Security Hold Check (Redis + Postgres)
    const [senderFrozen, recipientFrozen, recipientRedisHold, recipientDbHoldRes] = await Promise.all([
      isUserAccountFrozen(cleanSender),
      isUserAccountFrozen(cleanRecipient),
      typeof (redisConnection as any).get === "function"
        ? redisConnection.get(`security:hold:${cleanRecipient}`).catch(() => null)
        : Promise.resolve(null),
      supabaseAdmin
        .from("users")
        .select("security_hold_until, ad_account_status, suspended_until")
        .eq("email", cleanRecipient)
        .maybeSingle(),
    ]);

    if (senderFrozen.frozen) {
      return NextResponse.json(
        { error: senderFrozen.reason || "Your account has been placed on a temporary security hold. Transfers are restricted." },
        { status: 403 }
      );
    }

    const recRow = (recipientDbHoldRes as any)?.data;
    const recDbErr = (recipientDbHoldRes as any)?.error;
    const recDbHoldMs = recRow?.security_hold_until ? Date.parse(String(recRow.security_hold_until)) : NaN;
    const recSuspendedMs = recRow?.suspended_until ? Date.parse(String(recRow.suspended_until)) : NaN;
    const recAcctStatus = String(recRow?.ad_account_status || "").toLowerCase().trim();
    const recDbHasActiveHold = Number.isFinite(recDbHoldMs) && recDbHoldMs > Date.now();
    const recDbExplicitlyCleared =
      !recDbErr && recRow && "security_hold_until" in recRow && !recDbHasActiveHold;
    if (recipientRedisHold && recDbExplicitlyCleared && typeof (redisConnection as any).del === "function") {
      await redisConnection.del(`security:hold:${cleanRecipient}`).catch(() => {});
    }
    const effectiveRecipientRedisHold = Boolean(recipientRedisHold && !recDbExplicitlyCleared);
    const recipientDbRestricted =
      recDbHasActiveHold ||
      (Number.isFinite(recSuspendedMs) && recSuspendedMs > Date.now()) ||
      recAcctStatus === "banned" ||
      recAcctStatus === "perm_banned" ||
      recAcctStatus === "temp_blocked" ||
      recAcctStatus === "deactivated";

    if (recipientFrozen.frozen || effectiveRecipientRedisHold || recipientDbRestricted) {
      return NextResponse.json(
        { error: "This account is temporarily unavailable. Please try again later." },
        { status: 403 }
      );
    }

    // Convert to Fixed-Point Integer Kobo (Prevents IEEE 754 precision rounding bugs)
    const amountKobo = Math.round(amountNum * 100);

    // 3. Strict Mandatory Client Idempotency Lock Check (Replay Protection + Payload Hash Binding)
    const reqHeaderKey = (req.headers.get("x-idempotency-key") || "").trim();
    const bodyIdemKey = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    clientKey = bodyIdemKey || reqHeaderKey;
    if (!clientKey || clientKey.length < 8 || clientKey.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(clientKey)) {
      return NextResponse.json(
        { error: "Missing or invalid 'x-idempotency-key' header. Financial transactions require a unique client idempotency key." },
        { status: 400 }
      );
    }

    const cryptoMod = await import("crypto");
    const rawIdempotency = clientKey.trim();
    idempotencyRedisKey = `idempotency:transfer:${cleanSender}:${rawIdempotency}`;
    idempotencyPayloadHash = cryptoMod
      .createHash("sha256")
      .update(`${cleanSender}|${cleanRecipient}|${amountKobo}`)
      .digest("hex");

    // Gate on isRedisReady() so Redis outage/quota-cooldown NEVER triggers false 409;
    // Postgres wallet_atomic_ops provides authoritative durable idempotency in all modes.
    if (safeIsRedisReady() && !safeIsRedisQuotaExceeded()) {
      try {
        const isNew = await redisConnection.set(
          idempotencyRedisKey,
          idempotencyPayloadHash,
          "EX",
          86400,
          "NX"
        );
        if (isNew) {
          idempotencyAcquiredInRedis = true;
          if (typeof (redisConnection as any).zadd === "function") {
            await redisConnection.zadd("idempotency:transfer:zset", Date.now(), rawIdempotency).catch(() => {});
          }
        } else if (safeIsRedisReady() && !safeIsRedisQuotaExceeded()) {
          const existingVal =
            typeof (redisConnection as any).get === "function"
              ? await redisConnection.get(idempotencyRedisKey).catch(() => null)
              : null;
          if (existingVal && existingVal !== "LOCKED" && existingVal !== idempotencyPayloadHash) {
            return NextResponse.json(
              { error: "Idempotency key reuse detected with different transfer parameters." },
              { status: 409 }
            );
          }
          return NextResponse.json(
            { error: "Duplicate transfer request detected. This operation has already been submitted." },
            { status: 409 }
          );
        } else {
          console.warn("⚠️ Redis dropped/quota-hit during transfer idempotency check; falling back to Postgres wallet_atomic_ops.");
        }
      } catch (redisErr) {
        console.warn("⚠️ Idempotency key Redis check warning (DB wallet_atomic_ops enforces idempotency):", redisErr);
      }
    }

    // 4. Acquire Distributed Wallet Mutex Lock (60s TTL >= DB timeout; UUID owner token; prevents double-spending)
    if (typeof acquireWalletLockWithToken === "function") {
      walletLockToken = await acquireWalletLockWithToken(cleanSender, 60);
      walletLockAcquired = Boolean(walletLockToken);
    } else {
      walletLockAcquired = await acquireWalletLock(cleanSender, 60);
    }
    if (!walletLockAcquired) {
      await releaseIdempotencyIfOwned();
      const collisionKey = `ratelimit:collisions:${cleanSender}`;
      let collisions = 1;
      if (safeIsRedisReady()) {
        if (typeof (redisConnection as any).eval === "function") {
          collisions = Number(
            await (redisConnection as any).eval(ATOMIC_INCR_EXPIRE_LUA, 1, collisionKey, 10).catch(() => 1)
          );
        } else if (typeof (redisConnection as any).incr === "function") {
          collisions = Number(await redisConnection.incr(collisionKey).catch(() => 1));
          if (collisions === 1 && typeof (redisConnection as any).expire === "function") {
            await redisConnection.expire(collisionKey, 10).catch(() => {});
          }
        }
      }
      if (collisions >= 5) {
        await freezeUserAccount(
          cleanSender,
          "Automated Security Hold: Repeated concurrent wallet mutex collision attack detected",
          24,
          "SYSTEM_SECURITY_MONITOR",
          {
            ip: getTrustedClientIpFromHeaders(req.headers) || "unknown",
            userAgent: req.headers.get("user-agent") || null,
          }
        );
        return NextResponse.json(
          { error: "Suspicious concurrent transaction volume detected. Account placed on temporary security hold." },
          { status: 423 }
        );
      }

      return NextResponse.json(
        { error: "Another transaction on your wallet is currently processing. Please wait a moment." },
        { status: 429 }
      );
    }

    // 5. Rate Limits (Sender Velocity, Recipient Velocity, Daily Recipient Limit)
    const senderLimit = await checkSenderRateLimit(cleanSender, cleanRecipient);
    if (!senderLimit.allowed) {
      await releaseIdempotencyIfOwned();
      return NextResponse.json({ error: senderLimit.reason }, { status: senderLimit.statusCode || 429 });
    }

    const recipientLimit = await checkRecipientRateLimit(cleanRecipient);
    if (!recipientLimit.allowed) {
      await releaseIdempotencyIfOwned();
      return NextResponse.json({ error: recipientLimit.reason }, { status: recipientLimit.statusCode || 429 });
    }

    // 6. Pre-check Sender Balance (Enforces 20% Limit & Sufficient Balance before RPC)
    const balanceRes = await reserveSenderBalance(cleanSender, amountNum);
    if (!balanceRes.success) {
      await releaseIdempotencyIfOwned();
      return NextResponse.json({ error: balanceRes.error || "Balance check failed" }, { status: 400 });
    }

    // Resolve clean usernames for privacy policy (never leak raw email on receipts or notifications)
    const senderUsernameClean = String((senderPinData as any)?.username || cleanSender.split("@")[0] || "user")
      .trim()
      .replace(/^@+/, "");
    const recipientUsernameClean = String(recipientUser?.username || cleanRecipient.split("@")[0] || "user")
      .trim()
      .replace(/^@+/, "");

    // 7. Execute Single-Transaction ACID P2P Transfer RPC
    // Locks both user rows in deterministic ORDER BY id ASC FOR UPDATE, verifies wallet_atomic_ops idempotency,
    // enforces negative-balance/20%-cap/security-hold guards, and commits debit/credit + both payments rows +
    // ledger_entries + both notifications atomically.
    const reference = `trf_${cryptoMod
      .createHash("sha256")
      .update(`${cleanSender}:${rawIdempotency}`)
      .digest("hex")
      .slice(0, 24)}`;

    const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc("execute_p2p_transfer_atomic", {
      p_sender_email: cleanSender,
      p_recipient_email: cleanRecipient,
      p_amount_kobo: amountKobo,
      p_idempotency_key: reference,
      p_sender_username: senderUsernameClean,
      p_recipient_username: recipientUsernameClean,
    });

    if (rpcError) {
      console.error("❌ RPC execute_p2p_transfer_atomic error:", rpcError);
      captureApiException(rpcError, {
        route: "/api/payments/transfer",
        email: cleanSender,
        reference,
        extra: {
          recipient: cleanRecipient,
          amount: amountNum,
        },
      });
      return NextResponse.json(
        { error: "Transfer execution failed. Please verify your balance and try again." },
        { status: 500 }
      );
    }

    if (!rpcResult || rpcResult.success === false) {
      const code = String(rpcResult?.code || "");
      const status =
        code === "ALREADY_PROCESSED" || code === "DUPLICATE_TRANSFER" || code === "IDEMPOTENCY_CONFLICT"
          ? 409
          : code === "LOCK_TIMEOUT"
          ? 503
          : code === "SECURITY_HOLD" || code === "ACCOUNT_RESTRICTED" || code === "ACCOUNT_FROZEN"
          ? 403
          : 400;
      if (status !== 409 && status !== 503) {
        await releaseIdempotencyIfOwned();
      }
      const rawRpcErr = String(rpcResult?.error || "Transfer execution failed. Operation rejected.");
      const safeErrMsg =
        status === 403 || /security\s*hold|frozen|suspended|deactivated|banned/i.test(rawRpcErr)
          ? "This account is temporarily unavailable. Please try again later."
          : rawRpcErr;
      return NextResponse.json(
        {
          error: safeErrMsg,
          ...(code ? { code } : {}),
        },
        { status }
      );
    }

    if (rpcResult.already_processed === true) {
      return NextResponse.json(
        {
          error: "Duplicate transfer request detected. This operation has already been submitted.",
          reference: rpcResult.reference || reference,
          already_processed: true,
        },
        { status: 409 }
      );
    }

    const finalReference = String(rpcResult.reference || reference);
    const newBalance =
      typeof rpcResult.new_sender_balance === "number"
        ? rpcResult.new_sender_balance
        : Math.max(0, Number((balanceRes.currentBalance - amountNum).toFixed(2)));
    const recipientHandle =
      typeof rpcResult.recipient_handle === "string" && rpcResult.recipient_handle.trim()
        ? rpcResult.recipient_handle.startsWith("@")
          ? rpcResult.recipient_handle
          : `@${rpcResult.recipient_handle}`
        : `@${recipientUsernameClean}`;

    // 8. Update Redis Unique Recipients Rate Limit Set
    try {
      const recipientSetKey = `ratelimit:send_money_recipients:${cleanSender}`;
      if (typeof (redisConnection as any).sadd === "function") {
        await redisConnection.sadd(recipientSetKey, cleanRecipient);
      }
      if (typeof (redisConnection as any).expire === "function") {
        await redisConnection.expire(recipientSetKey, 86400);
      }
    } catch (redisErr) {
      console.warn("⚠️ Redis recipient set update warning:", redisErr);
    }

    // 9. Enqueue Audit Settlement Job to BullMQ paymentQueue
    try {
      await paymentQueue.add("transfer-settlement", {
        type: "p2p_transfer",
        senderEmail: cleanSender,
        recipientEmail: cleanRecipient,
        amount: amountNum,
        amountKobo,
        reference: finalReference,
        timestamp: new Date().toISOString(),
        settledImmediately: true,
      });
    } catch (queueErr) {
      console.warn("⚠️ BullMQ paymentQueue enqueue warning:", queueErr);
    }

    // 10. Record In-Flight Live Delta & Throttled Real-Time Discrepancy Check (at most once per 60s fleet-wide)
    await recordLiveTransferDelta(amountKobo);
    if (safeIsRedisReady() && typeof (redisConnection as any).set === "function") {
      const reqIp = getTrustedClientIpFromHeaders(req.headers) || "unknown";
      const reqUserAgent = req.headers.get("user-agent") || null;
      void (async () => {
        try {
          const acquired = await redisConnection.set(
            "lock:discrepancy_check:throttle",
            "1",
            "EX",
            60,
            "NX"
          );
          if (acquired === "OK" || acquired === 1) {
            await runAutomatedDiscrepancyCheck({
              ip: reqIp,
              userAgent: reqUserAgent,
            });
          }
        } catch {}
      })();
    }

    // Record Paayh platform fee (₦10 NGN / $0.01 USD) for Admin Overview revenue tracking
    void import("@/lib/payment/platformFeeService")
      .then((m) =>
        m.recordPaayhPlatformFee({
          reference: finalReference,
          feeType: "p2p_transfer",
          userEmail: cleanSender,
          grossAmountNgn: amountNum,
          metadata: { recipient: recipientHandle },
        })
      )
      .catch(() => {});

    // 11. Immediately Invalidate Profile, Notification & Statement Caches for BOTH Sender and Recipient
    const canIncr = typeof (redisConnection as any).incr === "function";
    await Promise.all([
      invalidateCachedProfile(cleanSender),
      invalidateCachedProfile(cleanRecipient),
      invalidateUserNotificationCaches(cleanSender).catch(() => {}),
      invalidateUserNotificationCaches(cleanRecipient).catch(() => {}),
      canIncr ? redisConnection.incr(`statement:ver:${cleanSender}`).catch(() => {}) : Promise.resolve(),
      canIncr ? redisConnection.incr(`statement:ver:${cleanRecipient}`).catch(() => {}) : Promise.resolve(),
    ]);

    const formattedAmount = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(amountNum);

    return NextResponse.json({
      success: true,
      message: `Successfully sent ${formattedAmount} to ${recipientHandle}`,
      reference: finalReference,
      recipient: recipientHandle,
      recipient_username: recipientHandle,
      recipientUsername: recipientHandle,
      new_balance: newBalance,
    });
  } catch (err: unknown) {
    console.error("❌ Network error in POST /api/payments/transfer:", err);
    captureApiException(err, {
      route: "POST /api/payments/transfer",
      email: senderEmail,
      extra: { clientKey },
    });
    if (senderEmail) {
      await invalidateCachedProfile(senderEmail).catch(() => {});
    }
    return NextResponse.json(
      { error: "A network error occurred. Your transfer was safely aborted and balance remains intact." },
      { status: 500 }
    );
  } finally {
    if (walletLockAcquired && senderEmail) {
      await releaseWalletLock(senderEmail, walletLockToken).catch(() => {});
    }
  }
}
