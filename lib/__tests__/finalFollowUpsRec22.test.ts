import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--.*$/gm, "");
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\([\\s\\S]*?\\$\\$[\\s\\S]*?\\$\\$;`,
    "i"
  );
  const match = sql.match(re);
  if (!match) throw new Error(`Function ${fnName} not found in SQL`);
  return match[0];
}

describe("Recommendation #22 — Final Follow-Ups & Test Hygiene", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("1. Web boostHelpers.ts ZADD/ZREM ordering & admin-post preservation", () => {
    it("calls evictAdFromRedisCategoryPools strictly BEFORE syncBiddedAdActivation so ZADD survives boost", async () => {
      const events: string[] = [];

      const fromMock = vi.fn(() => ({
        update: () => ({
          eq: async () => ({ error: null }),
        }),
        delete: () => ({
          eq: async () => {
            events.push("bidded_ads_delete");
            return { error: null };
          },
        }),
      }));

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: fromMock },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          del: vi.fn(async () => {
            events.push("redis_del");
            return 1;
          }),
          incr: vi.fn(async () => 1),
          zrem: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(() => events.push("evict_l1")),
        invalidateAllHighlights: vi.fn(async () => {}),
        invalidateSharedHighlightsPool: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => events.push("invalidate_user_campaigns")),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: vi.fn(async (_redis: unknown, _adId: string, opts: Record<string, unknown>) => {
          events.push(`evict_pool:${String(opts.isAdminPost)}:${String(opts.country)}`);
        }),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({
        syncBiddedAdActivation: vi.fn(async (_sb: unknown, params: Record<string, unknown>) => {
          events.push(`sync_bidded:${String(params.costPerImpression)}:${String(params.industry)}`);
        }),
      }));

      const { applyCampaignBoostDatabaseUpdates } = await import("../ads/boostHelpers");
      await applyCampaignBoostDatabaseUpdates({
        ad: {
          id: "ad-bidded-1",
          ad_type: "business",
          industry: "Tech",
          country: "NG",
          is_bidded: true,
          is_admin_post: false,
        },
        adId: "ad-bidded-1",
        emailLower: "adv@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {
          cost_per_impression: 45,
          bid_price: 45,
          is_bidded: true,
          country: "US",
          industry: ["Fintech"],
        },
        effectiveCost: 45,
        adFloorRate: 25,
      });

      const evictIdx = events.indexOf("evict_pool:false:NG,US");
      const syncIdx = events.indexOf("sync_bidded:45:Fintech");
      expect(evictIdx).toBeGreaterThan(-1);
      expect(syncIdx).toBeGreaterThan(-1);
      expect(evictIdx).toBeLessThan(syncIdx);
    });

    it("preserves ad.is_admin_post=true when updatePayload omits is_admin_post and skips syncBiddedAdActivation", async () => {
      const evictCalls: Array<Record<string, unknown>> = [];
      const syncMock = vi.fn(async () => {});

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            update: () => ({ eq: async () => ({ error: null }) }),
            delete: () => ({ eq: async () => ({ error: null }) }),
          })),
        },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateAllHighlights: vi.fn(async () => {}),
        invalidateSharedHighlightsPool: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: vi.fn(async (_redis: unknown, _adId: string, opts: Record<string, unknown>) => {
          evictCalls.push(opts);
        }),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({
        syncBiddedAdActivation: syncMock,
      }));

      const { applyCampaignBoostDatabaseUpdates } = await import("../ads/boostHelpers");
      await applyCampaignBoostDatabaseUpdates({
        ad: {
          id: "ad-admin-1",
          ad_type: "individual",
          country: [],
          is_bidded: false,
          is_admin_post: true,
        },
        adId: "ad-admin-1",
        emailLower: "ops@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: { is_paused: false },
        effectiveCost: 0,
        adFloorRate: 15,
      });

      expect(evictCalls).toEqual([
        { adType: "individual", isAdminPost: true, country: null },
      ]);
      expect(syncMock).not.toHaveBeenCalled();
    });
  });

  describe("2. Edge card boost metadata carries server-validated newCostPerImpression", () => {
    it("manageBoostAndList.ts emits newCostPerImpression alongside cost_per_impression for boost_ad", () => {
      const src = readRepoFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
      expect(src).toContain("cost_per_impression: effectiveCostPerUnit,");
      expect(src).toContain(
        '...(action === "boost_ad" ? { newCostPerImpression: effectiveCostPerUnit } : {}),'
      );
    });

    it("paymentResourceActivator.ts ignores raw cost_per_impression and validates amountPaid against requiredPaid", () => {
      const src = readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts");
      const block = src.slice(src.indexOf('if (payType === "boost_campaign")'));
      expect(block).toContain("metadata.newCostPerImpression");
      expect(block).not.toContain("|| metadata.cost_per_impression");
      expect(block).toContain("amountPaid + 1 < requiredPaid");
      expect(block).toContain("Paid amount does not cover requested campaign boost CPI and impressions.");
    });
  });

  describe("3. Forward SQL migration 20261225140000 removes remaining hardcoded emails", () => {
    const rawSql = readRepoFile(
      "supabase/migrations/20261225140000_remove_remaining_hardcoded_emails_rec22.sql"
    );
    const sql = stripSqlComments(rawSql);

    it("contains zero hardcoded personal/operator emails", () => {
      expect(rawSql).not.toMatch(/nonsom|admin@paayh|support@paayh/i);
    });

    it("replaces all 4 functions with DB-driven checks, pg_temp, timeouts, and service_role-only grants", () => {
      const targets = [
        { name: "bulk_apply_atw_deltas", sig: "TEXT[], NUMERIC[]", ret: "JSONB", timeout: "10s" },
        { name: "apply_ad_rating_to_listeners", sig: "UUID, TEXT, INT", ret: "NUMERIC", timeout: "30s" },
        { name: "apply_ad_rating_chunk", sig: "UUID, INT, INT, TEXT", ret: "JSONB", timeout: "30s" },
        { name: "forfeit_single_dormant_user_60_days", sig: "TEXT", ret: "JSONB", timeout: "10s" },
      ];

      for (const fn of targets) {
        const block = extractFunctionBlock(sql, fn.name);
        expect(block).toMatch(new RegExp(`RETURNS\\s+${fn.ret}\\b`, "i"));
        expect(block).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
        expect(block).toMatch(new RegExp(`SET\\s+statement_timeout\\s*=\\s*'${fn.timeout}'`, "i"));
        expect(block).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
        expect(block).toContain("is_affiliate");
        expect(block).toContain("is_career");
        expect(block).toContain("to_jsonb(u)->>'is_admin'");
        expect(block).toContain("to_jsonb(u)->>'role'");
        expect(block).toContain("public.admin_roles");
        expect(block).toContain("public.platform_affiliates");
        expect(sql).toContain(
          `REVOKE ALL ON FUNCTION public.${fn.name}(${fn.sig}) FROM PUBLIC, anon, authenticated;`
        );
        expect(sql).toContain(
          `GRANT EXECUTE ON FUNCTION public.${fn.name}(${fn.sig}) TO service_role;`
        );
      }

      const bulkBlock = extractFunctionBlock(sql, "bulk_apply_atw_deltas");
      expect(bulkBlock).toMatch(/ORDER\s+BY\s+u\.id\s+ASC\s+FOR\s+UPDATE\s+OF\s+u/i);
      expect(bulkBlock).not.toMatch(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i);
    });
  });

  describe("4. Mobile BoosterModal & Web view-start hygiene", () => {
    it("Mobile BoosterModal omits country from boostAdCampaignApi payload and keeps currency: 'NGN'", () => {
      const mobileBoosterPath = "C:\\Users\\USER\\Desktop\\xea-mobile\\components\\campaigns\\BoosterModal.tsx";
      if (!fs.existsSync(mobileBoosterPath)) return;
      const src = fs.readFileSync(mobileBoosterPath, "utf8");
      const callIdx = src.indexOf("await boostAdCampaignApi({");
      expect(callIdx).toBeGreaterThan(-1);
      const callBlock = src.slice(callIdx, src.indexOf("});", callIdx) + 3);
      expect(callBlock).not.toMatch(/\bcountry\s*:/);
      expect(callBlock).toContain('currency: "NGN"');
    });

    it("app/api/feed/view-start/route.ts no longer imports unused env", () => {
      const src = readRepoFile("app/api/feed/view-start/route.ts");
      expect(src).not.toMatch(/import\s+.*env.*from\s+["']@\/lib\/env["']/);
    });
  });
});
