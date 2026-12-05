import redisConnection, * as redisModule from "@/lib/redis";

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) return false;
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") return Boolean(readyFn());
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

/**
 * O(1) live event tick recorder into Redis hashes (2-second ticks for 3m + 1-minute ticks for 2h).
 * Safe best-effort helper — never blocks or throws on hot routes like /api/seen or /api/profile/deactivate.
 */
export async function recordLiveTimeseriesTick(
  metricKey: string,
  delta: number = 1,
  nowMs: number = Date.now()
): Promise<void> {
  if (!metricKey || !Number.isFinite(delta) || delta === 0 || !isRedisAvailable()) {
    return;
  }

  const secBucket = String(Math.floor(nowMs / 2_000) * 2_000);
  const minBucket = String(Math.floor(nowMs / 60_000) * 60_000);
  const secKey = `ts:sec:${metricKey}`;
  const minKey = `ts:min:${metricKey}`;

  try {
    const pipe = redisConnection.pipeline();
    pipe.hincrbyfloat(secKey, secBucket, delta);
    pipe.expire(secKey, 180);
    pipe.hincrbyfloat(minKey, minBucket, delta);
    pipe.expire(minKey, 7200);
    await pipe.exec();
  } catch {
    // Non-blocking best-effort telemetry
  }
}

/**
 * Reads sub-second / minute Redis tick hash map `{ [bucketStartMs]: value }` for instant SEC/MIN charts.
 */
export async function readLiveRedisTicks(
  metricKey: string,
  resolution: "seconds" | "minutes"
): Promise<Record<string, number>> {
  if (!metricKey || !isRedisAvailable() || typeof (redisConnection as any)?.hgetall !== "function") {
    return {};
  }

  const redisKey = resolution === "seconds" ? `ts:sec:${metricKey}` : `ts:min:${metricKey}`;
  try {
    const raw = await redisConnection.hgetall(redisKey);
    if (!raw || typeof raw !== "object") return {};
    const parsed: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      const num = Number(v);
      if (Number.isFinite(num) && num > 0) {
        parsed[k] = num;
      }
    }
    return parsed;
  } catch {
    return {};
  }
}
