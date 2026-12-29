import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { EventEmitter } from "events";
import { NextRequest } from "next/server";

const root = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

describe("XEA 500M+ Database Indexes & Hot-Path Scale Optimizations", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  // ── 1. SQL Migration Verification ──────────────────────────────────────────
  describe("1. SQL Migration 20261213140000_xea_500m_indexes_and_hotpath_scale.sql", () => {
    const sql = readRepoFile("supabase/migrations/20261213140000_xea_500m_indexes_and_hotpath_scale.sql");

    it("adds all missing production indexes with IF NOT EXISTS and guards newsletter_subscribers", () => {
      expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_users_created_at_desc\s+ON public\.users \(created_at DESC\);/);
      expect(sql).toMatch(
        /CREATE INDEX IF NOT EXISTS idx_users_business_name_not_null\s+ON public\.users \(business_name\)\s+WHERE business_name IS NOT NULL;/
      );
      expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_users_monetized\s+ON public\.users \(monetized\);/);
      expect(sql).toMatch(
        /CREATE INDEX IF NOT EXISTS idx_users_suspended_until_not_null\s+ON public\.users \(suspended_until\)\s+WHERE suspended_until IS NOT NULL;/
      );
      expect(sql).toContain("to_regclass('public.newsletter_subscribers') IS NOT NULL");
      expect(sql).toContain("column_name = 'added_by_user'");
      expect(sql).toContain(
        "CREATE INDEX IF NOT EXISTS idx_newsletter_subscribers_added_by_user ON public.newsletter_subscribers (added_by_user)"
      );
    });

    it("safely drops ONLY confirmed exact duplicate non-unique indexes and never drops canonical or tested indexes", () => {
      const confirmedDrops = [
        "DROP INDEX IF EXISTS public.idx_users_email_lower_btree;",
        "DROP INDEX IF EXISTS public.idx_users_lower_email_analytics;",
        "DROP INDEX IF EXISTS public.idx_users_email_exact;",
        "DROP INDEX IF EXISTS public.idx_addsactive_lower_user_email;",
        "DROP INDEX IF EXISTS public.idx_addsactive_lower_email;",
        "DROP INDEX IF EXISTS public.idx_payments_user_email_lower_created_at;",
        "DROP INDEX IF EXISTS public.idx_ad_impressions_user_email_ad_id;",
      ];
      for (const stmt of confirmedDrops) {
        expect(sql).toContain(stmt);
      }

      // Never drop primary keys, unique constraints, canonical indexes, or test-referenced indexes
      expect(sql).not.toMatch(/DROP\s+CONSTRAINT/i);
      const protectedIndexes = [
        "idx_users_lower_email;",
        "idx_users_lower_email_raw",
        "idx_users_email_btree",
        "idx_users_lower_username",
        "idx_addsactive_user_email;",
        "idx_addsactive_country_trgm",
        "idx_addsactive_country_exact_active",
        "idx_addsactive_floor_pool_cpi",
        "idx_addsactive_active_bm_msg_cover",
        "idx_payments_user_email_created;",
        "idx_ad_impressions_user_ad_btree",
      ];
      for (const kept of protectedIndexes) {
        expect(sql).not.toContain(`DROP INDEX IF EXISTS public.${kept}`);
        expect(sql).not.toContain(`DROP INDEX IF EXISTS ${kept}`);
      }
    });
  });

  // ── 2. Write-Behind Seen Coalescer (Rec #19) ───────────────────────────────
  describe("2. lib/impressions/coalescer.ts Redis write-behind buffering when Redis is available", () => {
    it("updates Redis frequency counters and buffer:{user_ad_impressions} synchronously with ZERO unawaited Postgres RPC storm", async () => {
      const pipeOps: Array<{ op: string; args: unknown[] }> = [];
      const rpcMock = vi.fn(async () => ({ data: null, error: null }));

      const mockRedis = {
        status: "ready",
        pipeline: vi.fn(() => {
          const pipe = {
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return pipe;
            }),
            expire: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "expire", args });
              return pipe;
            }),
            hset: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hset", args });
              return pipe;
            }),
            sadd: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "sadd", args });
              return pipe;
            }),
            exec: vi.fn(async () => pipeOps.map(() => [null, 1])),
          };
          return pipe;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcMock,
          from: vi.fn(),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");

      const result = await recordCoalescedAdSeen("ad-fast-seen-1", "viewer@paayh.com", {
        userCap: 3,
        isPlatformPost: false,
        adOwnerEmail: "owner@paayh.com",
        dbImpressionCount: 41,
        markSeenAds: true,
      });

      expect(result).toBe(42);
      expect(mockRedis.pipeline).toHaveBeenCalledTimes(1);
      expect(pipeOps.some((o) => o.op === "hincrby" && o.args[0] === "buffer:{ad_impressions}" && o.args[1] === "ad-fast-seen-1")).toBe(true);
      expect(pipeOps.some((o) => o.op === "hincrby" && o.args[0] === "buffer:{user_ad_impressions}" && o.args[1] === "ad-fast-seen-1|viewer@paayh.com")).toBe(true);
      expect(pipeOps.some((o) => o.op === "hincrby" && String(o.args[0]).startsWith("user:freq_lifetime:viewer@paayh.com"))).toBe(true);
      expect(pipeOps.some((o) => o.op === "sadd" && o.args[0] === "seen:ads:viewer@paayh.com")).toBe(true);
      // Rec #19: NO unawaited per-request Postgres RPC storm on Redis-ready hot path
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("throws on Redis pipeline failure on buffer:{user_ad_impressions} so Rec #6 rollback fires", async () => {
      const mockRedis = {
        status: "ready",
        pipeline: vi.fn(() => {
          const keys: string[] = [];
          const pipe = {
            hincrby: vi.fn((key: string) => {
              keys.push(key);
              return pipe;
            }),
            expire: vi.fn(() => {
              keys.push("expire");
              return pipe;
            }),
            hset: vi.fn(() => {
              keys.push("hset");
              return pipe;
            }),
            sadd: vi.fn(() => {
              keys.push("sadd");
              return pipe;
            }),
            exec: vi.fn(async () =>
              keys.map((k) =>
                k === "buffer:{user_ad_impressions}"
                  ? [new Error("Simulated Redis write failure"), null]
                  : [null, 1]
              )
            ),
          };
          return pipe;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(),
          from: vi.fn(),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-reject-safe", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 9,
        })
      ).rejects.toThrow(/Simulated Redis write failure/);
    });
  });

  // ── 3. Targeted Pipelined HMGET in metricsOverlay.ts ───────────────────────
  describe("3. lib/impressions/metricsOverlay.ts targeted HMGET vs HGETALL fallback", () => {
    it("uses a single Redis pipeline with targeted HMGET (zero HGETALL) when adIds are provided", async () => {
      const hashes = new Map<string, Map<string, string>>([
        ["buffer:{ad_impressions}", new Map([["ad-1", "10"], ["ad-2", "5"], ["ad-other", "999"]])],
        ["buffer:{clicks_phone}", new Map([["ad-1", "2"], ["ad-other", "50"]])],
        ["buffer:{clicks_whatsapp}", new Map([["ad-2", "3"], ["ad-other", "40"]])],
        ["buffer:{highlight_impressions}", new Map([["hl-1", "7"], ["hl-other", "300"]])],
      ]);

      const hmgetCalls: Array<{ key: string; fields: string[] }> = [];
      const hgetallSpy = vi.fn(async (key: string) => Object.fromEntries(hashes.get(key)?.entries() || []));
      const pipelineSpy = vi.fn(() => {
        const ops: Array<() => unknown> = [];
        const pipe = {
          hmget: vi.fn((key: string, ...fields: string[]) => {
            hmgetCalls.push({ key, fields });
            ops.push(() => {
              const h = hashes.get(key);
              return fields.map((f) => h?.get(f) ?? null);
            });
            return pipe;
          }),
          exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
        };
        return pipe;
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          pipeline: pipelineSpy,
          hgetall: hgetallSpy,
          hmget: vi.fn(),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const { getGlobalPendingMetricsTotals } = await import("@/lib/impressions/metricsOverlay");

      // Case A: targeted adIds array -> 1 pipeline, 0 HGETALL, ignores ad-other & highlight hash
      const adOnlyTotals = await getGlobalPendingMetricsTotals(["ad-1", "ad-2"]);
      expect(pipelineSpy).toHaveBeenCalledTimes(1);
      expect(hgetallSpy).not.toHaveBeenCalled();
      expect(hmgetCalls.some((c) => c.key === "buffer:{highlight_impressions}")).toBe(false);
      expect(adOnlyTotals.pendingImpressions).toBe(15);
      expect(adOnlyTotals.pendingClicks).toBe(5);
      expect(adOnlyTotals.pendingClicksByType.phone).toBe(2);
      expect(adOnlyTotals.pendingClicksByType.whatsapp).toBe(3);
      expect(adOnlyTotals.pendingHighlightImpressions).toBe(0);

      // Case B: targeted { adIds, highlightIds } -> 1 pipeline, 0 HGETALL, sums only requested IDs
      pipelineSpy.mockClear();
      hmgetCalls.length = 0;
      const scopedTotals = await getGlobalPendingMetricsTotals({
        adIds: ["ad-1"],
        highlightIds: ["hl-1"],
      });
      expect(pipelineSpy).toHaveBeenCalledTimes(1);
      expect(hgetallSpy).not.toHaveBeenCalled();
      expect(scopedTotals.pendingImpressions).toBe(10);
      expect(scopedTotals.pendingClicks).toBe(2);
      expect(scopedTotals.pendingHighlightImpressions).toBe(7);

      // Case C: no IDs passed -> falls back to HGETALL across all 13 hashes (2 impression + 11 click incl. clicks_share)
      const globalTotals = await getGlobalPendingMetricsTotals();
      expect(hgetallSpy).toHaveBeenCalledTimes(13);
      expect(globalTotals.pendingImpressions).toBe(1014);
      expect(globalTotals.pendingClicks).toBe(95);
      expect(globalTotals.pendingHighlightImpressions).toBe(307);
    });
  });

  // ── 4. Process-Payouts Cron Blocking Sleep Removal ─────────────────────────
  describe("4. app/api/cron/process-payouts/route.ts removes blocking sleep between chunks", () => {
    const originalCronSecret = process.env.CRON_SECRET;

    afterEach(() => {
      if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = originalCronSecret;
    });

    it("removes COOLDOWN_MS / sleep while preserving limit(100), needs_reconciliation skip & KoraService.verifyPayout", () => {
      const cronRouteSrc = readRepoFile("app/api/cron/process-payouts/route.ts");
      const cronSrc = `${cronRouteSrc}\n${readRepoFile("lib/services/payoutDispatcherService.ts")}`;
      expect(cronRouteSrc).toContain("runPayoutDispatchCycle");
      expect(cronSrc).not.toContain("COOLDOWN_MS");
      expect(cronSrc).not.toContain("await sleep(");
      expect(cronSrc).toContain(".limit(fetchLimit)");
      expect(cronSrc).toContain("row?.metadata?.needs_reconciliation === true");
      expect(cronSrc).toContain("KoraService.verifyPayout(payment.reference)");
    });

    it("dispatches multiple chunks (>45 payouts) without 5s inter-chunk cooldown delay", async () => {
      process.env.CRON_SECRET = "test-payout-cron-secret";

      const queuedPayouts = Array.from({ length: 47 }, (_, i) => ({
        id: `pay-${i + 1}`,
        reference: `wd_ref_${i + 1}`,
        user_email: `user${i + 1}@paayh.com`,
        type: "withdrawal",
        status: "queued",
        amount: 1000,
        description: "Withdrawal",
        metadata: {
          bankCode: "058",
          bankName: "GTBank",
          accountNumber: "0123456789",
          accountName: "Test User",
          net_amount: 965,
        },
      }));

      const initiateBulkPayout = vi.fn(async () => ({ status: "processing" }));
      const initiateSinglePayout = vi.fn(async () => ({ status: "processing" }));

      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          getNairaBalance: vi.fn(async () => 10_000_000),
          verifyPayout: vi.fn(async () => {
            throw new Error("404 not found");
          }),
          initiateBulkPayout,
          initiateSinglePayout,
        },
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        settleWithdrawalByReference: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          lrange: vi.fn(async () => []),
          eval: vi.fn(async () => 1),
          del: vi.fn(async () => 1),
          pipeline: vi.fn(() => ({ lrem: vi.fn(), exec: vi.fn(async () => []) })),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) => {
            if (fn === "evaluate_withdrawal_security_gate") {
              return {
                data: {
                  decision: "allow",
                  risk_score: 0,
                  reasons: [],
                  code: "ALLOW",
                  ledger_verified: true,
                  hourly_cap_ngn: 500000,
                  daily_cap_ngn: 2000000,
                  instant_max_ngn: 100000,
                  auto_restore_hours: 24,
                },
                error: null,
              };
            }
            if (fn === "consume_withdrawal_clearance_nonce") {
              return { data: true, error: null };
            }
            return { data: null, error: null };
          }),
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                in: vi.fn().mockReturnValue({
                  order: vi.fn().mockReturnValue({
                    limit: vi.fn(async () => ({
                      data: table === "payments" ? queuedPayouts : [],
                      error: null,
                    })),
                  }),
                }),
                maybeSingle: vi.fn(async () => ({ data: null, error: null })),
              }),
            }),
            insert: vi.fn(async () => ({ data: null, error: null })),
            update: vi.fn(() => ({
              eq: vi.fn(() => ({
                in: vi.fn(() => ({
                  select: vi.fn(() => ({
                    maybeSingle: vi.fn(async () => ({ data: { id: "claimed" }, error: null })),
                  })),
                })),
                then: (onFulfilled: (v: unknown) => unknown) =>
                  Promise.resolve({ error: null }).then(onFulfilled),
              })),
            })),
          })),
        },
      }));

      const { POST } = await import("@/app/api/cron/process-payouts/route");
      const startMs = Date.now();
      const res = await POST(
        new NextRequest("http://localhost:3000/api/cron/process-payouts", {
          method: "POST",
          headers: { authorization: "Bearer test-payout-cron-secret" },
        })
      );
      const elapsedMs = Date.now() - startMs;

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.processedCount).toBe(47);
      // 45 in chunk 1 + 2 in chunk 2 => 2 bulk calls, ZERO 5000ms sleep!
      expect(initiateBulkPayout).toHaveBeenCalledTimes(2);
      expect(elapsedMs).toBeLessThan(1500);
    });
  });

  // ── 5. Serverless Cold-Start Redis Helper & Non-Blocking Connect ───────────
  describe("5. lib/redis.ts cold-start non-blocking connect & ensureRedisConnected helper", () => {
    type GlobalRedisSlot = {
      redisRaw?: unknown;
      redisQuotaExceededUntil?: number;
    };
    const globalSlot = global as unknown as GlobalRedisSlot;
    const origRedisUrl = process.env.REDIS_URL;
    const origRedisHost = process.env.REDIS_HOST;
    const origRender = process.env.RENDER;

    interface FakeRedisClient extends EventEmitter {
      status: string;
      options: { enableOfflineQueue?: boolean; lazyConnect?: boolean };
      connect: ReturnType<typeof vi.fn>;
    }

    beforeEach(() => {
      vi.doUnmock("@/lib/redis");
      vi.doUnmock("ioredis");
    });

    afterEach(() => {
      vi.doUnmock("ioredis");
      if (origRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = origRedisUrl;
      if (origRedisHost === undefined) delete process.env.REDIS_HOST;
      else process.env.REDIS_HOST = origRedisHost;
      if (origRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = origRender;
      globalSlot.redisRaw = undefined;
      globalSlot.redisQuotaExceededUntil = undefined;
    });

    it("has zero impact (does not auto-connect, returns false immediately) when REDIS_URL and REDIS_HOST are unset", async () => {
      delete process.env.REDIS_URL;
      delete process.env.REDIS_HOST;
      delete process.env.RENDER;
      globalSlot.redisRaw = undefined;

      const createdClients: FakeRedisClient[] = [];
      class FakeRedis extends EventEmitter implements FakeRedisClient {
        status = "wait";
        options: { enableOfflineQueue?: boolean; lazyConnect?: boolean };
        connect = vi.fn(async () => {
          this.status = "ready";
          this.emit("ready");
        });
        constructor(_url: string, opts: { enableOfflineQueue?: boolean; lazyConnect?: boolean }) {
          super();
          this.options = opts;
          createdClients.push(this);
        }
      }

      vi.doMock("ioredis", () => ({ default: FakeRedis }));

      const { ensureRedisConnected, isRedisReady } = await import("@/lib/redis");
      const createdClient = createdClients[0];
      expect(createdClient).toBeDefined();
      expect(createdClient.options.enableOfflineQueue).toBe(false);
      expect(createdClient.options.lazyConnect).toBe(true);
      expect(createdClient.connect).not.toHaveBeenCalled();

      const t0 = Date.now();
      const connected = await ensureRedisConnected(300);
      expect(connected).toBe(false);
      expect(isRedisReady()).toBe(false);
      expect(Date.now() - t0).toBeLessThan(100);
      expect(createdClient.connect).not.toHaveBeenCalled();
    });

    it("kicks off non-blocking connect on serverless cold start when REDIS_URL is configured and ensureRedisConnected resolves true on ready", async () => {
      process.env.REDIS_URL = "rediss://:secret@upstash.example.com:6379";
      delete process.env.REDIS_HOST;
      delete process.env.RENDER;
      globalSlot.redisRaw = undefined;

      const createdClients: FakeRedisClient[] = [];
      class FakeRedis extends EventEmitter implements FakeRedisClient {
        status = "wait";
        options: { enableOfflineQueue?: boolean; lazyConnect?: boolean };
        connect = vi.fn(() => {
          this.status = "connecting";
          setTimeout(() => {
            this.status = "ready";
            this.emit("ready");
          }, 15);
          return Promise.resolve();
        });
        config = vi.fn(async () => ["maxmemory-policy", "volatile-lru"]);
        constructor(_url: string, opts: { enableOfflineQueue?: boolean; lazyConnect?: boolean }) {
          super();
          this.options = opts;
          createdClients.push(this);
        }
      }

      vi.doMock("ioredis", () => ({ default: FakeRedis }));

      const { ensureRedisConnected, isRedisReady } = await import("@/lib/redis");
      const createdClient = createdClients[0];
      expect(createdClient.options.enableOfflineQueue).toBe(false);
      expect(createdClient.options.lazyConnect).toBe(true);
      // Non-blocking connect kicked off immediately on client creation!
      expect(createdClient.connect).toHaveBeenCalledTimes(1);

      const connected = await ensureRedisConnected(300);
      expect(connected).toBe(true);
      expect(isRedisReady()).toBe(true);

      // Subsequent call hits 0ms fast path without re-calling connect()
      const connectedAgain = await ensureRedisConnected(300);
      expect(connectedAgain).toBe(true);
      expect(createdClient.connect).toHaveBeenCalledTimes(1);
    });

    it("resolves false cleanly on timeout without throwing or leaking event listeners", async () => {
      process.env.REDIS_HOST = "upstash.example.com";
      delete process.env.REDIS_URL;
      delete process.env.RENDER;
      globalSlot.redisRaw = undefined;

      const createdClients: FakeRedisClient[] = [];
      class FakeRedis extends EventEmitter implements FakeRedisClient {
        status = "wait";
        options: { enableOfflineQueue?: boolean; lazyConnect?: boolean };
        connect = vi.fn(() => {
          this.status = "connecting";
          return new Promise(() => {}); // Stalled handshake
        });
        constructor(_url: string, opts: { enableOfflineQueue?: boolean; lazyConnect?: boolean }) {
          super();
          this.options = opts;
          createdClients.push(this);
        }
      }

      vi.doMock("ioredis", () => ({ default: FakeRedis }));

      const { ensureRedisConnected } = await import("@/lib/redis");
      const createdClient = createdClients[0];
      const readyBefore = createdClient.listenerCount("ready");
      const errorBefore = createdClient.listenerCount("error");

      const connected = await ensureRedisConnected(25);
      expect(connected).toBe(false);
      // All temporary listeners were cleaned up
      expect(createdClient.listenerCount("ready")).toBe(readyBefore);
      expect(createdClient.listenerCount("error")).toBe(errorBefore);
    });
  });
});
