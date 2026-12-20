import crypto from "crypto";
import redisConnection, { isRedisReady } from "../redis";
import { hashWalletPinAsync, verifyWalletPinDetailedAsync } from "./piiCrypto";

export const WALLET_UNLOCK_TOKEN_PREFIX = "wut:v1:";
export const WALLET_UNLOCK_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 min max while entering recipient/bank; wiped 10s post-tx on client

const localPinVerifyLocks = new Map<string, number>();
const localUnlockRevokedBefore = new Map<string, number>();

export function parseWalletUnlockTokenExpMs(token: string | null | undefined): number | null {
  const raw = String(token || "").trim();
  if (!raw.startsWith(WALLET_UNLOCK_TOKEN_PREFIX)) return null;
  const rest = raw.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return null;
  const expMs = Number(rest.slice(0, colonIdx));
  return Number.isFinite(expMs) ? expMs : null;
}

export async function revokeWalletUnlockTokens(email: string): Promise<void> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  const revokedAtMs = Date.now();
  if (localUnlockRevokedBefore.size > 5000) {
    const cutoff = revokedAtMs - WALLET_UNLOCK_TOKEN_TTL_MS - 60_000;
    for (const [k, ts] of localUnlockRevokedBefore) {
      if (ts < cutoff) localUnlockRevokedBefore.delete(k);
    }
  }
  localUnlockRevokedBefore.set(cleanEmail, revokedAtMs);
  if (!isRedisReady()) return;
  try {
    await redisConnection
      .set(`wallet_unlock_revoked_before:${cleanEmail}`, String(revokedAtMs), "EX", 600)
      .catch(() => {});
  } catch {}
}

export async function isWalletUnlockTokenRevoked(
  email: string,
  token: string
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const expMs = parseWalletUnlockTokenExpMs(token);
  if (!cleanEmail || !expMs) return true;
  const issuedAtApproxMs = expMs - WALLET_UNLOCK_TOKEN_TTL_MS;

  const localRevokedMs = localUnlockRevokedBefore.get(cleanEmail);
  if (localRevokedMs && issuedAtApproxMs < localRevokedMs) {
    return true;
  }

  if (!isRedisReady()) {
    // Cryptographic HMAC-SHA-384 signature, 5-min expiry, and sha384(storedPinHash) binding
    // are already verified before calling this check. During a temporary Redis outage (e.g. quota
    // circuit breaker), rely on local in-process revocation rather than rejecting every valid unlock.
    return false;
  }
  try {
    const rawRevoked = await redisConnection
      .get(`wallet_unlock_revoked_before:${cleanEmail}`)
      .catch(() => null);
    if (rawRevoked) {
      const revokedMs = Number(rawRevoked);
      if (Number.isFinite(revokedMs) && issuedAtApproxMs < revokedMs) {
        localUnlockRevokedBefore.set(cleanEmail, revokedMs);
        return true;
      }
    }
  } catch {}
  return false;
}

export async function acquirePinVerificationMutex(
  email: string
): Promise<{ acquired: boolean; release: () => Promise<void> }> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const now = Date.now();
  const existingLocal = localPinVerifyLocks.get(cleanEmail);
  if (existingLocal && existingLocal > now) {
    return { acquired: false, release: async () => {} };
  }
  localPinVerifyLocks.set(cleanEmail, now + 5000);

  let redisKey = "";
  let redisAcquired = false;
  if (isRedisReady() && typeof (redisConnection as any).set === "function") {
    try {
      redisKey = `lock:pin_verify:${cleanEmail}`;
      const setRes = await redisConnection.set(redisKey, "1", "EX", 5, "NX");
      if (setRes === null) {
        localPinVerifyLocks.delete(cleanEmail);
        return { acquired: false, release: async () => {} };
      }
      redisAcquired = setRes === "OK" || setRes === 1 || setRes === true;
    } catch {}
  }

  return {
    acquired: true,
    release: async () => {
      localPinVerifyLocks.delete(cleanEmail);
      if (redisAcquired && redisKey && typeof (redisConnection as any).del === "function") {
        await redisConnection.del(redisKey).catch(() => {});
      }
    },
  };
}

function normalizeSecretValue(raw: string | undefined): string {
  let s = String(raw || "").trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseCsvUnlockSecrets(raw: string | undefined): string[] {
  if (!raw) return [];
  let text = String(raw).trim();
  if (text.length >= 2) {
    const q = text[0];
    if ((q === '"' || q === "'") && text[text.length - 1] === q) {
      const inner = text.slice(1, -1);
      if (!new RegExp(`${q}\\s*,\\s*${q}`).test(inner)) {
        text = inner.trim();
      }
    }
  }
  return text
    .split(",")
    .map((item) => normalizeSecretValue(item))
    .filter((s) => s.length >= 16);
}

function getWalletUnlockCandidateSecrets(): string[] {
  const isProduction =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true";

  const rawCandidates = [
    normalizeSecretValue(process.env.PII_ENCRYPTION_KEY),
    ...parseCsvUnlockSecrets(process.env.PII_ENCRYPTION_KEY_PREVIOUS),
    ...parseCsvUnlockSecrets(process.env.PII_ENCRYPTION_KEY_OLD),
    normalizeSecretValue(process.env.EARN_TOKEN_SECRET),
    normalizeSecretValue(process.env.AUTH0_SECRET),
    ...parseCsvUnlockSecrets(process.env.AUTH0_SECRET_PREVIOUS),
  ].filter(Boolean);

  const unique: string[] = [];
  for (const s of rawCandidates) {
    if (isProduction && s === "xea-default-auth0-secret-key-32ch") continue;
    if (!unique.includes(s)) unique.push(s);
  }

  if (unique.length === 0 && !isProduction) {
    return ["xea-dev-fallback-secret-key"];
  }
  return unique;
}

function getWalletUnlockSecret(): string {
  return getWalletUnlockCandidateSecrets()[0] || "";
}

function pinHashFingerprint(storedPinHash: string): string {
  return crypto.createHash("sha384").update(storedPinHash.trim()).digest("hex").slice(0, 24);
}

/**
 * Mints a short-lived CNSA 2.0 HMAC-SHA-384 signed wallet unlock token bound to
 * `(email, expMs, sha384(storedPinHash))`. Changing or resetting the PIN immediately
 * invalidates all previously minted tokens with zero DB state.
 */
export function mintWalletUnlockToken(
  email: string,
  storedPinHash: string,
  ttlMs: number = WALLET_UNLOCK_TOKEN_TTL_MS
): string | null {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const cleanHash = String(storedPinHash || "").trim();
  const secret = getWalletUnlockSecret();
  if (!cleanEmail || !cleanHash || !secret) return null;
  const expMs = Date.now() + Math.max(10_000, Math.min(ttlMs, WALLET_UNLOCK_TOKEN_TTL_MS));
  const fp = pinHashFingerprint(cleanHash);
  const payload = `${WALLET_UNLOCK_TOKEN_PREFIX}${cleanEmail}:${expMs}:${fp}`;
  const sig = crypto.createHmac("sha384", secret).update(payload).digest("hex");
  return `${WALLET_UNLOCK_TOKEN_PREFIX}${expMs}:${sig}`;
}

/**
 * Verifies a CNSA 2.0 `walletUnlockToken` in constant time without ever requiring
 * the raw 4-digit PIN to sit in client RAM.
 */
export function verifyWalletUnlockToken(
  token: string | null | undefined,
  email: string,
  storedPinHash: string | null | undefined
): boolean {
  const raw = String(token || "").trim();
  const cleanEmail = String(email || "").toLowerCase().trim();
  const cleanHash = String(storedPinHash || "").trim();
  const candidates = getWalletUnlockCandidateSecrets();
  if (!raw.startsWith(WALLET_UNLOCK_TOKEN_PREFIX) || !cleanEmail || !cleanHash || candidates.length === 0) {
    return false;
  }
  const rest = raw.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return false;
  const expMs = Number(rest.slice(0, colonIdx));
  const sigHex = rest.slice(colonIdx + 1);
  if (!Number.isFinite(expMs) || expMs <= Date.now() || sigHex.length !== 96) {
    return false;
  }
  const fp = pinHashFingerprint(cleanHash);
  const payload = `${WALLET_UNLOCK_TOKEN_PREFIX}${cleanEmail}:${expMs}:${fp}`;
  try {
    const provided = Buffer.from(sigHex, "hex");
    if (provided.length !== 48) return false;
    for (const secret of candidates) {
      const expected = crypto.createHmac("sha384", secret).update(payload).digest();
      if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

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
  const result = await recordFailedPinAttemptInner(bucketKey);
  try {
    const email = extractEmailFromBucket(bucketKey);
    const bucketKind = String(bucketKey).split(":")[0] || "pin";
    import("./securitySignals")
      .then(async (mod) => {
        await mod.recordSecuritySignal("wallet_pin_failed", {
          email: email.includes("@") ? email : undefined,
          detail: `bucket=${bucketKind}`,
        });
        if (result.locked) {
          await mod.recordSecuritySignal("wallet_pin_lockout", {
            email: email.includes("@") ? email : undefined,
            detail: `bucket=${bucketKind} locked ${result.minsLeft}m`,
          });
        }
      })
      .catch(() => {});
  } catch {}
  return result;
}

async function recordFailedPinAttemptInner(bucketKey: string): Promise<{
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
  walletUnlockToken,
}: {
  email: string;
  pin?: string | null;
  storedPinHash?: string | null;
  walletUnlockToken?: string | null;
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

  const bucketKey = getPinAttemptBucket(cleanEmail);
  const cleanToken = typeof walletUnlockToken === "string" ? walletUnlockToken.trim() : "";
  const hasRawPin = typeof pin === "string" && /^\d{4}$/.test(pin.trim());
  const tokenSignatureValid = cleanToken
    ? verifyWalletUnlockToken(cleanToken, cleanEmail, storedPinHash)
    : false;

  // Run lockout check and token revocation check in parallel when a cryptographically valid token is supplied
  const [lockout, tokenRevoked] = await Promise.all([
    getPinLockoutStatus(bucketKey),
    tokenSignatureValid ? isWalletUnlockTokenRevoked(cleanEmail, cleanToken) : Promise.resolve(true),
  ]);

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

  // Zero-PIN-in-RAM path: accept a valid short-lived CNSA 2.0 walletUnlockToken bound to
  // (email, expMs, sha384(storedPinHash)) and NOT revoked by wallet re-lock or logout.
  if (cleanToken) {
    if (tokenSignatureValid && !tokenRevoked) {
      return { valid: true };
    }
    if (!hasRawPin) {
      return {
        valid: false,
        error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
        statusCode: 401,
        code: "PIN_UNLOCK_EXPIRED",
      };
    }
  }

  // If no valid unlock token, user MUST provide a valid 4-digit PIN
  if (!hasRawPin || !pin) {
    return {
      valid: false,
      error: "4-digit Wallet PIN is required to authorize this transaction.",
      statusCode: 400,
    };
  }

  // Serialize PIN verification per account to prevent parallel PBKDF2 brute-force bursts
  const mutex = await acquirePinVerificationMutex(cleanEmail);
  if (!mutex.acquired) {
    return {
      valid: false,
      error: "PIN check in progress. Try again.",
      statusCode: 429,
    };
  }

  try {
    // Re-check lockout inside mutex
    const postMutexLock = await getPinLockoutStatus(bucketKey);
    if (postMutexLock.locked) {
      return {
        valid: false,
        error: `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${postMutexLock.minsLeft} minute${
          postMutexLock.minsLeft === 1 ? "" : "s"
        }.`,
        statusCode: 429,
        retryAfter: postMutexLock.secondsLeft,
      };
    }

    // Verify hash (supports primary + configured fallback/previous secrets & legacy formats)
    const verifyRes = await verifyWalletPinDetailedAsync(pin.trim(), cleanEmail, storedPinHash);
    if (verifyRes.configError) {
      return {
        valid: false,
        error: "Wallet security service is temporarily unavailable. Please try again shortly.",
        statusCode: 503,
        code: "PIN_CONFIG_ERROR",
      };
    }
    if (!verifyRes.valid) {
      const failInfo = await recordFailedPinAttempt(bucketKey);
      if (failInfo.locked) {
        return {
          valid: false,
          error: `Too many wrong PIN attempts. Wallet locked for 45 minutes.`,
          statusCode: 429,
          code: "PIN_LOCKED",
          retryAfter: failInfo.secondsLeft,
        };
      }
      return {
        valid: false,
        error: `Incorrect 4-digit Wallet PIN (${failInfo.attemptsRemaining} attempt${
          failInfo.attemptsRemaining === 1 ? "" : "s"
        } remaining).`,
        statusCode: 401,
        code: "INVALID_PIN",
        attemptsRemaining: failInfo.attemptsRemaining,
      };
    }

    // Best-effort transparent upgrade to current-secret CNSA 2.0 `pin:v2:` (no 24h hold).
    // Compare-and-swap on `wallet_pin_hash` so a concurrent PIN change/reset is never clobbered.
    if (verifyRes.needsUpgrade) {
      try {
        const upgradedHash = await hashWalletPinAsync(pin.trim(), cleanEmail);
        const { default: supabaseAdmin } = await import("../utils/dbAdmin");
        if (typeof supabaseAdmin?.from === "function") {
          const baseQ = supabaseAdmin
            .from("users")
            .update({ wallet_pin_hash: upgradedHash })
            .eq("email", cleanEmail);
          if (typeof (baseQ as any)?.eq === "function") {
            await (baseQ as any).eq("wallet_pin_hash", storedPinHash.trim());
          } else {
            await baseQ;
          }
        }
      } catch {}
    }

    // Clear attempts on success
    await clearFailedPinAttempts(bucketKey);
    return { valid: true };
  } finally {
    await mutex.release();
  }
}
