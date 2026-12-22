import crypto from "crypto";
import { NextRequest } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { auth0 } from "../auth0";
import { isAdminEmail } from "../adminHelper";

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
  tokenDigest?: string
) => Promise<{ allowed: boolean; blockedStatus?: AccountAccessStatus }>;

// Local bounded cache for validated access tokens to prevent redundant userinfo HTTP calls
export const MAX_CACHE_SIZE = 5000;
export const tokenCache = new Map<string, { email: string; expiresAt: number; iatMs?: number }>();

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

function parseCachedBearerRecord(raw: string): { email: string; iatMs?: number; expMs?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.email === "string" && parsed.email.includes("@")) {
        return {
          email: parsed.email.toLowerCase().trim(),
          iatMs: typeof parsed.iatMs === "number" ? parsed.iatMs : undefined,
          expMs: typeof parsed.expMs === "number" ? parsed.expMs : undefined,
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
  options?: { allowMobileHeader?: boolean }
): Promise<{ email: string | null; blocked?: AccountAccessStatus }> {
  const authHeader = req.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7).trim();
    if (token) {
      const tokenDigest = hashToken(token);
      // 1. Check L1 in-memory cache to resolve in <0.1ms
      const cached = tokenCache.get(token);
      if (cached && cached.expiresAt > Date.now()) {
        const access = await evaluateAccess(cached.email, cached.iatMs, tokenDigest);
        if (!access.allowed) {
          tokenCache.delete(token);
          return { email: null, blocked: access.blockedStatus };
        }
        return { email: cached.email };
      }

      // 1b. Check L2 Redis cache across serverless instances to avoid Auth0 /userinfo rate limits
      const redisTokenKey = `auth:bearer:${tokenDigest}`;
      try {
        const { default: redisConnection, isRedisReady } = await import("../redis");
        if (isRedisReady()) {
          const redisRaw = await redisConnection.get(redisTokenKey);
          const parsedRecord = redisRaw ? parseCachedBearerRecord(redisRaw) : null;
          if (parsedRecord) {
            if (parsedRecord.expMs && parsedRecord.expMs <= Date.now()) {
              tokenCache.delete(token);
              await redisConnection.del(redisTokenKey).catch(() => {});
            } else {
              const access = await evaluateAccess(
                parsedRecord.email,
                parsedRecord.iatMs,
                tokenDigest
              );
              if (!access.allowed) {
                tokenCache.delete(token);
                await redisConnection.del(redisTokenKey).catch(() => {});
                return { email: null, blocked: access.blockedStatus };
              }
              const boundedExp = parsedRecord.expMs
                ? Math.min(Date.now() + 900_000, parsedRecord.expMs)
                : Date.now() + 300_000;
              if (tokenCache.size >= MAX_CACHE_SIZE) {
                cleanExpiredTokens();
                if (tokenCache.size >= MAX_CACHE_SIZE) {
                  const firstKey = tokenCache.keys().next().value;
                  if (firstKey) tokenCache.delete(firstKey);
                }
              }
              tokenCache.set(token, {
                email: parsedRecord.email,
                expiresAt: boundedExp,
                iatMs: parsedRecord.iatMs,
              });
              return { email: parsedRecord.email };
            }
          }
        }
      } catch {}

      let email: string | undefined = undefined;
      let expiresAt = Date.now() + 3600000; // default 1 hour
      let tokenIatMs: number | undefined = undefined;

      try {
        // 2. Local cryptographic verification of RS256 signature using Auth0 JWKS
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

        email = (payload["https://xea.app/email"] || payload.email) as string | undefined;
        const isAppleJwt = isGenuineAppleRelay(payload.sub, email);
        if (!isAppleJwt && payload.email_verified !== true) {
          return { email: null };
        }
        if (!email && payload.sub && String(payload.sub).startsWith("apple|")) {
          const sanitizedSub = String(payload.sub)
            .replace(/^apple\|/, "")
            .replace(/[^a-zA-Z0-9._-]/g, "_");
          email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
        }
        if (payload.exp) {
          expiresAt = payload.exp * 1000;
        }
        if (typeof payload.iat === "number") {
          tokenIatMs = payload.iat * 1000;
        }
      } catch {
        // Opaque access token: proceed to Auth0 /userinfo verification
      }

      // 3. Fallback to /userinfo fetch with Abort timeout and retries
      if (!email) {
        const attempts = 3;
        for (let i = 0; i < attempts; i++) {
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 4000);

            const res = await fetch(`https://${cleanDomain}/userinfo`, {
              headers: { Authorization: `Bearer ${token}` },
              signal: controller.signal,
            });
            clearTimeout(timeoutId);

            if (res.ok) {
              const userInfo = await res.json();
              const candidateEmail = userInfo.email || userInfo["https://xea.app/email"];
              const isAppleUserInfo = isGenuineAppleRelay(userInfo.sub, candidateEmail);
              if (!isAppleUserInfo && userInfo.email_verified !== true) {
                return { email: null };
              }
              email = candidateEmail;
              if (!email && userInfo.sub && String(userInfo.sub).startsWith("apple|")) {
                const sanitizedSub = String(userInfo.sub)
                  .replace(/^apple\|/, "")
                  .replace(/[^a-zA-Z0-9._-]/g, "_");
                email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
              }
              break;
            } else if (res.status === 401 || res.status === 403) {
              break;
            }
          } catch {
            if (i < attempts - 1) {
              await new Promise((r) => setTimeout(r, 500));
            }
          }
        }
      }

      if (email) {
        const normalizedEmail = email.toLowerCase().trim();
        if (tokenCache.size >= MAX_CACHE_SIZE) {
          cleanExpiredTokens();
          if (tokenCache.size >= MAX_CACHE_SIZE) {
            const firstKey = tokenCache.keys().next().value;
            if (firstKey) tokenCache.delete(firstKey);
          }
        }
        const access = await evaluateAccess(normalizedEmail, tokenIatMs, tokenDigest);
        if (!access.allowed) {
          return { email: null, blocked: access.blockedStatus };
        }
        tokenCache.set(token, { email: normalizedEmail, expiresAt, iatMs: tokenIatMs });

        try {
          const { default: redisConnection, isRedisReady } = await import("../redis");
          if (isRedisReady()) {
            const ttlSeconds = Math.max(60, Math.min(3600, Math.floor((expiresAt - Date.now()) / 1000)));
            await redisConnection.set(
              redisTokenKey,
              JSON.stringify({ email: normalizedEmail, iatMs: tokenIatMs, expMs: expiresAt }),
              "EX",
              ttlSeconds
            );
          }
        } catch {}

        return { email: normalizedEmail };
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
      const isAppleSession = isGenuineAppleRelay(sessionSub, candidateEmail);
      const emailVerified = (session.user as Record<string, unknown>)?.email_verified;
      if (!isAppleSession && emailVerified !== true) {
        return { email: null };
      }
      resolvedCookieEmail = candidateEmail;
      const loginAt = (session.user as Record<string, unknown>)?.loginAt;
      if (typeof loginAt === "number" && Number.isFinite(loginAt)) {
        resolvedCookieLoginAt = loginAt;
      }
    }
  } catch {}

  if (!resolvedCookieEmail) {
    try {
      const sessionWithReq = await (
        auth0 as unknown as {
          getSession: (
            r?: NextRequest
          ) => Promise<{ user?: { email?: string; sub?: string; loginAt?: unknown; email_verified?: boolean } } | null>;
        }
      ).getSession(req);
      if (sessionWithReq?.user?.email) {
        const sessionSub = String(sessionWithReq.user.sub || "");
        const candidateEmail = sessionWithReq.user.email.toLowerCase().trim();
        const isAppleSession = isGenuineAppleRelay(sessionSub, candidateEmail);
        if (!isAppleSession && sessionWithReq.user.email_verified !== true) {
          return { email: null };
        }
        resolvedCookieEmail = candidateEmail;
        if (typeof sessionWithReq.user.loginAt === "number" && Number.isFinite(sessionWithReq.user.loginAt)) {
          resolvedCookieLoginAt = sessionWithReq.user.loginAt;
        }
      }
    } catch {}
  }

  if (resolvedCookieEmail) {
    const access = await evaluateAccess(resolvedCookieEmail, resolvedCookieLoginAt);
    if (!access.allowed) {
      return { email: null, blocked: access.blockedStatus };
    }
    return { email: resolvedCookieEmail };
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
      const access = await evaluateAccess(normalizedMobile);
      if (!access.allowed) {
        return { email: null, blocked: access.blockedStatus };
      }
      return { email: normalizedMobile };
    }
  }

  return { email: null };
}

function isValidAdminMutationOrigin(req: NextRequest): boolean {
  const authHeader = req.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 0) {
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
  getEmailFn: (r: NextRequest, opts?: { allowMobileHeader?: boolean }) => Promise<string | null>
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

  const email = await getEmailFn(req, { allowMobileHeader: false });
  if (!email) {
    emitSecuritySignal((mod) => mod.recordSecuritySignal("admin_unauthenticated", { req }));
    return null;
  }

  // Explicitly require email_verified !== false for admin cookie sessions
  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    try {
      const session = await auth0.getSession();
      if (session?.user && (session.user as Record<string, unknown>)?.email_verified === false) {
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

  if (!isAdminEmail(email)) {
    emitSecuritySignal((mod) => mod.recordSecuritySignal("admin_access_denied", { req, email }));
    return null;
  }

  const adminEmail = email.toLowerCase();
  emitSecuritySignal((mod) => mod.trackAdminFingerprint(adminEmail, req));
  return { email: adminEmail };
}
