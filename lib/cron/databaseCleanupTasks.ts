import supabaseAdmin from "@/lib/utils/dbAdmin";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import { cleanupExpiredApprovedCampaigns } from "@/lib/services/cleanupService";
import { runRolloverSweep } from "@/lib/services/rolloverService";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { flushPendingAffiliateYield } from "@/lib/affiliateEngine";
import { flushAtwScoreBufferToDB } from "@/lib/atwBuffer";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";
import { flushBookmarkBuffersToDB } from "@/lib/bookmarks/bookmarkBuffers";
import type { ArchiveToTrashInput } from "@/lib/services/recoveryService";

export const CRON_DELETE_BATCH_SIZE = 500;
export const CRON_DELETE_MAX_BATCHES = 5;

export type ArchiveToTrashFn = (input: ArchiveToTrashInput) => Promise<unknown>;

export type DeleteTableRowsInBoundedBatchesFn = (
  table: string,
  applyFilters: (query: any) => any,
  batchSize?: number,
  maxBatches?: number,
  archiveMeta?: { actionType: string; reason: string; batchId: string }
) => Promise<number>;

export interface DatabaseCleanupContext {
  cronBatchId: string;
  archiveRows: ArchiveToTrashFn;
  deleteBatch: DeleteTableRowsInBoundedBatchesFn;
}

export async function deleteTableRowsInBoundedBatches(
  table: string,
  applyFilters: (query: any) => any,
  batchSize = CRON_DELETE_BATCH_SIZE,
  maxBatches = CRON_DELETE_MAX_BATCHES,
  archiveMeta?: { actionType: string; reason: string; batchId: string },
  archiveRows?: ArchiveToTrashFn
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

    if (archiveMeta && archiveRows) {
      await archiveRows({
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

export async function flushRealtimeBuffersAndShards(): Promise<void> {
  await Promise.allSettled([
    flushImpressionBuffersToDB(),
    flushAtwScoreBufferToDB(),
    flushBookmarkBuffersToDB(),
    flushPendingAffiliateYield(),
    supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null }),
    supabaseAdmin.rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 }),
    (async () => {
      try {
        for (let i = 0; i < 4; i++) {
          const res = await supabaseAdmin.rpc("flush_ad_pitch_shards_batch", { p_max_ads: 500 });
          if (res?.error) {
            const code = String((res.error as any)?.code || "");
            if (code !== "42883" && code !== "PGRST202" && code !== "42P01") {
              console.warn(
                "⚠️ Cron pitch shard drain warning:",
                (res.error as any)?.message || res.error
              );
            }
            break;
          }
          const payload = res?.data as Record<string, unknown> | null | undefined;
          if (!payload || typeof payload !== "object" || payload.success === false) break;
          const madeProgress =
            (Number(payload.flushed_ads || 0) || 0) > 0 ||
            (Number(payload.drained_rows || 0) || 0) > 0 ||
            (Number(payload.dropped_orphans || 0) || 0) > 0;
          if (typeof payload.has_more === "boolean") {
            if (!payload.has_more || !madeProgress) break;
          } else {
            break;
          }
        }
      } catch {}
    })(),
    import("@/lib/bookmarks/pinShardDeltas").then(({ flushAdPinShardsWithLock }) =>
      flushAdPinShardsWithLock({ maxAds: 500, maxBatches: 4 })
    ),
    supabaseAdmin.rpc("flush_advertiser_audience_stats_shards_batch", { p_max_advertisers: 500 }),
  ]);
}

export async function purgeExpiredApprovedCampaignsTask(): Promise<void> {
  try {
    console.log("🧹 Cron: Purging expired approved campaigns older than 3 days...");
    const cleanupApprovedRes = await cleanupExpiredApprovedCampaigns(true);
    console.log("✅ Cron: Expired approved campaigns purge result:", cleanupApprovedRes);
  } catch (cleanupErr: any) {
    console.error(
      "❌ Cron: Error purging expired approved campaigns:",
      cleanupErr?.message || cleanupErr
    );
  }
}

export async function runRolloverSweepTask(): Promise<void> {
  try {
    const rolloverRes = await runRolloverSweep({ batchSize: 200, maxBatches: 15 });
    console.log("✅ Cron: Ad rollover sweep result:", rolloverRes);
  } catch (rolloverErr: any) {
    console.error("❌ Cron: Error in rollover sweep:", rolloverErr?.message || rolloverErr);
  }
}

export async function archiveExpiredPlatformAdsTask(): Promise<void> {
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
}

export async function classifyAndPurgeExpiredCompletedAdsTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "archiveRows">
): Promise<void> {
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
          console.warn(
            `⚠️ Cron: Failed reading expired batch from ${sourceTable}:`,
            fetchErr.message
          );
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
        const rowsToArchive = batchRows.filter((r: any) =>
          verifiedSet.has(String(r?.id || "").trim())
        );
        if (rowsToArchive.length > 0) {
          await ctx.archiveRows({
            actionType: "cron_expired_completed_ad",
            sourceTable,
            rows: rowsToArchive,
            batchId: ctx.cronBatchId,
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
        if (
          verifiedArchivedIds.length < seenBatchIds.size ||
          batchRows.length < CRON_DELETE_BATCH_SIZE
        ) {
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
}

export async function purgeExpiredHighlightsTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "archiveRows">
): Promise<void> {
  try {
    console.log("🧹 Cron: Purging expired highlights...");
    const nowIsoPre = new Date().toISOString();
    const { data: preExpiredNews } = await supabaseAdmin
      .from("newsactive")
      .select("id, image_url, user_email")
      .or(`expires_at.lt.${nowIsoPre},scheduled_end_at.lt.${nowIsoPre}`)
      .limit(500);
    const { error: errNews } = await supabaseAdmin.rpc("delete_expired_news");
    if (!errNews && Array.isArray(preExpiredNews) && preExpiredNews.length > 0) {
      // Only purge storage media for highlights confirmed deleted by the RPC
      const preIds = preExpiredNews.map((n: any) => String(n?.id || "")).filter(Boolean);
      let stillExistingIds = new Set<string>();
      if (preIds.length > 0) {
        const { data: remainingRows, error: remainErr } = await supabaseAdmin
          .from("newsactive")
          .select("id")
          .in("id", preIds);
        if (remainErr) {
          stillExistingIds = new Set(preIds);
        } else if (Array.isArray(remainingRows)) {
          stillExistingIds = new Set(remainingRows.map((r: any) => String(r?.id || "")).filter(Boolean));
        }
      }
      const preByOwner = new Map<string, string[]>();
      for (const n of preExpiredNews as any[]) {
        const id = String(n?.id || "");
        if (!id || stillExistingIds.has(id) || !n?.image_url) continue;
        const ownerKey = String(n.user_email || "__orphan_expired_hl__").toLowerCase().trim();
        const list = preByOwner.get(ownerKey) || [];
        list.push(String(n.image_url));
        preByOwner.set(ownerKey, list);
      }
      for (const [ownerKey, urls] of preByOwner.entries()) {
        await purgeStorageMedia(urls, "news", ownerKey);
      }
    }
    if (errNews) {
      console.warn(
        "⚠️ Cron: RPC delete_expired_news failed, executing duration-aware fallback deletion:",
        errNews.message
      );
      const nowMs = Date.now();
      const maxBatches = 5;
      let totalDeleted = 0;
      let scanOffset = 0;

      for (let batchIdx = 0; batchIdx < maxBatches; batchIdx++) {
        let pageQuery = supabaseAdmin
          .from("newsactive")
          .select("*")
          .order("created_at", { ascending: true });
        const supportsRange = typeof (pageQuery as any).range === "function";
        pageQuery = supportsRange
          ? pageQuery.range(scanOffset, scanOffset + CRON_DELETE_BATCH_SIZE - 1)
          : pageQuery.limit(CRON_DELETE_BATCH_SIZE);
        const { data: activeNews, error: fetchErr } = await pageQuery;

        if (fetchErr || !Array.isArray(activeNews) || activeNews.length === 0) {
          break;
        }

        const expiredRows = activeNews.filter((n: any) => {
          const createdMs = n.created_at ? new Date(n.created_at).getTime() : nowMs;
          const scheduledStartMs = n.scheduled_start_at
            ? new Date(n.scheduled_start_at).getTime()
            : NaN;
          const startMs =
            !isNaN(scheduledStartMs) && scheduledStartMs > 0
              ? Math.max(createdMs, scheduledStartMs)
              : createdMs;
          if (nowMs < startMs) return false;
          const explicitEndMs = n.expires_at
            ? new Date(n.expires_at).getTime()
            : n.scheduled_end_at
              ? new Date(n.scheduled_end_at).getTime()
              : NaN;
          const days = Math.max(1, Math.min(90, Number(n.campaign_days || 1)));
          const endMs =
            !isNaN(explicitEndMs) && explicitEndMs > startMs
              ? explicitEndMs
              : startMs + days * 86_400_000;
          return nowMs > endMs;
        });

        if (expiredRows.length === 0) {
          if (!supportsRange || activeNews.length < CRON_DELETE_BATCH_SIZE) break;
          scanOffset += activeNews.length;
          continue;
        }

        // Fail-closed: archive MUST succeed before deleting rows or purging storage media
        const archivedBatchId = await ctx.archiveRows({
          actionType: "cron_expired_highlight",
          sourceTable: "newsactive",
          rows: expiredRows,
          batchId: ctx.cronBatchId,
          deletedBy: "cron:database-cleanup",
          reason: "Active highlight exceeded campaign duration",
        });

        if (!archivedBatchId) {
          console.warn(
            "⚠️ Cron: Skipping expired highlight delete because recovery_trash archive failed."
          );
          break;
        }

        const expiredIds = expiredRows.map((n: any) => String(n.id || "")).filter(Boolean);
        const deletedIdSet = new Set<string>();
        for (let i = 0; i < expiredIds.length; i += CRON_DELETE_BATCH_SIZE) {
          const chunk = expiredIds.slice(i, i + CRON_DELETE_BATCH_SIZE);
          const { data: deletedRows, error: delErr } = await supabaseAdmin
            .from("newsactive")
            .delete()
            .in("id", chunk)
            .select("id");
          if (delErr) {
            console.warn("⚠️ Cron: Error deleting expired highlights chunk:", delErr.message);
            continue;
          }
          if (Array.isArray(deletedRows)) {
            for (const r of deletedRows as any[]) {
              const id = String(r?.id || "");
              if (id) deletedIdSet.add(id);
            }
          }
        }

        totalDeleted += deletedIdSet.size;
        const expiredByOwner = new Map<string, string[]>();
        for (const n of expiredRows as any[]) {
          const id = String(n?.id || "");
          if (!id || !deletedIdSet.has(id) || !n?.image_url) continue;
          const ownerKey = String(n.user_email || "__orphan_expired_hl__").toLowerCase().trim();
          const list = expiredByOwner.get(ownerKey) || [];
          list.push(String(n.image_url));
          expiredByOwner.set(ownerKey, list);
        }
        for (const [ownerKey, urls] of expiredByOwner.entries()) {
          await purgeStorageMedia(urls, "news", ownerKey);
        }

        if (!supportsRange || activeNews.length < CRON_DELETE_BATCH_SIZE) {
          break;
        }
        scanOffset += Math.max(0, activeNews.length - deletedIdSet.size);
      }

      if (totalDeleted > 0) {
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
}

export async function advanceHighlightBroadeningStagesTask(): Promise<void> {
  try {
    const { data: activeHlBatch } = await supabaseAdmin
      .from("newsactive")
      .select(
        "id, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days, broadening_stage"
      )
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
        const schedStartMs = hl.scheduled_start_at
          ? new Date(hl.scheduled_start_at).getTime()
          : NaN;
        const startMs =
          !isNaN(schedStartMs) && schedStartMs > 0
            ? Math.max(createdMs, schedStartMs)
            : createdMs;
        if (nowBroadMs < startMs) continue;
        const explicitEndMs = hl.expires_at
          ? new Date(hl.expires_at).getTime()
          : hl.scheduled_end_at
            ? new Date(hl.scheduled_end_at).getTime()
            : NaN;
        const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
        const endMs =
          !isNaN(explicitEndMs) && explicitEndMs > startMs
            ? explicitEndMs
            : startMs + days * 86_400_000;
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
}

export async function purgeResolvedHelpTicketsTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "archiveRows">
): Promise<void> {
  try {
    console.log("Cron: Archiving closed help tickets older than 365 days...");
    const { error: errTickets } = await supabaseAdmin.rpc("delete_resolved_help_tickets");
    if (!errTickets) {
      console.log("Cron: Closed help ticket retention check completed.");
      return;
    }

    const code = String((errTickets as { code?: unknown })?.code || "").toUpperCase();
    const msg = String(errTickets.message || "").toLowerCase();
    const isMissingRpc =
      code === "42883" ||
      code === "PGRST202" ||
      msg.includes("does not exist") ||
      msg.includes("could not find the function");
    if (!isMissingRpc) {
      // Never fall back to a bare parent delete on transient/timeout errors (ON DELETE CASCADE wipes history).
      console.error(
        "Cron: RPC delete_resolved_help_tickets failed; aborting archival to preserve ticket history:",
        errTickets.message
      );
      return;
    }

    console.warn(
      "Cron: RPC delete_resolved_help_tickets missing, executing history-preserving fallback archival:",
      errTickets.message
    );
    const retentionCutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const FALLBACK_TICKET_BATCH = 50;
    const MAX_ARCHIVED_EVENTS_PER_TICKET = 5000;
    const EVENT_CHUNK_SIZE = 1000;
    let cursor: { resolvedAt: string; id: string } | null = null;

    for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
      let selQuery = supabaseAdmin
        .from("help_tickets")
        .select("*")
        .eq("status", "closed")
        .not("resolved_at", "is", null)
        .lt("resolved_at", retentionCutoff);
      if (cursor) {
        selQuery = selQuery.or(
          `resolved_at.gt.${cursor.resolvedAt},and(resolved_at.eq.${cursor.resolvedAt},id.gt.${cursor.id})`
        );
      }
      const { data: ticketRows, error: selErr } = await selQuery
        .order("resolved_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(FALLBACK_TICKET_BATCH);

      if (selErr || !Array.isArray(ticketRows) || ticketRows.length === 0) {
        if (selErr) {
          console.error("Cron: Failed selecting expired closed help tickets:", selErr.message);
        }
        break;
      }

      const lastRow = ticketRows[ticketRows.length - 1] as Record<string, any>;
      if (lastRow?.resolved_at && lastRow?.id) {
        cursor = { resolvedAt: String(lastRow.resolved_at), id: String(lastRow.id) };
      }

      const eligibleTickets: Record<string, any>[] = [];
      const relatedRowsBySourceId: Record<string, Array<{ table: string; rows: Record<string, any>[] }>> = {};
      let abortAll = false;

      for (const row of ticketRows as Record<string, any>[]) {
        const ticketId = String(row?.id || "").trim();
        if (!ticketId) continue;

        const archivedEvents: Record<string, any>[] = [];
        let offset = 0;
        let skipTicket = false;
        let eventsTableMissing = false;

        while (offset < MAX_ARCHIVED_EVENTS_PER_TICKET + 1) {
          const evRes = await supabaseAdmin
            .from("help_ticket_events")
            .select("*")
            .eq("ticket_id", ticketId)
            .order("created_at", { ascending: true })
            .order("id", { ascending: true })
            .range(offset, offset + EVENT_CHUNK_SIZE - 1);

          if (evRes?.error) {
            const evCode = String((evRes.error as { code?: unknown })?.code || "").toUpperCase();
            const evMsg = String(evRes.error.message || "").toLowerCase();
            if (evCode === "42P01" || evCode === "PGRST205" || evMsg.includes("does not exist")) {
              eventsTableMissing = true;
              break;
            }
            console.error(
              `Cron: Aborting help ticket archival; failed to read events for ${ticketId}:`,
              evRes.error.message
            );
            abortAll = true;
            skipTicket = true;
            break;
          }

          const chunk = Array.isArray(evRes?.data) ? evRes.data : [];
          archivedEvents.push(...chunk);
          if (archivedEvents.length > MAX_ARCHIVED_EVENTS_PER_TICKET) {
            skipTicket = true;
            break;
          }
          if (chunk.length < EVENT_CHUNK_SIZE) break;
          offset += EVENT_CHUNK_SIZE;
        }

        if (abortAll) break;
        if (skipTicket) continue;

        eligibleTickets.push(row);
        if (!eventsTableMissing && archivedEvents.length > 0) {
          relatedRowsBySourceId[ticketId] = [
            { table: "help_ticket_events", rows: archivedEvents },
          ];
        }
      }

      if (abortAll) break;
      if (eligibleTickets.length === 0) {
        if (ticketRows.length < FALLBACK_TICKET_BATCH || !cursor) break;
        continue;
      }

      const archiveOk = await ctx.archiveRows({
        actionType: "cron_resolved_ticket",
        sourceTable: "help_tickets",
        rows: eligibleTickets,
        batchId: ctx.cronBatchId,
        deletedBy: "cron:database-cleanup",
        reason: "Archived closed help ticket (>365d retention)",
        relatedRowsBySourceId:
          Object.keys(relatedRowsBySourceId).length > 0 ? relatedRowsBySourceId : undefined,
      });

      if (!archiveOk) {
        console.error("Cron: Aborting help ticket deletion because recovery_trash archival failed.");
        break;
      }

      const archivedIds = eligibleTickets.map((r) => r.id).filter(Boolean);
      const { error: delErr } = await supabaseAdmin
        .from("help_tickets")
        .delete()
        .in("id", archivedIds)
        .eq("status", "closed")
        .lt("resolved_at", retentionCutoff);
      if (delErr) {
        console.warn("Cron: Bounded delete error on help_tickets:", delErr.message || delErr);
        break;
      }

      if (ticketRows.length < FALLBACK_TICKET_BATCH) break;
    }
  } catch (err: any) {
    console.error("Cron: Unexpected error archiving help tickets:", err.message || err);
  }
}

export async function purgeExpiredNotificationsAndReadsTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "deleteBatch">
): Promise<void> {
  try {
    console.log("🧹 Cron: Purging notifications older than 15 days...");
    const { error: errNotifs } = await supabaseAdmin.rpc("delete_expired_notifications");
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const sixteenDaysAgo = new Date(Date.now() - 16 * 24 * 60 * 60 * 1000).toISOString();
    if (errNotifs) {
      console.warn(
        "⚠️ Cron: RPC delete_expired_notifications failed, executing direct fallback deletion:",
        errNotifs.message
      );
      await Promise.all([
        ctx.deleteBatch(
          "notifications",
          (q) => q.lt("created_at", fifteenDaysAgo),
          CRON_DELETE_BATCH_SIZE,
          CRON_DELETE_MAX_BATCHES
        ),
        ctx.deleteBatch(
          "global_announcements",
          (q) => q.lt("created_at", fifteenDaysAgo),
          CRON_DELETE_BATCH_SIZE,
          CRON_DELETE_MAX_BATCHES,
          {
            actionType: "cron_expired_announcement",
            reason: "Auto-expired global announcement (>15d)",
            batchId: ctx.cronBatchId,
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
        const annIds = Array.from(
          new Set(oldReads.map((r: any) => r?.announcement_id).filter(Boolean))
        );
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
}

export async function resetInactiveMonetizedUsersTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "archiveRows">
): Promise<void> {
  try {
    console.log("🧹 Cron: Resetting 30-day inactive monetized users...");
    const { data: resetCnt, error: errReset } = await supabaseAdmin.rpc(
      "reset_inactive_monetized_users"
    );
    if (errReset) {
      console.warn(
        "⚠️ Cron: RPC reset_inactive_monetized_users failed, executing direct fallback:",
        errReset.message
      );
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const { data: candidates } = await supabaseAdmin
        .from("users")
        .select(
          "id, email, is_affiliate, is_career, monetized, monetized_at, monetization_clicks, atw_tier, attention_worth_score, last_active_at"
        )
        .lt("last_active_at", thirtyDaysAgo)
        .or("monetized.eq.true,monetized.eq.yes,monetization_clicks.gt.0")
        .limit(500);

      const resetRows = (candidates || []).filter(
        (u: any) => !isExemptFromBarriersAndInactivity(u.email, u)
      );
      const resetIds = resetRows.map((u: any) => u.id);

      if (resetIds.length > 0) {
        await ctx.archiveRows({
          actionType: "cron_inactivity_reset",
          sourceTable: "users",
          rows: resetRows,
          batchId: ctx.cronBatchId,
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

        try {
          const { default: redis, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady()) {
            const {
              getBufferRoutedAndLegacyKeys,
              REDIS_KEY_ATW_BUFFER,
              REDIS_KEY_USER_CLICK_PROGRESS,
            } = await import("@/lib/impressions/constants");
            const resetEmails = Array.from(
              new Set(
                resetRows
                  .map((u: any) => String(u?.email || "").toLowerCase().trim())
                  .filter(Boolean)
              )
            );
            const hasHdel = typeof (redis as any).hdel === "function";
            for (let i = 0; i < resetEmails.length; i += 50) {
              const slice = resetEmails.slice(i, i + 50);
              const tasks: Array<Promise<unknown>> = [];
              for (const em of slice) {
                tasks.push(
                  Promise.resolve(redis.del(`user:live_clicks:v2:${em}`)).catch(() => {}),
                  Promise.resolve(redis.del(`user:live_clicks:${em}`)).catch(() => {}),
                  Promise.resolve(redis.del(`user:live_atw_score:v2:${em}`)).catch(() => {}),
                  Promise.resolve(redis.del(`monetize:status:v2:${em}`)).catch(() => {}),
                  Promise.resolve(redis.del(`monetize:status:${em}`)).catch(() => {})
                );
                if (hasHdel) {
                  for (const k of getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, em)) {
                    tasks.push(Promise.resolve((redis as any).hdel(k, em)).catch(() => {}));
                  }
                  for (const k of getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, em)) {
                    tasks.push(Promise.resolve((redis as any).hdel(k, em)).catch(() => {}));
                  }
                }
              }
              await Promise.allSettled(tasks);
            }
          }
        } catch {}
      }
    } else {
      console.log(
        `✅ Cron: 30-day inactive monetized users reset successfully (Count: ${resetCnt ?? 0}).`
      );
    }
  } catch (err: any) {
    console.error("❌ Cron: Unexpected error resetting inactive users:", err.message || err);
  }
}

export async function inspectAutoPartitionThresholdTask(): Promise<void> {
  try {
    console.log("🧹 Cron: Inspecting ad_impressions row count for 1M-row auto-partitioning...");
    const { data: isPartitioned, error: errPartition } = await supabaseAdmin.rpc(
      "check_and_auto_partition_at_1m"
    );
    if (errPartition) {
      console.warn("⚠️ Cron: check_and_auto_partition_at_1m warning:", errPartition.message);
    } else if (isPartitioned) {
      console.log(
        "🚀 Cron: ad_impressions reached 1 Million rows! Automatic table partitioning executed successfully."
      );
    }
  } catch (err: any) {
    console.error(
      "❌ Cron: Unexpected error inspecting auto-partitioning threshold:",
      err.message || err
    );
  }
}

export async function forfeitDormantAccountsTask(
  ctx: Pick<DatabaseCleanupContext, "cronBatchId" | "archiveRows">
): Promise<void> {
  try {
    console.log("🧹 Cron: Checking for 60-day inactive accounts with unclaimed balances...");
    const { data: dormancyRpcRes, error: dormancyRpcErr } = await supabaseAdmin.rpc(
      "forfeit_dormant_user_balances_60_days"
    );

    if (dormancyRpcErr) {
      console.warn(
        "⚠️ Cron: RPC forfeit_dormant_user_balances_60_days failed, executing hardened fallback:",
        dormancyRpcErr.message
      );
      const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
      const { data: candidateUsers } = await supabaseAdmin
        .from("users")
        .select(
          "id, email, username, balance, ad_account_status, is_affiliate, is_career, is_admin, role, last_active_at, referral_code"
        )
        .lt("last_active_at", sixtyDaysAgo)
        .or("ad_account_status.is.null,ad_account_status.neq.deactivated")
        .limit(500);

      const eligibleUsers = (candidateUsers || []).filter((u: any) => {
        const status = String(u?.ad_account_status || "").toLowerCase().trim();
        if (status === "deactivated" || status === "perm_banned" || status === "banned") {
          return false;
        }
        return !isExemptFromBarriersAndInactivity(u.email, u);
      });

      const { isProtectedAdminAccount } = await import("@/lib/security/adminRbac");
      const { recordDeactivatedTombstonePreservingReason } = await import(
        "@/lib/security/deactivatedTombstone"
      );

      let forfeitedCount = 0;
      const nowIso = new Date().toISOString();
      for (const u of eligibleUsers) {
        const emailLower = String(u.email || "").toLowerCase().trim();
        if (!emailLower) continue;

        // Protect active RBAC / env admins before touching balance or calling RPC
        if (await isProtectedAdminAccount(emailLower)) {
          console.warn(
            `⚠️ Cron dormancy fallback skipped protected admin account id=${String(u.id || "")}`
          );
          continue;
        }

        // Guard against pending/processing/held withdrawals (fail closed on DB errors)
        const pendingQ: any = supabaseAdmin
          .from("payments")
          .select("id")
          .eq("user_email", emailLower)
          .eq("type", "withdrawal");
        const pendingRes =
          typeof pendingQ?.or === "function"
            ? await pendingQ
                .or(
                  "status.in.(pending,processing,queued,hold_review,pending_recon),metadata->>security_status.in.(hold_review,pending_recon)"
                )
                .limit(1)
            : typeof pendingQ?.in === "function"
            ? await pendingQ
                .in("status", ["pending", "processing", "queued", "hold_review", "pending_recon"])
                .limit(1)
            : { data: null, error: null };
        if (pendingRes?.error || (Array.isArray(pendingRes?.data) && pendingRes.data.length > 0)) {
          console.warn(
            `⚠️ Cron dormancy fallback skipped user id=${String(u.id || "")} due to pending withdrawal or lookup failure.`
          );
          continue;
        }

        const bal = Number(u.balance || 0);
        let deactivated = false;
        let rpcSavedAudienceCleaned = false;
        let rpcHasMoreSavedAudience = false;
        let forfeitPseudonym = emailLower;
        let forfeitedAmount = bal;

        // Run deactivate_user_atomic FIRST and check non-throwing JSONB codes
        // (`ADMIN_PROTECTED`, `LOCK_TIMEOUT`, `DEACTIVATION_FAILED`) BEFORE zeroing
        // balance or inserting `forfeited_balances`. Never archive raw PII `users`
        // rows into `recovery_trash`.
        const { data: rpcRes, error: rpcErr } = await supabaseAdmin
          .rpc("deactivate_user_atomic", { p_email: emailLower })
          .then(
            (r: any) => r,
            (err: any) => ({ data: null, error: err })
          );

        if (!rpcErr && rpcRes && typeof rpcRes === "object") {
          const rpcCode = String((rpcRes as any).code || "").trim();
          if (
            rpcCode === "ADMIN_PROTECTED" ||
            rpcCode === "LOCK_TIMEOUT" ||
            rpcCode === "DEACTIVATION_FAILED" ||
            (rpcRes as any).success === false
          ) {
            console.warn(
              `⚠️ Cron dormancy fallback skipped user id=${String(u.id || "")} (deactivate_user_atomic returned ${rpcCode || "success=false"}).`
            );
            continue;
          }
          if ((rpcRes as any).success === true) {
            deactivated = true;
            rpcSavedAudienceCleaned = (rpcRes as any).saved_audience_cleaned === true;
            rpcHasMoreSavedAudience = (rpcRes as any).has_more_saved_audience === true;
            if ((rpcRes as any).has_more_downlines === true) {
              try {
                const { error: enqueueErr } = await supabaseAdmin.rpc(
                  "enqueue_deactivated_downline_job",
                  {
                    p_email: emailLower,
                    p_referral_code: u.referral_code || null,
                  }
                );
                if (enqueueErr) {
                  console.error(
                    "⚠️ Cron dormancy failed to enqueue deactivated downline job:",
                    enqueueErr.message || enqueueErr
                  );
                }
              } catch (enqueueEx) {
                console.error(
                  "⚠️ Cron dormancy exception enqueuing deactivated downline job:",
                  enqueueEx
                );
              }
            }
            if (typeof (rpcRes as any).ledger_pseudonym === "string" && (rpcRes as any).ledger_pseudonym.trim()) {
              forfeitPseudonym = (rpcRes as any).ledger_pseudonym.trim();
            }
            if (
              (rpcRes as any).previous_balance !== undefined &&
              (rpcRes as any).previous_balance !== null &&
              Number.isFinite(Number((rpcRes as any).previous_balance)) &&
              Number((rpcRes as any).previous_balance) >= 0
            ) {
              forfeitedAmount = Number((rpcRes as any).previous_balance);
            }
          }
        }

        if (!deactivated) {
          // RPC unavailable: conditionally deactivate & zero balance FIRST (with balance,
          // last_active_at, and non-perm-ban status guards) so concurrent re-activation,
          // balance change, or permanent ban never causes a false tombstone or bogus forfeiture.
          let updQ: any = supabaseAdmin
            .from("users")
            .update({
              balance: 0,
              monetized: "false",
              monetization_clicks: 0,
              atw_tier: "ATW1",
              ad_account_status: "deactivated",
            })
            .eq("id", u.id)
            .eq("balance", bal);
          if (typeof updQ?.lt === "function") {
            updQ = updQ.lt("last_active_at", sixtyDaysAgo);
          }
          if (typeof updQ?.or === "function") {
            updQ = updQ.or("ad_account_status.is.null,ad_account_status.not.in.(perm_banned,banned,deactivated)");
          }
          const updFinal =
            typeof updQ?.select === "function" ? await updQ.select("id") : await updQ;
          if (updFinal?.error) {
            console.error(
              `❌ Cron dormancy fallback failed to zero user id=${String(u.id || "")}:`,
              updFinal.error.message || updFinal.error
            );
            continue;
          }
          if (Array.isArray(updFinal?.data) && updFinal.data.length === 0) {
            console.warn(
              `⚠️ Cron dormancy fallback skipped user id=${String(u.id || "")} (row modified concurrently).`
            );
            continue;
          }
          const tombRes = await recordDeactivatedTombstonePreservingReason(supabaseAdmin, {
            email: emailLower,
            reason: "60_day_inactivity",
            deactivatedAt: nowIso,
          });
          if (!tombRes.ok) {
            console.error(
              `❌ Cron dormancy fallback failed to record tombstone for user id=${String(u.id || "")}`
            );
          }
          deactivated = true;
        }

        if (deactivated && !(rpcSavedAudienceCleaned && !rpcHasMoreSavedAudience) && u.id) {
          try {
            const { deleteSavedAudienceForUserBounded } = await import("@/lib/ads/savedAudienceServer");
            await deleteSavedAudienceForUserBounded(String(u.id), supabaseAdmin);
          } catch (audErr) {
            console.warn("⚠️ Cron dormancy saved audience GDPR cleanup warning:", audErr);
          }
        }

        if (deactivated && forfeitedAmount > 0) {
          const isPseudo = forfeitPseudonym !== emailLower;
          await supabaseAdmin
            .from("forfeited_balances")
            .insert({
              user_email: forfeitPseudonym,
              username: isPseudo ? null : (u.username || null),
              amount: forfeitedAmount,
              currency: "NGN",
              reason: "60-day dormant inactivity forfeiture",
              status: "PENDING",
              created_at: nowIso,
            })
            .then(
              () => {},
              () => {}
            );
          forfeitedCount++;
        }

        try {
          const { default: redis, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady()) {
            await Promise.allSettled([
              redis.set(`deactivated:${emailLower}`, "1", "EX", 2592000),
              redis.del(`auth:status:${emailLower}`),
              redis.del(`user:profile:${emailLower}`),
              redis.del(`profile:${emailLower}`),
            ]);
          }
        } catch {}

        // Best-effort ClickHouse GDPR erasure + anti-resurrection tombstone for dormant-deactivated accounts
        let ch: Record<string, any> | null = null;
        const persistDeferredErasure = async (mod: Record<string, any> | null) => {
          if (!mod) return "";
          let userHash = "";
          try {
            if (typeof mod.hashUserEmailForClickHouse === "function") {
              userHash = String(mod.hashUserEmailForClickHouse(emailLower) || "");
            }
          } catch {}
          if (!userHash) return "";
          await Promise.allSettled([
            typeof mod.recordClickHouseUserErasureTombstone === "function"
              ? Promise.resolve().then(() => mod.recordClickHouseUserErasureTombstone(userHash))
              : Promise.resolve(),
            typeof mod.enqueuePendingClickHouseErasure === "function"
              ? Promise.resolve().then(() => mod.enqueuePendingClickHouseErasure(userHash))
              : Promise.resolve(),
          ]);
          return userHash;
        };
        try {
          ch = (await import("@/lib/clickhouse")) as Record<string, any>;
          if (typeof ch.deleteClickHouseUserData === "function") {
            const erased = await ch.deleteClickHouseUserData(emailLower);
            if (erased === false) {
              const userHash = await persistDeferredErasure(ch);
              console.error(
                JSON.stringify({
                  level: "error",
                  severity: "CRITICAL",
                  event: "clickhouse_user_erasure_deferred",
                  source: "cron_dormancy_forfeiture",
                  has_hash: Boolean(userHash),
                  ts: new Date().toISOString(),
                })
              );
            }
          }
        } catch (chErr: any) {
          const userHash = await persistDeferredErasure(ch);
          console.error(
            JSON.stringify({
              level: "error",
              severity: "CRITICAL",
              event: "clickhouse_user_erasure_exception",
              source: "cron_dormancy_forfeiture",
              has_hash: Boolean(userHash),
              error: String(chErr?.message || chErr || "unknown")
                .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
                .slice(0, 200),
              ts: new Date().toISOString(),
            })
          );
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
    console.error(
      "❌ Cron: Error executing 60-day inactive balance forfeiture:",
      err.message || err
    );
  }
}

export async function pruneExpiredSessionDataTask(): Promise<void> {
  try {
    let totalSessions = 0;
    let totalEvents = 0;
    for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
      const { data, error } = await supabaseAdmin.rpc("prune_expired_session_data_batch", {
        p_retention_days: 90,
        p_batch_limit: 5000,
      });
      if (error) {
        console.warn("⚠️ Cron: prune_expired_session_data_batch skipped:", error.message);
        return;
      }
      const s = Math.max(0, Number((data as any)?.sessionsDeleted || 0));
      const e = Math.max(0, Number((data as any)?.eventsDeleted || 0));
      totalSessions += s;
      totalEvents += e;
      if (s < 5000 && e < 5000) break;
    }
    if (totalSessions > 0 || totalEvents > 0) {
      console.log(
        `🧹 Cron: Pruned ${totalSessions} expired session(s) and ${totalEvents} security event(s) (>90d).`
      );
    }
  } catch (err: any) {
    console.warn("⚠️ Cron: Session retention prune warning:", err?.message || err);
  }
}

export async function pruneEphemeralOperationalTablesTask(): Promise<void> {
  try {
    let totalWindows = 0;
    let totalBmWindows = 0;
    let totalWebhooks = 0;
    let totalCta = 0;
    for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
      const { data, error } = await supabaseAdmin.rpc("prune_ephemeral_operational_tables_batch", {
        p_window_hours: 48,
        p_bookmark_dedup_days: 95,
        p_webhook_retention_days: 60,
        p_cta_retention_days: 90,
        p_batch_limit: 5000,
      });
      if (error) {
        console.warn("⚠️ Cron: prune_ephemeral_operational_tables_batch skipped:", error.message);
        break;
      }
      const w = Math.max(0, Number((data as any)?.windowsDeleted || 0));
      const bm = Math.max(0, Number((data as any)?.bookmarkWindowsDeleted || 0));
      const wh = Math.max(0, Number((data as any)?.webhooksDeleted || 0));
      const cta = Math.max(0, Number((data as any)?.ctaClicksDeleted || 0));
      totalWindows += w;
      totalBmWindows += bm;
      totalWebhooks += wh;
      totalCta += cta;
      const hasMoreFlag = (data as any)?.hasMore;
      const stoppedEarly = Boolean((data as any)?.stoppedEarly);
      if (hasMoreFlag === false || stoppedEarly) break;
      if (w === 0 && bm === 0 && wh === 0 && cta === 0) break;
      if (typeof hasMoreFlag !== "boolean" && w < 5000 && bm < 5000 && wh < 5000 && cta < 5000) {
        break;
      }
    }
    if (totalWindows > 0 || totalBmWindows > 0 || totalWebhooks > 0 || totalCta > 0) {
      console.log(
        `🧹 Cron: Pruned ephemeral rows (windows=${totalWindows}, bmWindows=${totalBmWindows}, webhooks=${totalWebhooks}, completedCta=${totalCta}).`
      );
    }
  } catch (err: any) {
    console.warn("⚠️ Cron: Ephemeral table TTL prune warning:", err?.message || err);
  }
}

export async function pruneOldTrafficFallbackShardsTask(): Promise<void> {
  // Prune fallback traffic shards independently so an unrelated RPC hiccup never stalls retention.
  try {
    const batchLimit = 5000;
    let totalDailyDeleted = 0;
    let totalGeoDeleted = 0;
    for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
      const fbRes = await supabaseAdmin.rpc("prune_old_traffic_fallback_shards", {
        p_retain_days: 120,
      });
      if (fbRes?.error) {
        const code = String((fbRes.error as { code?: string }).code || "");
        if (code !== "42883" && code !== "PGRST202" && code !== "42P01") {
          console.warn("⚠️ Cron: prune_old_traffic_fallback_shards warning:", fbRes.error.message);
        }
        return;
      }
      const data = fbRes?.data as { dailyDeleted?: unknown; geoDeleted?: unknown } | null | undefined;
      const dailyDeleted = Math.max(0, Number(data?.dailyDeleted || 0) || 0);
      const geoDeleted = Math.max(0, Number(data?.geoDeleted || 0) || 0);
      totalDailyDeleted += dailyDeleted;
      totalGeoDeleted += geoDeleted;
      if (dailyDeleted < batchLimit && geoDeleted < batchLimit) break;
    }
    if (totalDailyDeleted > 0 || totalGeoDeleted > 0) {
      console.log(
        `🧹 Cron: Pruned fallback traffic shards (daily=${totalDailyDeleted}, geo=${totalGeoDeleted}).`
      );
    }
  } catch (err: any) {
    console.warn("⚠️ Cron: Fallback traffic shard prune warning:", err?.message || err);
  }
}

export async function pruneExpiredReplayGuardKeysTask(): Promise<void> {
  try {
    const batchLimit = 5000;
    let totalDeleted = 0;
    for (let batch = 0; batch < CRON_DELETE_MAX_BATCHES; batch++) {
      const { data, error } = await supabaseAdmin.rpc("prune_expired_replay_guard_keys", {
        p_limit: batchLimit,
      });
      if (error) {
        console.warn("⚠️ Cron: prune_expired_replay_guard_keys skipped:", error.message);
        return;
      }
      const rawDeleted =
        typeof data === "number" || (typeof data === "string" && data.trim() !== "")
          ? Number(data)
          : NaN;
      if (!Number.isFinite(rawDeleted) || rawDeleted <= 0) break;
      const deleted = Math.floor(rawDeleted);
      totalDeleted += deleted;
      if (deleted < batchLimit) break;
    }
    if (totalDeleted > 0) {
      console.log(`🧹 Cron: Pruned ${totalDeleted} expired replay_guard_keys row(s).`);
    }
  } catch (err: unknown) {
    console.warn(
      "⚠️ Cron: Replay guard key prune warning:",
      err instanceof Error ? err.message : String(err)
    );
  }
}

export async function logDbGrowthSnapshotTask(): Promise<void> {
  try {
    const { data, error } = await supabaseAdmin.rpc("get_db_growth_snapshot");
    if (error || !data) {
      return;
    }
    const totalBytes = Math.max(0, Number((data as any)?.trackedTotalBytes || 0));
    const totalGb = Number((totalBytes / 1024 ** 3).toFixed(2));
    const tables = Array.isArray((data as any)?.tables) ? (data as any).tables : [];
    const topTable = tables[0] as
      | { table_name?: string; est_rows?: number; total_bytes?: number }
      | undefined;

    if (totalGb >= 6 || (topTable && Number(topTable.est_rows || 0) >= 10_000_000)) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "db_growth_threshold_alert",
          trackedTotalGb: totalGb,
          topTable: topTable?.table_name || null,
          topTableEstRows: Number(topTable?.est_rows || 0),
          topTableGb: Number(((Number(topTable?.total_bytes || 0)) / 1024 ** 3).toFixed(2)),
        })
      );
    }

    // Keep future monthly partitions ready for any already-partitioned table (no-op otherwise)
    await Promise.allSettled(
      ["payments", "ledger_entries", "ad_impressions", "webhook_events"].map((tbl) =>
        supabaseAdmin.rpc("ensure_monthly_partitions", {
          p_parent_table: tbl,
          p_months_behind: 0,
          p_months_ahead: 3,
        })
      )
    );
  } catch (err: any) {
    console.warn("⚠️ Cron: DB growth snapshot warning:", err?.message || err);
  }
}

export async function pruneTransferIdempotencyKeysTask(): Promise<void> {
  try {
    const redis = (await import("@/lib/redis")).default;
    const fortyEightHoursAgoMs = Date.now() - 48 * 60 * 60 * 1000;
    const expiredKeys = await redis.zrangebyscore(
      "idempotency:transfer:zset",
      0,
      fortyEightHoursAgoMs
    );
    if (expiredKeys && expiredKeys.length > 0) {
      const pipeline = redis.pipeline();
      expiredKeys.forEach((keyId) => {
        pipeline.del(`idempotency:transfer:${keyId}`);
      });
      pipeline.zremrangebyscore("idempotency:transfer:zset", 0, fortyEightHoursAgoMs);
      await pipeline.exec();
      console.log(
        `🧹 Cron: Purged ${expiredKeys.length} aged (>48h) transfer idempotency records from Redis.`
      );
    }
  } catch (err: any) {
    console.warn("⚠️ Cron: Idempotency pruning warning:", err?.message || err);
  }
}
