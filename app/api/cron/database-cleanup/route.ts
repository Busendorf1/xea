import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, * as redisModule from "@/lib/redis";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { cleanupExpiredApprovedCampaigns } from "@/lib/services/cleanupService";
import { runRolloverSweep } from "../../../../lib/services/rolloverService";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { flushPendingAffiliateYield } from "@/lib/affiliateEngine";
import { flushAtwScoreBufferToDB } from "@/lib/atwBuffer";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";
import { flushBookmarkBuffersToDB } from "@/lib/bookmarks/bookmarkBuffers";
import { archiveRowsToRecoveryTrash, purgeExpiredRecoveryTrash } from "@/lib/services/recoveryService";

const CRON_DELETE_BATCH_SIZE = 500;
const CRON_DELETE_MAX_BATCHES = 5;

function isRedisAvailable(): boolean {
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

async function deleteTableRowsInBoundedBatches(
  table: string,
  applyFilters: (query: any) => any,
  batchSize = CRON_DELETE_BATCH_SIZE,
  maxBatches = CRON_DELETE_MAX_BATCHES,
  archiveMeta?: { actionType: string; reason: string; batchId: string }
): Promise<number> {
  let totalDeleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    let selectQ = supabaseAdmin.from(table).select(archiveMeta ? "*" : "id");
    selectQ = applyFilters(selectQ);
    const { data: rows, error: selectErr } = await selectQ.limit(batchSize);
    if (selectErr || !Array.isArray(rows) || rows.length === 0) {
      break;
    }
    const ids = rows.map((r: any) => r?.id).filter(Boolean);
    if (ids.length === 0) break;

    if (archiveMeta) {
      await archiveRowsToRecoveryTrash({
        actionType: archiveMeta.actionType,
        sourceTable: table,
        rows: rows as Record<string, any>[],
        batchId: archiveMeta.batchId,
        deletedBy: "cron:database-cleanup",
        reason: archiveMeta.reason,
      });
    }

    const { error: delErr } = await supabaseAdmin.from(table).delete().in("id", ids);
    if (delErr) {
      console.warn(`⚠️ Cron bounded delete error on ${table}:`, delErr.message || delErr);
      break;
    }
    totalDeleted += ids.length;
    if (rows.length < batchSize) break;
  }
  return totalDeleted;
}

export async function GET(req: NextRequest) {
  return handleCron(req);
}

export async function POST(req: NextRequest) {
  return handleCron(req);
}

async function handleCron(req: NextRequest) {
  const lockKey = "lock:flush:database-cleanup";
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

  try {
    // 1. Authenticate the request
    const authHeader = req.headers.get("authorization");
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      console.warn("⚠️ Unauthorized cron database-cleanup attempt.");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
      const acquired = await redisConnection
        .set(lockKey, lockOwner, "PX", 8000, "NX")
        .catch(() => null);
      if (!acquired) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: "lock_held",
        });
      }
      lockAcquired = true;
    }

    const cronBatchId = crypto.randomUUID();
    console.log("🧹 Cron: Starting database-cleanup task...");

    // Flush buffered impressions/clicks, ATW deltas, bookmark buffers, agent commission shards & affiliate yield shards
    await Promise.allSettled([
      flushImpressionBuffersToDB(),
      flushAtwScoreBufferToDB(),
      flushBookmarkBuffersToDB(),
      flushPendingAffiliateYield(),
      supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null }),
      supabaseAdmin.rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 }),
    ]);

    // Refresh O(1) ad capacity rollup stats (advisory-locked + TABLESAMPLE at scale, non-fatal)
    try {
      await supabaseAdmin.rpc("refresh_ad_capacity_stats");
    } catch {}

    // Purge approved campaigns not published after 3 days
    try {
      console.log("🧹 Cron: Purging expired approved campaigns older than 3 days...");
      const cleanupApprovedRes = await cleanupExpiredApprovedCampaigns(true);
      console.log("✅ Cron: Expired approved campaigns purge result:", cleanupApprovedRes);
    } catch (cleanupErr: any) {
      console.error("❌ Cron: Error purging expired approved campaigns:", cleanupErr?.message || cleanupErr);
    }

    // 1.5. Transition eligible paid campaigns into Rollover Mode & roll unspent daily caps
    try {
      const rolloverRes = await runRolloverSweep({ batchSize: 200, maxBatches: 15 });
      console.log("✅ Cron: Ad rollover sweep result:", rolloverRes);
    } catch (rolloverErr: any) {
      console.error("❌ Cron: Error in rollover sweep:", rolloverErr?.message || rolloverErr);
    }

    // 2. Archive expired active platform campaigns (moving them from addsactive -> completed_ads)
    try {
      console.log("🧹 Cron: Archiving expired active platform ads...");
      const { error: errPlatform } = await supabaseAdmin.rpc("archive_expired_platform_ads");
      if (errPlatform) {
        console.error("❌ Cron: Failed to archive expired platform ads:", errPlatform.message);
      } else {
        console.log("✅ Cron: Expired platform ads archived successfully.");
      }
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error archiving platform ads:", err.message || err);
    }

    // 3. Classify & copy expired completed ads (>=75% -> successful_ads, <=25% -> unsuccessful_ads, 26-74% -> archived_ads)
    // in bounded batches across completed_ads, addsactive, and adds, deleting ONLY exact IDs successfully archived in each batch.
    try {
      console.log("🧹 Cron: Archiving and classifying expired completed ads in bounded batches...");
      const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
      const { buildInsightArchivalRecord } = await import("@/lib/ads/campaignReport");
      const sourceTables = ["completed_ads", "addsactive", "adds"] as const;
      let purgedActiveAds = 0;

      for (const sourceTable of sourceTables) {
        for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
          const { data: batchRows, error: fetchErr } = await supabaseAdmin
            .from(sourceTable)
            .select("*")
            .not("completed_at", "is", null)
            .lt("completed_at", seventyTwoHoursAgo)
            .limit(CRON_DELETE_BATCH_SIZE);

          if (fetchErr) {
            console.warn(`⚠️ Cron: Failed reading expired batch from ${sourceTable}:`, fetchErr.message);
            break;
          }
          if (!Array.isArray(batchRows) || batchRows.length === 0) break;

          const successfulBatch: any[] = [];
          const unsuccessfulBatch: any[] = [];
          const archivedBatch: any[] = [];
          const successfulIds: string[] = [];
          const unsuccessfulIds: string[] = [];
          const archivedIds: string[] = [];
          const seenBatchIds = new Set<string>();

          for (const row of batchRows) {
            const sid = String(row?.id || "").trim();
            if (!sid || seenBatchIds.has(sid)) continue;
            seenBatchIds.add(sid);
            const rec = buildInsightArchivalRecord(row, "expired_exit");
            if (rec.outcome_bucket === "successful") {
              successfulBatch.push(rec);
              successfulIds.push(sid);
            } else if (rec.outcome_bucket === "unsuccessful") {
              unsuccessfulBatch.push(rec);
              unsuccessfulIds.push(sid);
            } else {
              archivedBatch.push(rec);
              archivedIds.push(sid);
            }
          }

          const verifiedArchivedIds: string[] = [];
          if (successfulBatch.length > 0) {
            const { error } = await supabaseAdmin
              .from("successful_ads")
              .upsert(successfulBatch, { onConflict: "source_ad_id" });
            if (error) {
              console.warn("⚠️ Cron: successful_ads upsert error:", error.message);
            } else {
              verifiedArchivedIds.push(...successfulIds);
            }
          }
          if (unsuccessfulBatch.length > 0) {
            const { error } = await supabaseAdmin
              .from("unsuccessful_ads")
              .upsert(unsuccessfulBatch, { onConflict: "source_ad_id" });
            if (error) {
              console.warn("⚠️ Cron: unsuccessful_ads upsert error:", error.message);
            } else {
              verifiedArchivedIds.push(...unsuccessfulIds);
            }
          }
          if (archivedBatch.length > 0) {
            const { error } = await supabaseAdmin
              .from("archived_ads")
              .upsert(archivedBatch, { onConflict: "source_ad_id" });
            if (error) {
              console.warn("⚠️ Cron: archived_ads upsert error:", error.message);
            } else {
              verifiedArchivedIds.push(...archivedIds);
            }
          }

          if (verifiedArchivedIds.length === 0) {
            break;
          }

          const verifiedSet = new Set(verifiedArchivedIds);
          const rowsToArchive = batchRows.filter((r: any) => verifiedSet.has(String(r?.id || "").trim()));
          if (rowsToArchive.length > 0) {
            await archiveRowsToRecoveryTrash({
              actionType: "cron_expired_completed_ad",
              sourceTable,
              rows: rowsToArchive,
              batchId: cronBatchId,
              deletedBy: "cron:database-cleanup",
              reason: "Completed campaign exceeded 72h archive window",
            });
          }

          const { error: delErr } = await supabaseAdmin
            .from(sourceTable)
            .delete()
            .in("id", verifiedArchivedIds);
          if (delErr) {
            console.warn(`⚠️ Cron: Exact-ID delete error on ${sourceTable}:`, delErr.message);
            break;
          }
          if (sourceTable === "addsactive") {
            purgedActiveAds += verifiedArchivedIds.length;
          }
          if (verifiedArchivedIds.length < seenBatchIds.size || batchRows.length < CRON_DELETE_BATCH_SIZE) {
            break;
          }
        }
      }

      if (purgedActiveAds > 0) {
        try {
          const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
          evictAdFromL1FeedCaches();
        } catch {}
      }
      console.log("✅ Cron: Completed ads archived & purged by exact ID successfully.");
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error purging completed ads:", err.message || err);
    }

    // 4. Purge highlights past their actual expires_at / scheduled_end_at / campaign_days
    try {
      console.log("🧹 Cron: Purging expired highlights...");
      const nowIsoPre = new Date().toISOString();
      const { data: preExpiredNews } = await supabaseAdmin
        .from("newsactive")
        .select("image_url")
        .or(`expires_at.lt.${nowIsoPre},scheduled_end_at.lt.${nowIsoPre}`)
        .limit(500);
      if (Array.isArray(preExpiredNews) && preExpiredNews.length > 0) {
        const preImgs = preExpiredNews.map((n: any) => n.image_url).filter(Boolean);
        if (preImgs.length > 0) {
          await purgeStorageMedia(preImgs, "news");
        }
      }
      const { error: errNews } = await supabaseAdmin.rpc("delete_expired_news");
      if (errNews) {
        console.warn("⚠️ Cron: RPC delete_expired_news failed, executing duration-aware fallback deletion:", errNews.message);
        const nowMs = Date.now();
        const { data: activeNews } = await supabaseAdmin
          .from("newsactive")
          .select("*")
          .limit(1000);

        const expiredRows = (activeNews || []).filter((n: any) => {
          const createdMs = n.created_at ? new Date(n.created_at).getTime() : nowMs;
          const scheduledStartMs = n.scheduled_start_at ? new Date(n.scheduled_start_at).getTime() : NaN;
          const startMs = !isNaN(scheduledStartMs) && scheduledStartMs > 0 ? Math.max(createdMs, scheduledStartMs) : createdMs;
          const explicitEndMs = n.expires_at
            ? new Date(n.expires_at).getTime()
            : n.scheduled_end_at
            ? new Date(n.scheduled_end_at).getTime()
            : NaN;
          const days = Math.max(1, Math.min(90, Number(n.campaign_days || 1)));
          const endMs = !isNaN(explicitEndMs) && explicitEndMs > startMs ? explicitEndMs : startMs + days * 86_400_000;
          return nowMs > endMs;
        });

        if (expiredRows.length > 0) {
          await archiveRowsToRecoveryTrash({
            actionType: "cron_expired_highlight",
            sourceTable: "newsactive",
            rows: expiredRows,
            batchId: cronBatchId,
            deletedBy: "cron:database-cleanup",
            reason: "Active highlight exceeded campaign duration",
          });
          const imgList = expiredRows.map((n: any) => n.image_url).filter(Boolean);
          await purgeStorageMedia(imgList, "news");
          const expiredIds = expiredRows.map((n: any) => n.id).filter(Boolean);
          for (let i = 0; i < expiredIds.length; i += CRON_DELETE_BATCH_SIZE) {
            const chunk = expiredIds.slice(i, i + CRON_DELETE_BATCH_SIZE);
            await supabaseAdmin.from("newsactive").delete().in("id", chunk);
          }
          try {
            const { invalidateAllHighlights } = await import("@/lib/utils/cache");
            await invalidateAllHighlights();
          } catch {}
        }
      } else {
        try {
          const { invalidateAllHighlights } = await import("@/lib/utils/cache");
          await invalidateAllHighlights();
        } catch {}
        console.log("✅ Cron: Expired highlights purged successfully.");
      }
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error purging highlights:", err.message || err);
    }

    // 4.5. Advance active highlight broadening_stage (0 -> 1 at >=50%, 1 -> 2 at >=80%) in a bounded batch
    try {
      const { data: activeHlBatch } = await supabaseAdmin
        .from("newsactive")
        .select("id, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days, broadening_stage")
        .or("is_paused.eq.false,is_paused.is.null")
        .lt("broadening_stage", 2)
        .limit(CRON_DELETE_BATCH_SIZE);

      if (Array.isArray(activeHlBatch) && activeHlBatch.length > 0) {
        const nowBroadMs = Date.now();
        const stage1Ids: string[] = [];
        const stage2Ids: string[] = [];
        for (const hl of activeHlBatch) {
          if (!hl?.id) continue;
          const createdMs = hl.created_at ? new Date(hl.created_at).getTime() : nowBroadMs;
          const schedStartMs = hl.scheduled_start_at ? new Date(hl.scheduled_start_at).getTime() : NaN;
          const startMs = !isNaN(schedStartMs) && schedStartMs > 0 ? Math.max(createdMs, schedStartMs) : createdMs;
          if (nowBroadMs < startMs) continue;
          const explicitEndMs = hl.expires_at
            ? new Date(hl.expires_at).getTime()
            : hl.scheduled_end_at
            ? new Date(hl.scheduled_end_at).getTime()
            : NaN;
          const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
          const endMs = !isNaN(explicitEndMs) && explicitEndMs > startMs ? explicitEndMs : startMs + days * 86_400_000;
          if (nowBroadMs > endMs) continue;
          const totalMs = Math.max(3_600_000, endMs - startMs);
          const elapsedRatio = Math.max(0, nowBroadMs - startMs) / totalMs;
          const curStage = Number(hl.broadening_stage || 0);
          if (elapsedRatio >= 0.8 && curStage < 2) {
            stage2Ids.push(String(hl.id));
          } else if (elapsedRatio >= 0.5 && curStage < 1) {
            stage1Ids.push(String(hl.id));
          }
        }
        if (stage1Ids.length > 0) {
          await supabaseAdmin.from("newsactive").update({ broadening_stage: 1 }).in("id", stage1Ids);
        }
        if (stage2Ids.length > 0) {
          await supabaseAdmin.from("newsactive").update({ broadening_stage: 2 }).in("id", stage2Ids);
        }
        if (stage1Ids.length > 0 || stage2Ids.length > 0) {
          try {
            const { invalidateAllHighlights } = await import("@/lib/utils/cache");
            await invalidateAllHighlights();
          } catch {}
        }
      }
    } catch {}

    // 5. Purge resolved help tickets older than 24 hours
    try {
      console.log("🧹 Cron: Purging resolved help tickets older than 24 hours...");
      const { error: errTickets } = await supabaseAdmin.rpc("delete_resolved_help_tickets");
      if (errTickets) {
        console.warn("⚠️ Cron: RPC delete_resolved_help_tickets failed, executing direct fallback deletion:", errTickets.message);
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        await deleteTableRowsInBoundedBatches(
          "help_tickets",
          (q) => q.not("resolved_at", "is", null).lt("resolved_at", twentyFourHoursAgo),
          CRON_DELETE_BATCH_SIZE,
          CRON_DELETE_MAX_BATCHES,
          {
            actionType: "cron_resolved_ticket",
            reason: "Auto-deleted resolved help ticket (>24h)",
            batchId: cronBatchId,
          }
        );
      } else {
        console.log("✅ Cron: Resolved help tickets purged successfully.");
      }
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error purging help tickets:", err.message || err);
    }

    // 6. Purge notifications older than 15 days & read_announcements older than 16 days (bounded batches)
    try {
      console.log("🧹 Cron: Purging notifications older than 15 days...");
      const { error: errNotifs } = await supabaseAdmin.rpc("delete_expired_notifications");
      const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
      const sixteenDaysAgo = new Date(Date.now() - 16 * 24 * 60 * 60 * 1000).toISOString();
      if (errNotifs) {
        console.warn("⚠️ Cron: RPC delete_expired_notifications failed, executing direct fallback deletion:", errNotifs.message);
        await Promise.all([
          deleteTableRowsInBoundedBatches(
            "notifications",
            (q) => q.lt("created_at", fifteenDaysAgo),
            CRON_DELETE_BATCH_SIZE,
            CRON_DELETE_MAX_BATCHES
          ),
          deleteTableRowsInBoundedBatches(
            "global_announcements",
            (q) => q.lt("created_at", fifteenDaysAgo),
            CRON_DELETE_BATCH_SIZE,
            CRON_DELETE_MAX_BATCHES,
            {
              actionType: "cron_expired_announcement",
              reason: "Auto-expired global announcement (>15d)",
              batchId: cronBatchId,
            }
          ),
        ]);
      } else {
        console.log("✅ Cron: Expired notifications purged successfully.");
      }

      // Prune read_announcements logs older than 16 days in bounded chunks by announcement_id
      try {
        for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
          const { data: oldReads } = await supabaseAdmin
            .from("read_announcements")
            .select("announcement_id")
            .lt("created_at", sixteenDaysAgo)
            .limit(CRON_DELETE_BATCH_SIZE);
          if (!Array.isArray(oldReads) || oldReads.length === 0) break;
          const annIds = Array.from(new Set(oldReads.map((r: any) => r?.announcement_id).filter(Boolean)));
          if (annIds.length === 0) break;
          await supabaseAdmin
            .from("read_announcements")
            .delete()
            .in("announcement_id", annIds)
            .lt("created_at", sixteenDaysAgo);
          if (oldReads.length < CRON_DELETE_BATCH_SIZE) break;
        }
      } catch {}
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error purging notifications:", err.message || err);
    }

    // 7. Reset 30-day inactive monetized users (Exempts Admin, Career, and Affiliate accounts)
    try {
      console.log("🧹 Cron: Resetting 30-day inactive monetized users...");
      const { data: resetCnt, error: errReset } = await supabaseAdmin.rpc("reset_inactive_monetized_users");
      if (errReset) {
        console.warn("⚠️ Cron: RPC reset_inactive_monetized_users failed, executing direct fallback:", errReset.message);
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const { data: candidates } = await supabaseAdmin
          .from("users")
          .select("id, email, is_affiliate, is_career, monetized, monetized_at, monetization_clicks, atw_tier, attention_worth_score, last_active_at")
          .lt("last_active_at", thirtyDaysAgo)
          .or("monetized.eq.true,monetized.eq.yes,monetization_clicks.gt.0")
          .limit(500);

        const resetRows = (candidates || []).filter((u: any) => !isExemptFromBarriersAndInactivity(u.email, u));
        const resetIds = resetRows.map((u: any) => u.id);

        if (resetIds.length > 0) {
          await archiveRowsToRecoveryTrash({
            actionType: "cron_inactivity_reset",
            sourceTable: "users",
            rows: resetRows,
            batchId: cronBatchId,
            restoreMode: "update_fields",
            deletedBy: "cron:database-cleanup",
            reason: "30-day inactivity monetization & ATW reset",
          });
          await supabaseAdmin
            .from("users")
            .update({
              monetized: "false",
              monetization_clicks: 0,
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
            })
            .in("id", resetIds);
        }
      } else {
        console.log(`✅ Cron: 30-day inactive monetized users reset successfully (Count: ${resetCnt ?? 0}).`);
      }
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error resetting inactive users:", err.message || err);
    }

    // 8. Auto-partition inspector
    try {
      console.log("🧹 Cron: Inspecting ad_impressions row count for 1M-row auto-partitioning...");
      const { data: isPartitioned, error: errPartition } = await supabaseAdmin.rpc("check_and_auto_partition_at_1m");
      if (errPartition) {
        console.warn("⚠️ Cron: check_and_auto_partition_at_1m warning:", errPartition.message);
      } else if (isPartitioned) {
        console.log("🚀 Cron: ad_impressions reached 1 Million rows! Automatic table partitioning executed successfully.");
      }
    } catch (err: any) {
      console.error("❌ Cron: Unexpected error inspecting auto-partitioning threshold:", err.message || err);
    }

    // 9. Forfeit balances & deactivate accounts inactive for 60+ days (Exempts Admin, Career, and Affiliate accounts)
    try {
      console.log("🧹 Cron: Checking for 60-day inactive accounts with unclaimed balances...");
      const { data: dormancyRpcRes, error: dormancyRpcErr } = await supabaseAdmin.rpc(
        "forfeit_dormant_user_balances_60_days"
      );

      if (dormancyRpcErr) {
        console.warn("⚠️ Cron: RPC forfeit_dormant_user_balances_60_days failed, executing hardened fallback:", dormancyRpcErr.message);
        const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
        const { data: candidateUsers } = await supabaseAdmin
          .from("users")
          .select("*")
          .lt("last_active_at", sixtyDaysAgo)
          .neq("ad_account_status", "deactivated")
          .limit(500);

        const eligibleUsers = (candidateUsers || []).filter(
          (u: any) => !isExemptFromBarriersAndInactivity(u.email, u)
        );

        let forfeitedCount = 0;
        const nowIso = new Date().toISOString();
        for (const u of eligibleUsers) {
          const emailLower = String(u.email || "").toLowerCase().trim();
          const bal = Number(u.balance || 0);
          await archiveRowsToRecoveryTrash({
            actionType: "cron_dormancy_forfeiture",
            sourceTable: "users",
            rows: [u],
            batchId: cronBatchId,
            restoreMode: "update_fields",
            deletedBy: "cron:database-cleanup",
            reason: `60-day dormant inactivity forfeiture & deactivation (pre-forfeit balance: ${bal})`,
          });
          if (bal > 0) {
            await supabaseAdmin.from("forfeited_balances").insert({
              user_email: emailLower,
              username: u.username || null,
              amount: bal,
              currency: "NGN",
              reason: "60-day dormant inactivity forfeiture",
              status: "PENDING",
              created_at: nowIso,
            });
            forfeitedCount++;
          }

          await supabaseAdmin
            .from("users")
            .update({
              balance: 0,
              monetized: "false",
              monetization_clicks: 0,
              atw_tier: "ATW1",
              ad_account_status: "deactivated",
            })
            .eq("id", u.id);

          try {
            await supabaseAdmin.rpc("deactivate_user_atomic", { p_email: emailLower });
          } catch {
            await supabaseAdmin
              .from("deactivated_users")
              .upsert({ email: emailLower, reason: "60_day_inactivity", deactivated_at: nowIso }, { onConflict: "email" })
              .then(() => {}, () => {});
          }
        }

        if (eligibleUsers.length > 0) {
          console.log(
            `⚠️ Cron: Fallback processed ${eligibleUsers.length} 60-day dormant account(s) (${forfeitedCount} forfeited).`
          );
        }
      } else {
        console.log("✅ Cron: 60-day dormancy RPC completed:", dormancyRpcRes);
      }
    } catch (err: any) {
      console.error("❌ Cron: Error executing 60-day inactive balance forfeiture:", err.message || err);
    }

    // 10. Prune persistent financial transfer idempotency keys older than 48 hours from Redis
    try {
      const redis = (await import("@/lib/redis")).default;
      const fortyEightHoursAgoMs = Date.now() - 48 * 60 * 60 * 1000;
      const expiredKeys = await redis.zrangebyscore("idempotency:transfer:zset", 0, fortyEightHoursAgoMs);
      if (expiredKeys && expiredKeys.length > 0) {
        const pipeline = redis.pipeline();
        expiredKeys.forEach((keyId) => {
          pipeline.del(`idempotency:transfer:${keyId}`);
        });
        pipeline.zremrangebyscore("idempotency:transfer:zset", 0, fortyEightHoursAgoMs);
        await pipeline.exec();
        console.log(`🧹 Cron: Purged ${expiredKeys.length} aged (>48h) transfer idempotency records from Redis.`);
      }
    } catch (err: any) {
      console.warn("⚠️ Cron: Idempotency pruning warning:", err?.message || err);
    }

    // 11. Permanently purge recovery_trash entries past their 30-day retention window
    // Uses O(1) expired weekly partition drops + bounded SKIP LOCKED multi-batch draining
    try {
      const trashRes = await purgeExpiredRecoveryTrash(2000, 10);
      if (trashRes.purgedCount > 0 || trashRes.partitionsDropped > 0) {
        console.log(
          `🗑️ Cron: Purged ${trashRes.partitionsDropped} partition(s) and ${trashRes.purgedCount} recovery_trash record(s) (hasMore=${trashRes.hasMore}).`
        );
      }
    } catch {}

    console.log("🧹 Cron: Database-cleanup task completed successfully.");

    return NextResponse.json({
      success: true,
      message: "Database cleanup completed successfully.",
    });
  } catch (err: any) {
    console.error("❌ Cron: Unexpected crash in database-cleanup:", err);
    return NextResponse.json({ error: err.message || "Cron task failed" }, { status: 500 });
  } finally {
    if (lockAcquired && isRedisAvailable() && typeof (redisConnection as any)?.del === "function") {
      await redisConnection.del(lockKey).catch(() => {});
    }
  }
}
