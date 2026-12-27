// supabase/functions/_shared/bufferShards.ts
// Zero-dependency mirror of `lib/redis/clusterKeys.ts` hot buffer hash-tag sharding (Rec #20).
// Places `:s<idx>` INSIDE `{...}` so Redis Cluster spreads shards across distinct hash slots.

const MAX_REDIS_BUFFER_SHARDS = 32;
const UTF8_ENCODER = new TextEncoder();

export function parseRedisBufferShardCountEdge(raw?: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(MAX_REDIS_BUFFER_SHARDS, Math.max(1, Math.floor(parsed)));
}

export function getRedisBufferShardCountEdge(): number {
  try {
    const g = globalThis as {
      Deno?: { env?: { get?: (name: string) => string | undefined } };
      process?: { env?: Record<string, string | undefined> };
    };
    if (g.Deno?.env?.get) {
      return parseRedisBufferShardCountEdge(g.Deno.env.get("REDIS_BUFFER_SHARDS"));
    }
    if (g.process?.env) {
      return parseRedisBufferShardCountEdge(g.process.env.REDIS_BUFFER_SHARDS);
    }
  } catch {}
  return 1;
}

export function computeBufferShardIndexEdge(routingKey: string, shardCount: number): number {
  const count = parseRedisBufferShardCountEdge(shardCount);
  if (count <= 1) return 0;
  const bytes = UTF8_ENCODER.encode(String(routingKey ?? ""));
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % count;
}

export function formatBufferShardKeyEdge(baseKey: string, shardIndex: number): string {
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

export function resolveBufferShardKeyEdge(
  baseKey: string,
  routingKey: string,
  shardCount?: number,
): string {
  const count =
    shardCount !== undefined
      ? parseRedisBufferShardCountEdge(shardCount)
      : getRedisBufferShardCountEdge();
  if (count <= 1) return baseKey;
  return formatBufferShardKeyEdge(baseKey, computeBufferShardIndexEdge(routingKey, count));
}

export function getBufferRoutedAndLegacyKeysEdge(
  baseKey: string,
  routingKey: string,
  shardCount?: number,
): string[] {
  const count =
    shardCount !== undefined
      ? parseRedisBufferShardCountEdge(shardCount)
      : getRedisBufferShardCountEdge();
  if (count <= 1) return [baseKey];
  const routed = formatBufferShardKeyEdge(baseKey, computeBufferShardIndexEdge(routingKey, count));
  return routed === baseKey ? [baseKey] : [baseKey, routed];
}
