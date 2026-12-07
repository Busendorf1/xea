import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { hasMasterSecretConfiguredEdge, verifyWalletPinEdge } from "../_shared/crypto.ts";
import {
  getPinLockoutStatusDb,
  hashAndFormatPin,
  isWeakWalletPin,
  mintWalletUnlockTokenEdge,
  PIN_LOCKOUT_MINUTES,
  PIN_MAX_FAILED_ATTEMPTS,
  recordPinAttemptDb,
  resetWalletPinEdge,
} from "../_shared/walletPin.ts";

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
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return;
  try {
    await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        ["SET", `security:hold:${emailLower}`, holdUntilIso, "EX", 86400],
        ["DEL", `wallet_pin_fail:${emailLower}`, `wallet_pin_reset_fail:${emailLower}`],
      ]),
    });
  } catch {
    // Best-effort cache sync; DB users.security_hold_until is authoritative
  }
}

async function persistResetFailLockout(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
) {
  // Persist lockout in Postgres via recordPinAttemptDb (users.wallet_pin_failed_attempts / locked_until)
  // and mirror wallet_pin_reset_fail bucket to Upstash REST if configured.
  const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (url && token) {
    const bucketKey = `wallet_pin_reset_fail:${cleanEmail}`;
    await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        ["INCR", bucketKey],
        ["EXPIRE", bucketKey, PIN_LOCKOUT_MINUTES * 60],
      ]),
    }).catch(() => {});
  }
  return nextLock;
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
): Promise<Response> {
  const pinAction = String(
    body?.pinAction || body?.subAction || (action === "wallet_pin_action" ? body?.mode : action) || "",
  )
    .trim()
    .toLowerCase();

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
    const ok = await verifyWalletPinEdge(pin, cleanEmail, existingPinHash);
    if (!ok) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
      if (nextLock.locked) {
        return errorResponse(
          `Too many wrong PIN attempts. Wallet temporarily locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { retryAfter: nextLock.secondsLeft },
        );
      }
      return errorResponse(
        `Incorrect Wallet PIN (${nextLock.remainingAttempts} attempt${
          nextLock.remainingAttempts === 1 ? "" : "s"
        } left before 45-min lockout).`,
        401,
        { attemptsLeft: nextLock.remainingAttempts },
      );
    }
    if (lock.hasPendingFailures) {
      await recordPinAttemptDb(supabase, cleanEmail, true);
    }
    const walletUnlockToken = await mintWalletUnlockTokenEdge(cleanEmail, existingPinHash);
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
    const ok = await verifyWalletPinEdge(currentPin, cleanEmail, existingPinHash);
    if (!ok) {
      const nextLock = await recordPinAttemptDb(supabase, cleanEmail, false);
      if (nextLock.locked) {
        return errorResponse(
          `Too many wrong PIN attempts. Wallet locked for ${PIN_LOCKOUT_MINUTES} minutes.`,
          429,
          { retryAfter: nextLock.secondsLeft },
        );
      }
      return errorResponse(
        `Current Wallet PIN is incorrect (${nextLock.remainingAttempts} attempts left).`,
        401,
        { attemptsLeft: nextLock.remainingAttempts },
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
            "Your 4-digit Wallet PIN was recently changed. For your protection, transfers, payments, and withdrawals are temporarily placed on a 24-hour security hold.",
          is_read: false,
          read: false,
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
            "Your 4-digit Wallet PIN was recently reset after verifying your registered account email. For your protection, transfers, payments, and withdrawals are temporarily placed on a 24-hour security hold.",
          is_read: false,
          read: false,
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
}
