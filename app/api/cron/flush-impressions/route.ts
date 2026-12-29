import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";
import { flushAtwScoreBufferToDB } from "@/lib/atwBuffer";
import { flushMarketTelemetryBuffersToDB } from "@/lib/admin/marketTelemetryBuffer";
import { flushBookmarkBuffersToDB } from "@/lib/bookmarks/bookmarkBuffers";
import { flushTrafficRollupsToDB } from "@/lib/analytics/trafficRollupService";
import { flushAllClickHouseQueues, getClickHouseClient, isClickHouseCircuitOpen } from "@/lib/clickhouse";
import { verifyAdminUser } from "@/lib/authHelper";
import redisConnection, * as redisModule from "@/lib/redis";
import { runWithFencedDistributedLock } from "@/lib/redis/fencedLock";
import {
  PIN_SHARDS_FLUSH_LOCK_KEY,
  drainAdPinShardsBatches,
} from "@/lib/bookmarks/pinShardDeltas";
import {
  AD_GEO_FLUSH_LOCK_KEY,
  flushAdGeoBuffersToDB,
} from "@/lib/ads/adGeoBuffer";
import supabaseAdmin from "@/lib/utils/dbAdmin";

export const dynamic = "force-dynamic";

function isTimingSafeCronMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

/**
 * Scheduled/Triggered Impression & Write-Behind Flush Endpoint.
 * Uses independent per-job distributed Redis locks (`lock:flush:impressions:<job>`)
 * with owner-token Lua release, periodic TTL renewal, and lock-loss fencing (`isLockLost`)
 * so a slow shard/job never blocks healthy sibling jobs or silently loses its lock mid-flush.
 */
const FLUSH_JOB_LOCK_TTL_MS = 30_000;
const FLUSH_JOB_LOCK_RENEW_MS = 10_000;
const CLICKHOUSE_CRON_FLUSH_TIMEOUT_MS = 8_000;

const FLUSH_CRON_LOCK_KEYS = {
  ad_impressions: "lock:flush:impressions:ad_impressions",
  atw_scores: "lock:flush:impressions:atw_scores",
  market_telemetry: "lock:flush:impressions:market_telemetry",
  bookmark_buffers: "lock:flush:impressions:bookmark_buffers",
  traffic_rollups: "lock:flush:impressions:traffic_rollups",
  commission_shards: "lock:flush:impressions:commission_shards",
  yield_shards: "lock:flush:impressions:yield_shards",
  pitch_shards: "lock:flush:impressions:pitch_shards",
  pin_shards: PIN_SHARDS_FLUSH_LOCK_KEY,
  ad_geo: AD_GEO_FLUSH_LOCK_KEY,
  saved_audience_shards: "lock:flush:impressions:saved_audience_shards",
  clickhouse_queues: "lock:flush:impressions:clickhouse_queues",
} as const;

function logFlushShardError(job: string, err: unknown): void {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && "message" in err
        ? String((err as { message?: unknown }).message)
        : String(err);
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : undefined;
  console.error(
    JSON.stringify({
      event: "flush_impressions_shard_error",
      job,
      code: code || undefined,
      error: message,
      timestamp: new Date().toISOString(),
    })
  );
}

function logFlushJobWarning(event: string, job: string, reason: string): void {
  console.warn(
    JSON.stringify({
      event,
      job,
      reason,
      timestamp: new Date().toISOString(),
    })
  );
}

export async function GET(request: NextRequest) {
  return handleFlushImpressions(request, false);
}

export async function POST(request: NextRequest) {
  return handleFlushImpressions(request, true);
}

async function handleFlushImpressions(request: NextRequest, allowAdminSession: boolean) {
  try {
    const authHeader = request.headers.get("authorization") || "";
    const cronSecret = (process.env.CRON_SECRET || "").trim();

    const isCronAuthorized = Boolean(
      cronSecret && isTimingSafeCronMatch(authHeader, `Bearer ${cronSecret}`)
    );
    let isUserAdmin = false;

    if (!isCronAuthorized && allowAdminSession) {
      const admin = await verifyAdminUser(request).catch(() => null);
      if (admin?.email) {
        isUserAdmin = true;
      }
    }

    if (!isCronAuthorized && !isUserAdmin) {
      import("@/lib/security/securitySignals")
        .then((m) =>
          m.recordSecuritySignal("cron_unauthorized_probe", {
            req: request,
            detail: "cron: flush-impressions",
          })
        )
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (
      !(isRedisAvailable() && typeof (redisConnection as any)?.set === "function") &&
      process.env.NODE_ENV === "production" &&
      !process.env.VITEST
    ) {
      return NextResponse.json(
        { success: false, error: "Distributed flush lock unavailable." },
        { status: 503 }
      );
    }

    const failedJobs: string[] = [];
    const skippedJobs: string[] = [];
    const abortedJobs: string[] = [];
    let attemptedJobs = 0;

    const runLockedJob = async <T>(
      jobName: string,
      lockKey: string,
      fn: (ctx: { isLockLost: () => boolean }) => Promise<T>,
      fallback: T
    ): Promise<T> => {
      attemptedJobs += 1;
      const locked = await runWithFencedDistributedLock(
        lockKey,
        async (ctx) => {
          return await fn({ isLockLost: ctx.isLockLost });
        },
        {
          ttlMs: FLUSH_JOB_LOCK_TTL_MS,
          renewIntervalMs: FLUSH_JOB_LOCK_RENEW_MS,
          failClosedInProd: true,
          failClosedOnError: true,
          eventPrefix: "flush_impressions_lock",
        }
      ).catch((lockErr) => {
        logFlushShardError(`${jobName}:lock`, lockErr);
        return { acquired: false as const, reason: "acquire_error" as const, error: lockErr };
      });

      if (!locked.acquired) {
        if (locked.reason === "acquire_error" || locked.reason === "redis_unavailable") {
          failedJobs.push(jobName);
          logFlushShardError(`${jobName}:lock_acquire`, locked.error || locked.reason);
        } else {
          skippedJobs.push(jobName);
          logFlushJobWarning("flush_impressions_job_lock_held", jobName, locked.reason || "lock_held");
        }
        return fallback;
      }

      if (locked.lockLost || (locked.value && typeof locked.value === "object" && (locked.value as any).aborted)) {
        abortedJobs.push(jobName);
        logFlushJobWarning("flush_impressions_job_lock_lost", jobName, "aborted_on_lock_loss");
      }

      return locked.value ?? fallback;
    };

    const runShardJob = async <T>(
      jobName: string,
      lockKey: string,
      fn: (ctx: { isLockLost: () => boolean }) => Promise<T>,
      fallback: T
    ): Promise<T> => {
      try {
        return await runLockedJob(
          jobName,
          lockKey,
          async (ctx) => {
            try {
              return await fn(ctx);
            } catch (err) {
              failedJobs.push(jobName);
              logFlushShardError(jobName, err);
              return fallback;
            }
          },
          fallback
        );
      } catch (err) {
        failedJobs.push(jobName);
        logFlushShardError(jobName, err);
        return fallback;
      }
    };

    const runRpcShardJob = async (
      jobName: string,
      lockKey: string,
      fn: (ctx: { isLockLost: () => boolean }) => PromiseLike<{ error?: unknown } | null | undefined>
    ) => {
      await runLockedJob(
        jobName,
        lockKey,
        async (ctx) => {
          try {
            const res = await fn(ctx);
            if (res && typeof res === "object" && res.error) {
              failedJobs.push(jobName);
              logFlushShardError(jobName, res.error);
            }
          } catch (err) {
            failedJobs.push(jobName);
            logFlushShardError(jobName, err);
          }
          return null;
        },
        null
      );
    };

    const [result, atwResult, marketTelemetry, bookmarkResult, trafficResult] = await Promise.all([
      runShardJob(
        "impression_buffers",
        FLUSH_CRON_LOCK_KEYS.ad_impressions,
        (ctx) => flushImpressionBuffersToDB({ shouldAbort: ctx.isLockLost }),
        {
          flushedImpressions: 0,
          flushedClicks: 0,
          flushedUserAdImpressions: 0,
          flushedUserClickProgress: 0,
        }
      ),
      runShardJob(
        "atw_score_buffer",
        FLUSH_CRON_LOCK_KEYS.atw_scores,
        (ctx) => flushAtwScoreBufferToDB({ shouldAbort: ctx.isLockLost }),
        {
          flushedUsers: 0,
          totalScoreFlushed: 0,
        }
      ),
      runShardJob(
        "market_telemetry_buffers",
        FLUSH_CRON_LOCK_KEYS.market_telemetry,
        (ctx) => flushMarketTelemetryBuffersToDB({ shouldAbort: ctx.isLockLost }),
        {
          flushedCtaClicks: 0,
          flushedImpressions: 0,
        }
      ),
      runShardJob(
        "bookmark_buffers",
        FLUSH_CRON_LOCK_KEYS.bookmark_buffers,
        (ctx) => flushBookmarkBuffersToDB({ shouldAbort: ctx.isLockLost }),
        {
          flushedMessages: 0,
          flushedCounts: 0,
          flushedViews: 0,
          cleanedBookmarkRows: 0,
        }
      ),
      runShardJob(
        "traffic_rollups",
        FLUSH_CRON_LOCK_KEYS.traffic_rollups,
        () => flushTrafficRollupsToDB(3),
        {
          flushedDays: 0,
          flushedGeoRows: 0,
        }
      ),
      runRpcShardJob("agent_commission_shards", FLUSH_CRON_LOCK_KEYS.commission_shards, () =>
        supabaseAdmin.rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 })
      ),
      runRpcShardJob("affiliate_yield_shards", FLUSH_CRON_LOCK_KEYS.yield_shards, () =>
        supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null })
      ),
      runRpcShardJob("ad_pitch_shards", FLUSH_CRON_LOCK_KEYS.pitch_shards, async (ctx) => {
        // Mirror ad_pin_shards: loop up to 5 batches (<= 2,500 ads) under the pitch shard lock
        const maxBatches = 5;
        for (let i = 0; i < maxBatches; i++) {
          if (ctx.isLockLost()) {
            return { error: null };
          }
          const res = await supabaseAdmin.rpc("flush_ad_pitch_shards_batch", { p_max_ads: 500 });
          if (res?.error) {
            const code = String((res.error as any)?.code || "");
            if (code === "42883" || code === "PGRST202" || code === "42P01") {
              return { error: null };
            }
            return res;
          }
          const payload = res?.data as Record<string, unknown> | null | undefined;
          if (payload && typeof payload === "object" && payload.success === false) {
            const code = String(payload.code || "");
            if (code === "BUSY") {
              console.warn(
                JSON.stringify({
                  event: "flush_impressions_shard_busy",
                  job: "ad_pitch_shards",
                  code,
                  error: String(payload.error || "Pitch shard flush deferred due to lock contention."),
                  timestamp: new Date().toISOString(),
                })
              );
              return { error: null };
            }
            return {
              error: {
                code: code || "RPC_FAILED",
                message: String(payload.error || "flush_ad_pitch_shards_batch returned success=false"),
              },
            };
          }
          if (!payload || typeof payload !== "object") {
            break;
          }
          const flushedAds = Number(payload.flushed_ads || 0) || 0;
          const drainedRows = Number(payload.drained_rows || 0) || 0;
          const droppedOrphans = Number(payload.dropped_orphans || 0) || 0;
          const madeProgress = flushedAds > 0 || drainedRows > 0 || droppedOrphans > 0;
          if (typeof payload.has_more === "boolean") {
            if (!payload.has_more || !madeProgress) break;
          } else {
            break;
          }
        }
        return { error: null };
      }),
      runRpcShardJob("ad_pin_shards", FLUSH_CRON_LOCK_KEYS.pin_shards, async (ctx) => {
        // Loops up to 5 batches (<= 2,500 ads) under the shared pin shard lock
        const res = await drainAdPinShardsBatches(supabaseAdmin as any, {
          maxAds: 500,
          maxBatches: 5,
          isLockLost: ctx.isLockLost,
        });
        return res.error ? { error: res.error } : { error: null };
      }),
      runShardJob(
        "ad_geo_buffers",
        FLUSH_CRON_LOCK_KEYS.ad_geo,
        (ctx) => flushAdGeoBuffersToDB({ shouldAbort: ctx.isLockLost }),
        {
          flushedAds: 0,
          flushedViews: 0,
          flushedClicks: 0,
          recoveredOrphans: 0,
        }
      ),
      runRpcShardJob("saved_audience_stats_shards", FLUSH_CRON_LOCK_KEYS.saved_audience_shards, async () => {
        const res = await supabaseAdmin.rpc("flush_advertiser_audience_stats_shards_batch", {
          p_max_advertisers: 500,
        });
        if (res?.error) {
          const code = String((res.error as any)?.code || "");
          if (code === "42883" || code === "PGRST202" || code === "42P01") {
            return { error: null };
          }
          return res;
        }
        const payload = res?.data as Record<string, unknown> | null | undefined;
        if (payload && typeof payload === "object" && payload.success === false) {
          const code = String(payload.code || "");
          if (code === "BUSY") {
            return { error: null };
          }
          return {
            error: {
              code: code || "RPC_FAILED",
              message: String(
                payload.error || "flush_advertiser_audience_stats_shards_batch returned success=false"
              ),
            },
          };
        }
        return res;
      }),
    ]);

    // Note: full-scan refresh_admin_market_rollups intentionally moved off 60s flush-impressions
    // hot path (handled in reconcile-ledger / scheduled rollup job).

    // Safety-net ClickHouse queue flush (bounded budget so cron never stalls on slow ClickHouse).
    let flushedClickHouseQueues = false;
    if (getClickHouseClient() && !isClickHouseCircuitOpen()) {
      flushedClickHouseQueues = await runShardJob(
        "clickhouse_queues",
        FLUSH_CRON_LOCK_KEYS.clickhouse_queues,
        async () => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            let timedOut = false;
            const flushPromise = flushAllClickHouseQueues().catch((err) => {
              if (!timedOut) failedJobs.push("clickhouse_queues");
              logFlushShardError("clickhouse_queues", err);
              return false;
            });
            return await Promise.race([
              flushPromise,
              new Promise<boolean>((resolve) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  failedJobs.push("clickhouse_queues");
                  logFlushShardError("clickhouse_queues_timeout", `Timed out after ${CLICKHOUSE_CRON_FLUSH_TIMEOUT_MS}ms`);
                  resolve(false);
                }, CLICKHOUSE_CRON_FLUSH_TIMEOUT_MS);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        false
      );
    }

    const hasFailures = failedJobs.length > 0;
    const allSkipped = !hasFailures && attemptedJobs > 0 && skippedJobs.length === attemptedJobs;
    return NextResponse.json(
      {
        success: !hasFailures,
        ...(allSkipped ? { skipped: true, reason: "lock_held" } : {}),
        timestamp: new Date().toISOString(),
        flushedImpressions: result.flushedImpressions,
        flushedClicks: result.flushedClicks,
        flushedUserAdImpressions: result.flushedUserAdImpressions ?? 0,
        flushedUserClickProgress: result.flushedUserClickProgress ?? 0,
        flushedAtwUsers: atwResult.flushedUsers,
        flushedMarketCtaClicks: marketTelemetry.flushedCtaClicks,
        flushedMarketImpressions: marketTelemetry.flushedImpressions,
        flushedBookmarkMessages: bookmarkResult.flushedMessages,
        flushedBookmarkCounts: bookmarkResult.flushedCounts,
        flushedBookmarkViews: bookmarkResult.flushedViews,
        cleanedBookmarkRows: bookmarkResult.cleanedBookmarkRows,
        flushedTrafficDays: trafficResult.flushedDays,
        flushedTrafficGeoRows: trafficResult.flushedGeoRows,
        flushedClickHouseQueues,
        ...(skippedJobs.length > 0 ? { skippedJobs } : {}),
        ...(abortedJobs.length > 0 ? { abortedJobs } : {}),
        ...(hasFailures ? { failedJobs } : {}),
      },
      { status: hasFailures ? 500 : 200 }
    );
  } catch (error: any) {
    console.error("❌ Cron flush impressions error:", error);
    return NextResponse.json(
      { success: false, error: "Internal error" },
      { status: 500 }
    );
  }
}
