import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

export const dynamic = "force-dynamic";

const LOCK_KEY = "REDIS_LOCK:cron:refresh_admin_rollups";
const LOCK_TTL_SECONDS = 300;
const RPC_TIMEOUT_MS = 25_000;
const MIN_REMAINING_MS_FOR_NEXT_PASS = 2_000;
const MAX_INCREMENTAL_PASSES_PER_TICK = 5;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const ROLLUP_RPCS = [
  "refresh_platform_stats_rollup",
  "refresh_admin_master_statement_rollup",
  "refresh_admin_platform_fee_rollup",
] as const;

const CACHE_KEYS_TO_INVALIDATE = [
  "admin:overview:stats:v2",
  "admin:overview:stats",
  "admin:master_statement:metrics",
  "admin:platform_fee:summary",
] as const;

function isTimingSafeCronMatch(actual: string, expected: string): boolean {
  const bufA = Buffer.from(actual, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function runRpcWithTimeout(rpcName: (typeof ROLLUP_RPCS)[number]): Promise<{
  name: (typeof ROLLUP_RPCS)[number];
  ok: boolean;
  durationMs: number;
  iterations: number;
  hasMore: boolean;
  error?: string;
}> {
  const startedAt = Date.now();
  const deadline = startedAt + RPC_TIMEOUT_MS;
  let iterations = 0;
  let hasMore = false;

  // Incremental checkpointed rollups (master statement / platform fee) return
  // { hasMore: true } when backlog exceeds a single batch. Loop within the
  // per-RPC timeout budget so backlogs catch up smoothly across cron ticks.
  for (let pass = 0; pass < MAX_INCREMENTAL_PASSES_PER_TICK; pass++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0 || (pass > 0 && remainingMs < MIN_REMAINING_MS_FOR_NEXT_PASS)) {
      hasMore = true;
      break;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const rpcPromise = Promise.resolve(supabaseAdmin.rpc(rpcName));
      const timeoutPromise = new Promise<{
        data: null;
        error: { message: string };
        timedOut: true;
      }>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            data: null,
            error: { message: `Timed out after ${RPC_TIMEOUT_MS}ms` },
            timedOut: true,
          });
        }, remainingMs);
      });
      const res = (await Promise.race([rpcPromise, timeoutPromise])) as {
        data?: { hasMore?: boolean } | null;
        error?: { message?: string } | null;
        timedOut?: boolean;
      };
      if (res?.timedOut && pass > 0) {
        // At least one earlier batch already committed forward progress during this tick;
        // stop catching up cleanly so caches invalidate and the next tick continues.
        hasMore = true;
        break;
      }
      iterations += 1;

      if (res?.error) {
        return {
          name: rpcName,
          ok: false,
          durationMs: Date.now() - startedAt,
          iterations,
          hasMore: false,
          error: String(res.error.message || "RPC failed").slice(0, 160),
        };
      }

      hasMore = res?.data?.hasMore === true;
      if (!hasMore) {
        break;
      }
    } catch (err: unknown) {
      iterations += 1;
      const msg = err instanceof Error ? err.message : "RPC exception";
      return {
        name: rpcName,
        ok: false,
        durationMs: Date.now() - startedAt,
        iterations,
        hasMore: false,
        error: msg.slice(0, 160),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    name: rpcName,
    ok: true,
    durationMs: Date.now() - startedAt,
    iterations,
    hasMore,
  };
}

export async function GET(req: NextRequest) {
  return handleRefreshAdminRollups(req);
}

export async function POST(req: NextRequest) {
  return handleRefreshAdminRollups(req);
}

async function handleRefreshAdminRollups(req: NextRequest) {
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

  try {
    const authHeader = req.headers.get("authorization") || "";
    const cronSecret = (process.env.CRON_SECRET || "").trim();

    if (!cronSecret || !isTimingSafeCronMatch(authHeader, `Bearer ${cronSecret}`)) {
      import("@/lib/security/securitySignals")
        .then((m) =>
          m.recordSecuritySignal("cron_unauthorized_probe", {
            req,
            detail: "cron: refresh-admin-rollups",
          })
        )
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (isRedisReady() && typeof (redisConnection as { set?: unknown })?.set === "function") {
      try {
        const acquired = await redisConnection.set(LOCK_KEY, lockOwner, "EX", LOCK_TTL_SECONDS, "NX");
        if (acquired !== "OK") {
          return NextResponse.json({
            success: true,
            skipped: true,
            reason: "already_running",
          });
        }
        lockAcquired = true;
      } catch {
        // Proceed without lock if Redis hiccups: all three rollup RPCs are idempotent single-row upserts.
      }
    }

    const results = [];
    for (const rpcName of ROLLUP_RPCS) {
      results.push(await runRpcWithTimeout(rpcName));
    }

    const succeeded = results.filter((r) => r.ok).map((r) => r.name);
    const failed = results.filter((r) => !r.ok);

    if (succeeded.length > 0 && isRedisReady() && typeof redisConnection.del === "function") {
      await Promise.allSettled(
        CACHE_KEYS_TO_INVALIDATE.map((key) => redisConnection.del(key).catch(() => 0))
      );
    }

    const safeResults = results.map(({ name, ok, durationMs, iterations, hasMore }) => ({
      name,
      ok,
      durationMs,
      iterations,
      hasMore,
    }));

    if (failed.length > 0) {
      console.error("❌ Cron refresh-admin-rollups partial/full failure:", failed);
      return NextResponse.json(
        {
          success: false,
          succeeded,
          failed: failed.map((f) => ({ name: f.name, durationMs: f.durationMs })),
          results: safeResults,
        },
        { status: 500, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    return NextResponse.json(
      {
        success: true,
        skipped: false,
        succeeded,
        hasMore: results.some((r) => r.hasMore),
        results: safeResults,
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: unknown) {
    console.error("❌ Cron refresh-admin-rollups failed:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { success: false, error: "Admin rollup refresh failed" },
      { status: 500, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } finally {
    if (lockAcquired && isRedisReady() && typeof (redisConnection as { eval?: unknown })?.eval === "function") {
      await (redisConnection as { eval: (...args: unknown[]) => Promise<unknown> })
        .eval(RELEASE_LOCK_LUA, 1, LOCK_KEY, lockOwner)
        .catch(() => {});
    }
  }
}
