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

export async function invalidateAgentCaches(emails: (string | null | undefined)[]) {
  const cleanList = Array.from(
    new Set(emails.filter(Boolean).map((e) => String(e).toLowerCase().trim()))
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
    await redisConnection.del(...keys).catch(() => {});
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
    pipeline.del(`agent:edge:${email}`, `agent:downline:${email}`, `agent:status:${email}`);
    if (referrer) pipeline.srem(`agent:downline:${referrer}`, email);
    for (const ref of referees) pipeline.del(`agent:edge:${ref}`);
    await pipeline.exec();
  } catch {}
}
