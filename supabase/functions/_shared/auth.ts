// supabase/functions/_shared/auth.ts
// Zero-trust cryptographic caller verification for XEA Supabase Edge Functions

const AUTH0_DOMAIN = Deno.env.get("AUTH0_DOMAIN") || "auth.paayh.com";
const cleanDomain = AUTH0_DOMAIN.replace(/^https?:\/\//, "").replace(/\/+$/, "");

interface CachedUser {
  email: string;
  iatMs?: number;
  expiresAt: number;
}

const MAX_EDGE_TOKEN_CACHE = 2000;
const EDGE_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000; // 5m L1 TTL (capped by JWT exp)
const EDGE_OPAQUE_TOKEN_CACHE_TTL_MS = 15 * 60 * 1000; // 15m L2 TTL for opaque /userinfo tokens
const MAX_EDGE_INVALID_TOKEN_CACHE = 2000;
const EDGE_INVALID_TOKEN_NEG_TTL_MS = 60 * 1000; // 60s negative cache for invalid opaque/JWE tokens
const MAX_BEARER_TOKEN_LENGTH = 8192;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_~-]{8,4096}$/;
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const USERINFO_TIMEOUT_MS = 3000;
const USERINFO_MAX_ATTEMPTS = 2;
const USERINFO_RETRY_BACKOFF_MS = 250;

// Keyed strictly by SHA-256 tokenDigest so raw Bearer JWTs/opaque tokens are never stored in memory.
const tokenCache = new Map<string, CachedUser>();
const invalidTokenCache = new Map<string, number>();

type BearerTokenKind = "jwt" | "opaque" | "jwe" | "malformed";

let jwksCache: {
  keysByKid: Map<string, CryptoKey>;
  defaultKey: CryptoKey | null;
  expiresAt: number;
} | null = null;
let lastJwksRefreshMs = 0;

function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function getEdgeTokenCache(tokenDigest: string): CachedUser | null {
  if (!tokenDigest) return null;
  const cached = tokenCache.get(tokenDigest);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    tokenCache.delete(tokenDigest);
    return null;
  }
  // Refresh LRU order
  tokenCache.delete(tokenDigest);
  tokenCache.set(tokenDigest, cached);
  return cached;
}

function setEdgeTokenCache(tokenDigest: string, entry: CachedUser) {
  if (!tokenDigest || entry.expiresAt <= Date.now()) return;
  if (tokenCache.has(tokenDigest)) {
    tokenCache.delete(tokenDigest);
  } else if (tokenCache.size >= MAX_EDGE_TOKEN_CACHE) {
    const now = Date.now();
    for (const [k, v] of tokenCache.entries()) {
      if (v.expiresAt <= now) tokenCache.delete(k);
    }
    if (tokenCache.size >= MAX_EDGE_TOKEN_CACHE) {
      const oldest = tokenCache.keys().next().value;
      if (oldest) tokenCache.delete(oldest);
    }
  }
  tokenCache.set(tokenDigest, entry);
}

function isInvalidEdgeTokenCached(tokenDigest: string): boolean {
  if (!tokenDigest) return false;
  const expiresAt = invalidTokenCache.get(tokenDigest);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    invalidTokenCache.delete(tokenDigest);
    return false;
  }
  invalidTokenCache.delete(tokenDigest);
  invalidTokenCache.set(tokenDigest, expiresAt);
  return true;
}

function setInvalidEdgeTokenCache(tokenDigest: string) {
  if (!tokenDigest) return;
  if (invalidTokenCache.has(tokenDigest)) {
    invalidTokenCache.delete(tokenDigest);
  } else if (invalidTokenCache.size >= MAX_EDGE_INVALID_TOKEN_CACHE) {
    const now = Date.now();
    for (const [k, exp] of invalidTokenCache.entries()) {
      if (exp <= now) invalidTokenCache.delete(k);
    }
    if (invalidTokenCache.size >= MAX_EDGE_INVALID_TOKEN_CACHE) {
      const oldest = invalidTokenCache.keys().next().value;
      if (oldest) invalidTokenCache.delete(oldest);
    }
  }
  invalidTokenCache.set(tokenDigest, Date.now() + EDGE_INVALID_TOKEN_NEG_TTL_MS);
}

function classifyBearerTokenEdge(token: string): BearerTokenKind {
  if (!token || token.length > MAX_BEARER_TOKEN_LENGTH || /[\s\x00-\x1f\x7f]/.test(token)) {
    return "malformed";
  }
  const parts = token.split(".");
  if (parts.length === 3) {
    return "jwt";
  }
  if (parts.length === 1) {
    if (!OPAQUE_TOKEN_PATTERN.test(token) || token.toLowerCase() === "undefined") {
      return "malformed";
    }
    return "opaque";
  }
  if (parts.length === 5) {
    if (
      !BASE64URL_SEGMENT_PATTERN.test(parts[0]) ||
      !BASE64URL_SEGMENT_PATTERN.test(parts[2]) ||
      !BASE64URL_SEGMENT_PATTERN.test(parts[3]) ||
      !BASE64URL_SEGMENT_PATTERN.test(parts[4])
    ) {
      return "malformed";
    }
    if (parts[0].length % 4 === 1) {
      return "malformed";
    }
    const header = decodeBase64UrlToJson(parts[0]);
    if (!header || typeof header !== "object" || Array.isArray(header)) {
      return "malformed";
    }
    const alg = typeof header?.alg === "string" ? header.alg.trim() : "";
    const enc = typeof header?.enc === "string" ? header.enc.trim() : "";
    if (!alg || !enc) {
      return "malformed";
    }
    // RFC 7516 §5.1: Direct encryption (alg="dir") uses an empty JWE Encrypted Key segment.
    if (alg === "dir") {
      if (parts[1] !== "") return "malformed";
    } else if (!BASE64URL_SEGMENT_PATTERN.test(parts[1])) {
      return "malformed";
    }
    return "jwe";
  }
  return "malformed";
}

async function hashTokenEdge(token: string): Promise<string> {
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

const MAX_EDGE_REV_NEG = 5000;
const EDGE_REV_NEG_TTL_MS = 10 * 1000;
const MIN_REVOCATION_EPOCH_MS = 1_000_000_000_000;
const DEVICE_COOKIE_NAME_EDGE = "paayh_device_id";
const DEVICE_ID_RE_EDGE = /^[a-zA-Z0-9_-]{16,128}$/;
const MAX_DEVICE_COOKIE_CANDIDATES_EDGE = 5;
const revNegCache = new Map<string, number>();

function extractCookieValuesEdge(cookieHeader: string, name: string): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    if (k === name) {
      const v = part.slice(eqIdx + 1).trim();
      if (v) values.push(v);
    }
  }
  return values;
}

function extractDeviceIdCandidatesFromRequestEdge(req: Request): {
  deviceIds: string[];
  invalidCookie: boolean;
} {
  // Always prefer server-set HttpOnly cookie(s) over client-supplied x-device-id header
  // so browser requests cannot spoof a header or toss a duplicate cookie to bypass revocation.
  const cookieVals = extractCookieValuesEdge(
    req.headers.get("cookie") || "",
    DEVICE_COOKIE_NAME_EDGE,
  );
  if (cookieVals.length > 0) {
    const uniqueValid = new Set<string>();
    for (const val of cookieVals) {
      if (!DEVICE_ID_RE_EDGE.test(val)) {
        return { deviceIds: [], invalidCookie: true };
      }
      uniqueValid.add(val);
      if (uniqueValid.size > MAX_DEVICE_COOKIE_CANDIDATES_EDGE) {
        return { deviceIds: [], invalidCookie: true };
      }
    }
    return { deviceIds: Array.from(uniqueValid), invalidCookie: false };
  }
  const hdr = (req.headers.get("x-device-id") || "").trim();
  return hdr && DEVICE_ID_RE_EDGE.test(hdr)
    ? { deviceIds: [hdr], invalidCookie: false }
    : { deviceIds: [], invalidCookie: false };
}

function isDeviceRevocationValueActiveEdge(
  rawValue: string | null | undefined,
  tokenIatMs?: number,
): boolean {
  if (rawValue == null) return false;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return false;
  if (!/^\d+$/.test(trimmed)) return true; // Fail closed on legacy/corrupt non-numeric values
  const revokedMs = Number(trimmed);
  if (!Number.isFinite(revokedMs) || revokedMs < MIN_REVOCATION_EPOCH_MS) {
    return true; // Fail closed on legacy boolean "1" (and any implausible timestamp)
  }
  if (typeof tokenIatMs !== "number" || !Number.isFinite(tokenIatMs) || tokenIatMs <= 0) {
    return true; // Fail closed when token issuance time is missing/unverifiable
  }
  return tokenIatMs <= revokedMs;
}
let edgeRedisQuotaCooldownUntil = 0;

function isUpstashQuotaErrorEdge(bodyText: string): boolean {
  const lower = String(bodyText || "").toLowerCase();
  return (
    lower.includes("max requests limit exceeded") ||
    lower.includes("max daily request limit exceeded") ||
    lower.includes("quota exceeded")
  );
}

function tripEdgeRedisQuotaCooldown(): void {
  edgeRedisQuotaCooldownUntil = Date.now() + 5 * 60 * 1000;
  (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil =
    edgeRedisQuotaCooldownUntil;
}

function isEdgeRedisInQuotaCooldown(): boolean {
  const sharedUntil = Number(
    (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil || 0,
  );
  return Date.now() < Math.max(edgeRedisQuotaCooldownUntil, Number.isFinite(sharedUntil) ? sharedUntil : 0);
}

function isGenuineAppleRelayEdge(sub: unknown, email: unknown): boolean {
  const cleanSub = typeof sub === "string" ? sub.trim() : "";
  if (!cleanSub.startsWith("apple|")) return false;
  const cleanEmail = typeof email === "string" ? email.toLowerCase().trim() : "";
  return !cleanEmail || cleanEmail.endsWith("@privaterelay.appleid.com");
}

export function invalidateEdgeAuthCacheForUser(email: string): void {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  for (const [tok, entry] of tokenCache.entries()) {
    if (entry.email === cleanEmail) tokenCache.delete(tok);
  }
  const negPrefix = `${cleanEmail}|`;
  for (const key of revNegCache.keys()) {
    if (key.startsWith(negPrefix)) revNegCache.delete(key);
  }
  const blockCache = (globalThis as Record<string, unknown>).__xeaEdgeAccountBlockCache;
  if (blockCache instanceof Map) {
    blockCache.delete(cleanEmail);
  }
}

async function checkPostgresDeviceRevokedEdge(
  supaUrl: string,
  serviceKey: string,
  cleanEmail: string,
  deviceIdHash: string,
  iatMs?: number,
): Promise<boolean> {
  try {
    const devRes = await fetch(
      `${supaUrl}/rest/v1/user_sessions?user_email=eq.${encodeURIComponent(cleanEmail)}&device_id=eq.${encodeURIComponent(deviceIdHash)}&revoked_at=not.is.null&select=revoked_at&order=revoked_at.desc&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(2000),
      },
    );
    if (!devRes.ok) {
      if (devRes.status === 404) {
        const errBody = await devRes.text().catch(() => "");
        try {
          const parsedErr = JSON.parse(errBody) as { code?: unknown } | null;
          if (parsedErr?.code === "42P01" || parsedErr?.code === "PGRST205") {
            return false;
          }
        } catch {
          // Non-JSON 404 (e.g. proxy error) fails closed below
        }
      }
      return true;
    }
    const devRows = await devRes.json().catch(() => null);
    if (!Array.isArray(devRows)) return true;
    if (devRows.length === 0) return false;
    const rawRevoked = devRows[0]?.revoked_at;
    const trimmed = rawRevoked == null ? "" : String(rawRevoked).trim();
    const revokedMs = trimmed
      ? /^\d+$/.test(trimmed)
        ? Number(trimmed)
        : Date.parse(trimmed)
      : NaN;
    if (!Number.isFinite(revokedMs) || revokedMs < MIN_REVOCATION_EPOCH_MS) {
      return true; // Fail closed on corrupt/implausible revocation timestamps
    }
    return isDeviceRevocationValueActiveEdge(String(Math.floor(revokedMs)), iatMs);
  } catch {
    return true;
  }
}

async function checkPostgresSessionRevokedEdge(
  email: string,
  iatMs?: number,
  deviceIdHashes?: string[],
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return true;
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
  const serviceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (!supaUrl || !serviceKey) return true;

  const checkUserRevoked = async (): Promise<boolean> => {
    try {
      const res = await fetch(
        `${supaUrl}/rest/v1/users?email=eq.${encodeURIComponent(cleanEmail)}&select=sessions_revoked_at&limit=1`,
        {
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(2000),
        },
      );
      if (!res.ok) return true;
      const rows = await res.json().catch(() => null);
      if (!Array.isArray(rows)) return true;
      if (rows.length === 0) return false;
      const revokedRaw = rows[0]?.sessions_revoked_at;
      if (revokedRaw) {
        const revokedMs = new Date(String(revokedRaw)).getTime();
        if (Number.isFinite(revokedMs) && revokedMs > 0) {
          if (!iatMs || iatMs < revokedMs) {
            return true;
          }
        }
      }
      return false;
    } catch {
      return true;
    }
  };

  const devHashes = Array.isArray(deviceIdHashes) ? deviceIdHashes.filter(Boolean) : [];
  if (devHashes.length > 0) {
    const results = await Promise.all([
      checkUserRevoked(),
      ...devHashes.map((h) =>
        checkPostgresDeviceRevokedEdge(supaUrl, serviceKey, cleanEmail, h, iatMs)
      ),
    ]);
    return results.some(Boolean);
  }

  return await checkUserRevoked();
}

async function isTokenRevokedEdge(
  email: string,
  iatMs?: number,
  tokenDigest?: string,
  deviceIdHashes?: string[],
): Promise<boolean> {
  const devHashes = Array.isArray(deviceIdHashes) ? [...deviceIdHashes.filter(Boolean)].sort() : [];
  if (!email && !tokenDigest && devHashes.length === 0) return false;
  const negKey = `${email}|${tokenDigest || ""}|${iatMs || 0}|${devHashes.join(",")}`;
  const negExp = revNegCache.get(negKey);
  if (negExp !== undefined) {
    if (negExp > Date.now()) {
      revNegCache.delete(negKey);
      revNegCache.set(negKey, negExp);
      return false;
    }
    revNegCache.delete(negKey);
  }

  const cacheNotRevoked = () => {
    if (revNegCache.has(negKey)) {
      revNegCache.delete(negKey);
    } else if (revNegCache.size >= MAX_EDGE_REV_NEG) {
      const oldest = revNegCache.keys().next().value;
      if (oldest) revNegCache.delete(oldest);
    }
    revNegCache.set(negKey, Date.now() + EDGE_REV_NEG_TTL_MS);
  };

  const fallbackToPostgres = async (): Promise<boolean> => {
    if (!email) return true;
    const revokedInPg = await checkPostgresSessionRevokedEdge(email, iatMs, devHashes);
    if (!revokedInPg) cacheNotRevoked();
    return revokedInPg;
  };

  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token || isEdgeRedisInQuotaCooldown()) {
    return await fallbackToPostgres();
  }

  const base = url.replace(/\/+$/, "");
  const cmds: Array<string[]> = [];
  let revokedBeforeIdx = -1;
  let revokedTokenIdx = -1;
  const revokedDeviceIndices: number[] = [];
  if (email) {
    revokedBeforeIdx = cmds.length;
    cmds.push(["GET", `revoked_before:${email}`]);
  }
  if (tokenDigest) {
    revokedTokenIdx = cmds.length;
    cmds.push(["GET", `auth:revoked_token:${tokenDigest}`]);
  }
  if (email && devHashes.length > 0) {
    for (const h of devHashes) {
      revokedDeviceIndices.push(cmds.length);
      cmds.push(["GET", `session:revoked_dev:${email}:${h}`]);
    }
  }
  if (cmds.length === 0) return false;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${base}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmds),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!res.ok) {
      if (res.status === 400 || res.status === 402 || res.status === 429) {
        const errBody = await res.text().catch(() => "");
        if (res.status === 402 || isUpstashQuotaErrorEdge(errBody)) {
          // Match web lib/redis.ts 5-minute circuit breaker when Upstash hits its request cap
          tripEdgeRedisQuotaCooldown();
        }
      }
      // Fall back to Postgres users.sessions_revoked_at (and fail closed if PG fails)
      return await fallbackToPostgres();
    }

    const data = await res.json().catch(() => null);
    if (
      !Array.isArray(data) ||
      data.length !== cmds.length ||
      data.some((entry) => !entry || typeof entry !== "object")
    ) {
      return await fallbackToPostgres();
    }
    if (
      data.some(
        (entry) =>
          entry &&
          typeof entry.error === "string" &&
          isUpstashQuotaErrorEdge(entry.error),
      )
    ) {
      tripEdgeRedisQuotaCooldown();
      return await fallbackToPostgres();
    }
    if (data.some((entry) => entry && typeof entry.error === "string")) {
      return await fallbackToPostgres();
    }

    const revokedTokenFlag =
      revokedTokenIdx >= 0 && data[revokedTokenIdx]?.result != null
        ? String(data[revokedTokenIdx].result)
        : null;
    if (revokedTokenFlag) {
      return true;
    }

    for (const devIdx of revokedDeviceIndices) {
      const revokedDeviceFlag =
        data[devIdx]?.result != null ? String(data[devIdx].result) : null;
      if (isDeviceRevocationValueActiveEdge(revokedDeviceFlag, iatMs)) {
        return true;
      }
    }

    const revokedBeforeRaw =
      revokedBeforeIdx >= 0 && data[revokedBeforeIdx]?.result != null
        ? String(data[revokedBeforeIdx].result)
        : null;
    const revokedBeforeMs = Number(revokedBeforeRaw);
    if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
      // Opaque tokens lack iatMs -> cannot prove issuance after logout -> reject!
      if (!iatMs) {
        return true;
      }
      if (iatMs < revokedBeforeMs) {
        return true;
      }
    }

    cacheNotRevoked();
  } catch {
    // Fall back to Postgres users.sessions_revoked_at (and fail closed if unreachable)
    return await fallbackToPostgres();
  }
  return false;
}

export {
  type EdgeAccountBlockStatus,
  evaluateAccountBlockRows,
  checkAccountBlockedEdge,
} from "./accountBlock.ts";

function decodeBase64UrlToBytes(b64url: string): Uint8Array {
  const base64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

// deno-lint-ignore no-explicit-any
function decodeBase64UrlToJson(b64url: string): Record<string, any> | null {
  try {
    const bytes = decodeBase64UrlToBytes(b64url);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function loadAuth0Jwks(forceRefresh = false): Promise<typeof jwksCache> {
  const now = Date.now();
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > now) {
    return jwksCache;
  }
  // Rate-limit forced JWKS refreshes on unknown kid (max once per 60s) to block JWKS fetch DoS
  if (forceRefresh && now - lastJwksRefreshMs < 60_000 && jwksCache) {
    return jwksCache;
  }
  lastJwksRefreshMs = now;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`https://${cleanDomain}/.well-known/jwks.json`, {
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return jwksCache;
    const jwks = await res.json();
    // deno-lint-ignore no-explicit-any
    const keys: any[] = Array.isArray(jwks?.keys) ? jwks.keys : [];
    const keysByKid = new Map<string, CryptoKey>();
    let defaultKey: CryptoKey | null = null;

    for (const jwk of keys.slice(0, 32)) {
      if (jwk?.kty !== "RSA" || (jwk.use && jwk.use !== "sig")) continue;
      try {
        const imported = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        if (typeof jwk.kid === "string" && jwk.kid.trim()) {
          keysByKid.set(jwk.kid.trim(), imported);
        }
        if (!defaultKey) defaultKey = imported;
      } catch {
        // Skip malformed key entry
      }
    }

    jwksCache = {
      keysByKid,
      defaultKey,
      expiresAt: Date.now() + 60 * 60 * 1000,
    };
    return jwksCache;
  } catch {
    return jwksCache;
  }
}

async function getAuth0PublicKey(kid?: string): Promise<CryptoKey | null> {
  const cleanKid = typeof kid === "string" ? kid.trim() : "";
  const store = await loadAuth0Jwks(false);
  if (cleanKid) {
    const found = store?.keysByKid.get(cleanKid);
    if (found) return found;
    // Allow throttled refresh once for genuine key rotation; never cache or fall back on unknown kid
    const refreshed = await loadAuth0Jwks(true);
    return refreshed?.keysByKid.get(cleanKid) || null;
  }
  return store?.defaultKey || null;
}

function extractNormalizedEmail(
  // deno-lint-ignore no-explicit-any
  claims: Record<string, any>,
): string {
  let email = String(claims.email || claims["https://xea.app/email"] || "")
    .toLowerCase()
    .trim();

  if (!email && claims.sub && String(claims.sub).startsWith("apple|")) {
    const sanitizedSub = String(claims.sub)
      .replace(/^apple\|/, "")
      .replace(/[^a-zA-Z0-9._-]/g, "_");
    email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
  }
  return email;
}

export interface VerifiedUserIdentity {
  email: string;
  iatMs?: number;
}

/**
 * Extracts and cryptographically/API-verifies user identity (and JWT `iatMs` when available)
 * from the incoming request. Returns null if unauthenticated/unverified/revoked.
 */
export async function getVerifiedUserIdentity(
  req: Request,
): Promise<VerifiedUserIdentity | null> {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const apikey = req.headers.get("apikey") || "";
  const authHeader = req.headers.get("authorization") || "";

  // 1. Allow internal service-role calls (crons, backend worker jobs) using constant-time comparison
  if (
    serviceKey &&
    (timingSafeEqualStrings(apikey, serviceKey) ||
      timingSafeEqualStrings(authHeader, `Bearer ${serviceKey}`))
  ) {
    const internalEmail = req.headers.get("x-user-email") || "";
    return { email: internalEmail ? internalEmail.toLowerCase().trim() : "service_role" };
  }

  // 2. Extract Bearer token from x-user-authorization or authorization header
  const userAuthHeader =
    req.headers.get("x-user-authorization") ||
    req.headers.get("authorization");

  if (!userAuthHeader || !userAuthHeader.toLowerCase().startsWith("bearer ")) {
    return null;
  }

  const token = userAuthHeader.substring(7).trim();
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!token || token === anonKey) {
    return null;
  }

  const tokenKind = classifyBearerTokenEdge(token);
  if (tokenKind === "malformed") {
    return null;
  }

  const tokenDigest = await hashTokenEdge(token);
  const deviceCandidates = extractDeviceIdCandidatesFromRequestEdge(req);
  if (deviceCandidates.invalidCookie) {
    return null;
  }
  const deviceIdHashes = (
    await Promise.all(
      deviceCandidates.deviceIds.map((raw) => hashTokenEdge(`paayh_dev_v1:${raw}`)),
    )
  ).filter(Boolean);

  // 3. Fast bounded LRU Cache Check keyed by SHA-256 tokenDigest (max 2,000, 5m TTL) + negative cache + Upstash L2 cache
  const cached = getEdgeTokenCache(tokenDigest);
  if (cached) {
    if (await isTokenRevokedEdge(cached.email, cached.iatMs, tokenDigest, deviceIdHashes)) {
      tokenCache.delete(tokenDigest);
      return null;
    }
    return { email: cached.email, iatMs: cached.iatMs };
  }

  if (isInvalidEdgeTokenCached(tokenDigest)) {
    return null;
  }

  const redisUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const redisToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (redisUrl && redisToken && tokenDigest && !isEdgeRedisInQuotaCooldown()) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1500);
      const rRes = await fetch(
        `${redisUrl.replace(/\/+$/, "")}/get/${encodeURIComponent(`auth:bearer:${tokenDigest}`)}`,
        { headers: { Authorization: `Bearer ${redisToken}` }, signal: controller.signal },
      ).finally(() => clearTimeout(timeoutId));
      if (!rRes.ok && (rRes.status === 400 || rRes.status === 402 || rRes.status === 429)) {
        const errBody = await rRes.text().catch(() => "");
        if (rRes.status === 402 || isUpstashQuotaErrorEdge(errBody)) {
          tripEdgeRedisQuotaCooldown();
        }
      } else if (rRes.ok) {
        const rJson = await rRes.json().catch(() => null);
        const raw = typeof rJson?.result === "string" ? rJson.result.trim() : "";
        let rEmail = "";
        let rIatMs: number | undefined;
        let rExpMs: number | undefined;
        if (raw.startsWith("{")) {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.email === "string" && parsed.email.includes("@")) {
            const expFieldValid =
              parsed.expMs === undefined ||
              parsed.expMs === null ||
              (typeof parsed.expMs === "number" && Number.isFinite(parsed.expMs) && parsed.expMs > 0);
            if (expFieldValid) {
              rEmail = parsed.email.toLowerCase().trim();
              rIatMs =
                typeof parsed.iatMs === "number" && Number.isFinite(parsed.iatMs) && parsed.iatMs > 0
                  ? parsed.iatMs
                  : undefined;
              rExpMs = typeof parsed.expMs === "number" ? parsed.expMs : undefined;
            }
          }
        } else if (raw.includes("@")) {
          rEmail = raw.toLowerCase();
        }
        if (rEmail) {
          if (rExpMs !== undefined && rExpMs <= Date.now()) {
            tokenCache.delete(tokenDigest);
            // Fall through to verify fresh (opaque via /userinfo; JWT fails closed if expired)
          } else {
            if (await isTokenRevokedEdge(rEmail, rIatMs, tokenDigest, deviceIdHashes)) {
              return null;
            }
            const l1ExpiresAt =
              rExpMs !== undefined
                ? Math.min(rExpMs, Date.now() + EDGE_TOKEN_CACHE_TTL_MS)
                : Date.now() + EDGE_TOKEN_CACHE_TTL_MS;
            setEdgeTokenCache(tokenDigest, {
              email: rEmail,
              iatMs: rIatMs,
              expiresAt: l1ExpiresAt,
            });
            return { email: rEmail, iatMs: rIatMs };
          }
        }
      }
    } catch {
      // Fall through to cryptographic/userinfo verification
    }
  }

  // 4. Verify RS256 signed JWT via Auth0 JWKS.
  // Any 3-segment JWT that fails verification MUST fail closed immediately — never fall back to /userinfo.
  if (tokenKind === "jwt") {
    const parts = token.split(".");
    try {
      const header = decodeBase64UrlToJson(parts[0]);
      const claims = decodeBase64UrlToJson(parts[1]);
      if (header?.alg === "RS256" && claims) {
        const sub = typeof claims.sub === "string" ? claims.sub : "";
        const claimEmail = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
        const isApplePrivateRelay = isGenuineAppleRelayEdge(sub, claimEmail);
        if (claims.email_verified !== true && !isApplePrivateRelay) {
          return null;
        }

        const issuer = String(claims.iss || "").replace(/\/+$/, "");
        const expectedIss = `https://${cleanDomain}`;
        const nowSec = Math.floor(Date.now() / 1000);

        const configuredExtraAudiences = (Deno.env.get("AUTH0_ALLOWED_CLIENT_IDS") || "")
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean);
        const allowedAudiences = [
          Deno.env.get("AUTH0_AUDIENCE"),
          Deno.env.get("AUTH0_CLIENT_ID"),
          Deno.env.get("AUTH0_MOBILE_CLIENT_ID") || "IwUlOm9fSvTIoXSkP4Bde6a2fBY4tErm",
          ...configuredExtraAudiences,
        ]
          .map((v) => (v || "").trim())
          .filter(Boolean);
        const tokenAudList = (
          Array.isArray(claims.aud)
            ? claims.aud
            : claims.aud
            ? [claims.aud]
            : []
        )
          .map((a) => String(a || "").trim())
          .filter(Boolean);

        const audienceOk =
          tokenAudList.length > 0 &&
          (allowedAudiences.length === 0 ||
            tokenAudList.some((a) => allowedAudiences.includes(a)));

        const expValid =
          typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > nowSec;

        if (issuer === expectedIss && audienceOk && expValid) {
          const pubKey = await getAuth0PublicKey(header.kid);
          if (pubKey) {
            const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
            const signature = decodeBase64UrlToBytes(parts[2]);
            const isValid = await crypto.subtle.verify(
              "RSASSA-PKCS1-v1_5",
              pubKey,
              signature,
              signedData,
            );

            if (isValid) {
              const email = extractNormalizedEmail(claims);
              if (email) {
                const iatMs =
                  typeof claims.iat === "number" && Number.isFinite(claims.iat) && claims.iat > 0
                    ? claims.iat * 1000
                    : undefined;
                if (await isTokenRevokedEdge(email, iatMs, tokenDigest, deviceIdHashes)) {
                  return null;
                }
                setEdgeTokenCache(tokenDigest, {
                  email,
                  iatMs,
                  expiresAt: Math.min(claims.exp * 1000, Date.now() + EDGE_TOKEN_CACHE_TTL_MS),
                });
                return { email, iatMs };
              }
            }
          }
        }
      }
    } catch (jwtErr) {
      console.warn("JWKS verification notice:", jwtErr);
    }
    return null;
  }

  // 5. Verify opaque or structurally valid JWE access token via Auth0 /userinfo (bounded retry on 429/5xx)
  for (let attempt = 0; attempt < USERINFO_MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
    try {
      const userinfoRes = await fetch(`https://${cleanDomain}/userinfo`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });

      if (userinfoRes.ok) {
        const userInfo = await userinfoRes.json().catch(() => null);
        if (!userInfo || typeof userInfo !== "object") {
          return null;
        }
        const sub = typeof userInfo?.sub === "string" ? userInfo.sub : "";
        const email = extractNormalizedEmail(userInfo || {});
        const isApplePrivateRelay = isGenuineAppleRelayEdge(sub, email);
        if (userInfo?.email_verified !== true && !isApplePrivateRelay) {
          setInvalidEdgeTokenCache(tokenDigest);
          return null;
        }
        if (email) {
          if (await isTokenRevokedEdge(email, undefined, tokenDigest, deviceIdHashes)) {
            return null;
          }
          const nowMs = Date.now();
          const cacheExpMs = nowMs + EDGE_OPAQUE_TOKEN_CACHE_TTL_MS;
          setEdgeTokenCache(tokenDigest, {
            email,
            expiresAt: Math.min(cacheExpMs, nowMs + EDGE_TOKEN_CACHE_TTL_MS),
          });
          if (redisUrl && redisToken && tokenDigest && !isEdgeRedisInQuotaCooldown()) {
            fetch(
              `${redisUrl.replace(/\/+$/, "")}/set/${encodeURIComponent(`auth:bearer:${tokenDigest}`)}/${encodeURIComponent(JSON.stringify({ email, expMs: cacheExpMs }))}/EX/900`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${redisToken}` },
                signal: AbortSignal.timeout(1500),
              },
            ).catch(() => {});
          }
          return { email };
        }
        setInvalidEdgeTokenCache(tokenDigest);
        return null;
      }

      if (userinfoRes.status === 400 || userinfoRes.status === 401 || userinfoRes.status === 403) {
        void userinfoRes.body?.cancel?.().catch(() => {});
        setInvalidEdgeTokenCache(tokenDigest);
        return null;
      }

      if ((userinfoRes.status === 429 || userinfoRes.status >= 500) && attempt === 0) {
        void userinfoRes.body?.cancel?.().catch(() => {});
        await new Promise((r) => setTimeout(r, USERINFO_RETRY_BACKOFF_MS));
        continue;
      }
      void userinfoRes.body?.cancel?.().catch(() => {});
      return null;
    } catch (err) {
      console.warn("Auth0 userinfo verification notice:", err);
      const errName = (err as { name?: string })?.name;
      if (errName === "AbortError" || errName === "TimeoutError") {
        break;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, USERINFO_RETRY_BACKOFF_MS));
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return null;
}

/**
 * Extracts and cryptographically/API-verifies user identity from the incoming request.
 * Returns lowercase normalized email or null if unauthenticated/unverified/revoked.
 */
export async function getVerifiedUserEmail(req: Request): Promise<string | null> {
  const identity = await getVerifiedUserIdentity(req);
  return identity?.email ?? null;
}
