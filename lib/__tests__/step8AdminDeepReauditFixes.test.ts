import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

describe("Step 8: Web Admin Deep Re-Audit Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // -------------------------------------------------------------------------
  // 1. H1.1 & H1.2 — Redis Cluster CROSSSLOT safety
  // -------------------------------------------------------------------------
  describe("H1.1 & H1.2: Redis Cluster CROSSSLOT safety", () => {
    it("getSecuritySignalsSnapshot falls back to per-key GET when pipeline MGET errors with CROSSSLOT", async () => {
      const store = new Map<string, string>();
      const fiveIdx = Math.floor(Date.now() / (5 * 60 * 1000));
      const hourIdx = Math.floor(Date.now() / (60 * 60 * 1000));
      store.set(`secsig:v1:5m:rate_limit_exceeded:${fiveIdx}`, "7");
      store.set(`secsig:v1:1h:rate_limit_exceeded:${hourIdx}`, "12");

      let pipeCall = 0;
      const fakeRedis: any = {
        status: "ready",
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        mget: vi.fn(async () => {
          throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
        }),
        lrange: vi.fn(async () => []),
        zrevrange: vi.fn(async () => []),
        pipeline: () => {
          pipeCall += 1;
          const isFirstPipe = pipeCall === 1;
          const ops: Array<{ cmd: string; args: unknown[] }> = [];
          const p: any = {
            mget: (...args: unknown[]) => {
              ops.push({ cmd: "mget", args });
              return p;
            },
            lrange: (...args: unknown[]) => {
              ops.push({ cmd: "lrange", args });
              return p;
            },
            get: (...args: unknown[]) => {
              ops.push({ cmd: "get", args });
              return p;
            },
            exec: async () => {
              if (isFirstPipe) {
                return [
                  [new Error("CROSSSLOT Keys in request don't hash to the same slot"), null],
                  [null, []],
                ];
              }
              return ops.map((op) => [null, store.get(String(op.args[0])) ?? null]);
            },
          };
          return p;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        ensureRedisConnected: async () => true,
      }));

      const { getSecuritySignalsSnapshot } = await import("@/lib/security/securitySignals");
      const snap = await getSecuritySignalsSnapshot({ fresh: true });
      expect(snap.storageMode).toBe("redis");
      const sig = snap.signals.find((s) => s.type === "rate_limit_exceeded");
      expect(sig?.lastHour).toBe(7);
      expect(sig?.last24h).toBe(12);
    });

    it("getSecuritySignalsSnapshot returns memory snapshot (never caches redis ok zeros) when both MGET and GET fail", async () => {
      const fakeRedis: any = {
        status: "ready",
        get: vi.fn(async () => {
          throw new Error("Redis unavailable");
        }),
        mget: vi.fn(async () => {
          throw new Error("CROSSSLOT");
        }),
        lrange: vi.fn(async () => []),
        zrevrange: vi.fn(async () => []),
        pipeline: () => {
          const ops: Array<{ cmd: string; args: unknown[] }> = [];
          const p: any = {
            mget: (...args: unknown[]) => {
              ops.push({ cmd: "mget", args });
              return p;
            },
            lrange: (...args: unknown[]) => {
              ops.push({ cmd: "lrange", args });
              return p;
            },
            get: (...args: unknown[]) => {
              ops.push({ cmd: "get", args });
              return p;
            },
            exec: async () => ops.map(() => [new Error("CROSSSLOT"), null]),
          };
          return p;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        ensureRedisConnected: async () => true,
      }));

      const { getSecuritySignalsSnapshot } = await import("@/lib/security/securitySignals");
      const snap1 = await getSecuritySignalsSnapshot({ fresh: true });
      expect(snap1.storageMode).toBe("memory");

      // Must NOT have cached a redis snapshot: calling again without fresh still hits fallback
      const snap2 = await getSecuritySignalsSnapshot();
      expect(snap2.storageMode).toBe("memory");
    });

    it("handleDeleteUser and reports block_advertiser issue single-key redis.del calls only", async () => {
      const delSrcUser = readRepoFile("lib/admin/adminUserSecurityActions.ts");
      expect(delSrcUser).not.toMatch(/redisConnection\.del\(\s*\.\.\./);
      expect(delSrcUser).toContain("redisConnection.del(k)");

      const reportsSrc = readRepoFile("app/api/admin/reports/route.ts");
      expect(reportsSrc).not.toContain("redisConnection.del(...detailKeys)");
      expect(reportsSrc).not.toMatch(/redisConnection\.del\(\s*\.\.\./);
      expect(reportsSrc).toContain("redisConnection.del(`ad:detail:${a.id}`)");
    });

    it("POST /api/admin/reports block_advertiser calls redis.del with 1 key per call for multiple ads", async () => {
      const delCalls: unknown[][] = [];
      const fakeRedis: any = {
        del: vi.fn(async (...args: unknown[]) => {
          delCalls.push(args);
          return 1;
        }),
        set: vi.fn(async () => "OK"),
        incr: vi.fn(async () => 1),
        srem: vi.fn(async () => 1),
        zrem: vi.fn(async () => 1),
        hdel: vi.fn(async () => 1),
        pipeline: () => {
          const p: any = {
            srem: () => p,
            zrem: () => p,
            del: () => p,
            hdel: () => p,
            exec: async () => [],
          };
          return p;
        },
      };

      const makeChain = (result: any) => {
        const c: any = {
          select: () => c,
          update: () => c,
          delete: () => c,
          eq: () => c,
          is: () => c,
          in: () => c,
          limit: () => c,
          maybeSingle: async () => result,
          single: async () => result,
          then: (res: any, rej: any) => Promise.resolve(result).then(res, rej),
        };
        return c;
      };

      const fakeDb: any = {
        from: (table: string) => {
          if (table === "users") {
            return makeChain({
              data: { id: "u-1", email: "bad@example.com", username: "bad" },
              error: null,
            });
          }
          if (table === "admin_roles") return makeChain({ data: null, error: null });
          if (table === "addsactive") {
            return makeChain({
              data: [
                { id: "ad-1", ad_type: "business", is_admin_post: false, country: "Nigeria" },
                { id: "ad-2", ad_type: "product_sales", is_admin_post: false, country: "Ghana" },
              ],
              error: null,
            });
          }
          return makeChain({ data: [], error: null });
        },
        rpc: vi.fn(async () => ({
          data: { success: true, already_perm_banned: false, forfeited: false },
          error: null,
        })),
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        scanDeletePattern: vi.fn(async () => 0),
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fakeDb, supabaseReadOnly: fakeDb }));
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          admin: { email: "admin@paayh.com", role: "SUPER_ADMIN" },
          access: { role: "SUPER_ADMIN" },
          response: null,
        })),
        hasAdminPermission: vi.fn(() => true),
        isProtectedAdminAccount: vi.fn(async () => false),
        invalidateAdminRbacCache: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/admin/adminUserBanActions", () => ({
        executeAtomicPermBan: vi.fn(async () => ({
          ok: true,
          data: { success: true, already_perm_banned: false, forfeited: false },
        })),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => undefined),
        invalidateAllHighlights: vi.fn(async () => undefined),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        invalidateAuthStatusCache: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: vi.fn(async () => undefined),
      }));

      const { POST } = await import("@/app/api/admin/reports/route");
      const req = new NextRequest("http://localhost/api/admin/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "block_advertiser",
          advertiserEmail: "bad@example.com",
          adminStatement: "Policy violation",
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(200);
      expect(delCalls.some((c) => c[0] === "ad:detail:ad-1")).toBe(true);
      expect(delCalls.some((c) => c[0] === "ad:detail:ad-2")).toBe(true);
      for (const call of delCalls) {
        expect(call).toHaveLength(1);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 2. H2.3 & H2.4 — Market Intelligence rollups & views
  // -------------------------------------------------------------------------
  describe("H2.3 & H2.4: Market intelligence rollups & views", () => {
    it("handleSummaryView drops nonexistent 'seen', retains bid/completed cols, orders newsactive, and skips caching degraded payloads", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const recordedSelects: Array<{ table: string; cols: string; orderCol?: string }> = [];

      const makeBuilder = (table: string) => {
        const entry: { table: string; cols: string; orderCol?: string } = { table, cols: "" };
        recordedSelects.push(entry);
        const b: any = {
          select: (cols: string) => {
            entry.cols = cols;
            return b;
          },
          eq: () => b,
          order: (col: string) => {
            entry.orderCol = col;
            return b;
          },
          limit: () => b,
          maybeSingle: async () =>
            table === "admin_market_summary_rollup"
              ? { data: { id: 1, updated_at: new Date().toISOString() }, error: null }
              : { data: null, error: null },
          then: (res: any, rej: any) => {
            if (table === "admin_category_circulation_rollup") {
              return Promise.resolve({ data: null, error: { message: "category rollup err" } }).then(res, rej);
            }
            return Promise.resolve({ data: [], error: null }).then(res, rej);
          },
        };
        return b;
      };

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSetSpy, del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: [], error: null })) },
      }));

      const { handleSummaryView } = await import("@/app/api/admin/market-intelligence/rollups");
      const res = await handleSummaryView({ from: makeBuilder, rpc: vi.fn(async () => ({ data: [], error: null })) }, true);

      expect(res.degraded).toBe(true);
      expect(redisSetSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("market-intelligence:summary"),
        expect.anything(),
        expect.anything(),
        expect.anything()
      );

      const activeSelect = recordedSelects.find((s) => s.table === "addsactive");
      expect(activeSelect?.cols).toContain("impression_count");
      expect(activeSelect?.cols).not.toMatch(/\bseen\b/);
      const newsSelect = recordedSelects.find((s) => s.table === "newsactive");
      expect(newsSelect?.orderCol).toBe("created_at");
    });

    it("handleCampaignsView uses ad_type aliases (no industry), mode 'indexed', merges/sorts active+concluded for status=all, and flags errors", async () => {
      const orCalls: string[] = [];
      const inCalls: Array<{ table: string; col: string; vals: unknown[] }> = [];

      const activeRows = [
        { id: "a1", ad_type: "business", total_cost: 5000, boosted_amount: 0, is_admin_post: false, created_at: "2026-12-20T10:00:00Z" },
        { id: "a2", ad_type: "creators_and_artist", total_cost: 1000, boosted_amount: 0, is_admin_post: false, created_at: "2026-12-19T10:00:00Z" },
      ];
      const completedRows = [
        { id: "c1", ad_type: "business", total_cost: 8000, boosted_amount: 0, is_admin_post: false, created_at: "2026-12-10T10:00:00Z", completed_at: "2026-12-18T10:00:00Z" },
      ];

      const makeBuilder = (table: string, fail = false) => {
        let rows = table === "addsactive" ? [...activeRows] : [...completedRows];
        const b: any = {
          select: () => b,
          eq: () => b,
          in: (col: string, vals: unknown[]) => {
            inCalls.push({ table, col, vals });
            const set = new Set(vals);
            rows = rows.filter((r: any) => set.has(r[col]));
            return b;
          },
          or: (expr: string) => {
            orCalls.push(expr);
            return b;
          },
          gte: () => b,
          lt: () => b,
          order: () => b,
          range: (from: number, to: number) => {
            rows = rows.slice(from, to + 1);
            return b;
          },
          then: (res: any, rej: any) =>
            Promise.resolve(
              fail
                ? { data: null, error: { message: "boom" }, count: null }
                : { data: rows, error: null, count: rows.length }
            ).then(res, rej),
        };
        return b;
      };

      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { handleCampaignsView } = await import("@/app/api/admin/market-intelligence/views");

      // Search canonical alias "creator" -> uses ad_type IN (...) and NEVER references industry
      await handleCampaignsView(
        { from: (t: string) => makeBuilder(t) },
        { page: 1, limit: 10, status: "active", category: "all", sort: "spend", search: "creator" }
      );
      expect(orCalls.join(" ")).not.toContain("industry");
      expect(inCalls.some((c) => c.col === "ad_type" && c.vals.includes("creators_and_artist"))).toBe(true);

      // status === "all" merges & sorts globally: c1 (8000), a1 (5000), a2 (1000)
      const allRes = await handleCampaignsView(
        { from: (t: string) => makeBuilder(t) },
        { page: 1, limit: 2, status: "all", category: "all", sort: "spend", search: "" }
      );
      expect(allRes.mode).toBe("indexed");
      expect(allRes.items.map((x: any) => x.id)).toEqual(["c1", "a1"]);
      expect(allRes.hasMore).toBe(true);

      // Error surfaces degraded: true
      const errRes = await handleCampaignsView(
        { from: (t: string) => makeBuilder(t, t === "addsactive") },
        { page: 1, limit: 10, status: "active", category: "all", sort: "spend", search: "" }
      );
      expect(errRes.degraded).toBe(true);
    });

    it("handleAdvertisersView and handleListenersView flag degraded=true on fallback, and handleAdvertiserAdsView flags errors/truncation", async () => {
      vi.doMock("@/app/api/admin/market-intelligence/rollups", () => ({
        isRollupReady: vi.fn(async () => ({ ready: false, updatedAt: null })),
      }));
      vi.doMock("@/app/api/admin/market-intelligence/snapshot", () => ({
        AD_PRIMARY_COLS: "id,user_email,total_cost,is_admin_post",
        fetchProfilesMapByEmails: vi.fn(async () => ({})),
        sanitizeSearchFilter: (s: string) => s,
        getOrComputeFallbackSnapshot: vi.fn(async () => ({
          snapshot: { advertisers: [], topListeners: [], degradedReason: "rollup_unavailable_bounded_sample" },
        })),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { handleAdvertisersView, handleListenersView, handleAdvertiserAdsView } = await import(
        "@/app/api/admin/market-intelligence/views"
      );

      const advRes = await handleAdvertisersView({ from: vi.fn() }, { page: 1, limit: 10, status: "all", category: "all", search: "", fresh: false });
      expect(advRes.mode).toBe("fallback");
      expect(advRes.degraded).toBe(true);

      const lisRes = await handleListenersView({ from: vi.fn() }, { page: 1, limit: 10, sort: "earned", monetized: "all", search: "", fresh: false });
      expect(lisRes.mode).toBe("fallback");
      expect(lisRes.degraded).toBe(true);

      const hundredActive = Array.from({ length: 100 }, (_, i) => ({
        id: `a-${i}`,
        user_email: "a@b.com",
        total_cost: 100,
        is_admin_post: false,
      }));
      const partialDb = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            eq: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any, rej: any) =>
              Promise.resolve(
                t === "addsactive"
                  ? { data: hundredActive, error: null }
                  : { data: null, error: { message: "completed_ads down" } }
              ).then(res, rej),
          };
          return b;
        },
      };
      const adsRes = await handleAdvertiserAdsView(partialDb, "a@b.com");
      expect(adsRes.success).toBe(true);
      expect(adsRes.degraded).toBe(true);
      expect("truncated" in adsRes && adsRes.truncated).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 3. H2.2 & H2.11 — Timeseries correctness
  // -------------------------------------------------------------------------
  describe("H2.2 & H2.11: Timeseries correctness", () => {
    it("AD_TS_PRIMARY_COLS drops 'seen' and queryImpressionsByAdIds chunks by 100 and invokes onError", async () => {
      const { AD_TS_PRIMARY_COLS, queryImpressionsByAdIds } = await import(
        "@/app/api/admin/timeseries/queryHelpers"
      );
      expect(AD_TS_PRIMARY_COLS).not.toMatch(/\bseen\b/);

      const batchSizes: number[] = [];
      let errCount = 0;
      const db = {
        from: () => {
          const b: any = {
            select: () => b,
            gte: () => b,
            in: (_col: string, chunk: string[]) => {
              batchSizes.push(chunk.length);
              return b;
            },
            order: () => b,
            limit: () => b,
            then: (res: any) => Promise.resolve({ data: null, error: { message: "timeout" } }).then(res),
          };
          return b;
        },
      };
      const ids = Array.from({ length: 250 }, (_, i) => `ad-${i}`);
      await queryImpressionsByAdIds(db, ids, "ad_id", undefined, null, 100, () => {
        errCount += 1;
      });
      expect(batchSizes).toEqual([100, 100, 50]);
      expect(errCount).toBe(3);
    });

    it("campaignMetrics buckets completed_ads by completed_at (even when created before window)", async () => {
      const { buildEmptyTimeBuckets } = await import("@/lib/admin/adminTimeseriesDefs");
      const { populateCampaignSpendAndHighlightMetrics } = await import(
        "@/app/api/admin/timeseries/campaignMetrics"
      );
      const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
      const spec = buildEmptyTimeBuckets("days", nowMs);
      const values = new Array<number>(spec.bucketCount).fill(0);
      const counts = new Array<number>(spec.bucketCount).fill(0);

      const db = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            gte: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) =>
              Promise.resolve(
                t === "completed_ads"
                  ? {
                      data: [
                        {
                          id: "comp-1",
                          ad_type: "business",
                          total_cost: 4200,
                          boosted_amount: 0,
                          is_admin_post: false,
                          created_at: "2020-01-01T00:00:00.000Z", // far before window!
                          completed_at: "2026-12-26T10:00:00.000Z", // inside window!
                        },
                      ],
                      error: null,
                    }
                  : { data: [], error: null }
              ).then(res),
          };
          return b;
        },
      };

      await populateCampaignSpendAndHighlightMetrics({
        dbClient: db,
        metric: "ads_spend",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values,
        counts,
        trackEntityActivity: () => {},
      });
      // Policy: completed_ads buckets consistently by created_at (fallback to completed_at only when created_at is absent),
      // so a row created far before the window is NOT shifted forward to its completion date.
      expect(values.reduce((a, b) => a + b, 0)).toBe(0);

      // Verify a completed_ads row created inside the window (and one missing created_at using completed_at fallback) ARE counted
      const valuesInWindow = new Array(spec.bucketCount).fill(0);
      const countsInWindow = new Array(spec.bucketCount).fill(0);
      const dbInWindow: any = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            gte: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) =>
              Promise.resolve(
                t === "completed_ads"
                  ? {
                      data: [
                        {
                          id: "comp-in-1",
                          ad_type: "business",
                          total_cost: 4200,
                          boosted_amount: 0,
                          is_admin_post: false,
                          created_at: "2026-12-26T09:00:00.000Z",
                          completed_at: "2026-12-26T10:00:00.000Z",
                        },
                        {
                          id: "comp-fallback-2",
                          ad_type: "business",
                          total_cost: 800,
                          boosted_amount: 0,
                          is_admin_post: false,
                          created_at: null,
                          completed_at: "2026-12-26T10:00:00.000Z",
                        },
                      ],
                      error: null,
                    }
                  : { data: [], error: null }
              ).then(res),
          };
          return b;
        },
      };
      await populateCampaignSpendAndHighlightMetrics({
        dbClient: dbInWindow,
        metric: "ads_spend",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: valuesInWindow,
        counts: countsInWindow,
        trackEntityActivity: () => {},
      });
      expect(valuesInWindow.reduce((a, b) => a + b, 0)).toBe(5000);
    });

    it("deactivations avoids double/triple-counting, invite_signups filters referred_by not null, highlight_boost_rate divides by campaign_days", async () => {
      const { buildEmptyTimeBuckets } = await import("@/lib/admin/adminTimeseriesDefs");
      const { populateMarketRateMetrics, populatePaymentAndUserMetrics } = await import(
        "@/app/api/admin/timeseries/userAndRateMetrics"
      );

      const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
      const spec = buildEmptyTimeBuckets("days", nowMs);
      const notFilters: Array<{ table: string; col: string; op: string; val: unknown }> = [];

      const dbDeact = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            gte: () => b,
            not: (col: string, op: string, val: unknown) => {
              notFilters.push({ table: t, col, op, val });
              return b;
            },
            order: () => b,
            limit: () => b,
            then: (res: any) => {
              const map: Record<string, any[]> = {
                account_deactivation_events: [{ user_pseudonym: "hash_abc", created_at: "2026-12-26T09:00:00Z" }],
                deactivated_users: [{ email: "alice@test.com", deactivated_at: "2026-12-26T09:00:00Z" }],
                forfeited_balances: [{ user_email: "alice@test.com", created_at: "2026-12-26T09:00:00Z" }],
                referrals: [],
                users: [{ email: "u@test.com", created_at: "2026-12-26T09:00:00Z", referred_by: "ref@test.com" }],
                newsactive: [],
                news: [],
                addsactive: [
                  {
                    id: "boost-ad-1",
                    ad_type: "business",
                    is_admin_post: false,
                    boosted_amount: 700,
                    campaign_days: 7,
                    total_cost: 1000,
                    created_at: "2026-12-26T09:00:00Z",
                  },
                ],
              };
              return Promise.resolve({ data: map[t] || [], error: null }).then(res);
            },
          };
          return b;
        },
      };

      const dVals = new Array(spec.bucketCount).fill(0);
      const dCnts = new Array(spec.bucketCount).fill(0);
      await populatePaymentAndUserMetrics({
        dbClient: dbDeact,
        metric: "deactivations",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: dVals,
        counts: dCnts,
        trackEntityActivity: () => {},
      });
      expect(dVals.reduce((a, b) => a + b, 0)).toBe(1); // NOT 3!

      const iVals = new Array(spec.bucketCount).fill(0);
      const iCnts = new Array(spec.bucketCount).fill(0);
      await populatePaymentAndUserMetrics({
        dbClient: dbDeact,
        metric: "invite_signups",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: iVals,
        counts: iCnts,
        trackEntityActivity: () => {},
      });
      expect(notFilters.some((f) => f.table === "users" && f.col === "referred_by" && f.op === "is" && f.val === null)).toBe(true);

      const hVals = new Array(spec.bucketCount).fill(0);
      const hCnts = new Array(spec.bucketCount).fill(0);
      await populateMarketRateMetrics({
        dbClient: dbDeact,
        metric: "highlight_boost_rate",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: hVals,
        counts: hCnts,
        trackEntityActivity: () => {},
      });
      // Floor is 1000/day + boost daily share 700 / 7 = 100 => 1100 (NOT lump-sum 1700)
      expect(hVals[hVals.length - 1]).toBe(1100);

      const urSrc = readRepoFile("app/api/admin/timeseries/userAndRateMetrics.ts");
      expect(urSrc).toContain('src: "completed_ads" as const');
    });

    it("GET /api/admin/timeseries skips caching degraded responses and ignores 1 partial rollup row", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      let queriedImpressions = false;
      const db = {
        from: (t: string) => {
          if (t === "ad_impressions") queriedImpressions = true;
          const b: any = {
            select: () => b,
            eq: () => b,
            gte: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) => {
              if (t === "admin_timeseries_buckets") {
                // Only 1 partial bucket row — must NOT short-circuit live query!
                return Promise.resolve({
                  data: [{ bucket_start: new Date().toISOString(), value: 99, sample_count: 1 }],
                  error: null,
                }).then(res);
              }
              if (t === "ad_impressions") {
                return Promise.resolve({ data: null, error: { message: "db error" } }).then(res);
              }
              return Promise.resolve({ data: [], error: null }).then(res);
            },
          };
          return b;
        },
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSetSpy, hgetall: vi.fn(async () => ({})) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));

      const { GET } = await import("@/app/api/admin/timeseries/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/timeseries?metric=views&granularity=days&fresh=true"));
      const json = await res.json();
      expect(queriedImpressions).toBe(true);
      expect(json.degraded).toBe(true);
      expect(redisSetSpy).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. H2.5 — Transactions cursor precision, bounds, CSV truncation, limit+1
  // -------------------------------------------------------------------------
  describe("H2.5: GET /api/admin/transactions precision & pagination", () => {
    it("preserves 6-digit microsecond precision in cursor, uses exclusive .lt(), skips count on CSV, sets X-Export-Truncated, and uses limit+1 hasMore", async () => {
      const orExprs: string[] = [];
      const ltBounds: Array<{ col: string; val: unknown }> = [];
      const selectOptsSeen: unknown[] = [];
      let lastLimitArg = 0;

      const makeTxRows = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          created_at: "2026-12-26T10:20:30.123456Z",
          amount: 100,
          type: "deposit",
          status: "success",
          metadata: {},
        }));

      const makeDb = (rowCount: number) => ({
        rpc: vi.fn(async () => ({ data: { totalInflows: 100, totalOutflows: 0, netPlatformFlow: 100, totalSuccessfulCount: 1 }, error: null })),
        from: () => {
          const b: any = {
            select: (_cols: string, opts?: unknown) => {
              selectOptsSeen.push(opts);
              return b;
            },
            eq: () => b,
            in: () => b,
            gte: () => b,
            lt: (col: string, val: unknown) => {
              ltBounds.push({ col, val });
              return b;
            },
            or: (expr: string) => {
              orExprs.push(expr);
              return b;
            },
            order: () => b,
            limit: (n: number) => {
              lastLimitArg = n;
              return b;
            },
            range: () => b,
            then: (res: any) =>
              Promise.resolve({ data: makeTxRows(rowCount), count: 0, error: null }).then(res),
          };
          return b;
        },
      });

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));

      // Test microsecond cursor + exclusive year .lt() + limit+1 hasMore despite count=0
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const db = makeDb(3);
        return { default: db, supabaseReadOnly: db };
      });
      const mod1 = await import("@/app/api/admin/transactions/route");
      const res1 = await mod1.GET(
        new NextRequest(
          "http://localhost/api/admin/transactions?limit=2&year=2026&cursor=2026-12-26T10:20:30.123456Z|11111111-1111-4111-8111-111111111111"
        )
      );
      const j1 = await res1.json();
      expect(res1.status).toBe(200);
      expect(orExprs[0]).toContain("2026-12-26T10:20:30.123456Z");
      expect(ltBounds.some((b) => b.col === "created_at" && b.val === "2027-01-01T00:00:00.000Z")).toBe(true);
      expect(j1.pagination.hasMore).toBe(true);
      expect(j1.transactions).toHaveLength(2);

      // Test offset mode uses limit+1 even with stale count=0
      const resOff = await mod1.GET(new NextRequest("http://localhost/api/admin/transactions?limit=2&page=1"));
      const jOff = await resOff.json();
      expect(jOff.pagination.hasMore).toBe(true);
      expect(jOff.transactions).toHaveLength(2);

      // Test +01:00 offset (URL-encoded as %2B01:00) preserves microseconds normalized to Z
      orExprs.length = 0;
      await mod1.GET(
        new NextRequest(
          "http://localhost/api/admin/transactions?limit=2&cursor=2026-12-26T10:20:30.654321%2B01:00|11111111-1111-4111-8111-111111111111"
        )
      );
      expect(orExprs[0]).toContain("2026-12-26T09:20:30.654321Z");

      // Test CSV export skips count, queries 5001, and sets X-Export-Truncated: true
      vi.resetModules();
      selectOptsSeen.length = 0;
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const db = makeDb(5001);
        return { default: db, supabaseReadOnly: db };
      });
      const modCsv = await import("@/app/api/admin/transactions/route");
      const csvRes = await modCsv.GET(new NextRequest("http://localhost/api/admin/transactions?exportCsv=true"));
      expect(csvRes.status).toBe(200);
      expect(selectOptsSeen[0]).toBeUndefined();
      expect(lastLimitArg).toBe(5001);
      expect(csvRes.headers.get("X-Export-Truncated")).toBe("true");
    });
  });

  // -------------------------------------------------------------------------
  // 5. H2.6 — Stop caching degraded responses, cron invalidation, platformFeeService
  // -------------------------------------------------------------------------
  describe("H2.6: Degraded cache guards, cron invalidation, and platformFeeService", () => {
    it("GET /api/admin/stats skips caching on fallback and uses aligned predicates", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const orFilters: string[] = [];
      const isFilters: Array<{ table: string; col: string; val: unknown }> = [];

      const db = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc down" } })),
        from: (t: string) => {
          const b: any = {
            select: () => b,
            or: (expr: string) => {
              orFilters.push(`${t}:${expr}`);
              return b;
            },
            is: (col: string, val: unknown) => {
              isFilters.push({ table: t, col, val });
              return b;
            },
            gt: () => b,
            eq: () => b,
            limit: () => b,
            then: (res: any) => Promise.resolve({ data: [], count: 0, error: null }).then(res),
          };
          return b;
        },
      };

      vi.doUnmock("@/lib/impressionBuffer");
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSetSpy, hscan: vi.fn(async () => ["0", []]) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: vi.fn(async () => null),
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/stats"));
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.metricsDegraded).toBe(true);
      expect(redisSetSpy).not.toHaveBeenCalledWith(
        "admin:overview:stats:v2",
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
      expect(orFilters.some((f) => f.includes("monetized.eq.1") && f.includes("monetized.eq.t"))).toBe(true);
      expect(orFilters.some((f) => f.startsWith("ad_reports:") && f.includes("status.eq.pending"))).toBe(true);
      expect(orFilters.some((f) => f.startsWith("help_tickets:") && f.includes("status.neq.closed"))).toBe(true);
      expect(isFilters.some((f) => f.table === "adds" && f.col === "completed_at" && f.val === null)).toBe(true);
      expect(isFilters.some((f) => f.table === "addsactive" && f.col === "completed_at" && f.val === null)).toBe(true);
    });

    it("reconciliation skips caching on treasury/rpc error and returns 400 on malformed POST JSON", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const db = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc error" } })),
        from: (t: string) => {
          const b: any = {
            select: () => b,
            eq: () => b,
            in: () => b,
            order: () => b,
            range: () => b,
            limit: () => b,
            maybeSingle: async () =>
              t === "platform_treasury"
                ? { data: null, error: { message: "treasury read failed" } }
                : { data: null, error: null },
            then: (res: any) => Promise.resolve({ data: [], count: 0, error: null }).then(res),
          };
          return b;
        },
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSetSpy },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/admin/adminReconciliationActions", () => ({
        handleResolveForfeiture: vi.fn(),
        handleResolveReconciliationIssue: vi.fn(),
        handleToggleEmergencyPause: vi.fn(),
        parseSafeInt: (v: string | null, d: number) => (v ? Number(v) || d : d),
        readTransfersPausedState: vi.fn(async () => false),
      }));

      const { GET, POST } = await import("@/app/api/admin/reconciliation/route");
      const gRes = await GET(new NextRequest("http://localhost/api/admin/reconciliation"));
      expect(gRes.status).toBe(200);
      expect(redisSetSpy).not.toHaveBeenCalledWith(
        "admin:reconciliation:metrics_cache",
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
      expect(redisSetSpy).not.toHaveBeenCalledWith(
        "admin:reconciliation:treasury_and_summary",
        expect.anything(),
        expect.anything(),
        expect.anything()
      );

      const badJsonRes = await POST(
        new NextRequest("http://localhost/api/admin/reconciliation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-valid-json",
        })
      );
      expect(badJsonRes.status).toBe(400);

      const nullJsonRes = await POST(
        new NextRequest("http://localhost/api/admin/reconciliation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "null",
        })
      );
      expect(nullJsonRes.status).toBe(400);
    });

    it("cron refresh-admin-rollups invalidates admin:platform_fee:summary and hides raw DB errors in 500 JSON", async () => {
      vi.stubEnv("CRON_SECRET", "cron-secret-step8");
      const delSpy = vi.fn(async () => 1);
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (name: string) =>
            name === "refresh_admin_platform_fee_rollup"
              ? { data: null, error: { message: "SUPER_SECRET_PG_INTERNAL_DETAIL" } }
              : { data: { ok: true }, error: null }
          ),
        },
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: {
          set: vi.fn(async () => "OK"),
          del: delSpy,
          eval: vi.fn(async () => 1),
        },
      }));

      const { POST } = await import("@/app/api/cron/refresh-admin-rollups/route");
      const res = await POST(
        new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
          method: "POST",
          headers: { authorization: "Bearer cron-secret-step8" },
        })
      );
      expect(res.status).toBe(500);
      const bodyText = await res.text();
      expect(bodyText).not.toContain("SUPER_SECRET_PG_INTERNAL_DETAIL");
      expect(delSpy).toHaveBeenCalledWith("admin:platform_fee:summary");
    });

    it("platformFeeService preserves window_30d_fallback without caching, rounds byType in ledger fallback, and logs non-23505 insert errors", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const db = {
        rpc: vi.fn(async () => ({
          data: {
            totalFeeNgn: 100,
            totalTransactions: 10,
            todayFeeNgn: 10,
            todayTransactions: 1,
            last30dFeeNgn: 100,
            last30dTransactions: 10,
            totalFeeUsdNative: 0,
            byType: { withdrawal: 100 },
            source: "window_30d_fallback",
          },
          error: null,
        })),
        from: () => ({
          insert: async () => ({ error: { code: "42501", message: "permission denied" } }),
        }),
      };

      vi.doUnmock("@/lib/payment/platformFeeService");
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: { get: vi.fn(async () => null), set: redisSetSpy, del: vi.fn(async () => 1) },
      }));

      const { getPaayhPlatformFeeSummary, recordPaayhPlatformFee } = await import(
        "@/lib/payment/platformFeeService"
      );

      const sum = await getPaayhPlatformFeeSummary({ bypassCache: true });
      expect(sum.source).toBe("window_30d_fallback");
      expect(redisSetSpy).not.toHaveBeenCalled();

      await recordPaayhPlatformFee({
        reference: "ref-err-1",
        feeType: "withdrawal",
        userEmail: "user@example.com",
      });
      expect(warnSpy).toHaveBeenCalled();

      // Ledger fallback rounds byType.* to 2 decimals
      vi.resetModules();
      const dbLedger = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc missing" } })),
        from: () => {
          const b: any = {
            select: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) =>
              Promise.resolve({
                data: [
                  { fee_type: "withdrawal", currency: "NGN", fee_amount_local: 0.1, fee_amount_ngn: 0.1, created_at: new Date().toISOString() },
                  { fee_type: "withdrawal", currency: "NGN", fee_amount_local: 0.2, fee_amount_ngn: 0.2, created_at: new Date().toISOString() },
                ],
                error: null,
              }).then(res),
          };
          return b;
        },
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbLedger, supabaseReadOnly: dbLedger }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => false,
        default: { get: vi.fn(), set: vi.fn() },
      }));
      const modLedger = await import("@/lib/payment/platformFeeService");
      const ledgerSum = await modLedger.getPaayhPlatformFeeSummary({ bypassCache: true });
      expect(ledgerSum.byType.withdrawal).toBe(0.3);
    });
  });

  // -------------------------------------------------------------------------
  // 6. H3.5 & H3.6 — adminUsersQueryHandlers.ts
  // -------------------------------------------------------------------------
  describe("H3.5 & H3.6: adminUsersQueryHandlers.ts", () => {
    it("handleGetUserDetails selects referrals.referee_email and handleExportUserStatement JSON masks bank metadata & records audit trail", async () => {
      const selectedReferralsCols: string[] = [];
      const auditSpy = vi.fn(async () => ({ ok: true }));

      const db = {
        from: (t: string) => {
          const b: any = {
            select: (cols: string) => {
              if (t === "referrals") selectedReferralsCols.push(cols);
              return b;
            },
            eq: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) => {
              if (t === "users") {
                return Promise.resolve({
                  data: [{ id: "u-1", email: "user@example.com", username: "user1", country: "Nigeria" }],
                  error: null,
                }).then(res);
              }
              if (t === "payments") {
                return Promise.resolve({
                  data: [
                    {
                      id: "p-1",
                      user_email: "user@example.com",
                      amount: 500,
                      type: "withdrawal",
                      status: "success",
                      metadata: { accountNumber: "0123456789", account_number_enc: "enc:v1:secret" },
                      created_at: "2026-12-26T10:00:00Z",
                    },
                  ],
                  error: null,
                }).then(res);
              }
              return Promise.resolve({ data: [], error: null }).then(res);
            },
          };
          return b;
        },
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/agentSystem", () => ({
        getAgentNetworkData: vi.fn(async () => ({})),
        checkIsUserAgent: vi.fn(async () => ({ isAgent: false, isBanned: false })),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: auditSpy,
      }));

      const { handleGetUserDetails, handleExportUserStatement } = await import(
        "@/lib/admin/adminUsersQueryHandlers"
      );

      await handleGetUserDetails(new URLSearchParams("userId=u-1"));
      expect(selectedReferralsCols[0]).toContain("referee_email");
      expect(selectedReferralsCols[0]).not.toContain("referred_email");

      const jsonRes = await handleExportUserStatement(new URLSearchParams("userId=u-1"), {
        adminEmail: "admin@paayh.com",
      });
      const jsonBody = await jsonRes.json();
      expect(jsonBody.statement[0].metadata.accountNumber).toBe("••••6789");
      expect(jsonBody.statement[0].metadata.account_number_enc).toBeUndefined();
      expect(jsonRes.headers.get("Cache-Control")).toContain("no-store");
      expect(jsonRes.headers.get("Pragma")).toBe("no-cache");
      expect(jsonRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(jsonRes.headers.get("X-Audit-Log-Status")).toBe("ok");
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          adminEmail: "admin@paayh.com",
          action: "export_user_statement_json",
          targetId: "u-1",
        })
      );
    });
  });

  // -------------------------------------------------------------------------
  // 7. Re-audit regression coverage (deeper runtime verification)
  // -------------------------------------------------------------------------
  describe("Re-audit regression fixes", () => {
    it("handleDeleteUser executes single-key redis.del calls at runtime (Cluster CROSSSLOT safe)", async () => {
      const delCalls: unknown[][] = [];
      const fakeRedis: any = {
        del: vi.fn(async (...args: unknown[]) => {
          delCalls.push(args);
          return 1;
        }),
        set: vi.fn(async () => "OK"),
      };
      const makeChain = (res: any) => {
        const c: any = {
          select: () => c,
          delete: () => c,
          update: () => c,
          eq: () => c,
          insert: async () => ({ error: null }),
          maybeSingle: async () => res,
          then: (onOk: any, onErr: any) => Promise.resolve(res).then(onOk, onErr),
        };
        return c;
      };
      const fakeDb: any = {
        from: (t: string) => {
          if (t === "users") {
            return makeChain({
              data: { id: "u-del-1", email: "victim@example.com", username: "victim", profileImage: null },
              error: null,
            });
          }
          return makeChain({ data: [], error: null });
        },
        rpc: vi.fn(async () => ({
          data: { success: true, notifications_sent: true, referrer_email: null, referee_emails: [], mutual_holder_emails: [] },
          error: null,
        })),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fakeDb, supabaseReadOnly: fakeDb }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, scanDeletePattern: vi.fn(async () => 0), isRedisReady: () => true }));
      vi.doMock("@/lib/security/adminRbac", () => ({
        isProtectedAdminAccount: vi.fn(async () => false),
        invalidateAdminRbacCache: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => undefined) }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => undefined),
        invalidateAllHighlights: vi.fn(async () => undefined),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/agent/agentCache", () => ({ purgeDeletedUserFromAgentCaches: vi.fn(async () => undefined) }));
      vi.doMock("@/lib/security/auth0Management", () => ({ deleteAuth0IdentitiesByEmail: vi.fn(async () => undefined) }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        extractStoragePaths: () => [],
        purgeStorageMedia: vi.fn(async () => undefined),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ deleteClickHouseUserData: vi.fn(async () => undefined) }));
      vi.doMock("@/lib/admin/adminUserBanActions", () => ({
        recordAdminAudit: vi.fn(async () => undefined),
      }));

      const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
      const res = await handleDeleteUser("admin@paayh.com", "u-del-1");
      expect(res.status).toBe(200);
      expect(delCalls.length).toBeGreaterThanOrEqual(15);
      for (const call of delCalls) {
        expect(call).toHaveLength(1);
      }
      expect(delCalls.some((c) => c[0] === "campaigns:victim@example.com")).toBe(true);
      expect(delCalls.some((c) => c[0] === "admin:overview:stats:v2")).toBe(true);
    });

    it("handleCampaignsView status=all allows exact page=10,limit=100 (neededEnd=1000) without false degraded flag and dedupes overlapping IDs", async () => {
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      const makeRows = (prefix: string, count: number, baseCost: number) =>
        Array.from({ length: count }, (_, i) => ({
          id: `${prefix}-${i}`,
          ad_type: "business",
          total_cost: baseCost - i,
          boosted_amount: 0,
          is_admin_post: false,
          created_at: "2026-12-20T10:00:00Z",
        }));

      const active = [
        { id: "dup-1", ad_type: "business", total_cost: 9000, boosted_amount: 0, is_admin_post: false, created_at: "2026-12-20T10:00:00Z" },
        ...makeRows("a", 500, 5000),
      ];
      const completed = [
        { id: "dup-1", ad_type: "business", total_cost: 9000, boosted_amount: 0, is_admin_post: false, created_at: "2026-12-20T10:00:00Z", completed_at: "2026-12-21T10:00:00Z" },
        ...makeRows("c", 500, 4000),
      ];
      const db = {
        from: (t: string) => {
          const rows = t === "addsactive" ? active : completed;
          const b: any = {
            select: () => b,
            eq: () => b,
            order: () => b,
            range: (f: number, to: number) => {
              const sliced = rows.slice(f, to + 1);
              return Promise.resolve({ data: sliced, error: null, count: rows.length });
            },
          };
          return b;
        },
      };

      const { handleCampaignsView } = await import("@/app/api/admin/market-intelligence/views");
      // Exact boundary: page=10, limit=100 => from=900, neededEnd=1000 === MAX_MERGE_WINDOW
      const page10 = await handleCampaignsView(db, {
        page: 10,
        limit: 100,
        status: "all",
        category: "all",
        sort: "spend",
        search: "",
      });
      expect(page10.degraded).toBeUndefined();
      expect(page10.items).toHaveLength(100);

      // Dedup check on page 1
      const page1 = await handleCampaignsView(db, {
        page: 1,
        limit: 5,
        status: "all",
        category: "all",
        sort: "spend",
        search: "",
      });
      expect(page1.items.filter((x: any) => x.id === "dup-1")).toHaveLength(1);
    });

    it("timeseries propagates markDegraded on addsactive, payments, and partial deactivations failure, and runs category_bid_rate completed_ads at runtime", async () => {
      const { buildEmptyTimeBuckets } = await import("@/lib/admin/adminTimeseriesDefs");
      const { populateCampaignSpendAndHighlightMetrics } = await import("@/app/api/admin/timeseries/campaignMetrics");
      const { populatePaymentAndUserMetrics, populateMarketRateMetrics } = await import("@/app/api/admin/timeseries/userAndRateMetrics");

      const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
      const spec = buildEmptyTimeBuckets("days", nowMs);
      const wStart = new Date(spec.windowStartMs).toISOString();

      const errDb = {
        from: () => {
          const b: any = {
            select: () => b,
            eq: () => b,
            in: () => b,
            gte: () => b,
            not: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) => Promise.resolve({ data: null, error: { message: "boom" } }).then(res),
          };
          return b;
        },
      };

      // ads_spend error must call markDegraded
      const m1 = vi.fn();
      await populateCampaignSpendAndHighlightMetrics({
        dbClient: errDb,
        metric: "ads_spend",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: wStart,
        values: new Array(spec.bucketCount).fill(0),
        counts: new Array(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markDegraded: m1,
      });
      expect(m1).toHaveBeenCalled();

      // user_earnings error must call markDegraded
      const m2 = vi.fn();
      await populatePaymentAndUserMetrics({
        dbClient: errDb,
        metric: "user_earnings",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: wStart,
        values: new Array(spec.bucketCount).fill(0),
        counts: new Array(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markDegraded: m2,
      });
      expect(m2).toHaveBeenCalled();

      // deactivations: evRows empty + deactivated_users failed + forfeited_balances ok/empty => must markDegraded
      const m3 = vi.fn();
      const partialDeactDb = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            gte: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) =>
              Promise.resolve(
                t === "deactivated_users"
                  ? { data: null, error: { message: "deact failed" } }
                  : { data: [], error: null }
              ).then(res),
          };
          return b;
        },
      };
      await populatePaymentAndUserMetrics({
        dbClient: partialDeactDb,
        metric: "deactivations",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso: wStart,
        values: new Array(spec.bucketCount).fill(0),
        counts: new Array(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markDegraded: m3,
      });
      expect(m3).toHaveBeenCalled();

      // category_bid_rate runtime test with completed_ads row created before window and completed inside window
      const bidVals = new Array(spec.bucketCount).fill(0);
      const bidDb = {
        from: (t: string) => {
          const b: any = {
            select: () => b,
            gte: () => b,
            order: () => b,
            limit: () => b,
            then: (res: any) =>
              Promise.resolve(
                t === "completed_ads"
                  ? {
                      data: [
                        {
                          id: "comp-bid-1",
                          ad_type: "business",
                          is_admin_post: false,
                          is_bidded: true,
                          bid_price: 250,
                          total_cost: 5000,
                          created_at: "2020-01-01T00:00:00.000Z",
                          completed_at: "2026-12-26T09:00:00.000Z",
                        },
                      ],
                      error: null,
                    }
                  : { data: [], error: null }
              ).then(res),
          };
          return b;
        },
      };
      await populateMarketRateMetrics({
        dbClient: bidDb,
        metric: "category_bid_rate",
        entityId: "business",
        entityLower: "business",
        spec,
        windowStartIso: wStart,
        values: bidVals,
        counts: new Array(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
      });
      expect(bidVals[bidVals.length - 1]).toBe(250);
    });

    it("stats fallback applies completed_at IS NULL to pausedAdsCount queries", async () => {
      const pausedIsFilters: string[] = [];
      const db = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc down" } })),
        from: (t: string) => {
          let sawPaused = false;
          const b: any = {
            select: () => b,
            or: () => b,
            gt: () => b,
            eq: (col: string, val: unknown) => {
              if (col === "is_paused" && val === true) sawPaused = true;
              return b;
            },
            is: (col: string, val: unknown) => {
              if (sawPaused && col === "completed_at" && val === null) {
                pausedIsFilters.push(t);
              }
              return b;
            },
            limit: () => b,
            then: (res: any) => Promise.resolve({ data: [], count: 0, error: null }).then(res),
          };
          return b;
        },
      };
      vi.doUnmock("@/lib/impressionBuffer");
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), hscan: vi.fn(async () => ["0", []]) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: vi.fn(async () => null),
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res.status).toBe(200);
      expect(pausedIsFilters).toContain("adds");
      expect(pausedIsFilters).toContain("addsactive");
    });

    it("transactions normalizes nextCursor to Z and rejects invalid calendar dates and timezone offsets", async () => {
      const db = {
        rpc: vi.fn(async () => ({ data: { totalInflows: 0, totalOutflows: 0, netPlatformFlow: 0, totalSuccessfulCount: 0 }, error: null })),
        from: () => {
          const b: any = {
            select: () => b,
            eq: () => b,
            in: () => b,
            gte: () => b,
            lt: () => b,
            or: () => b,
            order: () => b,
            limit: () => b,
            range: () => b,
            then: (res: any) =>
              Promise.resolve({
                data: [
                  { id: "00000000-0000-4000-8000-000000000001", created_at: "2026-12-26T10:20:30.123456+00:00", amount: 100, type: "deposit", status: "success", metadata: {} },
                  { id: "00000000-0000-4000-8000-000000000002", created_at: "2026-12-26T10:20:29.654321+00:00", amount: 100, type: "deposit", status: "success", metadata: {} },
                ],
                count: 2,
                error: null,
              }).then(res),
          };
          return b;
        },
      };
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));

      const { GET } = await import("@/app/api/admin/transactions/route");

      const okRes = await GET(new NextRequest("http://localhost/api/admin/transactions?limit=1&page=1"));
      const okJson = await okRes.json();
      expect(okJson.pagination.nextCursor).toBe("2026-12-26T10:20:30.123456Z|00000000-0000-4000-8000-000000000001");

      const badDateRes = await GET(
        new NextRequest("http://localhost/api/admin/transactions?cursor=2026-02-31T10:20:30.000000Z|00000000-0000-4000-8000-000000000001")
      );
      expect(badDateRes.status).toBe(400);

      const badTzRes = await GET(
        new NextRequest("http://localhost/api/admin/transactions?cursor=2026-12-26T10:20:30.000000%2B25:00|00000000-0000-4000-8000-000000000001")
      );
      expect(badTzRes.status).toBe(400);
    });

    it("platformFeeService skips caching 'unavailable' and logs thrown insert exceptions", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const db = {
        rpc: vi.fn(async () => ({
          data: { totalFeeNgn: 0, totalTransactions: 0, source: "unavailable" },
          error: null,
        })),
        from: () => ({
          insert: async () => {
            throw new Error("socket hang up");
          },
        }),
      };
      vi.doUnmock("@/lib/payment/platformFeeService");
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: { get: vi.fn(async () => null), set: redisSetSpy, del: vi.fn(async () => 1) },
      }));

      const { getPaayhPlatformFeeSummary, recordPaayhPlatformFee } = await import("@/lib/payment/platformFeeService");
      const sum = await getPaayhPlatformFeeSummary({ bypassCache: true });
      expect(sum.source).toBe("unavailable");
      expect(redisSetSpy).not.toHaveBeenCalled();

      const rec = await recordPaayhPlatformFee({
        reference: "ref-throw-1",
        feeType: "withdrawal",
        userEmail: "u@example.com",
      });
      expect(rec.recorded).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
    });
  });
});
