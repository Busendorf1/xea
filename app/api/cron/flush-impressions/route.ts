import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";
import { flushAtwScoreBufferToDB } from "@/lib/atwBuffer";
import { flushMarketTelemetryBuffersToDB } from "@/lib/admin/marketTelemetryBuffer";
import { flushBookmarkBuffersToDB } from "@/lib/bookmarks/bookmarkBuffers";
import { isAdminEmail } from "@/lib/adminHelper";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import redisConnection, * as redisModule from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";

export const dynamic = "force-dynamic";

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
  const lockKey = "lock:flush:impressions";
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

  try {
    const authHeader = request.headers.get("authorization");
    const cronSecret = process.env.CRON_SECRET;

    const isCronAuthorized = cronSecret && authHeader === `Bearer ${cronSecret}`;
    let isUserAdmin = false;

    if (!isCronAuthorized) {
      const email = await getAuthenticatedEmail(request).catch(() => null);
      if (email && isAdminEmail(email)) {
        isUserAdmin = true;
      }
    }

    if (!isCronAuthorized && !isUserAdmin && process.env.NODE_ENV === "production") {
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
          timestamp: new Date().toISOString(),
        });
      }
      lockAcquired = true;
    }

    const [result, atwResult, marketTelemetry, bookmarkResult] = await Promise.all([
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
      supabaseAdmin
        .rpc("flush_agent_commission_shards_atomic", { p_target_email: null, p_limit: 500 })
        .then(() => {}, () => {}),
      supabaseAdmin
        .rpc("flush_affiliate_yield_shards_atomic", { p_target_email: null })
        .then(() => {}, () => {}),
    ]);

    if (isRedisAvailable() && typeof (redisConnection as any)?.set === "function") {
      redisConnection
        .set("lock:refresh:market_rollups", "1", "EX", 60, "NX")
        .then((acquiredLock: string | null) => {
          if (acquiredLock) {
            Promise.resolve(supabaseAdmin.rpc("refresh_admin_market_rollups")).catch(() => {});
          }
        })
        .catch(() => {});
    }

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
    });
  } catch (error: any) {
    console.error("❌ Cron flush impressions error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Internal error" },
      { status: 500 }
    );
  } finally {
    if (lockAcquired && isRedisAvailable() && typeof (redisConnection as any)?.del === "function") {
      await redisConnection.del(lockKey).catch(() => {});
    }
  }
}
