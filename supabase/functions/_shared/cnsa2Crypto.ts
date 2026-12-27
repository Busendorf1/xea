/**
 * NSA CNSA 2.0 & NIST Post-Quantum Cryptography primitives for Supabase Edge Functions (Deno WebCrypto).
 * 100% byte-for-byte compatible with Node.js `lib/security/cnsa2Crypto.ts`.
 */

export const CNSA2_SUITE_VERSION = "CNSA-2.0" as const;
export const ENCRYPTION_PREFIX_V1 = "enc:v1:" as const;
export const ENCRYPTION_PREFIX_V2 = "enc:v2:" as const;
export const ONE_WAY_HASH_PREFIX_V1 = "hash:v1:" as const;
export const ONE_WAY_HASH_PREFIX_V2 = "hash:v2:" as const;
export const WALLET_PIN_PREFIX_V1 = "pin:v1:" as const;
export const WALLET_PIN_PREFIX_V2 = "pin:v2:" as const;

export const CNSA2_HKDF_INFO_PII_V2 = "xea-cnsa2-aes256gcm-pii-v2";
export const CNSA2_HKDF_INFO_PIN_SALT_V2 = "xea-cnsa2-wallet-pin-salt-v2";
export const CNSA2_HKDF_INFO_BLIND_INDEX_V2 = "xea-cnsa2-blind-index-v2";

const encoder = new TextEncoder();

export function isEncryptedFieldValueEdge(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(ENCRYPTION_PREFIX_V2) || value.startsWith(ENCRYPTION_PREFIX_V1))
  );
}

export function isWalletPinHashValueEdge(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(WALLET_PIN_PREFIX_V2) || value.startsWith(WALLET_PIN_PREFIX_V1))
  );
}

export function isOneWayHashValueEdge(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(ONE_WAY_HASH_PREFIX_V2) || value.startsWith(ONE_WAY_HASH_PREFIX_V1))
  );
}

/**
 * Derives key material via WebCrypto HKDF-SHA-384 (NIST SP 800-56C Rev. 2 / RFC 5869).
 * Byte-for-byte identical to Node.js `crypto.hkdfSync("sha384", ...)`.
 */
export async function hkdfSha384Edge(
  ikm: Uint8Array | string,
  salt: Uint8Array | string,
  info: Uint8Array | string,
  lengthBytes: number,
): Promise<Uint8Array> {
  const ikmBytes = typeof ikm === "string" ? encoder.encode(ikm) : ikm;
  const saltBytes = typeof salt === "string" ? encoder.encode(salt) : salt;
  const infoBytes = typeof info === "string" ? encoder.encode(info) : info;

  const baseKey = await crypto.subtle.importKey(
    "raw",
    ikmBytes,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-384",
      salt: saltBytes,
      info: infoBytes,
    },
    baseKey,
    lengthBytes * 8,
  );
  return new Uint8Array(derivedBits);
}

export async function hmacSha384HexEdge(
  secret: string | Uint8Array,
  payload: string,
): Promise<string> {
  const keyBytes = typeof secret === "string" ? encoder.encode(secret) : secret;
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies either CNSA 2.0 HMAC-SHA-384 (96 hex chars / 48 bytes) or
 * legacy HMAC-SHA-256 (64 hex chars / 32 bytes) in constant time.
 */
export async function verifyHmacCnsa2OrLegacyEdge(
  token: string,
  payload: string,
  secret: string,
): Promise<boolean> {
  try {
    const clean = String(token || "").trim();
    const hashAlgo =
      /^[0-9a-fA-F]{96}$/.test(clean)
        ? "SHA-384"
        : /^[0-9a-fA-F]{64}$/.test(clean)
        ? "SHA-256"
        : null;
    if (!hashAlgo) return false;
    const hexMatch = clean.match(/.{2}/g);
    if (!hexMatch) return false;

    const sigBytes = new Uint8Array(hexMatch.map((byte) => parseInt(byte, 16)));
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: hashAlgo },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  } catch {
    return false;
  }
}
