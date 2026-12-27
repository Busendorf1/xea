import crypto from "crypto";
import { getEarnTokenCandidateSecrets } from "@/lib/targeting/tokensAndGeo";

export const HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC = 6 * 60 * 60; // 6 hours
export const HIGHLIGHT_IMP_DEDUP_SECONDS = 15;
export const HIGHLIGHT_DAILY_IMP_CAP = 3;
export const HIGHLIGHT_LIFETIME_IMP_CAP = 10;
export const HIGHLIGHT_META_CACHE_TTL_SEC = 300; // 5 minutes for existing highlights
export const HIGHLIGHT_META_NEG_TTL_SEC = 60; // 1 minute negative cache for missing IDs

function buildHighlightImpressionPayload(
  highlightId: string,
  viewerEmail: string,
  expSec: number
): string {
  return `hl_imp:v1:${highlightId.trim()}:${viewerEmail.toLowerCase().trim()}:${expSec}`;
}

function getSigningSecret(): string {
  const candidates = getEarnTokenCandidateSecrets();
  return candidates[0] || "";
}

/**
 * Signs a short-lived CNSA 2.0 HMAC-SHA-384 token binding `(highlightId, viewerEmail, expSec)`.
 * Never falls back to a hardcoded weak secret in production.
 */
export function signHighlightImpressionToken(
  highlightId: string,
  viewerEmail: string,
  ttlSec = HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC
): string | null {
  const secret = getSigningSecret();
  const cleanId = String(highlightId || "").trim();
  const cleanEmail = String(viewerEmail || "").toLowerCase().trim();
  if (!secret || !cleanId || !cleanEmail) return null;

  const safeTtl = Math.max(1, Math.floor(Number(ttlSec) || HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC));
  const expSec = Math.floor(Date.now() / 1000) + safeTtl;
  const payload = buildHighlightImpressionPayload(cleanId, cleanEmail, expSec);
  const sigHex = crypto.createHmac("sha384", secret).update(payload).digest("hex");
  return `hlimp:v1.${expSec}.${sigHex}`;
}

export type HighlightTokenVerifyResult =
  | { valid: true; expSec: number }
  | { valid: false; reason: "missing" | "malformed" | "expired" | "invalid_signature" | "server_secret_missing" };

/**
 * Timing-safe verification of a highlight impression token bound to `(highlightId, viewerEmail)`.
 */
export function verifyHighlightImpressionToken(
  token: unknown,
  highlightId: string,
  viewerEmail: string
): HighlightTokenVerifyResult {
  if (typeof token !== "string" || !token.trim()) {
    return { valid: false, reason: "missing" };
  }
  const candidates = getEarnTokenCandidateSecrets();
  if (candidates.length === 0) {
    return { valid: false, reason: "server_secret_missing" };
  }

  const cleanId = String(highlightId || "").trim();
  const cleanEmail = String(viewerEmail || "").toLowerCase().trim();
  if (!cleanId || !cleanEmail) {
    return { valid: false, reason: "malformed" };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "malformed" };
  }
  const [prefix, expStr, sigHex] = parts;
  if (
    prefix !== "hlimp:v1" ||
    !/^\d+$/.test(expStr) ||
    !/^[0-9a-f]{96}$/i.test(sigHex)
  ) {
    return { valid: false, reason: "malformed" };
  }

  const expSec = Number(expStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec) {
    return { valid: false, reason: "expired" };
  }

  const payload = buildHighlightImpressionPayload(cleanId, cleanEmail, expSec);
  const providedBuf = Buffer.from(sigHex.toLowerCase(), "hex");
  for (const key of candidates) {
    const expectedBuf = crypto.createHmac("sha384", key).update(payload).digest();
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, expSec };
    }
  }
  return { valid: false, reason: "invalid_signature" };
}
