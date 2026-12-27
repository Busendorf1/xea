import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs";
import path from "path";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function makeJsonReq(url: string, method = "POST", body?: Record<string, unknown>) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("Phase 3: 500M+ Scale Monetization, Seen, Clicks, Polls, Flush Buffers & Auth", () => {
  const prevVercel = process.env.VERCEL;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/env");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/webhookDispatcher");
    vi.doUnmock("@/lib/notifications/milestoneNotifications");
    vi.doUnmock("@/lib/security/fraudTelemetry");
    vi.doUnmock("@/lib/security/kinematicsEvaluator");
  });

  afterEach(() => {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
  });

  it("recordUserClickProgress eliminates +2 inflation, handles rich JSONB & legacy shapes, and only deletes user:profile on status/tier flip", async () => {
    const pipelineCalls: Array<[string, ...unknown[]]> = [];
    const redisStore = new Map<string, string>();
    let rpcResult: unknown = {
      success: true,
      prev_clicks: 10,
      new_click_count: 11,
      prev_monetized: false,
      is_now_monetized: false,
      has_cancelled: false,
      is_exempt: false,
      prev_atw_tier: "ATW1",
      atw_tier: "ATW1",
      attention_worth_score: 0.1,
      monetization_notified: false,
      atw_notified: false,
      was_reset: false,
    };

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => {
        redisStore.delete(k);
        return 1;
      }),
      pipeline: vi.fn(() => {
        const pipe: Record<string, unknown> = {
          set: vi.fn((k: string, v: string) => {
            pipelineCalls.push(["set", k, v]);
            redisStore.set(k, v);
            return pipe;
          }),
          del: vi.fn((k: string) => {
            pipelineCalls.push(["del", k]);
            redisStore.delete(k);
            return pipe;
          }),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };

    const rpcSpy = vi.fn(async () => ({ data: rpcResult, error: null }));
    const fromSpy = vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({
        data: {
          id: "u-1",
          monetization_clicks: 499,
          monetized: "false",
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
        },
        error: null,
      })),
    }));

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcSpy, from: fromSpy } }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
        monetizationNotified: false,
        atwNotified: false,
      })),
    }));

    const { recordUserClickProgress } = await import("../monetization/recordUserClickProgress");

    // 1. Non-flip click (10 -> 11) with rich JSONB: 0 users SELECTs, 1 pipeline, NO DEL user:profile
    const res1 = await recordUserClickProgress({ email: "user@paayh.com" });
    expect(res1.clicksCount).toBe(11);
    expect(res1.isMonetized).toBe(false);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(fromSpy).not.toHaveBeenCalled();
    expect(pipelineCalls).toContainEqual(["set", "user:live_clicks:v2:user@paayh.com", "11"]);
    expect(pipelineCalls).toContainEqual(["del", "monetize:status:v2:user@paayh.com"]);
    expect(pipelineCalls.some((c) => c[0] === "del" && c[1] === "user:profile:user@paayh.com")).toBe(false);

    // 2. Monetization unlock flip (499 -> 500): DEL user:profile IS included in the same 1 pipeline
    pipelineCalls.length = 0;
    rpcResult = {
      success: true,
      prev_clicks: 499,
      new_click_count: 500,
      prev_monetized: false,
      is_now_monetized: true,
      has_cancelled: false,
      is_exempt: false,
      prev_atw_tier: "ATW1",
      atw_tier: "ATW1",
      attention_worth_score: 0.1,
      monetization_notified: true,
      atw_notified: false,
      was_reset: false,
    };
    const res2 = await recordUserClickProgress({ email: "user@paayh.com" });
    expect(res2.clicksCount).toBe(500);
    expect(res2.isMonetized).toBe(true);
    expect(pipelineCalls).toContainEqual(["del", "user:profile:user@paayh.com"]);

    // 3. Legacy array return [{ new_click_count: 500, is_now_monetized: true }] also works
    pipelineCalls.length = 0;
    rpcResult = [{ new_click_count: 500, is_now_monetized: true }];
    const res3 = await recordUserClickProgress({ email: "user@paayh.com" });
    expect(res3.clicksCount).toBe(500);
    expect(res3.isMonetized).toBe(true);
  });

  it("POST /api/seen verifies exact ad_impressions on HGET miss even when user:freq_seeded=1 (Rec #18), skips removed referral RPC, and decrements ad:budget_rem", async () => {
    const redisStore = new Map<string, string>([
      ["user:freq_seeded:seeded@paayh.com", "1"],
      ["ad:budget_rem:ad-paid-1", "10"],
      [
        "ad:detail:ad-paid-1",
        JSON.stringify({
          id: "ad-paid-1",
          user_email: "owner@paayh.com",
          is_admin_post: false,
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 5,
          user_frequency_cap: 1,
        }),
      ],
    ]);
    const fromTables: string[] = [];
    const rpcCalls: string[] = [];

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, v);
        return "OK";
      }),
      hget: vi.fn(async () => null),
      hset: vi.fn(async () => 1),
      del: vi.fn(async (k: string) => {
        redisStore.delete(k);
        return 1;
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, arg1?: string, arg2?: string) => {
        if (script.includes("local lim = tonumber(ARGV[1])") || String(key).startsWith("ad:8h_win:")) {
          const cur = Number(redisStore.get(key) || "0");
          const lim = Number(arg1 ?? 0);
          const ttl = Number(arg2 ?? 28800);
          if (cur >= lim) return [0, cur, ttl];
          const next = cur + 1;
          redisStore.set(key, String(next));
          return [1, next, ttl];
        }
        if (!redisStore.has(key)) return [-1, 0];
        const cur = Number(redisStore.get(key) || "0");
        if (cur > 0) {
          redisStore.set(key, String(cur - 1));
          return [1, cur - 1];
        }
        return [0, 0];
      }),
      pipeline: vi.fn(() => {
        const pipe: Record<string, unknown> = {
          set: vi.fn((k: string, v: string) => {
            redisStore.set(k, v);
            return pipe;
          }),
          del: vi.fn((k: string) => {
            redisStore.delete(k);
            return pipe;
          }),
          hincrby: vi.fn(() => pipe),
          expire: vi.fn(() => pipe),
          hset: vi.fn(() => pipe),
          sadd: vi.fn(() => pipe),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };

    const rateLimitSpy = vi.fn(async () => ({ allowed: true }));
    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: rateLimitSpy }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "seeded@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/env", () => ({ env: { NODE_ENV: "test" } }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ recordCoalescedAdSeen: vi.fn(async () => 6) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
        monetizationNotified: false,
        atwNotified: false,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          rpcCalls.push(fn);
          if (fn === "increment_user_click_progress") {
            return {
              data: {
                success: true,
                prev_clicks: 4,
                new_click_count: 5,
                prev_monetized: false,
                is_now_monetized: false,
                has_cancelled: false,
                is_exempt: false,
                prev_atw_tier: "ATW1",
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          fromTables.push(table);
          const chain: Record<string, unknown> = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            then: (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res),
          };
          return chain;
        }),
      },
    }));

    const { signAdImpressionToken } = await import("../targetingEngine");
    const seenServedAt = Date.now() - 2000;
    const seenToken = signAdImpressionToken("ad-paid-1", "seeded@paayh.com", seenServedAt);
    const { POST } = await import("../../app/api/seen/route");
    const res = await POST(
      makeJsonReq("http://localhost:3000/api/seen", "POST", {
        adId: "ad-paid-1",
        token: seenToken,
        servedAt: seenServedAt,
      })
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.clicksCount).toBe(5);
    expect(rateLimitSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ identifierPrefix: "seen", identifier: "seeded@paayh.com" })
    );
    expect(fromTables).toContain("ad_impressions");
    expect(mockRedis.get).not.toHaveBeenCalledWith("user:freq_seeded:seeded@paayh.com");
    expect(rpcCalls).not.toContain("qualify_referral_on_interaction");
    expect(redisStore.get("ad:budget_rem:ad-paid-1")).toBe("9");
  });

  it("POST /api/campaigns/click checks L1/Redis dedup BEFORE Postgres and reads ad:detail cache", async () => {
    const redisStore = new Map<string, string>([
      [
        "ad:detail:ad-click-cached",
        JSON.stringify({
          id: "ad-click-cached",
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          is_admin_post: false,
          impressions: 200,
          impression_count: 10,
          user_frequency_cap: 1,
        }),
      ],
    ]);
    const fromTables: string[] = [];

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, v);
        return "OK";
      }),
      hincrby: vi.fn(async () => 1),
      del: vi.fn(async () => 1),
      eval: vi.fn(async (script: string, _numKeys: number, key: string, arg1?: string, arg2?: string) => {
        if (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]')) {
          if (redisStore.get(key) === String(arg1 ?? "")) {
            redisStore.delete(key);
            return 1;
          }
          return 0;
        }
        if (script.includes("local lim = tonumber(ARGV[1])")) {
          const cur = Number(redisStore.get(key) ?? "0");
          const lim = Number(arg1 ?? 0);
          const ttl = Number(arg2 ?? 28800);
          if (cur >= lim) return [0, cur, ttl];
          const next = cur + 1;
          redisStore.set(key, String(next));
          return [1, next, ttl];
        }
        return 1;
      }),
      pipeline: vi.fn(() => {
        const ops: Array<() => unknown> = [];
        const pipe: Record<string, unknown> = {
          set: vi.fn((k: string, v: string, ...args: unknown[]) => {
            ops.push(() => {
              if (args.includes("NX") && redisStore.has(k)) return null;
              redisStore.set(k, String(v));
              return "OK";
            });
            return pipe;
          }),
          del: vi.fn((k: string) => {
            ops.push(() => {
              redisStore.delete(k);
              return 1;
            });
            return pipe;
          }),
          hincrby: vi.fn(() => {
            ops.push(() => 1);
            return pipe;
          }),
          expire: vi.fn(() => {
            ops.push(() => 1);
            return pipe;
          }),
          hset: vi.fn(() => {
            ops.push(() => 1);
            return pipe;
          }),
          sadd: vi.fn(() => {
            ops.push(() => 1);
            return pipe;
          }),
          exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
        };
        return pipe;
      }),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "clicker@paayh.com"),
    }));
    vi.doMock("@/lib/env", () => ({ env: { NODE_ENV: "test", AUTH0_SECRET: "click-test-secret" } }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
      evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 0, reasons: [] })),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "increment_user_click_progress") {
            return {
              data: {
                success: true,
                prev_clicks: 1,
                new_click_count: 2,
                prev_monetized: false,
                is_now_monetized: false,
                has_cancelled: false,
                is_exempt: false,
                prev_atw_tier: "ATW1",
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((t: string) => {
          fromTables.push(t);
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          };
        }),
      },
    }));

    const { signAdImpressionToken } = await import("../targetingEngine");
    const servedAt = Date.now() - 2000;
    const token = signAdImpressionToken("ad-click-cached", "clicker@paayh.com", servedAt);
    const { POST } = await import("../../app/api/campaigns/click/route");

    const validClickTelemetry = [
      { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
      { x: 101, y: 201, t: 85, p: 0.52, mode: "tap" },
    ];
    const r1 = await POST(
      makeJsonReq("http://localhost:3000/api/campaigns/click", "POST", {
        adId: "ad-click-cached",
        clickType: "whatsapp",
        token,
        servedAt,
        telemetry: validClickTelemetry,
      })
    );
    expect(r1.status).toBe(200);
    expect(fromTables).not.toContain("addsactive");

    // Second immediate click hits L1/Redis dedup before touching Postgres
    fromTables.length = 0;
    const r2 = await POST(
      makeJsonReq("http://localhost:3000/api/campaigns/click", "POST", {
        adId: "ad-click-cached",
        clickType: "whatsapp",
        token,
        servedAt,
        telemetry: validClickTelemetry,
      })
    );
    const j2 = await r2.json();
    expect(j2.duplicate).toBe(true);
    expect(fromTables).toEqual([]);
  });

  it("impressionBuffer allows Redis write-behind even when VERCEL==='1' and impressionFlushWorker recovers orphans, HDELs chunks, and calls batch RPCs", async () => {
    process.env.VERCEL = "1";
    const hincrCalls: Array<[string, string, number]> = [];
    const hdelCalls: Array<[string, ...string[]]> = [];
    const evalCalls: string[] = [];
    const batchRpcCalls: Array<[string, unknown]> = [];

    const hashes = new Map<string, Map<string, string>>([
      ["buffer:{ad_impressions}:processing:1000_old", new Map([["ad-orphan", "3"]])],
      ["buffer:{ad_impressions}", new Map([["ad-b", "4"], ["ad-a", "2"]])],
      ["buffer:{ad_poll_votes}", new Map([["ad-p:1", "5"]])],
      ["buffer:{ad_mutual_adds}", new Map([["ad-m", "2"]])],
    ]);
    const sets = new Map<string, Set<string>>([
      ["buffer:{ad_impressions}:processing_index", new Set(["buffer:{ad_impressions}:processing:1000_old"])],
    ]);
    const getHash = (k: string) => {
      let h = hashes.get(k);
      if (!h) {
        h = new Map();
        hashes.set(k, h);
      }
      return h;
    };

    const mockRedis = {
      status: "ready",
      hincrby: vi.fn(async (k: string, f: string, d: number) => {
        hincrCalls.push([k, f, d]);
        const h = getHash(k);
        const next = (Number(h.get(f)) || 0) + d;
        h.set(f, String(next));
        return next;
      }),
      hdel: vi.fn(async (k: string, ...fields: string[]) => {
        hdelCalls.push([k, ...fields]);
        const h = hashes.get(k);
        if (h) fields.forEach((f) => h.delete(f));
        return fields.length;
      }),
      del: vi.fn(async (k: string) => {
        hashes.delete(k);
        return 1;
      }),
      scan: vi.fn(async (_cursor: string, _m: string, pat: string) => {
        if (pat.startsWith("buffer:{ad_impressions}:processing:") && hashes.has("buffer:{ad_impressions}:processing:1000_old")) {
          return ["0", ["buffer:{ad_impressions}:processing:1000_old"]];
        }
        return ["0", []];
      }),
      sscan: vi.fn(async (key: string) => {
        const s = sets.get(key);
        return ["0", s ? Array.from(s) : []];
      }),
      smembers: vi.fn(async (key: string) => {
        const s = sets.get(key);
        return s ? Array.from(s) : [];
      }),
      srem: vi.fn(async (key: string, ...members: string[]) => {
        const s = sets.get(key);
        if (!s) return 0;
        let removed = 0;
        for (const m of members) {
          if (s.delete(m)) removed++;
        }
        return removed;
      }),
      eval: vi.fn(async (script: string, _n: number, k1: string, k2: string) => {
        evalCalls.push(`${k1}->${k2}`);
        if (script.includes("RENAME")) {
          const src = hashes.get(k1);
          if (!src || src.size === 0) return [];
          const copy = new Map(src);
          hashes.set(k2, copy);
          hashes.delete(k1);
          const flat: string[] = [];
          for (const [f, v] of copy) flat.push(f, v);
          return flat;
        }
        if (script.includes("HINCRBY")) {
          const src = hashes.get(k1);
          if (src && src.size > 0) {
            const dst = getHash(k2);
            for (const [f, v] of src) {
              dst.set(f, String((Number(dst.get(f)) || 0) + Number(v)));
            }
            hashes.delete(k1);
          }
          return true;
        }
        return [];
      }),
      pipeline: vi.fn(() => {
        const pipe: Record<string, unknown> = {
          hincrby: vi.fn((k: string, f: string, d: number) => {
            hincrCalls.push([k, f, d]);
            return pipe;
          }),
          expire: vi.fn(() => pipe),
          hset: vi.fn(() => pipe),
          sadd: vi.fn(() => pipe),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };

    const chSpy = vi.fn(async () => {});
    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: chSpy }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, args: unknown) => {
          batchRpcCalls.push([fn, args]);
          if (fn === "increment_ad_impressions_batch") {
            return { data: [{ ad_id: "ad-a", is_exhausted: false }], error: null };
          }
          return { data: { success: true, updated_count: 1 }, error: null };
        }),
      },
    }));

    const { recordCoalescedAdSeen, flushImpressionBuffersToDB } = await import("../impressionBuffer");
    await recordCoalescedAdSeen("ad-vercel-1", "u@paayh.com", {
      userCap: 1,
      isPlatformPost: false,
      dbImpressionCount: 4,
    });
    expect(hincrCalls.some(([k, f]) => k === "buffer:{ad_impressions}" && f === "ad-vercel-1")).toBe(true);

    const flushRes = await flushImpressionBuffersToDB();
    expect(flushRes.flushedImpressions).toBe(9); // 2 + 4 + orphan 3
    expect(evalCalls.some((c) => c.startsWith("buffer:{ad_impressions}:processing:1000_old->"))).toBe(true);
    expect(batchRpcCalls.some(([fn]) => fn === "increment_ad_impressions_batch")).toBe(true);
    expect(batchRpcCalls.some(([fn]) => fn === "increment_ad_poll_votes_batch")).toBe(true);
    expect(batchRpcCalls.some(([fn]) => fn === "increment_ad_mutual_adds_batch")).toBe(true);
    expect(hdelCalls.length).toBeGreaterThan(0);
    expect(chSpy).not.toHaveBeenCalled();
  });

  it("atwBuffer recovers orphans, HDELs chunks, and reads upgraded_users without extra SELECTs; authHelper pipelines in 1 RTT", async () => {
    const atwSrc = readRepoFile("lib/atwBuffer.ts");
    expect(atwSrc).toContain("recoverOrphanedProcessingKeys");
    expect(atwSrc).toContain("syncSqlAtwUpgradeNotifications");
    expect(atwSrc).not.toContain("snapshotUserLevelsByEmails");

    const authSrc = readRepoFile("lib/authHelper.ts");
    expect(authSrc).toContain("TOKEN_REVOCATION_L1_TTL_MS = 10_000");
    expect(authSrc).toContain("revoked_before:");
    expect(authSrc).toContain("auth:revoked_token:");
    expect(authSrc).toContain("auth:status:");
    expect(authSrc).toContain("pipeline()");
  });

  it("cronOrchestrator uses after(), lock:flush:* distributed locks, and shard flushes; webhookDispatcher, useAgentNetwork & Monetize are hardened", () => {
    const orchSrc = readRepoFile("lib/services/cronOrchestrator.ts");
    expect(orchSrc).toContain('import { after } from "next/server"');
    expect(orchSrc).toContain("lock:flush:${jobKey}");
    expect(orchSrc).toContain("flushAtwScoreBufferToDB");
    expect(orchSrc).toContain("flush_agent_commission_shards_atomic");
    expect(orchSrc).toContain("flush_affiliate_yield_shards_atomic");

    const flushRouteSrc = readRepoFile("app/api/cron/flush-impressions/route.ts");
    expect(flushRouteSrc).toContain("lock:flush:impressions");
    expect(flushRouteSrc).toContain("flushAtwScoreBufferToDB");

    const webhookSrc = readRepoFile("lib/webhookDispatcher.ts");
    expect(webhookSrc).not.toContain('"campaigns_realtime"');
    expect(webhookSrc).not.toContain("live:monetization:");

    const agentHookSrc = readRepoFile("components/AgentSystem/useAgentNetwork.ts");
    expect(agentHookSrc).toContain("Boolean(cachedNetworkData?.nextCursor)");
    expect(agentHookSrc).not.toContain("applyOptimisticTransform");
    expect(agentHookSrc).not.toContain("setTimeout(resolve, 340)");
    expect(agentHookSrc).not.toContain('addEventListener("focus"');

    const monetizeSrc = readRepoFile("components/Monetize/page.tsx");
    expect(monetizeSrc).toContain("60000");
    expect(monetizeSrc).not.toContain("15000");
  });
});
