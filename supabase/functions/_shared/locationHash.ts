/**
 * Deno / Edge Function mirror of `lib/security/locationHash.ts`.
 * Byte-for-byte compatible WebCrypto HMAC-SHA256 blind indexing (`loc_v1_<64-hex>`).
 */

export type LocationHashScope = "country" | "state" | "location";

export const LOCATION_HASH_PREFIX_V1 = "loc_v1_" as const;

const encoder = new TextEncoder();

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

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isLocationHashValueEdge(value: unknown): value is `loc_v1_${string}` {
  return (
    typeof value === "string" &&
    value.startsWith(LOCATION_HASH_PREFIX_V1) &&
    /^loc_v1_[0-9a-f]{64}$/.test(value)
  );
}

export function normalizeLocationForHashEdge(
  value: string | null | undefined,
  scope: LocationHashScope,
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

export function getLocationHashSecretEdge(secretOverride?: string): string {
  if (secretOverride && secretOverride.trim().length > 0) {
    return secretOverride.trim();
  }

  const candidates = [
    Deno.env.get("LOCATION_HASH_SECRET")?.trim() || "",
    Deno.env.get("PII_ENCRYPTION_KEY")?.trim() || "",
    Deno.env.get("EARN_TOKEN_SECRET")?.trim() || "",
    Deno.env.get("AUTH0_SECRET")?.trim() || "",
  ].filter((s) => s.length >= 16 && s !== "xea-default-auth0-secret-key-32ch");

  if (candidates.length === 0) {
    throw new Error(
      "CRITICAL: LOCATION_HASH_SECRET (or PII_ENCRYPTION_KEY / AUTH0_SECRET) is not configured in Edge Function environment.",
    );
  }
  return candidates[0];
}

export async function hashLocationValueEdge(
  value: string | null | undefined,
  scope: LocationHashScope,
  secretOverride?: string,
): Promise<string> {
  if (value === null || value === undefined) return "";
  const raw = String(value).trim();
  if (isLocationHashValueEdge(raw)) return raw;

  const normalized = normalizeLocationForHashEdge(raw, scope);
  if (!normalized) return "";

  const secret = getLocationHashSecretEdge(secretOverride);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`loc:v1:${scope}:${normalized}`),
  );
  return `${LOCATION_HASH_PREFIX_V1}${bytesToHex(new Uint8Array(sig))}`;
}

export async function buildUserLocationHashesEdge(
  input: {
    country?: string | null;
    state?: string | null;
    location?: string | null;
  },
  secretOverride?: string,
): Promise<{
  country_hash?: string | null;
  state_hash?: string | null;
  location_hash?: string | null;
}> {
  const out: {
    country_hash?: string | null;
    state_hash?: string | null;
    location_hash?: string | null;
  } = {};

  if (input.country !== undefined) {
    const h = await hashLocationValueEdge(input.country, "country", secretOverride);
    out.country_hash = h || null;
  }
  if (input.state !== undefined) {
    const h = await hashLocationValueEdge(input.state, "state", secretOverride);
    out.state_hash = h || null;
  }
  if (input.location !== undefined) {
    const h = await hashLocationValueEdge(input.location, "location", secretOverride);
    out.location_hash = h || null;
  }

  return out;
}

export async function matchesHashedLocationTokenEdge(
  viewerHash: string | null | undefined,
  targetTokens: ReadonlyArray<string | null | undefined>,
  scope: LocationHashScope,
  secretOverride?: string,
): Promise<boolean> {
  if (!viewerHash || !isLocationHashValueEdge(viewerHash)) return false;
  for (const tok of targetTokens) {
    const expected = await hashLocationValueEdge(tok, scope, secretOverride);
    if (expected && timingSafeEqualStr(viewerHash, expected)) {
      return true;
    }
  }
  return false;
}

export async function isNigeriaCountryHashEdge(
  countryHash: string | null | undefined,
  secretOverride?: string,
): Promise<boolean> {
  if (!countryHash || !isLocationHashValueEdge(countryHash)) return false;
  const expected = await hashLocationValueEdge("nigeria", "country", secretOverride);
  return Boolean(expected && timingSafeEqualStr(countryHash, expected));
}
