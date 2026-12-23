import { errorResponse, getCorsHeaders, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  coalesceEdgeRequest,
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

const BOOKMARK_SUMMARY_TTL_SEC = 90;
const BOOKMARK_MSG_COOLDOWN_SEC = 86_400;
export const BOOKMARK_MSG_SHARD_COUNT = 16;
export const BOOKMARK_MSG_SHARD_CAP = 100_000;
export const BOOKMARK_MSG_BUCKET_MS = 10_000;
export const BOOKMARK_MSG_PENDING_BUCKET_COUNT = 18; // 3m read-your-writes overlay across worker stalls
const BOOKMARK_MSG_PENDING_TTL_SEC =
  (BOOKMARK_MSG_BUCKET_MS / 1000) * BOOKMARK_MSG_PENDING_BUCKET_COUNT + 10; // 190s

const bookmarkSummaryCacheKey = (email: string) => `bookmark:summary:${email}`;
const bookmarkLastViewedCacheKey = (email: string) => `bookmark:last_viewed:${email}`;
const bookmarkMsgCooldownKey = (adId: string) => `bookmark:msg_cd:${adId}`;
const bookmarkMsgPendingKey = (adId: string) => `bookmark:msg_pending:${adId}`;
const adDetailCacheKey = (adId: string) => `ad:detail:${adId}`;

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
  return `queue:bookmark_messages:${shard}`;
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
redis.call('HSET', KEYS[3], ARGV[5], ARGV[6])
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[7]) or 190)
redis.call('DEL', KEYS[4])
redis.call('DEL', KEYS[5])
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
  bookmarkedAdIds: string[];
}): string {
  const input = `${summary.unreadCount}:${summary.totalBookmarks}:${summary.bookmarkedAdIds.join(",")}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `W/"bm-${summary.unreadCount}-${summary.totalBookmarks}-${hash.toString(16)}"`;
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

function encodeBookmarkCursor(sortTs: string, adId: string): string {
  const json = JSON.stringify({ sortTs, adId });
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBookmarkCursor(raw: unknown): { sortTs: string; adId: string } | null {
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
    const sortTs = typeof parsed?.sortTs === "string" ? parsed.sortTs.trim() : "";
    const adId = typeof parsed?.adId === "string" ? parsed.adId.trim() : "";
    if (!sortTs || !UUID_REGEX.test(adId) || Number.isNaN(Date.parse(sortTs))) {
      return null;
    }
    return { sortTs, adId };
  } catch {
    return null;
  }
}

function buildSummaryResponse(
  summary: EdgeBookmarkSummary,
  cacheState: string,
  req?: Request,
): Response {
  if (summary.degraded) {
    return jsonResponse(
      {
        success: true,
        unreadCount: 0,
        totalBookmarks: 0,
        bookmarkedAdIds: [],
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
  const etag = summary.etag || computeSummaryWeakEtag(summary);
  if (matchesIfNoneMatch(req, etag)) {
    return summaryNotModifiedResponse(etag, cacheState, req);
  }
  return jsonResponse(
    {
      success: true,
      unreadCount: summary.unreadCount,
      totalBookmarks: summary.totalBookmarks,
      bookmarkedAdIds: summary.bookmarkedAdIds,
    },
    200,
    {
      ETag: etag,
      "Cache-Control": "private, no-cache, must-revalidate",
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
): Promise<Response> {
  const l1Hit = getEdgeL1Summary(cleanEmail);
  if (l1Hit && l1Hit.isFresh) {
    return buildSummaryResponse(l1Hit.summary, "L1-HIT", req);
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
      const parsed = JSON.parse(cachedRaw);
      if (parsed && Array.isArray(parsed.bookmarkedAdIds)) {
        const bookmarkedAdIds = parsed.bookmarkedAdIds.map((id: unknown) => String(id));
        const unreadCount = Math.max(0, Number(parsed.unreadCount || 0));
        const totalBookmarks = Math.max(
          bookmarkedAdIds.length,
          Number(parsed.totalBookmarks ?? bookmarkedAdIds.length),
        );
        const summary: EdgeBookmarkSummary = {
          unreadCount,
          totalBookmarks,
          bookmarkedAdIds,
          etag: computeSummaryWeakEtag({ unreadCount, totalBookmarks, bookmarkedAdIds }),
        };
        setEdgeL1Summary(cleanEmail, summary);
        return buildSummaryResponse(summary, "L2-HIT", req);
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
          summary: { unreadCount: 0, totalBookmarks: 0, bookmarkedAdIds: [], degraded: true },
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
          const bookmarkedAdIds = Array.isArray(row.bookmarkedAdIds)
            ? row.bookmarkedAdIds.map((id: unknown) => String(id))
            : [];
          const unreadCount = Math.max(0, Number(row.unreadCount || 0));
          const totalBookmarks = Math.max(
            bookmarkedAdIds.length,
            Number(row.totalBookmarks ?? bookmarkedAdIds.length),
          );
          const summary: EdgeBookmarkSummary = {
            unreadCount,
            totalBookmarks,
            bookmarkedAdIds,
            etag: computeSummaryWeakEtag({ unreadCount, totalBookmarks, bookmarkedAdIds }),
          };
          setEdgeL1Summary(cleanEmail, summary);
          await upstashPipeline([
            [
              "SET",
              cacheKey,
              JSON.stringify({ unreadCount, totalBookmarks, bookmarkedAdIds }),
              "EX",
              String(BOOKMARK_SUMMARY_TTL_SEC),
            ],
          ]).catch(() => null);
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
        summary: { unreadCount: 0, totalBookmarks: 0, bookmarkedAdIds: [], degraded: true },
        cacheState: "DEGRADED",
      };
    },
  );

  return buildSummaryResponse(fetched.summary, fetched.cacheState, req);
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
  const nowIso = new Date().toISOString();
  let existingIds = pageBookmarkedAdIds;
  let existingTotal = pageBookmarkedAdIds.length;

  const l1 = getEdgeL1Summary(cleanEmail);
  if (hasMore && l1?.summary?.bookmarkedAdIds?.length) {
    existingIds = l1.summary.bookmarkedAdIds;
    existingTotal = Math.max(existingIds.length, l1.summary.totalBookmarks);
  } else if (hasMore && typeof cachedSummaryRaw === "string" && cachedSummaryRaw) {
    try {
      const parsed = JSON.parse(cachedSummaryRaw);
      if (Array.isArray(parsed?.bookmarkedAdIds) && parsed.bookmarkedAdIds.length > 0) {
        existingIds = parsed.bookmarkedAdIds.map((id: unknown) => String(id));
        existingTotal = Math.max(existingIds.length, Number(parsed.totalBookmarks ?? existingIds.length));
      }
    } catch {}
  }

  const nextSummary: EdgeBookmarkSummary = {
    unreadCount: 0,
    totalBookmarks: existingTotal,
    bookmarkedAdIds: existingIds,
    etag: computeSummaryWeakEtag({
      unreadCount: 0,
      totalBookmarks: existingTotal,
      bookmarkedAdIds: existingIds,
    }),
  };
  setEdgeL1Summary(cleanEmail, nextSummary);

  if (upstashAvailable) {
    const pipeRes = await upstashPipeline([
      ["HSET", "buffer:bookmark_last_viewed", cleanEmail, nowIso],
      ["SET", bookmarkLastViewedCacheKey(cleanEmail), nowIso, "EX", "300"],
      [
        "SET",
        bookmarkSummaryCacheKey(cleanEmail),
        JSON.stringify({
          unreadCount: 0,
          totalBookmarks: existingTotal,
          bookmarkedAdIds: existingIds,
        }),
        "EX",
        String(BOOKMARK_SUMMARY_TTL_SEC),
      ],
    ]).catch(() => null);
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
  const limit = Math.max(1, Math.min(50, Math.floor(Number(body?.limit || 20) || 20)));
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
  let viewerRow: { mutuals?: unknown } | null = null;

  try {
    const [pageRes, viewerRes] = await Promise.all([
      supabaseReadOnly.rpc("get_user_bookmarks_page_atomic", {
        p_user_email: cleanEmail,
        p_limit: limit,
        p_cursor_sort_ts: decodedCursor?.sortTs ?? null,
        p_cursor_ad_id: decodedCursor?.adId ?? null,
      }),
      supabaseReadOnly.from("users").select("mutuals").eq("email", cleanEmail).maybeSingle(),
    ]);

    viewerRow = viewerRes?.data || null;

    if (!pageRes.error && Array.isArray(pageRes.data)) {
      recordEdgeDbSuccess();
      rawPageRows = pageRes.data as Array<Record<string, unknown>>;
    } else {
      let fallbackQuery = supabaseReadOnly
        .from("ad_bookmarks")
        .select("ad_id, created_at")
        .eq("user_email", cleanEmail)
        .order("created_at", { ascending: false })
        .order("ad_id", { ascending: false })
        .limit(limit + 1);
      if (decodedCursor) {
        fallbackQuery = fallbackQuery.or(
          `created_at.lt.${decodedCursor.sortTs},and(created_at.eq.${decodedCursor.sortTs},ad_id.lt.${decodedCursor.adId})`,
        );
      }
      const { data: fbRows, error: fbErr } = await fallbackQuery;
      if (fbErr) {
        recordEdgeDbFailure(fbErr);
        return jsonResponse(
          { success: false, error: "Unable to load bookmarks right now.", retryAfter: 15 },
          503,
          { "Retry-After": "15", "X-Guard": "DB-SHED" },
        );
      }
      recordEdgeDbSuccess();
      rawPageRows = Array.isArray(fbRows) ? (fbRows as Array<Record<string, unknown>>) : [];
    }

    const hasMore = rawPageRows.length > limit;
    const rows = hasMore ? rawPageRows.slice(0, limit) : rawPageRows;
    const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
    const nextCursor =
      hasMore && lastRow
        ? encodeBookmarkCursor(
            String(lastRow.sort_ts || lastRow.bookmarked_at || lastRow.created_at || new Date().toISOString()),
            String(lastRow.ad_id || ""),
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
        unreadCount: 0,
        nextCursor: null,
        hasMore: false,
      });
    }

    const candidateIds = rows.map((r) => String(r.ad_id || "")).filter(Boolean);
    const nowBucket = Math.floor(Date.now() / BOOKMARK_MSG_BUCKET_MS);
    const pendingBucketCmds: Array<Array<string | number>> = Array.from(
      { length: BOOKMARK_MSG_PENDING_BUCKET_COUNT },
      (_, idx) => ["HMGET", `pending:bm_msg:${nowBucket - idx}`, ...candidateIds],
    );
    const pipelineCmds: Array<Array<string | number>> = [
      ["MGET", ...candidateIds.map(adDetailCacheKey)],
      ...pendingBucketCmds,
      ["MGET", ...candidateIds.map(bookmarkMsgPendingKey)],
      ...candidateIds.map((id) => ["SISMEMBER", `seen:ads:${cleanEmail}`, id]),
      ...candidateIds.map((id) => ["SISMEMBER", `earned:ads:${cleanEmail}`, id]),
      ["HMGET", "buffer:ad_bookmark_deltas", ...candidateIds],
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
    const seenOffset = pendingMsgIdx + 1;
    const earnedOffset = seenOffset + candidateIds.length;
    const deltaIdx = earnedOffset + candidateIds.length;
    const summaryIdx = deltaIdx + 1;
    const deltaArray =
      upstashOk && Array.isArray(pipeRes[deltaIdx]?.result)
        ? (pipeRes[deltaIdx].result as unknown[])
        : [];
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
    if (upstashOk) {
      for (let i = 0; i < candidateIds.length; i++) {
        const id = candidateIds[i];
        const isSeen = Number(pipeRes[seenOffset + i]?.result || 0) === 1;
        const isEarned = Number(pipeRes[earnedOffset + i]?.result || 0) === 1;
        if (isEarned) {
          earnedByAd.add(id);
          seenByAd.add(id);
        } else if (isSeen) {
          seenByAd.add(id);
        }
      }
    }

    const [missedAdsRes, impressionRes, pollVotesRes] = await Promise.all([
      missedIds.length > 0
        ? supabaseReadOnly.from("addsactive").select("*").in("id", missedIds)
        : Promise.resolve({ data: [] }),
      !upstashOk && !isEdgeDbCircuitOpen()
        ? supabaseReadOnly
            .from("ad_impressions")
            .select("ad_id, view_count, total_earned")
            .eq("user_email", cleanEmail)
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

    const deltaByAdId = new Map<string, number>();
    for (let i = 0; i < candidateIds.length; i++) {
      const deltaVal = Number(deltaArray[i] || 0);
      if (Number.isFinite(deltaVal) && deltaVal !== 0) {
        deltaByAdId.set(candidateIds[i], deltaVal);
      }
    }

    const activeMap = new Map<string, Record<string, unknown>>();
    const latestMsg = new Map<string, { id: string; message: string; created_at: string }>();
    const rowById = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      const id = String(r.ad_id || "");
      if (id) rowById.set(id, r);
    }

    for (const id of candidateIds) {
      const ad = cachedAdsById.get(id);
      if (!ad) continue;
      const target = Number(ad.impressions || 0);
      const count = Number(ad.impression_count || 0);
      const expired = Boolean(ad.completed_at) || Boolean(ad.is_paused) || (target > 0 && count >= target);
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

    return jsonResponse({
      success: true,
      ads: sanitizedAds,
      profiles,
      bookmarkedAdIds,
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

  if (action !== "remove") {
    const restriction = await getBookmarkRestrictionStatusEdge(supabaseReadOnly, cleanEmail);
    if (restriction.restricted) {
      let isExistingBookmark = false;
      if (action === "toggle") {
        try {
          const existingRes = await supabaseReadOnly
            .from("ad_bookmarks")
            .select("id")
            .eq("user_email", cleanEmail)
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
        return jsonResponse(
          { success: false, code: resObj.code, error: resObj.error },
          resObj.code === "AD_EXPIRED"
            ? 410
            : resObj.code === "BOOKMARK_DISABLED" || resObj.code === "BOOKMARK_RESTRICTED"
            ? 403
            : 400,
        );
      }
      isBookmarked = Boolean(resObj.bookmarked);
      bookmarkCount = Math.max(0, Number(resObj.bookmarkCount || 0));
      changed = resObj.changed !== undefined ? Boolean(resObj.changed) : true;
    } else {
      // Fallback direct table toggle when RPC is unavailable
      const { data: existing, error: existingErr } = await supabaseAdmin
        .from("ad_bookmarks")
        .select("id")
        .eq("user_email", cleanEmail)
        .eq("ad_id", adId)
        .maybeSingle();
      if (existingErr) {
        recordEdgeDbFailure(existingErr);
        console.error("bookmarks toggle lookup error:", existingErr.message || existingErr);
        return errorResponse("Unable to verify bookmark.", 500);
      }

      if (action === "remove" || (action === "toggle" && existing)) {
        if (existing) {
          const { error: delErr } = await supabaseAdmin
            .from("ad_bookmarks")
            .delete()
            .eq("user_email", cleanEmail)
            .eq("ad_id", adId);
          if (delErr) {
            recordEdgeDbFailure(delErr);
            console.error("bookmarks delete error:", delErr.message || delErr);
            return errorResponse("Unable to remove bookmark.", 500);
          }
          changed = true;
        } else {
          changed = false;
        }
        isBookmarked = false;
      } else {
        let { data: activeAd, error: activeAdErr } = await supabaseReadOnly
          .from("addsactive")
          .select("id, completed_at, is_paused, impressions, impression_count, allow_bookmark")
          .eq("id", adId)
          .maybeSingle();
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
          .upsert([{ user_email: cleanEmail, ad_id: adId }], { onConflict: "user_email,ad_id" });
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
      await supabaseAdmin.from("addsactive").update({ bookmark_count: bookmarkCount }).eq("id", adId);
      skippedAdCounter = false;
      recordEdgeDbSuccess();
    }

    // Update cached summary in-place (avoiding extra primary DB summary round-trip when cached)
    const cacheKey = bookmarkSummaryCacheKey(cleanEmail);
    let baseIds: string[] = [];
    let baseUnread = 0;
    let baseTotal = 0;
    let hasCachedSummary = false;
    let summaryFromPostWriteDb = false;

    const l1 = getEdgeL1Summary(cleanEmail);
    if (l1?.summary) {
      baseIds = [...l1.summary.bookmarkedAdIds];
      baseUnread = l1.summary.unreadCount;
      baseTotal = l1.summary.totalBookmarks;
      hasCachedSummary = true;
    } else if (hasUpstash) {
      const cached = await upstashPipeline([["GET", cacheKey]]).catch(() => null);
      const raw = cached?.[0]?.result;
      if (typeof raw === "string" && raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.bookmarkedAdIds)) {
            baseIds = parsed.bookmarkedAdIds.map((id: unknown) => String(id));
            baseUnread = Math.max(0, Number(parsed.unreadCount || 0));
            baseTotal = Math.max(baseIds.length, Number(parsed.totalBookmarks ?? baseIds.length));
            hasCachedSummary = true;
          }
        } catch {}
      }
    }

    if (!hasCachedSummary) {
      const { data: summary } = await Promise.resolve(
        supabaseReadOnly.rpc("get_user_bookmark_summary_atomic", { p_user_email: cleanEmail }),
      ).catch(() => ({ data: null }));
      if (summary && typeof summary === "object") {
        const sObj = summary as Record<string, unknown>;
        baseIds = Array.isArray(sObj.bookmarkedAdIds) ? sObj.bookmarkedAdIds.map(String) : [];
        baseUnread = Math.max(0, Number(sObj.unreadCount || 0));
        baseTotal = Math.max(baseIds.length, Number(sObj.totalBookmarks ?? baseIds.length));
        summaryFromPostWriteDb = true;
      }
    }

    const alreadyReflected = isBookmarked ? baseIds.includes(adId) : !baseIds.includes(adId);
    const totalDelta = summaryFromPostWriteDb
      ? alreadyReflected
        ? 0
        : isBookmarked
        ? 1
        : -1
      : changed
      ? isBookmarked
        ? 1
        : -1
      : 0;

    const bookmarkedAdIds = isBookmarked
      ? baseIds.includes(adId)
        ? baseIds
        : [adId, ...baseIds]
      : baseIds.filter((id) => id !== adId);
    const totalBookmarks = Math.max(
      bookmarkedAdIds.length,
      baseTotal + totalDelta,
    );
    const unreadCount = Math.max(0, baseUnread);

    const nextSummary: EdgeBookmarkSummary = {
      unreadCount,
      totalBookmarks,
      bookmarkedAdIds,
      etag: computeSummaryWeakEtag({ unreadCount, totalBookmarks, bookmarkedAdIds }),
    };
    setEdgeL1Summary(cleanEmail, nextSummary);

    if (hasUpstash) {
      const pipelineCmds: Array<Array<string | number>> = [
        [
          "SET",
          cacheKey,
          JSON.stringify({ unreadCount, totalBookmarks, bookmarkedAdIds }),
          "EX",
          String(BOOKMARK_SUMMARY_TTL_SEC),
        ],
      ];
      if (skippedAdCounter && changed) {
        pipelineCmds.push(["HINCRBY", "buffer:ad_bookmark_deltas", adId, isBookmarked ? "1" : "-1"]);
      }
      const pipeRes = await upstashPipeline(pipelineCmds).catch(() => null);
      if (!Array.isArray(pipeRes) && skippedAdCounter && changed) {
        await Promise.resolve(
          supabaseAdmin.rpc("apply_ad_bookmark_count_deltas_batch", {
            p_ad_ids: [adId],
            p_deltas: [isBookmarked ? 1 : -1],
          }),
        ).catch(() => null);
      }
    }

    return jsonResponse({
      success: true,
      bookmarked: isBookmarked,
      bookmarkCount,
      bookmarkedAdIds,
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
  const epochSec = Math.floor(nowMs / 1000);
  const packed = packBookmarkQueueEntry({
    adId,
    advertiserEmail: cleanEmail,
    message,
    sentAt,
  });
  const pendingVal = `${epochSec}|${message}`;

  // Primary path: single-call atomic EVAL matching Node contract
  const evalPipe = await upstashPipeline([
    [
      "EVAL",
      LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
      5,
      cdKey,
      shardKey,
      bucketKey,
      detailKey,
      campaignsKey,
      nextAllowedAt,
      String(BOOKMARK_MSG_COOLDOWN_SEC),
      String(BOOKMARK_MSG_SHARD_CAP),
      packed,
      adId,
      pendingVal,
      String(BOOKMARK_MSG_PENDING_TTL_SEC),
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
    ["DEL", detailKey],
    ["DEL", campaignsKey],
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
      const nowMs = Date.now();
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
          tokenCheck.recipientCount,
        );
      }
    } else {
      const prePipe = await upstashPipeline([
        ["GET", cdKey],
        ["GET", adKey],
        ["HMGET", "buffer:ad_bookmark_deltas", adId],
      ]).catch(() => null);

      if (Array.isArray(prePipe) && prePipe.length === 3) {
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
                "id, user_email, completed_at, is_paused, impressions, impression_count, last_bookmark_message_at, bookmark_count",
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
        if (adRow.completed_at || Boolean(adRow.is_paused) || (target > 0 && count >= target)) {
          return jsonResponse(
            {
              success: false,
              code: "CAMPAIGN_EXPIRED",
              error: "This campaign is paused or completed. Active campaigns only.",
            },
            400,
          );
        }

        const nowMs = Date.now();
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

        const pendingDeltaRaw = Array.isArray(prePipe[2]?.result) ? prePipe[2].result[0] : 0;
        const pendingDelta = Number(pendingDeltaRaw || 0);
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
