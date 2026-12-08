import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { verifyAdminUser } from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import redisConnection, { scanDeletePattern } from "@/lib/redis";
import {
  evictAdFromL1FeedCaches,
  invalidateCachedProfile,
  invalidateCachedUserCampaigns,
} from "@/lib/utils/cache";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { BOOKMARK_MSG_BUCKET_MS } from "@/lib/bookmarks/bookmarkBuffers";
import { setBookmarkRestrictionCache } from "@/lib/bookmarks/bookmarkRestrictionGuard";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const FALLBACK_FETCH_LIMIT = 500;
const PERM_BAN_UNTIL_ISO = "2099-12-31T23:59:59Z";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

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

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeEmail(email: unknown): string {
  return String(email || "").trim().toLowerCase();
}

function dedupLeanBookmarkMessages(rows: unknown[]): AdminBookmarkMessageLeanItem[] {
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

function resolveAdStatus(adRow: Record<string, any> | undefined, fromCompleted: boolean): string | null {
  if (!adRow) return null;
  if (fromCompleted || adRow.completed_at) return "completed";
  const targetImps = Number(adRow.impressions || 0);
  const deliveredImps = Number(adRow.impression_count || 0);
  if (targetImps > 0 && deliveredImps >= targetImps) return "completed";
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

async function stampAdBookmarkModerationNotice(
  adId: string | null | undefined,
  notice: BookmarkModerationNotice | null
): Promise<void> {
  const targetAdId = String(adId || "").trim();
  if (!targetAdId) return;
  const patch = { bookmark_moderation_notice: notice };
  await Promise.allSettled([
    Promise.resolve(supabaseAdmin.from("addsactive").update(patch).eq("id", targetAdId)),
    Promise.resolve(supabaseAdmin.from("completed_ads").update(patch).eq("id", targetAdId)),
    Promise.resolve(supabaseAdmin.from("adds").update(patch).eq("id", targetAdId)),
    Promise.resolve(supabaseAdmin.from("addscompleted").update(patch).eq("id", targetAdId)),
  ]);
}

async function resolveTargetAdIdFromMessageId(messageId: unknown): Promise<string | null> {
  const cleanId = String(messageId || "").trim();
  if (!cleanId) return null;
  try {
    const { data } = await supabaseAdmin
      .from("ad_bookmark_messages")
      .select("ad_id")
      .eq("id", cleanId)
      .maybeSingle();
    const resolved = String((data as any)?.ad_id || "").trim();
    return resolved || null;
  } catch {
    return null;
  }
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
  const targetId = params.messageId ? String(params.messageId).trim() : "";
  let targetAdId = params.adId ? String(params.adId).trim() : "";
  let targetEmail = normalizeEmail(params.advertiserEmail);
  let targetMsg = params.message ? String(params.message).trim() : "";

  if (targetId && (!targetAdId || !targetEmail || !targetMsg)) {
    try {
      const { data: existingRow } = await supabaseAdmin
        .from("ad_bookmark_messages")
        .select("*")
        .eq("id", targetId)
        .maybeSingle();
      if (existingRow) {
        targetAdId = targetAdId || String((existingRow as any).ad_id || "").trim();
        targetEmail = targetEmail || normalizeEmail((existingRow as any).advertiser_email);
        targetMsg = targetMsg || String((existingRow as any).message || "").trim();
        try {
          const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
          await archiveRowsToRecoveryTrash({
            actionType: "admin_delete_bookmark_msg",
            sourceTable: "ad_bookmark_messages",
            rows: [existingRow as Record<string, any>],
            deletedBy: "admin",
            reason: "Bookmark sales message deleted by moderation",
          });
        } catch {}
      }
    } catch {}
  } else if (targetId || (targetAdId && targetEmail && targetMsg)) {
    try {
      const msgSnapshotRes = targetId
        ? await supabaseAdmin.from("ad_bookmark_messages").select("*").eq("id", targetId).maybeSingle()
        : { data: null };
      if (msgSnapshotRes?.data) {
        const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
        await archiveRowsToRecoveryTrash({
          actionType: "admin_delete_bookmark_msg",
          sourceTable: "ad_bookmark_messages",
          rows: [msgSnapshotRes.data as Record<string, any>],
          deletedBy: "admin",
          reason: "Bookmark sales message deleted by moderation",
        });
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

async function fetchAdPointDetail(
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

async function fetchBookmarkMessageDetail(params: {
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
    resolvedAdId ? fetchAdPointDetail(dbClient, "addsactive", resolvedAdId) : Promise.resolve(undefined),
    resolvedAdId ? fetchAdPointDetail(dbClient, "completed_ads", resolvedAdId) : Promise.resolve(undefined),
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

async function fetchFallbackLeanBookmarkMessages(params: {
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

      if (!rErr && Array.isArray(restrictedUsers)) {
        preFilteredEmails = restrictedUsers
          .map((u: any) => normalizeEmail(u.email))
          .filter(Boolean);
        if (preFilteredEmails.length === 0) {
          return { items: [], hasMore: false };
        }
      }
    } catch {}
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
  const offset = page * PAGE_SIZE;
  const items = deduped.slice(offset, offset + PAGE_SIZE);
  const hasMore = deduped.length > offset + PAGE_SIZE;

  return { items, hasMore };
}

// GET /api/admin/bookmark-messages?page=0&search=&filter=all&fresh=false
// or  /api/admin/bookmark-messages?mode=detail&id=<msgId>&adId=<adId>&fresh=false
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
    const mode = searchParams.get("mode");
    const fresh = searchParams.get("fresh") === "true";
    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    if (mode === "detail") {
      const messageId = String(searchParams.get("id") || searchParams.get("messageId") || "").trim();
      const adId = String(searchParams.get("adId") || searchParams.get("ad_id") || "").trim();

      if (!messageId && !adId) {
        return NextResponse.json(
          { error: "Missing id or adId for bookmark message detail" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const detailCacheKey = `admin:bookmark_messages:detail:v1:${messageId || adId}`;
      if (!fresh) {
        try {
          const cachedDetail = await redisConnection.get(detailCacheKey);
          if (cachedDetail) {
            return NextResponse.json(
              { ...JSON.parse(cachedDetail), cached: true },
              {
                headers: {
                  ...NO_STORE_HEADERS,
                  "X-Cache": "HIT",
                },
              }
            );
          }
        } catch {}
      }

      const item = await fetchBookmarkMessageDetail({ dbClient, messageId, adId });
      if (!item) {
        return NextResponse.json(
          { error: "Bookmark message not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const detailPayload = { item };
      try {
        await redisConnection.set(detailCacheKey, JSON.stringify(detailPayload), "EX", 15);
      } catch {}

      return NextResponse.json(detailPayload, { headers: NO_STORE_HEADERS });
    }

    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const search = (searchParams.get("search") || "").trim();
    const filter = searchParams.get("filter") === "restricted" ? "restricted" : "all";

    const cacheKey = `admin:bookmark_messages:lean:v1:${page}:${filter}:${search.toLowerCase()}`;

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

    const isUuid = UUID_REGEX.test(search);
    const searchEmail = search.includes("@") ? search.toLowerCase() : null;

    if (search && !isUuid && !searchEmail) {
      const emptyPayload = {
        items: [],
        hasMore: false,
        page,
        pageSize: PAGE_SIZE,
      };
      return NextResponse.json(emptyPayload, { headers: NO_STORE_HEADERS });
    }

    let items: AdminBookmarkMessageLeanItem[] = [];
    let hasMore = false;
    let usedFallback = false;

    try {
      if (typeof (dbClient as any).rpc === "function") {
        const { data: rpcData, error: rpcError } = await (dbClient as any).rpc(
          "admin_list_bookmark_messages_lean",
          {
            p_limit: PAGE_SIZE,
            p_offset: page * PAGE_SIZE,
            p_search_ad_id: isUuid ? search : null,
            p_search_email: searchEmail,
            p_restricted_only: filter === "restricted",
          }
        );

        if (!rpcError && rpcData && Array.isArray((rpcData as any).items)) {
          items = dedupLeanBookmarkMessages((rpcData as any).items).slice(0, PAGE_SIZE);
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
        restrictedOnly: filter === "restricted",
      });
      items = fallback.items;
      hasMore = fallback.hasMore;
    }

    const payload = {
      items,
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
    const nowIso = new Date().toISOString();

    if (action === "delete_message") {
      const messageId = body?.messageId || body?.id || null;
      const adId = body?.adId || body?.ad_id || null;
      const advertiserEmail = body?.advertiserEmail || body?.advertiser_email || null;
      const message = body?.message || null;
      const deleteReason =
        String(body?.reason || "").trim() ||
        "Your bookmark sales message was removed by moderation for violating platform policies.";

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

      const deleteNotice: BookmarkModerationNotice = {
        action: "message_deleted",
        banType: "message_deleted",
        durationDays: null,
        restrictedUntil: null,
        reason: deleteReason,
        actionedAt: nowIso,
        messageDeleted: true,
      };

      const postDeleteTasks: Promise<unknown>[] = [];
      if (deletedResult.adId) {
        postDeleteTasks.push(stampAdBookmarkModerationNotice(deletedResult.adId, deleteNotice));
      }
      if (deletedResult.advertiserEmail) {
        postDeleteTasks.push(invalidateCachedUserCampaigns(deletedResult.advertiserEmail));
      }
      if (postDeleteTasks.length > 0) {
        await Promise.allSettled(postDeleteTasks);
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "delete_bookmark_message",
        targetId: String(deletedResult.adId || messageId),
        targetType: "ad_bookmark_message",
        reason: deleteReason,
        previousState: {
          messageId,
          adId: deletedResult.adId,
          advertiserEmail: deletedResult.advertiserEmail,
          message: deletedResult.message,
        },
        newState: {
          deleted: deletedResult.deleted,
          remainingLatestAt: deletedResult.remainingLatestAt,
          notice: deleteNotice,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: "Bookmark sales message deleted.",
          adId: deletedResult.adId,
          notice: deleteNotice,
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
      let resolvedAdId = body?.adId || body?.ad_id ? String(body?.adId || body?.ad_id).trim() : null;
      if (body?.alsoDeleteMessage === true) {
        const delRes = await deleteBookmarkMessageAndSyncLatest({
          messageId: body?.messageId || body?.id || null,
          adId: resolvedAdId,
          advertiserEmail: targetEmail,
          message: body?.message || null,
        });
        messageDeleted = delRes.deleted;
        resolvedAdId = resolvedAdId || delRes.adId;
      } else if (!resolvedAdId && (body?.messageId || body?.id)) {
        resolvedAdId = await resolveTargetAdIdFromMessageId(body?.messageId || body?.id);
      }

      const suspendNotice: BookmarkModerationNotice = {
        action: "suspended",
        banType: "temporary_suspension",
        durationDays: days,
        restrictedUntil,
        reason,
        actionedAt: nowIso,
        messageDeleted,
      };

      await Promise.allSettled([
        resolvedAdId ? stampAdBookmarkModerationNotice(resolvedAdId, suspendNotice) : Promise.resolve(),
        invalidateCachedUserCampaigns(targetEmail),
        bustBookmarkMessageCaches(resolvedAdId || null),
      ]);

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
          adId: resolvedAdId,
          alsoDeleteMessage: Boolean(body?.alsoDeleteMessage),
          messageDeleted,
          notice: suspendNotice,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Bookmark privileges suspended for ${targetEmail} for ${days} day${days === 1 ? "" : "s"}.`,
          restrictedUntil,
          messageDeleted,
          notice: suspendNotice,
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
      let resolvedAdId = body?.adId || body?.ad_id ? String(body?.adId || body?.ad_id).trim() : null;
      if (body?.alsoDeleteMessage === true) {
        const delRes = await deleteBookmarkMessageAndSyncLatest({
          messageId: body?.messageId || body?.id || null,
          adId: resolvedAdId,
          advertiserEmail: targetEmail,
          message: body?.message || null,
        });
        messageDeleted = delRes.deleted;
        resolvedAdId = resolvedAdId || delRes.adId;
      } else if (!resolvedAdId && (body?.messageId || body?.id)) {
        resolvedAdId = await resolveTargetAdIdFromMessageId(body?.messageId || body?.id);
      }

      const permBanNotice: BookmarkModerationNotice = {
        action: "perm_banned",
        banType: "permanent_ban",
        durationDays: null,
        restrictedUntil: PERM_BAN_UNTIL_ISO,
        reason,
        actionedAt: nowIso,
        messageDeleted,
      };

      await Promise.allSettled([
        resolvedAdId ? stampAdBookmarkModerationNotice(resolvedAdId, permBanNotice) : Promise.resolve(),
        invalidateCachedUserCampaigns(targetEmail),
        bustBookmarkMessageCaches(resolvedAdId || null),
      ]);

      await recordAdminAuditTrail({
        adminEmail,
        action: "perm_ban_bookmark_user",
        targetId: targetEmail,
        targetType: "user_bookmark_access",
        reason,
        newState: {
          permanent: true,
          restrictedUntil: PERM_BAN_UNTIL_ISO,
          adId: resolvedAdId,
          alsoDeleteMessage: Boolean(body?.alsoDeleteMessage),
          messageDeleted,
          notice: permBanNotice,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Bookmark privileges permanently banned for ${targetEmail}.`,
          restrictedUntil: PERM_BAN_UNTIL_ISO,
          messageDeleted,
          notice: permBanNotice,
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

      const targetAdId = body?.adId || body?.ad_id ? String(body?.adId || body?.ad_id).trim() : null;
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
        targetAdId ? stampAdBookmarkModerationNotice(targetAdId, null) : Promise.resolve(),
        invalidateCachedUserCampaigns(targetEmail),
        bustBookmarkMessageCaches(targetAdId || null),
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
          adId: targetAdId,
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
