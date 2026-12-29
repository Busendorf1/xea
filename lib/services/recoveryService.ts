import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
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
  hasMore?: boolean;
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

const ALLOWED_RECOVERY_TABLES = new Set([
  "adds",
  "addsactive",
  "completed_ads",
  "addscompleted",
  "news",
  "newsactive",
  "users",
  "help_tickets",
  "help_ticket_events",
  "notifications",
  "global_announcements",
  "read_announcements",
  "bidded_ads",
  "bidded_highlights",
  "ad_reports",
  "ad_bookmarks",
  "ad_bookmark_messages",
  "ad_bookmark_latest",
  "successful_ads",
  "unsuccessful_ads",
  "archived_ads",
  "referrals",
  "blocked_ads",
  "blocked_advertisers",
  "completed_ads_ratings",
  "forfeited_balances",
  "newsletter_subscribers",
  "affiliate_yield_shards",
  "ad_impressions",
]);

function isMissingRpcError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  return code === "42883" || code === "PGRST202";
}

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

  const tasks: Promise<unknown>[] = [];

  if (tables.has("news") || tables.has("newsactive")) {
    tasks.push(invalidateAllHighlights());
  }

  if (tables.has("help_tickets") || tables.has("help_ticket_events")) {
    tasks.push(
      import("@/lib/helpcenter/cache").then(
        ({ invalidateAdminHelpTicketCaches, invalidateUserHelpTicketCache }) =>
          Promise.allSettled([
            invalidateAdminHelpTicketCaches(),
            ...emails.map((email) => invalidateUserHelpTicketCache(email)),
          ])
      )
    );
  }

  const delSingleKey = (key: string): Promise<unknown> =>
    Promise.resolve().then(() => redisConnection.del(key));

  for (const email of emails) {
    tasks.push(invalidateCachedUserCampaigns(email));
    tasks.push(invalidateCachedProfile(email));
    if (isRedisReady() && typeof (redisConnection as any).del === "function") {
      for (const k of [
        `deactivated:${email}`,
        `perm_banned:${email}`,
        `cache:user_exists:${email}`,
        `user:${email}`,
        `profile:${email}`,
      ]) {
        tasks.push(delSingleKey(k));
      }
    }
  }

  if (isRedisReady()) {
    if (typeof (redisConnection as any).del === "function") {
      for (const id of adIds) {
        tasks.push(delSingleKey(`ad:detail:${id}`), delSingleKey(`ad:public:status:${id}`));
      }
      for (const k of [
        "campaigns:shared_pool:v1",
        "attention:market_rates",
        "admin:overview:stats",
        "admin:overview:stats:v2",
        "admin:dual_auth:summary",
        "admin:reconciliation:metrics_cache",
        "admin:reconciliation:treasury_and_summary",
      ]) {
        tasks.push(delSingleKey(k));
      }
    }
    if (typeof (redisConnection as any).incr === "function") {
      tasks.push(
        Promise.resolve().then(() => redisConnection.incr("admin:campaigns:version")),
        Promise.resolve().then(() => redisConnection.incr("admin:lists:version")),
        Promise.resolve().then(() => redisConnection.incr("admin:dual_auth:ver"))
      );
    }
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
  const { data: preCheck, error: preCheckErr } = await supabaseAdmin
    .from("recovery_trash")
    .select("source_table, action_type, restore_mode")
    .eq("id", cleanId)
    .maybeSingle();

  if (preCheckErr) {
    console.error("❌ recovery_trash item preCheck failed (failing closed):", preCheckErr);
    return {
      success: false,
      error: "Unable to verify recovery item policy status. Please try again.",
    };
  }

  if (
    preCheck &&
    (((preCheck as any).source_table === "users" &&
      String((preCheck as any).restore_mode || "insert") !== "update_fields") ||
      PERMANENT_DELETION_ACTION_TYPES.has(String((preCheck as any).action_type || "").toLowerCase()))
  ) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }

  let rpcMissing = typeof (supabaseAdmin as any).rpc !== "function";
  if (!rpcMissing) {
    let rpcResultData: any = null;
    try {
      const { data, error } = await (supabaseAdmin as any).rpc("restore_recovery_trash_item", {
        p_trash_id: cleanId,
        p_admin_email: adminEmail.toLowerCase().trim(),
      });

      if (!error && data && typeof data === "object") {
        if (!data.success) {
          return { success: false, error: String(data.error || "Rollback failed") };
        }
        rpcResultData = data;
      } else if (error && isMissingRpcError(error)) {
        rpcMissing = true;
      } else {
        return {
          success: false,
          error: error?.message || "Rollback RPC failed",
        };
      }
    } catch (err: any) {
      if (isMissingRpcError(err)) {
        rpcMissing = true;
      } else {
        console.error("❌ restore_recovery_trash_item RPC exception:", err?.message || err);
        return {
          success: false,
          error: err?.message || "Rollback RPC failed",
        };
      }
    }

    if (rpcResultData) {
      const storageRefs = Array.isArray(rpcResultData.storageObjects)
        ? (rpcResultData.storageObjects as PurgedStorageObjectRef[])
        : [];
      const storageResults = await restoreStorageObjectsBatch(storageRefs);
      await bustCachesAfterRecovery({
        sourceTables: rpcResultData.sourceTable ? [String(rpcResultData.sourceTable)] : [],
        userEmails: rpcResultData.userEmail ? [String(rpcResultData.userEmail)] : [],
        adIds:
          AD_TABLES.has(String(rpcResultData.sourceTable || "")) && rpcResultData.sourceId
            ? [String(rpcResultData.sourceId)]
            : [],
      });

      return {
        success: true,
        restoredCount: 1,
        failedCount: 0,
        batchId: rpcResultData.batchId ? String(rpcResultData.batchId) : undefined,
        sourceTable: rpcResultData.sourceTable ? String(rpcResultData.sourceTable) : undefined,
        sourceId: rpcResultData.sourceId ? String(rpcResultData.sourceId) : undefined,
        storageResults,
      };
    }
  }

  // Fallback JS rollback strictly when SQL RPC is not yet deployed (42883 / PGRST202)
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
  const restoreMode = String((item as any).restore_mode || "insert");
  if (
    PERMANENT_DELETION_ACTION_TYPES.has(actionType) ||
    (sourceTable === "users" && restoreMode !== "update_fields")
  ) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }
  if (!ALLOWED_RECOVERY_TABLES.has(sourceTable)) {
    return {
      success: false,
      error: `Unsupported source_table for recovery: ${sourceTable}`,
    };
  }

  const rowData = { ...((item as any).row_data || {}) };
  delete rowData._recovery_ledger_pseudonym;

  const sourceId = String((item as any).source_id || "");
  const userEmail = String(
    (item as any).user_email || rowData.email || rowData.user_email || ""
  )
    .toLowerCase()
    .trim() || null;

  // Enforce active deactivated_users & RESOLVED forfeiture checks (fail closed on DB errors).
  // Rows with rejoined_at IS NOT NULL (non-permanent-ban) are kept solely for AML linkage.
  if (userEmail) {
    const { isMissingTombstoneColumnError, isTombstoneRowActive } = await import(
      "@/lib/security/deactivatedTombstone"
    );
    let deactRes: any = await supabaseAdmin
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", userEmail)
      .maybeSingle();
    if (deactRes?.error && isMissingTombstoneColumnError(deactRes.error, "rejoined_at")) {
      deactRes = await supabaseAdmin
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", userEmail)
        .maybeSingle();
    }
    if (deactRes?.error) {
      return {
        success: false,
        error: `Unable to verify deactivation status: ${deactRes.error.message}`,
      };
    }
    if (deactRes?.data && isTombstoneRowActive(deactRes.data)) {
      return {
        success: false,
        error: "Cannot restore records for a permanently deleted account.",
      };
    }

    const { data: resolvedForfeitures, error: forfeitErr } = await supabaseAdmin
      .from("forfeited_balances")
      .select("id")
      .eq("user_email", userEmail)
      .eq("status", "RESOLVED")
      .limit(1);
    if (forfeitErr) {
      return {
        success: false,
        error: `Unable to verify forfeiture status: ${forfeitErr.message}`,
      };
    }
    if (Array.isArray(resolvedForfeitures) && resolvedForfeitures.length > 0 && sourceTable === "users") {
      delete rowData.balance;
    }
  }

  // Validate related_rows table allowlist BEFORE mutating anything
  const relatedList: RecoveryRelatedTableRows[] = Array.isArray((item as any).related_rows)
    ? ((item as any).related_rows as RecoveryRelatedTableRows[])
    : [];
  for (const rel of relatedList) {
    if (!rel?.table || !ALLOWED_RECOVERY_TABLES.has(rel.table) || rel.table === "users") {
      return {
        success: false,
        error: `Unsupported or disallowed related_rows table: ${String(rel?.table || "")}`,
      };
    }
  }

  const cleanAdminEmail = adminEmail.toLowerCase().trim();
  const { data: claimedTrashRow, error: claimErr } = await supabaseAdmin
    .from("recovery_trash")
    .update({ restored_at: new Date().toISOString(), restored_by: cleanAdminEmail })
    .eq("id", cleanId)
    .is("restored_at", null)
    .select("id")
    .maybeSingle();

  if (claimErr) {
    return { success: false, error: claimErr.message };
  }
  if (!claimedTrashRow) {
    return { success: false, error: "This item was already restored" };
  }

  let primaryRestored = false;
  const releaseClaim = async () => {
    if (primaryRestored) {
      console.error(
        `❌ recovery_trash claim NOT released for ${cleanId} because primary table ${sourceTable} was already restored (prevents double-restore).`
      );
      return;
    }
    await supabaseAdmin
      .from("recovery_trash")
      .update({ restored_at: null, restored_by: null })
      .eq("id", cleanId)
      .eq("restored_by", cleanAdminEmail)
      .then(() => {}, () => {});
  };

  if (sourceTable === "users" && restoreMode === "update_fields") {
    const safeUpdate: Record<string, any> = {};
    for (const k of [
      "monetized",
      "monetized_at",
      "monetization_clicks",
      "atw_tier",
      "attention_worth_score",
      "balance",
      "ad_account_status",
      "ad_ban_until",
      "ad_ban_reason",
    ]) {
      if (Object.prototype.hasOwnProperty.call(rowData, k)) {
        safeUpdate[k] = rowData[k];
      }
    }
    if (Object.keys(safeUpdate).length === 0) {
      await releaseClaim();
      return { success: false, error: "No restorable fields present in recovery snapshot" };
    }
    const { error: updErr } = await supabaseAdmin
      .from("users")
      .update(safeUpdate)
      .eq("id", sourceId);
    if (updErr) {
      await releaseClaim();
      return { success: false, error: updErr.message };
    }
    primaryRestored = true;
  } else {
    const { error: insErr } = await supabaseAdmin.from(sourceTable).upsert([rowData]);
    if (insErr) {
      await releaseClaim();
      return { success: false, error: insErr.message };
    }
    primaryRestored = true;
  }

  for (const rel of relatedList) {
    if (Array.isArray(rel.rows) && rel.rows.length > 0) {
      const RELATED_UPSERT_CHUNK = 500;
      for (let i = 0; i < rel.rows.length; i += RELATED_UPSERT_CHUNK) {
        const chunk = rel.rows.slice(i, i + RELATED_UPSERT_CHUNK);
        const { error: relErr } = await supabaseAdmin.from(rel.table).upsert(chunk);
        if (relErr) {
          console.error(
            `❌ Primary row ${sourceTable}:${sourceId} restored, but related table ${rel.table} upsert failed (keeping trash claim closed):`,
            relErr
          );
          return {
            success: false,
            error: `Primary record restored, but failed to restore related rows in ${rel.table}: ${relErr.message}`,
          };
        }
      }
    }
  }

  const storageRefs = Array.isArray((item as any).storage_objects)
    ? ((item as any).storage_objects as PurgedStorageObjectRef[])
    : [];
  const storageResults = await restoreStorageObjectsBatch(storageRefs);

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
  const { data: batchPreCheck, error: batchPreCheckErr } = await supabaseAdmin
    .from("recovery_trash")
    .select("source_table, action_type, restore_mode")
    .eq("batch_id", cleanBatchId)
    .is("restored_at", null)
    .limit(500);

  if (batchPreCheckErr) {
    console.error("❌ recovery_trash batchPreCheck failed (failing closed):", batchPreCheckErr);
    return {
      success: false,
      error: "Unable to verify batch recovery policy status. Please try again.",
    };
  }

  if (
    Array.isArray(batchPreCheck) &&
    batchPreCheck.some(
      (row: any) =>
        (row?.source_table === "users" && String(row?.restore_mode || "insert") !== "update_fields") ||
        PERMANENT_DELETION_ACTION_TYPES.has(String(row?.action_type || "").toLowerCase())
    )
  ) {
    return {
      success: false,
      error: "Permanent account deletions cannot be restored or un-pseudonymised.",
    };
  }

  let rpcMissing = typeof (supabaseAdmin as any).rpc !== "function";
  if (!rpcMissing) {
    let rpcBatchData: any = null;
    try {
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
        rpcBatchData = data;
      } else if (error && isMissingRpcError(error)) {
        rpcMissing = true;
      } else {
        return {
          success: false,
          error: error?.message || "Batch rollback RPC failed",
        };
      }
    } catch (err: any) {
      if (isMissingRpcError(err)) {
        rpcMissing = true;
      } else {
        console.error("❌ restore_recovery_trash_batch RPC exception:", err?.message || err);
        return {
          success: false,
          error: err?.message || "Batch rollback RPC failed",
        };
      }
    }

    if (rpcBatchData) {
      const storageRefs = Array.isArray(rpcBatchData.storageObjects)
        ? (rpcBatchData.storageObjects as PurgedStorageObjectRef[])
        : [];
      const storageResults = await restoreStorageObjectsBatch(storageRefs);
      await bustCachesAfterRecovery({
        sourceTables: Array.isArray(rpcBatchData.sourceTables) ? rpcBatchData.sourceTables : [],
        userEmails: Array.isArray(rpcBatchData.userEmails) ? rpcBatchData.userEmails : [],
        adIds: Array.isArray(rpcBatchData.adIds) ? rpcBatchData.adIds : [],
      });

      return {
        success: true,
        batchId: cleanBatchId,
        restoredCount: Number(rpcBatchData.restoredCount || 0),
        failedCount: Number(rpcBatchData.failedCount || 0),
        storageResults,
      };
    }
  }

  const { data: rawItems, error: listErr } = await supabaseAdmin
    .from("recovery_trash")
    .select("id, source_table")
    .eq("batch_id", cleanBatchId)
    .is("restored_at", null)
    .order("deleted_at", { ascending: true })
    .limit(501);

  if (listErr || !Array.isArray(rawItems) || rawItems.length === 0) {
    return { success: false, error: "No pending recoverable items remain in this batch." };
  }

  const hasMore = rawItems.length > 500;
  const items = hasMore ? rawItems.slice(0, 500) : rawItems;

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
    hasMore,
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

  let rpcMissing = typeof (supabaseAdmin as any).rpc !== "function";
  if (!rpcMissing) {
    try {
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
      if (error && isMissingRpcError(error)) {
        rpcMissing = true;
      } else {
        console.error("❌ purge_expired_recovery_trash RPC failed:", error?.message || error);
        return { purgedCount: 0, partitionsDropped: 0, hasMore: true };
      }
    } catch (err: any) {
      if (isMissingRpcError(err)) {
        rpcMissing = true;
      } else {
        console.error("❌ purge_expired_recovery_trash RPC exception:", err?.message || err);
        return { purgedCount: 0, partitionsDropped: 0, hasMore: true };
      }
    }
  }

  let totalDeleted = 0;
  let hasMore = false;
  let purgeErrored = false;
  try {
    const nowIso = new Date().toISOString();
    for (let batch = 0; batch < safeMaxBatches; batch++) {
      const { data: doomed, error: selErr } = await supabaseAdmin
        .from("recovery_trash")
        .select("id")
        .lt("expires_at", nowIso)
        .order("expires_at", { ascending: true })
        .limit(safeLimit);

      if (selErr) {
        purgeErrored = true;
        console.error("❌ purgeExpiredRecoveryTrash fallback select failed:", selErr);
        break;
      }

      const ids = (Array.isArray(doomed) ? doomed : []).map((r: any) => r?.id).filter(Boolean);
      if (ids.length === 0) break;

      const { error } = await supabaseAdmin.from("recovery_trash").delete().in("id", ids);
      if (error) {
        purgeErrored = true;
        console.error("❌ purgeExpiredRecoveryTrash fallback delete failed:", error);
        break;
      }

      totalDeleted += ids.length;
      if (ids.length < safeLimit) break;
    }

    if (purgeErrored) {
      hasMore = true;
    } else {
      const { data: remaining, error: remErr } = await supabaseAdmin
        .from("recovery_trash")
        .select("id")
        .lt("expires_at", nowIso)
        .limit(1);
      if (remErr) {
        console.error("❌ purgeExpiredRecoveryTrash fallback remaining check failed:", remErr);
        hasMore = true;
      } else {
        hasMore = Array.isArray(remaining) && remaining.length > 0;
      }
    }
  } catch (err: any) {
    console.error("❌ purgeExpiredRecoveryTrash fallback exception:", err?.message || err);
    hasMore = true;
  }

  return {
    purgedCount: totalDeleted,
    partitionsDropped: 0,
    hasMore,
  };
}
