import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import {
  evictAdFromL1FeedCaches,
  invalidateAllHighlights,
  invalidateCachedProfile,
  invalidateCachedUserCampaigns,
} from "@/lib/utils/cache";
import type { PurgedStorageObjectRef } from "@/lib/utils/storageCleaner";
import { restoreStorageObjectsBatch, StorageRestoreResult } from "@/lib/utils/storageRecovery";

export interface RecoveryRelatedTableRows {
  table: string;
  rows: Record<string, any>[];
}

export interface ArchiveToTrashInput {
  actionType: string;
  sourceTable: string;
  rows: Record<string, any>[];
  batchId?: string;
  restoreMode?: "insert" | "update_fields";
  deletedBy?: string | null;
  reason?: string | null;
  extraStorageObjects?: PurgedStorageObjectRef[];
  relatedRowsBySourceId?: Record<string, RecoveryRelatedTableRows[]>;
}

export interface RecoveryRollbackOutcome {
  success: boolean;
  error?: string;
  restoredCount?: number;
  failedCount?: number;
  storageResults?: StorageRestoreResult[];
  batchId?: string;
  sourceTable?: string;
  sourceId?: string;
}

const AD_TABLES = new Set([
  "adds",
  "addsactive",
  "completed_ads",
  "addscompleted",
  "successful_ads",
  "unsuccessful_ads",
  "archived_ads",
]);
const HIGHLIGHT_TABLES = new Set(["news", "newsactive"]);

const BUCKET_ALIAS_MAP: Record<string, string> = {
  adds: "ad-media",
  avatars: "dp",
};

function normalizeBucketLocal(bucketName: string): string {
  const clean = String(bucketName || "").trim().toLowerCase();
  return BUCKET_ALIAS_MAP[clean] || bucketName.trim();
}

function extractStoragePathsLocal(
  mediaUrls: string | string[] | null | undefined,
  bucketName: string
): string[] {
  if (!mediaUrls) return [];
  const normalizedBucket = normalizeBucketLocal(bucketName);
  const urls = Array.isArray(mediaUrls) ? mediaUrls : String(mediaUrls).split(",");
  const paths: string[] = [];
  for (const url of urls) {
    if (typeof url !== "string") continue;
    const trimmed = url.trim();
    const marker = `/${normalizedBucket}/`;
    if (trimmed.includes(marker)) {
      const pathWithQuery = trimmed.split(marker).slice(1).join(marker);
      const cleanPath = pathWithQuery.split("?")[0];
      if (cleanPath) paths.push(decodeURIComponent(cleanPath));
    }
  }
  return Array.from(new Set(paths));
}

function dedupStorageRefs(refs: PurgedStorageObjectRef[]): PurgedStorageObjectRef[] {
  const out: PurgedStorageObjectRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const bucket = normalizeBucketLocal(String(ref?.bucket || ""));
    const path = String(ref?.path || "").trim().replace(/^\/+/, "");
    if (!bucket || !path) continue;
    const key = `${bucket}:${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ bucket, path });
  }
  return out;
}

export function extractStorageObjectsFromRow(
  sourceTable: string,
  row: Record<string, any> | null | undefined
): PurgedStorageObjectRef[] {
  if (!row || typeof row !== "object") return [];
  const out: PurgedStorageObjectRef[] = [];

  if (AD_TABLES.has(sourceTable)) {
    for (const p of extractStoragePathsLocal(row.ad_media, "ad-media")) {
      out.push({ bucket: "ad-media", path: p });
    }
    for (const p of extractStoragePathsLocal(row.ad_media_url, "ad-media")) {
      out.push({ bucket: "ad-media", path: p });
    }
  } else if (HIGHLIGHT_TABLES.has(sourceTable)) {
    for (const p of extractStoragePathsLocal(row.image_url, "news")) {
      out.push({ bucket: "news", path: p });
    }
  } else if (sourceTable === "users") {
    for (const p of extractStoragePathsLocal(row.profileImage, "dp")) {
      out.push({ bucket: "dp", path: p });
    }
  }

  return dedupStorageRefs(out);
}

function summarizeTrashTitle(sourceTable: string, row: Record<string, any>, sourceId: string): string {
  const raw =
    row.title ||
    row.subject ||
    row.ad_content ||
    row.content ||
    row.message ||
    row.username ||
    row.email ||
    row.user_email ||
    `${sourceTable}:${sourceId}`;
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 140) : `${sourceTable}:${sourceId}`;
}

function resolveUserEmail(row: Record<string, any>): string | null {
  const candidate =
    row.user_email || row.email || row.advertiser_email || row.reporter_email || null;
  const clean = String(candidate || "").trim().toLowerCase();
  return clean || null;
}

const PERMANENT_DELETION_ACTION_TYPES = new Set([
  "user_deactivate",
  "admin_delete_user",
  "account_deactivation",
  "account_deactivation_asset",
  "cron_dormancy_forfeiture",
  "report_ban_advertiser",
]);

/**
 * Captures pre-delete/pre-reset row snapshots and Storage object coordinates into
 * `public.recovery_trash` with a 30-day retention window (`expires_at = +30 days`).
 * Policy mandate: ALL user deactivations/deletions (self, 60d dormant, admin) are permanent
 * and NEVER written to `recovery_trash`.
 */
export async function archiveRowsToRecoveryTrash(
  input: ArchiveToTrashInput
): Promise<string | null> {
  if (
    input.sourceTable === "users" ||
    PERMANENT_DELETION_ACTION_TYPES.has(String(input.actionType || "").trim().toLowerCase())
  ) {
    return null;
  }
  try {
    const rows = Array.isArray(input.rows) ? input.rows.filter((r) => r && typeof r === "object") : [];
    if (rows.length === 0) return input.batchId || null;

    const batchId = input.batchId || crypto.randomUUID();
    const expiresAtIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const records = rows.map((row) => {
      const sourceId = String(
        row.id ?? row.source_ad_id ?? row.ad_id ?? row.email ?? row.user_email ?? crypto.randomUUID()
      ).trim();
      const rowStorage = extractStorageObjectsFromRow(input.sourceTable, row);
      const mergedStorage = dedupStorageRefs([
        ...rowStorage,
        ...(Array.isArray(input.extraStorageObjects) ? input.extraStorageObjects : []),
      ]);
      const related = input.relatedRowsBySourceId?.[sourceId] || [];

      return {
        batch_id: batchId,
        action_type: input.actionType,
        source_table: input.sourceTable,
        source_id: sourceId,
        user_email: resolveUserEmail(row),
        title: summarizeTrashTitle(input.sourceTable, row, sourceId),
        row_data: row,
        related_rows: related,
        storage_objects: mergedStorage,
        restore_mode: input.restoreMode || "insert",
        deleted_by: input.deletedBy || null,
        reason: input.reason || null,
        expires_at: expiresAtIso,
      };
    });

    for (let i = 0; i < records.length; i += 200) {
      const chunk = records.slice(i, i + 200);
      const { error } = await supabaseAdmin.from("recovery_trash").insert(chunk);
      if (error) {
        console.warn(
          `⚠️ recovery_trash archive warning (${input.sourceTable}/${input.actionType}):`,
          error.message
        );
        return null;
      }
    }
    return batchId;
  } catch (err: any) {
    console.warn("⚠️ recovery_trash archive exception:", err?.message || err);
    return null;
  }
}

async function bustCachesAfterRecovery(params: {
  sourceTables?: string[];
  userEmails?: string[];
  adIds?: string[];
}): Promise<void> {
  const tables = new Set(params.sourceTables || []);
  const emails = Array.from(
    new Set((params.userEmails || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))
  );
  const adIds = Array.from(new Set((params.adIds || []).map((id) => String(id || "").trim()).filter(Boolean)));

  evictAdFromL1FeedCaches();

  const tasks: Promise<unknown>[] = [
    scanDeletePattern("admin:*"),
  ];

  if (tables.has("news") || tables.has("newsactive")) {
    tasks.push(invalidateAllHighlights());
  }

  for (const email of emails) {
    tasks.push(invalidateCachedUserCampaigns(email));
    tasks.push(invalidateCachedProfile(email));
    if (isRedisReady()) {
      tasks.push(
        redisConnection.del(
          `deactivated:${email}`,
          `perm_banned:${email}`,
          `cache:user_exists:${email}`,
          `user:${email}`,
          `profile:${email}`
        )
      );
    }
  }

  if (isRedisReady()) {
    const adKeys: string[] = [];
    for (const id of adIds) {
      adKeys.push(`ad:detail:${id}`, `ad:public:status:${id}`);
    }
    if (adKeys.length > 0) {
      tasks.push(redisConnection.del(...adKeys));
    }
    tasks.push(
      redisConnection.del(
        "campaigns:shared_pool:v1",
        "attention:market_rates",
        "admin:overview:stats",
        "admin:overview:stats:v2"
      )
    );
  }

  await Promise.allSettled(tasks);
}

/**
 * 1-click rollback of a single specific recovery_trash item (DB row + related rows + Storage object versions).
 */
export async function rollbackRecoveryTrashItem(
  trashId: string,
  adminEmail: string
): Promise<RecoveryRollbackOutcome> {
  const cleanId = String(trashId || "").trim();
  if (!cleanId) {
    return { success: false, error: "Missing trashId" };
  }

  // Policy enforcement: permanently deleted/deactivated user accounts are never restorable
  const { data: preCheck } = await supabaseAdmin
    .from("recovery_trash")
    .select("source_table, action_type")
    .eq("id", cleanId)
    .maybeSingle();

  if (
    preCheck &&
    ((preCheck as any).source_table === "users" ||
      PERMANENT_DELETION_ACTION_TYPES.has(String((preCheck as any).action_type || "").toLowerCase()))
  ) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }

  try {
    if (typeof (supabaseAdmin as any).rpc === "function") {
      const { data, error } = await (supabaseAdmin as any).rpc("restore_recovery_trash_item", {
        p_trash_id: cleanId,
        p_admin_email: adminEmail.toLowerCase().trim(),
      });

      if (!error && data && typeof data === "object") {
        if (!data.success) {
          return { success: false, error: String(data.error || "Rollback failed") };
        }
        const storageRefs = Array.isArray(data.storageObjects)
          ? (data.storageObjects as PurgedStorageObjectRef[])
          : [];
        const storageResults = await restoreStorageObjectsBatch(storageRefs);
        await bustCachesAfterRecovery({
          sourceTables: data.sourceTable ? [String(data.sourceTable)] : [],
          userEmails: data.userEmail ? [String(data.userEmail)] : [],
          adIds:
            AD_TABLES.has(String(data.sourceTable || "")) && data.sourceId
              ? [String(data.sourceId)]
              : [],
        });

        return {
          success: true,
          restoredCount: 1,
          failedCount: 0,
          batchId: data.batchId ? String(data.batchId) : undefined,
          sourceTable: data.sourceTable ? String(data.sourceTable) : undefined,
          sourceId: data.sourceId ? String(data.sourceId) : undefined,
          storageResults,
        };
      }
    }
  } catch (err: any) {
    console.warn("⚠️ restore_recovery_trash_item RPC error, trying JS fallback:", err?.message || err);
  }

  // Fallback JS rollback if SQL RPC has not been pushed yet
  const { data: item, error: fetchErr } = await supabaseAdmin
    .from("recovery_trash")
    .select("*")
    .eq("id", cleanId)
    .maybeSingle();

  if (fetchErr || !item) {
    return { success: false, error: fetchErr?.message || "Recovery item not found" };
  }
  if ((item as any).restored_at) {
    return { success: false, error: "This item was already restored" };
  }

  const sourceTable = String((item as any).source_table || "");
  const actionType = String((item as any).action_type || "").toLowerCase();
  if (sourceTable === "users" || PERMANENT_DELETION_ACTION_TYPES.has(actionType)) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }

  const rowData = { ...((item as any).row_data || {}) };
  delete rowData._recovery_ledger_pseudonym;

  const sourceId = String((item as any).source_id || "");
  const userEmail = (item as any).user_email ? String((item as any).user_email).toLowerCase() : null;

  const { error: insErr } = await supabaseAdmin.from(sourceTable).upsert([rowData]);
  if (insErr) return { success: false, error: insErr.message };

  if (Array.isArray((item as any).related_rows)) {
    for (const rel of (item as any).related_rows as RecoveryRelatedTableRows[]) {
      if (rel?.table && Array.isArray(rel.rows) && rel.rows.length > 0) {
        await supabaseAdmin.from(rel.table).upsert(rel.rows).then(() => {}, () => {});
      }
    }
  }

  const storageRefs = Array.isArray((item as any).storage_objects)
    ? ((item as any).storage_objects as PurgedStorageObjectRef[])
    : [];
  const storageResults = await restoreStorageObjectsBatch(storageRefs);

  await supabaseAdmin
    .from("recovery_trash")
    .update({ restored_at: new Date().toISOString(), restored_by: adminEmail.toLowerCase().trim() })
    .eq("id", cleanId);

  await bustCachesAfterRecovery({
    sourceTables: [sourceTable],
    userEmails: userEmail ? [userEmail] : [],
    adIds: AD_TABLES.has(sourceTable) ? [sourceId] : [],
  });

  return {
    success: true,
    restoredCount: 1,
    failedCount: 0,
    batchId: String((item as any).batch_id || ""),
    sourceTable,
    sourceId,
    storageResults,
  };
}

/**
 * 1-click rollback of an entire `batch_id` (e.g., an entire cron sweep or account cascade).
 */
export async function rollbackRecoveryTrashBatch(
  batchId: string,
  adminEmail: string
): Promise<RecoveryRollbackOutcome> {
  const cleanBatchId = String(batchId || "").trim();
  if (!cleanBatchId) {
    return { success: false, error: "Missing batchId" };
  }

  // Policy enforcement: permanently deleted/deactivated user accounts are never restorable
  const { data: batchPreCheck } = await supabaseAdmin
    .from("recovery_trash")
    .select("source_table, action_type")
    .eq("batch_id", cleanBatchId)
    .is("restored_at", null)
    .limit(500);

  if (
    Array.isArray(batchPreCheck) &&
    batchPreCheck.some(
      (row: any) =>
        row?.source_table === "users" ||
        PERMANENT_DELETION_ACTION_TYPES.has(String(row?.action_type || "").toLowerCase())
    )
  ) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }

  try {
    if (typeof (supabaseAdmin as any).rpc === "function") {
      const { data, error } = await (supabaseAdmin as any).rpc("restore_recovery_trash_batch", {
        p_batch_id: cleanBatchId,
        p_admin_email: adminEmail.toLowerCase().trim(),
      });

      if (!error && data && typeof data === "object") {
        if (!data.success && Number(data.restoredCount || 0) === 0) {
          return {
            success: false,
            error: "No pending recoverable items remain in this batch.",
          };
        }
        const storageRefs = Array.isArray(data.storageObjects)
          ? (data.storageObjects as PurgedStorageObjectRef[])
          : [];
        const storageResults = await restoreStorageObjectsBatch(storageRefs);
        await bustCachesAfterRecovery({
          sourceTables: Array.isArray(data.sourceTables) ? data.sourceTables : [],
          userEmails: Array.isArray(data.userEmails) ? data.userEmails : [],
          adIds: Array.isArray(data.adIds) ? data.adIds : [],
        });

        return {
          success: true,
          batchId: cleanBatchId,
          restoredCount: Number(data.restoredCount || 0),
          failedCount: Number(data.failedCount || 0),
          storageResults,
        };
      }
    }
  } catch (err: any) {
    console.warn("⚠️ restore_recovery_trash_batch RPC error, falling back:", err?.message || err);
  }

  const { data: items, error: listErr } = await supabaseAdmin
    .from("recovery_trash")
    .select("id, source_table")
    .eq("batch_id", cleanBatchId)
    .is("restored_at", null)
    .order("deleted_at", { ascending: true })
    .limit(500);

  if (listErr || !Array.isArray(items) || items.length === 0) {
    return { success: false, error: "No pending recoverable items remain in this batch." };
  }

  let restoredCount = 0;
  let failedCount = 0;
  const storageResults: StorageRestoreResult[] = [];
  for (const row of items) {
    const res = await rollbackRecoveryTrashItem(String((row as any).id), adminEmail);
    if (res.success) {
      restoredCount++;
      if (Array.isArray(res.storageResults)) {
        storageResults.push(...res.storageResults);
      }
    } else {
      failedCount++;
    }
  }

  return {
    success: restoredCount > 0,
    batchId: cleanBatchId,
    restoredCount,
    failedCount,
    storageResults,
    error: restoredCount === 0 ? "Failed to restore batch items." : undefined,
  };
}

export interface RecoveryPurgeResult {
  purgedCount: number;
  partitionsDropped: number;
  hasMore: boolean;
}

/**
 * Permanently deletes recovery_trash records whose 30-day retention window has expired.
 * Uses O(1) weekly partition drops + bounded SKIP LOCKED multi-batch draining on
 * the unconditional (expires_at, deleted_at, id) index for 500M+ scale.
 */
export async function purgeExpiredRecoveryTrash(
  limit: number = 2000,
  maxBatches: number = 10
): Promise<RecoveryPurgeResult> {
  const safeLimit = Math.max(100, Math.min(5000, Math.floor(limit)));
  const safeMaxBatches = Math.max(1, Math.min(25, Math.floor(maxBatches)));

  try {
    if (typeof (supabaseAdmin as any).rpc === "function") {
      const { data, error } = await (supabaseAdmin as any).rpc("purge_expired_recovery_trash", {
        p_limit: safeLimit,
        p_max_batches: safeMaxBatches,
      });
      if (!error && data && typeof data === "object") {
        return {
          purgedCount: Math.max(0, Number((data as any).rowsDeleted ?? (data as any).purgedCount ?? 0)),
          partitionsDropped: Math.max(0, Number((data as any).partitionsDropped ?? 0)),
          hasMore: Boolean((data as any).hasMore),
        };
      }
      if (!error && typeof data === "number") {
        return {
          purgedCount: Math.max(0, data),
          partitionsDropped: 0,
          hasMore: data >= safeLimit,
        };
      }
    }
  } catch {}

  let totalDeleted = 0;
  let hasMore = false;
  try {
    const nowIso = new Date().toISOString();
    for (let batch = 0; batch < safeMaxBatches; batch++) {
      const { data: doomed } = await supabaseAdmin
        .from("recovery_trash")
        .select("id")
        .lt("expires_at", nowIso)
        .order("expires_at", { ascending: true })
        .limit(safeLimit);

      const ids = (Array.isArray(doomed) ? doomed : []).map((r: any) => r?.id).filter(Boolean);
      if (ids.length === 0) break;

      const { error } = await supabaseAdmin.from("recovery_trash").delete().in("id", ids);
      if (error) break;

      totalDeleted += ids.length;
      if (ids.length < safeLimit) break;
    }

    const { data: remaining } = await supabaseAdmin
      .from("recovery_trash")
      .select("id")
      .lt("expires_at", nowIso)
      .limit(1);
    hasMore = Array.isArray(remaining) && remaining.length > 0;
  } catch {}

  return {
    purgedCount: totalDeleted,
    partitionsDropped: 0,
    hasMore,
  };
}
