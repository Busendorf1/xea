/**
 * Redis Cluster slot & hash-tag helpers (zero Node-only imports; safe in Node, Edge, Deno, and Vitest).
 *
 * Implements the official Redis Cluster CRC16-XMODEM slot calculation (`CRC16(key_or_tag) % 16384`)
 * and canonical processing index helpers so every multi-key Lua script and active `:processing_index`
 * SET stays guaranteed single-slot (`CROSSSLOT`-free).
 */

const REDIS_CLUSTER_SLOT_COUNT = 16384;

const CRC16_XMODEM_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let bit = 0; bit < 8; bit++) {
    if ((crc & 0x8000) !== 0) {
      crc = ((crc << 1) ^ 0x1021) & 0xffff;
    } else {
      crc = (crc << 1) & 0xffff;
    }
  }
  CRC16_XMODEM_TABLE[i] = crc;
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Computes CRC16-XMODEM (CCITT) over UTF-8 bytes per Redis Cluster specification.
 */
export function crc16Xmodem(input: string): number {
  const bytes = UTF8_ENCODER.encode(input);
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = (((crc << 8) & 0xffff) ^ CRC16_XMODEM_TABLE[((crc >> 8) ^ bytes[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

/**
 * Extracts the effective Redis Cluster `{hash_tag}` per the official spec:
 * the substring between the first `{` and the first subsequent `}`, only if non-empty.
 */
export function extractRedisHashTag(key: string): string | null {
  const start = key.indexOf("{");
  if (start === -1) return null;
  const end = key.indexOf("}", start + 1);
  if (end === -1 || end === start + 1) return null;
  return key.slice(start + 1, end);
}

/**
 * Returns the Redis Cluster hash slot (`0..16383`) for `key`.
 */
export function getRedisClusterSlot(key: string): number {
  const tag = extractRedisHashTag(key);
  const effective = tag !== null ? tag : key;
  return crc16Xmodem(effective) % REDIS_CLUSTER_SLOT_COUNT;
}

/**
 * Returns `true` when all provided keys map to the exact same Redis Cluster slot.
 */
export function areSameRedisSlot(...keys: string[]): boolean {
  const nonEmpty = keys.filter((k) => typeof k === "string" && k.length > 0);
  if (nonEmpty.length <= 1) return true;
  const firstSlot = getRedisClusterSlot(nonEmpty[0]);
  for (let i = 1; i < nonEmpty.length; i++) {
    if (getRedisClusterSlot(nonEmpty[i]) !== firstSlot) {
      return false;
    }
  }
  return true;
}

/**
 * Throws a descriptive error if any key differs in Redis Cluster slot.
 */
export function assertSameRedisSlot(label: string, ...keys: string[]): void {
  const nonEmpty = keys.filter((k) => typeof k === "string" && k.length > 0);
  if (nonEmpty.length <= 1) return;
  const firstSlot = getRedisClusterSlot(nonEmpty[0]);
  for (let i = 1; i < nonEmpty.length; i++) {
    const slot = getRedisClusterSlot(nonEmpty[i]);
    if (slot !== firstSlot) {
      throw new Error(
        `Redis Cluster CROSSSLOT violation in ${label}: "${nonEmpty[0]}" (slot ${firstSlot}) != "${nonEmpty[i]}" (slot ${slot})`
      );
    }
  }
}

/**
 * Canonical Redis SET index tracking active in-flight `:processing:*` batch keys for `baseKey`.
 * Because it derives from `baseKey`, it inherits `baseKey`'s `{hash_tag}` automatically.
 */
export function getProcessingIndexKey(baseKey: string): string {
  return `${baseKey}:processing_index`;
}

/**
 * Canonical processing batch key derived from `baseKey` so it shares `baseKey`'s `{hash_tag}`.
 */
export function getProcessingBatchKey(baseKey: string, batchId: string): string {
  return `${baseKey}:processing:${batchId}`;
}

/**
 * Wraps a per-user/per-entity admin velocity key in `{email}` so daily and hourly keys co-locate.
 */
export function getAdminVelocityKey(
  period: "daily" | "hourly",
  cleanEmail: string,
  bucket: string
): string {
  return `admin:velocity:{${cleanEmail}}:${period}:${bucket}`;
}

/**
 * Canonical highlight impression cap keys co-located on `{email}`.
 */
export function getHighlightDailyViewsKey(cleanEmail: string, dateStr: string): string {
  return `hl:views:{${cleanEmail}}:${dateStr}`;
}

export function getHighlightLifetimeViewsKey(cleanEmail: string): string {
  return `hl:views_lifetime:{${cleanEmail}}`;
}

// ── Hot Redis Buffer Hash-Tag Sharding (Rec #20 / 500M+ Cluster Scaling) ─────

const MAX_REDIS_BUFFER_SHARDS = 32;

/**
 * Parses and clamps `REDIS_BUFFER_SHARDS` to an integer in `[1, 32]`.
 * Defaults safely to `1` (legacy unsharded key) when unset or invalid.
 */
export function parseRedisBufferShardCount(raw?: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(MAX_REDIS_BUFFER_SHARDS, Math.max(1, Math.floor(parsed)));
}

/**
 * Reads `REDIS_BUFFER_SHARDS` dynamically from Node (`process.env`) or Deno (`Deno.env`).
 */
export function getRedisBufferShardCount(): number {
  try {
    const g = globalThis as {
      process?: { env?: Record<string, string | undefined> };
      Deno?: { env?: { get?: (name: string) => string | undefined } };
    };
    if (g.process?.env) {
      return parseRedisBufferShardCount(g.process.env.REDIS_BUFFER_SHARDS);
    }
    if (g.Deno?.env?.get) {
      return parseRedisBufferShardCount(g.Deno.env.get("REDIS_BUFFER_SHARDS"));
    }
  } catch {}
  return 1;
}

/**
 * Deterministic UTF-8 FNV-1a 32-bit hash modulo `shardCount` (identical in Node & Edge Deno).
 */
export function computeBufferShardIndex(routingKey: string, shardCount: number): number {
  const count = parseRedisBufferShardCount(shardCount);
  if (count <= 1) return 0;
  const bytes = UTF8_ENCODER.encode(String(routingKey ?? ""));
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % count;
}

/**
 * Formats a sharded buffer key with `:s<shardIndex>` **inside** `{...}` so Redis Cluster
 * distributes shards across distinct hash slots while keeping each shard's `:processing:*`
 * and `:processing_index` co-located in that shard's slot.
 *
 * Examples:
 *   - `formatBufferShardKey("buffer:{clicks_website}", 0)` -> `"buffer:{clicks_website:s0}"`
 *   - `formatBufferShardKey("buffer:user_cta_clicks_pending", 2)` -> `"buffer:{user_cta_clicks_pending:s2}"`
 */
export function formatBufferShardKey(baseKey: string, shardIndex: number): string {
  const idx = Math.max(0, Math.floor(shardIndex));
  const open = baseKey.indexOf("{");
  const close = open === -1 ? -1 : baseKey.indexOf("}", open + 1);
  if (open !== -1 && close > open + 1) {
    return `${baseKey.slice(0, close)}:s${idx}${baseKey.slice(close)}`;
  }
  const sep = baseKey.indexOf(":");
  if (sep !== -1 && sep < baseKey.length - 1) {
    return `${baseKey.slice(0, sep)}:{${baseKey.slice(sep + 1)}:s${idx}}`;
  }
  return `{${baseKey}:s${idx}}`;
}

/**
 * Resolves the target buffer hash key for a write routed by `routingKey`.
 * Returns `baseKey` unchanged when `shardCount === 1` for zero-downtime backward compatibility.
 */
export function resolveBufferShardKey(
  baseKey: string,
  routingKey: string,
  shardCount?: number
): string {
  const count = shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return baseKey;
  return formatBufferShardKey(baseKey, computeBufferShardIndex(routingKey, count));
}

/**
 * Returns all shard keys (`s0..s{N-1}`) when `shardCount > 1`, or `[baseKey]` when `1`.
 */
export function getBufferShardKeys(baseKey: string, shardCount?: number): string[] {
  const count = shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return [baseKey];
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    keys.push(formatBufferShardKey(baseKey, i));
  }
  return keys;
}

/**
 * Returns `[baseKey]` when `shardCount === 1`, or `[baseKey, s0, s1, ..., s{N-1}]` when `> 1`
 * so overlays and flush workers ALWAYS cover both the legacy unsharded key and every shard.
 */
export function getBufferReadKeys(baseKey: string, shardCount?: number): string[] {
  const count = shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return [baseKey];
  return [baseKey, ...getBufferShardKeys(baseKey, count)];
}

/**
 * Returns `[baseKey]` when `shardCount === 1`, or `[baseKey, routedShardKey]` when `> 1`
 * so point reads (`HGET`), claims, and `HDEL` resets hit both the legacy key and exact shard.
 */
export function getBufferRoutedAndLegacyKeys(
  baseKey: string,
  routingKey: string,
  shardCount?: number
): string[] {
  const count = shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return [baseKey];
  const routed = formatBufferShardKey(baseKey, computeBufferShardIndex(routingKey, count));
  return routed === baseKey ? [baseKey] : [baseKey, routed];
}

export interface ClusterShardAwareClient {
  isCluster?: unknown;
  nodes?: unknown;
  _groupsBySlot?: ArrayLike<number | string | undefined>;
}

/**
 * Returns `true` when `client` looks like a Redis Cluster instance (e.g. `ioredis.Cluster`).
 */
export function isRedisClusterClient(client: unknown): boolean {
  if (!client || typeof client !== "object") return false;
  const c = client as ClusterShardAwareClient;
  return Boolean(c.isCluster) || typeof c.nodes === "function";
}

/**
 * Groups keys so every returned array maps to a single Redis Cluster slot allocation group,
 * matching `ioredis`'s `Pipeline.js` (`generateMultiWithNodes`) requirement that all keys in
 * a Cluster pipeline live on the same master node. On standalone clients, returns `[keys]`.
 */
export function groupRedisKeysByClusterShard(
  client: unknown,
  keys: string[]
): string[][] {
  if (keys.length === 0) return [];
  if (keys.length === 1 || !isRedisClusterClient(client)) {
    return [keys];
  }

  const groupsBySlot = (client as ClusterShardAwareClient)._groupsBySlot;
  const hasGroupTable =
    Boolean(groupsBySlot) &&
    typeof groupsBySlot === "object" &&
    typeof groupsBySlot!.length === "number" &&
    groupsBySlot!.length >= REDIS_CLUSTER_SLOT_COUNT;

  const buckets = new Map<string, string[]>();
  for (const key of keys) {
    const slot = getRedisClusterSlot(key);
    const groupId = hasGroupTable ? groupsBySlot![slot] : undefined;
    const bucketKey =
      groupId !== undefined && groupId !== null ? `g:${groupId}` : `s:${slot}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = [];
      buckets.set(bucketKey, bucket);
    }
    bucket.push(key);
  }
  return Array.from(buckets.values());
}

export function isClusterSlotPipelineError(err: unknown): boolean {
  const msg = String((err as { message?: unknown } | null | undefined)?.message || err || "").toLowerCase();
  return msg.includes("crossslot") || msg.includes("same slot");
}

/**
 * Deletes arbitrary Redis keys without triggering `CROSSSLOT` or `ioredis` Cluster
 * pipeline slot-allocation errors. On standalone clients, sends chunked pipelined
 * single-key `DEL` commands; on Redis Cluster clients, groups keys per shard/slot
 * allocation group before pipelining and falls back to `Promise.allSettled` single-key
 * `DEL` calls when `pipeline()` is unavailable or rejects with a slot/CROSSSLOT error
 * (without storming single-key `DEL`s on timeouts or connection errors).
 */
export async function deleteRedisKeysClusterSafe(
  client: {
    del?: (key: string) => unknown;
    pipeline?: () => { del?: (key: string) => unknown; exec?: () => Promise<unknown> } | null;
    isCluster?: unknown;
    nodes?: unknown;
    _groupsBySlot?: ArrayLike<number | string | undefined>;
  } | null | undefined,
  keys: string[],
  chunkSize = 200
): Promise<void> {
  if (!client) return;
  const uniqueKeys = Array.from(
    new Set(keys.filter((k) => typeof k === "string" && k.length > 0))
  );
  if (uniqueKeys.length === 0) return;

  const safeChunk = Number.isFinite(chunkSize)
    ? Math.max(1, Math.min(500, Math.floor(chunkSize)))
    : 200;
  const shardGroups = groupRedisKeysByClusterShard(client, uniqueKeys);

  for (const groupKeys of shardGroups) {
    for (let i = 0; i < groupKeys.length; i += safeChunk) {
      const chunk = groupKeys.slice(i, i + safeChunk);
      if (typeof client.pipeline === "function") {
        let pipe: { del?: (key: string) => unknown; exec?: () => Promise<unknown> } | null = null;
        try {
          pipe = client.pipeline();
        } catch {
          pipe = null;
        }
        if (pipe && typeof pipe.del === "function" && typeof pipe.exec === "function") {
          let queued = true;
          try {
            for (const key of chunk) {
              pipe.del(key);
            }
          } catch {
            queued = false;
          }
          if (queued) {
            let shouldFallbackToSingleDel = false;
            try {
              await pipe.exec();
            } catch (err) {
              shouldFallbackToSingleDel = isClusterSlotPipelineError(err);
            }
            if (!shouldFallbackToSingleDel) continue;
          }
        }
      }

      if (typeof client.del === "function") {
        await Promise.allSettled(
          chunk.map((k) =>
            Promise.resolve()
              .then(() => client.del!(k))
              .catch(() => {})
          )
        );
      }
    }
  }
}
