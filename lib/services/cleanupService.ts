import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "@/lib/services/recoveryService";

const CLEANUP_THROTTLE_KEY = "cron:last_approved_cleanup";
const CLEANUP_INTERVAL_SECONDS = 300; // Run at most once every 5 minutes during traffic

export interface CleanupResult {
  adsPurged: number;
  newsPurged: number;
  skipped: boolean;
  error?: string;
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

  const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  const batchId = crypto.randomUUID();
  let adsPurged = 0;
  let newsPurged = 0;

  try {
    // 2. Find expired approved ads (filter directly in SQL to avoid full-table scans)
    const { data: pendingAds, error: adsFetchErr } = await supabaseAdmin
      .from("adds")
      .select("*")
      .like("admin_statement", "APPROVED:%")
      .limit(500);

    if (!adsFetchErr && pendingAds && pendingAds.length > 0) {
      const expiredAdIds: string[] = [];
      const expiredAdRows: any[] = [];
      const mediaByOwner = new Map<string, string[]>();

      for (const ad of pendingAds) {
        let isExpired = false;

        // Check structured statement fallback: APPROVED:2026-10-17T...
        if (ad.admin_statement && ad.admin_statement.startsWith("APPROVED:")) {
          const approvedTimestamp = ad.admin_statement.replace("APPROVED:", "").trim();
          const approvedDate = new Date(approvedTimestamp);
          if (!isNaN(approvedDate.getTime()) && approvedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
            isExpired = true;
          }
        }

        if (isExpired) {
          expiredAdIds.push(ad.id);
          expiredAdRows.push(ad);
          const ownerKey = String(ad.user_email || ad.email || "__orphan_expired_ad__").toLowerCase().trim();
          const bucketList = mediaByOwner.get(ownerKey) || [];
          if (ad.ad_media) bucketList.push(ad.ad_media);
          if (ad.ad_media_url) bucketList.push(ad.ad_media_url);
          if (ad.custom_sponsor_logo) bucketList.push(ad.custom_sponsor_logo);
          if (bucketList.length > 0) mediaByOwner.set(ownerKey, bucketList);
        }
      }

      if (expiredAdIds.length > 0) {
        await archiveRowsToRecoveryTrash({
          actionType: "cron_expired_approved_ad",
          sourceTable: "adds",
          rows: expiredAdRows,
          batchId,
          deletedBy: "cron:cleanupExpiredApprovedCampaigns",
          reason: "Approved campaign not published within 72h",
        });

        // Delete expired draft rows FIRST so ownership-scoped storage cleanup accurately verifies no other user references the object
        const { error: delErr } = await supabaseAdmin.from("adds").delete().in("id", expiredAdIds);
        if (!delErr) {
          adsPurged = expiredAdIds.length;
          console.log(`🧹 Auto-cleanup: Successfully purged ${adsPurged} expired approved ad(s) older than 3 days.`);
          for (const [ownerKey, urls] of mediaByOwner.entries()) {
            await purgeStorageMedia(urls, "ad-media", ownerKey).catch((err) =>
              console.warn("Storage media purge notice:", err)
            );
          }
        }
      }
    }

    // 3. Find expired approved highlights (news) — filter directly in SQL
    const { data: pendingNews, error: newsFetchErr } = await supabaseAdmin
      .from("news")
      .select("*")
      .like("admin_statement", "APPROVED:%")
      .limit(500);

    if (!newsFetchErr && pendingNews && pendingNews.length > 0) {
      const expiredNewsIds: string[] = [];
      const expiredNewsRows: any[] = [];
      const newsMediaByOwner = new Map<string, string[]>();

      for (const item of pendingNews) {
        let isExpired = false;
        if (item.admin_statement && item.admin_statement.startsWith("APPROVED:")) {
          const approvedTimestamp = item.admin_statement.replace("APPROVED:", "").trim();
          const approvedDate = new Date(approvedTimestamp);
          if (!isNaN(approvedDate.getTime()) && approvedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
            isExpired = true;
          }
        }

        if (isExpired) {
          expiredNewsIds.push(item.id);
          expiredNewsRows.push(item);
          if (item.image_url) {
            const ownerKey = String(item.user_email || item.email || "__orphan_expired_news__").toLowerCase().trim();
            const bucketList = newsMediaByOwner.get(ownerKey) || [];
            bucketList.push(item.image_url);
            newsMediaByOwner.set(ownerKey, bucketList);
          }
        }
      }

      if (expiredNewsIds.length > 0) {
        await archiveRowsToRecoveryTrash({
          actionType: "cron_expired_approved_highlight",
          sourceTable: "news",
          rows: expiredNewsRows,
          batchId,
          deletedBy: "cron:cleanupExpiredApprovedCampaigns",
          reason: "Approved highlight not published within 72h",
        });

        const { error: delNewsErr } = await supabaseAdmin.from("news").delete().in("id", expiredNewsIds);
        if (!delNewsErr) {
          newsPurged = expiredNewsIds.length;
          console.log(`🧹 Auto-cleanup: Successfully purged ${newsPurged} expired approved highlight(s) older than 3 days.`);
          for (const [ownerKey, urls] of newsMediaByOwner.entries()) {
            await purgeStorageMedia(urls, "news", ownerKey).catch((err) =>
              console.warn("News media purge notice:", err)
            );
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
