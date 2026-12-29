import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { computeWeakEtag } from "@/lib/notifications/notificationCache";
import {
  coalesceBookmarkRequest,
  isBookmarkDbCircuitOpen,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  tryAcquireBookmarkDbSlot,
} from "./bookmarkCostGuard";
import {
  bufferAdBookmarkCountDelta,
  getBufferedBookmarkLastViewed,
} from "./bookmarkBuffers";
import { getBookmarkRestrictionStatus } from "./bookmarkRestrictionGuard";

export interface BookmarkSummary {
  unreadCount: number;
  totalBookmarks: number;
  etag?: string;
  version?: number;
  updatedAt?: number;
  bookmarkedAdIds?: string[];
  bookmarkedMap?: Record<string, boolean>;
  membershipSkipped?: boolean;
  degraded?: boolean;
  cacheState?: string;
}

export interface CompactBookmarkSummaryCachePayload {
  unreadCount: number;
  totalBookmarks: number;
  etag: string;
  version: number;
  updatedAt: number;
}

export interface BookmarkMessageSummary {
  id: string;
  message: string;
  created_at: string;
}

export const BOOKMARK_SUMMARY_TTL_SEC = 90;
export const BOOKMARK_IDS_TTL_SEC = 900;
export const BOOKMARK_SUMMARY_SCHEMA_VERSION = 1;
export const MAX_BOOKMARK_CHECK_IDS = 200;
export const MAX_PINNED_BOOKMARKS = 3;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LUA_ADD_TO_EXISTING_BOOKMARK_SET = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('SADD', KEYS[1], ARGV[1])
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]) or 900)
  return 1
end
return 0
`;

const LUA_ADJUST_BOOKMARK_SUMMARY_TOTAL = `
local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then
  return nil
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or tonumber(obj.version) ~= tonumber(ARGV[4]) then
  redis.call('DEL', KEYS[1])
  return nil
end
local delta = tonumber(ARGV[1]) or 0
local nowMs = tonumber(ARGV[2]) or 0
local ttl = tonumber(ARGV[3]) or 90
local unread = math.max(0, tonumber(obj.unreadCount) or 0)
local total = math.max(0, (tonumber(obj.totalBookmarks) or 0) + delta)
obj.unreadCount = unread
obj.totalBookmarks = total
obj.updatedAt = nowMs
obj.version = tonumber(ARGV[4]) or 1
obj.etag = 'W/"bm-' .. tostring(unread) .. '-' .. tostring(total) .. '-' .. tostring(nowMs) .. '"'
local encoded = cjson.encode(obj)
redis.call('SET', KEYS[1], encoded, 'EX', ttl)
return encoded
`;

const L1_SUMMARY_MAX_ENTRIES = 5000;
const L1_SUMMARY_SOFT_TTL_MS = 15 * 1000;
const L1_SUMMARY_STALE_TTL_MS = 600 * 1000;

interface L1SummaryEntry {
  summary: CompactBookmarkSummaryCachePayload;
  softExpiresAt: number;
  staleExpiresAt: number;
}

const l1SummaryCache = new Map<string, L1SummaryEntry>();

export function normalizeEmail(email: string): string {
  return String(email || "").toLowerCase().trim();
}

export function summaryCacheKey(emailLower: string): string {
  return `bookmark:summary:${emailLower}`;
}

export function bookmarkIdsCacheKey(emailLower: string): string {
  return `bookmark:ids:${emailLower}`;
}

export function isMissingRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("rpc unavailable") ||
    msg.includes("rpc missing")
  );
}

function computeSummaryEtag(summary: {
  unreadCount: number;
  totalBookmarks: number;
  version?: number;
  updatedAt?: number;
}): string {
  return computeWeakEtag({
    v: summary.version ?? BOOKMARK_SUMMARY_SCHEMA_VERSION,
    unreadCount: summary.unreadCount,
    totalBookmarks: summary.totalBookmarks,
    updatedAt: summary.updatedAt ?? 0,
  });
}

export function computeScopedSummaryEtag(
  baseEtag: string,
  matchedAdIds: string[],
  requestedAdIds: string[] = []
): string {
  return computeWeakEtag({
    baseEtag,
    requestedAdIds: [...requestedAdIds].sort(),
    matchedAdIds: [...matchedAdIds].sort(),
  });
}

function normalizeCompactSummary(
  raw: unknown
): CompactBookmarkSummaryCachePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (Number(obj.version) !== BOOKMARK_SUMMARY_SCHEMA_VERSION) return null;
  if (obj.totalBookmarks === undefined || obj.totalBookmarks === null) return null;
  const unreadCount = Math.max(0, Number(obj.unreadCount || 0));
  const totalBookmarks = Math.max(0, Number(obj.totalBookmarks || 0));
  const updatedAt = Math.max(0, Number(obj.updatedAt || 0));
  const etag =
    typeof obj.etag === "string" && obj.etag
      ? obj.etag
      : computeSummaryEtag({
          unreadCount,
          totalBookmarks,
          version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
          updatedAt,
        });
  return {
    unreadCount,
    totalBookmarks,
    etag,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt,
  };
}

function setL1Summary(emailLower: string, summary: CompactBookmarkSummaryCachePayload): void {
  if (!emailLower) return;
  const now = Date.now();
  if (l1SummaryCache.has(emailLower)) {
    l1SummaryCache.delete(emailLower);
  } else if (l1SummaryCache.size >= L1_SUMMARY_MAX_ENTRIES) {
    const oldestKey = l1SummaryCache.keys().next().value;
    if (oldestKey !== undefined) l1SummaryCache.delete(oldestKey);
  }
  const cleanSummary: CompactBookmarkSummaryCachePayload = {
    unreadCount: Math.max(0, Number(summary.unreadCount || 0)),
    totalBookmarks: Math.max(0, Number(summary.totalBookmarks || 0)),
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt: Math.max(0, Number(summary.updatedAt || 0)),
    etag: summary.etag || computeSummaryEtag(summary),
  };
  l1SummaryCache.set(emailLower, {
    summary: cleanSummary,
    softExpiresAt: now + L1_SUMMARY_SOFT_TTL_MS,
    staleExpiresAt: now + L1_SUMMARY_STALE_TTL_MS,
  });
}

function getL1SummaryEntry(emailLower: string): L1SummaryEntry | null {
  const entry = l1SummaryCache.get(emailLower);
  if (!entry) return null;
  const now = Date.now();
  if (now >= entry.staleExpiresAt) {
    l1SummaryCache.delete(emailLower);
    return null;
  }
  // Refresh LRU order
  l1SummaryCache.delete(emailLower);
  l1SummaryCache.set(emailLower, entry);
  return entry;
}

function buildDegradedSummaryResponse(emailLower: string): BookmarkSummary {
  const stale = getL1SummaryEntry(emailLower);
  if (stale) {
    return {
      unreadCount: stale.summary.unreadCount,
      totalBookmarks: stale.summary.totalBookmarks,
      etag: stale.summary.etag,
      version: stale.summary.version,
      updatedAt: stale.summary.updatedAt,
      degraded: true,
      cacheState: "DEGRADED_STALE_L1",
    };
  }
  return {
    unreadCount: 0,
    totalBookmarks: 0,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt: 0,
    degraded: true,
    cacheState: "DEGRADED",
  };
}

export async function invalidateBookmarkSummaryCache(emailLower: string): Promise<void> {
  if (!emailLower) return;
  l1SummaryCache.delete(emailLower);
  if (!isRedisReady()) return;
  await redisConnection
    .del(summaryCacheKey(emailLower), bookmarkIdsCacheKey(emailLower))
    .catch(() => {});
}

async function readExistingCachedSummary(
  emailLower: string
): Promise<CompactBookmarkSummaryCachePayload | null> {
  const l1 = getL1SummaryEntry(emailLower);
  if (l1) {
    const norm = normalizeCompactSummary(l1.summary);
    if (norm) return norm;
  }
  if (isRedisReady()) {
    try {
      const cached = await redisConnection.get(summaryCacheKey(emailLower));
      if (cached) {
        const parsed = JSON.parse(cached);
        return normalizeCompactSummary(parsed);
      }
    } catch {}
  }
  return null;
}

async function writeSummaryCaches(
  emailLower: string,
  summary: { unreadCount: number; totalBookmarks: number; updatedAt?: number; etag?: string }
): Promise<CompactBookmarkSummaryCachePayload> {
  const unreadCount = Math.max(0, Number(summary.unreadCount || 0));
  const totalBookmarks = Math.max(0, Number(summary.totalBookmarks || 0));
  const updatedAt = Math.max(0, Number(summary.updatedAt ?? Date.now()));
  const etag =
    summary.etag ||
    computeSummaryEtag({
      unreadCount,
      totalBookmarks,
      version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
      updatedAt,
    });
  // Strictly compact payload: NEVER store bookmarkedAdIds array inside bookmark:summary Redis key
  const payload: CompactBookmarkSummaryCachePayload = {
    unreadCount,
    totalBookmarks,
    etag,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt,
  };
  setL1Summary(emailLower, payload);
  if (isRedisReady()) {
    await redisConnection
      .set(summaryCacheKey(emailLower), JSON.stringify(payload), "EX", BOOKMARK_SUMMARY_TTL_SEC)
      .catch(() => {});
  }
  return payload;
}

async function warmBookmarkIdsSetIfComplete(
  emailLower: string,
  ids: string[],
  totalBookmarks: number
): Promise<void> {
  if (!isRedisReady() || !emailLower) return;
  const setKey = bookmarkIdsCacheKey(emailLower);
  if (totalBookmarks <= 0) {
    await redisConnection.del(setKey).catch(() => {});
    return;
  }
  // Only warm Redis Set when we have the COMPLETE set of active bookmark IDs.
  // For power users with >250 (e.g. 50,000) bookmarks, never write a partial Set
  // that would cause false negatives on SMISMEMBER.
  if (totalBookmarks > ids.length) return;
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    await redisConnection.del(setKey).catch(() => {});
    return;
  }
  try {
    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = (redisConnection as any).pipeline();
      if (typeof pipe.del === "function" && typeof pipe.sadd === "function") {
        pipe.del(setKey);
        pipe.sadd(setKey, ...uniqueIds);
        if (typeof pipe.expire === "function") {
          pipe.expire(setKey, BOOKMARK_IDS_TTL_SEC);
        }
        await pipe.exec();
        return;
      }
    }
    if (typeof (redisConnection as any).sadd === "function") {
      await redisConnection.del(setKey).catch(() => {});
      await (redisConnection as any).sadd(setKey, ...uniqueIds);
      if (typeof (redisConnection as any).expire === "function") {
        await (redisConnection as any).expire(setKey, BOOKMARK_IDS_TTL_SEC).catch(() => {});
      }
    }
  } catch {}
}

async function updateBookmarkIdsSetAfterToggle(
  emailLower: string,
  adId: string,
  isBookmarked: boolean
): Promise<void> {
  if (!isRedisReady() || !emailLower || !adId) return;
  const setKey = bookmarkIdsCacheKey(emailLower);
  try {
    if (!isBookmarked) {
      if (typeof (redisConnection as any).srem === "function") {
        await (redisConnection as any).srem(setKey, adId).catch(() => {});
      }
      return;
    }
    // Only add to bookmark:ids:<email> if the complete Set is already warm in Redis.
    if (typeof (redisConnection as any).eval === "function") {
      await (redisConnection as any)
        .eval(LUA_ADD_TO_EXISTING_BOOKMARK_SET, 1, setKey, adId, String(BOOKMARK_IDS_TTL_SEC))
        .catch(() => {});
      return;
    }
    if (
      typeof (redisConnection as any).exists === "function" &&
      typeof (redisConnection as any).sadd === "function"
    ) {
      const exists = Number(await (redisConnection as any).exists(setKey).catch(() => 0));
      if (exists === 1) {
        await (redisConnection as any).sadd(setKey, adId).catch(() => {});
        if (typeof (redisConnection as any).expire === "function") {
          await (redisConnection as any).expire(setKey, BOOKMARK_IDS_TTL_SEC).catch(() => {});
        }
      }
    }
  } catch {}
}

export async function checkBookmarkedAdIdsForUser(
  email: string,
  candidateAdIds: string[],
  options: { knownTotalBookmarks?: number } = {}
): Promise<{
  bookmarkedAdIds: string[];
  bookmarkedMap: Record<string, boolean>;
  source: "empty" | "redis" | "db" | "skipped";
}> {
  const emailLower = normalizeEmail(email);
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(candidateAdIds) ? candidateAdIds : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    )
  ).slice(0, MAX_BOOKMARK_CHECK_IDS);

  const bookmarkedMap: Record<string, boolean> = {};
  for (const id of uniqueIds) {
    bookmarkedMap[id] = false;
  }

  if (!emailLower || uniqueIds.length === 0) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "empty" };
  }

  if (options.knownTotalBookmarks === 0) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "empty" };
  }

  const validUuidIds = uniqueIds.filter((id) => UUID_REGEX.test(id));
  if (validUuidIds.length === 0) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "empty" };
  }

  // 1. Fast path: page-scoped SMISMEMBER against bookmark:ids:<email> Redis Set
  if (isRedisReady()) {
    const setKey = bookmarkIdsCacheKey(emailLower);
    try {
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        if (typeof pipe.exists === "function" && typeof pipe.smismember === "function") {
          pipe.exists(setKey);
          pipe.smismember(setKey, ...validUuidIds);
          const res = await pipe.exec();
          const existsVal = Number(res?.[0]?.[1] ?? 0);
          const flags = res?.[1]?.[1];
          const smismemberErr = res?.[1]?.[0];
          if (existsVal === 1 && !smismemberErr && Array.isArray(flags)) {
            const hits: string[] = [];
            for (let i = 0; i < validUuidIds.length; i++) {
              if (Number(flags[i]) === 1) {
                const id = validUuidIds[i];
                hits.push(id);
                bookmarkedMap[id] = true;
              }
            }
            return { bookmarkedAdIds: hits, bookmarkedMap, source: "redis" };
          }
        } else if (typeof pipe.exists === "function" && typeof pipe.sismember === "function") {
          pipe.exists(setKey);
          for (const id of validUuidIds) {
            pipe.sismember(setKey, id);
          }
          const res = await pipe.exec();
          const existsVal = Number(res?.[0]?.[1] ?? 0);
          if (existsVal === 1 && Array.isArray(res) && res.length >= 1 + validUuidIds.length) {
            const hits: string[] = [];
            for (let i = 0; i < validUuidIds.length; i++) {
              if (Number(res[1 + i]?.[1] ?? 0) === 1) {
                const id = validUuidIds[i];
                hits.push(id);
                bookmarkedMap[id] = true;
              }
            }
            return { bookmarkedAdIds: hits, bookmarkedMap, source: "redis" };
          }
        }
      } else if (
        typeof (redisConnection as any).exists === "function" &&
        typeof (redisConnection as any).smismember === "function"
      ) {
        const existsVal = Number(await (redisConnection as any).exists(setKey));
        if (existsVal === 1) {
          const flags = await (redisConnection as any).smismember(setKey, ...validUuidIds);
          if (Array.isArray(flags)) {
            const hits: string[] = [];
            for (let i = 0; i < validUuidIds.length; i++) {
              if (Number(flags[i]) === 1) {
                const id = validUuidIds[i];
                hits.push(id);
                bookmarkedMap[id] = true;
              }
            }
            return { bookmarkedAdIds: hits, bookmarkedMap, source: "redis" };
          }
        }
      }
    } catch {}
  }

  // 2. Safe Postgres fallback when Redis Set is cold, evicted, or offline (O(pageSize) indexed lookup)
  if (isBookmarkDbCircuitOpen()) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
  }

  try {
    const userId = await resolveUserIdByEmail(emailLower);
    let bmQuery = supabaseReadOnly
      .from("ad_bookmarks")
      .select("ad_id");
    bmQuery = userId
      ? bmQuery.eq("user_id", userId)
      : bmQuery.eq("user_email", emailLower);
    const { data: bmRows, error: bmErr } = await bmQuery.in("ad_id", validUuidIds);

    if (bmErr || !Array.isArray(bmRows)) {
      if (bmErr) recordBookmarkDbFailure(bmErr);
      return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
    }
    recordBookmarkDbSuccess();
    const hits: string[] = [];
    for (const row of bmRows) {
      const id = String(row?.ad_id || "").trim();
      if (id && id in bookmarkedMap) {
        if (!bookmarkedMap[id]) hits.push(id);
        bookmarkedMap[id] = true;
      }
    }
    return { bookmarkedAdIds: hits, bookmarkedMap, source: "db" };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
  }
}

export async function updateBookmarkSummaryViewedCache(
  emailLower: string,
  fallbackTotalBookmarks?: number,
  fallbackBookmarkedAdIds?: string[]
): Promise<void> {
  if (!emailLower) return;
  const existing = await readExistingCachedSummary(emailLower);
  if (existing) {
    await writeSummaryCaches(emailLower, {
      unreadCount: 0,
      totalBookmarks: existing.totalBookmarks,
      updatedAt: Date.now(),
    });
    return;
  }
  if (typeof fallbackTotalBookmarks === "number" && Number.isFinite(fallbackTotalBookmarks)) {
    const cleanTotal = Math.max(0, Math.floor(fallbackTotalBookmarks));
    await writeSummaryCaches(emailLower, {
      unreadCount: 0,
      totalBookmarks: cleanTotal,
      updatedAt: Date.now(),
    });
    if (Array.isArray(fallbackBookmarkedAdIds)) {
      await warmBookmarkIdsSetIfComplete(emailLower, fallbackBookmarkedAdIds, cleanTotal);
    }
    return;
  }
  if (Array.isArray(fallbackBookmarkedAdIds)) {
    const cleanTotal = fallbackBookmarkedAdIds.length;
    await writeSummaryCaches(emailLower, {
      unreadCount: 0,
      totalBookmarks: cleanTotal,
      updatedAt: Date.now(),
    });
    await warmBookmarkIdsSetIfComplete(emailLower, fallbackBookmarkedAdIds, cleanTotal);
  }
}

async function updateCachedSummaryAfterToggle(
  emailLower: string,
  adId: string,
  isBookmarked: boolean,
  changed: boolean
): Promise<number | undefined> {
  await updateBookmarkIdsSetAfterToggle(emailLower, adId, isBookmarked);
  const delta = changed ? (isBookmarked ? 1 : -1) : 0;
  const cacheKey = summaryCacheKey(emailLower);

  if (delta === 0) {
    const existing = await readExistingCachedSummary(emailLower);
    return existing?.totalBookmarks;
  }

  // Prefer atomic Lua adjustment in Redis to prevent GET->SET lost-update races on concurrent deletes/blocks
  if (isRedisReady() && typeof (redisConnection as any).eval === "function") {
    try {
      const nowMs = Date.now();
      const rawUpdated = await (redisConnection as any).eval(
        LUA_ADJUST_BOOKMARK_SUMMARY_TOTAL,
        1,
        cacheKey,
        String(delta),
        String(nowMs),
        String(BOOKMARK_SUMMARY_TTL_SEC),
        String(BOOKMARK_SUMMARY_SCHEMA_VERSION)
      );
      if (rawUpdated === null || rawUpdated === undefined) {
        l1SummaryCache.delete(emailLower);
        return undefined;
      }
      if (typeof rawUpdated === "string" && rawUpdated.startsWith("{")) {
        const compact = normalizeCompactSummary(JSON.parse(rawUpdated));
        if (compact) {
          setL1Summary(emailLower, compact);
          return compact.totalBookmarks;
        }
      }
    } catch {
      // Fall through to safe invalidation on Lua error / unsupported EVAL
    }
    l1SummaryCache.delete(emailLower);
    await redisConnection.del(cacheKey).catch(() => {});
    return undefined;
  }

  const existing = await readExistingCachedSummary(emailLower);
  if (!existing) {
    l1SummaryCache.delete(emailLower);
    if (isRedisReady()) {
      await redisConnection.del(cacheKey).catch(() => {});
    }
    return undefined;
  }

  const nextTotal = Math.max(0, existing.totalBookmarks + delta);
  await writeSummaryCaches(emailLower, {
    unreadCount: existing.unreadCount,
    totalBookmarks: nextTotal,
    updatedAt: Date.now(),
  });
  return nextTotal;
}

export async function getBookmarkSummaryForUser(
  email: string,
  options: { usePrimaryDb?: boolean; bypassCache?: boolean; adIds?: string[] } = {}
): Promise<BookmarkSummary> {
  const emailLower = normalizeEmail(email);
  const requestedAdIds = Array.isArray(options.adIds)
    ? Array.from(
        new Set(options.adIds.map((id) => String(id || "").trim()).filter(Boolean))
      ).slice(0, MAX_BOOKMARK_CHECK_IDS)
    : [];
  const hasScopedCheck = requestedAdIds.length > 0;

  if (!emailLower) {
    return {
      unreadCount: 0,
      totalBookmarks: 0,
      version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
      updatedAt: 0,
      ...(hasScopedCheck
        ? {
            bookmarkedAdIds: [],
            bookmarkedMap: Object.fromEntries(requestedAdIds.map((id) => [id, false])),
          }
        : {}),
    };
  }

  const attachScopedMembership = async (
    base: BookmarkSummary
  ): Promise<BookmarkSummary> => {
    if (!hasScopedCheck) {
      return base;
    }
    const check = await checkBookmarkedAdIdsForUser(emailLower, requestedAdIds, {
      knownTotalBookmarks: base.degraded ? undefined : base.totalBookmarks,
    });
    if (check.source === "skipped") {
      // Never return synthetic `false` entries when Redis is cold and DB check failed/shed
      return {
        ...base,
        membershipSkipped: true,
      };
    }
    const baseEtag =
      base.etag ||
      computeSummaryEtag({
        unreadCount: base.unreadCount,
        totalBookmarks: base.totalBookmarks,
        version: base.version ?? BOOKMARK_SUMMARY_SCHEMA_VERSION,
        updatedAt: base.updatedAt ?? 0,
      });
    return {
      ...base,
      bookmarkedAdIds: check.bookmarkedAdIds,
      bookmarkedMap: check.bookmarkedMap,
      etag: computeScopedSummaryEtag(baseEtag, check.bookmarkedAdIds, requestedAdIds),
    };
  };

  const now = Date.now();
  if (!options.bypassCache) {
    const l1Hit = getL1SummaryEntry(emailLower);
    if (l1Hit && now < l1Hit.softExpiresAt) {
      return attachScopedMembership({
        unreadCount: l1Hit.summary.unreadCount,
        totalBookmarks: l1Hit.summary.totalBookmarks,
        etag: l1Hit.summary.etag,
        version: l1Hit.summary.version,
        updatedAt: l1Hit.summary.updatedAt,
        cacheState: "L1_HIT",
      });
    }

    if (isRedisReady()) {
      try {
        const cached = await redisConnection.get(summaryCacheKey(emailLower));
        if (cached) {
          const parsed = JSON.parse(cached);
          const compact = normalizeCompactSummary(parsed);
          if (compact) {
            setL1Summary(emailLower, compact);
            return attachScopedMembership({
              ...compact,
              cacheState: "REDIS_HIT",
            });
          }
        }
      } catch {}
    }
  }

  const coalesceKey = `summary:${emailLower}:${options.usePrimaryDb ? "p" : "r"}:${options.bypassCache ? "1" : "0"}`;
  const compactSummary = await coalesceBookmarkRequest(coalesceKey, async () => {
    if (isBookmarkDbCircuitOpen()) {
      return buildDegradedSummaryResponse(emailLower);
    }

    let releaseSlot: (() => void) | null = null;
    if (!isRedisReady()) {
      releaseSlot = tryAcquireBookmarkDbSlot("read");
      if (!releaseSlot) {
        return buildDegradedSummaryResponse(emailLower);
      }
    }

    try {
      const db = options.usePrimaryDb ? supabaseAdmin : supabaseReadOnly;
      const bufferedLastViewed = await getBufferedBookmarkLastViewed(emailLower).catch(() => null);

      const rpcParams: Record<string, any> = { p_user_email: emailLower };
      if (bufferedLastViewed) {
        rpcParams.p_last_viewed_override = bufferedLastViewed;
      }

      let unreadCount = 0;
      let totalBookmarks = 0;
      let warmIds: string[] = [];

      const { data: rpcData, error: rpcErr } = await db.rpc(
        "get_user_bookmark_summary_atomic",
        rpcParams
      );

      if (!rpcErr && rpcData && typeof rpcData === "object") {
        unreadCount = Math.max(0, Number((rpcData as any).unreadCount || 0));
        warmIds = Array.isArray((rpcData as any).bookmarkedAdIds)
          ? (rpcData as any).bookmarkedAdIds.map((id: unknown) => String(id))
          : [];
        totalBookmarks =
          (rpcData as any).totalBookmarks !== undefined && (rpcData as any).totalBookmarks !== null
            ? Math.max(0, Number((rpcData as any).totalBookmarks || 0))
            : warmIds.length;
        recordBookmarkDbSuccess();
      } else if (!rpcErr || isMissingRpcError(rpcErr)) {
        // Indexed fallback if migration RPC isn't applied yet in local dev
        const userId = await resolveUserIdByEmail(emailLower);
        let bmFallbackQuery = db
          .from("ad_bookmarks")
          .select("ad_id, created_at");
        bmFallbackQuery = userId
          ? bmFallbackQuery.eq("user_id", userId)
          : bmFallbackQuery.eq("user_email", emailLower);

        const [bookmarksRes, userRes] = await Promise.all([
          bmFallbackQuery
            .order("created_at", { ascending: false })
            .limit(500),
          db
            .from("users")
            .select("id, bookmarks_last_viewed_at")
            .eq("email", emailLower)
            .maybeSingle(),
        ]);

        if (userRes?.data?.id) {
          primeUserIdCache(emailLower, String(userRes.data.id));
        }

        if (bookmarksRes.error) {
          recordBookmarkDbFailure(bookmarksRes.error);
          return buildDegradedSummaryResponse(emailLower);
        }
        if (userRes?.error) {
          recordBookmarkDbFailure(userRes.error);
          return buildDegradedSummaryResponse(emailLower);
        }

        const rows = Array.isArray(bookmarksRes.data) ? bookmarksRes.data : [];
        const candidateIds = rows.map((r: any) => String(r.ad_id)).filter(Boolean);
        if (candidateIds.length > 0) {
          const activeRes = await db
            .from("addsactive")
            .select(
              "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
            )
            .in("id", candidateIds);

          if (activeRes.error) {
            recordBookmarkDbFailure(activeRes.error);
            return buildDegradedSummaryResponse(emailLower);
          }

          const nowMs = Date.now();
          const activeIdSet = new Set<string>();
          for (const a of activeRes.data || []) {
            const target = Number(a.impressions || 0);
            const count = Number(a.impression_count || 0);
            const plan = computeCampaignBroadeningPlan(a as any, nowMs);
            const expired =
              Boolean(a.completed_at) ||
              Boolean(a.is_paused) ||
              plan.isExpiredPlatformPost ||
              (target > 0 && count >= target);
            if (!expired) activeIdSet.add(String(a.id));
          }

          const bookmarkCreatedMap = new Map<string, number>();
          for (const r of rows) {
            const id = String(r.ad_id);
            if (activeIdSet.has(id)) {
              warmIds.push(id);
              bookmarkCreatedMap.set(id, new Date(r.created_at || 0).getTime());
            }
          }

          const dbLastViewedMs = userRes.data?.bookmarks_last_viewed_at
            ? new Date(userRes.data.bookmarks_last_viewed_at).getTime()
            : 0;
          const bufLastViewedMs = bufferedLastViewed ? new Date(bufferedLastViewed).getTime() : 0;
          const lastViewedMs = Math.max(
            Number.isFinite(dbLastViewedMs) ? dbLastViewedMs : 0,
            Number.isFinite(bufLastViewedMs) ? bufLastViewedMs : 0
          );

          if (warmIds.length > 0) {
            const MSG_PAGE_SIZE = 500;
            const MAX_MSG_PAGES = 20;
            const lastViewedIso = lastViewedMs > 0 ? new Date(lastViewedMs).toISOString() : null;
            let offset = 0;

            for (let page = 0; page < MAX_MSG_PAGES; page++) {
              let msgQuery: any = db
                .from("ad_bookmark_messages")
                .select("ad_id, created_at")
                .in("ad_id", warmIds);
              if (lastViewedIso && typeof msgQuery.gt === "function") {
                msgQuery = msgQuery.gt("created_at", lastViewedIso);
              }
              msgQuery = msgQuery.order("created_at", { ascending: false });
              if (typeof msgQuery.order === "function") {
                msgQuery = msgQuery.order("id", { ascending: false });
              }
              const canRange = typeof msgQuery.range === "function";
              const msgRes = canRange
                ? await msgQuery.range(offset, offset + MSG_PAGE_SIZE - 1)
                : await msgQuery.limit(MSG_PAGE_SIZE);

              if (msgRes?.error) {
                recordBookmarkDbFailure(msgRes.error);
                return buildDegradedSummaryResponse(emailLower);
              }

              const batch = Array.isArray(msgRes?.data) ? msgRes.data : [];
              let oldestInBatchMs = Infinity;
              for (const m of batch) {
                const adId = String(m.ad_id || "");
                if (!activeIdSet.has(adId)) continue;
                const msgMs = new Date(m.created_at || 0).getTime();
                if (Number.isFinite(msgMs) && msgMs < oldestInBatchMs) {
                  oldestInBatchMs = msgMs;
                }
                const bmMs = bookmarkCreatedMap.get(adId) || 0;
                if (msgMs > Math.max(bmMs, lastViewedMs)) {
                  unreadCount += 1;
                }
              }

              if (!canRange || batch.length < MSG_PAGE_SIZE) break;
              if (lastViewedMs > 0 && oldestInBatchMs <= lastViewedMs) break;
              offset += batch.length;
            }
          }
          totalBookmarks = warmIds.length;
        }
        recordBookmarkDbSuccess();
      } else {
        recordBookmarkDbFailure(rpcErr);
        return buildDegradedSummaryResponse(emailLower);
      }

      const written = await writeSummaryCaches(emailLower, {
        unreadCount,
        totalBookmarks,
        updatedAt: Date.now(),
      });
      await warmBookmarkIdsSetIfComplete(emailLower, warmIds, totalBookmarks);
      return {
        ...written,
        cacheState: "MISS",
      } as BookmarkSummary;
    } catch (err) {
      recordBookmarkDbFailure(err);
      return buildDegradedSummaryResponse(emailLower);
    } finally {
      releaseSlot?.();
    }
  });

  return attachScopedMembership(compactSummary);
}

export async function toggleBookmarkForUser(
  email: string,
  adId: string,
  action: "toggle" | "add" | "remove" = "toggle"
): Promise<{
  success: boolean;
  bookmarked?: boolean;
  changed?: boolean;
  wasPinned?: boolean;
  bookmarkCount?: number;
  pinCount?: number;
  totalBookmarks?: number;
  code?: string;
  error?: string;
  status?: number;
}> {
  const emailLower = normalizeEmail(email);
  const cleanAdId = String(adId || "").trim();
  if (!emailLower || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid ad identifier.", status: 400 };
  }

  let resolvedUserId: string | null | undefined;
  const getUserId = async (): Promise<string | null> => {
    if (resolvedUserId === undefined) {
      resolvedUserId = await resolveUserIdByEmail(emailLower);
    }
    return resolvedUserId;
  };

  if (action !== "remove") {
    const restriction = await getBookmarkRestrictionStatus(emailLower);
    if (restriction.unavailable) {
      return {
        success: false,
        code: "SERVICE_UNAVAILABLE",
        error:
          restriction.message ||
          "Bookmark access temporarily unavailable. Please try again in a moment.",
        status: 503,
      };
    }
    if (restriction.restricted) {
      let isExistingBookmark = false;
      if (action === "toggle" && !isBookmarkDbCircuitOpen()) {
        try {
          const userId = await getUserId();
          let existingRestrictionQuery = supabaseReadOnly
            .from("ad_bookmarks")
            .select("id");
          existingRestrictionQuery = userId
            ? existingRestrictionQuery.eq("user_id", userId)
            : existingRestrictionQuery.eq("user_email", emailLower);
          const existingRes = await existingRestrictionQuery
            .eq("ad_id", cleanAdId)
            .maybeSingle();
          isExistingBookmark = Boolean(existingRes?.data?.id);
        } catch {
          isExistingBookmark = false;
        }
      }

      if (!isExistingBookmark) {
        return {
          success: false,
          code: "BOOKMARK_RESTRICTED",
          error:
            restriction.message ||
            (restriction.permanent
              ? "Your bookmark privileges have been permanently restricted."
              : "Your bookmark privileges are temporarily restricted."),
          status: 403,
        };
      }
    }
  }

  if (isBookmarkDbCircuitOpen()) {
    return {
      success: false,
      code: "SERVICE_UNAVAILABLE",
      error: "Bookmark service is temporarily busy. Please retry shortly.",
      status: 503,
    };
  }

  const redisReady = isRedisReady();
  let releaseSlot: (() => void) | null = null;
  if (!redisReady) {
    releaseSlot = tryAcquireBookmarkDbSlot("write");
    if (!releaseSlot) {
      return {
        success: false,
        code: "RATE_SHED",
        error: "Bookmark service is temporarily busy. Please retry shortly.",
        status: 503,
      };
    }
  }

  try {
    let rpcResult: any = null;
    let rpcError: any = null;
    let usedFourArgRpc = true;

    try {
      const res = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
        p_user_email: emailLower,
        p_ad_id: cleanAdId,
        p_action: action,
        p_skip_ad_counter: redisReady,
      });
      rpcResult = res?.data;
      rpcError = res?.error;
    } catch (err) {
      rpcError = err;
    }

    if (rpcError && isMissingRpcError(rpcError)) {
      // Fallback to legacy 3-arg signature if 4-arg migration isn't deployed yet
      usedFourArgRpc = false;
      try {
        const res3 = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
          p_user_email: emailLower,
          p_ad_id: cleanAdId,
          p_action: action,
        });
        rpcResult = res3?.data;
        rpcError = res3?.error;
      } catch (err3) {
        rpcError = err3;
      }
    }

    if (!rpcError && rpcResult && typeof rpcResult === "object") {
      if ((rpcResult as any).success === false) {
        recordBookmarkDbSuccess();
        const code = String((rpcResult as any).code || "BOOKMARK_FAILED");
        return {
          success: false,
          code,
          error: String((rpcResult as any).error || "Unable to update bookmark."),
          status:
            code === "AD_EXPIRED"
              ? 410
              : code === "BOOKMARK_DISABLED" || code === "BOOKMARK_RESTRICTED"
                ? 403
                : code === "BUSY"
                  ? 503
                  : 400,
        };
      }
      recordBookmarkDbSuccess();
      const isBookmarked = Boolean((rpcResult as any).bookmarked);
      const changed =
        (rpcResult as any).changed !== undefined ? Boolean((rpcResult as any).changed) : true;
      const counterSkipped =
        usedFourArgRpc &&
        redisReady &&
        (rpcResult as any).counterSkipped !== false;
      if (counterSkipped && changed) {
        await bufferAdBookmarkCountDelta(cleanAdId, isBookmarked ? 1 : -1).catch(() => false);
      }
      const nextTotal = await updateCachedSummaryAfterToggle(
        emailLower,
        cleanAdId,
        isBookmarked,
        changed
      );
      return {
        success: true,
        bookmarked: isBookmarked,
        changed,
        ...((rpcResult as any).wasPinned !== undefined
          ? { wasPinned: Boolean((rpcResult as any).wasPinned) }
          : {}),
        bookmarkCount: Number((rpcResult as any).bookmarkCount || 0),
        ...((rpcResult as any).pinCount !== undefined && (rpcResult as any).pinCount !== null
          ? { pinCount: Math.max(0, Number((rpcResult as any).pinCount || 0)) }
          : {}),
        ...(typeof nextTotal === "number" ? { totalBookmarks: nextTotal } : {}),
      };
    }

    if (rpcError && !isMissingRpcError(rpcError)) {
      recordBookmarkDbFailure(rpcError);
      return {
        success: false,
        code: "DB_ERROR",
        error: (rpcError as any)?.message || "Unable to update bookmark.",
        status: 500,
      };
    }

    // Fallback direct table toggle when RPC is unavailable/unapplied
    const userId = await getUserId();
    const lookupExisting = async (cols: string) => {
      let q: any = supabaseAdmin.from("ad_bookmarks").select(cols);
      q = userId ? q.eq("user_id", userId) : q.eq("user_email", emailLower);
      return await q.eq("ad_id", cleanAdId).maybeSingle();
    };
    let existingRes = await lookupExisting("id, pinned_at");
    const supportsPinnedCol = !(
      existingRes?.error &&
      (String((existingRes.error as any)?.code || "") === "42703" ||
        /does not exist|schema cache/i.test(String((existingRes.error as any)?.message || "")))
    );
    if (!supportsPinnedCol) {
      existingRes = await lookupExisting("id");
    }
    const existing = existingRes?.data;
    const existingErr = existingRes?.error;

    if (existingErr) {
      recordBookmarkDbFailure(existingErr);
      return {
        success: false,
        code: "DB_ERROR",
        error: existingErr.message || "Unable to verify bookmark state.",
        status: 500,
      };
    }

    let bookmarked = false;
    let changed = false;
    let wasPinned: boolean | undefined = supportsPinnedCol ? false : undefined;
    if (action === "remove" || (action === "toggle" && existing)) {
      if (existing) {
        wasPinned = supportsPinnedCol ? Boolean((existing as any).pinned_at) : undefined;
        let delQuery = supabaseAdmin
          .from("ad_bookmarks")
          .delete();
        delQuery = userId
          ? delQuery.eq("user_id", userId)
          : delQuery.eq("user_email", emailLower);
        const { error: delErr } = await delQuery
          .eq("ad_id", cleanAdId);
        if (delErr) {
          recordBookmarkDbFailure(delErr);
          return {
            success: false,
            code: "DB_ERROR",
            error: delErr.message || "Unable to remove bookmark.",
            status: 500,
          };
        }
        changed = true;
      }
      bookmarked = false;
    } else {
      const primaryActiveRes = await supabaseAdmin
        .from("addsactive")
        .select(
          "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, allow_bookmark"
        )
        .eq("id", cleanAdId)
        .maybeSingle();
      let activeAd: Record<string, any> | null = primaryActiveRes.data as Record<string, any> | null;
      if (primaryActiveRes.error) {
        const fb = await supabaseAdmin
          .from("addsactive")
          .select(
            "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
          )
          .eq("id", cleanAdId)
          .maybeSingle();
        activeAd = fb.data as Record<string, any> | null;
      }
      if (activeAd && (activeAd as any).allow_bookmark === false) {
        recordBookmarkDbSuccess();
        return {
          success: false,
          code: "BOOKMARK_DISABLED",
          error: "Bookmarks are disabled for this campaign.",
          status: 403,
        };
      }
      const target = Number(activeAd?.impressions || 0);
      const count = Number(activeAd?.impression_count || 0);
      const plan = activeAd ? computeCampaignBroadeningPlan(activeAd as any, Date.now()) : null;
      if (
        !activeAd ||
        activeAd.completed_at ||
        activeAd.is_paused ||
        plan?.isExpiredPlatformPost ||
        (target > 0 && count >= target)
      ) {
        recordBookmarkDbSuccess();
        return {
          success: false,
          code: "AD_EXPIRED",
          error: "This ad is no longer active and cannot be bookmarked.",
          status: 410,
        };
      }
      const { error: upsertErr } = await supabaseAdmin
        .from("ad_bookmarks")
        .upsert(
          [
            {
              user_email: emailLower,
              ...(userId ? { user_id: userId } : {}),
              ad_id: cleanAdId,
            },
          ],
          { onConflict: "user_email,ad_id" }
        );
      if (upsertErr) {
        recordBookmarkDbFailure(upsertErr);
        return {
          success: false,
          code: "DB_ERROR",
          error: upsertErr.message || "Unable to save bookmark.",
          status: 500,
        };
      }
      bookmarked = true;
      changed = !existing;
    }

    const { count } = await supabaseAdmin
      .from("ad_bookmarks")
      .select("id", { count: "exact", head: true })
      .eq("ad_id", cleanAdId);
    const nextCount = Number(count || 0);
    let nextPinCount: number | undefined;
    const adUpdatePayload: Record<string, number> = { bookmark_count: nextCount };
    if (supportsPinnedCol && changed && !bookmarked && wasPinned) {
      try {
        const { data: pinRow } = await supabaseAdmin
          .from("addsactive")
          .select("pin_count")
          .eq("id", cleanAdId)
          .maybeSingle();
        if (pinRow && typeof (pinRow as any).pin_count === "number") {
          nextPinCount = Math.max(0, Number((pinRow as any).pin_count) - 1);
          adUpdatePayload.pin_count = nextPinCount;
        }
      } catch {}
    }
    await supabaseAdmin.from("addsactive").update(adUpdatePayload).eq("id", cleanAdId);

    recordBookmarkDbSuccess();
    const nextTotal = await updateCachedSummaryAfterToggle(
      emailLower,
      cleanAdId,
      bookmarked,
      changed
    );
    return {
      success: true,
      bookmarked,
      changed,
      ...(wasPinned !== undefined ? { wasPinned } : {}),
      bookmarkCount: nextCount,
      ...(typeof nextPinCount === "number" ? { pinCount: nextPinCount } : {}),
      ...(typeof nextTotal === "number" ? { totalBookmarks: nextTotal } : {}),
    };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return {
      success: false,
      code: "DB_ERROR",
      error: (err as any)?.message || "Unable to update bookmark.",
      status: 500,
    };
  } finally {
    releaseSlot?.();
  }
}

export async function pinBookmarkForUser(
  email: string,
  adId: string,
  action: "pin" | "unpin" | "toggle" = "toggle"
): Promise<{
  success: boolean;
  adId?: string;
  pinned?: boolean;
  changed?: boolean;
  pinnedAt?: string | null;
  pinnedCount?: number;
  maxPins?: number;
  pinnedAdIds?: string[];
  pinCount?: number;
  code?: string;
  error?: string;
  status?: number;
}> {
  const emailLower = normalizeEmail(email);
  const cleanAdId = String(adId || "").trim();
  const normalizedAction =
    action === "pin" ? "pin" : action === "unpin" ? "unpin" : "toggle";

  if (!emailLower || !UUID_REGEX.test(cleanAdId)) {
    return {
      success: false,
      code: "INVALID_INPUT",
      error: "Invalid ad identifier.",
      status: 400,
    };
  }

  if (isBookmarkDbCircuitOpen()) {
    return {
      success: false,
      code: "SERVICE_UNAVAILABLE",
      error: "Bookmark service is temporarily busy. Please retry shortly.",
      status: 503,
    };
  }

  let releaseSlot: (() => void) | null = null;
  if (!isRedisReady()) {
    releaseSlot = tryAcquireBookmarkDbSlot("write");
    if (!releaseSlot) {
      return {
        success: false,
        code: "RATE_SHED",
        error: "Bookmark service is temporarily busy. Please retry shortly.",
        status: 503,
      };
    }
  }

  try {
    const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
      "pin_ad_bookmark_atomic",
      {
        p_user_email: emailLower,
        p_ad_id: cleanAdId,
        p_action: normalizedAction,
      }
    );

    if (rpcError) {
      if (isMissingRpcError(rpcError)) {
        return {
          success: false,
          code: "MIGRATION_REQUIRED",
          error: "Pinning bookmarks is temporarily unavailable until the database update is applied.",
          status: 503,
        };
      }
      recordBookmarkDbFailure(rpcError);
      return {
        success: false,
        code: "DB_ERROR",
        error: (rpcError as any)?.message || "Unable to update pinned bookmark.",
        status: 500,
      };
    }

    if (!rpcResult || typeof rpcResult !== "object") {
      recordBookmarkDbFailure(new Error("Empty pin RPC response"));
      return {
        success: false,
        code: "DB_ERROR",
        error: "Unable to update pinned bookmark.",
        status: 500,
      };
    }

    recordBookmarkDbSuccess();
    const resObj = rpcResult as Record<string, any>;
    const pinnedAdIds = Array.isArray(resObj.pinnedAdIds)
      ? resObj.pinnedAdIds.map((id: unknown) => String(id || "").trim()).filter(Boolean)
      : undefined;
    const pinnedCount =
      resObj.pinnedCount !== undefined && resObj.pinnedCount !== null
        ? Math.max(0, Number(resObj.pinnedCount || 0))
        : undefined;
    const maxPins =
      resObj.maxPins !== undefined && resObj.maxPins !== null
        ? Math.max(1, Number(resObj.maxPins || MAX_PINNED_BOOKMARKS))
        : MAX_PINNED_BOOKMARKS;

    if (resObj.success === false) {
      const code = String(resObj.code || "PIN_FAILED");
      const status =
        code === "PIN_LIMIT_REACHED"
          ? 409
          : code === "NOT_BOOKMARKED"
            ? 404
            : code === "AD_EXPIRED"
              ? 410
              : code === "BUSY"
                ? 503
                : 400;
      return {
        success: false,
        code,
        error: String(resObj.error || "Unable to update pinned bookmark."),
        status,
        ...(typeof pinnedCount === "number" ? { pinnedCount } : {}),
        maxPins,
        ...(pinnedAdIds ? { pinnedAdIds } : {}),
      };
    }

    return {
      success: true,
      adId: cleanAdId,
      pinned: Boolean(resObj.pinned),
      changed: resObj.changed !== undefined ? Boolean(resObj.changed) : true,
      pinnedAt: typeof resObj.pinnedAt === "string" ? resObj.pinnedAt : null,
      ...(typeof pinnedCount === "number" ? { pinnedCount } : {}),
      maxPins,
      ...(pinnedAdIds ? { pinnedAdIds } : {}),
      ...(typeof resObj.pinCount === "number" && Number.isFinite(resObj.pinCount)
        ? { pinCount: Math.max(0, Number(resObj.pinCount)) }
        : {}),
    };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return {
      success: false,
      code: "DB_ERROR",
      error: (err as any)?.message || "Unable to update pinned bookmark.",
      status: 500,
    };
  } finally {
    releaseSlot?.();
  }
}
