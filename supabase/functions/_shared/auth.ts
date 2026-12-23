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
const tokenCache = new Map<string, CachedUser>();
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

function getEdgeTokenCache(token: string): CachedUser | null {
  const cached = tokenCache.get(token);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    tokenCache.delete(token);
    return null;
  }
  // Refresh LRU order
  tokenCache.delete(token);
  tokenCache.set(token, cached);
  return cached;
}

function setEdgeTokenCache(token: string, entry: CachedUser) {
  if (tokenCache.has(token)) {
    tokenCache.delete(token);
  } else if (tokenCache.size >= MAX_EDGE_TOKEN_CACHE) {
    const oldest = tokenCache.keys().next().value;
    if (oldest) tokenCache.delete(oldest);
  }
  tokenCache.set(token, entry);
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
const revNegCache = new Map<string, number>();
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
}

function isEdgeRedisInQuotaCooldown(): boolean {
  return Date.now() < edgeRedisQuotaCooldownUntil;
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
}

async function checkPostgresSessionRevokedEdge(
  email: string,
  iatMs?: number,
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return true;
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
  const serviceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (!supaUrl || !serviceKey) return true;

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
}

async function isTokenRevokedEdge(
  email: string,
  iatMs?: number,
  tokenDigest?: string,
  deviceIdHash?: string,
): Promise<boolean> {
  if (!email && !tokenDigest && !deviceIdHash) return false;
  const negKey = `${email}|${tokenDigest || ""}|${iatMs || 0}|${deviceIdHash || ""}`;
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
    const revokedInPg = await checkPostgresSessionRevokedEdge(email, iatMs);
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
  let revokedDeviceIdx = -1;
  if (email) {
    revokedBeforeIdx = cmds.length;
    cmds.push(["GET", `revoked_before:${email}`]);
  }
  if (tokenDigest) {
    revokedTokenIdx = cmds.length;
    cmds.push(["GET", `auth:revoked_token:${tokenDigest}`]);
  }
  if (email && deviceIdHash) {
    revokedDeviceIdx = cmds.length;
    cmds.push(["GET", `session:revoked_dev:${email}:${deviceIdHash}`]);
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
    if (!Array.isArray(data)) return await fallbackToPostgres();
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

    const revokedDeviceFlag =
      revokedDeviceIdx >= 0 && data[revokedDeviceIdx]?.result != null
        ? String(data[revokedDeviceIdx].result)
        : null;
    if (revokedDeviceFlag) {
      return true;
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

/**
 * Extracts and cryptographically/API-verifies user identity from the incoming request.
 * Returns lowercase normalized email or null if unauthenticated/unverified/revoked.
 */
export async function getVerifiedUserEmail(req: Request): Promise<string | null> {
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
    return internalEmail ? internalEmail.toLowerCase().trim() : "service_role";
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

  const tokenDigest = await hashTokenEdge(token);
  const rawDeviceId = (req.headers.get("x-device-id") || "").trim();
  const deviceIdHash = /^[a-zA-Z0-9_-]{16,128}$/.test(rawDeviceId)
    ? await hashTokenEdge(`paayh_dev_v1:${rawDeviceId}`)
    : "";

  // 3. Fast bounded LRU Cache Check (max 2,000, 5m TTL) + Upstash L2 cache
  const cached = getEdgeTokenCache(token);
  if (cached) {
    if (await isTokenRevokedEdge(cached.email, cached.iatMs, tokenDigest, deviceIdHash)) {
      tokenCache.delete(token);
      return null;
    }
    return cached.email;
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
      );
      clearTimeout(timeoutId);
      if (!rRes.ok && (rRes.status === 400 || rRes.status === 429)) {
        const errBody = await rRes.text().catch(() => "");
        if (isUpstashQuotaErrorEdge(errBody)) {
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
            rEmail = parsed.email.toLowerCase().trim();
            rIatMs = typeof parsed.iatMs === "number" ? parsed.iatMs : undefined;
            rExpMs = typeof parsed.expMs === "number" ? parsed.expMs : undefined;
          }
        } else if (raw.includes("@")) {
          rEmail = raw.toLowerCase();
        }
        if (rEmail) {
          if (rExpMs !== undefined && rExpMs <= Date.now()) {
            return null;
          }
          if (await isTokenRevokedEdge(rEmail, rIatMs, tokenDigest, deviceIdHash)) {
            return null;
          }
          const l1ExpiresAt =
            rExpMs !== undefined
              ? Math.min(rExpMs, Date.now() + EDGE_TOKEN_CACHE_TTL_MS)
              : Date.now() + EDGE_TOKEN_CACHE_TTL_MS;
          setEdgeTokenCache(token, {
            email: rEmail,
            iatMs: rIatMs,
            expiresAt: l1ExpiresAt,
          });
          return rEmail;
        }
      }
    } catch {
      // Fall through to cryptographic/userinfo verification
    }
  }

  // 4. Verify RS256 signed JWT via Auth0 JWKS
  const parts = token.split(".");
  if (parts.length === 3) {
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

        if (issuer === expectedIss && audienceOk && claims.exp && claims.exp > nowSec) {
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
                const iatMs = Number.isFinite(Number(claims.iat))
                  ? Number(claims.iat) * 1000
                  : undefined;
                if (await isTokenRevokedEdge(email, iatMs, tokenDigest, deviceIdHash)) {
                  return null;
                }
                setEdgeTokenCache(token, {
                  email,
                  iatMs,
                  expiresAt: Math.min(claims.exp * 1000, Date.now() + EDGE_TOKEN_CACHE_TTL_MS),
                });
                return email;
              }
            }
          }
        }
      }
    } catch (jwtErr) {
      console.warn("JWKS verification notice:", jwtErr);
    }
  }

  // 5. Verify opaque or access token via Auth0 /userinfo (with brief backoff on 429/5xx)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000);

      const userinfoRes = await fetch(`https://${cleanDomain}/userinfo`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (userinfoRes.ok) {
        const userInfo = await userinfoRes.json();
        const sub = typeof userInfo?.sub === "string" ? userInfo.sub : "";
        const email = extractNormalizedEmail(userInfo || {});
        const isApplePrivateRelay = isGenuineAppleRelayEdge(sub, email);
        if (userInfo?.email_verified !== true && !isApplePrivateRelay) {
          return null;
        }
        if (email) {
          if (await isTokenRevokedEdge(email, undefined, tokenDigest)) {
            return null;
          }
          setEdgeTokenCache(token, {
            email,
            expiresAt: Date.now() + EDGE_TOKEN_CACHE_TTL_MS,
          });
          if (redisUrl && redisToken && tokenDigest && !isEdgeRedisInQuotaCooldown()) {
            fetch(
              `${redisUrl.replace(/\/+$/, "")}/set/${encodeURIComponent(`auth:bearer:${tokenDigest}`)}/${encodeURIComponent(JSON.stringify({ email }))}/EX/900`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${redisToken}` },
                signal: AbortSignal.timeout(1500),
              },
            ).catch(() => {});
          }
          return email;
        }
        return null;
      }

      if ((userinfoRes.status === 429 || userinfoRes.status >= 500) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      return null;
    } catch (err) {
      console.warn("Auth0 userinfo verification notice:", err);
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  return null;
}
