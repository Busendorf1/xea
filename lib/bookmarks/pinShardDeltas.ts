import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { runWithFencedDistributedLock } from "@/lib/redis/fencedLock";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PIN_DELTA_BATCH = 200;
const MAX_PIN_DELTA_TOTAL = 600;

/**
 * Shared distributed lock key used by every caller that drains `public.ad_pin_shards`
 * (`flush-impressions`, `cronOrchestrator`, `databaseCleanupTasks`) so concurrent
 * flushes never collide with `BUSY` contention.
 */
export const PIN_SHARDS_FLUSH_LOCK_KEY = "lock:flush:impressions:pin_shards";

export interface DrainPinShardsOptions {
  maxAds?: number;
  maxBatches?: number;
  isLockLost?: () => boolean;
}

export interface DrainPinShardsResult {
  error: unknown;
  batches: number;
  flushedAds: number;
  skippedAds: number;
  drainedRows: number;
  droppedOrphans: number;
  busy: boolean;
  hasMore: boolean;
  aborted: boolean;
}

/**
 * Drains `public.ad_pin_shards` in bounded batches via `flush_ad_pin_shards_batch`.
 * Stops early when empty, `has_more === false`, `BUSY`, missing RPC, error, or lock loss.
 */
export async function drainAdPinShardsBatches(
  client: { rpc: (fn: string, params?: Record<string, unknown>) => PromiseLike<any> } = supabaseAdmin as any,
  options: DrainPinShardsOptions = {}
): Promise<DrainPinShardsResult> {
  const maxAds = Math.min(1000, Math.max(1, Math.floor(options.maxAds ?? 500)));
  const maxBatches = Math.min(20, Math.max(1, Math.floor(options.maxBatches ?? 5)));
  const out: DrainPinShardsResult = {
    error: null,
    batches: 0,
    flushedAds: 0,
    skippedAds: 0,
    drainedRows: 0,
    droppedOrphans: 0,
    busy: false,
    hasMore: false,
    aborted: false,
  };

  if (!client || typeof client.rpc !== "function") return out;

  for (let i = 0; i < maxBatches; i++) {
    if (options.isLockLost?.()) {
      out.aborted = true;
      break;
    }

    const res = await client.rpc("flush_ad_pin_shards_batch", { p_max_ads: maxAds });
    if (res?.error) {
      const code = String((res.error as any)?.code || "");
      if (code === "42883" || code === "PGRST202" || code === "42P01") {
        return out;
      }
      out.error = res.error;
      return out;
    }

    const payload = res?.data as Record<string, unknown> | null | undefined;
    if (!payload || typeof payload !== "object") {
      break;
    }

    if (payload.success === false) {
      const code = String(payload.code || "");
      if (code === "BUSY") {
        out.busy = true;
        out.hasMore = Boolean(payload.has_more ?? true);
        console.warn(
          JSON.stringify({
            event: "flush_impressions_shard_busy",
            job: "ad_pin_shards",
            code,
            error: String(payload.error || "Pin shard flush deferred due to lock contention."),
            timestamp: new Date().toISOString(),
          })
        );
        return out;
      }
      out.error = {
        code: code || "RPC_FAILED",
        message: String(payload.error || "flush_ad_pin_shards_batch returned success=false"),
      };
      return out;
    }

    out.batches += 1;
    const flushedAds = Number(payload.flushed_ads || 0) || 0;
    const skippedAds = Number(payload.skipped_ads || 0) || 0;
    const drainedRows = Number(payload.drained_rows || 0) || 0;
    const droppedOrphans = Number(payload.dropped_orphans || 0) || 0;
    out.flushedAds += flushedAds;
    out.skippedAds += skippedAds;
    out.drainedRows += drainedRows;
    out.droppedOrphans += droppedOrphans;

    const madeProgress = flushedAds > 0 || drainedRows > 0 || droppedOrphans > 0;
    if (typeof payload.has_more === "boolean") {
      out.hasMore = payload.has_more;
      if (!payload.has_more || !madeProgress) break;
    } else {
      out.hasMore = false;
      break;
    }
  }

  return out;
}

/**
 * Coordinates `flush_ad_pin_shards_batch` under the shared distributed Redis lock
 * so `cronOrchestrator` and `databaseCleanupTasks` never collide with `flush-impressions`.
 */
export async function flushAdPinShardsWithLock(
  options: { maxAds?: number; maxBatches?: number; ttlMs?: number } = {}
): Promise<DrainPinShardsResult & { acquired: boolean }> {
  const locked = await runWithFencedDistributedLock(
    PIN_SHARDS_FLUSH_LOCK_KEY,
    (ctx) =>
      drainAdPinShardsBatches(supabaseAdmin as any, {
        maxAds: options.maxAds ?? 500,
        maxBatches: options.maxBatches ?? 4,
        isLockLost: ctx.isLockLost,
      }),
    {
      ttlMs: options.ttlMs ?? 30_000,
      renewIntervalMs: 10_000,
      failClosedInProd: false,
      allowWhenRedisUnavailable: true,
      eventPrefix: "flush_pin_shards_lock",
    }
  ).catch(() => ({ acquired: false as const, value: undefined }));

  if (!locked.acquired || !locked.value) {
    return {
      acquired: false,
      error: null,
      batches: 0,
      flushedAds: 0,
      skippedAds: 0,
      drainedRows: 0,
      droppedOrphans: 0,
      busy: true,
      hasMore: false,
      aborted: false,
    };
  }

  return { acquired: true, ...locked.value };
}

/**
 * Reads un-flushed pin counter deltas from `public.ad_pin_shards` via the
 * bounded `get_ad_pin_shard_deltas` RPC (<= 200 unique ad IDs per RPC call,
 * chunked up to 600 total so large campaign pages never drop deltas).
 * Pass `{ usePrimary: true }` when overlaying rows read from `supabaseAdmin`
 * so primary+replica lag cannot double-count freshly flushed deltas.
 * Returns `{}` safely while the migration is pending or on transient errors.
 */
export async function getPendingPinShardDeltas(
  adIds: string[],
  options?: { usePrimary?: boolean }
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const uniqueValidIds = Array.from(
    new Set(
      adIds
        .map((id) => String(id || "").trim())
        .filter((id) => UUID_REGEX.test(id))
    )
  );
  if (uniqueValidIds.length > MAX_PIN_DELTA_TOTAL) {
    console.warn(
      JSON.stringify({
        event: "pin_shard_deltas_truncated",
        requested: uniqueValidIds.length,
        cap: MAX_PIN_DELTA_TOTAL,
      })
    );
  }
  const validIds = uniqueValidIds.slice(0, MAX_PIN_DELTA_TOTAL);

  if (validIds.length === 0) return out;

  const db = options?.usePrimary ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
  if (typeof (db as any)?.rpc !== "function") return out;

  const chunks: string[][] = [];
  for (let i = 0; i < validIds.length; i += MAX_PIN_DELTA_BATCH) {
    chunks.push(validIds.slice(i, i + MAX_PIN_DELTA_BATCH));
  }

  try {
    const results = await Promise.all(
      chunks.map((chunk) =>
        Promise.resolve(
          db.rpc("get_ad_pin_shard_deltas", {
            p_ad_ids: chunk,
          })
        ).catch(() => null)
      )
    );
    for (const res of results) {
      if (!res || res.error || !Array.isArray(res.data)) continue;
      for (const row of res.data as Array<Record<string, any>>) {
        const adId = String(row?.ad_id || "").trim();
        if (!adId) continue;
        const pinDelta = Number(row?.pin_delta ?? 0) || 0;
        if (pinDelta !== 0) {
          out[adId] = pinDelta;
        }
      }
    }
  } catch {
    // Non-fatal while migration is pending or RPC is unavailable
  }

  return out;
}

/**
 * Non-mutating read-your-writes overlay of un-flushed `ad_pin_shards` deltas
 * onto campaign rows returned by advertiser/admin read endpoints.
 */
export function applyPinShardDeltasToRows<T extends Record<string, any>>(
  rows: T[],
  deltas: Record<string, number>
): T[] {
  if (!Array.isArray(rows) || rows.length === 0 || !deltas || Object.keys(deltas).length === 0) {
    return rows;
  }
  return rows.map((row) => {
    const id = String(row?.id || "").trim();
    const delta = id ? deltas[id] : undefined;
    if (!delta) return row;
    return {
      ...row,
      pin_count: Math.max(0, Number(row?.pin_count ?? 0) + delta),
    };
  });
}
