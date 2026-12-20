import crypto from "crypto";

/**
 * Keyed HMAC-SHA256 Blind Indexing for User Location Data (Node.js / Next.js).
 *
 * Security rationale:
 *   Countries (~195), Nigerian states (~37), and LGAs/cities (~774) form a very
 *   small domain. Plain SHA-256 over location names can be brute-forced in
 *   milliseconds from a database dump using a dictionary/rainbow table.
 *
 *   Keyed HMAC-SHA256 with a server-only `LOCATION_HASH_SECRET` (kept in env /
 *   secret manager / Supabase Vault — NEVER stored inside the database tables)
 *   makes hashes:
 *     1. Non-reversible & dictionary-resistant on a DB-only compromise.
 *     2. Deterministic for the same normalized input & scope, so they remain
 *        directly usable for equality targeting, B-Tree indexes, deduplication,
 *        and NG/USD billing-region detection.
 *     3. Scope-separated (`country` vs `state` vs `location`) so identical strings
 *        produce different digests across columns.
 *
 * Byte-for-byte compatible with:
 *   - `supabase/functions/_shared/locationHash.ts` (Deno WebCrypto)
 *   - `public.compute_location_hash_v1()` in `20261220020000_hash_user_location.sql` (pgcrypto)
 */

export type LocationHashScope = "country" | "state" | "location";

export const LOCATION_HASH_PREFIX_V1 = "loc_v1_" as const;

const PLACEHOLDER_TOKENS = new Set([
  "",
  "placeholder",
  "null",
  "undefined",
  "n/a",
  "none",
]);

const NIGERIA_COUNTRY_ALIASES = new Set([
  "nigeria",
  "federal republic of nigeria",
  "ng",
  "nga",
  "ngn",
]);

const DEV_FALLBACK_LOCATION_SECRET = "xea-dev-location-hash-secret-32ch";

export function isLocationHashValue(value: unknown): value is `loc_v1_${string}` {
  return (
    typeof value === "string" &&
    value.startsWith(LOCATION_HASH_PREFIX_V1) &&
    /^loc_v1_[0-9a-f]{64}$/.test(value)
  );
}

/**
 * Normalizes a raw country/state/location string deterministically before hashing.
 * Matches `normalizeLocationToken` in targeting and `normalize_location_for_hash` in SQL.
 */
export function normalizeLocationForHash(
  value: string | null | undefined,
  scope: LocationHashScope
): string {
  if (value === null || value === undefined) return "";
  const raw = String(value).trim().toLowerCase().replace(/\s+/g, " ");
  if (!raw || PLACEHOLDER_TOKENS.has(raw) || raw.startsWith("placeholder")) {
    return "";
  }

  if (scope === "country") {
    if (NIGERIA_COUNTRY_ALIASES.has(raw)) return "nigeria";
    return raw;
  }

  if (
    raw === "fct" ||
    raw === "abuja" ||
    raw.includes("abuja") ||
    raw.includes("federal capital territory") ||
    /\bfct\b/.test(raw)
  ) {
    return "fct";
  }

  return raw
    .replace(/\b(state|province|region|territory|lga|county|district)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

/**
 * Resolves the server-only HMAC secret for location blind indexing.
 * Always prefers dedicated `LOCATION_HASH_SECRET` so rotating or isolating
 * location hashes does not require rotating session/PII encryption keys.
 */
export function getLocationHashSecret(secretOverride?: string): string {
  if (secretOverride && secretOverride.trim().length > 0) {
    return secretOverride.trim();
  }

  const isProduction =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.RENDER === "true";

  const candidates = [
    process.env.LOCATION_HASH_SECRET?.trim() || "",
    process.env.PII_ENCRYPTION_KEY?.trim() || "",
    process.env.EARN_TOKEN_SECRET?.trim() || "",
    process.env.AUTH0_SECRET?.trim() || "",
  ].filter(Boolean);

  for (const c of candidates) {
    if (isProduction && (c === "xea-default-auth0-secret-key-32ch" || c === DEV_FALLBACK_LOCATION_SECRET)) {
      continue;
    }
    if (c.length >= 16) return c;
  }

  if (isProduction) {
    throw new Error(
      "CRITICAL SECURITY ERROR: LOCATION_HASH_SECRET (or PII_ENCRYPTION_KEY / AUTH0_SECRET >= 16 chars) must be configured in production."
    );
  }

  return DEV_FALLBACK_LOCATION_SECRET;
}

/**
 * Computes a deterministic, versioned, scope-separated HMAC-SHA256 blind index
 * for a location value (`loc_v1_<64-hex>`).
 * Returns `""` for empty or `PLACEHOLDER` inputs.
 * Idempotent if passed an already-hashed `loc_v1_...` string.
 */
export function hashLocationValue(
  value: string | null | undefined,
  scope: LocationHashScope,
  secretOverride?: string
): string {
  if (value === null || value === undefined) return "";
  const raw = String(value).trim();
  if (isLocationHashValue(raw)) return raw;

  const normalized = normalizeLocationForHash(raw, scope);
  if (!normalized) return "";

  const secret = getLocationHashSecret(secretOverride);
  const digest = crypto
    .createHmac("sha256", secret)
    .update(`loc:v1:${scope}:${normalized}`)
    .digest("hex");

  return `${LOCATION_HASH_PREFIX_V1}${digest}`;
}

/**
 * Builds all three blind-index columns for a `public.users` row update.
 * Preserves `null` when a field was not provided (`undefined`), and uses `null`
 * for empty/`PLACEHOLDER` inputs so missing locations are unambiguous.
 */
export function buildUserLocationHashes(
  input: {
    country?: string | null;
    state?: string | null;
    location?: string | null;
  },
  secretOverride?: string
): {
  country_hash?: string | null;
  state_hash?: string | null;
  location_hash?: string | null;
} {
  const out: {
    country_hash?: string | null;
    state_hash?: string | null;
    location_hash?: string | null;
  } = {};

  if (input.country !== undefined) {
    const h = hashLocationValue(input.country, "country", secretOverride);
    out.country_hash = h || null;
  }
  if (input.state !== undefined) {
    const h = hashLocationValue(input.state, "state", secretOverride);
    out.state_hash = h || null;
  }
  if (input.location !== undefined) {
    const h = hashLocationValue(input.location, "location", secretOverride);
    out.location_hash = h || null;
  }

  return out;
}

/**
 * Hashes one or more normalized advertiser targeting tokens so equality matching
 * can run directly against a viewer's `country_hash` / `state_hash` / `location_hash`.
 */
export function hashLocationTokens(
  tokens: ReadonlyArray<string | null | undefined>,
  scope: LocationHashScope,
  secretOverride?: string
): string[] {
  const out = new Set<string>();
  for (const tok of tokens) {
    const h = hashLocationValue(tok, scope, secretOverride);
    if (h) out.add(h);
  }
  return Array.from(out);
}

/**
 * Constant-time check comparing a stored `country_hash` against Nigeria's blind index.
 * Enables NGN vs USD billing tier checks without storing plaintext country.
 */
export function isNigeriaCountryHash(
  countryHash: string | null | undefined,
  secretOverride?: string
): boolean {
  if (!countryHash || !isLocationHashValue(countryHash)) return false;
  const expected = hashLocationValue("nigeria", "country", secretOverride);
  if (!expected) return false;
  const a = Buffer.from(countryHash, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Constant-time check whether a viewer's location blind index matches any of the
 * advertiser's target tokens (supports both `state` and `location` scopes).
 */
export function matchesHashedLocationToken(
  viewerHash: string | null | undefined,
  targetTokens: ReadonlyArray<string | null | undefined>,
  scope: LocationHashScope,
  secretOverride?: string
): boolean {
  if (!viewerHash || !isLocationHashValue(viewerHash)) return false;
  const viewerBuf = Buffer.from(viewerHash, "utf8");
  for (const tok of targetTokens) {
    const expected = hashLocationValue(tok, scope, secretOverride);
    if (!expected) continue;
    const expBuf = Buffer.from(expected, "utf8");
    if (viewerBuf.length === expBuf.length && crypto.timingSafeEqual(viewerBuf, expBuf)) {
      return true;
    }
  }
  return false;
}
