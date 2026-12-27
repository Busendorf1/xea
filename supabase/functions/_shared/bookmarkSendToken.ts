// supabase/functions/_shared/bookmarkSendToken.ts
// Signed CNSA 2.0 HMAC-SHA-384 tokens (with temporary v1 SHA-256 verify fallback)
// proving advertiser ownership and recipientCount > 0 for bookmark reminder enqueues in Edge Functions.

const DEFAULT_TTL_SEC = 900;
const encoder = new TextEncoder();

function isEdgeStrictProd(): boolean {
  const envName = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  if (envName === "development" || envName === "dev" || envName === "test" || envName === "local") {
    return false;
  }
  return (
    envName === "production" ||
    envName === "prod" ||
    Boolean(Deno.env.get("DENO_DEPLOYMENT_ID")) ||
    (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co")
  );
}

let warnedEdgeFallbackSecret = false;

function isEdgeLegacyV1Allowed(): boolean {
  const flag = (Deno.env.get("ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1") || "")
    .trim()
    .toLowerCase();
  if (isEdgeStrictProd()) {
    return flag === "true";
  }
  return flag !== "false";
}

function resolveBookmarkSendTokenSecret(): string {
  const dedicated = (Deno.env.get("BOOKMARK_SEND_TOKEN_SECRET") || "").trim();
  if (dedicated.length >= 16) return dedicated;
  if (isEdgeStrictProd()) {
    // Production strictly requires dedicated BOOKMARK_SEND_TOKEN_SECRET with zero fallback.
    if (!warnedEdgeFallbackSecret) {
      warnedEdgeFallbackSecret = true;
      console.error(
        "[bookmarkSendTokenEdge] BOOKMARK_SEND_TOKEN_SECRET (>=16 chars) is required in production.",
      );
    }
    return "";
  }
  const earnSecret = (Deno.env.get("EARN_TOKEN_SECRET") || "").trim();
  const fallback =
    dedicated ||
    earnSecret ||
    Deno.env.get("AUTH0_SECRET") ||
    Deno.env.get("NEXTAUTH_SECRET") ||
    "";
  if (fallback.trim() && !warnedEdgeFallbackSecret) {
    warnedEdgeFallbackSecret = true;
    console.warn(
      "[bookmarkSendTokenEdge] BOOKMARK_SEND_TOKEN_SECRET is unset; using non-production fallback secret.",
    );
  }
  return fallback;
}

function buildBookmarkSendPayloadV2(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number,
): string {
  return `bm_send:v2:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

function buildBookmarkSendPayloadV1(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number,
): string {
  return `bm_send:v1:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

async function computeHmacHex(
  algo: "SHA-384" | "SHA-256",
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: algo },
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
 * Signs a short-lived CNSA 2.0 HMAC-SHA-384 token authorizing a bookmark sales reminder.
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
    const hmacHex = await computeHmacHex(
      "SHA-384",
      secret,
      buildBookmarkSendPayloadV2(cleanAdId, cleanEmail, safeCount, expSec),
    );
    return `v2.${expSec}.${safeCount}.${hmacHex}`;
  } catch {
    return null;
  }
}

/**
 * Verifies a bookmark send token (v2 HMAC-SHA-384 primary, temporary v1 HMAC-SHA-256 fallback)
 * using constant-time byte comparison and expiry checks.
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
  const isV2 = version === "v2" && /^[0-9a-f]{96}$/i.test(hmacHex);
  const isV1 = isEdgeLegacyV1Allowed() && version === "v1" && /^[0-9a-f]{64}$/i.test(hmacHex);
  if ((!isV2 && !isV1) || !/^\d+$/.test(expStr) || !/^\d+$/.test(countStr)) {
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
    const expectedHex = await computeHmacHex(
      isV2 ? "SHA-384" : "SHA-256",
      secret,
      isV2
        ? buildBookmarkSendPayloadV2(cleanAdId, cleanEmail, recipientCount, expSec)
        : buildBookmarkSendPayloadV1(cleanAdId, cleanEmail, recipientCount, expSec),
    );
    const providedBytes = encoder.encode(hmacHex.toLowerCase());
    const expectedBytes = encoder.encode(expectedHex);
    if (!constantTimeEqualBytes(providedBytes, expectedBytes)) {
      return { valid: false, recipientCount: 0 };
    }
    return { valid: true, recipientCount, expSec };
  } catch {
    return { valid: false, recipientCount: 0 };
  }
}
