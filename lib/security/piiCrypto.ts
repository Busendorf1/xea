import crypto from "crypto";
import { maskPhoneNumberUnified } from "../utils/phoneFormat";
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

function pbkdf2Async(
  password: string,
  salt: Buffer,
  iterations: number,
  keylen: number,
  digest: string
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, iterations, keylen, digest, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

const PBKDF2_V1_ITERATIONS = 100_000;
const PBKDF2_V1_KEYLEN = 32;
const PBKDF2_V2_ITERATIONS = 210_000;
const PBKDF2_V2_KEYLEN = 48; // 384-bit CNSA 2.0 derived key
const PIN_V2_KID_PREFIX = "k_";
const PIN_V2_KID_REGEX = /^k_[0-9a-f]{8}$/;
const MAX_LEGACY_PIN_CANDIDATE_SECRETS = 6;
const PII_V2_AAD = Buffer.from(ENCRYPTION_PREFIX_V2, "utf8");

/**
 * Derives a short, non-secret deterministic key-ID tag (`k_<8hex>`) from a master secret
 * using domain-separated SHA-384 so `pin:v2:` verification targets only matching secret(s)
 * instead of burning PBKDF2-HMAC-SHA-512 across every configured candidate secret.
 */
export function deriveWalletPinKeyId(secret: string): string {
  const digest = crypto
    .createHash("sha384")
    .update(`xea-pin-kid-v2:${secret}`)
    .digest("hex");
  return `${PIN_V2_KID_PREFIX}${digest.slice(0, 8)}`;
}

function isTaggedWalletPinV2Hash(storedHash: string): boolean {
  if (!storedHash.startsWith(WALLET_PIN_PREFIX_V2)) return false;
  const parts = storedHash.slice(WALLET_PIN_PREFIX_V2.length).split(":");
  return parts.length === 3 && PIN_V2_KID_REGEX.test(parts[0]);
}

type WalletPinDiagnosticReason =
  | "unknown_kid"
  | "malformed_hash"
  | "legacy_hash_v1_disabled"
  | "config_error";

type WalletPinHashFormat =
  | "pin:v2:tagged"
  | "pin:v2:untagged"
  | "pin:v1"
  | "hash:v1"
  | "unknown";

const PIN_DIAGNOSTIC_LOG_WINDOW_MS = 60_000;
const PIN_DIAGNOSTIC_MAX_STATIC_KEYS = 32;
const PIN_DIAGNOSTIC_MAX_UNKNOWN_KID_KEYS = 64;
const pinDiagnosticLastLogged = new Map<string, number>();
const pinUnknownKidLastLogged = new Map<string, number>();

function classifyWalletPinHashFormat(rawStored: string): WalletPinHashFormat {
  if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
    const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
    if (parts.length === 3 && PIN_V2_KID_REGEX.test(parts[0])) return "pin:v2:tagged";
    if (parts.length === 2) return "pin:v2:untagged";
    return "unknown";
  }
  if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) return "pin:v1";
  if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1)) return "hash:v1";
  return "unknown";
}

function shouldEmitPinDiagnostic(throttleKey: string, isUnknownKidBucket: boolean): boolean {
  const now = Date.now();
  const bucket = isUnknownKidBucket ? pinUnknownKidLastLogged : pinDiagnosticLastLogged;
  const maxKeys = isUnknownKidBucket
    ? PIN_DIAGNOSTIC_MAX_UNKNOWN_KID_KEYS
    : PIN_DIAGNOSTIC_MAX_STATIC_KEYS;

  const prev = bucket.get(throttleKey);
  if (prev !== undefined && now >= prev && now - prev < PIN_DIAGNOSTIC_LOG_WINDOW_MS) {
    return false;
  }
  if (prev === undefined && bucket.size >= maxKeys) {
    for (const [k, ts] of bucket.entries()) {
      if (now < ts || now - ts >= PIN_DIAGNOSTIC_LOG_WINDOW_MS) {
        bucket.delete(k);
      }
    }
    if (bucket.size >= maxKeys) {
      return false;
    }
  }
  bucket.set(throttleKey, now);
  return true;
}

/**
 * Emits a strictly non-sensitive, per-reason/per-kid throttled structured diagnostic warning
 * for non-match Wallet PIN verification failures (key mismatch, malformed hash, disabled
 * legacy format, or secret config errors). Never logs PINs, emails, salts, digests, or secrets.
 */
function logWalletPinVerifyDiagnostic(params: {
  reason: WalletPinDiagnosticReason;
  hashFormat: WalletPinHashFormat;
  candidateSecrets: string[];
  matchedKid?: boolean;
  storedKid?: string;
}): void {
  try {
    const safeStoredKid =
      params.reason === "unknown_kid" &&
      params.storedKid &&
      PIN_V2_KID_REGEX.test(params.storedKid)
        ? params.storedKid
        : undefined;
    const candidateCount = params.candidateSecrets.length;
    const activePrimaryKid =
      candidateCount > 0 ? deriveWalletPinKeyId(params.candidateSecrets[0]) : undefined;
    const isUnknownKid = params.reason === "unknown_kid";
    const throttleKey = isUnknownKid
      ? `${params.reason}:${safeStoredKid ?? "invalid"}:${activePrimaryKid ?? "none"}`
      : `${params.reason}:${params.hashFormat}`;

    if (!shouldEmitPinDiagnostic(throttleKey, isUnknownKid)) {
      return;
    }

    const primaryKidMatches =
      safeStoredKid && activePrimaryKid ? safeStoredKid === activePrimaryKid : undefined;

    const payload: Record<string, string | number | boolean> = {
      event: "wallet_pin_verify_diagnostic",
      runtime: "web",
      reason: params.reason,
      hashFormat: params.hashFormat,
      candidateCount,
    };
    if (params.matchedKid !== undefined) payload.matchedKid = params.matchedKid;
    if (safeStoredKid) payload.storedKid = safeStoredKid;
    if (activePrimaryKid) payload.activePrimaryKid = activePrimaryKid;
    if (primaryKidMatches !== undefined) payload.primaryKidMatches = primaryKidMatches;

    console.warn("[piiCrypto] wallet_pin_verify_diagnostic", JSON.stringify(payload));

    const detailParts = [
      "runtime=web",
      `reason=${params.reason}`,
      `format=${params.hashFormat}`,
      `candidates=${candidateCount}`,
    ];
    if (safeStoredKid) detailParts.push(`storedKid=${safeStoredKid}`);
    if (activePrimaryKid) detailParts.push(`activePrimaryKid=${activePrimaryKid}`);
    void import("./securitySignals")
      .then((mod) =>
        mod.recordSecuritySignal("wallet_pin_config_error", {
          detail: detailParts.join(" "),
        })
      )
      .catch(() => {});
  } catch {
    // Diagnostics must never break PIN verification flow
  }
}

/**
 * Public throttled diagnostic emitter for pre-verification short-circuit paths
 * (e.g., `DISABLE_LEGACY_PIN_HASH_V1` rejection before calling `verifyWalletPinDetailedAsync`).
 * Never logs PINs, emails, salts, digests, or master secrets.
 */
export function emitWalletPinDiagnostic(
  reason: WalletPinDiagnosticReason,
  storedHash: string | null | undefined
): void {
  let candidateSecrets: string[] = [];
  try {
    candidateSecrets = getCandidateMasterSecrets();
  } catch {
    candidateSecrets = [];
  }
  const rawStored = typeof storedHash === "string" ? storedHash.trim() : "";
  logWalletPinVerifyDiagnostic({
    reason,
    hashFormat: rawStored ? classifyWalletPinHashFormat(rawStored) : "unknown",
    candidateSecrets,
  });
}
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
 * Resolves deduplicated, trimmed candidate master secrets in priority order.
 * Primary secret (index 0) is ALWAYS used for new encryption & `pin:v2:` hashing.
 * Additional configured secrets (previous rotated keys, `EARN_TOKEN_SECRET`, `AUTH0_SECRET`)
 * are ONLY tried during PIN verification so PINs created before a secret was added/rotated
 * continue to work and auto-upgrade transparently without false "wrong PIN" lockouts.
 */
function normalizeMasterSecret(raw: string | undefined): string {
  if (!raw) return "";
  let s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isEvenHex(value: string): boolean {
  return value.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(value);
}

function parseCsvSecrets(raw: string | undefined): string[] {
  if (!raw) return [];
  let body = raw.trim();
  if (!body) return [];
  const first = body[0];
  if (
    body.length >= 2 &&
    (first === '"' || first === "'") &&
    body.endsWith(first) &&
    !body.slice(1, -1).includes(first)
  ) {
    body = body.slice(1, -1).trim();
  }
  return body
    .split(",")
    .map((s) => normalizeMasterSecret(s))
    .filter((s) => s.length >= 16);
}

export function getCandidateMasterSecrets(): string[] {
  const isProduction =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true";

  const rawCandidates = [
    normalizeMasterSecret(process.env.PII_ENCRYPTION_KEY),
    ...parseCsvSecrets(process.env.PII_ENCRYPTION_KEY_PREVIOUS),
    ...parseCsvSecrets(process.env.PII_ENCRYPTION_KEY_OLD),
    normalizeMasterSecret(process.env.EARN_TOKEN_SECRET),
    normalizeMasterSecret(process.env.AUTH0_SECRET),
    ...parseCsvSecrets(process.env.AUTH0_SECRET_PREVIOUS),
  ].filter(Boolean);

  const unique: string[] = [];
  for (const s of rawCandidates) {
    if (isProduction && (s === "xea-default-auth0-secret-key-32ch" || s.length < 16)) continue;
    if (!unique.includes(s)) unique.push(s);
  }

  if (unique.length === 0) {
    if (isProduction) {
      throw new Error(
        "🚨 CRITICAL SECURITY ERROR: PII_ENCRYPTION_KEY, EARN_TOKEN_SECRET, or AUTH0_SECRET must be configured in production. Default fallback keys are strictly rejected."
      );
    }
    return ["xea-default-auth0-secret-key-32ch"];
  }

  return unique;
}

/**
 * Resolves the primary platform master secret with fail-closed production enforcement.
 */
function getRawMasterSecret(): string {
  return getCandidateMasterSecrets()[0];
}

/**
 * Legacy v1 deterministic 32-byte (256-bit) AES/HMAC key (preserved for 100% backward compatibility
 * with existing `enc:v1:`, `pin:v1:`, and `phone_hash` records).
 */
function getLegacyMasterEncryptionKeyV1(secretOverride?: string): Buffer {
  const rawSecret = secretOverride || getRawMasterSecret();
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
  const raw = String(value).trim();

  if (raw.startsWith(ENCRYPTION_PREFIX_V2)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V2.length).split(":");
      if (parts.length !== 4) return null;

      const [saltHex, ivHex, authTagHex, cipherHex] = parts;
      if (
        !isEvenHex(saltHex) ||
        !isEvenHex(ivHex) ||
        !isEvenHex(authTagHex) ||
        !isEvenHex(cipherHex)
      ) {
        return null;
      }
      const salt = Buffer.from(saltHex, "hex");
      const iv = Buffer.from(ivHex, "hex");
      const authTag = Buffer.from(authTagHex, "hex");
      const encrypted = Buffer.from(cipherHex, "hex");
      if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16) return null;

      const candidates = getCandidateMasterSecrets();
      for (const rawSecret of candidates) {
        try {
          const key = hkdfSha384(rawSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
          const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAAD(PII_V2_AAD);
          decipher.setAuthTag(authTag);
          const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
          return decrypted.toString("utf8");
        } catch {
          // Try next configured candidate secret
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  if (raw.startsWith(ENCRYPTION_PREFIX_V1)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V1.length).split(":");
      if (parts.length !== 3) return null;

      const [ivHex, authTagHex, cipherHex] = parts;
      if (!isEvenHex(ivHex) || !isEvenHex(authTagHex) || !isEvenHex(cipherHex)) {
        return null;
      }
      const iv = Buffer.from(ivHex, "hex");
      const authTag = Buffer.from(authTagHex, "hex");
      const encrypted = Buffer.from(cipherHex, "hex");

      const candidates = getCandidateMasterSecrets();
      for (const rawSecret of candidates) {
        try {
          const key = getLegacyMasterEncryptionKeyV1(rawSecret);
          const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAuthTag(authTag);
          const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
          return decrypted.toString("utf8");
        } catch {
          // Try next configured candidate secret
        }
      }
      return null;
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
 * (210,000 iterations, 384-bit derived key) combined with a 16-byte CSPRNG salt,
 * a non-secret master-secret key-ID tag (`k_<8hex>`), and HKDF-SHA-384 / HMAC-SHA-384
 * master-key + normalized email pepper.
 * Returns `pin:v2:k_<8hex>:<salt_hex>:<derived_key_hex>`.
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
  const kid = deriveWalletPinKeyId(rawSecret);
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

  return `${WALLET_PIN_PREFIX_V2}${kid}:${randomSalt.toString("hex")}:${derived.toString("hex")}`;
}

/**
 * Verifies a 4-digit Wallet PIN asynchronously using `pbkdf2Async` in constant time.
 * Supports tagged CNSA 2.0 `pin:v2:k_<kid>:`, legacy untagged `pin:v2:`, `pin:v1:`, and `hash:v1:`.
 */
export function verifyWalletPin(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  return verifyWalletPinAsync(pin, email, storedHash);
}

export interface WalletPinVerifyDetails {
  valid: boolean;
  needsUpgrade: boolean;
  matchedPrimarySecret: boolean;
  configError?: boolean;
  legacyFormat?: "pin:v1" | "hash:v1";
  matchedKid?: boolean;
}

export function isLegacyPinHashV1Disabled(): boolean {
  return String(process.env.DISABLE_LEGACY_PIN_HASH_V1 || "").trim().toLowerCase() === "true";
}

/**
 * Verifies a 4-digit Wallet PIN asynchronously using `pbkdf2Async` in constant time
 * and reports whether the stored hash should be transparently upgraded to CNSA 2.0 `pin:v2:`
 * with the current primary secret (e.g., matched via legacy `pin:v1:`, `hash:v1:`, or a
 * configured fallback/previous master secret).
 *
 * Surfaces `configError: true` when no master secret is configured in production so callers
 * return 503 instead of falsely charging a failed PIN attempt.
 */
export async function verifyWalletPinDetailedAsync(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<WalletPinVerifyDetails> {
  if (!pin || !email || !storedHash) {
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
  }
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const rawStored = String(storedHash).trim();
  if (!rawStored) {
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
  }

  // Enforce DISABLE_LEGACY_PIN_HASH_V1 before secret resolution or L1/Redis proof caches so
  // toggling the flag immediately rejects deprecated unsalted hash:v1: PINs (matching Edge).
  if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1) && isLegacyPinHashV1Disabled()) {
    let diagCandidates: string[] = [];
    try {
      diagCandidates = getCandidateMasterSecrets();
    } catch {
      diagCandidates = [];
    }
    logWalletPinVerifyDiagnostic({
      reason: "legacy_hash_v1_disabled",
      hashFormat: "hash:v1",
      candidateSecrets: diagCandidates,
    });
    return { valid: false, needsUpgrade: true, matchedPrimarySecret: false, legacyFormat: "hash:v1" };
  }

  let candidateSecrets: string[] = [];
  try {
    candidateSecrets = getCandidateMasterSecrets();
  } catch {
    logWalletPinVerifyDiagnostic({
      reason: "config_error",
      hashFormat: classifyWalletPinHashFormat(rawStored),
      candidateSecrets: [],
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }

  try {
    // Pre-validate hash format and match key-ID for tagged `pin:v2:k_<8hex>:...` hashes
    // before proof-key derivation or L1/Redis lookups so unknown/malformed inputs fail
    // closed immediately with 0 Redis calls and 0 PBKDF2 calls.
    let preMatchedV2Candidates: Array<{ secret: string; index: number }> | null = null;
    let parsedV2Parts: string[] | null = null;
    let parsedV1Parts: string[] | null = null;
    if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
      if (parts.length === 3) {
        const [kid, saltHex, expectedHex] = parts;
        if (
          !PIN_V2_KID_REGEX.test(kid) ||
          !isEvenHex(saltHex) ||
          !isEvenHex(expectedHex) ||
          saltHex.length !== 32 ||
          expectedHex.length !== PBKDF2_V2_KEYLEN * 2
        ) {
          logWalletPinVerifyDiagnostic({
            reason: "malformed_hash",
            hashFormat: classifyWalletPinHashFormat(rawStored),
            candidateSecrets,
          });
          return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
        }
        preMatchedV2Candidates = [];
        for (let i = 0; i < candidateSecrets.length; i++) {
          if (deriveWalletPinKeyId(candidateSecrets[i]) === kid) {
            preMatchedV2Candidates.push({ secret: candidateSecrets[i], index: i });
          }
        }
        if (preMatchedV2Candidates.length === 0) {
          logWalletPinVerifyDiagnostic({
            reason: "unknown_kid",
            hashFormat: "pin:v2:tagged",
            candidateSecrets,
            matchedKid: false,
            storedKid: kid,
          });
          return {
            valid: false,
            needsUpgrade: false,
            matchedPrimarySecret: false,
            matchedKid: false,
            configError: true,
          };
        }
        parsedV2Parts = parts;
      } else if (parts.length === 2) {
        const [saltHex, expectedHex] = parts;
        if (
          !isEvenHex(saltHex) ||
          !isEvenHex(expectedHex) ||
          saltHex.length !== 32 ||
          expectedHex.length !== PBKDF2_V2_KEYLEN * 2
        ) {
          logWalletPinVerifyDiagnostic({
            reason: "malformed_hash",
            hashFormat: "pin:v2:untagged",
            candidateSecrets,
          });
          return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
        }
        parsedV2Parts = parts;
      } else {
        logWalletPinVerifyDiagnostic({
          reason: "malformed_hash",
          hashFormat: "unknown",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
    } else if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V1.length).split(":");
      if (parts.length !== 2) {
        logWalletPinVerifyDiagnostic({
          reason: "malformed_hash",
          hashFormat: "pin:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const [saltHex, expectedHex] = parts;
      if (
        !isEvenHex(saltHex) ||
        !isEvenHex(expectedHex) ||
        saltHex.length !== 32 ||
        expectedHex.length !== PBKDF2_V1_KEYLEN * 2
      ) {
        logWalletPinVerifyDiagnostic({
          reason: "malformed_hash",
          hashFormat: "pin:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      parsedV1Parts = parts;
    }

    const proofKey = computeWalletPinProofKey(cleanEmail, cleanPin, rawStored);
    const isTaggedV2 = isTaggedWalletPinV2Hash(rawStored);
    if (getL1PinProof(proofKey)) {
      return {
        valid: true,
        needsUpgrade: !isTaggedV2,
        matchedPrimarySecret: true,
        ...(isTaggedV2 ? { matchedKid: true } : {}),
      };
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
          return {
            valid: true,
            needsUpgrade: !isTaggedV2,
            matchedPrimarySecret: true,
            ...(isTaggedV2 ? { matchedKid: true } : {}),
          };
        }
      } catch {}
    }

    let isMatch = false;
    let matchedPrimarySecret = false;
    let needsUpgrade = false;
    let matchedKid: boolean | undefined = undefined;

    if (parsedV2Parts) {
      if (parsedV2Parts.length === 3 && preMatchedV2Candidates) {
        const [, saltHex, expectedHex] = parsedV2Parts;
        const randomSalt = Buffer.from(saltHex, "hex");
        const expectedBuf = Buffer.from(expectedHex, "hex");
        matchedKid = true;

        for (const entry of preMatchedV2Candidates) {
          const pinSaltKey = hkdfSha384(
            entry.secret,
            randomSalt,
            CNSA2_HKDF_INFO_PIN_SALT_V2,
            48
          );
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

          if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
            isMatch = true;
            matchedPrimarySecret = entry.index === 0;
            needsUpgrade = entry.index !== 0;
            break;
          }
        }
      } else if (parsedV2Parts.length === 2) {
        const [saltHex, expectedHex] = parsedV2Parts;
        const randomSalt = Buffer.from(saltHex, "hex");
        const expectedBuf = Buffer.from(expectedHex, "hex");

        const legacyCandidates = candidateSecrets.slice(0, MAX_LEGACY_PIN_CANDIDATE_SECRETS);
        for (let i = 0; i < legacyCandidates.length; i++) {
          const pinSaltKey = hkdfSha384(
            legacyCandidates[i],
            randomSalt,
            CNSA2_HKDF_INFO_PIN_SALT_V2,
            48
          );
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

          if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
            isMatch = true;
            matchedPrimarySecret = i === 0;
            // Always upgrade untagged legacy pin:v2: hashes to kid-tagged pin:v2:k_<8hex>:...
            needsUpgrade = true;
            break;
          }
        }
      }
    } else if (parsedV1Parts) {
      const [saltHex, expectedHex] = parsedV1Parts;
      const randomSalt = Buffer.from(saltHex, "hex");
      const expectedBuf = Buffer.from(expectedHex, "hex");

      const legacyCandidates = candidateSecrets.slice(0, MAX_LEGACY_PIN_CANDIDATE_SECRETS);
      for (let i = 0; i < legacyCandidates.length; i++) {
        const masterKey = getLegacyMasterEncryptionKeyV1(legacyCandidates[i]);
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

        if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
          isMatch = true;
          matchedPrimarySecret = i === 0;
          needsUpgrade = true;
          break;
        }
      }
    } else if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1)) {
      // Deprecated unsalted SHA-256 format (DISABLE_LEGACY_PIN_HASH_V1=true already rejected above).
      // Flags mandatory upgrade to CNSA 2.0 PBKDF2-SHA-512 `pin:v2:`.
      const expectedHex = rawStored.slice(ONE_WAY_HASH_PREFIX_V1.length);
      if (!isEvenHex(expectedHex) || expectedHex.length !== 64) {
        logWalletPinVerifyDiagnostic({
          reason: "malformed_hash",
          hashFormat: "hash:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const candidateHex = crypto
        .createHash("sha256")
        .update(`xea-wallet-pin-v1:${cleanEmail}:${cleanPin}`)
        .digest("hex");
      const a = Buffer.from(candidateHex, "hex");
      const b = Buffer.from(expectedHex, "hex");
      if (a.length !== b.length) {
        logWalletPinVerifyDiagnostic({
          reason: "malformed_hash",
          hashFormat: "hash:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      isMatch = crypto.timingSafeEqual(a, b);
      matchedPrimarySecret = isMatch;
      needsUpgrade = isMatch;
      if (isMatch) {
        console.warn("[piiCrypto] Matched deprecated unsalted hash:v1: Wallet PIN; forcing upgrade to pin:v2:.");
        return { valid: true, needsUpgrade: true, matchedPrimarySecret: true, legacyFormat: "hash:v1" };
      }
    } else {
      logWalletPinVerifyDiagnostic({
        reason: "malformed_hash",
        hashFormat: "unknown",
        candidateSecrets,
      });
    }

    if (isMatch && matchedPrimarySecret) {
      setL1PinProof(proofKey);
      if (redisReady && typeof redisConnection?.set === "function") {
        redisConnection
          .set(`pin:verified:v1:${proofKey}`, "1", "EX", PIN_PROOF_TTL_SECONDS)
          .catch(() => {});
      }
    }

    return {
      valid: isMatch,
      needsUpgrade,
      matchedPrimarySecret,
      ...(matchedKid !== undefined ? { matchedKid } : {}),
    };
  } catch {
    logWalletPinVerifyDiagnostic({
      reason: "config_error",
      hashFormat: classifyWalletPinHashFormat(rawStored),
      candidateSecrets,
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }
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
  const details = await verifyWalletPinDetailedAsync(pin, email, storedHash);
  return details.valid;
}

/**
 * Generates an HMAC-SHA256 blind index for O(1) equality lookups without exposing plaintext PII.
 * Preserved for 100% compatibility with existing indexed `phone_hash` columns.
 */
function blindHashPIIWithSecret(
  value: string | null | undefined,
  secretOverride?: string
): string {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const key = getLegacyMasterEncryptionKeyV1(secretOverride);
  return crypto.createHmac("sha256", key).update(normalized).digest("hex");
}

export function blindHashPII(value: string | null | undefined): string {
  return blindHashPIIWithSecret(value);
}

/**
 * Generates a CNSA 2.0 HKDF-SHA-384 / HMAC-SHA-384 blind index for O(1) equality lookups.
 */
function blindHashPIICnsa2WithSecret(
  value: string | null | undefined,
  secretOverride?: string
): string {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const rawSecret = secretOverride || getRawMasterSecret();
  const key = hkdfSha384(rawSecret, "xea-blind-index-salt-v2", CNSA2_HKDF_INFO_BLIND_INDEX_V2, 48);
  return crypto.createHmac("sha384", key).update(normalized).digest("hex");
}

export function blindHashPIICnsa2(value: string | null | undefined): string {
  return blindHashPIICnsa2WithSecret(value);
}

/**
 * Computes the PostgreSQL trigger-compatible SHA-256 phone hash (`xea-phone-v1:<digits>`).
 */
export function hashPhoneSqlCompatible(phone: string | null | undefined): string {
  if (!phone) return "";
  const raw = String(phone).trim();
  if (!raw || raw.toUpperCase().startsWith("PLACEHOLDER")) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return crypto.createHash("sha256").update(`xea-phone-v1:${digits}`).digest("hex");
}

function expandPhoneBlindHashVariants(rawPhone: string): string[] {
  const trimmed = rawPhone.trim();
  const digits = trimmed.replace(/\D/g, "");
  const variants = new Set<string>();
  if (digits) variants.add(digits);
  if (trimmed) variants.add(trimmed);
  if (digits) {
    variants.add(`+${digits}`);
    if (digits.startsWith("234") && digits.length === 13) {
      variants.add(`0${digits.slice(3)}`);
      variants.add(digits.slice(3));
    } else if (digits.startsWith("0") && digits.length === 11) {
      variants.add(`234${digits.slice(1)}`);
      variants.add(`+234${digits.slice(1)}`);
      variants.add(digits.slice(1));
    } else if (digits.length === 10) {
      variants.add(`0${digits}`);
      variants.add(`234${digits}`);
      variants.add(`+234${digits}`);
    }
  }
  return Array.from(variants);
}

/**
 * Returns canonical HMAC-SHA-256 (`blindHashPII`), CNSA 2.0 HMAC-SHA-384 (`blindHashPIICnsa2`)
 * across primary + rotated previous master secrets, and legacy SQL trigger (`xea-phone-v1:`)
 * hash candidates across normalized phone variants so uniqueness checks, security holds,
 * and cross-platform Web↔Edge lookups stay 100% compatible.
 */
export function getPhoneBlindHashCandidates(phone: string | null | undefined): string[] {
  if (!phone) return [];
  const raw = String(phone).trim();
  if (!raw || raw.toUpperCase().startsWith("PLACEHOLDER")) return [];
  if (!raw.replace(/\D/g, "")) return [];
  const variants = expandPhoneBlindHashVariants(raw);
  const secrets = getCandidateMasterSecrets();
  const candidates: string[] = [];

  for (const secret of secrets) {
    for (const v of variants) {
      const hmac256 = blindHashPIIWithSecret(v, secret);
      if (hmac256) candidates.push(hmac256);
    }
    for (const v of variants) {
      const hmac384 = blindHashPIICnsa2WithSecret(v, secret);
      if (hmac384) candidates.push(hmac384);
    }
  }

  for (const v of variants) {
    const legacy = hashPhoneSqlCompatible(v);
    if (legacy) candidates.push(legacy);
  }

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
 * Uses leading asterisks (`*`) leaving only the last 2 digits visible.
 * Example: "+2348012345678" -> "***********78"
 */
export function maskPhoneNumber(phone: string | null | undefined): string {
  return maskPhoneNumberUnified(phone);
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
