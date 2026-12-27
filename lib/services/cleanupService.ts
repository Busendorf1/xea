import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "@/lib/services/recoveryService";

const CLEANUP_THROTTLE_KEY = "cron:last_approved_cleanup";
const CLEANUP_INTERVAL_SECONDS = 300; // Run at most once every 5 minutes during traffic
const UNPAID_FILTER = "payment_status.is.null,payment_status.neq.paid";
const APPROVED_FILTER = "status.eq.approved_pending_publish,admin_statement.like.APPROVED:*";
const SEVENTY_TWO_HOURS_MS = 72 * 60 * 60 * 1000;

export interface CleanupResult {
  adsPurged: number;
  newsPurged: number;
  skipped: boolean;
  error?: string;
}

function isExpiredApprovedUnpaidRow(row: Record<string, any>, cutoffMs: number): boolean {
  const payStatus = String(row?.payment_status ?? "unpaid").trim().toLowerCase();
  if (payStatus === "paid") {
    return false;
  }

  const isStatusApproved =
    String(row?.status ?? "").trim().toLowerCase() === "approved_pending_publish";
  const hasApprovedStatement =
    typeof row?.admin_statement === "string" && row.admin_statement.startsWith("APPROVED:");
  if (!isStatusApproved && !hasApprovedStatement) {
    return false;
  }

  let approvedMs = NaN;
  if (row?.approved_at) {
    approvedMs = new Date(row.approved_at).getTime();
  }
  if (isNaN(approvedMs) && hasApprovedStatement) {
    const approvedTimestamp = row.admin_statement.replace("APPROVED:", "").trim();
    approvedMs = new Date(approvedTimestamp).getTime();
  }
  if (isNaN(approvedMs) && isStatusApproved && row?.created_at) {
    approvedMs = new Date(row.created_at).getTime();
  }

  return !isNaN(approvedMs) && approvedMs < cutoffMs;
}

function collectMediaUrlsForDeletedRows(
  rows: Record<string, any>[],
  deletedIdSet: Set<string>,
  fields: string[],
  orphanOwnerKey: string
): Map<string, string[]> {
  const mediaByOwner = new Map<string, string[]>();
  for (const row of rows) {
    const id = String(row?.id ?? "").trim();
    if (!id || !deletedIdSet.has(id)) continue;
    const ownerKey = String(row.user_email || row.email || orphanOwnerKey).toLowerCase().trim();
    const bucketList = mediaByOwner.get(ownerKey) || [];
    for (const field of fields) {
      if (row[field]) bucketList.push(row[field]);
    }
    if (bucketList.length > 0) mediaByOwner.set(ownerKey, bucketList);
  }
  return mediaByOwner;
}

/**
 * High-reliability cleanup for approved campaigns that were not published within 3 days (72 hours).
 * Runs completely independent of external cron jobs (Vercel cron) using a distributed Redis throttle.
 */
export async function cleanupExpiredApprovedCampaigns(force: boolean = false): Promise<CleanupResult> {
  // 1. Concurrency and Throttling via Redis
  if (!force && isRedisReady()) {
    try {
      const lock = await redisConnection.set(CLEANUP_THROTTLE_KEY, "RUNNING", "EX", CLEANUP_INTERVAL_SECONDS, "NX");
      if (!lock) {
        // Throttled: cleanup ran less than 5 minutes ago, skip safely
        return { adsPurged: 0, newsPurged: 0, skipped: true };
      }
    } catch (e) {
      console.warn("⚠️ Redis throttle error in cleanupExpiredApprovedCampaigns:", e);
    }
  }

  const cutoffMs = Date.now() - SEVENTY_TWO_HOURS_MS;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const batchId = crypto.randomUUID();
  let adsPurged = 0;
  let newsPurged = 0;

  try {
    // 2. Find expired approved unpaid ads (pre-filter approved/unpaid/cutoff + order oldest first to prevent starvation)
    const { data: pendingAds, error: adsFetchErr } = await supabaseAdmin
      .from("adds")
      .select("*")
      .or(APPROVED_FILTER)
      .or(UNPAID_FILTER)
      .or(`approved_at.lt.${cutoffIso},approved_at.is.null`)
      .order("approved_at", { ascending: true, nullsFirst: false })
      .limit(500);

    if (adsFetchErr) {
      console.warn("⚠️ Auto-cleanup: Error querying expired approved ads:", adsFetchErr.message);
    } else if (pendingAds && pendingAds.length > 0) {
      const expiredAdRows = pendingAds.filter((ad: any) => isExpiredApprovedUnpaidRow(ad, cutoffMs));
      const expiredAdIds = expiredAdRows.map((ad: any) => String(ad.id)).filter(Boolean);

      if (expiredAdIds.length > 0) {
        const archivedBatchId = await archiveRowsToRecoveryTrash({
          actionType: "cron_expired_approved_ad",
          sourceTable: "adds",
          rows: expiredAdRows,
          batchId,
          deletedBy: "cron:cleanupExpiredApprovedCampaigns",
          reason: "Approved campaign not published within 72h",
        });

        if (!archivedBatchId) {
          console.warn(
            "⚠️ Auto-cleanup: Skipping expired approved ad delete because recovery_trash archive failed."
          );
        } else {
          // Delete expired unpaid draft rows atomically FIRST (re-checking payment_status to prevent TOCTOU race)
          const { data: deletedAds, error: delErr } = await supabaseAdmin
            .from("adds")
            .delete()
            .in("id", expiredAdIds)
            .or(UNPAID_FILTER)
            .select("id");

          if (delErr) {
            console.warn("⚠️ Auto-cleanup: Error deleting expired approved ads:", delErr.message);
          } else {
            const deletedIdSet = new Set(
              Array.isArray(deletedAds) ? deletedAds.map((r: any) => String(r?.id ?? "").trim()).filter(Boolean) : []
            );
            adsPurged = deletedIdSet.size;
            if (adsPurged > 0) {
              console.log(`🧹 Auto-cleanup: Successfully purged ${adsPurged} expired approved ad(s) older than 3 days.`);
              const mediaByOwner = collectMediaUrlsForDeletedRows(
                expiredAdRows,
                deletedIdSet,
                ["ad_media", "ad_media_url", "custom_sponsor_logo"],
                "__orphan_expired_ad__"
              );
              for (const [ownerKey, urls] of mediaByOwner.entries()) {
                await purgeStorageMedia(urls, "ad-media", ownerKey).catch((err) =>
                  console.warn("Storage media purge notice:", err)
                );
              }
            }
          }
        }
      }
    }

    // 3. Find expired approved unpaid highlights (news) — pre-filter approved/unpaid/cutoff + order oldest first
    const { data: pendingNews, error: newsFetchErr } = await supabaseAdmin
      .from("news")
      .select("*")
      .or(APPROVED_FILTER)
      .or(UNPAID_FILTER)
      .or(`approved_at.lt.${cutoffIso},approved_at.is.null`)
      .order("approved_at", { ascending: true, nullsFirst: false })
      .limit(500);

    if (newsFetchErr) {
      console.warn("⚠️ Auto-cleanup: Error querying expired approved highlights:", newsFetchErr.message);
    } else if (pendingNews && pendingNews.length > 0) {
      const expiredNewsRows = pendingNews.filter((item: any) => isExpiredApprovedUnpaidRow(item, cutoffMs));
      const expiredNewsIds = expiredNewsRows.map((item: any) => String(item.id)).filter(Boolean);

      if (expiredNewsIds.length > 0) {
        const archivedBatchId = await archiveRowsToRecoveryTrash({
          actionType: "cron_expired_approved_highlight",
          sourceTable: "news",
          rows: expiredNewsRows,
          batchId,
          deletedBy: "cron:cleanupExpiredApprovedCampaigns",
          reason: "Approved highlight not published within 72h",
        });

        if (!archivedBatchId) {
          console.warn(
            "⚠️ Auto-cleanup: Skipping expired approved highlight delete because recovery_trash archive failed."
          );
        } else {
          const { data: deletedNews, error: delNewsErr } = await supabaseAdmin
            .from("news")
            .delete()
            .in("id", expiredNewsIds)
            .or(UNPAID_FILTER)
            .select("id");

          if (delNewsErr) {
            console.warn("⚠️ Auto-cleanup: Error deleting expired approved highlights:", delNewsErr.message);
          } else {
            const deletedNewsIdSet = new Set(
              Array.isArray(deletedNews)
                ? deletedNews.map((r: any) => String(r?.id ?? "").trim()).filter(Boolean)
                : []
            );
            newsPurged = deletedNewsIdSet.size;
            if (newsPurged > 0) {
              console.log(`🧹 Auto-cleanup: Successfully purged ${newsPurged} expired approved highlight(s) older than 3 days.`);
              const newsMediaByOwner = collectMediaUrlsForDeletedRows(
                expiredNewsRows,
                deletedNewsIdSet,
                ["image_url"],
                "__orphan_expired_news__"
              );
              for (const [ownerKey, urls] of newsMediaByOwner.entries()) {
                await purgeStorageMedia(urls, "news", ownerKey).catch((err) =>
                  console.warn("News media purge notice:", err)
                );
              }
            }
          }
        }
      }
    }

    return { adsPurged, newsPurged, skipped: false };
  } catch (err: any) {
    console.error("❌ Error in cleanupExpiredApprovedCampaigns:", err);
    return { adsPurged, newsPurged, skipped: false, error: err.message };
  }
}
