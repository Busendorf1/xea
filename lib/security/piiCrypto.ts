import crypto from "crypto";
import { promisify } from "util";
import { env } from "../env";
import {
  CNSA2_HKDF_INFO_BLIND_INDEX_V2,
  CNSA2_HKDF_INFO_PASSPHRASE_V2,
  CNSA2_HKDF_INFO_PII_V2,
  CNSA2_HKDF_INFO_PIN_SALT_V2,
  ENCRYPTION_PREFIX_V1,
  ENCRYPTION_PREFIX_V2,
  hkdfSha384,
  isEncryptedFieldValue,
  isOneWayHashValue,
  isWalletPinHashValue,
  ONE_WAY_HASH_PREFIX_V1,
  ONE_WAY_HASH_PREFIX_V2,
  WALLET_PIN_PREFIX_V1,
  WALLET_PIN_PREFIX_V2,
} from "./cnsa2Crypto";

const pbkdf2Async = promisify(crypto.pbkdf2);

const PBKDF2_V1_ITERATIONS = 100_000;
const PBKDF2_V1_KEYLEN = 32;
const PBKDF2_V2_ITERATIONS = 210_000;
const PBKDF2_V2_KEYLEN = 48; // 384-bit CNSA 2.0 derived key
const PII_V2_AAD = Buffer.from(ENCRYPTION_PREFIX_V2, "utf8");
const PIN_PROOF_L1_MAX = 10_000;
const PIN_PROOF_TTL_MS = 5 * 60 * 1000;
const PIN_PROOF_TTL_SECONDS = 300;
const l1PinProofCache = new Map<string, number>();

function getL1PinProof(proofKey: string): boolean {
  const expiresAt = l1PinProofCache.get(proofKey);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    l1PinProofCache.delete(proofKey);
    return false;
  }
  return true;
}

function setL1PinProof(proofKey: string): void {
  const now = Date.now();
  if (l1PinProofCache.has(proofKey)) {
    l1PinProofCache.delete(proofKey);
  } else if (l1PinProofCache.size >= PIN_PROOF_L1_MAX) {
    let scanned = 0;
    for (const [k, exp] of l1PinProofCache.entries()) {
      if (exp <= now) l1PinProofCache.delete(k);
      scanned += 1;
      if (l1PinProofCache.size < PIN_PROOF_L1_MAX || scanned >= 4) break;
    }
    if (l1PinProofCache.size >= PIN_PROOF_L1_MAX) {
      const oldest = l1PinProofCache.keys().next().value;
      if (oldest) l1PinProofCache.delete(oldest);
    }
  }
  l1PinProofCache.set(proofKey, now + PIN_PROOF_TTL_MS);
}

/**
 * Computes a keyed CNSA 2.0 HMAC-SHA-384 proof key bound to `(email, pin, storedHash)`.
 * Any PIN change or reset changes `storedHash`, automatically invalidating cached proofs.
 */
export function computeWalletPinProofKey(
  email: string,
  pin: string,
  storedHash: string
): string {
  const emailLower = String(email).trim().toLowerCase();
  const cleanPin = String(pin).trim();
  const cleanHash = String(storedHash).trim();
  const rawSecret = getRawMasterSecret();
  return crypto
    .createHmac("sha384", rawSecret)
    .update(`pin-verified-v1:${emailLower}:${cleanPin}:${cleanHash}`)
    .digest("hex");
}

export { isEncryptedFieldValue, isWalletPinHashValue, isOneWayHashValue };

/**
 * Resolves the raw platform master secret with fail-closed production enforcement.
 */
function getRawMasterSecret(): string {
  const rawSecret =
    process.env.PII_ENCRYPTION_KEY ||
    process.env.EARN_TOKEN_SECRET ||
    process.env.AUTH0_SECRET ||
    env.AUTH0_SECRET;

  const isProduction =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true";

  if (!rawSecret || rawSecret === "xea-default-auth0-secret-key-32ch") {
    if (isProduction) {
      throw new Error(
        "🚨 CRITICAL SECURITY ERROR: PII_ENCRYPTION_KEY, EARN_TOKEN_SECRET, or AUTH0_SECRET must be configured in production. Default fallback keys are strictly rejected."
      );
    }
    return "xea-default-auth0-secret-key-32ch";
  }

  return rawSecret.trim();
}

/**
 * Legacy v1 deterministic 32-byte (256-bit) AES/HMAC key (preserved for 100% backward compatibility
 * with existing `enc:v1:`, `pin:v1:`, and `phone_hash` records).
 */
function getLegacyMasterEncryptionKeyV1(): Buffer {
  const rawSecret = getRawMasterSecret();
  return crypto.createHash("sha256").update(`xea-aes256gcm:${rawSecret}`).digest();
}

/**
 * Encrypts a sensitive string at the application layer using NSA CNSA 2.0 standards:
 *  - Per-record 16-byte CSPRNG salt + HKDF-SHA-384 -> unique 256-bit AES key
 *  - Authenticated AES-256-GCM (96-bit CSPRNG IV, 128-bit auth tag, AAD-bound version header)
 *
 * Returns `enc:v2:<salt_hex>:<iv_hex>:<auth_tag_hex>:<ciphertext_hex>`.
 * Idempotent: if the value is already encrypted (`enc:v2:...` or `enc:v1:...`), returns it unchanged.
 */
export function encryptSensitiveField(plaintext: string | null | undefined): string | null {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = String(plaintext).trim();
  if (!trimmed) return "";
  if (isEncryptedFieldValue(trimmed) || trimmed.startsWith("PLACEHOLDER")) return trimmed;

  const rawSecret = getRawMasterSecret();
  const salt = crypto.randomBytes(16);
  const key = hkdfSha384(rawSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
  const iv = crypto.randomBytes(12); // 96-bit IV recommended by NIST SP 800-38D for AES-GCM
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(PII_V2_AAD);
  const encrypted = Buffer.concat([cipher.update(trimmed, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTION_PREFIX_V2}${salt.toString("hex")}:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts either a CNSA 2.0 `enc:v2:...` (HKDF-SHA-384 + AES-256-GCM + AAD) or
 * legacy `enc:v1:...` (SHA-256 + AES-256-GCM) ciphertext back to plaintext.
 * Backwards-compatible: if the input does not have an `enc:v*:` prefix, returns it as-is.
 */
export function decryptSensitiveField(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value);

  if (raw.startsWith(ENCRYPTION_PREFIX_V2)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V2.length).split(":");
      if (parts.length !== 4) return null;

      const [saltHex, ivHex, authTagHex, cipherHex] = parts;
      const salt = Buffer.from(saltHex, "hex");
      const iv = Buffer.from(ivHex, "hex");
      const authTag = Buffer.from(authTagHex, "hex");
      const encrypted = Buffer.from(cipherHex, "hex");
      if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16) return null;

      const rawSecret = getRawMasterSecret();
      const key = hkdfSha384(rawSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(PII_V2_AAD);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return decrypted.toString("utf8");
    } catch {
      return null;
    }
  }

  if (raw.startsWith(ENCRYPTION_PREFIX_V1)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V1.length).split(":");
      if (parts.length !== 3) return null;

      const [ivHex, authTagHex, cipherHex] = parts;
      const key = getLegacyMasterEncryptionKeyV1();
      const iv = Buffer.from(ivHex, "hex");
      const authTag = Buffer.from(authTagHex, "hex");
      const encrypted = Buffer.from(cipherHex, "hex");

      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return decrypted.toString("utf8");
    } catch {
      return null;
    }
  }

  return raw;
}

/**
 * Irreversible one-way CNSA 2.0 HMAC-SHA-384 hash for security passphrases and tokens.
 * Cannot be decrypted even with the master key.
 */
export function hashPassphraseOneWay(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (isOneWayHashValue(trimmed) || isEncryptedFieldValue(trimmed)) {
    return trimmed;
  }
  const rawSecret = getRawMasterSecret();
  const key = hkdfSha384(rawSecret, "xea-passphrase-salt-v2", CNSA2_HKDF_INFO_PASSPHRASE_V2, 48);
  const digest = crypto.createHmac("sha384", key).update(`passphrase:v2:${trimmed}`).digest("hex");
  return `${ONE_WAY_HASH_PREFIX_V2}${digest}`;
}

/**
 * Hashes a 4-digit Wallet PIN using non-blocking CNSA 2.0 PBKDF2-HMAC-SHA-512
 * (210,000 iterations, 384-bit derived key) combined with a 16-byte CSPRNG salt
 * and HKDF-SHA-384 / HMAC-SHA-384 master-key + normalized email pepper.
 * Returns `pin:v2:<salt_hex>:<derived_key_hex>`.
 */
export function hashWalletPin(pin: string, email: string): Promise<string> {
  return hashWalletPinAsync(pin, email);
}

/**
 * Non-blocking asynchronous PBKDF2-HMAC-SHA-512 hash offloaded to libuv's C++ thread pool
 * so the Node.js event loop is never blocked under high concurrency (500M+ user traffic).
 */
export async function hashWalletPinAsync(pin: string, email: string): Promise<string> {
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    throw new Error("Wallet PIN must be exactly 4 digits.");
  }
  const cleanEmail = String(email).trim().toLowerCase();
  const rawSecret = getRawMasterSecret();
  const randomSalt = crypto.randomBytes(16);
  const pinSaltKey = hkdfSha384(rawSecret, randomSalt, CNSA2_HKDF_INFO_PIN_SALT_V2, 48);
  const compositeSalt = crypto
    .createHmac("sha384", pinSaltKey)
    .update(`wallet-pin-salt-v2:${cleanEmail}:`)
    .update(randomSalt)
    .digest();

  const derived = await pbkdf2Async(
    `pin:v2:${cleanEmail}:${cleanPin}`,
    compositeSalt,
    PBKDF2_V2_ITERATIONS,
    PBKDF2_V2_KEYLEN,
    "sha512"
  );

  return `${WALLET_PIN_PREFIX_V2}${randomSalt.toString("hex")}:${derived.toString("hex")}`;
}

/**
 * Verifies a 4-digit Wallet PIN asynchronously using `pbkdf2Async` in constant time.
 * Supports CNSA 2.0 `pin:v2:` as well as legacy `pin:v1:` and `hash:v1:`.
 */
export function verifyWalletPin(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  return verifyWalletPinAsync(pin, email, storedHash);
}

/**
 * Non-blocking asynchronous PIN verification offloaded to libuv's C++ worker pool
 * with constant-time comparison (`crypto.timingSafeEqual`).
 */
export async function verifyWalletPinAsync(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!pin || !email || !storedHash) return false;
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) return false;

  const cleanEmail = String(email).trim().toLowerCase();
  const rawStored = String(storedHash).trim();
  if (!rawStored) return false;

  try {
    const proofKey = computeWalletPinProofKey(cleanEmail, cleanPin, rawStored);
    if (getL1PinProof(proofKey)) {
      return true;
    }

    let redisMod: { default?: any; isRedisReady?: () => boolean } | null = null;
    try {
      redisMod = await import("../redis");
    } catch {
      redisMod = null;
    }
    const redisConnection = redisMod?.default;
    const redisReady = typeof redisMod?.isRedisReady === "function" ? redisMod.isRedisReady() : false;

    if (redisReady && typeof redisConnection?.get === "function") {
      try {
        const cachedProof = await redisConnection.get(`pin:verified:v1:${proofKey}`);
        if (cachedProof === "1") {
          setL1PinProof(proofKey);
          return true;
        }
      } catch {}
    }

    let isMatch = false;

    if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
      if (parts.length !== 2) return false;
      const [saltHex, expectedHex] = parts;
      const randomSalt = Buffer.from(saltHex, "hex");
      const expectedBuf = Buffer.from(expectedHex, "hex");
      if (randomSalt.length !== 16 || expectedBuf.length !== PBKDF2_V2_KEYLEN) return false;

      const rawSecret = getRawMasterSecret();
      const pinSaltKey = hkdfSha384(rawSecret, randomSalt, CNSA2_HKDF_INFO_PIN_SALT_V2, 48);
      const compositeSalt = crypto
        .createHmac("sha384", pinSaltKey)
        .update(`wallet-pin-salt-v2:${cleanEmail}:`)
        .update(randomSalt)
        .digest();

      const candidateBuf = await pbkdf2Async(
        `pin:v2:${cleanEmail}:${cleanPin}`,
        compositeSalt,
        PBKDF2_V2_ITERATIONS,
        PBKDF2_V2_KEYLEN,
        "sha512"
      );

      isMatch = crypto.timingSafeEqual(candidateBuf, expectedBuf);
    } else if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V1.length).split(":");
      if (parts.length !== 2) return false;
      const [saltHex, expectedHex] = parts;
      const randomSalt = Buffer.from(saltHex, "hex");
      const expectedBuf = Buffer.from(expectedHex, "hex");
      if (randomSalt.length !== 16 || expectedBuf.length !== PBKDF2_V1_KEYLEN) return false;

      const masterKey = getLegacyMasterEncryptionKeyV1();
      const compositeSalt = crypto
        .createHmac("sha256", masterKey)
        .update(`wallet-pin-salt:${cleanEmail}:`)
        .update(randomSalt)
        .digest();

      const candidateBuf = await pbkdf2Async(
        `pin:${cleanEmail}:${cleanPin}`,
        compositeSalt,
        PBKDF2_V1_ITERATIONS,
        PBKDF2_V1_KEYLEN,
        "sha256"
      );

      isMatch = crypto.timingSafeEqual(candidateBuf, expectedBuf);
    } else if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1)) {
      const expectedHex = rawStored.slice(ONE_WAY_HASH_PREFIX_V1.length);
      const candidateHex = crypto
        .createHash("sha256")
        .update(`xea-wallet-pin-v1:${cleanEmail}:${cleanPin}`)
        .digest("hex");
      const a = Buffer.from(candidateHex, "hex");
      const b = Buffer.from(expectedHex, "hex");
      if (a.length !== b.length) return false;
      isMatch = crypto.timingSafeEqual(a, b);
    }

    if (isMatch) {
      setL1PinProof(proofKey);
      if (redisReady && typeof redisConnection?.set === "function") {
        redisConnection
          .set(`pin:verified:v1:${proofKey}`, "1", "EX", PIN_PROOF_TTL_SECONDS)
          .catch(() => {});
      }
    }

    return isMatch;
  } catch {
    return false;
  }
}

/**
 * Generates an HMAC-SHA256 blind index for O(1) equality lookups without exposing plaintext PII.
 * Preserved for 100% compatibility with existing indexed `phone_hash` columns.
 */
export function blindHashPII(value: string | null | undefined): string {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const key = getLegacyMasterEncryptionKeyV1();
  return crypto.createHmac("sha256", key).update(normalized).digest("hex");
}

/**
 * Generates a CNSA 2.0 HKDF-SHA-384 / HMAC-SHA-384 blind index for O(1) equality lookups.
 */
export function blindHashPIICnsa2(value: string | null | undefined): string {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const rawSecret = getRawMasterSecret();
  const key = hkdfSha384(rawSecret, "xea-blind-index-salt-v2", CNSA2_HKDF_INFO_BLIND_INDEX_V2, 48);
  return crypto.createHmac("sha384", key).update(normalized).digest("hex");
}

/**
 * Computes the PostgreSQL trigger-compatible SHA-256 phone hash (`xea-phone-v1:<digits>`).
 */
export function hashPhoneSqlCompatible(phone: string | null | undefined): string {
  if (!phone) return "";
  const raw = String(phone).trim();
  if (!raw || raw.startsWith("PLACEHOLDER")) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return crypto.createHash("sha256").update(`xea-phone-v1:${digits}`).digest("hex");
}

/**
 * Returns CNSA 2.0 (HMAC-SHA-384), legacy HMAC-SHA-256 (`blindHashPII`), and SQL trigger
 * (`xea-phone-v1:`) hash candidates so application and SQL-level `phone_hash` lookups stay 100% compatible.
 */
export function getPhoneBlindHashCandidates(phone: string | null | undefined): string[] {
  if (!phone) return [];
  const raw = String(phone).trim();
  if (!raw || raw.startsWith("PLACEHOLDER")) return [];
  const digits = raw.replace(/\D/g, "");
  const candidates = [
    digits ? blindHashPIICnsa2(digits) : "",
    blindHashPIICnsa2(raw),
    digits ? blindHashPII(digits) : "",
    blindHashPII(raw),
    hashPhoneSqlCompatible(raw),
  ].filter(Boolean);
  return Array.from(new Set(candidates));
}

export function matchesBlindOrSqlPhoneHash(
  phone: string | null | undefined,
  storedHash: string | null | undefined
): boolean {
  if (!phone || !storedHash) return false;
  const target = String(storedHash).trim().toLowerCase();
  if (!target) return false;
  const targetBuf = Buffer.from(target, "utf8");
  for (const candidate of getPhoneBlindHashCandidates(phone)) {
    const candBuf = Buffer.from(candidate.toLowerCase(), "utf8");
    if (candBuf.length === targetBuf.length && crypto.timingSafeEqual(candBuf, targetBuf)) {
      return true;
    }
  }
  return false;
}

/**
 * Coarsens a verified 18+ date of birth to birth-year-only (`YYYY-01-01`)
 * so exact calendar birthdays (month/day) are never stored in the database,
 * while preserving age-bracket targeting compatibility.
 */
export function coarsenDobToBirthYear(dobStr: string | null | undefined): string | null {
  if (!dobStr) return null;
  const parsed = new Date(dobStr);
  if (isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  if (year < 1900 || year > new Date().getUTCFullYear()) return null;
  return `${year}-01-01`;
}

/**
 * Transparently decrypts encrypted PII fields (`enc:v2:` and legacy `enc:v1:`)
 * on a user profile row before returning to the authenticated owner.
 */
export function decryptProfilePII<T extends Record<string, any>>(user: T | null): T | null {
  if (!user) return null;
  const copy: Record<string, any> = { ...user };
  if (isEncryptedFieldValue(copy.phone)) {
    copy.phone = decryptSensitiveField(copy.phone) || "";
  }
  if (isEncryptedFieldValue(copy.firstName)) {
    copy.firstName = decryptSensitiveField(copy.firstName) || "";
  }
  if (isEncryptedFieldValue(copy.lastName)) {
    copy.lastName = decryptSensitiveField(copy.lastName) || "";
  }
  const fallbackPassphrasePin = isWalletPinHashValue(copy.passphrase) ? copy.passphrase : "";
  if ("wallet_pin_hash" in copy || fallbackPassphrasePin) {
    const effectiveHash = copy.wallet_pin_hash || fallbackPassphrasePin;
    copy.has_wallet_pin = Boolean(effectiveHash && String(effectiveHash).trim() !== "");
  } else if (typeof copy.has_wallet_pin !== "boolean") {
    copy.has_wallet_pin = false;
  }
  delete copy.wallet_pin_hash;
  delete copy.passphrase;
  return copy as T;
}

/**
 * Masks a phone number for client-facing profile/SSR responses so browser DevTools
 * cannot extract the full registered phone number used for withdrawal verification.
 * Example: "+2348012345678" -> "••••••••5678"
 */
export function maskPhoneNumber(phone: string | null | undefined): string {
  if (!phone || typeof phone !== "string") return "";
  const trimmed = phone.trim();
  if (!trimmed) return "";
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length <= 4) return "••••";
  return `${"•".repeat(Math.min(8, digits.length - 4))}${digits.slice(-4)}`;
}

/**
 * Masks a private email address so raw email local-parts or domains are never exposed in public UI labels.
 * Example: "advertiser@example.com" -> "ad***@ex***.com"
 */
export function maskPrivateEmail(email: string | null | undefined): string {
  if (!email) return "";
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "Sponsor";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const visibleLocal = local.slice(0, Math.min(2, local.length));
  const dotIdx = domain.lastIndexOf(".");
  const domainName = dotIdx > 0 ? domain.slice(0, dotIdx) : domain;
  const domainExt = dotIdx > 0 ? domain.slice(dotIdx) : "";
  const visibleDomain = domainName.slice(0, Math.min(2, domainName.length));
  return `${visibleLocal}***@${visibleDomain}***${domainExt}`;
}
