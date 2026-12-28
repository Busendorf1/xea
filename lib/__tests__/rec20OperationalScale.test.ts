import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areSameRedisSlot,
  computeBufferShardIndex,
  formatBufferShardKey,
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  getBufferShardKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
  getRedisClusterSlot,
  parseRedisBufferShardCount,
  resolveBufferShardKey,
} from "../redis/clusterKeys";
import {
  computeBufferShardIndexEdge,
  formatBufferShardKeyEdge,
  getBufferRoutedAndLegacyKeysEdge,
  resolveBufferShardKeyEdge,
} from "../../supabase/functions/_shared/bufferShards";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIG_REC20 = "supabase/migrations/20261225130000_schedule_uuid_backfill_cron_rec20.sql";
const CUTOVER_SQL = "supabase/maintenance/monthly_partition_cutover.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function createMockRedis(initialHashes: Record<string, Record<string, string>> = {}) {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  for (const [k, obj] of Object.entries(initialHashes)) {
    hashes.set(k, new Map(Object.entries(obj)));
  }

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };

  const client = {
    status: "ready",
    hashes,
    sets,
    sscan: vi.fn(async (key: string) => ["0", Array.from(sets.get(key) ?? [])]),
    smembers: vi.fn(async (key: string) => Array.from(sets.get(key) ?? [])),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      let s = sets.get(key);
      if (!s) {
        s = new Set();
        sets.set(key, s);
      }
      for (const m of members) s.add(m);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) if (s.delete(m)) removed++;
      return removed;
    }),
    exists: vi.fn(async (key: string) => (hashes.has(key) || sets.has(key) ? 1 : 0)),
    hincrby: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = (Number(h.get(field)) || 0) + delta;
      h.set(field, String(next));
      return next;
    }),
    hincrbyfloat: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = Number(((Number(h.get(field)) || 0) + delta).toFixed(4));
      h.set(field, String(next));
      return String(next);
    }),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
    hmget: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      return fields.map((f) => (h?.has(f) ? h.get(f)! : null));
    }),
    hgetall: vi.fn(async (key: string) => {
      const h = hashes.get(key);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) if (h.delete(f)) removed++;
      return removed;
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) if (hashes.delete(k)) count++;
      return count;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => Promise<unknown>> = [];
      const pipe = {
        hincrby: (key: string, field: string, delta: number) => {
          ops.push(() => client.hincrby(key, field, delta));
          return pipe;
        },
        hincrbyfloat: (key: string, field: string, delta: number) => {
          ops.push(() => client.hincrbyfloat(key, field, delta));
          return pipe;
        },
        hmget: (key: string, ...fields: string[]) => {
          ops.push(() => client.hmget(key, ...fields));
          return pipe;
        },
        exec: async () => {
          const out: Array<[Error | null, unknown]> = [];
          for (const op of ops) {
            out.push([null, await op()]);
          }
          return out;
        },
      };
      return pipe;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
      const keys = rest.slice(0, numKeys);
      const args = rest.slice(numKeys);
      if (script.includes("RENAME")) {
        const [src, dst, idx] = keys;
        const h = hashes.get(src);
        if (!h || h.size === 0) return [];
        hashes.set(dst, new Map(h));
        hashes.delete(src);
        if (idx) {
          let s = sets.get(idx);
          if (!s) {
            s = new Set();
            sets.set(idx, s);
          }
          s.add(dst);
        }
        const pairs: string[] = [];
        for (const [k, v] of h.entries()) pairs.push(k, v);
        return pairs;
      }
      if (script.includes("skip[field]")) {
        const [src, dst, idx] = keys;
        const skip = new Set(args);
        const h = hashes.get(src);
        let restored = 0;
        if (h) {
          const dh = getHash(dst);
          for (const [k, v] of h.entries()) {
            if (!skip.has(k)) {
              dh.set(k, String((Number(dh.get(k)) || 0) + Number(v)));
              restored++;
            }
          }
          hashes.delete(src);
        }
        if (idx) sets.get(idx)?.delete(src);
        return restored;
      }
      if (script.includes("inFlight = redis.call('HGETALL'")) {
        const [src, dst, idx] = keys;
        const h = hashes.get(src);
        if (h) {
          const dh = getHash(dst);
          for (const [k, v] of h.entries()) {
            dh.set(k, String((Number(dh.get(k)) || 0) + Number(v)));
          }
          hashes.delete(src);
        }
        if (idx) sets.get(idx)?.delete(src);
        return true;
      }
      if (script.includes("local dec = tonumber(ARGV[i+1])")) {
        const [key] = keys;
        const h = hashes.get(key);
        const remaining: string[] = [];
        for (let i = 0; i < args.length; i += 2) {
          const field = args[i];
          const dec = Number(args[i + 1]) || 0;
          if (dec > 0) {
            const cur = Number(h?.get(field) || 0);
            if (cur > 0 && h) {
              if (cur <= dec) {
                h.delete(field);
                if (h.size === 0) hashes.delete(key);
                const left = dec - cur;
                if (left > 0) remaining.push(field, String(left));
              } else {
                h.set(field, String(cur - dec));
              }
            } else {
              remaining.push(field, String(dec));
            }
          }
        }
        return remaining;
      }
      return 0;
    }),
  };
  return client;
}

describe("Recommendation #20 (P2 #5): UUID backfill cron, Redis buffer sharding, and ephemeral partition cutover", () => {
  const originalShardsEnv = process.env.REDIS_BUFFER_SHARDS;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.REDIS_BUFFER_SHARDS;
  });

  afterEach(() => {
    if (originalShardsEnv === undefined) {
      delete process.env.REDIS_BUFFER_SHARDS;
    } else {
      process.env.REDIS_BUFFER_SHARDS = originalShardsEnv;
    }
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Part 1: pg_cron schedule for Rec #30 UUID backfill
  // ---------------------------------------------------------------------------
  it("20261225130000 schedules backfill_hot_table_user_ids_batch idempotently behind pg_cron guard and passes CI hygiene", () => {
    const raw = readRepo(MIG_REC20);
    const stripped = stripSqlComments(raw);

    // Strictly after 20261225120000 and unique prefix
    const migFiles = fs
      .readdirSync(path.join(REPO_ROOT, "supabase/migrations"))
      .filter((f) => f.endsWith(".sql") && f.startsWith("20261225130000_"));
    expect(migFiles).toEqual(["20261225130000_schedule_uuid_backfill_cron_rec20.sql"]);

    // CI & db-migration.yml rules
    expect(stripped).toContain("SECURITY DEFINER");
    expect(stripped).toContain("SET search_path = public, pg_temp");
    expect(stripped).toContain("REVOKE ALL");
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX\b/i);
    expect(stripped).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);

    // Verified 4-arg signature, resumable cursor persistence, lock_not_available isolation & allowlist check
    expect(stripped).toContain(
      "to_regprocedure('public.backfill_hot_table_user_ids_batch(text,integer,integer,text)')"
    );
    expect(stripped).toContain("CREATE TABLE IF NOT EXISTS public.uuid_backfill_cron_cursors");
    expect(stripped).toContain("ALTER TABLE public.uuid_backfill_cron_cursors ENABLE ROW LEVEL SECURITY;");
    expect(stripped).toContain("REVOKE ALL ON TABLE public.uuid_backfill_cron_cursors FROM PUBLIC, anon, authenticated;");
    expect(stripped).toContain("GRANT ALL ON TABLE public.uuid_backfill_cron_cursors TO service_role;");
    expect(stripped).toMatch(
      /public\.backfill_hot_table_user_ids_batch\(\s*v_tbl,\s*v_batch_size,\s*v_max_batches,\s*v_last_cursor\s*\)/
    );
    expect(stripped).toContain("WHEN lock_not_available THEN");
    expect(stripped).toContain("CASE WHEN v_has_more THEN NULLIF(v_res->>'next_cursor', '') ELSE NULL END");
    expect(stripped).toContain("DELETE FROM public.uuid_backfill_cron_cursors WHERE table_name = v_tbl;");
    for (const tbl of [
      "ad_impressions",
      "payments",
      "addsactive",
      "ad_bookmarks",
      "ad_cta_clicks",
      "ad_8h_engagement_windows",
      "notifications",
    ]) {
      expect(stripped).toContain(`'${tbl}'`);
    }

    // Exact partial-index predicate for ad_impressions & Phase 4 attnotnull skip
    expect(stripped).toContain("WHERE t.user_id IS NULL");
    expect(stripped).toContain("AND t.user_email IS NOT NULL");
    expect(stripped).toContain("AND t.ad_id IS NOT NULL");
    expect(stripped).toContain("IF v_is_not_null IS NULL OR v_is_not_null THEN");

    // Self-terminating when all tables have 0 remaining NULL user_id rows
    expect(stripped).toContain("IF NOT v_any_pending THEN");
    expect(stripped).toContain("PERFORM cron.unschedule('backfill-hot-table-user-ids');");

    // Idempotent pg_cron registration behind extension + schema guard on staggered minutes
    expect(stripped).toContain("pg_extension WHERE extname = 'pg_cron'");
    expect(stripped).toContain("pg_namespace WHERE nspname = 'cron'");
    const schedMatch = stripped.match(
      /cron\.schedule\(\s*'backfill-hot-table-user-ids',\s*'([^']+)',\s*'SELECT public\.run_scheduled_user_id_backfill_cron\((\d+),\s*(\d+),\s*(\d+)\);'/
    );
    expect(schedMatch).not.toBeNull();
    const [minuteField, hourField] = schedMatch![1].split(" ");
    const minutes = minuteField.split(",").map(Number);
    expect(hourField).toBe("*");
    // Staggered away from minute 0/30 AND away from Rec #29 (7,22,37,52)
    expect(minutes.every((m) => m !== 0 && m !== 30 && ![7, 22, 37, 52].includes(m))).toBe(true);
    expect(Number(schedMatch![2])).toBeLessThanOrEqual(2000);
    expect(Number(schedMatch![3])).toBeLessThanOrEqual(5);
    expect(Number(schedMatch![4])).toBeLessThanOrEqual(30);

    // Strictly service_role-only
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.run_scheduled_user_id_backfill_cron(INT, INT, INT) FROM PUBLIC, anon, authenticated;"
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.run_scheduled_user_id_backfill_cron(INT, INT, INT) TO service_role;"
    );
  });

  // ---------------------------------------------------------------------------
  // Part 2: Cluster-safe hash-tag sharding helper + Edge parity
  // ---------------------------------------------------------------------------
  it("places shard tags INSIDE {...} so shards hit distinct Redis Cluster slots while defaulting cleanly to legacy keys", () => {
    // Safe defaults & clamping
    expect(parseRedisBufferShardCount(undefined)).toBe(1);
    expect(parseRedisBufferShardCount("")).toBe(1);
    expect(parseRedisBufferShardCount("0")).toBe(1);
    expect(parseRedisBufferShardCount("-4")).toBe(1);
    expect(parseRedisBufferShardCount("abc")).toBe(1);
    expect(parseRedisBufferShardCount("1")).toBe(1);
    expect(parseRedisBufferShardCount("8")).toBe(8);
    expect(parseRedisBufferShardCount("999")).toBe(32);

    // Unsharded default (shardCount=1) preserves exact legacy keys
    expect(resolveBufferShardKey("buffer:{clicks_website}", "ad-1", 1)).toBe("buffer:{clicks_website}");
    expect(resolveBufferShardKey("buffer:user_cta_clicks_pending", "u@example.com", 1)).toBe(
      "buffer:user_cta_clicks_pending"
    );
    expect(getBufferShardKeys("buffer:{clicks_website}", 1)).toEqual(["buffer:{clicks_website}"]);
    expect(getBufferReadKeys("buffer:{clicks_website}", 1)).toEqual(["buffer:{clicks_website}"]);
    expect(getBufferRoutedAndLegacyKeys("buffer:{user_click_progress}", "u@example.com", 1)).toEqual([
      "buffer:{user_click_progress}",
    ]);

    // Sharded format places `:sN` INSIDE `{...}` (NEVER `buffer:{name}:sN`)
    const s0 = formatBufferShardKey("buffer:{clicks_website}", 0);
    const s1 = formatBufferShardKey("buffer:{clicks_website}", 1);
    expect(s0).toBe("buffer:{clicks_website:s0}");
    expect(s1).toBe("buffer:{clicks_website:s1}");
    expect(getRedisClusterSlot(s0)).not.toBe(getRedisClusterSlot(s1));

    // Legacy non-tagged key gets wrapped in `{...:sN}` when sharded
    const p0 = formatBufferShardKey("buffer:user_cta_clicks_pending", 0);
    const p1 = formatBufferShardKey("buffer:user_cta_clicks_pending", 1);
    expect(p0).toBe("buffer:{user_cta_clicks_pending:s0}");
    expect(p1).toBe("buffer:{user_cta_clicks_pending:s1}");
    expect(getRedisClusterSlot(p0)).not.toBe(getRedisClusterSlot(p1));

    // Every shard's :processing:* and :processing_index stay co-located in the shard's exact slot
    for (const sk of getBufferShardKeys("buffer:{ad_impressions}", 8)) {
      expect(
        areSameRedisSlot(sk, getProcessingBatchKey(sk, "123_abc"), getProcessingIndexKey(sk))
      ).toBe(true);
    }

    // Distinct slot count across 16 shards is > 1 (in fact all 16 distinct for CRC16-XMODEM)
    const slots = new Set(getBufferShardKeys("buffer:{ad_impressions}", 16).map(getRedisClusterSlot));
    expect(slots.size).toBe(16);

    // Read keys include legacy unsharded key + all shards
    expect(getBufferReadKeys("buffer:{ad_impressions}", 3)).toEqual([
      "buffer:{ad_impressions}",
      "buffer:{ad_impressions:s0}",
      "buffer:{ad_impressions:s1}",
      "buffer:{ad_impressions:s2}",
    ]);

    // Node & Edge sharding helpers produce identical indices and keys
    const samples = ["ad-1", "ad-2", "alice@example.com", "uuid-abc|bob@test.com", "poll-99:3"];
    for (const sample of samples) {
      for (const n of [1, 2, 4, 8, 16, 32]) {
        expect(computeBufferShardIndexEdge(sample, n)).toBe(computeBufferShardIndex(sample, n));
        expect(formatBufferShardKeyEdge("buffer:{clicks_share}", computeBufferShardIndexEdge(sample, n))).toBe(
          formatBufferShardKey("buffer:{clicks_share}", computeBufferShardIndex(sample, n))
        );
        expect(resolveBufferShardKeyEdge("buffer:{clicks_website}", sample, n)).toBe(
          resolveBufferShardKey("buffer:{clicks_website}", sample, n)
        );
        expect(getBufferRoutedAndLegacyKeysEdge("buffer:{ad_impressions}", sample, n)).toEqual(
          getBufferRoutedAndLegacyKeys("buffer:{ad_impressions}", sample, n)
        );
      }
    }

    // Verify Edge writers use the shared sharding helper
    const edgeSeen = readRepo("supabase/functions/campaigns-action/engagementSeenClick.ts");
    const edgePoll = readRepo("supabase/functions/campaigns-action/engagementPollVote.ts");
    expect(edgeSeen).toContain('resolveBufferShardKeyEdge(`buffer:{clicks_${canonicalClickType}}`, adId)');
    expect(edgeSeen).toContain('resolveBufferShardKeyEdge("buffer:{admin_ad_cta_clicks}", ctaField)');
    expect(edgeSeen).toContain('resolveBufferShardKeyEdge("buffer:user_cta_clicks_pending", cleanEmail)');
    expect(edgePoll).toContain('resolveBufferShardKeyEdge("buffer:{ad_poll_votes}", field)');
    expect(edgePoll).toContain('resolveBufferShardKeyEdge("buffer:{admin_ad_cta_clicks}", pollCtaField)');
    expect(edgePoll).toContain('resolveBufferShardKeyEdge("buffer:user_cta_clicks_pending", cleanEmail)');
  });

  it("writers route to exact shards and overlays sum across ALL shards + legacy unsharded key", async () => {
    process.env.REDIS_BUFFER_SHARDS = "4";
    const alphaImpShard = resolveBufferShardKey("buffer:{ad_impressions}", "ad-alpha", 4);
    const alphaClickShard = resolveBufferShardKey("buffer:{clicks_website}", "ad-alpha", 4);
    const alphaMutualShard = resolveBufferShardKey("buffer:{ad_mutual_impressions}", "ad-alpha", 4);
    const hlImpShard = resolveBufferShardKey("buffer:{highlight_impressions}", "hl-1", 4);
    const fakeRedis = createMockRedis({
      "buffer:{ad_impressions}": { "ad-alpha": "2" },
      [alphaImpShard]: { "ad-alpha": "8" },
      "buffer:{clicks_website}": { "ad-alpha": "1" },
      [alphaClickShard]: { "ad-alpha": "10" },
      "buffer:{ad_mutual_impressions}": { "ad-alpha": "1" },
      [alphaMutualShard]: { "ad-alpha": "2" },
      "buffer:{highlight_impressions}": { "hl-1": "4" },
      [hlImpShard]: { "hl-1": "9" },
    });

    vi.doMock("../redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const writers = await import("../impressions/bufferWrites");
    const overlay = await import("../impressions/metricsOverlay");

    await writers.bufferAdImpression("ad-beta", 7);
    const expectedBetaImpKey = resolveBufferShardKey("buffer:{ad_impressions}", "ad-beta", 4);
    expect(fakeRedis.hincrby).toHaveBeenCalledWith(expectedBetaImpKey, "ad-beta", 7);

    await writers.bufferAdClick("ad-beta", "website");
    const expectedBetaClickKey = resolveBufferShardKey("buffer:{clicks_website}", "ad-beta", 4);
    expect(fakeRedis.hincrby).toHaveBeenCalledWith(expectedBetaClickKey, "ad-beta", 1);

    await writers.bufferUserAdImpression("ad-beta", "alice@test.com", 1);
    const expectedUserImpKey = resolveBufferShardKey(
      "buffer:{user_ad_impressions}",
      "ad-beta|alice@test.com",
      4
    );
    expect(fakeRedis.hincrby).toHaveBeenCalledWith(
      expectedUserImpKey,
      "ad-beta|alice@test.com",
      1
    );

    await writers.bufferUserClickProgress("alice@test.com", 1);
    const expectedProgKey = resolveBufferShardKey(
      "buffer:{user_click_progress}",
      "alice@test.com",
      4
    );
    expect(fakeRedis.hincrby).toHaveBeenCalledWith(expectedProgKey, "alice@test.com", 1);

    // Overlays sum legacy + ALL shards (including arbitrary shards!)
    const impDeltas = await overlay.getPendingImpressionDeltas(["ad-alpha"], { includeL1: false });
    expect(impDeltas["ad-alpha"]).toBe(10); // 2 + 3 + 5

    const mutualDeltas = await overlay.getPendingMutualImpressionDeltas(["ad-alpha"], {
      includeL1: false,
    });
    expect(mutualDeltas["ad-alpha"]).toBe(3); // 1 + 2

    const clickDeltas = await overlay.getPendingClickDeltas(["ad-alpha"], { includeL1: false });
    expect(clickDeltas["ad-alpha"]?.website).toBe(11); // 1 + 4 + 6

    const targetedTotals = await overlay.getGlobalPendingMetricsTotals({
      adIds: ["ad-alpha"],
      highlightIds: ["hl-1"],
    });
    expect(targetedTotals.pendingImpressions).toBe(10);
    expect(targetedTotals.pendingClicksByType.website).toBe(11);
    expect(targetedTotals.pendingHighlightImpressions).toBe(13); // 4 + 9

    const globalTotals = await overlay.getGlobalPendingMetricsTotals();
    expect(globalTotals.pendingImpressions).toBe(17); // 10 + 7 from ad-beta
    expect(globalTotals.pendingClicksByType.website).toBe(12); // 11 + 1 from ad-beta
    expect(globalTotals.pendingHighlightImpressions).toBe(13);
  });

  it("flush worker drains ALL shards plus legacy unsharded key across all buffer families", async () => {
    process.env.REDIS_BUFFER_SHARDS = "3";
    const fakeRedis = createMockRedis({
      "buffer:{ad_impressions}": { "ad-1": "2" },
      "buffer:{ad_impressions:s0}": { "ad-2": "3" },
      "buffer:{ad_impressions:s2}": { "ad-3": "4" },
      "buffer:{clicks_share}": { "ad-1": "1" },
      "buffer:{clicks_share:s1}": { "ad-2": "5" },
      "buffer:{user_ad_impressions}": { "ad-1|a@test.com": "1" },
      "buffer:{user_ad_impressions:s2}": { "ad-2|b@test.com": "2" },
      "buffer:{user_click_progress}": { "a@test.com": "1" },
      "buffer:{user_click_progress:s1}": { "b@test.com": "3" },
    });

    const rpcMock = vi.fn(async (fn: string, params: Record<string, any>) => {
      if (fn === "increment_ad_impressions_batch") {
        return { data: params.p_ad_ids.map((id: string) => ({ ad_id: id, is_exhausted: false })), error: null };
      }
      return { data: { success: true, updated_count: 1, results: [] }, error: null };
    });

    vi.doMock("../redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));

    const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
    const res = await runTwoPhaseImpressionAndClickFlush({
      drainL1: async () => {},
      redisKeyImpressions: "buffer:{ad_impressions}",
      clickBufferRedisKeys: { share: "buffer:{clicks_share}" },
      redisKeyUserAdImpressions: "buffer:{user_ad_impressions}",
      redisKeyUserClickProgress: "buffer:{user_click_progress}",
    });

    expect(res.flushedImpressions).toBe(9); // 2 + 3 + 4
    expect(res.flushedClicks).toBe(6); // 1 + 5
    expect(res.flushedUserAdImpressions).toBe(3); // 1 + 2
    expect(res.flushedUserClickProgress).toBe(4); // 1 + 3
    expect(fakeRedis.hashes.size).toBe(0);
  });

  it("admin HDEL reset clears exact routed shard AND legacy unsharded user_click_progress key", async () => {
    process.env.REDIS_BUFFER_SHARDS = "4";
    const email = "resetme@example.com";
    const routedKey = resolveBufferShardKey("buffer:{user_click_progress}", email, 4);
    const otherShard = getBufferShardKeys("buffer:{user_click_progress}", 4).find(
      (k) => k !== routedKey
    )!;

    const fakeRedis = createMockRedis({
      "buffer:{user_click_progress}": { [email]: "5", "other@example.com": "9" },
      [routedKey]: { [email]: "7", "other@example.com": "4" },
      [otherShard]: { [email]: "99" },
    });

    const singleEqChain = {
      select: () => singleEqChain,
      update: () => singleEqChain,
      eq: () => singleEqChain,
      maybeSingle: async () => ({
        data: { monetization_clicks: 100, email },
        error: null,
      }),
      then: (resolve: (val: any) => void) => resolve({ error: null }),
    };

    vi.doMock("../redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("../utils/dbAdmin", () => ({
      default: { from: () => singleEqChain },
    }));
    vi.doMock("./adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));
    vi.doMock("../utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));

    const { handleResetClicks } = await import("../admin/adminUserRoleActions");
    const resp = await handleResetClicks("admin@paayh.com", "user-123", { clicks: 0 });
    expect(resp.status).toBe(200);

    // Cleared from BOTH legacy unsharded key and exact routed shard
    expect(fakeRedis.hashes.get("buffer:{user_click_progress}")?.has(email)).toBe(false);
    expect(fakeRedis.hashes.get(routedKey)?.has(email)).toBe(false);
    // Unrelated users and unrelated shards untouched
    expect(fakeRedis.hashes.get("buffer:{user_click_progress}")?.get("other@example.com")).toBe("9");
    expect(fakeRedis.hashes.get(routedKey)?.get("other@example.com")).toBe("4");
    expect(fakeRedis.hashes.get(otherShard)?.get(email)).toBe("99");
  });

  // ---------------------------------------------------------------------------
  // Part 3: Ephemeral table partitioning cutover blueprint
  // ---------------------------------------------------------------------------
  it("monthly_partition_cutover.sql accurately captures PK/UNIQUE keys, Rec #30 user_id, and safe retention helper SQL for ephemeral tables", () => {
    const raw = readRepo(CUTOVER_SQL);
    const ddl = raw.replace(/^--\s?/gm, "");

    // Real PK / UNIQUE constraints include partition keys
    expect(ddl).toContain("PRIMARY KEY (provider, event_key, received_at)");
    expect(ddl).toContain("PARTITION BY RANGE (received_at)");

    expect(ddl).toContain("PRIMARY KEY (user_email, ad_id, channel, window_started_at)");
    expect(ddl).toContain("PARTITION BY RANGE (window_started_at)");

    expect(ddl).toContain("PRIMARY KEY (id, first_clicked_at)");
    expect(ddl).toContain("UNIQUE (ad_id, user_email, click_type, first_clicked_at)");
    expect(ddl).toContain("PARTITION BY RANGE (first_clicked_at)");

    // Rec #30 user_id columns, triggers, and production indexes reflected on ad_8h & ad_cta_clicks
    expect(ddl).toContain("idx_ad_8h_windows_p_user_id_ad_channel");
    expect(ddl).toContain("idx_ad_cta_clicks_p_ad_count_desc");
    expect(ddl).toContain("idx_ad_cta_clicks_p_lower_user_cover");
    expect(ddl).toContain("idx_ad_cta_clicks_p_user_id_last");
    expect(ddl).toContain("ON public.ad_8h_engagement_windows_p");
    expect(ddl).toContain("ON public.ad_cta_clicks_p");
    expect(ddl).toContain("flush_ad_cta_clicks_batch");
    expect(ddl).toContain("record_ad_cta_click_atomic");
    expect(ddl).toContain("consume_ad_8h_window_quota");

    // Section H: pg_inherits retention discovery & Rec #29 retention windows (60 / 95 / 90)
    expect(ddl).toContain('CREATE POLICY "service_role_full_access_ad_8h_windows"');
    expect(ddl).toContain("CREATE POLICY ad_cta_clicks_service_role_all");
    expect(ddl).toContain("VERIFY 0 active addsactive & MAX(last_clicked_at) < 90d FIRST:");
    expect(ddl).toContain("WHEN 'webhook_events' THEN 60");
    expect(ddl).toContain("WHEN 'ad_8h_engagement_windows' THEN 95");
    expect(ddl).toContain("WHEN 'ad_cta_clicks' THEN 90");
    expect(ddl).toContain("p.relname IN ('webhook_events', 'ad_8h_engagement_windows', 'ad_cta_clicks')");
    expect(ddl).not.toMatch(/^\s*DROP TABLE\s+(?:IF EXISTS\s+)?public\.(?:payments|ledger_entries)_m\d+/im);
  });

  it("marketTelemetryBuffer & highlightBuffer route, read, and drain ALL shards + legacy keys including pending-user spillover", async () => {
    process.env.REDIS_BUFFER_SHARDS = "4";
    const adIdA = "11111111-1111-4111-8111-111111111111";
    const adIdB = "22222222-2222-4222-8222-222222222222";
    const email = "mixed@example.com";
    const pendingShardKey = resolveBufferShardKey("buffer:user_cta_clicks_pending", email, 4);

    // Seed mixed legacy + sharded CTA clicks and pending-user counts (2 in legacy + 3 in routed shard = 5)
    const fakeRedis = createMockRedis({
      "buffer:{admin_ad_cta_clicks}": { [`${adIdA}|${email}|website`]: "2" },
      "buffer:user_cta_clicks_pending": { [email]: "2" },
      [pendingShardKey]: { [email]: "3" },
      "buffer:{highlight_impressions}": { "hl-legacy": "4" },
      [resolveBufferShardKey("buffer:{highlight_impressions}", "hl-shard", 4)]: { "hl-shard": "6" },
    });

    const rpcMock = vi.fn(async () => ({ data: 1, error: null }));
    vi.doMock("../redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
    vi.doMock("../clickhouse", () => ({
      streamCtaClicksToClickHouse: vi.fn(async () => true),
    }));

    const telemetry = await import("../admin/marketTelemetryBuffer");
    const highlight = await import("../impressions/highlightBuffer");

    // Verify bufferAdCtaClick routes to sharded keys (and increments pending user count to 6 total)
    await telemetry.bufferAdCtaClick(adIdB, email, "phone");
    const ctaFieldB = `${adIdB}|${email}|phone`;
    const expectedCtaShardB = resolveBufferShardKey("buffer:{admin_ad_cta_clicks}", ctaFieldB, 4);
    expect(fakeRedis.hashes.get(expectedCtaShardB)?.get(ctaFieldB)).toBe("1");
    expect(await telemetry.getPendingUserCtaClicks(email)).toBe(6); // 2 legacy + 4 shard

    // Verify bufferAdImpressionTelemetry writes all 4 hashes to matching shard index
    const compKey = `${adIdA}|${email}`;
    const expectedIdx = computeBufferShardIndex(compKey, 4);
    await telemetry.bufferAdImpressionTelemetry(adIdA, email, 16, 1.5, 1, 0.25);
    expect(fakeRedis.hashes.get(formatBufferShardKey("buffer:{admin_imp_focus}", expectedIdx))?.get(compKey)).toBe("16");
    expect(fakeRedis.hashes.get(formatBufferShardKey("buffer:{admin_imp_earned}", expectedIdx))?.get(compKey)).toBe("1.5");
    expect(fakeRedis.hashes.get(formatBufferShardKey("buffer:{admin_imp_views}", expectedIdx))?.get(compKey)).toBe("1");
    expect(fakeRedis.hashes.get(formatBufferShardKey("buffer:{admin_imp_retained}", expectedIdx))?.get(compKey)).toBe("0.25");

    // Seed another legacy CTA click so total flushed CTA clicks = 3 (2 legacy + 1 sharded)
    // and verify spillover: flushing the 2 legacy clicks decrements shard 4->2, then flushing
    // the 1 sharded click decrements shard 2->1 (Wait: if we also wrote 3 legacy, total=6!).
    // Seed 3 more clicks in legacy CTA hash so flushed total = 6 matches pending total = 6!
    fakeRedis.hashes.get("buffer:{admin_ad_cta_clicks}")!.set(`${adIdA}|${email}|website`, "5");

    const flushedTel = await telemetry.flushMarketTelemetryBuffersToDB();
    expect(flushedTel.flushedCtaClicks).toBe(6); // 5 legacy + 1 sharded
    expect(flushedTel.flushedImpressions).toBe(1);
    expect(await telemetry.getPendingUserCtaClicks(email)).toBe(0);
    expect(fakeRedis.hashes.has("buffer:user_cta_clicks_pending")).toBe(false);
    expect(fakeRedis.hashes.has(pendingShardKey)).toBe(false);

    // Verify highlight buffer overlay + flush across legacy + sharded keys
    await highlight.bufferHighlightImpression("hl-shard", 2);
    const hlDeltas = await highlight.getPendingHighlightImpressionDeltas(["hl-legacy", "hl-shard"]);
    expect(hlDeltas["hl-legacy"]).toBe(4);
    expect(hlDeltas["hl-shard"]).toBe(8); // 6 + 2

    const flushedHl = await highlight.flushHighlightImpressionsBufferToDB();
    expect(flushedHl).toBe(12); // 4 + 8
    expect(fakeRedis.hashes.size).toBe(0);
  });

  it("all reset paths (including /api/monetize 30d reset & Edge user-action cancel/resume) clear routed shard + legacy user_click_progress", () => {
    const monetizeRoute = readRepo("app/api/monetize/route.ts");
    expect(monetizeRoute).toContain("getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower)");
    expect(monetizeRoute).toContain(".hdel(k, emailLower)");

    const edgeMonetization = readRepo("supabase/functions/user-action/monetization.ts");
    expect(edgeMonetization).toContain('getBufferRoutedAndLegacyKeysEdge(\n    "buffer:{user_click_progress}",\n    cleanEmail,');
    expect(edgeMonetization).toContain('["HDEL", k, cleanEmail]');
  });
});
