import crypto from "node:crypto";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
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

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
    serveCapture?: (fn: (req: Request) => Promise<Response>) => void;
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
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          mocks.serveCapture?.(fn);
        },
      };
    }
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/moderation.ts" || specifier === "./moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts");
    }
    if (specifier === "../_shared/savedAudience.ts") {
      return loadEdgeModule("supabase/functions/_shared/savedAudience.ts");
    }
    if (specifier === "./savedAudience.ts") {
      return {
        handleSavedAudienceSummaryEdge: async () => new Response(JSON.stringify({ success: true })),
        handleSavedAudienceCountEdge: async () => new Response(JSON.stringify({ success: true })),
      };
    }
    if (specifier === "./adCredits.ts") {
      return {
        handleGetAdCreditEdge: async () => new Response(JSON.stringify({ credit: null, reachSummary: null })),
        handleSubmitAdCreditAdEdge: async () => new Response(JSON.stringify({ success: true })),
      };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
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

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

const makeJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeError = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error, ...extra }, status);

function signHmacSha384(payload: string, secret: string): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function makeChain(result: { data?: unknown; error?: unknown } = { data: null, error: null }) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "order", "limit", "update", "insert", "delete", "upsert"]) {
    chain[m] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn(async () => result);
  chain.single = vi.fn(async () => result);
  return chain;
}

function makeSupabaseMock(opts?: {
  tableResults?: Record<string, { data?: unknown; error?: unknown }>;
  rpc?: ReturnType<typeof vi.fn>;
}) {
  return {
    from: vi.fn((table: string) => makeChain(opts?.tableResults?.[table] ?? { data: null, error: null })),
    rpc: opts?.rpc ?? vi.fn(async () => ({ data: null, error: null })),
  };
}

describe("Recommendation #6: Edge Fail-Closed Security Guards", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  describe("1. tryBurnSeenFeedProgress & handleRecordSeen (campaigns-action)", () => {
    function loadHelpers(upstashPipeline: ReturnType<typeof vi.fn>, env?: Record<string, string | undefined>) {
      return loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        env,
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze" }) },
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/highlightImpressionToken.ts": {
            HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
            HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
            HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
            HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
            HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
            verifyHighlightImpressionTokenEdge: vi.fn(async () => ({
              valid: true,
              expSec: Math.floor(Date.now() / 1000) + 3600,
            })),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0 })),
            upstashPipeline,
          },
        },
      });
    }

    it("returns ok/duplicate when Upstash is healthy and fails closed on outage, error, exception, empty token, or missing prod config", async () => {
      const pipe = vi.fn();
      const helpers = loadHelpers(pipe);
      const burnStatus = helpers.tryBurnSeenFeedProgressWithStatus as (t: string) => Promise<string>;
      const burnBool = helpers.tryBurnSeenFeedProgress as (t: string) => Promise<boolean>;

      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      expect(await burnStatus("tok-1")).toBe("ok");

      pipe.mockResolvedValueOnce([{ result: null }]);
      expect(await burnStatus("tok-1")).toBe("duplicate");

      pipe.mockResolvedValueOnce(null);
      expect(await burnStatus("tok-1")).toBe("unavailable");
      pipe.mockResolvedValueOnce(null);
      expect(await burnBool("tok-1")).toBe(false);

      pipe.mockResolvedValueOnce([{ error: "ERR down" }]);
      expect(await burnStatus("tok-1")).toBe("unavailable");

      pipe.mockRejectedValueOnce(new Error("timeout"));
      expect(await burnStatus("tok-1")).toBe("unavailable");

      expect(await burnStatus("")).toBe("unavailable");
      expect(await burnBool("")).toBe(false);

      const prodNoRedis = loadHelpers(pipe, {
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        SUPABASE_URL: "https://proj.supabase.co",
      });
      expect(
        await (prodNoRedis.tryBurnSeenFeedProgressWithStatus as (t: string) => Promise<string>)("tok-1"),
      ).toBe("unavailable");
    });

    it("handleRecordSeen returns 503 REPLAY_GUARD_UNAVAILABLE when replay guard is unavailable", async () => {
      const sb = makeSupabaseMock();
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0 })),
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({ allowed: true, count: 1, limit: 2, resetInSeconds: 100 })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(),
            finalizeSeenUserProgress: vi.fn(),
            handleRecordHighlightImpression: vi.fn(),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "unavailable"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-valid",
              nowMs: Date.now(),
              tokenScope: "feed",
            })),
          },
        },
      });
      const res = await (
        mod.handleRecordSeen as (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response>
      )(sb, "u@test.com", { adId: "ad-1" });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(sb.rpc).not.toHaveBeenCalled();
    });
  });

  describe("2. earn-payout tokenAndArchive & handleMutualAction / handleSeenAction", () => {
    function loadTokenMod(upstashPipeline: ReturnType<typeof vi.fn>, env?: Record<string, string | undefined>) {
      return loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        env,
        moduleExports: {
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          },
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/rateLimit.ts": { upstashPipeline },
        },
      });
    }

    it("tryBurnEdgeFeedProgress, checkEdgeEarnTokenReplay, acquireEdgeEarnClaimLockAndPace, and burnEdgeEarnTokensAndPace fail closed on Upstash outage", async () => {
      const pipe = vi.fn();
      const mod = loadTokenMod(pipe);

      const burnProg = mod.tryBurnEdgeFeedProgressWithStatus as (t: string) => Promise<string>;
      const checkReplay = mod.checkEdgeEarnTokenReplay as (
        e: string,
        t: string,
      ) => Promise<{ ok: boolean; status?: number; code?: string; tokenHash?: string }>;
      const acquireLock = mod.acquireEdgeEarnClaimLockAndPace as (
        e: string,
        h: string,
      ) => Promise<{ ok: boolean; status?: number; code?: string }>;
      const burnEarn = mod.burnEdgeEarnTokensAndPace as (
        e: string,
        h: string,
      ) => Promise<{ ok: boolean; status?: number; code?: string }>;

      // Healthy allow
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      expect(await burnProg("t1")).toBe("ok");
      pipe.mockResolvedValueOnce([{ result: null }, { result: null }, { result: null }, { result: 0 }, { result: 0 }, { result: 0 }]);
      expect((await checkReplay("u@test.com", "t1")).ok).toBe(true);
      // acquireEdgeEarnClaimLockAndPace: single-key EXISTS then SET NX EX (Rec #31 CROSSSLOT-free)
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }]);
      expect((await acquireLock("u@test.com", "abc")).ok).toBe(true);
      // burnEdgeEarnTokensAndPace: single-key EXISTS then SET NX EX (Rec #31 CROSSSLOT-free)
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }, { result: "OK" }, { result: "OK" }]);
      expect((await burnEarn("u@test.com", "abc")).ok).toBe(true);

      // Replay / pacing rejections
      pipe.mockResolvedValueOnce([{ result: "1" }, { result: null }, { result: null }, { result: 0 }, { result: 0 }, { result: 0 }]);
      expect(await checkReplay("u@test.com", "t1")).toMatchObject({ ok: false, status: 409, code: "TOKEN_REPLAYED" });
      pipe.mockResolvedValueOnce([{ result: null }, { result: null }, { result: "1" }, { result: 0 }, { result: 0 }, { result: 0 }]);
      expect(await checkReplay("u@test.com", "t1")).toMatchObject({ ok: false, status: 429, code: "RATE_PACING" });
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: null }, { result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: 1 }]);
      expect(await acquireLock("u@test.com", "abc")).toMatchObject({ ok: false, status: 409, code: "CONCURRENT_CLAIM" });

      // Empty token / empty tokenHash
      expect(await burnProg("")).toBe("unavailable");
      expect(await checkReplay("u@test.com", "")).toMatchObject({ ok: false, status: 403, code: "TOKEN_REQUIRED" });
      expect(await acquireLock("u@test.com", "")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
      expect(await burnEarn("u@test.com", "")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });

      // Outage: null / error / throw -> all 503 fail closed
      pipe.mockResolvedValueOnce(null);
      expect(await burnProg("t1")).toBe("unavailable");
      pipe.mockResolvedValueOnce([{ error: "ERR" }]);
      expect(await burnProg("t1")).toBe("unavailable");

      pipe.mockResolvedValueOnce(null);
      expect(await checkReplay("u@test.com", "t1")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
      pipe.mockResolvedValueOnce([{ result: null }, { error: "ERR" }, { result: null }]);
      expect(await checkReplay("u@test.com", "t1")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
      pipe.mockRejectedValueOnce(new Error("network"));
      expect(await checkReplay("u@test.com", "t1")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });

      pipe.mockResolvedValueOnce(null);
      expect(await acquireLock("u@test.com", "abc")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
      pipe.mockRejectedValueOnce(new Error("network"));
      expect(await acquireLock("u@test.com", "abc")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
      // Outage during SET NX phase also triggers owner-token rollback and fails closed
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce(null);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }]);
      expect(await acquireLock("u@test.com", "abc")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });

      pipe.mockResolvedValueOnce(null);
      expect(await burnEarn("u@test.com", "abc")).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });

      // Missing Redis config in prod -> fail closed
      const prodNoRedis = loadTokenMod(pipe, {
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        SUPABASE_URL: "https://prod.supabase.co",
      });
      expect(await (prodNoRedis.acquireEdgeEarnClaimLockAndPace as (e: string, h: string) => Promise<unknown>)("u@test.com", "abc")).toMatchObject({
        ok: false,
        status: 503,
        code: "REPLAY_GUARD_UNAVAILABLE",
      });
    });

    it("handleMutualAction enforces lock:mutual_pace (429), fails closed on Redis outage (503), and only releases newly-created feed_progress on RPC failure", async () => {
      const secret = "test-earn-secret-key";
      const adId = "ad-mut-1";
      const email = "u@test.com";
      const servedAt = String(Date.now() - 5_000);
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);

      const pipe = vi.fn();
      const realTokenMod = loadTokenMod(pipe);
      const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/highlightImpressionToken.ts": {
            HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
            HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
            HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
            HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
            HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
            verifyHighlightImpressionTokenEdge: vi.fn(async () => ({
              valid: true,
              expSec: Math.floor(Date.now() / 1000) + 3600,
            })),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
          "./tokenAndArchive.ts": realTokenMod,
          "./claimGuards.ts": {
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
            releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
          },
        },
      });
      const handleMutualAction = engMod.handleMutualAction as (
        s: unknown,
        adId: string,
        cleanEmail: string,
        requestedEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const sb = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10, monetized: "false" }, error: null },
        },
        rpc: vi.fn(async () => ({ data: { success: true, new_click_count: 11 }, error: null })),
      });

      // 1. Outage -> 503
      pipe.mockResolvedValueOnce(null);
      const outageRes = await handleMutualAction(sb, adId, email, email, { token, servedAt });
      expect(outageRes.status).toBe(503);
      expect((await outageRes.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(sb.rpc).not.toHaveBeenCalled();

      // 2. Pace lock -> 429 (single-key EXISTS then SET NX EX lock:mutual_pace)
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: null }]);
      const paceRes = await handleMutualAction(sb, adId, email, email, { token, servedAt });
      expect(paceRes.status).toBe(429);
      expect((await paceRes.json()).code).toBe("RATE_PACING");

      // 3. Replayed mutual token -> 200 duplicate
      pipe.mockResolvedValueOnce([{ result: 1 }]);
      const dupRes = await handleMutualAction(sb, adId, email, email, { token, servedAt });
      expect(dupRes.status).toBe(200);
      expect((await dupRes.json()).duplicate).toBe(true);

      // 4. Healthy allow verifies single-key lock:mutual_pace, used:mutual_token, and used:feed_progress
      pipe.mockClear();
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: 1 }]);
      const okRes = await handleMutualAction(sb, adId, email, email, { token, servedAt });
      expect(okRes.status).toBe(200);
      expect(String((pipe.mock.calls[0][0] as Array<Array<unknown>>)[0][1])).toMatch(/^used:mutual_token:/);
      expect((pipe.mock.calls[1][0] as Array<Array<unknown>>)[0][1]).toBe(`lock:mutual_pace:${email}`);
      const burnCmds = pipe.mock.calls[2][0] as Array<Array<unknown>>;
      expect(String(burnCmds[0][1])).toMatch(/^used:mutual_token:/);
      expect(String(burnCmds[1][1])).toMatch(/^used:feed_progress:/);

      // 5. RPC failure when progWasNew === false releases ONLY used:mutual_token (preserves prior seen feed_progress)
      pipe.mockClear();
      const sbFail = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
        rpc: vi.fn(async () => ({ data: { success: false, error: "already mutual", code: "ALREADY_MUTUAL" }, error: null })),
      });
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: null }]);
      pipe.mockResolvedValueOnce([{ result: 1 }]);
      const failRes = await handleMutualAction(sbFail, adId, email, email, { token, servedAt });
      expect(failRes.status).toBe(409);
      const releaseCmds = pipe.mock.calls[3][0] as Array<Array<string | number>>;
      expect(releaseCmds).toHaveLength(1);
      expect(String(releaseCmds[0][3])).toMatch(/^used:mutual_token:/);

      // 6. Partial Redis error on burnRes[1] (used:feed_progress) rolls back all 3 locks and fails closed (503)
      pipe.mockClear();
      const sbPartialErr = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
      });
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { error: "ERR progress write failed" }]);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }, { result: 0 }]);
      const partialErrRes = await handleMutualAction(sbPartialErr, adId, email, email, { token, servedAt });
      expect(partialErrRes.status).toBe(503);
      expect((await partialErrRes.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(sbPartialErr.rpc).not.toHaveBeenCalled();
      const partialRbCmds = pipe.mock.calls[3][0] as Array<Array<string | number>>;
      expect(partialRbCmds).toHaveLength(3);
      expect(partialRbCmds[0][3]).toBe(`lock:mutual_pace:${email}`);
      expect(String(partialRbCmds[1][3])).toMatch(/^used:mutual_token:/);
      expect(String(partialRbCmds[2][3])).toMatch(/^used:feed_progress:/);

      // 7. Replayed mutual token (burnRes[0] === null) that newly created progressKey (burnRes[1] === "OK") rolls back both pace & progress
      pipe.mockClear();
      const sbReplayNewProg = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
      });
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: null }, { result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }]);
      const replayNewProgRes = await handleMutualAction(sbReplayNewProg, adId, email, email, { token, servedAt });
      expect(replayNewProgRes.status).toBe(200);
      expect((await replayNewProgRes.json()).duplicate).toBe(true);
      expect(sbReplayNewProg.rpc).not.toHaveBeenCalled();
      const replayRbCmds = pipe.mock.calls[3][0] as Array<Array<string | number>>;
      expect(replayRbCmds).toHaveLength(2);
      expect(replayRbCmds[0][3]).toBe(`lock:mutual_pace:${email}`);
      expect(String(replayRbCmds[1][3])).toMatch(/^used:feed_progress:/);

      // 8. Truncated burnRes (missing second entry) fails closed with 503 and rolls back all 3 locks
      pipe.mockClear();
      const sbTrunc = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null }, error: null },
          users: { data: { id: "u1", mutual_count: 1, monetization_clicks: 10 }, error: null },
        },
      });
      pipe.mockResolvedValueOnce([{ result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }, { result: 0 }]);
      const truncRes = await handleMutualAction(sbTrunc, adId, email, email, { token, servedAt });
      expect(truncRes.status).toBe(503);
      expect((await truncRes.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(sbTrunc.rpc).not.toHaveBeenCalled();
    });

    it("earn-payout handleSeenAction returns 503 when Upstash is unavailable", async () => {
      const secret = "test-earn-secret-key";
      const adId = "ad-seen-1";
      const email = "u@test.com";
      const servedAt = String(Date.now() - 5_000);
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
      const pipe = vi.fn(async () => null);
      const realTokenMod = loadTokenMod(pipe);
      const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/highlightImpressionToken.ts": {
            HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
            HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
            HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
            HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
            HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
            verifyHighlightImpressionTokenEdge: vi.fn(async () => ({
              valid: true,
              expSec: Math.floor(Date.now() / 1000) + 3600,
            })),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
          "./tokenAndArchive.ts": realTokenMod,
          "./claimGuards.ts": {
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
            releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
          },
        },
      });
      const sb = makeSupabaseMock();
      const res = await (
        engMod.handleSeenAction as (
          s: unknown,
          adId: string,
          cleanEmail: string,
          requestedEmail: string,
          body: Record<string, unknown>,
        ) => Promise<Response>
      )(sb, adId, email, email, { token, servedAt });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
    });
  });

  describe("3. bookmarkRestrictionGuard fails closed on DB errors & missing client", () => {
    it("returns restricted + unavailable without caching on DB errors, throws, or missing client", async () => {
      const mod = loadEdgeModule("supabase/functions/_shared/bookmarkRestrictionGuard.ts", {
        moduleExports: {
          "./bookmarkCostGuard.ts": { isEdgeUpstashConfigured: () => false },
          "./rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        },
      });
      const check = mod.getBookmarkRestrictionStatusEdge as (
        sb: unknown,
        email: string,
      ) => Promise<{ restricted: boolean; unavailable?: boolean; permanent: boolean }>;
      const reset = mod.resetBookmarkRestrictionEdgeL1ForTest as () => void;
      reset();

      const errSb = makeSupabaseMock({
        tableResults: { users: { data: null, error: { message: "db down" } } },
      });
      expect(await check(errSb, "u@test.com")).toMatchObject({ restricted: true, unavailable: true, permanent: false });

      // Must NOT have cached transient failure — next healthy read succeeds
      const okSb = makeSupabaseMock({
        tableResults: { users: { data: { bookmark_perm_banned: false, bookmark_restricted_until: null }, error: null } },
      });
      expect(await check(okSb, "u@test.com")).toMatchObject({ restricted: false });

      reset();
      const throwSb = {
        from: () => {
          throw new Error("boom");
        },
      };
      expect(await check(throwSb, "u2@test.com")).toMatchObject({ restricted: true, unavailable: true });
      expect(await check(null, "u3@test.com")).toMatchObject({ restricted: true, unavailable: true });
    });
  });

  describe("4. retargetCohort fails closed on get_ads_reserved_slots errors", () => {
    it("reserves all remaining slots (MAX_SAFE_INTEGER) on RPC error, non-array data, throw, or missing client", async () => {
      const mod = loadEdgeModule("supabase/functions/_shared/retargetCohort.ts");
      const loadSlots = mod.loadReservedSlotsByAdIdsEdge as (
        ids: string[],
        sb: unknown,
      ) => Promise<Record<string, number>>;
      const evalFresh = mod.evaluateFreshCohortEnrollmentEdge as (input: Record<string, unknown>) => {
        allowed: boolean;
        reason: string;
      };

      const errSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: null, error: { message: "timeout" } })),
      });
      const errMap = await loadSlots(["ad-1", "ad-2"], errSb);
      expect(errMap["ad-1"]).toBe(Number.MAX_SAFE_INTEGER);
      expect(errMap["ad-2"]).toBe(Number.MAX_SAFE_INTEGER);
      expect(
        evalFresh({
          impressionsTarget: 100,
          impressionCount: 20,
          effectiveUserCap: 3,
          broadeningStage: 0,
          reservedSlots: errMap["ad-1"],
        }),
      ).toMatchObject({ allowed: false, reason: "SLOTS_RESERVED" });

      const badDataSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: { notAnArray: true }, error: null })),
      });
      expect((await loadSlots(["ad-3"], badDataSb))["ad-3"]).toBe(Number.MAX_SAFE_INTEGER);

      const throwSb = {
        rpc: vi.fn(async () => {
          throw new Error("boom");
        }),
      };
      expect((await loadSlots(["ad-4"], throwSb))["ad-4"]).toBe(Number.MAX_SAFE_INTEGER);
      expect((await loadSlots(["ad-5"], null))["ad-5"]).toBe(Number.MAX_SAFE_INTEGER);

      const okSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: [{ ad_id: "ad-ok", reserved_slots: 4 }], error: null })),
      });
      expect(await loadSlots(["ad-ok"], okSb)).toEqual({ "ad-ok": 4 });
    });
  });

  describe("5. consume_ad_8h_window_quota & bookmark click fallback fail closed (503)", () => {
    it("consumeEightHourWindowQuotaEdge marks unavailable: true when Redis & DB RPC both fail", async () => {
      const mod = loadEdgeModule("supabase/functions/_shared/eightHourWindowCap.ts", {
        moduleExports: {
          "./targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ dailyUserCap: 1 }) },
          "./rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        },
      });
      const consume = mod.consumeEightHourWindowQuotaEdge as (params: Record<string, unknown>) => Promise<{
        allowed: boolean;
        unavailable?: boolean;
      }>;

      const errSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: null, error: { message: "db error" } })),
      });
      expect(
        await consume({ supabase: errSb, adId: "ad-1", userEmail: "u@test.com", channel: "website" }),
      ).toMatchObject({ allowed: false, unavailable: true });

      const malformedSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: { count: 1 }, error: null })),
      });
      expect(
        await consume({ supabase: malformedSb, adId: "ad-1", userEmail: "u@test.com", channel: "website" }),
      ).toMatchObject({ allowed: false, unavailable: true });

      const okSb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2, reset_in_seconds: 100 }, error: null })),
      });
      expect(
        await consume({ supabase: okSb, adId: "ad-1", userEmail: "u@test.com", channel: "website" }),
      ).toMatchObject({ allowed: true });
    });

    it("handleRecordClick returns 503 QUOTA_GUARD_UNAVAILABLE on bookmark RPC error and when 8h quota is unavailable", async () => {
      const secret = "test-earn-secret-key";
      const adId = "ad-click-1";
      const email = "u@test.com";
      const servedAt = String(Date.now() - 5_000);
      const bmToken = `bm:${signHmacSha384(`bm:${adId}:${email}:${servedAt}`, secret)}`;
      const pipe = vi.fn();
      const consumeQuota = vi.fn();

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
            upstashPipeline: pipe,
          },
          "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: consumeQuota,
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(),
            finalizeSeenUserProgress: vi.fn(),
            handleRecordHighlightImpression: vi.fn(),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: bmToken,
              nowMs: Date.now(),
              tokenScope: "bookmark",
            })),
          },
        },
      });
      const handleRecordClick = mod.handleRecordClick as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>;

      // Case A: Telemetry locks (primary + coarse + global:primary) acquired, Redis error on bmUniqueKey + DB RPC error -> 503 QUOTA_GUARD_UNAVAILABLE + rolls back telemetry & dedup
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }, { result: "OK" }]); // SET used:telemetry:... (primary + coarse + global:primary)
      pipe.mockResolvedValueOnce([{ error: "ERR down" }]); // SET bmUniqueKey fails
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }, { result: 1 }]); // EVAL release used:telemetry:...
      pipe.mockResolvedValueOnce([{ result: 1 }]); // DEL rl:edge:click:...
      const sbErr = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, ad_type: "business", user_email: "owner@test.com", is_paused: false, completed_at: null, clicks_website: 0 }, error: null },
        },
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc down" } })),
      });
      const resA = await handleRecordClick(sbErr, email, {
        adId,
        clickType: "website",
        token: bmToken,
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      expect(resA.status).toBe(503);
      expect((await resA.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");

      // Case B: Telemetry (primary + coarse + global:primary) + bookmark lock acquired in Redis, then 8h quota returns unavailable -> 503 + releases bmUniqueKey, telemetry & dedup locks
      pipe.mockClear();
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }, { result: "OK" }]); // SET used:telemetry:... (primary + coarse + global:primary)
      pipe.mockResolvedValueOnce([{ result: "OK" }]); // SET bmUniqueKey
      pipe.mockResolvedValueOnce([{ result: 1 }]); // DEL bmUniqueKey on rollback
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }, { result: 1 }]); // EVAL release used:telemetry:...
      pipe.mockResolvedValueOnce([{ result: 1 }]); // DEL rl:edge:click:...
      consumeQuota.mockResolvedValueOnce({ allowed: false, unavailable: true, count: 2, limit: 2, resetInSeconds: 60 });
      const sbOk = makeSupabaseMock({
        tableResults: {
          addsactive: { data: { id: adId, ad_type: "business", user_email: "owner@test.com", is_paused: false, completed_at: null, clicks_website: 0 }, error: null },
        },
      });
      const resB = await handleRecordClick(sbOk, email, {
        adId,
        clickType: "website",
        token: bmToken,
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 38, mode: "tap" },
          { x: 100, y: 200, t: 84, mode: "tap" },
        ],
      });
      expect(resB.status).toBe(503);
      expect((await resB.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(pipe).toHaveBeenCalledTimes(5);
      expect(pipe.mock.calls[2][0][0][0]).toBe("DEL");
      expect(pipe.mock.calls[3][0][0][0]).toBe("EVAL");
      expect(pipe.mock.calls[4][0][0][0]).toBe("DEL");
    });
  });

  describe("6. _shared/securityControls.ts & wiring in campaigns-action / earn-payout", () => {
    it("allows reads during lockdown/pause, blocks mutations on lockdown (503) & frozen (403), and fails closed when Redis (+ PG) are down", async () => {
      const pipe = vi.fn();
      const mod = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        moduleExports: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: pipe,
          },
        },
      });
      const check = mod.checkEdgeSecurityControls as (
        sb: unknown,
        email: string,
        opts: { kind: string; operation?: string },
      ) => Promise<{ allowed: boolean; statusCode: number; code?: string }>;

      const healthySb = makeSupabaseMock({
        tableResults: { system_controls: { data: { transfers_paused: false, withdrawals_paused: false }, error: null } },
      });

      // Read allowed even if Redis would return lockdown
      expect(await check(healthySb, "u@test.com", { kind: "read" })).toMatchObject({ allowed: true, statusCode: 200 });
      expect(pipe).not.toHaveBeenCalled();

      // Readonly lockdown blocks mutation, earn, financial with 503
      pipe.mockResolvedValueOnce([{ result: "1" }, { result: null }]);
      expect(await check(healthySb, "u@test.com", { kind: "mutation" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "READONLY_LOCKDOWN",
      });
      pipe.mockResolvedValueOnce([{ result: "true" }, { result: null }, { result: null }]);
      expect(await check(healthySb, "u@test.com", { kind: "earn" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "READONLY_LOCKDOWN",
      });

      // Frozen user blocked with 403
      pipe.mockResolvedValueOnce([{ result: null }, { result: "true" }]);
      expect(await check(healthySb, "u@test.com", { kind: "mutation" })).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: "USER_FROZEN",
      });

      // Transfers paused blocks earn & financial with 503, allows non-financial mutation
      pipe.mockResolvedValueOnce([{ result: null }, { result: null }, { result: "1" }]);
      expect(await check(healthySb, "u@test.com", { kind: "earn" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "TRANSFERS_PAUSED",
      });
      pipe.mockResolvedValueOnce([{ result: null }, { result: null }]);
      expect(await check(healthySb, "u@test.com", { kind: "mutation" })).toMatchObject({ allowed: true, statusCode: 200 });

      // Redis outage: non-financial mutation fails closed (503)
      pipe.mockResolvedValueOnce(null);
      expect(await check(healthySb, "u@test.com", { kind: "mutation" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "SECURITY_GUARD_UNAVAILABLE",
      });

      // Redis outage + healthy durable Postgres system_controls: financial succeeds; paused PG blocks with 503
      pipe.mockResolvedValueOnce(null);
      expect(await check(healthySb, "u@test.com", { kind: "financial", operation: "withdrawal" })).toMatchObject({
        allowed: true,
        statusCode: 200,
      });
      const pausedPgSb = makeSupabaseMock({
        tableResults: { system_controls: { data: { transfers_paused: false, withdrawals_paused: true }, error: null } },
      });
      pipe.mockResolvedValueOnce(null);
      expect(await check(pausedPgSb, "u@test.com", { kind: "financial", operation: "withdrawal" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "TRANSFERS_PAUSED",
      });

      // Redis outage + Postgres outage: financial fails closed (503)
      const downSb = makeSupabaseMock({
        tableResults: {
          system_controls: { data: null, error: { message: "down" } },
          admin_audit_logs: { data: null, error: { message: "down" } },
        },
      });
      pipe.mockResolvedValueOnce(null);
      expect(await check(downSb, "u@test.com", { kind: "financial", operation: "transfer" })).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "SECURITY_GUARD_UNAVAILABLE",
      });
    });

    it("campaigns-action & earn-payout enforce IP_BLOCKED (403), READONLY_LOCKDOWN (503), USER_FROZEN (403), and classify read vs mutation vs earn/financial", async () => {
      const checkSec = vi.fn(async () => ({ allowed: true, statusCode: 200 }));
      const checkRl = vi.fn(async () => ({ allowed: true, blockedIp: false, remaining: 50, retryAfter: 0 }));

      let campaignsHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/campaigns-action/index.ts", {
        serveCapture: (fn) => {
          campaignsHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
          },
          "../_shared/cors.ts": {
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: checkRl },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: checkSec },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
          "./engagement.ts": {
            handlePauseOrCancel: vi.fn(async () => makeJson({ ok: true })),
            handleRateListeners: vi.fn(async () => makeJson({ ok: true })),
            handleRecordClick: vi.fn(async () => makeJson({ ok: true })),
            handleRecordHighlightImpression: vi.fn(async () => makeJson({ ok: true })),
            handleRecordSeen: vi.fn(async () => makeJson({ ok: true })),
            handleReportAd: vi.fn(async () => makeJson({ ok: true })),
            handleVotePoll: vi.fn(async () => makeJson({ ok: true })),
          },
          "./feed.ts": {
            handleGetFeed: vi.fn(async () => makeJson({ ok: true })),
            handleGetHighlights: vi.fn(async () => makeJson({ ok: true })),
          },
          "./manage.ts": {
            handleBoostCampaignOrHighlight: vi.fn(async () => makeJson({ ok: true })),
            handleCheckCapacity: vi.fn(async () => makeJson({ ok: true })),
            handleListCampaigns: vi.fn(async () => makeJson({ ok: true })),
            handleSubmitAd: vi.fn(async () => makeJson({ ok: true })),
            handleSubmitHighlight: vi.fn(async () => makeJson({ ok: true })),
          },
          "./bookmarks.ts": {
            handleGetBookmarkSummary: vi.fn(async () => makeJson({ ok: true })),
            handleGetBookmarks: vi.fn(async () => makeJson({ ok: true })),
            handleSendBookmarkMessage: vi.fn(async () => makeJson({ ok: true })),
            handleToggleBookmark: vi.fn(async () => makeJson({ ok: true })),
          },
          "./pitch.ts": {
            handleListPitchRequestsEdge: vi.fn(async () => makeJson({ ok: true })),
            handleRequestPitchEdge: vi.fn(async () => makeJson({ ok: true })),
            handleSendPitchEdge: vi.fn(async () => makeJson({ ok: true })),
          },
        },
      });

      const post = (body: unknown, ip = "203.0.113.9") =>
        new Request("https://example.supabase.co/functions/v1/fn", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify(body),
        });

      await campaignsHandler!(post({ action: "list_campaigns" }));
      expect(checkSec).toHaveBeenLastCalledWith(expect.anything(), "u@test.com", { kind: "read" });
      await campaignsHandler!(post({ action: "submit_ad" }));
      expect(checkSec).toHaveBeenLastCalledWith(expect.anything(), "u@test.com", {
        kind: "financial",
        operation: "wallet_pay",
      });
      await campaignsHandler!(post({ action: "record_seen" }));
      expect(checkSec).toHaveBeenLastCalledWith(expect.anything(), "u@test.com", { kind: "mutation" });

      checkRl.mockResolvedValueOnce({ allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 });
      const ipBlockedFeed = await campaignsHandler!(post({ action: "get_feed" }));
      expect(ipBlockedFeed.status).toBe(403);
      expect((await ipBlockedFeed.json()).code).toBe("IP_BLOCKED");

      checkSec.mockResolvedValueOnce({ allowed: false, statusCode: 503, code: "READONLY_LOCKDOWN", error: "locked" } as never);
      const lockRes = await campaignsHandler!(post({ action: "record_seen" }));
      expect(lockRes.status).toBe(503);
      expect((await lockRes.json()).code).toBe("READONLY_LOCKDOWN");

      let earnHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/earn-payout/index.ts", {
        serveCapture: (fn) => {
          earnHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
          },
          "../_shared/cors.ts": {
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: checkRl },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: checkSec },
          "./claimProcessor.ts": { handleEarnClaim: vi.fn(async () => makeJson({ ok: true })) },
          "./engagementActions.ts": {
            handleMutualAction: vi.fn(async () => makeJson({ ok: true })),
            handleSeenAction: vi.fn(async () => makeJson({ ok: true })),
            handleViewStartAction: vi.fn(async () => makeJson({ ok: true })),
          },
        },
      });

      await earnHandler!(post({ adId: "ad-1", type: "earn" }));
      expect(checkSec).toHaveBeenLastCalledWith(expect.anything(), "u@test.com", { kind: "earn" });
      await earnHandler!(post({ adId: "ad-1", type: "mutual" }));
      expect(checkSec).toHaveBeenLastCalledWith(expect.anything(), "u@test.com", { kind: "mutation" });

      checkRl.mockResolvedValueOnce({ allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 });
      const earnIpBlocked = await earnHandler!(post({ adId: "ad-1", type: "earn" }));
      expect(earnIpBlocked.status).toBe(403);
      expect((await earnIpBlocked.json()).code).toBe("IP_BLOCKED");

      checkSec.mockResolvedValueOnce({ allowed: false, statusCode: 403, code: "USER_FROZEN", error: "frozen" } as never);
      const earnFrozen = await earnHandler!(post({ adId: "ad-1", type: "earn" }));
      expect(earnFrozen.status).toBe(403);
      expect((await earnFrozen.json()).code).toBe("USER_FROZEN");

      // payments-action enforces IP_BLOCKED (403) and READONLY_LOCKDOWN (503) on initialize/verify
      let paymentsHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/payments-action/index.ts", {
        serveCapture: (fn) => {
          paymentsHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
          },
          "../_shared/cors.ts": {
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: checkRl },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: checkSec },
          "./handlers.ts": {
            handleGetBeneficiaries: vi.fn(async () => makeJson({ ok: true })),
            handleInitialize: vi.fn(async () => makeJson({ ok: true })),
            handleResolveRecipient: vi.fn(async () => makeJson({ ok: true })),
            handleTransfer: vi.fn(async () => makeJson({ ok: true })),
            handleVerify: vi.fn(async () => makeJson({ ok: true })),
            handleWalletPay: vi.fn(async () => makeJson({ ok: true })),
          },
        },
      });
      checkRl.mockResolvedValueOnce({ allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 });
      const payIpBlocked = await paymentsHandler!(post({ action: "transfer" }));
      expect(payIpBlocked.status).toBe(403);
      expect((await payIpBlocked.json()).code).toBe("IP_BLOCKED");

      checkSec.mockClear();
      checkSec.mockResolvedValueOnce({ allowed: false, statusCode: 503, code: "READONLY_LOCKDOWN", error: "locked" } as never);
      const payInitLocked = await paymentsHandler!(post({ action: "initialize" }));
      expect(payInitLocked.status).toBe(503);
      expect((await payInitLocked.json()).code).toBe("READONLY_LOCKDOWN");
      expect(checkSec).toHaveBeenCalledWith(expect.anything(), "u@test.com", { kind: "mutation" });

      checkSec.mockClear();
      checkSec.mockResolvedValueOnce({ allowed: false, statusCode: 403, code: "USER_FROZEN", error: "frozen" } as never);
      const payVerifyFrozen = await paymentsHandler!(post({ action: "verify" }));
      expect(payVerifyFrozen.status).toBe(403);
      expect((await payVerifyFrozen.json()).code).toBe("USER_FROZEN");

      checkSec.mockClear();
      expect((await paymentsHandler!(post({ action: "beneficiaries" }))).status).toBe(200);
      expect(checkSec).not.toHaveBeenCalled();

      // withdrawals-action enforces IP_BLOCKED (403) pre-auth
      let wdHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/withdrawals-action/index.ts", {
        serveCapture: (fn) => {
          wdHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/adPricing.ts": { getUserCurrencyEdge: () => "NGN" },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            computePhoneHash: vi.fn(),
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: vi.fn(),
            encryptSensitiveFieldEdge: vi.fn(),
          },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
          },
          "../_shared/payoutProvider.ts": {
            calculateTransferFee: vi.fn(),
            getActiveGateway: vi.fn(),
            initiatePayoutWithProvider: vi.fn(),
            listBanksWithProvider: vi.fn(),
            resolveBankAccountWithProvider: vi.fn(),
          },
          "../_shared/koraDisbursement.ts": { normalizeNigerianAccountNumberEdge: (s: string) => s },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: checkRl,
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": { checkEdgeFinancialSecurityGuards: vi.fn() },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "../_shared/ledgerSeal.ts": { recordWithdrawalLedgerSealEdge: vi.fn() },
        },
      });
      checkRl.mockResolvedValueOnce({ allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 });
      const wdIpBlocked = await wdHandler!(post({ action: "banks" }));
      expect(wdIpBlocked.status).toBe(403);
      expect((await wdIpBlocked.json()).code).toBe("IP_BLOCKED");
    });

    it("user-action wires checkEdgeSecurityControls for mutating actions while leaving read actions and logout/sign_out unaffected during lockdown", async () => {
      const checkSec = vi.fn(async () => ({ allowed: true, statusCode: 200 }));
      const checkRl = vi.fn(async () => ({ allowed: true, blockedIp: false, remaining: 89, retryAfter: 0 }));
      const makeStub = (name: string) => vi.fn(async () => makeJson({ ok: true, handler: name }));
      const sb = {
        rpc: vi.fn(async () => ({ data: 100, error: null })),
        from: () => ({
          update: () => ({ eq: async () => ({ error: null }) }),
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
        }),
      };

      let userHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/user-action/index.ts", {
        serveCapture: (fn) => {
          userHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
            getVerifiedUserIdentity: vi.fn(async () => ({ email: "u@test.com" })),
            invalidateEdgeAuthCacheForUser: vi.fn(),
          },
          "../_shared/cors.ts": {
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: checkRl,
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: checkSec },
          "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: vi.fn() },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
          "./agent.ts": {
            handleAgentNetwork: makeStub("agent_network"),
            handleAgentOptOut: makeStub("agent_opt_out"),
            handleAgentRegister: makeStub("agent_register"),
          },
          "./deactivation.ts": { handleDeactivateAccount: makeStub("deactivate_account") },
          "./monetization.ts": {
            fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
            handleCancelMonetization: makeStub("cancel_monetization"),
            handleGetMonetization: makeStub("get_monetization"),
            handleResumeMonetization: makeStub("resume_monetization"),
          },
          "./notificationsStatement.ts": {
            fetchUnreadNotificationsCount: vi.fn(async () => 0),
            handleDeleteNotifications: makeStub("delete_notifications"),
            handleGetNotifications: makeStub("get_notifications"),
            handleGetStatement: makeStub("get_statement"),
            handleMarkNotificationsRead: makeStub("mark_notifications_read"),
          },
          "./pin.ts": {
            handleWalletPinAction: makeStub("wallet_pin_action"),
            handleWalletPinStatus: makeStub("wallet_pin_status"),
          },
          "./syncState.ts": {
            handleGetSyncStateEdge: makeStub("get_sync_state"),
          },
          "./sessions.ts": {
            handleListSessionsEdge: makeStub("list_sessions"),
            handleRevokeSessionEdge: makeStub("revoke_session"),
            extractDeviceIdEdge: vi.fn(() => ""),
            hashDeviceIdEdge: vi.fn(async () => ""),
          },
          "./sessionHistory.ts": {
            handleGetSessionHistoryEdge: makeStub("get_session_history"),
            handleSessionHeartbeatEdge: makeStub("session_heartbeat"),
          },
          "./monetizeAnalytics.ts": {
            handleGetMonetizationAnalyticsEdge: makeStub("get_monetization_analytics"),
          },
          "./languageRequests.ts": {
            handleGetLanguageRequestsEdge: makeStub("get_language_requests"),
            handleRequestLanguageEdge: makeStub("request_language"),
            handleWithdrawLanguageRequestEdge: makeStub("withdraw_language_request"),
          },
          "./helpCenter.ts": {
            handleCreateHelpTicketEdge: makeStub("create_help_ticket"),
            handleGetHelpTicketDetailEdge: makeStub("get_help_ticket_detail"),
            handleGetHelpTicketsEdge: makeStub("get_help_tickets"),
            handleReopenHelpTicketEdge: makeStub("reopen_help_ticket"),
            handleReplyHelpTicketEdge: makeStub("reply_help_ticket"),
          },
          "./profile.ts": {
            fetchProfileData: vi.fn(async () => ({ ok: true, data: {}, rawUserRow: null })),
            handleCheckUsername: makeStub("check_username"),
            handleGetProfile: makeStub("get_profile"),
            handleRecalibrateLocation: makeStub("recalibrate_location"),
            handleUpdateProfile: makeStub("update_profile"),
          },
        },
      });

      const post = (body: unknown, ip = "203.0.113.10") =>
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify(body),
        });

      const readOrLogoutActions = [
        "get_profile",
        "get_notifications",
        "get_statement",
        "get_monetization",
        "get_monetization_analytics",
        "get_language_requests",
        "get_help_tickets",
        "get_help_ticket_detail",
        "list_sessions",
        "get_session_history",
        "agent_network",
        "wallet_pin_status",
        "boot_bundle",
        "logout",
        "sign_out",
      ];
      for (const action of readOrLogoutActions) {
        checkSec.mockClear();
        const res = await userHandler!(post({ action }));
        expect(res.status, `read/logout action=${action}`).toBe(200);
        expect(checkSec).toHaveBeenCalledWith(expect.anything(), "u@test.com", { kind: "read" });
      }

      const mutatingActions = [
        "update_profile",
        "recalibrate_location",
        "wallet_pin_action",
        "setup",
        "verify",
        "change",
        "reset",
        "lock",
        "mark_notifications_read",
        "delete_notifications",
        "resume_monetization",
        "cancel_monetization",
        "deactivate_account",
        "agent_register",
        "register",
        "agent_opt_out",
        "opt_out",
        "revoke_session",
        "session_heartbeat",
        "request_language",
        "withdraw_language_request",
        "create_help_ticket",
        "reply_help_ticket",
        "reopen_help_ticket",
      ];
      for (const action of mutatingActions) {
        checkSec.mockClear();
        const res = await userHandler!(post({ action }));
        expect(res.status, `mutating action=${action}`).toBe(200);
        expect(checkSec).toHaveBeenCalledWith(expect.anything(), "u@test.com", {
          kind: "mutation",
        });
      }

      // Verify READONLY_LOCKDOWN (503) and USER_FROZEN (403) propagate on mutations
      checkSec.mockResolvedValueOnce({
        allowed: false,
        statusCode: 503,
        code: "READONLY_LOCKDOWN",
        error: "Paayh is temporarily in read-only security lockdown.",
      } as never);
      const lockedRes = await userHandler!(post({ action: "update_profile" }));
      expect(lockedRes.status).toBe(503);
      expect((await lockedRes.json()).code).toBe("READONLY_LOCKDOWN");

      checkSec.mockResolvedValueOnce({
        allowed: false,
        statusCode: 403,
        code: "USER_FROZEN",
        error: "Your account is temporarily frozen pending security review.",
      } as never);
      const frozenRes = await userHandler!(post({ action: "revoke_session" }));
      expect(frozenRes.status).toBe(403);
      expect((await frozenRes.json()).code).toBe("USER_FROZEN");

      // Verify IP_BLOCKED (403) takes precedence over security guard
      checkRl.mockResolvedValueOnce({ allowed: false, blockedIp: true, remaining: 0, retryAfter: 3600 });
      const ipRes = await userHandler!(post({ action: "get_profile" }));
      expect(ipRes.status).toBe(403);
      expect((await ipRes.json()).code).toBe("IP_BLOCKED");
    });

    it("user-action end-to-end with real checkEdgeSecurityControls allows reads/logout during Redis lockdown while blocking mutations with 503", async () => {
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => ({ result: cmd[1] === "system:readonly_lockdown" ? "1" : null })),
      );
      const realSecMod = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        moduleExports: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: pipe,
          },
        },
      });
      const makeStub = (name: string) => vi.fn(async () => makeJson({ ok: true, handler: name }));
      const sb = {
        rpc: vi.fn(async () => ({ data: 100, error: null })),
        from: () => ({
          update: () => ({ eq: async () => ({ error: null }) }),
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
        }),
      };

      const helpStubs = {
        handleCreateHelpTicketEdge: makeStub("create_help_ticket"),
        handleGetHelpTicketDetailEdge: makeStub("get_help_ticket_detail"),
        handleGetHelpTicketsEdge: makeStub("get_help_tickets"),
        handleReopenHelpTicketEdge: makeStub("reopen_help_ticket"),
        handleReplyHelpTicketEdge: makeStub("reply_help_ticket"),
      };
      let userHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/user-action/index.ts", {
        serveCapture: (fn) => {
          userHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
            getVerifiedUserIdentity: vi.fn(async () => ({ email: "u@test.com" })),
            invalidateEdgeAuthCacheForUser: vi.fn(),
          },
          "../_shared/cors.ts": {
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, blockedIp: false, remaining: 89, retryAfter: 0 })),
            upstashPipeline: pipe,
          },
          "../_shared/securityControls.ts": realSecMod,
          "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: vi.fn() },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
          "./agent.ts": {
            handleAgentNetwork: makeStub("agent_network"),
            handleAgentOptOut: makeStub("agent_opt_out"),
            handleAgentRegister: makeStub("agent_register"),
          },
          "./deactivation.ts": { handleDeactivateAccount: makeStub("deactivate_account") },
          "./monetization.ts": {
            fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
            handleCancelMonetization: makeStub("cancel_monetization"),
            handleGetMonetization: makeStub("get_monetization"),
            handleResumeMonetization: makeStub("resume_monetization"),
          },
          "./notificationsStatement.ts": {
            fetchUnreadNotificationsCount: vi.fn(async () => 0),
            handleDeleteNotifications: makeStub("delete_notifications"),
            handleGetNotifications: makeStub("get_notifications"),
            handleGetStatement: makeStub("get_statement"),
            handleMarkNotificationsRead: makeStub("mark_notifications_read"),
          },
          "./pin.ts": {
            handleWalletPinAction: makeStub("wallet_pin_action"),
            handleWalletPinStatus: makeStub("wallet_pin_status"),
          },
          "./syncState.ts": {
            handleGetSyncStateEdge: makeStub("get_sync_state"),
          },
          "./sessions.ts": {
            handleListSessionsEdge: makeStub("list_sessions"),
            handleRevokeSessionEdge: makeStub("revoke_session"),
            extractDeviceIdEdge: vi.fn(() => ""),
            hashDeviceIdEdge: vi.fn(async () => ""),
          },
          "./sessionHistory.ts": {
            handleGetSessionHistoryEdge: makeStub("get_session_history"),
            handleSessionHeartbeatEdge: makeStub("session_heartbeat"),
          },
          "./monetizeAnalytics.ts": {
            handleGetMonetizationAnalyticsEdge: makeStub("get_monetization_analytics"),
          },
          "./languageRequests.ts": {
            handleGetLanguageRequestsEdge: makeStub("get_language_requests"),
            handleRequestLanguageEdge: makeStub("request_language"),
            handleWithdrawLanguageRequestEdge: makeStub("withdraw_language_request"),
          },
          "./helpCenter.ts": helpStubs,
          "./profile.ts": {
            fetchProfileData: vi.fn(async () => ({ ok: true, data: {}, rawUserRow: null })),
            handleCheckUsername: makeStub("check_username"),
            handleGetProfile: makeStub("get_profile"),
            handleRecalibrateLocation: makeStub("recalibrate_location"),
            handleUpdateProfile: makeStub("update_profile"),
          },
        },
      });

      const post = (body: unknown) =>
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      const readRes = await userHandler!(post({ action: "get_profile" }));
      expect(readRes.status).toBe(200);
      const logoutRes = await userHandler!(post({ action: "logout" }));
      expect(logoutRes.status).toBe(200);
      const helpListRes = await userHandler!(post({ action: "get_help_tickets" }));
      expect(helpListRes.status).toBe(200);
      const helpDetailRes = await userHandler!(post({ action: "get_help_ticket_detail" }));
      expect(helpDetailRes.status).toBe(200);
      expect(helpStubs.handleGetHelpTicketsEdge).toHaveBeenCalledTimes(1);
      expect(helpStubs.handleGetHelpTicketDetailEdge).toHaveBeenCalledTimes(1);

      const mutRes = await userHandler!(post({ action: "update_profile" }));
      expect(mutRes.status).toBe(503);
      expect((await mutRes.json()).code).toBe("READONLY_LOCKDOWN");
      for (const helpMut of ["create_help_ticket", "reply_help_ticket", "reopen_help_ticket"]) {
        const res = await userHandler!(post({ action: helpMut }));
        expect(res.status, `lockdown should block ${helpMut}`).toBe(503);
        expect((await res.json()).code).toBe("READONLY_LOCKDOWN");
      }
      expect(helpStubs.handleCreateHelpTicketEdge).not.toHaveBeenCalled();
      expect(helpStubs.handleReplyHelpTicketEdge).not.toHaveBeenCalled();
      expect(helpStubs.handleReopenHelpTicketEdge).not.toHaveBeenCalled();
    });
  });

  describe("7. _shared/auth.ts passes deviceIdHash on Auth0 /userinfo revocation check and caches expMs", () => {
    it("rejects revoked device on opaque token /userinfo path and caches explicit expMs for valid device", async () => {
      const authMod = loadEdgeModule("supabase/functions/_shared/auth.ts", {
        env: {
          AUTH0_DOMAIN: "auth.paayh.com",
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-token",
        },
        moduleExports: {
          "./accountBlock.ts": {
            evaluateAccountBlockRows: vi.fn(),
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
          },
        },
      });
      const getVerifiedUserEmail = authMod.getVerifiedUserEmail as (req: Request) => Promise<string | null>;

      const deviceId = "device_identifier_1234567890";
      const expectedDeviceHash = crypto.createHash("sha256").update(`paayh_dev_v1:${deviceId}`).digest("hex");
      const calls: Array<{ url: string; body?: string }> = [];
      let deviceRevoked = true;

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, body });
        if (url.includes("/get/")) {
          return makeJson({ result: null });
        }
        if (url.includes("/userinfo")) {
          return makeJson({ email: "user@test.com", email_verified: true, sub: "auth0|123" });
        }
        if (url.includes("/pipeline")) {
          const cmds = JSON.parse(body || "[]") as string[][];
          return makeJson(
            cmds.map((cmd) => ({
              result:
                deviceRevoked && cmd[1] === `session:revoked_dev:user@test.com:${expectedDeviceHash}`
                  ? "1"
                  : null,
            })),
          );
        }
        if (url.includes("/set/")) {
          return makeJson({ result: "OK" });
        }
        return makeJson({}, 404);
      }) as typeof fetch;

      const makeReq = (tok: string) =>
        new Request("https://example.supabase.co/functions/v1/fn", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tok}`,
            "x-device-id": deviceId,
          },
        });

      // Revoked device must be rejected (null -> 401)
      expect(await getVerifiedUserEmail(makeReq("opaque-token-revoked"))).toBeNull();
      const revPipeline = calls.find((c) => c.url.includes("/pipeline"));
      expect(revPipeline?.body).toContain(`session:revoked_dev:user@test.com:${expectedDeviceHash}`);

      // Valid device succeeds and caches explicit expMs (without forged iatMs)
      deviceRevoked = false;
      calls.length = 0;
      expect(await getVerifiedUserEmail(makeReq("opaque-token-valid"))).toBe("user@test.com");
      const setCall = calls.find((c) => c.url.includes("/set/auth%3Abearer%3A"));
      expect(setCall).toBeDefined();
      const decodedPayload = JSON.parse(
        decodeURIComponent(setCall!.url.split("/set/")[1].split("/")[1]),
      );
      expect(decodedPayload.email).toBe("user@test.com");
      expect(typeof decodedPayload.expMs).toBe("number");
      expect(decodedPayload.iatMs).toBeUndefined();
    });
  });

  describe("8. _shared/rateLimit.ts blocked-IP pipeline error checking & failClosed option", () => {
    it("treats blocked_ip Redis error as degraded, supports failClosed, and blocks exact/subnet IPs", async () => {
      const rlMod = loadEdgeModule("supabase/functions/_shared/rateLimit.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-token",
        },
      });
      const checkEdgeRateLimit = rlMod.checkEdgeRateLimit as (
        key: string,
        limit: number,
        win: number,
        opts?: { clientIp?: string; failClosed?: boolean },
      ) => Promise<{
        allowed: boolean;
        blockedIp?: boolean;
        degraded?: boolean;
        unavailable?: boolean;
      }>;

      // Exact blocked IP returns blockedIp: true
      globalThis.fetch = vi.fn(async () =>
        makeJson([{ result: 1 }, { result: 60 }, { result: "1" }, { result: null }]),
      ) as typeof fetch;
      expect(await checkEdgeRateLimit("k1", 10, 60, { clientIp: "198.51.100.42" })).toMatchObject({
        allowed: false,
        blockedIp: true,
      });

      // Error on blocked_ip check (index 2) is NOT ignored
      globalThis.fetch = vi.fn(async () =>
        makeJson([{ result: 1 }, { result: 60 }, { error: "ERR blocked_ip lookup" }, { result: null }]),
      ) as typeof fetch;
      expect(await checkEdgeRateLimit("k2", 10, 60, { clientIp: "198.51.100.42" })).toMatchObject({
        allowed: true,
        degraded: true,
      });
      expect(
        await checkEdgeRateLimit("k3", 10, 60, { clientIp: "198.51.100.42", failClosed: true }),
      ).toMatchObject({
        allowed: false,
        unavailable: true,
        degraded: true,
      });

      // Network failure with failClosed: true returns unavailable
      globalThis.fetch = vi.fn(async () => {
        throw new Error("offline");
      }) as typeof fetch;
      expect(await checkEdgeRateLimit("k4", 10, 60, { failClosed: true })).toMatchObject({
        allowed: false,
        unavailable: true,
        degraded: true,
      });
    });
  });

  describe("9. Review fixes: pitch 503, list_campaigns bookmarkRestriction, securityControls DB freeze fallback, retargetCohort >400 chunking, auth 402", () => {
    it("pitch.ts returns 503 SERVICE_UNAVAILABLE (not 403) when bookmarkRestrictionGuard is unavailable", async () => {
      const validUuid = "11111111-1111-4111-8111-111111111111";
      const getRestriction = vi.fn();
      const sb = makeSupabaseMock({
        rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
      });
      const pitchMod = loadEdgeModule("supabase/functions/campaigns-action/pitch.ts", {
        moduleExports: {
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
          },
          "../_shared/bookmarkRestrictionGuard.ts": {
            getBookmarkRestrictionStatusEdge: getRestriction,
          },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
            invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
            invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
            syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
          "./feedProfiles.ts": {
            hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
          },
        },
      });
      const reqPitch = pitchMod.handleRequestPitchEdge as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>;
      const sendPitch = pitchMod.handleSendPitchEdge as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>;

      getRestriction.mockResolvedValueOnce({
        restricted: true,
        unavailable: true,
        permanent: false,
        restrictedUntil: null,
        message: "Bookmark access temporarily unavailable.",
      });
      const r1 = await reqPitch(sb, "buyer@test.com", { adId: validUuid });
      expect(r1.status).toBe(503);
      expect((await r1.json()).code).toBe("SERVICE_UNAVAILABLE");

      getRestriction.mockResolvedValueOnce({
        restricted: true,
        unavailable: true,
        permanent: false,
        restrictedUntil: null,
        message: "Bookmark access temporarily unavailable.",
      });
      const r2 = await sendPitch(sb, "adv@test.com", {
        requestId: validUuid,
        message: "Hello interested buyer, let us chat about the deal.",
      });
      expect(r2.status).toBe(503);
      expect((await r2.json()).code).toBe("SERVICE_UNAVAILABLE");

      getRestriction.mockResolvedValueOnce({
        restricted: true,
        permanent: true,
        restrictedUntil: "2099-12-31T23:59:59Z",
        message: "Banned",
      });
      const r3 = await reqPitch(sb, "buyer@test.com", { adId: validUuid });
      expect(r3.status).toBe(403);
      expect(sb.rpc).not.toHaveBeenCalled();
    });

    it("manageBoostAndList.ts omits transient unavailable bookmarkRestriction in handleListCampaigns", async () => {
      const makeListChain = () => {
        const c: Record<string, unknown> = {};
        for (const m of ["select", "eq", "in", "order", "limit", "is", "not", "or", "gte", "lte", "neq"]) {
          c[m] = vi.fn(() => c);
        }
        c.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
        c.single = vi.fn(async () => ({ data: null, error: null }));
        c.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null, count: 0 });
        return c;
      };
      const sb = {
        from: vi.fn(() => makeListChain()),
        rpc: vi.fn(async () => ({ data: [], error: null })),
      };
      const getRestriction = vi.fn(async () => ({
        restricted: true,
        unavailable: true,
        permanent: false,
        restrictedUntil: null,
        message: "Bookmark access temporarily unavailable.",
      }));
      const mod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeError,
            isAdminEmail: () => false,
            jsonResponse: makeJson,
          },
          "../_shared/bookmarkSendToken.ts": {
            signBookmarkSendTokenEdge: vi.fn(async () => "tok"),
          },
          "../_shared/bookmarkRestrictionGuard.ts": {
            getBookmarkRestrictionStatusEdge: getRestriction,
          },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
            invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
            invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
            syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
          },
          "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "../_shared/securityControls.ts": { checkEdgeFinancialSecurityGuards: vi.fn() },
          "../_shared/urlValidation.ts": { validateSafeUrl: vi.fn() },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "./analytics.ts": {
            buildEdgeCampaignAnalyticsPayload: vi.fn(async () => ({
              analyticsSeries: [],
              analyticsSummary: {},
              adAnalyticsMap: {},
            })),
            computeAdSpendMetricsEdge: () => ({
              total_spend: 0,
              effective_cpc: 0,
              total_clicks: 0,
              ctr: 0,
            }),
          },
          "./engagementPollVote.ts": {
            normalizePollCountsEdge: () => [],
            normalizePollOptionsEdge: () => [],
          },
          "./manageBoostPlan.ts": { buildBoostPlan: vi.fn() },
        },
      });
      const res = await (mod.handleListCampaigns as (s: unknown, e: string) => Promise<Response>)(
        sb,
        "owner@test.com",
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.bookmarkRestriction).toBeNull();
    });

    it("securityControls.ts enforces durable DB user freeze (403) and fails closed on users query error (503) when Redis is down on financial/earn", async () => {
      const pipe = vi.fn(async () => null);
      const mod = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        moduleExports: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: pipe,
          },
        },
      });
      const check = mod.checkEdgeSecurityControls as (
        sb: unknown,
        email: string,
        opts: { kind: string; operation?: string },
      ) => Promise<{ allowed: boolean; statusCode: number; code?: string }>;

      const frozenDbSb = makeSupabaseMock({
        tableResults: {
          users: {
            data: {
              ad_account_status: "temp_blocked",
              suspended_until: new Date(Date.now() + 3_600_000).toISOString(),
            },
            error: null,
          },
          system_controls: { data: { transfers_paused: false, withdrawals_paused: false }, error: null },
        },
      });
      expect(await check(frozenDbSb, "frozen@test.com", { kind: "earn" })).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: "USER_FROZEN",
      });
      expect(
        await check(frozenDbSb, "frozen@test.com", { kind: "financial", operation: "transfer" }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: "USER_FROZEN",
      });

      const userErrSb = makeSupabaseMock({
        tableResults: {
          users: { data: null, error: { message: "pg blip" } },
          system_controls: { data: { transfers_paused: false, withdrawals_paused: false }, error: null },
        },
      });
      expect(
        await check(userErrSb, "u@test.com", { kind: "financial", operation: "wallet_pay" }),
      ).toMatchObject({
        allowed: false,
        statusCode: 503,
        code: "SECURITY_GUARD_UNAVAILABLE",
      });
    });

    it("retargetCohort.ts chunks >400 adIds and fails closed for all IDs if any chunk fails", async () => {
      const mod = loadEdgeModule("supabase/functions/_shared/retargetCohort.ts");
      const loadSlots = mod.loadReservedSlotsByAdIdsEdge as (
        ids: string[],
        sb: unknown,
      ) => Promise<Record<string, number>>;

      const ids = Array.from({ length: 450 }, (_, i) => `ad-${i}`);
      const rpcOk = vi.fn(async (_name: string, args: { p_ad_ids: string[] }) => ({
        data: args.p_ad_ids
          .filter((id) => id === "ad-1" || id === "ad-449")
          .map((id) => ({ ad_id: id, reserved_slots: id === "ad-449" ? 7 : 3 })),
        error: null,
      }));
      const okMap = await loadSlots(ids, { rpc: rpcOk });
      expect(rpcOk).toHaveBeenCalledTimes(2);
      expect(rpcOk.mock.calls[0][1].p_ad_ids).toHaveLength(400);
      expect(rpcOk.mock.calls[1][1].p_ad_ids).toHaveLength(50);
      expect(okMap).toEqual({ "ad-1": 3, "ad-449": 7 });

      const rpcFailSecond = vi
        .fn()
        .mockResolvedValueOnce({ data: [{ ad_id: "ad-1", reserved_slots: 3 }], error: null })
        .mockResolvedValueOnce({ data: null, error: { message: "chunk 2 failed" } });
      const failMap = await loadSlots(ids, { rpc: rpcFailSecond });
      expect(failMap["ad-1"]).toBe(Number.MAX_SAFE_INTEGER);
      expect(failMap["ad-449"]).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("auth.ts trips Upstash quota cooldown when L2 auth:bearer cache returns HTTP 402", async () => {
      const authMod = loadEdgeModule("supabase/functions/_shared/auth.ts", {
        env: {
          AUTH0_DOMAIN: "auth.example.com",
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-token",
        },
        moduleExports: {
          "./accountBlock.ts": {
            evaluateAccountBlockRows: vi.fn(),
            checkAccountBlockedEdge: vi.fn(),
          },
        },
      });
      const getVerifiedUserEmail = authMod.getVerifiedUserEmail as (req: Request) => Promise<string | null>;

      const fetchSpy = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/get/auth%3Abearer%3A")) {
          return new Response("payment required", { status: 402 });
        }
        if (url.includes("/userinfo")) {
          return makeJson({ email: "user402@test.com", email_verified: true });
        }
        if (url.includes("/rest/v1/users")) {
          return makeJson([{ sessions_revoked_at: null }]);
        }
        return makeJson(null);
      });
      globalThis.fetch = fetchSpy as typeof fetch;

      const req = new Request("https://example.supabase.co/functions/v1/test", {
        headers: { Authorization: "Bearer opaque-402-token" },
      });
      const email1 = await getVerifiedUserEmail(req);
      expect(email1).toBe("user402@test.com");

      // Second request with a different token should skip Redis L2 GET because quota cooldown tripped on 402
      fetchSpy.mockClear();
      const req2 = new Request("https://example.supabase.co/functions/v1/test", {
        headers: { Authorization: "Bearer opaque-402-token-second" },
      });
      const email2 = await getVerifiedUserEmail(req2);
      expect(email2).toBe("user402@test.com");
      const calledUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
      expect(calledUrls.some((u) => u.includes("/get/auth%3Abearer%3A"))).toBe(false);
    });

    it("financial Edge handlers propagate guard.code on 503/403 security denials so mobile edgeFailover preserves responses without poisoning cooldowns", async () => {
      const guardDenial = {
        allowed: false,
        statusCode: 503,
        code: "TRANSFERS_PAUSED",
        error: "Transfers are temporarily paused for security reconciliation.",
      };
      const checkFinGuard = vi.fn(async () => guardDenial);

      // 1. withdrawals-action/index.ts (`initiate`)
      const wdSb = makeSupabaseMock({
        tableResults: {
          deactivated_users: { data: null, error: null },
          users: { data: null, error: null },
        },
      });
      let wdHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/withdrawals-action/index.ts", {
        serveCapture: (fn) => {
          wdHandler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => wdSb) },
          "../_shared/adPricing.ts": { getUserCurrencyEdge: () => "NGN" },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "u@test.com"),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            computePhoneHash: vi.fn(),
            errorResponse: makeError,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJson,
            withCors: (r: Response) => r,
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: vi.fn(),
            encryptSensitiveFieldEdge: vi.fn(),
          },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
          },
          "../_shared/payoutProvider.ts": {
            calculateTransferFee: vi.fn(),
            getActiveGateway: vi.fn(),
            initiatePayoutWithProvider: vi.fn(),
            listBanksWithProvider: vi.fn(),
            resolveBankAccountWithProvider: vi.fn(),
          },
          "../_shared/koraDisbursement.ts": { normalizeNigerianAccountNumberEdge: (s: string) => s },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, blockedIp: false, remaining: 10, retryAfter: 0 })),
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": { checkEdgeFinancialSecurityGuards: checkFinGuard },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "../_shared/ledgerSeal.ts": { recordWithdrawalLedgerSealEdge: vi.fn() },
        },
      });
      const wdRes = await wdHandler!(
        new Request("https://example.supabase.co/functions/v1/withdrawals-action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "initiate",
            amount: 5000,
            bankCode: "058",
            accountNumber: "0123456789",
          }),
        }),
      );
      expect(wdRes.status).toBe(503);
      expect(await wdRes.json()).toMatchObject({
        code: "TRANSFERS_PAUSED",
        error: guardDenial.error,
      });

      // 2. payments-action/walletHandlers.ts (`handleTransfer` & `handleWalletPay`)
      const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeError,
            isAdminEmail: () => false,
            jsonResponse: makeJson,
          },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: vi.fn() },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(),
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
            validatePayableResource: vi.fn(),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: checkFinGuard,
            checkEdgeTransferVelocityAndRecipients: vi.fn(),
            recordEdgeTransferRecipient: vi.fn(),
          },
        },
      });
      const handleTransfer = walletMod.handleTransfer as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>;
      const handleWalletPay = walletMod.handleWalletPay as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>;

      const transferRes = await handleTransfer(wdSb, "u@test.com", {
        recipientEmail: "friend@test.com",
        amount: 1000,
      });
      expect(transferRes.status).toBe(503);
      expect(await transferRes.json()).toMatchObject({ code: "TRANSFERS_PAUSED" });

      checkFinGuard.mockResolvedValueOnce({
        allowed: false,
        statusCode: 503,
        code: "READONLY_LOCKDOWN",
        error: "Locked down.",
      });
      const walletPayRes = await handleWalletPay(wdSb, "u@test.com", {
        type: "publish_ad",
        amount: 2000,
      });
      expect(walletPayRes.status).toBe(503);
      expect(await walletPayRes.json()).toMatchObject({ code: "READONLY_LOCKDOWN" });

      // 3. campaigns-action/manageBoostAndList.ts (`handleBoostCampaignOrHighlight`)
      const boostSb = makeSupabaseMock({
        tableResults: {
          addsactive: {
            data: { id: "ad-boost-1", user_email: "owner@test.com", is_paused: false, admin_statement: "" },
            error: null,
          },
          ad_reports: { data: [], error: null },
        },
      });
      const boostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeError,
            isAdminEmail: () => false,
            jsonResponse: makeJson,
          },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn() },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
            invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
            invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
            syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
          },
          "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "../_shared/securityControls.ts": { checkEdgeFinancialSecurityGuards: checkFinGuard },
          "../_shared/urlValidation.ts": { validateSafeUrl: vi.fn() },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "./analytics.ts": {
            buildEdgeCampaignAnalyticsPayload: vi.fn(),
            computeAdSpendMetricsEdge: vi.fn(),
          },
          "./engagementPollVote.ts": {
            normalizePollCountsEdge: () => [],
            normalizePollOptionsEdge: () => [],
          },
          "./manageBoostPlan.ts": { buildBoostPlan: vi.fn() },
        },
      });
      checkFinGuard.mockResolvedValueOnce({
        allowed: false,
        statusCode: 503,
        code: "SECURITY_GUARD_UNAVAILABLE",
        error: "Security verification is temporarily unavailable.",
      });
      const boostRes = await (
        boostMod.handleBoostCampaignOrHighlight as (
          s: unknown,
          e: string,
          a: string,
          b: Record<string, unknown>,
        ) => Promise<Response>
      )(boostSb, "owner@test.com", "boost_ad", { adId: "ad-boost-1" });
      expect(boostRes.status).toBe(503);
      expect(await boostRes.json()).toMatchObject({ code: "SECURITY_GUARD_UNAVAILABLE" });
    });
  });
});
