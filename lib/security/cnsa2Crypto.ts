import crypto from "crypto";

/**
 * NSA CNSA 2.0 (Commercial National Security Algorithm Suite 2.0) &
 * NIST Post-Quantum Cryptography (FIPS 203 / FIPS 204 / FIPS 180-4 / FIPS 197)
 * Cryptographic Primitives & Posture Registry for XEA (Node.js / Next.js).
 *
 * Standards enforced:
 *  - Symmetric AEAD: AES-256-GCM (256-bit key, 96-bit CSPRNG IV, 128-bit auth tag, AAD-bound)
 *  - Hashing / MAC:  SHA-384 & SHA-512 / HMAC-SHA-384 (192-bit+ quantum collision resistance)
 *  - Key Derivation: HKDF-SHA-384 (NIST SP 800-56C Rev. 2 / RFC 5869) with per-record CSPRNG salt
 *  - PIN/Secret KDF: PBKDF2-HMAC-SHA-512 (210,000 iterations, 384-bit derived key, non-blocking libuv)
 *  - PQ Asymmetric:  Runtime probe for native OpenSSL FIPS 203 (ML-KEM-1024) & FIPS 204 (ML-DSA-87)
 */

export const CNSA2_SUITE_VERSION = "CNSA-2.0" as const;
export const CNSA2_SYMMETRIC_CIPHER = "AES-256-GCM" as const;
export const CNSA2_HASH_ALGORITHM = "SHA-384" as const;
export const CNSA2_PBKDF2_HASH_ALGORITHM = "SHA-512" as const;
export const CNSA2_KDF_ALGORITHM = "HKDF-SHA-384" as const;
export const CNSA2_PQ_KEM_STANDARD = "ML-KEM-1024" as const;
export const CNSA2_PQ_SIG_STANDARD = "ML-DSA-87" as const;

export const ENCRYPTION_PREFIX_V1 = "enc:v1:" as const;
export const ENCRYPTION_PREFIX_V2 = "enc:v2:" as const;
export const ONE_WAY_HASH_PREFIX_V1 = "hash:v1:" as const;
export const ONE_WAY_HASH_PREFIX_V2 = "hash:v2:" as const;
export const WALLET_PIN_PREFIX_V1 = "pin:v1:" as const;
export const WALLET_PIN_PREFIX_V2 = "pin:v2:" as const;
export const POH_PROOF_PREFIX_V2 = "poh:v2:" as const;

export const CNSA2_HKDF_INFO_PII_V2 = "xea-cnsa2-aes256gcm-pii-v2";
export const CNSA2_HKDF_INFO_PIN_SALT_V2 = "xea-cnsa2-wallet-pin-salt-v2";
export const CNSA2_HKDF_INFO_PASSPHRASE_V2 = "xea-cnsa2-passphrase-v2";
export const CNSA2_HKDF_INFO_BLIND_INDEX_V2 = "xea-cnsa2-blind-index-v2";

export function isEncryptedFieldValue(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(ENCRYPTION_PREFIX_V2) || value.startsWith(ENCRYPTION_PREFIX_V1))
  );
}

export function isWalletPinHashValue(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(WALLET_PIN_PREFIX_V2) || value.startsWith(WALLET_PIN_PREFIX_V1))
  );
}

export function isOneWayHashValue(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(ONE_WAY_HASH_PREFIX_V2) || value.startsWith(ONE_WAY_HASH_PREFIX_V1))
  );
}

/**
 * Derives a cryptographic key using NIST SP 800-56C / RFC 5869 HKDF-SHA-384.
 * Byte-for-byte compatible with WebCrypto HKDF-SHA-384 in Supabase Edge Functions.
 */
export function hkdfSha384(
  ikm: Buffer | Uint8Array | string,
  salt: Buffer | Uint8Array | string,
  info: Buffer | Uint8Array | string,
  lengthBytes: number
): Buffer {
  const ikmBuf = typeof ikm === "string" ? Buffer.from(ikm, "utf8") : Buffer.from(ikm);
  const saltBuf = typeof salt === "string" ? Buffer.from(salt, "utf8") : Buffer.from(salt);
  const infoBuf = typeof info === "string" ? Buffer.from(info, "utf8") : Buffer.from(info);
  const derived = crypto.hkdfSync("sha384", ikmBuf, saltBuf, infoBuf, lengthBytes);
  return Buffer.from(derived);
}

export function sha384Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha384").update(data).digest("hex");
}

export function sha512Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha512").update(data).digest("hex");
}

export function hmacSha384Hex(
  key: Buffer | Uint8Array | string,
  data: Buffer | Uint8Array | string
): string {
  return crypto.createHmac("sha384", key).update(data).digest("hex");
}

export function verifyHmacSha384Hex(
  key: Buffer | Uint8Array | string,
  data: Buffer | Uint8Array | string,
  providedHex: string
): boolean {
  if (!providedHex || typeof providedHex !== "string") return false;
  const clean = providedHex.trim();
  if (clean.length !== 96 || !/^[0-9a-fA-F]{96}$/.test(clean)) return false;
  try {
    const providedBuf = Buffer.from(clean, "hex");
    const expectedBuf = crypto.createHmac("sha384", key).update(data).digest();
    return (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    );
  } catch {
    return false;
  }
}

export interface RuntimePqcPosture {
  suite: typeof CNSA2_SUITE_VERSION;
  opensslVersion: string;
  symmetricAead: typeof CNSA2_SYMMETRIC_CIPHER;
  hashAlgorithm: typeof CNSA2_HASH_ALGORITHM;
  kdfAlgorithm: typeof CNSA2_KDF_ALGORITHM;
  pinKdfAlgorithm: "PBKDF2-HMAC-SHA-512";
  pinKdfIterations: number;
  nativeMlKem1024: boolean;
  nativeMlDsa87: boolean;
}

let cachedPqcPosture: RuntimePqcPosture | null = null;

function probeNativeKeyType(type: string): boolean {
  try {
    (crypto as any).generateKeyPairSync(type);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspects live runtime CNSA 2.0 / NIST FIPS 203 & 204 capability once per process.
 */
export function getRuntimePqcPosture(): RuntimePqcPosture {
  if (cachedPqcPosture) return cachedPqcPosture;
  cachedPqcPosture = {
    suite: CNSA2_SUITE_VERSION,
    opensslVersion: process.versions?.openssl || "unknown",
    symmetricAead: CNSA2_SYMMETRIC_CIPHER,
    hashAlgorithm: CNSA2_HASH_ALGORITHM,
    kdfAlgorithm: CNSA2_KDF_ALGORITHM,
    pinKdfAlgorithm: "PBKDF2-HMAC-SHA-512",
    pinKdfIterations: 210_000,
    nativeMlKem1024: probeNativeKeyType("ml-kem-1024"),
    nativeMlDsa87: probeNativeKeyType("ml-dsa-87"),
  };
  return cachedPqcPosture;
}
