import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {},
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
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", {
        env: mocks.env,
        moduleExports: {
          "./bufferShards.ts": loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: mocks.env }),
          "./rateLimit.ts": mocks.moduleExports?.["../_shared/rateLimit.ts"] || { upstashPipeline: async () => [] },
        },
      });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
    EARN_TOKEN_SECRET: "test-earn-secret-key",
    ...(mocks.env || {}),
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

describe("MAM #2: Mutual-click correctness & hardening (SQL, Web, Edge, Mobile)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // 1. Forward SQL migration invariants
  // ---------------------------------------------------------------------------
  it("1. 20261225150000 migration hardens record_mutual_click_atomic and fixes ALREADY_MUTUAL, cancelled users, double-count, and inner timeouts", () => {
    const migPath = "supabase/migrations/20261225150000_fix_record_mutual_click_atomic_mam2.sql";
    const rawSql = readRepoFile(migPath);
    const sql = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    // Forward prefix strictly after 20261225140000
    expect(path.basename(migPath) > "20261225140000_remove_remaining_hardcoded_emails_rec22.sql").toBe(true);

    // Security & header timeout attributes
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.record_mutual_click_atomic\(/i);
    expect(sql).toMatch(/SECURITY DEFINER/i);
    expect(sql).toMatch(/SET search_path\s*=\s*public,\s*pg_temp/i);
    expect(sql).toMatch(/SET statement_timeout\s*=\s*'5s'/i);
    expect(sql).toMatch(/SET lock_timeout\s*=\s*'2s'/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.record_mutual_click_atomic\(UUID,\s*TEXT,\s*BOOLEAN\)\s+FROM PUBLIC,\s*anon,\s*authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_mutual_click_atomic\(UUID,\s*TEXT,\s*BOOLEAN\)\s+TO service_role;/i,
    );

    // NO inner SET LOCAL lock_timeout / statement_timeout overrides
    expect(sql).not.toMatch(/SET\s+LOCAL\s+lock_timeout/i);
    expect(sql).not.toMatch(/SET\s+LOCAL\s+statement_timeout/i);

    // ALREADY_MUTUAL early return strictly before any counter/table mutation
    const alreadyIdx = sql.indexOf("IF v_already_mutual THEN");
    expect(alreadyIdx).toBeGreaterThan(-1);
    const returnIdx = sql.indexOf("'ALREADY_MUTUAL'", alreadyIdx);
    expect(returnIdx).toBeGreaterThan(alreadyIdx);
    expect(sql.indexOf("'already_mutual', true", alreadyIdx)).toBeGreaterThan(alreadyIdx);

    const firstUsersUpdateIdx = sql.search(/UPDATE\s+public\.users/i);
    const firstAddsActiveUpdateIdx = sql.search(/UPDATE\s+public\.addsactive/i);
    const firstAddsUpdateIdx = sql.search(/UPDATE\s+public\.adds\b/i);
    expect(firstUsersUpdateIdx).toBeGreaterThan(returnIdx);
    expect(firstAddsActiveUpdateIdx).toBeGreaterThan(returnIdx);
    expect(firstAddsUpdateIdx).toBeGreaterThan(returnIdx);
    expect(sql).not.toMatch(/(?:INSERT\s+INTO|UPDATE)\s+public\.ad_impressions/i);

    // Cancelled users never increment monetization_clicks or flip monetized back on
    expect(sql).toMatch(/v_next_clicks\s*:=\s*CASE\s+WHEN\s+v_has_cancelled\s+THEN\s+v_prev_clicks/i);
    expect(sql).toMatch(/monetization_clicks\s*=\s*CASE\s+WHEN\s+v_has_cancelled\s+THEN\s+monetization_clicks/i);
    expect(sql).toMatch(/atw_tier\s*=\s*CASE\s+WHEN\s+v_has_cancelled\s+THEN\s+atw_tier/i);
    expect(sql).toMatch(/monetized\s*=\s*CASE\s+WHEN\s+v_has_cancelled\s+THEN\s+'false'/i);

    // Single source of truth: mutual_adds_count incremented ONCE in addsactive and ONCE in adds
    const mutAddsMatches = sql.match(/mutual_adds_count\s*=\s*COALESCE\(mutual_adds_count,\s*0\)\s*\+\s*1/gi) || [];
    expect(mutAddsMatches.length).toBe(2); // 1x addsactive, 1x adds

    // CI hygiene: no hardcoded emails, no ILIKE, no non-CONCURRENTLY CREATE INDEX
    expect(sql).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX/i);
  });

  // ---------------------------------------------------------------------------
  // 2. Web mutualHandler.ts — handledByRpc normal user (no duplicate buffer:{ad_mutual_adds})
  // ---------------------------------------------------------------------------
  it("2. Web processMutualClaim does NOT HINCRBY buffer:{ad_mutual_adds} or paid bufferAdImpression when handledByRpc is true", async () => {
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];
    const hincrbySpy = vi.fn(async () => 1);
    const bufferImpSpy = vi.fn(async () => 11);
    const bufferMutualImpSpy = vi.fn(async () => {});
    const rpcSpy = vi.fn(async () => ({
      data: {
        success: true,
        code: "MUTUAL_RECORDED",
        balance: 100,
        prev_clicks: 10,
        clicks: 11,
        prev_monetized: false,
        monetized: false,
        has_cancelled_monetization: false,
        prev_atw_tier: "ATW1",
        atw_tier: "ATW1",
        is_exempt: false,
        publisher_email: "pub@brand.test",
        mutual_count: 1,
        impression_count: 10,
        mutual_adds_count: 5,
      },
      error: null,
    }));

    vi.doMock("@/lib/redis", () => ({
      default: {
        hincrby: hincrbySpy,
        pipeline: vi.fn(() => {
          const p: Record<string, unknown> = {
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return p;
            }),
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return p;
            }),
            hset: vi.fn(() => p),
            expire: vi.fn(() => p),
            del: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "del", args });
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcSpy, from: vi.fn() } }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn(async () => 1),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      bufferAdMutualImpression: bufferMutualImpSpy,
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({
      adId: "ad-mam2-1",
      emailKey: "viewer@test.com",
      adDetail: { mutual_targets: ["viewer@test.com"] },
    });

    expect(out.errorResponse).toBeUndefined();
    expect(out.liveClicks).toBe(11);
    expect(bufferMutualImpSpy).toHaveBeenCalledWith("ad-mam2-1");
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(hincrbySpy).not.toHaveBeenCalled();
    expect(pipeOps.some((p) => p.op === "hincrby" && String(p.args[0]).includes("ad_mutual_adds"))).toBe(false);
    expect(pipeOps.some((p) => p.op === "set" && p.args[0] === "user:live_clicks:v2:viewer@test.com")).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 3. Web mutualHandler.ts — ALREADY_MUTUAL (both success:false and already_mutual:true)
  // ---------------------------------------------------------------------------
  it.each([
    {
      label: "success:false code:ALREADY_MUTUAL",
      rpcReturn: { success: false, code: "ALREADY_MUTUAL", already_mutual: true, balance: 50, clicks: 42 },
    },
    {
      label: "success:true already_mutual:true",
      rpcReturn: { success: true, code: "ALREADY_MUTUAL", already_mutual: true, balance: 50, clicks: 42 },
    },
  ])("3. Web processMutualClaim returns 409 and bumps zero counters on $label", async ({ rpcReturn }) => {
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];
    const bufferImpSpy = vi.fn(async () => 1);
    const incMutualSpy = vi.fn(async () => 1);
    const webhookSpy = vi.fn(async () => {});

    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: vi.fn(() => {
          const p: Record<string, unknown> = {
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return p;
            }),
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return p;
            }),
            hset: vi.fn(() => p),
            expire: vi.fn(() => p),
            del: vi.fn(() => p),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: rpcReturn, error: null })), from: vi.fn() },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: incMutualSpy,
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      bufferAdMutualImpression: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: webhookSpy }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({ adId: "ad-mam2-dup", emailKey: "viewer@test.com" });

    expect(out.errorResponse).toBeDefined();
    expect(out.errorResponse!.status).toBe(409);
    const body = await out.errorResponse!.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("ALREADY_MUTUAL");
    expect(body.alreadyMutual).toBe(true);
    expect(out.liveClicks).toBe(42);
    expect(pipeOps).toHaveLength(0);
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(incMutualSpy).not.toHaveBeenCalled();
    expect(webhookSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 4. Web mutualHandler.ts — fallback path: alreadyMutual, legacyRpcSucceeded, cancelled user
  // ---------------------------------------------------------------------------
  it("4a. Web fallback returns 409 ALREADY_MUTUAL without calling handle_mutual_click or bumping Redis", async () => {
    const rpcSpy = vi.fn(async () => ({ data: null, error: { message: "function missing" } }));
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];
    const userUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({})) }));
    const webhookSpy = vi.fn(async () => {});

    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: vi.fn(() => {
          const p: Record<string, unknown> = {
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return p;
            }),
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { id: "ad-fb-1", user_email: "pub@brand.test", is_paused: false, completed_at: null },
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: "u-1",
                    balance: 10,
                    monetization_clicks: 25,
                    mutuals: ["pub@brand.test"],
                    mutual_count: 1,
                  },
                }),
              }),
            }),
            update: userUpdateSpy,
          };
        }),
      },
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: webhookSpy }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({ adId: "ad-fb-1", emailKey: "viewer@test.com" });

    expect(out.errorResponse?.status).toBe(409);
    const body = await out.errorResponse!.json();
    expect(body.code).toBe("ALREADY_MUTUAL");
    expect(body.alreadyMutual).toBe(true);
    expect(rpcSpy).toHaveBeenCalledTimes(1); // only record_mutual_click_atomic attempted
    expect(userUpdateSpy).not.toHaveBeenCalled();
    expect(pipeOps).toHaveLength(0);
    expect(webhookSpy).not.toHaveBeenCalled();
  });

  it("4b. Web fallback with cancelled user and handle_mutual_click=true does NOT increment clicks, flip monetized, double-buffer mutual_adds, or set user:live_clicks:v2", async () => {
    const userUpdates: Record<string, unknown>[] = [];
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];
    const hincrbySpy = vi.fn(async () => 1);
    const bufferImpSpy = vi.fn(async () => 1);

    vi.doMock("@/lib/redis", () => ({
      default: {
        hincrby: hincrbySpy,
        pipeline: vi.fn(() => {
          const p: Record<string, unknown> = {
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return p;
            }),
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return p;
            }),
            hset: vi.fn(() => p),
            expire: vi.fn(() => p),
            del: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "del", args });
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_mutual_click_atomic") return { data: null, error: { message: "missing" } };
          if (fn === "handle_mutual_click") return { data: true, error: null };
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: "ad-fb-c",
                      user_email: "pub2@brand.test",
                      impression_count: 10,
                      mutual_adds_count: 2,
                      is_paused: false,
                      completed_at: null,
                    },
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: "u-cancel",
                    balance: 0,
                    monetization_clicks: 502,
                    monetized: "false",
                    has_cancelled_monetization: true,
                    atw_tier: "ATW1",
                    mutuals: [],
                    mutual_count: 0,
                  },
                }),
              }),
            }),
            update: vi.fn((payload: Record<string, unknown>) => {
              userUpdates.push(payload);
              return { eq: vi.fn(async () => ({})) };
            }),
          };
        }),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn(async () => 1),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      bufferAdMutualImpression: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({ adId: "ad-fb-c", emailKey: "cancelled@test.com" });

    expect(out.errorResponse).toBeUndefined();
    expect(out.liveClicks).toBe(502);
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0].monetization_clicks).toBeUndefined();
    expect(userUpdates[0].monetized).toBe("false");
    expect(userUpdates[0].mutuals).toEqual(["pub2@brand.test"]);
    expect(hincrbySpy).not.toHaveBeenCalled();
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(pipeOps.some((p) => p.op === "hincrby" && String(p.args[0]).includes("ad_mutual_adds"))).toBe(false);
    expect(pipeOps.some((p) => p.op === "set" && p.args[0] === "user:live_clicks:v2:cancelled@test.com")).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 5. Edge earn-payout/engagementActions.ts (`handleMutualAction`) parity
  // ---------------------------------------------------------------------------
  function makeEdgeHarness(params: {
    rpcHandler: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
    userBefore: Record<string, unknown>;
  }) {
    const pipelineCalls: Array<Array<string | number>> = [];
    const releaseLockSpy = vi.fn(async () => {});
    const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", level: 1 }),
        },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: (msg: string, status: number, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ success: false, error: msg, ...extra }), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({
            monetizationNotified: false,
            atwNotified: false,
          })),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            pipelineCalls.push(...cmds);
            return cmds.map(() => ({ result: "OK" }));
          }),
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: () => {},
          resolveUserIdByEmailEdge: async () => "u-1",
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 2, maxPossibleUserCap: 3 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: vi.fn(async () => ({
            ok: true,
            lockOwner: "owner-1",
            lockedInRedis: true,
            progWasNew: true,
          })),
          archiveExhaustedAd: vi.fn(async () => {}),
          extractFeedTokenParams: () => ({ token: "tok-1", servedAtRaw: String(Date.now()) }),
          getEarnSigningCandidateSecrets: () => ["secret"],
          getEarnSigningSecret: () => "secret",
          hashEdgeToken: async () => "abc123hash",
          releaseEdgeMutualLock: releaseLockSpy,
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: vi.fn(async () => null),
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ ok: true })),
        },
      },
    });

    const supabase = {
      rpc: vi.fn(params.rpcHandler),
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data:
                table === "addsactive"
                  ? {
                      id: "ad-edge-1",
                      user_email: "pub@brand.test",
                      is_paused: false,
                      completed_at: null,
                      impressions: 100,
                      user_frequency_cap: 2,
                    }
                  : params.userBefore,
            }),
          }),
        }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }),
    };

    const handleMutualAction = mod.handleMutualAction as (
      sb: unknown,
      adId: string,
      cleanEmail: string,
      requestedEmail: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;

    return { handleMutualAction, supabase, pipelineCalls, releaseLockSpy };
  }

  it("5a. Edge handleMutualAction does NOT HINCRBY buffer:{ad_mutual_adds} or paid buffer:{ad_impressions} when handledByAtomicRpc is true (buffers buffer:{ad_mutual_impressions})", async () => {
    const { handleMutualAction, supabase, pipelineCalls } = makeEdgeHarness({
      userBefore: {
        id: "u-1",
        monetization_clicks: 10,
        monetized: "false",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        mutual_count: 1,
      },
      rpcHandler: async () => ({
        data: {
          success: true,
          code: "MUTUAL_RECORDED",
          is_mutual_target: true,
          clicks: 11,
          prev_clicks: 10,
          prev_monetized: false,
          monetized: false,
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          prev_atw_tier: "ATW1",
          mutual_adds_count: 3,
        },
        error: null,
      }),
    });

    const res = await handleMutualAction(supabase, "ad-edge-1", "viewer@test.com", "viewer@test.com", {});
    expect(res.status).toBe(200);
    expect(
      pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_impressions}")),
    ).toBe(true);
    expect(
      pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_impressions}")),
    ).toBe(false);
    expect(
      pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_adds}")),
    ).toBe(false);
    expect(
      pipelineCalls.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:viewer@test.com"),
    ).toBe(true);
  });

  it("5b. Edge handleMutualAction returns 409 alreadyMutual:true and skips Redis bumps on ALREADY_MUTUAL", async () => {
    const { handleMutualAction, supabase, pipelineCalls, releaseLockSpy } = makeEdgeHarness({
      userBefore: {
        id: "u-1",
        monetization_clicks: 10,
        monetized: "false",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        mutual_count: 1,
      },
      rpcHandler: async () => ({
        data: {
          success: false,
          code: "ALREADY_MUTUAL",
          already_mutual: true,
          error: "You are already mutual with this advertiser.",
          clicks: 10,
        },
        error: null,
      }),
    });

    const res = await handleMutualAction(supabase, "ad-edge-1", "viewer@test.com", "viewer@test.com", {});
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.code).toBe("ALREADY_MUTUAL");
    expect(json.alreadyMutual).toBe(true);
    expect(releaseLockSpy).toHaveBeenCalledTimes(1);
    expect(pipelineCalls).toHaveLength(0);
  });

  it("5c. Edge handleMutualAction does NOT write user:live_clicks:v2 or buffer:{ad_mutual_adds} for cancelled users", async () => {
    const { handleMutualAction, supabase, pipelineCalls } = makeEdgeHarness({
      userBefore: {
        id: "u-cancel",
        monetization_clicks: 504,
        monetized: "false",
        has_cancelled_monetization: true,
        atw_tier: "ATW1",
        mutual_count: 2,
      },
      rpcHandler: async () => ({
        data: {
          success: true,
          code: "MUTUAL_RECORDED",
          clicks: 504,
          prev_clicks: 504,
          prev_monetized: false,
          monetized: false,
          has_cancelled_monetization: true,
          atw_tier: "ATW1",
          prev_atw_tier: "ATW1",
          mutual_adds_count: 4,
        },
        error: null,
      }),
    });

    const res = await handleMutualAction(supabase, "ad-edge-1", "cancelled@test.com", "cancelled@test.com", {});
    expect(res.status).toBe(200);
    expect(
      pipelineCalls.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:cancelled@test.com"),
    ).toBe(false);
    expect(
      pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_adds}")),
    ).toBe(false);
    expect(
      pipelineCalls.some((c) => c[0] === "DEL" && c[1] === "monetize:status:v2:cancelled@test.com"),
    ).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 6. Regression tests for legacy handle_mutual_click INT errors, cancelled 0-click,
  //    Edge MUTUAL_LIMIT_REACHED code, Web useFeedActions & Mobile ALREADY_MUTUAL
  // ---------------------------------------------------------------------------
  it.each([
    { code: -1, expectedStatus: 403, expectedErrCode: "USER_SUSPENDED" },
    { code: -2, expectedStatus: 403, expectedErrCode: "USER_SUSPENDED" },
    { code: -3, expectedStatus: 400, expectedErrCode: "CAMPAIGN_CAP_REACHED" },
  ])("6a. Web fallback rejects legacy handle_mutual_click INT=$code without mutating users/Redis/webhook", async ({ code, expectedStatus, expectedErrCode }) => {
    const userUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({})) }));
    const webhookSpy = vi.fn(async () => {});
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];

    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: vi.fn(() => {
          const p: Record<string, unknown> = {
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return p;
            }),
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_mutual_click_atomic") return { data: null, error: { message: "function does not exist" } };
          if (fn === "handle_mutual_click") return { data: code, error: null };
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data:
                  table === "addsactive"
                    ? { id: "ad-leg-int", user_email: "pub@brand.test", is_paused: false, completed_at: null }
                    : { id: "u-1", balance: 20, monetization_clicks: 15, mutuals: [], mutual_count: 0 },
              }),
            }),
          }),
          update: userUpdateSpy,
        })),
      },
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: webhookSpy }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({ adId: "ad-leg-int", emailKey: "viewer@test.com" });

    expect(out.errorResponse?.status).toBe(expectedStatus);
    const json = await out.errorResponse!.json();
    expect(json.code).toBe(expectedErrCode);
    expect(userUpdateSpy).not.toHaveBeenCalled();
    expect(pipeOps).toHaveLength(0);
    expect(webhookSpy).not.toHaveBeenCalled();
  });

  it.each([
    { code: -1, expectedStatus: 403, expectedErrCode: "USER_SUSPENDED" },
    { code: -2, expectedStatus: 403, expectedErrCode: "USER_SUSPENDED" },
    { code: -3, expectedStatus: 400, expectedErrCode: "CAMPAIGN_CAP_REACHED" },
  ])("6b. Edge handleMutualAction rejects legacy handle_mutual_click INT=$code, releases lock, and skips click progress/Redis", async ({ code, expectedStatus, expectedErrCode }) => {
    const { handleMutualAction, supabase, pipelineCalls, releaseLockSpy } = makeEdgeHarness({
      userBefore: {
        id: "u-1",
        monetization_clicks: 10,
        monetized: "false",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        mutual_count: 1,
      },
      rpcHandler: async (fn) => {
        if (fn === "record_mutual_click_atomic") {
          return { data: null, error: { message: "function record_mutual_click_atomic does not exist" } };
        }
        if (fn === "handle_mutual_click") {
          return { data: code, error: null };
        }
        return { data: { new_click_count: 99 }, error: null };
      },
    });

    const res = await handleMutualAction(supabase, "ad-edge-1", "viewer@test.com", "viewer@test.com", {});
    expect(res.status).toBe(expectedStatus);
    const json = await res.json();
    expect(json.code).toBe(expectedErrCode);
    expect(releaseLockSpy).toHaveBeenCalledTimes(1);
    expect(supabase.rpc.mock.calls.some((c) => c[0] === "increment_user_click_progress")).toBe(false);
    expect(pipelineCalls).toHaveLength(0);
  });

  it("6c. Edge handleMutualAction preserves clicks:0 for cancelled+exempt user, skips increment_user_click_progress on cancelled legacy fallback, and returns MUTUAL_LIMIT_REACHED code", async () => {
    // 1. Atomic RPC returns clicks:0 for a cancelled exempt user -> must NOT bump to 1
    const notifySpy = vi.fn(async () => ({ monetizationNotified: false, atwNotified: false }));
    const pipeCalls1: Array<Array<string | number>> = [];
    const mod1 = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Unlimited", level: 1 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: (msg: string, status: number, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ success: false, error: msg, ...extra }), { status }),
          jsonResponse: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: notifySpy },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            pipeCalls1.push(...cmds);
            return cmds.map(() => ({ result: "OK" }));
          }),
        },
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => "u-ce" },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }) },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: vi.fn(async () => ({ ok: true, lockOwner: "o", lockedInRedis: true, progWasNew: true })),
          archiveExhaustedAd: vi.fn(async () => {}),
          extractFeedTokenParams: () => ({ token: "t", servedAtRaw: String(Date.now()) }),
          getEarnSigningCandidateSecrets: () => ["s"],
          getEarnSigningSecret: () => "s",
          hashEdgeToken: async () => "h",
          releaseEdgeMutualLock: vi.fn(async () => {}),
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: vi.fn(async () => null),
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": { releaseEdgeAdBudgetSlot: vi.fn(async () => {}), reserveEdgeAdBudgetSlot: vi.fn(async () => ({ ok: true })) },
      },
    });
    const sbCE = {
      rpc: vi.fn(async () => ({
        data: {
          success: true,
          code: "MUTUAL_RECORDED",
          clicks: 0,
          prev_clicks: 0,
          prev_monetized: false,
          monetized: false,
          has_cancelled_monetization: true,
          is_exempt: true,
          atw_tier: "ATW1",
          prev_atw_tier: "ATW1",
        },
        error: null,
      })),
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data:
                table === "addsactive"
                  ? { id: "ad-edge-1", user_email: "pub@brand.test", is_paused: false, completed_at: null }
                  : {
                      id: "u-ce",
                      monetization_clicks: 0,
                      monetized: "false",
                      has_cancelled_monetization: true,
                      is_affiliate: true,
                      mutual_count: 0,
                    },
            }),
          }),
        }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }),
    };
    const rCE = await (
      mod1.handleMutualAction as (
        sb: unknown,
        adId: string,
        email: string,
        viewerEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>
    )(sbCE, "ad-edge-1", "aff@test.com", "aff@test.com", {});
    expect(rCE.status).toBe(200);
    const jCE = await rCE.json();
    expect(jCE.clicksCount).toBe(0);
    expect(notifySpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ nextClicks: 0 }));
    expect(pipeCalls1.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:aff@test.com")).toBe(false);

    // 2. Legacy fallback with cancelled user must NOT call increment_user_click_progress
    const hLegacyCancel = makeEdgeHarness({
      userBefore: {
        id: "u-leg-c",
        monetization_clicks: 75,
        monetized: "false",
        has_cancelled_monetization: true,
        atw_tier: "ATW1",
        mutual_count: 3,
      },
      rpcHandler: async (fn) => {
        if (fn === "record_mutual_click_atomic") return { data: null, error: { message: "does not exist" } };
        if (fn === "handle_mutual_click") return { data: 1, error: null };
        return { data: { new_click_count: 76 }, error: null };
      },
    });
    const rLC = await hLegacyCancel.handleMutualAction(hLegacyCancel.supabase, "ad-edge-1", "c@test.com", "c@test.com", {});
    expect(rLC.status).toBe(200);
    const jLC = await rLC.json();
    expect(jLC.clicksCount).toBe(75);
    expect(hLegacyCancel.supabase.rpc.mock.calls.some((c) => c[0] === "increment_user_click_progress")).toBe(false);
    expect(hLegacyCancel.pipelineCalls.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:c@test.com")).toBe(false);

    // 3. Early mutual_count >= 50 includes code: "MUTUAL_LIMIT_REACHED"
    const hLimit = makeEdgeHarness({
      userBefore: { id: "u-lim", monetization_clicks: 10, mutual_count: 50 },
      rpcHandler: async () => ({ data: null, error: null }),
    });
    const rLim = await hLimit.handleMutualAction(hLimit.supabase, "ad-edge-1", "lim@test.com", "lim@test.com", {});
    expect(rLim.status).toBe(400);
    const jLim = await rLim.json();
    expect(jLim.code).toBe("MUTUAL_LIMIT_REACHED");
  });

  it("6d. Web useFeedActions and Mobile feedSeenAndMutualHelpers handle ALREADY_MUTUAL cleanly without dropping mutuals or clobbering mutual_count", () => {
    const webActionsSrc = readRepoFile("lib/hooks/useFeedActions.ts");
    const alreadyIdx = webActionsSrc.indexOf('errData?.code === "ALREADY_MUTUAL" || errData?.alreadyMutual === true');
    expect(alreadyIdx).toBeGreaterThan(-1);
    const rollbackIdx = webActionsSrc.indexOf("rollbackOptimisticMutual();", alreadyIdx);
    const returnFalseIdx = webActionsSrc.indexOf("return false;", alreadyIdx);
    expect(returnFalseIdx).toBeGreaterThan(alreadyIdx);
    expect(returnFalseIdx).toBeLessThan(rollbackIdx);

    const mobileHelperPath = "C:\\Users\\USER\\Desktop\\xea-mobile\\lib\\hooks\\feedSeenAndMutualHelpers.ts";
    if (fs.existsSync(mobileHelperPath)) {
      const mobSrc = fs.readFileSync(mobileHelperPath, "utf8");
      expect(mobSrc).toContain("Math.max(Number(previousProfile.mutual_count || 0), syncedMutuals.length)");
    }
  });
});
