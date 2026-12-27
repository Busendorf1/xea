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
import supabaseAdmin from "@/lib/utils/dbAdmin";

export const dynamic = "force-dynamic";

function isTimingSafeCronMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isRedisAvailable(): boolean {
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

/**
 * Scheduled/Triggered Impression Flush Endpoint.
 * Protected by distributed Redis lock `lock:flush:impressions` (NX PX 120000) with owner-token Lua release
 * so concurrent triggers never race and slow multi-shard ticks do not prematurely lose the lock.
 */
const FLUSH_CRON_LOCK_TTL_MS = 120_000;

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

export async function GET(request: NextRequest) {
  return handleFlushImpressions(request, false);
}

export async function POST(request: NextRequest) {
  return handleFlushImpressions(request, true);
}

async function handleFlushImpressions(request: NextRequest, allowAdminSession: boolean) {
  const lockKey = "lock:flush:impressions";
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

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

    if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
      const acquired = await redisConnection
        .set(lockKey, lockOwner, "PX", FLUSH_CRON_LOCK_TTL_MS, "NX")
        .catch((err) => {
          logFlushShardError("lock_acquire", err);
          return null;
        });
      if (!acquired) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: "lock_held",
          timestamp: new Date().toISOString(),
        });
      }
      lockAcquired = true;
    } else if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return NextResponse.json(
        { success: false, error: "Distributed flush lock unavailable." },
        { status: 503 }
      );
    }

    const failedJobs: string[] = [];
    const runShardJob = async <T>(jobName: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        failedJobs.push(jobName);
        logFlushShardError(jobName, err);
        return fallback;
      }
    };

    const runRpcShardJob = async (jobName: string, fn: () => PromiseLike<{ error?: unknown } | null | undefined>) => {
      try {
        const res = await fn();
        if (res && typeof res === "object" && res.error) {
          failedJobs.push(jobName);
          logFlushShardError(jobName, res.error);
        }
      } catch (err) {
        failedJobs.push(jobName);
        logFlushShardError(jobName, err);
      }
    };

    const [result, atwResult, marketTelemetry, bookmarkResult, trafficResult] = await Promise.all([
      runShardJob("impression_buffers", () => flushImpressionBuffersToDB(), {
        flushedImpressions: 0,
        flushedClicks: 0,
        flushedUserAdImpressions: 0,
        flushedUserClickProgress: 0,
      }),
      runShardJob("atw_score_buffer", () => flushAtwScoreBufferToDB(), {
        flushedUsers: 0,
        totalScoreFlushed: 0,
      }),
      runShardJob("market_telemetry_buffers", () => flushMarketTelemetryBuffersToDB(), {
        flushedCtaClicks: 0,
        flushedImpressions: 0,
      }),
      runShardJob("bookmark_buffers", () => flushBookmarkBuffersToDB(), {
        flushedMessages: 0,
        flushedCounts: 0,
        flushedViews: 0,
        cleanedBookmarkRows: 0,
      }),
      runShardJob("traffic_rollups", () => flushTrafficRollupsToDB(3), {
        flushedDays: 0,
        flushedGeoRows: 0,
      }),
      runRpcShardJob("agent_commission_shards", () =>
        supabaseAdmin.rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 })
      ),
      runRpcShardJob("affiliate_yield_shards", () =>
        supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null })
      ),
    ]);

    // Note: full-scan refresh_admin_market_rollups intentionally moved off 60s flush-impressions
    // hot path (handled in reconcile-ledger / scheduled rollup job).

    // Safety-net ClickHouse queue flush (bounded budget so cron never stalls on slow ClickHouse).
    let flushedClickHouseQueues = false;
    if (getClickHouseClient() && !isClickHouseCircuitOpen()) {
      const CLICKHOUSE_CRON_FLUSH_TIMEOUT_MS = 8_000;
      flushedClickHouseQueues = await runShardJob(
        "clickhouse_queues",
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
                  logFlushShardError("clickhouse_queues_timeout", "Timed out after 8000ms");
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
    return NextResponse.json(
      {
        success: !hasFailures,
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
  } finally {
    if (lockAcquired && isRedisAvailable()) {
      if (typeof (redisConnection as any)?.eval === "function") {
        await (redisConnection as any)
          .eval(
            'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0',
            1,
            lockKey,
            lockOwner
          )
          .catch(() => {});
      } else if (typeof (redisConnection as any)?.get === "function" && typeof (redisConnection as any)?.del === "function") {
        const cur = await redisConnection.get(lockKey).catch(() => null);
        if (cur === lockOwner) {
          await redisConnection.del(lockKey).catch(() => {});
        }
      }
    }
  }
}
