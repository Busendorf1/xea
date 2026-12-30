import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, * as redisModule from "@/lib/redis";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "@/lib/security/replayGuardDb";
import {
  archiveRowsToRecoveryTrash,
  purgeExpiredRecoveryTrash,
} from "@/lib/services/recoveryService";
import {
  advanceHighlightBroadeningStagesTask,
  archiveExpiredPlatformAdsTask,
  classifyAndPurgeExpiredCompletedAdsTask,
  deleteTableRowsInBoundedBatches,
  flushRealtimeBuffersAndShards,
  forfeitDormantAccountsTask,
  inspectAutoPartitionThresholdTask,
  logDbGrowthSnapshotTask,
  pruneEphemeralOperationalTablesTask,
  pruneExpiredReplayGuardKeysTask,
  pruneExpiredSessionDataTask,
  pruneOldTrafficFallbackShardsTask,
  pruneTransferIdempotencyKeysTask,
  purgeExpiredApprovedCampaignsTask,
  purgeExpiredHighlightsTask,
  purgeExpiredNotificationsAndReadsTask,
  purgeResolvedHelpTicketsTask,
  resetInactiveMonetizedUsersTask,
  runRolloverSweepTask,
  type DatabaseCleanupContext,
} from "@/lib/cron/databaseCleanupTasks";

const RELEASE_CLEANUP_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function isTimingSafeCronMatch(actual: string, expected: string): boolean {
  const bufA = Buffer.from(actual, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isRedisAvailable(): boolean {
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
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
  let lockInDb = false;

  try {
    // 1. Authenticate the request using constant-time comparison
    const authHeader = req.headers.get("authorization") || "";
    const cronSecret = process.env.CRON_SECRET || "";

    if (!cronSecret || !isTimingSafeCronMatch(authHeader, `Bearer ${cronSecret}`)) {
      console.warn("⚠️ Unauthorized cron database-cleanup attempt.");
      import("@/lib/security/securitySignals")
        .then((m) => m.recordSecuritySignal("cron_unauthorized_probe", { req, detail: "cron: database-cleanup" }))
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
      try {
        let strictRunner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
        try {
          strictRunner = (
            redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> }
          ).runWithRedisErrorsThrown;
        } catch {
          strictRunner = undefined;
        }
        const doSet = () => redisConnection.set(lockKey, lockOwner, "PX", 300_000, "NX");
        const acquired = await (typeof strictRunner === "function" ? strictRunner(doSet) : doSet());
        if (acquired) {
          lockAcquired = true;
        } else if (isRedisAvailable()) {
          return NextResponse.json({
            success: true,
            skipped: true,
            reason: "lock_held",
          });
        }
      } catch {
        // Transient Redis error/timeout: fall through to PostgreSQL distributed lock fallback below
      }
    }
    if (!lockAcquired && process.env.NODE_ENV === "production" && !process.env.VITEST) {
      const dbLock = await dbAcquireReplayGuard({
        setNx: [{ key: lockKey, value: lockOwner, ttlSeconds: 300 }],
      });
      if (dbLock.ok) {
        lockAcquired = true;
        lockInDb = true;
      } else if (!dbLock.unavailable) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: "lock_held",
        });
      } else {
        return NextResponse.json(
          { error: "Distributed cleanup lock unavailable." },
          { status: 503 }
        );
      }
    }

    const cronBatchId = crypto.randomUUID();
    const ctx: DatabaseCleanupContext = {
      cronBatchId,
      archiveRows: archiveRowsToRecoveryTrash,
      deleteBatch: (table, applyFilters, batchSize, maxBatches, archiveMeta) =>
        deleteTableRowsInBoundedBatches(
          table,
          applyFilters,
          batchSize,
          maxBatches,
          archiveMeta,
          archiveRowsToRecoveryTrash
        ),
    };

    console.log("🧹 Cron: Starting database-cleanup task...");

    // Flush buffered impressions/clicks, ATW deltas, bookmark buffers, agent commission shards & affiliate yield shards
    await flushRealtimeBuffersAndShards();

    // Safety-net retry for any pending ClickHouse GDPR erasures (non-fatal, zero ClickHouse calls when empty)
    try {
      const ch = (await import("@/lib/clickhouse")) as Record<string, any>;
      if (
        typeof ch.processPendingClickHouseErasures === "function" &&
        !(typeof ch.isClickHouseCircuitOpen === "function" && ch.isClickHouseCircuitOpen())
      ) {
        await ch.processPendingClickHouseErasures();
      }
    } catch {}

    // Refresh O(1) ad capacity rollup stats (advisory-locked + TABLESAMPLE at scale, non-fatal)
    try {
      await supabaseAdmin.rpc("refresh_ad_capacity_stats");
    } catch {}

    // Purge approved campaigns not published after 3 days
    await purgeExpiredApprovedCampaignsTask();

    // 1.5. Transition eligible paid campaigns into Rollover Mode & roll unspent daily caps
    await runRolloverSweepTask();

    // 2. Archive expired active platform campaigns (moving them from addsactive -> completed_ads)
    await archiveExpiredPlatformAdsTask();

    // 3. Classify & copy expired completed ads in bounded batches by exact ID
    await classifyAndPurgeExpiredCompletedAdsTask(ctx);

    // 4. Purge highlights past their actual expires_at / scheduled_end_at / campaign_days
    await purgeExpiredHighlightsTask(ctx);

    // 4.5. Advance active highlight broadening_stage (0 -> 1 at >=50%, 1 -> 2 at >=80%)
    await advanceHighlightBroadeningStagesTask();

    // 5. Archive closed help tickets older than 365 days (preserving history)
    await purgeResolvedHelpTicketsTask(ctx);

    // 6. Purge notifications older than 15 days & read_announcements older than 16 days
    await purgeExpiredNotificationsAndReadsTask(ctx);

    // 7. Reset 30-day inactive monetized users (Exempts Admin, Career, and Affiliate accounts)
    await resetInactiveMonetizedUsersTask(ctx);

    // 8. Auto-partition inspector
    await inspectAutoPartitionThresholdTask();

    // 9. Forfeit balances & deactivate accounts inactive for 60+ days
    await forfeitDormantAccountsTask(ctx);

    // 10. Prune persistent financial transfer idempotency keys older than 48 hours from Redis
    await pruneTransferIdempotencyKeysTask();

    // 11. Permanently purge recovery_trash entries past their 30-day retention window
    try {
      const trashRes = await purgeExpiredRecoveryTrash(2000, 10);
      if (trashRes.purgedCount > 0 || trashRes.partitionsDropped > 0) {
        console.log(
          `🗑️ Cron: Purged ${trashRes.partitionsDropped} partition(s) and ${trashRes.purgedCount} recovery_trash record(s) (hasMore=${trashRes.hasMore}).`
        );
      }
    } catch {}

    // 11b. Prune expired revoked sessions & security events (>90d) in bounded batches
    await pruneExpiredSessionDataTask();

    // 11c. Prune ephemeral operational tables (8h windows >48h, bm dedup >95d, webhooks >60d, completed CTA >90d)
    await pruneEphemeralOperationalTablesTask();

    // 11c1. Prune expired PostgreSQL replay_guard_keys fallback rows in bounded batches
    await pruneExpiredReplayGuardKeysTask();

    // 11c1b. Prune old sharded traffic fallback rows (>120d) independently in bounded batches
    await pruneOldTrafficFallbackShardsTask();

    // 11c2. Drain queued mega-agent deactivation downlines (has_more_downlines > 5,000) in bounded batches
    try {
      await supabaseAdmin.rpc("drain_deactivated_downlines_batch", {
        p_batch_size: 1000,
        p_max_jobs: 5,
      });
    } catch {}

    // 11d. O(1) DB growth snapshot alert & monthly partition pre-provisioning (for partitioned tables)
    await logDbGrowthSnapshotTask();

    // 12. 24-hour moderation SLA audit for overdue pending ad reports (Guidelines §6)
    let overdueReportsCount = 0;
    try {
      const slaCutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { count } = await supabaseAdmin
        .from("reported_ads")
        .select("id", { count: "estimated", head: true })
        .eq("status", "pending")
        .lt("created_at", slaCutoffIso);
      overdueReportsCount = Number(count || 0);
      if (overdueReportsCount > 0) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "moderation_sla_breach",
            overdueReportsCount,
            slaHours: 24,
          })
        );
      }
    } catch {}

    console.log("🧹 Cron: Database-cleanup task completed successfully.");

    return NextResponse.json({
      success: true,
      message: "Database cleanup completed successfully.",
      overdueReportsCount,
    });
  } catch (err: any) {
    console.error("❌ Cron: Unexpected crash in database-cleanup:", err);
    return NextResponse.json({ error: err.message || "Cron task failed" }, { status: 500 });
  } finally {
    if (lockAcquired) {
      if (lockInDb) {
        await dbReleaseReplayGuard([lockKey], lockOwner);
      } else if (isRedisAvailable()) {
        try {
          if (typeof (redisConnection as any)?.eval === "function") {
            await (redisConnection as any).eval(RELEASE_CLEANUP_LOCK_LUA, 1, lockKey, lockOwner);
          } else if (typeof (redisConnection as any)?.get === "function") {
            const cur = await redisConnection.get(lockKey).catch(() => null);
            if (cur === lockOwner && typeof (redisConnection as any)?.del === "function") {
              await redisConnection.del(lockKey).catch(() => {});
            }
          }
        } catch {}
      }
    }
  }
}
