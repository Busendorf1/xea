import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";

const RELEASE_LOCK_IF_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface JobDefinition {
  name: string;
  maxIntervalSeconds: number; // Maximum time allowed before self-healing trigger
  lockTtlSeconds: number;
  run: () => Promise<any>;
}

const JOBS: Record<string, JobDefinition> = {
  "flush-impression-buffer": {
    name: "flush-impression-buffer",
    maxIntervalSeconds: 10, // 10 seconds fail-safe
    lockTtlSeconds: 8,
    run: async () => {
      const { flushImpressionBuffersToDB } = await import("@/lib/impressionBuffer");
      return flushImpressionBuffersToDB();
    },
  },
  "approved-campaigns-cleanup": {
    name: "approved-campaigns-cleanup",
    maxIntervalSeconds: 300, // 5 minutes
    lockTtlSeconds: 60,
    run: async () => {
      const { cleanupExpiredApprovedCampaigns } = await import("./cleanupService");
      return cleanupExpiredApprovedCampaigns(true);
    },
  },
  "process-rollover": {
    name: "process-rollover",
    maxIntervalSeconds: 180, // 3 minutes self-healing catch-up between daily crons
    lockTtlSeconds: 120,
    run: async () => {
      const { runRolloverSweep } = await import("./rolloverService");
      return runRolloverSweep({ batchSize: 200, maxBatches: 5 });
    },
  },
  "database-cleanup": {
    name: "database-cleanup",
    maxIntervalSeconds: 43200, // 12 hours
    lockTtlSeconds: 300,
    run: async () => {
      const { default: supabaseAdmin } = await import("@/lib/utils/dbAdmin");
      const { runRolloverSweep } = await import("./rolloverService");
      const { cleanupExpiredApprovedCampaigns } = await import("./cleanupService");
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

/**
 * Self-healing job dispatcher.
 * Checks if any critical maintenance job is overdue.
 * If overdue, acquires a distributed Redis lock and runs asynchronously in the background.
 * Guarantees execution regardless of whether Vercel cron fires or fails.
 */
export async function triggerSelfHealingJobsIfDue(): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - lastLocalCheckEpoch < LOCAL_CHECK_THROTTLE_SECONDS) {
    return;
  }
  lastLocalCheckEpoch = nowSec;

  if (!isRedisReady()) return;

  for (const [jobKey, job] of Object.entries(JOBS)) {
    try {
      const lastRunKey = `cron:last_run:${jobKey}`;
      const lockKey = `cron:lock:${jobKey}`;

      const lastRunStr = await redisConnection.get(lastRunKey).catch(() => null);
      const lastRun = lastRunStr ? parseInt(lastRunStr, 10) : 0;
      const now = Math.floor(Date.now() / 1000);

      if (now - lastRun >= job.maxIntervalSeconds) {
        // Overdue! Attempt to acquire distributed lock with unique owner UUID
        const lockOwner = crypto.randomUUID();
        const locked = await redisConnection.set(lockKey, lockOwner, "EX", job.lockTtlSeconds, "NX").catch(() => null);
        if (locked) {
          // Lock acquired: execute in background
          (async () => {
            try {
              console.log(`⚡ Self-healing Cron Orchestrator: Running overdue job [${jobKey}]...`);
              await job.run();
              await redisConnection.set(lastRunKey, now.toString(), "EX", 86400 * 7).catch(() => {});
              console.log(`✅ Self-healing Cron Orchestrator: Completed job [${jobKey}] successfully.`);
            } catch (err: any) {
              console.error(`❌ Self-healing job [${jobKey}] failed:`, err);
            } finally {
              if (typeof (redisConnection as any).eval === "function") {
                await (redisConnection as any).eval(RELEASE_LOCK_IF_OWNER_LUA, 1, lockKey, lockOwner).catch(() => {});
              } else {
                await redisConnection.del(lockKey).catch(() => {});
              }
            }
          })().catch(() => {});
        }
      }
    } catch (e) {
      // Non-blocking fail-safe
    }
  }
}
