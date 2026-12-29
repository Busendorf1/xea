import type { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isAdminEmail } from "@/lib/adminHelper";
import { isProtectedAdminAccount } from "@/lib/security/adminRbac";
import redisConnection, { scanDeletePattern } from "@/lib/redis";
import {
  evictAdFromL1FeedCaches,
  invalidateCachedProfile,
  invalidateCachedUserCampaigns,
} from "@/lib/utils/cache";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  BOOKMARK_MSG_BUCKET_MS,
  BOOKMARK_MSG_PENDING_BUCKET_COUNT,
} from "@/lib/bookmarks/bookmarkBuffers";
import { setBookmarkRestrictionCache } from "@/lib/bookmarks/bookmarkRestrictionGuard";
import {
  NO_STORE_HEADERS,
  normalizeEmail,
  type BookmarkMessagesHttpResult,
  type BookmarkModerationNotice,
} from "@/lib/admin/bookmarkMessagesQueries";

export const PERM_BAN_UNTIL_ISO = "2099-12-31T23:59:59Z";

export type ArchiveBookmarkRowsFn = (rows: Record<string, any>[]) => Promise<void>;

export async function bustBookmarkMessageCaches(adId?: string | null): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (adId) {
    evictAdFromL1FeedCaches(adId);
    const currentBucket = Math.floor(Date.now() / BOOKMARK_MSG_BUCKET_MS);
    const bucketKeys = Array.from(
      { length: BOOKMARK_MSG_PENDING_BUCKET_COUNT },
      (_, i) => `pending:bm_msg:${currentBucket - i}`
    );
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

export async function stampAdBookmarkModerationNotice(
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

export async function resolveTargetAdIdFromMessageId(messageId: unknown): Promise<string | null> {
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

export async function deleteBookmarkMessageAndSyncLatest(params: {
  messageId?: string | null;
  adId?: string | null;
  advertiserEmail?: string | null;
  message?: string | null;
  archiveRows: ArchiveBookmarkRowsFn;
}): Promise<{
  deleted: boolean;
  adId: string | null;
  advertiserEmail: string | null;
  message: string | null;
  remainingLatestAt: string | null;
  error?: string;
}> {
  const targetId = params.messageId ? String(params.messageId).trim() : "";
  let targetAdId = params.adId ? String(params.adId).trim() : "";
  let targetEmail = normalizeEmail(params.advertiserEmail);
  let targetMsg = params.message ? String(params.message).trim() : "";

  const rowsToArchive: Record<string, any>[] = [];
  const seenArchiveIds = new Set<string>();
  const addArchiveRow = (row: Record<string, any> | null | undefined) => {
    if (!row || typeof row !== "object") return;
    const rowId = row.id ? String(row.id) : "";
    if (rowId) {
      if (seenArchiveIds.has(rowId)) return;
      seenArchiveIds.add(rowId);
    }
    rowsToArchive.push(row);
  };

  if (targetId) {
    try {
      const { data: existingRow, error: existingErr } = await supabaseAdmin
        .from("ad_bookmark_messages")
        .select("*")
        .eq("id", targetId)
        .maybeSingle();
      if (existingErr) {
        console.error("❌ Failed to fetch bookmark message before deletion:", existingErr);
        return {
          deleted: false,
          adId: targetAdId || null,
          advertiserEmail: targetEmail || null,
          message: targetMsg || null,
          remainingLatestAt: null,
          error: "Failed to load bookmark message before deletion",
        };
      }
      if (existingRow) {
        targetAdId = targetAdId || String((existingRow as any).ad_id || "").trim();
        targetEmail = targetEmail || normalizeEmail((existingRow as any).advertiser_email);
        targetMsg = targetMsg || String((existingRow as any).message || "").trim();
        addArchiveRow(existingRow as Record<string, any>);
      }
    } catch (err) {
      console.error("❌ Exception fetching bookmark message before deletion:", err);
      return {
        deleted: false,
        adId: targetAdId || null,
        advertiserEmail: targetEmail || null,
        message: targetMsg || null,
        remainingLatestAt: null,
        error: "Failed to load bookmark message before deletion",
      };
    }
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

  // Fetch all matching duplicate rows so every deleted row is archived before deletion
  let matchedDuplicateRows: Record<string, any>[] | null = null;
  if (targetAdId && targetEmail && targetMsg) {
    try {
      const dupQuery: any = supabaseAdmin
        .from("ad_bookmark_messages")
        .select("*")
        .eq("ad_id", targetAdId)
        .eq("advertiser_email", targetEmail)
        .eq("message", targetMsg);
      const boundedDupQuery =
        typeof dupQuery?.limit === "function" ? dupQuery.limit(500) : dupQuery;
      if (typeof boundedDupQuery?.then === "function") {
        const dupRes = await boundedDupQuery;
        if (dupRes?.error) {
          console.error("❌ Failed to fetch duplicate bookmark messages before deletion:", dupRes.error);
          return {
            deleted: false,
            adId: targetAdId || null,
            advertiserEmail: targetEmail || null,
            message: targetMsg || null,
            remainingLatestAt: null,
            error: "Failed to load duplicate bookmark messages before deletion",
          };
        }
        if (Array.isArray(dupRes?.data)) {
          matchedDuplicateRows = dupRes.data as Record<string, any>[];
          for (const row of matchedDuplicateRows) addArchiveRow(row);
        }
      }
    } catch (err) {
      console.error("❌ Exception fetching duplicate bookmark messages before deletion:", err);
      return {
        deleted: false,
        adId: targetAdId || null,
        advertiserEmail: targetEmail || null,
        message: targetMsg || null,
        remainingLatestAt: null,
        error: "Failed to load duplicate bookmark messages before deletion",
      };
    }
  }

  if (rowsToArchive.length > 0) {
    try {
      await params.archiveRows(rowsToArchive);
    } catch (err) {
      console.error("❌ Failed to archive bookmark message rows before deletion:", err);
      return {
        deleted: false,
        adId: targetAdId || null,
        advertiserEmail: targetEmail || null,
        message: targetMsg || null,
        remainingLatestAt: null,
        error: "Failed to archive bookmark message before deletion",
      };
    }
  }

  const archivedIds = Array.from(seenArchiveIds);
  const canSingleBatchDelete =
    Boolean(targetAdId && targetEmail && targetMsg) &&
    archivedIds.length > 0 &&
    (!targetId || seenArchiveIds.has(targetId));

  if (canSingleBatchDelete) {
    const delBuilder: any = supabaseAdmin.from("ad_bookmark_messages").delete();
    if (typeof delBuilder?.in === "function") {
      // Single atomic batch delete of ONLY the exact rows we fetched and archived
      const delBatchRes = await delBuilder.in("id", archivedIds);
      if (delBatchRes?.error) {
        console.error("❌ Failed to delete bookmark messages:", delBatchRes.error);
        return {
          deleted: false,
          adId: targetAdId || null,
          advertiserEmail: targetEmail || null,
          message: targetMsg || null,
          remainingLatestAt: null,
          error: "Failed to delete bookmark messages",
        };
      }
    } else {
      const delDupRes = await delBuilder
        .eq("ad_id", targetAdId)
        .eq("advertiser_email", targetEmail)
        .eq("message", targetMsg);
      if (delDupRes?.error) {
        console.error("❌ Failed to delete duplicate bookmark messages:", delDupRes.error);
        return {
          deleted: false,
          adId: targetAdId || null,
          advertiserEmail: targetEmail || null,
          message: targetMsg || null,
          remainingLatestAt: null,
          error: "Failed to delete duplicate bookmark messages",
        };
      }
    }
  } else {
    if (targetId) {
      const delByIdRes = await supabaseAdmin
        .from("ad_bookmark_messages")
        .delete()
        .eq("id", targetId);
      if (delByIdRes?.error) {
        console.error("❌ Failed to delete bookmark message by id:", delByIdRes.error);
        return {
          deleted: false,
          adId: targetAdId || null,
          advertiserEmail: targetEmail || null,
          message: targetMsg || null,
          remainingLatestAt: null,
          error: "Failed to delete bookmark message",
        };
      }
    }

    if (targetAdId && targetEmail && targetMsg) {
      const delBuilder: any = supabaseAdmin.from("ad_bookmark_messages").delete();
      let delDupRes: any;
      if (archivedIds.length > 0 && typeof delBuilder?.in === "function") {
        // Delete ONLY the exact rows we fetched and archived (1:1 bijection; never delete unarchived >500 overflow rows)
        delDupRes = await delBuilder.in("id", archivedIds);
      } else if (matchedDuplicateRows !== null && archivedIds.length === 0) {
        delDupRes = { error: null };
      } else {
        delDupRes = await delBuilder
          .eq("ad_id", targetAdId)
          .eq("advertiser_email", targetEmail)
          .eq("message", targetMsg);
      }
      if (delDupRes?.error) {
        console.error("❌ Failed to delete duplicate bookmark messages:", delDupRes.error);
        return {
          deleted: false,
          adId: targetAdId || null,
          advertiserEmail: targetEmail || null,
          message: targetMsg || null,
          remainingLatestAt: null,
          error: targetId
            ? "Primary bookmark message deleted, but failed to delete matching duplicate bookmark messages"
            : "Failed to delete duplicate bookmark messages",
        };
      }
    }
  }

  let remainingLatestAt: string | null = null;
  if (targetAdId) {
    const [{ data: latestRemaining }, remainingCountRes] = await Promise.all([
      supabaseAdmin
        .from("ad_bookmark_messages")
        .select("ad_id, advertiser_email, message, created_at")
        .eq("ad_id", targetAdId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle(),
      Promise.resolve(
        supabaseAdmin
          .from("ad_bookmark_messages")
          .select("id", { count: "exact", head: true })
          .eq("ad_id", targetAdId)
      ).catch(() => null),
    ]);

    const latestRow = latestRemaining as
      | { ad_id: string; advertiser_email?: string; message?: string; created_at?: string }
      | null;

    const hasExactRemainingCount =
      remainingCountRes &&
      !remainingCountRes.error &&
      typeof remainingCountRes.count === "number" &&
      Number.isFinite(remainingCountRes.count);

    const baseAdPatch: Record<string, any> = latestRow?.message
      ? {
          last_bookmark_message: latestRow.message,
          last_bookmark_message_at: latestRow.created_at || null,
        }
      : {
          last_bookmark_message: null,
          last_bookmark_message_at: null,
        };

    const adPatch: Record<string, any> = hasExactRemainingCount
      ? {
          ...baseAdPatch,
          reminder_sent_count: Math.max(0, Math.floor(remainingCountRes.count!)),
        }
      : baseAdPatch;

    const isMissingReminderCountCol = (err: unknown): boolean => {
      if (!err || typeof err !== "object") return false;
      const code = String((err as any)?.code || "");
      const msg = String((err as any)?.message || "").toLowerCase();
      return (
        msg.includes("reminder_sent_count") &&
        (code === "42703" || code === "PGRST204" || msg.includes("does not exist") || msg.includes("could not find"))
      );
    };

    const updateAdTableSafe = async (tableName: string) => {
      const first = await Promise.resolve(
        supabaseAdmin.from(tableName).update(adPatch).eq("id", targetAdId)
      );
      if (
        hasExactRemainingCount &&
        first &&
        typeof first === "object" &&
        isMissingReminderCountCol((first as any).error)
      ) {
        return await Promise.resolve(
          supabaseAdmin.from(tableName).update(baseAdPatch).eq("id", targetAdId)
        );
      }
      return first;
    };

    remainingLatestAt = latestRow?.created_at || null;

    const syncTasks: Promise<unknown>[] = [
      updateAdTableSafe("addsactive"),
      updateAdTableSafe("completed_ads"),
      updateAdTableSafe("adds"),
      updateAdTableSafe("addscompleted"),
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

    const syncResults = await Promise.allSettled(syncTasks);
    for (let i = 0; i < syncResults.length; i++) {
      const r = syncResults[i];
      if (r.status === "rejected") {
        console.error(
          `❌ Bookmark message sync task [${i}] rejected for ad ${targetAdId}:`,
          r.reason
        );
      } else if (r.value && typeof r.value === "object" && (r.value as any).error) {
        console.error(
          `❌ Bookmark message sync task [${i}] returned DB error for ad ${targetAdId}:`,
          (r.value as any).error
        );
      }
    }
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

export async function handleDeleteBookmarkMessageAction(params: {
  body: Record<string, any>;
  adminEmail: string;
  nowIso: string;
  req: NextRequest;
  archiveRows: ArchiveBookmarkRowsFn;
}): Promise<BookmarkMessagesHttpResult> {
  const { body, adminEmail, nowIso, req, archiveRows } = params;
  const messageId = body?.messageId || body?.id || null;
  const adId = body?.adId || body?.ad_id || null;
  const advertiserEmail = body?.advertiserEmail || body?.advertiser_email || null;
  const message = body?.message || null;
  const deleteReason =
    String(body?.reason || "").trim() ||
    "Your bookmark sales message was removed by moderation for violating platform policies.";

  if (!messageId && (!adId || !advertiserEmail || !message)) {
    return {
      status: 400,
      body: {
        error: "Missing messageId or exact message identifiers (adId, advertiserEmail, message).",
      },
      headers: NO_STORE_HEADERS,
    };
  }

  const deletedResult = await deleteBookmarkMessageAndSyncLatest({
    messageId,
    adId,
    advertiserEmail,
    message,
    archiveRows,
  });

  if (deletedResult.error) {
    return {
      status: 500,
      body: { error: deletedResult.error },
      headers: NO_STORE_HEADERS,
    };
  }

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

  return {
    status: 200,
    body: {
      success: true,
      message: "Bookmark sales message deleted.",
      adId: deletedResult.adId,
      notice: deleteNotice,
    },
    headers: NO_STORE_HEADERS,
  };
}

export async function handleSuspendBookmarkUserAction(params: {
  body: Record<string, any>;
  adminEmail: string;
  nowIso: string;
  req: NextRequest;
  archiveRows: ArchiveBookmarkRowsFn;
}): Promise<BookmarkMessagesHttpResult> {
  const { body, adminEmail, nowIso, req, archiveRows } = params;
  const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
  if (!targetEmail) {
    return { status: 400, body: { error: "Missing advertiserEmail" }, headers: NO_STORE_HEADERS };
  }
  if (isAdminEmail(targetEmail) || (await isProtectedAdminAccount(targetEmail))) {
    return {
      status: 403,
      body: { error: "Cannot restrict an administrator account." },
      headers: NO_STORE_HEADERS,
    };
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
    return {
      status: 500,
      body: { error: "Failed to suspend user bookmark privileges" },
      headers: NO_STORE_HEADERS,
    };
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
  let messageDeleteError: string | undefined;
  let resolvedAdId = body?.adId || body?.ad_id ? String(body?.adId || body?.ad_id).trim() : null;
  if (body?.alsoDeleteMessage === true) {
    const delRes = await deleteBookmarkMessageAndSyncLatest({
      messageId: body?.messageId || body?.id || null,
      adId: resolvedAdId,
      advertiserEmail: targetEmail,
      message: body?.message || null,
      archiveRows,
    });
    messageDeleted = delRes.deleted;
    messageDeleteError = delRes.error;
    if (delRes.error) {
      console.warn("⚠️ User suspended, but associated bookmark message delete failed:", delRes.error);
    }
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
      ...(messageDeleteError ? { messageDeleteError } : {}),
      notice: suspendNotice,
    },
    req,
  });

  return {
    status: 200,
    body: {
      success: true,
      message: `Bookmark privileges suspended for ${targetEmail} for ${days} day${days === 1 ? "" : "s"}.`,
      restrictedUntil,
      messageDeleted,
      ...(messageDeleteError ? { messageDeleteError } : {}),
      notice: suspendNotice,
    },
    headers: NO_STORE_HEADERS,
  };
}

export async function handlePermBanBookmarkUserAction(params: {
  body: Record<string, any>;
  adminEmail: string;
  nowIso: string;
  req: NextRequest;
  archiveRows: ArchiveBookmarkRowsFn;
}): Promise<BookmarkMessagesHttpResult> {
  const { body, adminEmail, nowIso, req, archiveRows } = params;
  const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
  if (!targetEmail) {
    return { status: 400, body: { error: "Missing advertiserEmail" }, headers: NO_STORE_HEADERS };
  }
  if (isAdminEmail(targetEmail) || (await isProtectedAdminAccount(targetEmail))) {
    return {
      status: 403,
      body: { error: "Cannot restrict an administrator account." },
      headers: NO_STORE_HEADERS,
    };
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
    return {
      status: 500,
      body: { error: "Failed to permanently ban user from bookmarks" },
      headers: NO_STORE_HEADERS,
    };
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
  let messageDeleteError: string | undefined;
  let resolvedAdId = body?.adId || body?.ad_id ? String(body?.adId || body?.ad_id).trim() : null;
  if (body?.alsoDeleteMessage === true) {
    const delRes = await deleteBookmarkMessageAndSyncLatest({
      messageId: body?.messageId || body?.id || null,
      adId: resolvedAdId,
      advertiserEmail: targetEmail,
      message: body?.message || null,
      archiveRows,
    });
    messageDeleted = delRes.deleted;
    messageDeleteError = delRes.error;
    if (delRes.error) {
      console.warn("⚠️ User permanently banned, but associated bookmark message delete failed:", delRes.error);
    }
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
      ...(messageDeleteError ? { messageDeleteError } : {}),
      notice: permBanNotice,
    },
    req,
  });

  return {
    status: 200,
    body: {
      success: true,
      message: `Bookmark privileges permanently banned for ${targetEmail}.`,
      restrictedUntil: PERM_BAN_UNTIL_ISO,
      messageDeleted,
      ...(messageDeleteError ? { messageDeleteError } : {}),
      notice: permBanNotice,
    },
    headers: NO_STORE_HEADERS,
  };
}

export async function handleLiftBookmarkRestrictionAction(params: {
  body: Record<string, any>;
  adminEmail: string;
  req: NextRequest;
}): Promise<BookmarkMessagesHttpResult> {
  const { body, adminEmail, req } = params;
  const targetEmail = normalizeEmail(body?.advertiserEmail || body?.email);
  if (!targetEmail) {
    return { status: 400, body: { error: "Missing advertiserEmail" }, headers: NO_STORE_HEADERS };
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
    return {
      status: 500,
      body: { error: "Failed to lift bookmark restriction" },
      headers: NO_STORE_HEADERS,
    };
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

  return {
    status: 200,
    body: {
      success: true,
      message: `Bookmark restriction lifted for ${targetEmail}.`,
    },
    headers: NO_STORE_HEADERS,
  };
}
