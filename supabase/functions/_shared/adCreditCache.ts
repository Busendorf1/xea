import { upstashPipeline } from "./rateLimit.ts";

export const AD_CREDIT_EPOCH_KEY_EDGE = "ad_credit:epoch";
export const AD_CREDIT_PROG_EPOCH_KEY_EDGE = "ad_credit:prog_epoch";
export const AD_CREDIT_ACTIVE_PROGS_COUNT_KEY_EDGE = "ad_credit:active_programs_count";
export const AD_CREDIT_CACHE_KEY_PREFIX_EDGE = "ad_credit:active:";
export const AD_CREDIT_USER_VER_KEY_PREFIX_EDGE = "ad_credit:ver:";

const MAX_EDGE_L1_AD_CREDIT_ENTRIES = 2000;
const MAX_EDGE_INFLIGHT_READS = 1000;
const MIN_CACHE_TTL_SECONDS = 30;
const MAX_CACHE_TTL_SECONDS = 45;
const USER_VER_TTL_SECONDS_EDGE = 300;
const EDGE_L1_FALLBACK_TTL_MS = 15_000;
const AD_CREDIT_PROG_STAGGER_WINDOW_MS_EDGE = 30_000;

export interface EdgeCachedAdCreditPayload {
  credit: Record<string, unknown> | null;
  reachSummary: Record<string, unknown> | null;
}

interface StoredAdCreditRedisEntryEdge {
  v: string;
  p?: string;
  u?: string;
  c: Record<string, unknown> | null;
  r: Record<string, unknown> | null;
  e: number;
}

interface L1EntryEdge {
  v: string;
  payload: EdgeCachedAdCreditPayload;
  expiresAt: number;
}

interface InFlightEntryEdge<T> {
  promise: Promise<T>;
  aborted: boolean;
  epochSeq: number;
}

const l1EdgeCache = new Map<string, L1EntryEdge>();
const inFlightReadsEdge = new Map<string, InFlightEntryEdge<unknown>>();
let lastSeenEpochEdge: string | null = null;
let localEpochSeqEdge = 0;

export function getUserAdCreditCacheKeyEdge(email: string): string {
  return `${AD_CREDIT_CACHE_KEY_PREFIX_EDGE}${email.toLowerCase().trim()}`;
}

export function getUserAdCreditVersionKeyEdge(email: string): string {
  return `${AD_CREDIT_USER_VER_KEY_PREFIX_EDGE}${email.toLowerCase().trim()}`;
}

function normalizeEpochEdge(raw: unknown): string {
  if (raw === null || raw === undefined) return "0";
  const s = String(raw).trim();
  return s !== "" ? s : "0";
}

function parseProgEpochValueEdge(raw: unknown): { seq: string; changedAtMs: number | null } {
  if (raw === null || raw === undefined) return { seq: "0", changedAtMs: null };
  const s = String(raw).trim();
  if (!s) return { seq: "0", changedAtMs: null };
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0) {
    const seq = s.slice(0, colonIdx).trim() || "0";
    const ts = Number(s.slice(colonIdx + 1).trim());
    return { seq, changedAtMs: Number.isFinite(ts) && ts > 0 ? ts : null };
  }
  return { seq: s, changedAtMs: null };
}

function getUserAdCreditStaggerMsEdge(emailLower: string): number {
  let h = 2166136261;
  for (let i = 0; i < emailLower.length; i++) {
    h ^= emailLower.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % AD_CREDIT_PROG_STAGGER_WINDOW_MS_EDGE;
}

function isCreditExpiredEdge(
  credit: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!credit || typeof credit !== "object") return false;
  const rawExp = credit.expires_at;
  if (!rawExp) return false;
  const expMs = Date.parse(String(rawExp));
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function computeCacheTtlSecondsEdge(
  credit: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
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

function setL1EntryEdge(
  emailLower: string,
  epoch: string,
  payload: EdgeCachedAdCreditPayload,
  ttlMs: number,
): void {
  if (ttlMs <= 0) return;
  if (l1EdgeCache.size >= MAX_EDGE_L1_AD_CREDIT_ENTRIES && !l1EdgeCache.has(emailLower)) {
    const oldest = l1EdgeCache.keys().next().value;
    if (oldest !== undefined) l1EdgeCache.delete(oldest);
  }
  l1EdgeCache.delete(emailLower);
  l1EdgeCache.set(emailLower, {
    v: epoch,
    payload,
    expiresAt: Date.now() + ttlMs,
  });
}

function parseRedisEntryEdge(
  raw: unknown,
  expectedEpoch: string,
  expectedUserVer: string,
  expectedProg: { seq: string; changedAtMs: number | null },
  activeProgramsCount: number | null,
  emailLower: string,
  nowMs = Date.now(),
): { hit: EdgeCachedAdCreditPayload | null; skipRefreshZeroPrograms: boolean } {
  if (typeof raw !== "string" || !raw) return { hit: null, skipRefreshZeroPrograms: false };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAdCreditRedisEntryEdge>;
    if (!parsed || typeof parsed !== "object") return { hit: null, skipRefreshZeroPrograms: false };
    if (normalizeEpochEdge(parsed.u) !== expectedUserVer) {
      return { hit: null, skipRefreshZeroPrograms: false };
    }
    if (!("c" in parsed) || !("r" in parsed)) return { hit: null, skipRefreshZeroPrograms: false };
    const credit = parsed.c && typeof parsed.c === "object" ? parsed.c : null;
    if (parsed.v !== expectedEpoch) {
      if (credit === null && activeProgramsCount === 0) {
        return { hit: { credit: null, reachSummary: null }, skipRefreshZeroPrograms: true };
      }
      return { hit: null, skipRefreshZeroPrograms: false };
    }
    if (isCreditExpiredEdge(credit, nowMs)) return { hit: null, skipRefreshZeroPrograms: false };
    const reachSummary = parsed.r && typeof parsed.r === "object" ? parsed.r : null;

    if (credit === null) {
      const entryProg = normalizeEpochEdge(parsed.p);
      if (entryProg !== expectedProg.seq) {
        if (activeProgramsCount === 0) {
          return { hit: { credit: null, reachSummary: null }, skipRefreshZeroPrograms: true };
        }
        if (expectedProg.changedAtMs !== null) {
          const staggerMs = getUserAdCreditStaggerMsEdge(emailLower);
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

/**
 * Shared-keyspace versioned cache for Edge (`ad_credit:epoch` + single-key
 * `ad_credit:active:<email>`, 100% wire-compatible with Web `lib/ads/adCreditCache.ts`).
 * Uses a single Upstash `/pipeline` roundtrip with two independent GETs (CROSSSLOT-safe),
 * falls back to bounded L1 when Upstash is unavailable, and fails open to Postgres safely.
 */
export async function getOrLoadCachedUserAdCreditEdge<E = never>(
  email: string,
  loader: () => Promise<
    | { cacheable: true; payload: EdgeCachedAdCreditPayload }
    | { cacheable: false; value: E }
  >,
): Promise<
  | { fromCache: true; payload: EdgeCachedAdCreditPayload }
  | { fromCache: false; cacheable: true; payload: EdgeCachedAdCreditPayload }
  | { fromCache: false; cacheable: false; value: E }
> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) {
    const res = await loader();
    return res.cacheable
      ? { fromCache: false, cacheable: true, payload: res.payload }
      : { fromCache: false, cacheable: false, value: res.value };
  }

  const existing = inFlightReadsEdge.get(emailLower);
  if (existing && !existing.aborted && existing.epochSeq === localEpochSeqEdge) {
    return existing.promise as Promise<
      | { fromCache: true; payload: EdgeCachedAdCreditPayload }
      | { fromCache: false; cacheable: true; payload: EdgeCachedAdCreditPayload }
      | { fromCache: false; cacheable: false; value: E }
    >;
  }

  const execute = async (entry: InFlightEntryEdge<unknown> | null) => {
    const myEpochSeq = localEpochSeqEdge;
    let upstashHealthy = false;
    let epoch = String(myEpochSeq);
    let progEpoch: { seq: string; changedAtMs: number | null } = { seq: "0", changedAtMs: null };
    let userVer = "0";
    const isEpochCurrent = () =>
      !entry?.aborted &&
      localEpochSeqEdge === myEpochSeq &&
      (lastSeenEpochEdge === null || lastSeenEpochEdge === epoch);

    const rows = await upstashPipeline(
      [
        ["GET", AD_CREDIT_EPOCH_KEY_EDGE],
        ["GET", AD_CREDIT_PROG_EPOCH_KEY_EDGE],
        ["GET", AD_CREDIT_ACTIVE_PROGS_COUNT_KEY_EDGE],
        ["GET", getUserAdCreditVersionKeyEdge(emailLower)],
        ["GET", getUserAdCreditCacheKeyEdge(emailLower)],
      ],
      1500,
    ).catch(() => null);

    if (
      Array.isArray(rows) &&
      rows.length >= 5 &&
      !rows[0]?.error &&
      !rows[1]?.error &&
      !rows[2]?.error &&
      !rows[3]?.error &&
      !rows[4]?.error
    ) {
      upstashHealthy = true;
      epoch = normalizeEpochEdge(rows[0]?.result);
      progEpoch = parseProgEpochValueEdge(rows[1]?.result);
      const rawCount = rows[2]?.result;
      const parsedCount =
        rawCount !== null && rawCount !== undefined && String(rawCount).trim() !== ""
          ? Number(rawCount)
          : NaN;
      const activeProgramsCount =
        Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.floor(parsedCount) : null;
      userVer = normalizeEpochEdge(rows[3]?.result);
      if (lastSeenEpochEdge !== null && lastSeenEpochEdge !== epoch) {
        l1EdgeCache.clear();
      }
      lastSeenEpochEdge = epoch;

      const parsed = parseRedisEntryEdge(
        rows[4]?.result,
        epoch,
        userVer,
        progEpoch,
        activeProgramsCount,
        emailLower,
      );
      if (parsed.hit) {
        if (isEpochCurrent()) {
          const ttlSec = computeCacheTtlSecondsEdge(parsed.hit.credit);
          if (ttlSec > 0) {
            setL1EntryEdge(emailLower, epoch, parsed.hit, Math.min(ttlSec * 1000, EDGE_L1_FALLBACK_TTL_MS));
            if (parsed.skipRefreshZeroPrograms) {
              const restamped: StoredAdCreditRedisEntryEdge = {
                v: epoch,
                p: progEpoch.seq,
                u: userVer,
                c: null,
                r: null,
                e: Date.now(),
              };
              await upstashPipeline(
                [["SET", getUserAdCreditCacheKeyEdge(emailLower), JSON.stringify(restamped), "EX", ttlSec]],
                1500,
              ).catch(() => null);
            }
          }
        }
        return { fromCache: true as const, payload: parsed.hit };
      }
    } else {
      // Upstash unconfigured/offline/quota-exceeded: use bounded L1 fallback to protect Postgres
      epoch = lastSeenEpochEdge ?? String(myEpochSeq);
      const l1 = l1EdgeCache.get(emailLower);
      if (
        l1 &&
        Date.now() < l1.expiresAt &&
        (lastSeenEpochEdge === null || l1.v === lastSeenEpochEdge) &&
        !isCreditExpiredEdge(l1.payload.credit)
      ) {
        return { fromCache: true as const, payload: l1.payload };
      }
      if (l1) l1EdgeCache.delete(emailLower);
    }

    const res = await loader();
    if (!res.cacheable) {
      return { fromCache: false as const, cacheable: false as const, value: res.value };
    }

    const payload = res.payload;
    if (isEpochCurrent() && !isCreditExpiredEdge(payload.credit)) {
      const ttlSec = computeCacheTtlSecondsEdge(payload.credit);
      if (ttlSec > 0) {
        setL1EntryEdge(emailLower, epoch, payload, Math.min(ttlSec * 1000, EDGE_L1_FALLBACK_TTL_MS));
        if (upstashHealthy) {
          const serialized: StoredAdCreditRedisEntryEdge = {
            v: epoch,
            p: progEpoch.seq,
            u: userVer,
            c: payload.credit,
            r: payload.reachSummary,
            e: Date.now(),
          };
          await upstashPipeline(
            [["SET", getUserAdCreditCacheKeyEdge(emailLower), JSON.stringify(serialized), "EX", ttlSec]],
            1500,
          ).catch(() => null);
        }
      }
    }

    return { fromCache: false as const, cacheable: true as const, payload };
  };

  if (inFlightReadsEdge.size >= MAX_EDGE_INFLIGHT_READS) {
    return execute(null);
  }

  const entry: InFlightEntryEdge<unknown> = {
    promise: Promise.resolve(null),
    aborted: false,
    epochSeq: localEpochSeqEdge,
  };
  const promise = execute(entry).finally(() => {
    if (inFlightReadsEdge.get(emailLower) === entry) {
      inFlightReadsEdge.delete(emailLower);
    }
  });
  entry.promise = promise;
  inFlightReadsEdge.set(emailLower, entry);
  return promise as Promise<
    | { fromCache: true; payload: EdgeCachedAdCreditPayload }
    | { fromCache: false; cacheable: true; payload: EdgeCachedAdCreditPayload }
    | { fromCache: false; cacheable: false; value: E }
  >;
}

/**
 * Immediately invalidates a single user's cached ad credit (Edge L1 + shared Upstash Redis).
 */
export async function invalidateUserAdCreditEdge(email: string): Promise<void> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) return;
  l1EdgeCache.delete(emailLower);
  const active = inFlightReadsEdge.get(emailLower);
  if (active) {
    active.aborted = true;
    inFlightReadsEdge.delete(emailLower);
  }
  const verKey = getUserAdCreditVersionKeyEdge(emailLower);
  await upstashPipeline(
    [
      ["DEL", getUserAdCreditCacheKeyEdge(emailLower)],
      ["INCR", verKey],
      ["EXPIRE", verKey, USER_VER_TTL_SECONDS_EDGE],
    ],
    1500,
  ).catch(() => null);
}

export function __resetAdCreditCacheEdgeForTests(): void {
  l1EdgeCache.clear();
  inFlightReadsEdge.clear();
  lastSeenEpochEdge = null;
  localEpochSeqEdge = 0;
}
