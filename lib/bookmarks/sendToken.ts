import crypto from "crypto";

let warnedFallbackSecret = false;

function isStrictProd(): boolean {
  return process.env.NODE_ENV === "production" && !process.env.VITEST;
}

function isLegacyV1Allowed(): boolean {
  const flag = String(process.env.ALLOW_LEGACY_BOOKMARK_SEND_TOKEN_V1 || "")
    .trim()
    .toLowerCase();
  if (isStrictProd()) {
    return flag === "true";
  }
  return flag !== "false";
}

function getBookmarkSendTokenSecret(): string {
  const dedicated = String(process.env.BOOKMARK_SEND_TOKEN_SECRET || "").trim();
  if (dedicated.length >= 16) return dedicated;
  if (isStrictProd()) {
    // Production strictly requires dedicated BOOKMARK_SEND_TOKEN_SECRET with zero fallback.
    if (!warnedFallbackSecret) {
      warnedFallbackSecret = true;
      console.error(
        "[bookmarkSendToken] BOOKMARK_SEND_TOKEN_SECRET (>=16 chars) is required in production."
      );
    }
    return "";
  }
  const earnSecret = String(process.env.EARN_TOKEN_SECRET || "").trim();
  const fallback =
    dedicated ||
    earnSecret ||
    process.env.AUTH0_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    "";
  if (fallback.trim() && !warnedFallbackSecret) {
    warnedFallbackSecret = true;
    console.warn(
      "[bookmarkSendToken] BOOKMARK_SEND_TOKEN_SECRET is unset; using non-production fallback secret."
    );
  }
  return fallback.trim() ? fallback : "";
}

function buildBookmarkSendPayloadV2(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number
): string {
  return `bm_send:v2:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

function buildBookmarkSendPayloadV1(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number
): string {
  return `bm_send:v1:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

/**
 * Signs a short-lived CNSA 2.0 HMAC-SHA-384 bookmark send token certifying ad ownership and non-zero recipient count.
 */
export function signBookmarkSendToken(
  adId: string,
  advertiserEmail: string,
  recipientCount: number,
  ttlSec = 900
): string | null {
  const secret = getBookmarkSendTokenSecret();
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(advertiserEmail || "").toLowerCase().trim();
  const safeCount = Math.max(0, Math.floor(Number(recipientCount) || 0));
  if (!secret || !cleanAdId || !cleanEmail || safeCount <= 0) {
    return null;
  }

  const safeTtlSec = Math.max(1, Math.floor(Number(ttlSec) || 900));
  const expSec = Math.floor(Date.now() / 1000) + safeTtlSec;
  const payload = buildBookmarkSendPayloadV2(cleanAdId, cleanEmail, safeCount, expSec);
  const hmacHex = crypto.createHmac("sha384", secret).update(payload).digest("hex");
  return `v2.${expSec}.${safeCount}.${hmacHex}`;
}

/**
 * Verifies a bookmark send token (v2 HMAC-SHA-384 primary, temporary v1 HMAC-SHA-256 fallback)
 * using constant-time comparison and checks expiry and recipient count.
 */
export function verifyBookmarkSendToken(
  token: unknown,
  adId: string,
  advertiserEmail: string
): { valid: boolean; recipientCount: number; expSec?: number } {
  const secret = getBookmarkSendTokenSecret();
  if (!secret || typeof token !== "string") {
    return { valid: false, recipientCount: 0 };
  }

  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(advertiserEmail || "").toLowerCase().trim();
  if (!cleanAdId || !cleanEmail) {
    return { valid: false, recipientCount: 0 };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 4) {
    return { valid: false, recipientCount: 0 };
  }

  const [version, expStr, countStr, hmacHex] = parts;
  const isV2 = version === "v2" && /^[0-9a-f]{96}$/i.test(hmacHex);
  const isV1 = isLegacyV1Allowed() && version === "v1" && /^[0-9a-f]{64}$/i.test(hmacHex);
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

  const payload = isV2
    ? buildBookmarkSendPayloadV2(cleanAdId, cleanEmail, recipientCount, expSec)
    : buildBookmarkSendPayloadV1(cleanAdId, cleanEmail, recipientCount, expSec);
  const expectedBuf = crypto
    .createHmac(isV2 ? "sha384" : "sha256", secret)
    .update(payload)
    .digest();
  const providedBuf = Buffer.from(hmacHex.toLowerCase(), "hex");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, recipientCount: 0 };
  }

  return { valid: true, recipientCount, expSec };
}
