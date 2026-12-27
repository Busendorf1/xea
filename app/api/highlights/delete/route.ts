import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "@/lib/services/recoveryService";
import { invalidateAllHighlights, invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { evictHighlightMetaFromL1Cache } from "@/lib/utils/cache/evictionRegistry";
import redisConnection, { isRedisReady } from "@/lib/redis";

export const dynamic = "force-dynamic";

async function handleDeleteHighlight(req: NextRequest, explicitId?: string | null) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const { searchParams } = new URL(req.url);
    const id = explicitId || searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });
    }
    if (id.length > 128 || /[\s:]/.test(id)) {
      return NextResponse.json({ error: "Invalid Highlight ID" }, { status: 400 });
    }

    // Look up BOTH review queue ('news') and live ('newsactive') rows concurrently
    // so deleting a highlight with a pending edit never leaves an orphaned live row
    // or purges the live highlight's image file out from under it (matches Edge parity).
    const [{ data: item, error: newsLookupErr }, { data: activeItem, error: activeLookupErr }] = await Promise.all([
      supabaseAdmin.from("news").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("newsactive").select("*").eq("id", id).maybeSingle(),
    ]);

    if (newsLookupErr || activeLookupErr) {
      return NextResponse.json(
        { error: "Unable to verify highlight right now. Please try again." },
        { status: 500 }
      );
    }

    if (!item && !activeItem) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    const notOwned =
      (item && item.user_email?.toLowerCase().trim() !== emailLower) ||
      (activeItem && activeItem.user_email?.toLowerCase().trim() !== emailLower);
    if (notOwned) {
      return NextResponse.json({ error: "Forbidden: You do not own this highlight" }, { status: 403 });
    }

    const [draftArchivedBatchId, activeArchivedBatchId] = await Promise.all([
      item
        ? archiveRowsToRecoveryTrash({
            actionType: "user_delete_highlight",
            sourceTable: "news",
            rows: [item],
            deletedBy: `user:${emailLower}`,
            reason: activeItem
              ? "Publisher deleted highlight (pending edit)"
              : "Publisher deleted highlight draft",
          })
        : Promise.resolve(null),
      activeItem
        ? archiveRowsToRecoveryTrash({
            actionType: "user_delete_highlight",
            sourceTable: "newsactive",
            rows: [activeItem],
            deletedBy: `user:${emailLower}`,
            reason: "Publisher deleted active highlight",
          })
        : Promise.resolve(null),
    ]);

    const deleteTasks: PromiseLike<{ error?: any }>[] = [];
    if (item) deleteTasks.push(supabaseAdmin.from("news").delete().eq("id", id));
    if (activeItem) deleteTasks.push(supabaseAdmin.from("newsactive").delete().eq("id", id));
    const deleteResults = await Promise.all(deleteTasks);

    const rowDeleteErrors = deleteResults
      .map((r) => r?.error)
      .filter(Boolean);
    if (rowDeleteErrors.length > 0) {
      return NextResponse.json(
        { error: "Unable to delete highlight right now. Please try again." },
        { status: 500 }
      );
    }

    // Remove bidded_highlights only AFTER primary news/newsactive deletions succeed
    await Promise.resolve(
      supabaseAdmin.from("bidded_highlights").delete().eq("highlight_id", id)
    ).catch(() => {});

    // Keep storage objects intact when archived to recovery_trash so 30-day rollback never leaves broken media.
    const sameMediaUrl = Boolean(item?.image_url && activeItem?.image_url && item.image_url === activeItem.image_url);
    const anyArchivedForSharedUrl = Boolean(draftArchivedBatchId || activeArchivedBatchId);
    const purgeTasks: Promise<unknown>[] = [];
    if (item?.image_url && !(sameMediaUrl ? anyArchivedForSharedUrl : Boolean(draftArchivedBatchId))) {
      purgeTasks.push(purgeStorageMedia(item.image_url, "news", emailLower).catch(() => {}));
    }
    if (activeItem?.image_url && activeItem.image_url !== item?.image_url && !activeArchivedBatchId) {
      purgeTasks.push(purgeStorageMedia(activeItem.image_url, "news", emailLower).catch(() => {}));
    }

    evictHighlightMetaFromL1Cache(String(id));
    const cacheTasks: Promise<unknown>[] = [invalidateCachedUserCampaigns(emailLower)];
    if (activeItem) {
      cacheTasks.push(invalidateAllHighlights().catch(() => {}));
    }
    if (isRedisReady()) {
      cacheTasks.push(redisConnection.del(`hl:meta:${id}`).catch(() => {}));
      if (typeof (redisConnection as any).incr === "function") {
        cacheTasks.push(redisConnection.incr("admin:campaigns:version").catch(() => {}));
      }
    }
    await Promise.all([...purgeTasks, ...cacheTasks]);

    return NextResponse.json({
      success: true,
      message: activeItem ? "Highlight removed successfully" : "Highlight deleted successfully",
    });
  } catch (err: any) {
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  return handleDeleteHighlight(req);
}

export async function POST(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  let bodyId: string | null = searchParams.get("id");
  if (!bodyId) {
    try {
      const body = await req.json();
      bodyId = String(body?.id || body?.highlightId || "").trim() || null;
    } catch {}
  }
  return handleDeleteHighlight(req, bodyId);
}
