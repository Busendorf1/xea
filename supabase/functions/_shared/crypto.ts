import {
  CNSA2_HKDF_INFO_PII_V2,
  CNSA2_HKDF_INFO_PIN_SALT_V2,
  ENCRYPTION_PREFIX_V1,
  ENCRYPTION_PREFIX_V2,
  hkdfSha384Edge,
  isEncryptedFieldValueEdge,
  isWalletPinHashValueEdge,
  ONE_WAY_HASH_PREFIX_V1,
  WALLET_PIN_PREFIX_V1,
  WALLET_PIN_PREFIX_V2,
} from "./cnsa2Crypto.ts";

const PBKDF2_V1_ITERATIONS = 100_000;
const PBKDF2_V1_KEYLEN_BYTES = 32;
const PBKDF2_V2_ITERATIONS = 210_000;
const PBKDF2_V2_KEYLEN_BYTES = 48; // 384-bit CNSA 2.0 derived key

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PII_V2_AAD = encoder.encode(ENCRYPTION_PREFIX_V2);

export { isEncryptedFieldValueEdge, isWalletPinHashValueEdge };

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) return new Uint8Array(0);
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

export function hasMasterSecretConfiguredEdge(): boolean {
  const rawSecret =
    Deno.env.get("PII_ENCRYPTION_KEY") ||
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    "";
  return rawSecret.trim().length >= 16;
}

function getRawMasterSecretEdge(): string {
  // Security (C-10): Fail closed — NEVER fall back to a hardcoded static encryption key
  const rawSecret =
    Deno.env.get("PII_ENCRYPTION_KEY") ||
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    "";

  if (!rawSecret || rawSecret.trim().length < 16) {
    throw new Error("CRITICAL: PII_ENCRYPTION_KEY is not configured in Edge Function environment.");
  }

  return rawSecret.trim();
}

async function getLegacyMasterKeyBytesV1(): Promise<Uint8Array> {
  const rawSecret = getRawMasterSecretEdge();
  const data = encoder.encode(`xea-aes256gcm:${rawSecret}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export function maskPhoneNumberEdge(phone: string | null | undefined): string {
  if (!phone) return "";
  const raw = String(phone).trim();
  if (!raw || raw.startsWith("PLACEHOLDER")) return "";
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 4) return "****";
  const prefix = raw.startsWith("+") ? `+${digits.slice(0, Math.min(3, digits.length - 4))}` : digits.slice(0, Math.min(3, digits.length - 4));
  const suffix = digits.slice(-4);
  return `${prefix}****${suffix}`;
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
  const raw = String(value);

  if (raw.startsWith(ENCRYPTION_PREFIX_V2)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V2.length).split(":");
      if (parts.length !== 4) return null;
      const [saltHex, ivHex, authTagHex, cipherHex] = parts;
      const salt = hexToBytes(saltHex);
      const iv = hexToBytes(ivHex);
      const authTag = hexToBytes(authTagHex);
      const cipherBytes = hexToBytes(cipherHex);
      if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16) return null;

      const combined = new Uint8Array(cipherBytes.length + authTag.length);
      combined.set(cipherBytes, 0);
      combined.set(authTag, cipherBytes.length);

      const rawSecret = getRawMasterSecretEdge();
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
      return null;
    }
  }

  if (raw.startsWith(ENCRYPTION_PREFIX_V1)) {
    try {
      const parts = raw.slice(ENCRYPTION_PREFIX_V1.length).split(":");
      if (parts.length !== 3) return null;
      const [ivHex, authTagHex, cipherHex] = parts;
      const iv = hexToBytes(ivHex);
      const authTag = hexToBytes(authTagHex);
      const cipherBytes = hexToBytes(cipherHex);

      const combined = new Uint8Array(cipherBytes.length + authTag.length);
      combined.set(cipherBytes, 0);
      combined.set(authTag, cipherBytes.length);

      const keyBytes = await getLegacyMasterKeyBytesV1();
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
  randomSalt: Uint8Array
): Promise<Uint8Array> {
  const rawSecret = getRawMasterSecretEdge();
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
  randomSalt: Uint8Array
): Promise<Uint8Array> {
  const masterKeyBytes = await getLegacyMasterKeyBytesV1();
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

/**
 * Verifies a 4-digit Wallet PIN in constant time against CNSA 2.0 `pin:v2:...`,
 * legacy `pin:v1:...`, or legacy `hash:v1:...`.
 */
export async function verifyWalletPinEdge(
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!pin || !email || !storedHash) return false;
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) return false;

  const cleanEmail = String(email).trim().toLowerCase();
  const rawStored = String(storedHash).trim();

  try {
    if (rawStored.startsWith(WALLET_PIN_PREFIX_V2)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V2.length).split(":");
      if (parts.length !== 2) return false;
      const [saltHex, expectedHex] = parts;
      const randomSalt = hexToBytes(saltHex);
      const expectedBytes = hexToBytes(expectedHex);
      if (
        randomSalt.length !== 16 ||
        expectedBytes.length !== PBKDF2_V2_KEYLEN_BYTES
      ) {
        return false;
      }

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

      return timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes);
    }

    if (rawStored.startsWith(WALLET_PIN_PREFIX_V1)) {
      const parts = rawStored.slice(WALLET_PIN_PREFIX_V1.length).split(":");
      if (parts.length !== 2) return false;
      const [saltHex, expectedHex] = parts;
      const randomSalt = hexToBytes(saltHex);
      const expectedBytes = hexToBytes(expectedHex);
      if (
        randomSalt.length !== 16 ||
        expectedBytes.length !== PBKDF2_V1_KEYLEN_BYTES
      ) {
        return false;
      }

      const compositeSalt = await computeCompositeSaltV1(cleanEmail, randomSalt);
      const baseKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(`pin:${cleanEmail}:${cleanPin}`),
        "PBKDF2",
        false,
        ["deriveBits"]
      );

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

      return timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes);
    }

    if (rawStored.startsWith(ONE_WAY_HASH_PREFIX_V1)) {
      const expectedHex = rawStored.slice(ONE_WAY_HASH_PREFIX_V1.length);
      const expectedBytes = hexToBytes(expectedHex);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(`xea-wallet-pin-v1:${cleanEmail}:${cleanPin}`)
      );
      return timingSafeEqualBytes(new Uint8Array(digest), expectedBytes);
    }

    return false;
  } catch {
    return false;
  }
}
