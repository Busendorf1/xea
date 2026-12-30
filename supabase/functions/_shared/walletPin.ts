import {
  emitWalletPinDiagnosticEdge,
  hasMasterSecretConfiguredEdge,
  hashWalletPinEdge,
  isLegacyPinHashV1DisabledEdge,
  verifyWalletPinDetailedEdge,
} from "./crypto.ts";
import { hmacSha384HexEdge } from "./cnsa2Crypto.ts";
import { isUpstashQuotaCircuitOpen, isUpstashQuotaErrorMessage, tripUpstashQuotaCircuit } from "./rateLimit.ts";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "./replayGuardDb.ts";
import { recordSecuritySignalEdge } from "./securitySignals.ts";

export const WALLET_UNLOCK_TOKEN_PREFIX = "wut:v1:";
export const WALLET_UNLOCK_TOKEN_TTL_MS = 5 * 60 * 1000;

function normalizeSecretValueEdge(raw: string | undefined): string {
  let s = String(raw || "").trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseCsvUnlockSecretsEdge(raw: string | undefined): string[] {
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
    .map((item) => normalizeSecretValueEdge(item))
    .filter((s) => s.length >= 16);
}

function getWalletUnlockCandidateSecretsEdge(): string[] {
  const rawCandidates = [
    normalizeSecretValueEdge(Deno.env.get("WALLET_UNLOCK_TOKEN_SECRET")),
    normalizeSecretValueEdge(Deno.env.get("PII_ENCRYPTION_KEY")),
    ...parseCsvUnlockSecretsEdge(Deno.env.get("PII_ENCRYPTION_KEY_PREVIOUS")),
    ...parseCsvUnlockSecretsEdge(Deno.env.get("PII_ENCRYPTION_KEY_OLD")),
    normalizeSecretValueEdge(Deno.env.get("EARN_TOKEN_SECRET")),
    normalizeSecretValueEdge(Deno.env.get("AUTH0_SECRET")),
    ...parseCsvUnlockSecretsEdge(Deno.env.get("AUTH0_SECRET_PREVIOUS")),
  ].filter((s) => s.length >= 16 && s !== "xea-default-auth0-secret-key-32ch");

  const unique: string[] = [];
  for (const s of rawCandidates) {
    if (!unique.includes(s)) unique.push(s);
  }
  return unique;
}

function getWalletUnlockSecretEdge(): string {
  return getWalletUnlockCandidateSecretsEdge()[0] || "";
}

async function pinHashFingerprintEdge(storedPinHash: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-384",
    new TextEncoder().encode(storedPinHash.trim()),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

/**
 * Mints a short-lived CNSA 2.0 HMAC-SHA-384 signed wallet unlock token bound to
 * `(email, expMs, sha384(storedPinHash))` — byte-for-byte compatible with Node.js `mintWalletUnlockToken`.
 */
export async function mintWalletUnlockTokenEdge(
  email: string,
  storedPinHash: string,
  ttlMs: number = WALLET_UNLOCK_TOKEN_TTL_MS,
): Promise<string | null> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const cleanHash = String(storedPinHash || "").trim();
  const secret = getWalletUnlockSecretEdge();
  if (!cleanEmail || !cleanHash || !secret) return null;
  const expMs = Date.now() + Math.max(10_000, Math.min(ttlMs, WALLET_UNLOCK_TOKEN_TTL_MS));
  const fp = await pinHashFingerprintEdge(cleanHash);
  const payload = `${WALLET_UNLOCK_TOKEN_PREFIX}${cleanEmail}:${expMs}:${fp}`;
  const sig = await hmacSha384HexEdge(secret, payload);
  return `${WALLET_UNLOCK_TOKEN_PREFIX}${expMs}:${sig}`;
}

/**
 * Verifies a CNSA 2.0 `walletUnlockToken` in constant time inside Deno Edge Functions.
 */
export async function verifyWalletUnlockTokenEdge(
  token: string | null | undefined,
  email: string,
  storedPinHash: string | null | undefined,
): Promise<boolean> {
  const raw = String(token || "").trim();
  const cleanEmail = String(email || "").toLowerCase().trim();
  const cleanHash = String(storedPinHash || "").trim();
  const candidates = getWalletUnlockCandidateSecretsEdge();
  if (!raw.startsWith(WALLET_UNLOCK_TOKEN_PREFIX) || !cleanEmail || !cleanHash || candidates.length === 0) {
    return false;
  }
  const rest = raw.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return false;
  const expMs = Number(rest.slice(0, colonIdx));
  const sigHex = rest.slice(colonIdx + 1).toLowerCase();
  if (!Number.isFinite(expMs) || expMs <= Date.now() || sigHex.length !== 96) {
    return false;
  }
  const fp = await pinHashFingerprintEdge(cleanHash);
  const payload = `${WALLET_UNLOCK_TOKEN_PREFIX}${cleanEmail}:${expMs}:${fp}`;
  for (const secret of candidates) {
    const expectedHex = await hmacSha384HexEdge(secret, payload);
    if (sigHex.length !== expectedHex.length) continue;
    let diff = 0;
    for (let i = 0; i < sigHex.length; i++) {
      diff |= sigHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    if (diff === 0) return true;
  }
  return false;
}

export const PIN_MAX_FAILED_ATTEMPTS = 5;
export const PIN_LOCKOUT_MINUTES = 45;
export const PIN_LOCKOUT_SECONDS = PIN_LOCKOUT_MINUTES * 60; // 2700s
// Shared mutex TTL (10s) with user-action/pin.ts and lib/security/walletPinHelper.ts:
// covers cold Deno/Node 210k PBKDF2-SHA-512 + DB round-trips without stalling retries for 15s.
export const PIN_VERIFY_MUTEX_TTL_SECONDS = 10;

export interface PinLockStatus {
  locked: boolean;
  attempts: number;
  remainingAttempts: number;
  secondsLeft: number;
  minsLeft: number;
  hasPin?: boolean;
  hasExpiredLock?: boolean;
  serviceUnavailable?: boolean;
}

export interface PinVerifyResult {
  valid: boolean;
  statusCode: number;
  error?: string;
  code?: string;
  attemptsLeft?: number;
  retryAfter?: number;
}

function formatLockMessage(secondsLeft: number): {
  error: string;
  minsLeft: number;
  secondsLeft: number;
} {
  const safeSecs = Math.max(1, Math.ceil(secondsLeft));
  const minsLeft = Math.max(1, Math.ceil(safeSecs / 60));
  return {
    error: `Too many wrong PIN attempts. Wallet temporarily locked. Try again in ${minsLeft} minute${
      minsLeft === 1 ? "" : "s"
    }.`,
    minsLeft,
    secondsLeft: safeSecs,
  };
}

function isMissingRpcErrorEdge(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errObj = error as { code?: unknown; message?: unknown };
  const code = String(errObj.code || "").toUpperCase();
  const msg = String(errObj.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    msg.includes("could not find the function") ||
    (msg.includes("function") && msg.includes("does not exist"))
  );
}

function parsePositiveRedisInt(val: unknown): number {
  if (val === null || val === undefined || typeof val === "boolean") return 0;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return 0;
  const n = Number(str);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Reads Web's Redis PIN failure counters (`wallet_pin_fail:<email>` and `wallet_pin_reset_fail:<email>`)
 * via Upstash REST when configured so Edge immediately honors Web's count alongside Postgres
 * using `Math.max(redisAttempts, dbAttempts)`. Never throws; degrades cleanly when Upstash is unset/down.
 */
export async function readRedisPinFailCountEdge(
  cleanEmail: string,
): Promise<{ attempts: number; ttlSeconds: number; checked: boolean }> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const auth = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !auth || isUpstashQuotaCircuitOpen()) {
    return { attempts: 0, ttlSeconds: 0, checked: false };
  }
  const normalized = cleanEmail.toLowerCase().trim();
  if (!normalized) {
    return { attempts: 0, ttlSeconds: 0, checked: false };
  }
  try {
    const pinKey = `wallet_pin_fail:${normalized}`;
    const resetKey = `wallet_pin_reset_fail:${normalized}`;
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["GET", pinKey],
        ["TTL", pinKey],
        ["GET", resetKey],
        ["TTL", resetKey],
      ]),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      return { attempts: 0, ttlSeconds: 0, checked: false };
    }
    const entries = await res.json().catch(() => null);
    if (!Array.isArray(entries)) {
      return { attempts: 0, ttlSeconds: 0, checked: false };
    }
    for (const entry of entries) {
      if (entry?.error && isUpstashQuotaErrorMessage(entry.error)) {
        tripUpstashQuotaCircuit(entry.error);
        return { attempts: 0, ttlSeconds: 0, checked: false };
      }
    }
    const pinCount = parsePositiveRedisInt(entries[0]?.result);
    const pinTtl = parsePositiveRedisInt(entries[1]?.result);
    const resetCount = parsePositiveRedisInt(entries[2]?.result);
    const resetTtl = parsePositiveRedisInt(entries[3]?.result);
    if (pinCount === 0 && resetCount === 0) {
      return { attempts: 0, ttlSeconds: 0, checked: true };
    }
    if (pinCount > resetCount) {
      return {
        attempts: pinCount,
        ttlSeconds: pinTtl > 0 ? pinTtl : PIN_LOCKOUT_SECONDS,
        checked: true,
      };
    }
    if (resetCount > pinCount) {
      return {
        attempts: resetCount,
        ttlSeconds: resetTtl > 0 ? resetTtl : PIN_LOCKOUT_SECONDS,
        checked: true,
      };
    }
    return {
      attempts: pinCount,
      ttlSeconds: Math.max(
        pinTtl > 0 ? pinTtl : PIN_LOCKOUT_SECONDS,
        resetTtl > 0 ? resetTtl : PIN_LOCKOUT_SECONDS,
      ),
      checked: true,
    };
  } catch {
    return { attempts: 0, ttlSeconds: 0, checked: false };
  }
}

function buildServiceUnavailableLockStatus(): PinLockStatus {
  return {
    locked: false,
    attempts: 0,
    remainingAttempts: 0,
    secondsLeft: 0,
    minsLeft: 0,
    serviceUnavailable: true,
  };
}

function buildLockedFromRedisStatus(redisInfo: { attempts: number; ttlSeconds: number }): PinLockStatus {
  const secondsLeft = Math.max(1, redisInfo.ttlSeconds || PIN_LOCKOUT_SECONDS);
  return {
    locked: true,
    attempts: Math.max(PIN_MAX_FAILED_ATTEMPTS, redisInfo.attempts),
    remainingAttempts: 0,
    secondsLeft,
    minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
  };
}

/**
 * Checks DB/user-scoped PIN lockout state via canonical RPC `check_wallet_pin_lockout(p_user_email)`
 * merged with Redis `wallet_pin_fail:<email>` / `wallet_pin_reset_fail:<email>` (`Math.max`),
 * with direct `users.wallet_pin_failed_attempts` / `users.wallet_pin_locked_until` fallback ONLY
 * when the RPC is missing. Fails closed (`serviceUnavailable: true`) on DB lock_timeout / errors.
 */
export async function getPinLockoutStatusDb(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  email: string,
): Promise<PinLockStatus> {
  const cleanEmail = email.toLowerCase().trim();
  const redisPromise = readRedisPinFailCountEdge(cleanEmail);

  let shouldFallbackDirect = typeof supabaseAdmin?.rpc !== "function";
  if (!shouldFallbackDirect) {
    try {
      const [{ data, error }, redisInfo] = await Promise.all([
        supabaseAdmin.rpc("check_wallet_pin_lockout", {
          p_user_email: cleanEmail,
        }),
        redisPromise,
      ]);
      if (!error && data && !data.error) {
        const dbLocked = Boolean(data.is_locked ?? data.locked);
        const rawDbSecondsLeft = Number(data.remaining_seconds ?? data.seconds_left ?? 0);
        const dbSecondsLeft =
          Number.isFinite(rawDbSecondsLeft) && rawDbSecondsLeft > 0 ? rawDbSecondsLeft : 0;
        const dbAttempts = Math.max(0, Number(data.failed_attempts ?? data.attempts ?? 0));
        const attempts = Math.max(dbAttempts, redisInfo.attempts);
        const locked = dbLocked || attempts >= PIN_MAX_FAILED_ATTEMPTS;
        const redisLockedSecs =
          redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS ? redisInfo.ttlSeconds : 0;
        const maxPositiveSecs = Math.max(dbLocked ? dbSecondsLeft : 0, redisLockedSecs);
        const secondsLeft = locked
          ? (maxPositiveSecs > 0 ? Math.max(1, maxPositiveSecs) : PIN_LOCKOUT_SECONDS)
          : 0;
        const hasExpiredLock = !dbLocked && Boolean(data.locked_until);
        return {
          locked,
          attempts,
          remainingAttempts: locked ? 0 : Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
          secondsLeft,
          minsLeft: locked ? Math.max(1, Math.ceil(secondsLeft / 60)) : 0,
          hasPin: data.has_pin !== undefined ? Boolean(data.has_pin) : undefined,
          ...(hasExpiredLock ? { hasExpiredLock: true } : {}),
        };
      }
      if (!error && !data) {
        shouldFallbackDirect = true;
      } else if (isMissingRpcErrorEdge(error)) {
        shouldFallbackDirect = true;
      } else {
        return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
          ? buildLockedFromRedisStatus(redisInfo)
          : buildServiceUnavailableLockStatus();
      }
    } catch {
      const redisInfo = await redisPromise;
      return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
        ? buildLockedFromRedisStatus(redisInfo)
        : buildServiceUnavailableLockStatus();
    }
  }

  const redisInfo = await redisPromise;
  try {
    const { data: uRow, error: uErr } = await supabaseAdmin
      .from("users")
      .select("wallet_pin_hash, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (uErr) {
      return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
        ? buildLockedFromRedisStatus(redisInfo)
        : buildServiceUnavailableLockStatus();
    }

    if (uRow) {
      const lockedMs = uRow.wallet_pin_locked_until
        ? new Date(uRow.wallet_pin_locked_until).getTime()
        : 0;
      const nowMs = Date.now();
      const dbLocked = Number.isFinite(lockedMs) && lockedMs > nowMs;
      const dbAttempts = lockedMs && lockedMs <= nowMs
        ? 0
        : Math.max(0, Number(uRow.wallet_pin_failed_attempts || 0));
      const attempts = Math.max(dbAttempts, redisInfo.attempts);
      const locked = dbLocked || attempts >= PIN_MAX_FAILED_ATTEMPTS;
      if (locked) {
        const dbSecs = dbLocked ? Math.ceil((lockedMs - nowMs) / 1000) : 0;
        const secondsLeft = Math.max(
          1,
          dbSecs,
          redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS ? redisInfo.ttlSeconds : 0,
        );
        return {
          locked: true,
          attempts: Math.max(PIN_MAX_FAILED_ATTEMPTS, attempts),
          remainingAttempts: 0,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
          hasPin: Boolean(uRow.wallet_pin_hash),
        };
      }
      const hasExpiredLock = Boolean(uRow.wallet_pin_locked_until) && lockedMs <= nowMs;
      return {
        locked: false,
        attempts,
        remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
        secondsLeft: 0,
        minsLeft: 0,
        hasPin: Boolean(uRow.wallet_pin_hash),
        ...(hasExpiredLock ? { hasExpiredLock: true } : {}),
      };
    }

    if (redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS) {
      return buildLockedFromRedisStatus(redisInfo);
    }
    return {
      locked: false,
      attempts: redisInfo.attempts,
      remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - redisInfo.attempts),
      secondsLeft: 0,
      minsLeft: 0,
    };
  } catch {
    return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
      ? buildLockedFromRedisStatus(redisInfo)
      : buildServiceUnavailableLockStatus();
  }
}

/**
 * Atomically records a PIN verification attempt (success or failure) via canonical RPC
 * `record_wallet_pin_attempt(p_user_email, p_success, p_max_attempts, p_lock_minutes)`
 * merged with Redis failure count (`Math.max`), failing closed (`serviceUnavailable: true`)
 * whenever DB read/write errors occur (never silently returning `{ locked: false, attempts: 1 }`).
 */
async function clearEdgeRedisPinFailBuckets(cleanEmail: string): Promise<void> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return;
  await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify([
      ["DEL", `wallet_pin_fail:${cleanEmail}`],
      ["DEL", `wallet_pin_reset_fail:${cleanEmail}`],
      ["DEL", `pin_db_locked:wallet_pin_fail:${cleanEmail}`],
      ["DEL", `pin_db_locked:wallet_pin_reset_fail:${cleanEmail}`],
    ]),
    signal: AbortSignal.timeout(1500),
  }).catch(() => {});
}

async function emitEdgePinFailureSignals(
  cleanEmail: string,
  signalBucket: string,
  status: PinLockStatus,
  ctx?: { ip?: string | null; path?: string | null },
): Promise<void> {
  if (status.serviceUnavailable) return;
  const safeEmail = cleanEmail.includes("@") ? cleanEmail : undefined;
  await recordSecuritySignalEdge("wallet_pin_failed", {
    email: safeEmail,
    ip: ctx?.ip || undefined,
    path: ctx?.path || undefined,
    detail: `runtime=edge bucket=${signalBucket}`,
  });
  if (status.locked) {
    await recordSecuritySignalEdge("wallet_pin_lockout", {
      email: safeEmail,
      ip: ctx?.ip || undefined,
      path: ctx?.path || undefined,
      detail: `runtime=edge bucket=${signalBucket} locked ${status.minsLeft}m`,
    });
  }
}

export async function recordPinAttemptDb(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  email: string,
  success: boolean,
  signalBucket = "wallet_pin_fail",
  ctx?: { ip?: string | null; path?: string | null },
): Promise<PinLockStatus> {
  const cleanEmail = email.toLowerCase().trim();

  const redisPromise = success
    ? Promise.resolve({ attempts: 0, ttlSeconds: 0, checked: false })
    : readRedisPinFailCountEdge(cleanEmail);

  let shouldFallbackDirect = typeof supabaseAdmin?.rpc !== "function";
  if (!shouldFallbackDirect) {
    try {
      const [{ data, error }, redisInfo] = await Promise.all([
        supabaseAdmin.rpc("record_wallet_pin_attempt", {
          p_user_email: cleanEmail,
          p_success: success,
          p_max_attempts: PIN_MAX_FAILED_ATTEMPTS,
          p_lock_minutes: PIN_LOCKOUT_MINUTES,
        }),
        redisPromise,
      ]);
      if (!error && data && !data.error) {
        if (success) {
          await clearEdgeRedisPinFailBuckets(cleanEmail);
        }
        const dbAttempts = Math.max(0, Number(data.failed_attempts ?? (success ? 0 : 1)));
        const attempts = success ? dbAttempts : Math.max(dbAttempts, redisInfo.attempts);
        const dbLocked = Boolean(data.is_locked);
        const locked = !success && (dbLocked || attempts >= PIN_MAX_FAILED_ATTEMPTS);
        const rawDbSecondsLeft = Number(data.remaining_seconds ?? 0);
        const dbSecondsLeft =
          Number.isFinite(rawDbSecondsLeft) && rawDbSecondsLeft > 0 ? rawDbSecondsLeft : 0;
        const redisLockedSecs =
          redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS ? redisInfo.ttlSeconds : 0;
        const maxPositiveSecs = Math.max(dbSecondsLeft, redisLockedSecs);
        const secondsLeft = locked
          ? (maxPositiveSecs > 0 ? Math.max(1, maxPositiveSecs) : PIN_LOCKOUT_SECONDS)
          : Math.max(0, dbSecondsLeft);
        const result: PinLockStatus = {
          locked,
          attempts,
          remainingAttempts: locked ? 0 : Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
          secondsLeft,
          minsLeft: locked ? Math.max(1, Math.ceil(secondsLeft / 60)) : 0,
        };
        if (!success) {
          await emitEdgePinFailureSignals(cleanEmail, signalBucket, result, ctx);
        }
        return result;
      }
      if (!error && !data) {
        shouldFallbackDirect = true;
      } else if (isMissingRpcErrorEdge(error)) {
        shouldFallbackDirect = true;
      } else {
        return !success && redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
          ? buildLockedFromRedisStatus(redisInfo)
          : buildServiceUnavailableLockStatus();
      }
    } catch {
      const redisInfo = await redisPromise;
      return !success && redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
        ? buildLockedFromRedisStatus(redisInfo)
        : buildServiceUnavailableLockStatus();
    }
  }

  const redisInfo = await redisPromise;
  try {
    if (success) {
      const updRes = await supabaseAdmin
        .from("users")
        .update({
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        })
        .eq("email", cleanEmail);

      if (updRes?.error) {
        return buildServiceUnavailableLockStatus();
      }

      await clearEdgeRedisPinFailBuckets(cleanEmail);
      return {
        locked: false,
        attempts: 0,
        remainingAttempts: PIN_MAX_FAILED_ATTEMPTS,
        secondsLeft: 0,
        minsLeft: 0,
      };
    }

    const { data: uRow, error: selErr } = await supabaseAdmin
      .from("users")
      .select("wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (selErr) {
      return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
        ? buildLockedFromRedisStatus(redisInfo)
        : buildServiceUnavailableLockStatus();
    }

    const prevLockedMs = uRow?.wallet_pin_locked_until
      ? new Date(uRow.wallet_pin_locked_until).getTime()
      : 0;
    const prevCount = prevLockedMs && prevLockedMs <= Date.now()
      ? 0
      : Math.max(0, Number(uRow?.wallet_pin_failed_attempts || 0));
    const nextCount = Math.max(prevCount + 1, redisInfo.attempts);
    const isNowLocked = nextCount >= PIN_MAX_FAILED_ATTEMPTS;
    const lockedUntil = isNowLocked
      ? new Date(Date.now() + PIN_LOCKOUT_SECONDS * 1000).toISOString()
      : null;

    const updRes = await supabaseAdmin
      .from("users")
      .update({
        wallet_pin_failed_attempts: nextCount,
        wallet_pin_locked_until: lockedUntil,
      })
      .eq("email", cleanEmail);

    if (updRes?.error) {
      return redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
        ? buildLockedFromRedisStatus(redisInfo)
        : buildServiceUnavailableLockStatus();
    }

    const secondsLeft = isNowLocked
      ? Math.max(PIN_LOCKOUT_SECONDS, redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS ? redisInfo.ttlSeconds : 0)
      : 0;
    const result: PinLockStatus = {
      locked: isNowLocked,
      attempts: nextCount,
      remainingAttempts: isNowLocked ? 0 : Math.max(0, PIN_MAX_FAILED_ATTEMPTS - nextCount),
      secondsLeft,
      minsLeft: isNowLocked ? Math.max(1, Math.ceil(secondsLeft / 60)) : 0,
    };
    await emitEdgePinFailureSignals(cleanEmail, signalBucket, result, ctx);
    return result;
  } catch {
    return !success && redisInfo.attempts >= PIN_MAX_FAILED_ATTEMPTS
      ? buildLockedFromRedisStatus(redisInfo)
      : buildServiceUnavailableLockStatus();
  }
}

const MAX_LOCAL_REVOCATIONS = 5000;
const WALLET_REV_L1_TTL_MS = 5_000;
const WALLET_REV_DB_TIMEOUT_MS = 2_000;
const MIN_REVOCATION_EPOCH_MS = 1_000_000_000_000;
const localRevokedBefore = new Map<string, number>();
const localRevokedEmailVersion = new Map<string, number>();
const unlockRevL1CacheEdge = new Map<string, { revokedAtMs: number | null; expiresAt: number }>();
const inFlightUnlockRevLookupsEdge = new Map<string, Promise<number | null>>();

function getUnlockRevEmailVersionEdge(cleanEmail: string): number {
  return localRevokedEmailVersion.get(cleanEmail) || 0;
}

function bumpUnlockRevEmailVersionEdge(cleanEmail: string): number {
  if (localRevokedEmailVersion.has(cleanEmail)) {
    const next = (localRevokedEmailVersion.get(cleanEmail) || 0) + 1;
    localRevokedEmailVersion.delete(cleanEmail);
    localRevokedEmailVersion.set(cleanEmail, next);
    return next;
  }
  if (localRevokedEmailVersion.size >= MAX_LOCAL_REVOCATIONS) {
    const oldest = localRevokedEmailVersion.keys().next().value;
    if (oldest !== undefined) localRevokedEmailVersion.delete(oldest);
  }
  localRevokedEmailVersion.set(cleanEmail, 1);
  return 1;
}

function setUnlockRevL1CacheEdge(cleanEmail: string, revokedAtMs: number | null): void {
  if (unlockRevL1CacheEdge.has(cleanEmail)) {
    unlockRevL1CacheEdge.delete(cleanEmail);
  } else if (unlockRevL1CacheEdge.size >= MAX_LOCAL_REVOCATIONS) {
    const now = Date.now();
    for (const [k, v] of unlockRevL1CacheEdge) {
      if (v.expiresAt <= now) unlockRevL1CacheEdge.delete(k);
    }
    if (unlockRevL1CacheEdge.size >= MAX_LOCAL_REVOCATIONS) {
      const oldest = unlockRevL1CacheEdge.keys().next().value;
      if (oldest !== undefined) unlockRevL1CacheEdge.delete(oldest);
    }
  }
  unlockRevL1CacheEdge.set(cleanEmail, {
    revokedAtMs,
    expiresAt: Date.now() + WALLET_REV_L1_TTL_MS,
  });
}

function parseSessionRevokedAtMsEdge(rawRevoked: unknown): number | null {
  if (rawRevoked == null) return null;
  const trimmed = String(rawRevoked).trim();
  if (!trimmed) return null;
  const parsedMs = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs < MIN_REVOCATION_EPOCH_MS) {
    return null;
  }
  return Math.floor(parsedMs);
}

export function recordLocalWalletRevocationEdge(cleanEmail: string, revokedAtMs: number = Date.now()): void {
  const key = String(cleanEmail || "").toLowerCase().trim();
  const ts = Number(revokedAtMs);
  if (!key || !Number.isFinite(ts) || ts <= 0) return;
  const existing = localRevokedBefore.get(key);
  if (existing !== undefined && ts <= existing) return;
  bumpUnlockRevEmailVersionEdge(key);
  unlockRevL1CacheEdge.delete(key);
  inFlightUnlockRevLookupsEdge.delete(key);
  if (localRevokedBefore.size >= MAX_LOCAL_REVOCATIONS && existing === undefined) {
    const cutoff = Date.now() - WALLET_UNLOCK_TOKEN_TTL_MS - 60_000;
    for (const [k, v] of localRevokedBefore) {
      if (v < cutoff) localRevokedBefore.delete(k);
    }
    if (localRevokedBefore.size >= MAX_LOCAL_REVOCATIONS) {
      const oldest = localRevokedBefore.keys().next().value;
      if (oldest !== undefined) localRevokedBefore.delete(oldest);
    }
  }
  localRevokedBefore.delete(key);
  localRevokedBefore.set(key, ts);
}

async function getLatestSessionRevokedAtMsEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
): Promise<number | null> {
  const now = Date.now();
  const cached = unlockRevL1CacheEdge.get(cleanEmail);
  if (cached) {
    if (cached.expiresAt > now) {
      unlockRevL1CacheEdge.delete(cleanEmail);
      unlockRevL1CacheEdge.set(cleanEmail, cached);
      return cached.revokedAtMs;
    }
    unlockRevL1CacheEdge.delete(cleanEmail);
  }

  const existing = inFlightUnlockRevLookupsEdge.get(cleanEmail);
  if (existing) {
    return existing;
  }

  const capturedVersion = getUnlockRevEmailVersionEdge(cleanEmail);
  const lookupPromise = (async (): Promise<number | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (typeof supabaseAdmin?.from !== "function") return null;
      // deno-lint-ignore no-explicit-any
      const baseQ: any = supabaseAdmin
        .from("user_sessions")
        .select("revoked_at")
        .eq("user_email", cleanEmail);
      if (typeof baseQ?.not !== "function") return null;
      const queryPromise = Promise.resolve(
        baseQ
          .not("revoked_at", "is", null)
          .order("revoked_at", { ascending: false })
          .limit(1),
      );
      // Prevent unhandledRejection if the DB query rejects after timeoutPromise wins the race.
      queryPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("user_sessions wallet revocation lookup timed out")),
          WALLET_REV_DB_TIMEOUT_MS,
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
          if (getUnlockRevEmailVersionEdge(cleanEmail) === capturedVersion) {
            setUnlockRevL1CacheEdge(cleanEmail, null);
          }
          return null;
        }
        console.warn(
          "[walletPin] Postgres user_sessions revocation fallback failed during Upstash outage:",
          error.message || error.code || error,
        );
        return null;
      }

      if (!Array.isArray(data)) return null;
      if (data.length === 0) {
        if (getUnlockRevEmailVersionEdge(cleanEmail) === capturedVersion) {
          setUnlockRevL1CacheEdge(cleanEmail, null);
        }
        return null;
      }

      const revokedMs = parseSessionRevokedAtMsEdge(data[0]?.revoked_at);
      if (revokedMs === null) {
        return null;
      }
      const stillCurrent = getUnlockRevEmailVersionEdge(cleanEmail) === capturedVersion;
      recordLocalWalletRevocationEdge(cleanEmail, revokedMs);
      if (stillCurrent) {
        setUnlockRevL1CacheEdge(cleanEmail, revokedMs);
      }
      return revokedMs;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })().finally(() => {
    if (inFlightUnlockRevLookupsEdge.get(cleanEmail) === lookupPromise) {
      inFlightUnlockRevLookupsEdge.delete(cleanEmail);
    }
  });

  if (inFlightUnlockRevLookupsEdge.size >= MAX_LOCAL_REVOCATIONS) {
    const oldest = inFlightUnlockRevLookupsEdge.keys().next().value;
    if (oldest !== undefined) inFlightUnlockRevLookupsEdge.delete(oldest);
  }
  inFlightUnlockRevLookupsEdge.set(cleanEmail, lookupPromise);
  return lookupPromise;
}

const PIN_LOCK_RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function isWalletUnlockTokenRevokedEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  token: string,
): Promise<boolean> {
  if (!cleanEmail || !token.startsWith(WALLET_UNLOCK_TOKEN_PREFIX)) return true;
  const rest = token.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return true;
  const expMs = Number(rest.slice(0, colonIdx));
  if (!Number.isFinite(expMs) || expMs <= 0) return true;
  const issuedAtApproxMs = expMs - WALLET_UNLOCK_TOKEN_TTL_MS;

  const localTs = localRevokedBefore.get(cleanEmail);
  if (localTs && issuedAtApproxMs < localTs) {
    return true;
  }

  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const auth = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  let upstashAvailable = Boolean(url && auth && !isUpstashQuotaCircuitOpen());
  if (upstashAvailable) {
    try {
      const res = await fetch(
        `${url}/get/${encodeURIComponent(`wallet_unlock_revoked_before:${cleanEmail}`)}`,
        {
          headers: { Authorization: `Bearer ${auth}` },
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!res.ok) {
        if (res.status === 402 || res.status === 429 || res.status === 400) {
          const errText = await res.text().catch(() => "");
          if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
            tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
          }
        }
        upstashAvailable = false;
      } else {
        const data = await res.json().catch(() => null);
        if (!data || data.error) {
          if (data?.error && isUpstashQuotaErrorMessage(data.error)) {
            tripUpstashQuotaCircuit(data.error);
          }
          upstashAvailable = false;
        } else {
          if (data.result != null) {
            const trimmed = String(data.result).trim();
            if (trimmed) {
              const revokedMs = parseSessionRevokedAtMsEdge(trimmed);
              if (revokedMs === null) {
                // Fail closed on corrupt / non-numeric / legacy boolean "1" values
                return true;
              }
              // Cache any newer remote revocation timestamp even if the current token is fresh,
              // so a later transient Upstash outage on this isolate still rejects pre-lock tokens.
              recordLocalWalletRevocationEdge(cleanEmail, revokedMs);
              if (issuedAtApproxMs < revokedMs) {
                return true;
              }
            }
          }
          return false;
        }
      }
    } catch {
      upstashAvailable = false;
    }
  }

  // Upstash is unconfigured, circuit-open, or errored: check bounded L1-cached Postgres
  // user_sessions.revoked_at so device-revocation-triggered walletUnlockToken revocations hold
  // across isolates. Non-revoked users (or partial schema / transient DB blip) retain Rec #6
  // outage continuity because HMAC-SHA-384, 5-min expiry, and sha384(storedPinHash) are verified.
  if (!upstashAvailable) {
    const pgRevokedMs = await getLatestSessionRevokedAtMsEdge(supabaseAdmin, cleanEmail);
    if (pgRevokedMs && issuedAtApproxMs < pgRevokedMs) {
      return true;
    }
  }
  return false;
}

async function acquirePinVerifyLockEdge(
  cleanEmail: string,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin?: any,
): Promise<{ acquired: boolean; unavailable?: boolean; release: () => Promise<void> }> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const auth = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  const lockKey = `lock:pin_verify:${cleanEmail}`;
  const lockOwner = crypto.randomUUID();
  const tryDbPinLock = async (): Promise<{
    acquired: boolean;
    unavailable?: boolean;
    release: () => Promise<void>;
  }> => {
    if (!supabaseAdmin || typeof supabaseAdmin.rpc !== "function") {
      return { acquired: false, unavailable: true, release: async () => {} };
    }
    const dbLock = await dbAcquireReplayGuard(supabaseAdmin, {
      setNx: [{ key: lockKey, value: lockOwner, ttlSeconds: PIN_VERIFY_MUTEX_TTL_SECONDS }],
    });
    if (dbLock.ok) {
      return {
        acquired: true,
        release: async () => {
          await dbReleaseReplayGuard(supabaseAdmin, [lockKey], lockOwner);
        },
      };
    }
    if (!dbLock.unavailable) {
      return { acquired: false, release: async () => {} };
    }
    return { acquired: false, unavailable: true, release: async () => {} };
  };
  if (!url || !auth || isUpstashQuotaCircuitOpen()) {
    return await tryDbPinLock();
  }
  try {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([["SET", lockKey, lockOwner, "EX", PIN_VERIFY_MUTEX_TTL_SECONDS, "NX"]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      return await tryDbPinLock();
    }
    const data = await res.json().catch(() => null);
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry || entry.error) {
      if (entry?.error && isUpstashQuotaErrorMessage(entry.error)) {
        tripUpstashQuotaCircuit(entry.error);
      }
      return await tryDbPinLock();
    }
    if (entry.result === null) {
      return { acquired: false, release: async () => {} };
    }
    if (entry.result !== "OK") {
      return await tryDbPinLock();
    }
    return {
      acquired: true,
      release: async () => {
        await fetch(`${url}/pipeline`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${auth}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([["EVAL", PIN_LOCK_RELEASE_LUA, 1, lockKey, lockOwner]]),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      },
    };
  } catch {
    return await tryDbPinLock();
  }
}

/**
 * Verifies the user's 4-digit wallet PIN against stored `wallet_pin_hash` with
 * fail-closed enforcement and DB/user-scoped 5-attempt -> 45-min lockout protection.
 */
export async function verifyTransactionPinEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  email: string,
  pin: unknown,
  walletUnlockToken?: unknown,
  options?: {
    // Optional pre-fetched user row to avoid duplicate `users` SELECT in hot paths
    preFetchedUser?: Record<string, unknown> | null;
    hasLockCols?: boolean;
  },
): Promise<PinVerifyResult> {
  const cleanEmail = email.toLowerCase().trim();

  const pinStr = String(pin ?? "").trim();
  const hasRawPin = /^\d{4}$/.test(pinStr);
  const tokenStr = typeof walletUnlockToken === "string" ? walletUnlockToken.trim() : "";

  if (!hasRawPin && !tokenStr) {
    return {
      valid: false,
      statusCode: 400,
      error: "Valid 4-digit Wallet PIN is required to authorize this transaction.",
    };
  }

  // Single DB query fetches PIN hash + lockout columns together (or reuse caller's pre-fetched row)
  let hasLockCols = options?.hasLockCols !== false;
  // deno-lint-ignore no-explicit-any
  let user: any = options?.preFetchedUser ?? null;
  // deno-lint-ignore no-explicit-any
  let userErr: any = null;

  if (!user) {
    const primaryRes = await supabaseAdmin
      .from("users")
      .select("wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanEmail)
      .maybeSingle();
    user = primaryRes.data;
    userErr = primaryRes.error;

    if (
      userErr &&
      (userErr.code === "42703" ||
        String(userErr.message || "").includes("wallet_pin_"))
    ) {
      hasLockCols = false;
      const fb = await supabaseAdmin
        .from("users")
        .select("wallet_pin_hash, passphrase")
        .eq("email", cleanEmail)
        .maybeSingle();
      if (fb.error && (fb.error.code === "42703" || String(fb.error.message || "").includes("wallet_pin_hash"))) {
        const fbPass = await supabaseAdmin
          .from("users")
          .select("passphrase")
          .eq("email", cleanEmail)
          .maybeSingle();
        user = fbPass.data;
        userErr = fbPass.error;
      } else {
        user = fb.data;
        userErr = fb.error;
      }
    }
  }

  if (userErr) {
    return {
      valid: false,
      statusCode: 503,
      code: "PIN_SERVICE_UNAVAILABLE",
      error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
    };
  }
  if (!user) {
    return {
      valid: false,
      statusCode: 404,
      error: "User account not found.",
    };
  }

  const userHasLockColFields =
    "wallet_pin_failed_attempts" in user && "wallet_pin_locked_until" in user;
  let hasPendingFailures = true;
  if (hasLockCols && userHasLockColFields) {
    const lockedUntilRaw = typeof user.wallet_pin_locked_until === "string" ? user.wallet_pin_locked_until : null;
    const lockedMs = lockedUntilRaw ? new Date(lockedUntilRaw).getTime() : 0;
    if (Number.isFinite(lockedMs) && lockedMs > Date.now()) {
      const msg = formatLockMessage(Math.ceil((lockedMs - Date.now()) / 1000));
      return {
        valid: false,
        statusCode: 429,
        code: "PIN_LOCKED",
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
    hasPendingFailures = Number(user.wallet_pin_failed_attempts || 0) > 0 || Boolean(lockedUntilRaw);
  } else {
    const lock = await getPinLockoutStatusDb(supabaseAdmin, cleanEmail);
    if (lock.serviceUnavailable) {
      return {
        valid: false,
        statusCode: 503,
        code: "PIN_SERVICE_UNAVAILABLE",
        error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      };
    }
    if (lock.locked) {
      const msg = formatLockMessage(lock.secondsLeft);
      return {
        valid: false,
        statusCode: 429,
        code: "PIN_LOCKED",
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
    hasPendingFailures = lock.attempts > 0 || Boolean(lock.hasExpiredLock);
  }

  const directPinHash =
    typeof user.wallet_pin_hash === "string" ? user.wallet_pin_hash.trim() : "";
  const fallbackPass =
    typeof user.passphrase === "string" ? user.passphrase.trim() : "";
  const storedPinHash = directPinHash ||
    (fallbackPass.startsWith("pin:v2:") ||
      fallbackPass.startsWith("pin:v1:") ||
      fallbackPass.startsWith("hash:v1:")
      ? fallbackPass
      : "");

  // Fail closed when Wallet PIN has not been set up yet
  if (!storedPinHash) {
    return {
      valid: false,
      statusCode: 403,
      code: "PIN_NOT_SET",
      error: "Please set up your 4-digit Wallet PIN in Wallet Settings before transacting.",
    };
  }

  // Enforce DISABLE_LEGACY_PIN_HASH_V1 even if a pre-existing walletUnlockToken is supplied
  if (storedPinHash.startsWith("hash:v1:") && isLegacyPinHashV1DisabledEdge()) {
    await emitWalletPinDiagnosticEdge("legacy_hash_v1_disabled", storedPinHash);
    return {
      valid: false,
      statusCode: 403,
      code: "PIN_RESET_REQUIRED",
      error: "Please reset your old PIN to continue.",
    };
  }

  // Zero-PIN-in-RAM path: accept a valid CNSA 2.0 walletUnlockToken bound to
  // (email, expMs, sha384(storedPinHash)) and NOT revoked by wallet re-lock or logout.
  if (tokenStr) {
    const tokenOk =
      (await verifyWalletUnlockTokenEdge(tokenStr, cleanEmail, storedPinHash)) &&
      !(await isWalletUnlockTokenRevokedEdge(supabaseAdmin, cleanEmail, tokenStr));
    if (tokenOk) {
      return { valid: true, statusCode: 200 };
    }
    if (!hasRawPin) {
      return {
        valid: false,
        statusCode: 401,
        code: "PIN_UNLOCK_EXPIRED",
        error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
      };
    }
  }

  if (
    (storedPinHash.startsWith("pin:v2:") || storedPinHash.startsWith("pin:v1:")) &&
    !hasMasterSecretConfiguredEdge()
  ) {
    await emitWalletPinDiagnosticEdge("config_error", storedPinHash);
    return {
      valid: false,
      statusCode: 503,
      code: "PIN_CONFIG_ERROR",
      error: "Can't check your PIN right now. Please try again.",
    };
  }

  // Also honor Web's Redis failure counter on raw PIN verification so Edge immediately sees
  // Web failures even if Postgres lagged transiently (`Math.max(redisAttempts, dbAttempts)`).
  if (hasLockCols && userHasLockColFields) {
    const redisFailInfo = await readRedisPinFailCountEdge(cleanEmail);
    const dbAttempts = Math.max(0, Number(user.wallet_pin_failed_attempts || 0));
    if (Math.max(dbAttempts, redisFailInfo.attempts) >= PIN_MAX_FAILED_ATTEMPTS) {
      const msg = formatLockMessage(redisFailInfo.ttlSeconds || PIN_LOCKOUT_SECONDS);
      return {
        valid: false,
        statusCode: 429,
        code: "PIN_LOCKED",
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
  }

  // Serialize per-user PIN verification to block parallel 4-digit PBKDF2 brute-force bursts
  const pinLock = await acquirePinVerifyLockEdge(cleanEmail, supabaseAdmin);
  if (!pinLock.acquired) {
    if (pinLock.unavailable) {
      return {
        valid: false,
        statusCode: 503,
        code: "PIN_SERVICE_UNAVAILABLE",
        error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      };
    }
    return {
      valid: false,
      statusCode: 429,
      code: "PIN_CHECK_IN_PROGRESS",
      error: "PIN check in progress. Try again.",
    };
  }

  try {
    // Re-check lockout INSIDE the per-user mutex BEFORE running PBKDF2 so a concurrent
    // queued attempt 6+ can never succeed after attempt 5 locked the account.
    const postMutexLock = await getPinLockoutStatusDb(supabaseAdmin, cleanEmail);
    if (postMutexLock.serviceUnavailable) {
      return {
        valid: false,
        statusCode: 503,
        code: "PIN_SERVICE_UNAVAILABLE",
        error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
      };
    }
    if (postMutexLock.locked) {
      const msg = formatLockMessage(postMutexLock.secondsLeft);
      return {
        valid: false,
        statusCode: 429,
        code: "PIN_LOCKED",
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
    hasPendingFailures =
      hasPendingFailures || postMutexLock.attempts > 0 || Boolean(postMutexLock.hasExpiredLock);

    const verifyRes = await verifyWalletPinDetailedEdge(pinStr, cleanEmail, storedPinHash);
    if (verifyRes.configError || verifyRes.matchedKid === false) {
      return {
        valid: false,
        statusCode: 503,
        code: "PIN_CONFIG_ERROR",
        error:
          verifyRes.matchedKid === false
            ? "Can't verify your PIN. Try again or use Forgot PIN?"
            : "Can't check your PIN right now. Please try again.",
      };
    }
    if (!verifyRes.valid && verifyRes.legacyFormat === "hash:v1") {
      return {
        valid: false,
        statusCode: 403,
        code: "PIN_RESET_REQUIRED",
        error: "Please reset your old PIN to continue.",
      };
    }
    if (!verifyRes.valid) {
      const afterFail = await recordPinAttemptDb(supabaseAdmin, cleanEmail, false);
      if (afterFail.serviceUnavailable) {
        return {
          valid: false,
          statusCode: 503,
          code: "PIN_SERVICE_UNAVAILABLE",
          error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
        };
      }
      if (afterFail.locked) {
        const msg = formatLockMessage(afterFail.secondsLeft);
        return {
          valid: false,
          statusCode: 429,
          code: "PIN_LOCKED",
          error: msg.error,
          retryAfter: msg.secondsLeft,
        };
      }
      return {
        valid: false,
        statusCode: 401,
        code: "INVALID_PIN",
        error: `Incorrect Wallet PIN (${afterFail.remainingAttempts} attempt${
          afterFail.remainingAttempts === 1 ? "" : "s"
        } left before 45-min lockout).`,
        attemptsLeft: afterFail.remainingAttempts,
      };
    }

    // Compare-and-swap on the active column so concurrent PIN changes/resets are never clobbered
    // and passphrase-fallback users are upgraded cleanly without 0-row writes to `wallet_pin_hash`.
    if (verifyRes.needsUpgrade && hasMasterSecretConfiguredEdge()) {
      try {
        if (directPinHash) {
          const upgradedHash = await hashWalletPinEdge(pinStr, cleanEmail);
          const baseQ = supabaseAdmin
            .from("users")
            .update({ wallet_pin_hash: upgradedHash })
            .eq("email", cleanEmail);
          if (typeof baseQ?.eq === "function") {
            await baseQ.eq("wallet_pin_hash", directPinHash);
          } else {
            await baseQ;
          }
        } else if (storedPinHash) {
          const upgradedHash = await hashWalletPinEdge(pinStr, cleanEmail);
          const baseQ = supabaseAdmin
            .from("users")
            .update({ passphrase: upgradedHash })
            .eq("email", cleanEmail);
          if (typeof baseQ?.eq === "function") {
            await baseQ.eq("passphrase", storedPinHash);
          } else {
            await baseQ;
          }
        }
      } catch {
        // Non-blocking transparent upgrade to primary pin:v2:
      }
    }

    if (hasPendingFailures) {
      await recordPinAttemptDb(supabaseAdmin, cleanEmail, true);
    }
    return { valid: true, statusCode: 200 };
  } finally {
    await pinLock.release();
  }
}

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
  "1212",
  "0123",
  "3210",
  "2580",
]);

export function isWeakWalletPin(pin: string): boolean {
  return WEAK_WALLET_PINS.has(pin.trim());
}

export async function hashAndFormatPin(pin: string, email: string): Promise<string> {
  return await hashWalletPinEdge(pin, email.toLowerCase().trim());
}

function isMissingColumnErrorEdge(error: unknown, columnName?: string): boolean {
  if (!error || typeof error !== "object") return false;
  const errObj = error as { code?: unknown; message?: unknown };
  const code = String(errObj.code || "").toUpperCase();
  const msg = String(errObj.message || "");
  const isMissingCode = code === "42703" || code === "PGRST204";
  const isMissingMessage =
    /column .* does not exist|could not find the .* column|schema cache/i.test(msg);
  if (!isMissingCode && !(!code && isMissingMessage)) {
    return false;
  }
  if (!columnName) return true;
  return msg.toLowerCase().includes(columnName.toLowerCase());
}

/**
 * Atomically resets a user's Wallet PIN, clears failed attempt counters, and applies
 * a 24-hour withdrawal/transfer security hold via `reset_wallet_pin_atomic` RPC
 * with a single-UPDATE fallback on `public.users`.
 */
export async function resetWalletPinEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  userId: string,
  email: string,
  hashedPin: string,
  securityHoldUntilIso: string,
): Promise<{ ok: boolean; error?: unknown }> {
  const cleanEmail = email.toLowerCase().trim();
  try {
    const { data, error } = await supabaseAdmin.rpc("reset_wallet_pin_atomic", {
      p_email: cleanEmail,
      p_pin_hash: hashedPin,
      p_hold_until: securityHoldUntilIso,
    });
    if (!error && data && data.success === true) {
      return { ok: true };
    }
  } catch {
    // Fallback to single-update reset below
  }

  let { error: updErr } = await supabaseAdmin
    .from("users")
    .update({
      wallet_pin_hash: hashedPin,
      security_hold_until: securityHoldUntilIso,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    })
    .eq("id", userId);

  if (updErr) {
    const missingPinHashCol = isMissingColumnErrorEdge(updErr, "wallet_pin_hash");
    const missingFailedAttemptsCol = isMissingColumnErrorEdge(updErr, "wallet_pin_failed_attempts");
    const missingLockedUntilCol = isMissingColumnErrorEdge(updErr, "wallet_pin_locked_until");
    if (missingPinHashCol || missingFailedAttemptsCol || missingLockedUntilCol) {
      const fallbackPayload: Record<string, unknown> = {
        ...(missingPinHashCol ? { passphrase: hashedPin } : { wallet_pin_hash: hashedPin }),
        security_hold_until: securityHoldUntilIso,
        ...(missingFailedAttemptsCol ? {} : { wallet_pin_failed_attempts: 0 }),
        ...(missingLockedUntilCol ? {} : { wallet_pin_locked_until: null }),
      };
      const fb = await supabaseAdmin.from("users").update(fallbackPayload).eq("id", userId);
      updErr = fb.error;
    }
  }

  if (updErr) {
    return { ok: false, error: updErr };
  }
  return { ok: true };
}
