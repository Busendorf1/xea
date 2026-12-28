import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  areSameRedisSlot,
  assertSameRedisSlot,
  extractRedisHashTag,
  getAdminVelocityKey,
  getHighlightDailyViewsKey,
  getHighlightLifetimeViewsKey,
  getProcessingBatchKey,
  getProcessingIndexKey,
  getRedisClusterSlot,
} from "@/lib/redis/clusterKeys";
import {
  CompactBloomFilter,
  calculateOptimalBloomParams,
  estimateBloomFpr,
  estimateFleetBloomMemoryBytes,
} from "@/lib/feed/seenBloomFilter";
import {
  getEdgeBlocklistDecision,
  getEdgeBlocklistSnapshotStats,
  resetEdgeBlocklistSnapshotForTests,
  seedEdgeBlocklistSnapshot,
} from "@/lib/security/edgeBlocklistSnapshot";
import {
  CLICK_BUFFER_REDIS_KEYS,
  REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_ADDS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
  REDIS_KEY_POLL_VOTES,
} from "@/lib/impressions/constants";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createClusterAwareFakeRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const strings = new Map<string, string>();
  const scanCalls: unknown[][] = [];
  const sscanCalls: unknown[][] = [];
  const sremCalls: Array<{ key: string; members: string[] }> = [];
  const saddCalls: Array<{ key: string; members: string[] }> = [];

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };
  const getSet = (k: string) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };
  const getList = (k: string) => {
    let l = lists.get(k);
    if (!l) {
      l = [];
      lists.set(k, l);
    }
    return l;
  };

  const client = {
    status: "ready",
    hashes,
    lists,
    sets,
    strings,
    scanCalls,
    sscanCalls,
    sremCalls,
    saddCalls,
    scan: vi.fn(async (...args: unknown[]) => {
      scanCalls.push(args);
      return ["0", []];
    }),
    sscan: vi.fn(async (key: string, _cursor: string) => {
      sscanCalls.push([key, _cursor]);
      return ["0", Array.from(sets.get(key) ?? [])];
    }),
    smembers: vi.fn(async (key: string) => Array.from(sets.get(key) ?? [])),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      saddCalls.push({ key, members });
      const s = getSet(key);
      let added = 0;
      for (const m of members) {
        if (!s.has(m)) {
          s.add(m);
          added++;
        }
      }
      return added;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      sremCalls.push({ key, members });
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    exists: vi.fn(async (key: string) =>
      hashes.has(key) || lists.has(key) || sets.has(key) || strings.has(key) ? 1 : 0
    ),
    get: vi.fn(async (key: string) => strings.get(key) ?? null),
    set: vi.fn(async (key: string, val: string, ...args: unknown[]) => {
      if (args.includes("NX") && strings.has(key)) return null;
      strings.set(key, val);
      return "OK";
    }),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
    hincrby: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = (Number(h.get(field)) || 0) + delta;
      h.set(field, String(next));
      return next;
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      return removed;
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (hashes.delete(k)) count++;
        if (lists.delete(k)) count++;
        if (sets.delete(k)) count++;
        if (strings.delete(k)) count++;
      }
      return count;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: unknown[]): Promise<unknown> => {
      const keys = rest.slice(0, numKeys).map(String);
      const args = rest.slice(numKeys).map(String);

      // Enforce Redis Cluster CROSSSLOT rule in the simulator!
      assertSameRedisSlot("fakeRedis.eval", ...keys);

      if (script.includes("RENAME")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        if (!src || src.size === 0) return [];
        const copy = new Map(src);
        hashes.set(dstKey, copy);
        hashes.delete(srcKey);
        if (idxKey) getSet(idxKey).add(dstKey);
        const flat: string[] = [];
        for (const [f, v] of copy) flat.push(f, v);
        return flat;
      }
      if (script.includes("LPOP")) {
        const [srcKey, dstKey, idxKey] = keys;
        const count = Number(args[0]) || 500;
        const src = lists.get(srcKey) ?? [];
        const claimed = src.splice(0, count);
        if (src.length === 0) lists.delete(srcKey);
        if (claimed.length > 0) {
          getList(dstKey).push(...claimed);
          if (idxKey) getSet(idxKey).add(dstKey);
        }
        return claimed;
      }
      if (script.includes("LRANGE") && script.includes("LTRIM", 0) && script.includes("DEL")) {
        const [orphanKey, queueKey, idxKey] = keys;
        const items = lists.get(orphanKey) ?? [];
        if (items.length > 0) getList(queueKey).push(...items);
        lists.delete(orphanKey);
        if (idxKey) sets.get(idxKey)?.delete(orphanKey);
        return items.length;
      }
      if (script.includes("HINCRBY")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            dst.set(f, String((Number(dst.get(f)) || 0) + Number(v)));
          }
          hashes.delete(srcKey);
        }
        if (idxKey) sets.get(idxKey)?.delete(srcKey);
        return true;
      }
      return 0;
    }),
  };

  return client;
}

afterEach(() => {
  resetEdgeBlocklistSnapshotForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("Recommendation #31: Redis Cluster slot safety, active processing SETs, Edge blocklist snapshot & Bloom filter", () => {
  describe("1. Redis Cluster {hash_tag} slot helpers & static multi-key Lua audit", () => {
    it("computes official Redis Cluster CRC16-XMODEM hash slots and honors first non-empty {tag}", () => {
      expect(extractRedisHashTag("buffer:{ad_impressions}:processing:123")).toBe("ad_impressions");
      expect(extractRedisHashTag("no:braces:here")).toBeNull();
      expect(extractRedisHashTag("empty:{}:ignored")).toBeNull();

      expect(
        areSameRedisSlot("{user1000}.following", "{user1000}.followers")
      ).toBe(true);
      expect(getRedisClusterSlot("foo{}{bar}")).toBe(getRedisClusterSlot("foo{}{bar}"));
      expect(getRedisClusterSlot("a{tag1}b{tag2}")).toBe(getRedisClusterSlot("tag1"));
      expect(() =>
        assertSameRedisSlot("test", "buffer:{alpha}", "buffer:{beta}")
      ).toThrow(/CROSSSLOT/);
    });

    it("keeps all buffer, processing batch, and processing_index keys in the same Cluster slot", async () => {
      const { CLICKHOUSE_REDIS_QUEUES } = await import("@/lib/clickhouse");
      const {
        REDIS_KEY_BOOKMARK_DELTAS,
        REDIS_KEY_BOOKMARK_LAST_VIEWED,
        REDIS_KEY_BOOKMARK_MSG_QUEUE,
        getBookmarkMsgCooldownKey,
        getBookmarkMsgShard,
        getBookmarkMsgShardKey,
      } = await import("@/lib/bookmarks/bookmarkBuffers");

      const allBaseKeys = [
        REDIS_KEY_IMPRESSIONS,
        REDIS_KEY_MUTUAL_IMPRESSIONS,
        REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
        REDIS_KEY_POLL_VOTES,
        REDIS_KEY_MUTUAL_ADDS,
        ...Object.values(CLICK_BUFFER_REDIS_KEYS),
        REDIS_KEY_BOOKMARK_DELTAS,
        REDIS_KEY_BOOKMARK_LAST_VIEWED,
        REDIS_KEY_BOOKMARK_MSG_QUEUE,
        "buffer:{admin_ad_cta_clicks}",
        "buffer:{admin_imp_focus}",
        "buffer:{admin_imp_earned}",
        "buffer:{admin_imp_views}",
        "buffer:{admin_imp_retained}",
        "buffer:{atw_score_deltas}",
        "xea:affiliate:{yield}:buffer:v1",
        "fraud:{intercepted}:buffer:v1",
      ];

      for (const baseKey of allBaseKeys) {
        const procKey = getProcessingBatchKey(baseKey, "1700000000000_abc12");
        const indexKey = getProcessingIndexKey(baseKey);
        expect(extractRedisHashTag(baseKey), `missing hash tag on ${baseKey}`).not.toBeNull();
        expect(
          areSameRedisSlot(baseKey, procKey, indexKey),
          `CROSSSLOT mismatch for ${baseKey}`
        ).toBe(true);
      }

      for (const spec of Object.values(CLICKHOUSE_REDIS_QUEUES)) {
        const procKey = `${spec.processingPrefix}1700000000000:abcd1234`;
        expect(areSameRedisSlot(spec.queue, procKey, spec.processingIndex)).toBe(true);
      }

      for (let i = 0; i < 50; i++) {
        const adId = `ad-slot-${i}`;
        const shardKey = getBookmarkMsgShardKey(getBookmarkMsgShard(adId));
        const cdKey = getBookmarkMsgCooldownKey(adId);
        expect(areSameRedisSlot(cdKey, shardKey)).toBe(true);
        expect(
          areSameRedisSlot(
            shardKey,
            getProcessingBatchKey(shardKey, "1700000000000_xyz"),
            getProcessingIndexKey(shardKey)
          )
        ).toBe(true);
      }

      expect(
        areSameRedisSlot(
          getAdminVelocityKey("daily", "admin@paayh.com", "2026-12-24"),
          getAdminVelocityKey("hourly", "admin@paayh.com", "2026-12-24T18")
        )
      ).toBe(true);

      expect(
        areSameRedisSlot(
          getHighlightDailyViewsKey("viewer@paayh.com", "2026-12-24"),
          getHighlightLifetimeViewsKey("viewer@paayh.com")
        )
      ).toBe(true);
    });

    it("maintains exact Web <-> Edge Redis key parity and removes cross-entity multi-key Lua", () => {
      const edgeClaimGuards = readRepoFile("supabase/functions/earn-payout/claimGuards.ts");
      const edgeClaimProc = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
      const edgeEngActions = readRepoFile("supabase/functions/earn-payout/engagementActions.ts");
      const edgeEngHelpers = readRepoFile("supabase/functions/campaigns-action/engagementHelpers.ts");
      const edgePoll = readRepoFile("supabase/functions/campaigns-action/engagementPollVote.ts");
      const edgeClick = readRepoFile("supabase/functions/campaigns-action/engagementSeenClick.ts");
      const edgeBookmarks = readRepoFile("supabase/functions/campaigns-action/bookmarks.ts");
      const edgeMonetization = readRepoFile("supabase/functions/user-action/monetization.ts");
      const edgeTokenArchive = readRepoFile("supabase/functions/earn-payout/tokenAndArchive.ts");
      const nodePohBurn = readRepoFile("lib/earn/pohTokenBurn.ts");

      expect(edgeClaimGuards).toContain("buffer:{ad_impressions}");
      expect(edgeClaimProc).toContain("buffer:{ad_impressions}");
      expect(edgeEngActions).toContain("buffer:{ad_impressions}");
      expect(edgeEngActions).toContain("buffer:{ad_mutual_adds}");
      expect(edgeEngHelpers).toContain("buffer:{ad_impressions}");
      expect(edgeEngHelpers).toContain("hl:views:{${cleanEmail}}:${dateStr}");
      expect(edgeEngHelpers).toContain("hl:views_lifetime:{${cleanEmail}}");
      expect(edgePoll).toContain("buffer:{ad_poll_votes}");
      expect(edgePoll).toContain("buffer:{admin_ad_cta_clicks}");
      expect(edgeClick).toContain("buffer:{clicks_${canonicalClickType}}");
      expect(edgeClick).toContain("buffer:{admin_ad_cta_clicks}");
      expect(edgeBookmarks).toContain("buffer:{ad_bookmark_deltas}");
      expect(edgeBookmarks).toContain("buffer:{bookmark_last_viewed}");
      expect(edgeBookmarks).not.toContain('"buffer:ad_bookmark_deltas"');
      expect(edgeBookmarks).not.toContain('"buffer:bookmark_last_viewed"');
      expect(edgeBookmarks).toContain("queue:{bm_s${shard}}:bookmark_messages:${shard}");
      expect(edgeBookmarks).toContain("bookmark:{bm_s${shard}}:msg_cd:${cleanAdId}");
      expect(edgeMonetization).toContain("buffer:{atw_score_deltas}");

      // Cross-entity earn/mutual/PoH Lua scripts must NOT reference KEYS[2] / KEYS[3]
      expect(edgeTokenArchive).not.toContain("KEYS[2]");
      expect(edgeTokenArchive).not.toContain("KEYS[3]");
      expect(nodePohBurn).not.toContain("KEYS[2]");
      expect(nodePohBurn).not.toContain("KEYS[3]");
    });

    it("removes hot-path keyspace SCAN MATCH from budgetReservation, flush worker, clickhouse & affiliateEngine", () => {
      const budgetSrc = readRepoFile("lib/impressions/budgetReservation.ts");
      const flushSrc = readRepoFile("lib/ads/impressionFlushWorker.ts");
      const chSrc = readRepoFile("lib/clickhouse.ts");
      const affSrc = readRepoFile("lib/affiliateEngine.ts");

      expect(budgetSrc).not.toContain(".scan(");
      expect(chSrc).not.toContain(".scan(");
      expect(affSrc).not.toContain(".scan(");

      // impressionFlushWorker only keeps SCAN inside explicitly separated legacy migration helper
      const hotPathSection = flushSrc.slice(0, flushSrc.indexOf("legacyScanOrphanedProcessingKeysOnce"));
      expect(hotPathSection).not.toContain(".scan(");
    });
  });

  describe("2. Active :processing_index SET behavior (SSCAN + stale pruning, zero SCAN)", () => {
    it("budgetReservation counts in-flight batches from :processing_index and prunes stale entries without SCAN", async () => {
      const fakeRedis = createClusterAwareFakeRedis();
      const idxKey = getProcessingIndexKey(REDIS_KEY_IMPRESSIONS);
      const liveBatchKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now()}_live`);
      const deadBatchKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now()}_dead`);

      fakeRedis.hashes.set(liveBatchKey, new Map([["ad-budget-1", "15"]]));
      fakeRedis.hashes.set(REDIS_KEY_IMPRESSIONS, new Map([["ad-budget-1", "5"]]));
      fakeRedis.sets.set(idxKey, new Set([liveBatchKey, deadBatchKey, "bogus:key"]));

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    impressions: 25,
                    impression_count: 5,
                    is_admin_post: false,
                    completed_at: null,
                    is_paused: false,
                  },
                }),
              }),
            }),
          }),
        },
      }));

      // Remaining budget = 25 - (5 db + 5 active buffer + 15 in-flight processing) = 0 -> exhausted!
      fakeRedis.eval.mockImplementation(async (script: string, _numKeys: number, ...rest: unknown[]) => {
        const key = String(rest[0] ?? "");
        if (script.includes("DECR")) {
          const raw = fakeRedis.strings.get(key);
          if (raw === undefined) return [-1, 0];
          const num = Number(raw);
          if (num <= 0) return [0, 0];
          fakeRedis.strings.set(key, String(num - 1));
          return [1, num - 1];
        }
        return 0;
      });

      const { reserveAdBudgetSlot } = await import("@/lib/impressions/budgetReservation");
      const res = await reserveAdBudgetSlot("ad-budget-1");

      expect(res.exhausted).toBe(true);
      expect(fakeRedis.scanCalls).toHaveLength(0);
      expect(fakeRedis.sscanCalls.length).toBeGreaterThan(0);
      expect(fakeRedis.strings.get("ad:budget_rem:ad-budget-1")).toBe("0");
      expect(fakeRedis.sets.get(idxKey)?.has(deadBatchKey)).toBe(false);
      expect(fakeRedis.sets.get(idxKey)?.has("bogus:key")).toBe(false);
      expect(fakeRedis.sets.get(idxKey)?.has(liveBatchKey)).toBe(true);
    });

    it("recoverOrphanedProcessingKeys recovers stale indexed keys and prunes missing ones with zero SCAN", async () => {
      const fakeRedis = createClusterAwareFakeRedis();
      const idxKey = getProcessingIndexKey(REDIS_KEY_IMPRESSIONS);
      const oldKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now() - 400_000}_old`);
      const freshKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now() - 10_000}_new`);
      const ghostKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now() - 500_000}_gone`);

      fakeRedis.hashes.set(oldKey, new Map([["ad-1", "4"]]));
      fakeRedis.hashes.set(freshKey, new Map([["ad-2", "2"]]));
      fakeRedis.sets.set(idxKey, new Set([oldKey, freshKey, ghostKey]));

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const { recoverOrphanedProcessingKeys } = await import("@/lib/ads/impressionFlushWorker");
      const recovered = await recoverOrphanedProcessingKeys(REDIS_KEY_IMPRESSIONS);

      expect(recovered).toBe(1);
      expect(fakeRedis.scanCalls).toHaveLength(0);
      expect(fakeRedis.hashes.get(REDIS_KEY_IMPRESSIONS)?.get("ad-1")).toBe("4");
      expect(fakeRedis.hashes.has(freshKey)).toBe(true);
      expect(fakeRedis.sets.get(idxKey)?.has(oldKey)).toBe(false);
      expect(fakeRedis.sets.get(idxKey)?.has(ghostKey)).toBe(false);
      expect(fakeRedis.sets.get(idxKey)?.has(freshKey)).toBe(true);
    });

    it("recoverOrphanedClickHouseProcessingKeys uses ch:{...}:processing_index via SSCAN with zero SCAN", async () => {
      const fakeRedis = createClusterAwareFakeRedis();
      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const { CLICKHOUSE_REDIS_QUEUES, recoverOrphanedClickHouseProcessingKeys } = await import(
        "@/lib/clickhouse"
      );
      const spec = CLICKHOUSE_REDIS_QUEUES.impressions;
      const staleKey = `${spec.processingPrefix}${Date.now() - 400_000}:dead1234`;
      const missingKey = `${spec.processingPrefix}${Date.now() - 400_000}:gone9999`;

      fakeRedis.lists.set(staleKey, [JSON.stringify({ event_id: "ev-1", ad_id: "ad-1" })]);
      fakeRedis.sets.set(spec.processingIndex, new Set([staleKey, missingKey]));

      const recovered = await recoverOrphanedClickHouseProcessingKeys();

      expect(recovered).toBe(1);
      expect(fakeRedis.scanCalls).toHaveLength(0);
      expect(fakeRedis.lists.get(spec.queue)).toHaveLength(1);
      expect(fakeRedis.sets.get(spec.processingIndex)?.size).toBe(0);
    });
  });

  describe("3. Edge blocklist snapshot & middleware.ts integration", () => {
    it("serves repeated checks from warm isolate snapshot with 0 Upstash REST calls", async () => {
      const fetchSpy = vi.fn();
      seedEdgeBlocklistSnapshot(
        {
          blockedIps: ["198.51.100.7"],
          blockedSubnets24: ["203.0.113.0/24"],
          blockedUsers: ["tok_banned_1"],
          readonlyLockdown: false,
          version: "v42",
        },
        45_000
      );

      for (let i = 0; i < 10; i++) {
        const d1 = await getEdgeBlocklistDecision("198.51.100.7", null, { fetchImpl: fetchSpy });
        const d2 = await getEdgeBlocklistDecision("::ffff:203.0.113.99", null, {
          fetchImpl: fetchSpy,
        });
        const d3 = await getEdgeBlocklistDecision("192.0.2.5", "tok_banned_1", {
          fetchImpl: fetchSpy,
        });
        const d4 = await getEdgeBlocklistDecision("192.0.2.5", "tok_clean", {
          fetchImpl: fetchSpy,
        });
        expect(d1.ipBlocked).toBe(true);
        expect(d2.ipBlocked).toBe(true);
        expect(d3.userBlocked).toBe(true);
        expect(d4.ipBlocked).toBe(false);
        expect(d4.userBlocked).toBe(false);
        expect(d4.cacheHit).toBe(true);
      }

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getEdgeBlocklistSnapshotStats().version).toBe("v42");
    });

    it("coalesces concurrent refreshes into a single fetch and prefers EDGE_BLOCKLIST_SNAPSHOT_URL", async () => {
      let resolveFetch!: (val: Response) => void;
      const fetchSpy = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const promises = Array.from({ length: 15 }, () =>
        getEdgeBlocklistDecision("198.51.100.12", null, {
          snapshotUrl: "https://edge-kv.example.com/blocklist.json",
          snapshotToken: "snap-secret",
          upstashUrl: "https://upstash.example.com",
          upstashToken: "upstash-secret",
          fetchImpl: fetchSpy as unknown as typeof fetch,
          ttlMs: 30_000,
        })
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://edge-kv.example.com/blocklist.json",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer snap-secret" }),
        })
      );

      resolveFetch(
        new Response(
          JSON.stringify({
            version: "kv-2",
            blockedIps: ["198.51.100.12"],
            readonlyLockdown: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const results = await Promise.all(promises);
      expect(results.every((r) => r.ipBlocked && r.readonlyLockdown)).toBe(true);
      expect(results.every((r) => r.snapshotSource === "kv_url")).toBe(true);
    });

    it("preserves previous warm snapshot (fail-closed) on transient refresh errors", async () => {
      const prevSupaUrl = process.env.SUPABASE_URL;
      const prevPublicSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        const now = 1_700_000_000_000;
        seedEdgeBlocklistSnapshot(
          { blockedIps: ["198.51.100.99"], readonlyLockdown: true, version: "warm-v1" },
          5_000,
          now
        );

        const fetchSpy = vi.fn(async () => new Response("upstream error", { status: 503 }));
        const decision = await getEdgeBlocklistDecision("198.51.100.99", null, {
          nowMs: now + 10_000,
          upstashUrl: "https://upstash.example.com",
          upstashToken: "tok",
          fetchImpl: fetchSpy as unknown as typeof fetch,
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(decision.ipBlocked).toBe(true);
        expect(decision.readonlyLockdown).toBe(true);
        expect(decision.snapshotVersion).toBe("warm-v1");

        // Within backoff window, transient error must NOT hammer upstream again
        await getEdgeBlocklistDecision("198.51.100.99", null, {
          nowMs: now + 12_000,
          upstashUrl: "https://upstash.example.com",
          upstashToken: "tok",
          fetchImpl: fetchSpy as unknown as typeof fetch,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevSupaUrl;
        if (prevPublicSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicSupaUrl;
        if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      }
    });

    it("middleware enforces snapshot blocklist & lockdown with 0 Upstash calls and preserves Rec #9 CSP nonce", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const snapMod = await import("../../lib/security/edgeBlocklistSnapshot");
      snapMod.seedEdgeBlocklistSnapshot(
        { blockedIps: ["203.0.113.55"], readonlyLockdown: true, version: "mw-test" },
        60_000
      );

      const { middleware } = await import("../../middleware");

      const blockedReq = new NextRequest("https://paayh.com/api/feed", {
        headers: { "cf-connecting-ip": "203.0.113.55" },
      });
      const blockedRes = await middleware(blockedReq);
      expect(blockedRes.status).toBe(403);
      expect(blockedRes.headers.get("Content-Security-Policy")).toMatch(/'nonce-[^']+'/);

      const lockdownReq = new NextRequest("https://paayh.com/api/seen", {
        method: "POST",
        headers: { "cf-connecting-ip": "192.0.2.10" },
      });
      const lockdownRes = await middleware(lockdownReq);
      expect(lockdownRes.status).toBe(503);
      expect(lockdownRes.headers.get("Content-Security-Policy")).toMatch(/'nonce-[^']+'/);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("4. Compact Bloom filter seen-tracking pre-filter", () => {
    it("guarantees zero false negatives across 1,000 UUIDs, bounds FPR, and round-trips Base64/bytes", () => {
      const filter = CompactBloomFilter.forCapacity(1000, 0.0082);
      expect(filter.byteCount).toBeLessThanOrEqual(1300);

      const inserted = Array.from({ length: 1000 }, () => crypto.randomUUID());
      for (const id of inserted) {
        filter.add(id);
      }

      // Zero false negatives before serialization
      for (const id of inserted) {
        expect(filter.mightContain(id)).toBe(true);
      }

      // Round-trip Base64 & Uint8Array
      const encoded = filter.toBase64();
      const restored = CompactBloomFilter.fromBase64(encoded);
      const fromRawBytes = CompactBloomFilter.fromBytes(filter.toBytes());

      for (const id of inserted) {
        expect(restored.mightContain(id.toUpperCase())).toBe(true);
        expect(fromRawBytes.mightContain(id)).toBe(true);
      }

      // Observed FPR over 5,000 unseen UUIDs stays near theoretical bound (~0.82%)
      let falsePositives = 0;
      const insertedSet = new Set(inserted);
      const trials = 5000;
      for (let i = 0; i < trials; i++) {
        const probe = crypto.randomUUID();
        if (insertedSet.has(probe)) continue;
        if (restored.mightContain(probe)) falsePositives++;
      }
      const observedFpr = falsePositives / trials;
      const theoretical = estimateBloomFpr(filter.bitCount, filter.hashCount, 1000);
      expect(observedFpr).toBeLessThan(Math.max(0.025, theoretical * 3));
      expect(restored.estimatedCount()).toBeGreaterThan(850);
      expect(restored.estimatedCount()).toBeLessThan(1150);
    });

    it("supports bitwise OR merge and matches 500M-user fleet memory math", () => {
      const a = CompactBloomFilter.forCapacity(200, 0.01);
      const b = CompactBloomFilter.forCapacity(200, 0.01);
      a.add("ad-a-1");
      b.add("ad-b-2");
      a.merge(b);
      expect(a.mightContain("ad-a-1")).toBe(true);
      expect(a.mightContain("ad-b-2")).toBe(true);

      const est = estimateFleetBloomMemoryBytes(500_000_000, 1000, 0.0082);
      expect(est.bytesPerUser).toBeGreaterThan(1200);
      expect(est.bytesPerUser).toBeLessThan(1300);
      expect(est.rawUuidSetBytesPerUser).toBe(36_000);
      expect(est.savingsRatio).toBeGreaterThan(28);
    });

    it("rejects invalid parameters, empty items, mismatched merges, and corrupted payloads", () => {
      expect(() => calculateOptimalBloomParams(0, 0.01)).toThrow();
      expect(() => calculateOptimalBloomParams(100, 0)).toThrow();
      expect(() => calculateOptimalBloomParams(100, 1)).toThrow();
      expect(() => new CompactBloomFilter(0, 7)).toThrow();
      expect(() => new CompactBloomFilter(64, 0)).toThrow();
      expect(() => new CompactBloomFilter(64, 17)).toThrow();

      const f = CompactBloomFilter.forCapacity(100, 0.01);
      expect(() => f.add("   ")).toThrow();
      expect(() => f.mightContain("")).toThrow();
      expect(() => f.merge(CompactBloomFilter.forCapacity(500, 0.01))).toThrow();

      expect(() => CompactBloomFilter.fromBase64("")).toThrow();
      expect(() => CompactBloomFilter.fromBase64("not!valid!base64")).toThrow();
      const badVersion = f.toBytes();
      badVersion[0] = 99;
      expect(() => CompactBloomFilter.fromBytes(badVersion)).toThrow(/Unsupported/);
      expect(() => CompactBloomFilter.fromBytes(badVersion.subarray(0, 4))).toThrow();
    });
  });

  describe("5. Hardening regression tests (review fixes)", () => {
    it("budgetReservation deduplicates duplicate SSCAN members across cursor iterations", async () => {
      const fakeRedis = createClusterAwareFakeRedis();
      const idxKey = getProcessingIndexKey(REDIS_KEY_IMPRESSIONS);
      const liveBatchKey = getProcessingBatchKey(REDIS_KEY_IMPRESSIONS, `${Date.now()}_dup`);
      fakeRedis.hashes.set(liveBatchKey, new Map([["ad-dup-1", "10"]]));
      fakeRedis.sets.set(idxKey, new Set([liveBatchKey]));

      // Simulate Redis SSCAN returning the same member across two cursor pages
      let callNum = 0;
      fakeRedis.sscan.mockImplementation(async () => {
        callNum++;
        return callNum === 1 ? ["42", [liveBatchKey]] : ["0", [liveBatchKey]];
      });
      fakeRedis.eval.mockImplementation(async (script: string, _numKeys: number, ...rest: unknown[]) => {
        const key = String(rest[0] ?? "");
        if (script.includes("DECR")) {
          const raw = fakeRedis.strings.get(key);
          if (raw === undefined) return [-1, 0];
          const num = Number(raw);
          if (num <= 0) return [0, 0];
          fakeRedis.strings.set(key, String(num - 1));
          return [1, num - 1];
        }
        return 0;
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    impressions: 15,
                    impression_count: 0,
                    is_admin_post: false,
                    completed_at: null,
                    is_paused: false,
                  },
                }),
              }),
            }),
          }),
        },
      }));

      const { reserveAdBudgetSlot } = await import("@/lib/impressions/budgetReservation");
      const res = await reserveAdBudgetSlot("ad-dup-1");

      // Remaining MUST be 15 - 10 = 5 (NOT 15 - 20 = 0 from double-counting!)
      expect(res.reserved).toBe(true);
      expect(res.exhausted).toBe(false);
      expect(fakeRedis.strings.get("ad:budget_rem:ad-dup-1")).toBe("4");
    });

    it("edgeBlocklistSnapshot enforces cold-isolate backoff, kv_url failure backoff, CIDR prefixes, and excludes 0.0.0.0", async () => {
      const now = 1_700_000_000_000;
      const prevSupaUrl = process.env.SUPABASE_URL;
      const prevPublicSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        const failFetch = vi.fn(async () => new Response("down", { status: 503 }));

        // Cold isolate failure must back off on subsequent requests inside FAILURE_BACKOFF_MS
        await getEdgeBlocklistDecision("198.51.100.1", null, {
          nowMs: now,
          snapshotUrl: "https://edge-kv.example.com/blocklist.json",
          fetchImpl: failFetch as unknown as typeof fetch,
        });
        await getEdgeBlocklistDecision("198.51.100.1", null, {
          nowMs: now + 1_000,
          snapshotUrl: "https://edge-kv.example.com/blocklist.json",
          fetchImpl: failFetch as unknown as typeof fetch,
        });
        expect(failFetch).toHaveBeenCalledTimes(1);

        // After backoff expires, it retries (not stuck empty for 45s)
        await getEdgeBlocklistDecision("198.51.100.1", null, {
          nowMs: now + 6_000,
          snapshotUrl: "https://edge-kv.example.com/blocklist.json",
          fetchImpl: failFetch as unknown as typeof fetch,
        });
        expect(failFetch).toHaveBeenCalledTimes(2);
      } finally {
        if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevSupaUrl;
        if (prevPublicSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicSupaUrl;
        if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      }

      // General IPv4 CIDR matching & 0.0.0.0 exclusion
      seedEdgeBlocklistSnapshot(
        {
          blockedIps: ["0.0.0.0"],
          blockedSubnets24: ["10.20.0.0/16", "198.51.100.128/25"],
          version: "cidr-v1",
        },
        60_000,
        now
      );
      expect((await getEdgeBlocklistDecision("10.20.45.9", null, { nowMs: now })).ipBlocked).toBe(true);
      expect((await getEdgeBlocklistDecision("10.21.0.1", null, { nowMs: now })).ipBlocked).toBe(false);
      expect((await getEdgeBlocklistDecision("198.51.100.200", null, { nowMs: now })).ipBlocked).toBe(true);
      expect((await getEdgeBlocklistDecision("198.51.100.10", null, { nowMs: now })).ipBlocked).toBe(false);
      expect((await getEdgeBlocklistDecision("0.0.0.0", null, { nowMs: now })).ipBlocked).toBe(false);
    });

    it("pohTokenBurn rolls back acquired telemetry & pace locks if a later Redis SET throws mid-flight", async () => {
      const releasedKeys: string[] = [];
      const setCalls: string[] = [];
      const fakeRedis = {
        status: "ready",
        set: vi.fn(async (key: string) => {
          setCalls.push(key);
          if (key.startsWith("used:feed_token:")) {
            throw new Error("Transient Redis disconnect");
          }
          return "OK";
        }),
        del: vi.fn(async () => 1),
        eval: vi.fn(async (_script: string, numKeys: number, key: string) => {
          expect(numKeys).toBe(1);
          releasedKeys.push(key);
          return 1;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
      }));

      const { burnEarnTokensAndPace } = await import("@/lib/earn/pohTokenBurn");
      const res = await burnEarnTokensAndPace({
        type: "earn",
        adId: "ad-rollback-1",
        emailKey: "user@paayh.com",
        tokenHash: "tokhash123",
        telemetryReplayKey: "used:telemetry:user@paayh.com:abc",
        verifiedViewDurationMs: 5000,
      });

      expect(res?.status).toBe(503);
      expect(releasedKeys).toContain("used:telemetry:user@paayh.com:abc");
      expect(releasedKeys).toContain("lock:attention_pace:user@paayh.com");
      expect(setCalls.some((k) => k.startsWith("used:feed_token:"))).toBe(true);
    });

    it("Edge burnEdgeEarnTokensAndPace stores owner token and rolls back earn_token & progress on 429 pace conflict", async () => {
      const ts = await import("typescript");
      const edgeTokenPath = "supabase/functions/earn-payout/tokenAndArchive.ts";
      const src = readRepoFile(edgeTokenPath);
      const transpiled = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;

      const allPipelines: Array<Array<Array<string | number>>> = [];
      let pipeStep = 0;
      const mockUpstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
        allPipelines.push(cmds);
        pipeStep++;
        if (pipeStep === 1) {
          // EXISTS checks -> all fresh
          return cmds.map(() => ({ result: 0 }));
        }
        if (pipeStep === 2) {
          // SET NX EX pipeline -> pace lock conflicts (null), token keys set ("OK")
          return cmds.map((c) => ({
            result: String(c[1]).startsWith("lock:attention_pace:") ? null : "OK",
          }));
        }
        return cmds.map(() => ({ result: 1 }));
      });

      const customRequire = (spec: string) => {
        if (spec === "../_shared/rateLimit.ts") {
          return {
            upstashPipeline: mockUpstashPipeline,
          };
        }
        if (spec === "../_shared/cors.ts") {
          return { jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }) };
        }
        if (spec === "../_shared/categoryPool.ts") {
          return { evictAdFromRedisCategoryPoolsEdge: async () => {} };
        }
        return {};
      };

      const mod = { exports: {} as Record<string, any> };
      new Function("require", "module", "exports", "Deno", transpiled)(
        customRequire,
        mod,
        mod.exports,
        {
          env: {
            get: (k: string) => {
              if (k === "UPSTASH_REDIS_REST_URL") return "https://upstash.example.com";
              if (k === "UPSTASH_REDIS_REST_TOKEN") return "tok";
              if (k === "DENO_ENV") return "production";
              return undefined;
            },
          },
        }
      );

      const res = await mod.exports.burnEdgeEarnTokensAndPace(
        "user@paayh.com",
        "tokhash456",
        "used:telemetry:user@paayh.com:xyz"
      );

      expect(res.ok).toBe(false);
      expect(res.status).toBe(429);

      const burnCmds = allPipelines[1];
      const ownerFromFeed = burnCmds.find((c) => c[1] === "used:feed_token:tokhash456")?.[2];
      const ownerFromEarn = burnCmds.find((c) => c[1] === "used:earn_token:tokhash456")?.[2];
      const ownerFromProg = burnCmds.find((c) => c[1] === "used:feed_progress:tokhash456")?.[2];
      expect(ownerFromEarn).toBe(ownerFromFeed);
      expect(ownerFromProg).toBe(ownerFromFeed);

      const rollbackCmds = allPipelines[2];
      const rolledBackKeys = rollbackCmds.map((c) => c[3]);
      expect(rolledBackKeys).toContain("used:feed_token:tokhash456");
      expect(rolledBackKeys).toContain("used:earn_token:tokhash456");
      expect(rolledBackKeys).toContain("used:feed_progress:tokhash456");
      expect(rolledBackKeys).toContain("used:telemetry:user@paayh.com:xyz");
      expect(rolledBackKeys).not.toContain("lock:attention_pace:user@paayh.com");
    });

    it("highlightBuffer does not SREM processing key from index when DEL fails", async () => {
      const fakeRedis = createClusterAwareFakeRedis();
      const procKey = getProcessingBatchKey(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, `${Date.now()}_del_fail`);
      const idxKey = getProcessingIndexKey(REDIS_KEY_HIGHLIGHT_IMPRESSIONS);
      fakeRedis.hashes.set(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, new Map([["hl-1", "3"]]));
      fakeRedis.del.mockRejectedValueOnce(new Error("DEL failed"));
      fakeRedis.eval.mockImplementation(async (script: string, _numKeys: number, ...rest: unknown[]) => {
        if (script.includes("RENAME")) {
          const [srcKey, dstKey, iKey] = rest.map(String);
          const src = fakeRedis.hashes.get(srcKey);
          if (!src || src.size === 0) return [];
          fakeRedis.hashes.set(dstKey, new Map(src));
          fakeRedis.hashes.delete(srcKey);
          fakeRedis.sets.set(iKey, new Set([dstKey]));
          return ["hl-1", "3"];
        }
        return [];
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ error: null })),
        },
      }));

      const { flushHighlightImpressionsBufferToDB } = await import("@/lib/impressions/highlightBuffer");
      await flushHighlightImpressionsBufferToDB();

      expect(fakeRedis.sremCalls.filter((c) => c.key === idxKey)).toHaveLength(0);
      expect(procKey).toContain("buffer:{highlight_impressions}:processing:");
    });

    it("bookmarkBuffers orders HSET before EXPIRE and uses single-key DEL calls after LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG", async () => {
      const opOrder: string[] = [];
      const delCalls: string[][] = [];
      const fakeRedis = {
        status: "ready",
        eval: vi.fn(async () => ["OK", "1"]),
        del: vi.fn(async (...keys: string[]) => {
          delCalls.push(keys);
          return 1;
        }),
        hset: vi.fn(async () => {
          opOrder.push("hset");
          return 1;
        }),
        expire: vi.fn(async () => {
          opOrder.push("expire");
          return 1;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const { atomicEnqueueBookmarkSalesMessage } = await import("@/lib/bookmarks/bookmarkBuffers");
      const res = await atomicEnqueueBookmarkSalesMessage({
        adId: "ad-bm-1",
        advertiserEmail: "adv@paayh.com",
        message: "Hello",
        sentAt: new Date().toISOString(),
        nextAllowedAt: new Date(Date.now() + 86_400_000).toISOString(),
      });

      expect(res.ok).toBe(true);
      expect(opOrder).toEqual(["hset", "expire"]);
      expect(delCalls.every((keys) => keys.length === 1)).toBe(true);
    });
  });
});
