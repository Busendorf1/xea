import crypto from "node:crypto";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNormalizedTelemetrySignature } from "../earn/pohValidator";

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
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/kinematics.ts") {
      return loadEdgeModule("supabase/functions/_shared/kinematics.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts", { env: mocks.env });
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

  const denoStub = { env: { get: (k: string) => envMap[k] } };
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

const VALID_TAP_TELEMETRY = [
  { x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true },
  { x: 103, y: 202, t: 62, p: 0.55, mode: "tap", isTrusted: true },
  { x: 101, y: 204, t: 128, p: 0.52, mode: "tap", isTrusted: true },
];

describe("MAM #1 (P0 #1): Edge anti-fraud & fail-closed parity", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  describe("2. Both Edge /seen paths fail CLOSED (503 QUOTA_GUARD_UNAVAILABLE) & release locks", () => {
    it("campaigns-action handleRecordSeen returns 503 QUOTA_GUARD_UNAVAILABLE, releases locks, and never burns progress or records seen", async () => {
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const tryBurn = vi.fn(async () => "ok");
      const rpc = vi.fn(async () => ({ data: null, error: null }));

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0 })),
            upstashPipeline: pipe,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({
              allowed: false,
              unavailable: true,
              count: 2,
              limit: 2,
              resetInSeconds: 60,
            })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(),
            evictExhaustedAdCachesEdge: vi.fn(),
            finalizeSeenUserProgress: vi.fn(),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: vi.fn(),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: true, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: tryBurn,
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-seen-1",
              nowMs: Date.now(),
              tokenScope: "feed",
            })),
          },
        },
      }) as { handleRecordSeen: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const sb = {
        from: vi.fn((table: string) => {
          if (table === "users") {
            return makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null });
          }
          if (table === "addsactive") {
            return makeChain({
              data: {
                id: "ad-seen-1",
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                cost_per_impression: 20,
                impressions: 100,
                impression_count: 5,
                mutual_targets: [],
              },
              error: null,
            });
          }
          return makeChain({ data: null, error: null });
        }),
        rpc,
      };

      const res = await mod.handleRecordSeen(sb, "viewer@paayh.com", { adId: "ad-seen-1" });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(tryBurn).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
      const delCall = pipe.mock.calls.find(
        (c) =>
          Array.isArray(c[0]) &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "lock:click:viewer@paayh.com:ad-seen-1:seen") &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "lock:seen_pace:viewer@paayh.com"),
      );
      expect(delCall).toBeTruthy();
    });

    it("earn-payout handleSeenAction returns 503 QUOTA_GUARD_UNAVAILABLE when Redis EVAL and DB RPC fail, releasing locks", async () => {
      const secret = "test-earn-secret-key";
      const adId = "ad-earn-seen-1";
      const email = "viewer@paayh.com";
      const servedAt = String(Date.now() - 5_000);
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);

      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }];
        }
        if (cmds[0]?.[0] === "EVAL") {
          return [{ error: "ERR eval failed" }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const tryBurn = vi.fn(async () => "ok");
      const rpc = vi.fn(async (fnName: string) => {
        if (fnName === "consume_ad_8h_window_quota") {
          return { data: null, error: { message: "rpc down" } };
        }
        return { data: null, error: null };
      });

      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: vi.fn(),
            archiveExhaustedAd: vi.fn(),
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || ""),
              servedAtRaw: b.servedAt,
            }),
            getEarnSigningCandidateSecrets: () => [secret],
            getEarnSigningSecret: () => secret,
            hashEdgeToken: async () => "hash-123",
            releaseEdgeMutualLock: vi.fn(),
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: tryBurn,
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: vi.fn(),
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false })),
          },
        },
      }) as {
        handleSeenAction: (
          s: unknown,
          adId: string,
          cleanEmail: string,
          reqEmail: string,
          b: Record<string, unknown>,
        ) => Promise<Response>;
      };

      const sb = {
        from: vi.fn((table: string) => {
          if (table === "users") {
            return makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null });
          }
          if (table === "addsactive") {
            return makeChain({
              data: {
                id: adId,
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                cost_per_impression: 20,
                impressions: 100,
                impression_count: 5,
                mutual_targets: [],
              },
              error: null,
            });
          }
          return makeChain({ data: null, error: null });
        }),
        rpc,
      };

      const res = await mod.handleSeenAction(sb, adId, email, email, { token, servedAt });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(tryBurn).not.toHaveBeenCalled();
      expect(rpc).toHaveBeenCalledWith("consume_ad_8h_window_quota", expect.any(Object));
      expect(rpc).not.toHaveBeenCalledWith("record_ad_seen", expect.any(Object));
      const delCall = pipe.mock.calls.find(
        (c) =>
          Array.isArray(c[0]) &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === `lock:click:${email}:${adId}:seen`) &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === `lock:seen_pace:${email}`),
      );
      expect(delCall).toBeTruthy();
    });
  });

  describe("3. Edge handleRecordClick telemetryReplayKey & strict isTrusted / kinematics parity", () => {
    it("_shared/telemetryReplay.ts matches Web buildNormalizedTelemetrySignature byte-for-byte", async () => {
      const shared = loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts") as {
        buildEdgeTelemetryReplayKey: (email: string, adId: string, vectors: unknown) => Promise<string>;
      };

      const make40 = (jx = 0, jy = 0, tweak30 = 0) =>
        Array.from({ length: 40 }, (_, i) => ({
          x: 120 + (i % 3 === 0 ? 0 : 8) + jx + (i === 30 ? tweak30 : 0),
          y: 200 + (i % 4 === 0 ? 0 : 8) + jy,
          t: i * 50,
          p: 0.5,
          mode: "hold",
        }));

      const base = make40();
      const jitter = make40(1, -1, 0);
      const tailMod = make40(0, 0, 64);

      const expectedSig = buildNormalizedTelemetrySignature("ad-sig-1", base);
      const expectedKey = `used:telemetry:user@paayh.com:${crypto.createHash("sha256").update(expectedSig).digest("hex")}`;

      expect(await shared.buildEdgeTelemetryReplayKey("user@paayh.com", "ad-sig-1", base)).toBe(expectedKey);
      expect(await shared.buildEdgeTelemetryReplayKey("user@paayh.com", "ad-sig-1", jitter)).toBe(expectedKey);
      expect(await shared.buildEdgeTelemetryReplayKey("user@paayh.com", "ad-sig-1", tailMod)).not.toBe(expectedKey);
      expect(await shared.buildEdgeTelemetryReplayKey("user@paayh.com", "ad-sig-2", base)).not.toBe(expectedKey);
      expect(await shared.buildEdgeTelemetryReplayKey("user@paayh.com", "ad-sig-1", [])).toBe("");
    });

    function loadClickModule(opts: {
      pipe: ReturnType<typeof vi.fn>;
      consumeQuota?: ReturnType<typeof vi.fn>;
      env?: Record<string, string | undefined>;
      tokenScope?: "feed" | "bookmark";
    }) {
      return loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        env: opts.env,
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
            upstashPipeline: opts.pipe,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge:
              opts.consumeQuota ??
              vi.fn(async () => ({ allowed: true, count: 1, limit: 2, resetInSeconds: 28800 })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => 1),
            evictExhaustedAdCachesEdge: vi.fn(),
            finalizeSeenUserProgress: vi.fn(async () => makeJson({ success: true })),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: vi.fn(),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: false, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "duplicate"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-click-1",
              nowMs: Date.now(),
              tokenScope: opts.tokenScope ?? "feed",
            })),
          },
        },
      }) as { handleRecordClick: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };
    }

    const makeClickSb = (rpc = vi.fn(async () => ({ data: null, error: null }))) => ({
      from: vi.fn((table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: {
              id: "ad-clk-1",
              ad_type: "business",
              user_email: "owner@paayh.com",
              is_paused: false,
              completed_at: null,
              cost_per_impression: 20,
              impressions: 100,
              impression_count: 1,
              mutual_targets: [],
              clicks_website: 0,
            },
            error: null,
          });
        }
        return makeChain({ data: null, error: null });
      }),
      rpc,
    });

    it("rejects replayed identical telemetry with 403 FRAUD_INTERCEPTED, increments fraud counter, and releases dedup lock", async () => {
      const seenTelemetry = new Set<string>();
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          if (cmd[0] === "SET" && String(cmd[1]).startsWith("used:telemetry:")) {
            const k = String(cmd[1]);
            if (seenTelemetry.has(k)) return { result: null };
            seenTelemetry.add(k);
            return { result: "OK" };
          }
          if (cmd[0] === "HGET") return { result: "0" };
          return { result: "OK" };
        }),
      );
      const rpc = vi.fn(async () => ({ data: null, error: null }));
      const { handleRecordClick } = loadClickModule({ pipe });
      const sb = makeClickSb(rpc);

      const first = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-clk-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(first.status).toBe(200);
      expect(rpc).not.toHaveBeenCalledWith("increment_ad_fraud_intercepted_atomic", expect.any(Object));

      const replay = await handleRecordClick(sb, "u@paayh.com", {
        adId: "ad-clk-1",
        clickType: "whatsapp",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(replay.status).toBe(403);
      const replayJson = await replay.json();
      expect(replayJson.code).toBe("FRAUD_INTERCEPTED");
      expect(replayJson.intercepted).toBe(true);
      expect(rpc).toHaveBeenCalledWith("increment_ad_fraud_intercepted_atomic", {
        p_ad_id: "ad-clk-1",
        p_delta: 1,
      });
      const releasedDedup = pipe.mock.calls.some(
        (c) =>
          Array.isArray(c[0]) &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "rl:edge:click:u@paayh.com:ad-clk-1:whatsapp"),
      );
      expect(releasedDedup).toBe(true);
    });

    it("fails closed with 503 REPLAY_GUARD_UNAVAILABLE on Redis error and when Redis is unconfigured in prod", async () => {
      const pipeErr = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("used:telemetry:")) {
          return [{ error: "ERR redis unavailable" }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const { handleRecordClick } = loadClickModule({ pipe: pipeErr });
      const resErr = await handleRecordClick(makeClickSb(), "u@paayh.com", {
        adId: "ad-clk-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(resErr.status).toBe(503);
      expect((await resErr.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(
        pipeErr.mock.calls.some(
          (c) =>
            Array.isArray(c[0]) &&
            c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "rl:edge:click:u@paayh.com:ad-clk-1:website"),
        ),
      ).toBe(true);

      const { handleRecordClick: handleProdNoRedis } = loadClickModule({
        pipe: vi.fn(),
        env: {
          UPSTASH_REDIS_REST_URL: "",
          UPSTASH_REDIS_REST_TOKEN: "",
          DENO_ENV: "production",
        },
      });
      const resProd = await handleProdNoRedis(makeClickSb(), "u@paayh.com", {
        adId: "ad-clk-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(resProd.status).toBe(503);
      expect((await resProd.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
    });

    it("releases telemetryReplayKey & dedup lock on 503 QUOTA_GUARD_UNAVAILABLE so legitimate retry succeeds", async () => {
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          if (cmd[0] === "HGET") return { result: "0" };
          if (cmd[0] === "SET") return { result: "OK" };
          return { result: 1 };
        }),
      );
      const consumeQuota = vi.fn(async () => ({
        allowed: false,
        unavailable: true,
        count: 2,
        limit: 2,
        resetInSeconds: 60,
      }));
      const { handleRecordClick } = loadClickModule({ pipe, consumeQuota });
      const res = await handleRecordClick(makeClickSb(), "u@paayh.com", {
        adId: "ad-clk-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      const releasedTel = pipe.mock.calls.some(
        (c) =>
          Array.isArray(c[0]) &&
          c[0].some((cmd) => cmd[0] === "EVAL" && String(cmd[3]).startsWith("used:telemetry:u@paayh.com:")),
      );
      const releasedDedup = pipe.mock.calls.some(
        (c) =>
          Array.isArray(c[0]) &&
          c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "rl:edge:click:u@paayh.com:ad-clk-1:website"),
      );
      expect(releasedTel).toBe(true);
      expect(releasedDedup).toBe(true);
    });

    it("rejects isTrusted: false, empty telemetry, and 1-point tap even when isTrusted: true", async () => {
      const pipe = vi.fn(async () => [{ result: "OK" }]);
      const rpc = vi.fn(async () => ({ data: null, error: null }));
      const { handleRecordClick } = loadClickModule({ pipe });
      const sb = makeClickSb(rpc);

      const cases: Array<Record<string, unknown>> = [
        { adId: "ad-clk-1", clickType: "website", isTrusted: false, telemetry: VALID_TAP_TELEMETRY },
        { adId: "ad-clk-1", clickType: "website", telemetry: [] },
        { adId: "ad-clk-1", clickType: "website" },
        {
          adId: "ad-clk-1",
          clickType: "website",
          isTrusted: true,
          telemetry: [{ x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true }],
        },
        {
          adId: "ad-clk-1",
          clickType: "website",
          telemetry: VALID_TAP_TELEMETRY.map((p, i) => (i === 1 ? { ...p, isTrusted: false } : p)),
        },
      ];

      for (const payload of cases) {
        const res = await handleRecordClick(sb, "u@paayh.com", payload);
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("FRAUD_INTERCEPTED");
      }
      expect(rpc).toHaveBeenCalledTimes(cases.length);
      expect(pipe).not.toHaveBeenCalled();
    });
  });

  describe("4. Adversarial review fixes (lock leaks, malformed EVAL, local dedup release)", () => {
    it("both Edge /seen paths release seenLockKey & seenPaceKey on 503 REPLAY_GUARD_UNAVAILABLE", async () => {
      // campaigns-action handleRecordSeen
      const pipeA = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const releaseBudgetA = vi.fn(async () => {});
      const modA = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0 })),
            upstashPipeline: pipeA,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({
              allowed: true,
              count: 1,
              limit: 2,
              resetInSeconds: 28800,
            })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(),
            evictExhaustedAdCachesEdge: vi.fn(),
            finalizeSeenUserProgress: vi.fn(),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: releaseBudgetA,
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: true, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "unavailable"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-s",
              nowMs: Date.now(),
              tokenScope: "feed",
            })),
          },
        },
      }) as { handleRecordSeen: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const sbA = {
        from: vi.fn((table: string) =>
          table === "users"
            ? makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null })
            : table === "addsactive"
              ? makeChain({
                  data: {
                    id: "ad-rel-1",
                    user_email: "owner@paayh.com",
                    is_paused: false,
                    completed_at: null,
                    cost_per_impression: 20,
                    impressions: 100,
                    impression_count: 1,
                    mutual_targets: [],
                  },
                  error: null,
                })
              : makeChain({ data: null, error: null }),
        ),
        rpc: vi.fn(),
      };
      const resA = await modA.handleRecordSeen(sbA, "v@paayh.com", { adId: "ad-rel-1" });
      expect(resA.status).toBe(503);
      expect((await resA.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(releaseBudgetA).toHaveBeenCalledWith("ad-rel-1");
      expect(
        pipeA.mock.calls.some(
          (c) =>
            Array.isArray(c[0]) &&
            c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "lock:click:v@paayh.com:ad-rel-1:seen") &&
            c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === "lock:seen_pace:v@paayh.com"),
        ),
      ).toBe(true);

      // earn-payout handleSeenAction
      const secret = "test-earn-secret-key";
      const adId = "ad-rel-2";
      const email = "v@paayh.com";
      const servedAt = String(Date.now() - 5_000);
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
      const pipeB = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }];
        }
        if (cmds[0]?.[0] === "EVAL") {
          return [{ result: [1, 1, 28800] }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const releaseBudgetB = vi.fn(async () => {});
      const modB = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipeB },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: vi.fn(),
            archiveExhaustedAd: vi.fn(),
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || ""),
              servedAtRaw: b.servedAt,
            }),
            getEarnSigningCandidateSecrets: () => [secret],
            getEarnSigningSecret: () => secret,
            hashEdgeToken: async () => "hash-rel",
            releaseEdgeMutualLock: vi.fn(),
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: vi.fn(async () => "unavailable"),
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: releaseBudgetB,
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false })),
          },
        },
      }) as {
        handleSeenAction: (
          s: unknown,
          adId: string,
          cleanEmail: string,
          reqEmail: string,
          b: Record<string, unknown>,
        ) => Promise<Response>;
      };

      const sbB = {
        from: vi.fn((table: string) =>
          table === "users"
            ? makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null })
            : table === "addsactive"
              ? makeChain({
                  data: {
                    id: adId,
                    user_email: "owner@paayh.com",
                    is_paused: false,
                    completed_at: null,
                    cost_per_impression: 20,
                    impressions: 100,
                    impression_count: 1,
                    mutual_targets: [],
                  },
                  error: null,
                })
              : makeChain({ data: null, error: null }),
        ),
        rpc: vi.fn(),
      };
      const resB = await modB.handleSeenAction(sbB, adId, email, email, { token, servedAt });
      expect(resB.status).toBe(503);
      expect((await resB.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(releaseBudgetB).toHaveBeenCalledWith(adId);
      expect(
        pipeB.mock.calls.some(
          (c) =>
            Array.isArray(c[0]) &&
            c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === `lock:click:${email}:${adId}:seen`) &&
            c[0].some((cmd) => cmd[0] === "DEL" && cmd[1] === `lock:seen_pace:${email}`),
        ),
      ).toBe(true);
    });

    it("malformed Redis EVAL quota responses fall back to DB RPC and fail closed with 503 / unavailable (never silent windowCapped)", async () => {
      // Shared helper
      for (const badEval of [["err", 0], [null, 1], ["", 1]]) {
        const rpc = vi.fn(async () => ({ data: [{ allowed: true }], error: null }));
        const sharedQuota = loadEdgeModule("supabase/functions/_shared/eightHourWindowCap.ts", {
          moduleExports: {
            "../_shared/targeting.ts": {},
            "./targeting.ts": {
              computeCampaignBroadeningPlanEdge: () => ({ dailyUserCap: 1 }),
            },
            "./rateLimit.ts": {
              upstashPipeline: vi.fn(async () => [{ result: badEval }]),
            },
          },
        }) as {
          consumeEightHourWindowQuotaEdge: (p: Record<string, unknown>) => Promise<{
            allowed: boolean;
            unavailable?: boolean;
          }>;
        };
        const out = await sharedQuota.consumeEightHourWindowQuotaEdge({
          supabase: { rpc },
          adId: "ad-q-1",
          userEmail: "u@paayh.com",
          channel: "seen",
        });
        expect(rpc).toHaveBeenCalledWith("consume_ad_8h_window_quota", expect.any(Object));
        expect(out.allowed).toBe(false);
        expect(out.unavailable).toBe(true);
      }

      // earn-payout handleSeenAction
      const secret = "test-earn-secret-key";
      const adId = "ad-mal-1";
      const email = "u@paayh.com";
      const servedAt = String(Date.now() - 5_000);
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }];
        }
        if (cmds[0]?.[0] === "EVAL") {
          return [{ result: ["err", 0, 28800] }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const rpc = vi.fn(async () => ({ data: [{ allowed: true }], error: null }));
      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: vi.fn(),
            archiveExhaustedAd: vi.fn(),
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || ""),
              servedAtRaw: b.servedAt,
            }),
            getEarnSigningCandidateSecrets: () => [secret],
            getEarnSigningSecret: () => secret,
            hashEdgeToken: async () => "hash-mal",
            releaseEdgeMutualLock: vi.fn(),
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: vi.fn(async () => "ok"),
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: vi.fn(),
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false })),
          },
        },
      }) as {
        handleSeenAction: (
          s: unknown,
          adId: string,
          cleanEmail: string,
          reqEmail: string,
          b: Record<string, unknown>,
        ) => Promise<Response>;
      };

      const sb = {
        from: vi.fn((table: string) =>
          table === "users"
            ? makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null })
            : table === "addsactive"
              ? makeChain({
                  data: {
                    id: adId,
                    user_email: "owner@paayh.com",
                    is_paused: false,
                    completed_at: null,
                    cost_per_impression: 20,
                    impressions: 100,
                    impression_count: 1,
                    mutual_targets: [],
                  },
                  error: null,
                })
              : makeChain({ data: null, error: null }),
        ),
        rpc,
      };
      const res = await mod.handleSeenAction(sb, adId, email, email, { token, servedAt });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(rpc).toHaveBeenCalledWith("consume_ad_8h_window_quota", expect.any(Object));
    });

    it("handleRecordClick releases local in-memory dedup lock on 503 REPLAY_GUARD_UNAVAILABLE so retry is not swallowed", async () => {
      let failTelemetryRedis = true;
      globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("used:telemetry:")) {
          if (failTelemetryRedis) {
            return makeJson(cmds.map(() => ({ error: "ERR transient" })));
          }
          return makeJson(cmds.map(() => ({ result: "OK" })));
        }
        return new Response("upstash down", { status: 503 });
      }) as unknown as typeof fetch;

      // Load real _shared/rateLimit.ts so localBuckets is exercised end-to-end
      const realRateLimit = loadEdgeModule("supabase/functions/_shared/rateLimit.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
        },
      });
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
        },
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/rateLimit.ts": realRateLimit,
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({
              allowed: true,
              count: 1,
              limit: 2,
              resetInSeconds: 28800,
            })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => 1),
            evictExhaustedAdCachesEdge: vi.fn(),
            finalizeSeenUserProgress: vi.fn(async () => makeJson({ success: true })),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: vi.fn(),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: false, exhausted: false })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "duplicate"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({
              ok: true,
              token: "tok-retry-1",
              nowMs: Date.now(),
              tokenScope: "feed",
            })),
          },
        },
      }) as { handleRecordClick: (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const sb = {
        from: vi.fn((table: string) =>
          table === "addsactive"
            ? makeChain({
                data: {
                  id: "ad-retry-1",
                  ad_type: "business",
                  user_email: "owner@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  cost_per_impression: 20,
                  impressions: 100,
                  impression_count: 1,
                  mutual_targets: [],
                  clicks_website: 0,
                },
                error: null,
              })
            : makeChain({ data: null, error: null }),
        ),
        rpc: vi.fn(async () => ({ data: null, error: null })),
      };

      const r1 = await mod.handleRecordClick(sb, "retry@paayh.com", {
        adId: "ad-retry-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(r1.status).toBe(503);
      expect((await r1.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");

      // Redis telemetry guard recovers; retry must execute cleanly (NOT return duplicate: true)
      failTelemetryRedis = false;
      const r2 = await mod.handleRecordClick(sb, "retry@paayh.com", {
        adId: "ad-retry-1",
        clickType: "website",
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(r2.status).toBe(200);
      const r2Json = await r2.json();
      expect(r2Json.duplicate).toBeUndefined();
      expect(r2Json.success).toBe(true);
    });
  });
});
