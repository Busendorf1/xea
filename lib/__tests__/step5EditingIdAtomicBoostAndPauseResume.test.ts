import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mergeActiveAdEditCounters,
  mergeActiveHighlightEditCounters,
  isMissingRpcFunctionError,
} from "../ads/activeEditMerge";
import { evaluateHighlightWalletCost } from "../payment/walletPayActivations";

const REPO_ROOT = process.cwd();

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
) {
  const absPath = path.join(REPO_ROOT, relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/moderation.ts" || specifier === "./moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts");
    }
    if (specifier === "../_shared/userIdResolver.ts" || specifier === "./userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => "user-123", primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: envMap });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function makeChain(result: any = { data: null, error: null }) {
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    neq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    is: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
    single: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function makeFakeRedis() {
  const store = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const lists = new Map<string, string[]>();
  const deletedKeys: string[] = [];
  const zremCalls: Array<{ key: string; member: string }> = [];
  const zaddCalls: Array<{ key: string; score: number; member: string }> = [];

  const redis: any = {
    set: vi.fn(async (key: string, val: string, ...args: any[]) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === "NX");
      if (hasNx && store.has(key)) return null;
      store.set(key, val);
      return "OK";
    }),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        deletedKeys.push(k);
        if (store.delete(k)) count++;
      }
      return count;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) || 0) + 1;
      store.set(key, String(next));
      return next;
    }),
    lpush: vi.fn(async (key: string, val: string) => {
      const arr = lists.get(key) || [];
      arr.unshift(val);
      lists.set(key, arr);
      return arr.length;
    }),
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      const zs = zsets.get(key) || new Map<string, number>();
      zs.set(member, score);
      zsets.set(key, zs);
      zaddCalls.push({ key, score, member });
      return 1;
    }),
    zrem: vi.fn(async (key: string, member: string) => {
      zremCalls.push({ key, member });
      return zsets.get(key)?.delete(member) ? 1 : 0;
    }),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, expected: string) => {
      if (store.get(key) === expected) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => any> = [];
      const pipe: any = {
        zrem: (key: string, member: string) => {
          ops.push(() => {
            zremCalls.push({ key, member });
            return zsets.get(key)?.delete(member) ? 1 : 0;
          });
          return pipe;
        },
        zadd: (key: string, score: number, member: string) => {
          ops.push(() => {
            const zs = zsets.get(key) || new Map<string, number>();
            zs.set(member, score);
            zsets.set(key, zs);
            zaddCalls.push({ key, score, member });
            return 1;
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            deletedKeys.push(key);
            return store.delete(key) ? 1 : 0;
          });
          return pipe;
        },
        exec: async () => ops.map((fn) => [null, fn()]),
      };
      return pipe;
    }),
  };

  return { store, zsets, lists, deletedKeys, zremCalls, zaddCalls, redis };
}

describe("Step 5: editing_id counter preservation, atomic boosts, ledger safety & pause→resume", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Shared mergeActiveAdEditCounters / mergeActiveHighlightEditCounters & evaluateHighlightWalletCost", () => {
    it("preserves all live counters, rollover state, created_at, boost state, and matching poll votes", () => {
      const activeAd = {
        id: "active-1",
        created_at: "2026-01-01T00:00:00Z",
        last_reset_date: "2026-12-27",
        impression_count: 850,
        mutual_impression_count: 42,
        mutual_adds_count: 19,
        daily_impression_count: 120,
        fraud_intercepted_count: 7,
        clicks_phone: 3,
        clicks_whatsapp: 11,
        clicks_website: 22,
        clicks_share: 5,
        clicks_email: 2,
        clicks_product_cta: 9,
        clicks_ios: 1,
        clicks_android: 4,
        clicks_watch_now: 6,
        clicks_read_more: 8,
        clicks_poll: 30,
        bookmark_count: 14,
        pitch_request_count: 6,
        pending_pitch_count: 2,
        inquiry_bought_count: 4,
        inquiry_talking_count: 5,
        inquiry_not_yet_count: 3,
        is_rollover: true,
        broadening_stage: 2,
        rollover_started_at: "2026-12-20T00:00:00Z",
        rollover_notified_at: "2026-12-21T00:00:00Z",
        rollover_balance: 500,
        boosted_amount: 12500,
        is_boosted: true,
        boosted_at: "2026-12-25T12:00:00Z",
        poll_question: "Favorite color?",
        poll_options: ["Blue", "Green"],
        poll_vote_counts: [18, 12],
        poll_total_votes: 30,
      };
      const incomingDraft = {
        id: "draft-1",
        ad_content: "Updated copy",
        created_at: "2026-12-27T12:00:00Z",
        impression_count: 0,
        mutual_impression_count: 0,
        mutual_adds_count: 0,
        clicks_whatsapp: 0,
        bookmark_count: 0,
        pitch_request_count: 0,
        pending_pitch_count: 0,
        inquiry_bought_count: 0,
        inquiry_talking_count: 0,
        inquiry_not_yet_count: 0,
        boosted_amount: 0,
        poll_question: "Favorite color?",
        poll_options: ["Blue", "Green"],
        poll_vote_counts: [0, 0],
        poll_total_votes: 0,
      };

      const merged = mergeActiveAdEditCounters(incomingDraft, activeAd, {
        targetId: "active-1",
        isFreeAdmin: false,
        ownerUserId: "uid-1",
      });
      expect(merged.id).toBe("active-1");
      expect(merged.user_id).toBe("uid-1");
      expect(merged.ad_content).toBe("Updated copy");
      expect(merged.created_at).toBe("2026-01-01T00:00:00Z");
      expect(merged.last_reset_date).toBe("2026-12-27");
      expect(merged.impression_count).toBe(850);
      expect(merged.mutual_impression_count).toBe(42);
      expect(merged.mutual_adds_count).toBe(19);
      expect(merged.clicks_whatsapp).toBe(11);
      expect(merged.clicks_poll).toBe(30);
      expect(merged.bookmark_count).toBe(14);
      expect(merged.pitch_request_count).toBe(6);
      expect(merged.pending_pitch_count).toBe(2);
      expect(merged.inquiry_bought_count).toBe(4);
      expect(merged.inquiry_talking_count).toBe(5);
      expect(merged.inquiry_not_yet_count).toBe(3);
      expect(merged.is_rollover).toBe(true);
      expect(merged.broadening_stage).toBe(2);
      expect(merged.rollover_started_at).toBe("2026-12-20T00:00:00Z");
      expect(merged.rollover_notified_at).toBe("2026-12-21T00:00:00Z");
      expect(merged.rollover_balance).toBe(500);
      expect(merged.boosted_amount).toBe(12500);
      expect(merged.is_boosted).toBe(true);
      expect(merged.boosted_at).toBe("2026-12-25T12:00:00Z");
      expect(merged.poll_vote_counts).toEqual([18, 12]);
      expect(merged.poll_total_votes).toBe(30);

      // Changed poll options reset votes instead of keeping stale option counts
      const changedPoll = mergeActiveAdEditCounters(
        { ...incomingDraft, poll_options: ["Red", "Yellow"] },
        activeAd,
        { targetId: "active-1" }
      );
      expect(changedPoll.poll_vote_counts).toEqual([0, 0]);
      expect(changedPoll.poll_total_votes).toBe(0);
    });

    it("preserves highlight counters & created_at on active edit merge", () => {
      const mergedHl = mergeActiveHighlightEditCounters(
        {
          id: "draft-hl",
          title: "New Headline",
          created_at: "2026-12-27T12:00:00Z",
          impression_count: 0,
          boosted_amount: 0,
        },
        {
          id: "active-hl",
          created_at: "2026-12-01T00:00:00Z",
          impression_count: 420,
          boosted_amount: 5000,
          is_boosted: true,
          boosted_at: "2026-12-10T00:00:00Z",
        },
        { targetId: "active-hl" }
      );
      expect(mergedHl.id).toBe("active-hl");
      expect(mergedHl.title).toBe("New Headline");
      expect(mergedHl.created_at).toBe("2026-12-01T00:00:00Z");
      expect(mergedHl.impression_count).toBe(420);
      expect(mergedHl.boosted_amount).toBe(5000);
      expect(mergedHl.is_boosted).toBe(true);
      expect(mergedHl.boosted_at).toBe("2026-12-10T00:00:00Z");
    });

    it("tightens evaluateHighlightWalletCost USD tolerance from ₦750 ($0.50) to ₦16 (~$0.01)", () => {
      // Status highlight for USD user: verify exact rounded USD passes, while $0.50 / $0.05 underpayment fails
      const baseExpected = evaluateHighlightWalletCost({
        campaignDays: 1,
        highlightType: "status",
        isBidded: false,
        bidPrice: null,
        amountNum: 0,
        userCountry: "United States",
        isAdmin: true,
      });
      expect(baseExpected.ok).toBe(true);
      if (!baseExpected.ok) return;
      const expectedNgn = baseExpected.expectedCost;
      const roundedUsd = Math.round((expectedNgn / 1500) * 100) / 100;

      expect(
        evaluateHighlightWalletCost({
          campaignDays: 1,
          highlightType: "status",
          isBidded: false,
          bidPrice: null,
          amountNum: roundedUsd,
          userCountry: "United States",
          isAdmin: false,
        }).ok
      ).toBe(true);

      // Underpayment by $0.50 (₦750) or $0.05 (₦75) MUST fail
      expect(
        evaluateHighlightWalletCost({
          campaignDays: 1,
          highlightType: "status",
          isBidded: false,
          bidPrice: null,
          amountNum: Math.max(0.01, roundedUsd - 0.5),
          userCountry: "United States",
          isAdmin: false,
        }).ok
      ).toBe(false);
      expect(
        evaluateHighlightWalletCost({
          campaignDays: 1,
          highlightType: "status",
          isBidded: false,
          bidPrice: null,
          amountNum: Math.max(0.01, roundedUsd - 0.05),
          userCountry: "United States",
          isAdmin: false,
        }).ok
      ).toBe(false);
    });

    it("isMissingRpcFunctionError only matches 42883 / PGRST202, never timeouts or constraint errors", () => {
      expect(isMissingRpcFunctionError({ code: "42883", message: "missing" }, "apply_ad_boost_atomic")).toBe(true);
      expect(isMissingRpcFunctionError({ code: "PGRST202", message: "not found" }, "apply_ad_boost_atomic")).toBe(true);
      expect(isMissingRpcFunctionError({ code: "57014", message: "statement timeout" }, "apply_ad_boost_atomic")).toBe(false);
      expect(isMissingRpcFunctionError({ code: "23505", message: "duplicate key" }, "apply_ad_boost_atomic")).toBe(false);
      expect(
        isMissingRpcFunctionError({ message: "Could not find the function public.apply_ad_boost_atomic" }, "apply_ad_boost_atomic")
      ).toBe(true);
    });
  });

  describe("2. Card processSuccessfulPayment editing_id merge & lock:boost serialization", () => {
    it("merges publish_ad editing_id into live addsactive row without duplicating or wiping counters", async () => {
      const r = makeFakeRedis();
      const activeUpdates: Array<{ payload: any; idFilter?: string }> = [];
      const activeUpserts: any[] = [];
      const deletedDrafts: string[] = [];

      const activeRow = {
        id: "active-ad-1",
        user_email: "adv@paayh.com",
        created_at: "2026-01-10T00:00:00Z",
        impression_count: 500,
        mutual_impression_count: 25,
        mutual_adds_count: 10,
        clicks_whatsapp: 14,
        bookmark_count: 9,
        pitch_request_count: 4,
        pending_pitch_count: 1,
        inquiry_bought_count: 3,
        inquiry_talking_count: 2,
        inquiry_not_yet_count: 1,
        boosted_amount: 10000,
        is_boosted: true,
        boosted_at: "2026-12-20T00:00:00Z",
        last_reset_date: "2026-12-27",
        is_rollover: true,
        broadening_stage: 1,
        poll_question: "Q?",
        poll_options: ["A", "B"],
        poll_vote_counts: [7, 3],
        poll_total_votes: 10,
      };
      const draftRow = {
        id: "draft-ad-2",
        editing_id: "active-ad-1",
        user_email: "adv@paayh.com",
        ad_content: "New edited creative",
        ad_type: "individual",
        admin_statement: `APPROVED:${new Date().toISOString()}`,
        status: "approved_pending_publish",
        payment_status: "unpaid",
        impression_count: 0,
        clicks_whatsapp: 0,
        bookmark_count: 0,
        inquiry_bought_count: 0,
        boosted_amount: 0,
        poll_question: "Q?",
        poll_options: ["A", "B"],
        poll_vote_counts: [0, 0],
        poll_total_votes: 0,
      };

      const mockDb = {
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: vi.fn(() =>
                makeChain({
                  data: {
                    id: "pay-1",
                    status: "pending",
                    amount: 5000,
                    user_email: "adv@paayh.com",
                    type: "publish_ad",
                    metadata: { adId: "draft-ad-2" },
                  },
                  error: null,
                })
              ),
              update: vi.fn(() => makeChain({ data: { id: "pay-1" }, error: null })),
            };
          }
          if (table === "adds") {
            return {
              select: vi.fn(() => makeChain({ data: draftRow, error: null })),
              delete: vi.fn(() => {
                const c: any = {
                  eq: vi.fn((col: string, val: string) => {
                    if (col === "id") deletedDrafts.push(val);
                    return c;
                  }),
                  then: (res: any) => Promise.resolve({ error: null }).then(res),
                };
                return c;
              }),
            };
          }
          if (table === "addsactive") {
            return {
              select: vi.fn(() => makeChain({ data: activeRow, error: null })),
              update: vi.fn((payload: any) => {
                const entry: { payload: any; idFilter?: string } = { payload };
                activeUpdates.push(entry);
                const c: any = {
                  eq: vi.fn((col: string, val: string) => {
                    if (col === "id") entry.idFilter = val;
                    return c;
                  }),
                  select: vi.fn(() => makeChain({ data: [{ ...payload }], error: null })),
                };
                return c;
              }),
              upsert: vi.fn((rows: any[]) => {
                activeUpserts.push(...rows);
                return { select: vi.fn(() => makeChain({ data: rows, error: null })) };
              }),
            };
          }
          return {
            select: vi.fn(() => makeChain({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: null })),
          };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: r.redis,
        isRedisReady: () => true,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-adv"),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({
        syncBiddedAdActivation: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
      }));
      vi.doMock("@/lib/impressions/budgetReservation", () => ({
        invalidateAdBudgetCache: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchFeedDropWebhook: vi.fn(async () => {}),
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        recordPaayhPlatformFee: vi.fn(async () => ({ recorded: true, feeAmountNgn: 10 })),
      }));

      const { processSuccessfulPayment } = await import("../payment/processPayment");
      const res = await processSuccessfulPayment("ref-edit-1", {}, 5000);
      expect(res).toEqual({ success: true });
      expect(activeUpserts).toHaveLength(0);
      expect(activeUpdates).toHaveLength(1);
      expect(activeUpdates[0].idFilter).toBe("active-ad-1");
      const p = activeUpdates[0].payload;
      expect(p.admin_statement).toBeNull();
      expect(p.created_at).toBe("2026-01-10T00:00:00Z");
      expect(p.impression_count).toBe(500);
      expect(p.mutual_impression_count).toBe(25);
      expect(p.mutual_adds_count).toBe(10);
      expect(p.clicks_whatsapp).toBe(14);
      expect(p.bookmark_count).toBe(9);
      expect(p.pitch_request_count).toBe(4);
      expect(p.pending_pitch_count).toBe(1);
      expect(p.inquiry_bought_count).toBe(3);
      expect(p.inquiry_talking_count).toBe(2);
      expect(p.inquiry_not_yet_count).toBe(1);
      expect(p.boosted_amount).toBe(10000);
      expect(p.poll_vote_counts).toEqual([7, 3]);
      expect(p.poll_total_votes).toBe(10);
      expect(deletedDrafts).toContain("draft-ad-2");
    });

    it("acquires lock:boost:<adId>, rolls back claim on contention, and fails closed on Redis error", async () => {
      const r = makeFakeRedis();
      const paymentUpdates: any[] = [];
      const mockDb = {
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: vi.fn(() =>
                makeChain({
                  data: {
                    id: "pay-boost-1",
                    status: "pending",
                    amount: 5000,
                    user_email: "adv@paayh.com",
                    type: "boost_campaign",
                    metadata: { ad_id: "ad-busy-1", additional_impressions: 100 },
                  },
                  error: null,
                })
              ),
              update: vi.fn((payload: any) => {
                paymentUpdates.push(payload);
                return makeChain({ data: { id: "pay-boost-1" }, error: null });
              }),
            };
          }
          return { select: vi.fn(() => makeChain({ data: null, error: null })) };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: r.redis,
        isRedisReady: () => true,
        scanDeletePattern: vi.fn(async () => 0),
      }));

      // Pre-hold lock:boost:ad-busy-1 by another worker
      r.store.set("lock:boost:ad-busy-1", "other-owner-token");
      const { processSuccessfulPayment } = await import("../payment/processPayment");
      await expect(processSuccessfulPayment("ref-boost-contend", {}, 5000)).rejects.toThrow(
        /currently in progress/i
      );
      // Must roll payment claim back to pending and release proc lock (NOT the other worker's boost lock!)
      expect(paymentUpdates.some((u) => u.status === "pending")).toBe(true);
      expect(r.store.get("lock:boost:ad-busy-1")).toBe("other-owner-token");
      expect(r.store.has("lock:payment_proc:ref-boost-contend")).toBe(false);
    });
  });

  describe("3. Card publish_highlight editing_id merge & hl:meta + hl:highest_bid:* cleanup", () => {
    it("merges publish_highlight editing_id and clears hl:meta:<id> and hl:highest_bid:*", async () => {
      const r = makeFakeRedis();
      r.store.set("hl:meta:active-hl-1", "cached");
      r.store.set("hl:meta:draft-hl-2", "cached");
      r.store.set("hl:highest_bid:tech", "999");

      const hlUpdates: any[] = [];
      const hlUpserts: any[] = [];
      const invalidateAllMock = vi.fn(async () => {
        r.store.delete("hl:highest_bid:tech");
      });

      const mockDb = {
        from: vi.fn((table: string) => {
          if (table === "news") {
            return {
              select: vi.fn(() =>
                makeChain({
                  data: {
                    id: "draft-hl-2",
                    editing_id: "active-hl-1",
                    user_email: "adv@paayh.com",
                    title: "Updated HL",
                    campaign_days: 3,
                    admin_statement: `APPROVED:${new Date().toISOString()}`,
                    impression_count: 0,
                    boosted_amount: 0,
                  },
                  error: null,
                })
              ),
              delete: vi.fn(() => makeChain({ error: null })),
            };
          }
          if (table === "newsactive") {
            return {
              select: vi.fn(() =>
                makeChain({
                  data: {
                    id: "active-hl-1",
                    user_email: "adv@paayh.com",
                    created_at: "2026-12-01T00:00:00Z",
                    impression_count: 321,
                    boosted_amount: 4500,
                    is_boosted: true,
                    boosted_at: "2026-12-10T00:00:00Z",
                  },
                  error: null,
                })
              ),
              update: vi.fn((payload: any) => {
                hlUpdates.push(payload);
                return makeChain({ error: null });
              }),
              upsert: vi.fn((rows: any[]) => {
                hlUpserts.push(...rows);
                return makeChain({ error: null });
              }),
            };
          }
          return {
            select: vi.fn(() => makeChain({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: null })),
          };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: r.redis,
        isRedisReady: () => true,
        scanDeletePattern: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: invalidateAllMock,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-adv"),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));

      const { processPublishHighlightPayment } = await import("../payment/processPaymentHighlights");
      await processPublishHighlightPayment({ highlightId: "draft-hl-2" }, "adv@paayh.com", 1000);
      expect(hlUpserts).toHaveLength(0);
      expect(hlUpdates).toHaveLength(1);
      expect(hlUpdates[0].id).toBe("active-hl-1");
      expect(hlUpdates[0].impression_count).toBe(321);
      expect(hlUpdates[0].boosted_amount).toBe(4500);
      expect(hlUpdates[0].created_at).toBe("2026-12-01T00:00:00Z");
      expect(hlUpdates[0].admin_statement).toBeNull();
      expect(invalidateAllMock).toHaveBeenCalledTimes(1);
      expect(r.store.has("hl:meta:active-hl-1")).toBe(false);
      expect(r.store.has("hl:meta:draft-hl-2")).toBe(false);
      expect(r.store.has("hl:highest_bid:tech")).toBe(false);
    });
  });

  describe("4. Admin approve_ad & approve_highlight for paid editing_id rows", () => {
    it("Admin approve_ad merges paid editing_id row into parent addsactive row preserving live counters", async () => {
      const updates: any[] = [];
      const upserts: any[] = [];
      const activeParent = {
        id: "parent-ad-1",
        user_email: "adv@paayh.com",
        created_at: "2026-11-01T00:00:00Z",
        impression_count: 900,
        mutual_adds_count: 17,
        bookmark_count: 20,
        pitch_request_count: 8,
        pending_pitch_count: 3,
        inquiry_bought_count: 5,
        inquiry_talking_count: 4,
        inquiry_not_yet_count: 2,
        boosted_amount: 15000,
        is_boosted: true,
        is_rollover: true,
        broadening_stage: 2,
      };
      const pendingPaidEdit = {
        id: "draft-edit-9",
        editing_id: "parent-ad-1",
        user_email: "adv@paayh.com",
        ad_content: "Approved paid edit",
        payment_status: "paid",
        impression_count: 0,
        bookmark_count: 0,
        inquiry_bought_count: 0,
        boosted_amount: 0,
      };

      const mockDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn(() => ({
            eq: vi.fn((_c: string, v: string) => ({
              maybeSingle: vi.fn(async () => {
                if (table === "adds" && v === "draft-edit-9") return { data: pendingPaidEdit, error: null };
                if (table === "addsactive" && v === "parent-ad-1") return { data: activeParent, error: null };
                return { data: null, error: null };
              }),
            })),
          })),
          update: vi.fn((payload: any) => {
            updates.push(payload);
            return {
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  maybeSingle: vi.fn(async () => ({ data: payload, error: null })),
                })),
              })),
            };
          }),
          upsert: vi.fn((rows: any[]) => {
            upserts.push(...rows);
            return {
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: rows[0], error: null })),
              })),
            };
          }),
          delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      };

      vi.doMock("../utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("../notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("../webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
        dispatchFeedDropWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("../admin/adminCampaignShared", async () => {
        const actual = await vi.importActual<any>("../admin/adminCampaignShared");
        return { ...actual, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });
      vi.doMock("../admin/adminCampaignEditAndDirect", () => ({
        handleDirectPostAd: vi.fn(),
        handleSaveAdEdit: vi.fn(),
        syncActiveAdBiddedState: vi.fn(async () => {}),
      }));

      const { handleAdminAdCampaignAction } = await import("../admin/adminCampaignAdActions");
      const res = await handleAdminAdCampaignAction(
        "approve_ad",
        "admin@paayh.com",
        "2026-12-27T12:00:00Z",
        "draft-edit-9"
      );
      expect(res.status).toBe(200);
      expect(upserts).toHaveLength(0);
      expect(updates).toHaveLength(1);
      expect(updates[0].id).toBe("parent-ad-1");
      expect(updates[0].impression_count).toBe(900);
      expect(updates[0].mutual_adds_count).toBe(17);
      expect(updates[0].bookmark_count).toBe(20);
      expect(updates[0].pitch_request_count).toBe(8);
      expect(updates[0].pending_pitch_count).toBe(3);
      expect(updates[0].inquiry_bought_count).toBe(5);
      expect(updates[0].inquiry_talking_count).toBe(4);
      expect(updates[0].inquiry_not_yet_count).toBe(2);
      expect(updates[0].boosted_amount).toBe(15000);
      expect(updates[0].created_at).toBe("2026-11-01T00:00:00Z");
      expect(updates[0].admin_statement).toBeNull();
    });

    it("Admin approve_highlight merges paid editing_id row into parent newsactive preserving counters", async () => {
      const updates: any[] = [];
      const upserts: any[] = [];
      const mockDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn(() => ({
            eq: vi.fn((_c: string, v: string) => ({
              maybeSingle: vi.fn(async () => {
                if (table === "news" && v === "draft-hl-9") {
                  return {
                    data: {
                      id: "draft-hl-9",
                      editing_id: "parent-hl-1",
                      user_email: "adv@paayh.com",
                      title: "New HL",
                      campaign_days: 5,
                      payment_status: "paid",
                      impression_count: 0,
                      boosted_amount: 0,
                    },
                    error: null,
                  };
                }
                if (table === "newsactive" && v === "parent-hl-1") {
                  return {
                    data: {
                      id: "parent-hl-1",
                      user_email: "adv@paayh.com",
                      created_at: "2026-12-01T00:00:00Z",
                      impression_count: 777,
                      boosted_amount: 6000,
                      is_boosted: true,
                    },
                    error: null,
                  };
                }
                return { data: null, error: null };
              }),
            })),
          })),
          update: vi.fn((payload: any) => {
            updates.push(payload);
            return { eq: vi.fn(async () => ({ error: null })) };
          }),
          upsert: vi.fn((rows: any[]) => {
            upserts.push(...rows);
            return Promise.resolve({ error: null });
          }),
          delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      };

      vi.doMock("../utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("../notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("../webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("../admin/adminCampaignShared", async () => {
        const actual = await vi.importActual<any>("../admin/adminCampaignShared");
        return { ...actual, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });

      const { handleAdminHighlightCampaignAction } = await import("../admin/adminCampaignHighlightActions");
      const res = await handleAdminHighlightCampaignAction(
        "approve_highlight",
        "admin@paayh.com",
        "2026-12-27T12:00:00Z",
        "draft-hl-9"
      );
      expect(res.status).toBe(200);
      expect(upserts).toHaveLength(0);
      expect(updates).toHaveLength(1);
      expect(updates[0].id).toBe("parent-hl-1");
      expect(updates[0].impression_count).toBe(777);
      expect(updates[0].boosted_amount).toBe(6000);
      expect(updates[0].created_at).toBe("2026-12-01T00:00:00Z");
      expect(updates[0].admin_statement).toBeNull();
    });
  });

  describe("5. GET /api/campaigns/details live counter overlay", () => {
    it("overlays inquiry_*_count, bookmark_count, pitch counts, mutual_adds_count, rollover, created_at & reset daily count", async () => {
      const mockDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn(() =>
            makeChain({
              data:
                table === "adds"
                  ? {
                      id: "ad-det-1",
                      user_email: "adv@paayh.com",
                      created_at: "2026-12-27T10:00:00Z",
                      daily_impression_count: 50,
                      impression_count: 10,
                      bookmark_count: 0,
                      inquiry_bought_count: 0,
                      total_cost: 25000,
                      boosted_amount: 0,
                    }
                  : {
                      id: "ad-det-1",
                      user_email: "adv@paayh.com",
                      created_at: "2026-12-01T00:00:00Z",
                      daily_impression_count: 0, // reset at midnight
                      last_reset_date: "2026-12-27",
                      impression_count: 600,
                      mutual_impression_count: 35,
                      mutual_adds_count: 18,
                      bookmark_count: 12,
                      pitch_request_count: 5,
                      pending_pitch_count: 2,
                      inquiry_bought_count: 3,
                      inquiry_talking_count: 4,
                      inquiry_not_yet_count: 1,
                      is_rollover: true,
                      broadening_stage: 1,
                      rollover_balance: 300,
                      boosted_amount: 5000,
                      is_boosted: true,
                      total_cost: 25000,
                    },
              error: null,
            })
          ),
        })),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { GET } = await import("../../app/api/campaigns/details/route");
      const res = await GET(new NextRequest("http://localhost:3000/api/campaigns/details?id=ad-det-1"));
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.ad.created_at).toBe("2026-12-01T00:00:00Z");
      expect(json.ad.daily_impression_count).toBe(0);
      expect(json.ad.mutual_impression_count).toBe(35);
      expect(json.ad.mutual_adds_count).toBe(18);
      expect(json.ad.bookmark_count).toBe(12);
      expect(json.ad.pitch_request_count).toBe(5);
      expect(json.ad.pending_pitch_count).toBe(2);
      expect(json.ad.inquiry_bought_count).toBe(3);
      expect(json.ad.inquiry_talking_count).toBe(4);
      expect(json.ad.inquiry_not_yet_count).toBe(1);
      expect(json.ad.is_rollover).toBe(true);
      expect(json.ad.rollover_balance).toBe(300);
      expect(json.originalTotalCost).toBe(30000);
    });
  });

  describe("6. Boost fail-closed locks, atomic SQL RPC migration, metadata & ledger safety", () => {
    it("POST /api/campaigns/boost fails closed (503) when Redis lock throws", async () => {
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => {
            throw new Error("ECONNRESET");
          }),
        },
        isRedisReady: () => true,
      }));

      const { POST } = await import("../../app/api/campaigns/boost/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/boost", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adId: "ad-1", additionalImpressions: 100 }),
        })
      );
      expect(res.status).toBe(503);
    });

    it("migration 20261227140000_atomic_boost_increments_step5.sql enforces security & atomicity contracts", () => {
      const sql = readFile("supabase/migrations/20261227140000_atomic_boost_increments_step5.sql");
      expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.boost_applied_ops");
      expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.apply_ad_boost_atomic");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.apply_highlight_boost_atomic");
      expect(sql).toContain("SET search_path = public, pg_temp");
      expect(sql).toContain("SET statement_timeout = '10s'");
      expect(sql).toContain("SET lock_timeout = '2s'");
      expect(sql).toContain("pg_advisory_xact_lock");
      expect(sql).toContain("DELETE FROM public.addscompleted WHERE id = p_ad_id");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.apply_ad_boost_atomic");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.apply_highlight_boost_atomic");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.apply_ad_boost_atomic");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.apply_highlight_boost_atomic");
      // Ensure non-admin total_cost is never incremented
      expect(sql).toContain("ELSE COALESCE((v_row->>'total_cost')::numeric, 0)");
    });

    it("boostHelpers rejects unsupported explicit currency and falls back strictly on 42883/PGRST202 (never 57014)", async () => {
      const { computeBoostPricingAndPayload } = await import("../ads/boostHelpers");
      const badCur = await computeBoostPricingAndPayload({
        ad: { id: "ad-1", ad_type: "individual", impressions: 1000, cost_per_impression: 25 },
        isHighlight: false,
        userCountry: "Nigeria",
        currency: "EUR",
        addImpressionsNum: 100,
        addDaysNum: 0,
      });
      expect(badCur.error).toMatch(/unsupported currency/i);

      vi.resetModules();
      const timeoutDb = {
        rpc: vi.fn(async () => ({ data: null, error: { code: "57014", message: "statement timeout" } })),
        from: vi.fn(() => {
          throw new Error("Should NOT fall back to JS UPDATE on 57014!");
        }),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: timeoutDb }));
      vi.doMock("@/lib/redis", () => ({ default: makeFakeRedis().redis, isRedisReady: () => false }));

      const helpers = await import("../ads/boostHelpers");
      await expect(
        helpers.applyCampaignBoostDatabaseUpdates({
          ad: { id: "ad-1", ad_type: "individual", impressions: 1000 },
          adId: "ad-1",
          emailLower: "adv@paayh.com",
          isHighlight: false,
          sourceTable: "addsactive",
          updatePayload: { impressions: 1100, cost_per_impression: 25 },
          effectiveCost: 25,
          adFloorRate: 15,
          addImpressionsNum: 100,
          boostAmount: 2500,
        })
      ).rejects.toMatchObject({ code: "57014" });
    });

    it("executeBoostWalletPayment passes 'boost_highlight', writes double-entry ledger, retries payments.insert, and flags reconciliation", async () => {
      const r = makeFakeRedis();
      const spendMock = vi.fn(async () => ({ success: true, newBalance: 45000 }));
      const rpcMock = vi.fn(async () => ({ data: { success: true }, error: null }));
      let payInsertAttempts = 0;

      const mockDb = {
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              insert: vi.fn(async () => {
                payInsertAttempts++;
                return { error: { code: "08006", message: "connection failure" } };
              }),
            };
          }
          return {
            insert: vi.fn(async () => ({ error: null })),
            update: vi.fn(() => makeChain({ error: null })),
            delete: vi.fn(() => makeChain({ error: null })),
          };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({ default: r.redis, isRedisReady: () => true }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: spendMock,
        refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        invalidateAllHighlights: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-hl-1"),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));

      const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
      const res = await executeBoostWalletPayment({
        req: new NextRequest("http://localhost:3000/api/campaigns/boost", { method: "POST" }),
        ad: { id: "hl-1", user_email: "adv@paayh.com", campaign_days: 3 },
        adId: "hl-1",
        emailLower: "adv@paayh.com",
        isHighlight: true,
        sourceTable: "newsactive",
        updatePayload: { campaign_days: 5, boosted_amount: 2000 },
        effectiveCost: 1000,
        adFloorRate: 15,
        totalCost: 2000,
        addImpressionsNum: 0,
        addDaysNum: 2,
      });
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.ledgerSyncPending).toBe(true);
      expect(spendMock).toHaveBeenCalledWith(
        "adv@paayh.com",
        2000,
        "boost_highlight",
        expect.stringMatching(/^wallet_boost_/)
      );
      expect(payInsertAttempts).toBe(2);
      expect(r.lists.get("reconciliation:missing_boost_payments")?.length).toBe(1);
      expect(rpcMock).toHaveBeenCalledWith(
        "write_double_entry_ledger_pair",
        expect.objectContaining({
          p_sender_email: "adv@paayh.com",
          p_recipient_email: "platform@paayh.com",
          p_amount_kobo: 200000,
        })
      );
    });

    it("executeBoostCardCheckout includes newCostPerImpression metadata for ad boosts", async () => {
      const insertedPay: any[] = [];
      const mockDb = {
        from: vi.fn((table: string) => ({
          insert: vi.fn(async (row: any) => {
            if (table === "payments") insertedPay.push(row);
            return { error: null };
          }),
          update: vi.fn(() => makeChain({ error: null })),
        })),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({ default: makeFakeRedis().redis, isRedisReady: () => false }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-1") }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          initializePayment: vi.fn(async () => ({
            authorization_url: "https://checkout.korapay.com/abc",
            reference: "kora_1",
          })),
        },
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
        effectiveCost: 40,
        adFloorRate: 25,
        totalCost: 4000,
        addImpressionsNum: 100,
        addDaysNum: 1,
      });
      expect(res.status).toBe(200);
      expect(insertedPay[0].metadata.newCostPerImpression).toBe(40);
      expect(insertedPay[0].metadata.cost_per_impression).toBe(40);
      expect(insertedPay[0].metadata.currency).toBe("NGN");
    });

    it("Edge paymentResourceActivator clears admin_statement:null on active edits and supports completed_ads & news boosts", async () => {
      const updatesByTable: Record<string, any[]> = {};
      const deletesByTable: string[] = [];
      const rpcCalls: Array<{ fn: string; args: any }> = [];

      const sb = {
        rpc: vi.fn(async (fn: string, args: any) => {
          rpcCalls.push({ fn, args });
          return { data: { success: true, industry: "business", cost_per_impression: 50, bid_price: 50, is_bidded: true, is_admin_post: false }, error: null };
        }),
        from: vi.fn((table: string) => ({
          select: vi.fn(() => {
            if (table === "addsactive") return makeChain({ data: null, error: null });
            if (table === "completed_ads") {
              return makeChain({
                data: {
                  id: "comp-ad-1",
                  user_email: "adv@paayh.com",
                  ad_type: "business",
                  impressions: 500,
                  impression_count: 500,
                  cost_per_impression: 50,
                  is_paused: true,
                },
                error: null,
              });
            }
            if (table === "newsactive") return makeChain({ data: null, error: null });
            if (table === "news") {
              return makeChain({
                data: {
                  id: "queue-hl-1",
                  user_email: "adv@paayh.com",
                  highlight_type: "status",
                  campaign_days: 2,
                  total_cost: 2000,
                  boosted_amount: 0,
                  payment_status: "paid",
                  approved_at: "2026-12-27T00:00:00Z",
                  is_paused: false,
                },
                error: null,
              });
            }
            return makeChain({ data: null, error: null });
          }),
          update: vi.fn((p: any) => {
            (updatesByTable[table] ||= []).push(p);
            return makeChain({ error: null });
          }),
          upsert: vi.fn(() => makeChain({ error: null })),
          delete: vi.fn(() => {
            deletesByTable.push(table);
            return makeChain({ error: null });
          }),
        })),
      };

      const { activatePaidResource } = loadEdgeModule(
        "supabase/functions/_shared/paymentResourceActivator.ts",
        {
          moduleExports: {
            "./cors.ts": { isAdminEmail: () => false },
            "./categoryPool.ts": {
              getCategoryBidZsetKeyEdge: (c: string) => `bids:zset:${c}`,
              normalizeAdPoolCategoryEdge: () => "business",
              resolveBidZsetCategoryEdge: () => "business",
              syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: true, industry: "business", bidPrice: 50 })),
            },
            "./adPricing.ts": {
              computeHighlightTierDailyNgnEdge: () => 1000,
              convertUsdToNgnEdge: (v: number) => v * 1500,
              getCanonicalHighlightFloorRateNgnEdge: () => 1000,
              getLocalizedAdFloorRateEdge: () => 25,
              getUserCurrencyEdge: () => "NGN",
              resolveUserPricingCountryEdge: async () => "Nigeria",
            },
          },
        }
      ) as any;

      const adRes = await activatePaidResource(sb, "boost_campaign", "adv@paayh.com", 5000, {
        ad_id: "comp-ad-1",
        additional_impressions: 100,
        newCostPerImpression: 50,
        boost_reference: "BOOST-comp-1",
      });
      expect(adRes.success).toBe(true);
      expect(rpcCalls[0].fn).toBe("apply_ad_boost_atomic");
      expect(rpcCalls[0].args.p_source_table).toBe("completed_ads");
      expect(rpcCalls[0].args.p_reference).toBe("BOOST-comp-1");

      const hlRes = await activatePaidResource(sb, "boost_highlight", "adv@paayh.com", 2000, {
        highlight_id: "queue-hl-1",
        additional_days: 2,
        boost_reference: "BOOST-hl-1",
      });
      expect(hlRes.success).toBe(true);
      expect(rpcCalls[1].fn).toBe("apply_highlight_boost_atomic");
      expect(rpcCalls[1].args.p_source_table).toBe("news");
      expect(rpcCalls[1].args.p_reference).toBe("BOOST-hl-1");

      // Source contract check: Edge active edit clears admin_statement: null and manageBoostAndList passes currency: "NGN"
      const activatorSrc = readFile("supabase/functions/_shared/paymentResourceActivator.ts");
      expect(activatorSrc).not.toContain("admin_statement: draft.admin_statement");
      const manageSrc = readFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
      expect(manageSrc).toMatch(/currency:\s*"NGN",\s*boost_reference:\s*boostRef,/);
      expect(manageSrc).toContain("write_double_entry_ledger_pair");
      expect(manageSrc).toContain("apply_ad_boost_atomic");
      expect(manageSrc).toContain("apply_highlight_boost_atomic");
    });

    it("covers Step 5 re-audit fixes: midnight reset, pending_pitch gauge, editing_id lookup errors, USD boost_campaign, draft guard, p_floor_ngn, null balance_kobo & SQL guards", async () => {
      // 1. mergeActiveAdEditCounters honors newer last_reset_date & live pending_pitch_count
      const mergedReset = mergeActiveAdEditCounters(
        {
          id: "draft-r",
          last_reset_date: "2026-12-26",
          daily_impression_count: 200,
          pending_pitch_count: 5,
          pitch_request_count: 5,
        },
        {
          id: "active-r",
          last_reset_date: "2026-12-27",
          daily_impression_count: 0,
          pending_pitch_count: 1,
          pitch_request_count: 7,
        },
        { targetId: "active-r" }
      );
      expect(mergedReset.last_reset_date).toBe("2026-12-27");
      expect(mergedReset.daily_impression_count).toBe(0);
      expect(mergedReset.pending_pitch_count).toBe(1);
      expect(mergedReset.pitch_request_count).toBe(7);

      // 2. SQL migration security/overflow/replay guards
      const sql = readFile("supabase/migrations/20261227140000_atomic_boost_increments_step5.sql");
      expect(sql).toContain("IDEMPOTENCY_CONFLICT");
      expect(sql).toContain("v_already_applied_target <> p_ad_id");
      expect(sql).toContain("v_already_applied_target <> p_highlight_id");
      expect(sql).toContain("LEAST(");
      expect(sql).toContain("2147483647");
      expect(sql).toContain("v_applied_days");
      expect(sql).toContain("v_peer_col_type");
      expect(sql).toContain("^[0-9]+(\\.[0-9]+)?$");

      // 3. processPayment throws on editing_id lookup DB error and on lock:boost Redis throw (rolls back claim to pending)
      {
        vi.resetModules();
        const r = makeFakeRedis();
        const paymentUpdates: any[] = [];
        let activeUpserts = 0;
        const mockDb = {
          from: vi.fn((table: string) => {
            if (table === "payments") {
              return {
                select: vi.fn(() =>
                  makeChain({
                    data: {
                      id: "pay-err-1",
                      status: "pending",
                      amount: 5000,
                      user_email: "adv@paayh.com",
                      type: "publish_ad",
                      metadata: { adId: "draft-err-1" },
                    },
                    error: null,
                  })
                ),
                update: vi.fn((p: any) => {
                  paymentUpdates.push(p);
                  return makeChain({ data: { id: "pay-err-1" }, error: null });
                }),
              };
            }
            if (table === "adds") {
              return {
                select: vi.fn(() =>
                  makeChain({
                    data: {
                      id: "draft-err-1",
                      editing_id: "active-err-1",
                      user_email: "adv@paayh.com",
                      ad_type: "individual",
                      admin_statement: `APPROVED:${new Date().toISOString()}`,
                    },
                    error: null,
                  })
                ),
              };
            }
            if (table === "addsactive") {
              return {
                select: vi.fn(() =>
                  makeChain({ data: null, error: { code: "57014", message: "statement timeout" } })
                ),
                upsert: vi.fn(() => {
                  activeUpserts++;
                  return { select: vi.fn(() => makeChain({ data: [], error: null })) };
                }),
              };
            }
            return { select: vi.fn(() => makeChain({ data: null, error: null })) };
          }),
        };
        vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
        vi.doMock("@/lib/redis", () => ({ default: r.redis, isRedisReady: () => true, scanDeletePattern: vi.fn(async () => 0) }));
        vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-1") }));
        const { processSuccessfulPayment } = await import("../payment/processPayment");
        await expect(processSuccessfulPayment("ref-edit-dberr", {}, 5000)).rejects.toMatchObject({ code: "57014" });
        expect(activeUpserts).toBe(0);
        expect(paymentUpdates.some((u) => u.status === "pending")).toBe(true);
      }
      {
        vi.resetModules();
        const paymentUpdates: any[] = [];
        const throwingRedis = {
          set: vi.fn(async (key: string) => {
            if (key.startsWith("lock:boost:")) throw new Error("REDIS_DOWN");
            return "OK";
          }),
          eval: vi.fn(async () => 1),
          del: vi.fn(async () => 1),
        };
        const mockDb = {
          from: vi.fn((table: string) => {
            if (table === "payments") {
              return {
                select: vi.fn(() =>
                  makeChain({
                    data: {
                      id: "pay-lockerr-1",
                      status: "pending",
                      amount: 5000,
                      user_email: "adv@paayh.com",
                      type: "boost_campaign",
                      metadata: { ad_id: "ad-lockerr-1", additional_impressions: 100 },
                    },
                    error: null,
                  })
                ),
                update: vi.fn((p: any) => {
                  paymentUpdates.push(p);
                  return makeChain({ data: { id: "pay-lockerr-1" }, error: null });
                }),
              };
            }
            return { select: vi.fn(() => makeChain({ data: null, error: null })) };
          }),
        };
        vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
        vi.doMock("@/lib/redis", () => ({ default: throwingRedis, isRedisReady: () => true, scanDeletePattern: vi.fn(async () => 0) }));
        const { processSuccessfulPayment } = await import("../payment/processPayment");
        await expect(processSuccessfulPayment("ref-boost-lockerr", {}, 5000)).rejects.toThrow(/temporarily unavailable/i);
        expect(paymentUpdates.some((u) => u.status === "pending")).toBe(true);
      }

      // 4. processPayment editing_id falls back to select('*') on 42703 and preserves counters; non-admin $0 keeps boosted_amount
      {
        vi.resetModules();
        const r = makeFakeRedis();
        const activeUpdates: any[] = [];
        let selectCalls = 0;
        const mockDb = {
          from: vi.fn((table: string) => {
            if (table === "payments") {
              return {
                select: vi.fn(() =>
                  makeChain({
                    data: {
                      id: "pay-42703-1",
                      status: "pending",
                      amount: 0,
                      user_email: "adv@paayh.com",
                      type: "publish_ad",
                      metadata: { adId: "draft-42703-1" },
                    },
                    error: null,
                  })
                ),
                update: vi.fn(() => makeChain({ data: { id: "pay-42703-1" }, error: null })),
              };
            }
            if (table === "adds") {
              return {
                select: vi.fn(() =>
                  makeChain({
                    data: {
                      id: "draft-42703-1",
                      editing_id: "active-42703-1",
                      user_email: "adv@paayh.com",
                      ad_type: "individual",
                      is_admin_post: false,
                      total_cost: 25000,
                      boosted_amount: 0,
                      admin_statement: `APPROVED:${new Date().toISOString()}`,
                    },
                    error: null,
                  })
                ),
                delete: vi.fn(() => makeChain({ error: null })),
              };
            }
            if (table === "addsactive") {
              return {
                select: vi.fn(() => {
                  selectCalls++;
                  if (selectCalls === 1) {
                    return makeChain({ data: null, error: { code: "42703", message: "column inquiry_bought_count does not exist" } });
                  }
                  return makeChain({
                    data: {
                      id: "active-42703-1",
                      user_email: "adv@paayh.com",
                      impression_count: 333,
                      boosted_amount: 8000,
                      total_cost: 25000,
                    },
                    error: null,
                  });
                }),
                update: vi.fn((p: any) => {
                  activeUpdates.push(p);
                  return { eq: vi.fn(() => ({ select: vi.fn(() => makeChain({ data: [p], error: null })) })) };
                }),
                upsert: vi.fn(() => {
                  throw new Error("Must NOT upsert when 42703 fallback found active row!");
                }),
              };
            }
            return { select: vi.fn(() => makeChain({ data: null, error: null })), insert: vi.fn(async () => ({ error: null })) };
          }),
        };
        vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
        vi.doMock("@/lib/redis", () => ({ default: r.redis, isRedisReady: () => true, scanDeletePattern: vi.fn(async () => 0) }));
        vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-1") }));
        vi.doMock("@/lib/authHelper", () => ({ isAdminEmail: () => false }));
        vi.doMock("@/lib/ads/biddedAdsSync", () => ({ syncBiddedAdActivation: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })) }));
        vi.doMock("@/lib/impressions/budgetReservation", () => ({ invalidateAdBudgetCache: vi.fn(async () => {}) }));
        vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchFeedDropWebhook: vi.fn(async () => {}), dispatchNotificationWebhook: vi.fn(async () => {}) }));
        vi.doMock("@/lib/utils/cache", () => ({
          evictAdFromL1FeedCaches: vi.fn(),
          invalidateCachedProfile: vi.fn(async () => {}),
          invalidateCachedUserCampaigns: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/payment/platformFeeService", () => ({ recordPaayhPlatformFee: vi.fn(async () => ({ recorded: true, feeAmountNgn: 10 })) }));
        const { processSuccessfulPayment } = await import("../payment/processPayment");
        const res = await processSuccessfulPayment("ref-edit-42703", {}, 0);
        expect(res).toEqual({ success: true });
        expect(selectCalls).toBe(2);
        expect(activeUpdates[0].impression_count).toBe(333);
        expect(activeUpdates[0].boosted_amount).toBe(8000);
        expect(activeUpdates[0].total_cost).toBe(25000);
      }

      // 5. GET /api/campaigns/details uses distinct editing_id and blocks cross-user draft before merge
      {
        vi.resetModules();
        const mockDb = {
          from: vi.fn((table: string) => ({
            select: vi.fn(() => {
              const c: any = {
                eq: vi.fn((_col: string, val: string) => {
                  c._id = val;
                  return c;
                }),
                maybeSingle: vi.fn(async () => {
                  if (table === "adds") {
                    if (c._id === "draft-other-owner") {
                      return { data: { id: "draft-other-owner", editing_id: "active-mine", user_email: "evil@paayh.com" }, error: null };
                    }
                    return {
                      data: {
                        id: "draft-distinct",
                        editing_id: "live-parent-1",
                        user_email: "adv@paayh.com",
                        impression_count: 0,
                        inquiry_bought_count: 0,
                        total_cost: 10000,
                      },
                      error: null,
                    };
                  }
                  if (table === "addsactive" && c._id === "live-parent-1") {
                    return {
                      data: {
                        id: "live-parent-1",
                        user_email: "adv@paayh.com",
                        impression_count: 444,
                        inquiry_bought_count: 7,
                        bookmark_count: 5,
                        created_at: "2026-10-01T00:00:00Z",
                        total_cost: 10000,
                      },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                }),
              };
              return c;
            }),
          })),
        };
        vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
        vi.doMock("@/lib/impressionBuffer", () => ({ overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows) }));
        const { GET } = await import("../../app/api/campaigns/details/route");
        const okRes = await GET(new NextRequest("http://localhost:3000/api/campaigns/details?id=draft-distinct"));
        const okJson = await okRes.json();
        expect(okRes.status).toBe(200);
        expect(okJson.ad.impression_count).toBe(444);
        expect(okJson.ad.inquiry_bought_count).toBe(7);
        const deniedRes = await GET(new NextRequest("http://localhost:3000/api/campaigns/details?id=draft-other-owner"));
        expect(deniedRes.status).toBe(403);
      }

      // 6. POST /api/campaigns/boost rejects falsy non-null lock return (409) & threads highlightFloorNgn
      {
        vi.resetModules();
        vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
        vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
        vi.doMock("@/lib/redis", () => ({
          default: { set: vi.fn(async () => false), eval: vi.fn(async () => 1) },
          isRedisReady: () => true,
        }));
        const { POST } = await import("../../app/api/campaigns/boost/route");
        const res = await POST(
          new NextRequest("http://localhost:3000/api/campaigns/boost", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ adId: "ad-1", additionalImpressions: 100 }),
          })
        );
        expect(res.status).toBe(409);
      }

      // 7. executeBoostWalletPayment passes p_sender_balance_kobo: null (never 0 on undefined newBalance)
      {
        vi.resetModules();
        const r = makeFakeRedis();
        const rpcMock = vi.fn(async () => ({ data: { success: true }, error: null }));
        const mockDb = {
          rpc: rpcMock,
          from: vi.fn(() => ({
            insert: vi.fn(async () => ({ error: null })),
            update: vi.fn(() => makeChain({ error: null })),
            delete: vi.fn(() => makeChain({ error: null })),
          })),
        };
        vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
        vi.doMock("@/lib/redis", () => ({ default: r.redis, isRedisReady: () => true }));
        vi.doMock("@/lib/services/payoutSettlementService", () => ({
          spendWalletBalanceAtomic: vi.fn(async () => ({ success: true, newBalance: undefined })),
          refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
        }));
        vi.doMock("@/lib/utils/cache", () => ({
          invalidateCachedProfile: vi.fn(async () => {}),
          invalidateCachedUserCampaigns: vi.fn(async () => {}),
          invalidateAllHighlights: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
        vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-hl") }));
        vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));
        const { executeBoostWalletPayment } = await import("../ads/boostPaymentHandlers");
        const res = await executeBoostWalletPayment({
          req: new NextRequest("http://localhost:3000/api/campaigns/boost", { method: "POST" }),
          ad: { id: "hl-floor", user_email: "adv@paayh.com", campaign_days: 3, is_bidded: false },
          adId: "hl-floor",
          emailLower: "adv@paayh.com",
          isHighlight: true,
          sourceTable: "newsactive",
          updatePayload: { campaign_days: 5, boosted_amount: 2000 },
          effectiveCost: 1000,
          adFloorRate: 15,
          hlFloorNgn: 1000,
          totalCost: 2000,
          addImpressionsNum: 0,
          addDaysNum: 2,
        });
        expect(res.status).toBe(200);
        expect(rpcMock).toHaveBeenCalledWith(
          "apply_highlight_boost_atomic",
          expect.objectContaining({ p_floor_ngn: 1000 })
        );
        expect(rpcMock).toHaveBeenCalledWith(
          "write_double_entry_ledger_pair",
          expect.objectContaining({ p_sender_balance_kobo: null })
        );
      }

      // 8. paymentResourceActivator rejects unapproved news/adds drafts, converts USD boost_campaign CPI, and preserves later highlight expires_at
      {
        const rpcCalls: Array<{ fn: string; args: any }> = [];
        const activeHlExp = "2027-06-01T00:00:00.000Z";
        const hlUpdates: any[] = [];
        const sb = {
          rpc: vi.fn(async (fn: string, args: any) => {
            rpcCalls.push({ fn, args });
            return { data: { success: true, industry: "business", cost_per_impression: 150, bid_price: 150, is_bidded: true, is_admin_post: false }, error: null };
          }),
          from: vi.fn((table: string) => ({
            select: vi.fn(() => {
              const c: any = {
                eq: vi.fn((_col: string, val: string) => { c._id = val; return c; }),
                maybeSingle: vi.fn(async () => {
                  if (table === "adds" && c._id === "unapproved-ad") {
                    return { data: { id: "unapproved-ad", user_email: "adv@paayh.com", status: "pending_review", payment_status: "unpaid" }, error: null };
                  }
                  if (table === "news" && c._id === "unapproved-hl") {
                    return { data: { id: "unapproved-hl", user_email: "adv@paayh.com", status: "pending_review", payment_status: "unpaid" }, error: null };
                  }
                  if (table === "addsactive" && c._id === "usd-ad") {
                    return { data: { id: "usd-ad", user_email: "us@paayh.com", ad_type: "individual", impressions: 1000, impression_count: 500, cost_per_impression: 105, is_paused: false }, error: null };
                  }
                  if (table === "news" && c._id === "draft-hl-edit") {
                    return { data: { id: "draft-hl-edit", editing_id: "active-hl-exp", user_email: "adv@paayh.com", title: "Edited", campaign_days: 1, admin_statement: `APPROVED:${new Date().toISOString()}` }, error: null };
                  }
                  if (table === "newsactive" && c._id === "active-hl-exp") {
                    return { data: { id: "active-hl-exp", user_email: "adv@paayh.com", expires_at: activeHlExp }, error: null };
                  }
                  return { data: null, error: null };
                }),
              };
              return c;
            }),
            update: vi.fn((p: any) => { hlUpdates.push(p); return makeChain({ error: null }); }),
            delete: vi.fn(() => makeChain({ error: null })),
          })),
        };
        const { activatePaidResource } = loadEdgeModule(
          "supabase/functions/_shared/paymentResourceActivator.ts",
          {
            moduleExports: {
              "./cors.ts": { isAdminEmail: () => false },
              "./categoryPool.ts": {
                getCategoryBidZsetKeyEdge: (c: string) => `bids:zset:${c}`,
                normalizeAdPoolCategoryEdge: () => "individual",
                resolveBidZsetCategoryEdge: () => "individual",
                syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: true, industry: "individual", bidPrice: 150 })),
              },
              "./adPricing.ts": {
                computeHighlightTierDailyNgnEdge: () => 4500,
                convertUsdToNgnEdge: (v: number) => v * 1500,
                getCanonicalHighlightFloorRateNgnEdge: () => 4500,
                getLocalizedAdFloorRateEdge: () => 0.07,
                getUserCurrencyEdge: () => "USD",
                resolveUserPricingCountryEdge: async () => "United States",
              },
            },
          }
        ) as any;

        expect((await activatePaidResource(sb, "boost_campaign", "adv@paayh.com", 5000, { ad_id: "unapproved-ad", additional_impressions: 100 })).success).toBe(false);
        expect((await activatePaidResource(sb, "boost_highlight", "adv@paayh.com", 2000, { highlight_id: "unapproved-hl", additional_days: 1 })).success).toBe(false);

        const usdBoost = await activatePaidResource(sb, "boost_campaign", "us@paayh.com", 37500, {
          ad_id: "usd-ad",
          additional_impressions: 100,
          currency: "USD",
          newCostPerImpression: 0.1,
        });
        expect(usdBoost.success).toBe(true);
        expect(rpcCalls[0].args.p_new_cpi).toBe(150);

        const hlEdit = await activatePaidResource(sb, "publish_highlight", "adv@paayh.com", 1000, { highlight_id: "draft-hl-edit" });
        expect(hlEdit.success).toBe(true);
        expect(hlUpdates[0].expires_at).toBe(activeHlExp);
      }

      // 9. Edge manageBoostAndList end-to-end: passes real hlFloorNgn, refunds on 57014, pushes reconciliation & passes p_sender_balance_kobo: null
      {
        const redisLists = new Map<string, string[]>();
        const upstashMock = vi.fn(async (cmds: any[][]) =>
          cmds.map((cmd) => {
            const op = String(cmd[0]).toUpperCase();
            if (op === "SET") return { result: "OK" };
            if (op === "EVAL") return { result: 1 };
            if (op === "LPUSH") {
              const arr = redisLists.get(String(cmd[1])) || [];
              arr.unshift(String(cmd[2]));
              redisLists.set(String(cmd[1]), arr);
              return { result: arr.length };
            }
            return { result: null };
          })
        );
        const refundMock = vi.fn(async () => ({ success: true, newBalance: 20000 }));
        let rpcMode: "ok" | "timeout" = "ok";
        let payAttempts = 0;
        const rpcCalls: Array<{ fn: string; args: any }> = [];
        const edgeSb = {
          rpc: vi.fn(async (fn: string, args: any) => {
            rpcCalls.push({ fn, args });
            if (fn === "apply_ad_boost_atomic" && rpcMode === "timeout") {
              return { data: null, error: { code: "57014", message: "statement timeout" } };
            }
            return { data: { success: true }, error: null };
          }),
          from: vi.fn((table: string) => ({
            select: vi.fn(() =>
              makeChain({
                data:
                  table === "newsactive"
                    ? { id: "hl-edge-1", user_email: "adv@paayh.com", highlight_type: "status", campaign_days: 3, is_bidded: false, is_paused: false }
                    : table === "addsactive"
                    ? { id: "ad-edge-1", user_email: "adv@paayh.com", ad_type: "individual", impressions: 1000, is_paused: false }
                    : table === "ad_reports"
                    ? []
                    : null,
                error: null,
              })
            ),
            insert: vi.fn(async () => {
              if (table === "payments") {
                payAttempts++;
                return { error: { code: "08006", message: "conn drop" } };
              }
              return { error: null };
            }),
            update: vi.fn(() => makeChain({ error: null })),
            delete: vi.fn(() => makeChain({ error: null })),
          })),
        };
        const edgeMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
          env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
          moduleExports: {
            "../_shared/cors.ts": {
              errorResponse: (error: string, status = 400, extra = {}) =>
                new Response(JSON.stringify({ error, ...extra }), { status }),
              isAdminEmail: () => false,
              jsonResponse: (body: unknown, status = 200) =>
                new Response(JSON.stringify(body), { status }),
            },
            "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn(async () => null) },
            "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
            "../_shared/paymentActivation.ts": {
              deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 18000 })),
              refundWalletAtomic: refundMock,
            },
            "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
            "../_shared/categoryPool.ts": {
              evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
              invalidateAdBudgetCacheEdge: vi.fn(async () => {}),
              invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
              invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
              syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
            },
            "../_shared/rateLimit.ts": { upstashPipeline: upstashMock },
            "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
            "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
            "../_shared/securityControls.ts": {
              checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true })),
              checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
            },
            "../_shared/urlValidation.ts": { validateSafeUrl: (u: string) => ({ valid: true, sanitized: u }) },
            "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })) },
            "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: vi.fn(), computeAdSpendMetricsEdge: vi.fn() },
            "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
            "./manageBoostPlan.ts": {
              buildBoostPlan: vi.fn(async (_sb: any, _em: string, _adm: boolean, act: string) => ({
                ok: true,
                totalCost: 2000,
                effectiveCostPerUnit: act === "boost_highlight" ? 1000 : 25,
                hlFloorNgn: act === "boost_highlight" ? 1000 : undefined,
                addImpNum: act === "boost_ad" ? 100 : 0,
                addDays: act === "boost_highlight" ? 2 : 0,
                normalizedBoostFreqCap: undefined,
                updateFields: act === "boost_highlight" ? { is_bidded: false, daily_retarget_cap: 1 } : { is_bidded: false },
              })),
            },
          },
        }) as any;

        const okHlRes = await edgeMod.handleBoostCampaignOrHighlight(edgeSb, "adv@paayh.com", "boost_highlight", {
          highlightId: "hl-edge-1",
          additionalDays: 2,
          paymentMethod: "wallet",
        });
        const okHlJson = await okHlRes.json();
        expect(okHlRes.status).toBe(200);
        expect(okHlJson.ledgerSyncPending).toBe(true);
        expect(payAttempts).toBe(2);
        expect(redisLists.get("reconciliation:missing_boost_payments")?.length).toBe(1);
        expect(rpcCalls[0]).toEqual({
          fn: "apply_highlight_boost_atomic",
          args: expect.objectContaining({ p_floor_ngn: 1000 }),
        });
        expect(rpcCalls[1]).toEqual({
          fn: "write_double_entry_ledger_pair",
          args: expect.objectContaining({ p_sender_balance_kobo: null }),
        });

        rpcMode = "timeout";
        const timeoutRes = await edgeMod.handleBoostCampaignOrHighlight(edgeSb, "adv@paayh.com", "boost_ad", {
          adId: "ad-edge-1",
          additionalImpressions: 100,
          paymentMethod: "wallet",
        });
        expect(timeoutRes.status).toBe(500);
        expect(refundMock).toHaveBeenCalledTimes(1);
      }

      // 10. Admin approve_ad returns 500 on parent lookup DB error and 403 on cross-user editing_id
      {
        vi.resetModules();
        const mockDb = {
          from: vi.fn((table: string) => ({
            select: vi.fn(() => ({
              eq: vi.fn((_c: string, v: string) => ({
                maybeSingle: vi.fn(async () => {
                  if (table === "adds" && v === "draft-db-err") return { data: { id: "draft-db-err", editing_id: "parent-err", user_email: "adv@paayh.com", payment_status: "paid" }, error: null };
                  if (table === "addsactive" && v === "parent-err") return { data: null, error: { code: "57014", message: "timeout" } };
                  if (table === "adds" && v === "draft-idor") return { data: { id: "draft-idor", editing_id: "parent-other", user_email: "adv@paayh.com", payment_status: "paid" }, error: null };
                  if (table === "addsactive" && v === "parent-other") return { data: { id: "parent-other", user_email: "other@paayh.com" }, error: null };
                  return { data: null, error: null };
                }),
              })),
            })),
          })),
        };
        vi.doMock("../utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
        vi.doMock("../admin/adminCampaignShared", async () => {
          const actual = await vi.importActual<any>("../admin/adminCampaignShared");
          return { ...actual, invalidateAdminCampaignCache: vi.fn(async () => {}) };
        });
        const { handleAdminAdCampaignAction } = await import("../admin/adminCampaignAdActions");
        expect((await handleAdminAdCampaignAction("approve_ad", "admin@paayh.com", "2026-12-27T12:00:00Z", "draft-db-err")).status).toBe(500);
        expect((await handleAdminAdCampaignAction("approve_ad", "admin@paayh.com", "2026-12-27T12:00:00Z", "draft-idor")).status).toBe(403);
      }
    });
  });

  describe("7. pause→resume bidded re-sync, idempotency lock release & biddedAdsSync cleanup", () => {
    it("POST /api/campaigns/pause releases idempotency lock on error, re-syncs bidded ads on resume, and evicts on pause", async () => {
      const r = makeFakeRedis();
      const evictMock = vi.fn(async () => {});
      const syncMock = vi.fn(async () => ({ synced: true, industry: "business", bidPrice: 50 }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: r.redis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: evictMock,
      }));
      vi.doMock("@/lib/impressions/budgetReservation", () => ({
        invalidateAdBudgetCache: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/ads/biddedAdsSync", () => ({
        syncBiddedAdActivation: syncMock,
      }));

      let returnNotFound = true;
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn(() =>
              makeChain({
                data: returnNotFound
                  ? null
                  : table === "addsactive"
                  ? {
                      id: "ad-bid-pr-1",
                      user_email: "adv@paayh.com",
                      admin_statement: null,
                      ad_type: "business",
                      industry: ["Technology"],
                      cost_per_impression: 50,
                      bid_price: 50,
                      is_bidded: true,
                      is_admin_post: false,
                      country: "Nigeria",
                    }
                  : null,
                error: null,
              })
            ),
            update: vi.fn(() => makeChain({ error: null })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/pause/route");

      // 1. 404 error must RELEASE idempotency lock
      const errRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "idem-err-1234" },
          body: JSON.stringify({ adId: "ad-missing", isPaused: true }),
        })
      );
      expect(errRes.status).toBe(404);
      expect(r.store.has("idempotency:campaign_pause:adv@paayh.com:idem-err-1234")).toBe(false);

      // 2. Resume bidded ad must call syncBiddedAdActivation and NOT evictAdFromRedisCategoryPools
      returnNotFound = false;
      const resumeRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "idem-ok-12345" },
          body: JSON.stringify({ adId: "ad-bid-pr-1", isPaused: false }),
        })
      );
      expect(resumeRes.status).toBe(200);
      expect(syncMock).toHaveBeenCalledTimes(1);
      expect(evictMock).not.toHaveBeenCalled();
      // Lock MUST remain set after success
      expect(r.store.has("idempotency:campaign_pause:adv@paayh.com:idem-ok-12345")).toBe(true);

      // 3. Pause bidded ad must call evictAdFromRedisCategoryPools
      const pauseRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "idem-pause-123" },
          body: JSON.stringify({ adId: "ad-bid-pr-1", isPaused: true }),
        })
      );
      expect(pauseRes.status).toBe(200);
      expect(evictMock).toHaveBeenCalledTimes(1);
    });

    it("syncBiddedAdActivation deletes stale bidded_ads & bids:zset:* on demotion and clears old categories on category change", async () => {
      const r = makeFakeRedis();
      r.zsets.set("bids:zset:individual", new Map([["ad-cat-1", 40]]));
      r.zsets.set("bids:zset:business", new Map([["ad-cat-1", 40]]));
      r.store.set("attention:market_rates", "stale");

      const rpcCalls: Array<{ fn: string; args: any }> = [];
      const sb = {
        rpc: vi.fn(async (fn: string, args: any) => {
          rpcCalls.push({ fn, args });
          return { data: { success: true }, error: null };
        }),
        from: vi.fn(() => ({
          delete: vi.fn(() => makeChain({ error: null })),
        })),
      };

      vi.doUnmock("@/lib/feed/categoryPoolKeys");
      vi.doUnmock("@/lib/ads/biddedAdsSync");
      const { syncBiddedAdActivation } = await import("../ads/biddedAdsSync");

      // Category change: now business -> must remove from bids:zset:individual (and other non-business keys) and ZADD business
      const catRes = await syncBiddedAdActivation(
        sb,
        {
          adId: "ad-cat-1",
          userEmail: "adv@paayh.com",
          adType: "business",
          bidPrice: 60,
          isBidded: true,
        },
        { redis: r.redis, isRedisReady: () => true }
      );
      expect(catRes.synced).toBe(true);
      expect(r.zsets.get("bids:zset:individual")?.has("ad-cat-1")).toBe(false);
      expect(r.zsets.get("bids:zset:business")?.get("ad-cat-1")).toBe(60);

      // Demotion: isBidded = false -> must call upsert_bidded_ad_atomic(p_is_active: false) and remove from ALL bids:zset:*
      const demoteRes = await syncBiddedAdActivation(
        sb,
        {
          adId: "ad-cat-1",
          userEmail: "adv@paayh.com",
          adType: "business",
          bidPrice: 0,
          isBidded: false,
        },
        { redis: r.redis, isRedisReady: () => true }
      );
      expect(demoteRes.synced).toBe(false);
      expect(rpcCalls[1]).toEqual({
        fn: "upsert_bidded_ad_atomic",
        args: {
          p_ad_id: "ad-cat-1",
          p_user_email: "adv@paayh.com",
          p_industry: "business",
          p_bid_price: 0,
          p_is_active: false,
        },
      });
      expect(r.zsets.get("bids:zset:business")?.has("ad-cat-1")).toBe(false);
      expect(r.store.has("attention:market_rates")).toBe(false);
    });
  });
});
