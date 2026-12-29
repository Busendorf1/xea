import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function loadRealSharedCompletedAdSnapshot(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/completedAdSnapshot.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in completedAdSnapshot.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadRealSharedBufferShards(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/bufferShards.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in bufferShards.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>> = {},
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
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/userIdResolver.ts") {
      return {
        resolveUserIdByEmailEdge: async () => null,
        primeUserIdCacheEdge: () => {},
        evictUserIdCacheEdge: async () => {},
      };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {});
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  const denoStub = {
    env: {
      get: (key: string) => {
        if (key === "SUPABASE_URL") return "https://example.supabase.co";
        if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-key";
        if (key === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (key === "UPSTASH_REDIS_REST_TOKEN") return "fake-upstash-token";
        if (key === "EARN_TOKEN_SECRET") return "test-earn-secret-rec14";
        if (key === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };
  (globalThis as Record<string, unknown>).Deno = denoStub;

  try {
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "require", "module", "Deno", transpiled);
    fn(mod.exports, customRequire, mod, denoStub);
    return mod.exports;
  } finally {
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
  }
}

const makeJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error: msg, ...extra }, status);

function signHmacSha384(payload: string, secret: string): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function makeSupabaseMock(opts: {
  tableData?: Record<string, { data?: unknown; error?: unknown }>;
  rpcImpl?: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
}) {
  const deletes: Array<{ table: string; filters: Record<string, unknown> }> = [];
  const updates: Array<{ table: string; payload: unknown }> = [];
  const rpc = vi.fn(
    opts.rpcImpl || (async () => ({ data: { success: true }, error: null })),
  );
  const from = vi.fn((table: string) => {
    const res = opts.tableData?.[table] ?? { data: null, error: null };
    const filters: Record<string, unknown> = {};
    let mode: "select" | "delete" | "update" | "insert" | "upsert" = "select";
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (k: string, v: unknown) => {
        filters[k] = v;
        return chain;
      },
      neq: () => chain,
      is: () => chain,
      in: () => chain,
      like: () => chain,
      limit: () => chain,
      maybeSingle: async () => res,
      single: async () => res,
      delete: () => {
        mode = "delete";
        deletes.push({ table, filters });
        return chain;
      },
      update: (payload: unknown) => {
        mode = "update";
        updates.push({ table, payload });
        return chain;
      },
      insert: async () => ({ data: { id: "row-1" }, error: null }),
      upsert: async () => ({ data: { id: "row-1" }, error: null }),
      then: (resolve: (val: unknown) => void, reject?: (err: unknown) => void) => {
        void mode;
        return Promise.resolve({ data: res.data, error: res.error }).then(resolve, reject);
      },
    };
    return chain;
  });
  return { from, rpc, deletes, updates, storage: { from: () => ({ remove: async () => ({}) }) } };
}

describe("Recommendation #14: Web ↔ Edge behavioral & Redis-cache contract parity", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Earn claimProcessor parity (Rec #2 affiliate/agent + postEarnCmds + status codes)", () => {
    function buildEarnProcessor(pipeMock: ReturnType<typeof vi.fn>, _sbMock: ReturnType<typeof makeSupabaseMock>) {
      return loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          isAdminEmail: () => false,
          jsonResponse: makeJson,
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }) },
        "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => ({ persisted: true }) },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: pipeMock },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 86_400_000 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "o1" }),
          archiveExhaustedAd: async () => {},
          buildEdgeTelemetryReplayKey: async () => "used:telemetry:u@paayh.com:000",
          buildEdgeTelemetryReplayKeys: async () => ({
            primary: "used:telemetry:u@paayh.com:000",
            coarse: null,
          }),
          checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "tokhash" }),
          commitEdgeEarnTokens: async () => {},
          extractFeedTokenParams: () => ({ token: "tok" }),
          releaseEdgeEarnClaimLockAndPace: async () => {},
          verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 22_000 }),
        },
        "./claimGuards.ts": {
          checkPollVoteSatisfiedEdge: async () => true,
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          MAX_POH_RETRIES: 2,
          POH_CHALLENGE_TYPES: ["tap", "swipe", "hold"],
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false, skipAdCounter: true }),
        },
        "./claimFallback.ts": {
          executeDirectDbEarnFallback: async () => makeJson({ success: false }, 503),
        },
      }).handleEarnClaim as (
        sb: unknown,
        adId: string,
        cleanEmail: string,
        reqEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;
    }

    it("emits ALL Web post-earn Redis keys, skips affiliate when unmonetized, and throttles upline agent invalidation", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        // Simulate agent:inv_gate already held for second claim test
        if (cmds.length === 1 && cmds[0][0] === "SET" && String(cmds[0][1]).startsWith("agent:inv_gate:")) {
          return [{ result: "OK" }];
        }
        return cmds.map(() => ({ result: null }));
      });
      const sb = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: {
              id: "ad-rec14",
              user_email: "adv@paayh.com",
              cost_per_impression: 20,
              impressions: 100,
              impression_count: 5,
              poll_options: [],
              mutual_targets: [],
            },
            error: null,
          },
          users: {
            data: { id: "u1", email: "earner@paayh.com", monetized: "true", monetization_clicks: 600, balance: 100 },
            error: null,
          },
        },
        rpcImpl: async (name) => {
          if (name === "claim_ad_earning_atomic") {
            return {
              data: {
                success: true,
                net_credited: 10,
                new_balance: 110,
                new_clicks: 601,
                is_monetized: true,
                views_used: 3,
                max_views: 1,
                broadening_stage: 2,
                affiliate_credited: false,
                agent_commission_applied: false,
                transaction_reference: "earn_tx_1",
              },
              error: null,
            };
          }
          if (name === "apply_agent_commission_atomic") {
            return {
              data: {
                applied: true,
                deducted: 0.2,
                net_earner_amount: 9.8,
                earner_new_balance: 109.8,
                agent1_email: "upline@paayh.com",
              },
              error: null,
            };
          }
          return { data: { success: true }, error: null };
        },
      });

      const handleEarnClaim = buildEarnProcessor(pipe, sb);
      const res = await handleEarnClaim(sb, "ad-rec14", "earner@paayh.com", "earner@paayh.com", {});
      expect(res.status).toBe(200);

      const allCmds = pipeCalls.flat();
      const hasCmd = (op: string, keyPrefix: string, extra?: string | number) =>
        allCmds.some(
          (c) =>
            c[0] === op &&
            String(c[1]).startsWith(keyPrefix) &&
            (extra === undefined || c.includes(extra)),
        );

      // Verify full Redis key parity with Web lib/earn/redisSync.ts
      expect(hasCmd("DEL", "user:profile:earner@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "monetize:status:v2:earner@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "monetize:status:earner@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "statement:payments:earner@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "statement:withdrawals:earner@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "statement:all:earner@paayh.com")).toBe(true);
      expect(hasCmd("INCR", "statement:ver:earner@paayh.com")).toBe(true);
      expect(hasCmd("SET", "user:live_clicks:v2:earner@paayh.com", 86400 * 30)).toBe(true);
      expect(hasCmd("SET", "user:last_earn_at:earner@paayh.com", 1800)).toBe(true);
      expect(hasCmd("HINCRBY", "user:freq:earner@paayh.com:")).toBe(true);
      expect(hasCmd("HINCRBY", "user:freq_lifetime:earner@paayh.com")).toBe(true);
      expect(hasCmd("HINCRBY", "user:pacing:earner@paayh.com:")).toBe(true);
      expect(hasCmd("HSET", "user:last_viewed:earner@paayh.com")).toBe(true);
      expect(hasCmd("SADD", "earned:ads:earner@paayh.com")).toBe(true);
      expect(hasCmd("SADD", "seen:ads:earner@paayh.com")).toBe(true);
      expect(hasCmd("HINCRBY", "buffer:{ad_impressions}", "ad-rec14")).toBe(true);

      // Verify upline agent invalidation gate (5s throttle)
      expect(hasCmd("SET", "agent:inv_gate:upline@paayh.com", 5)).toBe(true);
      expect(hasCmd("DEL", "user:profile:upline@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "agent:upline_fast:upline@paayh.com")).toBe(true);
      expect(hasCmd("DEL", "agent:net_cache:upline@paayh.com")).toBe(true);

      // Affiliate credit must be skipped when resultMonetized is false
      const sbUnmon = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: { id: "ad-rec14", user_email: "adv@paayh.com", cost_per_impression: 20, impressions: 100, impression_count: 5 },
            error: null,
          },
          users: {
            data: { id: "u1", email: "earner@paayh.com", monetized: "true", monetization_clicks: 600, balance: 100 },
            error: null,
          },
        },
        rpcImpl: async (name) => {
          if (name === "claim_ad_earning_atomic") {
            return {
              data: {
                success: true,
                net_credited: 10,
                new_balance: 110,
                new_clicks: 499,
                is_monetized: false,
                affiliate_credited: false,
              },
              error: null,
            };
          }
          return { data: { success: true }, error: null };
        },
      });
      await handleEarnClaim(sbUnmon, "ad-rec14", "earner@paayh.com", "earner@paayh.com", {});
      expect(
        sbUnmon.rpc.mock.calls.some((c) => c[0] === "credit_affiliate_platform_share_atomic"),
      ).toBe(false);
    });

    it("aligns Edge earn rejection HTTP status codes with Web (no 200 on failures)", async () => {
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => cmds.map(() => ({ result: null })));
      const cases: Array<[string, number]> = [
        ["ALREADY_EARNED", 400],
        ["FREQUENCY_CAP_REACHED", 400],
        ["CAMPAIGN_COMPLETED", 400],
        ["MUTUAL_AD_NOT_EARNABLE", 400],
        ["SLOTS_RESERVED", 409],
        ["RETARGET_COOLDOWN", 429],
        ["CONCURRENT_CLAIM", 429],
        ["MONETIZATION_REQUIRED", 403],
        ["USER_SUSPENDED", 403],
        ["ACCOUNT_DEACTIVATED", 403],
        ["CAMPAIGN_NOT_FOUND", 404],
        ["AD_NOT_FOUND", 404],
        ["USER_NOT_FOUND", 404],
      ];

      for (const [code, expectedStatus] of cases) {
        const sb = makeSupabaseMock({
          tableData: {
            addsactive: {
              data: { id: "ad-s", user_email: "adv@paayh.com", cost_per_impression: 10, impressions: 100, impression_count: 1 },
              error: null,
            },
            users: {
              data: { id: "u1", email: "e@paayh.com", monetized: "true", monetization_clicks: 600 },
              error: null,
            },
          },
          rpcImpl: async () => ({ data: { success: false, code, error: `err:${code}` }, error: null }),
        });
        const handleEarnClaim = buildEarnProcessor(pipe, sb);
        const res = await handleEarnClaim(sb, "ad-s", "e@paayh.com", "e@paayh.com", {});
        expect(res.status, `status mismatch for ${code}`).toBe(expectedStatus);
      }

      // Pre-RPC missing campaign must return 400 (never 200)
      const sbMissing = makeSupabaseMock({
        tableData: {
          addsactive: { data: null, error: null },
          users: { data: { id: "u1", email: "e@paayh.com", monetized: "true", monetization_clicks: 600 }, error: null },
        },
      });
      const missingRes = await buildEarnProcessor(pipe, sbMissing)(sbMissing, "ad-missing", "e@paayh.com", "e@paayh.com", {});
      expect(missingRes.status).toBe(400);
    });
  });

  describe("2. Edge mutual action parity (buffer:ad_impressions + no double buffer:ad_mutual_adds + 409/404/403)", () => {
    function loadEngagementActions(pipe: ReturnType<typeof vi.fn>) {
      return loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", effectiveClicks: 10, holdingCap: 30000, isUnlimited: false }),
        },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: makeError,
          jsonResponse: makeJson,
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: async () => ({ ok: true, lockedInRedis: true, lockOwner: "lo", progWasNew: true }),
          archiveExhaustedAd: async () => {},
          extractFeedTokenParams: (b: Record<string, unknown>) => ({ token: b.token || "", servedAtRaw: b.servedAt }),
          getEarnSigningCandidateSecrets: () => ["test-earn-secret-rec14"],
          getEarnSigningSecret: () => "test-earn-secret-rec14",
          hashEdgeToken: async () => "hash123",
          releaseEdgeMutualLock: async () => {},
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: vi.fn(async (_t: string, ttl?: number) => {
            await pipe([["SET", "used:feed_progress:hash123", "1", "EX", ttl ?? 7500, "NX"]]);
            return "ok";
          }),
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: async (adId: string) => {
            await pipe([["EVAL", "RESERVE", 1, `ad:budget_rem:${adId}`]]);
            return { reserved: true, exhausted: false, skipAdCounter: true };
          },
          releaseEdgeAdBudgetSlot: async () => {},
        },
      });
    }

    it("increments buffer:ad_impressions (and NOT duplicate buffer:ad_mutual_adds) on atomic RPC and skips BOTH on legacy fallback", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map(() => ({ result: "OK" }));
      });
      const { handleMutualAction } = loadEngagementActions(pipe) as {
        handleMutualAction: (sb: unknown, adId: string, email: string, reqEmail: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sbAtomic = makeSupabaseMock({
        tableData: {
          addsactive: { data: { id: "ad-m1", user_email: "adv@paayh.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
        // Use the REAL record_mutual_click_atomic SQL return shape (`clicks`, NOT `new_click_count`)
        rpcImpl: async () => ({
          data: {
            success: true,
            code: "MUTUAL_RECORDED",
            is_mutual_target: true,
            balance: 100,
            prev_clicks: 10,
            clicks: 11,
            prev_monetized: false,
            monetized: false,
            prev_atw_tier: "ATW1",
            atw_tier: "ATW1",
            mutual_count: 2,
          },
          error: null,
        }),
      });
      const r1 = await handleMutualAction(sbAtomic, "ad-m1", "u@paayh.com", "u@paayh.com", { token: "t1", servedAt: Date.now() - 2000 });
      expect(r1.status).toBe(200);
      const r1Json = await r1.json();
      expect(r1Json.clicksCount).toBe(11);
      expect(r1Json).toHaveProperty("monetizationUnlocked");
      expect(r1Json).toHaveProperty("atwUpgraded");
      // CRITICAL: must NOT double-increment users.monetization_clicks via increment_user_click_progress!
      expect(
        sbAtomic.rpc.mock.calls.some((c) => c[0] === "increment_user_click_progress"),
      ).toBe(false);
      const atomicCmds = pipeCalls.flat();
      // P0 #3: Mutual+ views are FREE/SEPARATE from paid impressions — buffer:{ad_mutual_impressions},
      // NEVER paid buffer:{ad_impressions}.
      expect(atomicCmds.some((c) => c[0] === "HINCRBY" && c[1] === "buffer:{ad_mutual_impressions}" && c[2] === "ad-m1")).toBe(true);
      expect(atomicCmds.some((c) => c[0] === "HINCRBY" && c[1] === "buffer:{ad_impressions}" && c[2] === "ad-m1")).toBe(false);
      // MAM #2: record_mutual_click_atomic already increments mutual_adds_count in Postgres by +1;
      // Edge must NOT also HINCRBY buffer:{ad_mutual_adds} (prevents +2 double-counting).
      expect(atomicCmds.some((c) => c[0] === "HINCRBY" && c[1] === "buffer:{ad_mutual_adds}" && c[2] === "ad-m1")).toBe(false);
      expect(atomicCmds.some((c) => c[0] === "DEL" && c[1] === "monetize:status:v2:u@paayh.com")).toBe(true);
      expect(atomicCmds.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:u@paayh.com" && c[2] === "11" && c[3] === "EX" && c[4] === 86400 * 30)).toBe(true);
      expect(atomicCmds.some((c) => c[0] === "SADD" && c[1] === "seen:ads:u@paayh.com" && c[2] === "ad-m1")).toBe(true);

      // Legacy fallback must NOT double-increment buffer:ad_mutual_adds or buffer:ad_impressions
      pipeCalls.length = 0;
      const sbLegacy = makeSupabaseMock({
        tableData: {
          addsactive: { data: { id: "ad-m2", user_email: "adv@paayh.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "record_mutual_click_atomic") {
            return { data: null, error: { message: "function record_mutual_click_atomic does not exist" } };
          }
          return { data: { success: true, new_click_count: 11 }, error: null };
        },
      });
      const r2 = await handleMutualAction(sbLegacy, "ad-m2", "u@paayh.com", "u@paayh.com", { token: "t2", servedAt: Date.now() - 2000 });
      expect(r2.status).toBe(200);
      const legacyCmds = pipeCalls.flat();
      expect(legacyCmds.some((c) => c[1] === "buffer:{ad_impressions}")).toBe(false);
      expect(legacyCmds.some((c) => c[1] === "buffer:{ad_mutual_adds}")).toBe(false);
    });

    it("enforces unified 30m TTL, is_blocked, cooldown, 8h cap & budget_rem on earn-payout handleSeenAction", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      let cooldownValue: string | null = null;
      let winEvalResult: unknown = [1, 1, 28800];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map((c) => {
          if (c[0] === "GET" && String(c[1]).startsWith("user:cooldown:")) return { result: cooldownValue };
          if (c[0] === "SET" && String(c[1]).startsWith("lock:")) return { result: "OK" };
          if (c[0] === "HGET") return { result: null };
          if (c[0] === "EVAL" && String(c[3]).startsWith("ad:8h_win:")) return { result: winEvalResult };
          return { result: "OK" };
        });
      });

      const { handleSeenAction } = loadEngagementActions(pipe) as {
        handleSeenAction: (sb: unknown, adId: string, email: string, reqEmail: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sbOk = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: { id: "ad-s1", user_email: "adv@paayh.com", is_paused: false, completed_at: null, cost_per_impression: 10, impressions: 100, impression_count: 5 },
            error: null,
          },
          users: { data: { id: "u1", monetization_clicks: 5, monetized: "false", is_blocked: false }, error: null },
        },
        rpcImpl: async () => ({ data: { impression_count: 6, new_click_count: 6 }, error: null }),
      });

      // 1. 45-minute-old token rejected with 403 TOKEN_EXPIRED (unified 30m TTL)
      const expiredRes = await handleSeenAction(sbOk, "ad-s1", "u@paayh.com", "u@paayh.com", {
        token: "t1",
        servedAt: String(Date.now() - 45 * 60 * 1000),
      });
      expect(expiredRes.status).toBe(403);
      expect((await expiredRes.json()).code).toBe("TOKEN_EXPIRED");

      // 2. Active cooldown returns 429 COOLDOWN_ACTIVE
      cooldownValue = JSON.stringify({ cooldownUntil: new Date(Date.now() + 60_000).toISOString(), cooldownType: "pacing_15m" });
      const cdRes = await handleSeenAction(sbOk, "ad-s1", "u@paayh.com", "u@paayh.com", {
        token: "t2",
        servedAt: String(Date.now() - 5_000),
      });
      expect(cdRes.status).toBe(429);
      expect((await cdRes.json()).code).toBe("COOLDOWN_ACTIVE");
      cooldownValue = null;

      // 3. Blocked user returns 403 ACCOUNT_BLOCKED
      const sbBlocked = makeSupabaseMock({
        tableData: {
          addsactive: { data: { id: "ad-s1", user_email: "adv@paayh.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", is_blocked: true, blocked_until: null }, error: null },
        },
      });
      const blkRes = await handleSeenAction(sbBlocked, "ad-s1", "u@paayh.com", "u@paayh.com", {
        token: "t3",
        servedAt: String(Date.now() - 5_000),
      });
      expect(blkRes.status).toBe(403);
      expect((await blkRes.json()).code).toBe("ACCOUNT_BLOCKED");

      // 4. 8h cap returns windowCapped: true
      winEvalResult = [0, 2, 1200];
      const capRes = await handleSeenAction(sbOk, "ad-s1", "u@paayh.com", "u@paayh.com", {
        token: "t4",
        servedAt: String(Date.now() - 5_000),
      });
      expect(capRes.status).toBe(200);
      expect((await capRes.json()).windowCapped).toBe(true);
      winEvalResult = [1, 1, 28800];

      // 5. Healthy seen burns progress EX 7500, decrements ad:budget_rem, syncs freq/pacing/last_viewed/seen:ads
      pipeCalls.length = 0;
      const okRes = await handleSeenAction(sbOk, "ad-s1", "u@paayh.com", "u@paayh.com", {
        token: "t5",
        servedAt: String(Date.now() - 5_000),
      });
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson).toHaveProperty("monetizationUnlocked");
      expect(okJson).toHaveProperty("atwUpgraded");
      const okCmds = pipeCalls.flat();
      expect(okCmds.some((c) => c[0] === "SET" && String(c[1]).startsWith("used:feed_progress:") && c[4] === 7500)).toBe(true);
      expect(okCmds.some((c) => c[0] === "EVAL" && c[3] === "ad:budget_rem:ad-s1")).toBe(true);
      expect(okCmds.some((c) => c[0] === "HINCRBY" && String(c[1]).startsWith("user:freq:u@paayh.com:"))).toBe(true);
      expect(okCmds.some((c) => c[0] === "HINCRBY" && String(c[1]).startsWith("user:pacing:u@paayh.com:"))).toBe(true);
      expect(okCmds.some((c) => c[0] === "HSET" && c[1] === "user:last_viewed:u@paayh.com")).toBe(true);
      expect(okCmds.some((c) => c[0] === "SADD" && c[1] === "seen:ads:u@paayh.com")).toBe(true);
    });
  });

  describe("3. Edge handleRecordClick parity (progress burn + seen + monetization_clicks + payload fields)", () => {
    it("credits seen + monetization_clicks once on feed click and skips bookmark clicks", async () => {
      const finalizeCalls: Array<Record<string, unknown>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => cmds.map(() => ({ result: "OK" })));
      let burnStatus: "ok" | "duplicate" = "ok";

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: pipe,
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, count: 1, limit: 2, resetInSeconds: 28800 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 10,
          finalizeSeenUserProgress: async (args: Record<string, unknown>) => {
            finalizeCalls.push(args);
            return makeJson({
              success: true,
              ...(args.extraPayload as Record<string, unknown>),
              clicksCount: 51,
              isMonetized: false,
              atwTier: "ATW1",
              holdingCap: 30000,
              impressionCount: args.impressionCount,
              seen: args.impressionCount,
              milestoneNotified: false,
            });
          },
          handleRecordHighlightImpression: async () => makeJson({ success: true }),
          tryBurnSeenFeedProgressWithStatus: async () => burnStatus,
          verifySignedFeedTokenEdge: async (p: { body: Record<string, unknown> }) => ({
            ok: true,
            token: String(p.body.token || "tok"),
            nowMs: Date.now(),
            tokenScope: p.body.source === "bookmark" ? "bookmark" : "feed",
          }),
        },
      });

      const handleRecordClick = mod.handleRecordClick as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const sb = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: { id: "ad-c1", ad_type: "business", user_email: "adv@paayh.com", is_paused: false, completed_at: null, user_frequency_cap: 1, impression_count: 9 },
            error: null,
          },
          users: { data: { id: "u1", monetization_clicks: 50, monetized: "false" }, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "record_ad_seen") return { data: { impression_count: 10 }, error: null };
          if (name === "increment_user_click_progress") return { data: [{ new_click_count: 51 }], error: null };
          return { data: { success: true }, error: null };
        },
      });

      const feedRes = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-c1",
        clickType: "website",
        token: "tok-1",
        servedAt: Date.now() - 1000,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      const feedJson = await feedRes.json();
      expect(feedRes.status).toBe(200);
      expect(feedJson.clicksCount).toBe(51);
      expect(feedJson.impressionCount).toBe(10);
      expect(feedJson.seen).toBe(10);
      expect(feedJson.atwTier).toBe("ATW1");
      expect(finalizeCalls).toHaveLength(1);

      // Duplicate token does NOT re-credit seen or monetization_clicks
      burnStatus = "duplicate";
      const dupRes = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-c1",
        clickType: "whatsapp",
        token: "tok-1",
        servedAt: Date.now() - 1000,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      expect(dupRes.status).toBe(200);
      expect(finalizeCalls).toHaveLength(1);

      // Bookmark click skips progress crediting completely
      burnStatus = "ok";
      const bmRes = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-c1",
        clickType: "website",
        source: "bookmark",
        token: "bm:tok-2",
        servedAt: Date.now() - 1000,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      expect(bmRes.status).toBe(200);
      expect(finalizeCalls).toHaveLength(1);
    });
  });

  describe("4. Edge cancel_ad clears ad_bookmarks (atomic RPC + cleanup queue + missing-RPC fallback)", () => {
    it("enqueues cleanup:deleted_bookmark_ads when hasMore === true and falls back when RPC missing", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map(() => ({ result: "OK" }));
      });
      const evictMock = vi.fn(async () => {});
      const { handlePauseOrCancel } = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({}), getScoreIncrementForStars: () => 0 },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}), parseNumericAtwLevel: () => 1 },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: evictMock,
          invalidateHighlightsPoolCacheEdge: async () => {},
        },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: pipe },
        "../_shared/recovery.ts": { archiveRowsToRecoveryTrashEdge: async () => {} },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
      }) as {
        handlePauseOrCancel: (sb: unknown, email: string, action: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sbHasMore = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: { id: "ad-del-1", user_email: "owner@paayh.com", ad_type: "business", impressions: 10, impression_count: 10 },
            error: null,
          },
        },
        rpcImpl: async () => ({ data: { hasMore: true }, error: null }),
      });
      const r1 = await handlePauseOrCancel(sbHasMore, "owner@paayh.com", "cancel_ad", { adId: "ad-del-1" });
      expect(r1.status).toBe(200);
      expect(sbHasMore.rpc).toHaveBeenCalledWith("clear_ad_bookmarks_atomic", { p_ad_id: "ad-del-1", p_batch_limit: 5000 });
      expect(pipeCalls.flat().some((c) => c[0] === "SADD" && c[1] === "cleanup:deleted_bookmark_ads" && c[2] === "ad-del-1")).toBe(true);
      expect(pipeCalls.flat().some((c) => c[0] === "DEL" && c[1] === "user:campaigns:owner@paayh.com")).toBe(true);
      expect(evictMock).toHaveBeenCalledTimes(1);

      // Fallback when RPC missing deletes ad_bookmark_messages & ad_bookmarks directly
      const sbMissing = makeSupabaseMock({
        tableData: {
          addsactive: { data: null, error: null },
          adds: { data: { id: "ad-del-2", user_email: "owner@paayh.com", ad_type: "business" }, error: null },
        },
        rpcImpl: async () => ({ data: null, error: { code: "42883", message: "function does not exist" } }),
      });
      const r2 = await handlePauseOrCancel(sbMissing, "owner@paayh.com", "cancel_ad", { adId: "ad-del-2" });
      expect(r2.status).toBe(200);
      expect(sbMissing.deletes.some((d) => d.table === "ad_bookmarks")).toBe(true);
      expect(sbMissing.deletes.some((d) => d.table === "ad_bookmark_messages")).toBe(true);
    });
  });

  describe("5. Rec #7 & status parity on Web files (static + runtime verification)", () => {
    it("Web behavioralSegments.ts guards L1 & L2 writes on transient DB errors (matches Edge)", async () => {
      const redisSet = vi.fn(async () => "OK");
      vi.doMock("@/lib/redis", () => ({
        default: { status: "ready", get: vi.fn(async () => null), set: redisSet },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: { code: "57014", message: "statement timeout" } }),
              }),
            }),
          }),
        },
      }));
      const { getUserBehavioralSnapshot } = await import("../targeting/behavioralSegments");
      const snap = await getUserBehavioralSnapshot("transient@paayh.com");
      expect(snap.totalClicks).toBe(0);
      expect(redisSet).not.toHaveBeenCalled();
    });

    it("Web highlights/route.ts, mutualHandler.ts, pohTokenBurn.ts, and pause routes match Edge contracts", () => {
      const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
      const hlSrc = read("app/api/highlights/route.ts");
      expect(hlSrc).toContain("has_cancelled_monetization");
      expect(hlSrc).toContain("monetization_clicks");
      expect(hlSrc).toContain("is_career");
      expect(hlSrc).toContain("is_affiliate");
      expect(hlSrc).toContain("isAdminEmail");

      const mutSrc = read("lib/earn/mutualHandler.ts");
      expect(mutSrc).toContain('errCode === "ALREADY_MUTUAL"');
      expect(mutSrc).toContain("409");

      const burnSrc = read("lib/earn/pohTokenBurn.ts");
      expect(burnSrc).not.toMatch(/TOKEN_REPLAYED[\s\S]{0,120}status:\s*403/);

      const pauseAdSrc = read("app/api/campaigns/pause/route.ts");
      expect(pauseAdSrc).toContain("evictAdFromRedisCategoryPools");
      expect(pauseAdSrc).toContain("ad:detail:");

      const pauseHlSrc = read("app/api/highlights/pause/route.ts");
      expect(pauseHlSrc).toContain("invalidateAllHighlights");
    });
  });

  describe("6. Edge vote_poll patches ad:detail in-place and syncs Redis counters", () => {
    it("patches warm ad:detail JSON in-place and updates user:live_clicks:v2 (EX 30d), freq, pacing & last_viewed", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map((c) => {
          if (c[0] === "GET" && String(c[1]).startsWith("ad:detail:")) {
            return { result: JSON.stringify({ id: "ad-p1", poll_vote_counts: [1, 0], poll_total_votes: 1 }) };
          }
          return { result: "OK" };
        });
      });

      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }),
        },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: pipe,
        },
        "./engagementHelpers.ts": {
          getFeedSigningCandidateSecrets: () => ["test-earn-secret-rec14"],
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
        },
      }) as {
        handleVotePoll: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const servedAt = String(Date.now() - 2_000);
      const token = signHmacSha384(`ad-p1:u@paayh.com:${servedAt}`, "test-earn-secret-rec14");
      const sb = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: {
              id: "ad-p1",
              user_email: "adv@paayh.com",
              is_paused: false,
              completed_at: null,
              poll_options: ["Yes", "No"],
              poll_vote_counts: [1, 0],
              poll_total_votes: 1,
              clicks_poll: 1,
            },
            error: null,
          },
          users: { data: { id: "u1", monetization_clicks: 10, monetized: "false" }, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "vote_ad_poll_atomic") {
            return { data: { success: true, already_voted: false, option_index: 1, counts: [1, 1], total_votes: 2, percentages: [50, 50] }, error: null };
          }
          if (name === "increment_user_click_progress") return { data: [{ new_click_count: 11 }], error: null };
          if (name === "record_ad_seen") return { data: { impression_count: 4 }, error: null };
          return { data: { success: true }, error: null };
        },
      });

      const res = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-p1",
        optionIndex: 1,
        token,
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 202, t: 45, mode: "tap" },
          { x: 100, y: 201, t: 96, mode: "tap" },
        ],
      });
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.impressionCount).toBe(4);
      expect(json.seen).toBe(4);

      const cmds = pipeCalls.flat();
      expect(cmds.some((c) => c[0] === "SET" && c[1] === "ad:detail:ad-p1" && String(c[2]).includes('"poll_total_votes":2'))).toBe(true);
      expect(cmds.some((c) => c[0] === "SET" && c[1] === "user:live_clicks:v2:u@paayh.com" && c[4] === 86400 * 30)).toBe(true);
      expect(cmds.some((c) => c[0] === "HINCRBY" && String(c[1]).startsWith("user:freq:u@paayh.com:"))).toBe(true);
      expect(cmds.some((c) => c[0] === "HINCRBY" && String(c[1]).startsWith("user:pacing:u@paayh.com:"))).toBe(true);
      expect(cmds.some((c) => c[0] === "HSET" && c[1] === "user:last_viewed:u@paayh.com")).toBe(true);
    });

    it("preserves remaining ad:detail TTL and falls back to record_ad_cta_click_atomic on Upstash error arrays", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map((c) => {
          if (c[0] === "GET" && String(c[1]).startsWith("ad:detail:")) {
            return { result: JSON.stringify({ id: "ad-p2", poll_vote_counts: [0, 0], poll_total_votes: 0 }) };
          }
          if (c[0] === "TTL" && String(c[1]).startsWith("ad:detail:")) {
            return { result: 137 };
          }
          if (c[0] === "HINCRBY" && String(c[1]) === "buffer:{admin_ad_cta_clicks}") {
            return { error: "ERR quota exceeded" };
          }
          return { result: "OK" };
        });
      });

      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }),
        },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: pipe,
        },
        "./engagementHelpers.ts": {
          getFeedSigningCandidateSecrets: () => ["test-earn-secret-rec14"],
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
        },
      }) as {
        handleVotePoll: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sb = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: {
              id: "ad-p2",
              user_email: "adv@paayh.com",
              is_paused: false,
              completed_at: null,
              poll_options: ["A", "B"],
              poll_vote_counts: [0, 0],
              poll_total_votes: 0,
              clicks_poll: 0,
            },
            error: null,
          },
        },
        rpcImpl: async (name) => {
          if (name === "vote_ad_poll_atomic") {
            return { data: { success: true, already_voted: false, option_index: 0, counts: [1, 0], total_votes: 1, percentages: [100, 0] }, error: null };
          }
          return { data: { success: true }, error: null };
        },
      });

      const p2ServedAt = String(Date.now() - 2_000);
      const p2Token = signHmacSha384(`ad-p2:u@paayh.com:${p2ServedAt}`, "test-earn-secret-rec14");
      const res = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-p2",
        optionIndex: 0,
        token: p2Token,
        servedAt: p2ServedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 202, t: 45, mode: "tap" },
          { x: 100, y: 201, t: 96, mode: "tap" },
        ],
      });
      expect(res.status).toBe(200);
      const cmds = pipeCalls.flat();
      // Preserves remaining TTL 137s instead of resetting to 300s
      expect(cmds.some((c) => c[0] === "SET" && c[1] === "ad:detail:ad-p2" && c[4] === 137)).toBe(true);
      // Falls back to record_ad_cta_click_atomic when Upstash returns an error object inside array
      expect(
        sb.rpc.mock.calls.some((c) => c[0] === "record_ad_cta_click_atomic"),
      ).toBe(true);
    });
  });

  describe("7. Edge claimFallback finalizes payment row & HMAC seal after agent commission + cancel_ad addscompleted + seen daily_retarget_cap", () => {
    it("finalizes fallback earning payment & HMAC seal AFTER apply_agent_commission_atomic deducts commission", async () => {
      const finalizeSpy = vi.fn(async () => {});
      const { executeDirectDbEarnFallback } = loadEdgeModule(
        "supabase/functions/earn-payout/claimFallback.ts",
        {
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, isUnlimited: false, holdingCap: 30000, score: 0.1 }),
          },
          "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 1,
              maxPossibleUserCap: 1,
              dailyUserCap: 1,
              broadeningStage: 2,
              minSpacingMs: 86_400_000,
              isUnpaidPlatform: false,
            }),
          },
          "../_shared/retargetCohort.ts": {
            evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true }),
            loadReservedSlotsByAdIdsEdge: async () => ({}),
          },
        },
      ) as {
        executeDirectDbEarnFallback: (args: Record<string, unknown>) => Promise<Response>;
      };

      const sb = makeSupabaseMock({
        tableData: {
          users: {
            data: { id: "u1", email: "earner@paayh.com", balance: 100, monetization_clicks: 600, monetized: "true", atw_tier: "ATW1" },
            error: null,
          },
          ad_impressions: { data: null, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "apply_agent_commission_atomic") {
            return {
              data: {
                applied: true,
                deducted: 0.25,
                net_earner_amount: 4.67,
                earner_new_balance: 104.67,
                agent1_email: "agent@paayh.com",
              },
              error: null,
            };
          }
          return { data: { success: true }, error: null };
        },
      });
      // Override addsactive update CAS check to succeed
      const origFrom = sb.from;
      sb.from = vi.fn((table: string) => {
        const chain = origFrom(table);
        if (table === "addsactive" || table === "users") {
          return {
            ...chain,
            update: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    select: () => ({ maybeSingle: async () => ({ data: { id: "row-ok" }, error: null }) }),
                  }),
                  select: () => ({ maybeSingle: async () => ({ data: { id: "row-ok" }, error: null }) }),
                }),
                is: () => ({
                  select: () => ({ maybeSingle: async () => ({ data: { id: "row-ok" }, error: null }) }),
                }),
              }),
            }),
          };
        }
        return chain;
      });

      const recorded = {
        reference: "earn_fb_123",
        metadata: { ad_id: "ad-fb-1" },
        brandName: "Acme",
        categoryLabel: "Business",
        sourceLabel: "Ad View",
      };
      const res = await executeDirectDbEarnFallback({
        supabase: sb,
        adId: "ad-fb-1",
        cleanEmail: "earner@paayh.com",
        adRow: {
          id: "ad-fb-1",
          user_email: "adv@paayh.com",
          cost_per_impression: 10,
          impressions: 100,
          impression_count: 1,
          ad_type: "business",
        },
        currentImpCount: 1,
        targetImpressions: 100,
        rawCpi: 10,
        earnedRate: 4.92,
        onRecordPayment: async () => recorded,
        onFinalizePayment: finalizeSpy,
      });
      expect(res.status).toBe(200);
      expect(finalizeSpy).toHaveBeenCalledTimes(1);
      expect(finalizeSpy).toHaveBeenCalledWith({
        recorded,
        grossAmountNgn: 4.92,
        netAmountNgn: 4.67,
        agentCommissionDeducted: 0.25,
      });
      const json = await res.json();
      expect(json.net_credited).toBe(4.67);
      expect(json.agent_commission_deducted).toBe(0.25);
      expect(json.upline_agent_email).toBe("agent@paayh.com");
    });

    it("Edge cancel_ad removes campaigns present only in addscompleted and clears ad_bookmarks", async () => {
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => cmds.map(() => ({ result: "OK" })));
      const { handlePauseOrCancel } = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({}), getScoreIncrementForStars: () => 0 },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}), parseNumericAtwLevel: () => 1 },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateHighlightsPoolCacheEdge: async () => {},
        },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: pipe },
        "../_shared/recovery.ts": { archiveRowsToRecoveryTrashEdge: async () => {} },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
      }) as {
        handlePauseOrCancel: (sb: unknown, email: string, action: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sb = makeSupabaseMock({
        tableData: {
          addscompleted: { data: { id: "ad-ac-1", user_email: "owner@paayh.com", ad_type: "business" }, error: null },
        },
      });
      const res = await handlePauseOrCancel(sb, "owner@paayh.com", "cancel_ad", { adId: "ad-ac-1" });
      expect(res.status).toBe(200);
      expect(sb.rpc).toHaveBeenCalledWith("clear_ad_bookmarks_atomic", { p_ad_id: "ad-ac-1", p_batch_limit: 5000 });
      expect(sb.deletes.some((d) => d.table === "addscompleted")).toBe(true);
    });

    it("Edge handleRecordClick passes broadening maxPossibleUserCap (does not prematurely add stage-0 ad to seen:ads)", async () => {
      const finalizeCalls: Array<Record<string, unknown>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => cmds.map(() => ({ result: "OK" })));

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: pipe,
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 3 }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, count: 1, limit: 2, resetInSeconds: 28800 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 10,
          finalizeSeenUserProgress: async (args: Record<string, unknown>) => {
            finalizeCalls.push(args);
            return makeJson({ success: true, clicksCount: 51, impressionCount: 10, seen: 10 });
          },
          handleRecordHighlightImpression: async () => makeJson({ success: true }),
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async (p: { body: Record<string, unknown> }) => ({
            ok: true,
            token: String(p.body.token || "tok"),
            nowMs: Date.now(),
            tokenScope: "feed",
          }),
        },
      });

      const handleRecordClick = mod.handleRecordClick as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const sb = makeSupabaseMock({
        tableData: {
          addsactive: {
            data: { id: "ad-c-stage0", ad_type: "business", user_email: "adv@paayh.com", is_paused: false, completed_at: null, user_frequency_cap: 1, impression_count: 9 },
            error: null,
          },
          users: { data: { id: "u1", monetization_clicks: 50, monetized: "false" }, error: null },
        },
        rpcImpl: async (name) => {
          if (name === "record_ad_seen") return { data: { impression_count: 10 }, error: null };
          if (name === "increment_user_click_progress") return { data: [{ new_click_count: 51 }], error: null };
          return { data: { success: true }, error: null };
        },
      });

      const res = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-c-stage0",
        clickType: "website",
        token: "tok-stage0",
        servedAt: Date.now() - 1000,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      expect(res.status).toBe(200);
      expect(finalizeCalls).toHaveLength(1);
      expect(finalizeCalls[0].maxPossibleCap).toBe(3);
    });

    it("Web mutualHandler.ts source syncs user:freq, user:freq_lifetime, and user:last_viewed", () => {
      const mutSrc = fs.readFileSync(path.join(process.cwd(), "lib/earn/mutualHandler.ts"), "utf8");
      expect(mutSrc).toContain("user:freq:${emailKey}:${mutualToday}");
      expect(mutSrc).toContain("user:freq_lifetime:${emailKey}");
      expect(mutSrc).toContain("user:last_viewed:${emailKey}");
    });
  });
});
