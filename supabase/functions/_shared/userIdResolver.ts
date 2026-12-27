// supabase/functions/_shared/userIdResolver.ts
// Shared Edge email -> UUID (`public.users.id`) resolver with Web <-> Edge Redis L2 parity.

import { delEdgeRedisKeys, upstashPipeline } from "./rateLimit.ts";

export const USER_ID_REDIS_KEY_PREFIX = "auth:user_id:";
export const MAX_EDGE_L1_USER_ID_ENTRIES = 5000;
export const EDGE_L1_USER_ID_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const EDGE_L1_USER_ID_NEG_TTL_MS = 30 * 1000; // 30 seconds (confirmed missing row only)
export const EDGE_REDIS_USER_ID_TTL_SEC = 24 * 60 * 60; // 24 hours

const MAX_EDGE_EMAIL_LENGTH = 320;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EdgeL1UserIdEntry {
  userId: string | null;
  expiresAt: number;
}

interface EdgeQueryResult {
  data: Array<{ id?: unknown }> | null;
  error: unknown;
}

interface EdgeUsersQueryBuilder {
  select(columns: string): EdgeUsersQueryBuilder;
  not(column: string, operator: string, value: unknown): EdgeUsersQueryBuilder;
  neq(column: string, value: unknown): EdgeUsersQueryBuilder;
  eq(column: string, value: unknown): EdgeUsersQueryBuilder;
  order(column: string, options: { ascending: boolean }): EdgeUsersQueryBuilder;
  limit(count: number): Promise<EdgeQueryResult>;
}

export interface EdgeSupabaseUsersClient {
  from(table: string): EdgeUsersQueryBuilder;
}

interface EdgeInFlightLookup {
  promise: Promise<string | null>;
}

const l1UserIdCache = new Map<string, EdgeL1UserIdEntry>();
const inFlightLookups = new Map<string, EdgeInFlightLookup>();

function normalizeEmailEdge(email: string): string {
  return String(email || "").toLowerCase().trim();
}

function isUsableEmailEdge(normalized: string): boolean {
  return (
    normalized.length > 0 &&
    normalized.length <= MAX_EDGE_EMAIL_LENGTH &&
    normalized.includes("@") &&
    !/\s/.test(normalized)
  );
}

function normalizeUuidEdge(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function getUserIdRedisKeyEdge(email: string): string {
  return `${USER_ID_REDIS_KEY_PREFIX}${normalizeEmailEdge(email)}`;
}

function getL1EntryEdge(cleanEmail: string): { hit: boolean; userId: string | null } {
  const entry = l1UserIdCache.get(cleanEmail);
  if (!entry) return { hit: false, userId: null };
  if (entry.expiresAt <= Date.now()) {
    l1UserIdCache.delete(cleanEmail);
    return { hit: false, userId: null };
  }
  return { hit: true, userId: entry.userId };
}

function setL1EntryEdge(cleanEmail: string, userId: string | null, ttlMs: number): void {
  if (!cleanEmail || ttlMs <= 0) return;
  const expiresAt = Date.now() + ttlMs;

  if (l1UserIdCache.has(cleanEmail)) {
    // Preserve strict FIFO insertion order when refreshing an existing entry.
    l1UserIdCache.set(cleanEmail, { userId, expiresAt });
    return;
  }

  if (l1UserIdCache.size >= MAX_EDGE_L1_USER_ID_ENTRIES) {
    const now = Date.now();
    for (const [key, entry] of l1UserIdCache.entries()) {
      if (entry.expiresAt <= now) {
        l1UserIdCache.delete(key);
      }
    }
    while (l1UserIdCache.size >= MAX_EDGE_L1_USER_ID_ENTRIES) {
      const oldestKey = l1UserIdCache.keys().next().value;
      if (oldestKey === undefined) break;
      l1UserIdCache.delete(oldestKey);
    }
  }

  l1UserIdCache.set(cleanEmail, { userId, expiresAt });
}

function writeRedisUserIdEdge(cleanEmail: string, userId: string): void {
  try {
    const key = `${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`;
    upstashPipeline([["SET", key, userId, "EX", EDGE_REDIS_USER_ID_TTL_SEC]], 1200).catch(() => null);
  } catch {
    // Non-fatal: fire-and-forget cache write must never throw into callers.
  }
}

async function readRedisUserIdEdge(cleanEmail: string): Promise<string | null> {
  const key = `${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`;
  const results = await upstashPipeline([["GET", key]], 1200);
  if (!results || results.length === 0 || results[0]?.error) {
    return null;
  }
  return normalizeUuidEdge(results[0]?.result);
}

/**
 * Warms Edge L1 and shared Redis L2 immediately when caller already holds `users.id`.
 */
export function primeUserIdCacheEdge(email: string, userId: string): void {
  const cleanEmail = normalizeEmailEdge(email);
  const cleanUuid = normalizeUuidEdge(userId);
  if (!isUsableEmailEdge(cleanEmail) || !cleanUuid) return;

  inFlightLookups.delete(cleanEmail);
  setL1EntryEdge(cleanEmail, cleanUuid, EDGE_L1_USER_ID_TTL_MS);
  writeRedisUserIdEdge(cleanEmail, cleanUuid);
}

/**
 * Evicts a user's cached UUID from Edge L1 and shared Redis L2.
 */
export async function evictUserIdCacheEdge(email: string): Promise<void> {
  const cleanEmail = normalizeEmailEdge(email);
  if (!cleanEmail) return;

  inFlightLookups.delete(cleanEmail);
  l1UserIdCache.delete(cleanEmail);

  try {
    await delEdgeRedisKeys([`${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`]);
  } catch {
    // Non-fatal: Redis L2 TTL will still expire stale mappings if Upstash is unreachable.
  }
}

/**
 * Clears the isolate-local Edge L1 UUID cache (useful in tests).
 */
export function clearUserIdL1CacheEdge(): void {
  l1UserIdCache.clear();
  inFlightLookups.clear();
}

/**
 * Resolves `public.users.id` (UUID) on Edge Functions using L1 FIFO -> shared Upstash L2 -> DB.
 * Uses the exact same Redis key (`auth:user_id:<normalizedEmail>`) as Web `lib/auth/userIdResolver.ts`,
 * coalesces concurrent misses with single-flight dedup, and never poisons caches on DB errors.
 */
export async function resolveUserIdByEmailEdge(
  supabase: EdgeSupabaseUsersClient,
  email: string,
  options?: { skipCache?: boolean },
): Promise<string | null> {
  const cleanEmail = normalizeEmailEdge(email);
  if (!isUsableEmailEdge(cleanEmail)) return null;

  const skipCache = Boolean(options?.skipCache);
  if (!skipCache) {
    const l1 = getL1EntryEdge(cleanEmail);
    if (l1.hit) return l1.userId;

    const existingFlight = inFlightLookups.get(cleanEmail);
    if (existingFlight) return existingFlight.promise;
  }

  const flight: EdgeInFlightLookup = { promise: Promise.resolve(null) };
  const lookupPromise = (async (): Promise<string | null> => {
    try {
      if (!skipCache) {
        const l2UserId = await readRedisUserIdEdge(cleanEmail);
        if (l2UserId) {
          if (inFlightLookups.get(cleanEmail) === flight) {
            setL1EntryEdge(cleanEmail, l2UserId, EDGE_L1_USER_ID_TTL_MS);
          }
          return l2UserId;
        }
      }

      const { data, error } = await supabase
        .from("users")
        .select("id")
        .not("email", "is", null)
        .neq("email", "")
        .eq("email", cleanEmail)
        .order("id", { ascending: true })
        .limit(1);

      if (error || !Array.isArray(data)) {
        // Never poison L1 or Redis L2 on transient DB errors or malformed non-array responses.
        return null;
      }

      if (data.length === 0) {
        if (!skipCache && inFlightLookups.get(cleanEmail) === flight) {
          setL1EntryEdge(cleanEmail, null, EDGE_L1_USER_ID_NEG_TTL_MS);
        }
        return null;
      }

      const resolvedUuid = normalizeUuidEdge(data[0]?.id);
      if (!resolvedUuid) {
        return null;
      }

      // Only populate cache for normal (non-skipCache) flights not invalidated mid-flight.
      if (!skipCache && inFlightLookups.get(cleanEmail) === flight) {
        setL1EntryEdge(cleanEmail, resolvedUuid, EDGE_L1_USER_ID_TTL_MS);
        writeRedisUserIdEdge(cleanEmail, resolvedUuid);
      }
      return resolvedUuid;
    } catch {
      // Never poison L1 or Redis L2 on unexpected exceptions.
      return null;
    } finally {
      if (!skipCache && inFlightLookups.get(cleanEmail) === flight) {
        inFlightLookups.delete(cleanEmail);
      }
    }
  })();

  flight.promise = lookupPromise;
  if (!skipCache) {
    inFlightLookups.set(cleanEmail, flight);
  }

  return lookupPromise;
}
