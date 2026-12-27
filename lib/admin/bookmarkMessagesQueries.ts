import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";

export const BOOKMARK_MESSAGES_PAGE_SIZE = 50;
export const FALLBACK_FETCH_LIMIT = 500;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const SAFE_SHORT_ID_RE = /^[a-z0-9_-]{1,64}$/i;

function buildBoundedSearchCacheToken(raw: string): string | null {
  const normalized = String(raw || "").trim().toLowerCase();
  if (!normalized) return "none";
  if (UUID_REGEX.test(normalized)) return normalized;
  if (normalized.length > 256) return null;
  return `h:${crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 32)}`;
}

function buildBoundedDetailCacheToken(messageId: string, adId: string): string | null {
  const cleanMsg = String(messageId || "").trim().toLowerCase();
  const cleanAd = String(adId || "").trim().toLowerCase();
  const raw = cleanMsg || cleanAd;
  if (!raw || raw.length > 256) return null;
  const prefix = cleanMsg ? "" : "ad:";
  if (UUID_REGEX.test(raw) || SAFE_SHORT_ID_RE.test(raw)) {
    return `${prefix}${raw}`;
  }
  return `${prefix}h:${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export interface BookmarkModerationNotice {
  action: "message_deleted" | "suspended" | "perm_banned";
  banType: "message_deleted" | "temporary_suspension" | "permanent_ban";
  durationDays: number | null;
  restrictedUntil: string | null;
  reason: string;
  actionedAt: string;
  messageDeleted?: boolean;
}

export interface AdminBookmarkMessageLeanItem {
  id: string;
  ad_id: string;
  message: string;
  created_at: string;
}

export interface AdminBookmarkMessageItem {
  id: string;
  ad_id: string;
  advertiser_email: string;
  message: string;
  created_at: string;
  ad_status: string | null;
  ad_content_preview: string | null;
  bookmark_count: number;
  bookmark_restricted_until: string | null;
  bookmark_perm_banned: boolean;
  bookmark_restriction_reason: string | null;
  bookmark_moderation_notice?: BookmarkModerationNotice | null;
}

export interface BookmarkMessagesHttpResult {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeEmail(email: unknown): string {
  return String(email || "").trim().toLowerCase();
}

export function dedupLeanBookmarkMessages(rows: unknown[]): AdminBookmarkMessageLeanItem[] {
  const seen = new Set<string>();
  const out: AdminBookmarkMessageLeanItem[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const adId = String(row.ad_id || "").trim();
    const message = String(row.message || "");
    if (!adId || !message.trim()) continue;
    const key = `${adId}::${message.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: String(row.id || ""),
      ad_id: adId,
      message,
      created_at: String(row.created_at || ""),
    });
  }
  return out;
}

export function resolveAdStatus(
  adRow: Record<string, any> | undefined,
  fromCompleted: boolean
): string | null {
  if (!adRow) return null;
  if (fromCompleted || adRow.completed_at) return "completed";
  const targetImps = Number(adRow.impressions || 0);
  const deliveredImps = Number(adRow.impression_count || 0);
  if (targetImps > 0 && deliveredImps >= targetImps) return "completed";
  if (adRow.is_paused) return "paused";
  return "active";
}

export async function fetchAdPointDetail(
  dbClient: typeof supabaseAdmin,
  table: "addsactive" | "completed_ads",
  adId: string
): Promise<Record<string, any> | undefined> {
  const fullSelect =
    "id, ad_content, completed_at, is_paused, bookmark_count, bookmark_moderation_notice";
  const res = await dbClient.from(table).select(fullSelect).eq("id", adId).maybeSingle();
  if (!res?.error) {
    return (res?.data as Record<string, any> | null) || undefined;
  }
  const errMsg = String(res.error?.message || "").toLowerCase();
  if (errMsg.includes("bookmark_moderation_notice") || res.error?.code === "42703") {
    const legacyRes = await dbClient
      .from(table)
      .select("id, ad_content, completed_at, is_paused, bookmark_count")
      .eq("id", adId)
      .maybeSingle();
    if (!legacyRes?.error && legacyRes?.data) {
      return legacyRes.data as Record<string, any>;
    }
  }
  return undefined;
}

export async function fetchBookmarkMessageDetail(params: {
  dbClient: typeof supabaseAdmin;
  messageId: string;
  adId: string;
}): Promise<AdminBookmarkMessageItem | null> {
  const { dbClient, messageId, adId } = params;
  let msgRow: Record<string, any> | null = null;

  if (messageId) {
    const { data, error } = await dbClient
      .from("ad_bookmark_messages")
      .select("id, ad_id, advertiser_email, message, created_at")
      .eq("id", messageId)
      .maybeSingle();
    if (!error && data) {
      msgRow = data as Record<string, any>;
    }
  }

  if (!msgRow && adId) {
    const { data, error } = await dbClient
      .from("ad_bookmark_messages")
      .select("id, ad_id, advertiser_email, message, created_at")
      .eq("ad_id", adId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!error && data) {
      msgRow = data as Record<string, any>;
    }
  }

  if (!msgRow) return null;

  const resolvedAdId = String(msgRow.ad_id || adId || "").trim();
  const advertiserEmail = normalizeEmail(msgRow.advertiser_email);

  const [userRes, activeAdRes, completedAdRes] = await Promise.allSettled([
    advertiserEmail
      ? dbClient
          .from("users")
          .select(
            "email, bookmark_restricted_until, bookmark_perm_banned, bookmark_restriction_reason"
          )
          .eq("email", advertiserEmail)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    resolvedAdId
      ? fetchAdPointDetail(dbClient, "addsactive", resolvedAdId)
      : Promise.resolve(undefined),
    resolvedAdId
      ? fetchAdPointDetail(dbClient, "completed_ads", resolvedAdId)
      : Promise.resolve(undefined),
  ]);

  const userRow =
    userRes.status === "fulfilled" && !userRes.value?.error
      ? ((userRes.value?.data as Record<string, any> | null) ?? undefined)
      : undefined;
  const activeAd = activeAdRes.status === "fulfilled" ? activeAdRes.value : undefined;
  const completedAd = completedAdRes.status === "fulfilled" ? completedAdRes.value : undefined;
  const ad = activeAd || completedAd;
  const content = ad?.ad_content ? String(ad.ad_content).trim() : "";

  return {
    id: String(msgRow.id || messageId || ""),
    ad_id: resolvedAdId,
    advertiser_email: advertiserEmail,
    message: String(msgRow.message || ""),
    created_at: String(msgRow.created_at || ""),
    ad_status: resolveAdStatus(ad, Boolean(!activeAd && completedAd)),
    ad_content_preview: content ? content.slice(0, 200) : null,
    bookmark_count: Number(ad?.bookmark_count || 0),
    bookmark_restricted_until: userRow?.bookmark_restricted_until || null,
    bookmark_perm_banned: Boolean(userRow?.bookmark_perm_banned),
    bookmark_restriction_reason: userRow?.bookmark_restriction_reason || null,
    bookmark_moderation_notice:
      (ad?.bookmark_moderation_notice as BookmarkModerationNotice | null | undefined) ?? null,
  };
}

export async function fetchFallbackLeanBookmarkMessages(params: {
  dbClient: typeof supabaseAdmin;
  page: number;
  search: string;
  isUuid: boolean;
  searchEmail: string | null;
  restrictedOnly: boolean;
}): Promise<{ items: AdminBookmarkMessageLeanItem[]; hasMore: boolean }> {
  const { dbClient, page, search, isUuid, searchEmail, restrictedOnly } = params;

  if (search && !isUuid && !searchEmail) {
    return { items: [], hasMore: false };
  }

  let preFilteredEmails: string[] | null = null;
  if (restrictedOnly && !isUuid && !searchEmail) {
    try {
      const nowIso = new Date().toISOString();
      const { data: restrictedUsers, error: rErr } = await dbClient
        .from("users")
        .select("email")
        .or(`bookmark_perm_banned.eq.true,bookmark_restricted_until.gt.${nowIso}`)
        .limit(FALLBACK_FETCH_LIMIT);

      if (rErr) {
        console.error(
          "❌ Error fetching restricted users for bookmark message filter (failing closed):",
          rErr
        );
        return { items: [], hasMore: false };
      }

      if (!Array.isArray(restrictedUsers)) {
        console.error(
          "❌ Unexpected non-array result for restricted users filter (failing closed)"
        );
        return { items: [], hasMore: false };
      }

      preFilteredEmails = restrictedUsers
        .map((u: any) => normalizeEmail(u.email))
        .filter(Boolean);
      if (preFilteredEmails.length === 0) {
        return { items: [], hasMore: false };
      }
    } catch (err) {
      console.error(
        "❌ Exception fetching restricted users for bookmark message filter (failing closed):",
        err
      );
      return { items: [], hasMore: false };
    }
  }

  let msgQuery = dbClient
    .from("ad_bookmark_messages")
    .select("id, ad_id, message, created_at");

  if (isUuid) {
    msgQuery = msgQuery.eq("ad_id", search);
  } else if (searchEmail) {
    msgQuery = msgQuery.eq("advertiser_email", searchEmail);
  } else if (preFilteredEmails && preFilteredEmails.length > 0) {
    msgQuery = msgQuery.in("advertiser_email", preFilteredEmails);
  }

  const { data: rawMsgs, error: msgErr } = await msgQuery
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(FALLBACK_FETCH_LIMIT);

  if (msgErr) {
    throw msgErr;
  }

  const deduped = dedupLeanBookmarkMessages(Array.isArray(rawMsgs) ? rawMsgs : []);
  const offset = page * BOOKMARK_MESSAGES_PAGE_SIZE;
  const items = deduped.slice(offset, offset + BOOKMARK_MESSAGES_PAGE_SIZE);
  const hasMore = deduped.length > offset + BOOKMARK_MESSAGES_PAGE_SIZE;

  return { items, hasMore };
}

export async function getBookmarkMessageDetailResult(params: {
  dbClient: typeof supabaseAdmin;
  messageId: string;
  adId: string;
  fresh: boolean;
}): Promise<BookmarkMessagesHttpResult> {
  const { dbClient, messageId, adId, fresh } = params;

  if (!messageId && !adId) {
    return {
      status: 400,
      body: { error: "Missing id or adId for bookmark message detail" },
      headers: NO_STORE_HEADERS,
    };
  }

  const detailToken = buildBoundedDetailCacheToken(messageId, adId);
  const detailCacheKey = detailToken ? `admin:bookmark_messages:detail:v1:${detailToken}` : null;
  if (!fresh && detailCacheKey) {
    try {
      const cachedDetail = await redisConnection.get(detailCacheKey);
      if (cachedDetail) {
        return {
          status: 200,
          body: { ...JSON.parse(cachedDetail), cached: true },
          headers: {
            ...NO_STORE_HEADERS,
            "X-Cache": "HIT",
          },
        };
      }
    } catch {}
  }

  const item = await fetchBookmarkMessageDetail({ dbClient, messageId, adId });
  if (!item) {
    return {
      status: 404,
      body: { error: "Bookmark message not found" },
      headers: NO_STORE_HEADERS,
    };
  }

  const detailPayload = { item };
  if (detailCacheKey) {
    try {
      await redisConnection.set(detailCacheKey, JSON.stringify(detailPayload), "EX", 15);
    } catch {}
  }

  return {
    status: 200,
    body: detailPayload,
    headers: NO_STORE_HEADERS,
  };
}

export async function listBookmarkMessagesLeanResult(params: {
  dbClient: typeof supabaseAdmin;
  page: number;
  search: string;
  filter: "all" | "restricted";
  fresh: boolean;
}): Promise<BookmarkMessagesHttpResult> {
  const { dbClient, page, search, filter, fresh } = params;
  const safeFilter: "all" | "restricted" = filter === "restricted" ? "restricted" : "all";
  const searchToken = buildBoundedSearchCacheToken(search);
  const cacheKey = searchToken
    ? `admin:bookmark_messages:lean:v1:${page}:${safeFilter}:${searchToken}`
    : null;

  if (!fresh && cacheKey) {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        return {
          status: 200,
          body: { ...JSON.parse(cached), cached: true },
          headers: {
            ...NO_STORE_HEADERS,
            "X-Cache": "HIT",
          },
        };
      }
    } catch (err) {
      console.warn("⚠️ Redis read error in /api/admin/bookmark-messages:", err);
    }
  }

  const isUuid = UUID_REGEX.test(search);
  const searchEmail = search.includes("@") ? search.toLowerCase() : null;

  if (search && !isUuid && !searchEmail) {
    return {
      status: 200,
      body: {
        items: [],
        hasMore: false,
        page,
        pageSize: BOOKMARK_MESSAGES_PAGE_SIZE,
      },
      headers: NO_STORE_HEADERS,
    };
  }

  let items: AdminBookmarkMessageLeanItem[] = [];
  let hasMore = false;
  let usedFallback = false;

  try {
    if (typeof (dbClient as any).rpc === "function") {
      const { data: rpcData, error: rpcError } = await (dbClient as any).rpc(
        "admin_list_bookmark_messages_lean",
        {
          p_limit: BOOKMARK_MESSAGES_PAGE_SIZE,
          p_offset: page * BOOKMARK_MESSAGES_PAGE_SIZE,
          p_search_ad_id: isUuid ? search : null,
          p_search_email: searchEmail,
          p_restricted_only: safeFilter === "restricted",
        }
      );

      if (!rpcError && rpcData && Array.isArray((rpcData as any).items)) {
        items = dedupLeanBookmarkMessages((rpcData as any).items).slice(
          0,
          BOOKMARK_MESSAGES_PAGE_SIZE
        );
        hasMore = Boolean((rpcData as any).hasMore);
      } else {
        usedFallback = true;
      }
    } else {
      usedFallback = true;
    }
  } catch {
    usedFallback = true;
  }

  if (usedFallback) {
    const fallback = await fetchFallbackLeanBookmarkMessages({
      dbClient,
      page,
      search,
      isUuid,
      searchEmail,
      restrictedOnly: safeFilter === "restricted",
    });
    items = fallback.items;
    hasMore = fallback.hasMore;
  }

  const payload = {
    items,
    hasMore,
    page,
    pageSize: BOOKMARK_MESSAGES_PAGE_SIZE,
  };

  if (cacheKey) {
    try {
      await redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 20);
    } catch {}
  }

  return {
    status: 200,
    body: payload,
    headers: NO_STORE_HEADERS,
  };
}
