import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";
import { flushAtwScoreBufferToDB } from "@/lib/atwBuffer";
import { flushMarketTelemetryBuffersToDB } from "@/lib/admin/marketTelemetryBuffer";
import { flushBookmarkBuffersToDB } from "@/lib/bookmarks/bookmarkBuffers";
import { flushTrafficRollupsToDB } from "@/lib/analytics/trafficRollupService";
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
 * Protected by distributed Redis lock `lock:flush:impressions` (NX PX 8000) so concurrent triggers never race.
 */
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
        .set(lockKey, lockOwner, "PX", 30_000, "NX")
        .catch(() => null);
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

    const [result, atwResult, marketTelemetry, bookmarkResult, trafficResult] = await Promise.all([
      flushImpressionBuffersToDB(),
      flushAtwScoreBufferToDB().catch(() => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
      flushMarketTelemetryBuffersToDB().catch(() => ({
        flushedCtaClicks: 0,
        flushedImpressions: 0,
      })),
      flushBookmarkBuffersToDB().catch(() => ({
        flushedMessages: 0,
        flushedCounts: 0,
        flushedViews: 0,
        cleanedBookmarkRows: 0,
      })),
      flushTrafficRollupsToDB(3).catch(() => ({
        flushedDays: 0,
        flushedGeoRows: 0,
      })),
      supabaseAdmin
        .rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 })
        .then(() => {}, () => {}),
      supabaseAdmin
        .rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null })
        .then(() => {}, () => {}),
    ]);

    // Note: full-scan refresh_admin_market_rollups intentionally moved off 60s flush-impressions
    // hot path (handled in reconcile-ledger / scheduled rollup job).

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      flushedImpressions: result.flushedImpressions,
      flushedClicks: result.flushedClicks,
      flushedAtwUsers: atwResult.flushedUsers,
      flushedMarketCtaClicks: marketTelemetry.flushedCtaClicks,
      flushedMarketImpressions: marketTelemetry.flushedImpressions,
      flushedBookmarkMessages: bookmarkResult.flushedMessages,
      flushedBookmarkCounts: bookmarkResult.flushedCounts,
      flushedBookmarkViews: bookmarkResult.flushedViews,
      cleanedBookmarkRows: bookmarkResult.cleanedBookmarkRows,
      flushedTrafficDays: trafficResult.flushedDays,
      flushedTrafficGeoRows: trafficResult.flushedGeoRows,
    });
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
