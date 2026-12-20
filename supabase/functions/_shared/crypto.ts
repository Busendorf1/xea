import {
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

const PBKDF2_V1_ITERATIONS = 100_000;
const PBKDF2_V1_KEYLEN_BYTES = 32;
const PBKDF2_V2_ITERATIONS = 210_000;
const PBKDF2_V2_KEYLEN_BYTES = 48; // 384-bit CNSA 2.0 derived key
const PIN_PROOF_L1_MAX_EDGE = 2_000;
const PIN_PROOF_TTL_MS_EDGE = 5 * 60 * 1000;
const l1PinProofCacheEdge = new Map<string, number>();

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
  const clean = hex.trim();
  return clean.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(clean);
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!isEvenHexEdge(clean)) return new Uint8Array(0);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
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
 * Hashes a 4-digit Wallet PIN using CNSA 2.0 PBKDF2-HMAC-SHA-512 (210,000 iterations, 384-bit key),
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
  const randomSalt = crypto.getRandomValues(new Uint8Array(16));
  const compositeSalt = await computeCompositeSaltV2(cleanEmail, randomSalt);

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

  return `${WALLET_PIN_PREFIX_V2}${bytesToHex(randomSalt)}:${bytesToHex(
    new Uint8Array(derivedBits)
  )}`;
}

export interface WalletPinVerifyDetailsEdge {
  valid: boolean;
  needsUpgrade: boolean;
  matchedPrimarySecret: boolean;
  configError?: boolean;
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
  const candidateSecrets = getCandidateMasterSecretsEdge();

  if (
    (rawStored.startsWith(WALLET_PIN_PREFIX_V2) || rawStored.startsWith(WALLET_PIN_PREFIX_V1)) &&
    candidateSecrets.length === 0
  ) {
    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false, configError: true };
  }

  try {
    // Bounded L1 HMAC-SHA-384 verified-proof cache (matches Node `piiCrypto.ts`).
    // Any PIN change/reset changes `rawStored`, automatically invalidating the proof key.
    let proofKey = "";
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
          needsUpgrade: !rawStored.startsWith(WALLET_PIN_PREFIX_V2),
          matchedPrimarySecret: true,
        };
      }
    }

    if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
      if (parts.length !== 2) {
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const [saltHex, expectedHex] = parts;
      const randomSalt = hexToBytes(saltHex);
      const expectedBytes = hexToBytes(expectedHex);
      if (
        randomSalt.length !== 16 ||
        expectedBytes.length !== PBKDF2_V2_KEYLEN_BYTES
      ) {
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }

      const baseKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(`pin:v2:${cleanEmail}:${cleanPin}`),
        "PBKDF2",
        false,
        ["deriveBits"]
      );

      for (let i = 0; i < candidateSecrets.length; i++) {
        const compositeSalt = await computeCompositeSaltV2(cleanEmail, randomSalt, candidateSecrets[i]);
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
            needsUpgrade: i !== 0,
            matchedPrimarySecret: i === 0,
          };
        }
      }
      return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
    }

    if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V1.length).split(":");
      if (parts.length !== 2) {
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }
      const [saltHex, expectedHex] = parts;
      const randomSalt = hexToBytes(saltHex);
      const expectedBytes = hexToBytes(expectedHex);
      if (
        randomSalt.length !== 16 ||
        expectedBytes.length !== PBKDF2_V1_KEYLEN_BYTES
      ) {
        return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
      }

      const baseKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(`pin:${cleanEmail}:${cleanPin}`),
        "PBKDF2",
        false,
        ["deriveBits"]
      );

      for (let i = 0; i < candidateSecrets.length; i++) {
        const compositeSalt = await computeCompositeSaltV1(cleanEmail, randomSalt, candidateSecrets[i]);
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
      const expectedBytes = hexToBytes(expectedHex);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(`xea-wallet-pin-v1:${cleanEmail}:${cleanPin}`)
      );
      const matched = timingSafeEqualBytes(new Uint8Array(digest), expectedBytes);
      if (matched && proofKey) setL1PinProofEdge(proofKey);
      return {
        valid: matched,
        needsUpgrade: matched,
        matchedPrimarySecret: matched,
      };
    }

    return { valid: false, needsUpgrade: false, matchedPrimarySecret: false };
  } catch {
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
