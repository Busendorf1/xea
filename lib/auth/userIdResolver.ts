import redisConnection, { isRedisReady } from "../redis";
import supabaseAdmin, { supabaseReadOnly } from "../utils/dbAdmin";

export const USER_ID_REDIS_KEY_PREFIX = "auth:user_id:";
export const MAX_L1_USER_ID_ENTRIES = 10_000;
export const L1_USER_ID_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const L1_USER_ID_NEG_TTL_MS = 30 * 1000; // 30 seconds (confirmed missing row only)
export const REDIS_USER_ID_TTL_SEC = 24 * 60 * 60; // 24 hours
const MAX_BATCH_LOOKUP_SIZE = 200;
const REDIS_BATCH_GET_CONCURRENCY = 25;

const MAX_EMAIL_LENGTH = 320;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface L1UserIdEntry {
  userId: string | null;
  expiresAt: number;
}

interface InFlightLookup {
  promise: Promise<string | null>;
}

const l1UserIdCache = new Map<string, L1UserIdEntry>();
const inFlightLookups = new Map<string, InFlightLookup>();

function normalizeEmail(email: string): string {
  return String(email || "").toLowerCase().trim();
}

function isUsableEmail(normalized: string): boolean {
  return (
    normalized.length > 0 &&
    normalized.length <= MAX_EMAIL_LENGTH &&
    normalized.includes("@") &&
    !/\s/.test(normalized)
  );
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function getUserIdRedisKey(email: string): string {
  return `${USER_ID_REDIS_KEY_PREFIX}${normalizeEmail(email)}`;
}

function getL1Entry(cleanEmail: string): { hit: boolean; userId: string | null } {
  const entry = l1UserIdCache.get(cleanEmail);
  if (!entry) return { hit: false, userId: null };
  if (entry.expiresAt <= Date.now()) {
    l1UserIdCache.delete(cleanEmail);
    return { hit: false, userId: null };
  }
  return { hit: true, userId: entry.userId };
}

function setL1Entry(cleanEmail: string, userId: string | null, ttlMs: number): void {
  if (!cleanEmail || ttlMs <= 0) return;
  const expiresAt = Date.now() + ttlMs;

  if (l1UserIdCache.has(cleanEmail)) {
    // Preserve strict FIFO insertion order when refreshing an existing entry.
    l1UserIdCache.set(cleanEmail, { userId, expiresAt });
    return;
  }

  if (l1UserIdCache.size >= MAX_L1_USER_ID_ENTRIES) {
    const now = Date.now();
    for (const [key, entry] of l1UserIdCache.entries()) {
      if (entry.expiresAt <= now) {
        l1UserIdCache.delete(key);
      }
    }
    while (l1UserIdCache.size >= MAX_L1_USER_ID_ENTRIES) {
      const oldestKey = l1UserIdCache.keys().next().value;
      if (oldestKey === undefined) break;
      l1UserIdCache.delete(oldestKey);
    }
  }

  l1UserIdCache.set(cleanEmail, { userId, expiresAt });
}

function writeRedisUserId(cleanEmail: string, userId: string): void {
  if (!isRedisReady()) return;
  try {
    const key = `${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`;
    redisConnection.set(key, userId, "EX", REDIS_USER_ID_TTL_SEC).catch(() => {});
  } catch {
    // Non-fatal: fire-and-forget cache write must never throw into callers.
  }
}

async function readRedisUserId(cleanEmail: string): Promise<string | null> {
  if (!isRedisReady()) return null;
  try {
    const key = `${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`;
    const raw = await redisConnection.get(key);
    return normalizeUuid(raw);
  } catch {
    return null;
  }
}

/**
 * Warms L1 and Redis L2 immediately when an auth/profile caller already holds `users.id`.
 */
export function primeUserIdCache(email: string, userId: string): void {
  const cleanEmail = normalizeEmail(email);
  const cleanUuid = normalizeUuid(userId);
  if (!isUsableEmail(cleanEmail) || !cleanUuid) return;

  // Drop any in-flight miss lookup so it cannot overwrite the primed UUID on completion.
  inFlightLookups.delete(cleanEmail);
  setL1Entry(cleanEmail, cleanUuid, L1_USER_ID_TTL_MS);
  writeRedisUserId(cleanEmail, cleanUuid);
}

/**
 * Evicts a user's cached UUID from L1 and Redis L2 (for account deletion or email change).
 */
export async function evictUserIdCache(email: string): Promise<void> {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return;

  inFlightLookups.delete(cleanEmail);
  l1UserIdCache.delete(cleanEmail);

  if (isRedisReady()) {
    try {
      await redisConnection.del(`${USER_ID_REDIS_KEY_PREFIX}${cleanEmail}`);
    } catch {
      // Non-fatal: Redis L2 TTL will still expire stale mappings if Redis is unreachable.
    }
  }
}

/**
 * Clears the process-local L1 UUID cache (useful in tests or emergency memory relief).
 */
export function clearUserIdL1Cache(): void {
  l1UserIdCache.clear();
  inFlightLookups.clear();
}

async function queryUsersByEmail(
  cleanEmail: string,
  preferPrimary: boolean
): Promise<{ data: unknown; error: unknown; fromPrimary: boolean }> {
  const hasReplica = Boolean(supabaseReadOnly && supabaseReadOnly !== supabaseAdmin);
  const runQuery = (client: typeof supabaseAdmin) =>
    client
      .from("users")
      .select("id")
      .not("email", "is", null)
      .neq("email", "")
      .eq("email", cleanEmail)
      .order("id", { ascending: true })
      .limit(1);

  if (preferPrimary || !hasReplica) {
    const res = await runQuery(supabaseAdmin);
    return { data: res?.data, error: res?.error ?? null, fromPrimary: true };
  }

  try {
    const replicaRes = await runQuery(supabaseReadOnly);
    if (!replicaRes?.error && Array.isArray(replicaRes?.data)) {
      return { data: replicaRes.data, error: null, fromPrimary: false };
    }
  } catch {
    // Replica error/timeout: fall back once to primary below.
  }

  const primaryRes = await runQuery(supabaseAdmin);
  return { data: primaryRes?.data, error: primaryRes?.error ?? null, fromPrimary: true };
}

async function queryUsersByEmailsChunk(
  chunk: string[]
): Promise<{ data: unknown; error: unknown; fromPrimary: boolean }> {
  const hasReplica = Boolean(supabaseReadOnly && supabaseReadOnly !== supabaseAdmin);
  const runQuery = (client: typeof supabaseAdmin) =>
    client
      .from("users")
      .select("id, email")
      .not("email", "is", null)
      .neq("email", "")
      .in("email", chunk);

  if (!hasReplica) {
    const res = await runQuery(supabaseAdmin);
    return { data: res?.data, error: res?.error ?? null, fromPrimary: true };
  }

  try {
    const replicaRes = await runQuery(supabaseReadOnly);
    if (!replicaRes?.error && Array.isArray(replicaRes?.data)) {
      return { data: replicaRes.data, error: null, fromPrimary: false };
    }
  } catch {
    // Replica error/timeout: fall back once to primary below.
  }

  const primaryRes = await runQuery(supabaseAdmin);
  return { data: primaryRes?.data, error: primaryRes?.error ?? null, fromPrimary: true };
}

/**
 * Resolves `public.users.id` (UUID) for an email using L1 FIFO cache -> Redis L2 -> DB.
 * Uses single-flight deduplication and never poisons caches on transient DB errors.
 * `skipCache: true` performs a direct primary DB read without reading or writing cache.
 */
export async function resolveUserIdByEmail(
  email: string,
  options?: { skipCache?: boolean }
): Promise<string | null> {
  const cleanEmail = normalizeEmail(email);
  if (!isUsableEmail(cleanEmail)) return null;

  const skipCache = Boolean(options?.skipCache);
  if (!skipCache) {
    const l1 = getL1Entry(cleanEmail);
    if (l1.hit) return l1.userId;

    const existingFlight = inFlightLookups.get(cleanEmail);
    if (existingFlight) return existingFlight.promise;
  }

  const flight: InFlightLookup = { promise: Promise.resolve(null) };
  const lookupPromise = (async (): Promise<string | null> => {
    try {
      if (!skipCache) {
        const l2UserId = await readRedisUserId(cleanEmail);
        if (l2UserId) {
          if (inFlightLookups.get(cleanEmail) === flight) {
            setL1Entry(cleanEmail, l2UserId, L1_USER_ID_TTL_MS);
          }
          return l2UserId;
        }
      }

      const { data, error, fromPrimary } = await queryUsersByEmail(cleanEmail, skipCache);
      if (error || !Array.isArray(data)) {
        // Never poison L1 or Redis L2 on transient DB errors or malformed non-array responses.
        return null;
      }

      if (data.length === 0) {
        // Confirmed missing row on primary (no error): brief L1 negative cache only.
        // Skip negative caching on read-replica misses to avoid hiding fresh signups during lag.
        if (!skipCache && fromPrimary && inFlightLookups.get(cleanEmail) === flight) {
          setL1Entry(cleanEmail, null, L1_USER_ID_NEG_TTL_MS);
        }
        return null;
      }

      const resolvedUuid = normalizeUuid((data[0] as { id?: unknown } | null)?.id);
      if (!resolvedUuid) {
        return null;
      }

      // Only write cache for normal (non-skipCache) flights that have not been primed/evicted mid-flight.
      if (!skipCache && inFlightLookups.get(cleanEmail) === flight) {
        setL1Entry(cleanEmail, resolvedUuid, L1_USER_ID_TTL_MS);
        writeRedisUserId(cleanEmail, resolvedUuid);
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

/**
 * Bounded batch email -> UUID lookup.
 * Checks L1, then Redis L2 with Redis Cluster-safe single-key GETs, then bounded `.in(...)` DB chunks.
 * Registers per-email single-flight tokens for chunk queries to prevent stale cache overwrites.
 */
export async function resolveUserIdsByEmails(emails: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!Array.isArray(emails) || emails.length === 0) return result;

  const uniqueEmails = new Set<string>();
  for (const raw of emails) {
    const clean = normalizeEmail(raw);
    if (isUsableEmail(clean)) {
      uniqueEmails.add(clean);
    }
  }
  if (uniqueEmails.size === 0) return result;

  const l1Misses: string[] = [];
  for (const cleanEmail of uniqueEmails) {
    const l1 = getL1Entry(cleanEmail);
    if (l1.hit) {
      if (l1.userId) result.set(cleanEmail, l1.userId);
    } else {
      l1Misses.push(cleanEmail);
    }
  }
  if (l1Misses.length === 0) return result;

  let l2Misses: string[] = l1Misses;
  if (isRedisReady()) {
    l2Misses = [];
    for (let i = 0; i < l1Misses.length; i += REDIS_BATCH_GET_CONCURRENCY) {
      const slice = l1Misses.slice(i, i + REDIS_BATCH_GET_CONCURRENCY);
      const values = await Promise.all(slice.map((e) => readRedisUserId(e)));
      for (let j = 0; j < slice.length; j++) {
        const cleanEmail = slice[j];
        const l2UserId = values[j];
        if (l2UserId) {
          if (!inFlightLookups.has(cleanEmail)) {
            setL1Entry(cleanEmail, l2UserId, L1_USER_ID_TTL_MS);
          }
          result.set(cleanEmail, l2UserId);
        } else {
          l2Misses.push(cleanEmail);
        }
      }
    }
  }
  if (l2Misses.length === 0) return result;

  for (let i = 0; i < l2Misses.length; i += MAX_BATCH_LOOKUP_SIZE) {
    const chunk = l2Misses.slice(i, i + MAX_BATCH_LOOKUP_SIZE);
    const chunkFlights = new Map<
      string,
      { flight: InFlightLookup; resolve: (val: string | null) => void }
    >();
    for (const cleanEmail of chunk) {
      if (!inFlightLookups.has(cleanEmail)) {
        let resolveFlight!: (val: string | null) => void;
        const promise = new Promise<string | null>((resolve) => {
          resolveFlight = resolve;
        });
        const flight: InFlightLookup = { promise };
        inFlightLookups.set(cleanEmail, flight);
        chunkFlights.set(cleanEmail, { flight, resolve: resolveFlight });
      }
    }

    const resolvedForFlights = new Map<string, string>();
    try {
      const { data, error, fromPrimary } = await queryUsersByEmailsChunk(chunk);
      if (error || !Array.isArray(data)) {
        // Never poison L1 or Redis L2 for this chunk on transient DB errors or malformed responses.
        continue;
      }

      const seenInChunk = new Set<string>();
      for (const row of data) {
        const rowEmail = normalizeEmail((row as { email?: unknown } | null)?.email as string);
        if (!isUsableEmail(rowEmail)) continue;
        // Mark row as seen before UUID validation so malformed IDs are never negative-cached.
        seenInChunk.add(rowEmail);

        const rowUuid = normalizeUuid((row as { id?: unknown } | null)?.id);
        if (!rowUuid) continue;

        result.set(rowEmail, rowUuid);
        resolvedForFlights.set(rowEmail, rowUuid);

        const owned = chunkFlights.get(rowEmail);
        if (owned && inFlightLookups.get(rowEmail) === owned.flight) {
          setL1Entry(rowEmail, rowUuid, L1_USER_ID_TTL_MS);
          writeRedisUserId(rowEmail, rowUuid);
        }
      }

      if (fromPrimary) {
        for (const missingEmail of chunk) {
          if (!seenInChunk.has(missingEmail)) {
            const owned = chunkFlights.get(missingEmail);
            if (owned && inFlightLookups.get(missingEmail) === owned.flight) {
              setL1Entry(missingEmail, null, L1_USER_ID_NEG_TTL_MS);
            }
          }
        }
      }
    } catch {
      // Transient failure on this chunk: skip caching and continue remaining chunks.
    } finally {
      for (const [cleanEmail, owned] of chunkFlights.entries()) {
        if (inFlightLookups.get(cleanEmail) === owned.flight) {
          inFlightLookups.delete(cleanEmail);
        }
        owned.resolve(resolvedForFlights.get(cleanEmail) ?? null);
      }
    }
  }

  return result;
}
