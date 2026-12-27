import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  purgeExpiredRecoveryTrash,
  rollbackRecoveryTrashBatch,
  rollbackRecoveryTrashItem,
} from "@/lib/services/recoveryService";
import {
  isValidStorageVersionId,
  listStorageObjectVersions,
  resolveAllowedVersionedBucket,
  restoreStorageObjectVersion,
  sanitizeStorageObjectPath,
} from "@/lib/utils/storageRecovery";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;
const MAX_PAGE = 1000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const ACTION_GROUP_TYPES: Record<string, string[]> = {
  cron_expiry: [
    "cron_expired_completed_ad",
    "cron_expired_approved_ad",
    "cron_expired_highlight",
    "cron_expired_approved_highlight",
    "live_expired_highlight",
    "cron_resolved_ticket",
    "cron_expired_notification",
    "cron_expired_announcement",
  ],
  dormancy: ["cron_dormancy_forfeiture", "cron_inactivity_reset"],
  user_cancel: ["user_cancel_ad", "user_delete_highlight", "mobile_user_cancel_ad", "mobile_user_delete_highlight"],
  deactivation: ["account_deactivation", "account_deactivation_asset", "user_deactivate", "admin_delete_user"],
  admin_delete: [
    "admin_delete_ad",
    "admin_delete_highlight",
    "admin_delete_ticket",
    "admin_delete_insight",
    "admin_delete_bookmark_msg",
  ],
  reports: ["report_deactivate_ad", "report_ban_advertiser"],
};

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

import { requireAdminAccess } from "@/lib/security/adminRbac";
import { checkRateLimit } from "@/lib/edgeRateLimit";

// GET /api/admin/recovery
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "recovery:manage");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const mode = searchParams.get("mode");
    const fresh = searchParams.get("fresh") === "true";
    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    if (mode === "storage_versions") {
      const rawBucket = String(searchParams.get("bucket") || "").trim();
      const rawPath = String(searchParams.get("path") || "").trim();
      if (!rawBucket || !rawPath) {
        return NextResponse.json(
          { error: "Missing bucket or path" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const bucket = resolveAllowedVersionedBucket(rawBucket);
      if (!bucket) {
        return NextResponse.json(
          { error: "Invalid or disallowed storage bucket" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const objectPath = sanitizeStorageObjectPath(rawPath);
      if (!objectPath) {
        return NextResponse.json(
          { error: "Invalid or unsafe storage object path" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const versions = await listStorageObjectVersions(bucket, objectPath);
      return NextResponse.json({ bucket, path: objectPath, versions }, { headers: NO_STORE_HEADERS });
    }

    if (mode === "detail") {
      const id = String(searchParams.get("id") || "").trim();
      if (!id || !UUID_REGEX.test(id)) {
        return NextResponse.json(
          { error: "A valid UUID recovery item id is required" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const { data: item, error } = await dbClient
        .from("recovery_trash")
        .select("*")
        .eq("id", id)
        .maybeSingle();

      if (error || !item) {
        return NextResponse.json(
          { error: error?.message || "Recovery item not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      return NextResponse.json({ item }, { headers: NO_STORE_HEADERS });
    }

    const page = Math.min(MAX_PAGE, Math.max(0, parseSafeInt(searchParams.get("page"), 0)));
    const status = String(searchParams.get("status") || "pending").trim();
    const actionGroup = String(searchParams.get("actionGroup") || "all").trim();
    const sourceTable = String(searchParams.get("sourceTable") || "all").trim();
    const search = String(searchParams.get("search") || "").trim();

    let query = dbClient
      .from("recovery_trash")
      .select(
        "id, batch_id, action_type, source_table, source_id, user_email, title, storage_objects, restore_mode, deleted_by, reason, deleted_at, expires_at, restored_at, restored_by"
      );

    if (status === "pending") {
      query = query.is("restored_at", null);
    } else if (status === "restored") {
      query = query.not("restored_at", "is", null);
    }

    if (actionGroup !== "all" && ACTION_GROUP_TYPES[actionGroup]) {
      query = query.in("action_type", ACTION_GROUP_TYPES[actionGroup]);
    }

    if (sourceTable && sourceTable !== "all") {
      query = query.eq("source_table", sourceTable);
    }

    if (search) {
      if (UUID_REGEX.test(search)) {
        query = query.or(`id.eq.${search},batch_id.eq.${search},source_id.eq.${search}`);
      } else if (search.includes("@")) {
        query = query.eq("user_email", search.toLowerCase());
      } else {
        query = query.eq("source_id", search);
      }
    }

    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE; // fetch PAGE_SIZE + 1 rows to compute hasMore without COUNT(*)
    const { data, error } = await query
      .order("deleted_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to);

    if (error) {
      console.error("❌ Error listing recovery_trash:", error);
      return NextResponse.json(
        { error: "Failed to load 30-day recovery trash" },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const rows = Array.isArray(data) ? data : [];
    const hasMore = rows.length > PAGE_SIZE;
    const items = rows.slice(0, PAGE_SIZE);

    return NextResponse.json(
      { items, hasMore, page, pageSize: PAGE_SIZE },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("❌ Exception in GET /api/admin/recovery:", err);
    return NextResponse.json(
      { error: "Failed to load recovery records" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

// POST /api/admin/recovery
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "recovery:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const adminEmail = String(admin.email || "").toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifierPrefix: "admin_recovery_post",
      identifier: adminEmail,
    });
    if (!rl.allowed) {
      return (
        rl.response ||
        NextResponse.json(
          { error: "Too many recovery requests. Please wait a moment." },
          { status: 429, headers: NO_STORE_HEADERS }
        )
      );
    }
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").trim();

    if (action === "rollback_item") {
      const trashId = String(body?.trashId || body?.id || "").trim();
      if (!trashId || !UUID_REGEX.test(trashId)) {
        return NextResponse.json(
          { error: "A valid UUID trashId is required" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const result = await rollbackRecoveryTrashItem(trashId, adminEmail);
      if (!result.success) {
        return NextResponse.json(
          { error: result.error || "Failed to rollback item" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "rollback_recovery_item",
        targetId: trashId,
        targetType: result.sourceTable || "recovery_trash",
        reason: `1-click rollback of ${result.sourceTable || "record"} (${result.sourceId || trashId})`,
        newState: result as Record<string, any>,
        req,
      });

      return NextResponse.json(
        {
          ...result,
          success: true,
          message: `Restored ${result.sourceTable || "item"} (${result.sourceId || trashId}).`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "rollback_batch") {
      const batchId = String(body?.batchId || "").trim();
      if (!batchId || !UUID_REGEX.test(batchId)) {
        return NextResponse.json(
          { error: "A valid UUID batchId is required" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const result = await rollbackRecoveryTrashBatch(batchId, adminEmail);
      if (!result.success) {
        return NextResponse.json(
          { error: result.error || "Failed to rollback batch" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "rollback_recovery_batch",
        targetId: batchId,
        targetType: "recovery_trash_batch",
        reason: `1-click batch rollback (${result.restoredCount || 0} item(s) restored)`,
        newState: result as Record<string, any>,
        req,
      });

      return NextResponse.json(
        {
          ...result,
          success: true,
          message: `Restored ${result.restoredCount || 0} item(s) from batch ${batchId.slice(0, 8)}...`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "restore_storage_file") {
      const rawBucket = String(body?.bucket || "").trim();
      const rawPath = String(body?.path || "").trim();
      const rawVersionId = body?.versionId !== undefined && body?.versionId !== null
        ? String(body.versionId).trim()
        : "";
      if (!rawBucket || !rawPath) {
        return NextResponse.json(
          { error: "Missing bucket or path" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const bucket = resolveAllowedVersionedBucket(rawBucket);
      if (!bucket) {
        return NextResponse.json(
          { error: "Invalid or disallowed storage bucket" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const objectPath = sanitizeStorageObjectPath(rawPath);
      if (!objectPath) {
        return NextResponse.json(
          { error: "Invalid or unsafe storage object path" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (rawVersionId && !isValidStorageVersionId(rawVersionId)) {
        return NextResponse.json(
          { error: "Invalid versionId format" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const versionId = rawVersionId || null;

      const storageRes = await restoreStorageObjectVersion(bucket, objectPath, versionId);
      if (!storageRes.restored) {
        return NextResponse.json(
          { error: storageRes.error || "Failed to restore storage object" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "restore_storage_object",
        targetId: `${bucket}/${objectPath}`,
        targetType: "storage_object",
        reason: `Restored storage object version ${storageRes.restoredVersionId || "latest"}`,
        newState: storageRes as Record<string, any>,
        req,
      });

      return NextResponse.json(
        {
          success: true,
          message: `Restored ${bucket}/${objectPath}.`,
          storageResult: storageRes,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "purge_expired") {
      const { purgedCount, partitionsDropped, hasMore } = await purgeExpiredRecoveryTrash(2000, 10);
      await recordAdminAuditTrail({
        adminEmail,
        action: "purge_expired_recovery_trash",
        targetId: "recovery_trash",
        targetType: "recovery_trash",
        reason: `Manual purge of expired >30d records (${partitionsDropped} partition(s), ${purgedCount} row(s), hasMore=${hasMore})`,
        newState: { purgedCount, partitionsDropped, hasMore },
        req,
      });

      const partSummary =
        partitionsDropped > 0 ? `${partitionsDropped} partition(s) dropped, ` : "";
      const moreNote = hasMore ? " More expired records remain — run again or let daily cron finish." : "";

      return NextResponse.json(
        {
          success: true,
          message: `Permanently purged ${partSummary}${purgedCount} expired recovery record(s).${moreNote}`,
          purgedCount,
          partitionsDropped,
          hasMore,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid action" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("❌ Exception in POST /api/admin/recovery:", err);
    return NextResponse.json(
      { error: "Recovery operation failed" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
