import crypto from "crypto";
import { after } from "next/server";
import redisConnection, * as redisModule from "@/lib/redis";

function isRedisAvailable(): boolean {
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

const RELEASE_LOCK_IF_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface JobDefinition {
  name: string;
  maxIntervalSeconds: number; // Maximum time allowed before self-healing trigger
  lockTtlMs: number;
  run: () => Promise<any>;
}

async function drainAdPitchShardsBounded(
  supabaseAdmin: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<any> },
  maxBatches = 4,
  maxAds = 500
): Promise<void> {
  try {
    for (let i = 0; i < maxBatches; i++) {
      const res = await supabaseAdmin.rpc("flush_ad_pitch_shards_batch", { p_max_ads: maxAds });
      if (res?.error) {
        const code = String(res.error?.code || "");
        if (code !== "42883" && code !== "PGRST202" && code !== "42P01") {
          console.warn("⚠️ Pitch shard drain warning:", res.error?.message || res.error);
        }
        break;
      }
      const payload = res?.data as Record<string, unknown> | null | undefined;
      if (!payload || typeof payload !== "object") break;
      if (payload.success === false) break;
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
}

const JOBS: Record<string, JobDefinition> = {
  "impressions": {
    name: "impressions",
    maxIntervalSeconds: 10, // 10 seconds fail-safe (aligned lock key: lock:flush:impressions)
    lockTtlMs: 30_000,
    run: async () => {
      const [
        { flushImpressionBuffersToDB },
        { flushAtwScoreBufferToDB },
        { flushBookmarkBuffersToDB },
        { default: supabaseAdmin },
      ] = await Promise.all([
        import("@/lib/impressionBuffer"),
        import("@/lib/atwBuffer"),
        import("@/lib/bookmarks/bookmarkBuffers"),
        import("@/lib/utils/dbAdmin"),
      ]);
      const [impRes, atwRes, bookmarkRes] = await Promise.all([
        flushImpressionBuffersToDB(),
        flushAtwScoreBufferToDB().catch(() => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
        flushBookmarkBuffersToDB().catch(() => ({
          flushedMessages: 0,
          flushedCounts: 0,
          flushedViews: 0,
          cleanedBookmarkRows: 0,
        })),
        supabaseAdmin
          .rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 })
          .then(() => {}, () => {}),
        supabaseAdmin
          .rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null })
          .then(() => {}, () => {}),
        drainAdPitchShardsBounded(supabaseAdmin, 4, 500),
        import("@/lib/bookmarks/pinShardDeltas")
          .then(({ flushAdPinShardsWithLock }) => flushAdPinShardsWithLock({ maxAds: 500, maxBatches: 4 }))
          .then(() => {}, () => {}),
        Promise.all([
          import("@/lib/ads/adGeoBuffer"),
          import("@/lib/redis/fencedLock"),
        ])
          .then(([{ AD_GEO_FLUSH_LOCK_KEY, flushAdGeoBuffersToDB }, { runWithFencedDistributedLock }]) =>
            runWithFencedDistributedLock(
              AD_GEO_FLUSH_LOCK_KEY,
              (ctx) => flushAdGeoBuffersToDB({ shouldAbort: ctx.isLockLost }),
              {
                ttlMs: 30_000,
                renewIntervalMs: 10_000,
                failClosedInProd: false,
                allowWhenRedisUnavailable: false,
                eventPrefix: "flush_ad_geo_lock",
              }
            )
          )
          .then(() => {}, () => {}),
      ]);
      return { impRes, atwRes, bookmarkRes };
    },
  },
  "approved-campaigns-cleanup": {
    name: "approved-campaigns-cleanup",
    maxIntervalSeconds: 300, // 5 minutes
    lockTtlMs: 60_000,
    run: async () => {
      const { cleanupExpiredApprovedCampaigns } = await import("./cleanupService");
      return cleanupExpiredApprovedCampaigns(true);
    },
  },
  "process-rollover": {
    name: "process-rollover",
    maxIntervalSeconds: 180, // 3 minutes self-healing catch-up between daily crons
    lockTtlMs: 120_000,
    run: async () => {
      const { runRolloverSweep } = await import("./rolloverService");
      return runRolloverSweep({ batchSize: 200, maxBatches: 5 });
    },
  },
  "reconcile-missing-boost-payments": {
    name: "reconcile-missing-boost-payments",
    maxIntervalSeconds: 300, // 5 minutes fail-safe replay (single LLEN when empty)
    lockTtlMs: 60_000,
    run: async () => {
      const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
      return drainMissingBoostPaymentsQueue({ maxItems: 100 });
    },
  },
  "new-signup-supply": {
    name: "new-signup-supply",
    maxIntervalSeconds: 120, // 2 minutes fail-safe (single SCARD when idle)
    lockTtlMs: 30_000,
    run: async () => {
      const [{ refreshDirtyNewSignupSupplyCache }, { default: supabaseAdmin }] = await Promise.all([
        import("@/lib/ads/newSignupSupply"),
        import("@/lib/utils/dbAdmin"),
      ]);
      return refreshDirtyNewSignupSupplyCache(supabaseAdmin, {
        maxAds: 50,
        includeProactiveActive: true,
      });
    },
  },
  "database-cleanup": {
    name: "database-cleanup",
    maxIntervalSeconds: 43200, // 12 hours
    lockTtlMs: 300_000,
    run: async () => {
      const { default: supabaseAdmin } = await import("@/lib/utils/dbAdmin");
      const { runRolloverSweep } = await import("./rolloverService");
      const { cleanupExpiredApprovedCampaigns } = await import("./cleanupService");
      const { flushAtwScoreBufferToDB } = await import("@/lib/atwBuffer");
      const { flushBookmarkBuffersToDB } = await import("@/lib/bookmarks/bookmarkBuffers");
      const { flushAdPinShardsWithLock } = await import("@/lib/bookmarks/pinShardDeltas");
      await Promise.allSettled([
        flushAtwScoreBufferToDB(),
        flushBookmarkBuffersToDB(),
        supabaseAdmin.rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 }),
        supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null }),
        drainAdPitchShardsBounded(supabaseAdmin, 4, 500), // flush_ad_pitch_shards_batch (<= 2,000 ads)
        flushAdPinShardsWithLock({ maxAds: 500, maxBatches: 4 }),
      ]);
      await runRolloverSweep({ batchSize: 200, maxBatches: 10 }).catch(() => {});
      // Archive expired platform ads
      await supabaseAdmin.rpc("archive_expired_platform_ads", { p_batch_size: 250 });
      // Purge expired approved campaigns older than 3 days
      await cleanupExpiredApprovedCampaigns(true).catch(() => {});
    },
  },
};

let lastLocalCheckEpoch = 0;
const LOCAL_CHECK_THROTTLE_SECONDS = 60;
const inFlightCronJobs = new Set<string>();

function scheduleBackgroundTask(task: () => Promise<void>): void {
  try {
    after(task);
  } catch {
    // Fallback when invoked outside Next.js request lifecycle (e.g. standalone workers/tests)
    task().catch(() => {});
  }
}

/**
 * Self-healing job dispatcher.
 * Checks if any critical maintenance job is overdue.
 * If overdue, acquires a distributed Redis lock (`lock:flush:<job>`) and schedules via `next/server` `after()`.
 */
export async function triggerSelfHealingJobsIfDue(): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - lastLocalCheckEpoch < LOCAL_CHECK_THROTTLE_SECONDS) {
    return;
  }
  lastLocalCheckEpoch = nowSec;

  if (!isRedisAvailable()) return;

  for (const [jobKey, job] of Object.entries(JOBS)) {
    if (inFlightCronJobs.has(jobKey)) continue;
    try {
      const lastRunKey = `cron:last_run:${jobKey}`;
      const lockKey = `lock:flush:${jobKey}`;

      const lastRunStr = await redisConnection.get(lastRunKey).catch(() => null);
      const lastRun = lastRunStr ? parseInt(lastRunStr, 10) : 0;
      const now = Math.floor(Date.now() / 1000);

      if (now - lastRun >= job.maxIntervalSeconds) {
        const lockOwner = crypto.randomUUID();
        const locked = await redisConnection
          .set(lockKey, lockOwner, "PX", job.lockTtlMs, "NX")
          .catch(() => null);
        if (locked) {
          inFlightCronJobs.add(jobKey);
          scheduleBackgroundTask(async () => {
            try {
              console.log(`⚡ Self-healing Cron Orchestrator: Running overdue job [${jobKey}]...`);
              const jobRes = await job.run();
              const skippedDueToContention = Boolean(
                jobRes &&
                  typeof jobRes === "object" &&
                  jobRes.skipped === true &&
                  jobRes.reason &&
                  jobRes.reason !== "queue_empty" &&
                  jobRes.reason !== "idle"
              );
              const hasHealthyBacklog = Boolean(
                jobRes &&
                  typeof jobRes === "object" &&
                  typeof jobRes.remainingEstimate === "number" &&
                  jobRes.remainingEstimate > 0 &&
                  Number(jobRes.requeued || 0) === 0 &&
                  (Number(jobRes.replayed || 0) > 0 || Number(jobRes.deduped || 0) > 0)
              );
              if (!skippedDueToContention && !hasHealthyBacklog) {
                await redisConnection.set(lastRunKey, now.toString(), "EX", 86400 * 7).catch(() => {});
              }
              console.log(`✅ Self-healing Cron Orchestrator: Completed job [${jobKey}] successfully.`);
            } catch (err: any) {
              console.error(`❌ Self-healing job [${jobKey}] failed:`, err);
            } finally {
              inFlightCronJobs.delete(jobKey);
              if (typeof (redisConnection as any).eval === "function") {
                await (redisConnection as any)
                  .eval(RELEASE_LOCK_IF_OWNER_LUA, 1, lockKey, lockOwner)
                  .catch(() => {});
              } else {
                const cur = await redisConnection.get(lockKey).catch(() => null);
                if (cur === lockOwner) {
                  await redisConnection.del(lockKey).catch(() => {});
                }
              }
            }
          });
        }
      }
    } catch {
      // Non-blocking fail-safe
    }
  }
}
