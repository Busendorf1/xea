import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { hasMasterSecretConfiguredEdge, verifyWalletPinDetailedEdge } from "../_shared/crypto.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  getPinLockoutStatusDb,
  hashAndFormatPin,
  isWeakWalletPin,
  mintWalletUnlockTokenEdge,
  PIN_LOCKOUT_MINUTES,
  PIN_MAX_FAILED_ATTEMPTS,
  recordLocalWalletRevocationEdge,
  recordPinAttemptDb,
  resetWalletPinEdge,
} from "../_shared/walletPin.ts";

const PIN_ATTEMPT_BURST_LIMIT = PIN_MAX_FAILED_ATTEMPTS;
const PIN_ATTEMPT_BURST_WINDOW_SECONDS = 60;
const PIN_VERIFY_MUTEX_TTL_SECONDS = 15;
const MAX_LOCAL_PIN_LOCKS = 2000;
const activeLocalPinLocks = new Map<string, { token: string; expiresAt: number }>();

async function acquirePinVerifyLock(
  cleanEmail: string,
): Promise<{ acquired: true; token: string; lockKey: string } | { acquired: false; unavailable?: boolean }> {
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

  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const token = crypto.randomUUID();
  const lockKey = `lock:wallet_pin:${cleanEmail}`;
  activeLocalPinLocks.set(cleanEmail, {
    token,
    expiresAt: now + PIN_VERIFY_MUTEX_TTL_SECONDS * 1000,
  });

  const pipeRes = await upstashPipeline([
    ["SET", lockKey, token, "NX", "EX", PIN_VERIFY_MUTEX_TTL_SECONDS],
  ]);

  if (pipeRes === null || pipeRes[0]?.error) {
    if (hasRedisConfig) {
      if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
        activeLocalPinLocks.delete(cleanEmail);
      }
      return { acquired: false, unavailable: true };
    }
  } else if (pipeRes[0]?.result !== "OK") {
    if (activeLocalPinLocks.get(cleanEmail)?.token === token) {
      activeLocalPinLocks.delete(cleanEmail);
    }
    return { acquired: false };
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
  if (
    !primary.error ||
    (!String(primary.error.message || "").includes("wallet_pin_failed_attempts") &&
      !String(primary.error.message || "").includes("wallet_pin_locked_until"))
  ) {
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

async function syncResetSecurityHoldAndClearRedis(emailLower: string, holdUntilIso: string) {
  await upstashPipeline(
    [
      ["SET", `security:hold:${emailLower}`, holdUntilIso, "EX", 86400],
      ["DEL", `wallet_pin_fail:${emailLower}`, `wallet_pin_reset_fail:${emailLower}`],
    ],
    2000,
  ).catch(() => null);
}

async function persistResetFailLockout(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
) {
  // Persist lockout in Postgres via recordPinAttemptDb (users.wallet_pin_failed_attempts / locked_until)
  // and mirror wallet_pin_reset_fail bucket to Upstash REST if configured.
  const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
  const bucketKey = `wallet_pin_reset_fail:${cleanEmail}`;
  await upstashPipeline(
    [
      ["INCR", bucketKey],
      ["EXPIRE", bucketKey, PIN_LOCKOUT_MINUTES * 60],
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
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const claims = JSON.parse(atob(padded));
    const authTime = Number(claims?.auth_time ?? claims?.iat ?? NaN);
    return Number.isFinite(authTime) && authTime > 0 ? authTime * 1000 : null;
  } catch {
    return null;
  }
}

export async function handleWalletPinStatus(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const { user, hasLockCols } = await fetchUserForPin(supabase, cleanEmail);
  const lock = hasLockCols
    ? computeLockoutFromUserRow(user)
    : await getPinLockoutStatusDb(supabase, cleanEmail);
  const storedPinHash = extractStoredPinHash(user);
  return jsonResponse({
    hasPin: Boolean(storedPinHash),
    isLocked: lock.locked,
    remainingSeconds: lock.secondsLeft,
    attemptsLeft: lock.remainingAttempts,
  });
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
  if (pinAction === "lock") {
    const revokedAtMs = Date.now();
    recordLocalWalletRevocationEdge(cleanEmail, revokedAtMs);
    await upstashPipeline([
      ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(revokedAtMs), "EX", 600],
    ]).catch(() => null);
    return jsonResponse({ success: true, locked: true });
  }

  // Eliminate concurrent wrong-PIN PBKDF2 race on `verify` and `change`:
  // enforce an atomic per-user burst cap (max 5 attempts / 60s) AND a short
  // per-user distributed mutex BEFORE reading lockout state or calling verifyWalletPinEdge.
  const requiresPinVerifyGuard = pinAction === "verify" || pinAction === "change";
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

    const pinLock = await acquirePinVerifyLock(cleanEmail);
    if (!pinLock.acquired) {
      if (pinLock.unavailable) {
        return errorResponse(
          "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          503,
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
  if (fetchErr || !user) {
    return errorResponse("User profile not found.", 404);
  }

  const lock = hasLockCols
    ? computeLockoutFromUserRow(user)
    : { ...(await getPinLockoutStatusDb(supabase, cleanEmail)), hasPendingFailures: true };
  if (lock.locked && pinAction !== "setup") {
    return errorResponse(
      `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${lock.minsLeft} minute${
        lock.minsLeft === 1 ? "" : "s"
      }.`,
      429,
      { retryAfter: lock.secondsLeft },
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
    const { error: updErr } = await supabase
      .from("users")
      .update(setupUpdatePayload)
      .eq("id", user.id);

    if (updErr) {
      if (String(updErr.message || "").includes("wallet_pin_hash")) {
        await supabase.from("users").update({ passphrase: hashed }).eq("id", user.id);
      } else {
        return errorResponse("Failed to save Wallet PIN.", 500);
      }
    }
    if (!hasLockCols || lock.hasPendingFailures) {
      await recordPinAttemptDb(supabase, cleanEmail, true);
    }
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
      return errorResponse("Something went wrong, please try again.", 503);
    }
    const verifyRes = await verifyWalletPinDetailedEdge(pin, cleanEmail, existingPinHash);
    if (verifyRes.configError) {
      return errorResponse("Something went wrong, please try again.", 503, {
        code: "PIN_CONFIG_ERROR",
      });
    }
    if (!verifyRes.valid) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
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
      return errorResponse("Something went wrong, please try again.", 503);
    }
    const currentVerify = await verifyWalletPinDetailedEdge(currentPin, cleanEmail, existingPinHash);
    if (currentVerify.configError) {
      return errorResponse("Something went wrong, please try again.", 503, {
        code: "PIN_CONFIG_ERROR",
      });
    }
    if (!currentVerify.valid) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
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
      Promise.resolve(
        supabase.from("notifications").insert({
          user_email: cleanEmail,
          title: "Security Alert: Wallet PIN Changed",
          message:
            "Your 4-digit Wallet PIN was recently changed. For your protection, withdrawals, outgoing and incoming transfers, and wallet payments are temporarily placed on a 24-hour security hold.",
          read: false,
        }),
      ).catch(() => {}),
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

    // Step-up auth parity: require recent re-authentication (auth_time / iat within 5m) when configured or present
    const requireStepUp =
      (Deno.env.get("PIN_RESET_REQUIRE_STEP_UP") || "").trim().toLowerCase() === "true";
    const authTimeMs = getStepUpAuthTimeMs(req);
    const hasStepUpOtp = typeof body?.stepUpOtp === "string" && body.stepUpOtp.trim().length >= 6;
    if (requireStepUp && !hasStepUpOtp && (!authTimeMs || Date.now() - authTimeMs > 5 * 60 * 1000)) {
      return errorResponse(
        "Please sign in again to verify your identity before resetting your Wallet PIN.",
        401,
        { code: "STEP_UP_REQUIRED" },
      );
    }
    if (authTimeMs !== null && Date.now() - authTimeMs > 15 * 60 * 1000 && !hasStepUpOtp) {
      return errorResponse(
        "Your session is too old for a sensitive PIN reset. Please sign in again and retry.",
        401,
        { code: "STEP_UP_REQUIRED" },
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
      const nextLock = await persistResetFailLockout(supabase, cleanEmail);
      if (nextLock.locked) {
        return errorResponse(
          `Too many failed PIN reset attempts. Locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { retryAfter: nextLock.secondsLeft },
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
      return errorResponse("Something went wrong, please try again.", 503);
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
      Promise.resolve(
        supabase.from("notifications").insert({
          user_email: cleanEmail,
          title: "Security Alert: Wallet PIN Reset",
          message:
            "Your 4-digit Wallet PIN was recently reset after verifying your registered account email. For your protection, withdrawals, outgoing and incoming transfers, and wallet payments are temporarily placed on a 24-hour security hold.",
          read: false,
        }),
      ).catch(() => {}),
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
        "Wallet PIN reset successfully. A 24-hour security hold applies to transfers, payments, and withdrawals.",
    });
  }

  return errorResponse("Unsupported wallet PIN sub-action.", 400);
  } finally {
    if (acquiredLock) {
      await releasePinVerifyLock(cleanEmail, acquiredLock.token, acquiredLock.lockKey);
    }
  }
}
