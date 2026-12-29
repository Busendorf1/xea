import crypto from "crypto";
import { NextRequest } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { auth0 } from "../auth0";
import { isAdminEmail } from "../adminHelper";
import { getSessionLoginTimestampMs } from "../security/sessionLoginTime";

export interface AccountAccessStatus {
  state: "active" | "temp_blocked" | "perm_banned" | "deactivated";
  blocked: boolean;
  blockType?: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
  message?: string;
}

export type AccessEvaluatorFn = (
  email: string,
  iatMs?: number,
  tokenDigest?: string,
  options?: { allowBlocked?: boolean }
) => Promise<{ allowed: boolean; blockedStatus?: AccountAccessStatus }>;

// Local bounded cache for validated access tokens to prevent redundant userinfo HTTP calls.
// Keyed strictly by SHA-256 tokenDigest so raw Bearer JWTs/opaque tokens are never stored in memory.
export const MAX_CACHE_SIZE = 5000;
export const L1_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000; // 5m L1 TTL (capped by JWT exp)
export const OPAQUE_TOKEN_CACHE_TTL_MS = 15 * 60 * 1000; // 15m L2 TTL for opaque /userinfo tokens
export const INVALID_TOKEN_NEG_TTL_MS = 60 * 1000; // 60s negative cache for invalid opaque/JWE tokens
const MAX_BEARER_TOKEN_LENGTH = 8192;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_~-]{8,4096}$/;
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const USERINFO_TIMEOUT_MS = 3000;
const USERINFO_MAX_ATTEMPTS = 2;
const USERINFO_RETRY_BACKOFF_MS = 250;

export const tokenCache = new Map<
  string,
  { email: string; expiresAt: number; iatMs?: number; emailVerified?: boolean }
>();
export const invalidTokenCache = new Map<string, number>();

type BearerTokenKind = "jwt" | "opaque" | "jwe" | "malformed";

const jwksByDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwksForDomain(cleanDomain: string) {
  let jwks = jwksByDomain.get(cleanDomain);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`https://${cleanDomain}/.well-known/jwks.json`));
    jwksByDomain.set(cleanDomain, jwks);
  }
  return jwks;
}

export function cleanExpiredTokens() {
  const now = Date.now();
  for (const [key, val] of tokenCache.entries()) {
    if (val.expiresAt <= now) {
      tokenCache.delete(key);
    }
  }
  for (const [key, expiresAt] of invalidTokenCache.entries()) {
    if (expiresAt <= now) {
      invalidTokenCache.delete(key);
    }
  }
}

function setL1TokenCache(
  tokenDigest: string,
  entry: { email: string; expiresAt: number; iatMs?: number; emailVerified?: boolean }
) {
  if (!tokenDigest || entry.expiresAt <= Date.now()) return;
  if (tokenCache.has(tokenDigest)) {
    tokenCache.delete(tokenDigest);
  } else if (tokenCache.size >= MAX_CACHE_SIZE) {
    cleanExpiredTokens();
    if (tokenCache.size >= MAX_CACHE_SIZE) {
      const firstKey = tokenCache.keys().next().value;
      if (firstKey) tokenCache.delete(firstKey);
    }
  }
  tokenCache.set(tokenDigest, entry);
}

function isInvalidTokenCached(tokenDigest: string): boolean {
  if (!tokenDigest) return false;
  const expiresAt = invalidTokenCache.get(tokenDigest);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    invalidTokenCache.delete(tokenDigest);
    return false;
  }
  // Refresh LRU order
  invalidTokenCache.delete(tokenDigest);
  invalidTokenCache.set(tokenDigest, expiresAt);
  return true;
}

function setInvalidTokenCache(tokenDigest: string) {
  if (!tokenDigest) return;
  if (invalidTokenCache.has(tokenDigest)) {
    invalidTokenCache.delete(tokenDigest);
  } else if (invalidTokenCache.size >= MAX_CACHE_SIZE) {
    cleanExpiredTokens();
    if (invalidTokenCache.size >= MAX_CACHE_SIZE) {
      const firstKey = invalidTokenCache.keys().next().value;
      if (firstKey) invalidTokenCache.delete(firstKey);
    }
  }
  invalidTokenCache.set(tokenDigest, Date.now() + INVALID_TOKEN_NEG_TTL_MS);
}

function parseJweHeader(b64url: string): Record<string, unknown> | null {
  if (!b64url || b64url.length % 4 === 1) return null;
  try {
    const raw = Buffer.from(b64url, "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function classifyBearerToken(token: string): BearerTokenKind {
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
    const header = parseJweHeader(parts[0]);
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

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function isGenuineAppleRelay(sub: unknown, email: unknown): boolean {
  const cleanSub = typeof sub === "string" ? sub.trim() : "";
  if (!cleanSub.startsWith("apple|")) return false;
  const cleanEmail = typeof email === "string" ? email.toLowerCase().trim() : "";
  return !cleanEmail || cleanEmail.endsWith("@privaterelay.appleid.com");
}

function parseCachedBearerRecord(
  raw: string
): { email: string; iatMs?: number; expMs?: number; emailVerified?: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.email === "string" && parsed.email.includes("@")) {
        if (
          parsed.expMs !== undefined &&
          parsed.expMs !== null &&
          (typeof parsed.expMs !== "number" || !Number.isFinite(parsed.expMs) || parsed.expMs <= 0)
        ) {
          return null;
        }
        return {
          email: parsed.email.toLowerCase().trim(),
          iatMs:
            typeof parsed.iatMs === "number" && Number.isFinite(parsed.iatMs) && parsed.iatMs > 0
              ? parsed.iatMs
              : undefined,
          expMs: typeof parsed.expMs === "number" ? parsed.expMs : undefined,
          emailVerified:
            typeof parsed.emailVerified === "boolean" ? parsed.emailVerified : undefined,
        };
      }
    } catch {
      return null;
    }
  }
  if (trimmed.includes("@")) {
    return { email: trimmed.toLowerCase() };
  }
  return null;
}

export async function resolveAuthenticatedEmailCore(
  req: NextRequest,
  cleanDomain: string,
  evaluateAccess: AccessEvaluatorFn,
  options?: { allowMobileHeader?: boolean; requireEmailVerified?: boolean; allowBlocked?: boolean }
): Promise<{ email: string | null; blocked?: AccountAccessStatus; iatMs?: number }> {
  const requireEmailVerified = options?.requireEmailVerified === true;
  const allowBlocked = options?.allowBlocked === true && !requireEmailVerified;
  const accessOptions = allowBlocked ? { allowBlocked: true } : undefined;
  const authHeader = req.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.substring(7).trim();
    if (token) {
      const tokenKind = classifyBearerToken(token);
      if (tokenKind === "malformed") {
        return { email: null };
      }

      const tokenDigest = hashToken(token);
      // 1. Check L1 in-memory cache keyed by SHA-256 tokenDigest (<0.1ms)
      const cached = tokenCache.get(tokenDigest);
      if (cached) {
        if (cached.expiresAt <= Date.now()) {
          tokenCache.delete(tokenDigest);
        } else if (requireEmailVerified && cached.emailVerified === false) {
          // Never allow a cached unverified (e.g., Apple private relay) token onto strict admin routes
          return { email: null };
        } else if (!requireEmailVerified || cached.emailVerified === true) {
          // Refresh LRU order
          tokenCache.delete(tokenDigest);
          tokenCache.set(tokenDigest, cached);
          const access = accessOptions
            ? await evaluateAccess(cached.email, cached.iatMs, tokenDigest, accessOptions)
            : await evaluateAccess(cached.email, cached.iatMs, tokenDigest);
          if (!access.allowed) {
            tokenCache.delete(tokenDigest);
            return { email: null, blocked: access.blockedStatus };
          }
          return {
            email: cached.email,
            iatMs: cached.iatMs,
            ...(access.blockedStatus ? { blocked: access.blockedStatus } : {}),
          };
        }
        // If requireEmailVerified && cached.emailVerified === undefined (legacy entry),
        // fall through to re-verify via JWKS or /userinfo.
      }

      // 1a. Short negative cache for definitive invalid opaque/JWE tokens (stops /userinfo hammering)
      if (isInvalidTokenCached(tokenDigest)) {
        return { email: null };
      }

      // 1b. Check L2 Redis cache across serverless instances to avoid Auth0 /userinfo rate limits
      const redisTokenKey = `auth:bearer:${tokenDigest}`;
      try {
        const { default: redisConnection, isRedisReady } = await import("../redis");
        if (isRedisReady()) {
          const redisRaw = await redisConnection.get(redisTokenKey);
          const parsedRecord = redisRaw ? parseCachedBearerRecord(redisRaw) : null;
          if (parsedRecord) {
            if (parsedRecord.expMs !== undefined && parsedRecord.expMs <= Date.now()) {
              tokenCache.delete(tokenDigest);
              await redisConnection.del(redisTokenKey).catch(() => {});
            } else if (requireEmailVerified && parsedRecord.emailVerified === false) {
              return { email: null };
            } else if (!requireEmailVerified || parsedRecord.emailVerified === true) {
              const access = accessOptions
                ? await evaluateAccess(
                    parsedRecord.email,
                    parsedRecord.iatMs,
                    tokenDigest,
                    accessOptions
                  )
                : await evaluateAccess(parsedRecord.email, parsedRecord.iatMs, tokenDigest);
              if (!access.allowed) {
                tokenCache.delete(tokenDigest);
                await redisConnection.del(redisTokenKey).catch(() => {});
                return { email: null, blocked: access.blockedStatus };
              }
              const boundedExp =
                parsedRecord.expMs !== undefined
                  ? Math.min(Date.now() + L1_TOKEN_CACHE_TTL_MS, parsedRecord.expMs)
                  : Date.now() + L1_TOKEN_CACHE_TTL_MS;
              setL1TokenCache(tokenDigest, {
                email: parsedRecord.email,
                expiresAt: boundedExp,
                iatMs: parsedRecord.iatMs,
                emailVerified: parsedRecord.emailVerified,
              });
              return {
                email: parsedRecord.email,
                iatMs: parsedRecord.iatMs,
                ...(access.blockedStatus ? { blocked: access.blockedStatus } : {}),
              };
            }
          }
        }
      } catch {}

      let email: string | undefined = undefined;
      let tokenEmailVerified = false;
      let expiresAt = Date.now() + OPAQUE_TOKEN_CACHE_TTL_MS; // default 15 min for opaque/JWE
      let tokenIatMs: number | undefined = undefined;

      if (tokenKind === "jwt") {
        // 2. Local cryptographic verification of RS256 signature using Auth0 JWKS.
        // Any 3-segment JWT that fails verification MUST fail closed immediately — never fall back to /userinfo.
        try {
          const configuredExtraAudiences = (process.env.AUTH0_ALLOWED_CLIENT_IDS || "")
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
          const allowedAudiences = [
            process.env.AUTH0_AUDIENCE,
            process.env.AUTH0_CLIENT_ID,
            process.env.AUTH0_MOBILE_CLIENT_ID || "IwUlOm9fSvTIoXSkP4Bde6a2fBY4tErm",
            ...configuredExtraAudiences,
          ]
            .map((v) => (v || "").trim())
            .filter((v) => v && v !== "placeholder-client-id");

          const { payload } = await jwtVerify(token, getJwksForDomain(cleanDomain), {
            issuer: `https://${cleanDomain}/`,
            ...(allowedAudiences.length > 0 ? { audience: allowedAudiences } : {}),
          });

          const rawJwtEmail = payload["https://xea.app/email"] ?? payload.email;
          email = typeof rawJwtEmail === "string" ? rawJwtEmail.trim() || undefined : undefined;
          tokenEmailVerified = payload.email_verified === true;
          const isAppleJwt = !requireEmailVerified && isGenuineAppleRelay(payload.sub, email);
          if (!isAppleJwt && !tokenEmailVerified) {
            return { email: null };
          }
          if (!email && payload.sub && String(payload.sub).startsWith("apple|")) {
            const sanitizedSub = String(payload.sub)
              .replace(/^apple\|/, "")
              .replace(/[^a-zA-Z0-9._-]/g, "_");
            email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
          }
          if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
            expiresAt = payload.exp * 1000;
          }
          if (typeof payload.iat === "number" && Number.isFinite(payload.iat) && payload.iat > 0) {
            tokenIatMs = payload.iat * 1000;
          }
        } catch {
          return { email: null };
        }
        if (!email) {
          return { email: null };
        }
      } else {
        // 3. Opaque or structurally valid JWE access token: verify via Auth0 /userinfo with bounded retry
        for (let attempt = 0; attempt < USERINFO_MAX_ATTEMPTS; attempt++) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
          try {
            const res = await fetch(`https://${cleanDomain}/userinfo`, {
              headers: { Authorization: `Bearer ${token}` },
              signal: controller.signal,
            });

            if (res.ok) {
              const userInfo = await res.json().catch(() => null);
              if (!userInfo || typeof userInfo !== "object") {
                break;
              }
              const rawCandidateEmail = userInfo.email ?? userInfo["https://xea.app/email"];
              const candidateEmail =
                typeof rawCandidateEmail === "string" ? rawCandidateEmail.trim() : "";
              tokenEmailVerified = userInfo.email_verified === true;
              const isAppleUserInfo = !requireEmailVerified && isGenuineAppleRelay(userInfo.sub, candidateEmail);
              if (!isAppleUserInfo && !tokenEmailVerified) {
                setInvalidTokenCache(tokenDigest);
                return { email: null };
              }
              email = candidateEmail || undefined;
              if (!email && userInfo.sub && String(userInfo.sub).startsWith("apple|")) {
                const sanitizedSub = String(userInfo.sub)
                  .replace(/^apple\|/, "")
                  .replace(/[^a-zA-Z0-9._-]/g, "_");
                email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
              }
              if (!email) {
                setInvalidTokenCache(tokenDigest);
                return { email: null };
              }
              break;
            } else if (res.status === 400 || res.status === 401 || res.status === 403) {
              void res.body?.cancel?.().catch(() => {});
              setInvalidTokenCache(tokenDigest);
              return { email: null };
            } else if ((res.status === 429 || res.status >= 500) && attempt === 0) {
              void res.body?.cancel?.().catch(() => {});
              await new Promise((r) => setTimeout(r, USERINFO_RETRY_BACKOFF_MS));
              continue;
            } else {
              void res.body?.cancel?.().catch(() => {});
              break;
            }
          } catch (err) {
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
      }

      if (email) {
        const normalizedEmail = email.toLowerCase().trim();
        const access = accessOptions
          ? await evaluateAccess(normalizedEmail, tokenIatMs, tokenDigest, accessOptions)
          : await evaluateAccess(normalizedEmail, tokenIatMs, tokenDigest);
        if (!access.allowed) {
          return { email: null, blocked: access.blockedStatus };
        }
        const l1ExpiresAt = Math.min(expiresAt, Date.now() + L1_TOKEN_CACHE_TTL_MS);
        setL1TokenCache(tokenDigest, {
          email: normalizedEmail,
          expiresAt: l1ExpiresAt,
          iatMs: tokenIatMs,
          emailVerified: tokenEmailVerified,
        });

        try {
          const { default: redisConnection, isRedisReady } = await import("../redis");
          if (isRedisReady()) {
            const ttlSeconds = Math.max(60, Math.min(3600, Math.floor((expiresAt - Date.now()) / 1000)));
            await redisConnection.set(
              redisTokenKey,
              JSON.stringify({
                email: normalizedEmail,
                iatMs: tokenIatMs,
                expMs: expiresAt,
                emailVerified: tokenEmailVerified,
              }),
              "EX",
              ttlSeconds
            );
          }
        } catch {}

        return {
          email: normalizedEmail,
          iatMs: tokenIatMs,
          ...(access.blockedStatus ? { blocked: access.blockedStatus } : {}),
        };
      }
      // Security (H11): When an explicit Authorization: Bearer header is supplied and fails verification,
      // fail closed instead of falling through to cookie session auth (which could bypass CSRF Origin checks).
      return { email: null };
    }
  }

  // 4. Resolve Web Cookie Session (try cookies() first for App Router, fallback to req)
  let resolvedCookieEmail: string | null = null;
  let resolvedCookieLoginAt: number | undefined;
  try {
    const session = await auth0.getSession();
    if (session?.user?.email) {
      const sessionSub = String((session.user as Record<string, unknown>)?.sub || "");
      const candidateEmail = session.user.email.toLowerCase().trim();
      const isAppleSession = !requireEmailVerified && isGenuineAppleRelay(sessionSub, candidateEmail);
      const emailVerified = (session.user as Record<string, unknown>)?.email_verified;
      if (!isAppleSession && emailVerified !== true) {
        return { email: null };
      }
      resolvedCookieEmail = candidateEmail;
      resolvedCookieLoginAt = getSessionLoginTimestampMs(session);
    }
  } catch {}

  if (!resolvedCookieEmail) {
    try {
      const sessionWithReq = await (
        auth0 as unknown as {
          getSession: (
            r?: NextRequest
          ) => Promise<{
            user?: { email?: string; sub?: string; loginAt?: unknown; email_verified?: boolean };
            internal?: { createdAt?: unknown };
          } | null>;
        }
      ).getSession(req);
      if (sessionWithReq?.user?.email) {
        const sessionSub = String(sessionWithReq.user.sub || "");
        const candidateEmail = sessionWithReq.user.email.toLowerCase().trim();
        const isAppleSession = !requireEmailVerified && isGenuineAppleRelay(sessionSub, candidateEmail);
        if (!isAppleSession && sessionWithReq.user.email_verified !== true) {
          return { email: null };
        }
        resolvedCookieEmail = candidateEmail;
        resolvedCookieLoginAt = getSessionLoginTimestampMs(sessionWithReq);
      }
    } catch {}
  }

  if (resolvedCookieEmail) {
    const access = accessOptions
      ? await evaluateAccess(resolvedCookieEmail, resolvedCookieLoginAt, undefined, accessOptions)
      : await evaluateAccess(resolvedCookieEmail, resolvedCookieLoginAt, undefined);
    if (!access.allowed) {
      return { email: null, blocked: access.blockedStatus };
    }
    return {
      email: resolvedCookieEmail,
      iatMs: resolvedCookieLoginAt,
      ...(access.blockedStatus ? { blocked: access.blockedStatus } : {}),
    };
  }

  // 5. Mobile client fallback using x-user-email header (ONLY in automated test harness)
  const allowUnverifiedHeader =
    options?.allowMobileHeader === true &&
    process.env.NODE_ENV === "test" &&
    process.env.ALLOW_UNVERIFIED_MOBILE_HEADER === "true";

  if (allowUnverifiedHeader) {
    const mobileHeader = req.headers.get("x-user-email");
    if (mobileHeader && mobileHeader.includes("@") && mobileHeader.length <= 254) {
      const normalizedMobile = mobileHeader.toLowerCase().trim();
      const access = accessOptions
        ? await evaluateAccess(normalizedMobile, undefined, undefined, accessOptions)
        : await evaluateAccess(normalizedMobile, undefined, undefined);
      if (!access.allowed) {
        return { email: null, blocked: access.blockedStatus };
      }
      return {
        email: normalizedMobile,
        ...(access.blockedStatus ? { blocked: access.blockedStatus } : {}),
      };
    }
  }

  return { email: null };
}

function isValidAdminMutationOrigin(req: NextRequest): boolean {
  const authHeader = req.headers.get("Authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ") && authHeader.slice(7).trim().length > 0) {
    return true;
  }

  const method = (req.method || "GET").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return true;
  }

  const secFetchSite = (req.headers.get("sec-fetch-site") || "").toLowerCase().trim();
  if (secFetchSite === "cross-site") {
    return false;
  }

  const allowedOrigins = new Set<string>(["https://paayh.com", "https://www.paayh.com"]);
  if (req.nextUrl?.origin) {
    allowedOrigins.add(req.nextUrl.origin);
  }
  for (const envUrl of [process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    if (envUrl) {
      try {
        allowedOrigins.add(new URL(envUrl).origin);
      } catch {}
    }
  }

  const originOrReferer = req.headers.get("origin") || req.headers.get("referer");
  if (!originOrReferer) {
    return false;
  }
  try {
    return allowedOrigins.has(new URL(originOrReferer).origin);
  } catch {
    return false;
  }
}

type SecuritySignalsModule = typeof import("../security/securitySignals");

/** Fire-and-forget security telemetry; lazily loaded and never throws into the auth path. */
function emitSecuritySignal(fn: (mod: SecuritySignalsModule) => unknown): void {
  import("../security/securitySignals")
    .then((mod) => {
      try {
        const out = fn(mod);
        if (out && typeof (out as Promise<unknown>).catch === "function") {
          (out as Promise<unknown>).catch(() => {});
        }
      } catch {}
    })
    .catch(() => {});
}

export async function verifyAdminUserCore(
  req: NextRequest,
  getEmailFn: (
    r: NextRequest,
    opts?: { allowMobileHeader?: boolean; requireEmailVerified?: boolean }
  ) => Promise<string | null>,
  options?: { skipEnvAdminEmailCheck?: boolean }
): Promise<{ email: string } | null> {
  if (!isValidAdminMutationOrigin(req)) {
    const originSeen = req.headers.get("origin") || req.headers.get("referer") || "none";
    emitSecuritySignal((mod) =>
      mod.recordSecuritySignal("admin_origin_rejected", {
        req,
        detail: `${(req.method || "").toUpperCase()} origin=${originSeen}`,
      })
    );
    return null;
  }

  // Admin verification MUST always require email_verified === true (never bypass via Apple private relay)
  const email = await getEmailFn(req, { allowMobileHeader: false, requireEmailVerified: true });
  if (!email) {
    emitSecuritySignal((mod) => mod.recordSecuritySignal("admin_unauthenticated", { req }));
    return null;
  }

  // Explicitly require email_verified === true for admin cookie sessions (no missing/false bypass)
  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    try {
      const session = await auth0.getSession();
      if (session?.user && (session.user as Record<string, unknown>)?.email_verified !== true) {
        emitSecuritySignal((mod) =>
          mod.recordSecuritySignal("admin_access_denied", {
            req,
            email,
            detail: "unverified admin email session",
          })
        );
        return null;
      }
    } catch {}
  }

  const adminEmail = email.toLowerCase().trim();
  if (options?.skipEnvAdminEmailCheck) {
    return { email: adminEmail };
  }

  if (!isAdminEmail(adminEmail)) {
    emitSecuritySignal((mod) => mod.recordSecuritySignal("admin_access_denied", { req, email: adminEmail }));
    return null;
  }

  emitSecuritySignal((mod) => mod.trackAdminFingerprint(adminEmail, req));
  return { email: adminEmail };
}
