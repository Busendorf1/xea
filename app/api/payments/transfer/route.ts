import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { invalidateCachedProfile, getCachedRecipient, setCachedRecipient } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { paymentQueue } from "@/lib/queue";
import {
  checkEmergencyPause,
  checkSenderRateLimit,
  checkRecipientRateLimit,
  reserveSenderBalance,
  acquireWalletLock,
  releaseWalletLock,
} from "@/lib/security/rateLimiter";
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

export async function POST(req: NextRequest) {
  let senderEmail = "";
  let walletLockAcquired = false;
  let clientKey = "";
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
    const { recipientEmail, amount: amountNum, idempotencyKey, pin, walletUnlockToken } = parsed.data;

    const cleanSender = senderEmail.toLowerCase().trim();

    // Verify Sender 4-Digit Wallet PIN (fail closed when unset) & 24h PIN-reset security hold
    const senderPinRes = await supabaseAdmin
      .from("users")
      .select("username, wallet_pin_hash, passphrase, security_hold_until")
      .eq("email", cleanSender)
      .maybeSingle();
    let senderPinData = senderPinRes.data;
    const senderPinErr = senderPinRes.error;

    if (
      senderPinErr &&
      (senderPinErr.code === "42703" ||
        String(senderPinErr.message || "").includes("wallet_pin_hash") ||
        String(senderPinErr.message || "").includes("security_hold_until"))
    ) {
      const fb = await supabaseAdmin
        .from("users")
        .select("username, passphrase")
        .eq("email", cleanSender)
        .maybeSingle();
      senderPinData = fb.data as any;
    }

    const dbHasHoldColumn = !senderPinErr && Boolean(senderPinData);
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

    const pinCheck = await verifyTransactionPin({
      email: cleanSender,
      pin,
      walletUnlockToken,
      storedPinHash: resolveStoredWalletPinHash(senderPinData),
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

    const rawRecipient = (recipientEmail || "").trim();
    const isEmailInput = rawRecipient.includes("@") && rawRecipient.includes(".") && !rawRecipient.startsWith("@");
    const rawHandle = isEmailInput ? rawRecipient : rawRecipient.replace(/^@+/, "").trim();
    const cleanRecipientSearch = isEmailInput ? rawRecipient.toLowerCase() : rawHandle.toLowerCase();

    // Quick syntax verification for username searches (alphanumeric, underscore, hyphen, dot; 2-30 chars)
    if (!isEmailInput && !/^[a-zA-Z0-9_.-]{2,30}$/.test(cleanRecipientSearch)) {
      return NextResponse.json(
        { error: "Invalid username format. Usernames must be 2-30 alphanumeric characters." },
        { status: 400 }
      );
    }

    // 1. Verify Recipient Account Existence (Sub-millisecond Read-Through Cache + Exact B-Tree Match)
    let recipientUser: { id: string; email: string; username?: string | null; firstName?: string | null; lastName?: string | null } | null = null;

    const cachedRecipient = await getCachedRecipient(cleanRecipientSearch);
    if (cachedRecipient === "NOT_FOUND") {
      return NextResponse.json(
        { error: isEmailInput ? "User with this email does not exist." : "User with this username does not exist." },
        { status: 404 }
      );
    } else if (cachedRecipient) {
      recipientUser = cachedRecipient;
    } else {
      if (isEmailInput) {
        let exactUser: { id: string; email: string; username?: string | null; firstName?: string | null; lastName?: string | null } | null = null;
        let recipientFetchErr: any = null;
        const emailExactRes = await supabaseAdmin
          .from("users")
          .select("id, email, username, firstName, lastName")
          .eq("email", cleanRecipientSearch)
          .maybeSingle();
        exactUser = emailExactRes.data;
        recipientFetchErr = emailExactRes.error;

        if (!recipientFetchErr && !exactUser && typeof supabaseAdmin.rpc === "function") {
          const rpcEmailLookup = await supabaseAdmin.rpc("resolve_transfer_recipient", {
            p_identifier: cleanRecipientSearch,
          });
          if (!rpcEmailLookup.error) {
            const row = Array.isArray(rpcEmailLookup.data) ? rpcEmailLookup.data[0] : rpcEmailLookup.data;
            if (row && row.email) {
              exactUser = row;
            }
          }
        }

        if (!recipientFetchErr && exactUser) {
          recipientUser = exactUser;
          await setCachedRecipient(cleanRecipientSearch, recipientUser);
        } else if (!recipientFetchErr && !exactUser) {
          await setCachedRecipient(cleanRecipientSearch, null);
          return NextResponse.json({ error: "User with this email does not exist." }, { status: 404 });
        } else {
          return NextResponse.json({ error: "Failed to verify recipient account. Please try again." }, { status: 500 });
        }
      } else {
        // Fast path 1: exact lowercase B-tree lookup on username
        let userByHandle: { id: string; email: string; username?: string | null; firstName?: string | null; lastName?: string | null } | null = null;
        let handleErr: any = null;

        const exactRes = await supabaseAdmin
          .from("users")
          .select("id, email, username, firstName, lastName")
          .eq("username", cleanRecipientSearch)
          .maybeSingle();
        userByHandle = exactRes.data;
        handleErr = exactRes.error;

        // Fast path 2: indexed lower(username) RPC (handles mixed-case & leading '@' stored usernames in O(log N))
        if (!handleErr && !userByHandle && typeof supabaseAdmin.rpc === "function") {
          const rpcLookup = await supabaseAdmin.rpc("resolve_transfer_recipient", {
            p_identifier: cleanRecipientSearch,
          });
          if (!rpcLookup.error) {
            const row = Array.isArray(rpcLookup.data) ? rpcLookup.data[0] : rpcLookup.data;
            if (row && row.email) {
              userByHandle = row;
            }
          } else {
            // Pre-migration fallback: exact casing / '@' variants, then escaped ILIKE (uses idx_users_username_trgm)
            const variants = Array.from(
              new Set([rawHandle, `@${cleanRecipientSearch}`, `@${rawHandle}`].filter((v) => v && v !== cleanRecipientSearch))
            );
            if (variants.length > 0) {
              const varRes = await supabaseAdmin
                .from("users")
                .select("id, email, username, firstName, lastName")
                .in("username", variants)
                .limit(1)
                .maybeSingle();
              if (!varRes.error && varRes.data) {
                userByHandle = varRes.data;
              }
            }
            if (!userByHandle) {
              const escaped = cleanRecipientSearch.replace(/[\\%_]/g, "\\$&");
              const ilikeRes = await supabaseAdmin
                .from("users")
                .select("id, email, username, firstName, lastName")
                .or(`username.ilike.${escaped},username.ilike.@${escaped}`)
                .limit(5);
              if (!ilikeRes.error && Array.isArray(ilikeRes.data)) {
                userByHandle =
                  ilikeRes.data.find(
                    (row: any) =>
                      String(row?.username || "")
                        .toLowerCase()
                        .trim()
                        .replace(/^@+/, "") === cleanRecipientSearch
                  ) || null;
              }
            }
          }
        }

        if (!handleErr && userByHandle) {
          recipientUser = userByHandle;
          await setCachedRecipient(cleanRecipientSearch, recipientUser);
        } else if (!handleErr && !userByHandle) {
          await setCachedRecipient(cleanRecipientSearch, null);
          return NextResponse.json({ error: "User with this username does not exist." }, { status: 404 });
        } else {
          return NextResponse.json({ error: "Failed to verify recipient account. Please try again." }, { status: 500 });
        }
      }
    }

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
    const recDbHoldMs = recRow?.security_hold_until ? Date.parse(String(recRow.security_hold_until)) : NaN;
    const recSuspendedMs = recRow?.suspended_until ? Date.parse(String(recRow.suspended_until)) : NaN;
    const recAcctStatus = String(recRow?.ad_account_status || "").toLowerCase().trim();
    const recipientDbRestricted =
      (Number.isFinite(recDbHoldMs) && recDbHoldMs > Date.now()) ||
      (Number.isFinite(recSuspendedMs) && recSuspendedMs > Date.now()) ||
      recAcctStatus === "banned" ||
      recAcctStatus === "perm_banned" ||
      recAcctStatus === "temp_blocked" ||
      recAcctStatus === "deactivated";

    if (recipientFrozen.frozen || recipientRedisHold || recipientDbRestricted) {
      return NextResponse.json(
        { error: "This account is temporarily unavailable. Please try again later." },
        { status: 403 }
      );
    }

    // Convert to Fixed-Point Integer Kobo (Prevents IEEE 754 precision rounding bugs)
    const amountKobo = Math.round(amountNum * 100);

    // 3. Strict Mandatory Client Idempotency Lock Check (Replay Protection)
    const reqHeaderKey = req.headers.get("x-idempotency-key");
    clientKey = (idempotencyKey || reqHeaderKey || "").trim();
    if (!clientKey || clientKey.length < 8) {
      return NextResponse.json(
        { error: "Missing or invalid 'x-idempotency-key' header. Financial transactions require a unique client idempotency key." },
        { status: 400 }
      );
    }

    const rawIdempotency = clientKey.trim();
    const idempotencyRedisKey = `idempotency:transfer:${cleanSender}:${rawIdempotency}`;

    try {
      const isNew = await redisConnection.set(idempotencyRedisKey, "LOCKED", "EX", 86400, "NX");
      if (!isNew) {
        return NextResponse.json(
          { error: "Duplicate transfer request detected. This operation has already been submitted." },
          { status: 409 }
        );
      }
      if (typeof (redisConnection as any).zadd === "function") {
        await redisConnection.zadd("idempotency:transfer:zset", Date.now(), rawIdempotency).catch(() => {});
      }
    } catch (redisErr) {
      console.warn("⚠️ Idempotency key Redis check warning (DB wallet_atomic_ops enforces idempotency):", redisErr);
    }

    // 4. Acquire Distributed Wallet Mutex Lock (Prevents Concurrency Double-Spending)
    walletLockAcquired = await acquireWalletLock(cleanSender);
    if (!walletLockAcquired) {
      const collisionKey = `ratelimit:collisions:${cleanSender}`;
      const collisions =
        typeof (redisConnection as any).incr === "function"
          ? await redisConnection.incr(collisionKey).catch(() => 1)
          : 1;
      if (collisions === 1 && typeof (redisConnection as any).expire === "function") {
        await redisConnection.expire(collisionKey, 10).catch(() => {});
      }
      if (collisions >= 5) {
        await freezeUserAccount(cleanSender, "Automated Security Hold: Repeated concurrent wallet mutex collision attack detected", 24);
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
      return NextResponse.json({ error: senderLimit.reason }, { status: senderLimit.statusCode || 429 });
    }

    const recipientLimit = await checkRecipientRateLimit(cleanRecipient);
    if (!recipientLimit.allowed) {
      return NextResponse.json({ error: recipientLimit.reason }, { status: recipientLimit.statusCode || 429 });
    }

    // 6. Pre-check Sender Balance (Enforces 20% Limit & Sufficient Balance before RPC)
    const balanceRes = await reserveSenderBalance(cleanSender, amountNum);
    if (!balanceRes.success) {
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
    const reference = rawIdempotency.startsWith("trf_") ? rawIdempotency : `trf_${rawIdempotency}`;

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
        code === "ALREADY_PROCESSED" || code === "DUPLICATE_TRANSFER"
          ? 409
          : code === "SECURITY_HOLD" || code === "ACCOUNT_RESTRICTED" || code === "ACCOUNT_FROZEN"
          ? 403
          : 400;
      if (status !== 409 && typeof (redisConnection as any).del === "function") {
        await redisConnection.del(idempotencyRedisKey).catch(() => {});
      }
      return NextResponse.json(
        {
          error: rpcResult?.error || "Transfer execution failed. Operation rejected.",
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

    // 10. Record In-Flight Live Delta & Real-Time Discrepancy Check
    await recordLiveTransferDelta(amountKobo);
    runAutomatedDiscrepancyCheck().catch(() => {});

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
      await releaseWalletLock(senderEmail).catch(() => {});
    }
  }
}
