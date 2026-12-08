import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { verifyAdminUser } from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import redisConnection, { scanDeletePattern } from "@/lib/redis";
import { evictAdFromL1FeedCaches, invalidateCachedProfile } from "@/lib/utils/cache";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { BOOKMARK_MSG_BUCKET_MS } from "@/lib/bookmarks/bookmarkBuffers";
import { setBookmarkRestrictionCache } from "@/lib/bookmarks/bookmarkRestrictionGuard";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 20;
const FALLBACK_FETCH_LIMIT = 500;
const PERM_BAN_UNTIL_ISO = "2099-12-31T23:59:59Z";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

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
}

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeEmail(email: unknown): string {
  return String(email || "").trim().toLowerCase();
}

function isUserCurrentlyRestricted(row: {
  bookmark_perm_banned?: boolean | null;
  bookmark_restricted_until?: string | null;
}): boolean {
  if (row.bookmark_perm_banned === true) return true;
  if (!row.bookmark_restricted_until) return false;
  const untilMs = Date.parse(row.bookmark_restricted_until);
  return Number.isFinite(untilMs) && untilMs > Date.now();
}

function dedupBookmarkMessages(rows: AdminBookmarkMessageItem[]): AdminBookmarkMessageItem[] {
  const seen = new Set<string>();
  const out: AdminBookmarkMessageItem[] = [];
  for (const row of rows) {
    if (!row || !row.ad_id) continue;
    const emailLower = normalizeEmail(row.advertiser_email);
    const msgLower = String(row.message || "").trim().toLowerCase();
    const key = `${row.ad_id}::${emailLower}::${msgLower}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...row,
      advertiser_email: emailLower,
      bookmark_count: Number(row.bookmark_count || 0),
      bookmark_perm_banned: Boolean(row.bookmark_perm_banned),
      bookmark_restricted_until: row.bookmark_restricted_until || null,
      bookmark_restriction_reason: row.bookmark_restriction_reason || null,
    });
  }
  return out;
}

function resolveAdStatus(adRow: Record<string, any> | undefined, fromCompleted: boolean): string | null {
  if (!adRow) return null;
  if (fromCompleted || adRow.completed_at) return "completed";
  if (adRow.is_paused) return "paused";
  return "active";
}

async function bustBookmarkMessageCaches(adId?: string | null): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (adId) {
    evictAdFromL1FeedCaches(adId);
    const currentBucket = Math.floor(Date.now() / BOOKMARK_MSG_BUCKET_MS);
    const bucketKeys = [
      `pending:bm_msg:${currentBucket}`,
      `pending:bm_msg:${currentBucket - 1}`,
      `pending:bm_msg:${currentBucket - 2}`,
    ];
    tasks.push(
      redisConnection.del(`ad:detail:${adId}`),
      redisConnection.del(`bookmark:msg_pending:${adId}`)
    );
    if (typeof (redisConnection as any).hdel === "function") {
      for (const bucketKey of bucketKeys) {
        tasks.push((redisConnection as any).hdel(bucketKey, adId));
      }
    }
  }
  tasks.push(scanDeletePattern("admin:bookmark_messages:*"));
  await Promise.allSettled(tasks);
}

async function deleteBookmarkMessageAndSyncLatest(params: {
  messageId?: string | null;
  adId?: string | null;
  advertiserEmail?: string | null;
  message?: string | null;
}): Promise<{
  deleted: boolean;
  adId: string | null;
  advertiserEmail: string | null;
  message: string | null;
  remainingLatestAt: string | null;
}> {
  let targetId = params.messageId ? String(params.messageId).trim() : "";
  let targetAdId = params.adId ? String(params.adId).trim() : "";
  let targetEmail = normalizeEmail(params.advertiserEmail);
  let targetMsg = params.message ? String(params.message).trim() : "";

  if (targetId && (!targetAdId || !targetEmail || !targetMsg)) {
    try {
      const { data: existingRow } = await supabaseAdmin
        .from("ad_bookmark_messages")
        .select("id, ad_id, advertiser_email, message")
        .eq("id", targetId)
        .maybeSingle();
      if (existingRow) {
        targetAdId = targetAdId || String((existingRow as any).ad_id || "").trim();
        targetEmail = targetEmail || normalizeEmail((existingRow as any).advertiser_email);
        targetMsg = targetMsg || String((existingRow as any).message || "").trim();
      }
    } catch {}
  }

  if (!targetId && (!targetAdId || !targetEmail || !targetMsg)) {
    return {
      deleted: false,
      adId: targetAdId || null,
      advertiserEmail: targetEmail || null,
      message: targetMsg || null,
      remainingLatestAt: null,
    };
  }

  if (targetId) {
    await supabaseAdmin.from("ad_bookmark_messages").delete().eq("id", targetId);
  }

  if (targetAdId && targetEmail && targetMsg) {
    await supabaseAdmin
      .from("ad_bookmark_messages")
      .delete()
      .eq("ad_id", targetAdId)
      .eq("advertiser_email", targetEmail)
      .eq("message", targetMsg);
  }

  let remainingLatestAt: string | null = null;
  if (targetAdId) {
    const { data: latestRemaining } = await supabaseAdmin
      .from("ad_bookmark_messages")
      .select("ad_id, advertiser_email, message, created_at")
      .eq("ad_id", targetAdId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();

    const latestRow = latestRemaining as
      | { ad_id: string; advertiser_email?: string; message?: string; created_at?: string }
      | null;

    const adPatch = latestRow?.message
      ? {
          last_bookmark_message: latestRow.message,
          last_bookmark_message_at: latestRow.created_at || null,
        }
      : {
          last_bookmark_message: null,
          last_bookmark_message_at: null,
        };

    remainingLatestAt = latestRow?.created_at || null;

    const syncTasks: Promise<unknown>[] = [
      Promise.resolve(supabaseAdmin.from("addsactive").update(adPatch).eq("id", targetAdId)),
      Promise.resolve(supabaseAdmin.from("completed_ads").update(adPatch).eq("id", targetAdId)),
      Promise.resolve(supabaseAdmin.from("adds").update(adPatch).eq("id", targetAdId)),
      Promise.resolve(supabaseAdmin.from("addscompleted").update(adPatch).eq("id", targetAdId)),
    ];

    if (latestRow?.message && latestRow?.created_at) {
      syncTasks.push(
        Promise.resolve(
          supabaseAdmin.from("ad_bookmark_latest").upsert(
            {
              ad_id: targetAdId,
              advertiser_email: normalizeEmail(latestRow.advertiser_email || targetEmail),
              message: latestRow.message,
              sent_at: latestRow.created_at,
            },
            { onConflict: "ad_id" }
          )
        )
      );
    } else {
      syncTasks.push(
        Promise.resolve(supabaseAdmin.from("ad_bookmark_latest").delete().eq("ad_id", targetAdId))
      );
    }

    await Promise.allSettled(syncTasks);
  }

  await bustBookmarkMessageCaches(targetAdId || null);

  return {
    deleted: true,
    adId: targetAdId || null,
    advertiserEmail: targetEmail || null,
    message: targetMsg || null,
    remainingLatestAt,
  };
}

async function fetchFallbackBookmarkMessages(params: {
  dbClient: typeof supabaseAdmin;
  page: number;
  search: string;
  isUuid: boolean;
  searchEmail: string | null;
  restrictedOnly: boolean;
}): Promise<{ items: AdminBookmarkMessageItem[]; total: number; hasMore: boolean }> {
  const { dbClient, page, search, isUuid, searchEmail, restrictedOnly } = params;

  if (search && !isUuid && !searchEmail) {
    return { items: [], total: 0, hasMore: false };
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

      if (!rErr && Array.isArray(restrictedUsers)) {
        preFilteredEmails = restrictedUsers
          .map((u: any) => normalizeEmail(u.email))
          .filter(Boolean);
        if (preFilteredEmails.length === 0) {
          return { items: [], total: 0, hasMore: false };
        }
      }
    } catch {}
  }

  let msgQuery = dbClient
    .from("ad_bookmark_messages")
    .select("id, ad_id, advertiser_email, message, created_at");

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

  const baseRows: AdminBookmarkMessageItem[] = (Array.isArray(rawMsgs) ? rawMsgs : []).map(
    (m: any) => ({
      id: String(m.id || ""),
      ad_id: String(m.ad_id || ""),
      advertiser_email: normalizeEmail(m.advertiser_email),
      message: String(m.message || ""),
      created_at: String(m.created_at || ""),
      ad_status: null,
      ad_content_preview: null,
      bookmark_count: 0,
      bookmark_restricted_until: null,
      bookmark_perm_banned: false,
      bookmark_restriction_reason: null,
    })
  );

  const deduped = dedupBookmarkMessages(baseRows);
  if (deduped.length === 0) {
    return { items: [], total: 0, hasMore: false };
  }

  const uniqueEmails = Array.from(new Set(deduped.map((r) => r.advertiser_email).filter(Boolean)));
  const uniqueAdIds = Array.from(new Set(deduped.map((r) => r.ad_id).filter(Boolean)));

  const usersMap = new Map<string, Record<string, any>>();
  const activeAdsMap = new Map<string, Record<string, any>>();
  const completedAdsMap = new Map<string, Record<string, any>>();

  const [usersRes, activeRes, completedRes] = await Promise.allSettled([
    uniqueEmails.length > 0
      ? dbClient
          .from("users")
          .select(
            "email, bookmark_restricted_until, bookmark_perm_banned, bookmark_restriction_reason"
          )
          .in("email", uniqueEmails)
      : Promise.resolve({ data: [], error: null }),
    uniqueAdIds.length > 0
      ? dbClient
          .from("addsactive")
          .select("id, ad_content, completed_at, is_paused, bookmark_count")
          .in("id", uniqueAdIds)
      : Promise.resolve({ data: [], error: null }),
    uniqueAdIds.length > 0
      ? dbClient
          .from("completed_ads")
          .select("id, ad_content, completed_at, is_paused, bookmark_count")
          .in("id", uniqueAdIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (usersRes.status === "fulfilled" && !usersRes.value?.error && Array.isArray(usersRes.value?.data)) {
    for (const u of usersRes.value.data as any[]) {
      const em = normalizeEmail(u.email);
      if (em) usersMap.set(em, u);
    }
  }
  if (activeRes.status === "fulfilled" && !activeRes.value?.error && Array.isArray(activeRes.value?.data)) {
    for (const a of activeRes.value.data as any[]) {
      if (a?.id) activeAdsMap.set(String(a.id), a);
    }
  }
  if (
    completedRes.status === "fulfilled" &&
    !completedRes.value?.error &&
    Array.isArray(completedRes.value?.data)
  ) {
    for (const c of completedRes.value.data as any[]) {
      if (c?.id) completedAdsMap.set(String(c.id), c);
    }
  }

  const enriched = deduped
    .map((row) => {
      const u = usersMap.get(row.advertiser_email);
      const activeAd = activeAdsMap.get(row.ad_id);
      const completedAd = completedAdsMap.get(row.ad_id);
      const ad = activeAd || completedAd;
      const content = ad?.ad_content ? String(ad.ad_content).trim() : "";

      return {
        ...row,
        ad_status: resolveAdStatus(ad, Boolean(!activeAd && completedAd)),
        ad_content_preview: content ? content.slice(0, 140) : null,
        bookmark_count: Number(ad?.bookmark_count || 0),
        bookmark_restricted_until: u?.bookmark_restricted_until || null,
        bookmark_perm_banned: Boolean(u?.bookmark_perm_banned),
        bookmark_restriction_reason: u?.bookmark_restriction_reason || null,
      };
    })
    .filter((row) => (restrictedOnly ? isUserCurrentlyRestricted(row) : true));

  const total = enriched.length;
  const offset = page * PAGE_SIZE;
  const items = enriched.slice(offset, offset + PAGE_SIZE);
  const hasMore = offset + items.length < total;

  return { items, total, hasMore };
}

// GET /api/admin/bookmark-messages?page=0&search=&filter=all&fresh=false
export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(req.url);
    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const search = (searchParams.get("search") || "").trim();
    const filter = searchParams.get("filter") === "restricted" ? "restricted" : "all";
    const fresh = searchParams.get("fresh") === "true";

    const cacheKey = `admin:bookmark_messages:v1:${page}:${filter}:${search.toLowerCase()}`;

    if (!fresh) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          return NextResponse.json(
            { ...JSON.parse(cached), cached: true },
            {
              headers: {
                ...NO_STORE_HEADERS,
                "X-Cache": "HIT",
              },
            }
          );
        }
      } catch (err) {
        console.warn("⚠️ Redis read error in /api/admin/bookmark-messages:", err);
      }
    }

    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
    const isUuid = UUID_REGEX.test(search);
    const searchEmail = search.includes("@") ? search.toLowerCase() : null;

    let items: AdminBookmarkMessageItem[] = [];
    let total = 0;
    let hasMore = false;
    let usedFallback = false;

    try {
      if (typeof (dbClient as any).rpc === "function") {
        const { data: rpcData, error: rpcError } = await (dbClient as any).rpc(
          "admin_list_bookmark_messages_dedup",
          {
            p_limit: PAGE_SIZE,
            p_offset: page * PAGE_SIZE,
            p_search_ad_id: isUuid ? search : null,
            p_search_email: searchEmail,
            p_restricted_only: filter === "restricted",
          }
        );

        if (!rpcError && rpcData && Array.isArray((rpcData as any).items)) {
          items = dedupBookmarkMessages((rpcData as any).items);
          total = Number((rpcData as any).total ?? items.length);
          hasMore = Boolean((rpcData as any).hasMore ?? page * PAGE_SIZE + items.length < total);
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
      const fallback = await fetchFallbackBookmarkMessages({
        dbClient,
        page,
        search,
        isUuid,
        searchEmail,
        restrictedOnly: filter === "restricted",
      });
      items = fallback.items;
      total = fallback.total;
      hasMore = fallback.hasMore;
    }

    const payload = {
      items,
      total,
      hasMore,
      page,
      pageSize: PAGE_SIZE,
    };

    try {
      await redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 20);
    } catch {}

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (e) {
    console.error("❌ Exception in GET /api/admin/bookmark-messages:", e);
    return NextResponse.json(
      { error: "Failed to fetch bookmark messages" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

// POST /api/admin/bookmark-messages
export async function POST(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").trim();
    const adminEmail = normalizeEmail(admin.email);

    if (action === "delete_message") {
      const messageId = body?.messageId || body?.id || null;
      const adId = body?.adId || body?.ad_id || null;
      const advertiserEmail = body?.advertiserEmail || body?.advertiser_email || null;
      const message = body?.message || null;

      if (!messageId && (!adId || !advertiserEmail || !message)) {
        return NextResponse.json(
          { error: "Missing messageId or exact message identifiers (adId, advertiserEmail, message)." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const deletedResult = await deleteBookmarkMessageAndSyncLatest({
        messageId,
        adId,
        advertiserEmail,
        message,
      });

      await recordAdminAuditTrail({
        adminEmail,
        action: "delete_bookmark_message",
        targetId: String(deletedResult.adId || messageId),
        targetType: "ad_bookmark_message",
        reason: String(body?.reason || "").trim() || "Deleted bookmark sales message by admin",
        previousState: {
          messageId,
          adId: deletedResult.adId,
          advertiserEmail: deletedResult.advertiserEmail,
          message: deletedResult.message,
        },
        newState: {
          deleted: deletedResult.deleted,
          remainingLatestAt: deletedResult.remainingLatestAt,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: "Bookmark sales message deleted.",
          adId: deletedResult.adId,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "suspend_bookmark_user") {
      const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
      if (!targetEmail) {
        return NextResponse.json(
          { error: "Missing advertiserEmail" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (isAdminEmail(targetEmail)) {
        return NextResponse.json(
          { error: "Cannot restrict an administrator account." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const rawDays = Number(body?.days);
      const days = Math.min(365, Math.max(1, Number.isFinite(rawDays) ? Math.floor(rawDays) : 7));
      const reason =
        String(body?.reason || "").trim() ||
        "Suspended from bookmark messaging due to policy-violating reminder content.";
      const restrictedUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

      const { error: updateErr } = await supabaseAdmin
        .from("users")
        .update({
          bookmark_restricted_until: restrictedUntil,
          bookmark_perm_banned: false,
          bookmark_restriction_reason: reason,
        })
        .eq("email", targetEmail);

      if (updateErr) {
        console.error("❌ Failed to suspend bookmark user:", updateErr);
        return NextResponse.json(
          { error: "Failed to suspend user bookmark privileges" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await Promise.allSettled([
        setBookmarkRestrictionCache(targetEmail, {
          restricted: true,
          permanent: false,
          restrictedUntil,
          reason,
        }),
        invalidateCachedProfile(targetEmail),
      ]);

      let messageDeleted = false;
      if (body?.alsoDeleteMessage === true) {
        const delRes = await deleteBookmarkMessageAndSyncLatest({
          messageId: body?.messageId || body?.id || null,
          adId: body?.adId || body?.ad_id || null,
          advertiserEmail: targetEmail,
          message: body?.message || null,
        });
        messageDeleted = delRes.deleted;
      } else {
        await bustBookmarkMessageCaches(null);
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "suspend_bookmark_user",
        targetId: targetEmail,
        targetType: "user_bookmark_access",
        reason,
        newState: {
          days,
          restrictedUntil,
          permanent: false,
          alsoDeleteMessage: Boolean(body?.alsoDeleteMessage),
          messageDeleted,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Bookmark privileges suspended for ${targetEmail} for ${days} day${days === 1 ? "" : "s"}.`,
          restrictedUntil,
          messageDeleted,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "perm_ban_bookmark_user") {
      const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
      if (!targetEmail) {
        return NextResponse.json(
          { error: "Missing advertiserEmail" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (isAdminEmail(targetEmail)) {
        return NextResponse.json(
          { error: "Cannot restrict an administrator account." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const reason =
        String(body?.reason || "").trim() ||
        "Permanently banned from sending or using bookmarks due to abusive or offensive messaging.";

      const { error: updateErr } = await supabaseAdmin
        .from("users")
        .update({
          bookmark_perm_banned: true,
          bookmark_restricted_until: PERM_BAN_UNTIL_ISO,
          bookmark_restriction_reason: reason,
        })
        .eq("email", targetEmail);

      if (updateErr) {
        console.error("❌ Failed to permanently ban bookmark user:", updateErr);
        return NextResponse.json(
          { error: "Failed to permanently ban user from bookmarks" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await Promise.allSettled([
        setBookmarkRestrictionCache(targetEmail, {
          restricted: true,
          permanent: true,
          restrictedUntil: PERM_BAN_UNTIL_ISO,
          reason,
        }),
        invalidateCachedProfile(targetEmail),
      ]);

      let messageDeleted = false;
      if (body?.alsoDeleteMessage === true) {
        const delRes = await deleteBookmarkMessageAndSyncLatest({
          messageId: body?.messageId || body?.id || null,
          adId: body?.adId || body?.ad_id || null,
          advertiserEmail: targetEmail,
          message: body?.message || null,
        });
        messageDeleted = delRes.deleted;
      } else {
        await bustBookmarkMessageCaches(null);
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "perm_ban_bookmark_user",
        targetId: targetEmail,
        targetType: "user_bookmark_access",
        reason,
        newState: {
          permanent: true,
          restrictedUntil: PERM_BAN_UNTIL_ISO,
          alsoDeleteMessage: Boolean(body?.alsoDeleteMessage),
          messageDeleted,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Bookmark privileges permanently banned for ${targetEmail}.`,
          restrictedUntil: PERM_BAN_UNTIL_ISO,
          messageDeleted,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "lift_bookmark_restriction") {
      const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
      if (!targetEmail) {
        return NextResponse.json(
          { error: "Missing advertiserEmail" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const reason =
        String(body?.reason || "").trim() || "Bookmark restriction lifted by admin.";

      const { error: updateErr } = await supabaseAdmin
        .from("users")
        .update({
          bookmark_perm_banned: false,
          bookmark_restricted_until: null,
          bookmark_restriction_reason: null,
        })
        .eq("email", targetEmail);

      if (updateErr) {
        console.error("❌ Failed to lift bookmark restriction:", updateErr);
        return NextResponse.json(
          { error: "Failed to lift bookmark restriction" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await Promise.allSettled([
        setBookmarkRestrictionCache(targetEmail, {
          restricted: false,
          permanent: false,
          restrictedUntil: null,
          reason: null,
        }),
        invalidateCachedProfile(targetEmail),
        bustBookmarkMessageCaches(null),
      ]);

      await recordAdminAuditTrail({
        adminEmail,
        action: "lift_bookmark_restriction",
        targetId: targetEmail,
        targetType: "user_bookmark_access",
        reason,
        newState: {
          permanent: false,
          restrictedUntil: null,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Bookmark restriction lifted for ${targetEmail}.`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid action" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (e) {
    console.error("❌ Exception in POST /api/admin/bookmark-messages:", e);
    return NextResponse.json(
      { error: "Failed to process bookmark moderation action" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
