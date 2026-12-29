import crypto from "crypto";
import { env } from "../env";
import type { ViewerTargetingProfile } from "./types";

export const WILDCARD_VALUES = new Set([
  "all",
  "any",
  "global",
  "everyone",
  "both",
  "none",
  "n/a",
  "placeholder",
  "*",
]);

let warnedEarnSecretFallback = false;
let warnedEarnSecretReuse = false;

/**
 * Shared secret resolver for HMAC-SHA-384 earn/impression tokens.
 *
 * Security isolation: when `EARN_TOKEN_SECRET` is configured, it is the EXCLUSIVE
 * signing/verification key — `AUTH0_SECRET` and `NEXTAUTH_SECRET` are NOT included
 * in candidate keys, eliminating cross-domain key-reuse blast radius.
 * A deprecation-warning fallback to `AUTH0_SECRET`/`NEXTAUTH_SECRET` is preserved
 * ONLY when `EARN_TOKEN_SECRET` is unset during rolling deploys or local dev.
 */
export function getEarnTokenCandidateSecrets(): string[] {
  const isProduction =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true";

  const dedicated = (process.env.EARN_TOKEN_SECRET || "").trim();
  if (dedicated && dedicated !== "xea-default-auth0-secret-key-32ch") {
    const auth0Secret = (process.env.AUTH0_SECRET || "").trim();
    const nextAuthSecret = (process.env.NEXTAUTH_SECRET || "").trim();
    if (
      !warnedEarnSecretReuse &&
      ((auth0Secret && dedicated === auth0Secret) ||
        (nextAuthSecret && dedicated === nextAuthSecret))
    ) {
      warnedEarnSecretReuse = true;
      console.warn(
        "⚠️ SECURITY: EARN_TOKEN_SECRET matches AUTH0_SECRET/NEXTAUTH_SECRET. Rotate EARN_TOKEN_SECRET to a distinct 32+ byte secret."
      );
    }
    return [dedicated];
  }

  const legacyCandidates = [
    process.env.AUTH0_SECRET,
    env.AUTH0_SECRET,
    process.env.NEXTAUTH_SECRET,
  ]
    .map((val) => (val || "").trim())
    .filter((val) => Boolean(val && val !== "xea-default-auth0-secret-key-32ch"));

  const unique = Array.from(new Set(legacyCandidates));
  if (unique.length > 0) {
    if (!warnedEarnSecretFallback) {
      warnedEarnSecretFallback = true;
      console.warn(
        "⚠️ DEPRECATION: EARN_TOKEN_SECRET is unset; temporarily falling back to AUTH0_SECRET/NEXTAUTH_SECRET. Set a dedicated EARN_TOKEN_SECRET in all Web and Edge environments."
      );
    }
    return unique;
  }

  if (isProduction) {
    console.error(
      "🚨 CRITICAL: Insecure default or missing earn token secret in production environment!"
    );
    return [];
  }

  return ["xea-default-auth0-secret-key-32ch"];
}

export function getEarnTokenSecret(): string {
  return getEarnTokenCandidateSecrets()[0] || "";
}

export type ImpressionTokenScope = "feed" | "bookmark" | "shared";

export function parseImpressionTokenScope(token: unknown): ImpressionTokenScope {
  const raw = typeof token === "string" ? token.trim() : "";
  if (raw.startsWith("bm:")) return "bookmark";
  if (raw.startsWith("sh:")) return "shared";
  return "feed";
}

/**
 * Signs an ad impression token for a specific viewer, timestamp, and channel scope using CNSA 2.0 HMAC-SHA-384.
 * Bookmark (`bm:`) and shared (`sh:`) tokens cryptographically bind their scope so callers cannot strip flags
 * to bypass bookmark non-earnable rules, 8-hour CTA caps, or feed location requirements.
 */
export function signAdImpressionToken(
  adId: string,
  viewerEmail: string,
  servedAt: number,
  scope: ImpressionTokenScope = "feed"
): string {
  const secretKey = getEarnTokenSecret();
  const cleanEmail = viewerEmail.toLowerCase().trim();
  if (scope === "bookmark") {
    const payload = `bm:${adId}:${cleanEmail}:${servedAt}`;
    return `bm:${crypto.createHmac("sha384", secretKey).update(payload).digest("hex")}`;
  }
  if (scope === "shared") {
    const payload = `sh:${adId}:${cleanEmail}:${servedAt}`;
    return `sh:${crypto.createHmac("sha384", secretKey).update(payload).digest("hex")}`;
  }
  const payload = `${adId}:${cleanEmail}:${servedAt}`;
  return crypto.createHmac("sha384", secretKey).update(payload).digest("hex");
}

/**
 * Verifies a channel-scoped impression token (`feed`, `bm:` bookmark, or `sh:` shared) in constant time.
 */
export function verifyScopedImpressionToken(params: {
  adId: string;
  emails: string[];
  servedAt: number | string;
  token: string;
  candidateKeys: string[];
}): { valid: boolean; scope: ImpressionTokenScope } {
  const rawToken = String(params.token || "").trim();
  const scope = parseImpressionTokenScope(rawToken);
  const cleanEmails = Array.from(new Set(params.emails.map((e) => e.trim()).filter(Boolean)));
  if (scope === "bookmark") {
    const hexPart = rawToken.slice(3);
    const payloads = cleanEmails.map((e) => `bm:${params.adId}:${e}:${params.servedAt}`);
    return { valid: verifyHmacSignature(payloads, hexPart, params.candidateKeys), scope };
  }
  if (scope === "shared") {
    const hexPart = rawToken.slice(3);
    const payloads = cleanEmails.map((e) => `sh:${params.adId}:${e}:${params.servedAt}`);
    return { valid: verifyHmacSignature(payloads, hexPart, params.candidateKeys), scope };
  }
  const payloads = cleanEmails.map((e) => `${params.adId}:${e}:${params.servedAt}`);
  return { valid: verifyHmacSignature(payloads, rawToken, params.candidateKeys), scope };
}

/**
 * Signs a per-card viewport entry token bound to both the batch servedAt timestamp
 * and the exact timestamp the individual card entered the user's viewport (CNSA 2.0 HMAC-SHA-384).
 */
export function signAdViewStartToken(
  adId: string,
  viewerEmail: string,
  viewStartedAt: number,
  servedAt: number | string
): string {
  const secretKey = getEarnTokenSecret();
  const payload = `view:${adId}:${viewerEmail.toLowerCase().trim()}:${viewStartedAt}:${servedAt}`;
  return crypto.createHmac("sha384", secretKey).update(payload).digest("hex");
}

/**
 * Constant-time verification of a hex HMAC signature against candidate keys and payloads.
 * Supports both CNSA 2.0 HMAC-SHA-384 (48 bytes / 96 hex chars) and legacy HMAC-SHA-256 (32 bytes / 64 hex chars).
 */
export function verifyHmacSignature(
  payloads: string[],
  token: string,
  candidateKeys: string[]
): boolean {
  if (!token || typeof token !== "string") return false;
  let providedBuf: Buffer;
  try {
    providedBuf = Buffer.from(token.trim(), "hex");
  } catch {
    return false;
  }
  const algo =
    providedBuf.length === 48
      ? "sha384"
      : providedBuf.length === 32
      ? "sha256"
      : null;
  if (!algo) return false;

  return candidateKeys.some((k) =>
    payloads.some((p) => {
      const expectedBuf = crypto.createHmac(algo, k).update(p).digest();
      return (
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf)
      );
    })
  );
}

function normalizeTargetingToken(raw: string): string {
  return raw
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Parses a potentially JSON-encoded, comma-separated, or array field into normalized lowercase tokens.
 */
export function normalizeStringArray(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val
      .flatMap((item) => normalizeStringArray(item))
      .map(normalizeTargetingToken)
      .filter(Boolean);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((s) => normalizeTargetingToken(String(s))).filter(Boolean);
        }
      } catch {
        // Fallback to manual split
      }
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((s) => normalizeTargetingToken(s.replace(/^"+|"+$/g, "")))
        .filter(Boolean);
    }
    return trimmed
      .split(/[;,]/)
      .map(normalizeTargetingToken)
      .filter(Boolean);
  }
  return [normalizeTargetingToken(String(val))].filter(Boolean);
}

export function isUnrestrictedTarget(tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  return tokens.some((t) => WILDCARD_VALUES.has(t));
}

export function normalizeLocationToken(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (
    lower === "fct" ||
    lower === "abuja" ||
    lower.includes("abuja") ||
    lower.includes("federal capital territory") ||
    /\bfct\b/.test(lower)
  ) {
    return "fct";
  }
  return lower
    .replace(/\b(state|province|region|territory)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

export function normalizeGender(raw: string | null | undefined): string {
  if (!raw) return "";
  const clean = raw.trim().toLowerCase();
  if (clean === "m" || clean === "male" || clean === "man" || clean === "men") return "male";
  if (clean === "f" || clean === "female" || clean === "woman" || clean === "women") return "female";
  return clean;
}

export function getViewerAge(profile: ViewerTargetingProfile): number | null {
  if (typeof profile.age === "number" && !isNaN(profile.age) && profile.age > 0) {
    return profile.age;
  }
  if (!profile.dob) return null;
  const dobStr = String(profile.dob).trim();
  if (!dobStr || dobStr === "1970-01-01" || dobStr === "PLACEHOLDER") return null;
  const birthDate = new Date(dobStr);
  if (isNaN(birthDate.getTime())) return null;

  const now = new Date();
  let age = now.getUTCFullYear() - birthDate.getUTCFullYear();
  const monthDiff = now.getUTCMonth() - birthDate.getUTCMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < birthDate.getUTCDate())) {
    age--;
  }
  return age > 0 && age < 120 ? age : null;
}

export function isAgeTargetRestricted(adAgeRangeRaw: unknown): boolean {
  if (adAgeRangeRaw === null || adAgeRangeRaw === undefined) return false;
  if (Array.isArray(adAgeRangeRaw) && adAgeRangeRaw.length === 2) {
    const n0 = Number(adAgeRangeRaw[0]);
    const n1 = Number(adAgeRangeRaw[1]);
    if (
      !isNaN(n0) &&
      !isNaN(n1) &&
      !String(adAgeRangeRaw[0]).includes("-") &&
      !String(adAgeRangeRaw[1]).includes("-")
    ) {
      return n0 > 0 || n1 > 0;
    }
  }
  const ranges = normalizeStringArray(adAgeRangeRaw);
  if (ranges.length === 2 && /^\d{1,3}$/.test(ranges[0]) && /^\d{1,3}$/.test(ranges[1])) {
    return Number(ranges[0]) > 0 || Number(ranges[1]) > 0;
  }
  return !isUnrestrictedTarget(ranges);
}

export function matchesAgeRange(viewerAge: number | null, adAgeRangeRaw: unknown): boolean {
  if (!adAgeRangeRaw) return true;
  if (viewerAge === null) return true;

  if (Array.isArray(adAgeRangeRaw) && adAgeRangeRaw.length === 2) {
    const n0 = Number(adAgeRangeRaw[0]);
    const n1 = Number(adAgeRangeRaw[1]);
    if (
      !isNaN(n0) &&
      !isNaN(n1) &&
      !String(adAgeRangeRaw[0]).includes("-") &&
      !String(adAgeRangeRaw[1]).includes("-")
    ) {
      if (n0 <= 0 && n1 <= 0) return true;
      const minAge = Math.min(n0, n1);
      const maxAge = Math.max(n0, n1);
      return viewerAge >= minAge && viewerAge <= maxAge;
    }
  }

  const ranges = normalizeStringArray(adAgeRangeRaw);
  if (isUnrestrictedTarget(ranges)) return true;

  if (ranges.length === 2 && /^\d{1,3}$/.test(ranges[0]) && /^\d{1,3}$/.test(ranges[1])) {
    const n0 = parseInt(ranges[0], 10);
    const n1 = parseInt(ranges[1], 10);
    if (n0 <= 0 && n1 <= 0) return true;
    const minAge = Math.min(n0, n1);
    const maxAge = Math.max(n0, n1);
    return viewerAge >= minAge && viewerAge <= maxAge;
  }

  for (const range of ranges) {
    if (WILDCARD_VALUES.has(range)) return true;

    const plusMatch = range.match(/^(\d{1,3})\s*\+$/);
    if (plusMatch) {
      if (viewerAge >= parseInt(plusMatch[1], 10)) return true;
      continue;
    }

    const spanMatch = range.match(/^(\d{1,3})\s*[-–to]+\s*(\d{1,3})$/);
    if (spanMatch) {
      const minAge = parseInt(spanMatch[1], 10);
      const maxAge = parseInt(spanMatch[2], 10);
      if (viewerAge >= minAge && viewerAge <= maxAge) return true;
      continue;
    }

    const exactMatch = range.match(/^(\d{1,3})$/);
    if (exactMatch && viewerAge === parseInt(exactMatch[1], 10)) {
      return true;
    }
  }

  return false;
}
