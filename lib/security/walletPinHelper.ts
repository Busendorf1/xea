import redisConnection, { isRedisReady } from "../redis";
import { verifyWalletPinAsync } from "./piiCrypto";

export const MAX_FAILED_PIN_ATTEMPTS = 5;
export const PIN_LOCKOUT_SECONDS = 45 * 60; // 45 minutes
export const PIN_LOCKOUT_MINUTES = Math.ceil(PIN_LOCKOUT_SECONDS / 60); // 45 minutes

export const WEAK_WALLET_PINS = new Set([
  "0000",
  "1111",
  "2222",
  "3333",
  "4444",
  "5555",
  "6666",
  "7777",
  "8888",
  "9999",
  "1234",
  "4321",
  "0123",
  "3210",
  "1212",
  "2580",
]);

/**
 * Returns true when a 4-digit PIN is trivially guessable (repeated digits,
 * sequential runs, alternating pairs, or keypad columns).
 */
export function isWeakWalletPin(pin: string): boolean {
  const clean = String(pin || "").trim();
  if (!/^\d{4}$/.test(clean)) return true;
  return WEAK_WALLET_PINS.has(clean);
}

function isDbBackedPinBucket(bucketKey: string): boolean {
  return (
    bucketKey.startsWith("wallet_pin_fail:") ||
    bucketKey.startsWith("wallet_pin_reset_fail:")
  );
}

// Atomic Redis Lua script: increments failure count, sets/resets TTL on first attempt or lockout trigger,
// and returns [count, ttlSeconds] in a single round-trip with zero INCR/EXPIRE race condition.
const ATOMIC_PIN_FAIL_LUA = `
local current = redis.call("INCR", KEYS[1])
local maxAttempts = tonumber(ARGV[1])
local lockoutSecs = tonumber(ARGV[2])
if current == 1 or current >= maxAttempts then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
  ttl = lockoutSecs
end
return { current, ttl }
`;

interface PinFailRecord {
  count: number;
  expiresAt: number;
}

const MAX_MEMORY_PIN_ENTRIES = 10_000;
const memoryPinFailStore = new Map<string, PinFailRecord>();

function extractEmailFromBucket(bucketKey: string): string {
  const idx = bucketKey.indexOf(":");
  return idx >= 0 ? bucketKey.slice(idx + 1).toLowerCase().trim() : bucketKey.toLowerCase().trim();
}

function setMemoryPinEntry(key: string, rec: PinFailRecord) {
  if (memoryPinFailStore.size >= MAX_MEMORY_PIN_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of memoryPinFailStore.entries()) {
      if (v.expiresAt <= now) memoryPinFailStore.delete(k);
    }
    if (memoryPinFailStore.size >= MAX_MEMORY_PIN_ENTRIES) {
      const oldest = memoryPinFailStore.keys().next().value;
      if (oldest) memoryPinFailStore.delete(oldest);
    }
  }
  memoryPinFailStore.set(key, rec);
}

export function getPinAttemptBucket(email: string): string {
  return `wallet_pin_fail:${email.toLowerCase().trim()}`;
}

export function getPinResetAttemptBucket(email: string): string {
  return `wallet_pin_reset_fail:${email.toLowerCase().trim()}`;
}

/**
 * Resolves the stored Wallet PIN hash from either `wallet_pin_hash` or the zero-downtime
 * `passphrase` fallback (`pin:v2:...` or `pin:v1:...`), keeping the version prefix intact.
 */
export function resolveStoredWalletPinHash(
  userRow?: { wallet_pin_hash?: string | null; passphrase?: string | null } | null
): string | null {
  if (!userRow) return null;
  const direct = typeof userRow.wallet_pin_hash === "string" ? userRow.wallet_pin_hash.trim() : "";
  if (direct) return direct;
  const fallbackPass = typeof userRow.passphrase === "string" ? userRow.passphrase.trim() : "";
  if (
    fallbackPass.startsWith("pin:v2:") ||
    fallbackPass.startsWith("pin:v1:") ||
    fallbackPass.startsWith("hash:v1:")
  ) {
    return fallbackPass;
  }
  return null;
}

export interface PinDbLockState {
  wallet_pin_locked_until?: string | null;
  wallet_pin_failed_attempts?: number | null;
}

export async function getPinLockoutStatus(
  bucketKey: string,
  dbLockState?: PinDbLockState | null
): Promise<{
  locked: boolean;
  secondsLeft: number;
  minsLeft: number;
}> {
  const now = Date.now();

  if (dbLockState) {
    const lockedUntilRaw = dbLockState.wallet_pin_locked_until;
    if (lockedUntilRaw) {
      const lockedMs = new Date(lockedUntilRaw).getTime();
      if (Number.isFinite(lockedMs) && lockedMs > now) {
        const secondsLeft = Math.max(1, Math.ceil((lockedMs - now) / 1000));
        return {
          locked: true,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
        };
      }
    } else if (
      lockedUntilRaw === undefined &&
      Number(dbLockState.wallet_pin_failed_attempts ?? 0) >= MAX_FAILED_PIN_ATTEMPTS
    ) {
      return {
        locked: true,
        secondsLeft: PIN_LOCKOUT_SECONDS,
        minsLeft: PIN_LOCKOUT_MINUTES,
      };
    }
  }

  if (isRedisReady()) {
    try {
      const rawCount = await redisConnection.get(bucketKey);
      const count = Number(rawCount || 0);
      if (count >= MAX_FAILED_PIN_ATTEMPTS) {
        const ttl = await redisConnection.ttl(bucketKey);
        const secondsLeft = ttl > 0 ? ttl : PIN_LOCKOUT_SECONDS;
        return {
          locked: true,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
        };
      }
      if (dbLockState) {
        return { locked: false, secondsLeft: 0, minsLeft: 0 };
      }
    } catch {
      // Fallback to DB / in-memory store
    }
  }

  // Cross-instance DB fallback when Redis < max or unavailable (unless caller already supplied DB lock state)
  const cleanEmail = extractEmailFromBucket(bucketKey);
  if (!dbLockState && cleanEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      if (typeof supabaseAdmin?.rpc === "function") {
        const { data, error } = await supabaseAdmin.rpc("check_wallet_pin_lockout", {
          p_user_email: cleanEmail,
        });
        if (!error && data && Boolean(data.is_locked ?? data.locked)) {
          const secondsLeft = Math.max(1, Number(data.remaining_seconds ?? data.seconds_left ?? PIN_LOCKOUT_SECONDS));
          return {
            locked: true,
            secondsLeft,
            minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
          };
        }
      }
    } catch {
      // Fall through to bounded in-memory store
    }
  }

  if (isRedisReady() && isDbBackedPinBucket(bucketKey)) {
    return { locked: false, secondsLeft: 0, minsLeft: 0 };
  }

  const rec = memoryPinFailStore.get(bucketKey);
  if (!rec) return { locked: false, secondsLeft: 0, minsLeft: 0 };
  if (rec.expiresAt <= now) {
    memoryPinFailStore.delete(bucketKey);
    return { locked: false, secondsLeft: 0, minsLeft: 0 };
  }
  if (rec.count >= MAX_FAILED_PIN_ATTEMPTS) {
    const secondsLeft = Math.max(1, Math.ceil((rec.expiresAt - now) / 1000));
    return {
      locked: true,
      secondsLeft,
      minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
    };
  }
  return { locked: false, secondsLeft: 0, minsLeft: 0 };
}

export async function recordFailedPinAttempt(bucketKey: string): Promise<{
  locked: boolean;
  attemptsRemaining: number;
  secondsLeft: number;
  minsLeft: number;
}> {
  const now = Date.now();

  if (isRedisReady()) {
    try {
      let count = 0;
      let ttl = -1;
      if (typeof (redisConnection as any).eval === "function") {
        const evalRes = await (redisConnection as any).eval(
          ATOMIC_PIN_FAIL_LUA,
          1,
          bucketKey,
          String(MAX_FAILED_PIN_ATTEMPTS),
          String(PIN_LOCKOUT_SECONDS)
        );
        if (Array.isArray(evalRes)) {
          count = Number(evalRes[0] || 0);
          ttl = Number(evalRes[1] ?? PIN_LOCKOUT_SECONDS);
        }
      }
      if (!count) {
        count = await redisConnection.incr(bucketKey);
        if (count === 1 || count >= MAX_FAILED_PIN_ATTEMPTS) {
          await redisConnection.expire(bucketKey, PIN_LOCKOUT_SECONDS);
        }
        ttl = count >= MAX_FAILED_PIN_ATTEMPTS ? await redisConnection.ttl(bucketKey) : PIN_LOCKOUT_SECONDS;
      }

      // Always mirror PIN & reset failures to Postgres so Redis eviction/restart cannot reset brute-force counters
      const cleanDbEmail = extractEmailFromBucket(bucketKey);
      if (cleanDbEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
        try {
          const { default: supabaseAdmin } = await import("../utils/dbAdmin");
          if (typeof supabaseAdmin?.rpc === "function") {
            const { data: dbData } = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
              p_user_email: cleanDbEmail,
              p_success: false,
              p_max_attempts: MAX_FAILED_PIN_ATTEMPTS,
              p_lock_minutes: PIN_LOCKOUT_MINUTES,
            });
            const dbAttempts = Number(dbData?.failed_attempts ?? 0);
            if (dbAttempts > count) {
              count = dbAttempts;
            }
            if (dbData && Boolean(dbData.is_locked) && count < MAX_FAILED_PIN_ATTEMPTS) {
              const dbSecs = Math.max(1, Number(dbData.remaining_seconds ?? PIN_LOCKOUT_SECONDS));
              return {
                locked: true,
                attemptsRemaining: 0,
                secondsLeft: dbSecs,
                minsLeft: Math.max(1, Math.ceil(dbSecs / 60)),
              };
            }
            if (dbData && Boolean(dbData.is_locked)) {
              const dbSecs = Math.max(1, Number(dbData.remaining_seconds ?? PIN_LOCKOUT_SECONDS));
              return {
                locked: true,
                attemptsRemaining: 0,
                secondsLeft: dbSecs,
                minsLeft: Math.max(1, Math.ceil(dbSecs / 60)),
              };
            }
          }
        } catch {}
      }

      if (count >= MAX_FAILED_PIN_ATTEMPTS) {
        const secondsLeft = ttl > 0 ? ttl : PIN_LOCKOUT_SECONDS;
        return {
          locked: true,
          attemptsRemaining: 0,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
        };
      }
      return {
        locked: false,
        attemptsRemaining: Math.max(0, MAX_FAILED_PIN_ATTEMPTS - count),
        secondsLeft: PIN_LOCKOUT_SECONDS,
        minsLeft: PIN_LOCKOUT_MINUTES,
      };
    } catch {
      // Fallback to DB / in-memory store
    }
  }

  // Cross-instance DB persistence when Redis is unavailable
  const cleanEmail = extractEmailFromBucket(bucketKey);
  if (cleanEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      if (typeof supabaseAdmin?.rpc === "function") {
        const { data, error } = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
          p_user_email: cleanEmail,
          p_success: false,
          p_max_attempts: MAX_FAILED_PIN_ATTEMPTS,
          p_lock_minutes: PIN_LOCKOUT_MINUTES,
        });
        if (!error && data) {
          const attempts = Math.max(1, Number(data.failed_attempts ?? 1));
          const locked = Boolean(data.is_locked ?? attempts >= MAX_FAILED_PIN_ATTEMPTS);
          const secondsLeft = Math.max(1, Number(data.remaining_seconds ?? PIN_LOCKOUT_SECONDS));
          return {
            locked,
            attemptsRemaining: locked ? 0 : Math.max(0, MAX_FAILED_PIN_ATTEMPTS - attempts),
            secondsLeft,
            minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
          };
        }
      }
    } catch {
      // Fall through to bounded in-memory store
    }
  }

  const existing = memoryPinFailStore.get(bucketKey);
  let count = 1;
  let expiresAt = now + PIN_LOCKOUT_SECONDS * 1000;

  if (existing && existing.expiresAt > now) {
    count = existing.count + 1;
    expiresAt =
      count >= MAX_FAILED_PIN_ATTEMPTS ? now + PIN_LOCKOUT_SECONDS * 1000 : existing.expiresAt;
  }

  setMemoryPinEntry(bucketKey, { count, expiresAt });

  if (count >= MAX_FAILED_PIN_ATTEMPTS) {
    const secondsLeft = Math.max(1, Math.ceil((expiresAt - now) / 1000));
    return {
      locked: true,
      attemptsRemaining: 0,
      secondsLeft,
      minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
    };
  }

  return {
    locked: false,
    attemptsRemaining: Math.max(0, MAX_FAILED_PIN_ATTEMPTS - count),
    secondsLeft: PIN_LOCKOUT_SECONDS,
    minsLeft: PIN_LOCKOUT_MINUTES,
  };
}

export async function clearFailedPinAttempts(
  bucketKey: string,
  options?: { skipDb?: boolean }
): Promise<void> {
  const cleanEmail = extractEmailFromBucket(bucketKey);
  const isDbBucket = cleanEmail.includes("@") && isDbBackedPinBucket(bucketKey);
  const pinBucket = isDbBucket ? getPinAttemptBucket(cleanEmail) : bucketKey;
  const resetBucket = isDbBucket ? getPinResetAttemptBucket(cleanEmail) : null;

  memoryPinFailStore.delete(bucketKey);
  memoryPinFailStore.delete(pinBucket);
  if (resetBucket) memoryPinFailStore.delete(resetBucket);

  if (isRedisReady()) {
    try {
      if (resetBucket) {
        await redisConnection.del(pinBucket, resetBucket);
      } else {
        await redisConnection.del(bucketKey);
      }
    } catch {}
  }

  if (!options?.skipDb && isDbBucket) {
    let rpcOk = false;
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      if (typeof supabaseAdmin?.rpc === "function") {
        const res = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
          p_user_email: cleanEmail,
          p_success: true,
          p_max_attempts: MAX_FAILED_PIN_ATTEMPTS,
          p_lock_minutes: PIN_LOCKOUT_MINUTES,
        });
        if (!res?.error) {
          rpcOk = true;
        }
      }
      if (!rpcOk && typeof supabaseAdmin?.from === "function") {
        await supabaseAdmin
          .from("users")
          .update({
            wallet_pin_failed_attempts: 0,
            wallet_pin_locked_until: null,
          })
          .eq("email", cleanEmail);
      }
    } catch {}
  }
}

export interface VerifyPinResult {
  valid: boolean;
  error?: string;
  statusCode?: number;
  code?: string;
  attemptsRemaining?: number;
  retryAfter?: number;
}

/**
 * Validates a user's wallet PIN against their stored hash with brute-force lockout protection.
 * Fails closed whenever the user has not configured a Wallet PIN.
 */
export async function verifyTransactionPin({
  email,
  pin,
  storedPinHash,
}: {
  email: string;
  pin?: string | null;
  storedPinHash?: string | null;
}): Promise<VerifyPinResult> {
  const cleanEmail = email.toLowerCase().trim();

  // Fail closed: never allow wallet spend, transfer, or withdrawal without a configured Wallet PIN
  if (!storedPinHash || typeof storedPinHash !== "string" || storedPinHash.trim() === "") {
    return {
      valid: false,
      error: "Wallet PIN is not set. Please set up your 4-digit Wallet PIN before making transactions.",
      statusCode: 403,
      code: "PIN_NOT_SET",
    };
  }

  // If PIN hash is set, user MUST provide a valid 4-digit PIN
  if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin.trim())) {
    return {
      valid: false,
      error: "4-digit Wallet PIN is required to authorize this transaction.",
      statusCode: 400,
    };
  }

  const bucketKey = getPinAttemptBucket(cleanEmail);

  // Check lockout
  const lockout = await getPinLockoutStatus(bucketKey);
  if (lockout.locked) {
    return {
      valid: false,
      error: `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${lockout.minsLeft} minute${
        lockout.minsLeft === 1 ? "" : "s"
      }.`,
      statusCode: 429,
      retryAfter: lockout.secondsLeft,
    };
  }

  // Verify hash
  const isValid = await verifyWalletPinAsync(pin.trim(), cleanEmail, storedPinHash);
  if (!isValid) {
    const failInfo = await recordFailedPinAttempt(bucketKey);
    if (failInfo.locked) {
      return {
        valid: false,
        error: `Too many wrong PIN attempts. Wallet locked for 45 minutes.`,
        statusCode: 429,
        retryAfter: failInfo.secondsLeft,
      };
    }
    return {
      valid: false,
      error: `Incorrect 4-digit Wallet PIN (${failInfo.attemptsRemaining} attempt${
        failInfo.attemptsRemaining === 1 ? "" : "s"
      } remaining).`,
      statusCode: 401,
      attemptsRemaining: failInfo.attemptsRemaining,
    };
  }

  // Clear attempts on success
  await clearFailedPinAttempts(bucketKey);
  return { valid: true };
}
