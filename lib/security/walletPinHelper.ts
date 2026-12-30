import crypto from "crypto";
import redisConnection, * as redisModule from "../redis";
import { isRedisReady } from "../redis";
import {
  emitWalletPinDiagnostic,
  hashWalletPinAsync,
  isLegacyPinHashV1Disabled,
  verifyWalletPinDetailedAsync,
} from "./piiCrypto";

export const WALLET_UNLOCK_TOKEN_PREFIX = "wut:v1:";
export const WALLET_UNLOCK_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 min max while entering recipient/bank; wiped 10s post-tx on client
// Shared mutex TTL (10s) with Edge user-action/pin.ts and _shared/walletPin.ts:
// covers cold Deno/Node 210k PBKDF2-SHA-512 + DB round-trips without stalling retries for 15s.
export const PIN_VERIFY_MUTEX_TTL_SECONDS = 10;

const MAX_LOCAL_REVOCATIONS = 5000;
const WALLET_REV_L1_TTL_MS = 5_000;
const WALLET_REV_DB_TIMEOUT_MS = 2_000;
const MIN_REVOCATION_EPOCH_MS = 1_000_000_000_000;
const localPinVerifyLocks = new Map<string, { owner: string; expiresAt: number }>();
const localUnlockRevokedBefore = new Map<string, number>();
const localUnlockRevokedEmailVersion = new Map<string, number>();
const unlockRevL1Cache = new Map<string, { revokedAtMs: number | null; expiresAt: number }>();
const inFlightUnlockRevLookups = new Map<string, Promise<number | null>>();

function getUnlockRevEmailVersion(cleanEmail: string): number {
  return localUnlockRevokedEmailVersion.get(cleanEmail) || 0;
}

function bumpUnlockRevEmailVersion(cleanEmail: string): number {
  if (localUnlockRevokedEmailVersion.has(cleanEmail)) {
    const next = (localUnlockRevokedEmailVersion.get(cleanEmail) || 0) + 1;
    localUnlockRevokedEmailVersion.delete(cleanEmail);
    localUnlockRevokedEmailVersion.set(cleanEmail, next);
    return next;
  }
  if (localUnlockRevokedEmailVersion.size >= MAX_LOCAL_REVOCATIONS) {
    const oldest = localUnlockRevokedEmailVersion.keys().next().value;
    if (oldest !== undefined) localUnlockRevokedEmailVersion.delete(oldest);
  }
  localUnlockRevokedEmailVersion.set(cleanEmail, 1);
  return 1;
}

function setUnlockRevL1Cache(cleanEmail: string, revokedAtMs: number | null): void {
  if (unlockRevL1Cache.has(cleanEmail)) {
    unlockRevL1Cache.delete(cleanEmail);
  } else if (unlockRevL1Cache.size >= MAX_LOCAL_REVOCATIONS) {
    const now = Date.now();
    for (const [k, v] of unlockRevL1Cache) {
      if (v.expiresAt <= now) unlockRevL1Cache.delete(k);
    }
    if (unlockRevL1Cache.size >= MAX_LOCAL_REVOCATIONS) {
      const oldest = unlockRevL1Cache.keys().next().value;
      if (oldest !== undefined) unlockRevL1Cache.delete(oldest);
    }
  }
  unlockRevL1Cache.set(cleanEmail, {
    revokedAtMs,
    expiresAt: Date.now() + WALLET_REV_L1_TTL_MS,
  });
}

function parseSessionRevokedAtMs(rawRevoked: unknown): number | null {
  if (rawRevoked == null) return null;
  const trimmed = String(rawRevoked).trim();
  if (!trimmed) return null;
  const parsedMs = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs < MIN_REVOCATION_EPOCH_MS) {
    return null;
  }
  return Math.floor(parsedMs);
}

function recordLocalUnlockRevocation(cleanEmail: string, revokedAtMs: number): void {
  const key = String(cleanEmail || "").toLowerCase().trim();
  const ts = Number(revokedAtMs);
  if (!key || !Number.isFinite(ts) || ts <= 0) return;
  const existing = localUnlockRevokedBefore.get(key);
  if (existing !== undefined && ts <= existing) return;
  bumpUnlockRevEmailVersion(key);
  unlockRevL1Cache.delete(key);
  inFlightUnlockRevLookups.delete(key);
  if (localUnlockRevokedBefore.size >= MAX_LOCAL_REVOCATIONS && existing === undefined) {
    const cutoff = Date.now() - WALLET_UNLOCK_TOKEN_TTL_MS - 60_000;
    for (const [k, v] of localUnlockRevokedBefore) {
      if (v < cutoff) localUnlockRevokedBefore.delete(k);
    }
    if (localUnlockRevokedBefore.size >= MAX_LOCAL_REVOCATIONS) {
      const oldest = localUnlockRevokedBefore.keys().next().value;
      if (oldest !== undefined) localUnlockRevokedBefore.delete(oldest);
    }
  }
  localUnlockRevokedBefore.delete(key);
  localUnlockRevokedBefore.set(key, ts);
}

interface SessionRevocationQueryResult {
  data: Array<{ revoked_at?: unknown }> | null;
  error: { code?: string; message?: string } | null;
}

interface SessionRevocationQueryChain {
  not?: (
    column: string,
    operator: string,
    value: null
  ) => {
    order: (
      column: string,
      opts: { ascending: boolean }
    ) => {
      limit: (count: number) => Promise<SessionRevocationQueryResult>;
    };
  };
}

async function getLatestSessionRevokedAtMs(cleanEmail: string): Promise<number | null> {
  const now = Date.now();
  const cached = unlockRevL1Cache.get(cleanEmail);
  if (cached) {
    if (cached.expiresAt > now) {
      unlockRevL1Cache.delete(cleanEmail);
      unlockRevL1Cache.set(cleanEmail, cached);
      return cached.revokedAtMs;
    }
    unlockRevL1Cache.delete(cleanEmail);
  }

  const existing = inFlightUnlockRevLookups.get(cleanEmail);
  if (existing) {
    return existing;
  }

  const capturedVersion = getUnlockRevEmailVersion(cleanEmail);
  const lookupPromise = (async (): Promise<number | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      if (typeof supabaseAdmin?.from !== "function") return null;
      const baseQ = supabaseAdmin
        .from("user_sessions")
        .select("revoked_at")
        .eq("user_email", cleanEmail) as unknown as SessionRevocationQueryChain;
      if (typeof baseQ?.not !== "function") return null;
      const queryPromise = Promise.resolve(
        baseQ
          .not("revoked_at", "is", null)
          .order("revoked_at", { ascending: false })
          .limit(1)
      );
      // Prevent unhandledRejection if the DB query rejects after timeoutPromise wins the race.
      queryPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("user_sessions wallet revocation lookup timed out")),
          WALLET_REV_DB_TIMEOUT_MS
        );
      });

      const { data, error } = await Promise.race([queryPromise, timeoutPromise]);
      if (error) {
        const msg = String(error.message || "").toLowerCase();
        if (
          error.code === "42P01" ||
          error.code === "PGRST205" ||
          msg.includes('relation "public.user_sessions" does not exist') ||
          msg.includes('relation "user_sessions" does not exist') ||
          msg.includes("could not find the table 'public.user_sessions'")
        ) {
          if (getUnlockRevEmailVersion(cleanEmail) === capturedVersion) {
            setUnlockRevL1Cache(cleanEmail, null);
          }
          return null;
        }
        console.warn(
          "[walletPin] Postgres user_sessions revocation fallback failed during Redis outage:",
          error.message || error.code || error
        );
        return null;
      }

      if (!Array.isArray(data)) return null;
      if (data.length === 0) {
        if (getUnlockRevEmailVersion(cleanEmail) === capturedVersion) {
          setUnlockRevL1Cache(cleanEmail, null);
        }
        return null;
      }

      const revokedMs = parseSessionRevokedAtMs(data[0]?.revoked_at);
      if (revokedMs === null) {
        return null;
      }
      const stillCurrent = getUnlockRevEmailVersion(cleanEmail) === capturedVersion;
      recordLocalUnlockRevocation(cleanEmail, revokedMs);
      if (stillCurrent) {
        setUnlockRevL1Cache(cleanEmail, revokedMs);
      }
      return revokedMs;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })().finally(() => {
    if (inFlightUnlockRevLookups.get(cleanEmail) === lookupPromise) {
      inFlightUnlockRevLookups.delete(cleanEmail);
    }
  });

  if (inFlightUnlockRevLookups.size >= MAX_LOCAL_REVOCATIONS) {
    const oldest = inFlightUnlockRevLookups.keys().next().value;
    if (oldest !== undefined) inFlightUnlockRevLookups.delete(oldest);
  }
  inFlightUnlockRevLookups.set(cleanEmail, lookupPromise);
  return lookupPromise;
}

export function parseWalletUnlockTokenExpMs(token: string | null | undefined): number | null {
  const raw = String(token || "").trim();
  if (!raw.startsWith(WALLET_UNLOCK_TOKEN_PREFIX)) return null;
  const rest = raw.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return null;
  const expMs = Number(rest.slice(0, colonIdx));
  return Number.isFinite(expMs) ? expMs : null;
}

export async function revokeWalletUnlockTokens(
  email: string,
  revokedAtMs: number = Date.now()
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return false;
  const ts =
    typeof revokedAtMs === "number" && Number.isFinite(revokedAtMs) && revokedAtMs > 0
      ? Math.floor(revokedAtMs)
      : Date.now();
  recordLocalUnlockRevocation(cleanEmail, ts);
  if (!isRedisReady()) return false;
  try {
    const res = await redisConnection
      .set(`wallet_unlock_revoked_before:${cleanEmail}`, String(ts), "EX", 600)
      .catch((err) => {
        console.warn(
          "[walletPin] Failed to persist wallet_unlock_revoked_before in Redis; local cache and Postgres user_sessions.revoked_at remain active:",
          err instanceof Error ? err.message : String(err)
        );
        return null;
      });
    return res === "OK" || res === true || res === 1;
  } catch (err) {
    console.warn(
      "[walletPin] Redis error while persisting wallet_unlock_revoked_before:",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

export async function isWalletUnlockTokenRevoked(
  email: string,
  token: string
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const expMs = parseWalletUnlockTokenExpMs(token);
  if (!cleanEmail || !expMs || expMs <= 0) return true;
  const issuedAtApproxMs = expMs - WALLET_UNLOCK_TOKEN_TTL_MS;

  const localRevokedMs = localUnlockRevokedBefore.get(cleanEmail);
  if (localRevokedMs && issuedAtApproxMs < localRevokedMs) {
    return true;
  }

  let redisErrored = false;
  if (isRedisReady()) {
    try {
      const rawRevoked = await redisConnection
        .get(`wallet_unlock_revoked_before:${cleanEmail}`)
        .catch(() => {
          redisErrored = true;
          return null;
        });
      if (!redisErrored) {
        if (rawRevoked != null) {
          const trimmed = String(rawRevoked).trim();
          if (trimmed) {
            const revokedMs = parseSessionRevokedAtMs(trimmed);
            if (revokedMs === null) {
              // Fail closed on corrupt / non-numeric / legacy boolean "1" values
              return true;
            }
            // Cache any newer remote revocation timestamp even if the current token is fresh,
            // so a later transient Redis outage on this process still rejects pre-lock tokens.
            recordLocalUnlockRevocation(cleanEmail, revokedMs);
            if (issuedAtApproxMs < revokedMs) {
              return true;
            }
          }
        }
        return false;
      }
    } catch {
      redisErrored = true;
    }
  }

  // Redis is offline or errored: check bounded L1-cached Postgres user_sessions.revoked_at so
  // device-revocation-triggered walletUnlockToken revocations hold across replicas.
  // Non-revoked users (or partial schema / transient DB blip) retain Rec #6 outage continuity
  // because HMAC-SHA-384, 5-min expiry, and sha384(storedPinHash) are already verified.
  const pgRevokedMs = await getLatestSessionRevokedAtMs(cleanEmail);
  if (pgRevokedMs && issuedAtApproxMs < pgRevokedMs) {
    return true;
  }
  return false;
}

const PIN_LOCK_RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function acquirePinVerificationMutex(
  email: string
): Promise<{ acquired: boolean; unavailable?: boolean; release: () => Promise<void> }> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const prodLike = isProdLikeEnv();
  const now = Date.now();
  const existingLocal = localPinVerifyLocks.get(cleanEmail);
  if (existingLocal && existingLocal.expiresAt > now) {
    return { acquired: false, release: async () => {} };
  }
  const lockOwner = crypto.randomUUID();
  localPinVerifyLocks.set(cleanEmail, {
    owner: lockOwner,
    expiresAt: now + PIN_VERIFY_MUTEX_TTL_SECONDS * 1000,
  });

  const releaseLocalIfOwned = () => {
    if (localPinVerifyLocks.get(cleanEmail)?.owner === lockOwner) {
      localPinVerifyLocks.delete(cleanEmail);
    }
  };

  const redisKey = `lock:pin_verify:${cleanEmail}`;
  let redisAcquired = false;
  let dbAcquired = false;
  let redisCanSet = isRedisReady() && typeof (redisConnection as any).set === "function";
  if (!redisCanSet && prodLike && typeof (redisConnection as any).set === "function") {
    try {
      const redisMod = await import("../redis");
      const ensureFn =
        redisMod && "ensureRedisConnected" in redisMod
          ? (redisMod as any).ensureRedisConnected
          : null;
      if (typeof ensureFn === "function") {
        redisCanSet = await ensureFn(1200);
      }
    } catch {
      redisCanSet = false;
    }
  }

  const tryAcquirePinLockFromDb = async (): Promise<{
    handled: boolean;
    acquired?: boolean;
    unavailable?: boolean;
  }> => {
    try {
      const { dbAcquireReplayGuard } = await import("./replayGuardDb");
      const dbLock = await dbAcquireReplayGuard({
        setNx: [{ key: redisKey, value: lockOwner, ttlSeconds: PIN_VERIFY_MUTEX_TTL_SECONDS }],
      });
      if (dbLock.ok) {
        dbAcquired = true;
        return { handled: true, acquired: true };
      }
      if (!dbLock.unavailable) {
        return { handled: true, acquired: false };
      }
      return { handled: true, acquired: false, unavailable: true };
    } catch {
      return { handled: true, acquired: false, unavailable: true };
    }
  };

  if (!redisCanSet) {
    if (prodLike) {
      const dbRes = await tryAcquirePinLockFromDb();
      if (!dbRes.acquired) {
        releaseLocalIfOwned();
        return dbRes.unavailable
          ? { acquired: false, unavailable: true, release: async () => {} }
          : { acquired: false, release: async () => {} };
      }
    }
  } else {
    try {
      let strictRunner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
      try {
        strictRunner = (
          redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> }
        ).runWithRedisErrorsThrown;
      } catch {
        strictRunner = undefined;
      }
      const doSet = () =>
        redisConnection.set(
          redisKey,
          lockOwner,
          "EX",
          PIN_VERIFY_MUTEX_TTL_SECONDS,
          "NX"
        );
      const setRes = await (typeof strictRunner === "function" ? strictRunner(doSet) : doSet());
      if (setRes === null) {
        if (prodLike && !isRedisReady()) {
          const dbRes = await tryAcquirePinLockFromDb();
          if (!dbRes.acquired) {
            releaseLocalIfOwned();
            return dbRes.unavailable
              ? { acquired: false, unavailable: true, release: async () => {} }
              : { acquired: false, release: async () => {} };
          }
        } else {
          releaseLocalIfOwned();
          return { acquired: false, release: async () => {} };
        }
      } else {
        redisAcquired = setRes === "OK" || setRes === 1 || setRes === true;
        if (!redisAcquired && prodLike) {
          const dbRes = await tryAcquirePinLockFromDb();
          if (!dbRes.acquired) {
            releaseLocalIfOwned();
            return dbRes.unavailable
              ? { acquired: false, unavailable: true, release: async () => {} }
              : { acquired: false, release: async () => {} };
          }
        }
      }
    } catch {
      if (prodLike) {
        const dbRes = await tryAcquirePinLockFromDb();
        if (!dbRes.acquired) {
          releaseLocalIfOwned();
          return dbRes.unavailable
            ? { acquired: false, unavailable: true, release: async () => {} }
            : { acquired: false, release: async () => {} };
        }
      }
    }
  }

  return {
    acquired: true,
    release: async () => {
      releaseLocalIfOwned();
      if (dbAcquired && redisKey && lockOwner) {
        const { dbReleaseReplayGuard } = await import("./replayGuardDb").catch(() => ({
          dbReleaseReplayGuard: null,
        }));
        if (typeof dbReleaseReplayGuard === "function") {
          await dbReleaseReplayGuard([redisKey], lockOwner);
        }
        return;
      }
      if (!redisAcquired || !redisKey || !lockOwner) return;
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(PIN_LOCK_RELEASE_LUA, 1, redisKey, lockOwner)
          .catch(() => {});
      } else if (
        typeof (redisConnection as any).get === "function" &&
        typeof (redisConnection as any).del === "function"
      ) {
        const current = await redisConnection.get(redisKey).catch(() => null);
        if (current === lockOwner) {
          await redisConnection.del(redisKey).catch(() => {});
        }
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
    normalizeSecretValue(process.env.WALLET_UNLOCK_TOKEN_SECRET),
    normalizeSecretValue(process.env.PII_ENCRYPTION_KEY),
    ...parseCsvUnlockSecrets(process.env.PII_ENCRYPTION_KEY_PREVIOUS),
    ...parseCsvUnlockSecrets(process.env.PII_ENCRYPTION_KEY_OLD),
    normalizeSecretValue(process.env.EARN_TOKEN_SECRET),
    normalizeSecretValue(process.env.AUTH0_SECRET),
    ...parseCsvUnlockSecrets(process.env.AUTH0_SECRET_PREVIOUS),
  ].filter((s) => s.length >= 16);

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

// Atomic Redis Lua script: increments failure count, sets EXPIRE on the first attempt or when
// crossing maxAttempts (and repairs orphan keys with ttl < 0), and returns [count, ttlSeconds]
// in a single round-trip with zero INCR/EXPIRE race condition or indefinite lockout extension.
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

function isProdLikeEnv(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true"
  );
}

function canUseMemoryLockoutFallback(supabaseAdmin: any): boolean {
  if (isProdLikeEnv()) return false;
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  return (
    (!envUrl || envUrl === "https://placeholder.supabase.co") &&
    supabaseAdmin?.supabaseUrl === "https://placeholder.supabase.co"
  );
}

interface PinLockoutStatusDetailed {
  locked: boolean;
  secondsLeft: number;
  minsLeft: number;
  failedCount: number;
  checkedRedis: boolean;
  dbAttempts: number;
  checkedDb: boolean;
  serviceUnavailable?: boolean;
}

async function getPinLockoutStatusDetailed(
  bucketKey: string,
  dbLockState?: PinDbLockState | null
): Promise<PinLockoutStatusDetailed> {
  const now = Date.now();
  let failedCount = 0;
  let checkedRedis = false;
  let dbAttempts = 0;
  let checkedDb = false;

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
          failedCount: 0,
          checkedRedis: false,
          dbAttempts: Math.max(MAX_FAILED_PIN_ATTEMPTS, Number(dbLockState.wallet_pin_failed_attempts ?? 0)),
          checkedDb: true,
        };
      }
      // Expired lock timestamp still requires clearing in Postgres
      dbAttempts = Math.max(1, Number(dbLockState.wallet_pin_failed_attempts ?? 0));
      checkedDb = true;
    } else if (
      lockedUntilRaw === undefined &&
      Number(dbLockState.wallet_pin_failed_attempts ?? 0) >= MAX_FAILED_PIN_ATTEMPTS
    ) {
      return {
        locked: true,
        secondsLeft: PIN_LOCKOUT_SECONDS,
        minsLeft: PIN_LOCKOUT_MINUTES,
        failedCount: 0,
        checkedRedis: false,
        dbAttempts: Math.max(MAX_FAILED_PIN_ATTEMPTS, Number(dbLockState.wallet_pin_failed_attempts ?? 0)),
        checkedDb: true,
      };
    } else if (dbLockState.wallet_pin_failed_attempts !== undefined) {
      dbAttempts = Math.max(0, Number(dbLockState.wallet_pin_failed_attempts ?? 0));
      checkedDb = true;
    }
  }

  let redisErrored = false;
  if (isRedisReady()) {
    try {
      const rawCount = await redisConnection.get(bucketKey);
      const count = Number(rawCount || 0);
      checkedRedis = true;
      failedCount = Number.isFinite(count) && count > 0 ? count : 0;
      if (count >= MAX_FAILED_PIN_ATTEMPTS) {
        const ttl = await redisConnection.ttl(bucketKey);
        const secondsLeft = ttl > 0 ? ttl : PIN_LOCKOUT_SECONDS;
        return {
          locked: true,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
          failedCount,
          checkedRedis,
          dbAttempts,
          checkedDb,
        };
      }
      if (dbLockState) {
        return {
          locked: false,
          secondsLeft: 0,
          minsLeft: 0,
          failedCount,
          checkedRedis,
          dbAttempts,
          checkedDb,
        };
      }
    } catch {
      redisErrored = true;
      // Fallback to DB / in-memory store
    }
  }

  // Cross-instance DB fallback when Redis < max, unavailable, or errored (ignore stale dbLockState on Redis error)
  const cleanEmail = extractEmailFromBucket(bucketKey);
  if ((!dbLockState || redisErrored) && cleanEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
    try {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin");
      if (typeof supabaseAdmin?.rpc === "function") {
        const { data, error } = await supabaseAdmin.rpc("check_wallet_pin_lockout", {
          p_user_email: cleanEmail,
        });
        if (!error && data && !data.error) {
          if (Boolean(data.is_locked ?? data.locked)) {
            const secondsLeft = Math.max(1, Number(data.remaining_seconds ?? data.seconds_left ?? PIN_LOCKOUT_SECONDS));
            return {
              locked: true,
              secondsLeft,
              minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
              failedCount,
              checkedRedis,
              dbAttempts: Math.max(MAX_FAILED_PIN_ATTEMPTS, Number(data.failed_attempts ?? data.attempts ?? 0)),
              checkedDb: true,
            };
          }
          if (data.failed_attempts !== undefined || data.attempts !== undefined || data.locked_until !== undefined) {
            const rawAttempts = Math.max(0, Number(data.failed_attempts ?? data.attempts ?? 0));
            // Preserve non-zero flag when an expired locked_until timestamp still needs DB clearing
            dbAttempts = data.locked_until ? Math.max(1, rawAttempts) : rawAttempts;
            checkedDb = true;
          }
        } else if ((error || !data || data?.error) && !canUseMemoryLockoutFallback(supabaseAdmin)) {
          return {
            locked: false,
            serviceUnavailable: true,
            secondsLeft: 0,
            minsLeft: 0,
            failedCount,
            checkedRedis,
            dbAttempts: 0,
            checkedDb: false,
          };
        }
      } else if (!canUseMemoryLockoutFallback(supabaseAdmin)) {
        return {
          locked: false,
          serviceUnavailable: true,
          secondsLeft: 0,
          minsLeft: 0,
          failedCount,
          checkedRedis,
          dbAttempts: 0,
          checkedDb: false,
        };
      }
    } catch {
      const { default: supabaseAdmin } = await import("../utils/dbAdmin").catch(() => ({ default: null as any }));
      if (!canUseMemoryLockoutFallback(supabaseAdmin)) {
        return {
          locked: false,
          serviceUnavailable: true,
          secondsLeft: 0,
          minsLeft: 0,
          failedCount,
          checkedRedis,
          dbAttempts: 0,
          checkedDb: false,
        };
      }
    }
  }

  if (isRedisReady() && isDbBackedPinBucket(bucketKey)) {
    return {
      locked: false,
      secondsLeft: 0,
      minsLeft: 0,
      failedCount,
      checkedRedis,
      dbAttempts,
      checkedDb,
    };
  }

  const rec = memoryPinFailStore.get(bucketKey);
  if (!rec) {
    return { locked: false, secondsLeft: 0, minsLeft: 0, failedCount, checkedRedis, dbAttempts, checkedDb };
  }
  if (rec.expiresAt <= now) {
    memoryPinFailStore.delete(bucketKey);
    return { locked: false, secondsLeft: 0, minsLeft: 0, failedCount, checkedRedis, dbAttempts, checkedDb };
  }
  if (rec.count >= MAX_FAILED_PIN_ATTEMPTS) {
    const secondsLeft = Math.max(1, Math.ceil((rec.expiresAt - now) / 1000));
    return {
      locked: true,
      secondsLeft,
      minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
      failedCount: rec.count,
      checkedRedis,
      dbAttempts,
      checkedDb,
    };
  }
  return {
    locked: false,
    secondsLeft: 0,
    minsLeft: 0,
    failedCount: Math.max(failedCount, rec.count),
    checkedRedis,
    dbAttempts,
    checkedDb,
  };
}

export async function getPinLockoutStatus(
  bucketKey: string,
  dbLockState?: PinDbLockState | null
): Promise<{
  locked: boolean;
  secondsLeft: number;
  minsLeft: number;
  serviceUnavailable?: boolean;
}> {
  const status = await getPinLockoutStatusDetailed(bucketKey, dbLockState);
  return {
    locked: status.locked,
    secondsLeft: status.secondsLeft,
    minsLeft: status.minsLeft,
    ...(status.serviceUnavailable ? { serviceUnavailable: true } : {}),
  };
}

export async function recordFailedPinAttempt(
  bucketKey: string,
  options?: { userId?: string | null; ip?: string | null; path?: string | null }
): Promise<{
  locked: boolean;
  attemptsRemaining: number;
  secondsLeft: number;
  minsLeft: number;
  serviceUnavailable?: boolean;
}> {
  const result = await recordFailedPinAttemptInner(bucketKey, options);
  try {
    const email = extractEmailFromBucket(bucketKey);
    const bucketKind = String(bucketKey).split(":")[0] || "pin";
    import("./securitySignals")
      .then(async (mod) => {
        if (!result.serviceUnavailable) {
          await mod.recordSecuritySignal("wallet_pin_failed", {
            email: email.includes("@") ? email : undefined,
            ip: options?.ip || undefined,
            path: options?.path || undefined,
            detail: `bucket=${bucketKind}`,
          });
          if (result.locked) {
            await mod.recordSecuritySignal("wallet_pin_lockout", {
              email: email.includes("@") ? email : undefined,
              ip: options?.ip || undefined,
              path: options?.path || undefined,
              detail: `bucket=${bucketKind} locked ${result.minsLeft}m`,
            });
          }
        }
      })
      .catch(() => {});
  } catch {}
  return result;
}

async function recordFailedPinAttemptInner(
  bucketKey: string,
  options?: { userId?: string | null }
): Promise<{
  locked: boolean;
  attemptsRemaining: number;
  secondsLeft: number;
  minsLeft: number;
  serviceUnavailable?: boolean;
}> {
  const now = Date.now();

  if (isRedisReady()) {
    try {
      let count = 0;
      let ttl = -1;
      let usedAtomicLua = false;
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
          if (count > 0) {
            usedAtomicLua = true;
          }
        }
      }
      if (!count) {
        count = await redisConnection.incr(bucketKey);
        if (count === 1 || count === MAX_FAILED_PIN_ATTEMPTS) {
          await redisConnection.expire(bucketKey, PIN_LOCKOUT_SECONDS);
          ttl = PIN_LOCKOUT_SECONDS;
        } else if (typeof (redisConnection as any).ttl === "function") {
          ttl = await redisConnection.ttl(bucketKey);
          if (!Number.isFinite(ttl) || ttl < 0) {
            await redisConnection.expire(bucketKey, PIN_LOCKOUT_SECONDS);
            ttl = PIN_LOCKOUT_SECONDS;
          }
        } else {
          ttl = PIN_LOCKOUT_SECONDS;
        }
      }

      // Sync EVERY failed PIN/reset attempt (1..MAX_FAILED_PIN_ATTEMPTS) to Postgres via
      // `record_wallet_pin_attempt` so cross-runtime Web->Edge transitions, Redis evictions,
      // and mixed reset/verify attempts can NEVER exceed 5 total failed attempts.
      // Only skip already-locked floods (count > MAX) once the durable DB lock marker is confirmed.
      const cleanDbEmail = extractEmailFromBucket(bucketKey);
      if (cleanDbEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
        const lockPersistedKey = `pin_db_locked:${bucketKey}`;
        let shouldSyncDb =
          !usedAtomicLua ||
          ttl <= 0 ||
          count <= MAX_FAILED_PIN_ATTEMPTS;

        if (!shouldSyncDb && count > MAX_FAILED_PIN_ATTEMPTS) {
          let lockAlreadyPersisted = false;
          if (typeof (redisConnection as any).get === "function") {
            const persisted = await redisConnection.get(lockPersistedKey).catch(() => null);
            lockAlreadyPersisted = persisted === "1";
          }
          if (!lockAlreadyPersisted) {
            shouldSyncDb = true;
          }
        }

        if (shouldSyncDb) {
          let supabaseAdmin: any = null;
          try {
            ({ default: supabaseAdmin } = await import("../utils/dbAdmin"));
            if (typeof supabaseAdmin?.rpc === "function") {
              const { data: dbData, error: dbErr } = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
                p_user_email: cleanDbEmail,
                p_success: false,
                p_max_attempts: MAX_FAILED_PIN_ATTEMPTS,
                p_lock_minutes: PIN_LOCKOUT_MINUTES,
              });
              if (dbErr || dbData?.error) {
                if (count < MAX_FAILED_PIN_ATTEMPTS && !canUseMemoryLockoutFallback(supabaseAdmin)) {
                  return {
                    locked: false,
                    serviceUnavailable: true,
                    attemptsRemaining: 0,
                    secondsLeft: 0,
                    minsLeft: 0,
                  };
                }
              } else if (!dbData && !canUseMemoryLockoutFallback(supabaseAdmin)) {
                if (count < MAX_FAILED_PIN_ATTEMPTS) {
                  return {
                    locked: false,
                    serviceUnavailable: true,
                    attemptsRemaining: 0,
                    secondsLeft: 0,
                    minsLeft: 0,
                  };
                }
              } else {
                const dbAttempts = Number(dbData?.failed_attempts ?? 0);
                if (dbAttempts > count) {
                  if (
                    dbAttempts < MAX_FAILED_PIN_ATTEMPTS &&
                    typeof (redisConnection as any).set === "function"
                  ) {
                    await redisConnection
                      .set(bucketKey, String(dbAttempts), "EX", ttl > 0 ? ttl : PIN_LOCKOUT_SECONDS)
                      .catch(() => {});
                  }
                  count = dbAttempts;
                }
                if (dbData && Boolean(dbData.is_locked)) {
                  const dbSecs = Math.max(1, Number(dbData.remaining_seconds ?? PIN_LOCKOUT_SECONDS));
                  if (typeof (redisConnection as any).set === "function") {
                    await redisConnection
                      .set(lockPersistedKey, "1", "EX", dbSecs)
                      .catch(() => {});
                  }
                  return {
                    locked: true,
                    attemptsRemaining: 0,
                    secondsLeft: dbSecs,
                    minsLeft: Math.max(1, Math.ceil(dbSecs / 60)),
                  };
                }
                // If Redis was ahead of Postgres (e.g., partial outage), force-persist the lockout
                // timestamp using exact user `id` when available (case-insensitive safe, indexed,
                // no wildcard matching) with a `.gt("wallet_pin_failed_attempts", 0)` CAS guard so a
                // concurrent PIN reset/success is never re-locked.
                if (
                  dbData &&
                  (dbData.failed_attempts === undefined || dbAttempts > 0) &&
                  count >= MAX_FAILED_PIN_ATTEMPTS &&
                  typeof supabaseAdmin?.from === "function"
                ) {
                  const lockSecs = ttl > 0 ? ttl : PIN_LOCKOUT_SECONDS;
                  const lockedUntilIso = new Date(Date.now() + lockSecs * 1000).toISOString();
                  const targetUserId =
                    typeof options?.userId === "string" && options.userId.trim()
                      ? options.userId.trim()
                      : typeof dbData?.user_id === "string" && dbData.user_id.trim()
                      ? dbData.user_id.trim()
                      : null;
                  let updQ: any = supabaseAdmin
                    .from("users")
                    .update({
                      wallet_pin_failed_attempts: Math.max(count, MAX_FAILED_PIN_ATTEMPTS),
                      wallet_pin_locked_until: lockedUntilIso,
                    });
                  updQ = targetUserId
                    ? updQ.eq("id", targetUserId)
                    : updQ.eq("email", cleanDbEmail);
                  if (typeof updQ?.gt === "function") {
                    updQ = updQ.gt("wallet_pin_failed_attempts", 0);
                  } else if (dbAttempts > 0 && typeof updQ?.eq === "function") {
                    updQ = updQ.eq("wallet_pin_failed_attempts", dbAttempts);
                  }
                  const updRes =
                    typeof updQ?.select === "function"
                      ? await updQ.select("id")
                      : await updQ;
                  const updatedRow =
                    !updRes?.error && (!Array.isArray(updRes?.data) || updRes.data.length > 0);
                  if (updatedRow && typeof (redisConnection as any).set === "function") {
                    await redisConnection
                      .set(lockPersistedKey, "1", "EX", lockSecs)
                      .catch(() => {});
                  }
                }
              }
            } else if (!canUseMemoryLockoutFallback(supabaseAdmin) && count < MAX_FAILED_PIN_ATTEMPTS) {
              return {
                locked: false,
                serviceUnavailable: true,
                attemptsRemaining: 0,
                secondsLeft: 0,
                minsLeft: 0,
              };
            }
          } catch {
            if (count < MAX_FAILED_PIN_ATTEMPTS && !canUseMemoryLockoutFallback(supabaseAdmin)) {
              return {
                locked: false,
                serviceUnavailable: true,
                attemptsRemaining: 0,
                secondsLeft: 0,
                minsLeft: 0,
              };
            }
          }
        }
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

  // Cross-instance DB persistence when Redis is unavailable (fail closed on DB errors —
  // never rely solely on process-local memoryPinFailStore across isolates).
  const cleanEmail = extractEmailFromBucket(bucketKey);
  if (cleanEmail.includes("@") && isDbBackedPinBucket(bucketKey)) {
    let supabaseAdmin: any = null;
    try {
      ({ default: supabaseAdmin } = await import("../utils/dbAdmin"));
      if (typeof supabaseAdmin?.rpc === "function") {
        const { data, error } = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
          p_user_email: cleanEmail,
          p_success: false,
          p_max_attempts: MAX_FAILED_PIN_ATTEMPTS,
          p_lock_minutes: PIN_LOCKOUT_MINUTES,
        });
        if (!error && data && !data.error) {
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
      if (!canUseMemoryLockoutFallback(supabaseAdmin)) {
        return {
          locked: false,
          serviceUnavailable: true,
          attemptsRemaining: 0,
          secondsLeft: 0,
          minsLeft: 0,
        };
      }
    } catch {
      if (!canUseMemoryLockoutFallback(supabaseAdmin)) {
        return {
          locked: false,
          serviceUnavailable: true,
          attemptsRemaining: 0,
          secondsLeft: 0,
          minsLeft: 0,
        };
      }
    }
  }

  const existing = memoryPinFailStore.get(bucketKey);
  let count = 1;
  let expiresAt = now + PIN_LOCKOUT_SECONDS * 1000;

  if (existing && existing.expiresAt > now) {
    count = existing.count + 1;
    expiresAt =
      count === MAX_FAILED_PIN_ATTEMPTS ? now + PIN_LOCKOUT_SECONDS * 1000 : existing.expiresAt;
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
      const keysToDelete = resetBucket
        ? [
            pinBucket,
            resetBucket,
            `pin_db_locked:${pinBucket}`,
            `pin_db_locked:${resetBucket}`,
          ]
        : [bucketKey, `pin_db_locked:${bucketKey}`];
      const pipe =
        typeof (redisConnection as any).pipeline === "function"
          ? (redisConnection as any).pipeline()
          : null;
      if (pipe && typeof pipe.del === "function" && typeof pipe.exec === "function") {
        for (const k of keysToDelete) {
          pipe.del(k);
        }
        await pipe.exec().catch(() => {});
      } else {
        await Promise.all(
          keysToDelete.map((k) => redisConnection.del(k).catch(() => {}))
        );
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
  usePassphraseFallback = false,
  dbLockState,
  hasPendingFailures,
  userId,
}: {
  email: string;
  pin?: string | null;
  storedPinHash?: string | null;
  walletUnlockToken?: string | null;
  /**
   * True when `storedPinHash` originated from the zero-downtime `passphrase` fallback
   * column rather than `wallet_pin_hash`, preventing wasted 210k PBKDF2 + 0-row updates.
   */
  usePassphraseFallback?: boolean;
  /** Optional pre-fetched DB lock/attempt columns to avoid redundant clear RPCs on healthy accounts. */
  dbLockState?: PinDbLockState | null;
  /** Optional explicit override when caller already knows whether failure counters are pending. */
  hasPendingFailures?: boolean;
  /** Optional verified users.id for case-insensitive exact-PK CAS lockout fallback. */
  userId?: string | null;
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
    getPinLockoutStatusDetailed(bucketKey, dbLockState),
    tokenSignatureValid ? isWalletUnlockTokenRevoked(cleanEmail, cleanToken) : Promise.resolve(true),
  ]);

  if (lockout.serviceUnavailable) {
    return {
      valid: false,
      error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      statusCode: 503,
      code: "PIN_SERVICE_UNAVAILABLE",
    };
  }

  if (lockout.locked) {
    return {
      valid: false,
      error: `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${lockout.minsLeft} minute${
        lockout.minsLeft === 1 ? "" : "s"
      }.`,
      statusCode: 429,
      code: "PIN_LOCKED",
      retryAfter: lockout.secondsLeft,
    };
  }

  // Enforce DISABLE_LEGACY_PIN_HASH_V1 even if a pre-existing walletUnlockToken is supplied
  if (storedPinHash.trim().startsWith("hash:v1:") && isLegacyPinHashV1Disabled()) {
    emitWalletPinDiagnostic("legacy_hash_v1_disabled", storedPinHash);
    return {
      valid: false,
      error: "Please reset your old PIN to continue.",
      statusCode: 403,
      code: "PIN_RESET_REQUIRED",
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
    if (mutex.unavailable) {
      return {
        valid: false,
        error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
        statusCode: 503,
        code: "PIN_SERVICE_UNAVAILABLE",
      };
    }
    return {
      valid: false,
      error: "PIN check in progress. Try again.",
      statusCode: 429,
      code: "PIN_CHECK_IN_PROGRESS",
    };
  }

  try {
    // Re-check lockout inside mutex; always fetch fresh DB state when Redis is unavailable
    const postMutexLock = await getPinLockoutStatusDetailed(
      bucketKey,
      isRedisReady() ? dbLockState : undefined
    );
    if (postMutexLock.serviceUnavailable) {
      return {
        valid: false,
        error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
        statusCode: 503,
        code: "PIN_SERVICE_UNAVAILABLE",
      };
    }
    if (postMutexLock.locked) {
      return {
        valid: false,
        error: `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${postMutexLock.minsLeft} minute${
          postMutexLock.minsLeft === 1 ? "" : "s"
        }.`,
        statusCode: 429,
        code: "PIN_LOCKED",
        retryAfter: postMutexLock.secondsLeft,
      };
    }

    // Verify hash (supports primary + configured fallback/previous secrets & legacy formats)
    const verifyRes = await verifyWalletPinDetailedAsync(pin.trim(), cleanEmail, storedPinHash);
    if (verifyRes.configError || verifyRes.matchedKid === false) {
      return {
        valid: false,
        error:
          verifyRes.matchedKid === false
            ? "Can't verify your PIN. Try again or use Forgot PIN?"
            : "Can't check your PIN right now. Please try again.",
        statusCode: 503,
        code: "PIN_CONFIG_ERROR",
      };
    }
    if (!verifyRes.valid && verifyRes.legacyFormat === "hash:v1") {
      return {
        valid: false,
        error: "Please reset your old PIN to continue.",
        statusCode: 403,
        code: "PIN_RESET_REQUIRED",
      };
    }
    if (!verifyRes.valid) {
      const failInfo = await recordFailedPinAttempt(bucketKey, { userId });
      if (failInfo.serviceUnavailable) {
        return {
          valid: false,
          error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          statusCode: 503,
          code: "PIN_SERVICE_UNAVAILABLE",
        };
      }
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
    // Compare-and-swap on the active column so a concurrent PIN change/reset is never clobbered
    // and passphrase-fallback users do not waste 210k PBKDF2 + 0-row updates on `wallet_pin_hash`.
    if (verifyRes.needsUpgrade) {
      try {
        const cleanStoredHash = storedPinHash.trim();
        const upgradedHash = await hashWalletPinAsync(pin.trim(), cleanEmail);
        const { default: supabaseAdmin } = await import("../utils/dbAdmin");
        if (typeof supabaseAdmin?.from === "function") {
          if (usePassphraseFallback) {
            const baseQ = supabaseAdmin
              .from("users")
              .update({ passphrase: upgradedHash })
              .eq("email", cleanEmail);
            if (typeof (baseQ as any)?.eq === "function") {
              await (baseQ as any).eq("passphrase", cleanStoredHash);
            } else {
              await baseQ;
            }
          } else {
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
        }
      } catch {}
    }

    // Skip redundant Postgres/Redis clear writes when both stores confirm 0 pending failures
    const hasPendingInRedis = postMutexLock.checkedRedis ? postMutexLock.failedCount > 0 : null;
    const hasPendingInDb =
      hasPendingFailures !== undefined
        ? hasPendingFailures
        : dbLockState !== undefined && dbLockState !== null
        ? Number(dbLockState.wallet_pin_failed_attempts ?? 0) > 0 ||
          Boolean(dbLockState.wallet_pin_locked_until)
        : postMutexLock.checkedDb
        ? postMutexLock.dbAttempts > 0
        : null;

    if (
      hasPendingInRedis === null ||
      hasPendingInDb === null ||
      hasPendingInRedis ||
      hasPendingInDb
    ) {
      await clearFailedPinAttempts(bucketKey, {
        skipDb: hasPendingInDb === false,
      });
    }
    return { valid: true };
  } finally {
    await mutex.release();
  }
}
