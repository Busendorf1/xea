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
const jwksKeyCache = new Map<string, { key: CryptoKey; expiresAt: number }>();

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

async function isTokenRevokedEdge(
  email: string,
  iatMs?: number,
  tokenDigest?: string
): Promise<boolean> {
  if (!iatMs && !tokenDigest) return false;
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return false;

  const base = url.replace(/\/+$/, "");
  const cmds: Array<string[]> = [];
  let revokedBeforeIdx = -1;
  let revokedTokenIdx = -1;
  if (iatMs) {
    revokedBeforeIdx = cmds.length;
    cmds.push(["GET", `revoked_before:${email}`]);
  }
  if (tokenDigest) {
    revokedTokenIdx = cmds.length;
    cmds.push(["GET", `auth:revoked_token:${tokenDigest}`]);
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
    if (!res.ok) return false;

    const data = await res.json().catch(() => null);
    if (!Array.isArray(data)) return false;

    const revokedTokenFlag =
      revokedTokenIdx >= 0 && data[revokedTokenIdx]?.result != null
        ? String(data[revokedTokenIdx].result)
        : null;
    if (revokedTokenFlag) {
      return true;
    }

    const revokedBeforeRaw =
      revokedBeforeIdx >= 0 && data[revokedBeforeIdx]?.result != null
        ? String(data[revokedBeforeIdx].result)
        : null;
    const revokedBeforeMs = Number(revokedBeforeRaw);
    if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0 && iatMs && iatMs + 2000 < revokedBeforeMs) {
      return true;
    }
  } catch {
    // Non-blocking revocation lookup fallback
  }
  return false;
}

export interface EdgeAccountBlockStatus {
  blocked: boolean;
  blockType?: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
  message?: string;
}

export async function evaluateAccountBlockRows(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  // deno-lint-ignore no-explicit-any
  deact: Record<string, any> | null | undefined,
  // deno-lint-ignore no-explicit-any
  userRow: Record<string, any> | null | undefined,
): Promise<EdgeAccountBlockStatus> {
  try {
    const deactReason = String(deact?.reason || "").toLowerCase().trim();
    const status = String(userRow?.ad_account_status || "").toLowerCase().trim();
    const banReason = userRow?.ad_ban_reason ? String(userRow.ad_ban_reason).trim() : null;
    const reasonSuffix = banReason ? ` Reason: ${banReason}` : "";

    if (
      deactReason === "admin_perm_banned" ||
      deactReason === "perm_banned" ||
      status === "perm_banned" ||
      status === "banned"
    ) {
      return {
        blocked: true,
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason,
        message: `Your account has been permanently blocked from accessing Paayh.${reasonSuffix}`,
      };
    }

    if (status === "temp_blocked" || status === "suspended") {
      const rawUntil = userRow?.suspended_until || null;
      const untilMs = rawUntil ? new Date(rawUntil).getTime() : NaN;
      if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
        if (userRow?.id) {
          await supabase
            .from("users")
            .update({ ad_account_status: "active", suspended_until: null, ad_ban_reason: null })
            .eq("id", userRow.id);
        }
        return { blocked: false };
      }
      const untilLabel =
        rawUntil && Number.isFinite(untilMs)
          ? ` until ${new Date(untilMs).toLocaleDateString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}`
          : "";
      return {
        blocked: true,
        blockType: "temporary",
        blockedUntil: rawUntil,
        reason: banReason,
        message: `Your account has been temporarily blocked${untilLabel} and cannot access Paayh right now.${reasonSuffix}`,
      };
    }
  } catch {
    // Non-blocking lookup failure falls through
  }

  return { blocked: false };
}

const MAX_ACCOUNT_BLOCK_L1 = 5000;
const ACCOUNT_BLOCK_L1_TTL_MS = 30 * 1000;
const ACCOUNT_BLOCK_REDIS_TTL_SEC = 30;
const accountBlockCache = new Map<
  string,
  { status: EdgeAccountBlockStatus; expiresAt: number }
>();

function getL1BlockStatus(email: string): EdgeAccountBlockStatus | null {
  const hit = accountBlockCache.get(email);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    accountBlockCache.delete(email);
    return null;
  }
  return hit.status;
}

function setL1BlockStatus(
  email: string,
  status: EdgeAccountBlockStatus,
  ttlMs = ACCOUNT_BLOCK_L1_TTL_MS,
) {
  if (!accountBlockCache.has(email) && accountBlockCache.size >= MAX_ACCOUNT_BLOCK_L1) {
    const oldest = accountBlockCache.keys().next().value;
    if (oldest) accountBlockCache.delete(oldest);
  }
  accountBlockCache.set(email, {
    status,
    expiresAt: Date.now() + Math.max(1000, ttlMs),
  });
}

function computeBlockCacheTtlMs(status: EdgeAccountBlockStatus): number {
  if (status.blocked && status.blockType === "temporary" && status.blockedUntil) {
    const untilMs = new Date(status.blockedUntil).getTime();
    if (Number.isFinite(untilMs)) {
      const rem = untilMs - Date.now();
      return Math.max(1000, Math.min(ACCOUNT_BLOCK_L1_TTL_MS, rem));
    }
  }
  return ACCOUNT_BLOCK_L1_TTL_MS;
}

/**
 * Checks whether an authenticated user is temporarily or permanently blocked by an admin.
 */
export async function checkAccountBlockedEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<EdgeAccountBlockStatus> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail || cleanEmail === "service_role") return { blocked: false };

  const l1Hit = getL1BlockStatus(cleanEmail);
  if (l1Hit) return l1Hit;

  const redisUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const redisToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  const redisKey = `acct:block_status:v1:${cleanEmail}`;

  if (redisUrl && redisToken) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`${redisUrl}/get/${encodeURIComponent(redisKey)}`, {
        headers: { Authorization: `Bearer ${redisToken}` },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (typeof data?.result === "string" && data.result.length > 0) {
          const parsed = JSON.parse(data.result) as EdgeAccountBlockStatus;
          if (parsed && typeof parsed.blocked === "boolean") {
            const ttlMs = computeBlockCacheTtlMs(parsed);
            setL1BlockStatus(cleanEmail, parsed, ttlMs);
            return parsed;
          }
        }
      }
    } catch {
      // Fall through to Postgres lookup
    }
  }

  try {
    const [{ data: deact }, { data: userRow }] = await Promise.all([
      supabase
        .from("deactivated_users")
        .select("reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
      supabase
        .from("users")
        .select("id, ad_account_status, suspended_until, ad_ban_reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

    const status = await evaluateAccountBlockRows(supabase, deact, userRow);
    const ttlMs = computeBlockCacheTtlMs(status);
    setL1BlockStatus(cleanEmail, status, ttlMs);

    if (redisUrl && redisToken) {
      const ttlSec = Math.max(1, Math.min(ACCOUNT_BLOCK_REDIS_TTL_SEC, Math.floor(ttlMs / 1000)));
      fetch(
        `${redisUrl}/set/${encodeURIComponent(redisKey)}/${encodeURIComponent(JSON.stringify(status))}?EX=${ttlSec}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${redisToken}` },
        },
      ).catch(() => {});
    }

    return status;
  } catch {
    return { blocked: false };
  }
}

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

async function getAuth0PublicKey(kid?: string): Promise<CryptoKey | null> {
  const cacheKey = kid || "default";
  const cached = jwksKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.key;
  }

  try {
    const res = await fetch(`https://${cleanDomain}/.well-known/jwks.json`);
    if (!res.ok) return null;
    const jwks = await res.json();
    // deno-lint-ignore no-explicit-any
    const keys: any[] = Array.isArray(jwks?.keys) ? jwks.keys : [];
    const matched =
      (kid ? keys.find((k) => k.kid === kid && k.kty === "RSA") : null) ||
      keys.find((k) => k.kty === "RSA" && (!k.use || k.use === "sig"));
    if (!matched) return null;

    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      matched,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );

    jwksKeyCache.set(cacheKey, {
      key: cryptoKey,
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    return cryptoKey;
  } catch {
    return null;
  }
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

  // 1. Allow internal service-role calls (crons, backend worker jobs)
  if (
    serviceKey &&
    (apikey === serviceKey || authHeader === `Bearer ${serviceKey}`)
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

  // 3. Fast bounded LRU Cache Check (max 2,000, 5m TTL) + Upstash L2 cache
  const cached = getEdgeTokenCache(token);
  if (cached) {
    if (await isTokenRevokedEdge(cached.email, cached.iatMs, tokenDigest)) {
      tokenCache.delete(token);
      return null;
    }
    return cached.email;
  }

  const redisUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const redisToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (redisUrl && redisToken && tokenDigest) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1500);
      const rRes = await fetch(
        `${redisUrl.replace(/\/+$/, "")}/get/${encodeURIComponent(`auth:bearer:${tokenDigest}`)}`,
        { headers: { Authorization: `Bearer ${redisToken}` }, signal: controller.signal },
      );
      clearTimeout(timeoutId);
      if (rRes.ok) {
        const rJson = await rRes.json().catch(() => null);
        const raw = typeof rJson?.result === "string" ? rJson.result.trim() : "";
        let rEmail = "";
        let rIatMs: number | undefined;
        if (raw.startsWith("{")) {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.email === "string" && parsed.email.includes("@")) {
            rEmail = parsed.email.toLowerCase().trim();
            rIatMs = typeof parsed.iatMs === "number" ? parsed.iatMs : undefined;
          }
        } else if (raw.includes("@")) {
          rEmail = raw.toLowerCase();
        }
        if (rEmail) {
          if (await isTokenRevokedEdge(rEmail, rIatMs, tokenDigest)) {
            return null;
          }
          setEdgeTokenCache(token, {
            email: rEmail,
            iatMs: rIatMs,
            expiresAt: Date.now() + EDGE_TOKEN_CACHE_TTL_MS,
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
        const isApplePrivateRelay =
          sub.startsWith("apple|") || claimEmail.endsWith("@privaterelay.appleid.com");
        if (claims.email_verified === false && !isApplePrivateRelay) {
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
                if (await isTokenRevokedEdge(email, iatMs, tokenDigest)) {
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
        const isApplePrivateRelay =
          sub.startsWith("apple|") || email.endsWith("@privaterelay.appleid.com");
        if (userInfo?.email_verified === false && !isApplePrivateRelay) {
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
          if (redisUrl && redisToken && tokenDigest) {
            fetch(
              `${redisUrl.replace(/\/+$/, "")}/set/${encodeURIComponent(`auth:bearer:${tokenDigest}`)}/${encodeURIComponent(JSON.stringify({ email }))}/EX/900`,
              { method: "POST", headers: { Authorization: `Bearer ${redisToken}` } },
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
