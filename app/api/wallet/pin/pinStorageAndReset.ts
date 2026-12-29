import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "@/lib/edgeRateLimit";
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
import { getRawDeviceIdFromRequest, hashDeviceId, parseDeviceMetadata } from "@/lib/security/deviceSessions";
import { recordUserSecurityEvent } from "@/lib/security/sessionHistoryService";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";

const SECURITY_HOLD_SECONDS = 24 * 60 * 60; // 24 hours

export function formatTryAgainMins(mins: number): string {
  const safeMins = Math.max(1, Math.ceil(mins));
  return `${safeMins} min${safeMins === 1 ? "" : "s"}`;
}

// Circuit-breaker timestamp if `wallet_pin_hash` column is not yet present in DB
let walletPinColumnMissingUntil = 0;

export function __resetWalletPinColumnMissingCacheForTests(): void {
  walletPinColumnMissingUntil = 0;
}

export function isMissingColumnError(error: any, columnName?: string): boolean {
  if (!error) return false;
  const code = String(error.code || "").toUpperCase();
  const msg = String(error.message || "");
  const isMissingCode = code === "42703" || code === "PGRST204";
  const isMissingMessage =
    /column .* does not exist|could not find the .* column|schema cache/i.test(msg);
  if (!isMissingCode && !(!code && isMissingMessage)) {
    return false;
  }
  if (!columnName) return true;
  return msg.toLowerCase().includes(columnName.toLowerCase());
}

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

    const missingPinHashCol = isMissingColumnError(error, "wallet_pin_hash");
    const missingLockoutCol =
      isMissingColumnError(error, "wallet_pin_failed_attempts") ||
      isMissingColumnError(error, "wallet_pin_locked_until");

    if (missingPinHashCol) {
      walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
    } else if (missingLockoutCol) {
      const { data: basicData, error: basicErr } = await supabaseAdmin
        .from("users")
        .select("id, email, phone, username, passphrase, wallet_pin_hash")
        .eq("email", emailLower)
        .maybeSingle();
      if (!basicErr) {
        return { user: basicData, usePassphraseFallback: false, error: null };
      }
      if (isMissingColumnError(basicErr, "wallet_pin_hash")) {
        walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
      } else {
        return { user: null, usePassphraseFallback: false, error: basicErr };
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
  expectedCurrentHash?: string,
  options?: { requireNullPinHash?: boolean; expectedPassphrase?: string | null }
): Promise<{ error: any; updated?: boolean }> {
  const requireNullPinHash = Boolean(options?.requireNullPinHash);
  if (!usePassphraseFallback) {
    const baseQ = supabaseAdmin
      .from("users")
      .update({ wallet_pin_hash: hashedPin })
      .eq("id", userId);
    let guardedQ: any = baseQ;
    if (expectedCurrentHash && typeof guardedQ?.eq === "function") {
      guardedQ = guardedQ.eq("wallet_pin_hash", expectedCurrentHash);
    } else if (requireNullPinHash && typeof guardedQ?.is === "function") {
      guardedQ = guardedQ.is("wallet_pin_hash", null);
    }
    const shouldCheckRowCount = Boolean(expectedCurrentHash || requireNullPinHash);
    const res =
      shouldCheckRowCount && typeof guardedQ?.select === "function"
        ? await guardedQ.select("id")
        : await guardedQ;
    const { error, data } = res || {};

    if (!error) {
      const updated = shouldCheckRowCount ? !Array.isArray(data) || data.length > 0 : true;
      return { error: null, updated };
    }

    if (isMissingColumnError(error, "wallet_pin_hash")) {
      walletPinColumnMissingUntil = Date.now() + 10 * 60 * 1000;
    } else {
      return { error, updated: false };
    }
  }

  const baseFbQ = supabaseAdmin
    .from("users")
    .update({ passphrase: hashedPin })
    .eq("id", userId);
  let guardedFbQ: any = baseFbQ;
  let shouldCheckFbRowCount = false;
  if (expectedCurrentHash && usePassphraseFallback && typeof guardedFbQ?.eq === "function") {
    guardedFbQ = guardedFbQ.eq("passphrase", expectedCurrentHash);
    shouldCheckFbRowCount = true;
  } else if (requireNullPinHash) {
    const expectedPass = options?.expectedPassphrase;
    if (expectedPass && typeof guardedFbQ?.eq === "function") {
      guardedFbQ = guardedFbQ.eq("passphrase", expectedPass);
      shouldCheckFbRowCount = true;
    } else if (typeof guardedFbQ?.is === "function") {
      guardedFbQ = guardedFbQ.is("passphrase", null);
      shouldCheckFbRowCount = true;
    }
  }
  const fbRes =
    shouldCheckFbRowCount && typeof guardedFbQ?.select === "function"
      ? await guardedFbQ.select("id")
      : await guardedFbQ;
  const { error: fbErr, data: fbData } = fbRes || {};
  const fbUpdated =
    !fbErr && (shouldCheckFbRowCount ? !Array.isArray(fbData) || fbData.length > 0 : true);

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
  req?: NextRequest;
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

    if (updateErr) {
      const missingPinHashCol = isMissingColumnError(updateErr, "wallet_pin_hash");
      const missingFailedAttemptsCol = isMissingColumnError(updateErr, "wallet_pin_failed_attempts");
      const missingLockedUntilCol = isMissingColumnError(updateErr, "wallet_pin_locked_until");
      if (missingPinHashCol || missingFailedAttemptsCol || missingLockedUntilCol) {
        const fallbackPayload: Record<string, any> = {
          ...(usePassphraseFallback || missingPinHashCol
            ? { passphrase: hashedPin }
            : { wallet_pin_hash: hashedPin }),
          security_hold_until: securityHoldUntil,
          ...(missingFailedAttemptsCol ? {} : { wallet_pin_failed_attempts: 0 }),
          ...(missingLockedUntilCol ? {} : { wallet_pin_locked_until: null }),
        };
        const fbRes = await supabaseAdmin
          .from("users")
          .update(fallbackPayload)
          .eq("id", userId);
        updateErr = fbRes.error;
      }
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
      pipe.del(pinAttemptBucket);
      pipe.del(resetAttemptBucket);
      pipe.del(`pin_db_locked:${pinAttemptBucket}`);
      pipe.del(`pin_db_locked:${resetAttemptBucket}`);
      await pipe.exec().catch(() => {});
    } else {
      await Promise.all([
        redisConnection
          .set(`security:hold:${emailLower}`, securityHoldUntil, "EX", SECURITY_HOLD_SECONDS)
          .catch(() => {}),
        redisConnection.del(pinAttemptBucket).catch(() => {}),
        redisConnection.del(resetAttemptBucket).catch(() => {}),
        redisConnection.del(`pin_db_locked:${pinAttemptBucket}`).catch(() => {}),
        redisConnection.del(`pin_db_locked:${resetAttemptBucket}`).catch(() => {}),
      ]);
    }
  })();

  const notificationTitle =
    reason === "change" ? "Security Alert: Wallet PIN Changed" : "Security Alert: Wallet PIN Reset";
  const notificationMessage =
    reason === "change"
      ? "Your 4-digit Wallet PIN was recently changed. For your security, outgoing transfers, incoming transfers, wallet-pay payments, and withdrawals are placed on a 24-hour security hold."
      : "Your 4-digit Wallet PIN was recently reset after recent re-authentication. For your security, outgoing transfers, incoming transfers, wallet-pay payments, and withdrawals are placed on a 24-hour security hold.";

  const notificationPromise = (async () => {
    const resolvedUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
      title: notificationTitle,
      message: notificationMessage,
      read: false,
      is_global: false,
    });
    await invalidateUserNotificationCaches(emailLower).catch(() => {});
  })().catch(() => {});

  const rawDev = params.req ? getRawDeviceIdFromRequest(params.req) : null;
  const devMeta = params.req ? parseDeviceMetadata(params.req) : null;
  const securityEventPromise = recordUserSecurityEvent({
    email: emailLower,
    eventType: reason === "change" ? "pin_changed" : "pin_reset",
    deviceIdHash: rawDev ? hashDeviceId(rawDev) : null,
    deviceName: devMeta?.deviceName ?? null,
    approxLocation: devMeta?.approxLocation ?? null,
    clientType: devMeta?.clientType ?? null,
  });

  await Promise.all([
    redisCleanupPromise,
    notificationPromise,
    securityEventPromise,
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

  // Require recent step-up authentication (verified auth_time / authTime / loginAt derived from auth_time
  // within 5 minutes, allowing at most 60s forward clock skew) before allowing a Wallet PIN reset.
  // Never fall back to JWT `iat` (silent token refresh renews `iat` without interactive re-auth)
  // and never rely solely on confirmEmail === emailLower.
  const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;
  const STEP_UP_MAX_FUTURE_SKEW_MS = 60 * 1000;
  const nowMs = Date.now();
  const isStepUpAuthTimeFresh = (authTimeMs: number | null): boolean => {
    if (authTimeMs === null || !Number.isFinite(authTimeMs) || authTimeMs <= 0) {
      return false;
    }
    const ageMs = nowMs - authTimeMs;
    return ageMs >= -STEP_UP_MAX_FUTURE_SKEW_MS && ageMs <= STEP_UP_MAX_AGE_MS;
  };
  let stepUpVerified = false;
  const authHeader = req.headers.get("Authorization") || "";
  const hasBearerHeader = authHeader.toLowerCase().startsWith("bearer ");
  try {
    if (hasBearerHeader) {
      const token = authHeader.slice(7).trim();
      const parts = token.split(".");
      if (parts.length === 3 && /^[A-Za-z0-9_-]+$/.test(parts[1])) {
        const payloadJson = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (payloadJson && typeof payloadJson === "object" && !Array.isArray(payloadJson)) {
          const rawAuthTime = payloadJson.auth_time;
          if (typeof rawAuthTime === "number" && Number.isFinite(rawAuthTime) && rawAuthTime > 0) {
            stepUpVerified = isStepUpAuthTimeFresh(rawAuthTime * 1000);
          }
        }
      }
    } else {
      const { auth0 } = await import("@/lib/auth0");
      const session =
        (await auth0.getSession().catch(() => null)) ||
        (await (auth0 as any).getSession(req).catch(() => null));
      const userObj = session?.user as Record<string, unknown> | undefined;
      if (userObj) {
        // Strictly require `auth_time` (raw claim from Auth0 ID token, seconds) or `authTime`
        // (ms derived exclusively by hardened beforeSessionSaved from verified `auth_time`).
        // NEVER trust bare `loginAt` — pre-deploy session cookies remain valid for up to 24h
        // and had `loginAt = Date.now()` fabricated on stale SSO sessions.
        const rawAuthTimeSec = userObj.auth_time;
        const rawAuthTimeMs = userObj.authTime;
        const hasAuthTimeSec = rawAuthTimeSec !== undefined && rawAuthTimeSec !== null;
        const hasAuthTimeMs = rawAuthTimeMs !== undefined && rawAuthTimeMs !== null;
        const bestMs = hasAuthTimeSec
          ? typeof rawAuthTimeSec === "number" && Number.isFinite(rawAuthTimeSec) && rawAuthTimeSec > 0
            ? rawAuthTimeSec * 1000
            : null
          : hasAuthTimeMs
          ? typeof rawAuthTimeMs === "number" && Number.isFinite(rawAuthTimeMs) && rawAuthTimeMs > 0
            ? rawAuthTimeMs
            : null
          : null;
        stepUpVerified = isStepUpAuthTimeFresh(bestMs);
      }
    }
  } catch {
    // Fail closed — never bypass step-up verification when session resolution throws
    stepUpVerified = false;
  }

  // Optional step-up OTP verification if configured (with Redis single-use replay protection)
  const otpSecret = (process.env.PIN_RESET_OTP_SECRET || "").trim();
  if (!stepUpVerified && otpSecret && typeof body?.stepUpOtpToken === "string") {
    try {
      const crypto = await import("crypto");
      const trimmedToken = body.stepUpOtpToken.trim();
      const parts = trimmedToken.split(":");
      if (parts.length === 2) {
        const [expStr, sigHex] = parts;
        if (/^\d+$/.test(expStr) && /^[0-9a-fA-F]{64}$/.test(sigHex)) {
          const expMs = Number(expStr);
          if (Number.isFinite(expMs) && expMs > nowMs) {
            const expected = crypto
              .createHmac("sha256", otpSecret)
              .update(`pin_reset:${emailLower}:${expStr}`)
              .digest();
            const provided = Buffer.from(sigHex, "hex");
            if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
              let replayBlocked = false;
              const isProdLike =
                process.env.NODE_ENV === "production" ||
                process.env.VERCEL_ENV === "production" ||
                process.env.RENDER === "true";
              if (isRedisReady() && typeof (redisConnection as any).set === "function") {
                const tokenDigest = crypto.createHash("sha256").update(trimmedToken).digest("hex");
                const ttlSec = Math.max(1, Math.ceil((expMs - nowMs) / 1000));
                const consumed = await redisConnection
                  .set(`stepup_otp_used:${emailLower}:${tokenDigest}`, "1", "EX", ttlSec, "NX")
                  .catch(() => null);
                if (!consumed) {
                  replayBlocked = true;
                }
              } else if (isProdLike) {
                // Fail closed in production when single-use OTP replay store is unavailable
                replayBlocked = true;
              }
              if (!replayBlocked) {
                stepUpVerified = true;
              }
            }
          }
        }
      }
    } catch {}
  }

  // Always fail closed across all environments (no non-production bypass when auth0.getSession throws)
  if (!stepUpVerified) {
    return NextResponse.json(
      {
        error: "Recent re-authentication required. Please sign in again (within the last 5 minutes) to reset your Wallet PIN.",
        code: "STEP_UP_AUTH_REQUIRED",
        reauthUrl: "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in",
      },
      { status: 403 }
    );
  }

  const confirmEmail = String(body?.confirmEmail || "")
    .toLowerCase()
    .trim();
  const newPin = String(body?.newPin || "").trim();
  const confirmPin = String(body?.confirmPin ?? newPin).trim();

  if (!confirmEmail || confirmEmail !== emailLower) {
    const failInfo = await recordFailedPinAttempt(resetAttemptBucket, {
      userId: user.id,
      ip: getClientIp(req),
      path: req.nextUrl?.pathname || "/api/wallet/pin",
    });
    if (failInfo.serviceUnavailable) {
      return NextResponse.json(
        {
          error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          code: "PIN_SERVICE_UNAVAILABLE",
        },
        { status: 503 }
      );
    }
    if (failInfo.locked) {
      return NextResponse.json(
        {
          error: `Too many failed reset attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
          code: "PIN_LOCKED",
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
    req,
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
      "Wallet PIN reset. 24-hour hold on transfers, payments, and withdrawals.",
  });
}
