import { describe, expect, it, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const { redisStore, redisSets, mockRpc, mockFrom, mockRedis, getSmismemberImpl, setSmismemberImpl } =
  vi.hoisted(() => {
    const store = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    let smisImpl: ((...args: unknown[]) => Promise<unknown>) | null = null;
    const rpc = vi.fn<(...args: unknown[]) => unknown>();
    const from = vi.fn<(...args: unknown[]) => unknown>();
    const redis: Record<string, unknown> = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, String(v));
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let n = 0;
        for (const k of keys) {
          if (store.delete(k)) n++;
          if (sets.delete(k)) n++;
        }
        return n;
      }),
      incr: vi.fn(async (k: string) => {
        const next = (Number(store.get(k) || "0") || 0) + 1;
        store.set(k, String(next));
        return next;
      }),
      sadd: vi.fn(async (k: string, ...members: string[]) => {
        let s = sets.get(k);
        if (!s) {
          s = new Set();
          sets.set(k, s);
        }
        let added = 0;
        for (const m of members) {
          if (!s.has(m)) {
            s.add(m);
            added++;
          }
        }
        return added;
      }),
      srem: vi.fn(async (k: string, ...members: string[]) => {
        const s = sets.get(k);
        if (!s) return 0;
        let removed = 0;
        for (const m of members) {
          if (s.delete(m)) removed++;
        }
        return removed;
      }),
      smismember: vi.fn(async (...args: unknown[]) => {
        if (smisImpl) return smisImpl(...args);
        const [k, ...members] = args as [string, ...string[]];
        const s = sets.get(k);
        return members.map((m) => (s?.has(m) ? 1 : 0));
      }),
      expire: vi.fn(async () => 1),
      rename: vi.fn(async (src: string, dst: string) => {
        const s = sets.get(src);
        if (!s) return null;
        sets.set(dst, new Set(s));
        sets.delete(src);
        return "OK";
      }),
      pipeline: vi.fn(() => {
        const ops: Array<() => Promise<[null, unknown]>> = [];
        const p: Record<string, (...a: unknown[]) => unknown> = {
          del: (k: unknown) => {
            ops.push(async () => [null, await (redis.del as (x: unknown) => Promise<number>)(k)]);
            return p;
          },
          incr: (k: unknown) => {
            ops.push(async () => [null, await (redis.incr as (x: unknown) => Promise<number>)(k)]);
            return p;
          },
          set: (k: unknown, v: unknown) => {
            ops.push(async () => [null, await (redis.set as (x: unknown, y: unknown) => Promise<string>)(k, v)]);
            return p;
          },
          sismember: (k: unknown, m: unknown) => {
            ops.push(async () => [null, sets.get(String(k))?.has(String(m)) ? 1 : 0]);
            return p;
          },
          exec: async () => {
            const out: Array<[null, unknown]> = [];
            for (const fn of ops) out.push(await fn());
            return out;
          },
        };
        return p;
      }),
    };
    return {
      redisStore: store,
      redisSets: sets,
      mockRpc: rpc,
      mockFrom: from,
      mockRedis: redis,
      getSmismemberImpl: () => smisImpl,
      setSmismemberImpl: (fn: ((...args: unknown[]) => Promise<unknown>) | null) => {
        smisImpl = fn;
      },
    };
  });

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
  },
  supabaseReadOnly: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  isRedisReady: () => true,
}));

import {
  fetchViewerRetargetCandidateAds,
  getActiveRetargetStatus,
  intersectActiveRetargetAdvertisers,
  invalidateActiveRetargetAdvertisersCache,
  warmActiveRetargetSet,
} from "../ads/savedAudienceServer";

const ADV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VIEWER = "11111111-1111-4111-8111-111111111111";

function createQueryChain(rows: unknown[], error: unknown = null) {
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq: () => chain,
    gt: () => chain,
    is: () => chain,
    or: () => chain,
    not: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: rows[0] ?? null, error }),
    then: (resolve: (v: { data: unknown[]; error: unknown }) => unknown) =>
      Promise.resolve(resolve({ data: rows, error })),
  };
  return chain;
}

describe("Viral-scale 2-tier Saved Audience retargeting", () => {
  beforeEach(async () => {
    redisStore.clear();
    redisSets.clear();
    setSmismemberImpl(null);
    void getSmismemberImpl;
    invalidateActiveRetargetAdvertisersCache();
    await new Promise((r) => setImmediate(r));
    vi.clearAllMocks();
    redisStore.clear();
    redisSets.clear();
  });

  it("SQL migrations maintain lifecycle-only active_retarget_advertisers table and non-transactional covering index", () => {
    const mPath = path.join(
      process.cwd(),
      "supabase/migrations/20261229050000_active_retarget_advertisers_viral_scale.sql"
    );
    const idxPath = path.join(
      process.cwd(),
      "supabase/migrations/20261229050100_advertiser_audience_engaged_include_last_seen.sql"
    );
    expect(fs.existsSync(mPath)).toBe(true);
    expect(fs.existsSync(idxPath)).toBe(true);

    const sql = fs.readFileSync(mPath, "utf8");
    const ddCount = (sql.match(/\$\$/g) || []).length;
    expect(ddCount % 2).toBe(0);
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.active_retarget_advertisers");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON TABLE public.active_retarget_advertisers FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("trg_active_retarget_adv_ins");
    expect(sql).toContain("trg_active_retarget_adv_upd");
    expect(sql).toContain("trg_active_retarget_adv_del");
    const sqlNoComments = sql.replace(/--.*$/gm, "");
    // Must NEVER trigger on impression_count / view_count / clicks
    expect(sqlNoComments).not.toMatch(/AFTER UPDATE OF[^;]*impression_count/i);
    expect(sqlNoComments).not.toMatch(/AFTER UPDATE OF[^;]*view_count/i);
    // Triggers created BEFORE section 5 backfill
    expect(sql.indexOf("CREATE TRIGGER trg_active_retarget_adv_ins")).toBeLessThan(
      sql.indexOf("DELETE FROM public.active_retarget_advertisers;")
    );
    expect(sql).toContain("public.get_active_retarget_status");
    expect(sql).toContain("public.filter_active_retarget_advertisers");
    expect(sql).toContain("public.get_viewer_recent_advertiser_ids");
    expect(sql).toContain("public.reconcile_active_retarget_advertisers");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");

    const idxSql = fs.readFileSync(idxPath, "utf8");
    expect(idxSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(idxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_adv_engaged_v2");
    expect(idxSql).toContain("INCLUDE (flags, cta_mask, category_mask, view_count, last_seen_at)");
    expect(idxSql.indexOf("CREATE INDEX CONCURRENTLY")).toBeLessThan(
      idxSql.indexOf("DROP INDEX CONCURRENTLY")
    );
  });

  it("intersectActiveRetargetAdvertisers uses SMISMEMBER, falls back to SISMEMBER, and checks generation", async () => {
    redisStore.set("retarget:active_advs:gen:v1", "5");
    redisStore.set("retarget:active_advs:set:ready:v1", "5");
    redisSets.set("retarget:active_advs:set:v1", new Set([ADV_A]));

    const db = { rpc: mockRpc, from: mockFrom };
    const hit = await intersectActiveRetargetAdvertisers([ADV_A, ADV_B], db, {
      allowWarmTrigger: false,
    });
    expect(hit).toEqual([ADV_A]);
    expect(mockRpc).not.toHaveBeenCalled();

    // If SMISMEMBER fails, falls back cleanly to pipelined SISMEMBER without DB hit
    setSmismemberImpl(async () => {
      throw new Error("ERR unknown command SMISMEMBER");
    });
    const sisHit = await intersectActiveRetargetAdvertisers([ADV_A, ADV_B], db, {
      allowWarmTrigger: false,
    });
    expect(sisHit).toEqual([ADV_A]);
    expect(mockRpc).not.toHaveBeenCalled();

    // Generation mismatch -> ignores stale Redis SET and queries DB PK RPC
    redisStore.set("retarget:active_advs:gen:v1", "6");
    mockRpc.mockResolvedValueOnce({ data: [ADV_B], error: null });
    const dbHit = await intersectActiveRetargetAdvertisers([ADV_A, ADV_B], db, {
      allowWarmTrigger: false,
    });
    expect(dbHit).toEqual([ADV_B]);
    expect(mockRpc).toHaveBeenCalledWith("filter_active_retarget_advertisers", {
      p_advertiser_ids: [ADV_A, ADV_B],
    });
  });

  it("warmActiveRetargetSet atomically renames temp set and aborts if generation changes mid-warm", async () => {
    mockFrom.mockImplementationOnce(() => {
      // Simulate campaign change bumping generation while warm is paging DB
      redisStore.set("retarget:active_advs:gen:v1", "9");
      return createQueryChain([{ advertiser_id: ADV_A }]);
    });
    redisStore.set("retarget:active_advs:gen:v1", "8");
    const aborted = await warmActiveRetargetSet({ from: mockFrom }, { force: true });
    expect(aborted).toBe(false);
    expect(redisStore.get("retarget:active_advs:set:ready:v1")).toBeUndefined();

    // Clean warm succeeds and stamps matching ready token
    mockFrom.mockImplementationOnce(() => createQueryChain([{ advertiser_id: ADV_A }, { advertiser_id: ADV_B }]));
    const ok = await warmActiveRetargetSet({ from: mockFrom }, { force: true });
    expect(ok).toBe(true);
    expect(redisStore.get("retarget:active_advs:set:ready:v1")).toBe("9");
    expect(redisSets.get("retarget:active_advs:set:v1")?.has(ADV_A)).toBe(true);
    expect(redisSets.get("retarget:active_advs:set:v1")?.has(ADV_B)).toBe(true);
  });

  it("getActiveRetargetStatus caches empty fast-exit and switches to viewer-first set mode above 200", async () => {
    const db = { rpc: mockRpc, from: mockFrom };
    mockRpc.mockResolvedValueOnce({
      data: { hasActive: false, capped: false, activeCount: 0, advertiserIds: [] },
      error: null,
    });
    const emptyStatus = await getActiveRetargetStatus(db, { useCache: true });
    expect(emptyStatus.mode).toBe("empty");

    // Second call hits L1 with 0 DB round trips
    mockRpc.mockClear();
    const emptyAgain = await getActiveRetargetStatus(db, { useCache: true });
    expect(emptyAgain.mode).toBe("empty");
    expect(mockRpc).not.toHaveBeenCalled();

    // Bypass cache -> > 200 switches to viewer-first `set` mode
    invalidateActiveRetargetAdvertisersCache();
    mockRpc.mockResolvedValueOnce({
      data: { hasActive: true, capped: true, activeCount: 201, advertiserIds: [] },
      error: null,
    });
    const setStatus = await getActiveRetargetStatus(db, { useCache: true });
    expect(setStatus.mode).toBe("set");
  });

  it("fetchViewerRetargetCandidateAds switches to viewer-first intersection in set mode and strips unrequested admin_statement", async () => {
    redisStore.set("retarget:active_advs:gen:v1", "1");
    redisStore.set("retarget:active_advs:set:ready:v1", "1");
    redisSets.set("retarget:active_advs:set:v1", new Set([ADV_A]));

    mockRpc.mockImplementation((fnName: unknown) => {
      if (fnName === "get_active_retarget_status") {
        return Promise.resolve({
          data: { hasActive: true, capped: true, activeCount: 201, advertiserIds: [] },
          error: null,
        });
      }
      if (fnName === "get_viewer_recent_advertiser_ids") {
        return Promise.resolve({ data: [ADV_A, ADV_B], error: null });
      }
      if (fnName === "match_viewer_saved_audiences") {
        return Promise.resolve({
          data: [
            {
              advertiser_id: ADV_A,
              flags: 1,
              cta_mask: 0,
              category_mask: 1,
              view_count: 1,
              last_seen_at: new Date().toISOString(),
            },
          ],
          error: null,
        });
      }
      return Promise.resolve({ data: [], error: null });
    });

    mockFrom.mockImplementation(() =>
      createQueryChain([
        { id: "ad-ok", ad_content: "Live retarget", admin_statement: "APPROVED: OK" },
        { id: "ad-bad", ad_content: "Blocked retarget", admin_statement: "REJECTED: Policy" },
      ])
    );

    const rows = await fetchViewerRetargetCandidateAds(
      VIEWER,
      "id, ad_content",
      { rpc: mockRpc, from: mockFrom },
      { forceHybrid: true, useCache: true }
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("ad-ok");
    // admin_statement was NOT in caller's selectFields, so it must be stripped before returning
    expect("admin_statement" in rows[0]).toBe(false);
  });

  it("Edge _shared/savedAudience.ts mirrors 2-tier SMISMEMBER, generation guards, and atomic RENAME", () => {
    const edgeSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/savedAudience.ts"),
      "utf8"
    );
    expect(edgeSrc).toContain("EDGE_ACTIVE_RETARGET_SET_REDIS_KEY");
    expect(edgeSrc).toContain("EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY");
    expect(edgeSrc).toContain("get_active_retarget_status");
    expect(edgeSrc).toContain("filter_active_retarget_advertisers");
    expect(edgeSrc).toContain("get_viewer_recent_advertiser_ids");
    expect(edgeSrc).toContain('"SMISMEMBER"');
    expect(edgeSrc).toContain('"SISMEMBER"');
    expect(edgeSrc).toContain('"RENAME"');
    expect(edgeSrc).toContain("invalidateActiveRetargetAdvertisersEdge");
  });
});
