import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit, getClientIp } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import {
  hashWalletPinAsync,
  verifyWalletPinAsync,
} from "@/lib/security/piiCrypto";
import {
  getPinAttemptBucket,
  getPinResetAttemptBucket,
  getPinLockoutStatus,
  recordFailedPinAttempt,
  clearFailedPinAttempts,
  resolveStoredWalletPinHash,
  isWeakWalletPin,
} from "@/lib/security/walletPinHelper";

export const dynamic = "force-dynamic";

const SECURITY_HOLD_SECONDS = 24 * 60 * 60; // 24 hours

function formatTryAgainMins(mins: number): string {
  const safeMins = Math.max(1, Math.ceil(mins));
  return `${safeMins} min${safeMins === 1 ? "" : "s"}`;
}

// Circuit-breaker timestamp if `wallet_pin_hash` column is not yet present in DB
let walletPinColumnMissingUntil = 0;

async function ensurePinAttemptResetForEpoch(emailLower: string, pinBucket: string, resetBucket: string) {
  if (!isRedisReady()) return;
  try {
    const markerKey = `wallet_pin_attempts_cleared_20261203:${emailLower}`;
    const alreadyCleared = await redisConnection.get(markerKey).catch(() => null);
    if (!alreadyCleared) {
      await clearFailedPinAttempts(pinBucket).catch(() => {});
      await clearFailedPinAttempts(resetBucket).catch(() => {});
      await redisConnection.set(markerKey, "1", "EX", 30 * 24 * 60 * 60).catch(() => {});
    }
  } catch {
    // Non-blocking reset epoch check
  }
}

async function precheckPinBucketsPipelined(
  emailLower: string,
  pinBucket: string,
  resetBucket: string,
  activeBucket: string | null
): Promise<{ locked: boolean; secondsLeft: number; minsLeft: number }> {
  if (!isRedisReady()) {
    return { locked: false, secondsLeft: 0, minsLeft: 0 };
  }
  const markerKey = `wallet_pin_attempts_cleared_20261203:${emailLower}`;
  const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
  if (pipe && typeof (pipe as any).get === "function" && typeof (pipe as any).exec === "function") {
    try {
      pipe.get(markerKey);
      if (activeBucket) {
        pipe.get(activeBucket);
        pipe.ttl(activeBucket);
      }
      const res = await pipe.exec().catch(() => null);
      if (Array.isArray(res)) {
        const alreadyCleared = res[0]?.[1];
        if (!alreadyCleared) {
          await clearFailedPinAttempts(pinBucket).catch(() => {});
          await clearFailedPinAttempts(resetBucket).catch(() => {});
          await redisConnection.set(markerKey, "1", "EX", 30 * 24 * 60 * 60).catch(() => {});
          return { locked: false, secondsLeft: 0, minsLeft: 0 };
        }
        if (activeBucket) {
          const count = Number(res[1]?.[1] || 0);
          if (count >= 5) {
            const ttl = Number(res[2]?.[1] || 0);
            const secondsLeft = ttl > 0 ? ttl : 45 * 60;
            return {
              locked: true,
              secondsLeft,
              minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
            };
          }
        }
        return { locked: false, secondsLeft: 0, minsLeft: 0 };
      }
    } catch {}
  }

  await ensurePinAttemptResetForEpoch(emailLower, pinBucket, resetBucket);
  if (activeBucket) {
    return getPinLockoutStatus(activeBucket);
  }
  return { locked: false, secondsLeft: 0, minsLeft: 0 };
}

async function fetchUserForPin(emailLower: string): Promise<{
  user: Record<string, any> | null;
  usePassphraseFallback: boolean;
  error: any;
}> {
  const skipDedicatedCol = Date.now() < walletPinColumnMissingUntil;

  if (!skipDedicatedCol) {
    const { data, error } = await supabaseAdmin
      .from("users")
      .select("id, email, phone, username, passphrase, wallet_pin_hash, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", emailLower)
      .maybeSingle();

    if (!error) {
      return { user: data, usePassphraseFallback: false, error: null };
    }

    if (
      error.code === "42703" ||
      String(error.message || "").includes("wallet_pin_hash") ||
      String(error.message || "").includes("wallet_pin_")
    ) {
      if (String(error.message || "").includes("wallet_pin_hash")) {
        walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
      } else {
        const { data: basicData, error: basicErr } = await supabaseAdmin
          .from("users")
          .select("id, email, phone, username, passphrase, wallet_pin_hash")
          .eq("email", emailLower)
          .maybeSingle();
        if (!basicErr) {
          return { user: basicData, usePassphraseFallback: false, error: null };
        }
        if (basicErr.code === "42703" || String(basicErr.message || "").includes("wallet_pin_hash")) {
          walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
        } else {
          return { user: null, usePassphraseFallback: false, error: basicErr };
        }
      }
    } else {
      return { user: null, usePassphraseFallback: false, error };
    }
  }

  // Seamless zero-downtime fallback using `passphrase` column (`pin:v1:...`)
  const { data: fbData, error: fbErr } = await supabaseAdmin
    .from("users")
    .select("id, email, phone, username, passphrase")
    .eq("email", emailLower)
    .maybeSingle();

  return { user: fbData, usePassphraseFallback: true, error: fbErr };
}

async function saveUserPinHash(
  userId: string,
  hashedPin: string,
  usePassphraseFallback: boolean
): Promise<{ error: any }> {
  if (!usePassphraseFallback) {
    const { error } = await supabaseAdmin
      .from("users")
      .update({ wallet_pin_hash: hashedPin })
      .eq("id", userId);

    if (!error) return { error: null };

    if (error.code === "42703" || String(error.message || "").includes("wallet_pin_hash")) {
      walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
    } else {
      return { error };
    }
  }

  const { error: fbErr } = await supabaseAdmin
    .from("users")
    .update({ passphrase: hashedPin })
    .eq("id", userId);

  return { error: fbErr };
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const emailLower = email.toLowerCase().trim();

    // Per-user + IP rate limiting to prevent PIN brute-forcing and reset flooding
    const ip = getClientIp(req);
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifier: `${emailLower}:${ip}`,
      identifierPrefix: "wallet_pin_status",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many Wallet PIN requests. Please wait a minute and try again." },
        { status: 429 }
      );
    }

    const { user, error } = await fetchUserForPin(emailLower);
    if (error) {
      return NextResponse.json({ hasPin: false });
    }

    const storedPinHash = resolveStoredWalletPinHash(user);
    return NextResponse.json({ hasPin: Boolean(storedPinHash) });
  } catch {
    return NextResponse.json({ hasPin: false });
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const emailLower = email.toLowerCase().trim();

    // Per-user + IP rate limiting to prevent PIN brute-forcing and reset flooding
    const ip = getClientIp(req);
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: `${emailLower}:${ip}`,
      identifierPrefix: "wallet_pin_action",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many Wallet PIN requests. Please wait a minute and try again." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").trim().toLowerCase();

    // User-scoped lockout buckets (prevents X-Forwarded-For spoofing bypass & syncs with wallet transactions)
    const pinAttemptBucket = getPinAttemptBucket(emailLower);
    const resetAttemptBucket = getPinResetAttemptBucket(emailLower);
    const activeLockBucket =
      action === "verify" || action === "change"
        ? pinAttemptBucket
        : action === "reset"
        ? resetAttemptBucket
        : null;

    const precheckLock = await precheckPinBucketsPipelined(
      emailLower,
      pinAttemptBucket,
      resetAttemptBucket,
      activeLockBucket
    );
    if (precheckLock.locked) {
      return NextResponse.json(
        {
          error:
            action === "reset"
              ? `Too many failed reset attempts. Try again in ${formatTryAgainMins(precheckLock.minsLeft)}.`
              : `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(precheckLock.minsLeft)}.`,
          retryAfter: precheckLock.secondsLeft,
          retryAfterMinutes: precheckLock.minsLeft,
        },
        { status: 429 }
      );
    }

    const { user, usePassphraseFallback, error: fetchErr } = await fetchUserForPin(emailLower);

    if (fetchErr) {
      console.error("[WalletPIN] Profile lookup error:", fetchErr);
      return NextResponse.json(
        { error: "Try again later" },
        { status: 500 }
      );
    }

    if (!user) {
      return NextResponse.json({ error: "User profile not found" }, { status: 404 });
    }

    if (activeLockBucket) {
      const hasDbLockCols =
        "wallet_pin_locked_until" in user || "wallet_pin_failed_attempts" in user;
      const dbLockStatus = await getPinLockoutStatus(
        activeLockBucket,
        hasDbLockCols
          ? {
              wallet_pin_locked_until: user.wallet_pin_locked_until,
              wallet_pin_failed_attempts: user.wallet_pin_failed_attempts,
            }
          : undefined
      );
      if (dbLockStatus.locked) {
        return NextResponse.json(
          {
            error:
              action === "reset"
                ? `Too many failed reset attempts. Try again in ${formatTryAgainMins(dbLockStatus.minsLeft)}.`
                : `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(dbLockStatus.minsLeft)}.`,
            retryAfter: dbLockStatus.secondsLeft,
            retryAfterMinutes: dbLockStatus.minsLeft,
          },
          { status: 429 }
        );
      }
    }

    const storedPinHash = resolveStoredWalletPinHash(user) || "";
    const hasExistingPin = Boolean(storedPinHash);

    // -------------------------------------------------------------------------
    // 1. INITIAL PIN SETUP (First time user clicks the Eye icon)
    // -------------------------------------------------------------------------
    if (action === "setup") {
      if (hasExistingPin) {
        return NextResponse.json(
          { error: "A Wallet PIN is already set for this account. Please enter your PIN or use 'Forgot PIN?'." },
          { status: 400 }
        );
      }

      const pin = String(body?.pin || "").trim();
      const confirmPin = String(body?.confirmPin ?? pin).trim();

      if (!/^\d{4}$/.test(pin)) {
        return NextResponse.json({ error: "Wallet PIN must be a 4-digit number (0-9)." }, { status: 400 });
      }
      if (isWeakWalletPin(pin)) {
        return NextResponse.json(
          { error: "Please choose a stronger 4-digit PIN (avoid repeated or sequential digits like 0000, 1234, 4321, 1212, or 2580)." },
          { status: 400 }
        );
      }
      if (pin !== confirmPin) {
        return NextResponse.json({ error: "PIN and confirmation PIN do not match." }, { status: 400 });
      }

      const hashedPin = await hashWalletPinAsync(pin, emailLower);
      const { error: updateErr } = await saveUserPinHash(user.id, hashedPin, usePassphraseFallback);

      if (updateErr) {
        console.error("[WalletPIN] Setup update error:", updateErr);
        return NextResponse.json(
          { error: "Try again later" },
          { status: 500 }
        );
      }

      await clearFailedPinAttempts(pinAttemptBucket);
      await invalidateCachedProfile(emailLower);
      return NextResponse.json({
        success: true,
        hasPin: true,
        verified: true,
        message: "Wallet PIN created and wallet unlocked.",
      });
    }

    // -------------------------------------------------------------------------
    // 2. VERIFY PIN (Unlock balance, Send Money, Withdraw)
    // -------------------------------------------------------------------------
    if (action === "verify") {
      if (!hasExistingPin) {
        return NextResponse.json(
          { error: "PIN_NOT_SET", hasPin: false, message: "Please set your initial 4-digit Wallet PIN first." },
          { status: 400 }
        );
      }

      const pin = String(body?.pin || "").trim();
      if (!/^\d{4}$/.test(pin)) {
        return NextResponse.json({ error: "Please enter a valid 4-digit PIN." }, { status: 400 });
      }

      const isValid = await verifyWalletPinAsync(pin, emailLower, storedPinHash);
      if (!isValid) {
        const failInfo = await recordFailedPinAttempt(pinAttemptBucket);
        if (failInfo.locked) {
          return NextResponse.json(
            {
              error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
              retryAfter: failInfo.secondsLeft,
              retryAfterMinutes: failInfo.minsLeft,
            },
            { status: 429 }
          );
        }
        return NextResponse.json(
          {
            error: `Incorrect 4-digit Wallet PIN (${failInfo.attemptsRemaining} attempt${
              failInfo.attemptsRemaining === 1 ? "" : "s"
            } left before 45-min lockout).`,
            attemptsRemaining: failInfo.attemptsRemaining,
          },
          { status: 401 }
        );
      }

      await clearFailedPinAttempts(pinAttemptBucket);
      return NextResponse.json({
        success: true,
        hasPin: true,
        verified: true,
        valid: true,
      });
    }

    // -------------------------------------------------------------------------
    // 3. CHANGE PIN (Using current 4-digit PIN)
    // -------------------------------------------------------------------------
    if (action === "change") {
      if (!hasExistingPin) {
        return NextResponse.json({ error: "No existing PIN found. Please set a new PIN." }, { status: 400 });
      }

      const currentPin = String(body?.currentPin || "").trim();
      const newPin = String(body?.newPin || "").trim();
      const confirmPin = String(body?.confirmPin ?? newPin).trim();

      if (!/^\d{4}$/.test(currentPin) || !/^\d{4}$/.test(newPin)) {
        return NextResponse.json({ error: "Both current and new PINs must be 4 digits." }, { status: 400 });
      }
      if (isWeakWalletPin(newPin)) {
        return NextResponse.json(
          { error: "Please choose a stronger 4-digit PIN (avoid repeated or sequential digits like 0000, 1234, 4321, 1212, or 2580)." },
          { status: 400 }
        );
      }
      if (newPin !== confirmPin) {
        return NextResponse.json({ error: "New PIN and confirmation PIN do not match." }, { status: 400 });
      }

      const isCurrentValid = await verifyWalletPinAsync(currentPin, emailLower, storedPinHash);
      if (!isCurrentValid) {
        const failInfo = await recordFailedPinAttempt(pinAttemptBucket);
        if (failInfo.locked) {
          return NextResponse.json(
            {
              error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
              retryAfter: failInfo.secondsLeft,
              retryAfterMinutes: failInfo.minsLeft,
            },
            { status: 429 }
          );
        }
        return NextResponse.json(
          {
            error: `Current Wallet PIN is incorrect (${failInfo.attemptsRemaining} attempt${
              failInfo.attemptsRemaining === 1 ? "" : "s"
            } left before 45-min lockout).`,
          },
          { status: 401 }
        );
      }

      const hashedPin = await hashWalletPinAsync(newPin, emailLower);
      const { error: updateErr } = await saveUserPinHash(user.id, hashedPin, usePassphraseFallback);

      if (updateErr) {
        console.error("[WalletPIN] Change update error:", updateErr);
        return NextResponse.json(
          { error: "Try again later" },
          { status: 500 }
        );
      }

      await clearFailedPinAttempts(pinAttemptBucket);
      await invalidateCachedProfile(emailLower);
      return NextResponse.json({
        success: true,
        hasPin: true,
        verified: true,
        message: "Wallet PIN changed successfully.",
      });
    }

    // -------------------------------------------------------------------------
    // 4. RESET FORGOTTEN PIN (Verify Registered Account Email Only)
    // -------------------------------------------------------------------------
    if (action === "reset") {
      // Stricter rate limit specifically on PIN reset (5 attempts / 15 min)
      const resetRl = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 900,
        identifier: emailLower,
        identifierPrefix: "wallet_pin_reset_rl",
      });
      if (!resetRl.allowed) {
        return NextResponse.json(
          { error: "Too many PIN reset requests. Please try again in 15 minutes." },
          { status: 429 }
        );
      }

      const confirmEmail = String(body?.confirmEmail || "")
        .toLowerCase()
        .trim();
      const newPin = String(body?.newPin || "").trim();
      const confirmPin = String(body?.confirmPin ?? newPin).trim();

      if (!confirmEmail || confirmEmail !== emailLower) {
        const failInfo = await recordFailedPinAttempt(resetAttemptBucket);
        if (failInfo.locked) {
          return NextResponse.json(
            {
              error: `Too many failed reset attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
            },
            { status: 429 }
          );
        }
        return NextResponse.json(
          { error: "Email verification failed. Please enter your exact registered account email address." },
          { status: 400 }
        );
      }

      if (!/^\d{4}$/.test(newPin)) {
        return NextResponse.json({ error: "New Wallet PIN must be a 4-digit number (0-9)." }, { status: 400 });
      }
      if (isWeakWalletPin(newPin)) {
        return NextResponse.json(
          { error: "Please choose a stronger 4-digit PIN (avoid repeated or sequential digits like 0000, 1234, 4321, 1212, or 2580)." },
          { status: 400 }
        );
      }
      if (newPin !== confirmPin) {
        return NextResponse.json({ error: "New PIN and confirmation PIN do not match." }, { status: 400 });
      }

      const hashedPin = await hashWalletPinAsync(newPin, emailLower);
      const securityHoldUntil = new Date(Date.now() + SECURITY_HOLD_SECONDS * 1000).toISOString();

      let atomicResetDone = false;
      try {
        const { data: resetRpcData, error: resetRpcErr } = await supabaseAdmin.rpc(
          "reset_wallet_pin_atomic",
          {
            p_email: emailLower,
            p_pin_hash: hashedPin,
            p_hold_until: securityHoldUntil,
          }
        );
        if (!resetRpcErr && resetRpcData && (resetRpcData as any).success === true) {
          atomicResetDone = true;
        }
      } catch {
        // Fallback to single direct UPDATE below
      }

      if (!atomicResetDone) {
        const singleUpdatePayload: Record<string, any> = {
          ...(usePassphraseFallback ? { passphrase: hashedPin } : { wallet_pin_hash: hashedPin }),
          security_hold_until: securityHoldUntil,
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        };
        let { error: updateErr } = await supabaseAdmin
          .from("users")
          .update(singleUpdatePayload)
          .eq("id", user.id);

        if (
          updateErr &&
          (updateErr.code === "42703" || String(updateErr.message || "").includes("wallet_pin"))
        ) {
          const fallbackPayload: Record<string, any> = {
            ...(usePassphraseFallback || String(updateErr.message || "").includes("wallet_pin_hash")
              ? { passphrase: hashedPin }
              : { wallet_pin_hash: hashedPin }),
            security_hold_until: securityHoldUntil,
          };
          const fbRes = await supabaseAdmin
            .from("users")
            .update(fallbackPayload)
            .eq("id", user.id);
          updateErr = fbRes.error;
        }

        if (updateErr) {
          console.error("[WalletPIN] Reset update error:", updateErr);
          return NextResponse.json(
            { error: "Try again later" },
            { status: 500 }
          );
        }
      }

      const redisCleanupPromise = (async () => {
        await clearFailedPinAttempts(pinAttemptBucket, { skipDb: true }).catch(() => {});
        if (!isRedisReady()) return;
        const pipe =
          typeof (redisConnection as any).pipeline === "function"
            ? redisConnection.pipeline()
            : null;
        if (pipe && typeof (pipe as any).set === "function" && typeof (pipe as any).del === "function") {
          pipe.set(`security:hold:${emailLower}`, securityHoldUntil, "EX", SECURITY_HOLD_SECONDS);
          pipe.del(pinAttemptBucket, resetAttemptBucket);
          await pipe.exec().catch(() => {});
        } else {
          await Promise.all([
            redisConnection
              .set(`security:hold:${emailLower}`, securityHoldUntil, "EX", SECURITY_HOLD_SECONDS)
              .catch(() => {}),
            redisConnection.del(pinAttemptBucket, resetAttemptBucket).catch(() => {}),
          ]);
        }
      })();

      const notificationPromise = Promise.resolve(
        supabaseAdmin.from("notifications").insert({
          user_email: emailLower,
          title: "Security Alert: Wallet PIN Reset",
          message:
            "Your 4-digit Wallet PIN was recently reset after verifying your registered account email. For your security, withdrawals and peer-to-peer transfers are placed on a 24-hour security hold.",
          is_read: false,
          read: false,
          is_global: false,
        })
      )
        .then(() => invalidateUserNotificationCaches(emailLower).catch(() => {}))
        .catch(() => {});

      await Promise.all([
        redisCleanupPromise,
        notificationPromise,
        invalidateCachedProfile(emailLower).catch(() => {}),
      ]);

      return NextResponse.json({
        success: true,
        hasPin: true,
        verified: true,
        securityHoldUntil,
        message: "Wallet PIN reset successfully. A 24-hour security hold applies to withdrawals and transfers.",
      });
    }

    return NextResponse.json({ error: "Invalid PIN action." }, { status: 400 });
  } catch (err: any) {
    console.error("[WalletPIN] Unexpected error:", err);
    return NextResponse.json(
      { error: "Try again later" },
      { status: 500 }
    );
  }
}
