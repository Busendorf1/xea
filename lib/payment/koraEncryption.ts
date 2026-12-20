import crypto from "crypto";

/**
 * Server-only AES-256-GCM encryption helper for Kora disbursement payloads.
 *
 * Opt-in via `KORA_ENCRYPT_DISBURSE === "true"` so live payouts are never
 * disrupted before sandbox verification. When enabled, fails closed if
 * `KORA_ENCRYPTION_KEY` is missing or invalid.
 *
 * Supported key encodings:
 *  - 32-byte UTF-8 string
 *  - 64-character hexadecimal string (representing 32 bytes)
 *
 * Supported wire formats via `KORA_ENCRYPTION_FORMAT`:
 *  - "iv_cipher_tag" (default): `${ivHex}:${cipherHex}:${authTagHex}`
 *  - "iv_tag_cipher":           `${ivHex}:${authTagHex}:${cipherHex}`
 */

export type KoraEncryptionFormat = "iv_cipher_tag" | "iv_tag_cipher";

export interface KoraEncryptedPayload {
  encrypted_data: string;
}

export interface KoraEncryptionOptions {
  key?: string;
  format?: KoraEncryptionFormat;
}

export function isKoraDisburseEncryptionEnabled(): boolean {
  return String(process.env.KORA_ENCRYPT_DISBURSE || "").trim().toLowerCase() === "true";
}

export function getKoraEncryptionFormat(): KoraEncryptionFormat {
  const raw = String(process.env.KORA_ENCRYPTION_FORMAT || "iv_cipher_tag")
    .trim()
    .toLowerCase();
  if (raw === "iv_tag_cipher") return "iv_tag_cipher";
  if (raw === "iv_cipher_tag" || raw === "") return "iv_cipher_tag";
  throw new Error(
    `Invalid KORA_ENCRYPTION_FORMAT "${raw}". Expected "iv_cipher_tag" or "iv_tag_cipher".`
  );
}

function resolveKoraEncryptionKey(explicitKey?: string): Buffer {
  const raw = String(explicitKey ?? process.env.KORA_ENCRYPTION_KEY ?? "").trim();
  if (!raw) {
    throw new Error(
      "KORA_ENCRYPTION_KEY is required when KORA_ENCRYPT_DISBURSE is enabled (fail-closed)."
    );
  }

  // Prefer 64-char hex key -> 32 raw bytes
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }

  // Accept exact 32-byte UTF-8 key
  const utf8Buf = Buffer.from(raw, "utf8");
  if (utf8Buf.length === 32) {
    return utf8Buf;
  }

  throw new Error(
    "Invalid KORA_ENCRYPTION_KEY length. Expected a 32-byte UTF-8 string or 64-character hex string."
  );
}

/**
 * Encrypts a Kora disbursement request payload using AES-256-GCM.
 */
export function encryptKoraPayload(
  payload: unknown,
  options: KoraEncryptionOptions = {}
): KoraEncryptedPayload {
  const key = resolveKoraEncryptionKey(options.key);
  const format = options.format ?? getKoraEncryptionFormat();
  const iv = crypto.randomBytes(16);
  const plaintext = typeof payload === "string" ? payload : JSON.stringify(payload);

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const ivHex = iv.toString("hex");
  const cipherHex = encrypted.toString("hex");
  const tagHex = authTag.toString("hex");

  const encrypted_data =
    format === "iv_tag_cipher"
      ? `${ivHex}:${tagHex}:${cipherHex}`
      : `${ivHex}:${cipherHex}:${tagHex}`;

  return { encrypted_data };
}

/**
 * Decrypts a Kora encrypted payload (`encrypted_data` string). Intended for unit tests
 * and diagnostic verification.
 */
export function decryptKoraPayload<T = unknown>(
  encryptedData: string,
  options: KoraEncryptionOptions = {}
): T {
  const key = resolveKoraEncryptionKey(options.key);
  const format = options.format ?? getKoraEncryptionFormat();

  const raw = String(encryptedData || "").trim();
  const parts = raw.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted_data format: expected 3 colon-separated hex segments.");
  }

  const ivHex = parts[0];
  const cipherHex = format === "iv_tag_cipher" ? parts[2] : parts[1];
  const tagHex = format === "iv_tag_cipher" ? parts[1] : parts[2];

  if (
    !/^[0-9a-fA-F]+$/.test(ivHex) ||
    ivHex.length % 2 !== 0 ||
    !/^[0-9a-fA-F]+$/.test(tagHex) ||
    tagHex.length !== 32 ||
    (cipherHex.length > 0 && (!/^[0-9a-fA-F]+$/.test(cipherHex) || cipherHex.length % 2 !== 0))
  ) {
    throw new Error("Invalid encrypted_data hex encoding.");
  }

  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(tagHex, "hex");
  const ciphertext = cipherHex ? Buffer.from(cipherHex, "hex") : Buffer.alloc(0);

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(decrypted) as T;
}
