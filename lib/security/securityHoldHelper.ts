import { isRedisReady } from "@/lib/redis";
import { isMaskedPhoneNumber } from "@/lib/utils/phoneFormat";

/**
 * Compares two numeric digit-only phone strings cleanly:
 * - Exact equality matches.
 * - If both have >=10 digits and share identical trailing 10 digits (e.g. `080...` vs `23480...`),
 *   they represent the same local phone number formatted with/without a country code prefix.
 */
export function isPhoneNumberEquivalent(newDigits: string, existingDigits: string): boolean {
  if (!newDigits || !existingDigits) return false;
  if (newDigits === existingDigits) return true;
  if (newDigits.length >= 10 && existingDigits.length >= 10) {
    return newDigits.slice(-10) === existingDigits.slice(-10);
  }
  return false;
}

/**
 * Determines whether a phone update represents a genuine phone number change,
 * avoiding false-positive 24-hour security holds from masked inputs (`+234****1234`),
 * unreadable encrypted ciphertexts (`enc:v1:` / `enc:v2:`), or formatting differences.
 */
export function detectGenuinePhoneChange(params: {
  rawIncomingPhone: unknown;
  newPhoneDigits: string;
  newPhoneHashes: string[];
  existingUser: Record<string, any> | null | undefined;
  decryptPhoneFn: (val: string) => string | null;
}): boolean {
  const { rawIncomingPhone, newPhoneDigits, newPhoneHashes, existingUser, decryptPhoneFn } = params;
  const rawStr = typeof rawIncomingPhone === "string" ? rawIncomingPhone.trim() : "";
  if (!rawStr || isMaskedPhoneNumber(rawStr) || !newPhoneDigits || !existingUser) {
    return false;
  }

  const existingHash =
    typeof existingUser.phone_hash === "string" ? existingUser.phone_hash.trim() : "";
  const existingHashLower = existingHash.toLowerCase();
  const matchesNewHash = Boolean(
    existingHashLower &&
      newPhoneHashes.some((h) => String(h).trim().toLowerCase() === existingHashLower)
  );
  if (matchesNewHash) {
    return false;
  }

  const rawStoredPhone =
    typeof existingUser.phone === "string" ? existingUser.phone.trim() : "";
  if (!rawStoredPhone || rawStoredPhone.toUpperCase().startsWith("PLACEHOLDER")) {
    return false;
  }

  let decryptedStored = rawStoredPhone;
  if (/^enc:v[12]:/.test(rawStoredPhone)) {
    const plain = decryptPhoneFn(rawStoredPhone);
    if (!plain || /^enc:v[12]:/.test(plain)) {
      // Never treat an undecryptable ciphertext blob's random digits as a prior phone number
      return Boolean(existingHashLower && !matchesNewHash);
    }
    decryptedStored = plain;
  }

  if (decryptedStored.toUpperCase().startsWith("PLACEHOLDER")) {
    return false;
  }

  const existingDigits = decryptedStored.replace(/\D/g, "");
  if (!existingDigits) {
    return Boolean(existingHashLower && !matchesNewHash);
  }

  return !isPhoneNumberEquivalent(newPhoneDigits, existingDigits);
}

/**
 * Formats an active security hold duration in a clear human-friendly string.
 */
export function formatSecurityHoldRemaining(holdUntilMs: number, nowMs = Date.now()): string {
  const diffMs = Math.max(60_000, holdUntilMs - nowMs);
  const totalMins = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0 && mins > 0) return `about ${hours}h ${mins}m remaining`;
  if (hours > 0) return `about ${hours}h remaining`;
  return `about ${mins}m remaining`;
}

/**
 * Resolves whether an account has an active 24h security hold across Postgres and Redis.
 * - Ignores & purges expired Redis hold timestamps.
 * - Clears stale Redis hold keys when Postgres `users.security_hold_until` was explicitly cleared/expired.
 */
export async function resolveActiveSecurityHold(params: {
  emailLower: string;
  dbUser: Record<string, any> | null | undefined;
  dbHasHoldColumn: boolean;
  redisConnection: any;
  actionLabel?: "Transfers" | "Payments" | "Withdrawals";
  nowMs?: number;
}): Promise<{ active: boolean; holdUntilIso?: string; errorMessage?: string }> {
  const {
    emailLower,
    dbUser,
    dbHasHoldColumn,
    redisConnection,
    actionLabel = "Transfers",
    nowMs = Date.now(),
  } = params;

  const dbHoldRaw = dbHasHoldColumn ? dbUser?.security_hold_until : undefined;
  const dbHoldMs = dbHoldRaw ? Date.parse(String(dbHoldRaw)) : NaN;
  const hasActiveDbHold = Number.isFinite(dbHoldMs) && dbHoldMs > nowMs;

  if (hasActiveDbHold) {
    const remaining = formatSecurityHoldRemaining(dbHoldMs, nowMs);
    return {
      active: true,
      holdUntilIso: new Date(dbHoldMs).toISOString(),
      errorMessage: `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. ${actionLabel} are restricted until the hold expires (${remaining}).`,
    };
  }

  const canUseRedis =
    redisConnection &&
    typeof redisConnection.get === "function" &&
    isRedisReady();

  let redisHoldRaw: string | null = null;
  if (canUseRedis) {
    try {
      redisHoldRaw = await redisConnection.get(`security:hold:${emailLower}`).catch(() => null);
    } catch {
      redisHoldRaw = null;
    }
  }

  if (redisHoldRaw) {
    // If DB explicitly returned a cleared or expired `security_hold_until`, sync-clear stale Redis key
    if (dbHasHoldColumn && dbUser) {
      if (typeof redisConnection.del === "function") {
        await redisConnection.del(`security:hold:${emailLower}`).catch(() => {});
      }
      return { active: false };
    }

    const redisHoldMs = Date.parse(String(redisHoldRaw));
    if (Number.isFinite(redisHoldMs) && redisHoldMs <= nowMs) {
      if (typeof redisConnection.del === "function") {
        await redisConnection.del(`security:hold:${emailLower}`).catch(() => {});
      }
      return { active: false };
    }

    const activeUntilMs = Number.isFinite(redisHoldMs) ? redisHoldMs : nowMs + 60_000;
    const remaining = Number.isFinite(redisHoldMs)
      ? ` (${formatSecurityHoldRemaining(activeUntilMs, nowMs)})`
      : "";
    return {
      active: true,
      holdUntilIso: new Date(activeUntilMs).toISOString(),
      errorMessage: `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. ${actionLabel} are restricted until the hold expires${remaining}.`,
    };
  }

  return { active: false };
}
