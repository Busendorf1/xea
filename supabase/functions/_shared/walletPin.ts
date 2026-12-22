import { hasMasterSecretConfiguredEdge, hashWalletPinEdge, verifyWalletPinDetailedEdge } from "./crypto.ts";
import { hmacSha384HexEdge } from "./cnsa2Crypto.ts";
import { isUpstashQuotaCircuitOpen, isUpstashQuotaErrorMessage, tripUpstashQuotaCircuit } from "./rateLimit.ts";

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

export interface PinLockStatus {
  locked: boolean;
  attempts: number;
  remainingAttempts: number;
  secondsLeft: number;
  minsLeft: number;
  hasPin?: boolean;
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

/**
 * Checks DB/user-scoped PIN lockout state via canonical RPC `check_wallet_pin_lockout(p_user_email)`
 * with direct `users.wallet_pin_failed_attempts` / `users.wallet_pin_locked_until` fallback.
 * Never reads spoofable IP headers or stores rate-limit state in volatile memory.
 */
export async function getPinLockoutStatusDb(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  email: string,
): Promise<PinLockStatus> {
  const cleanEmail = email.toLowerCase().trim();

  try {
    const { data, error } = await supabaseAdmin.rpc("check_wallet_pin_lockout", {
      p_user_email: cleanEmail,
    });
    if (!error && data) {
      const locked = Boolean(data.is_locked ?? data.locked);
      const secondsLeft = Math.max(0, Number(data.remaining_seconds ?? data.seconds_left ?? 0));
      const attempts = Math.max(0, Number(data.failed_attempts ?? data.attempts ?? 0));
      return {
        locked,
        attempts,
        remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
        secondsLeft,
        minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
        hasPin: data.has_pin !== undefined ? Boolean(data.has_pin) : undefined,
      };
    }
  } catch {
    // Fallback to direct users column read if RPC not yet deployed
  }

  try {
    const { data: uRow, error: uErr } = await supabaseAdmin
      .from("users")
      .select("wallet_pin_hash, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (!uErr && uRow) {
      const lockedMs = uRow.wallet_pin_locked_until
        ? new Date(uRow.wallet_pin_locked_until).getTime()
        : 0;
      const nowMs = Date.now();
      if (lockedMs > nowMs) {
        const secondsLeft = Math.ceil((lockedMs - nowMs) / 1000);
        const attempts = Math.max(
          PIN_MAX_FAILED_ATTEMPTS,
          Number(uRow.wallet_pin_failed_attempts || PIN_MAX_FAILED_ATTEMPTS),
        );
        return {
          locked: true,
          attempts,
          remainingAttempts: 0,
          secondsLeft,
          minsLeft: Math.max(1, Math.ceil(secondsLeft / 60)),
          hasPin: Boolean(uRow.wallet_pin_hash),
        };
      }
      const attempts = lockedMs && lockedMs <= nowMs
        ? 0
        : Math.max(0, Number(uRow.wallet_pin_failed_attempts || 0));
      return {
        locked: false,
        attempts,
        remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
        secondsLeft: 0,
        minsLeft: 0,
        hasPin: Boolean(uRow.wallet_pin_hash),
      };
    }
  } catch {
    // Schema before lockout columns
  }

  return {
    locked: false,
    attempts: 0,
    remainingAttempts: PIN_MAX_FAILED_ATTEMPTS,
    secondsLeft: 0,
    minsLeft: 0,
  };
}

/**
 * Atomically records a PIN verification attempt (success or failure) via canonical RPC
 * `record_wallet_pin_attempt(p_user_email, p_success, p_max_attempts, p_lock_minutes)`
 * with direct column fallback on `public.users`.
 */
export async function recordPinAttemptDb(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  email: string,
  success: boolean,
): Promise<PinLockStatus> {
  const cleanEmail = email.toLowerCase().trim();

  if (success) {
    const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
    const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
    if (url && token) {
      await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify([
          ["DEL", `wallet_pin_fail:${cleanEmail}`, `wallet_pin_reset_fail:${cleanEmail}`],
        ]),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
    }
  }

  try {
    const { data, error } = await supabaseAdmin.rpc("record_wallet_pin_attempt", {
      p_user_email: cleanEmail,
      p_success: success,
      p_max_attempts: PIN_MAX_FAILED_ATTEMPTS,
      p_lock_minutes: PIN_LOCKOUT_MINUTES,
    });
    if (!error && data) {
      const attempts = Math.max(0, Number(data.failed_attempts ?? (success ? 0 : 1)));
      const locked = Boolean(data.is_locked ?? (!success && attempts >= PIN_MAX_FAILED_ATTEMPTS));
      const secondsLeft = Math.max(
        0,
        Number(data.remaining_seconds ?? (locked ? PIN_LOCKOUT_SECONDS : 0)),
      );
      return {
        locked,
        attempts,
        remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - attempts),
        secondsLeft,
        minsLeft: locked ? Math.max(1, Math.ceil(secondsLeft / 60)) : 0,
      };
    }
  } catch {
    // Direct fallback below
  }

  try {
    if (success) {
      await supabaseAdmin
        .from("users")
        .update({
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        })
        .eq("email", cleanEmail);

      return {
        locked: false,
        attempts: 0,
        remainingAttempts: PIN_MAX_FAILED_ATTEMPTS,
        secondsLeft: 0,
        minsLeft: 0,
      };
    }

    const { data: uRow } = await supabaseAdmin
      .from("users")
      .select("wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanEmail)
      .maybeSingle();

    const prevLockedMs = uRow?.wallet_pin_locked_until
      ? new Date(uRow.wallet_pin_locked_until).getTime()
      : 0;
    const prevCount = prevLockedMs && prevLockedMs <= Date.now()
      ? 0
      : Math.max(0, Number(uRow?.wallet_pin_failed_attempts || 0));
    const nextCount = prevCount + 1;
    const isNowLocked = nextCount >= PIN_MAX_FAILED_ATTEMPTS;
    const lockedUntil = isNowLocked
      ? new Date(Date.now() + PIN_LOCKOUT_SECONDS * 1000).toISOString()
      : null;

    await supabaseAdmin
      .from("users")
      .update({
        wallet_pin_failed_attempts: nextCount,
        wallet_pin_locked_until: lockedUntil,
      })
      .eq("email", cleanEmail);

    return {
      locked: isNowLocked,
      attempts: nextCount,
      remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - nextCount),
      secondsLeft: isNowLocked ? PIN_LOCKOUT_SECONDS : 0,
      minsLeft: isNowLocked ? PIN_LOCKOUT_MINUTES : 0,
    };
  } catch {
    // Ignore if columns absent before migration
  }

  return {
    locked: false,
    attempts: success ? 0 : 1,
    remainingAttempts: success ? PIN_MAX_FAILED_ATTEMPTS : PIN_MAX_FAILED_ATTEMPTS - 1,
    secondsLeft: 0,
    minsLeft: 0,
  };
}

const localRevokedBefore = new Map<string, number>();

export function recordLocalWalletRevocationEdge(cleanEmail: string, revokedAtMs: number = Date.now()): void {
  const key = String(cleanEmail || "").toLowerCase().trim();
  if (!key) return;
  if (localRevokedBefore.size > 5000) {
    const cutoff = Date.now() - WALLET_UNLOCK_TOKEN_TTL_MS - 60_000;
    for (const [k, ts] of localRevokedBefore) {
      if (ts < cutoff) localRevokedBefore.delete(k);
    }
  }
  localRevokedBefore.set(key, revokedAtMs);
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

  if (userErr || !user) {
    return {
      valid: false,
      statusCode: 404,
      error: "User account not found.",
    };
  }

  let hasPendingFailures = true;
  if (hasLockCols) {
    const lockedUntilRaw = typeof user.wallet_pin_locked_until === "string" ? user.wallet_pin_locked_until : null;
    const lockedMs = lockedUntilRaw ? new Date(lockedUntilRaw).getTime() : 0;
    if (Number.isFinite(lockedMs) && lockedMs > Date.now()) {
      const msg = formatLockMessage(Math.ceil((lockedMs - Date.now()) / 1000));
      return {
        valid: false,
        statusCode: 429,
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
    hasPendingFailures = Number(user.wallet_pin_failed_attempts || 0) > 0 || Boolean(lockedUntilRaw);
  } else {
    const lock = await getPinLockoutStatusDb(supabaseAdmin, cleanEmail);
    if (lock.locked) {
      const msg = formatLockMessage(lock.secondsLeft);
      return {
        valid: false,
        statusCode: 429,
        error: msg.error,
        retryAfter: msg.secondsLeft,
      };
    }
    hasPendingFailures = lock.attempts > 0;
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

async function isWalletUnlockTokenRevokedEdge(
  cleanEmail: string,
  token: string,
): Promise<boolean> {
  const rest = token.slice(WALLET_UNLOCK_TOKEN_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return true;
  const expMs = Number(rest.slice(0, colonIdx));
  if (!Number.isFinite(expMs)) return true;
  const issuedAtApproxMs = expMs - WALLET_UNLOCK_TOKEN_TTL_MS;

  const localTs = localRevokedBefore.get(cleanEmail);
  if (localTs && issuedAtApproxMs < localTs) {
    return true;
  }

  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const auth = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !auth) return false;
  if (isUpstashQuotaCircuitOpen()) return true;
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
      return true;
    }
    const data = await res.json().catch(() => null);
    if (data?.error) {
      if (isUpstashQuotaErrorMessage(data.error)) {
        tripUpstashQuotaCircuit(data.error);
      }
      return true;
    }
    const revokedMs = Number(data?.result);
    if (Number.isFinite(revokedMs) && revokedMs > 0 && issuedAtApproxMs < revokedMs) {
      localRevokedBefore.set(cleanEmail, revokedMs);
      return true;
    }
  } catch {
    // Fail closed when revocation store is configured but unreachable
    return true;
  }
  return false;
}

const PIN_LOCK_RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function acquirePinVerifyLockEdge(
  cleanEmail: string,
): Promise<{ acquired: boolean; unavailable?: boolean; release: () => Promise<void> }> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const auth = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !auth) return { acquired: true, release: async () => {} };
  if (isUpstashQuotaCircuitOpen()) {
    return { acquired: false, unavailable: true, release: async () => {} };
  }
  const lockKey = `lock:pin_verify:${cleanEmail}`;
  const lockOwner = crypto.randomUUID();
  try {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([["SET", lockKey, lockOwner, "EX", 15, "NX"]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorMessage(errText)) {
          tripUpstashQuotaCircuit(errText || `HTTP ${res.status}`);
        }
      }
      return { acquired: false, unavailable: true, release: async () => {} };
    }
    const data = await res.json().catch(() => null);
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry || entry.error) {
      if (entry?.error && isUpstashQuotaErrorMessage(entry.error)) {
        tripUpstashQuotaCircuit(entry.error);
      }
      return { acquired: false, unavailable: true, release: async () => {} };
    }
    if (entry.result !== "OK") {
      return { acquired: false, release: async () => {} };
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
    return { acquired: false, unavailable: true, release: async () => {} };
  }
}

  // Zero-PIN-in-RAM path: accept a valid CNSA 2.0 walletUnlockToken bound to
  // (email, expMs, sha384(storedPinHash)) and NOT revoked by wallet re-lock or logout.
  if (tokenStr) {
    const tokenOk =
      (await verifyWalletUnlockTokenEdge(tokenStr, cleanEmail, storedPinHash)) &&
      !(await isWalletUnlockTokenRevokedEdge(cleanEmail, tokenStr));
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
    console.error("CRITICAL: Missing PII_ENCRYPTION_KEY / AUTH0_SECRET secret on Edge Function during PIN verification.");
    return {
      valid: false,
      statusCode: 503,
      code: "PIN_CONFIG_ERROR",
      error: "Something went wrong, please try again.",
    };
  }

  // Serialize per-user PIN verification to block parallel 4-digit PBKDF2 brute-force bursts
  const pinLock = await acquirePinVerifyLockEdge(cleanEmail);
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
    const verifyRes = await verifyWalletPinDetailedEdge(pinStr, cleanEmail, storedPinHash);
    if (verifyRes.configError) {
      return {
        valid: false,
        statusCode: 503,
        code: "PIN_CONFIG_ERROR",
        error: "Something went wrong, please try again.",
      };
    }
    if (!verifyRes.valid) {
      const afterFail = await recordPinAttemptDb(supabaseAdmin, cleanEmail, false);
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

    // Compare-and-swap on `wallet_pin_hash` so concurrent PIN changes/resets are never clobbered
    if (verifyRes.needsUpgrade && hasMasterSecretConfiguredEdge() && directPinHash) {
      try {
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
  "2580",
]);

export function isWeakWalletPin(pin: string): boolean {
  return WEAK_WALLET_PINS.has(pin.trim());
}

export async function hashAndFormatPin(pin: string, email: string): Promise<string> {
  return await hashWalletPinEdge(pin, email.toLowerCase().trim());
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

  if (updErr && String(updErr.message || "").includes("wallet_pin")) {
    const fallbackPayload: Record<string, unknown> = {
      ...(String(updErr.message || "").includes("wallet_pin_hash")
        ? { passphrase: hashedPin }
        : { wallet_pin_hash: hashedPin }),
      security_hold_until: securityHoldUntilIso,
    };
    const fb = await supabaseAdmin.from("users").update(fallbackPayload).eq("id", userId);
    updErr = fb.error;
  }

  if (updErr) {
    return { ok: false, error: updErr };
  }
  return { ok: true };
}
