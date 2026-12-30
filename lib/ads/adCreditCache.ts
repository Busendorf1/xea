import redisConnection, { isRedisReady } from "../redis";
import type { AdCreditReachSummary } from "./adCredits";

export const AD_CREDIT_EPOCH_KEY = "ad_credit:epoch";
export const AD_CREDIT_PROG_SEQ_KEY = "ad_credit:prog_seq";
export const AD_CREDIT_PROG_EPOCH_KEY = "ad_credit:prog_epoch";
export const AD_CREDIT_ACTIVE_PROGS_COUNT_KEY = "ad_credit:active_programs_count";
export const AD_CREDIT_CACHE_KEY_PREFIX = "ad_credit:active:";
export const AD_CREDIT_USER_VER_KEY_PREFIX = "ad_credit:ver:";

const MAX_L1_AD_CREDIT_ENTRIES = 5000;
const MAX_INFLIGHT_AD_CREDIT_READS = 2000;
const MIN_CACHE_TTL_SECONDS = 30;
const MAX_CACHE_TTL_SECONDS = 45;
const USER_VER_TTL_SECONDS = 300;
const L1_FALLBACK_TTL_MS = 15_000;
export const AD_CREDIT_PROG_STAGGER_WINDOW_MS = 30_000;

export interface CachedAdCreditPayload {
  credit: Record<string, any> | null;
  reachSummary: AdCreditReachSummary | null;
}

interface StoredAdCreditRedisEntry {
  v: string;
  p?: string;
  u?: string;
  c: Record<string, any> | null;
  r: AdCreditReachSummary | null;
  e: number;
}

interface L1AdCreditEntry {
  v: string;
  payload: CachedAdCreditPayload;
  expiresAt: number;
}

interface InFlightAdCreditEntry<T> {
  promise: Promise<T>;
  aborted: boolean;
  epochSeq: number;
}

const l1AdCreditCache = new Map<string, L1AdCreditEntry>();
const inFlightReads = new Map<string, InFlightAdCreditEntry<any>>();
let lastSeenRedisEpoch: string | null = null;
let localEpochSeq = 0;

function parseProgEpochValue(raw: unknown): { seq: string; changedAtMs: number | null; token: string } {
  if (raw === null || raw === undefined) return { seq: "0", changedAtMs: null, token: "0" };
  const s = String(raw).trim();
  if (!s) return { seq: "0", changedAtMs: null, token: "0" };
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0) {
    const seq = s.slice(0, colonIdx).trim() || "0";
    const ts = Number(s.slice(colonIdx + 1).trim());
    return {
      seq,
      changedAtMs: Number.isFinite(ts) && ts > 0 ? ts : null,
      token: seq,
    };
  }
  return { seq: s, changedAtMs: null, token: s };
}

export function getUserAdCreditStaggerMs(
  emailLower: string,
  windowMs = AD_CREDIT_PROG_STAGGER_WINDOW_MS
): number {
  let h = 2166136261;
  for (let i = 0; i < emailLower.length; i++) {
    h ^= emailLower.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return windowMs > 0 ? h % windowMs : 0;
}

export function getUserAdCreditCacheKey(email: string): string {
  return `${AD_CREDIT_CACHE_KEY_PREFIX}${email.toLowerCase().trim()}`;
}

export function getUserAdCreditVersionKey(email: string): string {
  return `${AD_CREDIT_USER_VER_KEY_PREFIX}${email.toLowerCase().trim()}`;
}

function normalizeEpoch(raw: unknown): string {
  if (raw === null || raw === undefined) return "0";
  const s = String(raw).trim();
  return s !== "" ? s : "0";
}

function isCreditExpired(credit: Record<string, any> | null | undefined, nowMs = Date.now()): boolean {
  if (!credit || typeof credit !== "object") return false;
  const rawExp = credit.expires_at;
  if (!rawExp) return false;
  const expMs = Date.parse(String(rawExp));
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function computeCacheTtlSeconds(
  credit: Record<string, any> | null | undefined,
  nowMs = Date.now()
): number {
  const jitter = Math.floor(Math.random() * (MAX_CACHE_TTL_SECONDS - MIN_CACHE_TTL_SECONDS + 1));
  const baseTtl = MIN_CACHE_TTL_SECONDS + jitter;
  if (!credit || typeof credit !== "object" || !credit.expires_at) {
    return baseTtl;
  }
  const expMs = Date.parse(String(credit.expires_at));
  if (!Number.isFinite(expMs)) return baseTtl;
  const remainingSec = Math.floor((expMs - nowMs) / 1000);
  if (remainingSec <= 0) return 0;
  return Math.min(baseTtl, remainingSec);
}

function setL1Entry(emailLower: string, epoch: string, payload: CachedAdCreditPayload, ttlMs: number): void {
  if (ttlMs <= 0) return;
  if (l1AdCreditCache.size >= MAX_L1_AD_CREDIT_ENTRIES && !l1AdCreditCache.has(emailLower)) {
    const oldest = l1AdCreditCache.keys().next().value;
    if (oldest !== undefined) l1AdCreditCache.delete(oldest);
  }
  l1AdCreditCache.delete(emailLower);
  l1AdCreditCache.set(emailLower, {
    v: epoch,
    payload,
    expiresAt: Date.now() + ttlMs,
  });
}

function parseRedisEntry(
  raw: unknown,
  expectedEpoch: string,
  expectedUserVer: string,
  expectedProg: { seq: string; changedAtMs: number | null },
  activeProgramsCount: number | null,
  emailLower: string,
  nowMs = Date.now()
): { hit: CachedAdCreditPayload | null; skipRefreshZeroPrograms: boolean } {
  if (typeof raw !== "string" || !raw) return { hit: null, skipRefreshZeroPrograms: false };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAdCreditRedisEntry>;
    if (!parsed || typeof parsed !== "object") return { hit: null, skipRefreshZeroPrograms: false };
    if (normalizeEpoch(parsed.u) !== expectedUserVer) return { hit: null, skipRefreshZeroPrograms: false };
    if (!("c" in parsed) || !("r" in parsed)) return { hit: null, skipRefreshZeroPrograms: false };
    const credit = parsed.c && typeof parsed.c === "object" ? parsed.c : null;
    if (parsed.v !== expectedEpoch) {
      // On global reset_all (`ad_credit:epoch` bump), users who held NO credit cannot gain one
      // while activeProgramsCount === 0: re-stamp in Redis with 0 Postgres queries.
      if (credit === null && activeProgramsCount === 0) {
        return { hit: { credit: null, reachSummary: null }, skipRefreshZeroPrograms: true };
      }
      return { hit: null, skipRefreshZeroPrograms: false };
    }
    if (isCreditExpired(credit, nowMs)) return { hit: null, skipRefreshZeroPrograms: false };
    const reachSummary = parsed.r && typeof parsed.r === "object" ? parsed.r : null;

    // Program epoch bumps (`issue_program` / `deactivate_program`) NEVER invalidate users
    // who already hold an active credit, and smoothly stagger `credit === null` reloads
    // across a deterministic per-user window (with a 0-DB shortcut when 0 programs are active).
    if (credit === null) {
      const entryProg = normalizeEpoch(parsed.p);
      if (entryProg !== expectedProg.seq) {
        if (activeProgramsCount === 0) {
          return { hit: { credit: null, reachSummary: null }, skipRefreshZeroPrograms: true };
        }
        if (expectedProg.changedAtMs !== null) {
          const staggerMs = getUserAdCreditStaggerMs(emailLower);
          if (nowMs < expectedProg.changedAtMs + staggerMs) {
            return { hit: { credit: null, reachSummary: null }, skipRefreshZeroPrograms: false };
          }
        }
        return { hit: null, skipRefreshZeroPrograms: false };
      }
    }

    return { hit: { credit, reachSummary }, skipRefreshZeroPrograms: false };
  } catch {
    return { hit: null, skipRefreshZeroPrograms: false };
  }
}

export interface AdCreditCacheLookupResult {
  payload: CachedAdCreditPayload;
  epoch: string;
  redisAvailable: boolean;
}

/**
 * Resolves a user's active ad credit (including negative `{ credit: null }` caching)
 * through a versioned Redis keyspace (`ad_credit:epoch` + single-key `ad_credit:active:<email>`,
 * 100% Redis Cluster CROSSSLOT-safe) with bounded L1 fallback when Redis is unavailable and
 * singleflight deduplication per isolate.
 *
 * `loader` should return `{ cacheable: true, payload }` on a successful DB read, or
 * `{ cacheable: false, value }` on missing-migration / transient DB errors so errors are never cached.
 */
export async function getOrLoadCachedUserAdCredit<E = never>(
  email: string,
  loader: () => Promise<
    | { cacheable: true; payload: CachedAdCreditPayload }
    | { cacheable: false; value: E }
  >
): Promise<
  | { fromCache: true; payload: CachedAdCreditPayload }
  | { fromCache: false; cacheable: true; payload: CachedAdCreditPayload }
  | { fromCache: false; cacheable: false; value: E }
> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) {
    const res = await loader();
    return res.cacheable
      ? { fromCache: false, cacheable: true, payload: res.payload }
      : { fromCache: false, cacheable: false, value: res.value };
  }

  const existing = inFlightReads.get(emailLower);
  if (existing && !existing.aborted && existing.epochSeq === localEpochSeq) {
    return existing.promise;
  }

  const execute = async (entry: InFlightAdCreditEntry<any> | null) => {
    const myEpochSeq = localEpochSeq;
    let redisHealthy = false;
    let epoch = String(myEpochSeq);
    let progEpoch = { seq: "0", changedAtMs: null as number | null, token: "0" };
    let userVer = "0";
    const isEpochCurrent = () =>
      !entry?.aborted &&
      localEpochSeq === myEpochSeq &&
      (lastSeenRedisEpoch === null || lastSeenRedisEpoch === epoch);

    if (isRedisReady()) {
      try {
        const [epochRaw, progEpochRaw, progCountRaw, userVerRaw, entryRaw] = await Promise.all([
          redisConnection.get(AD_CREDIT_EPOCH_KEY),
          redisConnection.get(AD_CREDIT_PROG_EPOCH_KEY),
          redisConnection.get(AD_CREDIT_ACTIVE_PROGS_COUNT_KEY),
          redisConnection.get(getUserAdCreditVersionKey(emailLower)),
          redisConnection.get(getUserAdCreditCacheKey(emailLower)),
        ]);
        // lib/redis.ts safe proxy swallows mid-flight disconnects and returns null;
        // verify readiness afterwards so we never wipe L1 or regress epoch on a blip.
        if (!isRedisReady()) {
          redisHealthy = false;
          epoch = lastSeenRedisEpoch ?? String(myEpochSeq);
        } else {
          redisHealthy = true;
          epoch = normalizeEpoch(epochRaw);
          progEpoch = parseProgEpochValue(progEpochRaw);
          const parsedCount =
            progCountRaw !== null && progCountRaw !== undefined && String(progCountRaw).trim() !== ""
              ? Number(progCountRaw)
              : NaN;
          const activeProgramsCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.floor(parsedCount) : null;
          userVer = normalizeEpoch(userVerRaw);
          if (lastSeenRedisEpoch !== null && lastSeenRedisEpoch !== epoch) {
            l1AdCreditCache.clear();
          }
          lastSeenRedisEpoch = epoch;

          const parsed = parseRedisEntry(
            entryRaw,
            epoch,
            userVer,
            progEpoch,
            activeProgramsCount,
            emailLower
          );
          if (parsed.hit) {
            if (isEpochCurrent()) {
              const ttlSec = computeCacheTtlSeconds(parsed.hit.credit);
              if (ttlSec > 0) {
                setL1Entry(emailLower, epoch, parsed.hit, Math.min(ttlSec * 1000, L1_FALLBACK_TTL_MS));
                if (parsed.skipRefreshZeroPrograms) {
                  const restamped: StoredAdCreditRedisEntry = {
                    v: epoch,
                    p: progEpoch.seq,
                    u: userVer,
                    c: null,
                    r: null,
                    e: Date.now(),
                  };
                  await redisConnection
                    .set(getUserAdCreditCacheKey(emailLower), JSON.stringify(restamped), "EX", ttlSec)
                    .catch(() => {});
                }
              }
            }
            return { fromCache: true as const, payload: parsed.hit };
          }
        }
      } catch {
        // Fail open to Postgres on transient mid-flight Redis error (skip L1 so stale entries aren't served)
        redisHealthy = false;
        epoch = lastSeenRedisEpoch ?? String(myEpochSeq);
      }
    } else {
      // Redis is offline/unconfigured/quota-exceeded: use bounded L1 cache to protect Postgres
      epoch = lastSeenRedisEpoch ?? String(myEpochSeq);
      const l1 = l1AdCreditCache.get(emailLower);
      if (
        l1 &&
        Date.now() < l1.expiresAt &&
        (lastSeenRedisEpoch === null || l1.v === lastSeenRedisEpoch) &&
        !isCreditExpired(l1.payload.credit)
      ) {
        return { fromCache: true as const, payload: l1.payload };
      }
      if (l1) l1AdCreditCache.delete(emailLower);
    }

    const res = await loader();
    if (!res.cacheable) {
      return { fromCache: false as const, cacheable: false as const, value: res.value };
    }

    const payload = res.payload;
    if (isEpochCurrent() && !isCreditExpired(payload.credit)) {
      const ttlSec = computeCacheTtlSeconds(payload.credit);
      if (ttlSec > 0) {
        setL1Entry(emailLower, epoch, payload, Math.min(ttlSec * 1000, L1_FALLBACK_TTL_MS));
        if (redisHealthy && isRedisReady()) {
          const serialized: StoredAdCreditRedisEntry = {
            v: epoch,
            p: progEpoch.seq,
            u: userVer,
            c: payload.credit,
            r: payload.reachSummary,
            e: Date.now(),
          };
          await redisConnection
            .set(getUserAdCreditCacheKey(emailLower), JSON.stringify(serialized), "EX", ttlSec)
            .catch(() => {});
        }
      }
    }

    return { fromCache: false as const, cacheable: true as const, payload };
  };

  if (inFlightReads.size >= MAX_INFLIGHT_AD_CREDIT_READS) {
    return execute(null);
  }

  const entry: InFlightAdCreditEntry<any> = {
    promise: null as unknown as Promise<any>,
    aborted: false,
    epochSeq: localEpochSeq,
  };
  const promise = execute(entry).finally(() => {
    if (inFlightReads.get(emailLower) === entry) {
      inFlightReads.delete(emailLower);
    }
  });
  entry.promise = promise;
  inFlightReads.set(emailLower, entry);
  return promise;
}

/**
 * Immediately invalidates a single user's cached ad-credit lookup (Web L1 + shared Redis).
 * Used on `issue_specific`, `grant_new_signup`, and `redeem` / `submit_ad_credit_ad`.
 */
export async function invalidateCachedUserAdCredit(email: string): Promise<void> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) return;
  l1AdCreditCache.delete(emailLower);
  const active = inFlightReads.get(emailLower);
  if (active) {
    active.aborted = true;
    inFlightReads.delete(emailLower);
  }
  if (!isRedisReady()) return;
  const verKey = getUserAdCreditVersionKey(emailLower);
  const ops: Promise<unknown>[] = [redisConnection.del(getUserAdCreditCacheKey(emailLower))];
  if (typeof (redisConnection as any).incr === "function") {
    ops.push(
      Promise.resolve(redisConnection.incr(verKey)).then(() => {
        if (typeof (redisConnection as any).expire === "function") {
          return redisConnection.expire(verKey, USER_VER_TTL_SECONDS);
        }
        return undefined;
      })
    );
  }
  await Promise.allSettled(ops);
}

/**
 * O(1) global reset-epoch bump invalidating all users' cached ad-credit entries across Web and Edge.
 * Used exclusively on `reset_all`.
 */
export async function bumpAdCreditEpoch(): Promise<void> {
  localEpochSeq += 1;
  l1AdCreditCache.clear();
  lastSeenRedisEpoch = null;
  for (const active of inFlightReads.values()) {
    active.aborted = true;
  }
  inFlightReads.clear();
  if (!isRedisReady()) return;
  try {
    await Promise.allSettled([
      redisConnection.incr(AD_CREDIT_EPOCH_KEY),
      redisConnection.set(AD_CREDIT_ACTIVE_PROGS_COUNT_KEY, "0", "EX", 300),
    ]);
  } catch {
    // Non-blocking fail-open epoch bump
  }
}

/**
 * Non-bursting program-epoch bump used on `issue_program` / `deactivate_program`.
 * Keeps existing users with available credits warm (0 DB hits) and spreads `credit === null`
 * re-checks across a deterministic per-user stagger window (or 0 DB hits when activeCount === 0).
 */
export async function bumpAdCreditProgramEpoch(
  activeProgramsCount?: number | null
): Promise<void> {
  if (!isRedisReady()) return;
  try {
    let nextSeq: number;
    if (typeof (redisConnection as any).incr === "function") {
      nextSeq = Number(await redisConnection.incr(AD_CREDIT_PROG_SEQ_KEY));
    } else {
      const rawCurrent = await redisConnection.get(AD_CREDIT_PROG_EPOCH_KEY);
      const parsed = parseProgEpochValue(rawCurrent);
      nextSeq = (Number.isFinite(Number(parsed.seq)) ? Math.floor(Number(parsed.seq)) : 0) + 1;
    }
    const nextToken = `${nextSeq}:${Date.now()}`;
    const ops: Promise<unknown>[] = [
      redisConnection.set(AD_CREDIT_PROG_EPOCH_KEY, nextToken),
    ];
    if (
      typeof activeProgramsCount === "number" &&
      Number.isFinite(activeProgramsCount) &&
      activeProgramsCount >= 0
    ) {
      ops.push(
        redisConnection.set(
          AD_CREDIT_ACTIVE_PROGS_COUNT_KEY,
          String(Math.floor(activeProgramsCount)),
          "EX",
          300
        )
      );
    } else if (typeof (redisConnection as any).del === "function") {
      ops.push(redisConnection.del(AD_CREDIT_ACTIVE_PROGS_COUNT_KEY));
    }
    await Promise.allSettled(ops);
  } catch {
    // Non-blocking fail-open program epoch bump
  }
}

export function __resetAdCreditCacheForTests(): void {
  l1AdCreditCache.clear();
  inFlightReads.clear();
  lastSeenRedisEpoch = null;
  localEpochSeq = 0;
}
