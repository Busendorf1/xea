import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  AgentNetworkPayload,
  FastUplineMeta,
  StoredReferralEdge,
} from "./agentTypes";

export const MAX_L1_ENTRIES = 5000;

/**
 * Size-bounded Map with FIFO (and optional expired-entry) eviction so L1 caches
 * never grow unboundedly under 500M+ traffic.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly maxEntries: number = MAX_L1_ENTRIES) {
    super();
  }

  override set(key: K, value: V): this {
    if (this.has(key)) {
      return super.set(key, value);
    }
    if (this.size >= this.maxEntries) {
      const now = Date.now();
      let scanned = 0;
      for (const [k, v] of this.entries()) {
        const exp = (v as any)?.expiresAt;
        if (typeof exp === "number" && exp <= now) {
          this.delete(k);
        }
        scanned += 1;
        if (this.size < this.maxEntries || scanned >= 4) break;
      }
      while (this.size >= this.maxEntries) {
        const firstKey = this.keys().next().value;
        if (firstKey === undefined) break;
        this.delete(firstKey);
      }
    }
    return super.set(key, value);
  }
}

export const l1UplineMeta = new BoundedMap<string, FastUplineMeta>(MAX_L1_ENTRIES);
export const l1NetworkCache = new BoundedMap<string, { data: AgentNetworkPayload; expiresAt: number }>(
  MAX_L1_ENTRIES
);
export const memoryAgentFlags = new BoundedMap<
  string,
  {
    isAgent: boolean;
    registeredAt: string | null;
    isBanned?: boolean;
    bannedUntil?: string | null;
    banReason?: string | null;
  }
>(MAX_L1_ENTRIES);
export const memoryCodeToEmail = new BoundedMap<string, string>(MAX_L1_ENTRIES);
export const memoryReferralEdges = new BoundedMap<string, StoredReferralEdge>(MAX_L1_ENTRIES);

export function setL1Upline(email: string, meta: FastUplineMeta) {
  l1UplineMeta.set(email, meta);
}

export async function delRedisKeysClusterSafe(
  keys: Array<string | null | undefined>,
  chunkSize = 200
): Promise<void> {
  const cleanKeys = Array.from(
    new Set(keys.filter((k): k is string => typeof k === "string" && k.length > 0))
  );
  if (!isRedisReady() || cleanKeys.length === 0) return;

  const safeChunkSize =
    Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : 200;
  const client = redisConnection as any;
  const hasPipeline = typeof client?.pipeline === "function";

  for (let i = 0; i < cleanKeys.length; i += safeChunkSize) {
    const chunk = cleanKeys.slice(i, i + safeChunkSize);
    if (hasPipeline) {
      const pipeline = client.pipeline();
      for (const k of chunk) {
        pipeline.del(k);
      }
      await Promise.resolve(pipeline.exec()).catch(() => {});
    } else if (typeof client?.del === "function") {
      await Promise.allSettled(chunk.map((k) => Promise.resolve(client.del(k))));
    }
  }
}

export async function getRedisValuesClusterSafe(
  keys: string[],
  chunkSize = 200
): Promise<Array<string | null>> {
  if (!isRedisReady() || keys.length === 0) {
    return keys.map(() => null);
  }

  const safeChunkSize =
    Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : 200;
  const client = redisConnection as any;
  const hasPipeline = typeof client?.pipeline === "function";
  const hasGet = typeof client?.get === "function";
  const out: Array<string | null> = new Array(keys.length).fill(null);

  for (let i = 0; i < keys.length; i += safeChunkSize) {
    const chunk = keys.slice(i, i + safeChunkSize);
    if (hasPipeline) {
      try {
        const pipeline = client.pipeline();
        for (const k of chunk) {
          pipeline.get(k);
        }
        const res = await Promise.resolve(pipeline.exec());
        if (Array.isArray(res)) {
          for (let j = 0; j < chunk.length; j++) {
            const entry = res[j];
            if (Array.isArray(entry)) {
              out[i + j] = !entry[0] && typeof entry[1] === "string" ? entry[1] : null;
            } else {
              out[i + j] = typeof entry === "string" ? entry : null;
            }
          }
        }
      } catch {
        // Leave chunk values as null on pipeline error
      }
    } else if (hasGet) {
      const settled = await Promise.allSettled(
        chunk.map((k) => Promise.resolve(client.get(k)))
      );
      for (let j = 0; j < settled.length; j++) {
        const item = settled[j];
        out[i + j] =
          item.status === "fulfilled" && typeof item.value === "string" ? item.value : null;
      }
    }
  }

  return out;
}

export async function invalidateAgentCaches(emails: (string | null | undefined)[]) {
  const cleanList = Array.from(
    new Set(emails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean))
  );
  for (const e of cleanList) {
    l1UplineMeta.delete(e);
    l1NetworkCache.delete(e);
  }
  if (isRedisReady() && cleanList.length > 0) {
    const keys: string[] = [];
    for (const e of cleanList) {
      keys.push(`agent:upline_fast:${e}`, `agent:net_cache:${e}`);
    }
    await delRedisKeysClusterSafe(keys);
  }
}

/**
 * Removes a deleted account from every agent-network cache layer (L1 memory, Redis edge/downline
 * sets, network payload caches) for the user, their referrer, their referees and anyone who had
 * them as a mutual. Costs O(k) Redis ops in the number of affected neighbours; there is no scan.
 */
export async function purgeDeletedUserFromAgentCaches(params: {
  email: string;
  referrerEmail?: string | null;
  refereeEmails?: string[];
  mutualHolderEmails?: string[];
}) {
  const email = params.email.toLowerCase().trim();
  const referrer = (params.referrerEmail || "").toLowerCase().trim() || null;
  const referees = (params.refereeEmails || []).map((e) => e.toLowerCase().trim()).filter(Boolean);
  const holders = (params.mutualHolderEmails || []).map((e) => e.toLowerCase().trim()).filter(Boolean);

  // L1 memory (this worker)
  memoryReferralEdges.delete(email);
  for (const ref of referees) {
    const edge = memoryReferralEdges.get(ref);
    if (edge && edge.referrerEmail === email) memoryReferralEdges.delete(ref);
  }
  memoryAgentFlags.delete(email);
  for (const [code, mapped] of memoryCodeToEmail.entries()) {
    if (mapped === email) memoryCodeToEmail.delete(code);
  }

  await invalidateAgentCaches([email, referrer, ...referees, ...holders]);

  if (!isRedisReady()) return;
  try {
    const pipeline = redisConnection.pipeline();
    pipeline.del(`agent:edge:${email}`);
    pipeline.del(`agent:downline:${email}`);
    pipeline.del(`agent:status:${email}`);
    if (referrer) pipeline.srem(`agent:downline:${referrer}`, email);
    for (const ref of referees) pipeline.del(`agent:edge:${ref}`);
    await pipeline.exec();
  } catch {}
}
