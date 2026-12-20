import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { hashWalletPinAsync } from "@/lib/security/piiCrypto";
import {
  clearFailedPinAttempts,
  isWeakWalletPin,
  recordFailedPinAttempt,
} from "@/lib/security/walletPinHelper";

const SECURITY_HOLD_SECONDS = 24 * 60 * 60; // 24 hours

export function formatTryAgainMins(mins: number): string {
  const safeMins = Math.max(1, Math.ceil(mins));
  return `${safeMins} min${safeMins === 1 ? "" : "s"}`;
}

// Circuit-breaker timestamp if `wallet_pin_hash` column is not yet present in DB
let walletPinColumnMissingUntil = 0;

export async function fetchUserForPin(emailLower: string): Promise<{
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

export async function saveUserPinHash(
  userId: string,
  hashedPin: string,
  usePassphraseFallback: boolean,
  expectedCurrentHash?: string
): Promise<{ error: any; updated?: boolean }> {
  if (!usePassphraseFallback) {
    const baseQ = supabaseAdmin
      .from("users")
      .update({ wallet_pin_hash: hashedPin })
      .eq("id", userId);
    const guardedQ =
      expectedCurrentHash && typeof (baseQ as any)?.eq === "function"
        ? (baseQ as any).eq("wallet_pin_hash", expectedCurrentHash)
        : baseQ;
    const res =
      expectedCurrentHash && typeof (guardedQ as any)?.select === "function"
        ? await (guardedQ as any).select("id")
        : await guardedQ;
    const { error, data } = res || {};

    if (!error) {
      const updated = expectedCurrentHash ? !Array.isArray(data) || data.length > 0 : true;
      return { error: null, updated };
    }

    if (error.code === "42703" || String(error.message || "").includes("wallet_pin_hash")) {
      walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
    } else {
      return { error, updated: false };
    }
  }

  const baseFbQ = supabaseAdmin
    .from("users")
    .update({ passphrase: hashedPin })
    .eq("id", userId);
  const guardedFbQ =
    expectedCurrentHash && usePassphraseFallback && typeof (baseFbQ as any)?.eq === "function"
      ? (baseFbQ as any).eq("passphrase", expectedCurrentHash)
      : baseFbQ;
  const fbRes =
    expectedCurrentHash && usePassphraseFallback && typeof (guardedFbQ as any)?.select === "function"
      ? await (guardedFbQ as any).select("id")
      : await guardedFbQ;
  const { error: fbErr, data: fbData } = fbRes || {};
  const fbUpdated =
    !fbErr && (expectedCurrentHash && usePassphraseFallback ? !Array.isArray(fbData) || fbData.length > 0 : true);

  return { error: fbErr, updated: fbUpdated };
}

export async function saveUserPinHashWithSecurityHold(params: {
  userId: string;
  emailLower: string;
  hashedPin: string;
  usePassphraseFallback: boolean;
  pinAttemptBucket: string;
  resetAttemptBucket: string;
  reason: "change" | "reset";
}): Promise<{ securityHoldUntil: string; error: any }> {
  const {
    userId,
    emailLower,
    hashedPin,
    usePassphraseFallback,
    pinAttemptBucket,
    resetAttemptBucket,
    reason,
  } = params;

  const securityHoldUntil = new Date(Date.now() + SECURITY_HOLD_SECONDS * 1000).toISOString();

  let atomicDone = false;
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
      atomicDone = true;
    }
  } catch {
    // Fallback to single direct UPDATE below
  }

  if (!atomicDone) {
    const singleUpdatePayload: Record<string, any> = {
      ...(usePassphraseFallback ? { passphrase: hashedPin } : { wallet_pin_hash: hashedPin }),
      security_hold_until: securityHoldUntil,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    };
    let { error: updateErr } = await supabaseAdmin
      .from("users")
      .update(singleUpdatePayload)
      .eq("id", userId);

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
        .eq("id", userId);
      updateErr = fbRes.error;
    }

    if (updateErr) {
      return { securityHoldUntil, error: updateErr };
    }
  }

  const redisCleanupPromise = (async () => {
    if (!isRedisReady()) {
      await clearFailedPinAttempts(pinAttemptBucket, { skipDb: true }).catch(() => {});
      return;
    }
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

  const notificationTitle =
    reason === "change" ? "Security Alert: Wallet PIN Changed" : "Security Alert: Wallet PIN Reset";
  const notificationMessage =
    reason === "change"
      ? "Your 4-digit Wallet PIN was recently changed. For your security, transfers, payments, and withdrawals are placed on a 24-hour security hold."
      : "Your 4-digit Wallet PIN was recently reset after verifying your registered account email. For your security, transfers, payments, and withdrawals are placed on a 24-hour security hold.";

  const notificationPromise = Promise.resolve(
    supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      title: notificationTitle,
      message: notificationMessage,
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

  return { securityHoldUntil, error: null };
}

export async function handleWalletPinReset(params: {
  req: NextRequest;
  body: Record<string, any>;
  emailLower: string;
  user: Record<string, any>;
  usePassphraseFallback: boolean;
  pinAttemptBucket: string;
  resetAttemptBucket: string;
}): Promise<NextResponse> {
  const {
    req,
    body,
    emailLower,
    user,
    usePassphraseFallback,
    pinAttemptBucket,
    resetAttemptBucket,
  } = params;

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
  const { securityHoldUntil, error: updateErr } = await saveUserPinHashWithSecurityHold({
    userId: user.id,
    emailLower,
    hashedPin,
    usePassphraseFallback,
    pinAttemptBucket,
    resetAttemptBucket,
    reason: "reset",
  });

  if (updateErr) {
    console.error("[WalletPIN] Reset update error:", updateErr);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    hasPin: true,
    verified: true,
    securityHoldUntil,
    message:
      "Wallet PIN reset successfully. A 24-hour security hold applies to transfers, payments, and withdrawals.",
  });
}
