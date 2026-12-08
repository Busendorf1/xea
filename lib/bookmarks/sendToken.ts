import crypto from "crypto";

function getBookmarkSendTokenSecret(): string {
  const raw =
    process.env.EARN_TOKEN_SECRET ||
    process.env.AUTH0_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    "";
  return raw.trim() ? raw : "";
}

function buildBookmarkSendPayload(
  adId: string,
  advertiserEmail: string,
  safeCount: number,
  expSec: number
): string {
  return `bm_send:v1:${adId.trim()}:${advertiserEmail.toLowerCase().trim()}:${safeCount}:${expSec}`;
}

/**
 * Signs a short-lived HMAC-SHA256 bookmark send token certifying ad ownership and non-zero recipient count.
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
  const payload = buildBookmarkSendPayload(cleanAdId, cleanEmail, safeCount, expSec);
  const hmacHex = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `v1.${expSec}.${safeCount}.${hmacHex}`;
}

/**
 * Verifies a bookmark send token using constant-time comparison and checks expiry and recipient count.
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
  if (
    version !== "v1" ||
    !/^\d+$/.test(expStr) ||
    !/^\d+$/.test(countStr) ||
    !/^[0-9a-f]{64}$/i.test(hmacHex)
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

  const payload = buildBookmarkSendPayload(cleanAdId, cleanEmail, recipientCount, expSec);
  const expectedBuf = crypto.createHmac("sha256", secret).update(payload).digest();
  const providedBuf = Buffer.from(hmacHex.toLowerCase(), "hex");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, recipientCount: 0 };
  }

  return { valid: true, recipientCount, expSec };
}
