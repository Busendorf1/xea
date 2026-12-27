import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

const MIGRATION_PATH = path.join(
  process.cwd(),
  "supabase/migrations/20261225200000_user_monetization_daily_rollups_mam10.sql"
);

const TEST_EMAIL = "rollup.user@paayh.com";
const TEST_UUID = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function loadEdgeModule(relPath: string, stubs: Record<string, unknown>) {
  const fullPath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("exports", "require", "module", transpiled.outputText);
  fn(
    mod.exports,
    (id: string) => {
      if (id in stubs) return stubs[id];
      throw new Error(`Unexpected import in ${relPath}: ${id}`);
    },
    mod
  );
  return mod.exports;
}

describe("MAM #10 (P2 #1): user_monetization_daily rollups & Edge analytics caching", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("SQL migration 20261225200000 contract & security hardening", () => {
    it("passes CI migration lint rules and orders strictly after 20261225190000", () => {
      const migDir = path.join(process.cwd(), "supabase/migrations");
      const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
      const idx19 = files.findIndex((f) => f.startsWith("20261225190000_"));
      const idx20 = files.findIndex((f) => f.startsWith("20261225200000_"));
      expect(idx19).toBeGreaterThanOrEqual(0);
      expect(idx20).toBe(idx19 + 1);

      const rawSql = fs.readFileSync(MIGRATION_PATH, "utf8");
      const stripped = rawSql
        .replace(/--.*$/gm, "")
        .replace(/\/\*[\s\S]*?\*\//g, "");

      expect(stripped).not.toMatch(/\bILIKE\b/i);
      expect(stripped).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX\b/i);
      // Verify zero SET LOCAL inside any function body (all timeouts live in function headers).
      const fnBlocks = stripped.split(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+/i).slice(1);
      expect(fnBlocks.length).toBe(7);
      for (const block of fnBlocks) {
        const bodyStart = block.indexOf("$$");
        const bodyEnd = block.lastIndexOf("$$");
        const body = bodyStart >= 0 && bodyEnd > bodyStart ? block.slice(bodyStart, bodyEnd) : block;
        expect(body).not.toMatch(/SET\s+LOCAL/i);
        expect(block).toMatch(/SECURITY\s+DEFINER/i);
        expect(block).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
        expect(block).toMatch(/SET\s+statement_timeout\s*=/i);
        expect(block).toMatch(/SET\s+lock_timeout\s*=/i);
        expect(block).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION/i);
        expect(block).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION[\s\S]*TO\s+service_role/i);
      }
    });

    it("wires all 6 live writer RPCs to public.user_monetization_daily with zero double-count & safe lock order", () => {
      const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
      const fnSection = (name: string) => {
        const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
        expect(start).toBeGreaterThanOrEqual(0);
        const end = sql.indexOf("\n$$;", start);
        expect(end).toBeGreaterThan(start);
        return sql.slice(start, end);
      };

      // 1. increment_user_monetization_daily_atomic hardened & overflow-safe
      const incFn = fnSection("increment_user_monetization_daily_atomic");
      expect(incFn).toContain("INSERT INTO public.user_monetization_daily");
      expect(incFn).toContain("2147483647");

      // 2. record_user_ad_impressions_batch writes user_monetization_daily strictly after ad_cohort_counters
      const impFn = fnSection("record_user_ad_impressions_batch");
      const cohortPos = impFn.indexOf("UPDATE public.ad_cohort_counters");
      const dailyPos = impFn.indexOf("INSERT INTO public.user_monetization_daily");
      expect(cohortPos).toBeGreaterThan(0);
      expect(dailyPos).toBeGreaterThan(cohortPos);
      expect(impFn).toContain("SUM(raw_t.d::BIGINT) * 20");
      expect(impFn).toContain("ORDER BY lower(trim(COALESCE(raw_t.e_raw, ''))) ASC");
      expect(impFn).toContain("2147483647");

      // 3. flush_ad_cta_clicks_batch writes user_monetization_daily strictly after admin_listener_rollup
      const ctaBatchFn = fnSection("flush_ad_cta_clicks_batch");
      const listenerPos = ctaBatchFn.indexOf("INSERT INTO public.admin_listener_rollup");
      const ctaDailyPos = ctaBatchFn.indexOf("INSERT INTO public.user_monetization_daily");
      expect(listenerPos).toBeGreaterThan(0);
      expect(ctaDailyPos).toBeGreaterThan(listenerPos);
      expect(ctaBatchFn).toContain("ORDER BY lower(trim(COALESCE(t.user_email, ''))) ASC");
      expect(ctaBatchFn).toContain("cta_clicks_count = LEAST(");

      // 4. record_ad_cta_click_atomic fallback also writes user_monetization_daily
      const ctaSingleFn = fnSection("record_ad_cta_click_atomic");
      expect(ctaSingleFn).toContain("INSERT INTO public.user_monetization_daily");
      expect(ctaSingleFn).toContain("cta_clicks_count");

      // 5. claim_ad_earning_atomic writes earner_net with zero double-count & preserves MAM #3
      const claimFn = fnSection("claim_ad_earning_atomic");
      expect(claimFn).toContain("agent_commission_applied");
      expect(claimFn).toContain("write_double_entry_ledger_pair");
      expect(claimFn).toContain("v_is_final_seen_completion");
      expect(claimFn).toContain("IF v_skip_progress THEN");
      expect(claimFn).toContain("GREATEST(0, v_bonus_seconds)::BIGINT");
      expect(claimFn).toContain("(20 + GREATEST(0, v_bonus_seconds))::BIGINT");
      expect(claimFn).toContain("GREATEST(0, v_earner_net)::NUMERIC(18, 4)");
      // Ordered after ledger/affiliate writes
      const affPos = claimFn.indexOf("credit_affiliate_platform_share_atomic");
      const claimDailyPos = claimFn.indexOf("INSERT INTO public.user_monetization_daily");
      expect(affPos).toBeGreaterThan(0);
      expect(claimDailyPos).toBeGreaterThan(affPos);

      // 6. record_user_ad_impression_atomic (Web Redis-down / batch fallback) writes +20s, +1 click after ad_impressions
      const singleImpFn = fnSection("record_user_ad_impression_atomic");
      const singleImpAdPos = singleImpFn.indexOf("INSERT INTO public.ad_impressions");
      const singleImpDailyPos = singleImpFn.indexOf("INSERT INTO public.user_monetization_daily");
      expect(singleImpAdPos).toBeGreaterThan(0);
      expect(singleImpDailyPos).toBeGreaterThan(singleImpAdPos);
      expect(singleImpFn).toContain("v_email_clean, v_today, 20, 1, 0, 0, now()");
      expect(singleImpFn).toContain("2147483647");

      // 7. record_ad_seen (Edge/mobile /seen path) writes +20s, +1 click strictly last in lock order
      //    for non-duplicate mutual views AND paid views, skipping already_seen=true mutual duplicates.
      const seenFn = fnSection("record_ad_seen");
      const mutualBulkPos = seenFn.indexOf("increment_ad_mutual_impressions_bulk");
      const mutualDailyPos = seenFn.indexOf("INSERT INTO public.user_monetization_daily");
      const alreadySeenPos = seenFn.indexOf("'already_seen', true");
      const paidBulkPos = seenFn.indexOf("increment_ad_impressions_bulk");
      const paidDailyPos = seenFn.lastIndexOf("INSERT INTO public.user_monetization_daily");
      expect(mutualBulkPos).toBeGreaterThan(0);
      expect(mutualDailyPos).toBeGreaterThan(mutualBulkPos);
      expect(alreadySeenPos).toBeGreaterThan(mutualDailyPos);
      expect(paidBulkPos).toBeGreaterThan(alreadySeenPos);
      expect(paidDailyPos).toBeGreaterThan(paidBulkPos);
      expect(seenFn).toContain("v_email_clean, v_today, 20, 1, 0, 0, now()");
    });

    it("keeps /api/seen & /api/campaigns/click hot paths free of direct user_monetization_daily DB writes", () => {
      const seenSrc = readRepo("app/api/seen/route.ts");
      const clickSrc = readRepo("app/api/campaigns/click/route.ts");
      expect(seenSrc).not.toContain("user_monetization_daily");
      expect(seenSrc).not.toContain("increment_user_monetization_daily_atomic");
      expect(clickSrc).not.toContain("user_monetization_daily");
      expect(clickSrc).not.toContain("increment_user_monetization_daily_atomic");
    });
  });

  describe("Web getMonetizationAnalytics rollup reads & historical fallback", () => {
    it("reads user_monetization_daily and skips raw 5k scans when rollups cover the multi-day window", async () => {
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const start7dStr = "2026-12-19"; // 7D window: Dec 19..Dec 25
      const todayStr = "2026-12-25";
      const queriedTables: Array<{ table: string; maxRows?: number }> = [];

      vi.doMock("@/lib/analytics/clientMarketAnalytics", () => ({
        getClientMarketAnalytics: vi.fn(async () => ({ worthPerSecondNgn: 2 })),
      }));
      vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", () => ({
        applyCaseInsensitiveEmailFilter: (q: any) => q,
        matchesEmail: (a: string, b: string) => String(a || "").trim().toLowerCase() === b.toLowerCase(),
        round2: (n: number) => Math.round(n * 100) / 100,
        withCoalescedCache: (_k1: string, _k2: string, fn: () => Promise<any>) => fn(),
        safeBoundedQuery: vi.fn(
          async (
            _db: any,
            table: string,
            _s1: any,
            _s2: any,
            _ts: any,
            _ws: any,
            _f: any,
            maxRows?: number
          ) => {
            queriedTables.push({ table, maxRows });
            if (table === "users") {
              return [{ email: TEST_EMAIL, monetized: "true", monetization_clicks: 600, has_cancelled_monetization: false }];
            }
            if (table === "user_monetization_daily") {
              return [
                {
                  user_email: TEST_EMAIL,
                  day_date: start7dStr,
                  time_spent_seconds: 60,
                  clicks_count: 3,
                  cta_clicks_count: 1,
                  amount_earned_ngn: 50,
                },
                {
                  user_email: TEST_EMAIL,
                  day_date: `${todayStr}T00:00:00.000Z`,
                  time_spent_seconds: 120,
                  clicks_count: 5,
                  cta_clicks_count: 2,
                  amount_earned_ngn: 175.5,
                },
                {
                  user_email: "other@paayh.com",
                  day_date: "2026-12-01",
                  time_spent_seconds: 9999,
                  clicks_count: 999,
                  cta_clicks_count: 999,
                  amount_earned_ngn: 99999,
                },
              ];
            }
            return [];
          }
        ),
      }));

      const { getMonetizationAnalytics } = await import("../monetization/monetizationAnalytics");
      const res = await getMonetizationAnalytics(TEST_EMAIL, "7D", nowMs);

      expect(res.totals.totalTimeSpentSeconds).toBe(180);
      expect(res.totals.totalClicks).toBe(8);
      expect(res.totals.totalCtaClicks).toBe(3);
      expect(res.totals.totalAmountNgn).toBe(225.5);

      const names = queriedTables.map((q) => q.table);
      expect(names).toContain("user_monetization_daily");
      expect(names).not.toContain("ad_impressions");
      expect(names).not.toContain("ad_cta_clicks");
      expect(names).not.toContain("payments");
      expect(queriedTables.find((q) => q.table === "user_monetization_daily")?.maxRows).toBe(400);

      // ALL uses larger 2000-day limit
      queriedTables.length = 0;
      await getMonetizationAnalytics(TEST_EMAIL, "ALL", nowMs);
      expect(queriedTables.find((q) => q.table === "user_monetization_daily")?.maxRows).toBe(2000);
    });

    it("blends pre-migration raw history strictly before earliestRollupDay on Day-1 transition (zero blank charts, zero double-count)", async () => {
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const ltBounds: Array<{ table: string; col: string; val: string }> = [];

      vi.doMock("@/lib/analytics/clientMarketAnalytics", () => ({
        getClientMarketAnalytics: vi.fn(async () => ({ worthPerSecondNgn: 2 })),
      }));
      vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", () => ({
        applyCaseInsensitiveEmailFilter: (q: any) => q,
        matchesEmail: (a: string, b: string) => String(a || "").trim().toLowerCase() === b.toLowerCase(),
        round2: (n: number) => Math.round(n * 100) / 100,
        withCoalescedCache: (_k1: string, _k2: string, fn: () => Promise<any>) => fn(),
        safeBoundedQuery: vi.fn(
          async (_db: any, table: string, _s1: any, _s2: any, _ts: any, _ws: any, extraFilter?: (q: any) => any) => {
            if (extraFilter) {
              const probe: any = {
                in: () => probe,
                lt: (col: string, val: string) => {
                  ltBounds.push({ table, col, val });
                  return probe;
                },
              };
              extraFilter(probe);
            }
            if (table === "users") {
              return [{ email: TEST_EMAIL, monetized: "true", monetization_clicks: 600, has_cancelled_monetization: false }];
            }
            if (table === "user_monetization_daily") {
              // Transition Day 1: ONLY today has a rollup row
              return [
                {
                  user_email: TEST_EMAIL,
                  day_date: "2026-12-25",
                  time_spent_seconds: 25,
                  clicks_count: 1,
                  cta_clicks_count: 1,
                  amount_earned_ngn: 18,
                },
              ];
            }
            if (table === "ad_impressions") {
              return [
                // Pre-migration history on Dec 22 -> MUST be kept
                { user_email: TEST_EMAIL, view_count: 3, total_focus_seconds: 75, total_earned: 100, last_viewed_at: "2026-12-22T10:00:00.000Z" },
                // Overlapping row on Dec 25 -> MUST be excluded (already in rollup)
                { user_email: TEST_EMAIL, view_count: 1, total_focus_seconds: 25, total_earned: 18, last_viewed_at: "2026-12-25T05:00:00.000Z" },
              ];
            }
            if (table === "ad_cta_clicks") {
              return [
                { user_email: TEST_EMAIL, click_count: 2, last_clicked_at: "2026-12-22T11:00:00.000Z" },
                { user_email: TEST_EMAIL, click_count: 1, last_clicked_at: "2026-12-25T05:00:00.000Z" },
              ];
            }
            if (table === "payments") {
              return [
                { user_email: TEST_EMAIL, amount: 120, status: "success", type: "earning", created_at: "2026-12-22T10:05:00.000Z" },
                { user_email: TEST_EMAIL, amount: 18, status: "success", type: "earning", created_at: "2026-12-25T05:05:00.000Z" },
              ];
            }
            return [];
          }
        ),
      }));

      const { getMonetizationAnalytics } = await import("../monetization/monetizationAnalytics");
      const res = await getMonetizationAnalytics(TEST_EMAIL, "7D", nowMs);

      expect(ltBounds).toEqual([
        { table: "ad_impressions", col: "last_viewed_at", val: "2026-12-25T00:00:00.000Z" },
        { table: "ad_cta_clicks", col: "last_clicked_at", val: "2026-12-25T00:00:00.000Z" },
        { table: "payments", col: "created_at", val: "2026-12-25T00:00:00.000Z" },
      ]);
      // Exact disjoint sum: Dec 22 raw + Dec 25 rollup (zero Dec 25 double-count)
      expect(res.totals.totalTimeSpentSeconds).toBe(100);
      expect(res.totals.totalClicks).toBe(4);
      expect(res.totals.totalCtaClicks).toBe(3);
      expect(res.totals.totalAmountNgn).toBe(138);
    });

    it("falls back to raw scans when user_monetization_daily is empty and skips rollups on 1H/24H", async () => {
      const nowIso = new Date().toISOString();
      const queriedTables: string[] = [];

      vi.doMock("@/lib/analytics/clientMarketAnalytics", () => ({
        getClientMarketAnalytics: vi.fn(async () => ({ worthPerSecondNgn: 2 })),
      }));
      vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", () => ({
        applyCaseInsensitiveEmailFilter: (q: any) => q,
        matchesEmail: (a: string, b: string) => String(a || "").trim().toLowerCase() === b.toLowerCase(),
        round2: (n: number) => Math.round(n * 100) / 100,
        withCoalescedCache: (_k1: string, _k2: string, fn: () => Promise<any>) => fn(),
        safeBoundedQuery: vi.fn(async (_db: any, table: string) => {
          queriedTables.push(table);
          if (table === "users") {
            return [{ email: TEST_EMAIL, monetized: "true", monetization_clicks: 600, has_cancelled_monetization: false }];
          }
          if (table === "user_monetization_daily") return [];
          if (table === "ad_impressions") {
            return [{ user_email: TEST_EMAIL, view_count: 2, total_focus_seconds: 50, total_earned: 80, last_viewed_at: nowIso }];
          }
          if (table === "payments") {
            return [{ user_email: TEST_EMAIL, amount: 80, status: "success", type: "earning", created_at: nowIso }];
          }
          return [];
        }),
      }));

      const { getMonetizationAnalytics } = await import("../monetization/monetizationAnalytics");
      const res7d = await getMonetizationAnalytics(TEST_EMAIL, "7D");
      expect(queriedTables).toContain("user_monetization_daily");
      expect(queriedTables).toContain("ad_impressions");
      expect(queriedTables).toContain("ad_cta_clicks");
      expect(queriedTables).toContain("payments");
      expect(res7d.totals.totalClicks).toBe(2);
      expect(res7d.totals.totalAmountNgn).toBe(80);

      queriedTables.length = 0;
      await getMonetizationAnalytics(TEST_EMAIL, "24H");
      expect(queriedTables).not.toContain("user_monetization_daily");
      expect(queriedTables).toContain("ad_impressions");
    });
  });

  describe("Edge handleGetMonetizationAnalyticsEdge caching & rollup reads", () => {
    function makeMockEdgeDb(responder: (table: string, filters: Array<[string, ...unknown[]]>) => any) {
      const ops: Array<{ table: string; filters: Array<[string, ...unknown[]]> }> = [];
      const db = {
        rpc: vi.fn(async () => ({
          data: [{ highest_bid: 80, floor_price: 80, total_active_bids: 1 }],
          error: null,
        })),
        from: (table: string) => {
          const filters: Array<[string, ...unknown[]]> = [];
          const rec = { table, filters };
          const builder: any = {
            select: () => builder,
            eq: (c: string, v: unknown) => {
              filters.push(["eq", c, v]);
              return builder;
            },
            in: (c: string, v: unknown) => {
              filters.push(["in", c, v]);
              return builder;
            },
            gte: (c: string, v: unknown) => {
              filters.push(["gte", c, v]);
              return builder;
            },
            lt: (c: string, v: unknown) => {
              filters.push(["lt", c, v]);
              return builder;
            },
            order: (c: string, o: unknown) => {
              filters.push(["order", c, o]);
              return builder;
            },
            limit: (n: number) => {
              filters.push(["limit", n]);
              return builder;
            },
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
              ops.push(rec);
              return Promise.resolve(responder(table, filters)).then(resolve, reject);
            },
          };
          return builder;
        },
      };
      return { db, ops };
    }

    it("uses user_monetization_daily (zero raw scans), populates shared Redis cache (TTL 25s), serves warm HIT with zero DB queries, and bypasses on forceRefresh/refresh", async () => {
      const redisStore = new Map<string, string>();
      const upstashCalls: Array<Array<Array<string | number>>> = [];
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
        upstashCalls.push(cmds);
        return cmds.map((cmd) => {
          if (cmd[0] === "GET") {
            return { result: redisStore.get(String(cmd[1])) ?? null };
          }
          if (cmd[0] === "SET") {
            redisStore.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          return { result: null };
        });
      });

      const resolveUserId = vi.fn(async () => TEST_UUID);
      const mod = loadEdgeModule("supabase/functions/user-action/monetizeAnalytics.ts", {
        "../_shared/cors.ts": {
          jsonResponse: (d: unknown, status = 200) =>
            new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json" } }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline,
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 60, retryAfter: 0 })),
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: resolveUserId,
          primeUserIdCacheEdge: vi.fn(),
        },
      });

      const today = new Date();
      const todayStr = today.toISOString().slice(0, 10);
      const windowStart7d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 6))
        .toISOString()
        .slice(0, 10);
      const { db, ops } = makeMockEdgeDb((table) => {
        if (table === "users") {
          return {
            data: [{ id: TEST_UUID, email: TEST_EMAIL, monetized: "true", monetization_clicks: 700, has_cancelled_monetization: false }],
            error: null,
          };
        }
        if (table === "user_monetization_daily") {
          return {
            data: [
              {
                user_email: TEST_EMAIL,
                day_date: windowStart7d,
                time_spent_seconds: 60,
                clicks_count: 2,
                cta_clicks_count: 1,
                amount_earned_ngn: 50,
              },
              {
                user_email: TEST_EMAIL,
                day_date: todayStr,
                time_spent_seconds: 180,
                clicks_count: 6,
                cta_clicks_count: 3,
                amount_earned_ngn: 240.25,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      // 1. Cold call with mixed-case/padded email: normalizes key, skips raw scans & user_id lookup, writes Redis key w/ TTL 25
      const r1 = await mod.handleGetMonetizationAnalyticsEdge(db, `  ${TEST_EMAIL.toUpperCase()}  `, { range: "7D" });
      const j1 = await r1.json();
      expect(j1.success).toBe(true);
      expect(j1.totals.totalTimeSpentSeconds).toBe(240);
      expect(j1.totals.totalClicks).toBe(8);
      expect(j1.totals.totalCtaClicks).toBe(4);
      expect(j1.totals.totalAmountNgn).toBe(290.25);
      expect(ops.map((o) => o.table)).toContain("user_monetization_daily");
      expect(ops.map((o) => o.table)).not.toContain("ad_impressions");
      expect(ops.map((o) => o.table)).not.toContain("ad_cta_clicks");
      expect(ops.map((o) => o.table)).not.toContain("payments");
      expect(resolveUserId).not.toHaveBeenCalled();
      // Filter is by user_email (PK), NOT user_id
      const rollupOp = ops.find((o) => o.table === "user_monetization_daily")!;
      expect(rollupOp.filters.some((f) => f[0] === "eq" && f[1] === "user_email" && f[2] === TEST_EMAIL)).toBe(true);
      expect(rollupOp.filters.some((f) => f[1] === "user_id")).toBe(false);

      const expectedKey = `monetize:analytics:v1:${TEST_EMAIL}:7D`;
      expect(redisStore.has(expectedKey)).toBe(true);
      const setCall = upstashCalls.find((c) => c[0]?.[0] === "SET");
      expect(setCall?.[0]).toEqual(["SET", expectedKey, expect.any(String), "EX", 25]);

      // 2. Warm repeat call: Redis HIT returns with ZERO DB queries
      ops.length = 0;
      db.rpc.mockClear();
      const r2 = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, { range: "7D" });
      const j2 = await r2.json();
      expect(j2).toEqual(j1);
      expect(ops).toHaveLength(0);
      expect(db.rpc).not.toHaveBeenCalled();

      // 3. forceRefresh: true bypasses cache GET and queries DB fresh
      const r3 = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, {
        range: "7D",
        forceRefresh: true,
      });
      expect((await r3.json()).success).toBe(true);
      expect(ops.length).toBeGreaterThan(0);

      // 4. refresh: true also bypasses cache GET
      ops.length = 0;
      const r4 = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, {
        range: "7D",
        refresh: true,
      });
      expect((await r4.json()).success).toBe(true);
      expect(ops.length).toBeGreaterThan(0);
    });

    it("blends pre-migration raw history strictly before earliestRollupDay on Edge Day-1 transition & rejects wrong-range cached JSON", async () => {
      const today = new Date();
      const todayStr = today.toISOString().slice(0, 10);
      const priorDateIso = new Date(
        Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 2, 10, 0, 0)
      ).toISOString();
      const overlapDateIso = `${todayStr}T06:00:00.000Z`;
      const expectedLtIso = `${todayStr}T00:00:00.000Z`;

      // Seed cache with wrong-range payload -> MUST be ignored and refreshed from DB
      const upstashPipeline = vi
        .fn()
        .mockResolvedValueOnce([{ result: JSON.stringify({ success: true, range: "30D", points: [] }) }])
        .mockResolvedValue([{ result: "OK" }]);
      const resolveUserId = vi.fn(async () => TEST_UUID);

      const mod = loadEdgeModule("supabase/functions/user-action/monetizeAnalytics.ts", {
        "../_shared/cors.ts": {
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline,
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 60, retryAfter: 0 })),
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: resolveUserId,
          primeUserIdCacheEdge: vi.fn(),
        },
      });

      const { db, ops } = makeMockEdgeDb((table) => {
        if (table === "users") {
          return {
            data: [{ id: TEST_UUID, email: TEST_EMAIL, monetized: "true", monetization_clicks: 700, has_cancelled_monetization: false }],
            error: null,
          };
        }
        if (table === "user_monetization_daily") {
          return {
            data: [
              {
                user_email: TEST_EMAIL,
                day_date: todayStr,
                time_spent_seconds: 30,
                clicks_count: 1,
                cta_clicks_count: 1,
                amount_earned_ngn: 20,
              },
            ],
            error: null,
          };
        }
        if (table === "ad_impressions") {
          return {
            data: [
              { user_email: TEST_EMAIL, view_count: 2, total_focus_seconds: 50, total_earned: 80, last_viewed_at: priorDateIso },
              { user_email: TEST_EMAIL, view_count: 1, total_focus_seconds: 30, total_earned: 20, last_viewed_at: overlapDateIso },
            ],
            error: null,
          };
        }
        if (table === "ad_cta_clicks") {
          return {
            data: [
              { user_email: TEST_EMAIL, click_count: 3, last_clicked_at: priorDateIso },
              { user_email: TEST_EMAIL, click_count: 1, last_clicked_at: overlapDateIso },
            ],
            error: null,
          };
        }
        if (table === "payments") {
          return {
            data: [
              { user_email: TEST_EMAIL, amount: 85, status: "success", type: "earning", created_at: priorDateIso },
              { user_email: TEST_EMAIL, amount: 20, status: "success", type: "earning", created_at: overlapDateIso },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const r = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, { range: "7D" });
      const j = await r.json();
      expect(j.success).toBe(true);
      expect(j.range).toBe("7D");
      expect(resolveUserId).toHaveBeenCalledTimes(1);
      for (const [table, col] of [
        ["ad_impressions", "last_viewed_at"],
        ["ad_cta_clicks", "last_clicked_at"],
        ["payments", "created_at"],
      ]) {
        const op = ops.find((o) => o.table === table)!;
        expect(op.filters.some((f) => f[0] === "lt" && f[1] === col && f[2] === expectedLtIso)).toBe(true);
      }
      expect(j.totals.totalTimeSpentSeconds).toBe(80);
      expect(j.totals.totalClicks).toBe(3);
      expect(j.totals.totalCtaClicks).toBe(4);
      expect(j.totals.totalAmountNgn).toBe(105);
    });

    it("falls back gracefully when Redis is unavailable or returns malformed JSON, and skips rollups for 1H/24H", async () => {
      const upstashPipeline = vi
        .fn()
        .mockResolvedValueOnce([{ result: "{bad-json" }]) // malformed cached JSON
        .mockResolvedValue(null); // Redis outage

      const resolveUserId = vi.fn(async () => TEST_UUID);
      const mod = loadEdgeModule("supabase/functions/user-action/monetizeAnalytics.ts", {
        "../_shared/cors.ts": {
          jsonResponse: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline,
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 60, retryAfter: 0 })),
        },
        "../_shared/userIdResolver.ts": {
          resolveUserIdByEmailEdge: resolveUserId,
          primeUserIdCacheEdge: vi.fn(),
        },
      });

      const todayStr = new Date().toISOString().slice(0, 10);
      const { db, ops } = makeMockEdgeDb((table) => {
        if (table === "users") {
          return {
            data: [{ id: TEST_UUID, email: TEST_EMAIL, monetized: "false", monetization_clicks: 50, has_cancelled_monetization: false }],
            error: null,
          };
        }
        if (table === "user_monetization_daily") {
          return {
            data: [
              {
                user_email: TEST_EMAIL,
                day_date: todayStr,
                time_spent_seconds: 100,
                clicks_count: 5,
                cta_clicks_count: 1,
                amount_earned_ngn: 9999, // must NEVER leak for unmonetized user
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const r = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, { range: "30D" });
      const j = await r.json();
      expect(j.success).toBe(true);
      expect(j.isMonetized).toBe(false);
      // worthPerSecondNgn = 80 / 20 = 4; 100 * 4 * 0.492 = 196.8
      expect(j.totals.totalAmountNgn).toBe(196.8);
      expect(j.totals.totalAmountNgn).not.toBe(9999);

      // 1H skips user_monetization_daily completely
      ops.length = 0;
      const r1h = await mod.handleGetMonetizationAnalyticsEdge(db, TEST_EMAIL, { range: "1H" });
      expect((await r1h.json()).success).toBe(true);
      expect(ops.map((o) => o.table)).not.toContain("user_monetization_daily");
      expect(ops.map((o) => o.table)).toContain("ad_impressions");
    });
  });
});
