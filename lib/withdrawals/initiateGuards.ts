import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import * as redisMod from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";

export function isRedisQuotaFallbackActive(): boolean {
  try {
    return (
      typeof (redisMod as any).isRedisQuotaExceeded === "function" &&
      Boolean((redisMod as any).isRedisQuotaExceeded())
    );
  } catch {
    return false;
  }
}

let lastQuotaFallbackWarnMs = 0;
function logQuotaFallbackOnce(context: string): void {
  const now = Date.now();
  if (now - lastQuotaFallbackWarnMs > 60_000) {
    lastQuotaFallbackWarnMs = now;
    console.warn(
      `⚠️ Redis quota exceeded during ${context} — using L1 mutex + Postgres deduct_wallet_atomic lock/idempotency fallback until Redis recovers.`
    );
  }
}

const l1WithdrawalMutex = new Map<string, number>();
const l1WithdrawalIdempotency = new Map<string, number>();

export function isTerminalBankAccountError(msg: string): boolean {
  const m = (msg || "").toLowerCase();
  return (
    m.includes("invalid account") ||
    (m.includes("account number") && m.includes("invalid")) ||
    m.includes("could not resolve account") ||
    m.includes("account closed") ||
    m.includes("no such account") ||
    m.includes("invalid bank") ||
    m.includes("unknown bank") ||
    m.includes("bvn") ||
    (m.includes("beneficiary") && m.includes("invalid"))
  );
}

export function isExplicitPreDispatchQueueableError(msg: string): boolean {
  const m = (msg || "").toLowerCase();
  return (
    m.includes("insufficient float") ||
    m.includes("insufficient payout") ||
    m.includes("insufficient funds on merchant") ||
    m.includes("rate limit") ||
    m.includes("too many requests") ||
    m.includes("429") ||
    m.includes("whitelist") ||
    m.includes("ip address") ||
    m.includes("unauthorized") ||
    m.includes("forbidden")
  );
}

export function isAmbiguousProviderError(err: any): boolean {
  const status = Number(err?.status || err?.statusCode || err?.response?.status || 0);
  if (status >= 500) return true;
  const m = String(err?.message || "").toLowerCase();
  return (
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("etimedout") ||
    m.includes("econnreset") ||
    m.includes("econnrefused") ||
    m.includes("enotfound") ||
    m.includes("epipe") ||
    m.includes("socket hang up") ||
    m.includes("aborted") ||
    m.includes("fetch failed") ||
    m.includes("network") ||
    m.includes("bad gateway") ||
    m.includes("service unavailable") ||
    m.includes("gateway timeout") ||
    m.includes("internal server error") ||
    /\b50[0-4]\b/.test(m)
  );
}

export async function invalidateWithdrawalSyncCaches(emailLower: string): Promise<void> {
  const ops: Promise<unknown>[] = [
    invalidateCachedProfile(emailLower).catch(() => {}),
    invalidateUserNotificationCaches(emailLower).catch(() => {}),
  ];
  if (typeof (redisConnection as any).incr === "function") {
    ops.push(redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}));
  }
  if (typeof (redisConnection as any).del === "function" || typeof (redisConnection as any).pipeline === "function") {
    ops.push(
      deleteRedisKeysClusterSafe(redisConnection, [
        `statement:withdrawals:${emailLower}`,
        `statement:all:${emailLower}`,
      ])
    );
  }
  await Promise.all(ops);
}

export async function checkWithdrawalSecurityGuards(
  emailClean: string
): Promise<NextResponse | null> {
  // Run independent fail-closed security guards in parallel (emergency pause, Redis 24h hold, per-user fraud freeze)
  const pausePromise = (async () => {
    const { checkEmergencyPause } = await import("@/lib/security/rateLimiter");
    return await checkEmergencyPause();
  })()
    .then((pauseStatus) => ({ ok: true as const, pauseStatus }))
    .catch((err) => ({ ok: false as const, err }));

  const holdPromise = (async () => {
    if (!isRedisReady() || typeof (redisConnection as any).get !== "function") {
      return null;
    }
    return await redisConnection.get(`security:hold:${emailClean}`).catch(() => null);
  })();

  const freezePromise = (async () => {
    const auditorMod = await import("@/lib/security/discrepancyAuditor").catch(() => null);
    if (auditorMod && typeof auditorMod.isUserAccountFrozen === "function") {
      return await auditorMod.isUserAccountFrozen(emailClean);
    }
    return null;
  })()
    .then((frozen) => ({ ok: true as const, frozen }))
    .catch((err) => ({ ok: false as const, err }));

  const [pauseRes, securityHold, freezeRes] = await Promise.all([
    pausePromise,
    holdPromise,
    freezePromise,
  ]);

  // 1. Fail-closed emergency circuit breaker (checks Redis + durable Postgres system_controls / admin_audit_logs)
  if (!pauseRes.ok) {
    console.error("❌ Withdrawal emergency pause check failed (fail-closed):", pauseRes.err);
    return NextResponse.json(
      { error: "Withdrawals are temporarily paused while security controls recover." },
      { status: 503 }
    );
  }
  if (!pauseRes.pauseStatus.allowed) {
    return NextResponse.json(
      {
        error:
          pauseRes.pauseStatus.reason ||
          "Withdrawals are temporarily paused for security reconciliation.",
      },
      { status: pauseRes.pauseStatus.statusCode || 503 }
    );
  }

  // 2. Check 24h security hold & per-user fraud freeze
  try {
    if (securityHold) {
      const { formatSecurityHoldRemaining } = await import("@/lib/security/securityHoldHelper");
      const holdMs = Date.parse(String(securityHold));
      if (Number.isFinite(holdMs) && holdMs <= Date.now()) {
        if (typeof (redisConnection as any).del === "function") {
          await redisConnection.del(`security:hold:${emailClean}`).catch(() => {});
        }
      } else {
        // Cross-check authoritative Postgres users.security_hold_until so manually clearing
        // the hold in Supabase immediately sync-purges any stale Redis key.
        let dbCleared = false;
        try {
          const { data: holdRow, error: holdErr } = await supabaseAdmin
            .from("users")
            .select("security_hold_until")
            .eq("email", emailClean)
            .maybeSingle();
          if (!holdErr && holdRow && "security_hold_until" in holdRow) {
            const dbMs = holdRow.security_hold_until
              ? Date.parse(String(holdRow.security_hold_until))
              : NaN;
            if (!holdRow.security_hold_until || (Number.isFinite(dbMs) && dbMs <= Date.now())) {
              dbCleared = true;
              if (typeof (redisConnection as any).del === "function") {
                await redisConnection.del(`security:hold:${emailClean}`).catch(() => {});
              }
            }
          }
        } catch {
          // Fail closed on DB lookup error
        }
        if (!dbCleared) {
          const remaining = Number.isFinite(holdMs)
            ? formatSecurityHoldRemaining(holdMs)
            : "";
          return NextResponse.json(
            {
              error: `Account on a 24-hour security hold after a PIN or phone change. Withdrawals resume${remaining ? ` in ${remaining}` : " soon"}.`,
              ...(Number.isFinite(holdMs) ? { securityHoldUntil: new Date(holdMs).toISOString() } : {}),
            },
            { status: 403 }
          );
        }
      }
    }
    if (!freezeRes.ok) {
      console.error("❌ Withdrawal account freeze guard failed (fail-closed):", freezeRes.err);
      return NextResponse.json(
        { error: "Security verification temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }
    if (freezeRes.frozen?.frozen) {
      return NextResponse.json(
        { error: freezeRes.frozen.reason || "Your account is temporarily restricted from withdrawals." },
        { status: 403 }
      );
    }
  } catch (guardErr) {
    console.error("❌ Withdrawal account freeze guard failed (fail-closed):", guardErr);
    return NextResponse.json(
      { error: "Security verification temporarily unavailable. Please try again shortly." },
      { status: 503 }
    );
  }
  return null;
}

export function isValidWithdrawalWebOrigin(req: NextRequest): boolean {
  const authHeader = req.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 0) {
    return true;
  }

  const secFetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }

  const allowedOrigins = new Set<string>(["https://paayh.com", "https://www.paayh.com"]);
  if (req.nextUrl?.origin) {
    allowedOrigins.add(req.nextUrl.origin);
  }
  const host = req.headers.get("host");
  if (host) {
    allowedOrigins.add(`https://${host}`);
    if (process.env.NODE_ENV !== "production") {
      allowedOrigins.add(`http://${host}`);
    }
  }
  for (const envUrl of [
    process.env.APP_BASE_URL,
    process.env.AUTH0_BASE_URL,
    process.env.NEXT_PUBLIC_BASE_URL,
  ]) {
    if (envUrl) {
      try {
        allowedOrigins.add(new URL(envUrl).origin);
      } catch {}
    }
  }

  const originOrReferer = req.headers.get("origin") || req.headers.get("referer");
  if (originOrReferer) {
    try {
      return allowedOrigins.has(new URL(originOrReferer).origin);
    } catch {
      return false;
    }
  }

  if (secFetchSite === "same-origin") {
    return true;
  }

  // Cookie-authenticated POST with no Origin, Referer, or Sec-Fetch-Site:
  // fail closed in production while keeping bare NextRequest unit tests working.
  if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
    return false;
  }
  return true;
}

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const WITHDRAWAL_MUTEX_TTL_SEC = 90;

export async function acquireWithdrawalMutex(
  emailClean: string,
  nowMs: number
): Promise<{
  l1Acquired: boolean;
  redisMutexKey: string;
  redisMutexToken?: string;
  errorResponse?: NextResponse;
}> {
  const isProdFailClosed = process.env.NODE_ENV === "production" && !process.env.VITEST;
  const existingL1Lock = l1WithdrawalMutex.get(emailClean);
  if (existingL1Lock && existingL1Lock > nowMs) {
    return {
      l1Acquired: false,
      redisMutexKey: "",
      errorResponse: NextResponse.json(
        {
          error:
            "A withdrawal request is already processing for this account. Please wait a moment.",
        },
        { status: 429 }
      ),
    };
  }
  l1WithdrawalMutex.set(emailClean, nowMs + WITHDRAWAL_MUTEX_TTL_SEC * 1000);
  if (l1WithdrawalMutex.size > 2000) {
    for (const [k, exp] of l1WithdrawalMutex) {
      if (exp <= nowMs) l1WithdrawalMutex.delete(k);
    }
  }

  let redisMutexKey = "";
  let redisMutexToken = "";
  if (!isRedisReady()) {
    if (isRedisQuotaFallbackActive()) {
      // Explicit Upstash quota exhaustion: proceed under L1 mutex + durable Postgres
      // deduct_wallet_atomic (`wallet_atomic_ops` unique key + `users FOR UPDATE` row lock).
      // Automatically resumes distributed Redis locking once quota resets/upgrades.
      logQuotaFallbackOnce("withdrawal_mutex");
      return { l1Acquired: true, redisMutexKey: "", redisMutexToken: "" };
    }
    if (isProdFailClosed) {
      l1WithdrawalMutex.delete(emailClean);
      return {
        l1Acquired: false,
        redisMutexKey: "",
        errorResponse: NextResponse.json(
          { error: "Unable to acquire secure withdrawal lock. Please try again shortly." },
          { status: 503 }
        ),
      };
    }
  } else {
    const lockKey = `lock:wallet:${emailClean}`;
    const ownerToken = crypto.randomUUID();
    try {
      const res = await redisConnection.set(
        lockKey,
        ownerToken,
        "EX",
        WITHDRAWAL_MUTEX_TTL_SEC,
        "NX"
      );
      if (!res) {
        if (isRedisQuotaFallbackActive()) {
          // Command itself tripped the quota circuit-breaker -> fall back cleanly to L1 + Postgres
          logQuotaFallbackOnce("withdrawal_mutex_midflight");
          return { l1Acquired: true, redisMutexKey: "", redisMutexToken: "" };
        }
        // Release ONLY the L1 lock we just placed in this call? Wait: no, if another request on THIS
        // process held L1, we already exited at line 306. So this process just set L1 and failed Redis NX
        // against another replica — release our own L1 slot cleanly (l1Acquired: false avoids double-delete).
        l1WithdrawalMutex.delete(emailClean);
        return {
          l1Acquired: false,
          redisMutexKey: "",
          errorResponse: NextResponse.json(
            {
              error:
                "A withdrawal request is already processing for this account. Please wait a moment.",
            },
            { status: 429 }
          ),
        };
      }
      redisMutexKey = lockKey;
      redisMutexToken = ownerToken;
    } catch (lockErr) {
      console.error("❌ Failed to acquire Redis withdrawal mutex:", lockErr);
      if (isRedisQuotaFallbackActive()) {
        logQuotaFallbackOnce("withdrawal_mutex_error");
        return { l1Acquired: true, redisMutexKey: "", redisMutexToken: "" };
      }
      if (isProdFailClosed) {
        l1WithdrawalMutex.delete(emailClean);
        return {
          l1Acquired: false,
          redisMutexKey: "",
          errorResponse: NextResponse.json(
            { error: "Unable to acquire secure withdrawal lock. Please try again shortly." },
            { status: 503 }
          ),
        };
      }
    }
  }

  return { l1Acquired: true, redisMutexKey, redisMutexToken };
}

export async function releaseWithdrawalMutex(
  email: string | null,
  l1MutexAcquired: boolean,
  redisMutexKey: string,
  redisMutexToken?: string
): Promise<void> {
  if (l1MutexAcquired && email) {
    l1WithdrawalMutex.delete(email.toLowerCase().trim());
  }
  if (!redisMutexKey) return;
  if (redisMutexToken && typeof (redisConnection as any).eval === "function") {
    try {
      await redisConnection.eval(RELEASE_LOCK_LUA, 1, redisMutexKey, redisMutexToken);
    } catch (err) {
      console.warn("⚠️ Failed Lua release of wallet mutex (leaving key to expire safely):", err);
    }
    return;
  }
  if (redisMutexToken && typeof (redisConnection as any).get === "function" && typeof (redisConnection as any).del === "function") {
    try {
      const cur = await redisConnection.get(redisMutexKey);
      if (cur === redisMutexToken) {
        await redisConnection.del(redisMutexKey);
      }
    } catch {}
  }
}

export async function acquireWithdrawalIdempotency(params: {
  emailClean: string;
  bankCode: string;
  accountNumber: string;
  withdrawAmount: number;
  nowMs: number;
  rawHeaderKey: string | null;
  rawBodyKey: string | null;
}): Promise<{
  suppliedIdempotencyKey: string;
  effectiveIdemToken: string;
  l1IdempotencyKey: string;
  redisIdempotencyKey: string;
  errorResponse?: NextResponse;
}> {
  const { emailClean, bankCode, accountNumber, withdrawAmount, nowMs, rawHeaderKey, rawBodyKey } =
    params;
  const suppliedIdempotencyKey = (rawHeaderKey || rawBodyKey || "").trim();

  if (
    (rawHeaderKey !== null || rawBodyKey !== null) &&
    (suppliedIdempotencyKey.length < 8 ||
      suppliedIdempotencyKey.length > 128 ||
      !/^[a-zA-Z0-9._:-]+$/.test(suppliedIdempotencyKey))
  ) {
    return {
      suppliedIdempotencyKey,
      effectiveIdemToken: "",
      l1IdempotencyKey: "",
      redisIdempotencyKey: "",
      errorResponse: NextResponse.json(
        {
          error:
            "Invalid 'x-idempotency-key'. Withdrawal submissions require a unique idempotency key (8-128 chars).",
        },
        { status: 400 }
      ),
    };
  }

  const effectiveIdemToken = suppliedIdempotencyKey
    ? suppliedIdempotencyKey
    : `auto_${crypto
        .createHash("sha256")
        .update(
          `${emailClean}|${bankCode}|${accountNumber}|${withdrawAmount}|${Math.floor(nowMs / 15_000)}`
        )
        .digest("hex")
        .slice(0, 24)}`;

  const idemTtlSeconds = suppliedIdempotencyKey ? 86400 : 15;
  const l1IdempotencyKey = `${emailClean}:${effectiveIdemToken}`;
  const existingL1Idem = l1WithdrawalIdempotency.get(l1IdempotencyKey);
  if (existingL1Idem && existingL1Idem > nowMs) {
    return {
      suppliedIdempotencyKey,
      effectiveIdemToken,
      l1IdempotencyKey,
      redisIdempotencyKey: "",
      errorResponse: NextResponse.json(
        {
          error:
            "Duplicate withdrawal submission detected. This request is already being processed.",
        },
        { status: 409 }
      ),
    };
  }
  l1WithdrawalIdempotency.set(l1IdempotencyKey, nowMs + idemTtlSeconds * 1000);
  if (l1WithdrawalIdempotency.size > 4000) {
    for (const [k, exp] of l1WithdrawalIdempotency) {
      if (exp <= nowMs) l1WithdrawalIdempotency.delete(k);
    }
  }

  const payloadHash = crypto
    .createHash("sha256")
    .update(`${emailClean}|${bankCode}|${accountNumber}|${withdrawAmount}`)
    .digest("hex");
  const isProdFailClosed = process.env.NODE_ENV === "production" && !process.env.VITEST;
  let redisIdempotencyKey = "";
  if (!isRedisReady()) {
    if (isRedisQuotaFallbackActive()) {
      // Explicit Upstash quota exhaustion: L1 + Postgres wallet_atomic_ops enforces durable idempotency
      logQuotaFallbackOnce("withdrawal_idempotency");
      return {
        suppliedIdempotencyKey,
        effectiveIdemToken,
        l1IdempotencyKey,
        redisIdempotencyKey: "",
      };
    }
    if (isProdFailClosed) {
      l1WithdrawalIdempotency.delete(l1IdempotencyKey);
      return {
        suppliedIdempotencyKey,
        effectiveIdemToken,
        l1IdempotencyKey: "",
        redisIdempotencyKey: "",
        errorResponse: NextResponse.json(
          {
            error: "Unable to verify withdrawal idempotency safely. Please try again shortly.",
          },
          { status: 503 }
        ),
      };
    }
  } else {
    const idemKey = `idempotency:withdrawal:${emailClean}:${effectiveIdemToken}`;
    try {
      const acquiredIdem = await redisConnection.set(idemKey, payloadHash, "EX", idemTtlSeconds, "NX");
      if (!acquiredIdem) {
        if (isRedisQuotaFallbackActive()) {
          logQuotaFallbackOnce("withdrawal_idempotency_midflight");
          return {
            suppliedIdempotencyKey,
            effectiveIdemToken,
            l1IdempotencyKey,
            redisIdempotencyKey: "",
          };
        }
        const existingHash =
          typeof (redisConnection as any).get === "function"
            ? await redisConnection.get(idemKey).catch(() => null)
            : null;
        const mismatchMsg =
          existingHash && existingHash !== "LOCKED" && existingHash !== payloadHash
            ? "Idempotency key reuse detected with different withdrawal parameters."
            : "Duplicate withdrawal submission detected. This request has already been submitted.";
        return {
          suppliedIdempotencyKey,
          effectiveIdemToken,
          l1IdempotencyKey,
          redisIdempotencyKey: "",
          errorResponse: NextResponse.json(
            {
              error: mismatchMsg,
            },
            { status: 409 }
          ),
        };
      }
      redisIdempotencyKey = idemKey;
    } catch (idemErr) {
      console.error("❌ Redis withdrawal idempotency check failed:", idemErr);
      if (isRedisQuotaFallbackActive()) {
        logQuotaFallbackOnce("withdrawal_idempotency_error");
        return {
          suppliedIdempotencyKey,
          effectiveIdemToken,
          l1IdempotencyKey,
          redisIdempotencyKey: "",
        };
      }
      if (isProdFailClosed) {
        l1WithdrawalIdempotency.delete(l1IdempotencyKey);
        return {
          suppliedIdempotencyKey,
          effectiveIdemToken,
          l1IdempotencyKey: "",
          redisIdempotencyKey: "",
          errorResponse: NextResponse.json(
            {
              error: "Unable to verify withdrawal idempotency safely. Please try again shortly.",
            },
            { status: 503 }
          ),
        };
      }
    }
  }

  return {
    suppliedIdempotencyKey,
    effectiveIdemToken,
    l1IdempotencyKey,
    redisIdempotencyKey,
  };
}

export async function releaseWithdrawalIdempotency(
  l1IdempotencyKey: string,
  redisIdempotencyKey: string
): Promise<void> {
  if (l1IdempotencyKey) {
    l1WithdrawalIdempotency.delete(l1IdempotencyKey);
  }
  if (redisIdempotencyKey && typeof (redisConnection as any).del === "function") {
    await redisConnection.del(redisIdempotencyKey).catch(() => {});
  }
}

export async function fetchAndFlushWithdrawalUser(emailLower: string): Promise<{
  user: Record<string, any> | null;
  flushedAgentCredit: number;
  isExemptFromBarriers: (email: string, user?: any) => boolean;
  errorResponse?: NextResponse;
}> {
  const { isExemptFromBarriersAndInactivity } = await import("@/lib/adminHelper");
  const { flushPendingAffiliateYield } = await import("@/lib/affiliateEngine");
  const isExemptPre = isExemptFromBarriersAndInactivity(emailLower);
  if (isExemptPre) {
    await flushPendingAffiliateYield(emailLower).catch(() => {});
  }

  let { data: user, error: userFetchErr } = await supabaseAdmin
    .from("users")
    .select(
      "id, balance, withdrawal, phone, country, monetized, monetization_clicks, atw_tier, is_affiliate, is_career, is_agent, agent_invites_count, wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until, ad_account_status, suspended_until, security_hold_until"
    )
    .eq("email", emailLower)
    .maybeSingle();

  if (
    userFetchErr &&
    (userFetchErr.code === "42703" ||
      String(userFetchErr.message || "").includes("wallet_pin_") ||
      String(userFetchErr.message || "").includes("security_hold_until") ||
      String(userFetchErr.message || "").includes("agent_invites_count"))
  ) {
    const errMsg = String(userFetchErr.message || "").toLowerCase();
    const missingPinHash = errMsg.includes("wallet_pin_hash");
    const missingHold = errMsg.includes("security_hold_until");
    const missingAgent =
      errMsg.includes("agent_invites_count") || errMsg.includes("is_agent");
    const fbCols = [
      "id",
      "balance",
      "withdrawal",
      "phone",
      "country",
      "monetized",
      "monetization_clicks",
      "atw_tier",
      "is_affiliate",
      "is_career",
      ...(missingAgent ? [] : ["is_agent", "agent_invites_count"]),
      ...(missingPinHash ? [] : ["wallet_pin_hash"]),
      "passphrase",
      "ad_account_status",
      "suspended_until",
      ...(missingHold ? [] : ["security_hold_until"]),
    ].join(", ");
    const fb = await supabaseAdmin
      .from("users")
      .select(fbCols)
      .eq("email", emailLower)
      .maybeSingle();
    user = fb.data as any;
    userFetchErr = fb.error;
    if (userFetchErr && userFetchErr.code === "42703") {
      const fbMin = await supabaseAdmin
        .from("users")
        .select(
          "id, balance, withdrawal, phone, country, monetized, monetization_clicks, atw_tier, is_affiliate, is_career, passphrase, ad_account_status, suspended_until"
        )
        .eq("email", emailLower)
        .maybeSingle();
      user = fbMin.data as any;
      userFetchErr = fbMin.error;
    }
  }

  if (userFetchErr || !user) {
    console.error("❌ Error fetching user for withdrawal:", userFetchErr);
    return {
      user: null,
      flushedAgentCredit: 0,
      isExemptFromBarriers: isExemptFromBarriersAndInactivity,
      errorResponse: NextResponse.json(
        { error: "Failed to verify account balance" },
        { status: 500 }
      ),
    };
  }

  // Flush pending sharded agent commissions & DB-flagged affiliate yield before balance check
  let flushedAgentCredit = 0;
  const shouldFlushAgentShards =
    Boolean((user as any).is_agent) || Number((user as any).agent_invites_count || 0) > 0;
  const shouldFlushDbAffiliate =
    !isExemptPre && isExemptFromBarriersAndInactivity(emailLower, user as any);

  if (shouldFlushAgentShards || shouldFlushDbAffiliate) {
    const [agentFlushRes] = await Promise.all([
      shouldFlushAgentShards && typeof (supabaseAdmin as any)?.rpc === "function"
        ? Promise.resolve(
            supabaseAdmin.rpc("flush_agent_commission_shards_atomic", {
              p_target_email: emailLower,
            })
          ).catch(() => null)
        : Promise.resolve(null),
      shouldFlushDbAffiliate
        ? flushPendingAffiliateYield(emailLower).catch(() => {})
        : Promise.resolve(),
    ]);
    flushedAgentCredit = Number((agentFlushRes as any)?.data?.credited || 0);
    if (shouldFlushDbAffiliate) {
      const { data: refreshedBalRow } = await supabaseAdmin
        .from("users")
        .select("balance")
        .eq("email", emailLower)
        .maybeSingle();
      if (refreshedBalRow && refreshedBalRow.balance !== undefined) {
        user.balance = refreshedBalRow.balance;
        flushedAgentCredit = 0; // already included in refreshed DB balance
      }
    }
  }

  return {
    user,
    flushedAgentCredit,
    isExemptFromBarriers: isExemptFromBarriersAndInactivity,
  };
}
