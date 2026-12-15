import { NextRequest } from "next/server";
import { isAdminEmail } from "./adminHelper";
import {
  MAX_CACHE_SIZE,
  resolveAuthenticatedEmailCore,
  tokenCache,
  verifyAdminUserCore,
  type AccountAccessStatus,
} from "./auth/bearerAndAdminVerifier";

export type { AccountAccessStatus };
export { isAdminEmail };

const auth0Domain = process.env.AUTH0_DOMAIN || process.env.AUTH0_ISSUER_BASE_URL || "auth.paayh.com";
const cleanDomain = auth0Domain.replace(/^https?:\/\//, "").replace(/\/+$/, "");

const AUTH_STATUS_L1_TTL_MS = 60_000; // 60s L1 negative/positive auth status cache
const AUTH_STATUS_REDIS_TTL_S = 300; // 5m L2 Redis cache (explicitly invalidated on block/unblock/ban/deactivation)
const TOKEN_REVOCATION_L1_TTL_MS = 10_000; // 10s bounded L1 negative cache for token revocation checks
const authStatusCache = new Map<string, { status: AccountAccessStatus; expiresAt: number }>();
const tokenRevocationNegCache = new Map<string, number>();

const PERMANENT_BAN_REASONS = new Set(["admin_perm_banned", "perm_banned"]);

export function formatAccountBlockedMessage(params: {
  blockType: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
}): string {
  const cleanReason = params.reason ? String(params.reason).trim() : "";
  const reasonSuffix = cleanReason ? ` Reason: ${cleanReason}` : "";
  if (params.blockType === "temporary") {
    let untilLabel = "";
    if (params.blockedUntil) {
      const d = new Date(params.blockedUntil);
      if (!Number.isNaN(d.getTime())) {
        untilLabel = ` until ${d.toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        })}`;
      }
    }
    return `Your account has been temporarily blocked${untilLabel} and cannot access Paayh right now.${reasonSuffix}`;
  }
  return `Your account has been permanently blocked from accessing Paayh.${reasonSuffix}`;
}

function setL1AuthStatus(cleanEmail: string, status: AccountAccessStatus) {
  if (authStatusCache.size >= MAX_CACHE_SIZE) {
    const oldest = authStatusCache.keys().next().value;
    if (oldest) authStatusCache.delete(oldest);
  }
  authStatusCache.set(cleanEmail, {
    status,
    expiresAt: Date.now() + AUTH_STATUS_L1_TTL_MS,
  });
}

function setL1TokenRevocationNegCache(negKey: string, now: number) {
  if (tokenRevocationNegCache.has(negKey)) {
    tokenRevocationNegCache.delete(negKey);
  } else if (tokenRevocationNegCache.size >= MAX_CACHE_SIZE) {
    const oldest = tokenRevocationNegCache.keys().next().value;
    if (oldest) tokenRevocationNegCache.delete(oldest);
  }
  tokenRevocationNegCache.set(negKey, now + TOKEN_REVOCATION_L1_TTL_MS);
}

export function revokeUserTokensLocally(email: string) {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return;
  authStatusCache.delete(cleanEmail);
  const negPrefix = `${cleanEmail}|`;
  for (const k of tokenRevocationNegCache.keys()) {
    if (k.startsWith(negPrefix)) {
      tokenRevocationNegCache.delete(k);
    }
  }
  for (const [tok, val] of tokenCache.entries()) {
    if (val.email === cleanEmail) {
      tokenCache.delete(tok);
    }
  }
}

export async function invalidateAuthStatusCache(email: string): Promise<void> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return;
  revokeUserTokensLocally(cleanEmail);
  try {
    const { default: redisConnection, isRedisReady } = await import("./redis");
    if (isRedisReady()) {
      await redisConnection.del(`auth:status:${cleanEmail}`).catch(() => {});
    }
  } catch {}
}

/**
 * Resolves account access state (`active` | `temp_blocked` | `perm_banned` | `deactivated`)
 * with L1 (60s) + L2 Redis (5m) negative caching so 99%+ of active requests incur 0 DB reads.
 */
export async function getAccountAccessStatus(email: string): Promise<AccountAccessStatus> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { state: "active", blocked: false };

  const now = Date.now();

  // 1. Check L1 in-memory cache (<0.05ms)
  const l1 = authStatusCache.get(cleanEmail);
  if (l1 && l1.expiresAt > now) {
    if (l1.status.state === "temp_blocked" && l1.status.blockedUntil) {
      const untilMs = new Date(l1.status.blockedUntil).getTime();
      if (!Number.isNaN(untilMs) && untilMs <= now) {
        authStatusCache.delete(cleanEmail);
      } else {
        return l1.status;
      }
    } else {
      return l1.status;
    }
  }

  // 2. Check L2 Redis cache (single fast check across instances)
  try {
    const { default: redisConnection, isRedisReady } = await import("./redis");
    if (isRedisReady()) {
      const [isBanned, isDeactivated, cachedStatusRaw] = await Promise.all([
        redisConnection.get(`perm_banned:${cleanEmail}`),
        redisConnection.get(`deactivated:${cleanEmail}`),
        redisConnection.get(`auth:status:${cleanEmail}`),
      ]);

      if (cachedStatusRaw) {
        try {
          const parsed = JSON.parse(cachedStatusRaw) as AccountAccessStatus;
          if (parsed && parsed.state) {
            if (parsed.state === "temp_blocked" && parsed.blockedUntil) {
              const untilMs = new Date(parsed.blockedUntil).getTime();
              if (!Number.isNaN(untilMs) && untilMs <= now) {
                await redisConnection.del(`auth:status:${cleanEmail}`).catch(() => {});
              } else {
                setL1AuthStatus(cleanEmail, parsed);
                return parsed;
              }
            } else if (parsed.state === "active" && !isBanned && !isDeactivated) {
              setL1AuthStatus(cleanEmail, parsed);
              return parsed;
            } else if (parsed.state !== "active") {
              setL1AuthStatus(cleanEmail, parsed);
              return parsed;
            }
          }
        } catch {}
      }

      if (isBanned) {
        const st: AccountAccessStatus = {
          state: "perm_banned",
          blocked: true,
          blockType: "permanent",
          blockedUntil: null,
          reason: null,
          message: formatAccountBlockedMessage({ blockType: "permanent" }),
        };
        setL1AuthStatus(cleanEmail, st);
        return st;
      }

      if (isDeactivated) {
        const st: AccountAccessStatus = { state: "deactivated", blocked: false };
        setL1AuthStatus(cleanEmail, st);
        return st;
      }
    }
  } catch {}

  // 3. Cache miss -> single parallel DB lookup
  try {
    const { default: supabaseAdmin } = await import("./utils/dbAdmin");
    const [{ data: deact }, { data: userRow }] = await Promise.all([
      supabaseAdmin
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
      supabaseAdmin
        .from("users")
        .select("id, ad_account_status, suspended_until, ad_ban_reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

    const deactReason = String((deact as any)?.reason || "").toLowerCase().trim();
    const userStatus = String((userRow as any)?.ad_account_status || "").toLowerCase().trim();
    const banReason = (userRow as any)?.ad_ban_reason
      ? String((userRow as any).ad_ban_reason).trim()
      : null;

    let resolved: AccountAccessStatus = { state: "active", blocked: false };

    if (PERMANENT_BAN_REASONS.has(deactReason) || userStatus === "perm_banned" || userStatus === "banned") {
      resolved = {
        state: "perm_banned",
        blocked: true,
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason,
        message: formatAccountBlockedMessage({ blockType: "permanent", reason: banReason }),
      };
    } else if (userStatus === "temp_blocked" || userStatus === "suspended") {
      const rawUntil = (userRow as any)?.suspended_until || null;
      const untilMs = rawUntil ? new Date(rawUntil).getTime() : NaN;
      if (Number.isFinite(untilMs) && untilMs <= now) {
        if ((userRow as any)?.id) {
          supabaseAdmin
            .from("users")
            .update({ ad_account_status: "active", suspended_until: null, ad_ban_reason: null })
            .eq("id", (userRow as any).id)
            .then(() => {}, () => {});
        }
        resolved = { state: "active", blocked: false };
      } else {
        resolved = {
          state: "temp_blocked",
          blocked: true,
          blockType: "temporary",
          blockedUntil: rawUntil,
          reason: banReason,
          message: formatAccountBlockedMessage({
            blockType: "temporary",
            blockedUntil: rawUntil,
            reason: banReason,
          }),
        };
      }
    } else if (deact || userStatus === "deactivated") {
      resolved = { state: "deactivated", blocked: false };
    }

    setL1AuthStatus(cleanEmail, resolved);
    try {
      const { default: redisConnection, isRedisReady } = await import("./redis");
      if (isRedisReady()) {
        await redisConnection
          .set(`auth:status:${cleanEmail}`, JSON.stringify(resolved), "EX", AUTH_STATUS_REDIS_TTL_S)
          .catch(() => {});
        if (resolved.state === "perm_banned") {
          await redisConnection.set(`perm_banned:${cleanEmail}`, "1", "EX", 315360000).catch(() => {});
        }
      }
    } catch {}

    return resolved;
  } catch {
    if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return {
        state: "temp_blocked",
        blocked: true,
        blockType: "temporary",
        blockedUntil: null,
        reason: "Account verification temporarily unavailable.",
        message: "Account verification is temporarily unavailable. Please try again shortly.",
      };
    }
    return { state: "active", blocked: false };
  }
}

export async function isSessionRevokedByLogout(
  email: string,
  loginAtMs?: number
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return true;
  try {
    const { default: redisConnection, isRedisReady } = await import("./redis");
    if (!isRedisReady()) return false;
    const rawRevoked = await redisConnection.get(`revoked_before:${cleanEmail}`).catch(() => null);
    const revokedBeforeMs = rawRevoked ? Number(rawRevoked) : 0;
    if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
      if (!loginAtMs || !Number.isFinite(loginAtMs) || loginAtMs < revokedBeforeMs) {
        return true;
      }
    }
  } catch {}
  return false;
}

export async function isEmailPermanentlyBanned(email: string): Promise<boolean> {
  const st = await getAccountAccessStatus(email);
  return st.state === "perm_banned";
}

export async function clearSelfDeactivationForRejoin(
  email: string
): Promise<{ allowed: boolean; permanentlyBanned: boolean }> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { allowed: false, permanentlyBanned: false };

  if (await isEmailPermanentlyBanned(cleanEmail)) {
    return { allowed: false, permanentlyBanned: true };
  }

  try {
    const { default: redisConnection, isRedisReady } = await import("./redis");
    if (isRedisReady()) {
      await redisConnection.del(`deactivated:${cleanEmail}`).catch(() => {});
    }
  } catch {}

  try {
    const { default: supabaseAdmin } = await import("./utils/dbAdmin");
    await supabaseAdmin
      .from("deactivated_users")
      .delete()
      .eq("email", cleanEmail);

    const { data: leftoverUser } = await supabaseAdmin
      .from("users")
      .select("id, ad_account_status")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (leftoverUser && leftoverUser.ad_account_status === "deactivated") {
      const { error: delErr } = await supabaseAdmin
        .from("users")
        .delete()
        .eq("id", leftoverUser.id);

      if (delErr) {
        const ts = Date.now();
        await supabaseAdmin
          .from("users")
          .update({
            ad_account_status: "active",
            has_updated_profile: false,
            country: "PLACEHOLDER",
            state: "PLACEHOLDER",
            location: "PLACEHOLDER",
            phone: `PLACEHOLDER_PHONE_${ts}`,
            passphrase: `PLACEHOLDER_PASS_${ts}`,
            balance: 0,
            monetized: "false",
            monetization_clicks: 0,
            is_agent: false,
            referred_by: null,
          })
          .eq("id", leftoverUser.id);
      }
    }
  } catch {}

  await invalidateAuthStatusCache(cleanEmail);

  try {
    const { invalidateCachedProfile } = await import("./utils/cache");
    await invalidateCachedProfile(cleanEmail).catch(() => {});
  } catch {}

  return { allowed: true, permanentlyBanned: false };
}

async function evaluateBearerOrSessionAccess(
  email: string,
  iatMs?: number,
  tokenDigest?: string
): Promise<{ allowed: boolean; blockedStatus?: AccountAccessStatus }> {
  const cleanEmail = email.toLowerCase().trim();
  const now = Date.now();
  const negKey = `${cleanEmail}|${tokenDigest || ""}|${iatMs || 0}`;
  const revNegExp = tokenRevocationNegCache.get(negKey);
  const hasRevNegHit = Boolean(revNegExp && revNegExp > now);

  let status: AccountAccessStatus | null = null;
  const l1Status = authStatusCache.get(cleanEmail);
  if (l1Status && l1Status.expiresAt > now) {
    if (l1Status.status.state === "temp_blocked" && l1Status.status.blockedUntil) {
      const untilMs = new Date(l1Status.status.blockedUntil).getTime();
      if (!Number.isNaN(untilMs) && untilMs <= now) {
        authStatusCache.delete(cleanEmail);
      } else {
        status = l1Status.status;
      }
    } else {
      status = l1Status.status;
    }
  }

  // Pipeline revoked_before + auth:revoked_token + auth:status (+ perm_banned/deactivated) in 1 Redis RTT
  if (!hasRevNegHit || !status) {
    try {
      const { default: redisConnection, isRedisReady } = await import("./redis");
      if (isRedisReady()) {
        const readKeys: Array<{ field: string; key: string }> = [];
        if (!hasRevNegHit) {
          // Always check revoked_before (even for opaque tokens lacking iatMs) so web logout invalidates stolen opaque tokens
          readKeys.push({ field: "revokedBefore", key: `revoked_before:${cleanEmail}` });
          if (tokenDigest) readKeys.push({ field: "revokedToken", key: `auth:revoked_token:${tokenDigest}` });
        }
        if (!status) {
          readKeys.push({ field: "authStatus", key: `auth:status:${cleanEmail}` });
          readKeys.push({ field: "permBanned", key: `perm_banned:${cleanEmail}` });
          readKeys.push({ field: "deactivated", key: `deactivated:${cleanEmail}` });
        }

        const results: Record<string, string | null> = {};
        if (readKeys.length > 0) {
          if (typeof (redisConnection as any).pipeline === "function") {
            const pipe = (redisConnection as any).pipeline();
            for (const item of readKeys) {
              pipe.get(item.key);
            }
            const pipeOut = (await pipe.exec().catch(() => null)) as Array<[Error | null, string | null]> | null;
            if (Array.isArray(pipeOut)) {
              readKeys.forEach((item, idx) => {
                const tuple = pipeOut[idx];
                results[item.field] = tuple && !tuple[0] ? (tuple[1] ?? null) : null;
              });
            }
          } else {
            const vals = await Promise.all(
              readKeys.map((item) => redisConnection.get(item.key).catch(() => null))
            );
            readKeys.forEach((item, idx) => {
              results[item.field] = vals[idx] ?? null;
            });
          }
        }

        if (!hasRevNegHit) {
          if (results.revokedToken) {
            return { allowed: false };
          }
          const revokedBeforeMs = results.revokedBefore ? Number(results.revokedBefore) : 0;
          if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
            // Reject both opaque tokens and legacy cookie sessions lacking iatMs/loginAt once logout revocation is recorded
            if (!iatMs || iatMs < revokedBeforeMs) {
              return { allowed: false };
            }
          }
          setL1TokenRevocationNegCache(negKey, now);
        }

        if (!status) {
          if (results.authStatus) {
            try {
              const parsed = JSON.parse(results.authStatus) as AccountAccessStatus;
              if (parsed && parsed.state) {
                if (parsed.state === "temp_blocked" && parsed.blockedUntil) {
                  const untilMs = new Date(parsed.blockedUntil).getTime();
                  if (!Number.isNaN(untilMs) && untilMs <= now) {
                    await redisConnection.del(`auth:status:${cleanEmail}`).catch(() => {});
                  } else {
                    setL1AuthStatus(cleanEmail, parsed);
                    status = parsed;
                  }
                } else if (parsed.state === "active" && !results.permBanned && !results.deactivated) {
                  setL1AuthStatus(cleanEmail, parsed);
                  status = parsed;
                } else if (parsed.state !== "active") {
                  setL1AuthStatus(cleanEmail, parsed);
                  status = parsed;
                }
              }
            } catch {}
          }
          if (!status && results.permBanned) {
            status = {
              state: "perm_banned",
              blocked: true,
              blockType: "permanent",
              blockedUntil: null,
              reason: null,
              message: formatAccountBlockedMessage({ blockType: "permanent" }),
            };
            setL1AuthStatus(cleanEmail, status);
          } else if (!status && results.deactivated) {
            status = { state: "deactivated", blocked: false };
            setL1AuthStatus(cleanEmail, status);
          }
        }
      }
    } catch {}
  }

  if (!status) {
    status = await getAccountAccessStatus(cleanEmail);
  }

  if (status.state === "perm_banned" || status.state === "temp_blocked") {
    return { allowed: false, blockedStatus: status };
  }

  if (status.state === "deactivated") {
    if (iatMs) {
      try {
        const { default: supabaseAdmin } = await import("./utils/dbAdmin");
        const { data: deact } = await supabaseAdmin
          .from("deactivated_users")
          .select("deactivated_at, reason")
          .eq("email", cleanEmail)
          .maybeSingle();

        const reason = String((deact as any)?.reason || "").toLowerCase().trim();
        if (deact && !PERMANENT_BAN_REASONS.has(reason)) {
          const deactMs = deact.deactivated_at ? new Date(deact.deactivated_at).getTime() : 0;
          if (!Number.isNaN(deactMs) && iatMs > deactMs + 1000) {
            await clearSelfDeactivationForRejoin(cleanEmail);
            return { allowed: true };
          }
        }
      } catch {}
    }
    return { allowed: false };
  }

  return { allowed: true };
}

export async function isEmailDeactivated(email: string): Promise<boolean> {
  const status = await getAccountAccessStatus(email);
  return status.state !== "active";
}

type SecuritySignalsModule = typeof import("./security/securitySignals");

/** Lazily loads security telemetry so auth never hard-depends on it; never throws. */
function withSecuritySignals(fn: (mod: SecuritySignalsModule) => unknown): void {
  import("./security/securitySignals")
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

export async function getAuthenticatedEmailWithBlockInfo(
  req: NextRequest,
  options?: { allowMobileHeader?: boolean }
): Promise<{ email: string | null; blocked?: AccountAccessStatus }> {
  const result = await resolveAuthenticatedEmailCore(
    req,
    cleanDomain,
    evaluateBearerOrSessionAccess,
    options
  );

  try {
    if (result.email) {
      const onlineEmail = result.email;
      withSecuritySignals((mod) => mod.markUserOnline(onlineEmail));
    } else if (result.blocked) {
      const blockedState = result.blocked.state;
      withSecuritySignals((mod) =>
        mod.recordSecuritySignal("blocked_account_access", { req, detail: `state=${blockedState}` })
      );
    } else {
      const authHeader = req.headers.get("Authorization") || "";
      if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 0) {
        withSecuritySignals((mod) => mod.recordSecuritySignal("invalid_bearer_token", { req }));
      }
    }
  } catch {}

  return result;
}

export async function getAuthenticatedEmail(
  req: NextRequest,
  options?: { allowMobileHeader?: boolean }
): Promise<string | null> {
  const { email } = await getAuthenticatedEmailWithBlockInfo(req, options);
  return email;
}

export async function verifyAdminUser(req: NextRequest): Promise<{ email: string } | null> {
  return verifyAdminUserCore(req, getAuthenticatedEmail);
}
