import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calculateIntervalEntropy as webEntropy,
  evaluateEarningVelocity as webVelocity,
} from "../botDetection";
import {
  HOLD_DURATION_MS,
  HOLD_STEP_PCT,
  HOLD_TICK_MS,
  resolveEventIsTrusted,
} from "@/components/ui/ad-card/useInteractionChallenges";
import { KinematicsCollector } from "@/components/ui/KinematicsCollector";
import { evaluateKinematics } from "../security/kinematicsEvaluator";
import { buildNormalizedTelemetrySignature } from "../earn/pohValidator";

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

function loadRealSharedTelemetryReplay(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/telemetryReplay.ts");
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
      throw new Error(`Unexpected import in telemetryReplay.ts: ${s}`);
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
      return loadRealSharedTelemetryReplay();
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

function computeWebTelemetryKey(email: string, adId: string, telemetry: Array<Record<string, unknown>>): string {
  const normalizedSig = buildNormalizedTelemetrySignature(adId, telemetry);
  const hash = crypto.createHash("sha256").update(normalizedSig).digest("hex");
  return `used:telemetry:${email}:${hash}`;
}

const VALID_HOLD_VECTORS = [
  { x: 100, y: 200, t: 0, p: 0.51, mode: "hold", isTrusted: true },
  { x: 101, y: 201, t: 55, p: 0.55, mode: "hold", isTrusted: true },
  { x: 100, y: 202, t: 112, p: 0.59, mode: "hold", isTrusted: true },
  { x: 102, y: 200, t: 460, p: 0.53, mode: "hold", isTrusted: true },
];

const INVALID_UNTRUSTED_VECTORS = [
  { x: 100, y: 200, t: 0, p: 0.5, mode: "hold", isTrusted: false },
  { x: 100, y: 200, t: 500, p: 0.5, mode: "hold", isTrusted: false },
];

function makeSupabaseMock(opts?: {
  adRow?: Record<string, unknown> | null;
  userRow?: Record<string, unknown> | null;
  rpc?: ReturnType<typeof vi.fn>;
  onUserUpdate?: (payload: Record<string, unknown>, email: string) => void;
}) {
  const adRow =
    opts?.adRow === undefined
      ? {
          id: "ad-10",
          user_email: "owner@paayh.com",
          cost_per_impression: 50,
          impressions: 100,
          impression_count: 5,
          is_admin_post: false,
          completed_at: null,
          poll_options: null,
          mutual_targets: [],
          user_frequency_cap: 1,
        }
      : opts.adRow;

  const userRow =
    opts?.userRow === undefined
      ? {
          id: "u-10",
          email: "earner@paayh.com",
          balance: 100,
          monetization_clicks: 600,
          monetized: "true",
          has_cancelled_monetization: false,
          suspended_until: null,
          ad_account_status: "active",
          is_affiliate: false,
          is_career: false,
          mutuals: [],
        }
      : opts.userRow;

  return {
    from: vi.fn((table: string) => {
      let pendingUpdate: Record<string, unknown> | null = null;
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn((col: string, val: unknown) => {
          if (pendingUpdate && table === "users" && col === "email") {
            opts?.onUserUpdate?.(pendingUpdate, String(val));
            return Promise.resolve({ data: null, error: null });
          }
          return chain;
        }),
        update: vi.fn((payload: Record<string, unknown>) => {
          pendingUpdate = payload;
          return chain;
        }),
        insert: vi.fn(async () => ({ data: null, error: null })),
        maybeSingle: vi.fn(async () => {
          if (table === "addsactive") return { data: adRow, error: null };
          if (table === "users") return { data: userRow, error: null };
          return { data: null, error: null };
        }),
      };
      return chain;
    }),
    rpc:
      opts?.rpc ??
      vi.fn(async () => ({
        data: {
          success: true,
          code: "EARN_SUCCESS",
          net_credited: 24.6,
          new_balance: 124.6,
          new_clicks: 601,
          is_monetized: true,
          affiliate_credited: true,
          agent_commission_applied: true,
        },
        error: null,
      })),
  };
}

describe("Recommendation #10: PoH & Anti-Bot Parity Fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Edge _shared/botDetection.ts parity with Web lib/botDetection.ts", () => {
    it("matches Web entropy and velocity outputs identically across burst, human, 1st loop, and repeat loop", () => {
      const edgeBot = loadEdgeModule("supabase/functions/_shared/botDetection.ts");
      const edgeEntropy = edgeBot.calculateIntervalEntropy as typeof webEntropy;
      const edgeVelocity = edgeBot.evaluateEarningVelocity as typeof webVelocity;

      const now = 1_700_000_500_000;
      const burstHist = { lastEarnTimestamps: [now - 250], consecutivePacingViolations: 0 };
      expect(edgeVelocity(now, burstHist)).toEqual(webVelocity(now, burstHist));
      expect(edgeVelocity(now, burstHist).isBotSuspect).toBe(true);
      expect(edgeVelocity(now, burstHist).cooldownDurationMinutes).toBe(1);

      const humanTimestamps = [0, 21000, 56000, 79000, 125000, 148000, 199000].map((d) => now - 300_000 + d);
      expect(edgeEntropy(humanTimestamps)).toEqual(webEntropy(humanTimestamps));
      const humanHist = { lastEarnTimestamps: humanTimestamps.slice(0, -1), consecutivePacingViolations: 0 };
      expect(edgeVelocity(humanTimestamps[humanTimestamps.length - 1], humanHist)).toEqual(
        webVelocity(humanTimestamps[humanTimestamps.length - 1], humanHist),
      );
      expect(edgeVelocity(humanTimestamps[humanTimestamps.length - 1], humanHist).isBotSuspect).toBe(false);

      const robotTimestamps: number[] = [];
      let t = now - 400_000;
      for (let i = 0; i < 20; i++) {
        t += 20_000 + (i % 2 === 0 ? 100 : -100);
        robotTimestamps.push(t);
      }
      const robotFirst = { lastEarnTimestamps: robotTimestamps.slice(0, 19), consecutivePacingViolations: 0 };
      const robotRepeat = { lastEarnTimestamps: robotTimestamps.slice(0, 19), consecutivePacingViolations: 1 };

      expect(edgeVelocity(robotTimestamps[19], robotFirst)).toEqual(webVelocity(robotTimestamps[19], robotFirst));
      expect(edgeVelocity(robotTimestamps[19], robotFirst)).toMatchObject({
        isBotSuspect: true,
        cooldownType: "pacing_15m",
        cooldownDurationMinutes: 15,
      });

      expect(edgeVelocity(robotTimestamps[19], robotRepeat)).toEqual(webVelocity(robotTimestamps[19], robotRepeat));
      expect(edgeVelocity(robotTimestamps[19], robotRepeat)).toMatchObject({
        isBotSuspect: true,
        cooldownType: "review_hours",
        cooldownDurationMinutes: 48 * 60,
      });
    });
  });

  describe("2. Edge used:telemetry replay key & atomic lock/commit/release", () => {
    it("produces exact full SHA-256 parity with Web telemetry replay key", async () => {
      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        moduleExports: {
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn() },
        },
      });
      const buildKey = mod.buildEdgeTelemetryReplayKey as (
        e: string,
        adId: string,
        v: unknown,
      ) => Promise<string>;

      const edgeKey = await buildKey("earner@paayh.com", "ad-10", VALID_HOLD_VECTORS);
      const webKey = computeWebTelemetryKey("earner@paayh.com", "ad-10", VALID_HOLD_VECTORS);
      expect(edgeKey).toBe(webKey);
      expect(edgeKey).toMatch(/^used:telemetry:earner@paayh\.com:[0-9a-f]{64}$/);

      expect(await buildKey("earner@paayh.com", "ad-10", [])).toBe("");
      expect(await buildKey("earner@paayh.com", "ad-10", null)).toBe("");
      expect(await buildKey("", "ad-10", VALID_HOLD_VECTORS)).toBe("");
    });

    it("checks, locks (30s), commits (7500s), releases by owner, and burns used:telemetry atomically", async () => {
      const pipe = vi.fn();
      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        moduleExports: {
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        },
      });
      const checkReplay = mod.checkEdgeEarnTokenReplay as (
        e: string,
        t: string,
        tk?: string,
      ) => Promise<{ ok: boolean; code?: string; status?: number }>;
      const acquireLock = mod.acquireEdgeEarnClaimLockAndPace as (
        e: string,
        h: string,
        tk?: string,
      ) => Promise<{ ok: boolean; code?: string; status?: number; lockOwner?: string }>;
      const commitTokens = mod.commitEdgeEarnTokens as (
        e: string,
        h: string,
        o: string,
        tk?: string,
      ) => Promise<void>;
      const releaseLock = mod.releaseEdgeEarnClaimLockAndPace as (
        e: string,
        h: string,
        o: string,
        tk?: string,
      ) => Promise<void>;
      const burnTokens = mod.burnEdgeEarnTokensAndPace as (
        e: string,
        h: string,
        tk?: string,
      ) => Promise<{ ok: boolean; code?: string; status?: number }>;

      const tk = "used:telemetry:earner@paayh.com:deadbeefdeadbeefdeadbeef";

      // checkEdgeEarnTokenReplay detects used:telemetry hit (index 6 after feed_progress/mutual/paid at 3..5)
      pipe.mockResolvedValueOnce([
        { result: null },
        { result: null },
        { result: null },
        { result: 0 },
        { result: 0 },
        { result: 0 },
        { result: "earner@paayh.com" },
      ]);
      const hitRes = await checkReplay("earner@paayh.com", "tok-1", tk);
      expect(hitRes).toMatchObject({ ok: false, code: "TELEMETRY_REPLAY", status: 400 });
      expect((pipe.mock.calls[0][0] as Array<Array<unknown>>)[6]).toEqual(["GET", tk]);

      // checkEdgeEarnTokenReplay fails closed if Redis omits 7th entry
      pipe.mockResolvedValueOnce([
        { result: null },
        { result: null },
        { result: null },
        { result: 0 },
        { result: 0 },
        { result: 0 },
      ]);
      expect(await checkReplay("earner@paayh.com", "tok-1", tk)).toMatchObject({
        ok: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        status: 503,
      });

      // acquireEdgeEarnClaimLockAndPace checks EXISTS then locks 3 single-key slots (30s) and rolls back on TELEMETRY_REPLAY
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }, { result: null }]);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }]);
      expect(await acquireLock("earner@paayh.com", "hash1", tk)).toMatchObject({
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
      });
      const existsCmds = pipe.mock.calls[2][0] as Array<Array<unknown>>;
      expect(existsCmds).toHaveLength(3);
      expect(existsCmds[2]).toEqual(["EXISTS", tk]);
      const lockCmds = pipe.mock.calls[3][0] as Array<Array<unknown>>;
      expect(lockCmds).toHaveLength(3);
      expect(lockCmds[2][0]).toBe("SET");
      expect(lockCmds[2][1]).toBe(tk);
      expect(lockCmds[2]).toContain(30);
      expect(lockCmds[2]).toContain("NX");
      const rbCmds = pipe.mock.calls[4][0] as Array<Array<unknown>>;
      expect(rbCmds).toHaveLength(2);

      // commitEdgeEarnTokens writes permanent 7500s TTL (without NX so 30s lock upgrades cleanly)
      pipe.mockResolvedValueOnce([{ result: "OK" }]);
      await commitTokens("earner@paayh.com", "hash1", "owner-1", tk);
      const commitCmds = pipe.mock.calls[5][0] as Array<Array<unknown>>;
      expect(commitCmds.find((c) => c[1] === tk)).toEqual(["SET", tk, "earner@paayh.com", "EX", 7500]);

      // releaseEdgeEarnClaimLockAndPace owner-releases telemetry key
      pipe.mockResolvedValueOnce([{ result: 1 }]);
      await releaseLock("earner@paayh.com", "hash1", "owner-1", tk);
      const relCmds = pipe.mock.calls[6][0] as Array<Array<unknown>>;
      expect(relCmds).toHaveLength(3);
      expect(relCmds[2][3]).toBe(tk);
      expect(relCmds[2][4]).toBe("owner-1");

      // burnEdgeEarnTokensAndPace handles TELEMETRY_REPLAY via EXISTS + SET NX rollback
      pipe.mockResolvedValueOnce([{ result: 0 }, { result: 0 }, { result: 0 }]);
      pipe.mockResolvedValueOnce([{ result: "OK" }, { result: "OK" }, { result: "OK" }, { result: "OK" }, { result: null }]);
      pipe.mockResolvedValueOnce([{ result: 1 }, { result: 1 }, { result: 1 }, { result: 1 }]);
      expect(await burnTokens("earner@paayh.com", "hash1", tk)).toMatchObject({
        ok: false,
        code: "TELEMETRY_REPLAY",
        status: 400,
      });
    });
  });

  describe("3. Edge handleEarnClaim velocity, cooldown, telemetry replay & POH_RETRY non-burn", () => {
    function setupClaimHarness(opts?: {
      pipeImpl?: (cmds: Array<Array<string | number>>) => Promise<Array<{ result?: unknown; error?: string }> | null>;
      adRow?: Record<string, unknown> | null;
      userRow?: Record<string, unknown> | null;
      rpc?: ReturnType<typeof vi.fn>;
      fallbackOk?: boolean;
      retryCounterStart?: number;
      onUserUpdate?: (payload: Record<string, unknown>, email: string) => void;
    }) {
      const pipe = vi.fn(opts?.pipeImpl ?? (async () => null));
      let retryCount = opts?.retryCounterStart ?? 0;
      const clearRetry = vi.fn(async () => {
        retryCount = 0;
      });
      const releaseBudget = vi.fn(async () => {});
      const reserveBudget = vi.fn(async () => ({
        reserved: true,
        exhausted: false,
        skipAdCounter: false,
      }));
      const tokenMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        moduleExports: {
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        },
      });
      const realKin = loadEdgeModule("supabase/functions/_shared/kinematics.ts");
      const realBot = loadEdgeModule("supabase/functions/_shared/botDetection.ts");
      const claimMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        moduleExports: {
          "../_shared/botDetection.ts": realBot,
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            isAdminEmail: () => false,
            jsonResponse: makeJson,
          },
          "../_shared/kinematics.ts": realKin,
          "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => null },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({
              monetizationNotified: false,
              atwNotified: false,
            }),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 1,
              dailyUserCap: 1,
              minSpacingMs: 86_400_000,
            }),
          },
          "./tokenAndArchive.ts": {
            ...tokenMod,
            verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || "tok-valid"),
              servedAtRaw: b.servedAt ?? Date.now() - 25_000,
            }),
          },
          "./claimGuards.ts": {
            checkPollVoteSatisfiedEdge: async () => true,
            clearEdgePerAdPohRetry: clearRetry,
            enrichRpcEarningPaymentMetadata: async () => {},
            incrementEdgePerAdPohRetry: vi.fn(async () => {
              retryCount += 1;
              return retryCount;
            }),
            MAX_POH_RETRIES: 2,
            POH_CHALLENGE_TYPES: ["swipe", "hold", "tap"],
            releaseEdgeAdBudgetSlot: releaseBudget,
            reserveEdgeAdBudgetSlot: reserveBudget,
          },
          "./claimFallback.ts": {
            executeDirectDbEarnFallback: async () =>
              makeJson({ success: Boolean(opts?.fallbackOk) }, opts?.fallbackOk ? 200 : 503),
          },
        },
      });
      const sb = makeSupabaseMock({
        adRow: opts?.adRow,
        userRow: opts?.userRow,
        rpc: opts?.rpc,
        onUserUpdate: opts?.onUserUpdate,
      });
      const handleEarnClaim = claimMod.handleEarnClaim as (
        sb: unknown,
        adId: string,
        cleanEmail: string,
        requestedEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      return { handleEarnClaim, sb, pipe, clearRetry, reserveBudget, releaseBudget };
    }

    it("does NOT check or burn used:telemetry or tokens on failed PoH kinematics (POH_RETRY)", async () => {
      const h = setupClaimHarness();
      const res = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-1",
        telemetry: INVALID_UNTRUSTED_VECTORS,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("POH_RETRY");
      expect(h.pipe).not.toHaveBeenCalled();
      expect(h.clearRetry).not.toHaveBeenCalled();
      expect(h.reserveBudget).not.toHaveBeenCalled();
      expect(h.sb.rpc).not.toHaveBeenCalled();
    });

    it("blocks replayed telemetry with POH_RETRY then FRAUD_INTERCEPTED without clearing retry count", async () => {
      const h = setupClaimHarness({
        pipeImpl: async (cmds) => {
          const out = cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null as unknown }));
          if (out.length > 6) out[6] = { result: "earner@paayh.com" }; // used:telemetry (primary) already set!
          return out;
        },
      });

      const r1 = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-fresh-1",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(r1.status).toBe(400);
      expect((await r1.json()).code).toBe("POH_RETRY");

      const r2 = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-fresh-2",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(r2.status).toBe(400);
      expect((await r2.json()).code).toBe("POH_RETRY");

      const r3 = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-fresh-3",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(r3.status).toBe(403);
      expect((await r3.json()).code).toBe("FRAUD_INTERCEPTED");

      expect(h.clearRetry).not.toHaveBeenCalled();
      expect(h.reserveBudget).not.toHaveBeenCalled();
      expect(h.sb.rpc).toHaveBeenCalledTimes(1);
      expect(h.sb.rpc).toHaveBeenCalledWith("increment_ad_fraud_intercepted_atomic", {
        p_ad_id: "ad-10",
        p_delta: 1,
      });
    });

    it("blocks coarse-signature replay hit (boundary-straddling +26ms stretch) with POH_RETRY", async () => {
      const h = setupClaimHarness({
        pipeImpl: async (cmds) => {
          const out = cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null as unknown }));
          if (out.length > 7) out[7] = { result: "earner@paayh.com" }; // coarse telemetry key HIT!
          return out;
        },
      });

      const res = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-coarse-replay",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("POH_RETRY");
      expect(h.clearRetry).not.toHaveBeenCalled();
      expect(h.reserveBudget).not.toHaveBeenCalled();
      expect(h.sb.rpc).not.toHaveBeenCalled();
    });

    it("enforces suspended_until (403) and active user:cooldown:* BEFORE burning tokens or calling RPC", async () => {
      const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const hSusp = setupClaimHarness({
        userRow: {
          id: "u-10",
          email: "earner@paayh.com",
          monetized: "true",
          monetization_clicks: 600,
          has_cancelled_monetization: false,
          suspended_until: futureIso,
          mutuals: [],
        },
        pipeImpl: async (cmds) => cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null })),
      });
      const suspRes = await hSusp.handleEarnClaim(hSusp.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-1",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(suspRes.status).toBe(403);
      expect(await suspRes.json()).toMatchObject({ code: "COOLDOWN_ACTIVE", cooldownType: "review_hours" });
      expect(hSusp.reserveBudget).not.toHaveBeenCalled();
      expect(hSusp.sb.rpc).not.toHaveBeenCalled();

      const hCd = setupClaimHarness({
        pipeImpl: async (cmds) => {
          if (cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [
              { result: JSON.stringify({ cooldownUntil: futureIso, cooldownType: "pacing_15m" }) },
              { result: [] },
              { result: "0" },
            ];
          }
          return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
        },
      });
      const cdRes = await hCd.handleEarnClaim(hCd.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-1",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(cdRes.status).toBe(200);
      expect(await cdRes.json()).toMatchObject({ code: "COOLDOWN_ACTIVE", cooldownType: "pacing_15m" });
      expect(hCd.reserveBudget).not.toHaveBeenCalled();
      expect(hCd.sb.rpc).not.toHaveBeenCalled();
    });

    it("triggers pacing_15m on sub-500ms burst and escalates repeat 20-ad mechanical loop to 48h review_hours + suspended_until", async () => {
      const recordedCooldownCmds: Array<Array<string | number>> = [];
      const hBurst = setupClaimHarness({
        pipeImpl: async (cmds) => {
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [
              { result: null },
              { result: [String(Date.now() - 100)] }, // 100ms ago at execution time -> rapid burst!
              { result: "0" },
            ];
          }
          if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            recordedCooldownCmds.push(...cmds);
            return cmds.map(() => ({ result: "OK" }));
          }
          return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
        },
      });
      const burstRes = await hBurst.handleEarnClaim(hBurst.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-1",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(burstRes.status).toBe(200);
      expect(await burstRes.json()).toMatchObject({ code: "COOLDOWN_ACTIVE", cooldownType: "pacing_15m" });
      expect(recordedCooldownCmds.some((c) => c[0] === "INCR" && c[1] === "user:violations:earner@paayh.com")).toBe(true);
      expect(hBurst.reserveBudget).not.toHaveBeenCalled();
      expect(hBurst.sb.rpc).not.toHaveBeenCalled();

      // Repeat offender: 19 newest-first timestamps spaced 20s apart + violations = 1
      const userUpdates: Array<{ payload: Record<string, unknown>; email: string }> = [];
      const hRepeat = setupClaimHarness({
        onUserUpdate: (payload, email) => userUpdates.push({ payload, email }),
        pipeImpl: async (cmds) => {
          if (cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            const newestFirstHistory: string[] = [];
            let cursor = Date.now() - 20_000;
            for (let i = 0; i < 19; i++) {
              newestFirstHistory.push(String(cursor));
              cursor -= 20_000 + (i % 2 === 0 ? 100 : -100);
            }
            return [{ result: null }, { result: newestFirstHistory }, { result: "1" }];
          }
          if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return cmds.map(() => ({ result: "OK" }));
          }
          return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
        },
      });
      const repRes = await hRepeat.handleEarnClaim(hRepeat.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-2",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(repRes.status).toBe(200);
      const repBody = await repRes.json();
      expect(repBody).toMatchObject({ code: "COOLDOWN_ACTIVE", cooldownType: "review_hours" });
      expect(userUpdates).toHaveLength(1);
      expect(userUpdates[0].email).toBe("earner@paayh.com");
      expect(userUpdates[0].payload.suspended_until).toBe(repBody.cooldownUntil);
      expect(hRepeat.reserveBudget).not.toHaveBeenCalled();
      expect(hRepeat.sb.rpc).not.toHaveBeenCalled();
    });

    it("releases budget slot and returns POH_RETRY if concurrent acquire detects TELEMETRY_REPLAY", async () => {
      const h = setupClaimHarness({
        pipeImpl: async (cmds) => {
          if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("used:feed_token:")) {
            return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
          }
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [{ result: null }, { result: [] }, { result: "0" }];
          }
          if (cmds[0]?.[0] === "EXISTS") {
            return cmds.map(() => ({ result: 0 }));
          }
          if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("lock:earn_claim:")) {
            return cmds.map((_c, idx) => ({ result: idx === 2 ? null : "OK" }));
          }
          if (cmds[0]?.[0] === "EVAL") {
            return cmds.map(() => ({ result: 1 }));
          }
          return cmds.map(() => ({ result: "OK" }));
        },
      });
      const res = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-race",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("POH_RETRY");
      expect(h.releaseBudget).toHaveBeenCalledWith("ad-10");
      expect(h.clearRetry).not.toHaveBeenCalled();
      expect(h.sb.rpc).not.toHaveBeenCalled();
    });

    it("commits used:telemetry (7500s) and trims user:earn_history to 0..19 on success", async () => {
      const seenPipelines: Array<Array<Array<string | number>>> = [];
      const h = setupClaimHarness({
        pipeImpl: async (cmds) => {
          seenPipelines.push(cmds);
          if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("used:feed_token:")) {
            return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
          }
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [{ result: null }, { result: [] }, { result: "0" }];
          }
          if (cmds[0]?.[0] === "EXISTS") {
            return cmds.map(() => ({ result: 0 }));
          }
          if (cmds[0]?.[0] === "EVAL") {
            return [{ result: [1, "OK"] }];
          }
          return cmds.map(() => ({ result: "OK" }));
        },
      });
      const res = await h.handleEarnClaim(h.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-ok",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
      expect(h.clearRetry).toHaveBeenCalledTimes(1);

      const expectedTelemetryKey = computeWebTelemetryKey("earner@paayh.com", "ad-10", VALID_HOLD_VECTORS);
      const allCmds = seenPipelines.flat();
      expect(allCmds).toContainEqual(["SET", expectedTelemetryKey, "earner@paayh.com", "EX", 7500]);
      expect(allCmds).toContainEqual(["LTRIM", "user:earn_history:earner@paayh.com", 0, 19]);
    });

    it("fails closed with 503 REPLAY_GUARD_UNAVAILABLE if telemetry replay key hashing returns empty", async () => {
      const pipe = vi.fn(async () => [{ result: null }]);
      const realKin = loadEdgeModule("supabase/functions/_shared/kinematics.ts");
      const realBot = loadEdgeModule("supabase/functions/_shared/botDetection.ts");
      const claimMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        moduleExports: {
          "../_shared/botDetection.ts": realBot,
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            isAdminEmail: () => false,
            jsonResponse: makeJson,
          },
          "../_shared/kinematics.ts": realKin,
          "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => null },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({
              monetizationNotified: false,
              atwNotified: false,
            }),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 1,
              dailyUserCap: 1,
              minSpacingMs: 86_400_000,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeEarnClaimLockAndPace: vi.fn(),
            archiveExhaustedAd: vi.fn(),
            buildEdgeTelemetryReplayKey: async () => "",
            buildEdgeTelemetryReplayKeys: async () => ({ primary: "", coarse: "" }),
            checkEdgeEarnTokenReplay: vi.fn(),
            commitEdgeEarnTokens: vi.fn(),
            extractFeedTokenParams: () => ({ token: "tok-1", servedAtRaw: Date.now() - 25_000 }),
            releaseEdgeEarnClaimLockAndPace: vi.fn(),
            verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
          },
          "./claimGuards.ts": {
            checkPollVoteSatisfiedEdge: async () => true,
            clearEdgePerAdPohRetry: vi.fn(),
            enrichRpcEarningPaymentMetadata: async () => {},
            incrementEdgePerAdPohRetry: vi.fn(),
            MAX_POH_RETRIES: 2,
            POH_CHALLENGE_TYPES: ["swipe", "hold", "tap"],
            releaseEdgeAdBudgetSlot: vi.fn(),
            reserveEdgeAdBudgetSlot: vi.fn(),
          },
          "./claimFallback.ts": { executeDirectDbEarnFallback: vi.fn() },
        },
      });
      const sb = makeSupabaseMock();
      const handleEarnClaim = claimMod.handleEarnClaim as (
        sb: unknown,
        adId: string,
        cleanEmail: string,
        requestedEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const res = await handleEarnClaim(sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-1",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "REPLAY_GUARD_UNAVAILABLE" });
      expect(pipe).not.toHaveBeenCalled();
      expect(sb.rpc).not.toHaveBeenCalled();
    });

    it("commits used:telemetry and trims user:earn_history on fallback success, and skips both on fallback failure", async () => {
      const missingRpc = vi.fn(async () => ({
        data: null,
        error: { code: "PGRST202", message: "Could not find the function claim_ad_earning_atomic" },
      }));
      const seenSuccess: Array<Array<Array<string | number>>> = [];
      const hOk = setupClaimHarness({
        rpc: missingRpc,
        fallbackOk: true,
        pipeImpl: async (cmds) => {
          seenSuccess.push(cmds);
          if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("used:feed_token:")) {
            return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
          }
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [{ result: null }, { result: [] }, { result: "0" }];
          }
          if (cmds[0]?.[0] === "EXISTS") {
            return cmds.map(() => ({ result: 0 }));
          }
          if (cmds[0]?.[0] === "EVAL") {
            return [{ result: [1, "OK"] }];
          }
          return cmds.map(() => ({ result: "OK" }));
        },
      });
      const okRes = await hOk.handleEarnClaim(hOk.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-fb-ok",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(okRes.status).toBe(200);
      const expectedTk = computeWebTelemetryKey("earner@paayh.com", "ad-10", VALID_HOLD_VECTORS);
      const okCmds = seenSuccess.flat();
      expect(okCmds).toContainEqual(["SET", expectedTk, "earner@paayh.com", "EX", 7500]);
      expect(okCmds).toContainEqual(["LTRIM", "user:earn_history:earner@paayh.com", 0, 19]);
      expect(hOk.clearRetry).toHaveBeenCalledTimes(1);

      const seenFail: Array<Array<Array<string | number>>> = [];
      const hFail = setupClaimHarness({
        rpc: missingRpc,
        fallbackOk: false,
        pipeImpl: async (cmds) => {
          seenFail.push(cmds);
          if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("used:feed_token:")) {
            return cmds.map((c) => (c[0] === "EXISTS" ? { result: 0 } : { result: null }));
          }
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "user:cooldown:earner@paayh.com") {
            return [{ result: null }, { result: [] }, { result: "0" }];
          }
          if (cmds[0]?.[0] === "EXISTS") {
            return cmds.map(() => ({ result: 0 }));
          }
          if (cmds[0]?.[0] === "EVAL") {
            return [{ result: [1, "OK"] }];
          }
          return cmds.map(() => ({ result: "OK" }));
        },
      });
      const failRes = await hFail.handleEarnClaim(hFail.sb, "ad-10", "earner@paayh.com", "earner@paayh.com", {
        token: "tok-fb-fail",
        telemetry: VALID_HOLD_VECTORS,
      });
      expect(failRes.status).toBe(503);
      const failCmds = seenFail.flat();
      expect(failCmds.some((c) => c[0] === "LPUSH" && c[1] === "user:earn_history:earner@paayh.com")).toBe(false);
      expect(failCmds.some((c) => c[0] === "SET" && c[1] === expectedTk && c[4] === 7500)).toBe(false);
      expect(hFail.releaseBudget).toHaveBeenCalledWith("ad-10");
      expect(hFail.clearRetry).not.toHaveBeenCalled();
    });
  });

  describe("4. Web & Mobile PoH UI / isTrusted / Hold 2s timer parity", () => {
    it("reads nativeEvent.isTrusted on React SyntheticEvents and defaults missing events to false", () => {
      // SyntheticEvent wrapper without top-level isTrusted, nativeEvent.isTrusted = false
      expect(
        resolveEventIsTrusted({ nativeEvent: { isTrusted: false } } as unknown as React.MouseEvent),
      ).toBe(false);
      // Spoofed top-level isTrusted: true must NOT override nativeEvent.isTrusted: false
      expect(
        resolveEventIsTrusted({
          isTrusted: true,
          nativeEvent: { isTrusted: false },
        } as unknown as React.MouseEvent),
      ).toBe(false);
      // Real React SyntheticEvent
      expect(
        resolveEventIsTrusted({ nativeEvent: { isTrusted: true } } as unknown as React.MouseEvent),
      ).toBe(true);
      // Native DOM event
      expect(resolveEventIsTrusted({ isTrusted: true } as unknown as Event)).toBe(true);
      expect(resolveEventIsTrusted({ isTrusted: false } as unknown as Event)).toBe(false);
      // Missing/undefined event must fail closed to false
      expect(resolveEventIsTrusted(undefined)).toBe(false);
      expect(resolveEventIsTrusted({} as unknown as Event)).toBe(false);
    });

    it("matches Hold 2s label (2000ms = 40 ticks x 50ms) and wires cancel handlers on Web & Mobile", () => {
      expect(HOLD_DURATION_MS).toBe(2000);
      expect(HOLD_TICK_MS).toBe(50);
      expect(HOLD_STEP_PCT).toBe(2.5);
      expect((100 / HOLD_STEP_PCT) * HOLD_TICK_MS).toBe(2000);

      const adCardSrc = fs.readFileSync(path.join(process.cwd(), "components/ui/AdCard.tsx"), "utf8");
      expect(adCardSrc).not.toContain("isTrusted: true");
      expect(adCardSrc).toContain("resolveEventIsTrusted(event)");
      expect(adCardSrc).toContain("isTrusted: isTrustedClick");

      const challengesSrc = fs.readFileSync(
        path.join(process.cwd(), "components/ui/ad-card/useInteractionChallenges.ts"),
        "utf8",
      );
      expect(challengesSrc).not.toContain('"isTrusted" in e ? (e as any).isTrusted : true');
      expect(challengesSrc).toContain("resolveEventIsTrusted(e)");
      expect(challengesSrc).toContain("kinematicsRef.current.record(clientX, clientY, 1.0, isTrusted)");
      expect(challengesSrc).toContain("1.0,\n          isTrusted");

      const stagesSrc = fs.readFileSync(
        path.join(process.cwd(), "components/ui/ad-card/AdInteractionStagesView.tsx"),
        "utf8",
      );
      expect(stagesSrc).toContain("Hold 2s to Verify");
      expect(stagesSrc).toContain("onTouchCancel={onEndHold}");
      expect(stagesSrc).toContain("onPointerCancel={onEndHold}");

      const mobileDwellPath = "C:\\Users\\USER\\Desktop\\xea-mobile\\lib\\hooks\\useAdDwellAndKinematics.ts";
      if (fs.existsSync(mobileDwellPath)) {
        const mobileDwellSrc = fs.readFileSync(mobileDwellPath, "utf8");
        expect(mobileDwellSrc).toContain("export const HOLD_DURATION_MS = 2000;");
        expect(mobileDwellSrc).toContain("HOLD_STEP_PCT");
        expect(mobileDwellSrc).not.toContain("holdProgressRef.current + 4");
      }
    });

    it("reaches 100% hold progress at exactly 2000ms (40 ticks) and flags untrusted taps 2/3 in KinematicsCollector", () => {
      let progress = 0;
      for (let tick = 1; tick <= 39; tick++) {
        progress = Math.min(100, progress + HOLD_STEP_PCT);
      }
      expect(progress).toBeLessThan(100);
      progress = Math.min(100, progress + HOLD_STEP_PCT);
      expect(progress).toBe(100);

      let perfNow = 1000;
      const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => perfNow);
      try {
        // Trusted tap 1, untrusted tap 2, trusted tap 3 -> must be rejected
        const c1 = new KinematicsCollector();
        c1.start(100, 200, 1.0, "tap", true);
        perfNow += 150;
        c1.record(102, 201, 1.0, false);
        perfNow += 180;
        const v1 = c1.finish(101, 199, 1.0, true);
        expect(v1.map((p) => p.isTrusted)).toEqual([true, false, true]);
        expect(evaluateKinematics(v1).isHuman).toBe(false);

        // Trusted tap 1 & 2, untrusted tap 3 -> must be rejected
        const c2 = new KinematicsCollector();
        c2.start(100, 200, 1.0, "tap", true);
        perfNow += 160;
        c2.record(103, 202, 1.0, true);
        perfNow += 190;
        const v2 = c2.finish(101, 201, 1.0, false);
        expect(v2.map((p) => p.isTrusted)).toEqual([true, true, false]);
        expect(evaluateKinematics(v2).isHuman).toBe(false);

        // All trusted taps -> accepted
        const c3 = new KinematicsCollector();
        c3.start(100, 200, 1.0, "tap", true);
        perfNow += 160;
        c3.record(104, 202, 1.0, true);
        perfNow += 210;
        const v3 = c3.finish(101, 201, 1.0, true);
        expect(v3.map((p) => p.isTrusted)).toEqual([true, true, true]);
        expect(evaluateKinematics(v3).isHuman).toBe(true);
      } finally {
        perfSpy.mockRestore();
      }
    });
  });
});
