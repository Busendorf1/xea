// supabase/functions/_shared/highlightImpressionToken.ts
// Signed CNSA 2.0 HMAC-SHA-384 tokens binding (highlightId, viewerEmail, expSec)
// for highlight impression recording. Strictly mirrors lib/highlights/highlightImpressionToken.ts.

export const HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC_EDGE = 6 * 60 * 60; // 6 hours
export const HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE = 15;
export const HIGHLIGHT_DAILY_IMP_CAP_EDGE = 3;
export const HIGHLIGHT_LIFETIME_IMP_CAP_EDGE = 10;
export const HIGHLIGHT_META_CACHE_TTL_SEC_EDGE = 300;
export const HIGHLIGHT_META_NEG_TTL_SEC_EDGE = 60;

const WEAK_DEFAULT_SECRET = "xea-default-auth0-secret-key-32ch";
const encoder = new TextEncoder();

function resolveCandidateSecretsEdge(): string[] {
  const dedicated = (Deno.env.get("EARN_TOKEN_SECRET") || "").trim();
  if (dedicated && dedicated !== WEAK_DEFAULT_SECRET) {
    return [dedicated];
  }
  const legacy = [
    Deno.env.get("AUTH0_SECRET"),
    Deno.env.get("NEXTAUTH_SECRET"),
  ]
    .map((v) => (v || "").trim())
    .filter((v) => Boolean(v && v !== WEAK_DEFAULT_SECRET));
  return Array.from(new Set(legacy));
}

function buildPayload(highlightId: string, viewerEmail: string, expSec: number): string {
  return `hl_imp:v1:${highlightId.trim()}:${viewerEmail.toLowerCase().trim()}:${expSec}`;
}

async function computeHmacSha384Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signHighlightImpressionTokenEdge(
  highlightId: string,
  viewerEmail: string,
  ttlSec = HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC_EDGE,
): Promise<string | null> {
  const secret = resolveCandidateSecretsEdge()[0] || "";
  const cleanId = String(highlightId || "").trim();
  const cleanEmail = String(viewerEmail || "").toLowerCase().trim();
  if (!secret || !cleanId || !cleanEmail) return null;

  const safeTtl = Math.max(1, Math.floor(Number(ttlSec) || HIGHLIGHT_IMPRESSION_TOKEN_TTL_SEC_EDGE));
  const expSec = Math.floor(Date.now() / 1000) + safeTtl;
  try {
    const hex = await computeHmacSha384Hex(
      secret,
      buildPayload(cleanId, cleanEmail, expSec),
    );
    return `hlimp:v1.${expSec}.${hex}`;
  } catch {
    return null;
  }
}

export type HighlightTokenVerifyResultEdge =
  | { valid: true; expSec: number }
  | {
      valid: false;
      reason: "missing" | "malformed" | "expired" | "invalid_signature" | "server_secret_missing";
    };

export async function verifyHighlightImpressionTokenEdge(
  token: unknown,
  highlightId: string,
  viewerEmail: string,
): Promise<HighlightTokenVerifyResultEdge> {
  if (typeof token !== "string" || !token.trim()) {
    return { valid: false, reason: "missing" };
  }
  const candidates = resolveCandidateSecretsEdge();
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

  const payload = buildPayload(cleanId, cleanEmail, expSec);
  const providedLower = sigHex.toLowerCase();
  for (const key of candidates) {
    try {
      const expectedHex = await computeHmacSha384Hex(key, payload);
      if (constantTimeEqualHex(providedLower, expectedHex)) {
        return { valid: true, expSec };
      }
    } catch {
      // Continue trying remaining candidates
    }
  }
  return { valid: false, reason: "invalid_signature" };
}
