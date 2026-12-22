import { NextResponse } from "next/server";
import redisConnection, { isRedisQuotaExceeded, isRedisReady } from "@/lib/redis";
import supabaseAdmin, {
  isReadReplicaConfigured,
  isServiceRoleConfigured,
  supabaseReadOnly,
} from "@/lib/utils/dbAdmin";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type CheckStatus = "ok" | "down" | "degraded";

const CHECK_TIMEOUT_MS = 2500;

function withTimeout<T>(promise: PromiseLike<T>, ms = CHECK_TIMEOUT_MS): Promise<T> {
  return Promise.race([
    Promise.resolve(promise),
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

async function checkPrimaryDb(): Promise<CheckStatus> {
  if (!isServiceRoleConfigured() && process.env.NODE_ENV === "production") return "down";
  try {
    const { error } = await withTimeout(
      supabaseAdmin.from("users").select("id").limit(1).maybeSingle()
    );
    return error ? "down" : "ok";
  } catch {
    return "down";
  }
}

async function checkReplicaDb(): Promise<CheckStatus> {
  if (!isReadReplicaConfigured()) return "degraded";
  try {
    const { error } = await withTimeout(
      supabaseReadOnly.from("users").select("id").limit(1).maybeSingle()
    );
    return error ? "down" : "ok";
  } catch {
    return "down";
  }
}

async function checkRedis(): Promise<{ status: CheckStatus; quotaExceeded: boolean }> {
  const quotaExceeded = isRedisQuotaExceeded();
  if (quotaExceeded) return { status: "down", quotaExceeded: true };
  try {
    if (!isRedisReady()) return { status: "down", quotaExceeded: false };
    const pong = await withTimeout(redisConnection.ping());
    return { status: pong === "PONG" ? "ok" : "down", quotaExceeded: false };
  } catch {
    return { status: "down", quotaExceeded: isRedisQuotaExceeded() };
  }
}

/**
 * Readiness probe for load balancers, deploy gates, and uptime monitors.
 * Returns 200 only when primary DB is reachable (and 503 when DB is down or Redis quota/connection fails).
 */
export async function GET() {
  const started = Date.now();
  const [database, replica, redisCheck] = await Promise.all([
    checkPrimaryDb(),
    checkReplicaDb(),
    checkRedis(),
  ]);

  const isDown = database === "down";
  const isDegraded = !isDown && (redisCheck.status !== "ok" || replica !== "ok");
  const status = isDown ? "down" : isDegraded ? "degraded" : "ok";
  const httpStatus = isDown || redisCheck.quotaExceeded ? 503 : 200;

  return NextResponse.json(
    {
      status,
      checks: {
        database,
        readReplica: replica,
        readReplicaConfigured: isReadReplicaConfigured(),
        serviceRoleConfigured: isServiceRoleConfigured(),
        redis: redisCheck.status,
        redisQuotaExceeded: redisCheck.quotaExceeded,
      },
      latencyMs: Date.now() - started,
      timestamp: new Date().toISOString(),
    },
    {
      status: httpStatus,
      headers: { "Cache-Control": "no-store, max-age=0" },
    }
  );
}

export async function HEAD() {
  const [database, redisCheck] = await Promise.all([checkPrimaryDb(), checkRedis()]);
  return new Response(null, {
    status: database === "down" || redisCheck.quotaExceeded ? 503 : 200,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
