import {
  CNSA2_HKDF_INFO_BLIND_INDEX_V2,
  CNSA2_HKDF_INFO_PII_V2,
  CNSA2_HKDF_INFO_PIN_SALT_V2,
  ENCRYPTION_PREFIX_V1,
  ENCRYPTION_PREFIX_V2,
  hkdfSha384Edge,
  hmacSha384HexEdge,
  isEncryptedFieldValueEdge,
  isWalletPinHashValueEdge,
  ONE_WAY_HASH_PREFIX_V1,
  WALLET_PIN_PREFIX_V1,
  WALLET_PIN_PREFIX_V2,
} from "./cnsa2Crypto.ts";
import { maskPhoneNumberUnifiedEdge } from "./phoneFormat.ts";
import { recordSecuritySignalEdge } from "./securitySignals.ts";

const PBKDF2_V1_ITERATIONS = 100_000;
const PBKDF2_V1_KEYLEN_BYTES = 32;
const PBKDF2_V2_ITERATIONS = 210_000;
const PBKDF2_V2_KEYLEN_BYTES = 48; // 384-bit CNSA 2.0 derived key
const PIN_V2_KID_PREFIX = "k_";
const PIN_V2_KID_REGEX = /^k_[0-9a-f]{8}$/;
const MAX_LEGACY_PIN_CANDIDATE_SECRETS = 6;
const PIN_PROOF_L1_MAX_EDGE = 2_000;
const PIN_PROOF_TTL_MS_EDGE = 5 * 60 * 1000;
const l1PinProofCacheEdge = new Map<string, number>();

/**
 * Derives a short, non-secret deterministic key-ID tag (`k_<8hex>`) from a master secret
 * using domain-separated SHA-384, byte-for-byte identical to Node `deriveWalletPinKeyId`.
 */
export async function deriveWalletPinKeyIdEdge(secret: string): Promise<string> {
  const digestBuf = await crypto.subtle.digest(
    "SHA-384",
    encoder.encode(`xea-pin-kid-v2:${secret}`)
  );
  const digestHex = bytesToHex(new Uint8Array(digestBuf));
  return `${PIN_V2_KID_PREFIX}${digestHex.slice(0, 8)}`;
}

function isTaggedWalletPinV2HashEdge(storedHash: string): boolean {
  if (!storedHash.startsWith(WALLET_PIN_PREFIX_V2)) return false;
  const parts = storedHash.slice(WALLET_PIN_PREFIX_V2.length).split(":");
  return parts.length === 3 && PIN_V2_KID_REGEX.test(parts[0]);
}

type WalletPinDiagnosticReasonEdge =
  | "unknown_kid"
  | "malformed_hash"
  | "legacy_hash_v1_disabled"
  | "config_error";

type WalletPinHashFormatEdge =
  | "pin:v2:tagged"
  | "pin:v2:untagged"
  | "pin:v1"
  | "hash:v1"
  | "unknown";

const PIN_DIAGNOSTIC_LOG_WINDOW_MS_EDGE = 60_000;
const PIN_DIAGNOSTIC_MAX_STATIC_KEYS_EDGE = 32;
const PIN_DIAGNOSTIC_MAX_UNKNOWN_KID_KEYS_EDGE = 64;
const pinDiagnosticLastLoggedEdge = new Map<string, number>();
const pinUnknownKidLastLoggedEdge = new Map<string, number>();

function classifyWalletPinHashFormatEdge(rawStored: string): WalletPinHashFormatEdge {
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

function shouldEmitPinDiagnosticEdge(throttleKey: string, isUnknownKidBucket: boolean): boolean {
  const now = Date.now();
  const bucket = isUnknownKidBucket ? pinUnknownKidLastLoggedEdge : pinDiagnosticLastLoggedEdge;
  const maxKeys = isUnknownKidBucket
    ? PIN_DIAGNOSTIC_MAX_UNKNOWN_KID_KEYS_EDGE
    : PIN_DIAGNOSTIC_MAX_STATIC_KEYS_EDGE;

  const prev = bucket.get(throttleKey);
  if (prev !== undefined && now >= prev && now - prev < PIN_DIAGNOSTIC_LOG_WINDOW_MS_EDGE) {
    return false;
  }
  if (prev === undefined && bucket.size >= maxKeys) {
    for (const [k, ts] of bucket.entries()) {
      if (now < ts || now - ts >= PIN_DIAGNOSTIC_LOG_WINDOW_MS_EDGE) {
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
 * for non-match Wallet PIN verification failures on Edge. Never logs PINs, emails, salts,
 * digests, or master secrets.
 */
async function logWalletPinVerifyDiagnosticEdge(params: {
  reason: WalletPinDiagnosticReasonEdge;
  hashFormat: WalletPinHashFormatEdge;
  candidateSecrets: string[];
  matchedKid?: boolean;
  storedKid?: string;
}): Promise<void> {
  try {
    const safeStoredKid =
      params.reason === "unknown_kid" &&
      params.storedKid &&
      PIN_V2_KID_REGEX.test(params.storedKid)
        ? params.storedKid
        : undefined;
    const candidateCount = params.candidateSecrets.length;
    const activePrimaryKid =
      candidateCount > 0 ? await deriveWalletPinKeyIdEdge(params.candidateSecrets[0]) : undefined;
    const isUnknownKid = params.reason === "unknown_kid";
    const throttleKey = isUnknownKid
      ? `${params.reason}:${safeStoredKid ?? "invalid"}:${activePrimaryKid ?? "none"}`
      : `${params.reason}:${params.hashFormat}`;

    if (!shouldEmitPinDiagnosticEdge(throttleKey, isUnknownKid)) {
      return;
    }

    const primaryKidMatches =
      safeStoredKid && activePrimaryKid ? safeStoredKid === activePrimaryKid : undefined;

    const payload: Record<string, string | number | boolean> = {
      event: "wallet_pin_verify_diagnostic",
      runtime: "edge",
      reason: params.reason,
      hashFormat: params.hashFormat,
      candidateCount,
    };
    if (params.matchedKid !== undefined) payload.matchedKid = params.matchedKid;
    if (safeStoredKid) payload.storedKid = safeStoredKid;
    if (activePrimaryKid) payload.activePrimaryKid = activePrimaryKid;
    if (primaryKidMatches !== undefined) payload.primaryKidMatches = primaryKidMatches;

    console.warn("[crypto] wallet_pin_verify_diagnostic", JSON.stringify(payload));

    const detailParts = [
      "runtime=edge",
      `reason=${params.reason}`,
      `format=${params.hashFormat}`,
      `candidates=${candidateCount}`,
    ];
    if (safeStoredKid) detailParts.push(`storedKid=${safeStoredKid}`);
    if (activePrimaryKid) detailParts.push(`activePrimaryKid=${activePrimaryKid}`);
    await recordSecuritySignalEdge("wallet_pin_config_error", {
      detail: detailParts.join(" "),
    });
  } catch {
    // Diagnostics must never break PIN verification flow
  }
}

/**
 * Public throttled diagnostic emitter for Edge pre-verification short-circuit paths
 * (e.g., `DISABLE_LEGACY_PIN_HASH_V1` rejection or missing master secret before mutex).
 * Never logs PINs, emails, salts, digests, or master secrets.
 */
export async function emitWalletPinDiagnosticEdge(
  reason: WalletPinDiagnosticReasonEdge,
  storedHash: string | null | undefined
): Promise<void> {
  let candidateSecrets: string[] = [];
  try {
    candidateSecrets = getCandidateMasterSecretsEdge();
  } catch {
    candidateSecrets = [];
  }
  const rawStored = typeof storedHash === "string" ? storedHash.trim() : "";
  await logWalletPinVerifyDiagnosticEdge({
    reason,
    hashFormat: rawStored ? classifyWalletPinHashFormatEdge(rawStored) : "unknown",
    candidateSecrets,
  });
}

function getL1PinProofEdge(proofKey: string): boolean {
  const expiresAt = l1PinProofCacheEdge.get(proofKey);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    l1PinProofCacheEdge.delete(proofKey);
    return false;
  }
  return true;
}

function setL1PinProofEdge(proofKey: string): void {
  const now = Date.now();
  if (l1PinProofCacheEdge.has(proofKey)) {
    l1PinProofCacheEdge.delete(proofKey);
  } else if (l1PinProofCacheEdge.size >= PIN_PROOF_L1_MAX_EDGE) {
    let scanned = 0;
    for (const [k, exp] of l1PinProofCacheEdge.entries()) {
      if (exp <= now) l1PinProofCacheEdge.delete(k);
      scanned += 1;
      if (l1PinProofCacheEdge.size < PIN_PROOF_L1_MAX_EDGE || scanned >= 4) break;
    }
    if (l1PinProofCacheEdge.size >= PIN_PROOF_L1_MAX_EDGE) {
      const oldest = l1PinProofCacheEdge.keys().next().value;
      if (oldest) l1PinProofCacheEdge.delete(oldest);
    }
  }
  l1PinProofCacheEdge.set(proofKey, now + PIN_PROOF_TTL_MS_EDGE);
}

async function computeWalletPinProofKeyEdge(
  cleanEmail: string,
  cleanPin: string,
  rawStored: string,
  primarySecret: string,
): Promise<string> {
  return await hmacSha384HexEdge(
    primarySecret,
    `pin-verified-v1:${cleanEmail}:${cleanPin}:${rawStored}`,
  );
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PII_V2_AAD = encoder.encode(ENCRYPTION_PREFIX_V2);

export { isEncryptedFieldValueEdge, isWalletPinHashValueEdge };

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isEvenHexEdge(hex: string): boolean {
  return hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex);
}

function hexToBytes(hex: string): Uint8Array {
  if (!isEvenHexEdge(hex)) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function normalizeMasterSecretEdge(raw: string | undefined): string {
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

function parseCsvSecretsEdge(raw: string | undefined): string[] {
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
    .map((s) => normalizeMasterSecretEdge(s))
    .filter((s) => s.length >= 16);
}

/**
 * Returns deduplicated, trimmed candidate master secrets in priority order.
 * Index 0 is ALWAYS used for new encryption and `pin:v2:` hashing.
 * Additional configured secrets (rotated previous keys, `EARN_TOKEN_SECRET`, `AUTH0_SECRET`)
 * are tried ONLY during PIN verification so PINs created under another configured secret
 * keep working and transparently re-hash to the primary secret.
 */
export function getCandidateMasterSecretsEdge(): string[] {
  const rawCandidates = [
    normalizeMasterSecretEdge(Deno.env.get("PII_ENCRYPTION_KEY")),
    ...parseCsvSecretsEdge(Deno.env.get("PII_ENCRYPTION_KEY_PREVIOUS")),
    ...parseCsvSecretsEdge(Deno.env.get("PII_ENCRYPTION_KEY_OLD")),
    normalizeMasterSecretEdge(Deno.env.get("EARN_TOKEN_SECRET")),
    normalizeMasterSecretEdge(Deno.env.get("AUTH0_SECRET")),
    ...parseCsvSecretsEdge(Deno.env.get("AUTH0_SECRET_PREVIOUS")),
  ].filter((s) => s.length >= 16 && s !== "xea-default-auth0-secret-key-32ch");

  const unique: string[] = [];
  for (const s of rawCandidates) {
    if (!unique.includes(s)) unique.push(s);
  }
  return unique;
}

export function hasMasterSecretConfiguredEdge(): boolean {
  return getCandidateMasterSecretsEdge().length > 0;
}

function getRawMasterSecretEdge(): string {
  // Security (C-10): Fail closed — NEVER fall back to a hardcoded static encryption key
  const candidates = getCandidateMasterSecretsEdge();
  if (candidates.length === 0) {
    throw new Error("CRITICAL: PII_ENCRYPTION_KEY is not configured in Edge Function environment.");
  }

  return candidates[0];
}

async function getLegacyMasterKeyBytesV1(secretOverride?: string): Promise<Uint8Array> {
  const rawSecret = secretOverride || getRawMasterSecretEdge();
  const data = encoder.encode(`xea-aes256gcm:${rawSecret}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

async function hmacSha256HexEdge(keyBytes: Uint8Array, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return bytesToHex(new Uint8Array(sig));
}

async function blindHashPIIWithSecretEdge(
  value: string | null | undefined,
  secretOverride?: string
): Promise<string> {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const keyBytes = await getLegacyMasterKeyBytesV1(secretOverride);
  return await hmacSha256HexEdge(keyBytes, normalized);
}

/**
 * Generates an HMAC-SHA256 blind index for O(1) equality lookups without exposing plaintext PII.
 * Byte-for-byte identical to Node.js `blindHashPII()` in `lib/security/piiCrypto.ts`.
 */
export async function blindHashPIIEdge(value: string | null | undefined): Promise<string> {
  return await blindHashPIIWithSecretEdge(value);
}

async function blindHashPIICnsa2WithSecretEdge(
  value: string | null | undefined,
  secretOverride?: string
): Promise<string> {
  if (!value) return "";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized.startsWith("placeholder")) return "";
  const rawSecret = secretOverride || getRawMasterSecretEdge();
  const keyBytes = await hkdfSha384Edge(
    rawSecret,
    "xea-blind-index-salt-v2",
    CNSA2_HKDF_INFO_BLIND_INDEX_V2,
    48
  );
  return await hmacSha384HexEdge(keyBytes, normalized);
}

/**
 * Generates a CNSA 2.0 HKDF-SHA-384 / HMAC-SHA-384 blind index.
 * Byte-for-byte identical to Node.js `blindHashPIICnsa2()` in `lib/security/piiCrypto.ts`.
 */
export async function blindHashPIICnsa2Edge(value: string | null | undefined): Promise<string> {
  return await blindHashPIICnsa2WithSecretEdge(value);
}

/**
 * Computes the legacy PostgreSQL trigger-compatible SHA-256 phone hash (`xea-phone-v1:<digits>`).
 * Used ONLY for backward-compatible reads/lookups — never for new writes.
 */
export async function hashPhoneSqlCompatibleEdge(
  phone: string | null | undefined
): Promise<string> {
  if (!phone) return "";
  const raw = String(phone).trim();
  if (!raw || raw.toUpperCase().startsWith("PLACEHOLDER")) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`xea-phone-v1:${digits}`));
  return bytesToHex(new Uint8Array(digest));
}

function expandPhoneBlindHashVariantsEdge(rawPhone: string): string[] {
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
 * Returns canonical HMAC-SHA-256, CNSA 2.0 HMAC-SHA-384 (across primary + rotated previous
 * master secrets), and legacy SQL trigger (`xea-phone-v1:`) hash candidates across normalized
 * phone variants. Byte-for-byte compatible with Node.js `getPhoneBlindHashCandidates()`.
 * Fails closed if no master secret is configured.
 */
export async function getPhoneBlindHashCandidatesEdge(
  phone: string | null | undefined
): Promise<string[]> {
  if (!phone) return [];
  const raw = String(phone).trim();
  if (!raw || raw.toUpperCase().startsWith("PLACEHOLDER")) return [];
  if (!raw.replace(/\D/g, "")) return [];
  const secrets = getCandidateMasterSecretsEdge();
  if (secrets.length === 0) {
    throw new Error("CRITICAL: PII_ENCRYPTION_KEY is not configured in Edge Function environment.");
  }
  const variants = expandPhoneBlindHashVariantsEdge(raw);
  const candidates: string[] = [];

  for (const secret of secrets) {
    const hmac256List = await Promise.all(
      variants.map((v) => blindHashPIIWithSecretEdge(v, secret))
    );
    for (const h of hmac256List) {
      if (h) candidates.push(h);
    }
    const hmac384List = await Promise.all(
      variants.map((v) => blindHashPIICnsa2WithSecretEdge(v, secret))
    );
    for (const h of hmac384List) {
      if (h) candidates.push(h);
    }
  }

  const legacyList = await Promise.all(variants.map((v) => hashPhoneSqlCompatibleEdge(v)));
  for (const h of legacyList) {
    if (h) candidates.push(h);
  }

  return Array.from(new Set(candidates));
}

export function matchesCandidatePhoneHashEdge(
  candidates: string[],
  storedHash: string | null | undefined
): boolean {
  if (!storedHash || candidates.length === 0) return false;
  const target = String(storedHash).trim().toLowerCase();
  if (!target) return false;
  const targetBytes = encoder.encode(target);
  for (const candidate of candidates) {
    const candBytes = encoder.encode(candidate.toLowerCase());
    if (timingSafeEqualBytes(candBytes, targetBytes)) {
      return true;
    }
  }
  return false;
}

export async function matchesBlindOrSqlPhoneHashEdge(
  phone: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!phone || !storedHash) return false;
  const candidates = await getPhoneBlindHashCandidatesEdge(phone);
  return matchesCandidatePhoneHashEdge(candidates, storedHash);
}

export function maskPhoneNumberEdge(phone: string | null | undefined): string {
  return maskPhoneNumberUnifiedEdge(phone);
}

/**
 * Encrypts a sensitive string using NSA CNSA 2.0 standards (HKDF-SHA-384 per-record salt +
 * AES-256-GCM + AAD version binding), 100% compatible with Node.js `lib/security/piiCrypto.ts`.
 * Format: `enc:v2:<salt_hex>:<iv_hex>:<auth_tag_hex>:<ciphertext_hex>`
 * Security (C-10): Fails closed (throws) on encryption failure — never returns plaintext.
 */
export async function encryptSensitiveFieldEdge(
  plaintext: string | null | undefined
): Promise<string | null> {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = String(plaintext).trim();
  if (!trimmed) return "";
  if (isEncryptedFieldValueEdge(trimmed) || trimmed.startsWith("PLACEHOLDER")) {
    return trimmed;
  }

  const rawSecret = getRawMasterSecretEdge();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyBytes = await hkdfSha384Edge(rawSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = encoder.encode(trimmed);
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: PII_V2_AAD, tagLength: 128 },
    cryptoKey,
    encoded
  );
  const fullBytes = new Uint8Array(encryptedBuf);
  const cipherBytes = fullBytes.slice(0, fullBytes.length - 16);
  const authTagBytes = fullBytes.slice(fullBytes.length - 16);

  return `${ENCRYPTION_PREFIX_V2}${bytesToHex(salt)}:${bytesToHex(iv)}:${bytesToHex(
    authTagBytes
  )}:${bytesToHex(cipherBytes)}`;
}

/**
 * Decrypts either a CNSA 2.0 `enc:v2:...` or legacy `enc:v1:...` string back to plaintext.
 * Backwards-compatible: returns unprefixed strings as-is.
 */
export async function decryptSensitiveFieldEdge(
  value: string | null | undefined
): Promise<string | null> {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();

  if (raw.startsWith(ENCRYPTION_PREFIX_V2)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V2.length).split(":");
      if (parts.length !== 4) return null;
      const [saltHex, ivHex, authTagHex, cipherHex] = parts;
      if (
        !isEvenHexEdge(saltHex) ||
        !isEvenHexEdge(ivHex) ||
        !isEvenHexEdge(authTagHex) ||
        !isEvenHexEdge(cipherHex)
      ) {
        return null;
      }
      const salt = hexToBytes(saltHex);
      const iv = hexToBytes(ivHex);
      const authTag = hexToBytes(authTagHex);
      const cipherBytes = hexToBytes(cipherHex);
      if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16) return null;

      const combined = new Uint8Array(cipherBytes.length + authTag.length);
      combined.set(cipherBytes, 0);
      combined.set(authTag, cipherBytes.length);

      const candidates = getCandidateMasterSecretsEdge();
      for (const rawSecret of candidates) {
        try {
          const keyBytes = await hkdfSha384Edge(rawSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
          const cryptoKey = await crypto.subtle.importKey(
            "raw",
            keyBytes,
            { name: "AES-GCM" },
            false,
            ["decrypt"]
          );

          const decryptedBuf = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData: PII_V2_AAD, tagLength: 128 },
            cryptoKey,
            combined
          );
          return decoder.decode(decryptedBuf);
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
      if (!isEvenHexEdge(ivHex) || !isEvenHexEdge(authTagHex) || !isEvenHexEdge(cipherHex)) {
        return null;
      }
      const iv = hexToBytes(ivHex);
      const authTag = hexToBytes(authTagHex);
      const cipherBytes = hexToBytes(cipherHex);
      if (iv.length === 0 || authTag.length !== 16) return null;

      const combined = new Uint8Array(cipherBytes.length + authTag.length);
      combined.set(cipherBytes, 0);
      combined.set(authTag, cipherBytes.length);

      const candidates = getCandidateMasterSecretsEdge();
      for (const rawSecret of candidates) {
        try {
          const keyBytes = await getLegacyMasterKeyBytesV1(rawSecret);
          const cryptoKey = await crypto.subtle.importKey(
            "raw",
            keyBytes,
            { name: "AES-GCM" },
            false,
            ["decrypt"]
          );

          const decryptedBuf = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, tagLength: 128 },
            cryptoKey,
            combined
          );
          return decoder.decode(decryptedBuf);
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
 * Decrypts PII fields (`phone`, `firstName`, `lastName`) on a user profile row
 * (`enc:v2:` and legacy `enc:v1:`) and computes `has_wallet_pin` before stripping sensitive hashes.
 */
export async function decryptProfilePIIEdge<T extends Record<string, any>>(
  user: T | null,
  options?: { maskPhone?: boolean }
): Promise<T | null> {
  if (!user) return null;
  const copy: Record<string, any> = { ...user };

  if (isEncryptedFieldValueEdge(copy.phone)) {
    copy.phone = (await decryptSensitiveFieldEdge(copy.phone)) || "";
  }
  const hasRealPhone = Boolean(
    typeof copy.phone === "string" &&
      copy.phone.trim() !== "" &&
      !copy.phone.startsWith("PLACEHOLDER")
  );
  copy.has_phone = hasRealPhone;
  if (options?.maskPhone !== false && hasRealPhone) {
    copy.phone_masked = maskPhoneNumberEdge(copy.phone);
    copy.phone = copy.phone_masked;
  }
  if (isEncryptedFieldValueEdge(copy.firstName)) {
    copy.firstName = (await decryptSensitiveFieldEdge(copy.firstName)) || "";
  }
  if (isEncryptedFieldValueEdge(copy.lastName)) {
    copy.lastName = (await decryptSensitiveFieldEdge(copy.lastName)) || "";
  }

  const fallbackPassphrasePin = isWalletPinHashValueEdge(copy.passphrase)
    ? copy.passphrase
    : "";

  if ("wallet_pin_hash" in copy || fallbackPassphrasePin) {
    const effectiveHash = copy.wallet_pin_hash || fallbackPassphrasePin;
    copy.has_wallet_pin = Boolean(
      effectiveHash && String(effectiveHash).trim() !== ""
    );
  } else if (typeof copy.has_wallet_pin !== "boolean") {
    copy.has_wallet_pin = false;
  }

  delete copy.wallet_pin_hash;
  delete copy.passphrase;
  return copy as T;
}

async function computeCompositeSaltV2(
  cleanEmail: string,
  randomSalt: Uint8Array,
  secretOverride?: string
): Promise<Uint8Array> {
  const rawSecret = secretOverride || getRawMasterSecretEdge();
  const pinSaltKey = await hkdfSha384Edge(rawSecret, randomSalt, CNSA2_HKDF_INFO_PIN_SALT_V2, 48);
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    pinSaltKey,
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"]
  );
  const prefixBytes = encoder.encode(`wallet-pin-salt-v2:${cleanEmail}:`);
  const message = new Uint8Array(prefixBytes.length + randomSalt.length);
  message.set(prefixBytes, 0);
  message.set(randomSalt, prefixBytes.length);

  const sig = await crypto.subtle.sign("HMAC", hmacKey, message);
  return new Uint8Array(sig);
}

async function computeCompositeSaltV1(
  cleanEmail: string,
  randomSalt: Uint8Array,
  secretOverride?: string
): Promise<Uint8Array> {
  const masterKeyBytes = await getLegacyMasterKeyBytesV1(secretOverride);
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    masterKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const prefixBytes = encoder.encode(`wallet-pin-salt:${cleanEmail}:`);
  const message = new Uint8Array(prefixBytes.length + randomSalt.length);
  message.set(prefixBytes, 0);
  message.set(randomSalt, prefixBytes.length);

  const sig = await crypto.subtle.sign("HMAC", hmacKey, message);
  return new Uint8Array(sig);
}

/**
 * Hashes a 4-digit Wallet PIN using CNSA 2.0 PBKDF2-HMAC-SHA-512 (210,000 iterations, 384-bit key)
 * with a non-secret master-secret key-ID tag (`pin:v2:k_<8hex>:<salt_hex>:<derived_key_hex>`),
 * 100% compatible with Node.js `hashWalletPinAsync`.
 */
export async function hashWalletPinEdge(
  pin: string,
  email: string
): Promise<string> {
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    throw new Error("Wallet PIN must be a 4-digit number (0-9).");
  }
  const cleanEmail = String(email).trim().toLowerCase();
  const rawSecret = getRawMasterSecretEdge();
  const kid = await deriveWalletPinKeyIdEdge(rawSecret);
  const randomSalt = crypto.getRandomValues(new Uint8Array(16));
  const compositeSalt = await computeCompositeSaltV2(cleanEmail, randomSalt, rawSecret);

  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`pin:v2:${cleanEmail}:${cleanPin}`),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: compositeSalt,
      iterations: PBKDF2_V2_ITERATIONS,
      hash: "SHA-512",
    },
    baseKey,
    PBKDF2_V2_KEYLEN_BYTES * 8
  );

  return `${WALLET_PIN_PREFIX_V2}${kid}:${bytesToHex(randomSalt)}:${bytesToHex(
    new Uint8Array(derivedBits)
  )}`;
}

export interface WalletPinVerifyDetailsEdge {
  valid: boolean;
  needsUpgrade: boolean;
  matchedPrimarySecret: boolean;
  configError?: boolean;
  legacyFormat?: "pin:v1" | "hash:v1";
  matchedKid?: boolean;
}

export function isLegacyPinHashV1DisabledEdge(): boolean {
  return (
    String(
      typeof Deno !== "undefined" ? Deno.env.get("DISABLE_LEGACY_PIN_HASH_V1") || "" : ""
    )
      .trim()
      .toLowerCase() === "true"
  );
}

/**
 * Verifies a 4-digit Wallet PIN in constant time against CNSA 2.0 `pin:v2:...`,
 * legacy `pin:v1:...`, or legacy `hash:v1:...`, checking all configured master secrets
 * (primary first, then previous/fallback configured secrets) so PINs created before a
 * key addition/rotation continue to verify cleanly and can be upgraded transparently.
 */
export async function verifyWalletPinDetailedEdge(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<WalletPinVerifyDetailsEdge> {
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
  // Enforce DISABLE_LEGACY_PIN_HASH_V1 before secret resolution or L1 proof cache so
  // toggling the flag immediately rejects deprecated unsalted hash:v1: PINs (matching Web).
  if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1) && isLegacyPinHashV1DisabledEdge()) {
    let diagCandidates: string[] = [];
    try {
      diagCandidates = getCandidateMasterSecretsEdge();
    } catch {
      diagCandidates = [];
    }
    await logWalletPinVerifyDiagnosticEdge({
      reason: "legacy_hash_v1_disabled",
      hashFormat: "hash:v1",
      candidateSecrets: diagCandidates,
    });
    return {
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    };
  }

  let candidateSecrets: string[] = [];
  try {
    candidateSecrets = getCandidateMasterSecretsEdge();
  } catch {
    await logWalletPinVerifyDiagnosticEdge({
      reason: "config_error",
      hashFormat: classifyWalletPinHashFormatEdge(rawStored),
      candidateSecrets: [],
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }

  if (
    (rawStored.startsWith(WALLET_PIN_PREFIX_V2) || rawStored.startsWith(WALLET_PIN_PREFIX_V1)) &&
    candidateSecrets.length === 0
  ) {
    await logWalletPinVerifyDiagnosticEdge({
      reason: "config_error",
      hashFormat: classifyWalletPinHashFormatEdge(rawStored),
      candidateSecrets,
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }

  try {

    // Pre-validate hash format and match key-ID for tagged `pin:v2:k_<8hex>:...` hashes
    // before proof-key derivation or L1 lookup so unknown/malformed inputs fail closed
    // immediately with 0 PBKDF2 calls.
    let preMatchedV2Candidates: Array<{ secret: string; index: number }> | null = null;
    let parsedV2Parts: string[] | null = null;
    let parsedV1Parts: string[] | null = null;
    if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
      if (parts.length === 3) {
        const [kid, saltHex, expectedHex] = parts;
        if (
          !PIN_V2_KID_REGEX.test(kid) ||
          !isEvenHexEdge(saltHex) ||
          !isEvenHexEdge(expectedHex) ||
          saltHex.length !== 32 ||
          expectedHex.length !== PBKDF2_V2_KEYLEN_BYTES * 2
        ) {
          await logWalletPinVerifyDiagnosticEdge({
            reason: "malformed_hash",
            hashFormat: classifyWalletPinHashFormatEdge(rawStored),
            candidateSecrets,
          });
          return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
        }
        preMatchedV2Candidates = [];
        for (let i = 0; i < candidateSecrets.length; i++) {
          if ((await deriveWalletPinKeyIdEdge(candidateSecrets[i])) === kid) {
            preMatchedV2Candidates.push({ secret: candidateSecrets[i], index: i });
          }
        }
        if (preMatchedV2Candidates.length === 0) {
          await logWalletPinVerifyDiagnosticEdge({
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
          !isEvenHexEdge(saltHex) ||
          !isEvenHexEdge(expectedHex) ||
          saltHex.length !== 32 ||
          expectedHex.length !== PBKDF2_V2_KEYLEN_BYTES * 2
        ) {
          await logWalletPinVerifyDiagnosticEdge({
            reason: "malformed_hash",
            hashFormat: "pin:v2:untagged",
            candidateSecrets,
          });
          return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
        }
        parsedV2Parts = parts;
      } else {
        await logWalletPinVerifyDiagnosticEdge({
          reason: "malformed_hash",
          hashFormat: "unknown",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
    } else if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V1.length).split(":");
      if (parts.length !== 2) {
        await logWalletPinVerifyDiagnosticEdge({
          reason: "malformed_hash",
          hashFormat: "pin:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const [saltHex, expectedHex] = parts;
      if (
        !isEvenHexEdge(saltHex) ||
        !isEvenHexEdge(expectedHex) ||
        saltHex.length !== 32 ||
        expectedHex.length !== PBKDF2_V1_KEYLEN_BYTES * 2
      ) {
        await logWalletPinVerifyDiagnosticEdge({
          reason: "malformed_hash",
          hashFormat: "pin:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      parsedV1Parts = parts;
    }

    // Bounded L1 HMAC-SHA-384 verified-proof cache (matches Node `piiCrypto.ts`).
    // Any PIN change/reset changes `rawStored`, automatically invalidating the proof key.
    let proofKey = "";
    const isTaggedV2 = isTaggedWalletPinV2HashEdge(rawStored);
    if (candidateSecrets.length > 0) {
      proofKey = await computeWalletPinProofKeyEdge(
        cleanEmail,
        cleanPin,
        rawStored,
        candidateSecrets[0],
      );
      if (getL1PinProofEdge(proofKey)) {
        return {
          valid: true,
          needsUpgrade: !isTaggedV2,
          matchedPrimarySecret: true,
          ...(isTaggedV2 ? { matchedKid: true } : {}),
        };
      }
    }

    if (parsedV2Parts) {
      if (parsedV2Parts.length === 3 && preMatchedV2Candidates) {
        const [, saltHex, expectedHex] = parsedV2Parts;
        const randomSalt = hexToBytes(saltHex);
        const expectedBytes = hexToBytes(expectedHex);

        const baseKey = await crypto.subtle.importKey(
          "raw",
          encoder.encode(`pin:v2:${cleanEmail}:${cleanPin}`),
          "PBKDF2",
          false,
          ["deriveBits"]
        );

        for (const entry of preMatchedV2Candidates) {
          const compositeSalt = await computeCompositeSaltV2(cleanEmail, randomSalt, entry.secret);
          const derivedBits = await crypto.subtle.deriveBits(
            {
              name: "PBKDF2",
              salt: compositeSalt,
              iterations: PBKDF2_V2_ITERATIONS,
              hash: "SHA-512",
            },
            baseKey,
            PBKDF2_V2_KEYLEN_BYTES * 8
          );

          if (timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes)) {
            if (entry.index === 0 && proofKey) setL1PinProofEdge(proofKey);
            return {
              valid: true,
              needsUpgrade: entry.index !== 0,
              matchedPrimarySecret: entry.index === 0,
              matchedKid: true,
            };
          }
        }
        return {
          valid: false,
          needsUpgrade: false,
          matchedPrimarySecret: false,
          matchedKid: true,
        };
      }

      if (parsedV2Parts.length === 2) {
        const [saltHex, expectedHex] = parsedV2Parts;
        const randomSalt = hexToBytes(saltHex);
        const expectedBytes = hexToBytes(expectedHex);

        const baseKey = await crypto.subtle.importKey(
          "raw",
          encoder.encode(`pin:v2:${cleanEmail}:${cleanPin}`),
          "PBKDF2",
          false,
          ["deriveBits"]
        );

        const legacyCandidates = candidateSecrets.slice(0, MAX_LEGACY_PIN_CANDIDATE_SECRETS);
        for (let i = 0; i < legacyCandidates.length; i++) {
          const compositeSalt = await computeCompositeSaltV2(cleanEmail, randomSalt, legacyCandidates[i]);
          const derivedBits = await crypto.subtle.deriveBits(
            {
              name: "PBKDF2",
              salt: compositeSalt,
              iterations: PBKDF2_V2_ITERATIONS,
              hash: "SHA-512",
            },
            baseKey,
            PBKDF2_V2_KEYLEN_BYTES * 8
          );

          if (timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes)) {
            if (i === 0 && proofKey) setL1PinProofEdge(proofKey);
            return {
              valid: true,
              // Always upgrade untagged legacy pin:v2: hashes to kid-tagged pin:v2:k_<8hex>:...
              needsUpgrade: true,
              matchedPrimarySecret: i === 0,
            };
          }
        }
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }

      return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
    }

    if (parsedV1Parts) {
      const [saltHex, expectedHex] = parsedV1Parts;
      const randomSalt = hexToBytes(saltHex);
      const expectedBytes = hexToBytes(expectedHex);

      const baseKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(`pin:${cleanEmail}:${cleanPin}`),
        "PBKDF2",
        false,
        ["deriveBits"]
      );

      const legacyCandidates = candidateSecrets.slice(0, MAX_LEGACY_PIN_CANDIDATE_SECRETS);
      for (let i = 0; i < legacyCandidates.length; i++) {
        const compositeSalt = await computeCompositeSaltV1(cleanEmail, randomSalt, legacyCandidates[i]);
        const derivedBits = await crypto.subtle.deriveBits(
          {
            name: "PBKDF2",
            salt: compositeSalt,
            iterations: PBKDF2_V1_ITERATIONS,
            hash: "SHA-256",
          },
          baseKey,
          PBKDF2_V1_KEYLEN_BYTES * 8
        );

        if (timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes)) {
          if (i === 0 && proofKey) setL1PinProofEdge(proofKey);
          return {
            valid: true,
            needsUpgrade: true,
            matchedPrimarySecret: i === 0,
          };
        }
      }
      return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
    }

    if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1)) {
      const expectedHex = rawStored.slice(ONE_WAY_HASH_PREFIX_V1.length);
      if (!isEvenHexEdge(expectedHex) || expectedHex.length !== 64) {
        await logWalletPinVerifyDiagnosticEdge({
          reason: "malformed_hash",
          hashFormat: "hash:v1",
          candidateSecrets,
        });
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const expectedBytes = hexToBytes(expectedHex);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(`xea-wallet-pin-v1:${cleanEmail}:${cleanPin}`)
      );
      const matched = timingSafeEqualBytes(new Uint8Array(digest), expectedBytes);
      if (matched) {
        // Match Web `piiCrypto.ts`: do not cache deprecated unsalted hash:v1: proofs in L1
        // so every call consistently surfaces `legacyFormat: "hash:v1"` until upgraded.
        console.warn("[crypto] Matched deprecated unsalted hash:v1: Wallet PIN; forcing upgrade to pin:v2:.");
        return {
          valid: true,
          needsUpgrade: true,
          matchedPrimarySecret: true,
          legacyFormat: "hash:v1",
        };
      }
      return {
        valid: false,
        needsUpgrade: false,
        matchedPrimarySecret: false,
      };
    }

    await logWalletPinVerifyDiagnosticEdge({
      reason: "malformed_hash",
      hashFormat: "unknown",
      candidateSecrets,
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
  } catch {
    await logWalletPinVerifyDiagnosticEdge({
      reason: "config_error",
      hashFormat: classifyWalletPinHashFormatEdge(rawStored),
      candidateSecrets,
    });
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }
}

/**
 * Verifies a 4-digit Wallet PIN in constant time against CNSA 2.0 `pin:v2:...`,
 * legacy `pin:v1:...`, or legacy `hash:v1:...`.
 */
export async function verifyWalletPinEdge(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  const res = await verifyWalletPinDetailedEdge(pin, email, storedHash);
  return res.valid;
}
