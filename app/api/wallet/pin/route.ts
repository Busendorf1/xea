import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit, getClientIp } from "@/lib/edgeRateLimit";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import {
  hashWalletPinAsync,
  verifyWalletPinDetailedAsync,
} from "@/lib/security/piiCrypto";
import {
  getPinAttemptBucket,
  getPinResetAttemptBucket,
  getPinLockoutStatus,
  recordFailedPinAttempt,
  clearFailedPinAttempts,
  resolveStoredWalletPinHash,
  isWeakWalletPin,
  mintWalletUnlockToken,
  acquirePinVerificationMutex,
  revokeWalletUnlockTokens,
} from "@/lib/security/walletPinHelper";
import {
  fetchUserForPin,
  formatTryAgainMins,
  handleWalletPinReset,
  saveUserPinHash,
  saveUserPinHashWithSecurityHold,
} from "./pinStorageAndReset";
import { getRawDeviceIdFromRequest, hashDeviceId, parseDeviceMetadata } from "@/lib/security/deviceSessions";
import { recordUserSecurityEvent } from "@/lib/security/sessionHistoryService";

export const dynamic = "force-dynamic";

async function precheckPinBucketsPipelined(
  activeBucket: string | null
): Promise<{
  locked: boolean;
  secondsLeft: number;
  minsLeft: number;
  failedCount: number;
  checkedRedis: boolean;
  serviceUnavailable?: boolean;
}> {
  if (!isRedisReady() || !activeBucket) {
    return { locked: false, secondsLeft: 0, minsLeft: 0, failedCount: 0, checkedRedis: false };
  }
  const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
  if (pipe && typeof (pipe as any).get === "function" && typeof (pipe as any).exec === "function") {
    try {
      pipe.get(activeBucket);
      pipe.ttl(activeBucket);
      const res = await pipe.exec().catch(() => null);
      if (Array.isArray(res) && res.length >= 2 && !res[0]?.[0]) {
        const rawVal = res[0]?.[1];
        const parsedCount =
          rawVal === null || rawVal === undefined
            ? 0
            : typeof rawVal !== "boolean" && /^\d+$/.test(String(rawVal).trim())
            ? Number(String(rawVal).trim())
            : null;
        if (parsedCount !== null && Number.isFinite(parsedCount)) {
          if (parsedCount >= 5) {
            const rawTtl = !res[1]?.[0] ? Number(res[1]?.[1] || 0) : 0;
            const secondsLeft = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 45 * 60;
            return {
              locked: true,
              secondsLeft,
              minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
              failedCount: parsedCount,
              checkedRedis: true,
            };
          }
          return {
            locked: false,
            secondsLeft: 0,
            minsLeft: 0,
            failedCount: parsedCount,
            checkedRedis: true,
          };
        }
      }
    } catch {}
  }

  const fallbackStatus = await getPinLockoutStatus(activeBucket);
  return {
    ...fallbackStatus,
    failedCount: fallbackStatus.locked ? 5 : 0,
    checkedRedis: false,
  };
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
      console.error("[WalletPIN] Status lookup error:", error);
      return NextResponse.json(
        {
          error: "Unable to check Wallet PIN status right now. Please try again.",
          code: "PIN_STATUS_UNAVAILABLE",
        },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (!user) {
      return NextResponse.json(
        { error: "User profile not found", code: "USER_NOT_FOUND" },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }

    const storedPinHash = resolveStoredWalletPinHash(user);
    return NextResponse.json(
      { hasPin: Boolean(storedPinHash) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[WalletPIN] Status check error:", err);
    return NextResponse.json(
      {
        error: "Unable to check Wallet PIN status right now. Please try again.",
        code: "PIN_STATUS_UNAVAILABLE",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const emailLower = email.toLowerCase().trim();

    // Strictly per-user rate limiting (prevents IP-rotation brute-force bypass)
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: emailLower,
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

    // Server-side immediate revocation when user clicks the eye icon to lock/hide balance
    if (action === "lock") {
      const lockedDurably = await revokeWalletUnlockTokens(emailLower);
      if (!lockedDurably) {
        return NextResponse.json(
          {
            error: "Unable to lock wallet right now. Please try again.",
            code: "PIN_SERVICE_UNAVAILABLE",
          },
          { status: 503 }
        );
      }
      return NextResponse.json({ success: true, locked: true });
    }

    // User-scoped lockout buckets (prevents X-Forwarded-For spoofing bypass & syncs with wallet transactions)
    const pinAttemptBucket = getPinAttemptBucket(emailLower);
    const resetAttemptBucket = getPinResetAttemptBucket(emailLower);
    const activeLockBucket =
      action === "verify" || action === "change"
        ? pinAttemptBucket
        : action === "reset"
        ? resetAttemptBucket
        : null;

    // Run Redis lockout precheck and Postgres user lookup in parallel (saves 1 full network RTT)
    const [precheckLock, { user, usePassphraseFallback, error: fetchErr }] = await Promise.all([
      precheckPinBucketsPipelined(activeLockBucket),
      fetchUserForPin(emailLower),
    ]);

    if (precheckLock.serviceUnavailable) {
      return NextResponse.json(
        {
          error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          code: "PIN_SERVICE_UNAVAILABLE",
        },
        { status: 503 }
      );
    }

    if (precheckLock.locked) {
      return NextResponse.json(
        {
          error:
            action === "reset"
              ? `Too many failed reset attempts. Try again in ${formatTryAgainMins(precheckLock.minsLeft)}.`
              : `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(precheckLock.minsLeft)}.`,
          code: "PIN_LOCKED",
          retryAfter: precheckLock.secondsLeft,
          retryAfterMinutes: precheckLock.minsLeft,
        },
        { status: 429 }
      );
    }

    if (fetchErr) {
      console.error("[WalletPIN] Profile lookup error:", fetchErr);
      return NextResponse.json({ error: "Try again later" }, { status: 500 });
    }

    if (!user) {
      return NextResponse.json({ error: "User profile not found" }, { status: 404 });
    }

    const dbFailedAttempts = Math.max(0, Number(user.wallet_pin_failed_attempts || 0));
    const dbLockedUntilRaw = user.wallet_pin_locked_until as string | null | undefined;
    const hasPendingPinFailures =
      !precheckLock.checkedRedis ||
      dbFailedAttempts > 0 ||
      Boolean(dbLockedUntilRaw) ||
      precheckLock.failedCount > 0;

    if (activeLockBucket) {
      const hasDbLockCols =
        "wallet_pin_locked_until" in user || "wallet_pin_failed_attempts" in user;
      if (hasDbLockCols && precheckLock.checkedRedis) {
        // Both Redis (precheckLock) and DB columns were already fetched — check DB lock in-memory (0 extra RTT)
        const lockedMs = dbLockedUntilRaw ? new Date(dbLockedUntilRaw).getTime() : 0;
        if (Number.isFinite(lockedMs) && lockedMs > Date.now()) {
          const secondsLeft = Math.max(1, Math.ceil((lockedMs - Date.now()) / 1000));
          const minsLeft = Math.max(1, Math.ceil(secondsLeft / 60));
          return NextResponse.json(
            {
              error:
                action === "reset"
                  ? `Too many failed reset attempts. Try again in ${formatTryAgainMins(minsLeft)}.`
                  : `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(minsLeft)}.`,
              code: "PIN_LOCKED",
              retryAfter: secondsLeft,
              retryAfterMinutes: minsLeft,
            },
            { status: 429 }
          );
        }
      } else {
        const dbLockStatus = await getPinLockoutStatus(
          activeLockBucket,
          hasDbLockCols
            ? {
                wallet_pin_locked_until: user.wallet_pin_locked_until,
                wallet_pin_failed_attempts: user.wallet_pin_failed_attempts,
              }
            : undefined
        );
        if (dbLockStatus.serviceUnavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        if (dbLockStatus.locked) {
          return NextResponse.json(
            {
              error:
                action === "reset"
                  ? `Too many failed reset attempts. Try again in ${formatTryAgainMins(dbLockStatus.minsLeft)}.`
                  : `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(dbLockStatus.minsLeft)}.`,
              code: "PIN_LOCKED",
              retryAfter: dbLockStatus.secondsLeft,
              retryAfterMinutes: dbLockStatus.minsLeft,
            },
            { status: 429 }
          );
        }
      }
    }

    const storedPinHash = resolveStoredWalletPinHash(user) || "";
    const hasExistingPin = Boolean(storedPinHash);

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

      const setupMutex = await acquirePinVerificationMutex(emailLower);
      if (!setupMutex.acquired) {
        if (setupMutex.unavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "PIN check in progress. Try again.", code: "PIN_CHECK_IN_PROGRESS" },
          { status: 429 }
        );
      }

      try {
        const hashedPin = await hashWalletPinAsync(pin, emailLower);
        const { error: updateErr, updated } = await saveUserPinHash(
          user.id,
          hashedPin,
          usePassphraseFallback,
          undefined,
          {
            requireNullPinHash: true,
            expectedPassphrase: typeof user.passphrase === "string" ? user.passphrase : null,
          }
        );

        if (updateErr) {
          console.error("[WalletPIN] Setup update error:", updateErr);
          return NextResponse.json({ error: "Try again later" }, { status: 500 });
        }
        if (updated === false) {
          return NextResponse.json(
            { error: "A Wallet PIN is already set for this account. Please enter your PIN or use 'Forgot PIN?'." },
            { status: 409 }
          );
        }

        await Promise.all([
          hasPendingPinFailures
            ? clearFailedPinAttempts(pinAttemptBucket)
            : Promise.resolve(),
          recordUserSecurityEvent({
            email: emailLower,
            eventType: "pin_created",
            deviceIdHash: getRawDeviceIdFromRequest(req) ? hashDeviceId(getRawDeviceIdFromRequest(req)!) : null,
            deviceName: parseDeviceMetadata(req).deviceName,
            approxLocation: parseDeviceMetadata(req).approxLocation,
            clientType: parseDeviceMetadata(req).clientType,
          }),
          invalidateCachedProfile(emailLower),
        ]);
        return NextResponse.json({
          success: true,
          hasPin: true,
          verified: true,
          walletUnlockToken: mintWalletUnlockToken(emailLower, hashedPin),
          message: "Wallet PIN created and wallet unlocked.",
        });
      } finally {
        await setupMutex.release();
      }
    }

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

      // Serialize PIN verification per user to block parallel 4-digit brute-force races
      const pinMutex = await acquirePinVerificationMutex(emailLower);
      if (!pinMutex.acquired) {
        if (pinMutex.unavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "PIN check in progress. Try again.", code: "PIN_CHECK_IN_PROGRESS" },
          { status: 429 }
        );
      }

      let isValid = false;
      let activeHashForToken = storedPinHash;
      try {
        const latestLock = await getPinLockoutStatus(pinAttemptBucket);
        if (latestLock.serviceUnavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        if (latestLock.locked) {
          return NextResponse.json(
            {
              error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(latestLock.minsLeft)}.`,
              code: "PIN_LOCKED",
              retryAfter: latestLock.secondsLeft,
              retryAfterMinutes: latestLock.minsLeft,
            },
            { status: 429 }
          );
        }

        const verifyRes = await verifyWalletPinDetailedAsync(pin, emailLower, storedPinHash);
        if (verifyRes.configError || verifyRes.matchedKid === false) {
          return NextResponse.json(
            {
              error:
                verifyRes.matchedKid === false
                  ? "Can't verify your PIN. Try again or use Forgot PIN?"
                  : "Can't check your PIN right now. Please try again.",
              code: "PIN_CONFIG_ERROR",
            },
            { status: 503 }
          );
        }
        if (!verifyRes.valid && verifyRes.legacyFormat === "hash:v1") {
          return NextResponse.json(
            {
              error: "Please reset your old PIN to continue.",
              code: "PIN_RESET_REQUIRED",
            },
            { status: 403 }
          );
        }
        isValid = verifyRes.valid;
        if (!isValid) {
          const failInfo = await recordFailedPinAttempt(pinAttemptBucket, {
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
                error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
                code: "PIN_LOCKED",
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
              code: "INVALID_PIN",
              attemptsRemaining: failInfo.attemptsRemaining,
            },
            { status: 401 }
          );
        }

        // Transparently upgrade legacy (`hash:v1:`, `pin:v1:`) or fallback-secret PINs
        // to CNSA 2.0 PBKDF2-SHA-512 `pin:v2:` using the current primary secret (no 24h hold).
        // Compare-and-swap on the verified hash so concurrent PIN changes/resets are never overwritten.
        const directPinHash =
          typeof user.wallet_pin_hash === "string" ? user.wallet_pin_hash.trim() : "";
        let upgradedSuccessfully = false;
        if (verifyRes.needsUpgrade && (directPinHash || usePassphraseFallback)) {
          try {
            const upgradedHash = await hashWalletPinAsync(pin, emailLower);
            const expectedHash = usePassphraseFallback ? storedPinHash : directPinHash;
            const { error: upgErr, updated: upgUpdated } = await saveUserPinHash(
              user.id,
              upgradedHash,
              usePassphraseFallback,
              expectedHash
            );
            if (!upgErr && upgUpdated !== false) {
              activeHashForToken = upgradedHash;
              upgradedSuccessfully = true;
            }
          } catch {}
        }

        if (upgradedSuccessfully) {
          await invalidateCachedProfile(emailLower).catch(() => {});
        }
        if (hasPendingPinFailures) {
          await clearFailedPinAttempts(pinAttemptBucket);
        }
      } finally {
        await pinMutex.release();
      }
      return NextResponse.json({
        success: true,
        hasPin: true,
        verified: true,
        valid: true,
        walletUnlockToken: mintWalletUnlockToken(emailLower, activeHashForToken),
      });
    }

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

      // Serialize PIN verification on `change` too so parallel bursts cannot bypass the 5-attempt lockout
      const changeMutex = await acquirePinVerificationMutex(emailLower);
      if (!changeMutex.acquired) {
        if (changeMutex.unavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "PIN check in progress. Try again.", code: "PIN_CHECK_IN_PROGRESS" },
          { status: 429 }
        );
      }

      try {
        const latestLock = await getPinLockoutStatus(pinAttemptBucket);
        if (latestLock.serviceUnavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        if (latestLock.locked) {
          return NextResponse.json(
            {
              error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(latestLock.minsLeft)}.`,
              code: "PIN_LOCKED",
              retryAfter: latestLock.secondsLeft,
              retryAfterMinutes: latestLock.minsLeft,
            },
            { status: 429 }
          );
        }

        const currentVerify = await verifyWalletPinDetailedAsync(currentPin, emailLower, storedPinHash);
        if (currentVerify.configError || currentVerify.matchedKid === false) {
          return NextResponse.json(
            {
              error:
                currentVerify.matchedKid === false
                  ? "Can't verify your PIN. Try again or use Forgot PIN?"
                  : "Can't check your PIN right now. Please try again.",
              code: "PIN_CONFIG_ERROR",
            },
            { status: 503 }
          );
        }
        if (!currentVerify.valid && currentVerify.legacyFormat === "hash:v1") {
          return NextResponse.json(
            {
              error: "Please reset your old PIN to continue.",
              code: "PIN_RESET_REQUIRED",
            },
            { status: 403 }
          );
        }
        if (!currentVerify.valid) {
          const failInfo = await recordFailedPinAttempt(pinAttemptBucket, {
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
                error: `Too many wrong PIN attempts. Try again in ${formatTryAgainMins(failInfo.minsLeft)}.`,
                code: "PIN_LOCKED",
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
              code: "INVALID_PIN",
              attemptsRemaining: failInfo.attemptsRemaining,
            },
            { status: 401 }
          );
        }

        const hashedPin = await hashWalletPinAsync(newPin, emailLower);
        const { securityHoldUntil, error: updateErr } = await saveUserPinHashWithSecurityHold({
          userId: user.id,
          emailLower,
          hashedPin,
          usePassphraseFallback,
          pinAttemptBucket,
          resetAttemptBucket,
          reason: "change",
          req,
        });

        if (updateErr) {
          console.error("[WalletPIN] Change update error:", updateErr);
          return NextResponse.json({ error: "Try again later" }, { status: 500 });
        }

        return NextResponse.json({
          success: true,
          hasPin: true,
          verified: true,
          securityHoldUntil,
          message:
            "Wallet PIN changed successfully. A 24-hour security hold applies to outgoing transfers, incoming transfers, wallet-pay payments, and withdrawals.",
        });
      } finally {
        await changeMutex.release();
      }
    }

    if (action === "reset") {
      const resetMutex = await acquirePinVerificationMutex(emailLower);
      if (!resetMutex.acquired) {
        if (resetMutex.unavailable) {
          return NextResponse.json(
            {
              error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
              code: "PIN_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return NextResponse.json(
          { error: "PIN check in progress. Try again.", code: "PIN_CHECK_IN_PROGRESS" },
          { status: 429 }
        );
      }
      try {
        return await handleWalletPinReset({
          req,
          body,
          emailLower,
          user,
          usePassphraseFallback,
          pinAttemptBucket,
          resetAttemptBucket,
        });
      } finally {
        await resetMutex.release();
      }
    }

    return NextResponse.json({ error: "Invalid PIN action." }, { status: 400 });
  } catch (err: any) {
    console.error("[WalletPIN] Unexpected error:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
