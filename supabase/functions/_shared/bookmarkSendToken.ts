// supabase/functions/_shared/bookmarkSendToken.ts
// Signed HMAC-SHA256 tokens proving advertiser ownership, active status, and recipientCount > 0
// for zero-DB-read bookmark reminder enqueues in Edge Functions.

const DEFAULT_TTL_SEC = 900;
const encoder = new TextEncoder();

function resolveBookmarkSendTokenSecret(): string {
  return (
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    Deno.env.get("NEXTAUTH_SECRET") ||
    ""
  );
}

function buildBookmarkSendPayload(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number,
): string {
  return `bm_send:v1:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Signs a short-lived HMAC-SHA256 token authorizing a bookmark sales reminder
 * without requiring a DB read during the enqueue path.
 */
export async function signBookmarkSendTokenEdge(
  adId: string,
  advertiserEmail: string,
  recipientCount: number,
  ttlSec = DEFAULT_TTL_SEC,
): Promise<string | null> {
  const secret = resolveBookmarkSendTokenSecret();
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(advertiserEmail || "").toLowerCase().trim();
  const safeCount = Math.max(0, Math.floor(Number(recipientCount) || 0));
  if (!secret || !cleanAdId || !cleanEmail || safeCount <= 0) {
    return null;
  }

  const safeTtl = Math.max(1, Math.floor(Number(ttlSec) || DEFAULT_TTL_SEC));
  const expSec = Math.floor(Date.now() / 1000) + safeTtl;
  try {
    const hmacHex = await computeHmacSha256Hex(
      secret,
      buildBookmarkSendPayload(cleanAdId, cleanEmail, safeCount, expSec),
    );
    return `v1.${expSec}.${safeCount}.${hmacHex}`;
  } catch {
    return null;
  }
}

/**
 * Verifies a bookmark send token using constant-time byte comparison and expiry checks.
 */
export async function verifyBookmarkSendTokenEdge(
  token: unknown,
  adId: string,
  advertiserEmail: string,
): Promise<{ valid: boolean; recipientCount: number; expSec?: number }> {
  if (typeof token !== "string") {
    return { valid: false, recipientCount: 0 };
  }
  const trimmed = token.trim();
  const secret = resolveBookmarkSendTokenSecret();
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(advertiserEmail || "").toLowerCase().trim();
  if (!trimmed || !secret || !cleanAdId || !cleanEmail) {
    return { valid: false, recipientCount: 0 };
  }

  const parts = trimmed.split(".");
  if (parts.length !== 4) {
    return { valid: false, recipientCount: 0 };
  }
  const [version, expStr, countStr, hmacHex] = parts;
  if (
    version !== "v1" ||
    !/^\d+$/.test(expStr) ||
    !/^\d+$/.test(countStr) ||
    !/^[0-9a-f]{64}$/.test(hmacHex)
  ) {
    return { valid: false, recipientCount: 0 };
  }

  const expSec = Number(expStr);
  const recipientCount = Number(countStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(expSec) ||
    !Number.isSafeInteger(recipientCount) ||
    recipientCount <= 0 ||
    expSec <= nowSec
  ) {
    return { valid: false, recipientCount: 0 };
  }

  try {
    const expectedHex = await computeHmacSha256Hex(
      secret,
      buildBookmarkSendPayload(cleanAdId, cleanEmail, recipientCount, expSec),
    );
    const providedBytes = encoder.encode(hmacHex);
    const expectedBytes = encoder.encode(expectedHex);
    if (!constantTimeEqualBytes(providedBytes, expectedBytes)) {
      return { valid: false, recipientCount: 0 };
    }
    return { valid: true, recipientCount, expSec };
  } catch {
    return { valid: false, recipientCount: 0 };
  }
}
