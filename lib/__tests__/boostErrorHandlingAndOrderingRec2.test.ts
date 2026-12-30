import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
) {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/moderation.ts" || specifier === "./moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts");
    }
    if (specifier === "../_shared/userIdResolver.ts" || specifier === "./userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return {
        getBufferRoutedAndLegacyKeysEdge: (baseKey: string) => [baseKey],
        resolveBufferShardKeyEdge: (baseKey: string) => baseKey,
      };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function makeChain(
  result: { data?: any; error?: any } = { data: null, error: null },
  onExec?: () => void
) {
  let executed = false;
  const run = () => {
    if (!executed) {
      executed = true;
      onExec?.();
    }
    return result;
  };
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => run()),
    single: vi.fn(async () => run()),
    then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
  };
  return chain;
}

function makeSupabaseMock(
  handler: (table: string, op: string, payload?: any) => { data?: any; error?: any },
  events: string[]
) {
  return {
    from: vi.fn((table: string) => ({
      select: vi.fn(() => makeChain(handler(table, "select"), () => events.push(`${table}.select`))),
      insert: vi.fn((payload: any) =>
        makeChain(handler(table, "insert", payload), () => events.push(`${table}.insert`))
      ),
      upsert: vi.fn((payload: any) =>
        makeChain(handler(table, "upsert", payload), () => events.push(`${table}.upsert`))
      ),
      update: vi.fn((payload: any) =>
        makeChain(handler(table, "update", payload), () => events.push(`${table}.update`))
      ),
      delete: vi.fn(() => makeChain(handler(table, "delete"), () => events.push(`${table}.delete`))),
    })),
  };
}

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(error: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonResponse({ error, ...(extra || {}) }, status);
}

describe("Recommendation #2 (P0 #2): Checked DB errors, sequential reactivation, and pending payment row ordering", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("Web executeBoostWalletPayment + applyCampaignBoostDatabaseUpdates", () => {
    const baseCtx = {
      req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
      ad: { id: "item-1", ad_type: "individual", impressions: 1000, cost_per_impression: 25 },
      adId: "item-1",
      emailLower: "adv@paayh.com",
      updatePayload: { boosted_amount: 5000, is_boosted: true },
      effectiveCost: 25,
      adFloorRate: 15,
      totalCost: 5000,
      addImpressionsNum: 200,
      addDaysNum: 1,
    };

    function mockCommonWebDeps(mockDb: any, refundSpy: any) {
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 0),
          incr: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({
        syncBiddedAdActivation: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: vi.fn(async () => ({ success: true, newBalance: 15000 })),
        refundWalletDeductionAtomic: refundSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateAllHighlights: vi.fn(async () => {}),
        invalidateSharedHighlightsPool: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { initializePayment: vi.fn() },
      }));
    }

    it("rolls back wallet when highlight primary table update fails (newsactive & news)", async () => {
      for (const sourceTable of ["newsactive", "news"] as const) {
        vi.resetModules();
        const events: string[] = [];
        const refundSpy = vi.fn(async () => ({ success: true }));
        const mockDb = makeSupabaseMock((table, op) => {
          if (table === sourceTable && op === "update") {
            return { error: { message: `${sourceTable} write failed` } };
          }
          return { data: null, error: null };
        }, events);
        mockCommonWebDeps(mockDb, refundSpy);

        const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
        const res = await executeBoostWalletPayment({
          ...baseCtx,
          isHighlight: true,
          sourceTable,
        });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body.error).toMatch(/restored/i);
        expect(refundSpy).toHaveBeenCalledTimes(1);
        expect(refundSpy).toHaveBeenCalledWith(
          "adv@paayh.com",
          5000,
          "boost_db_apply_failed",
          expect.stringMatching(/^wallet_boost_/)
        );
        expect(events[0]).toBe(`${sourceTable}.update`);
        // Peer table must not be mutated after primary failure
        expect(events).toHaveLength(1);
      }
    });

    it("does NOT refund wallet when highlight peer update fails after primary succeeded, and logs error", async () => {
      const events: string[] = [];
      const refundSpy = vi.fn(async () => ({ success: true }));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "news" && op === "update") {
          return { error: { message: "peer news update failed" } };
        }
        return { data: null, error: null };
      }, events);
      mockCommonWebDeps(mockDb, refundSpy);

      const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostWalletPayment({
        ...baseCtx,
        isHighlight: true,
        sourceTable: "newsactive",
      });
      expect(res.status).toBe(200);
      expect(refundSpy).not.toHaveBeenCalled();
      expect(events.slice(0, 2)).toEqual(["newsactive.update", "news.update"]);
      expect(errSpy.mock.calls.some((args) => String(args[0]).includes("boost_highlight_peer_update_failed"))).toBe(true);
    });

    it("preserves completed_ads row and rolls back wallet when addsactive.upsert fails", async () => {
      const events: string[] = [];
      const refundSpy = vi.fn(async () => ({ success: true }));
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "upsert") {
          return { error: { message: "upsert failed" } };
        }
        return { data: null, error: null };
      }, events);
      mockCommonWebDeps(mockDb, refundSpy);

      const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostWalletPayment({
        ...baseCtx,
        isHighlight: false,
        sourceTable: "completed_ads",
      });
      expect(res.status).toBe(500);
      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["addsactive.upsert"]);
      expect(events).not.toContain("completed_ads.delete");
      expect(events).not.toContain("adds.update");
    });

    it("runs addsactive.upsert strictly before completed_ads.delete and logs delete/mirror errors without refunding live ad", async () => {
      const events: string[] = [];
      const refundSpy = vi.fn(async () => ({ success: true }));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "adds" && op === "update") {
          return { error: { message: "adds mirror failed" } };
        }
        if (table === "completed_ads" && op === "delete") {
          return { error: { message: "completed_ads delete failed" } };
        }
        return { data: null, error: null };
      }, events);
      mockCommonWebDeps(mockDb, refundSpy);

      const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostWalletPayment({
        ...baseCtx,
        isHighlight: false,
        sourceTable: "completed_ads",
      });
      expect(res.status).toBe(200);
      expect(refundSpy).not.toHaveBeenCalled();
      expect(events[0]).toBe("addsactive.upsert");
      expect(events.indexOf("addsactive.upsert")).toBeLessThan(events.indexOf("completed_ads.delete"));
      expect(events.indexOf("addsactive.upsert")).toBeLessThan(events.indexOf("adds.update"));
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("boost_completed_ad_mirror_update_failed");
      expect(logged).toContain("boost_completed_ad_archive_delete_failed");
    });

    it("rolls back wallet when active/draft ad primary table update fails (addsactive & adds)", async () => {
      for (const sourceTable of ["addsactive", "adds"] as const) {
        vi.resetModules();
        const events: string[] = [];
        const refundSpy = vi.fn(async () => ({ success: true }));
        const mockDb = makeSupabaseMock((table, op) => {
          if (table === sourceTable && op === "update") {
            return { error: { message: `${sourceTable} update failed` } };
          }
          return { data: null, error: null };
        }, events);
        mockCommonWebDeps(mockDb, refundSpy);

        const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
        const res = await executeBoostWalletPayment({
          ...baseCtx,
          isHighlight: false,
          sourceTable,
        });
        expect(res.status).toBe(500);
        expect(refundSpy).toHaveBeenCalledTimes(1);
        expect(events).toEqual([`${sourceTable}.update`]);
      }
    });

    it("does NOT refund wallet when completed_ads mirror/delete or peer update rejects (throws) after primary succeeded", async () => {
      const refundSpy = vi.fn(async () => ({ success: true }));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockDb = {
        from: vi.fn((table: string) => ({
          upsert: vi.fn(() => makeChain({ data: null, error: null })),
          insert: vi.fn(() => makeChain({ data: null, error: null })),
          update: vi.fn(() =>
            table === "adds"
              ? { eq: vi.fn(() => Promise.reject(new Error("mirror threw"))) }
              : makeChain({ data: null, error: null })
          ),
          delete: vi.fn(() =>
            table === "completed_ads"
              ? { eq: vi.fn(() => Promise.reject(new Error("archive delete threw"))) }
              : makeChain({ data: null, error: null })
          ),
        })),
      };
      mockCommonWebDeps(mockDb, refundSpy);

      const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostWalletPayment({
        ...baseCtx,
        isHighlight: false,
        sourceTable: "completed_ads",
      });
      expect(res.status).toBe(200);
      expect(refundSpy).not.toHaveBeenCalled();
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("boost_completed_ad_mirror_update_failed");
      expect(logged).toContain("boost_completed_ad_archive_delete_failed");
    });
  });

  describe("Web executeBoostCardCheckout", () => {
    it("aborts with 500 BEFORE calling PayoutProvider.initializePayment when pending payments.insert fails", async () => {
      const events: string[] = [];
      const initSpy = vi.fn();
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "payments" && op === "insert") {
          return { error: { message: "db insert unavailable" } };
        }
        return { data: null, error: null };
      }, events);

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { initializePayment: initSpy },
      }));
      vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: vi.fn(),
        refundWalletDeductionAtomic: vi.fn(),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({
        sanitizeRedirectUrl: (u: string) => u,
      }));

      const { executeBoostCardCheckout } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostCardCheckout({
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-card-1" },
        adId: "ad-card-1",
        emailLower: "adv@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
      });

      expect(res.status).toBe(500);
      expect(events).toEqual(["payments.insert"]);
      expect(initSpy).not.toHaveBeenCalled();
    });

    it("inserts pending payment row BEFORE calling PayoutProvider.initializePayment and marks failed on prod init error", async () => {
      vi.stubEnv("NODE_ENV", "production");
      const events: string[] = [];
      const initSpy = vi.fn(async () => {
        events.push("gateway.initializePayment");
        throw new Error("gateway down");
      });
      const mockDb = makeSupabaseMock(() => ({ data: null, error: null }), events);

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { initializePayment: initSpy },
      }));
      vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: vi.fn(),
        refundWalletDeductionAtomic: vi.fn(),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({
        sanitizeRedirectUrl: (u: string) => u,
      }));

      const { executeBoostCardCheckout } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostCardCheckout({
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-card-2" },
        adId: "ad-card-2",
        emailLower: "adv@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
      });

      expect(res.status).toBe(502);
      expect(events).toEqual(["payments.insert", "gateway.initializePayment", "payments.update"]);
    });

    it("does NOT mark live payment failed in prod when post-init metadata bind throws", async () => {
      vi.stubEnv("NODE_ENV", "production");
      const updatePayloads: any[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const initSpy = vi.fn(async () => ({
        authorization_url: "https://checkout.korapay.com/live/xyz",
        reference: "KORA-ALIAS-99",
      }));
      const mockDb = {
        from: vi.fn((table: string) => ({
          insert: vi.fn(() => makeChain({ data: null, error: null })),
          update: vi.fn((payload: any) => {
            updatePayloads.push(payload);
            return { eq: vi.fn(() => Promise.reject(new Error("metadata update timeout"))) };
          }),
        })),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { initializePayment: initSpy },
      }));
      vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: vi.fn(),
        refundWalletDeductionAtomic: vi.fn(),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({
        sanitizeRedirectUrl: (u: string) => u,
      }));

      const { executeBoostCardCheckout } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostCardCheckout({
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-card-bind-throw" },
        adId: "ad-card-bind-throw",
        emailLower: "adv@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.paymentUrl).toBe("https://checkout.korapay.com/live/xyz");
      expect(updatePayloads.some((p) => p?.status === "failed")).toBe(false);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("Failed to bind gateway metadata"))).toBe(true);
    });
  });

  describe("Web processPaymentAdActions.persistBoostedAdAndSync & processPaymentHighlights.applyHighlightBoostUpdate", () => {
    it("preserves completed_ads row when addsactive.upsert fails in persistBoostedAdAndSync", async () => {
      const events: string[] = [];
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "upsert") {
          return { error: { message: "addsactive upsert error" } };
        }
        return { data: null, error: null };
      }, events);
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({ syncBiddedAdActivation: vi.fn() }));

      const { persistBoostedAdAndSync } = await import("../payment/processPaymentAdActions");
      await expect(
        persistBoostedAdAndSync({
          ad_id: "ad-comp-1",
          user_email: "adv@paayh.com",
          ad: { id: "ad-comp-1", ad_type: "individual" },
          updatePayload: { boosted_amount: 5000 },
          isCompletedTable: true,
          isBiddedBoost: false,
          effectiveCost: 25,
        })
      ).rejects.toMatchObject({ message: "addsactive upsert error" });

      expect(events).toEqual(["addsactive.upsert"]);
    });

    it("reactivated completed_ads runs upsert before delete and logs delete/mirror failures without throwing", async () => {
      const events: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "adds" && op === "update") return { error: { message: "adds fail" } };
        if (table === "completed_ads" && op === "delete") return { error: { message: "del fail" } };
        return { data: null, error: null };
      }, events);
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({ syncBiddedAdActivation: vi.fn() }));

      const { persistBoostedAdAndSync } = await import("../payment/processPaymentAdActions");
      await persistBoostedAdAndSync({
        ad_id: "ad-comp-2",
        user_email: "adv@paayh.com",
        ad: { id: "ad-comp-2", ad_type: "individual" },
        updatePayload: { boosted_amount: 5000 },
        isCompletedTable: true,
        isBiddedBoost: false,
        effectiveCost: 25,
      });

      expect(events[0]).toBe("addsactive.upsert");
      expect(events.indexOf("addsactive.upsert")).toBeLessThan(events.indexOf("completed_ads.delete"));
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("payment_boost_completed_ad_mirror_update_failed");
      expect(logged).toContain("payment_boost_completed_ad_archive_delete_failed");
    });

    it("does NOT throw from persistBoostedAdAndSync when mirror/delete rejects after addsactive.upsert succeeded", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockDb = {
        from: vi.fn((table: string) => ({
          upsert: vi.fn(() => makeChain({ data: null, error: null })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => Promise.reject(new Error(`${table} update rejected`))),
            })),
          })),
          delete: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => Promise.reject(new Error(`${table} delete rejected`))),
            })),
          })),
        })),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({ syncBiddedAdActivation: vi.fn() }));

      const { persistBoostedAdAndSync } = await import("../payment/processPaymentAdActions");
      await expect(
        persistBoostedAdAndSync({
          ad_id: "ad-comp-throw",
          user_email: "adv@paayh.com",
          ad: { id: "ad-comp-throw", ad_type: "individual" },
          updatePayload: { boosted_amount: 5000 },
          isCompletedTable: true,
          isBiddedBoost: false,
          effectiveCost: 25,
        })
      ).resolves.toBeUndefined();

      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("payment_boost_completed_ad_mirror_update_failed");
      expect(logged).toContain("payment_boost_completed_ad_archive_delete_failed");
    });

    it("throws on primary error and logs peer error in applyHighlightBoostUpdate", async () => {
      const events: string[] = [];
      const mockDb = makeSupabaseMock((table, op) => {
        if (table === "newsactive" && op === "update") {
          return { error: { message: "newsactive update error" } };
        }
        return { data: null, error: null };
      }, events);
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateAllHighlights: vi.fn(async () => {}) }));

      const { applyHighlightBoostUpdate } = await import("../payment/processPaymentHighlights");
      await expect(
        applyHighlightBoostUpdate({
          ad_id: "hl-1",
          user_email: "adv@paayh.com",
          hl: { id: "hl-1", campaign_days: 3, created_at: new Date().toISOString() },
          nextRetargetCap: 1,
          hlFloorNgn: 1000,
          effectiveRate: 1000,
          additional_days: 1,
          hlBoostPaid: 1000,
          country: "Nigeria",
          state: undefined,
          province: undefined,
          interest: undefined,
          sourceTable: "newsactive",
        })
      ).rejects.toMatchObject({ message: "newsactive update error" });
      expect(events).toEqual(["newsactive.update"]);

      vi.resetModules();
      const peerEvents: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockPeerDb = makeSupabaseMock((table, op) => {
        if (table === "news" && op === "update") {
          return { error: { message: "news peer error" } };
        }
        return { data: null, error: null };
      }, peerEvents);
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockPeerDb, supabaseReadOnly: mockPeerDb }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateAllHighlights: vi.fn(async () => {}) }));

      const { applyHighlightBoostUpdate: applyPeer } = await import("../payment/processPaymentHighlights");
      await applyPeer({
        ad_id: "hl-1",
        user_email: "adv@paayh.com",
        hl: { id: "hl-1", campaign_days: 3, created_at: new Date().toISOString() },
        nextRetargetCap: 1,
        hlFloorNgn: 1000,
        effectiveRate: 1000,
        additional_days: 1,
        hlBoostPaid: 1000,
        country: "Nigeria",
        state: undefined,
        province: undefined,
        interest: undefined,
        sourceTable: "newsactive",
      });
      expect(peerEvents).toEqual(["newsactive.update", "news.update"]);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("payment_boost_highlight_peer_update_failed"))).toBe(true);
    });
  });

  describe("Edge manageBoostAndList.handleBoostCampaignOrHighlight", () => {
    function loadManageBoost(overrides: {
      initializePayment?: any;
      deductWalletAtomic?: any;
      refundWalletAtomic?: any;
    }) {
      return loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            isAdminEmail: () => false,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn(async () => "tok") },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
            invalidateAdBudgetCacheEdge: vi.fn(async () => {}),
            invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
            invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
            syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic:
              overrides.deductWalletAtomic || vi.fn(async () => ({ success: true, newBalance: 9000 })),
            refundWalletAtomic: overrides.refundWalletAtomic || vi.fn(async () => ({ success: true })),
          },
          "../_shared/payoutProvider.ts": {
            initializePayment: overrides.initializePayment || vi.fn(),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "../_shared/userIdResolver.ts": {
            resolveUserIdByEmailEdge: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true })),
            checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: (u: string) => ({ valid: true, url: u }) },
          "../_shared/walletPin.ts": {
            verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })),
          },
          "./analytics.ts": {
            buildEdgeCampaignAnalyticsPayload: vi.fn(),
            computeAdSpendMetricsEdge: vi.fn(),
          },
          "./engagementPollVote.ts": {
            normalizePollCountsEdge: () => [],
            normalizePollOptionsEdge: () => [],
          },
          "./manageBoostPlan.ts": {
            buildBoostPlan: vi.fn(async () => ({
              ok: true,
              totalCost: 5000,
              effectiveCostPerUnit: 25,
              customPriorityNgn: 0,
              addImpNum: 200,
              addDays: 1,
              normalizedBoostFreqCap: 1,
              updateFields: { boosted_amount: 5000, is_boosted: true },
            })),
          },
        },
        env: { DENO_ENV: "test" },
      });
    }

    it("Edge card boost aborts BEFORE initializePayment when pending payments.insert fails", async () => {
      const events: string[] = [];
      const initSpy = vi.fn();
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-edge-1", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "payments" && op === "insert") {
          return { error: { message: "payments insert failed" } };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoost({ initializePayment: initSpy });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-edge-1", paymentMethod: "card" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(500);
      expect(events).toContain("payments.insert");
      expect(initSpy).not.toHaveBeenCalled();
    });

    it("Edge card boost inserts pending payment row BEFORE calling initializePayment and binds provider metadata", async () => {
      const events: string[] = [];
      const initSpy = vi.fn(async () => {
        events.push("gateway.initializePayment");
        return {
          success: true,
          provider: "kora",
          authorization_url: "https://checkout.korapay.com/pay/123",
          reference: "KORA-REF-99",
        };
      });
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-edge-2", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoost({ initializePayment: initSpy });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-edge-2", paymentMethod: "card" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(200);
      const insertIdx = events.indexOf("payments.insert");
      const initIdx = events.indexOf("gateway.initializePayment");
      const updateIdx = events.indexOf("payments.update");
      expect(insertIdx).toBeGreaterThan(-1);
      expect(initIdx).toBeGreaterThan(insertIdx);
      expect(updateIdx).toBeGreaterThan(initIdx);
    });

    it("Edge card boost marks pending payment row failed when initializePayment fails", async () => {
      const events: string[] = [];
      const updatePayloads: any[] = [];
      const initSpy = vi.fn(async () => {
        events.push("gateway.initializePayment");
        return { success: false, error: "gateway unavailable" };
      });
      const sb = makeSupabaseMock((table, op, payload) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-edge-2b", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "payments" && op === "update") {
          updatePayloads.push(payload);
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoost({ initializePayment: initSpy });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-edge-2b", paymentMethod: "card" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(502);
      expect(events.indexOf("payments.insert")).toBeLessThan(events.indexOf("gateway.initializePayment"));
      expect(events.indexOf("gateway.initializePayment")).toBeLessThan(events.indexOf("payments.update"));
      expect(updatePayloads).toEqual([{ status: "failed" }]);
    });

    it("Edge wallet boost preserves completed_ads on upsert error and logs mirror/delete/peer errors after success", async () => {
      const eventsFail: string[] = [];
      const refundFail = vi.fn(async () => ({ success: true }));
      const sbFail = makeSupabaseMock((table, op) => {
        if (table === "completed_ads" && op === "select") {
          return { data: { id: "ad-ec-1", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "addsactive" && op === "upsert") {
          return { error: { message: "upsert exploded" } };
        }
        return { data: null, error: null };
      }, eventsFail);
      const modFail = loadManageBoost({ refundWalletAtomic: refundFail });
      const resFail = await (modFail.handleBoostCampaignOrHighlight as any)(
        sbFail,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-1", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );
      expect(resFail.status).toBe(500);
      expect(refundFail).toHaveBeenCalledTimes(1);
      expect(eventsFail).not.toContain("completed_ads.delete");

      const eventsWarn: string[] = [];
      const refundWarn = vi.fn(async () => ({ success: true }));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sbWarn = makeSupabaseMock((table, op) => {
        if (table === "completed_ads" && op === "select") {
          return { data: { id: "ad-ec-2", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "adds" && op === "update") return { error: { message: "adds err" } };
        if (table === "completed_ads" && op === "delete") return { error: { message: "del err" } };
        return { data: null, error: null };
      }, eventsWarn);
      const modWarn = loadManageBoost({ refundWalletAtomic: refundWarn });
      const resWarn = await (modWarn.handleBoostCampaignOrHighlight as any)(
        sbWarn,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-2", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );
      expect(resWarn.status).toBe(200);
      expect(refundWarn).not.toHaveBeenCalled();
      expect(eventsWarn.indexOf("addsactive.upsert")).toBeLessThan(eventsWarn.indexOf("completed_ads.delete"));
      const logs = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logs).toContain("boost completed_ads mirror adds.update failed");
      expect(logs).toContain("boost completed_ads delete failed after reactivation");

      // Peer table update failure on active ad boost logs without refunding
      errSpy.mockClear();
      const eventsPeer: string[] = [];
      const refundPeer = vi.fn(async () => ({ success: true }));
      const sbPeer = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-ec-3", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "adds" && op === "update") return { error: { message: "peer adds err" } };
        return { data: null, error: null };
      }, eventsPeer);
      const modPeer = loadManageBoost({ refundWalletAtomic: refundPeer });
      const resPeer = await (modPeer.handleBoostCampaignOrHighlight as any)(
        sbPeer,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-3", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );
      expect(resPeer.status).toBe(200);
      expect(refundPeer).not.toHaveBeenCalled();
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("boost peer adds.update failed"))).toBe(true);

      // Primary table update failure on active ad boost refunds wallet and returns 500
      const eventsPrimaryErr: string[] = [];
      const refundPrimaryErr = vi.fn(async () => ({ success: true }));
      const sbPrimaryErr = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-ec-4", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "addsactive" && op === "update") return { error: { message: "primary addsactive err" } };
        return { data: null, error: null };
      }, eventsPrimaryErr);
      const modPrimaryErr = loadManageBoost({ refundWalletAtomic: refundPrimaryErr });
      const resPrimaryErr = await (modPrimaryErr.handleBoostCampaignOrHighlight as any)(
        sbPrimaryErr,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-4", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );
      expect(resPrimaryErr.status).toBe(500);
      expect(refundPrimaryErr).toHaveBeenCalledTimes(1);
      expect(eventsPrimaryErr).not.toContain("adds.update");
    });

    it("Edge wallet boost reports needsReconciliation and logs critical error when refundWalletAtomic returns success: false", async () => {
      const events: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const refundFail = vi.fn(async () => ({ success: false, error: "RPC timeout" }));
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-ec-ref-fail", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "addsactive" && op === "update") {
          return { error: { message: "primary write failed" } };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoost({ refundWalletAtomic: refundFail });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-ref-fail", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.needsReconciliation).toBe(true);
      expect(body.reference).toMatch(/^wallet_boost_/);
      expect(body.error).toMatch(/reconciliation/i);
      expect(body.error).not.toMatch(/wallet refunded/i);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("boost_refund_failed"))).toBe(true);
    });

    it("Edge card boost marks pending payment row failed and returns 502 when initializePayment throws", async () => {
      const events: string[] = [];
      const updatePayloads: any[] = [];
      const initSpy = vi.fn(async () => {
        events.push("gateway.initializePayment");
        throw new Error("network crash");
      });
      const sb = makeSupabaseMock((table, op, payload) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-edge-throw", user_email: "adv@paayh.com", ad_type: "individual" }, error: null };
        }
        if (table === "payments" && op === "update") {
          updatePayloads.push(payload);
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoost({ initializePayment: initSpy });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-edge-throw", paymentMethod: "card" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(502);
      expect(events.indexOf("payments.insert")).toBeLessThan(events.indexOf("gateway.initializePayment"));
      expect(events.indexOf("gateway.initializePayment")).toBeLessThan(events.indexOf("payments.update"));
      expect(updatePayloads).toEqual([{ status: "failed" }]);
    });

    it("Edge wallet boost does NOT reject or lose response when peer/delete throws after primary succeeded", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const refundSpy = vi.fn(async () => ({ success: true }));
      const sb = {
        from: vi.fn((table: string) => ({
          select: vi.fn(() =>
            makeChain(
              table === "completed_ads"
                ? { data: { id: "ad-ec-throw-del", user_email: "adv@paayh.com", ad_type: "individual" }, error: null }
                : { data: null, error: null }
            )
          ),
          upsert: vi.fn(() => makeChain({ data: null, error: null })),
          insert: vi.fn(() => makeChain({ data: null, error: null })),
          update: vi.fn(() =>
            table === "adds"
              ? { eq: vi.fn(() => Promise.reject(new Error("mirror network drop"))) }
              : makeChain({ data: null, error: null })
          ),
          delete: vi.fn(() =>
            table === "completed_ads"
              ? { eq: vi.fn(() => Promise.reject(new Error("delete network drop"))) }
              : makeChain({ data: null, error: null })
          ),
        })),
      };

      const mod = loadManageBoost({ refundWalletAtomic: refundSpy });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-ec-throw-del", paymentMethod: "wallet", pin: "1234" },
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" })
      );

      expect(res.status).toBe(200);
      expect(refundSpy).not.toHaveBeenCalled();
      const logs = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logs).toContain("boost completed_ads mirror adds.update failed");
      expect(logs).toContain("boost completed_ads delete failed after reactivation");
    });
  });

  describe("Edge paymentResourceActivator.activatePaidResource", () => {
    it("logs completed_ads.delete error on continue_campaign without failing activation", async () => {
      const events: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sb = makeSupabaseMock((table, op) => {
        if (table === "completed_ads" && op === "select") {
          return {
            data: { id: "ad-act-1", user_email: "adv@paayh.com", ad_type: "individual", display_mutual_button: false },
            error: null,
          };
        }
        if (table === "addsactive" && op === "upsert") {
          return { data: { id: "ad-act-1" }, error: null };
        }
        if (table === "completed_ads" && op === "delete") {
          return { error: { message: "delete failed" } };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadEdgeModule("supabase/functions/_shared/paymentResourceActivator.ts", {
        moduleExports: {
          "./cors.ts": { isAdminEmail: () => false },
          "./categoryPool.ts": {
            getCategoryBidZsetKeyEdge: () => "k",
            normalizeAdPoolCategoryEdge: () => "individual",
            resolveBidZsetCategoryEdge: () => "individual",
            syncBiddedAdActivationEdge: vi.fn(async () => ({
              synced: false,
              industry: "individual",
              bidPrice: 0,
            })),
          },
          "./adPricing.ts": {
            computeHighlightTierDailyNgnEdge: () => 1000,
            convertUsdToNgnEdge: (n: number) => n,
            getCanonicalHighlightFloorRateNgnEdge: () => 1000,
            getLocalizedAdFloorRateEdge: () => 15,
            getUserCurrencyEdge: () => "NGN",
            resolveUserPricingCountryEdge: async () => "Nigeria",
          },
        },
      });

      const res = await (mod.activatePaidResource as any)(
        sb,
        "continue_campaign",
        "adv@paayh.com",
        5000,
        { ad_id: "ad-act-1" }
      );
      expect(res.success).toBe(true);
      expect(events.indexOf("addsactive.upsert")).toBeLessThan(events.indexOf("completed_ads.delete"));
      expect(
        errSpy.mock.calls.some((c) =>
          String(c[0]).includes("continue_campaign completed_ads.delete failed")
        )
      ).toBe(true);
    });
  });
});
