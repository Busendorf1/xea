import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  areSameRedisSlot,
  assertSameRedisSlot,
  extractRedisHashTag,
  formatBufferShardKey,
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  getBufferShardKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
  getRedisClusterSlot,
  resolveBufferShardKey,
} from "../redis/clusterKeys";
import {
  formatBufferShardKeyEdge,
  getBufferRoutedAndLegacyKeysEdge,
} from "../../supabase/functions/_shared/bufferShards";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIG_MAM11 =
  "supabase/migrations/20261225210000_sargable_commission_ledger_lookups_mam11.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunction(sql: string, fnName: string): {
  header: string;
  body: string;
  tailAfterBody: string;
} {
  const pattern = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${fnName}\\s*\\(([\\s\\S]*?)\\)([\\s\\S]*?)AS\\s+\\$\\$`,
    "i"
  );
  const match = pattern.exec(sql);
  if (!match) throw new Error(`Function public.${fnName} not found`);
  const bodyStart = match.index + match[0].length;
  const bodyEnd = sql.indexOf("$$;", bodyStart);
  if (bodyEnd === -1) throw new Error(`Closing $$; not found for public.${fnName}`);
  return {
    header: match[0],
    body: sql.slice(bodyStart, bodyEnd),
    tailAfterBody: sql.slice(bodyEnd + 3, bodyEnd + 400),
  };
}

function createClusterMockRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const strings = new Map<string, string>();
  const delCalls: string[][] = [];
  const pipelineDelCalls: string[][] = [];
  const pipelineGetCalls: string[] = [];
  const sscanCalls: string[] = [];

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

  const client = {
    status: "ready",
    hashes,
    sets,
    strings,
    delCalls,
    pipelineDelCalls,
    pipelineGetCalls,
    sscanCalls,
    get: vi.fn(async (k: string) => strings.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes("NX") && strings.has(k)) return null;
      strings.set(k, v);
      return "OK";
    }),
    exists: vi.fn(async (k: string) =>
      hashes.has(k) || sets.has(k) || strings.has(k) ? 1 : 0
    ),
    hget: vi.fn(async (k: string, f: string) => hashes.get(k)?.get(f) ?? null),
    hmget: vi.fn(async (k: string, ...fields: string[]) => {
      const h = hashes.get(k);
      return fields.map((f) => (h?.has(f) ? h.get(f)! : null));
    }),
    hgetall: vi.fn(async (k: string) => {
      const h = hashes.get(k);
      return h ? Object.fromEntries(h.entries()) : {};
    }),
    hincrbyfloat: vi.fn(async (k: string, f: string, delta: number) => {
      const h = getHash(k);
      const next = Number(((Number(h.get(f)) || 0) + delta).toFixed(6));
      h.set(f, String(next));
      return String(next);
    }),
    hdel: vi.fn(async (k: string, ...fields: string[]) => {
      const h = hashes.get(k);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) if (h.delete(f)) removed++;
      return removed;
    }),
    sscan: vi.fn(async (k: string) => {
      sscanCalls.push(k);
      return ["0", Array.from(sets.get(k) ?? [])];
    }),
    smembers: vi.fn(async (k: string) => Array.from(sets.get(k) ?? [])),
    sadd: vi.fn(async (k: string, ...members: string[]) => {
      const s = getSet(k);
      for (const m of members) s.add(m);
      return members.length;
    }),
    srem: vi.fn(async (k: string, ...members: string[]) => {
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) if (s.delete(m)) removed++;
      return removed;
    }),
    del: vi.fn(async (...keys: string[]) => {
      delCalls.push(keys);
      if (keys.length > 1) {
        assertSameRedisSlot("mockRedis.del", ...keys);
      }
      let count = 0;
      for (const k of keys) {
        if (hashes.delete(k)) count++;
        if (sets.delete(k)) count++;
        if (strings.delete(k)) count++;
      }
      return count;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => Promise<unknown>> = [];
      const pipe = {
        get: (k: string) => {
          pipelineGetCalls.push(k);
          ops.push(() => client.get(k));
          return pipe;
        },
        del: (...keys: string[]) => {
          pipelineDelCalls.push(keys);
          ops.push(() => client.del(...keys));
          return pipe;
        },
        srem: (k: string, m: string) => {
          ops.push(() => client.srem(k, m));
          return pipe;
        },
        hincrbyfloat: (k: string, f: string, d: number) => {
          ops.push(() => client.hincrbyfloat(k, f, d));
          return pipe;
        },
        exec: async () => {
          const out: Array<[null, unknown]> = [];
          for (const op of ops) out.push([null, await op()]);
          return out;
        },
      };
      return pipe;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: unknown[]) => {
      const keys = rest.slice(0, numKeys).map(String);
      // Enforce Redis Cluster single-slot rule
      assertSameRedisSlot("mockRedis.eval", ...keys);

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
      if (script.includes("HINCRBYFLOAT")) {
        const [srcKey, dstKey, idxKey] = keys;
        const skip = new Set(rest.slice(numKeys).map(String));
        const src = hashes.get(srcKey);
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            if (skip.has(f)) continue;
            const delta = Number(v);
            if (Number.isFinite(delta) && delta > 0) {
              dst.set(f, String(Number(((Number(dst.get(f)) || 0) + delta).toFixed(6))));
            }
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

function loadEdgeMonetization(
  pipelineImpl: (cmds: Array<Array<string | number>>) => Promise<Array<{ result?: unknown }>>
) {
  const bufferShardsRaw = readRepo("supabase/functions/_shared/bufferShards.ts");
  const bufferShardsTranspiled = ts.transpileModule(bufferShardsRaw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const bufferShardsMod = { exports: {} as Record<string, any> };
  new Function("module", "exports", bufferShardsTranspiled)(
    bufferShardsMod,
    bufferShardsMod.exports
  );

  const monRaw = readRepo("supabase/functions/user-action/monetization.ts");
  const monTranspiled = ts.transpileModule(monRaw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const monMod = { exports: {} as Record<string, any> };
  const customRequire = (spec: string) => {
    if (spec === "../_shared/bufferShards.ts") return bufferShardsMod.exports;
    if (spec === "../_shared/walletPin.ts") {
      return {
        verifyTransactionPinEdge: async () => ({ valid: true, statusCode: 200 }),
      };
    }
    if (spec === "../_shared/atwEngine.ts") {
      return {
        computeAtwTierDetails: (input: {
          clicks: number;
          attentionWorthScore: number;
          currentTier?: string;
        }) => ({
          tier: input.currentTier || "ATW1",
          tierLevel: 1,
          holdingCap: 1000,
          maxHoldingCap: 1000,
          score: input.attentionWorthScore,
          ratingBonusClicks: 0,
          effectiveClicks: input.clicks,
          nextTierClicks: 500,
          progressPercent: 0,
          isUnlimited: false,
        }),
      };
    }
    if (spec === "../_shared/cors.ts") {
      return {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status = 400) =>
          new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status }),
      };
    }
    if (spec === "../_shared/rateLimit.ts") {
      return {
        upstashPipeline: vi.fn(pipelineImpl),
      };
    }
    throw new Error(`Unexpected import: ${spec}`);
  };
  new Function("require", "module", "exports", monTranspiled)(
    customRequire,
    monMod,
    monMod.exports
  );
  return monMod.exports;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("@/lib/redis");
  vi.doUnmock("../redis");
  vi.doUnmock("./redis");
  vi.doUnmock("@/lib/utils/dbAdmin");
  vi.doUnmock("../utils/dbAdmin");
  vi.doUnmock("./utils/dbAdmin");
  vi.doUnmock("@/lib/adminHelper");
  vi.doUnmock("../adminHelper");
  vi.doUnmock("./adminHelper");
  vi.doUnmock("./notifications/milestoneNotifications");
  vi.doUnmock("./ads/impressionFlushWorker");
  vi.resetModules();
});

describe("MAM #11 (P2 #2): Redis Cluster CROSSSLOT safety, hot buffer sharding & sargable SQL lookups", () => {
  describe("1. lib/agent/ Cluster-safe single-key DEL", () => {
    it("delRedisKeysClusterSafe deduplicates, chunks at 200 single-key pipeline.del commands, and never emits multi-key DEL", async () => {
      const mockRedis = createClusterMockRedis();
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));

      const { delRedisKeysClusterSafe, invalidateAgentCaches } = await import(
        "../agent/agentCache"
      );

      // 450 distinct keys + duplicates + blanks => 450 single-key pipeline.del calls across 3 chunks (200, 200, 50)
      const keys = Array.from({ length: 450 }, (_, i) => `agent:net_cache:u${i}@paayh.com`);
      keys.push(keys[0], keys[1], "", null as unknown as string);
      for (const k of keys) {
        if (k) mockRedis.strings.set(k, "cached");
      }

      await delRedisKeysClusterSafe(keys);

      expect(mockRedis.pipeline).toHaveBeenCalledTimes(3);
      expect(mockRedis.pipelineDelCalls).toHaveLength(450);
      expect(mockRedis.pipelineDelCalls.every((args) => args.length === 1)).toBe(true);
      expect(mockRedis.delCalls.every((args) => args.length === 1)).toBe(true);
      expect(mockRedis.strings.size).toBe(0);

      // Reset and test invalidateAgentCaches with whitespace/duplicate emails
      mockRedis.pipeline.mockClear();
      mockRedis.pipelineDelCalls.length = 0;
      mockRedis.delCalls.length = 0;
      mockRedis.strings.set("agent:upline_fast:a@paayh.com", "1");
      mockRedis.strings.set("agent:net_cache:a@paayh.com", "1");
      mockRedis.strings.set("agent:upline_fast:b@paayh.com", "1");
      mockRedis.strings.set("agent:net_cache:b@paayh.com", "1");

      await invalidateAgentCaches(["  A@Paayh.com ", "a@paayh.com", "   ", null, "b@paayh.com"]);

      expect(mockRedis.pipelineDelCalls).toHaveLength(4);
      expect(mockRedis.pipelineDelCalls.every((args) => args.length === 1)).toBe(true);
      expect(mockRedis.strings.size).toBe(0);
    });

    it("delRedisKeysClusterSafe falls back to single-key del() calls when pipeline is unavailable", async () => {
      const delSpy = vi.fn(async (..._keys: string[]) => 1);
      vi.doMock("@/lib/redis", () => ({
        default: { status: "ready", del: delSpy },
        isRedisReady: () => true,
      }));

      const { delRedisKeysClusterSafe } = await import("../agent/agentCache");
      await delRedisKeysClusterSafe(["k1", "k2", "k3", "k2"]);

      expect(delSpy).toHaveBeenCalledTimes(3);
      for (const call of delSpy.mock.calls) {
        expect(call).toHaveLength(1);
      }
    });

    it("purgeDeletedUserFromAgentCaches issues separate single-key pipeline.del commands for edge, downline, and status", async () => {
      const mockRedis = createClusterMockRedis();
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));

      const { purgeDeletedUserFromAgentCaches } = await import("../agent/agentCache");
      await purgeDeletedUserFromAgentCaches({
        email: "deleted@paayh.com",
        referrerEmail: "up@paayh.com",
        refereeEmails: ["r1@paayh.com"],
      });

      expect(mockRedis.pipelineDelCalls.length).toBeGreaterThanOrEqual(8);
      for (const args of mockRedis.pipelineDelCalls) {
        expect(args).toHaveLength(1);
      }
      expect(mockRedis.delCalls.every((args) => args.length === 1)).toBe(true);
    });

    it("agentAdminDetach removes followers/upline with zero multi-key DEL commands", async () => {
      const mockRedis = createClusterMockRedis();
      const chain: any = {
        delete: () => chain,
        update: () => chain,
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        limit: () =>
          Promise.resolve({
            data: [{ referee_email: "f1@paayh.com" }, { referee_email: "f2@paayh.com" }],
          }),
        insert: () => Promise.resolve({ error: null }),
        maybeSingle: () => Promise.resolve({ data: { referrer_email: "up@paayh.com" } }),
        then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: () => chain },
      }));

      const { removeAgentFollower, removeAllAgentFollowers, detachUplineAgent } = await import(
        "../agent/agentAdminDetach"
      );

      await removeAgentFollower({ agentEmail: "ag@paayh.com", refereeEmail: "f1@paayh.com" });
      await removeAllAgentFollowers({ agentEmail: "ag@paayh.com" });
      await detachUplineAgent({ refereeEmail: "f1@paayh.com" });

      expect(mockRedis.pipelineDelCalls.length).toBeGreaterThan(0);
      expect(mockRedis.pipelineDelCalls.every((args) => args.length === 1)).toBe(true);
      expect(mockRedis.delCalls.every((args) => args.length === 1)).toBe(true);

      const cacheSrc = readRepo("lib/agent/agentCache.ts");
      const detachSrc = readRepo("lib/agent/agentAdminDetach.ts");
      expect(cacheSrc).not.toContain("redisConnection.del(...keys)");
      expect(detachSrc).not.toContain("redisConnection.del(");
    });
  });

  describe("2. Cluster hash-tag sharding for buffer:{atw_score_deltas} and xea:affiliate:{yield}:buffer:v1", () => {
    it("defaults to legacy unsharded keys when REDIS_BUFFER_SHARDS is unset/1 and uses distinct slot tags when > 1", () => {
      const atwBase = "buffer:{atw_score_deltas}";
      const affBase = "xea:affiliate:{yield}:buffer:v1";

      expect(getBufferShardKeys(atwBase, 1)).toEqual([atwBase]);
      expect(getBufferReadKeys(atwBase, 1)).toEqual([atwBase]);
      expect(getBufferRoutedAndLegacyKeys(atwBase, "a@paayh.com", 1)).toEqual([atwBase]);
      expect(getBufferShardKeys(affBase, 1)).toEqual([affBase]);
      expect(getBufferReadKeys(affBase, 1)).toEqual([affBase]);

      const atwShards = getBufferShardKeys(atwBase, 4);
      const affShards = getBufferShardKeys(affBase, 4);

      expect(atwShards).toEqual([
        "buffer:{atw_score_deltas:s0}",
        "buffer:{atw_score_deltas:s1}",
        "buffer:{atw_score_deltas:s2}",
        "buffer:{atw_score_deltas:s3}",
      ]);
      expect(affShards).toEqual([
        "xea:affiliate:{yield:s0}:buffer:v1",
        "xea:affiliate:{yield:s1}:buffer:v1",
        "xea:affiliate:{yield:s2}:buffer:v1",
        "xea:affiliate:{yield:s3}:buffer:v1",
      ]);

      // Distinct slots across shards & exact Node/Edge key parity
      expect(new Set(atwShards.map(getRedisClusterSlot)).size).toBe(4);
      expect(new Set(affShards.map(getRedisClusterSlot)).size).toBe(4);
      for (let i = 0; i < 4; i++) {
        expect(formatBufferShardKey(atwBase, i)).toBe(formatBufferShardKeyEdge(atwBase, i));
        expect(extractRedisHashTag(atwShards[i])).toBe(`atw_score_deltas:s${i}`);
        expect(extractRedisHashTag(affShards[i])).toBe(`yield:s${i}`);
        expect(
          areSameRedisSlot(
            atwShards[i],
            getProcessingBatchKey(atwShards[i], "1700000000000_0_abc"),
            getProcessingIndexKey(atwShards[i])
          )
        ).toBe(true);
        expect(
          areSameRedisSlot(
            affShards[i],
            getProcessingBatchKey(affShards[i], "1700000000000_0_abc"),
            getProcessingIndexKey(affShards[i])
          )
        ).toBe(true);
      }
      expect(getBufferReadKeys(atwBase, 4)).toEqual([atwBase, ...atwShards]);
      expect(getBufferReadKeys(affBase, 4)).toEqual([affBase, ...affShards]);
    });

    it("atwBuffer routes writes across shards, overlays legacy + shard deltas, and drains all shards without losing failed shard deltas", async () => {
      vi.stubEnv("REDIS_BUFFER_SHARDS", "4");
      const mockRedis = createClusterMockRedis();
      const appliedBatches: Array<{ emails: string[]; deltas: number[] }> = [];
      const ATW_BASE_KEY = "buffer:{atw_score_deltas}";
      const findEmailOnDifferentShard = (prefix: string, avoidShards: Set<string>) => {
        for (let i = 0; i < 200; i++) {
          const candidate = `${prefix}${i}@paayh.com`;
          const shard = resolveBufferShardKey(ATW_BASE_KEY, candidate, 4);
          if (!avoidShards.has(shard)) return { email: candidate, shard };
        }
        throw new Error(`Could not find email on distinct shard for ${prefix}`);
      };
      const u1Shard = resolveBufferShardKey(ATW_BASE_KEY, "u1@paayh.com", 4);
      const u2Pick = findEmailOnDifferentShard("healthy", new Set([u1Shard]));
      const failPick = findEmailOnDifferentShard("shardfail", new Set([u1Shard, u2Pick.shard]));
      let failEmailOnce = failPick.email;

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string, params: { p_emails: string[]; p_deltas: number[] }) => {
            if (fn === "bulk_apply_atw_deltas") {
              if (failEmailOnce && params.p_emails.includes(failEmailOnce)) {
                failEmailOnce = "";
                return { data: null, error: { message: "transient RPC failure" } };
              }
              appliedBatches.push({ emails: params.p_emails, deltas: params.p_deltas });
            }
            return { data: [], error: null };
          }),
        },
      }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        syncSqlAtwUpgradeNotifications: vi.fn(async () => {}),
      }));

      const {
        REDIS_KEY_ATW_BUFFER,
        bufferBulkUserAtwIncrements,
        bufferUserAtwIncrement,
        flushAtwScoreBufferToDB,
        getPendingAtwScoreDelta,
        getPendingAtwScoreDeltas,
      } = await import("../atwBuffer");

      // Seed a legacy pre-rollout delta for u1@paayh.com
      mockRedis.hashes.set(REDIS_KEY_ATW_BUFFER, new Map([["u1@paayh.com", "0.2"]]));

      await bufferUserAtwIncrement("u1@paayh.com", 0.3);
      await bufferBulkUserAtwIncrements([
        { email: u2Pick.email, delta: 0.4 },
        { email: failPick.email, delta: 0.5 },
      ]);

      expect(u1Shard).not.toBe(REDIS_KEY_ATW_BUFFER);
      expect(mockRedis.hashes.get(u1Shard)?.get("u1@paayh.com")).toBe("0.3");

      // Single & batch overlays sum legacy + routed shard
      expect(await getPendingAtwScoreDelta("u1@paayh.com")).toBe(0.5);
      const batchOverlay = await getPendingAtwScoreDeltas([
        "u1@paayh.com",
        u2Pick.email,
        failPick.email,
      ]);
      expect(batchOverlay["u1@paayh.com"]).toBe(0.5);
      expect(batchOverlay[u2Pick.email]).toBe(0.4);
      expect(batchOverlay[failPick.email]).toBe(0.5);

      // First flush: failing shard rolls back cleanly to its OWN shard key; healthy shards succeed
      const firstFlush = await flushAtwScoreBufferToDB();
      expect(firstFlush.flushedUsers).toBe(2);
      expect(mockRedis.hashes.get(failPick.shard)?.get(failPick.email)).toBe("0.5");
      expect(mockRedis.hashes.get(u2Pick.shard)).toBeUndefined();

      // Second flush drains ONLY rolled-back shard with zero stranded deltas
      const secondFlush = await flushAtwScoreBufferToDB();
      expect(secondFlush.flushedUsers).toBe(1);
      expect(mockRedis.hashes.get(REDIS_KEY_ATW_BUFFER)).toBeUndefined();
      for (const s of getBufferShardKeys(REDIS_KEY_ATW_BUFFER, 4)) {
        expect(mockRedis.hashes.get(s)).toBeUndefined();
      }
      expect(appliedBatches.flatMap((b) => b.emails)).toContain(failPick.email);
      const totalU1 = appliedBatches
        .flatMap((b) => b.emails.map((e, i) => ({ e, d: b.deltas[i] })))
        .filter((x) => x.e === "u1@paayh.com")
        .reduce((acc, x) => acc + x.d, 0);
      expect(Number(totalU1.toFixed(4))).toBe(0.5);
    });

    it("affiliateEngine shards writes across Cluster slots and drains legacy + all shards cleanly", async () => {
      vi.stubEnv("REDIS_BUFFER_SHARDS", "4");
      const mockRedis = createClusterMockRedis();
      const credited = new Map<string, number>();

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/adminHelper", () => ({
        PRECONFIGURED_SPECIAL_ROLES: {},
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
            if (fn === "credit_affiliate_platform_share_atomic") {
              return { data: null, error: { message: "force redis fallback" } };
            }
            if (fn === "increment_user_balance_atomic") {
              const em = String(params.p_email);
              credited.set(em, Number(((credited.get(em) || 0) + Number(params.p_amount)).toFixed(4)));
              return { data: { success: true }, error: null };
            }
            return { data: { success: true }, error: null };
          }),
          from: () => ({
            select: () => ({
              eq: () => ({
                limit: async () => ({
                  data: [
                    { email: "aff1@paayh.com" },
                    { email: "aff2@paayh.com" },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        },
      }));

      const {
        AFFILIATE_BUFFER_KEY,
        creditAffiliatePlatformShare,
        flushPendingAffiliateYield,
      } = await import("../affiliateEngine");

      // Seed legacy pre-rollout delta + lock out auto-flush during write check
      mockRedis.hashes.set(AFFILIATE_BUFFER_KEY, new Map([["aff1@paayh.com", "1.25"]]));
      mockRedis.strings.set("xea:affiliate:yield:flush_lock:v1", "1");

      await creditAffiliatePlatformShare(100, "ad-1", "earner@paayh.com");
      // 1.8% of 100 / 2 affiliates = 0.9 each
      const aff1Shard = resolveBufferShardKey(AFFILIATE_BUFFER_KEY, "aff1@paayh.com", 4);
      const aff2Shard = resolveBufferShardKey(AFFILIATE_BUFFER_KEY, "aff2@paayh.com", 4);
      expect(aff1Shard).not.toBe(AFFILIATE_BUFFER_KEY);
      expect(mockRedis.hashes.get(aff1Shard)?.get("aff1@paayh.com")).toBe("0.9");
      expect(mockRedis.hashes.get(aff2Shard)?.get("aff2@paayh.com")).toBe("0.9");

      await flushPendingAffiliateYield();

      expect(credited.get("aff1@paayh.com")).toBe(2.15);
      expect(credited.get("aff2@paayh.com")).toBe(0.9);
      expect(mockRedis.hashes.get(AFFILIATE_BUFFER_KEY)).toBeUndefined();
      for (const s of getBufferShardKeys(AFFILIATE_BUFFER_KEY, 4)) {
        expect(mockRedis.hashes.get(s)).toBeUndefined();
      }
    });

    it("delRedisKeysClusterSafe handles invalid/NaN chunkSize and getRedisValuesClusterSafe uses single-key pipeline GETs", async () => {
      const mockRedis = createClusterMockRedis();
      mockRedis.strings.set("agent:status:a@paayh.com", '{"isAgent":true}');
      mockRedis.strings.set("agent:status:b@paayh.com", '{"isAgent":false}');
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));

      const { delRedisKeysClusterSafe, getRedisValuesClusterSafe } = await import(
        "../agent/agentCache"
      );

      const vals = await getRedisValuesClusterSafe([
        "agent:status:a@paayh.com",
        "agent:status:missing@paayh.com",
        "agent:status:b@paayh.com",
      ]);
      expect(vals).toEqual(['{"isAgent":true}', null, '{"isAgent":false}']);
      expect(mockRedis.pipelineGetCalls).toEqual([
        "agent:status:a@paayh.com",
        "agent:status:missing@paayh.com",
        "agent:status:b@paayh.com",
      ]);

      await delRedisKeysClusterSafe(
        ["agent:status:a@paayh.com", "agent:status:b@paayh.com"],
        Number.NaN
      );
      expect(mockRedis.strings.has("agent:status:a@paayh.com")).toBe(false);
      expect(mockRedis.strings.has("agent:status:b@paayh.com")).toBe(false);
    });

    it("flushPendingAffiliateYield selectively excludes committed fields whose HDEL failed during partial shard failure", async () => {
      vi.stubEnv("REDIS_BUFFER_SHARDS", "4");
      const mockRedis = createClusterMockRedis();
      const origHdel = mockRedis.hdel;
      mockRedis.hdel = vi.fn(async (k: string, ...fields: string[]) => {
        if (fields.includes("aff1@paayh.com")) {
          throw new Error("simulated HDEL network blip");
        }
        return origHdel(k, ...fields);
      });

      const credited = new Map<string, number>();
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (name: string, params: Record<string, any>) => {
            if (name === "increment_user_balance_atomic") {
              if (params.p_email === "aff2@paayh.com") {
                return { data: null, error: { message: "transient db error" } };
              }
              credited.set(
                params.p_email,
                Number(((credited.get(params.p_email) || 0) + Number(params.p_amount)).toFixed(4))
              );
              return { data: { success: true }, error: null };
            }
            return { data: null, error: null };
          }),
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: { message: "fallback fail" } }),
              }),
            }),
          }),
        },
      }));

      const { AFFILIATE_BUFFER_KEY, flushPendingAffiliateYield } = await import(
        "../affiliateEngine"
      );

      // Put both affiliates on the SAME shard to exercise partial shard failure
      const shard0 = getBufferShardKeys(AFFILIATE_BUFFER_KEY, 4)[0];
      mockRedis.hashes.set(
        shard0,
        new Map([
          ["aff1@paayh.com", "1.5"],
          ["aff2@paayh.com", "2.0"],
        ])
      );

      await flushPendingAffiliateYield();

      // aff1 committed (even though its HDEL threw) -> MUST NOT be restored into shard0
      expect(credited.get("aff1@paayh.com")).toBe(1.5);
      expect(mockRedis.hashes.get(shard0)?.has("aff1@paayh.com")).toBe(false);
      // aff2 failed -> MUST be restored into shard0 for retry
      expect(mockRedis.hashes.get(shard0)?.get("aff2@paayh.com")).toBe("2");
    });

    it("resetInactiveMonetizedUsersTask fallback clears routed + legacy ATW and click progress Redis hashes", async () => {
      vi.stubEnv("REDIS_BUFFER_SHARDS", "4");
      const mockRedis = createClusterMockRedis();
      const targetEmail = "stale30d@paayh.com";
      const atwKeys = getBufferRoutedAndLegacyKeys("buffer:{atw_score_deltas}", targetEmail, 4);
      const progKeys = getBufferRoutedAndLegacyKeys("buffer:{user_click_progress}", targetEmail, 4);
      for (const k of atwKeys) mockRedis.hashes.set(k, new Map([[targetEmail, "0.4"]]));
      for (const k of progKeys) mockRedis.hashes.set(k, new Map([[targetEmail, "25"]]));
      mockRedis.strings.set(`user:live_clicks:v2:${targetEmail}`, "25");
      mockRedis.strings.set(`user:live_atw_score:v2:${targetEmail}`, "0.5");

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
          from: () => {
            const chain: any = {
              select: () => chain,
              lt: () => chain,
              or: () => chain,
              limit: async () => ({
                data: [
                  {
                    id: "u-stale-1",
                    email: targetEmail,
                    is_affiliate: false,
                    is_career: false,
                    monetized: "true",
                    monetization_clicks: 25,
                    atw_tier: "ATW1",
                    attention_worth_score: 0.5,
                    last_active_at: "2020-01-01T00:00:00.000Z",
                  },
                ],
                error: null,
              }),
              update: () => ({
                in: async () => ({ error: null }),
              }),
            };
            return chain;
          },
        },
      }));

      const { resetInactiveMonetizedUsersTask } = await import("../cron/databaseCleanupTasks");
      await resetInactiveMonetizedUsersTask({
        cronBatchId: "batch-test-1",
        archiveRows: vi.fn().mockResolvedValue(undefined),
      });

      for (const k of atwKeys) {
        expect(mockRedis.hashes.get(k)?.has(targetEmail)).toBe(false);
      }
      for (const k of progKeys) {
        expect(mockRedis.hashes.get(k)?.has(targetEmail)).toBe(false);
      }
      expect(mockRedis.strings.has(`user:live_clicks:v2:${targetEmail}`)).toBe(false);
      expect(mockRedis.strings.has(`user:live_atw_score:v2:${targetEmail}`)).toBe(false);
    });

    it("Edge monetization.ts reads and HDELs both legacy and routed ATW shards, and Web reset callers contain zero bare ATW HDEL", async () => {
      vi.stubEnv("REDIS_BUFFER_SHARDS", "4");
      const cleanEmail = "edgeuser@paayh.com";
      const expectedAtwKeys = getBufferRoutedAndLegacyKeysEdge(
        "buffer:{atw_score_deltas}",
        cleanEmail,
        4
      );
      expect(expectedAtwKeys).toHaveLength(2);

      const kv = new Map<string, string>([
        [`${expectedAtwKeys[0]}::${cleanEmail}`, "0.2"],
        [`${expectedAtwKeys[1]}::${cleanEmail}`, "0.3"],
      ]);
      const recordedCmds: Array<Array<string | number>> = [];

      const edgeMon = loadEdgeMonetization(async (cmds) => {
        recordedCmds.push(...cmds);
        return cmds.map((cmd) => {
          if (cmd[0] === "HGET") {
            return { result: kv.get(`${cmd[1]}::${cmd[2]}`) ?? null };
          }
          if (cmd[0] === "HDEL") {
            kv.delete(`${cmd[1]}::${cmd[2]}`);
            return { result: 1 };
          }
          return { result: null };
        });
      });

      const mockSupabase = {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "deactivated_users") return { data: null };
                return {
                  data: {
                    id: "u-edge-1",
                    email: cleanEmail,
                    username: "edgeuser",
                    balance: 100,
                    monetized: "false",
                    monetization_clicks: 10,
                    has_cancelled_monetization: true,
                    attention_worth_score: 0.1,
                    atw_tier: "ATW1",
                    last_active_at: new Date().toISOString(),
                    is_affiliate: false,
                    is_career: false,
                  },
                  error: null,
                };
              },
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
      };

      const getRes = await edgeMon.handleGetMonetization(mockSupabase, cleanEmail);
      const getBody = await getRes.json();
      expect(getBody.attentionWorthScore).toBe(0.6);

      await edgeMon.handleCancelMonetization(mockSupabase, cleanEmail, {
        confirmText: "DEACTIVATE",
      });
      for (const k of expectedAtwKeys) {
        expect(recordedCmds).toContainEqual(["HDEL", k, cleanEmail]);
        expect(kv.has(`${k}::${cleanEmail}`)).toBe(false);
      }

      // Static audit across all Web reset callers
      for (const rel of [
        "app/api/monetize/route.ts",
        "app/api/monetize/cancel/route.ts",
        "app/api/monetize/resume/route.ts",
        "lib/utils/activityTracker.ts",
      ]) {
        const src = readRepo(rel);
        expect(src, `${rel} still has bare unsharded ATW HDEL`).not.toContain(
          '.hdel("buffer:{atw_score_deltas}"'
        );
        expect(src).toContain("getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER");
      }
    });
  });

  describe("3. Forward SQL Migration 20261225210000 invariants", () => {
    it("removes WHERE lower(email) from both RPCs, preserves Rec #16 pure static SQL, timeouts, pg_temp, grants, and db-migration.yml lint rules", () => {
      const sql = readRepo(MIG_MAM11);
      const stripped = stripSqlComments(sql);

      // Strictly after MAM #10
      expect(MIG_MAM11 > "supabase/migrations/20261225200000_user_monetization_daily_rollups_mam10.sql").toBe(
        true
      );

      // db-migration.yml lint rules
      expect(stripped).not.toMatch(/\bILIKE\b/i);
      const bareIndexLines = sql
        .split(/\r?\n/)
        .filter(
          (l) =>
            /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
            !/CONCURRENTLY/i.test(l) &&
            !/ci:allow-blocking-index/i.test(l)
        );
      expect(bareIndexLines).toEqual([]);

      // Zero non-sargable WHERE lower(email) anywhere in active SQL
      expect(stripped).not.toMatch(/WHERE\s+lower\s*\(\s*email\s*\)/i);

      // 1. flush_agent_commission_shards_atomic
      const flushFn = extractFunction(stripped, "flush_agent_commission_shards_atomic");
      expect(flushFn.header).toMatch(/RETURNS\s+JSONB/i);
      expect(flushFn.header).toMatch(/SECURITY\s+DEFINER/i);
      expect(flushFn.header).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
      expect(flushFn.header).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(flushFn.header).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(flushFn.body).not.toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'3s'/i);
      expect(flushFn.body).toContain("WHERE email = v_target");
      expect(flushFn.body).toContain("WHERE email = lower(trim(v_agent.agent_email))");
      expect(flushFn.tailAfterBody).toMatch(
        /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.flush_agent_commission_shards_atomic\(TEXT,\s*INT\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
      );
      expect(flushFn.tailAfterBody).toMatch(
        /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.flush_agent_commission_shards_atomic\(TEXT,\s*INT\)\s+TO\s+service_role/i
      );

      // 2. write_double_entry_ledger_pair (Rec #16 pure static SQL preserved)
      const ledgerFn = extractFunction(stripped, "write_double_entry_ledger_pair");
      expect(ledgerFn.header).toMatch(/RETURNS\s+JSONB/i);
      expect(ledgerFn.header).toMatch(/SECURITY\s+DEFINER/i);
      expect(ledgerFn.header).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
      expect(ledgerFn.header).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(ledgerFn.header).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(ledgerFn.body).toContain("WHERE email = v_curr_email");
      expect(ledgerFn.body).toContain("WHERE user_email = v_curr_email;");
      expect(ledgerFn.body).toContain("jsonb_typeof(p_metadata) = 'object'");
      expect(ledgerFn.body).toContain("ON CONFLICT (reference) DO NOTHING");
      // Pure static SQL assertions
      expect(ledgerFn.body).not.toMatch(/\binformation_schema\b/i);
      expect(ledgerFn.body).not.toMatch(/\bpg_index\b/i);
      expect(ledgerFn.body).not.toMatch(/\bpg_class\b/i);
      expect(ledgerFn.body).not.toMatch(/\bpg_namespace\b/i);
      expect(ledgerFn.body).not.toMatch(/\bpg_attribute\b/i);
      expect(ledgerFn.body).not.toMatch(/\bto_regclass\b/i);
      expect(ledgerFn.body).not.toMatch(/\bEXECUTE\b/i);
      expect(ledgerFn.tailAfterBody).toMatch(
        /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.write_double_entry_ledger_pair\(TEXT,\s*TEXT,\s*TEXT,\s*BIGINT,\s*UUID,\s*UUID,\s*BIGINT,\s*BIGINT,\s*JSONB\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
      );
      expect(ledgerFn.tailAfterBody).toMatch(
        /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.write_double_entry_ledger_pair\(TEXT,\s*TEXT,\s*TEXT,\s*BIGINT,\s*UUID,\s*UUID,\s*BIGINT,\s*BIGINT,\s*JSONB\)\s+TO\s+service_role/i
      );
    });
  });
});
