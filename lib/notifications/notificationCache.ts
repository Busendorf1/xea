import crypto from "crypto";

/**
 * Shared L1 In-Memory & L2 Redis Notification Cache across Next.js Route Handlers.
 * Allows milestone, support, campaign, wallet, and admin notification writers to
 * immediately evict stale per-user and global announcement payloads and serve
 * conditional 304 Not Modified ETag responses.
 */

const USER_NOTIF_L1_TTL_MS = 25 * 1000;
const GLOBAL_ANN_L1_TTL_MS = 60 * 1000;
const MAX_L1_NOTIF_USERS = 3000;

export const GLOBAL_ANN_CACHE_KEY = "notifications:global_announcements:v1";
export const GLOBAL_ANN_VER_KEY = "notifications:global_announcements:ver:v1";

interface L1NotifEntry {
  data: unknown[];
  etag: string;
  version?: string;
  expiresAt: number;
}

export interface PrivateUserNotifBundle<T = unknown> {
  privateItems: T[];
  readAnnIds: string[];
  userSignupTime: number;
  isMonetized: boolean;
}

interface L1PrivateNotifEntry {
  bundle: PrivateUserNotifBundle<unknown>;
  version?: string;
  expiresAt: number;
}

const l1UserNotifCache = new Map<string, L1NotifEntry>();
const l1PrivateNotifCache = new Map<string, L1PrivateNotifEntry>();
let l1GlobalAnnCache: { data: unknown[]; version?: string; expiresAt: number } | null = null;

export function getUserNotifCacheKey(emailLower: string): string {
  return `notifications:user:${emailLower}`;
}

export function getUserPrivateNotifCacheKey(emailLower: string): string {
  return `notifications:priv:${emailLower}`;
}

export function getUserNotifVersionKey(emailLower: string): string {
  return `notifications:ver:${emailLower}`;
}

export function computeWeakEtag(payload: unknown): string {
  const hash = crypto
    .createHash("sha384")
    .update(JSON.stringify(payload ?? null))
    .digest("base64url")
    .slice(0, 16);
  return `W/"${hash}"`;
}

export function isIfNoneMatchHit(ifNoneMatchHeader: string | null, currentEtag: string): boolean {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const normCurrent = currentEtag.replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();
  const candidates = ifNoneMatchHeader.split(",").map((c) => c.trim());
  for (const cand of candidates) {
    if (!cand) continue;
    if (cand === "*") return true;
    if (cand === currentEtag) return true;
    const normCand = cand.replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();
    if (normCand && normCand === normCurrent) return true;
  }
  return false;
}

export function getL1UserNotifWithEtag<T = unknown>(
  emailLower: string,
  expectedVersion?: string
): { data: T[]; etag: string } | null {
  const clean = String(emailLower || "").toLowerCase().trim();
  if (!clean) return null;
  const hit = l1UserNotifCache.get(clean);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    l1UserNotifCache.delete(clean);
    return null;
  }
  if (expectedVersion !== undefined && hit.version !== expectedVersion) {
    l1UserNotifCache.delete(clean);
    return null;
  }
  return { data: hit.data as T[], etag: hit.etag };
}

export function getL1UserNotif<T = unknown>(
  emailLower: string,
  expectedVersion?: string
): T[] | null {
  const hit = getL1UserNotifWithEtag<T>(emailLower, expectedVersion);
  return hit ? hit.data : null;
}

export function setL1UserNotif(
  emailLower: string,
  data: unknown[],
  etag?: string,
  version?: string
): string {
  const clean = String(emailLower || "").toLowerCase().trim();
  const resolvedEtag = etag || computeWeakEtag(data);
  if (!clean) return resolvedEtag;
  if (l1UserNotifCache.size >= MAX_L1_NOTIF_USERS && !l1UserNotifCache.has(clean)) {
    const firstKey = l1UserNotifCache.keys().next().value;
    if (firstKey) l1UserNotifCache.delete(firstKey);
  }
  l1UserNotifCache.set(clean, {
    data,
    etag: resolvedEtag,
    version,
    expiresAt: Date.now() + USER_NOTIF_L1_TTL_MS,
  });
  return resolvedEtag;
}

export function invalidateL1UserNotif(emailLower: string): void {
  const clean = String(emailLower || "").toLowerCase().trim();
  if (!clean) return;
  l1UserNotifCache.delete(clean);
}

export function getL1PrivateUserNotif<T = unknown>(
  emailLower: string,
  expectedUserVer?: string
): PrivateUserNotifBundle<T> | null {
  const clean = String(emailLower || "").toLowerCase().trim();
  if (!clean) return null;
  const hit = l1PrivateNotifCache.get(clean);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    l1PrivateNotifCache.delete(clean);
    return null;
  }
  if (expectedUserVer !== undefined && hit.version !== expectedUserVer) {
    l1PrivateNotifCache.delete(clean);
    return null;
  }
  return hit.bundle as PrivateUserNotifBundle<T>;
}

export function setL1PrivateUserNotif<T = unknown>(
  emailLower: string,
  bundle: PrivateUserNotifBundle<T>,
  userVer?: string
): void {
  const clean = String(emailLower || "").toLowerCase().trim();
  if (!clean) return;
  if (l1PrivateNotifCache.size >= MAX_L1_NOTIF_USERS && !l1PrivateNotifCache.has(clean)) {
    const firstKey = l1PrivateNotifCache.keys().next().value;
    if (firstKey) l1PrivateNotifCache.delete(firstKey);
  }
  l1PrivateNotifCache.set(clean, {
    bundle: bundle as PrivateUserNotifBundle<unknown>,
    version: userVer,
    expiresAt: Date.now() + USER_NOTIF_L1_TTL_MS,
  });
}

export function invalidateL1PrivateUserNotif(emailLower: string): void {
  const clean = String(emailLower || "").toLowerCase().trim();
  if (!clean) return;
  l1PrivateNotifCache.delete(clean);
}

export function getL1GlobalAnnouncements<T = unknown>(expectedVersion?: string): T[] | null {
  if (!l1GlobalAnnCache) return null;
  if (Date.now() >= l1GlobalAnnCache.expiresAt) {
    l1GlobalAnnCache = null;
    return null;
  }
  if (expectedVersion !== undefined && l1GlobalAnnCache.version !== expectedVersion) {
    l1GlobalAnnCache = null;
    return null;
  }
  return l1GlobalAnnCache.data as T[];
}

export function setL1GlobalAnnouncements(data: unknown[], version?: string): void {
  l1GlobalAnnCache = {
    data,
    version,
    expiresAt: Date.now() + GLOBAL_ANN_L1_TTL_MS,
  };
}

export function invalidateL1GlobalAnnouncements(): void {
  l1GlobalAnnCache = null;
}

export async function invalidateUserNotificationCaches(email: string): Promise<void> {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return;
  invalidateL1UserNotif(clean);
  invalidateL1PrivateUserNotif(clean);
  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (!isRedisReady()) return;
    const ops: Promise<unknown>[] = [
      redisConnection.del(getUserNotifCacheKey(clean)),
      redisConnection.del(`notifications:${clean}`),
    ];
    if (typeof (redisConnection as any).incr === "function") {
      ops.push(redisConnection.incr(getUserNotifVersionKey(clean)));
    }
    await Promise.allSettled(ops);
  } catch {
    // Non-blocking cache invalidation
  }
}

export async function invalidateGlobalAnnouncementsCaches(): Promise<void> {
  // Only invalidate global announcements and merged ETag shortcuts; keep per-user
  // private notification caches (l1PrivateNotifCache & Redis :priv:u<ver>) warm so
  // global broadcasts never trigger a thundering herd against Postgres.
  invalidateL1GlobalAnnouncements();
  l1UserNotifCache.clear();
  try {
    const { default: redisConnection, isRedisReady } = await import("../redis");
    if (!isRedisReady()) return;
    const ops: Promise<unknown>[] = [redisConnection.del(GLOBAL_ANN_CACHE_KEY)];
    if (typeof (redisConnection as any).incr === "function") {
      ops.push(redisConnection.incr(GLOBAL_ANN_VER_KEY));
    }
    await Promise.allSettled(ops);
  } catch {
    // Non-blocking cache invalidation
  }
}
