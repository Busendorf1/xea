import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { verifyHmacCnsa2OrLegacyEdge } from "../_shared/cnsa2Crypto.ts";
import {
  emitWalletPinDiagnosticEdge,
  hasMasterSecretConfiguredEdge,
  verifyWalletPinDetailedEdge,
} from "../_shared/crypto.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  getPinLockoutStatusDb,
  hashAndFormatPin,
  isWeakWalletPin,
  mintWalletUnlockTokenEdge,
  PIN_LOCKOUT_MINUTES,
  PIN_LOCKOUT_SECONDS,
  PIN_MAX_FAILED_ATTEMPTS,
  readRedisPinFailCountEdge,
  recordLocalWalletRevocationEdge,
  recordPinAttemptDb,
  resetWalletPinEdge,
} from "../_shared/walletPin.ts";
import { resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

const PIN_ATTEMPT_BURST_LIMIT = PIN_MAX_FAILED_ATTEMPTS;
const PIN_ATTEMPT_BURST_WINDOW_SECONDS = 60;
// Shared mutex TTL (10s) with _shared/walletPin.ts and lib/security/walletPinHelper.ts:
// covers cold Deno/Node 210k PBKDF2-SHA-512 + DB round-trips without stalling retries for 15s.
const PIN_VERIFY_MUTEX_TTL_SECONDS = 10;
const MAX_LOCAL_PIN_LOCKS = 2000;
const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;
const STEP_UP_MAX_FUTURE_SKEW_MS = 60 * 1000;
const STEP_UP_REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";
const activeLocalPinLocks = new Map<string, { token: string; expiresAt: number }>();

async function acquirePinVerifyLock(
  cleanEmail: string,
): Promise<{ acquired: true; token: string; lockKey: string } | { acquired: false; unavailable?: boolean }> {
  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  // Fail closed with 503 PIN_SERVICE_UNAVAILABLE when distributed Redis mutex is unconfigured,
  // matching _shared/walletPin.ts and payments-action/walletHandlers.ts.
  if (!hasRedisConfig) {
    return { acquired: false, unavailable: true };
  }

  const now = Date.now();
  const existingLocal = activeLocalPinLocks.get(cleanEmail);
  if (existingLocal && existingLocal.expiresAt > now) {
    return { acquired: false };
  }
  if (existingLocal && existingLocal.expiresAt <= now) {
    activeLocalPinLocks.delete(cleanEmail);
  }
  if (activeLocalPinLocks.size >= MAX_LOCAL_PIN_LOCKS) {
    for (const [k, v] of activeLocalPinLocks.entries()) {
      if (v.expiresAt <= now) activeLocalPinLocks.delete(k);
    }
    if (activeLocalPinLocks.size >= MAX_LOCAL_PIN_LOCKS) {
      return { acquired: false, unavailable: true };
    }
  }

  const token = crypto.randomUUID();
  // Share `lock:pin_verify:<email>` with _shared/walletPin.ts and Web walletPinHelper.ts
  // so concurrent PIN checks cannot bypass the mutex across endpoints.
  const lockKey = `lock:pin_verify:${cleanEmail}`;
  activeLocalPinLocks.set(cleanEmail, {
    token,
    expiresAt: now + PIN_VERIFY_MUTEX_TTL_SECONDS * 1000,
  });

  let pipeRes = await upstashPipeline([
    ["SET", lockKey, token, "NX", "EX", PIN_VERIFY_MUTEX_TTL_SECONDS],
  ]).catch(() => null);
  if (pipeRes === null) {
    await new Promise((r) => setTimeout(r, 120));
    pipeRes = await upstashPipeline([
      ["SET", lockKey, token, "NX", "EX", PIN_VERIFY_MUTEX_TTL_SECONDS],
    ]).catch(() => null);
  }

  if (pipeRes === null || pipeRes[0]?.error) {
    if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
      activeLocalPinLocks.delete(cleanEmail);
    }
    return { acquired: false, unavailable: true };
  }
  if (pipeRes[0]?.result === null) {
    if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
      activeLocalPinLocks.delete(cleanEmail);
    }
    return { acquired: false };
  }
  if (pipeRes[0]?.result !== "OK") {
    if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
      activeLocalPinLocks.delete(cleanEmail);
    }
    return { acquired: false, unavailable: true };
  }

  return { acquired: true, token, lockKey };
}

async function releasePinVerifyLock(
  cleanEmail: string,
  token: string,
  lockKey: string,
): Promise<void> {
  if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
    activeLocalPinLocks.delete(cleanEmail);
  }
  await upstashPipeline([
    [
      "EVAL",
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey,
      token,
    ],
  ]).catch(() => null);
}

function extractStoredPinHash(userRow: Record<string, unknown> | null): string {
  if (!userRow) return "";
  const direct =
    typeof userRow.wallet_pin_hash === "string" ? userRow.wallet_pin_hash.trim() : "";
  if (direct) return direct;
  const fallbackPass =
    typeof userRow.passphrase === "string" ? userRow.passphrase.trim() : "";
  if (
    fallbackPass.startsWith("pin:v2:") ||
    fallbackPass.startsWith("pin:v1:") ||
    fallbackPass.startsWith("hash:v1:")
  ) {
    return fallbackPass;
  }
  return "";
}

function isMissingLockoutColumnError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errObj = error as { code?: unknown; message?: unknown };
  const code = String(errObj.code || "").toUpperCase();
  const msg = String(errObj.message || "");
  const isMissingCode = code === "42703" || code === "PGRST204";
  const isMissingMsg =
    /column .* does not exist|could not find the .* column|schema cache/i.test(msg);
  if (!isMissingCode && !(!code && isMissingMsg)) {
    return false;
  }
  const lower = msg.toLowerCase();
  return (
    lower.includes("wallet_pin_failed_attempts") ||
    lower.includes("wallet_pin_locked_until")
  );
}

async function fetchUserForPin(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  emailLower: string,
) {
  const primary = await supabase
    .from("users")
    .select(
      "id, email, phone, phone_hash, username, passphrase, wallet_pin_hash, wallet_pin_failed_attempts, wallet_pin_locked_until",
    )
    .eq("email", emailLower)
    .maybeSingle();
  if (!primary.error || !isMissingLockoutColumnError(primary.error)) {
    return { user: primary.data, error: primary.error, hasLockCols: !primary.error };
  }
  const { data, error } = await supabase
    .from("users")
    .select("id, email, phone, phone_hash, username, passphrase, wallet_pin_hash")
    .eq("email", emailLower)
    .maybeSingle();
  return { user: data, error, hasLockCols: false };
}

function computeLockoutFromUserRow(userRow: Record<string, unknown> | null) {
  const lockedUntilRaw =
    typeof userRow?.wallet_pin_locked_until === "string"
      ? userRow.wallet_pin_locked_until
      : null;
  const lockedMs = lockedUntilRaw ? new Date(lockedUntilRaw).getTime() : 0;
  const nowMs = Date.now();
  if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
    const secondsLeft = Math.max(1, Math.ceil((lockedMs - nowMs) / 1000));
    const attempts = Math.max(
      PIN_MAX_FAILED_ATTEMPTS,
      Number(userRow?.wallet_pin_failed_attempts || PIN_MAX_FAILED_ATTEMPTS),
    );
    return {
      locked: true,
      attempts,
      remainingAttempts: 0,
      secondsLeft,
      minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
      hasPendingFailures: true,
    };
  }
  const rawAttempts = Math.max(0, Number(userRow?.wallet_pin_failed_attempts || 0));
  const attempts = lockedMs && lockedMs <= nowMs ? 0 : rawAttempts;
  return {
    locked: false,
    attempts,
    remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
    secondsLeft: 0,
    minsLeft: 0,
    hasPendingFailures: rawAttempts > 0 || Boolean(lockedUntilRaw),
  };
}

async function evictWebProfileCacheEdge(emailLower: string) {
  await upstashPipeline(
    [
      ["DEL", `user:profile:${emailLower}`],
      ["DEL", `profile:${emailLower}`],
    ],
    2000,
  ).catch(() => null);
}

async function syncResetSecurityHoldAndClearRedis(emailLower: string, holdUntilIso: string) {
  await upstashPipeline(
    [
      ["SET", `security:hold:${emailLower}`, holdUntilIso, "EX", 86400],
      ["DEL", `wallet_pin_fail:${emailLower}`],
      ["DEL", `wallet_pin_reset_fail:${emailLower}`],
      ["DEL", `pin_db_locked:wallet_pin_fail:${emailLower}`],
      ["DEL", `pin_db_locked:wallet_pin_reset_fail:${emailLower}`],
      ["DEL", `user:profile:${emailLower}`],
      ["DEL", `profile:${emailLower}`],
    ],
    2000,
  ).catch(() => null);
}

// Atomic Redis Lua script (matches lib/security/walletPinHelper.ts): increments failure count,
// sets EXPIRE on the first attempt or when crossing maxAttempts (and repairs ttl < 0), and
// returns [count, ttlSeconds] in one round-trip with no INCR/EXPIRE race or indefinite extension.
const ATOMIC_PIN_FAIL_LUA = `
local current = redis.call("INCR", KEYS[1])
local maxAttempts = tonumber(ARGV[1])
local lockoutSecs = tonumber(ARGV[2])
if current == 1 or current == maxAttempts then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
  ttl = lockoutSecs
end
return { current, ttl }
`;

function extractPinClientIpEdge(req?: Request): string | null {
  if (!req) return null;
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return cfIp.slice(0, 64);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return realIp.slice(0, 64);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1].slice(0, 64);
  }
  return null;
}

async function persistResetFailLockout(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req?: Request,
) {
  // Persist lockout in Postgres via recordPinAttemptDb (users.wallet_pin_failed_attempts / locked_until)
  // and mirror wallet_pin_reset_fail bucket atomically to Upstash REST if configured.
  const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false, "wallet_pin_reset_fail", {
    ip: extractPinClientIpEdge(req),
    path: "user-action:wallet_pin_reset",
  });
  const bucketKey = `wallet_pin_reset_fail:${cleanEmail}`;
  await upstashPipeline(
    [
      [
        "EVAL",
        ATOMIC_PIN_FAIL_LUA,
        1,
        bucketKey,
        String(PIN_MAX_FAILED_ATTEMPTS),
        String(PIN_LOCKOUT_MINUTES * 60),
      ],
    ],
    2000,
  ).catch(() => null);
  return nextLock;
}

function getStepUpAuthTimeMs(req?: Request): number | null {
  if (!req) return null;
  const authHeader =
    req.headers.get("x-user-authorization") ||
    req.headers.get("authorization") ||
    req.headers.get("Authorization") ||
    "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || parts[1].length % 4 === 1) {
    return null;
  }
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
      return null;
    }
    const rawAuthTime = claims.auth_time;
    if (typeof rawAuthTime !== "number" || !Number.isFinite(rawAuthTime) || rawAuthTime <= 0) {
      return null;
    }
    return rawAuthTime * 1000;
  } catch {
    return null;
  }
}

function isStepUpAuthTimeFresh(authTimeMs: number | null, nowMs: number = Date.now()): boolean {
  if (authTimeMs === null || !Number.isFinite(authTimeMs) || authTimeMs <= 0) {
    return false;
  }
  const ageMs = nowMs - authTimeMs;
  return ageMs >= -STEP_UP_MAX_FUTURE_SKEW_MS && ageMs <= STEP_UP_MAX_AGE_MS;
}

async function verifyStepUpOtpTokenEdge(
  token: unknown,
  cleanEmail: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const otpSecret = (Deno.env.get("PIN_RESET_OTP_SECRET") || "").trim();
  if (!otpSecret || typeof token !== "string") return false;
  const parts = token.trim().split(":");
  if (parts.length !== 2) return false;
  const [expStr, sigHex] = parts;
  if (!/^\d+$/.test(expStr) || !/^[0-9a-fA-F]{64}$/.test(sigHex)) return false;
  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
  const validSig = await verifyHmacCnsa2OrLegacyEdge(
    sigHex,
    `pin_reset:${cleanEmail}:${expStr}`,
    otpSecret,
  );
  if (!validSig) return false;
  // Single-use replay protection via Upstash SET NX when configured
  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  if (hasRedisConfig) {
    const digestBuf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(token.trim()),
    );
    const digestHex = Array.from(new Uint8Array(digestBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const ttlSec = Math.max(1, Math.ceil((expMs - nowMs) / 1000));
    const consumeRes = await upstashPipeline([
      ["SET", `stepup_otp_used:${cleanEmail}:${digestHex}`, "1", "NX", "EX", ttlSec],
    ]).catch(() => null);
    if (!consumeRes || consumeRes[0]?.error || consumeRes[0]?.result !== "OK") {
      return false;
    }
  } else if (
    Boolean(Deno.env.get("DENO_DEPLOYMENT_ID")) ||
    Deno.env.get("ENVIRONMENT") === "production"
  ) {
    // Fail closed in deployed production when Upstash replay store is unconfigured
    return false;
  }
  return true;
}

export async function handleWalletPinStatus(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  try {
    const { user, error: fetchErr, hasLockCols } = await fetchUserForPin(supabase, cleanEmail);
    if (fetchErr) {
      console.error("[WalletPIN] Edge status lookup error:", fetchErr);
      return errorResponse(
        "Unable to check Wallet PIN status right now. Please try again.",
        503,
        { code: "PIN_STATUS_UNAVAILABLE" },
      );
    }
    if (!user) {
      return errorResponse("User profile not found.", 404, { code: "USER_NOT_FOUND" });
    }
    const lock = hasLockCols
      ? computeLockoutFromUserRow(user)
      : await getPinLockoutStatusDb(supabase, cleanEmail);
    if ("serviceUnavailable" in lock && lock.serviceUnavailable) {
      return errorResponse(
        "Unable to check Wallet PIN status right now. Please try again.",
        503,
        { code: "PIN_SERVICE_UNAVAILABLE" },
      );
    }
    const storedPinHash = extractStoredPinHash(user);
    return jsonResponse({
      hasPin: Boolean(storedPinHash),
      isLocked: lock.locked,
      remainingSeconds: lock.secondsLeft,
      attemptsLeft: lock.remainingAttempts,
    });
  } catch (err) {
    console.error("[WalletPIN] Edge status check error:", err);
    return errorResponse(
      "Unable to check Wallet PIN status right now. Please try again.",
      503,
      { code: "PIN_STATUS_UNAVAILABLE" },
    );
  }
}

export async function handleWalletPinAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  action: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const pinAction = String(
    body?.pinAction || body?.subAction || (action === "wallet_pin_action" ? body?.mode : action) || "",
  )
    .trim()
    .toLowerCase();

  // Explicit server-side Wallet re-lock: immediately revokes any active 5-min walletUnlockToken
  // across both Web and Mobile Edge whenever the user hides balance, backgrounds the app, or signs out.
  // Fail closed (503) if the distributed revocation write fails.
  if (pinAction === "lock") {
    const revokedAtMs = Date.now();
    recordLocalWalletRevocationEdge(cleanEmail, revokedAtMs);
    const pipeRes = await upstashPipeline([
      ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(revokedAtMs), "EX", 600],
    ]).catch(() => null);
    if (!Array.isArray(pipeRes) || pipeRes.length === 0 || pipeRes[0]?.error || pipeRes[0]?.result !== "OK") {
      return errorResponse(
        "Unable to lock wallet right now. Please try again.",
        503,
        { code: "PIN_SERVICE_UNAVAILABLE" },
      );
    }
    return jsonResponse({ success: true, locked: true });
  }

  // Eliminate concurrent wrong-PIN PBKDF2 race on `verify` and `change`, and serialize
  // `setup` and `reset` on the same per-user distributed mutex (`lock:pin_verify:<email>`).
  const requiresPinVerifyGuard = pinAction === "verify" || pinAction === "change";
  const requiresPinMutex =
    requiresPinVerifyGuard || pinAction === "setup" || pinAction === "reset";
  let acquiredLock: { token: string; lockKey: string } | null = null;
  if (requiresPinVerifyGuard) {
    const burstGuard = await checkEdgeRateLimit(
      `wallet_pin_attempt:${cleanEmail}`,
      PIN_ATTEMPT_BURST_LIMIT,
      PIN_ATTEMPT_BURST_WINDOW_SECONDS,
    );
    if (!burstGuard.allowed) {
      return errorResponse(
        `Too many PIN verification attempts. Please wait ${burstGuard.retryAfter} second${
          burstGuard.retryAfter === 1 ? "" : "s"
        } before trying again.`,
        429,
        { retryAfter: burstGuard.retryAfter },
      );
    }
  }
  if (requiresPinMutex) {
    const pinLock = await acquirePinVerifyLock(cleanEmail);
    if (!pinLock.acquired) {
      if (pinLock.unavailable) {
        return errorResponse(
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          503,
          { code: "PIN_SERVICE_UNAVAILABLE" },
        );
      }
      return errorResponse(
        "PIN check in progress. Try again.",
        429,
        { code: "PIN_CHECK_IN_PROGRESS", retryAfter: 2 },
      );
    }
    acquiredLock = { token: pinLock.token, lockKey: pinLock.lockKey };
  }

  try {
  // Single DB read returns both PIN hash and lockout columns (eliminates separate lockout RTT)
  const { user, error: fetchErr, hasLockCols } = await fetchUserForPin(supabase, cleanEmail);
  if (fetchErr) {
    return errorResponse(
      "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      503,
      { code: "PIN_SERVICE_UNAVAILABLE" },
    );
  }
  if (!user) {
    return errorResponse("User profile not found.", 404);
  }

  const lock = hasLockCols
    ? computeLockoutFromUserRow(user)
    : { ...(await getPinLockoutStatusDb(supabase, cleanEmail)), hasPendingFailures: true };
  if ("serviceUnavailable" in lock && lock.serviceUnavailable) {
    return errorResponse(
      "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      503,
      { code: "PIN_SERVICE_UNAVAILABLE" },
    );
  }
  if (pinAction !== "setup" && (requiresPinVerifyGuard || pinAction === "reset") && hasLockCols) {
    const redisFailInfo = await readRedisPinFailCountEdge(cleanEmail);
    const mergedAttempts = Math.max(lock.attempts, redisFailInfo.attempts);
    if (!lock.locked && mergedAttempts >= PIN_MAX_FAILED_ATTEMPTS) {
      const secs = Math.max(1, redisFailInfo.ttlSeconds || PIN_LOCKOUT_SECONDS);
      const mins = Math.max(1, Math.ceil(secs / 60));
      return errorResponse(
        `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${mins} minute${
          mins === 1 ? "" : "s"
        }.`,
        429,
        { code: "PIN_LOCKED", retryAfter: secs },
      );
    }
  }
  if (lock.locked && pinAction !== "setup") {
    return errorResponse(
      `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${lock.minsLeft} minute${
        lock.minsLeft === 1 ? "" : "s"
      }.`,
      429,
      { code: "PIN_LOCKED", retryAfter: lock.secondsLeft },
    );
  }

  const existingPinHash = extractStoredPinHash(user);

  if (pinAction === "setup") {
    if (existingPinHash) {
      return errorResponse(
        "Wallet PIN is already configured. Use change or reset instead.",
        409,
      );
    }
    const newPin = String(body?.pin || body?.newPin || "").trim();
    if (!/^\d{4}$/.test(newPin)) {
      return errorResponse("Wallet PIN must be exactly 4 digits.", 400);
    }
    if (isWeakWalletPin(newPin)) {
      return errorResponse(
        "Please choose a stronger 4-digit PIN (avoid common patterns like 0000, 1234, or repeated digits).",
        400,
      );
    }
    if (!hasMasterSecretConfiguredEdge()) {
      console.error("CRITICAL: Missing PII_ENCRYPTION_KEY / AUTH0_SECRET secret on Edge Function during PIN setup.");
      return errorResponse("Something went wrong, please try again.", 503);
    }
    const hashed = await hashAndFormatPin(newPin, cleanEmail);
    const setupUpdatePayload = hasLockCols
      ? { wallet_pin_hash: hashed, wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null }
      : { wallet_pin_hash: hashed };
    const setupBaseQ = supabase
      .from("users")
      .update(setupUpdatePayload)
      .eq("id", user.id);
    const setupGuardedQ =
      typeof setupBaseQ?.is === "function"
        ? setupBaseQ.is("wallet_pin_hash", null)
        : setupBaseQ;
    const { data: setupRows, error: updErr } =
      typeof setupGuardedQ?.select === "function"
        ? await setupGuardedQ.select("id")
        : await setupGuardedQ;

    if (updErr) {
      const errCode = String((updErr as { code?: unknown }).code || "").toUpperCase();
      const errMsg = String(updErr.message || "");
      const isMissingPinHash =
        errCode === "42703" || errCode === "PGRST204"
          ? errMsg.toLowerCase().includes("wallet_pin_hash")
          : /column .*wallet_pin_hash.* does not exist|could not find.*wallet_pin_hash/i.test(errMsg);
      if (isMissingPinHash) {
        let fbQ = supabase.from("users").update({ passphrase: hashed }).eq("id", user.id);
        const expectedPass =
          typeof user.passphrase === "string" ? user.passphrase : null;
        if (expectedPass && typeof fbQ?.eq === "function") {
          fbQ = fbQ.eq("passphrase", expectedPass);
        } else if (typeof fbQ?.is === "function") {
          fbQ = fbQ.is("passphrase", null);
        }
        const fbRes =
          typeof fbQ?.select === "function" ? await fbQ.select("id") : await fbQ;
        if (fbRes?.error) {
          return errorResponse("Failed to save Wallet PIN.", 500);
        }
        if (Array.isArray(fbRes?.data) && fbRes.data.length === 0) {
          return errorResponse(
            "Wallet PIN is already configured. Use change or reset instead.",
            409,
          );
        }
      } else {
        return errorResponse("Failed to save Wallet PIN.", 500);
      }
    } else if (Array.isArray(setupRows) && setupRows.length === 0) {
      return errorResponse(
        "Wallet PIN is already configured. Use change or reset instead.",
        409,
      );
    }
    if (!hasLockCols || lock.hasPendingFailures) {
      await recordPinAttemptDb(supabase, cleanEmail, true);
    }
    await evictWebProfileCacheEdge(cleanEmail);
    void Promise.resolve(
      supabase.rpc("record_user_security_event_atomic", {
        p_email: cleanEmail,
        p_event_type: "pin_created",
        p_device_id_hash: null,
        p_device_name: req?.headers?.get?.("x-device-name")?.slice(0, 80) || null,
        p_approx_location: req?.headers?.get?.("cf-ipcity")?.slice(0, 80) || null,
        p_client_type: ["ios", "android", "web"].includes(String(req?.headers?.get?.("x-client-platform") || "").toLowerCase())
          ? String(req?.headers?.get?.("x-client-platform")).toLowerCase()
          : null,
        p_metadata: {},
      }),
    ).catch(() => {});
    const walletUnlockToken = await mintWalletUnlockTokenEdge(cleanEmail, hashed);
    return jsonResponse({
      success: true,
      hasPin: true,
      verified: true,
      walletUnlockToken,
      message: "Wallet PIN created.",
    });
  }

  if (pinAction === "verify") {
    if (!existingPinHash) {
      return jsonResponse({ error: "PIN_NOT_SET", hasPin: false, message: "Please set up your 4-digit Wallet PIN first." }, 400);
    }
    const pin = String(body?.pin || "").trim();
    if (!/^\d{4}$/.test(pin)) {
      return errorResponse("Valid 4-digit PIN is required.", 400);
    }
    if (
      (existingPinHash.startsWith("pin:v2:") || existingPinHash.startsWith("pin:v1:")) &&
      !hasMasterSecretConfiguredEdge()
    ) {
      console.error("CRITICAL: Missing PII_ENCRYPTION_KEY / AUTH0_SECRET secret on Edge Function during PIN verify.");
      await emitWalletPinDiagnosticEdge("config_error", existingPinHash);
      return errorResponse("Can't check your PIN right now. Please try again.", 503, {
        code: "PIN_CONFIG_ERROR",
      });
    }
    const verifyRes = await verifyWalletPinDetailedEdge(pin, cleanEmail, existingPinHash);
    if (verifyRes.configError || verifyRes.matchedKid === false) {
      return errorResponse(
        verifyRes.matchedKid === false
          ? "Can't verify your PIN. Try again or use Forgot PIN?"
          : "Can't check your PIN right now. Please try again.",
        503,
        { code: "PIN_CONFIG_ERROR" },
      );
    }
    if (!verifyRes.valid && verifyRes.legacyFormat === "hash:v1") {
      return errorResponse(
        "Please reset your old PIN to continue.",
        403,
        { code: "PIN_RESET_REQUIRED" },
      );
    }
    if (!verifyRes.valid) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false, "wallet_pin_fail", {
        ip: extractPinClientIpEdge(req),
        path: "user-action:wallet_pin_verify",
      });
      if (nextLock.serviceUnavailable) {
        return errorResponse(
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          503,
          { code: "PIN_SERVICE_UNAVAILABLE" },
        );
      }
      if (nextLock.locked) {
        return errorResponse(
          `Too many wrong PIN attempts. Wallet temporarily locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { code: "PIN_LOCKED", retryAfter: nextLock.secondsLeft },
        );
      }
      return errorResponse(
        `Incorrect Wallet PIN (${nextLock.remainingAttempts} attempt${
          nextLock.remainingAttempts === 1 ? "" : "s"
        } left before 45-min lockout).`,
        401,
        { code: "INVALID_PIN", attemptsLeft: nextLock.remainingAttempts },
      );
    }
    if (lock.hasPendingFailures) {
      await recordPinAttemptDb(supabase, cleanEmail, true);
    }
    let effectiveHashForToken = existingPinHash;
    const directPinHash =
      typeof user.wallet_pin_hash === "string" ? user.wallet_pin_hash.trim() : "";
    if (verifyRes.needsUpgrade && hasMasterSecretConfiguredEdge() && directPinHash) {
      try {
        const upgradedHash = await hashAndFormatPin(pin, cleanEmail);
        const baseQ = supabase
          .from("users")
          .update({ wallet_pin_hash: upgradedHash })
          .eq("id", user.id);
        const guardedQ =
          typeof baseQ?.eq === "function"
            ? baseQ.eq("wallet_pin_hash", directPinHash)
            : baseQ;
        const { data: upgradedRows, error: upgradeErr } =
          typeof guardedQ?.select === "function"
            ? await guardedQ.select("id")
            : await guardedQ;
        if (!upgradeErr && (!Array.isArray(upgradedRows) || upgradedRows.length > 0)) {
          effectiveHashForToken = upgradedHash;
          await evictWebProfileCacheEdge(cleanEmail);
        }
      } catch {
        // Non-blocking transparent upgrade from legacy/fallback secret to primary pin:v2:
      }
    }
    const walletUnlockToken = await mintWalletUnlockTokenEdge(cleanEmail, effectiveHashForToken);
    return jsonResponse({
      success: true,
      valid: true,
      verified: true,
      hasPin: true,
      walletUnlockToken,
    });
  }

  if (pinAction === "change") {
    if (!existingPinHash) {
      return errorResponse("No existing Wallet PIN configured. Use setup first.", 400);
    }
    const currentPin = String(body?.currentPin || body?.oldPin || "").trim();
    const newPin = String(body?.newPin || "").trim();
    const confirmPin = String(body?.confirmPin ?? newPin).trim();
    if (!/^\d{4}$/.test(currentPin) || !/^\d{4}$/.test(newPin)) {
      return errorResponse("Both current and new 4-digit PINs are required.", 400);
    }
    if (newPin !== confirmPin) {
      return errorResponse("New PIN and confirmation PIN do not match.", 400);
    }
    if (isWeakWalletPin(newPin)) {
      return errorResponse(
        "Please choose a stronger 4-digit PIN (avoid common patterns like 0000, 1234, or repeated digits).",
        400,
      );
    }
    if (!hasMasterSecretConfiguredEdge()) {
      console.error("CRITICAL: Missing PII_ENCRYPTION_KEY / AUTH0_SECRET secret on Edge Function during PIN change.");
      await emitWalletPinDiagnosticEdge("config_error", existingPinHash);
      return errorResponse("Can't check your PIN right now. Please try again.", 503, {
        code: "PIN_CONFIG_ERROR",
      });
    }
    const currentVerify = await verifyWalletPinDetailedEdge(currentPin, cleanEmail, existingPinHash);
    if (currentVerify.configError || currentVerify.matchedKid === false) {
      return errorResponse(
        currentVerify.matchedKid === false
          ? "Can't verify your PIN. Try again or use Forgot PIN?"
          : "Can't check your PIN right now. Please try again.",
        503,
        { code: "PIN_CONFIG_ERROR" },
      );
    }
    if (!currentVerify.valid && currentVerify.legacyFormat === "hash:v1") {
      return errorResponse(
        "Please reset your old PIN to continue.",
        403,
        { code: "PIN_RESET_REQUIRED" },
      );
    }
    if (!currentVerify.valid) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false, "wallet_pin_fail", {
        ip: extractPinClientIpEdge(req),
        path: "user-action:wallet_pin_change",
      });
      if (nextLock.serviceUnavailable) {
        return errorResponse(
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          503,
          { code: "PIN_SERVICE_UNAVAILABLE" },
        );
      }
      if (nextLock.locked) {
        return errorResponse(
          `Too many wrong PIN attempts. Wallet locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { code: "PIN_LOCKED", retryAfter: nextLock.secondsLeft },
        );
      }
      return errorResponse(
        `Current Wallet PIN is incorrect (${nextLock.remainingAttempts} attempts left).`,
        401,
        { code: "INVALID_PIN", attemptsLeft: nextLock.remainingAttempts },
      );
    }

    const hashed = await hashAndFormatPin(newPin, cleanEmail);
    const securityHoldUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const changeRes = await resetWalletPinEdge(
      supabase,
      String(user.id),
      cleanEmail,
      hashed,
      securityHoldUntil,
    );
    if (!changeRes.ok) {
      return errorResponse("Failed to update Wallet PIN.", 500);
    }

    await Promise.all([
      syncResetSecurityHoldAndClearRedis(cleanEmail, securityHoldUntil),
      (async () => {
        const notifUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
        await supabase.from("notifications").insert({
          user_email: cleanEmail,
          ...(notifUserId ? { user_id: notifUserId } : {}),
          title: "Security Alert: Wallet PIN Changed",
          message:
            "Your 4-digit Wallet PIN was recently changed. For your protection, withdrawals, outgoing and incoming transfers, and wallet payments are temporarily placed on a 24-hour security hold.",
          read: false,
        });
      })().catch(() => {}),
      Promise.resolve(
        supabase.rpc("record_user_security_event_atomic", {
          p_email: cleanEmail,
          p_event_type: "pin_changed",
          p_device_id_hash: null,
          p_device_name: req?.headers?.get?.("x-device-name")?.slice(0, 80) || null,
          p_approx_location: req?.headers?.get?.("cf-ipcity")?.slice(0, 80) || null,
          p_client_type: ["ios", "android", "web"].includes(String(req?.headers?.get?.("x-client-platform") || "").toLowerCase())
            ? String(req?.headers?.get?.("x-client-platform")).toLowerCase()
            : null,
          p_metadata: {},
        }),
      ).catch(() => {}),
    ]);

    return jsonResponse({
      success: true,
      hasPin: true,
      verified: true,
      securityHoldUntil,
      message:
        "Wallet PIN updated successfully. A 24-hour security hold applies to transfers, payments, and withdrawals.",
    });
  }

  if (pinAction === "reset") {
    const resetRl = await checkEdgeRateLimit(`wallet_pin_reset_rl:${cleanEmail}`, 5, 900);
    if (!resetRl.allowed) {
      return errorResponse(
        `Too many Wallet PIN reset attempts. Please wait ${resetRl.retryAfter} second${
          resetRl.retryAfter === 1 ? "" : "s"
        } before trying again.`,
        429,
        { retryAfter: resetRl.retryAfter },
      );
    }

    // Strict step-up auth (fail-closed, Web parity): require either recent interactive re-authentication
    // (verified `auth_time` within 5 minutes — NEVER fall back to JWT `iat`) or an HMAC-SHA-256
    // verified `stepUpOtpToken` signed with PIN_RESET_OTP_SECRET. Never trust unverified body.stepUpOtp strings.
    const nowMs = Date.now();
    const authTimeMs = getStepUpAuthTimeMs(req);
    let stepUpVerified = isStepUpAuthTimeFresh(authTimeMs, nowMs);
    if (!stepUpVerified) {
      stepUpVerified = await verifyStepUpOtpTokenEdge(body?.stepUpOtpToken, cleanEmail, nowMs);
    }
    if (!stepUpVerified) {
      return errorResponse(
        "Recent re-authentication required. Please sign in again (within the last 5 minutes) to reset your Wallet PIN.",
        403,
        {
          code: "STEP_UP_AUTH_REQUIRED",
          reauthUrl: STEP_UP_REAUTH_URL,
        },
      );
    }

    const newPin = String(body?.newPin || body?.pin || "").trim();
    const confirmPin = String(body?.confirmPin ?? newPin).trim();
    if (!/^\d{4}$/.test(newPin)) {
      return errorResponse("New Wallet PIN must be exactly 4 digits.", 400);
    }
    if (newPin !== confirmPin) {
      return errorResponse("New PIN and confirmation PIN do not match.", 400);
    }
    if (isWeakWalletPin(newPin)) {
      return errorResponse(
        "Please choose a stronger 4-digit PIN (avoid common patterns like 0000, 1234, or repeated digits).",
        400,
      );
    }

    const confirmEmail = String(body?.confirmEmail || "").toLowerCase().trim();
    if (!confirmEmail || confirmEmail !== cleanEmail) {
      const nextLock = await persistResetFailLockout(supabase, cleanEmail, req);
      if (nextLock.serviceUnavailable) {
        return errorResponse(
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          503,
          { code: "PIN_SERVICE_UNAVAILABLE" },
        );
      }
      if (nextLock.locked) {
        return errorResponse(
          `Too many failed PIN reset attempts. Locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { code: "PIN_LOCKED", retryAfter: nextLock.secondsLeft },
        );
      }
      return errorResponse(
        "Email verification failed. Please enter your exact registered account email address.",
        403,
        {
          attemptsLeft: nextLock.remainingAttempts,
        },
      );
    }

    if (!hasMasterSecretConfiguredEdge()) {
      console.error("CRITICAL: Missing PII_ENCRYPTION_KEY / AUTH0_SECRET secret on Edge Function during PIN reset.");
      await emitWalletPinDiagnosticEdge("config_error", existingPinHash);
      return errorResponse("Can't check your PIN right now. Please try again.", 503, {
        code: "PIN_CONFIG_ERROR",
      });
    }
    const hashed = await hashAndFormatPin(newPin, cleanEmail);
    const securityHoldUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const resetRes = await resetWalletPinEdge(
      supabase,
      String(user.id),
      cleanEmail,
      hashed,
      securityHoldUntil,
    );
    if (!resetRes.ok) {
      return errorResponse("Failed to reset Wallet PIN.", 500);
    }

    await Promise.all([
      syncResetSecurityHoldAndClearRedis(cleanEmail, securityHoldUntil),
      (async () => {
        const notifUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
        await supabase.from("notifications").insert({
          user_email: cleanEmail,
          ...(notifUserId ? { user_id: notifUserId } : {}),
          title: "Security Alert: Wallet PIN Reset",
          message:
            "Your 4-digit Wallet PIN was recently reset after verifying your registered account email. For your protection, withdrawals, outgoing and incoming transfers, and wallet payments are temporarily placed on a 24-hour security hold.",
          read: false,
        });
      })().catch(() => {}),
      Promise.resolve(
        supabase.rpc("record_user_security_event_atomic", {
          p_email: cleanEmail,
          p_event_type: "pin_reset",
          p_device_id_hash: null,
          p_device_name: req?.headers?.get?.("x-device-name")?.slice(0, 80) || null,
          p_approx_location: req?.headers?.get?.("cf-ipcity")?.slice(0, 80) || null,
          p_client_type: ["ios", "android", "web"].includes(String(req?.headers?.get?.("x-client-platform") || "").toLowerCase())
            ? String(req?.headers?.get?.("x-client-platform")).toLowerCase()
            : null,
          p_metadata: {},
        }),
      ).catch(() => {}),
    ]);

    return jsonResponse({
      success: true,
      hasPin: true,
      verified: true,
      securityHoldUntil,
      message:
        "Wallet PIN reset. 24-hour hold on transfers, payments, and withdrawals.",
    });
  }

  return errorResponse("Unsupported wallet PIN sub-action.", 400);
  } finally {
    if (acquiredLock) {
      await releasePinVerifyLock(cleanEmail, acquiredLock.token, acquiredLock.lockKey);
    }
  }
}
