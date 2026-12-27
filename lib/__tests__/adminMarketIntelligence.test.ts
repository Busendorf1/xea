import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  aggregateAdvertiserLeaderboard,
  aggregateCategoryCirculation,
  aggregateTopListeners,
  computeAdFinancials,
  computePlatformFinancialSummary,
  dedupeCampaignRows,
  mergeAdAudienceEntries,
} from "../admin/adminMarketMetrics";

function createQueryBuilder(result: { data?: any; error?: any; count?: number | null } | (() => Promise<{ data?: any; error?: any; count?: number | null }>)) {
  const filters: Array<(row: Record<string, any>) => boolean> = [];
  let rangeSlice: [number, number] | null = null;
  let wantCount = false;
  let headOnly = false;
  let orderByCol: string | null = null;
  let orderAsc = true;

  const resolveResult = async () => {
    const raw = typeof result === "function" ? await result() : result;
    if (Array.isArray(raw?.data)) {
      let rows = filters.length > 0
        ? raw.data.filter((row: Record<string, any>) => filters.every((fn) => fn(row)))
        : [...raw.data];
      if (orderByCol) {
        const col = orderByCol;
        rows.sort((a, b) => {
          const av = Number(a?.[col] ?? 0);
          const bv = Number(b?.[col] ?? 0);
          return orderAsc ? av - bv : bv - av;
        });
      }
      const totalCount = rows.length;
      if (rangeSlice) {
        rows = rows.slice(rangeSlice[0], rangeSlice[1] + 1);
      }
      return {
        ...raw,
        data: headOnly ? null : rows,
        count: wantCount ? totalCount : raw.count,
      };
    }
    return raw;
  };
  const builder: any = {
    select: vi.fn((_cols?: string, opts?: { count?: string; head?: boolean }) => {
      if (opts?.count === "exact" || opts?.count === "estimated" || opts?.count === "planned") wantCount = true;
      if (opts?.head) headOnly = true;
      return builder;
    }),
    eq: vi.fn((col: string, val: unknown) => {
      if (col.includes("->>")) {
        const [jsonCol, key] = col.split("->>");
        filters.push((row) => row?.[jsonCol]?.[key] === val);
      } else {
        filters.push((row) => row?.[col] === val);
      }
      return builder;
    }),
    in: vi.fn((col: string, vals: unknown[]) => {
      const set = new Set(vals || []);
      filters.push((row) => set.has(row?.[col]));
      return builder;
    }),
    gt: vi.fn((col: string, val: number) => {
      filters.push((row) => Number(row?.[col] ?? 0) > val);
      return builder;
    }),
    gte: vi.fn((col: string, val: unknown) => {
      filters.push((row) => String(row?.[col] ?? "") >= String(val ?? ""));
      return builder;
    }),
    ilike: vi.fn((col: string, pattern: string) => {
      // Simulate real Postgres ILIKE semantics including backslash escapes (\_, \%, \\)
      let rx = "^";
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) {
          rx += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        } else if (ch === "%") {
          rx += ".*";
        } else if (ch === "_") {
          rx += ".";
        } else {
          rx += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        }
      }
      rx += "$";
      const re = new RegExp(rx, "i");
      filters.push((row) => re.test(String(row?.[col] || "")));
      return builder;
    }),
    or: vi.fn(() => builder),
    contains: vi.fn((col: string, objOrArr: Record<string, unknown> | unknown[]) => {
      filters.push((row) => {
        const target = row?.[col];
        if (Array.isArray(objOrArr)) {
          return Array.isArray(target) && objOrArr.every((v) => target.includes(v));
        }
        if (!target || typeof target !== "object") return false;
        return Object.entries(objOrArr || {}).every(([k, v]) => (target as Record<string, unknown>)[k] === v);
      });
      return builder;
    }),
    order: vi.fn((col?: string, opts?: { ascending?: boolean }) => {
      if (col && !orderByCol) {
        orderByCol = col;
        orderAsc = Boolean(opts?.ascending);
      }
      return builder;
    }),
    range: vi.fn((from: number, to: number) => {
      rangeSlice = [from, to];
      return builder;
    }),
    limit: vi.fn(() => builder),
    single: vi.fn(async () => {
      const res = await resolveResult();
      if (Array.isArray(res?.data)) {
        return { data: res.data[0] ?? null, error: res.data[0] ? null : { code: "PGRST116" } };
      }
      return res;
    }),
    maybeSingle: vi.fn(async () => {
      const res = await resolveResult();
      if (Array.isArray(res?.data)) {
        return { data: res.data[0] ?? null, error: null };
      }
      return res;
    }),
    then: (onFulfilled: any, onRejected: any) => resolveResult().then(onFulfilled, onRejected),
  };
  return builder;
}

describe("Admin Market & Financial Intelligence Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Pure Financial & Circulation Aggregation (adminMarketMetrics.ts)", () => {
    it("computes circulation, consumed spend, and excludes is_admin_post from paid totals", () => {
      const activeBiz = computeAdFinancials(
        {
          id: "ad-active-1",
          user_email: "biz@paayh.com",
          ad_type: "business",
          product_name: "Biz Launch",
          impressions: 1000,
          seen: 400,
          cost_per_impression: 10,
          total_cost: 10000,
          boosted_amount: 2000,
          clicks_website: 25,
          clicks_whatsapp: 5,
          is_admin_post: false,
        },
        "addsactive"
      );
      expect(activeBiz.totalBudget).toBe(12000);
      expect(activeBiz.consumedSpend).toBe(4000);
      expect(activeBiz.remainingCirculation).toBe(8000);
      expect(activeBiz.totalCtaClicks).toBe(30);
      expect(activeBiz.ctr).toBe(7.5);
      expect(activeBiz.estimatedPlatformFeeMin).toBe(720);

      const adminDirect = computeAdFinancials(
        {
          id: "ad-admin-free",
          user_email: "admin@paayh.com",
          ad_type: "government",
          impressions: 5000,
          seen: 2500,
          cost_per_impression: 15,
          total_cost: 75000,
          is_admin_post: true,
        },
        "addsactive"
      );
      expect(adminDirect.isAdminPost).toBe(true);
      expect(adminDirect.totalBudget).toBe(0);
      expect(adminDirect.consumedSpend).toBe(0);
      expect(adminDirect.remainingCirculation).toBe(0);
    });

    it("dedupes campaign rows across active and completed tables without double-counting", () => {
      const dupId = "11111111-1111-4111-8111-111111111111";
      const { active, concluded } = dedupeCampaignRows(
        [
          {
            id: dupId,
            user_email: "adv@paayh.com",
            ad_type: "product_sales",
            impressions: 100,
            seen: 100,
            cost_per_impression: 20,
            total_cost: 2000,
            completed_at: "2026-12-01T10:00:00.000Z",
          },
        ],
        [
          {
            id: dupId,
            user_email: "adv@paayh.com",
            ad_type: "product_sales",
            impressions: 100,
            seen: 100,
            cost_per_impression: 20,
            total_cost: 2000,
          },
          {
            id: "22222222-2222-4222-8222-222222222222",
            user_email: "adv@paayh.com",
            ad_type: "politics",
            impressions: 200,
            seen: 200,
            cost_per_impression: 30,
            total_cost: 6000,
          },
        ],
        []
      );

      expect(active).toHaveLength(0);
      expect(concluded).toHaveLength(2);
      expect(concluded.reduce((sum, a) => sum + a.totalBudget, 0)).toBe(8000);
    });

    it("aggregates category circulation, advertiser leaderboard, and platform summary consistently", () => {
      const { active, concluded } = dedupeCampaignRows(
        [
          {
            id: "a1",
            user_email: "alpha@brand.com",
            ad_type: "business",
            impressions: 100,
            seen: 50,
            cost_per_impression: 100,
            total_cost: 10000,
          },
          {
            id: "a2",
            user_email: "beta@artist.com",
            ad_type: "creator",
            impressions: 50,
            seen: 10,
            cost_per_impression: 100,
            total_cost: 5000,
          },
        ],
        [
          {
            id: "c1",
            user_email: "alpha@brand.com",
            ad_type: "business",
            impressions: 100,
            seen: 100,
            cost_per_impression: 50,
            total_cost: 5000,
          },
        ]
      );

      const categories = aggregateCategoryCirculation(active, concluded, [], [
        { id: "hl1", total_cost: 2500, impression_count: 120, clicks: 12 },
      ]);
      const bizCat = categories.find((c) => c.category === "business");
      const hlCat = categories.find((c) => c.isHighlightRow === true);
      expect(bizCat?.inCirculation).toBe(5000);
      expect(bizCat?.beingSpentCommitted).toBe(10000);
      expect(bizCat?.spentSoFar).toBe(10000);
      expect(hlCat?.spentSoFar).toBe(2500);

      const advertisers = aggregateAdvertiserLeaderboard(active, concluded, {
        "alpha@brand.com": { email: "alpha@brand.com", firstName: "Alpha", lastName: "Brand", username: "alphabrand", monetized: true },
        "beta@artist.com": { email: "beta@artist.com", firstName: "Beta", lastName: "Artist", username: "betaart", monetized: false },
      });
      expect(advertisers[0].userEmail).toBe("alpha@brand.com");
      expect(advertisers[0].totalSpend).toBe(15000);
      expect(advertisers[0].activeRemainingCirculation).toBe(5000);
      expect(advertisers[0].isCurrentlyRunning).toBe(true);

      const summary = computePlatformFinancialSummary({
        activeAds: active,
        concludedAds: concluded,
        pendingAds: [],
        activeHighlights: [{ id: "hl1", total_cost: 2500, impression_count: 120 }],
        advertisers,
        totalEarningsCredited: 7500,
        earningsCreditedToday: 800,
        earningsCredited7d: 3200,
        earningsCredited30d: 7500,
        totalPaidOutWithdrawals: 4000,
        yetToBePaidOutPendingWithdrawals: 1000,
        yetToBePaidOutWalletBalances: 2500,
      });

      expect(summary.inCirculationTotal).toBe(9000);
      expect(summary.beingSpentCommitted).toBe(15000);
      expect(summary.beingSpentConsumed).toBe(6000);
      expect(summary.spentSoFarDelivered).toBe(11000);
      expect(summary.highlightsSpend).toBe(2500);
      expect(summary.platformEarnedRealized).toBe(3500);
      expect(summary.platformTotalEarnedIncludingHighlights).toBe(6000);
      expect(summary.platformEarningAccruingMinFee).toBe(1620);
      expect(summary.totalPaidOutWithdrawals).toBe(4000);
      expect(summary.totalUnpaidLiability).toBe(3500);
    });

    it("merges per-ad audience (saw, clicked, time spent, earned) and top listeners", () => {
      const audience = mergeAdAudienceEntries({
        impressions: [
          {
            user_email: "earner1@paayh.com",
            view_count: 3,
            total_focus_seconds: 95,
            total_earned: 420,
            last_viewed_at: "2026-12-05T10:00:00.000Z",
          },
          {
            user_email: "viewer2@paayh.com",
            view_count: 2,
            total_focus_seconds: 32,
            total_earned: 0,
            last_viewed_at: "2026-12-05T09:00:00.000Z",
          },
        ],
        ctaClicks: [
          { user_email: "viewer2@paayh.com", click_type: "whatsapp", click_count: 2, last_clicked_at: "2026-12-05T09:05:00.000Z" },
        ],
        pollVotes: [{ user_email: "earner1@paayh.com", option_index: 1, created_at: "2026-12-05T09:30:00.000Z" }],
        earnPayments: [
          { user_email: "earner1@paayh.com", amount: 420, created_at: "2026-12-05T10:00:00.000Z", metadata: { focus_duration_seconds: 95 } },
        ],
        profilesMap: {
          "earner1@paayh.com": { email: "earner1@paayh.com", firstName: "Ada", lastName: "Earner", username: "ada", monetized: true },
          "viewer2@paayh.com": { email: "viewer2@paayh.com", firstName: "Bola", lastName: "Clicker", username: "bola", monetized: false },
        },
        ctaPerUserTrackingActive: true,
      });

      expect(audience.summary.uniqueViewers).toBe(2);
      expect(audience.summary.uniqueClickers).toBe(2);
      expect(audience.topEarners[0].userEmail).toBe("earner1@paayh.com");
      expect(audience.topEarners[0].votedPoll).toBe(true);
      const bolaClicker = audience.clickers.find((c) => c.userEmail === "viewer2@paayh.com");
      expect(bolaClicker?.clickChannels).toEqual([{ clickType: "whatsapp", count: 2 }]);

      const listeners = aggregateTopListeners({
        impressions: [
          { user_email: "earner1@paayh.com", view_count: 4, total_focus_seconds: 120, total_earned: 420 },
          { user_email: "viewer2@paayh.com", view_count: 2, total_focus_seconds: 32, total_earned: 0 },
        ],
        ctaClicks: [{ user_email: "viewer2@paayh.com", click_count: 3 }],
        earnPayments: [{ user_email: "earner1@paayh.com", amount: 420, metadata: { focus_duration_seconds: 120 } }],
        profilesMap: {
          "earner1@paayh.com": { email: "earner1@paayh.com", firstName: "Ada", lastName: "Earner", username: "ada", monetized: true },
          "viewer2@paayh.com": { email: "viewer2@paayh.com", firstName: "Bola", lastName: "Clicker", username: "bola", monetized: false },
        },
      });
      expect(listeners[0].userEmail).toBe("earner1@paayh.com");
      expect(listeners[0].totalEarned).toBe(420);
      expect(listeners[1].totalClicks).toBe(3);
    });
  });

  describe("2. API Routes: /api/admin/market-intelligence & /api/admin/ad-details", () => {
    it("GET /api/admin/market-intelligence returns 403 for non-admin and reconciled payload for admin", async () => {
      let isAdmin = false;

      const tables: Record<string, any[]> = {
        addsactive: [
          {
            id: "11111111-1111-4111-8111-111111111101",
            user_email: "adv@paayh.com",
            ad_type: "business",
            product_name: "Promo X",
            impressions: 100,
            seen: 25,
            cost_per_impression: 40,
            total_cost: 4000,
            clicks_link: 10,
            created_at: "2026-12-04T10:00:00.000Z",
          },
        ],
        completed_ads: [
          {
            id: "11111111-1111-4111-8111-111111111102",
            user_email: "adv@paayh.com",
            ad_type: "government",
            product_name: "Civic Info",
            impressions: 50,
            seen: 50,
            cost_per_impression: 20,
            total_cost: 1000,
            completed_at: "2026-12-03T10:00:00.000Z",
          },
        ],
        addscompleted: [],
        adds: [],
        newsactive: [],
        payments: [
          { user_email: "listener@paayh.com", type: "earning", status: "success", amount: 600, created_at: new Date().toISOString() },
          { user_email: "listener@paayh.com", type: "withdrawal", status: "success", amount: 300, created_at: new Date().toISOString() },
          { user_email: "listener@paayh.com", type: "withdrawal", status: "pending", amount: 150, created_at: new Date().toISOString() },
        ],
        users: [
          { email: "adv@paayh.com", firstName: "Advertiser", lastName: "One", username: "adv1", balance: 0, monetized: true },
          { email: "listener@paayh.com", firstName: "Listener", lastName: "One", username: "list1", balance: 150, monetized: true },
        ],
        ad_impressions: [
          { user_email: "listener@paayh.com", ad_id: "11111111-1111-4111-8111-111111111101", view_count: 2, total_focus_seconds: 50, total_earned: 600 },
        ],
        ad_cta_clicks: [{ user_email: "listener@paayh.com", ad_id: "11111111-1111-4111-8111-111111111101", click_type: "website", click_count: 1 }],
        platform_treasury: [{ balance: 4500 }],
      };

      const mockDb = {
        from: vi.fn((table: string) => createQueryBuilder({ data: tables[table] || [], error: null })),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => (isAdmin ? { email: "admin@paayh.com" } : null)),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK"), setex: vi.fn(async () => "OK") },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: vi.fn((p: any) => p),
        isEncryptedFieldValue: vi.fn(() => false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/admin/market-intelligence/route");

      const unauthRes = await GET(new NextRequest("http://localhost/api/admin/market-intelligence"));
      expect(unauthRes.status).toBe(403);

      isAdmin = true;
      const authRes = await GET(new NextRequest("http://localhost/api/admin/market-intelligence?fresh=true"));
      expect(authRes.status).toBe(200);
      const body = await authRes.json();

      expect(body.summary.inCirculationTotal).toBe(3000);
      expect(body.summary.beingSpentConsumed).toBe(1000);
      expect(body.summary.spentSoFarDelivered).toBe(2000);
      expect(body.summary.totalPaidOutWithdrawals).toBe(300);
      expect(body.summary.totalUnpaidLiability).toBe(300);
      expect(body.advertisers[0].userEmail).toBe("adv@paayh.com");
      expect(body.topListeners[0].userEmail).toBe("listener@paayh.com");
    });

    it("GET /api/admin/ad-details?includeAudience=true falls back gracefully if ad_cta_clicks is missing", async () => {
      const adId = "11111111-1111-4111-8111-111111111199";
      const adRow = {
        id: adId,
        user_email: "adv@paayh.com",
        ad_type: "business",
        product_name: "Fallback Test Ad",
        impressions: 100,
        seen: 20,
        cost_per_impression: 50,
        total_cost: 5000,
        clicks_link: 4,
      };

      const mockDb = {
        from: vi.fn((table: string) => {
          if (table === "addsactive") return createQueryBuilder({ data: adRow, error: null });
          if (table === "ad_impressions") {
            return createQueryBuilder({
              data: [{ ad_id: adId, user_email: "u1@paayh.com", view_count: 2, total_focus_seconds: 40, total_earned: 80 }],
              error: null,
            });
          }
          if (table === "ad_cta_clicks") {
            return createQueryBuilder(async () => {
              throw new Error('relation "public.ad_cta_clicks" does not exist');
            });
          }
          if (table === "ad_poll_votes") return createQueryBuilder({ data: [], error: null });
          if (table === "payments") {
            return createQueryBuilder({
              data: [{ user_email: "u1@paayh.com", type: "earning", status: "success", amount: 80, metadata: { ad_id: adId }, created_at: "2026-12-05T10:00:00.000Z" }],
              error: null,
            });
          }
          if (table === "users") {
            return createQueryBuilder({
              data: [{ email: "u1@paayh.com", firstName: "User", lastName: "One", username: "u1", monetized: true }],
              error: null,
            });
          }
          return createQueryBuilder({ data: [], error: null });
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", () => ({
        normalizeAdminAdRecord: vi.fn((ad: any) => ad),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: vi.fn((p: any) => p),
        isEncryptedFieldValue: vi.fn(() => false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/admin/ad-details/route");
      const res = await GET(new NextRequest(`http://localhost/api/admin/ad-details?id=${adId}&includeAudience=true`));
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.ad.id).toBe(adId);
      expect(data.financials.totalBudget).toBe(5000);
      expect(data.audience.summary.ctaPerUserTrackingActive).toBe(false);
      expect(data.audience.viewers).toHaveLength(1);
      expect(data.audience.topEarners[0].userEmail).toBe("u1@paayh.com");
      expect(data.audience.topTimeSpent[0].focusSeconds).toBe(40);
    });
  });

  describe("3. 500M+ Scale: Redis Telemetry Write-Behind Buffer & Batch Flush", () => {
    it("buffers CTA clicks & impression telemetry in Redis and flushes via bulk UNNEST RPCs", async () => {
      const adId = "11111111-1111-4111-8111-111111111155";
      const hashes: Record<string, Record<string, string>> = {};
      const rpcCalls: Array<{ fn: string; args: Record<string, any> }> = [];

      const mockRedis = {
        status: "ready",
        hincrby: vi.fn(async (key: string, field: string, inc: number) => {
          hashes[key] = hashes[key] || {};
          hashes[key][field] = String((Number(hashes[key][field] || 0) || 0) + inc);
          return Number(hashes[key][field]);
        }),
        pipeline: vi.fn(() => {
          const ops: Array<() => void> = [];
          const p: any = {
            hincrby: vi.fn((key: string, field: string, inc: number) => {
              ops.push(() => {
                hashes[key] = hashes[key] || {};
                hashes[key][field] = String((Number(hashes[key][field] || 0) || 0) + inc);
              });
              return p;
            }),
            hincrbyfloat: vi.fn((key: string, field: string, inc: number) => {
              ops.push(() => {
                hashes[key] = hashes[key] || {};
                hashes[key][field] = String((Number(hashes[key][field] || 0) || 0) + inc);
              });
              return p;
            }),
            exec: vi.fn(async () => {
              for (const op of ops) op();
              return [];
            }),
          };
          return p;
        }),
        scan: vi.fn(async () => ["0", []]),
        eval: vi.fn(async (script: string, _numKeys: number, key1: string, key2: string) => {
          if (script.includes("RENAME")) {
            const cur = hashes[key1];
            if (!cur || Object.keys(cur).length === 0) return [];
            hashes[key2] = { ...cur };
            delete hashes[key1];
            const flat: string[] = [];
            for (const [k, v] of Object.entries(hashes[key2])) {
              flat.push(k, v);
            }
            return flat;
          }
          return true;
        }),
        hdel: vi.fn(async (key: string, ...fields: string[]) => {
          for (const f of fields) delete hashes[key]?.[f];
          return fields.length;
        }),
        del: vi.fn(async (key: string) => {
          delete hashes[key];
          return 1;
        }),
      };

      const mockSupabase = {
        rpc: vi.fn(async (fn: string, args: Record<string, any>) => {
          rpcCalls.push({ fn, args });
          return { data: 1, error: null };
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => true),
        isRedisDegradedOrCooldown: vi.fn(() => false),
        default: mockRedis,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockSupabase,
      }));

      const {
        bufferAdCtaClick,
        bufferAdImpressionTelemetry,
        flushMarketTelemetryBuffersToDB,
      } = await import("../admin/marketTelemetryBuffer");

      await bufferAdCtaClick(adId, "user1@paayh.com", "whatsapp");
      await bufferAdCtaClick(adId, "user1@paayh.com", "whatsapp");
      await bufferAdImpressionTelemetry(adId, "user1@paayh.com", 28, 35.5, 1);

      expect(hashes["buffer:{admin_ad_cta_clicks}"]?.[`${adId}|user1@paayh.com|whatsapp`]).toBe("2");
      expect(hashes["buffer:{admin_imp_focus}"]?.[`${adId}|user1@paayh.com`]).toBe("28");

      const flushed = await flushMarketTelemetryBuffersToDB();
      expect(flushed.flushedCtaClicks).toBe(2);
      expect(flushed.flushedImpressions).toBe(1);

      const clickFlushCall = rpcCalls.find((c) => c.fn === "flush_ad_cta_clicks_batch");
      expect(clickFlushCall?.args.p_deltas).toEqual([2]);
      const impFlushCall = rpcCalls.find((c) => c.fn === "flush_ad_impression_telemetry_batch");
      expect(impFlushCall?.args.p_focus_deltas).toEqual([28]);
      expect(impFlushCall?.args.p_earned_deltas).toEqual([35.5]);
    });

    it("falls back to direct telemetry RPCs when Redis is unavailable", async () => {
      const adId = "11111111-1111-4111-8111-111111111166";
      const rpcCalls: Array<{ fn: string; args: Record<string, any> }> = [];

      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        isRedisDegradedOrCooldown: vi.fn(() => true),
        default: null,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string, args: Record<string, any>) => {
            rpcCalls.push({ fn, args });
            return { data: null, error: null };
          }),
        },
      }));

      const { bufferAdCtaClick, bufferAdImpressionTelemetry } = await import(
        "../admin/marketTelemetryBuffer"
      );

      await bufferAdCtaClick(adId, "u2@paayh.com", "website");
      await bufferAdImpressionTelemetry(adId, "u2@paayh.com", 16, 0, 1);

      expect(rpcCalls.some((c) => c.fn === "record_ad_cta_click_atomic")).toBe(true);
      expect(rpcCalls.some((c) => c.fn === "record_ad_impression_telemetry")).toBe(true);
    });
  });

  describe("4. 500M+ Scale: O(1) Rollup Views & Lazy Paginated Audience APIs", () => {
    it("serves ?view=summary, ?view=advertisers, ?view=advertiser_ads, ?view=campaigns & ?view=listeners from rollup tables", async () => {
      const adId = "11111111-1111-4111-8111-111111111177";
      const nowIso = new Date().toISOString();

      const tables: Record<string, any[]> = {
        admin_market_summary_rollup: [
          {
            id: 1,
            in_circulation_total: 12000,
            being_spent_committed: 20000,
            being_spent_consumed: 8000,
            pending_approval_budget: 1500,
            concluded_ads_spend: 5000,
            highlights_spend: 1200,
            highlights_payment_revenue: 1200,
            total_earnings_credited: 9000,
            earnings_credited_today: 850,
            earnings_credited_7d: 4000,
            earnings_credited_30d: 9000,
            total_paid_out_withdrawals: 6000,
            yet_to_be_paid_out_pending_withdrawals: 500,
            yet_to_be_paid_out_wallet_balances: 2500,
            forfeited_absorbed: 300,
            treasury_balance: 5500,
            active_ads_count: 2,
            concluded_ads_count: 1,
            pending_ads_count: 1,
            active_highlights_count: 1,
            total_advertisers_count: 2,
            active_advertisers_count: 1,
            updated_at: nowIso,
          },
        ],
        admin_category_circulation_rollup: [
          {
            category: "business",
            label: "Business",
            is_highlight_row: false,
            active_ads_count: 2,
            concluded_ads_count: 1,
            pending_ads_count: 1,
            in_circulation: 12000,
            being_spent_committed: 20000,
            being_spent_consumed: 8000,
            spent_so_far: 13000,
            total_views: 500,
            total_cta_clicks: 25,
            avg_cpi: 40,
          },
        ],
        admin_advertiser_rollup: [
          {
            user_email: "topadv@paayh.com",
            active_spend_committed: 20000,
            active_spend_consumed: 8000,
            active_remaining_circulation: 12000,
            concluded_spend: 5000,
            total_spend: 25000,
            active_ads_count: 2,
            concluded_ads_count: 1,
            total_ads_count: 3,
            is_currently_running: true,
            total_views: 500,
            total_cta_clicks: 25,
            categories: ["business"],
          },
        ],
        admin_listener_rollup: [
          {
            user_email: "listener1@paayh.com",
            total_earned: 4500,
            total_focus_seconds: 960,
            total_views: 42,
            total_clicks: 7,
            last_active_at: nowIso,
          },
        ],
        addsactive: [
          {
            id: adId,
            user_email: "topadv@paayh.com",
            ad_type: "business",
            product_name: "Enterprise Launch",
            impressions: 500,
            seen: 200,
            cost_per_impression: 40,
            total_cost: 20000,
            is_admin_post: false,
            created_at: nowIso,
          },
        ],
        completed_ads: [],
        users: [
          {
            email: "topadv@paayh.com",
            firstName: "Top",
            lastName: "Brand",
            username: "topbrand",
            monetized: true,
          },
          {
            email: "listener1@paayh.com",
            firstName: "Star",
            lastName: "Listener",
            username: "star1",
            monetized: true,
            balance: 1800,
            withdrawal: 2700,
            atw_tier: "ATW3",
          },
        ],
      };

      const mockDb = {
        from: vi.fn((table: string) => createQueryBuilder({ data: tables[table] || [], error: null })),
        rpc: vi.fn(async () => ({ data: null, error: null })),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK") },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: vi.fn((p: any) => p),
        isEncryptedFieldValue: vi.fn(() => false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/admin/market-intelligence/route");

      const sumRes = await GET(new NextRequest("http://localhost/api/admin/market-intelligence?view=summary"));
      expect(sumRes.status).toBe(200);
      const sumData = await sumRes.json();
      expect(sumData.mode).toBe("rollup");
      expect(sumData.summary.inCirculationTotal).toBe(12000);
      expect(sumData.summary.platformTotalEarnedIncludingHighlights).toBe(5500);
      expect(sumData.advertisers).toBeUndefined();

      const advRes = await GET(
        new NextRequest("http://localhost/api/admin/market-intelligence?view=advertisers&page=1&limit=25&status=running")
      );
      expect(advRes.status).toBe(200);
      const advData = await advRes.json();
      expect(advData.mode).toBe("rollup");
      expect(advData.total).toBe(1);
      expect(advData.items[0].userEmail).toBe("topadv@paayh.com");
      expect(advData.items[0].ads).toEqual([]);

      const expandRes = await GET(
        new NextRequest("http://localhost/api/admin/market-intelligence?view=advertiser_ads&email=topadv@paayh.com")
      );
      expect(expandRes.status).toBe(200);
      const expandData = await expandRes.json();
      expect(expandData.items).toHaveLength(1);
      expect(expandData.items[0].id).toBe(adId);

      const campRes = await GET(
        new NextRequest("http://localhost/api/admin/market-intelligence?view=campaigns&page=1&limit=25&status=active")
      );
      expect(campRes.status).toBe(200);
      const campData = await campRes.json();
      expect(campData.items).toHaveLength(1);
      expect(campData.items[0].id).toBe(adId);

      const listRes = await GET(
        new NextRequest("http://localhost/api/admin/market-intelligence?view=listeners&page=1&limit=25&sort=earned")
      );
      expect(listRes.status).toBe(200);
      const listData = await listRes.json();
      expect(listData.mode).toBe("rollup");
      expect(listData.items[0].userEmail).toBe("listener1@paayh.com");
      expect(listData.items[0].totalEarned).toBe(4500);
    });

    it("serves GET /api/admin/ad-details?includeAudience=true&audienceTab=earners&page=1&limit=25 with paginated slice", async () => {
      const adId = "11111111-1111-4111-8111-111111111188";
      const adRow = {
        id: adId,
        user_email: "adv@paayh.com",
        ad_type: "business",
        product_name: "Paginated Modal Test",
        impressions: 500,
        seen: 200,
        cost_per_impression: 20,
        total_cost: 10000,
      };

      const mockDb = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "get_ad_audience_summary") {
            return {
              data: {
                uniqueViewers: 50,
                uniqueClickers: 12,
                uniqueEarners: 40,
                totalViews: 200,
                totalCtaClicksLogged: 15,
                totalFocusSeconds: 1800,
                avgFocusSecondsPerViewer: 36,
                totalPaidToEarners: 2500,
                ctaPerUserTrackingActive: true,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          if (table === "addsactive") return createQueryBuilder({ data: adRow, error: null });
          if (table === "ad_impressions") {
            return createQueryBuilder({
              data: [
                { ad_id: adId, user_email: "e1@paayh.com", view_count: 3, total_focus_seconds: 90, total_earned: 250 },
                { ad_id: adId, user_email: "e2@paayh.com", view_count: 1, total_focus_seconds: 25, total_earned: 100 },
              ],
              error: null,
            });
          }
          if (table === "ad_cta_clicks" || table === "ad_poll_votes") {
            return createQueryBuilder({ data: [], error: null });
          }
          if (table === "users") {
            return createQueryBuilder({
              data: [
                { email: "e1@paayh.com", firstName: "Top", lastName: "Earner", username: "tope", monetized: true },
                { email: "e2@paayh.com", firstName: "Second", lastName: "Earner", username: "sece", monetized: true },
              ],
              error: null,
            });
          }
          return createQueryBuilder({ data: [], error: null });
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", () => ({
        normalizeAdminAdRecord: vi.fn((ad: any) => ad),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: vi.fn((p: any) => p),
        isEncryptedFieldValue: vi.fn(() => false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/admin/ad-details/route");
      const res = await GET(
        new NextRequest(`http://localhost/api/admin/ad-details?id=${adId}&includeAudience=true&audienceTab=earners&page=1&limit=1`)
      );
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.audience.summary.uniqueViewers).toBe(50);
      expect(data.audiencePage.tab).toBe("earners");
      expect(data.audiencePage.total).toBe(2);
      expect(data.audiencePage.hasMore).toBe(true);
      expect(data.audiencePage.items).toHaveLength(1);
      expect(data.audiencePage.items[0].userEmail).toBe("e1@paayh.com");
    });
  });

  describe("5. Decontainerized Admin UI Contracts & Modal Layering Regression Guards", () => {
    const readAdminFile = (file: string) =>
      fs.readFileSync(path.join(process.cwd(), "components/AdminDashboardClient", file), "utf8");

    it("mounts AdminAdIntelligenceModal before AdminDashboardModals without a higher z-index so clicking a user opens User Suite on top", () => {
      const pageSrc = readAdminFile("page.tsx");
      const modalSrc = readAdminFile("AdminAdIntelligenceModal.tsx");

      const adModalIdx = pageSrc.indexOf("<AdminAdIntelligenceModal");
      const dashModalsIdx = pageSrc.indexOf("<AdminDashboardModals");
      expect(adModalIdx).toBeGreaterThan(-1);
      expect(dashModalsIdx).toBeGreaterThan(adModalIdx);
      expect(pageSrc).toContain("suppressEscape={Boolean(s.selectedUser)}");
      expect(modalSrc).not.toContain("zIndex: 1120");
    });

    it("guards AbortController cleanup, avoids loading flicker & DB jargon in AdminAdIntelligenceModal", () => {
      const modalSrc = readAdminFile("AdminAdIntelligenceModal.tsx");
      expect(modalSrc).toContain("if (!controller.signal.aborted)");
      expect(modalSrc).toContain('if (status === "pending") return "Pending Approval"');
      expect(modalSrc).not.toContain("({sourceTable})");
      expect(modalSrc).not.toContain("telemetry migration");
    });

    it("prevents globals.css pill border-radius leak on editorial underline tabs & sub-list rows and uses WCAG AA positive color tokens", () => {
      const cssSrc = readAdminFile("page.module.css");
      const tabBlock = cssSrc.slice(cssSrc.indexOf(".edTabItem {"), cssSrc.indexOf(".edTabItem:hover"));
      expect(tabBlock).toContain("border-radius: 0;");

      const subListBlock = cssSrc.slice(
        cssSrc.indexOf(".edSubListItem {"),
        cssSrc.indexOf(".edSubListItem:last-child")
      );
      expect(subListBlock).toContain("border-radius: 0;");

      expect(cssSrc).toContain("--ed-positive: #047857;");
      expect(cssSrc).toContain("--ed-positive: #34d399;");
      expect(cssSrc).toContain(".edRunRateGrid");
      expect(cssSrc).toContain(".edTfootRow");
      expect(cssSrc).toContain(".edSelect option");
    });

    it("keeps Advertiser and Campaign category filters independent and surfaces advertiser expand error retry in AdminMarketIntelligenceTab", () => {
      const tabSrc = readAdminFile("AdminMarketIntelligenceTab.tsx");
      expect(tabSrc).toContain("advertiserCategory");
      expect(tabSrc).toContain("campaignCategory");
      expect(tabSrc).toContain("advertiserAdsErrorMap");
      expect(tabSrc).toContain("if (trimmed === debouncedSearch) return;");
      expect(tabSrc).toContain("<tfoot>");
    });
  });

  describe("6. Part A Financial Clarity & Part B Behavioral Targeting", () => {
    it("computes Platform GDP, Highlights lifecycle, 13.5%/1.5%/Agent/Unmonetized pools, Worth of Attention, and filters unmonetized listeners", async () => {
      const { active, concluded } = dedupeCampaignRows(
        [
          {
            id: "gdp-a1",
            user_email: "brand@paayh.com",
            ad_type: "product_sales",
            impressions: 100,
            seen: 50,
            cost_per_impression: 100,
            total_cost: 10000,
            boosted_amount: 2000,
          },
        ],
        [
          {
            id: "gdp-c1",
            user_email: "brand@paayh.com",
            ad_type: "business",
            impressions: 100,
            seen: 100,
            cost_per_impression: 50,
            total_cost: 5000,
            boosted_amount: 1000,
          },
        ]
      );

      const summary = computePlatformFinancialSummary({
        activeAds: active,
        concludedAds: concluded,
        pendingAds: [
          {
            id: "gdp-p1",
            user_email: "pending@paayh.com",
            ad_type: "business",
            impressions: 100,
            seen: 0,
            cost_per_impression: 30,
            total_cost: 3000,
          },
        ],
        activeHighlights: [{ id: "hl-act", total_cost: 4000, boosted_amount: 500, impression_count: 100 }],
        pendingHighlights: [{ id: "hl-pend", total_cost: 1500 }],
        highlightsPaymentRevenue: 7250,
        advertisers: [],
        totalEarningsCredited: 6000,
        earningsCreditedToday: 500,
        earningsCredited7d: 2000,
        earningsCredited30d: 6000,
        agentFollowerPoolEarned: 350,
        unmonetizedPlatformEarned: 1200,
        unmonetizedViewsCount: 24,
        totalAttentionSeconds: 4800,
        totalPaidOutWithdrawals: 2500,
        yetToBePaidOutPendingWithdrawals: 500,
        yetToBePaidOutWalletBalances: 3000,
      });

      expect(summary.adsBoostedSpend).toBe(3000);
      expect(summary.activeHighlightsSpend).toBe(4500);
      expect(summary.pendingHighlightsBudget).toBe(1500);
      expect(summary.concludedHighlightsSpend).toBe(2750);
      expect(summary.highlightsBoostedSpend).toBe(500);
      expect(summary.totalHighlightsVolume).toBe(8750);
      expect(summary.totalAdsVolume).toBe(21000);
      expect(summary.platformGdpTotal).toBe(29750);
      expect(summary.netCompanyAdFee13_5Pct).toBeCloseTo(1782, 2);
      expect(summary.affiliatePool1_5Pct).toBeCloseTo(198, 2);
      expect(summary.agentFollowerPoolEarned).toBe(350);
      expect(summary.unmonetizedPlatformEarned).toBe(1200);
      expect(summary.unmonetizedViewsCount).toBe(24);
      expect(summary.totalWorthOfAttention).toBe(25250);
      expect(summary.totalAttentionSeconds).toBe(4800);
      expect(summary.avgWorthPerAttentionMinute).toBeCloseTo(18250 / 80, 2);

      // Test ?view=listeners&monetized=unmonetized filtering
      const tables: Record<string, any[]> = {
        admin_market_summary_rollup: [
          { id: 1, refreshed_at: new Date().toISOString() },
        ],
        admin_listener_rollup: [
          {
            user_email: "mon@paayh.com",
            total_earned: 800,
            total_views: 40,
            total_clicks: 5,
            buy_clicks: 2,
            total_focus_seconds: 240,
            is_monetized: true,
            platform_retained_revenue: 0,
            last_active_at: "2026-12-05T10:00:00.000Z",
          },
          {
            user_email: "unmon@paayh.com",
            total_earned: 0,
            total_views: 15,
            total_clicks: 4,
            buy_clicks: 1,
            total_focus_seconds: 180,
            is_monetized: false,
            platform_retained_revenue: 750,
            last_active_at: "2026-12-05T11:00:00.000Z",
          },
        ],
        users: [
          { email: "mon@paayh.com", firstName: "Mon", lastName: "User", username: "mon", monetized: true, balance: 800 },
          { email: "unmon@paayh.com", firstName: "Free", lastName: "Viewer", username: "freev", monetized: false, balance: 0 },
        ],
      };

      const mockDb = {
        from: vi.fn((table: string) => createQueryBuilder({ data: tables[table] || [], error: null })),
      };
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK"), setex: vi.fn(async () => "OK") },
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: vi.fn((p: any) => p),
        isEncryptedFieldValue: vi.fn(() => false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/admin/market-intelligence/route");
      const res = await GET(
        new NextRequest("http://localhost/api/admin/market-intelligence?view=listeners&monetized=unmonetized&sort=platform_earned&fresh=true")
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.items).toHaveLength(1);
      expect(data.items[0].userEmail).toBe("unmon@paayh.com");
      expect(data.items[0].platformRetainedRevenue).toBe(750);
      expect(data.items[0].buyClicks).toBe(1);
      expect(data.items[0].isMonetized).toBe(false);
    });

    it("evaluates behavioral segments cleanly and broadcasts O(1) single-row notifications for buy_clickers & custom_emails", async () => {
      const {
        parseTargetEmailsInput,
        sanitizeBehavioralSegments,
        matchesBehavioralTargeting,
      } = await import("../targeting/behavioralSegments");

      expect(parseTargetEmailsInput("Alice@Example.com, invalid, bob@test.org\nalice@example.com")).toEqual([
        "alice@example.com",
        "bob@test.org",
      ]);
      expect(sanitizeBehavioralSegments(["buy_clickers", "UNKNOWN", "advertisers_top"])).toEqual([
        "buy_clickers",
        "advertisers_top",
      ]);

      const nowMs = Date.now();
      const buyerSnap = {
        email: "buyer@paayh.com",
        isMonetized: true,
        totalEarned: 650,
        totalFocusSeconds: 420,
        totalViews: 25,
        totalClicks: 6,
        buyClicks: 2,
        lastActiveAtMs: nowMs - 3600_000,
        isAdvertiser: true,
        isRunningAdvertiser: true,
        advertiserTotalSpend: 15000,
      };
      const coldSnap = {
        email: "cold@paayh.com",
        isMonetized: false,
        totalEarned: 0,
        totalFocusSeconds: 30,
        totalViews: 2,
        totalClicks: 0,
        buyClicks: 0,
        lastActiveAtMs: 0,
        isAdvertiser: false,
        isRunningAdvertiser: false,
        advertiserTotalSpend: 0,
      };

      expect(
        matchesBehavioralTargeting({
          segments: ["buy_clickers"],
          viewerEmail: "buyer@paayh.com",
          isMonetized: true,
          snapshot: buyerSnap,
          nowMs,
        })
      ).toBe(true);
      expect(
        matchesBehavioralTargeting({
          segments: ["buy_clickers"],
          viewerEmail: "cold@paayh.com",
          isMonetized: false,
          snapshot: coldSnap,
          nowMs,
        })
      ).toBe(false);
      expect(
        matchesBehavioralTargeting({
          segments: ["advertisers_running"],
          targetEmails: ["cold@paayh.com"],
          viewerEmail: "cold@paayh.com",
          isMonetized: false,
          snapshot: coldSnap,
          nowMs,
        })
      ).toBe(true);

      // Verify POST /api/admin/notifications/send writes 1 row to global_announcements for buy_clickers and custom_emails
      vi.resetModules();
      const insertedGlobals: any[] = [];
      const mockNotifDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          insert: vi.fn(async (row: any) => {
            if (table === "global_announcements") insertedGlobals.push(row);
            return { error: null };
          }),
        })),
      };
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockNotifDb,
        supabaseReadOnly: mockNotifDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateGlobalAnnouncementsCaches: vi.fn(async () => {}),
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/admin/notifications/send/route");

      const segRes = await POST(
        new NextRequest("http://localhost/api/admin/notifications/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: "buy_clickers",
            title: "Flash Marketplace Offer",
            message: "Special discount for high-intent buyers on Paayh.",
          }),
        })
      );
      expect(segRes.status).toBe(200);
      const segJson = await segRes.json();
      expect(segJson.rowsWritten).toBe(1);
      expect(segJson.deliveryMode).toBe("global_single_row_broadcast");
      expect(insertedGlobals[0].target).toBe("buy_clickers");

      const listRes = await POST(
        new NextRequest("http://localhost/api/admin/notifications/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: "custom_emails",
            targetEmails: "vip1@brand.com, vip2@brand.com",
            title: "Partner Advertiser Invite",
            message: "Check out new campaign slots available for top advertisers.",
          }),
        })
      );
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.rowsWritten).toBe(1);
      expect(listJson.recipientCount).toBe(2);
      expect(insertedGlobals[1].target).toBe("custom_emails");
      expect(insertedGlobals[1].target_user_emails).toEqual(["vip1@brand.com", "vip2@brand.com"]);
    });
  });

  describe("7. Bidding Pool, Attention Time-Unit Economics & Multi-Resolution Stock Graphs", () => {
    it("computes Bidding Pool vs Boosted Pool without double-counting and calculates Attention Worth across 1s, 16s, 60s, 1h, 1d, 1w, 1m", () => {
      const { active, concluded } = dedupeCampaignRows(
        [
          {
            id: "bid-ad-1",
            user_email: "bidder@paayh.com",
            ad_type: "business",
            impressions: 100,
            seen: 40,
            cost_per_impression: 100,
            total_cost: 10000,
            boosted_amount: 2000,
            is_bidded: true,
            bid_price: 100,
          },
          {
            id: "std-ad-2",
            user_email: "std@paayh.com",
            ad_type: "business",
            impressions: 100,
            seen: 50,
            cost_per_impression: 50,
            total_cost: 5000,
            boosted_amount: 500,
            is_bidded: false,
            bid_price: 0,
          },
        ],
        [
          {
            id: "bid-ad-conc",
            user_email: "bidder@paayh.com",
            ad_type: "product_sales",
            impressions: 50,
            seen: 50,
            cost_per_impression: 80,
            total_cost: 4000,
            boosted_amount: 1000,
            is_bidded: true,
            bid_price: 80,
          },
        ]
      );

      const summary = computePlatformFinancialSummary({
        activeAds: active,
        concludedAds: concluded,
        pendingAds: [],
        activeHighlights: [
          {
            id: "hl-bid-1",
            is_bidded: true,
            bid_price: 1500,
            campaign_days: 2,
            total_cost: 3000,
            boosted_amount: 500,
            impression_count: 100,
          },
        ],
        highlightsPaymentRevenue: 3500,
        advertisers: [],
        totalEarningsCredited: 5000,
        earningsCreditedToday: 500,
        earningsCredited7d: 2000,
        earningsCredited30d: 5000,
        totalAttentionSeconds: 4000,
        totalPaidOutWithdrawals: 0,
        yetToBePaidOutPendingWithdrawals: 0,
        yetToBePaidOutWalletBalances: 0,
      });

      // Bidded base budgets exclude separate boosted_amount: (10000 + 4000) = 14000 ads + 3000 highlight = 17000
      expect(summary.adsBiddedSpend).toBe(14000);
      expect(summary.biddedAdsCount).toBe(2);
      expect(summary.highlightsBiddedSpend).toBe(3000);
      expect(summary.biddedHighlightsCount).toBe(1);
      expect(summary.totalBiddingPoolWorth).toBe(17000);
      expect(summary.totalBoostedPoolWorth).toBe(4000); // 2000 + 500 + 1000 + 500
      expect(summary.totalBidAndBoostPoolWorth).toBe(21000);
      // Delivered ads = 4000 + 2500 + 5000 = 11500; + 3500 highlights = 15000 over 4000s => 3.75/sec
      expect(summary.worthPerSecond).toBeCloseTo(3.75, 4);
      expect(summary.worthOf16Seconds).toBeCloseTo(60, 2);
      expect(summary.worthOf60Seconds).toBeCloseTo(225, 2);
      expect(summary.worthOf1Hour).toBeCloseTo(13500, 2);
      expect(summary.worthOf1Day).toBeCloseTo(324000, 2);
      expect(summary.worthOf1Week).toBeCloseTo(2268000, 2);
      expect(summary.worthOf1Month).toBeCloseTo(9720000, 2);
    });

    it("GET /api/admin/timeseries serves seconds..years granularities, deactivations, invite_signups, advertiser_spend, user_earnings_single & attention_worth_60s", async () => {
      const nowIso = new Date().toISOString();
      const twoHoursAgoIso = new Date(Date.now() - 2 * 3600_000).toISOString();

      const tables: Record<string, any[]> = {
        admin_timeseries_buckets: [],
        addsactive: [
          {
            id: "ad-ts-1",
            user_email: "adv@paayh.com",
            ad_type: "business",
            is_admin_post: false,
            is_bidded: true,
            bid_price: 100,
            cost_per_impression: 100,
            total_cost: 5000,
            boosted_amount: 1000,
            impressions: 50,
            seen: 20,
            created_at: twoHoursAgoIso,
          },
        ],
        completed_ads: [],
        newsactive: [],
        payments: [
          { user_email: "earner@paayh.com", type: "earning", status: "success", amount: 850, created_at: nowIso },
        ],
        users: [
          { email: "new1@paayh.com", created_at: nowIso, referred_by: "agent@paayh.com" },
        ],
        referrals: [
          { referee_email: "new1@paayh.com", created_at: nowIso },
        ],
        account_deactivation_events: [
          { user_pseudonym: "deact_1", forfeited_amount: 0, created_at: nowIso },
        ],
        deactivated_users: [],
        forfeited_balances: [],
        ad_impressions: [
          {
            ad_id: "ad-ts-1",
            user_email: "earner@paayh.com",
            view_count: 2,
            total_focus_seconds: 32,
            total_earned: 85,
            platform_retained_revenue: 0,
            last_viewed_at: nowIso,
          },
        ],
      };

      const mockDb = {
        from: vi.fn((table: string) => createQueryBuilder({ data: tables[table] || [], error: null })),
      };
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK"), hgetall: vi.fn(async () => ({})) },
      }));

      const { GET } = await import("../../app/api/admin/timeseries/route");

      const granularities = ["seconds", "minutes", "hours", "days", "weeks", "months", "years"] as const;
      for (const g of granularities) {
        const res = await GET(new NextRequest(`http://localhost/api/admin/timeseries?metric=deactivations&granularity=${g}&fresh=true`));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.granularity).toBe(g);
        expect(body.total).toBeGreaterThanOrEqual(1);
      }

      const invRes = await GET(new NextRequest("http://localhost/api/admin/timeseries?metric=invite_signups&granularity=hours&fresh=true"));
      expect((await invRes.json()).total).toBe(1);

      const advRes = await GET(new NextRequest("http://localhost/api/admin/timeseries?metric=advertiser_spend&entityId=adv@paayh.com&granularity=days&fresh=true"));
      expect((await advRes.json()).total).toBe(6000);

      const usrRes = await GET(new NextRequest("http://localhost/api/admin/timeseries?metric=user_earnings_single&entityId=earner@paayh.com&granularity=days&fresh=true"));
      expect((await usrRes.json()).total).toBe(850);

      const attRes = await GET(new NextRequest("http://localhost/api/admin/timeseries?metric=attention_worth_60s&granularity=hours&fresh=true"));
      const attJson = await attRes.json();
      expect(attJson.currentValue).toBeCloseTo(194.36, 1); // (85 / 0.82) / 32 * 60 = 194.36
    });

    it("enforces zero server-only imports in client Admin components", () => {
      const clientDir = path.join(process.cwd(), "components", "AdminDashboardClient");
      const files = fs
        .readdirSync(clientDir)
        .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
      for (const f of files) {
        const src = fs.readFileSync(path.join(clientDir, f), "utf8");
        expect(src).not.toContain("timeseriesBuffer");
        expect(src).not.toMatch(/targeting\/behavioralSegments(?=["'])/);
      }
    });

    it("accurately resolves advertiser_spend, advertiser_ads_count, advertiser_highlights_count & advertiser_views with mixed-case emails, highlights, completed_at fallback, and allTimeTotal", async () => {
      const nowIso = new Date().toISOString();
      const threeDaysAgoIso = new Date(Date.now() - 3 * 86_400_000).toISOString();
      const ninetyDaysAgoIso = new Date(Date.now() - 90 * 86_400_000).toISOString();

      const tables: Record<string, any[]> = {
        admin_timeseries_buckets: [],
        addsactive: [
          {
            id: "adv-ad-1",
            user_email: "brand@example.com",
            ad_type: "business",
            is_admin_post: false,
            cost_per_impression: 50,
            total_cost: 10000,
            boosted_amount: 2000,
            impressions: 200,
            impression_count: 80,
            created_at: threeDaysAgoIso,
          },
          {
            // Different email that happens to contain substring — must NOT match
            id: "other-ad-1",
            user_email: "other_brand@example.com",
            ad_type: "business",
            is_admin_post: false,
            cost_per_impression: 50,
            total_cost: 99000,
            impressions: 1000,
            created_at: threeDaysAgoIso,
          },
          {
            // Free admin post by same email — must be excluded
            id: "adv-admin-free",
            user_email: "brand@example.com",
            ad_type: "business",
            is_admin_post: true,
            total_cost: 50000,
            created_at: threeDaysAgoIso,
          },
        ],
        completed_ads: [
          {
            // Duplicate of active ad — must be deduped
            id: "adv-ad-1",
            user_email: "brand@example.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 10000,
            boosted_amount: 2000,
            created_at: threeDaysAgoIso,
          },
          {
            // Older completed ad outside 30d window with null created_at (fallback to completed_at)
            id: "adv-ad-old",
            user_email: "brand@example.com",
            ad_type: "product_sales",
            is_admin_post: false,
            total_cost: 15000,
            impressions: 300,
            impression_count: 300,
            created_at: null,
            completed_at: ninetyDaysAgoIso,
          },
        ],
        addscompleted: [
          {
            id: "adv-ad-legacy",
            user_email: "brand@example.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 5000,
            created_at: threeDaysAgoIso,
          },
        ],
        adds: [],
        newsactive: [
          {
            id: "adv-hl-1",
            user_email: "brand@example.com",
            is_admin_post: false,
            total_cost: 3000,
            boosted_amount: 500,
            campaign_days: 3,
            created_at: nowIso,
          },
        ],
        news: [
          {
            id: "adv-hl-2",
            user_email: "brand@example.com",
            is_admin_post: false,
            payment_status: "paid",
            total_cost: 2000,
            campaign_days: 2,
            created_at: nowIso,
          },
        ],
        ad_impressions: [
          {
            ad_id: "adv-ad-1",
            user_email: "viewer1@paayh.com",
            view_count: 14,
            last_viewed_at: nowIso,
          },
          {
            ad_id: "adv-ad-old",
            user_email: "viewer2@paayh.com",
            view_count: 40,
            last_viewed_at: ninetyDaysAgoIso,
          },
        ],
      };

      const mockDb = {
        from: vi.fn((table: string) => createQueryBuilder({ data: tables[table] || [], error: null })),
      };
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK"), hgetall: vi.fn(async () => ({})) },
      }));

      const { GET } = await import("../../app/api/admin/timeseries/route");

      // 1. advertiser_spend in 30d window (mixed-case entityId normalized to B-tree lowercase eq):
      //    active adv-ad-1 (12000) + legacy adv-ad-legacy (5000) + newsactive adv-hl-1 (3500) + news adv-hl-2 (2000) = 22500
      //    allTimeTotal adds older completed adv-ad-old (15000) => 37500
      const spendRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_spend&entityId=Brand@Example.COM&granularity=days&fresh=true"
        )
      );
      expect(spendRes.status).toBe(200);
      const spendJson = await spendRes.json();
      expect(spendJson.total).toBe(22500);
      expect(spendJson.allTimeTotal).toBe(37500);
      expect(spendJson.lastActivityAt).toBeTruthy();

      // 2. advertiser_ads_count in 30d window = 2 (adv-ad-1 + adv-ad-legacy), allTimeTotal = 3 (including adv-ad-old)
      const adsRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_ads_count&entityId=Brand@Example.COM&granularity=days&fresh=true"
        )
      );
      const adsJson = await adsRes.json();
      expect(adsJson.total).toBe(2);
      expect(adsJson.allTimeTotal).toBe(3);

      // 3. advertiser_highlights_count in 30d window = 2 (newsactive + news)
      const hlRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_highlights_count&entityId=Brand@Example.COM&granularity=days&fresh=true"
        )
      );
      const hlJson = await hlRes.json();
      expect(hlJson.total).toBe(2);
      expect(hlJson.allTimeTotal).toBe(2);

      // 4. advertiser_views in 30d window = 14, allTimeTotal = 54 (14 + 40)
      const viewsRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_views&entityId=Brand@Example.COM&granularity=days&fresh=true"
        )
      );
      const viewsJson = await viewsRes.json();
      expect(viewsJson.total).toBe(14);
      expect(viewsJson.allTimeTotal).toBe(54);

      // 5. category_spend for "highlights" must ONLY sum paid highlights (3500 newsactive + 2000 paid news = 5500), NOT leak regular ads
      const catHlRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=category_spend&entityId=highlights&granularity=days&fresh=true"
        )
      );
      const catHlJson = await catHlRes.json();
      expect(catHlJson.total).toBe(5500);
    });

    it("enforces focused entity pages (no global market metrics sidebar), metrics terminology instead of coin, and race-safe chart fetching", async () => {
      const { isScopedEntityMetric, isRateOrLevelMetric } = await import("../admin/adminTimeseriesDefs");
      expect(isScopedEntityMetric("advertiser_spend")).toBe(true);
      expect(isScopedEntityMetric("advertiser_views")).toBe(true);
      expect(isScopedEntityMetric("user_earnings_single")).toBe(true);
      expect(isScopedEntityMetric("campaign_views")).toBe(true);
      expect(isScopedEntityMetric("category_spend")).toBe(true);
      expect(isScopedEntityMetric("gdp")).toBe(false);
      expect(isRateOrLevelMetric("attention_worth_16s")).toBe(true);
      expect(isRateOrLevelMetric("user_growth")).toBe(true);
      expect(isRateOrLevelMetric("advertiser_spend")).toBe(false);

      const modalSrc = fs.readFileSync(
        path.join(process.cwd(), "components/AdminDashboardClient/AdminMetricChartModal.tsx"),
        "utf8"
      );
      expect(modalSrc).not.toContain("All Market Coins");
      expect(modalSrc).not.toContain("Platform Exchange");
      expect(modalSrc).not.toContain("/NGN");
      expect(modalSrc).not.toContain("edCoinEmblem");
      expect(modalSrc).toContain("Platform Metrics");
      expect(modalSrc).toContain("{!isFocusedView && (");
      expect(modalSrc).toContain("edTradingBodyFocused");
      expect(modalSrc).toContain("new AbortController()");
      expect(modalSrc).toContain("advertiser_views");

      const chartSrc = fs.readFileSync(
        path.join(process.cwd(), "components/AdminDashboardClient/AdminStockChart.tsx"),
        "utf8"
      );
      expect(chartSrc).not.toContain("market candles");
      expect(chartSrc).not.toContain("Spot Rate");
      expect(chartSrc).toContain("Period Total");
      expect(chartSrc).toContain("All-Time Total");
      expect(chartSrc).toContain("isInitialSkeleton");
      expect(chartSrc).toContain("formatSignedMetricDelta");
      expect(modalSrc).toContain("chooseBestGranularityForLastActivity");

      const cssSrc = fs.readFileSync(
        path.join(process.cwd(), "components/AdminDashboardClient/page.module.css"),
        "utf8"
      );
      expect(cssSrc).toContain("--ed-topbar-bg");
      expect(cssSrc).toContain("--ed-tooltip-bg");
      expect(cssSrc).not.toContain('[data-theme="dark"] .edTradingTopBar');
    });

    it("handles UTC parsing of timezone-less timestamps, escaped underscore emails, missing completed_at on pending adds, per-ad view fallback, missing entityId guard, and omits fake allTimeTotal on windowed categories", async () => {
      const { parseTimestampUtcMs, buildEmptyTimeBuckets, findBucketIndexForTimestamp } =
        await import("../admin/adminTimeseriesDefs");

      // 1. Timezone-less Postgres timestamp without time zone must parse as UTC
      const fixedNow = Date.UTC(2026, 11, 6, 12, 30, 0);
      expect(parseTimestampUtcMs("2026-12-06T12:29:30")).toBe(Date.UTC(2026, 11, 6, 12, 29, 30));
      expect(parseTimestampUtcMs("2026-12-06 12:29:30")).toBe(Date.UTC(2026, 11, 6, 12, 29, 30));
      const secSpec = buildEmptyTimeBuckets("seconds", fixedNow);
      expect(findBucketIndexForTimestamp(secSpec, "2026-12-06T12:29:30")).toBeGreaterThanOrEqual(0);

      const nowIso = new Date().toISOString();
      const twoDaysAgoIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const twoDaysAgoNaive = twoDaysAgoIso.replace(/Z$/, "");

      const tables: Record<string, any[]> = {
        admin_timeseries_buckets: [],
        addsactive: [
          {
            id: "u-ad-1",
            user_email: "sales_team@brand.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 8000,
            impressions: 100,
            seen: 40,
            created_at: twoDaysAgoNaive,
          },
          {
            // Underscore wildcard trap — must NOT match sales_team@brand.com
            id: "u-ad-wildcard-trap",
            user_email: "salesXteam@brand.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 77000,
            impressions: 1000,
            seen: 500,
            created_at: twoDaysAgoIso,
          },
        ],
        completed_ads: [
          {
            // Older ad with NO ad_impressions rows, only aggregate `seen: 250`
            id: "u-ad-2",
            user_email: "sales_team@brand.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 4000,
            impressions: 250,
            seen: 250,
            created_at: twoDaysAgoIso,
            completed_at: nowIso,
          },
        ],
        addscompleted: [],
        adds: [
          {
            id: "u-ad-pending",
            user_email: "sales_team@brand.com",
            ad_type: "business",
            is_admin_post: false,
            total_cost: 3000,
            impressions: 100,
            created_at: nowIso,
          },
        ],
        newsactive: [],
        news: [],
        ad_impressions: [
          {
            // Granular impressions exist ONLY for u-ad-1 (not u-ad-2)
            ad_id: "u-ad-1",
            user_email: "viewer@paayh.com",
            view_count: 15,
            last_viewed_at: nowIso,
          },
        ],
      };

      const mockDb = {
        from: vi.fn((table: string) => {
          const qb = createQueryBuilder({ data: tables[table] || [], error: null });
          // Simulate real Postgres: `adds` table does NOT have `completed_at` column
          const origSelect = qb.select;
          qb.select = vi.fn((cols?: string, opts?: any) => {
            if (table === "adds" && cols && cols.includes("completed_at")) {
              return {
                ...qb,
                gte: () => qb,
                ilike: () => qb,
                eq: () => qb,
                order: () => qb,
                limit: () => qb,
                then: (onFulfilled: any, onRejected: any) =>
                  Promise.resolve({
                    data: null,
                    error: { code: "42703", message: 'column adds.completed_at does not exist' },
                  }).then(onFulfilled, onRejected),
              };
            }
            return origSelect(cols, opts);
          });
          return qb;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: vi.fn(() => false),
        default: { get: vi.fn(), set: vi.fn(async () => "OK"), hgetall: vi.fn(async () => ({})) },
      }));

      const { GET } = await import("../../app/api/admin/timeseries/route");

      // 2. Underscore email exact match + pending `adds` without completed_at + naive UTC timestamp
      //    8000 (active) + 4000 (completed) + 3000 (pending adds) = 15000 (NOT 77000 from salesXteam)
      const spendRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_spend&entityId=Sales_Team@Brand.com&granularity=days&fresh=true"
        )
      );
      expect(spendRes.status).toBe(200);
      const spendJson = await spendRes.json();
      expect(spendJson.total).toBe(15000);
      expect(spendJson.allTimeTotal).toBe(15000);

      // 3. Per-ad fallback on advertiser_views: 15 (ad_impressions for u-ad-1) + 250 (seen fallback for u-ad-2) = 265
      const viewsRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=advertiser_views&entityId=Sales_Team@Brand.com&granularity=days&fresh=true"
        )
      );
      const viewsJson = await viewsRes.json();
      expect(viewsJson.total).toBe(265);
      expect(viewsJson.allTimeTotal).toBe(265);

      // 4. Scoped entity metric without entityId must NOT leak global spend
      const missingEntityRes = await GET(
        new NextRequest("http://localhost/api/admin/timeseries?metric=advertiser_spend&granularity=days&fresh=true")
      );
      const missingEntityJson = await missingEntityRes.json();
      expect(missingEntityJson.total).toBe(0);

      // 5. Window-bounded category_spend must NOT fabricate allTimeTotal
      const catRes = await GET(
        new NextRequest(
          "http://localhost/api/admin/timeseries?metric=category_spend&entityId=business&granularity=days&fresh=true"
        )
      );
      const catJson = await catRes.json();
      expect(catJson.allTimeTotal).toBeUndefined();
    });
  });
});
