import { errorResponse, getCorsHeaders, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { getBufferRoutedAndLegacyKeysEdge, resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import {
  coalesceEdgeRequest,
  deleteEdgeL1Summary,
  type EdgeBookmarkSummary,
  getEdgeL1MessageCooldown,
  getEdgeL1Summary,
  isEdgeDbCircuitOpen,
  isEdgeUpstashConfigured,
  markEdgeLastViewedFallbackWritten,
  recordEdgeDbFailure,
  recordEdgeDbSuccess,
  setEdgeL1MessageCooldown,
  setEdgeL1Summary,
  shouldThrottleEdgeLastViewedFallback,
  tryAcquireEdgeDbSlot,
} from "../_shared/bookmarkCostGuard.ts";
import { verifyBookmarkSendTokenEdge } from "../_shared/bookmarkSendToken.ts";
import { getBookmarkRestrictionStatusEdge } from "../_shared/bookmarkRestrictionGuard.ts";
import {
  hydrateEdgePublisherProfiles,
  sanitizeEdgePublicFeedItems,
  signEarnTokenEdge,
} from "./feedProfiles.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";

const BOOKMARK_SUMMARY_TTL_SEC = 90;
const BOOKMARK_IDS_TTL_SEC = 900;
const BOOKMARK_SUMMARY_SCHEMA_VERSION = 1;
const MAX_BOOKMARK_CHECK_IDS = 200;
const BOOKMARK_MSG_COOLDOWN_SEC = 86_400;
export const BOOKMARK_MSG_SHARD_COUNT = 16;
export const BOOKMARK_MSG_SHARD_CAP = 100_000;
export const BOOKMARK_MSG_BUCKET_MS = 10_000;
export const BOOKMARK_MSG_PENDING_BUCKET_COUNT = 18; // 3m read-your-writes overlay across worker stalls
const BOOKMARK_MSG_PENDING_TTL_SEC =
  (BOOKMARK_MSG_BUCKET_MS / 1000) * BOOKMARK_MSG_PENDING_BUCKET_COUNT + 10; // 190s

const bookmarkSummaryCacheKey = (email: string) => `bookmark:summary:${email}`;
export const bookmarkIdsCacheKey = (email: string) => `bookmark:ids:${email}`;
const bookmarkLastViewedCacheKey = (email: string) => `bookmark:last_viewed:${email}`;
const bookmarkMsgCooldownKey = (adId: string) => {
  const cleanAdId = String(adId || "").trim();
  const shard = getBookmarkMsgShard(cleanAdId);
  return `bookmark:{bm_s${shard}}:msg_cd:${cleanAdId}`;
};
const bookmarkMsgPendingKey = (adId: string) => `bookmark:msg_pending:${adId}`;
const adDetailCacheKey = (adId: string) => `ad:detail:${adId}`;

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

export function getBookmarkMsgShard(adId: string): number {
  const normalized = String(adId || "").trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % BOOKMARK_MSG_SHARD_COUNT;
}

export function getBookmarkMsgShardKey(shard: number): string {
  return `queue:{bm_s${shard}}:bookmark_messages:${shard}`;
}

export function getPendingBookmarkMsgBucketKey(nowMs = Date.now()): string {
  return `pending:bm_msg:${Math.floor(nowMs / BOOKMARK_MSG_BUCKET_MS)}`;
}

export function packBookmarkQueueEntry(payload: {
  adId: string;
  advertiserEmail: string;
  message: string;
  sentAt: string | number;
}): string {
  const cleanAdId = String(payload.adId || "").trim();
  const cleanEmail = String(payload.advertiserEmail || "").toLowerCase().trim();
  const parsedMs =
    typeof payload.sentAt === "number"
      ? payload.sentAt
      : Date.parse(String(payload.sentAt || ""));
  const epochSec = Math.floor((Number.isFinite(parsedMs) ? parsedMs : Date.now()) / 1000);
  const safeMsg = String(payload.message || "")
    .replace(/[\r\n|]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return `v1|${cleanAdId}|${cleanEmail}|${epochSec}|${safeMsg}`;
}

// Single-slot atomic cooldown + shard cap check + enqueue (`KEYS[1]` = cooldown, `KEYS[2]` = shard list;
// both carry `{bm_s<shard>}` for Redis Cluster CROSSSLOT safety). Pending bucket overlay & cache invalidations
// run in a follow-up pipeline right after `OK` so `pending:bm_msg:<bucket>` readers remain unchanged.
export const LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG = `
local existingCd = redis.call('GET', KEYS[1])
if existingCd and existingCd ~= '' then
  return {0, 'COOLDOWN', existingCd}
end
local cap = tonumber(ARGV[3]) or 100000
local qlen = redis.call('LLEN', KEYS[2])
if qlen >= cap then
  return {0, 'QUEUE_FULL', tostring(qlen)}
end
local ok = redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]) or 86400, 'NX')
if not ok then
  local raceCd = redis.call('GET', KEYS[1])
  return {0, 'COOLDOWN', raceCd or ARGV[1]}
end
local newLen = redis.call('RPUSH', KEYS[2], ARGV[4])
return {1, 'OK', tostring(newLen)}
`;

function parsePendingBookmarkMessageEdge(
  raw: unknown,
): { message: string; sentAt: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return {
          message: parsed.message.trim(),
          sentAt: String(parsed.sentAt || new Date().toISOString()),
        };
      }
    } catch {}
    return null;
  }
  const sepIdx = trimmed.indexOf("|");
  if (sepIdx > 0) {
    const epochSec = Number(trimmed.slice(0, sepIdx).trim());
    const message = trimmed.slice(sepIdx + 1).trim();
    if (Number.isFinite(epochSec) && epochSec > 0 && message) {
      return {
        message,
        sentAt: new Date(epochSec * 1000).toISOString(),
      };
    }
  }
  return null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CHAR_WHITELIST_REGEX = /^[A-Za-z0-9\s.,?!'\u2019\-:/()%$\u20A6]+$/;
const URL_OR_DOMAIN_REGEX =
  /\/\/|\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.[a-z]{2,}\b/i;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text|image|application|video|audio|xml|multipart)(?:\s*[\/;,]|$)|onerror\s*=|onload\s*=|--|\/\*|\*\/|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

function validateBookmarkMessageEdge(raw: unknown): { valid: boolean; sanitized: string; error?: string } {
  if (typeof raw !== "string") return { valid: false, sanitized: "", error: "Please enter a message." };
  const normalized = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!normalized) return { valid: false, sanitized: "", error: "Message cannot be empty." };
  if (normalized.length > 180) {
    return { valid: false, sanitized: normalized.slice(0, 180), error: "Message must be 180 characters or fewer." };
  }
  if (!SAFE_CHAR_WHITELIST_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Only letters, numbers, spaces, and basic sales punctuation (. , ? ! ' - : / ( ) % $ ₦) are allowed. Links, scripts, and emojis are blocked.",
    };
  }
  if (URL_OR_DOMAIN_REGEX.test(normalized) || SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Links, scripts, or blocked terms are not allowed." };
  }
  return { valid: true, sanitized: normalized };
}

function computeSummaryWeakEtag(summary: {
  unreadCount: number;
  totalBookmarks: number;
  version?: number;
  updatedAt?: number;
}): string {
  const version = summary.version ?? BOOKMARK_SUMMARY_SCHEMA_VERSION;
  const updatedAt = summary.updatedAt ?? 0;
  const input = `v${version}:${summary.unreadCount}:${summary.totalBookmarks}:${updatedAt}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `W/"bm-${summary.unreadCount}-${summary.totalBookmarks}-${hash.toString(16)}"`;
}

function computeScopedSummaryWeakEtag(
  baseEtag: string,
  matchedAdIds: string[],
  requestedAdIds: string[] = [],
): string {
  const input = `${baseEtag}:${[...requestedAdIds].sort().join(",")}:${[...matchedAdIds].sort().join(",")}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `W/"bms-${matchedAdIds.length}-${hash.toString(16)}"`;
}

function parseCompactSummaryEdge(raw: unknown): EdgeBookmarkSummary | null {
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
      : computeSummaryWeakEtag({
          unreadCount,
          totalBookmarks,
          version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
          updatedAt,
        });
  return {
    unreadCount,
    totalBookmarks,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt,
    etag,
  };
}

function serializeCompactSummaryEdge(summary: EdgeBookmarkSummary): string {
  const unreadCount = Math.max(0, Number(summary.unreadCount || 0));
  const totalBookmarks = Math.max(0, Number(summary.totalBookmarks || 0));
  const updatedAt = Math.max(0, Number(summary.updatedAt ?? Date.now()));
  const etag =
    summary.etag ||
    computeSummaryWeakEtag({
      unreadCount,
      totalBookmarks,
      version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
      updatedAt,
    });
  // Strictly compact JSON — NEVER store bookmarkedAdIds array in bookmark:summary
  return JSON.stringify({
    unreadCount,
    totalBookmarks,
    etag,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt,
  });
}

async function warmBookmarkIdsSetEdge(
  cleanEmail: string,
  ids: string[],
  totalBookmarks: number,
): Promise<void> {
  if (!isEdgeUpstashConfigured() || !cleanEmail) return;
  const setKey = bookmarkIdsCacheKey(cleanEmail);
  if (totalBookmarks <= 0) {
    await upstashPipeline([["DEL", setKey]]).catch(() => null);
    return;
  }
  // Never write a partial Set when totalBookmarks exceeds the bounded RPC window (e.g. 50,000 bookmarks)
  if (totalBookmarks > ids.length) return;
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    await upstashPipeline([["DEL", setKey]]).catch(() => null);
    return;
  }
  await upstashPipeline([
    ["DEL", setKey],
    ["SADD", setKey, ...uniqueIds],
    ["EXPIRE", setKey, String(BOOKMARK_IDS_TTL_SEC)],
  ]).catch(() => null);
}

async function updateBookmarkIdsSetAfterToggleEdge(
  cleanEmail: string,
  adId: string,
  isBookmarked: boolean,
): Promise<void> {
  if (!isEdgeUpstashConfigured() || !cleanEmail || !adId) return;
  const setKey = bookmarkIdsCacheKey(cleanEmail);
  if (!isBookmarked) {
    await upstashPipeline([["SREM", setKey, adId]]).catch(() => null);
    return;
  }
  const evalRes = await upstashPipeline([
    ["EVAL", LUA_ADD_TO_EXISTING_BOOKMARK_SET, 1, setKey, adId, String(BOOKMARK_IDS_TTL_SEC)],
  ]).catch(() => null);
  if (Array.isArray(evalRes) && !evalRes[0]?.error) {
    return;
  }
  const existsRes = await upstashPipeline([["EXISTS", setKey]]).catch(() => null);
  if (Number(existsRes?.[0]?.result || 0) === 1) {
    await upstashPipeline([
      ["SADD", setKey, adId],
      ["EXPIRE", setKey, String(BOOKMARK_IDS_TTL_SEC)],
    ]).catch(() => null);
  }
}

export async function checkBookmarkedAdIdsEdge(
  // deno-lint-ignore no-explicit-any
  supabaseReadOnly: any,
  cleanEmail: string,
  candidateAdIds: string[],
  options: { knownTotalBookmarks?: number } = {},
): Promise<{
  bookmarkedAdIds: string[];
  bookmarkedMap: Record<string, boolean>;
  source: "empty" | "redis" | "db" | "skipped";
}> {
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(candidateAdIds) ? candidateAdIds : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean),
    ),
  ).slice(0, MAX_BOOKMARK_CHECK_IDS);

  const bookmarkedMap: Record<string, boolean> = {};
  for (const id of uniqueIds) bookmarkedMap[id] = false;

  if (!cleanEmail || uniqueIds.length === 0 || options.knownTotalBookmarks === 0) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "empty" };
  }

  const validUuidIds = uniqueIds.filter((id) => UUID_REGEX.test(id));
  if (validUuidIds.length === 0) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "empty" };
  }

  if (isEdgeUpstashConfigured()) {
    const setKey = bookmarkIdsCacheKey(cleanEmail);
    const pipeRes = await upstashPipeline([
      ["EXISTS", setKey],
      ["SMISMEMBER", setKey, ...validUuidIds],
    ]).catch(() => null);
    if (Array.isArray(pipeRes) && pipeRes.length === 2) {
      const existsVal = Number(pipeRes[0]?.result || 0);
      const memberEntry = pipeRes[1];
      if (existsVal === 1 && !memberEntry?.error && Array.isArray(memberEntry?.result)) {
        const flags = memberEntry.result as unknown[];
        const hits: string[] = [];
        for (let i = 0; i < validUuidIds.length; i++) {
          if (Number(flags[i] || 0) === 1) {
            const id = validUuidIds[i];
            hits.push(id);
            bookmarkedMap[id] = true;
          }
        }
        return { bookmarkedAdIds: hits, bookmarkedMap, source: "redis" };
      }
      if (
        existsVal === 1 &&
        memberEntry?.error &&
        /unknown command/i.test(String(memberEntry.error))
      ) {
        const fbRes = await upstashPipeline(
          validUuidIds.map((id) => ["SISMEMBER", setKey, id]),
        ).catch(() => null);
        if (
          Array.isArray(fbRes) &&
          fbRes.length === validUuidIds.length &&
          fbRes.every((r) => !r?.error)
        ) {
          const hits: string[] = [];
          for (let i = 0; i < validUuidIds.length; i++) {
            if (Number(fbRes[i]?.result || 0) === 1) {
              const id = validUuidIds[i];
              hits.push(id);
              bookmarkedMap[id] = true;
            }
          }
          return { bookmarkedAdIds: hits, bookmarkedMap, source: "redis" };
        }
      }
    }
  }

  if (isEdgeDbCircuitOpen()) {
    return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
  }

  try {
    const userId = await resolveUserIdByEmailEdge(supabaseReadOnly, cleanEmail);
    let bmQuery = supabaseReadOnly
      .from("ad_bookmarks")
      .select("ad_id");
    bmQuery = userId
      ? bmQuery.eq("user_id", userId)
      : bmQuery.eq("user_email", cleanEmail);
    const { data: bmRows, error: bmErr } = await bmQuery.in("ad_id", validUuidIds);
    if (bmErr || !Array.isArray(bmRows)) {
      if (bmErr) recordEdgeDbFailure(bmErr);
      return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
    }
    recordEdgeDbSuccess();
    const hits: string[] = [];
    for (const row of bmRows as Array<Record<string, unknown>>) {
      const id = String(row?.ad_id || "").trim();
      if (id && id in bookmarkedMap) {
        if (!bookmarkedMap[id]) hits.push(id);
        bookmarkedMap[id] = true;
      }
    }
    return { bookmarkedAdIds: hits, bookmarkedMap, source: "db" };
  } catch (err) {
    recordEdgeDbFailure(err);
    return { bookmarkedAdIds: [], bookmarkedMap, source: "skipped" };
  }
}

function matchesIfNoneMatch(req: Request | undefined, etag: string): boolean {
  const header = req?.headers.get("if-none-match");
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const cleanTarget = etag.replace(/^W\//, "");
  return trimmed.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === etag || candidate.replace(/^W\//, "") === cleanTarget;
  });
}

function summaryNotModifiedResponse(etag: string, cacheState: string, req?: Request): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ...getCorsHeaders(req),
      ETag: etag,
      "Cache-Control": "private, no-cache, must-revalidate",
      "X-Cache": cacheState,
    },
  });
}

const SAFE_ISO_TS_RE =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:?[0-9]{2})$/;

function normalizeIsoPreservingMicrosEdge(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = SAFE_ISO_TS_RE.exec(trimmed);
  if (m) {
    const [, datePart, timePart, rawFrac = "", rawOffset] = m;
    const normalizedOffset =
      rawOffset === "Z" || rawOffset.includes(":")
        ? rawOffset
        : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
    const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
    if (Number.isNaN(wholeSecMs)) return null;
    const utcBase = new Date(wholeSecMs).toISOString().slice(0, 19);
    const trimmedFrac = rawFrac ? rawFrac.slice(0, 6).replace(/0+$/, "") : "";
    const frac = trimmedFrac.length > 3 ? trimmedFrac : trimmedFrac.padEnd(3, "0");
    return `${utcBase}.${frac}Z`;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return new Date(parsedMs).toISOString();
}

function compareIsoDescEdge(a: string | null | undefined, b: string | null | undefined): number {
  const split = (raw: string | null | undefined): { sec: number; micros: number } | null => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const m = SAFE_ISO_TS_RE.exec(trimmed);
    if (m) {
      const [, datePart, timePart, rawFrac = "", rawOffset] = m;
      const normalizedOffset =
        rawOffset === "Z" || rawOffset.includes(":")
          ? rawOffset
          : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
      const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
      if (Number.isNaN(wholeSecMs)) return null;
      const micros = Number((rawFrac || "").slice(0, 6).padEnd(6, "0"));
      return { sec: Math.floor(wholeSecMs / 1000), micros: Number.isFinite(micros) ? micros : 0 };
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    return { sec: Math.floor(ms / 1000), micros: (ms % 1000) * 1000 };
  };
  const pa = split(a);
  const pb = split(b);
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  if (pb.sec !== pa.sec) return pb.sec - pa.sec;
  return pb.micros - pa.micros;
}

function encodeBookmarkCursor(sortTs: string, adId: string, pinnedAt?: string | null): string {
  const payload: Record<string, string> = {
    sortTs: normalizeIsoPreservingMicrosEdge(sortTs) || sortTs,
    adId,
  };
  const normalizedPin = normalizeIsoPreservingMicrosEdge(pinnedAt);
  if (normalizedPin) {
    payload.pinnedAt = normalizedPin;
  }
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBookmarkCursor(
  raw: unknown,
): { sortTs: string; adId: string; pinnedAt: string | null } | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const b64 = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const sortTs = normalizeIsoPreservingMicrosEdge(parsed?.sortTs);
    const adId = typeof parsed?.adId === "string" ? parsed.adId.trim().toLowerCase() : "";
    if (!sortTs || !UUID_REGEX.test(adId)) {
      return null;
    }
    return {
      sortTs,
      adId,
      pinnedAt: normalizeIsoPreservingMicrosEdge(parsed?.pinnedAt),
    };
  } catch {
    return null;
  }
}

function buildSummaryResponse(
  summary: EdgeBookmarkSummary,
  cacheState: string,
  req?: Request,
  scoped?: { bookmarkedAdIds: string[]; bookmarkedMap: Record<string, boolean>; requestedAdIds: string[] },
  membershipSkipped = false,
): Response {
  if (summary.degraded) {
    return jsonResponse(
      {
        success: true,
        unreadCount: 0,
        totalBookmarks: 0,
        version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
        degraded: true,
      },
      200,
      {
        "Retry-After": "60",
        "X-Guard": "DB-SHED",
        "Cache-Control": "no-store",
      },
      req,
    );
  }
  const baseEtag = summary.etag || computeSummaryWeakEtag(summary);
  const etag = scoped
    ? computeScopedSummaryWeakEtag(baseEtag, scoped.bookmarkedAdIds, scoped.requestedAdIds)
    : baseEtag;
  if (!membershipSkipped && matchesIfNoneMatch(req, etag)) {
    return summaryNotModifiedResponse(etag, cacheState, req);
  }
  return jsonResponse(
    {
      success: true,
      unreadCount: summary.unreadCount,
      totalBookmarks: summary.totalBookmarks,
      version: summary.version ?? BOOKMARK_SUMMARY_SCHEMA_VERSION,
      updatedAt: summary.updatedAt ?? 0,
      etag,
      ...(membershipSkipped ? { membershipSkipped: true } : {}),
      ...(scoped
        ? {
            bookmarkedAdIds: scoped.bookmarkedAdIds,
            bookmarkedMap: scoped.bookmarkedMap,
          }
        : {}),
    },
    200,
    {
      ETag: etag,
      "Cache-Control": membershipSkipped
        ? "no-store, no-cache, must-revalidate, max-age=0"
        : "private, no-cache, must-revalidate",
      "X-Cache": cacheState,
    },
    req,
  );
}

export async function handleGetBookmarkSummary(
  // deno-lint-ignore no-explicit-any
  supabaseReadOnly: any,
  cleanEmail: string,
  req?: Request,
  body?: Record<string, unknown>,
): Promise<Response> {
  const rawAdIds = Array.isArray(body?.adIds)
    ? (body.adIds as unknown[])
    : Array.isArray(body?.ad_ids)
    ? (body.ad_ids as unknown[])
    : [];
  const requestedAdIds = Array.from(
    new Set(rawAdIds.map((id) => String(id || "").trim()).filter(Boolean)),
  ).slice(0, MAX_BOOKMARK_CHECK_IDS);

  const finalize = async (summary: EdgeBookmarkSummary, cacheState: string): Promise<Response> => {
    if (requestedAdIds.length === 0 || summary.degraded) {
      return buildSummaryResponse(summary, cacheState, req);
    }
    const scoped = await checkBookmarkedAdIdsEdge(supabaseReadOnly, cleanEmail, requestedAdIds, {
      knownTotalBookmarks: summary.totalBookmarks,
    });
    if (scoped.source === "skipped") {
      return buildSummaryResponse(summary, cacheState, req, undefined, true);
    }
    return buildSummaryResponse(summary, cacheState, req, {
      bookmarkedAdIds: scoped.bookmarkedAdIds,
      bookmarkedMap: scoped.bookmarkedMap,
      requestedAdIds,
    });
  };

  const l1Hit = getEdgeL1Summary(cleanEmail);
  if (l1Hit && l1Hit.isFresh) {
    return finalize(l1Hit.summary, "L1-HIT");
  }

  const cacheKey = bookmarkSummaryCacheKey(cleanEmail);
  const lastViewedKey = bookmarkLastViewedCacheKey(cleanEmail);
  const redisRes = await upstashPipeline([
    ["GET", cacheKey],
    ["GET", lastViewedKey],
  ]).catch(() => null);

  const cachedRaw = redisRes?.[0]?.result;
  const lastViewedOverride =
    typeof redisRes?.[1]?.result === "string" && redisRes[1].result.trim()
      ? redisRes[1].result.trim()
      : null;

  if (typeof cachedRaw === "string" && cachedRaw) {
    try {
      const compact = parseCompactSummaryEdge(JSON.parse(cachedRaw));
      if (compact) {
        setEdgeL1Summary(cleanEmail, compact);
        return finalize(compact, "L2-HIT");
      }
    } catch {}
  }

  const fetched = await coalesceEdgeRequest<{ summary: EdgeBookmarkSummary; cacheState: string }>(
    `bm-summary:${cleanEmail}`,
    async () => {
      const releaseSlot = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("read") : null;
      if (!releaseSlot) {
        if (l1Hit?.summary) {
          return { summary: l1Hit.summary, cacheState: "STALE-L1" };
        }
        return {
          summary: {
            unreadCount: 0,
            totalBookmarks: 0,
            version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
            updatedAt: 0,
            degraded: true,
          },
          cacheState: "DEGRADED",
        };
      }

      try {
        const rpcArgs: Record<string, unknown> = { p_user_email: cleanEmail };
        if (lastViewedOverride) {
          rpcArgs.p_last_viewed_override = lastViewedOverride;
        }
        let { data, error } = await supabaseReadOnly.rpc("get_user_bookmark_summary_atomic", rpcArgs);
        if (error && lastViewedOverride && String(error?.code || "") === "PGRST202") {
          const retry = await supabaseReadOnly.rpc("get_user_bookmark_summary_atomic", {
            p_user_email: cleanEmail,
          });
          data = retry.data;
          error = retry.error;
        }

        if (!error && data && typeof data === "object") {
          recordEdgeDbSuccess();
          const row = data as Record<string, unknown>;
          const warmIds = Array.isArray(row.bookmarkedAdIds)
            ? row.bookmarkedAdIds.map((id: unknown) => String(id))
            : [];
          const unreadCount = Math.max(0, Number(row.unreadCount || 0));
          const totalBookmarks =
            row.totalBookmarks !== undefined && row.totalBookmarks !== null
              ? Math.max(0, Number(row.totalBookmarks || 0))
              : warmIds.length;
          const updatedAt = Date.now();
          const summary: EdgeBookmarkSummary = {
            unreadCount,
            totalBookmarks,
            version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
            updatedAt,
            etag: computeSummaryWeakEtag({
              unreadCount,
              totalBookmarks,
              version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
              updatedAt,
            }),
          };
          setEdgeL1Summary(cleanEmail, summary);
          await upstashPipeline([
            [
              "SET",
              cacheKey,
              serializeCompactSummaryEdge(summary),
              "EX",
              String(BOOKMARK_SUMMARY_TTL_SEC),
            ],
          ]).catch(() => null);
          await warmBookmarkIdsSetEdge(cleanEmail, warmIds, totalBookmarks);
          return { summary, cacheState: "MISS" };
        }

        recordEdgeDbFailure(error);
      } catch (err) {
        recordEdgeDbFailure(err);
      } finally {
        releaseSlot();
      }

      if (l1Hit?.summary) {
        return { summary: l1Hit.summary, cacheState: "STALE-L1" };
      }
      return {
        summary: {
          unreadCount: 0,
          totalBookmarks: 0,
          version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
          updatedAt: 0,
          degraded: true,
        },
        cacheState: "DEGRADED",
      };
    },
  );

  return finalize(fetched.summary, fetched.cacheState);
}

async function markBookmarksViewedWriteBehind(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  pageBookmarkedAdIds: string[],
  hasMore: boolean,
  cachedSummaryRaw: unknown,
  upstashAvailable: boolean,
): Promise<void> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let existingTotal = pageBookmarkedAdIds.length;

  const l1 = getEdgeL1Summary(cleanEmail);
  if (hasMore && l1?.summary) {
    existingTotal = Math.max(pageBookmarkedAdIds.length, l1.summary.totalBookmarks);
  } else if (hasMore && typeof cachedSummaryRaw === "string" && cachedSummaryRaw) {
    try {
      const parsed = parseCompactSummaryEdge(JSON.parse(cachedSummaryRaw));
      if (parsed) {
        existingTotal = Math.max(pageBookmarkedAdIds.length, parsed.totalBookmarks);
      }
    } catch {}
  }

  const nextSummary: EdgeBookmarkSummary = {
    unreadCount: 0,
    totalBookmarks: existingTotal,
    version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
    updatedAt: nowMs,
    etag: computeSummaryWeakEtag({
      unreadCount: 0,
      totalBookmarks: existingTotal,
      version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
      updatedAt: nowMs,
    }),
  };
  setEdgeL1Summary(cleanEmail, nextSummary);

  if (upstashAvailable) {
    const lastViewedBufferKey = resolveBufferShardKeyEdge("buffer:{bookmark_last_viewed}", cleanEmail);
    const pipeRes = await upstashPipeline([
      ["HSET", lastViewedBufferKey, cleanEmail, nowIso],
      ["SET", bookmarkLastViewedCacheKey(cleanEmail), nowIso, "EX", "300"],
      [
        "SET",
        bookmarkSummaryCacheKey(cleanEmail),
        serializeCompactSummaryEdge(nextSummary),
        "EX",
        String(BOOKMARK_SUMMARY_TTL_SEC),
      ],
    ]).catch(() => null);
    if (!hasMore) {
      await warmBookmarkIdsSetEdge(cleanEmail, pageBookmarkedAdIds, existingTotal);
    }
    if (Array.isArray(pipeRes)) {
      return;
    }
  }

  if (!isEdgeDbCircuitOpen() && !shouldThrottleEdgeLastViewedFallback(cleanEmail)) {
    const { error } = await Promise.resolve(
      supabaseAdmin.rpc("mark_bookmarks_viewed_atomic", { p_user_email: cleanEmail }),
    ).catch((err: unknown) => ({ error: err }));
    if (!error) {
      markEdgeLastViewedFallbackWritten(cleanEmail);
    }
  }
}

export async function handleGetBookmarks(
  // deno-lint-ignore no-explicit-any
  supabaseReadOnly: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any = supabaseReadOnly,
): Promise<Response> {
  const rawLimit = Number(body?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 20;
  const decodedCursor = decodeBookmarkCursor(body?.cursor);
  const markViewed = body?.peek !== true && !decodedCursor;

  const releaseSlot = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("read") : null;
  if (!releaseSlot) {
    return jsonResponse(
      {
        success: false,
        error: "Bookmarks are temporarily busy. Please try again shortly.",
        retryAfter: 15,
      },
      503,
      { "Retry-After": "15", "X-Guard": "DB-SHED" },
    );
  }

  let rawPageRows: Array<Record<string, unknown>> = [];
  let viewerRow: { id?: unknown; mutuals?: unknown } | null = null;

  try {
    const [initialPageRes, viewerRes] = await Promise.all([
      supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
        p_user_email: cleanEmail,
        p_limit: limit,
        p_cursor_sort_ts: decodedCursor?.sortTs ?? null,
        p_cursor_ad_id: decodedCursor?.adId ?? null,
        p_cursor_pinned_at: decodedCursor?.pinnedAt ?? null,
      }),
      supabaseReadOnly.from("users").select("id, mutuals").eq("email", cleanEmail).maybeSingle(),
    ]);

    let pageRes = initialPageRes;
    if (
      pageRes?.error &&
      (String(pageRes.error?.code || "") === "PGRST202" ||
        String(pageRes.error?.code || "") === "42883")
    ) {
      pageRes = await supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
        p_user_email: cleanEmail,
        p_limit: limit,
        p_cursor_sort_ts: decodedCursor?.sortTs ?? null,
        p_cursor_ad_id: decodedCursor?.adId ?? null,
      });
    }

    viewerRow = viewerRes?.data || null;
    const viewerUuid =
      typeof viewerRow?.id === "string" && UUID_REGEX.test(viewerRow.id.trim())
        ? viewerRow.id.trim().toLowerCase()
        : null;
    if (viewerUuid) {
      primeUserIdCacheEdge(cleanEmail, viewerUuid);
    }
    let resolvedUserId: string | null | undefined = viewerUuid ?? undefined;
    const getEffectiveUserId = async (): Promise<string | null> => {
      if (resolvedUserId === undefined) {
        resolvedUserId = await resolveUserIdByEmailEdge(supabaseReadOnly, cleanEmail);
      }
      return resolvedUserId;
    };

    if (!pageRes.error && Array.isArray(pageRes.data)) {
      recordEdgeDbSuccess();
      rawPageRows = pageRes.data as Array<Record<string, unknown>>;
    } else {
      const effectiveUserId = await getEffectiveUserId();
      const buildFbQuery = (cols: string, includeUnpinnedFilter: boolean) => {
        let q = supabaseReadOnly.from("ad_bookmarks").select(cols);
        q = effectiveUserId ? q.eq("user_id", effectiveUserId) : q.eq("user_email", cleanEmail);
        if (includeUnpinnedFilter && decodedCursor && !decodedCursor.pinnedAt && typeof q.is === "function") {
          q = q.is("pinned_at", null);
        }
        q = q.order("created_at", { ascending: false }).order("ad_id", { ascending: false }).limit(limit + 1);
        if (decodedCursor && !decodedCursor.pinnedAt) {
          q = q.or(
            `created_at.lt.${decodedCursor.sortTs},and(created_at.eq.${decodedCursor.sortTs},ad_id.lt.${decodedCursor.adId})`,
          );
        }
        return q;
      };
      const fetchFbPinnedRows = async (): Promise<Array<Record<string, unknown>>> => {
        if (decodedCursor && !decodedCursor.pinnedAt) return [];
        try {
          let pq = supabaseReadOnly.from("ad_bookmarks").select("ad_id, created_at, pinned_at");
          if (typeof pq?.not !== "function") return [];
          pq = effectiveUserId ? pq.eq("user_id", effectiveUserId) : pq.eq("user_email", cleanEmail);
          pq = pq.not("pinned_at", "is", null);
          if (typeof pq.order === "function") {
            pq = pq.order("pinned_at", { ascending: false }).order("ad_id", { ascending: false });
          }
          const pinnedRes = await pq.limit(10);
          if (pinnedRes?.error || !Array.isArray(pinnedRes?.data)) return [];
          return pinnedRes.data as Array<Record<string, unknown>>;
        } catch {
          return [];
        }
      };

      let fbRes = await buildFbQuery("ad_id, created_at, pinned_at", true);
      const supportsPinnedCol = !(
        fbRes?.error &&
        (String(fbRes.error?.code || "") === "42703" ||
          /does not exist|schema cache/i.test(String(fbRes.error?.message || "")))
      );
      if (!supportsPinnedCol) {
        fbRes = await buildFbQuery("ad_id, created_at", false);
      }
      const { data: fbRows, error: fbErr } = fbRes;
      if (fbErr) {
        recordEdgeDbFailure(fbErr);
        return jsonResponse(
          { success: false, error: "Unable to load bookmarks right now.", retryAfter: 15 },
          503,
          { "Retry-After": "15", "X-Guard": "DB-SHED" },
        );
      }
      const extraPinnedRows = supportsPinnedCol ? await fetchFbPinnedRows() : [];
      recordEdgeDbSuccess();
      const baseFb = Array.isArray(fbRows) ? (fbRows as Array<Record<string, unknown>>) : [];
      const seenFbIds = new Set<string>();
      const rawFb: Array<Record<string, unknown>> = [];
      for (const r of [...extraPinnedRows, ...baseFb]) {
        const id = String(r?.ad_id || "");
        if (!id || seenFbIds.has(id)) continue;
        seenFbIds.add(id);
        rawFb.push(r);
      }
      rawPageRows = [...rawFb]
        .sort((a, b) => {
          const ap = normalizeIsoPreservingMicrosEdge(a.pinned_at);
          const bp = normalizeIsoPreservingMicrosEdge(b.pinned_at);
          const aPinned = Boolean(ap);
          const bPinned = Boolean(bp);
          if (aPinned !== bPinned) return aPinned ? -1 : 1;
          if (aPinned && bPinned) {
            const pDiff = compareIsoDescEdge(ap, bp);
            if (pDiff !== 0) return pDiff;
            return String(b.ad_id || "").localeCompare(String(a.ad_id || ""));
          }
          const sDiff = compareIsoDescEdge(
            normalizeIsoPreservingMicrosEdge(a.created_at),
            normalizeIsoPreservingMicrosEdge(b.created_at),
          );
          if (sDiff !== 0) return sDiff;
          return String(b.ad_id || "").localeCompare(String(a.ad_id || ""));
        })
        .filter((r) => {
          if (!decodedCursor) return true;
          const rp = normalizeIsoPreservingMicrosEdge(r.pinned_at);
          if (decodedCursor.pinnedAt) {
            if (!rp) return true;
            const cmp = compareIsoDescEdge(decodedCursor.pinnedAt, rp);
            if (cmp === 0) return String(r.ad_id || "") < decodedCursor.adId;
            return cmp < 0;
          }
          if (rp) return false;
          const rs = normalizeIsoPreservingMicrosEdge(r.created_at);
          const cmp = compareIsoDescEdge(decodedCursor.sortTs, rs);
          if (cmp === 0) return String(r.ad_id || "") < decodedCursor.adId;
          return cmp < 0;
        });
    }

    const hasMore = rawPageRows.length > limit;
    const rows = hasMore ? rawPageRows.slice(0, limit) : rawPageRows;
    const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
    const lastRowPinnedAt =
      lastRow && typeof lastRow.pinned_at === "string" && lastRow.pinned_at.trim()
        ? lastRow.pinned_at.trim()
        : null;
    const nextCursor =
      hasMore && lastRow
        ? encodeBookmarkCursor(
            String(lastRow.sort_ts || lastRow.bookmarked_at || lastRow.created_at || new Date().toISOString()),
            String(lastRow.ad_id || ""),
            lastRowPinnedAt,
          )
        : null;

    if (rows.length === 0) {
      if (markViewed) {
        await markBookmarksViewedWriteBehind(
          supabaseAdmin,
          cleanEmail,
          [],
          false,
          null,
          isEdgeUpstashConfigured(),
        );
      }
      return jsonResponse({
        success: true,
        ads: [],
        profiles: {},
        bookmarkedAdIds: [],
        pinnedAdIds: [],
        pinnedCount: 0,
        maxPins: 3,
        unreadCount: 0,
        nextCursor: null,
        hasMore: false,
      });
    }

    const candidateIds = rows.map((r) => String(r.ad_id || "")).filter(Boolean);
    if (candidateIds.length === 0) {
      if (markViewed) {
        await markBookmarksViewedWriteBehind(
          supabaseAdmin,
          cleanEmail,
          [],
          false,
          null,
          isEdgeUpstashConfigured(),
        );
      }
      return jsonResponse({
        success: true,
        ads: [],
        profiles: {},
        bookmarkedAdIds: [],
        pinnedAdIds: [],
        pinnedCount: 0,
        maxPins: 3,
        unreadCount: 0,
        nextCursor: null,
        hasMore: false,
      });
    }
    const nowBucket = Math.floor(Date.now() / BOOKMARK_MSG_BUCKET_MS);
    const pendingBucketCmds: Array<Array<string | number>> = Array.from(
      { length: BOOKMARK_MSG_PENDING_BUCKET_COUNT },
      (_, idx) => ["HMGET", `pending:bm_msg:${nowBucket - idx}`, ...candidateIds],
    );
    const bmDeltaKeyToIds = new Map<string, string[]>();
    for (const id of candidateIds) {
      for (const sk of getBufferRoutedAndLegacyKeysEdge("buffer:{ad_bookmark_deltas}", id)) {
        const list = bmDeltaKeyToIds.get(sk);
        if (list) list.push(id);
        else bmDeltaKeyToIds.set(sk, [id]);
      }
    }
    const bmDeltaOps = Array.from(bmDeltaKeyToIds.entries());
    const pipelineCmds: Array<Array<string | number>> = [
      ["MGET", ...candidateIds.map(adDetailCacheKey)],
      ...pendingBucketCmds,
      ["MGET", ...candidateIds.map(bookmarkMsgPendingKey)],
      ["SMISMEMBER", `seen:ads:${cleanEmail}`, ...candidateIds],
      ["SMISMEMBER", `earned:ads:${cleanEmail}`, ...candidateIds],
      ...bmDeltaOps.map(([sk, ids]) => ["HMGET", sk, ...ids] as Array<string | number>),
      ["GET", bookmarkSummaryCacheKey(cleanEmail)],
    ];

    const pipeRes = await upstashPipeline(pipelineCmds).catch(() => null);
    const upstashOk = Array.isArray(pipeRes) && pipeRes.length === pipelineCmds.length;

    const adDetailArray = upstashOk && Array.isArray(pipeRes[0]?.result) ? (pipeRes[0].result as unknown[]) : [];
    const pendingBucketArrays: Array<unknown[]> = [];
    for (let b = 0; b < BOOKMARK_MSG_PENDING_BUCKET_COUNT; b++) {
      const bucketRes = upstashOk ? pipeRes[1 + b]?.result : null;
      pendingBucketArrays.push(Array.isArray(bucketRes) ? (bucketRes as unknown[]) : []);
    }
    const pendingMsgIdx = 1 + BOOKMARK_MSG_PENDING_BUCKET_COUNT;
    const pendingMsgArray =
      upstashOk && Array.isArray(pipeRes[pendingMsgIdx]?.result)
        ? (pipeRes[pendingMsgIdx].result as unknown[])
        : [];
    const seenIdx = pendingMsgIdx + 1;
    const earnedIdx = seenIdx + 1;
    const deltaIdx = earnedIdx + 1;
    const summaryIdx = deltaIdx + bmDeltaOps.length;
    const deltaByAdIdFromPipe = new Map<string, number>();
    if (upstashOk) {
      for (let opIdx = 0; opIdx < bmDeltaOps.length; opIdx++) {
        const ids = bmDeltaOps[opIdx][1];
        const vals = Array.isArray(pipeRes[deltaIdx + opIdx]?.result)
          ? (pipeRes[deltaIdx + opIdx].result as unknown[])
          : [];
        for (let i = 0; i < ids.length; i++) {
          const dv = Number(vals[i] || 0);
          if (Number.isFinite(dv) && dv !== 0) {
            const next = (deltaByAdIdFromPipe.get(ids[i]) || 0) + dv;
            if (next === 0) deltaByAdIdFromPipe.delete(ids[i]);
            else deltaByAdIdFromPipe.set(ids[i], next);
          }
        }
      }
    }
    const cachedSummaryRaw = upstashOk ? pipeRes[summaryIdx]?.result : null;

    const cachedAdsById = new Map<string, Record<string, unknown>>();
    const missedIds: string[] = [];
    for (let i = 0; i < candidateIds.length; i++) {
      const id = candidateIds[i];
      const rawDetail = adDetailArray[i];
      let parsedAd: Record<string, unknown> | null = null;
      if (typeof rawDetail === "string" && rawDetail) {
        try {
          const parsed = JSON.parse(rawDetail);
          if (parsed && typeof parsed === "object" && parsed.id) {
            parsedAd = parsed as Record<string, unknown>;
          }
        } catch {}
      }
      if (parsedAd) {
        cachedAdsById.set(id, parsedAd);
      } else {
        missedIds.push(id);
      }
    }

    const earnedByAd = new Set<string>();
    const seenByAd = new Set<string>();
    let seenEarnedOk = false;
    if (upstashOk) {
      const seenEntry = pipeRes[seenIdx];
      const earnedEntry = pipeRes[earnedIdx];
      const smismemberUnsupported =
        Boolean(seenEntry?.error && /unknown command/i.test(String(seenEntry.error))) ||
        Boolean(earnedEntry?.error && /unknown command/i.test(String(earnedEntry.error)));

      if (smismemberUnsupported) {
        const fbCmds: Array<Array<string | number>> = [
          ...candidateIds.map((id) => ["SISMEMBER", `seen:ads:${cleanEmail}`, id]),
          ...candidateIds.map((id) => ["SISMEMBER", `earned:ads:${cleanEmail}`, id]),
        ];
        const fbRes = await upstashPipeline(fbCmds).catch(() => null);
        if (
          Array.isArray(fbRes) &&
          fbRes.length === fbCmds.length &&
          fbRes.every((r) => !r?.error)
        ) {
          seenEarnedOk = true;
          for (let i = 0; i < candidateIds.length; i++) {
            const id = candidateIds[i];
            const isSeen = Number(fbRes[i]?.result || 0) === 1;
            const isEarned = Number(fbRes[candidateIds.length + i]?.result || 0) === 1;
            if (isEarned) {
              earnedByAd.add(id);
              seenByAd.add(id);
            } else if (isSeen) {
              seenByAd.add(id);
            }
          }
        }
      } else if (
        !seenEntry?.error &&
        !earnedEntry?.error &&
        Array.isArray(seenEntry?.result) &&
        Array.isArray(earnedEntry?.result)
      ) {
        seenEarnedOk = true;
        const seenArr = seenEntry.result as unknown[];
        const earnedArr = earnedEntry.result as unknown[];
        for (let i = 0; i < candidateIds.length; i++) {
          const id = candidateIds[i];
          const isSeen = Number(seenArr[i] || 0) === 1;
          const isEarned = Number(earnedArr[i] || 0) === 1;
          if (isEarned) {
            earnedByAd.add(id);
            seenByAd.add(id);
          } else if (isSeen) {
            seenByAd.add(id);
          }
        }
      }
    }

    let impFallbackQuery = !seenEarnedOk && !isEdgeDbCircuitOpen()
      ? supabaseReadOnly
          .from("ad_impressions")
          .select("ad_id, view_count, total_earned")
      : null;
    if (impFallbackQuery) {
      const effectiveUserId = await getEffectiveUserId();
      impFallbackQuery = effectiveUserId
        ? impFallbackQuery.eq("user_id", effectiveUserId)
        : impFallbackQuery.eq("user_email", cleanEmail);
    }

    const [missedAdsRes, impressionRes, pollVotesRes] = await Promise.all([
      missedIds.length > 0
        ? supabaseReadOnly.from("addsactive").select("*").in("id", missedIds)
        : Promise.resolve({ data: [] }),
      impFallbackQuery
        ? impFallbackQuery
            .in("ad_id", candidateIds)
            .limit(500)
        : Promise.resolve({ data: [] }),
      supabaseReadOnly
        .from("ad_poll_votes")
        .select("ad_id, option_index")
        .eq("user_email", cleanEmail)
        .in("ad_id", candidateIds)
        .limit(500),
    ]);

    const missedAds = Array.isArray(missedAdsRes?.data)
      ? (missedAdsRes.data as Array<Record<string, unknown>>)
      : [];
    if (missedAds.length > 0 && isEdgeUpstashConfigured()) {
      const backfillCmds: Array<Array<string | number>> = missedAds
        .filter((ad) => ad?.id)
        .map((ad) => ["SET", adDetailCacheKey(String(ad.id)), JSON.stringify(ad), "EX", "180"]);
      if (backfillCmds.length > 0) {
        await upstashPipeline(backfillCmds).catch(() => null);
      }
    }
    for (const ad of missedAds) {
      if (ad?.id) cachedAdsById.set(String(ad.id), ad);
    }

    for (const imp of (impressionRes?.data || []) as Array<Record<string, unknown>>) {
      const adId = String(imp?.ad_id || "");
      if (!adId) continue;
      if (Number(imp?.total_earned || 0) > 0) {
        earnedByAd.add(adId);
        seenByAd.add(adId);
      } else if (Number(imp?.view_count || 0) > 0) {
        seenByAd.add(adId);
      }
    }

    const userVoteByAd = new Map<string, number>();
    for (const pv of (pollVotesRes?.data || []) as Array<Record<string, unknown>>) {
      const pvAdId = String(pv?.ad_id || "");
      const optIdx = Number(pv?.option_index);
      if (pvAdId && Number.isInteger(optIdx) && optIdx >= 0) {
        userVoteByAd.set(pvAdId, optIdx);
      }
    }

    const pendingOverlayById = new Map<string, { message: string; sentAt: string }>();
    for (let i = 0; i < candidateIds.length; i++) {
      const id = candidateIds[i];
      const rawCandidates = [
        ...pendingBucketArrays.map((arr) => arr[i]),
        pendingMsgArray[i],
      ];
      let bestPending: { message: string; sentAt: string; ms: number } | null = null;
      for (const rawCandidate of rawCandidates) {
        const parsed = parsePendingBookmarkMessageEdge(rawCandidate);
        if (!parsed) continue;
        const ms = Date.parse(parsed.sentAt) || 0;
        if (!bestPending || ms > bestPending.ms) {
          bestPending = { ...parsed, ms };
        }
      }
      if (bestPending) {
        pendingOverlayById.set(id, {
          message: bestPending.message,
          sentAt: bestPending.sentAt,
        });
      }
    }

    const deltaByAdId = deltaByAdIdFromPipe;

    const activeMap = new Map<string, Record<string, unknown>>();
    const latestMsg = new Map<string, { id: string; message: string; created_at: string }>();
    const rowById = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      const id = String(r.ad_id || "");
      if (id) rowById.set(id, r);
    }

    const nowMs = Date.now();
    for (const id of candidateIds) {
      const ad = cachedAdsById.get(id);
      if (!ad) continue;
      const target = Number(ad.impressions || 0);
      const count = Number(ad.impression_count || 0);
      const plan = computeCampaignBroadeningPlanEdge(ad, nowMs);
      const expired =
        Boolean(ad.completed_at) ||
        Boolean(ad.is_paused) ||
        plan.isExpiredPlatformPost ||
        (target > 0 && count >= target);
      if (expired) continue;

      const delta = deltaByAdId.get(id) || 0;
      const patchedAd =
        delta !== 0
          ? { ...ad, bookmark_count: Math.max(0, Number(ad.bookmark_count || 0) + delta) }
          : ad;
      activeMap.set(id, patchedAd);

      const pageRow = rowById.get(id);
      const baseMsgText = String(
        patchedAd.last_bookmark_message || pageRow?.last_bookmark_message || "",
      ).trim();
      const baseMsgAt = String(
        patchedAd.last_bookmark_message_at ||
          pageRow?.last_bookmark_message_at ||
          patchedAd.created_at ||
          new Date().toISOString(),
      );
      const pending = pendingOverlayById.get(id);
      if (pending) {
        const baseMs = Date.parse(baseMsgAt) || 0;
        const pendingMs = Date.parse(pending.sentAt) || 0;
        if (!baseMsgText || pendingMs >= baseMs) {
          latestMsg.set(id, {
            id: `${id}:${pending.sentAt}`,
            message: pending.message,
            created_at: pending.sentAt,
          });
          continue;
        }
      }
      if (baseMsgText) {
        latestMsg.set(id, {
          id: `${id}:${baseMsgAt || "latest"}`,
          message: baseMsgText,
          created_at: baseMsgAt,
        });
      }
    }

    const orderedAds: Record<string, unknown>[] = [];
    const bookmarkedAdIds: string[] = [];
    const ownerEmails: string[] = [];
    const servedAt = Date.now();

    for (const r of rows) {
      const id = String(r.ad_id || "");
      const ad = activeMap.get(id);
      if (!ad) continue;
      bookmarkedAdIds.push(id);
      const ownerEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
      if (ownerEmail) ownerEmails.push(ownerEmail);
      const token = await signEarnTokenEdge(id, cleanEmail, servedAt, "bookmark");
      const postStyle =
        typeof ad.post_style === "string" ? String(ad.post_style).trim().toLowerCase() : "standard";
      let rawOpts: unknown = ad.poll_options;
      if (typeof rawOpts === "string" && rawOpts.trim().startsWith("[")) {
        try {
          rawOpts = JSON.parse(rawOpts);
        } catch {
          rawOpts = [];
        }
      }
      const pollOptions =
        postStyle === "plain" || !Array.isArray(rawOpts)
          ? []
          : rawOpts.slice(0, 5).map((o: unknown) => String(o || "").trim()).filter(Boolean);
      const hasValidPoll = pollOptions.length >= 2;
      let rawCounts: unknown = ad.poll_vote_counts;
      if (typeof rawCounts === "string" && rawCounts.trim().startsWith("[")) {
        try {
          rawCounts = JSON.parse(rawCounts);
        } catch {
          rawCounts = [];
        }
      }
      const pollCounts = hasValidPoll
        ? pollOptions.map((_: string, idx: number) =>
            Math.max(0, Math.floor(Number(Array.isArray(rawCounts) ? rawCounts[idx] : 0) || 0)),
          )
        : [];
      const sumCounts = pollCounts.reduce((acc: number, c: number) => acc + c, 0);
      const pollTotalVotes = hasValidPoll
        ? Math.max(sumCounts, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))))
        : 0;
      const rawUserVote = userVoteByAd.has(id) ? userVoteByAd.get(id)! : null;
      const userPollVote =
        hasValidPoll && rawUserVote !== null && rawUserVote >= 0 && rawUserVote < pollOptions.length
          ? rawUserVote
          : null;

      orderedAds.push({
        ...ad,
        ...(token ? { verification_token: token, _token: token } : {}),
        served_at: servedAt,
        _served_at: servedAt,
        poll_question: hasValidPoll && typeof ad.poll_question === "string" ? ad.poll_question.trim() : null,
        poll_options: hasValidPoll ? pollOptions : [],
        poll_vote_counts: pollCounts,
        poll_total_votes: pollTotalVotes,
        user_poll_vote: userPollVote,
        allow_bookmark: ad.allow_bookmark !== false,
        is_bookmarked: true,
        is_pinned: Boolean(normalizeIsoPreservingMicrosEdge(r.pinned_at)),
        pinned_at: normalizeIsoPreservingMicrosEdge(r.pinned_at),
        is_earned: earnedByAd.has(id),
        is_seen: seenByAd.has(id),
        bookmarked_at: r.bookmarked_at || r.created_at,
        bookmark_message: latestMsg.get(id) || null,
      });
    }

    const profiles = await hydrateEdgePublisherProfiles(supabaseReadOnly, ownerEmails).catch(() => ({}));
    // Best-effort single batch hydration of buyer's 1:1 pitch state (non-fatal while migration pending)
    try {
      const pitchAdIds = orderedAds.map((a) => String(a.id || "")).filter(Boolean);
      if (pitchAdIds.length > 0) {
        const { data: pitchRows, error: pitchErr } = await supabaseReadOnly
          .from("ad_pitch_requests")
          .select("id, ad_id, status, pitch_message, requested_at, pitched_at")
          .eq("buyer_email", cleanEmail)
          .in("ad_id", pitchAdIds)
          .limit(Math.min(200, pitchAdIds.length));
        if (!pitchErr && Array.isArray(pitchRows)) {
          const pitchByAd = new Map<string, Record<string, unknown>>();
          for (const pr of pitchRows as Array<Record<string, unknown>>) {
            const adKey = String(pr.ad_id || "");
            if (!adKey) continue;
            const safeStatus = String(pr.status || "pending").toLowerCase() === "pitched" ? "pitched" : "pending";
            pitchByAd.set(adKey, {
              id: String(pr.id || ""),
              adId: adKey,
              status: safeStatus,
              pitchMessage: safeStatus === "pitched" && pr.pitch_message ? String(pr.pitch_message) : null,
              requestedAt: String(pr.requested_at || new Date().toISOString()),
              pitchedAt: pr.pitched_at ? String(pr.pitched_at) : null,
            });
          }
          for (const ad of orderedAds) {
            ad.pitch_request = pitchByAd.get(String(ad.id || "")) || null;
          }
        }
      }
    } catch {}
    const rawMutuals = viewerRow?.mutuals;
    const viewerMutuals = Array.isArray(rawMutuals)
      ? (rawMutuals as string[])
      : typeof rawMutuals === "string" && rawMutuals.trim()
      ? rawMutuals.split(",").map((m: string) => m.trim()).filter(Boolean)
      : [];
    const sanitizedAds = await sanitizeEdgePublicFeedItems(orderedAds, cleanEmail, viewerMutuals, profiles);

    if (markViewed) {
      await markBookmarksViewedWriteBehind(
        supabaseAdmin,
        cleanEmail,
        bookmarkedAdIds,
        hasMore,
        cachedSummaryRaw,
        upstashOk || isEdgeUpstashConfigured(),
      );
    }

    const pinnedAdIds = orderedAds
      .filter((a) => Boolean(a.is_pinned && a.pinned_at))
      .map((a) => String(a.id || ""))
      .filter(Boolean);

    let totalPinnedCount = pinnedAdIds.length;
    if (hasMore && !decodedCursor && pinnedAdIds.length === limit && limit < 3) {
      try {
        let pq = supabaseReadOnly.from("ad_bookmarks").select("ad_id, pinned_at");
        if (typeof pq?.not === "function") {
          pq = pq.eq("user_email", cleanEmail).not("pinned_at", "is", null);
          if (typeof pq.order === "function") {
            pq = pq.order("pinned_at", { ascending: false }).order("ad_id", { ascending: false });
          }
          const pRes = await pq.limit(10);
          if (!pRes?.error && Array.isArray(pRes?.data)) {
            const pIds = (pRes.data as Array<Record<string, unknown>>)
              .map((r) => String(r?.ad_id || "").trim())
              .filter(Boolean);
            if (pIds.length > 0) {
              const { data: activePinRows } = await supabaseReadOnly
                .from("addsactive")
                .select("id, completed_at, is_paused, impressions, impression_count, is_admin_post, cost_per_impression, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
                .in("id", pIds);
              if (Array.isArray(activePinRows)) {
                const nowCheck = Date.now();
                totalPinnedCount = Math.max(
                  pinnedAdIds.length,
                  (activePinRows as Array<Record<string, unknown>>).filter((ad) => {
                    const tgt = Number(ad.impressions || 0);
                    const cnt = Number(ad.impression_count || 0);
                    const pl = computeCampaignBroadeningPlanEdge(ad, nowCheck);
                    return (
                      !ad.completed_at &&
                      !pl.isExpiredPlatformPost &&
                      (tgt <= 0 || cnt < tgt)
                    );
                  }).length,
                );
              }
            }
          }
        }
      } catch {}
    }

    return jsonResponse({
      success: true,
      ads: sanitizedAds,
      profiles,
      bookmarkedAdIds,
      pinnedAdIds,
      pinnedCount: totalPinnedCount,
      maxPins: 3,
      unreadCount: 0,
      nextCursor,
      hasMore,
    });
  } finally {
    releaseSlot();
  }
}

export async function handleToggleBookmark(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnly: any = supabaseAdmin,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawAction = String(body?.toggleAction || body?.bookmarkAction || "toggle").toLowerCase().trim();
  const action = rawAction === "add" ? "add" : rawAction === "remove" ? "remove" : "toggle";
  if (!UUID_REGEX.test(adId)) {
    return errorResponse("Invalid ad identifier.", 400);
  }
  let resolvedToggleUserId: string | null | undefined;
  const getToggleUserId = async (): Promise<string | null> => {
    if (resolvedToggleUserId === undefined) {
      resolvedToggleUserId = await resolveUserIdByEmailEdge(supabaseReadOnly, cleanEmail);
    }
    return resolvedToggleUserId;
  };

  if (action !== "remove") {
    const restriction = await getBookmarkRestrictionStatusEdge(supabaseReadOnly, cleanEmail);
    if (restriction.unavailable) {
      return errorResponse(
        restriction.message || "Bookmark access temporarily unavailable. Please try again in a moment.",
        503,
        { code: "SERVICE_UNAVAILABLE" },
      );
    }
    if (restriction.restricted) {
      let isExistingBookmark = false;
      if (action === "toggle" && !isEdgeDbCircuitOpen()) {
        try {
          const userId = await getToggleUserId();
          let existingRestrictionQuery = supabaseReadOnly
            .from("ad_bookmarks")
            .select("id");
          existingRestrictionQuery = userId
            ? existingRestrictionQuery.eq("user_id", userId)
            : existingRestrictionQuery.eq("user_email", cleanEmail);
          const existingRes = await existingRestrictionQuery
            .eq("ad_id", adId)
            .maybeSingle();
          isExistingBookmark = Boolean(existingRes?.data?.id);
        } catch {
          isExistingBookmark = false;
        }
      }

      if (!isExistingBookmark) {
        return jsonResponse(
          {
            success: false,
            code: "BOOKMARK_RESTRICTED",
            error:
              restriction.message ||
              (restriction.permanent
                ? "Your bookmark privileges have been permanently restricted."
                : "Your bookmark privileges are temporarily restricted."),
          },
          403,
        );
      }
    }
  }

  const releaseSlot = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("write") : null;
  if (!releaseSlot) {
    return jsonResponse(
      {
        success: false,
        code: "DB_BUSY",
        error: "Bookmark service is temporarily busy. Please try again.",
      },
      503,
      { "Retry-After": "15", "X-Guard": "DB-SHED" },
    );
  }

  let isBookmarked = false;
  let bookmarkCount = 0;
  let changed = true;
  let wasPinned: boolean | undefined;
  let pinCount: number | undefined;
  let skippedAdCounter = false;

  try {
    const hasUpstash = isEdgeUpstashConfigured();
    let { data, error } = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
      p_user_email: cleanEmail,
      p_ad_id: adId,
      p_action: action,
      p_skip_ad_counter: hasUpstash,
    });

    if (error && String(error?.code || "") === "PGRST202") {
      const legacy = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
        p_user_email: cleanEmail,
        p_ad_id: adId,
        p_action: action,
      });
      data = legacy.data;
      error = legacy.error;
    } else if (!error && hasUpstash) {
      skippedAdCounter = true;
    }

    if (!error && data && typeof data === "object") {
      recordEdgeDbSuccess();
      const resObj = data as Record<string, unknown>;
      if (resObj.success === false) {
        const errCode = String(resObj.code || "");
        const errStatus =
          errCode === "AD_EXPIRED"
            ? 410
            : errCode === "BOOKMARK_DISABLED" || errCode === "BOOKMARK_RESTRICTED"
            ? 403
            : errCode === "BUSY"
            ? 503
            : 400;
        return jsonResponse(
          { success: false, code: resObj.code, error: resObj.error },
          errStatus,
          errStatus === 503 ? { "Retry-After": "15" } : undefined,
        );
      }
      isBookmarked = Boolean(resObj.bookmarked);
      bookmarkCount = Math.max(0, Number(resObj.bookmarkCount || 0));
      changed = resObj.changed !== undefined ? Boolean(resObj.changed) : true;
      if (resObj.wasPinned !== undefined) {
        wasPinned = Boolean(resObj.wasPinned);
      }
      if (resObj.pinCount !== undefined && resObj.pinCount !== null) {
        pinCount = Math.max(0, Number(resObj.pinCount || 0));
      }
    } else {
      // Fallback direct table toggle when RPC is unavailable
      const userId = await getToggleUserId();
      const lookupExisting = async (cols: string) => {
        let q = supabaseAdmin.from("ad_bookmarks").select(cols);
        q = userId ? q.eq("user_id", userId) : q.eq("user_email", cleanEmail);
        return await q.eq("ad_id", adId).maybeSingle();
      };
      let existingRes = await lookupExisting("id, pinned_at");
      const supportsPinnedCol = !(
        existingRes?.error &&
        (String(existingRes.error?.code || "") === "42703" ||
          /does not exist|schema cache/i.test(String(existingRes.error?.message || "")))
      );
      if (!supportsPinnedCol) {
        existingRes = await lookupExisting("id");
      }
      const existing = existingRes?.data;
      const existingErr = existingRes?.error;
      if (existingErr) {
        recordEdgeDbFailure(existingErr);
        console.error("bookmarks toggle lookup error:", existingErr.message || existingErr);
        return errorResponse("Unable to verify bookmark.", 500);
      }

      if (action === "remove" || (action === "toggle" && existing)) {
        if (existing) {
          wasPinned = supportsPinnedCol
            ? Boolean((existing as Record<string, unknown>).pinned_at)
            : undefined;
          let delQuery = supabaseAdmin
            .from("ad_bookmarks")
            .delete();
          delQuery = userId
            ? delQuery.eq("user_id", userId)
            : delQuery.eq("user_email", cleanEmail);
          const { error: delErr } = await delQuery
            .eq("ad_id", adId);
          if (delErr) {
            recordEdgeDbFailure(delErr);
            console.error("bookmarks delete error:", delErr.message || delErr);
            return errorResponse("Unable to remove bookmark.", 500);
          }
          changed = true;
        } else {
          wasPinned = supportsPinnedCol ? false : undefined;
          changed = false;
        }
        isBookmarked = false;
      } else {
        const { data: initialActiveAd, error: activeAdErr } = await supabaseReadOnly
          .from("addsactive")
          .select("id, completed_at, is_paused, impressions, impression_count, allow_bookmark")
          .eq("id", adId)
          .maybeSingle();
        let activeAd = initialActiveAd;
        if (activeAdErr) {
          const fb = await supabaseReadOnly
            .from("addsactive")
            .select("id, completed_at, is_paused, impressions, impression_count")
            .eq("id", adId)
            .maybeSingle();
          activeAd = fb.data;
        }
        if (activeAd && (activeAd as Record<string, unknown>).allow_bookmark === false) {
          return errorResponse("Bookmarks are disabled for this campaign.", 403);
        }
        const target = Number(activeAd?.impressions || 0);
        const count = Number(activeAd?.impression_count || 0);
        if (!activeAd || activeAd.completed_at || activeAd.is_paused || (target > 0 && count >= target)) {
          return jsonResponse(
            { success: false, code: "AD_EXPIRED", error: "This ad is no longer active and cannot be bookmarked." },
            410,
          );
        }
        const { error: upsertErr } = await supabaseAdmin
          .from("ad_bookmarks")
          .upsert(
            [
              {
                user_email: cleanEmail,
                ...(userId ? { user_id: userId } : {}),
                ad_id: adId,
              },
            ],
            { onConflict: "user_email,ad_id" },
          );
        if (upsertErr) {
          recordEdgeDbFailure(upsertErr);
          console.error("bookmarks upsert error:", upsertErr.message || upsertErr);
          return errorResponse("Unable to save bookmark.", 500);
        }
        isBookmarked = true;
        changed = !existing;
      }

      const { count } = await supabaseReadOnly
        .from("ad_bookmarks")
        .select("id", { count: "exact", head: true })
        .eq("ad_id", adId);
      bookmarkCount = Number(count || 0);
      const adUpdatePayload: Record<string, number> = { bookmark_count: bookmarkCount };
      if (supportsPinnedCol && changed && !isBookmarked && wasPinned) {
        try {
          const { data: pinRow } = await supabaseReadOnly
            .from("addsactive")
            .select("pin_count")
            .eq("id", adId)
            .maybeSingle();
          if (pinRow && typeof (pinRow as Record<string, unknown>).pin_count === "number") {
            pinCount = Math.max(0, Number((pinRow as Record<string, unknown>).pin_count) - 1);
            adUpdatePayload.pin_count = pinCount;
          }
        } catch {}
      }
      await supabaseAdmin.from("addsactive").update(adUpdatePayload).eq("id", adId);
      skippedAdCounter = false;
      recordEdgeDbSuccess();
    }

    // Update compact cached summary & existing bookmark:ids Set atomically (no GET->SET lost updates)
    const cacheKey = bookmarkSummaryCacheKey(cleanEmail);
    await updateBookmarkIdsSetAfterToggleEdge(cleanEmail, adId, isBookmarked);
    const totalDelta = changed ? (isBookmarked ? 1 : -1) : 0;

    let nextTotal: number | undefined;
    if (totalDelta === 0) {
      const l1 = getEdgeL1Summary(cleanEmail);
      if (l1?.summary) {
        nextTotal = l1.summary.totalBookmarks;
      }
    } else if (hasUpstash) {
      const nowMs = Date.now();
      const pipeCmds: Array<Array<string | number>> = [
        [
          "EVAL",
          LUA_ADJUST_BOOKMARK_SUMMARY_TOTAL,
          1,
          cacheKey,
          String(totalDelta),
          String(nowMs),
          String(BOOKMARK_SUMMARY_TTL_SEC),
          String(BOOKMARK_SUMMARY_SCHEMA_VERSION),
        ],
      ];
      if (skippedAdCounter && changed) {
        const bmDeltaKey = resolveBufferShardKeyEdge("buffer:{ad_bookmark_deltas}", adId);
        pipeCmds.push(["HINCRBY", bmDeltaKey, adId, isBookmarked ? "1" : "-1"]);
      }
      const pipeRes = await upstashPipeline(pipeCmds).catch(() => null);
      const evalEntry = Array.isArray(pipeRes) ? pipeRes[0] : null;
      const evalOk = Boolean(evalEntry && !evalEntry.error);
      if (evalOk && typeof evalEntry?.result === "string" && evalEntry.result.startsWith("{")) {
        try {
          const compact = parseCompactSummaryEdge(JSON.parse(evalEntry.result));
          if (compact) {
            setEdgeL1Summary(cleanEmail, compact);
            nextTotal = compact.totalBookmarks;
          }
        } catch {}
      } else {
        // Fallback: delete stale cache entry instead of risking a lost-update overwrite
        deleteEdgeL1Summary(cleanEmail);
        await upstashPipeline([["DEL", cacheKey]]).catch(() => null);
      }
      if (!Array.isArray(pipeRes) && skippedAdCounter && changed) {
        await Promise.resolve(
          supabaseAdmin.rpc("apply_ad_bookmark_count_deltas_batch", {
            p_ad_ids: [adId],
            p_deltas: [isBookmarked ? 1 : -1],
          }),
        ).catch(() => null);
      }
    } else {
      const l1 = getEdgeL1Summary(cleanEmail);
      if (l1?.summary) {
        const totalBookmarks = Math.max(0, l1.summary.totalBookmarks + totalDelta);
        const unreadCount = Math.max(0, l1.summary.unreadCount);
        const updatedAt = Date.now();
        nextTotal = totalBookmarks;
        setEdgeL1Summary(cleanEmail, {
          unreadCount,
          totalBookmarks,
          version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
          updatedAt,
          etag: computeSummaryWeakEtag({
            unreadCount,
            totalBookmarks,
            version: BOOKMARK_SUMMARY_SCHEMA_VERSION,
            updatedAt,
          }),
        });
      }
    }

    return jsonResponse({
      success: true,
      bookmarked: isBookmarked,
      changed,
      ...(wasPinned !== undefined ? { wasPinned } : {}),
      bookmarkCount,
      ...(pinCount !== undefined ? { pinCount } : {}),
      ...(typeof nextTotal === "number" ? { totalBookmarks: nextTotal } : {}),
    });
  } finally {
    releaseSlot();
  }
}

async function atomicEnqueueBookmarkMessageEdge(params: {
  adId: string;
  cleanEmail: string;
  message: string;
  nowMs: number;
  sentAt: string;
  nextAllowedAt: string;
}): Promise<
  | { ok: true; queueDepth: number }
  | { ok: false; reason: "cooldown"; nextAllowedAt: string }
  | { ok: false; reason: "queue_full" }
  | { ok: false; reason: "redis_offline" }
> {
  const { adId, cleanEmail, message, nowMs, sentAt, nextAllowedAt } = params;
  const cdKey = bookmarkMsgCooldownKey(adId);
  const shard = getBookmarkMsgShard(adId);
  const shardKey = getBookmarkMsgShardKey(shard);
  const bucketKey = getPendingBookmarkMsgBucketKey(nowMs);
  const detailKey = adDetailCacheKey(adId);
  const campaignsKey = `user:campaigns:${cleanEmail}`;
  const edgeCampaignsKey = `edge:campaigns:v1:${cleanEmail}`;
  const epochSec = Math.floor(nowMs / 1000);
  const packed = packBookmarkQueueEntry({
    adId,
    advertiserEmail: cleanEmail,
    message,
    sentAt,
  });
  const pendingVal = `${epochSec}|${message}`;

  // Primary path: single-slot atomic EVAL (2 keys carrying `{bm_s<shard>}`, matching Node contract)
  const evalPipe = await upstashPipeline([
    [
      "EVAL",
      LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
      2,
      cdKey,
      shardKey,
      nextAllowedAt,
      String(BOOKMARK_MSG_COOLDOWN_SEC),
      String(BOOKMARK_MSG_SHARD_CAP),
      packed,
    ],
  ]).catch(() => null);

  if (Array.isArray(evalPipe) && evalPipe.length === 1) {
    const evalItem = evalPipe[0];
    if (!evalItem?.error && Array.isArray(evalItem?.result)) {
      const arr = evalItem.result as unknown[];
      const codeNum = Number(arr[0]);
      const tag = String(arr[1] || "").toUpperCase();
      if (tag === "COOLDOWN") {
        return {
          ok: false,
          reason: "cooldown",
          nextAllowedAt: String(arr[2] || nextAllowedAt),
        };
      }
      if (tag === "QUEUE_FULL") {
        return { ok: false, reason: "queue_full" };
      }
      if (codeNum === 1 || tag === "OK") {
        await upstashPipeline([
          ["HSET", bucketKey, adId, pendingVal],
          ["EXPIRE", bucketKey, String(BOOKMARK_MSG_PENDING_TTL_SEC)],
          ["HINCRBY", "queue:{bm_meta}:active_shards", String(shard), "1"],
          ["DEL", detailKey],
          ["DEL", campaignsKey],
          ["DEL", edgeCampaignsKey],
        ]).catch(() => null);
        return { ok: true, queueDepth: Math.max(1, Number(arr[2] || 1)) };
      }
    }
  }

  // Fallback to multi-command upstashPipeline if EVAL is unavailable on restricted Upstash tiers
  const preCheck = await upstashPipeline([
    ["GET", cdKey],
    ["LLEN", shardKey],
  ]).catch(() => null);
  if (!Array.isArray(preCheck) || preCheck.length !== 2 || preCheck[0]?.error || preCheck[1]?.error) {
    return { ok: false, reason: "redis_offline" };
  }

  const existingCd = typeof preCheck[0]?.result === "string" ? preCheck[0].result.trim() : "";
  if (existingCd) {
    return { ok: false, reason: "cooldown", nextAllowedAt: existingCd };
  }
  const currentLen = Number(preCheck[1]?.result || 0);
  if (currentLen >= BOOKMARK_MSG_SHARD_CAP) {
    return { ok: false, reason: "queue_full" };
  }

  const lockPipe = await upstashPipeline([
    ["SET", cdKey, nextAllowedAt, "EX", String(BOOKMARK_MSG_COOLDOWN_SEC), "NX"],
    ["LLEN", shardKey],
  ]).catch(() => null);
  if (!Array.isArray(lockPipe) || lockPipe.length !== 2 || lockPipe[0]?.error || lockPipe[1]?.error) {
    return { ok: false, reason: "redis_offline" };
  }

  if (lockPipe[0]?.result !== "OK") {
    const cdLookup = await upstashPipeline([["GET", cdKey]]).catch(() => null);
    const raceCd =
      typeof cdLookup?.[0]?.result === "string" && cdLookup[0].result.trim()
        ? cdLookup[0].result.trim()
        : nextAllowedAt;
    return { ok: false, reason: "cooldown", nextAllowedAt: raceCd };
  }

  const lockedLen = Number(lockPipe[1]?.result || 0);
  if (lockedLen >= BOOKMARK_MSG_SHARD_CAP) {
    await upstashPipeline([["DEL", cdKey]]).catch(() => null);
    return { ok: false, reason: "queue_full" };
  }

  const enqueuePipe = await upstashPipeline([
    ["RPUSH", shardKey, packed],
    ["HSET", bucketKey, adId, pendingVal],
    ["EXPIRE", bucketKey, String(BOOKMARK_MSG_PENDING_TTL_SEC)],
    ["HINCRBY", "queue:{bm_meta}:active_shards", String(shard), "1"],
    ["DEL", detailKey],
    ["DEL", campaignsKey],
    ["DEL", edgeCampaignsKey],
  ]).catch(() => null);

  if (Array.isArray(enqueuePipe) && !enqueuePipe[0]?.error) {
    return { ok: true, queueDepth: Math.max(1, Number(enqueuePipe[0]?.result || lockedLen + 1)) };
  }

  await upstashPipeline([["DEL", cdKey]]).catch(() => null);
  return { ok: false, reason: "redis_offline" };
}

function buildEnqueueOutcomeResponseEdge(
  enq:
    | { ok: true; queueDepth: number }
    | { ok: false; reason: "cooldown"; nextAllowedAt: string }
    | { ok: false; reason: "queue_full" },
  adId: string,
  message: string,
  sentAt: string,
  nextAllowedAt: string,
  recipientCount: number,
): Response {
  if (enq.ok) {
    setEdgeL1MessageCooldown(adId, nextAllowedAt);
    return jsonResponse({
      success: true,
      queued: true,
      adId,
      message,
      sentAt,
      nextAllowedAt,
      recipientCount,
    });
  }
  if (enq.reason === "cooldown") {
    setEdgeL1MessageCooldown(adId, enq.nextAllowedAt);
    return jsonResponse(
      {
        success: false,
        code: "COOLDOWN_24H",
        nextAllowedAt: enq.nextAllowedAt,
        error: "You can only send 1 bookmark sales message every 24 hours per ad.",
      },
      429,
    );
  }
  return jsonResponse(
    {
      success: false,
      code: "QUEUE_FULL",
      retryAfter: 15,
      error: "Bookmark reminder queue is temporarily full. Please try again shortly.",
    },
    503,
    { "Retry-After": "15" },
  );
}

export async function handleSendBookmarkMessage(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnly: any = supabaseAdmin,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  if (!UUID_REGEX.test(adId)) {
    return errorResponse("Invalid campaign identifier.", 400);
  }
  const validation = validateBookmarkMessageEdge(body?.message);
  if (!validation.valid) {
    return errorResponse(validation.error || "Invalid sales message.", 400);
  }

  const restriction = await getBookmarkRestrictionStatusEdge(supabaseReadOnly, cleanEmail);
  if (restriction.unavailable) {
    return errorResponse(
      restriction.message || "Bookmark access temporarily unavailable. Please try again in a moment.",
      503,
      { code: "SERVICE_UNAVAILABLE" },
    );
  }
  if (restriction.restricted) {
    return jsonResponse(
      {
        success: false,
        code: "BOOKMARK_RESTRICTED",
        error:
          restriction.message ||
          (restriction.permanent
            ? "Your bookmark privileges have been permanently restricted."
            : "Your bookmark privileges are temporarily restricted."),
      },
      403,
    );
  }

  const rate = await checkEdgeRateLimit(`bookmark_msg:${cleanEmail}`, 20, 60);
  if (!rate.allowed) {
    return jsonResponse(
      {
        success: false,
        code: "RATE_LIMITED",
        error: "Too many bookmark reminders sent. Please wait a minute.",
        retryAfter: rate.retryAfter,
      },
      429,
      { "Retry-After": String(Math.max(1, rate.retryAfter)) },
    );
  }

  const l1Cd = getEdgeL1MessageCooldown(adId);
  if (l1Cd) {
    return jsonResponse(
      {
        success: false,
        code: "COOLDOWN_24H",
        nextAllowedAt: l1Cd,
        error: "You can only send 1 bookmark sales message every 24 hours per ad.",
      },
      429,
    );
  }

  const cdKey = bookmarkMsgCooldownKey(adId);
  const adKey = adDetailCacheKey(adId);
  const hasUpstash = isEdgeUpstashConfigured();

  if (hasUpstash) {
    const rawSendToken = body?.sendToken || body?.bookmark_send_token;
    const tokenCheck = await verifyBookmarkSendTokenEdge(rawSendToken, adId, cleanEmail);

    if (tokenCheck.valid && tokenCheck.recipientCount > 0) {
      // Re-check live campaign status & DB cooldown even on valid sendToken fast-path
      const releaseRead = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("read") : null;
      if (!releaseRead) {
        return jsonResponse(
          {
            success: false,
            code: "DB_BUSY",
            error: "Unable to verify campaign status right now. Please try again.",
          },
          503,
          { "Retry-After": "15", "X-Guard": "DB-SHED" },
        );
      }
      let liveAdRow: Record<string, unknown> | null = null;
      try {
        const { data: dbAd, error: dbAdErr } = await supabaseReadOnly
          .from("addsactive")
          .select(
            "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, last_bookmark_message_at, bookmark_count",
          )
          .eq("id", adId)
          .maybeSingle();
        if (dbAdErr) {
          recordEdgeDbFailure(dbAdErr);
          return jsonResponse(
            { success: false, error: "Unable to verify campaign right now." },
            503,
            { "Retry-After": "15" },
          );
        }
        recordEdgeDbSuccess();
        liveAdRow = (dbAd as Record<string, unknown> | null) || null;
      } finally {
        releaseRead();
      }

      if (!liveAdRow || String(liveAdRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
        return jsonResponse(
          {
            success: false,
            code: "CAMPAIGN_NOT_ACTIVE",
            error: "Only active campaigns you own can send bookmark reminders.",
          },
          400,
        );
      }

      const nowMs = Date.now();
      const target = Number(liveAdRow.impressions || 0);
      const delivered = Number(liveAdRow.impression_count || 0);
      const plan = computeCampaignBroadeningPlanEdge(liveAdRow, nowMs);
      if (
        Boolean(liveAdRow.completed_at) ||
        Boolean(liveAdRow.is_paused) ||
        plan.isExpiredPlatformPost ||
        (target > 0 && delivered >= target)
      ) {
        return jsonResponse(
          {
            success: false,
            code: "CAMPAIGN_EXPIRED",
            error: "This campaign is paused or completed. Active campaigns only.",
          },
          400,
        );
      }

      if (liveAdRow.last_bookmark_message_at) {
        const lastSentMs = new Date(String(liveAdRow.last_bookmark_message_at)).getTime();
        if (Number.isFinite(lastSentMs) && lastSentMs > nowMs - BOOKMARK_MSG_COOLDOWN_SEC * 1000) {
          const nextAllowedAt = new Date(
            lastSentMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000,
          ).toISOString();
          const remainingSec = Math.max(
            1,
            Math.ceil((lastSentMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000 - nowMs) / 1000),
          );
          setEdgeL1MessageCooldown(adId, nextAllowedAt);
          await upstashPipeline([
            ["SET", cdKey, nextAllowedAt, "EX", String(remainingSec)],
          ]).catch(() => null);
          return jsonResponse(
            {
              success: false,
              code: "COOLDOWN_24H",
              nextAllowedAt,
              error: "You can only send 1 bookmark sales message every 24 hours per ad.",
            },
            429,
          );
        }
      }

      const bmDeltaKeys = getBufferRoutedAndLegacyKeysEdge("buffer:{ad_bookmark_deltas}", adId);
      const deltaPipe = await upstashPipeline(
        bmDeltaKeys.map((k) => ["HMGET", k, adId]),
      ).catch(() => null);
      let pendingDelta = 0;
      if (Array.isArray(deltaPipe)) {
        for (const entry of deltaPipe) {
          const rawDelta = Array.isArray(entry?.result) ? entry.result[0] : entry?.result;
          const n = Number(rawDelta || 0);
          if (Number.isFinite(n)) pendingDelta += n;
        }
      }
      const liveRecipientCount = Math.max(
        0,
        Number(liveAdRow.bookmark_count || 0) + (Number.isFinite(pendingDelta) ? pendingDelta : 0),
      );
      if (liveRecipientCount <= 0) {
        return jsonResponse(
          {
            success: false,
            code: "NO_BOOKMARKS",
            error: "No users have bookmarked this ad yet.",
          },
          400,
        );
      }

      const sentAt = new Date(nowMs).toISOString();
      const nextAllowedAt = new Date(nowMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000).toISOString();
      const enq = await atomicEnqueueBookmarkMessageEdge({
        adId,
        cleanEmail,
        message: validation.sanitized,
        nowMs,
        sentAt,
        nextAllowedAt,
      });
      if (enq.ok || enq.reason !== "redis_offline") {
        return buildEnqueueOutcomeResponseEdge(
          enq,
          adId,
          validation.sanitized,
          sentAt,
          nextAllowedAt,
          liveRecipientCount,
        );
      }
    } else {
      const bmDeltaKeys = getBufferRoutedAndLegacyKeysEdge("buffer:{ad_bookmark_deltas}", adId);
      const prePipe = await upstashPipeline([
        ["GET", cdKey],
        ["GET", adKey],
        ...bmDeltaKeys.map((k) => ["HMGET", k, adId]),
      ]).catch(() => null);

      if (Array.isArray(prePipe) && prePipe.length === 2 + bmDeltaKeys.length) {
        const existingCd = typeof prePipe[0]?.result === "string" ? prePipe[0].result.trim() : "";
        if (existingCd) {
          setEdgeL1MessageCooldown(adId, existingCd);
          return jsonResponse(
            {
              success: false,
              code: "COOLDOWN_24H",
              nextAllowedAt: existingCd,
              error: "You can only send 1 bookmark sales message every 24 hours per ad.",
            },
            429,
          );
        }

        let adRow: Record<string, unknown> | null = null;
        const rawAd = prePipe[1]?.result;
        if (typeof rawAd === "string" && rawAd) {
          try {
            const parsed = JSON.parse(rawAd);
            if (parsed && typeof parsed === "object" && parsed.id) {
              adRow = parsed as Record<string, unknown>;
            }
          } catch {}
        }

        if (!adRow) {
          const releaseRead = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("read") : null;
          if (!releaseRead) {
            return jsonResponse(
              {
                success: false,
                code: "DB_BUSY",
                error: "Unable to verify campaign status right now. Please try again.",
              },
              503,
              { "Retry-After": "15", "X-Guard": "DB-SHED" },
            );
          }
          try {
            const { data: dbAd, error: dbAdErr } = await supabaseReadOnly
              .from("addsactive")
              .select(
                "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, last_bookmark_message_at, bookmark_count",
              )
              .eq("id", adId)
              .maybeSingle();
            if (dbAdErr) {
              recordEdgeDbFailure(dbAdErr);
              return jsonResponse(
                { success: false, error: "Unable to verify campaign right now." },
                503,
                { "Retry-After": "15" },
              );
            }
            recordEdgeDbSuccess();
            adRow = (dbAd as Record<string, unknown> | null) || null;
          } finally {
            releaseRead();
          }
        }

        if (!adRow || String(adRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
          return jsonResponse(
            {
              success: false,
              code: "CAMPAIGN_NOT_ACTIVE",
              error: "Only active campaigns you own can send bookmark reminders.",
            },
            400,
          );
        }

        const target = Number(adRow.impressions || 0);
        const count = Number(adRow.impression_count || 0);
        const nowMs = Date.now();
        const plan = computeCampaignBroadeningPlanEdge(adRow, nowMs);
        if (
          adRow.completed_at ||
          Boolean(adRow.is_paused) ||
          plan.isExpiredPlatformPost ||
          (target > 0 && count >= target)
        ) {
          return jsonResponse(
            {
              success: false,
              code: "CAMPAIGN_EXPIRED",
              error: "This campaign is paused or completed. Active campaigns only.",
            },
            400,
          );
        }

        if (adRow.last_bookmark_message_at) {
          const lastMsgMs = Date.parse(String(adRow.last_bookmark_message_at));
          if (Number.isFinite(lastMsgMs) && lastMsgMs > nowMs - BOOKMARK_MSG_COOLDOWN_SEC * 1000) {
            const nextAllowedIso = new Date(lastMsgMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000).toISOString();
            const remSec = Math.max(1, Math.ceil((lastMsgMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000 - nowMs) / 1000));
            setEdgeL1MessageCooldown(adId, nextAllowedIso);
            await upstashPipeline([["SET", cdKey, nextAllowedIso, "EX", String(remSec)]]).catch(() => null);
            return jsonResponse(
              {
                success: false,
                code: "COOLDOWN_24H",
                nextAllowedAt: nextAllowedIso,
                error: "You can only send 1 bookmark sales message every 24 hours per ad.",
              },
              429,
            );
          }
        }

        let pendingDelta = 0;
        for (let dIdx = 2; dIdx < prePipe.length; dIdx++) {
          const pendingDeltaRaw = Array.isArray(prePipe[dIdx]?.result)
            ? prePipe[dIdx].result[0]
            : prePipe[dIdx]?.result;
          const n = Number(pendingDeltaRaw || 0);
          if (Number.isFinite(n)) pendingDelta += n;
        }
        let recipientCount = Math.max(
          0,
          Number(adRow.bookmark_count || 0) + (Number.isFinite(pendingDelta) ? pendingDelta : 0),
        );
        if (recipientCount <= 0) {
          const releaseProbe = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("read") : null;
          if (!releaseProbe) {
            return jsonResponse(
              {
                success: false,
                code: "DB_BUSY",
                error: "Unable to verify campaign bookmarks right now. Please try again.",
              },
              503,
              { "Retry-After": "15", "X-Guard": "DB-SHED" },
            );
          }
          let realCount: number | null = null;
          let probeErr: unknown = null;
          try {
            const probeRes = await supabaseReadOnly
              .from("ad_bookmarks")
              .select("ad_id", { count: "exact", head: true })
              .eq("ad_id", adId);
            realCount = probeRes?.count ?? null;
            probeErr = probeRes?.error ?? null;
          } finally {
            releaseProbe();
          }
          if (probeErr) {
            recordEdgeDbFailure(probeErr);
            return jsonResponse(
              { success: false, error: "Unable to verify campaign bookmarks right now." },
              503,
              { "Retry-After": "15" },
            );
          }
          recordEdgeDbSuccess();
          const actualCount = Math.max(0, Number(realCount || 0));
          if (actualCount <= 0) {
            return jsonResponse(
              {
                success: false,
                code: "NO_BOOKMARKS",
                error: "No users have bookmarked this ad yet.",
              },
              400,
            );
          }
          recipientCount = actualCount;
        }

        const sentAt = new Date(nowMs).toISOString();
        const nextAllowedAt = new Date(nowMs + BOOKMARK_MSG_COOLDOWN_SEC * 1000).toISOString();
        const enq = await atomicEnqueueBookmarkMessageEdge({
          adId,
          cleanEmail,
          message: validation.sanitized,
          nowMs,
          sentAt,
          nextAllowedAt,
        });
        if (enq.ok || enq.reason !== "redis_offline") {
          return buildEnqueueOutcomeResponseEdge(
            enq,
            adId,
            validation.sanitized,
            sentAt,
            nextAllowedAt,
            recipientCount,
          );
        }
      }
    }
  }

  // Fallback to synchronous DB RPC when Upstash is offline/unreachable
  const releaseWrite = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("write") : null;
  if (!releaseWrite) {
    return jsonResponse(
      {
        success: false,
        code: "DB_BUSY",
        error: "Unable to send bookmark reminder right now. Please try again shortly.",
      },
      503,
      { "Retry-After": "15", "X-Guard": "DB-SHED" },
    );
  }

  try {
    const { data, error } = await supabaseAdmin.rpc("send_ad_bookmark_message_atomic", {
      p_advertiser_email: cleanEmail,
      p_ad_id: adId,
      p_message: validation.sanitized,
    });
    if (error || !data) {
      recordEdgeDbFailure(error);
      return errorResponse("Unable to send bookmark reminder right now.", 500);
    }
    recordEdgeDbSuccess();
    const resObj = data as Record<string, unknown>;
    if (resObj.success === false) {
      if (resObj.code === "COOLDOWN_24H" && resObj.nextAllowedAt) {
        setEdgeL1MessageCooldown(adId, String(resObj.nextAllowedAt));
      }
      return jsonResponse(
        {
          success: false,
          code: resObj.code,
          error: resObj.error,
          ...(resObj.nextAllowedAt ? { nextAllowedAt: resObj.nextAllowedAt } : {}),
        },
        resObj.code === "COOLDOWN_24H"
          ? 429
          : resObj.code === "BOOKMARK_RESTRICTED"
          ? 403
          : 400,
      );
    }
    const sentAt = String(resObj.sentAt || new Date().toISOString());
    const nextAllowedAt = new Date(
      (Date.parse(sentAt) || Date.now()) + BOOKMARK_MSG_COOLDOWN_SEC * 1000,
    ).toISOString();
    setEdgeL1MessageCooldown(adId, nextAllowedAt);
    return jsonResponse({
      success: true,
      adId,
      message: validation.sanitized,
      sentAt,
      nextAllowedAt,
      recipientCount: Number(resObj.recipientCount || 0),
    });
  } finally {
    releaseWrite();
  }
}

export async function handlePinBookmark(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawAction = String(body?.pinAction || body?.bookmarkAction || body?.mode || "toggle")
    .toLowerCase()
    .trim();
  const action = rawAction === "pin" ? "pin" : rawAction === "unpin" ? "unpin" : "toggle";

  if (!UUID_REGEX.test(adId)) {
    return errorResponse("Invalid ad identifier.", 400);
  }

  const releaseSlot = !isEdgeDbCircuitOpen() ? tryAcquireEdgeDbSlot("write") : null;
  if (!releaseSlot) {
    return jsonResponse(
      {
        success: false,
        code: "DB_BUSY",
        error: "Bookmark service is temporarily busy. Please try again.",
      },
      503,
      { "Retry-After": "15", "X-Guard": "DB-SHED" },
    );
  }

  try {
    const { data, error } = await supabaseAdmin.rpc("pin_ad_bookmark_atomic", {
      p_user_email: cleanEmail,
      p_ad_id: adId,
      p_action: action,
    });

    if (error) {
      const code = String(error?.code || "");
      if (code === "PGRST202" || code === "42883") {
        return jsonResponse(
          {
            success: false,
            code: "MIGRATION_REQUIRED",
            error: "Pinning bookmarks is temporarily unavailable until the database update is applied.",
          },
          503,
        );
      }
      recordEdgeDbFailure(error);
      return errorResponse("Unable to update pinned bookmark right now.", 500);
    }

    if (!data || typeof data !== "object") {
      recordEdgeDbFailure(new Error("Empty pin RPC response"));
      return errorResponse("Unable to update pinned bookmark right now.", 500);
    }

    recordEdgeDbSuccess();
    const resObj = data as Record<string, unknown>;
    const pinnedAdIds = Array.isArray(resObj.pinnedAdIds)
      ? resObj.pinnedAdIds.map((id: unknown) => String(id || "").trim()).filter(Boolean)
      : undefined;
    const pinnedCount =
      resObj.pinnedCount !== undefined && resObj.pinnedCount !== null
        ? Math.max(0, Number(resObj.pinnedCount || 0))
        : undefined;
    const maxPins =
      resObj.maxPins !== undefined && resObj.maxPins !== null
        ? Math.max(1, Number(resObj.maxPins || 3))
        : 3;

    if (resObj.success === false) {
      const errCode = String(resObj.code || "PIN_FAILED");
      const status =
        errCode === "PIN_LIMIT_REACHED"
          ? 409
          : errCode === "NOT_BOOKMARKED"
          ? 404
          : errCode === "AD_EXPIRED"
          ? 410
          : errCode === "BUSY"
          ? 503
          : 400;
      return jsonResponse(
        {
          success: false,
          code: errCode,
          error: String(resObj.error || "Unable to update pinned bookmark."),
          ...(typeof pinnedCount === "number" ? { pinnedCount } : {}),
          maxPins,
          ...(pinnedAdIds ? { pinnedAdIds } : {}),
        },
        status,
        status === 503 ? { "Retry-After": "15" } : undefined,
      );
    }

    return jsonResponse({
      success: true,
      adId,
      pinned: Boolean(resObj.pinned),
      changed: resObj.changed !== undefined ? Boolean(resObj.changed) : true,
      pinnedAt: typeof resObj.pinnedAt === "string" ? resObj.pinnedAt : null,
      ...(typeof pinnedCount === "number" ? { pinnedCount } : {}),
      maxPins,
      ...(pinnedAdIds ? { pinnedAdIds } : {}),
      ...(typeof resObj.pinCount === "number" && Number.isFinite(resObj.pinCount)
        ? { pinCount: Math.max(0, Number(resObj.pinCount)) }
        : {}),
    });
  } finally {
    releaseSlot();
  }
}
