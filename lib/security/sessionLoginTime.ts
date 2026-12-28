/**
 * Resolves a session's login timestamp (in epoch milliseconds) for logout revocation
 * and 24-hour absolute session expiry checks without weakening step-up authentication.
 *
 * Precedence:
 * 1. `session.user.loginAt` (set by `beforeSessionSaved` strictly from verified `auth_time`).
 * 2. `session.internal.createdAt * 1000` (server-side timestamp written by `@auth0/nextjs-auth0`
 *    into the encrypted session cookie when `/auth/callback` creates the session).
 *
 * Never use this helper for step-up auth checks (e.g. Wallet PIN reset or account deletion),
 * which must continue reading verified `auth_time` / `authTime` claims directly.
 */
export function getSessionLoginTimestampMs(
  session:
    | {
        user?: Record<string, unknown> | null;
        internal?: { createdAt?: unknown } | null;
      }
    | null
    | undefined
): number | undefined {
  const loginAtRaw = session?.user?.loginAt;
  if (typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) && loginAtRaw > 0) {
    return loginAtRaw;
  }

  const createdAtRaw = session?.internal?.createdAt;
  if (typeof createdAtRaw === "number" && Number.isFinite(createdAtRaw) && createdAtRaw > 0) {
    return Math.floor(createdAtRaw * 1000);
  }

  return undefined;
}
