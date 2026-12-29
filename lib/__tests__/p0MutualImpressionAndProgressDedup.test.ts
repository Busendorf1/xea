import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EARN_SECRET = "test-p03-mutual-secret-key-32ch!";

function signHmac(payload: string, secret = EARN_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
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
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", {});
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {});
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", {
        "./bufferShards.ts": loadEdgeModule("supabase/functions/_shared/bufferShards.ts", {}),
        "./rateLimit.ts": moduleExports["../_shared/rateLimit.ts"] || { upstashPipeline: async () => [] },
      });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: (k: string) => {
        if (k === "SUPABASE_URL") return "https://example.supabase.co";
        if (k === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-key";
        if (k === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (k === "UPSTASH_REDIS_REST_TOKEN") return "fake-upstash-token";
        if (k === "EARN_TOKEN_SECRET") return EARN_SECRET;
        if (k === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

describe("P0 #3: Mutual+ used:feed_progress burn/rollback, impression separation & Edge parity", () => {
  const prevEarnSecret = process.env.EARN_TOKEN_SECRET;
  const prevAuth0Secret = process.env.AUTH0_SECRET;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.EARN_TOKEN_SECRET = EARN_SECRET;
    process.env.AUTH0_SECRET = EARN_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = prevEarnSecret;
    if (prevAuth0Secret === undefined) delete process.env.AUTH0_SECRET;
    else process.env.AUTH0_SECRET = prevAuth0Secret;
  });

  it("1. Forward SQL migration 20261227020000 separates mutual_impression_count from paid impression_count and supports p_skip_progress_counter", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const newMig = "20261227020000_fix_mutual_impression_separation_p03.sql";
    expect(files.indexOf(newMig)).toBeGreaterThan(
      files.indexOf("20261227010000_exclude_forfeited_resolution_from_inflows.sql"),
    );

    const sql = stripSqlComments(readRepoFile(`supabase/migrations/${newMig}`));
    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("COMMIT;");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.record_mutual_click_atomic\(UUID,\s*TEXT,\s*BOOLEAN\);/i);
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.record_mutual_click_atomic\(\s*p_ad_id UUID,\s*p_user_email TEXT,\s*p_skip_ad_impression BOOLEAN DEFAULT FALSE,\s*p_skip_progress_counter BOOLEAN DEFAULT FALSE\s*\)/i,
    );
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toMatch(/SET search_path\s*=\s*public,\s*pg_temp/i);
    expect(sql).toMatch(/SET statement_timeout\s*=\s*'5s'/i);
    expect(sql).toMatch(/SET lock_timeout\s*=\s*'2s'/i);
    expect(sql).not.toMatch(/SET\s+LOCAL\s+(?:lock_timeout|statement_timeout)/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(sql).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.record_mutual_click_atomic\(UUID,\s*TEXT,\s*BOOLEAN,\s*BOOLEAN\)\s+FROM PUBLIC,\s*anon,\s*authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_mutual_click_atomic\(UUID,\s*TEXT,\s*BOOLEAN,\s*BOOLEAN\)\s+TO service_role;/i,
    );

    // Must NEVER mutate paid impression_count on addsactive or adds
    expect(sql).not.toMatch(/\bimpression_count\s*=\s*CASE/i);
    expect(sql).not.toMatch(/\bimpression_count\s*=\s*COALESCE\(impression_count,\s*0\)\s*\+\s*1/i);
    // Must route non-skipped mutual views strictly to mutual_impression_count
    // and strictly only when the viewer is already in mutual_targets.
    const mutImpMatches = sql.match(/mutual_impression_count\s*=\s*CASE/gi) || [];
    expect(mutImpMatches.length).toBe(2); // 1x addsactive, 1x adds
    expect(sql).toContain("v_is_mutual_target");
    expect(sql).toContain("WHEN NOT v_is_mutual_target OR COALESCE(p_skip_ad_impression, FALSE) OR v_skip_progress");
    expect(sql).toContain("'is_mutual_target', v_is_mutual_target");
    // Must skip monetization_clicks / atw_tier / monetized mutation when v_skip_progress is TRUE
    expect(sql).toContain("WHEN v_has_cancelled OR v_skip_progress THEN v_prev_clicks");
    expect(sql).toContain("WHEN v_has_cancelled OR v_skip_progress THEN monetization_clicks");
    expect(sql).toContain("'progress_skipped', v_skip_progress");
    expect(sql).toContain("'mutual_impression_count', v_next_mutual_imp");
    // Preserve MAM #2 ALREADY_MUTUAL early exit & single mutual_adds_count increment
    expect(sql).toContain("IF v_already_mutual THEN");
    const mutAddsMatches = sql.match(/mutual_adds_count\s*=\s*COALESCE\(mutual_adds_count,\s*0\)\s*\+\s*1/gi) || [];
    expect(mutAddsMatches.length).toBe(2);
  });

  it("2. pohHmacChecks detects used:feed_progress for type='mutual' in both deferTokenBurn modes", async () => {
    const adId = "ad-p03-hmac";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 5_000;
    const token = signHmac(`${adId}:${email}:${servedAt}`);
    const tokenHash = sha256Hex(token);

    const store = new Map<string, string>([[`used:feed_progress:${tokenHash}`, "seen-owner"]]);
    const redisMock = {
      exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      }),
      eval: vi.fn(async (_s: string, _n: number, key: string, owner: string) => {
        if (store.get(key) === owner) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
      pipeline: () => {
        const ops: Array<() => [null, unknown]> = [];
        const p = {
          exists: (k: string) => {
            ops.push(() => [null, store.has(k) ? 1 : 0]);
            return p;
          },
          exec: async () => ops.map((fn) => fn()),
        };
        return p;
      },
    };
    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));

    const { verifyEarnHmacAndDwell } = await import("@/lib/earn/pohHmacChecks");

    // Mode A: deferTokenBurn = true
    const deferred = await verifyEarnHmacAndDwell(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
      null,
    );
    expect(deferred.progressAlreadyCounted).toBe(true);
    expect(deferred.earlyReturn?.progressAlreadyCounted).toBe(true);
    expect(deferred.earlyReturn?.errorResponse).toBeUndefined();

    // Mode B: deferTokenBurn = false (burns used:mutual_token, detects existing used:feed_progress)
    const direct = await verifyEarnHmacAndDwell(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: false },
      null,
    );
    expect(direct.progressAlreadyCounted).toBe(true);
    expect(direct.earlyReturn).toBeUndefined();
    expect(store.has(`used:mutual_token:${tokenHash}`)).toBe(true);
    // Must NOT overwrite /api/seen's value in used:feed_progress
    expect(store.get(`used:feed_progress:${tokenHash}`)).toBe("seen-owner");
  });

  it("3. releaseMutualTokensAndProgress rolls back used:feed_progress ONLY when Mutual+ owned it", async () => {
    const store = new Map<string, string>();
    const redisMock = {
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      }),
      eval: vi.fn(async (_s: string, _n: number, key: string, owner: string) => {
        if (store.get(key) === owner) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
    };
    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));

    const { burnEarnTokensAndPace, releaseMutualTokensAndProgress } = await import(
      "@/lib/earn/pohTokenBurn"
    );

    // Case A: Mutual+ runs FIRST -> burns used:feed_progress (progWasNew=true) -> rejection rolls back both keys
    const ctx1 = {
      type: "mutual" as const,
      adId: "ad-1",
      emailKey: "a@test.com",
      tokenHash: "hash-first",
      telemetryReplayKey: "",
      verifiedViewDurationMs: 2000,
    };
    expect(await burnEarnTokensAndPace(ctx1)).toBeNull();
    expect(store.has("used:mutual_token:hash-first")).toBe(true);
    expect(store.has("used:feed_progress:hash-first")).toBe(true);
    expect(store.has("used:feed_progress_mutual:hash-first")).toBe(true);

    await releaseMutualTokensAndProgress(ctx1.tokenHash, (ctx1 as any).lockOwner, Boolean((ctx1 as any).progWasNew));
    expect(store.has("used:mutual_token:hash-first")).toBe(false);
    expect(store.has("used:feed_progress:hash-first")).toBe(false);
    expect(store.has("used:feed_progress_mutual:hash-first")).toBe(false);

    // Case B: /api/seen ran FIRST -> Mutual+ sees progWasNew=false -> rejection preserves /api/seen's burn key
    store.set("used:feed_progress:hash-second", "1");
    const ctx2 = {
      type: "mutual" as const,
      adId: "ad-2",
      emailKey: "b@test.com",
      tokenHash: "hash-second",
      telemetryReplayKey: "",
      verifiedViewDurationMs: 2000,
    };
    expect(await burnEarnTokensAndPace(ctx2)).toBeNull();
    expect((ctx2 as any).progWasNew).toBe(false);

    await releaseMutualTokensAndProgress(ctx2.tokenHash, (ctx2 as any).lockOwner, Boolean((ctx2 as any).progWasNew));
    expect(store.has("used:mutual_token:hash-second")).toBe(false);
    expect(store.get("used:feed_progress:hash-second")).toBe("1");
  });

  it("4. Web processMutualClaim after /api/seen skips mutual/paid buffers, user:freq, user:live_clicks, and emits ClickHouse 'mutual' (not 'mutual_view'), with 3-arg fallback on 42883", async () => {
    const bufferImpSpy = vi.fn(async () => {});
    const bufferMutualImpSpy = vi.fn(async () => {});
    const chEvents: Record<string, unknown>[] = [];
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const milestoneSpy = vi.fn(async () => ({ monetizationNotified: false, atwNotified: false }));

    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const p: Record<string, unknown> = {
            set: (...args: unknown[]) => { pipeOps.push({ op: "set", args }); return p; },
            hincrby: (...args: unknown[]) => { pipeOps.push({ op: "hincrby", args }); return p; },
            hset: (...args: unknown[]) => { pipeOps.push({ op: "hset", args }); return p; },
            expire: () => p,
            del: (...args: unknown[]) => { pipeOps.push({ op: "del", args }); return p; },
            exec: async () => [],
          };
          return p;
        },
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn === "record_mutual_click_atomic" && "p_skip_progress_counter" in params) {
            return {
              data: null,
              error: { code: "PGRST202", message: "could not find the function record_mutual_click_atomic(p_skip_progress_counter)" },
            };
          }
          return {
            data: {
              success: true,
              code: "MUTUAL_RECORDED",
              balance: 50,
              prev_clicks: 12,
              clicks: 12,
              monetized: false,
              has_cancelled_monetization: false,
              publisher_email: "pub@test.com",
              mutual_count: 3,
              impression_count: 100,
              mutual_impression_count: 10,
              mutual_adds_count: 4,
            },
            error: null,
          };
        }),
        from: vi.fn(),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn(async () => 3),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      bufferAdMutualImpression: bufferMutualImpSpy,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn(async (events: Record<string, unknown>[]) => {
        chEvents.push(...events);
      }),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: milestoneSpy,
    }));

    const { processMutualClaim } = await import("@/lib/earn/mutualHandler");
    const out = await processMutualClaim({
      adId: "ad-p03-seen-first",
      emailKey: "viewer@test.com",
      progressAlreadyCounted: true,
      tokenHash: "abcdef1234567890abcdef1234567890abcdef",
    });

    expect(out.errorResponse).toBeUndefined();
    expect(rpcCalls[0].params.p_skip_progress_counter).toBe(true);
    expect(rpcCalls[0].params.p_skip_ad_impression).toBe(true);
    expect(rpcCalls[1].params.p_skip_ad_impression).toBe(true);
    expect("p_skip_progress_counter" in rpcCalls[1].params).toBe(false);
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(bufferMutualImpSpy).not.toHaveBeenCalled();
    expect(milestoneSpy).not.toHaveBeenCalled();
    expect(pipeOps.some((p) => p.op === "hincrby")).toBe(false);
    expect(pipeOps.some((p) => p.op === "set" && String(p.args[0]).startsWith("user:live_clicks"))).toBe(false);
    expect(chEvents).toHaveLength(1);
    expect(chEvents[0]).toMatchObject({
      interaction_type: "mutual",
      cost_per_impression: 0,
      event_id: "mutual_ad-p03-seen-first_abcdef1234567890abcdef1234567890",
    });
  });

  it("5. Web POST /api/earn Mutual+ burns used:feed_progress, ignores exhausted paid ad:budget_rem, rolls back on ALREADY_MUTUAL, and skips syncPacingAndSeenSet when progressAlreadyCounted", async () => {
    const adId = "ad-p03-route";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 5_000;
    const token = signHmac(`${adId}:${email}:${servedAt}`);
    const tokenHash = sha256Hex(token);

    const store = new Map<string, string>([
      [`ad:budget_rem:${adId}`, "0"], // Exhausted paid budget MUST NOT block Mutual+
      [
        `ad:detail:${adId}`,
        JSON.stringify({
          id: adId,
          user_email: "pub@test.com",
          impressions: 100,
          impression_count: 100,
          cost_per_impression: 25,
          is_admin_post: false,
          user_frequency_cap: 1,
        }),
      ],
    ]);

    const bufferImpSpy = vi.fn(async () => {});
    const bufferMutualImpSpy = vi.fn(async () => {});
    const reserveBudgetSpy = vi.fn(async () => ({ reserved: false, exhausted: true, fallbackToDbCounter: false }));
    const chEvents: Record<string, unknown>[] = [];
    let rpcShouldReturnAlreadyMutual = true;

    const redisMock = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => { store.delete(k); return 1; }),
      hincrby: vi.fn(async () => 1),
      hset: vi.fn(async () => 1),
      sadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      lrange: vi.fn(async () => []),
      eval: vi.fn(async (_s: string, _n: number, key: string, owner: string) => {
        if (store.get(key) === owner) { store.delete(key); return 1; }
        return 0;
      }),
      pipeline: () => {
        const ops: Array<() => [null, unknown]> = [];
        const p: Record<string, unknown> = {
          get: (k: string) => { ops.push(() => [null, store.get(k) ?? null]); return p; },
          exists: (k: string) => { ops.push(() => [null, store.has(k) ? 1 : 0]); return p; },
          set: (k: string, v: string) => { ops.push(() => { store.set(k, v); return [null, "OK"]; }); return p; },
          del: (...keys: string[]) => { ops.push(() => { keys.forEach((k) => store.delete(k)); return [null, 1]; }); return p; },
          hincrby: () => { ops.push(() => [null, 1]); return p; },
          hset: () => { ops.push(() => [null, 1]); return p; },
          sadd: () => { ops.push(() => [null, 1]); return p; },
          expire: () => { ops.push(() => [null, 1]); return p; },
          lrange: () => { ops.push(() => [null, []]); return p; },
          exec: async () => ops.map((fn) => fn()),
        };
        return p;
      },
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn(async () => ({ email, mutual_count: 1, mutuals: [] })),
      setCachedProfile: vi.fn(async () => {}),
      incrementCachedMutualCount: vi.fn(async () => 2),
      invalidateCachedProfile: vi.fn(async () => {}),
      releaseEarnLock: vi.fn(async () => {}),
      registerL1FeedEvictionHandler: vi.fn(),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      bufferAdMutualImpression: bufferMutualImpSpy,
      reserveAdBudgetSlot: reserveBudgetSpy,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn(async (events: Record<string, unknown>[]) => {
        chEvents.push(...events);
      }),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () =>
          rpcShouldReturnAlreadyMutual
            ? {
                data: {
                  success: false,
                  code: "ALREADY_MUTUAL",
                  already_mutual: true,
                  balance: 0,
                  clicks: 5,
                },
                error: null,
              }
            : {
                data: {
                  success: true,
                  code: "MUTUAL_RECORDED",
                  balance: 0,
                  prev_clicks: 5,
                  clicks: 6,
                  monetized: false,
                  has_cancelled_monetization: false,
                  publisher_email: "pub@test.com",
                  mutual_count: 2,
                  impression_count: 100,
                  mutual_impression_count: 1,
                  mutual_adds_count: 1,
                },
                error: null,
              },
        ),
        from: vi.fn(),
      },
    }));

    const { POST } = await import("@/app/api/earn/route");

    // Attempt 1: ALREADY_MUTUAL -> rolls back used:mutual_token, used:feed_progress & used:feed_progress_mutual
    const res1 = await POST(
      new NextRequest("http://localhost:3000/api/earn", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt, type: "mutual" }),
      }),
    );
    expect(res1.status).toBe(409);
    expect(store.has(`used:mutual_token:${tokenHash}`)).toBe(false);
    expect(store.has(`used:feed_progress:${tokenHash}`)).toBe(false);
    expect(store.has(`used:feed_progress_mutual:${tokenHash}`)).toBe(false);
    expect(reserveBudgetSpy).not.toHaveBeenCalled();

    // Clear rapid click lock and pacing lock for attempt 2
    store.delete(`lock:click:${email}:${adId}:mutual`);
    store.delete(`lock:mutual_pace:${email}`);
    rpcShouldReturnAlreadyMutual = false;

    // Attempt 2: Non-mutual viewer Mutual+ succeeds despite ad:budget_rem === 0,
    // burns used:feed_progress & used:feed_progress_mutual, does NOT inflate
    // mutual_impression_count or paid impression_count, emits ClickHouse 'mutual'
    const res2 = await POST(
      new NextRequest("http://localhost:3000/api/earn", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt, type: "mutual" }),
      }),
    );
    expect(res2.status).toBe(200);
    expect(store.has(`used:feed_progress:${tokenHash}`)).toBe(true);
    expect(store.has(`used:feed_progress_mutual:${tokenHash}`)).toBe(true);
    expect(store.has(`used:mutual_token:${tokenHash}`)).toBe(true);
    expect(store.get(`ad:budget_rem:${adId}`)).toBe("0");
    expect(reserveBudgetSpy).not.toHaveBeenCalled();
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(bufferMutualImpSpy).not.toHaveBeenCalled();
    expect(chEvents).toHaveLength(1);
    expect(chEvents[0]).toMatchObject({
      interaction_type: "mutual",
      cost_per_impression: 0,
      event_id: `mutual_${adId}_${tokenHash.slice(0, 32)}`,
    });

    // Attempt 3: Viewer who IS in mutual_targets gets bufferAdMutualImpression & 'mutual_view' (never paid bufferAdImpression)
    const tokenTarget = signHmac(`${adId}:${email}:${servedAt - 1000}`);
    const tokenTargetHash = sha256Hex(tokenTarget);
    store.delete(`lock:click:${email}:${adId}:mutual`);
    store.delete(`lock:mutual_pace:${email}`);
    store.set(
      `ad:detail:${adId}`,
      JSON.stringify({
        id: adId,
        user_email: "pub@test.com",
        impressions: 100,
        impression_count: 100,
        cost_per_impression: 25,
        is_admin_post: false,
        user_frequency_cap: 1,
        mutual_targets: [email],
      }),
    );
    chEvents.length = 0;
    const res3 = await POST(
      new NextRequest("http://localhost:3000/api/earn", {
        method: "POST",
        body: JSON.stringify({ adId, token: tokenTarget, servedAt: servedAt - 1000, type: "mutual" }),
      }),
    );
    expect(res3.status).toBe(200);
    expect(store.has(`used:feed_progress_mutual:${tokenTargetHash}`)).toBe(true);
    expect(reserveBudgetSpy).not.toHaveBeenCalled();
    expect(bufferImpSpy).not.toHaveBeenCalled();
    expect(bufferMutualImpSpy).toHaveBeenCalledWith(adId);
    expect(chEvents).toHaveLength(1);
    expect(chEvents[0]).toMatchObject({
      interaction_type: "mutual_view",
      cost_per_impression: 0,
      event_id: `mutual_view_${adId}_${tokenTargetHash.slice(0, 32)}`,
    });
  });

  it("7. Mutual+ FIRST then Earn+ SECOND still enforces ad:budget_rem, buffers paid impression & view telemetry, and skips duplicate monetization_clicks (+1)", async () => {
    const adId = "ad-p03-mutual-then-earn";
    const email = "earner@test.com";
    const servedAt = Date.now() - 25_000;
    const token = signHmac(`${adId}:${email}:${servedAt}`);
    const tokenHash = sha256Hex(token);

    // Pre-state: Mutual+ ran first and burned used:feed_progress + used:feed_progress_mutual
    const store = new Map<string, string>([
      [`used:feed_progress:${tokenHash}`, "mutual-owner"],
      [`used:feed_progress_mutual:${tokenHash}`, "mutual-owner"],
    ]);

    const redisMock = {
      status: "ready",
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => { store.delete(k); return 1; }),
      hincrby: vi.fn(async () => 1),
      hset: vi.fn(async () => 1),
      sadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      pipeline: () => {
        const ops: Array<() => [null, unknown]> = [];
        const p: Record<string, unknown> = {
          get: (k: string) => { ops.push(() => [null, store.get(k) ?? null]); return p; },
          exists: (k: string) => { ops.push(() => [null, store.has(k) ? 1 : 0]); return p; },
          set: (k: string, v: string) => { ops.push(() => { store.set(k, v); return [null, "OK"]; }); return p; },
          del: (...keys: string[]) => { ops.push(() => { keys.forEach((k) => store.delete(k)); return [null, 1]; }); return p; },
          hincrby: () => { ops.push(() => [null, 1]); return p; },
          hset: () => { ops.push(() => [null, 1]); return p; },
          sadd: () => { ops.push(() => [null, 1]); return p; },
          incr: () => { ops.push(() => [null, 1]); return p; },
          expire: () => { ops.push(() => [null, 1]); return p; },
          exec: async () => ops.map((fn) => fn()),
        };
        return p;
      },
    };

    const viewStartedAt = servedAt + 1_000;
    const viewToken = signHmac(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`);
    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));

    const { verifyEarnHmacAndDwell } = await import("@/lib/earn/pohHmacChecks");
    const hmacOut = await verifyEarnHmacAndDwell(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt },
      null,
    );
    expect(hmacOut.earlyReturn).toBeUndefined();
    expect(hmacOut.progressAlreadyCounted).toBe(true);
    expect(hmacOut.mutualOnlyProgress).toBe(true);
    expect(hmacOut.progressBurnedWithoutViewTelemetry).toBe(true);

    // Claim 1: ad:budget_rem exhausted -> MUST block with 400 CAMPAIGN_COMPLETED (no free payout!)
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const bufferImpSpy = vi.fn(async () => {});
    const telemetrySpy = vi.fn(async () => {});
    let budgetExhausted = true;
    const reserveSlotSpy = vi.fn(async () =>
      budgetExhausted
        ? { reserved: false, exhausted: true, fallbackToDbCounter: false }
        : { reserved: true, exhausted: false, fallbackToDbCounter: false },
    );

    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: bufferImpSpy,
      reserveAdBudgetSlot: reserveSlotSpy,
      releaseAdBudgetSlot: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
      bufferAdImpressionTelemetry: telemetrySpy,
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
      getCachedProfile: vi.fn(async () => ({ email, monetized: "true", monetization_clicks: 600, mutuals: [] })),
      setCachedProfile: vi.fn(async () => {}),
      evictL1ProfileCache: vi.fn(),
      evictAdFromL1FeedCaches: vi.fn(),
      publishLiveBalanceUpdate: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          return {
            data: {
              success: true,
              balance: 112.3,
              clicks: 600,
              net_credited: 12.3,
              raw_cpi: 25,
              monetized: true,
              affiliate_credited: true,
              agent_commission_applied: true,
              views: 1,
              cap: 1,
            },
            error: null,
          };
        }),
        from: vi.fn(() => ({
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] } }) }) }),
        })),
      },
    }));

    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });

    const blocked = await processEarnClaim({
      request: req,
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { email, monetized: "true", monetization_clicks: 600, mutuals: [] },
      adDetail: { id: adId, user_email: "pub@test.com", cost_per_impression: 25, impressions: 100, mutual_targets: [] },
      progressAlreadyCounted: true,
      mutualOnlyProgress: true,
      progressBurnedWithoutViewTelemetry: true,
      tokenHash,
    });
    expect(blocked.errorResponse?.status).toBe(400);
    expect(reserveSlotSpy).toHaveBeenCalledTimes(1);
    expect(rpcCalls).toHaveLength(0);

    // Claim 2: budget funded -> reserves slot, buffers paid imp, sets used:feed_progress_paid,
    // skips duplicate monetization_clicks (+1), emits viewDelta = 1
    budgetExhausted = false;
    const paid = await processEarnClaim({
      request: req,
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { email, monetized: "true", monetization_clicks: 600, mutuals: [] },
      adDetail: { id: adId, user_email: "pub@test.com", cost_per_impression: 25, impressions: 100, mutual_targets: [] },
      progressAlreadyCounted: true,
      mutualOnlyProgress: true,
      progressBurnedWithoutViewTelemetry: true,
      tokenHash,
    });
    expect(paid.errorResponse).toBeUndefined();
    expect(reserveSlotSpy).toHaveBeenCalledTimes(2);
    expect(rpcCalls[0].fn).toBe("claim_ad_earning_atomic");
    expect(rpcCalls[0].params.p_skip_ad_counter).toBe(true);
    expect(rpcCalls[0].params.p_skip_progress_counter).toBe(true);
    expect(bufferImpSpy).toHaveBeenCalledWith(adId);
    expect(store.has(`used:feed_progress_paid:${tokenHash}`)).toBe(true);
    expect(telemetrySpy).toHaveBeenCalledWith(adId, email, 20, 12.3, 1);

    // Re-check HMAC after paid claimed -> mutualOnlyProgress is now false
    const hmacAfterPaid = await verifyEarnHmacAndDwell(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt },
      null,
    );
    expect(hmacAfterPaid.progressAlreadyCounted).toBe(true);
    expect(hmacAfterPaid.mutualOnlyProgress).toBe(false);
  });

  it("8. Mutual+ FIRST then /api/seen SECOND records paid impression once without double-counting monetization_clicks, then duplicate /api/seen is ignored", async () => {
    const adId = "ad-p03-mutual-then-seen";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 5_000;
    const token = signHmac(`${adId}:${email}:${servedAt}`);
    const tokenHash = sha256Hex(token);

    const store = new Map<string, string>([
      [`used:feed_progress:${tokenHash}`, "mutual-owner"],
      [`used:feed_progress_mutual:${tokenHash}`, "mutual-owner"],
      [
        `ad:detail:${adId}`,
        JSON.stringify({
          id: adId,
          user_email: "pub@test.com",
          cost_per_impression: 20,
          impressions: 100,
          impression_count: 5,
          mutual_targets: [],
          is_admin_post: false,
          user_frequency_cap: 1,
        }),
      ],
      [`user:live_clicks:v2:${email}`, "600"],
    ]);

    const redisMock = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      hget: vi.fn(async () => null),
      hset: vi.fn(async () => 1),
      hsetnx: vi.fn(async () => 1),
      exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => { store.delete(k); return 1; }),
      sadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
    };
    const seenSpy = vi.fn(async () => 6);
    const reserveSlotSpy = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
    const progressSpy = vi.fn(async () => ({ clicksCount: 601, isMonetized: true }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: async () => "u-1" }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      recordCoalescedAdSeen: seenSpy,
      reserveAdBudgetSlot: reserveSlotSpy,
      releaseAdBudgetSlot: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
      recordUserClickProgress: progressSpy,
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
      consumeEightHourWindowQuota: async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 3600 }),
      resolveDailyRetargetMultiplier: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
        })),
      },
    }));

    const { POST } = await import("@/app/api/seen/route");

    const res1 = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt }),
      }),
    );
    expect(res1.status).toBe(200);
    expect(reserveSlotSpy).toHaveBeenCalledTimes(1);
    expect(seenSpy).toHaveBeenCalledTimes(1);
    expect(progressSpy).not.toHaveBeenCalled();
    expect(store.has(`used:feed_progress_paid:${tokenHash}`)).toBe(true);

    // Second /api/seen on same token -> duplicate: true (no second paid impression!)
    store.delete(`lock:click:${email}:${adId}:seen`);
    store.delete(`lock:seen_pace:${email}`);
    const res2 = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt }),
      }),
    );
    const json2 = await res2.json();
    expect(json2.duplicate).toBe(true);
    expect(seenSpy).toHaveBeenCalledTimes(1);
    expect(reserveSlotSpy).toHaveBeenCalledTimes(1);
  });

  it("6. Edge handleMutualAction respects progWasNew=false (after /api/seen), passes p_skip_progress_counter, and NEVER buffers paid buffer:{ad_impressions}", async () => {
    const pipelineCalls: Array<Array<string | number>> = [];
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", level: 1 }) },
      "../_shared/cors.ts": {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status: number, extra: Record<string, unknown> = {}) =>
          new Response(JSON.stringify({ success: false, error: msg, ...extra }), { status }),
        jsonResponse: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/milestoneNotifications.ts": {
        checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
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
        computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
      },
      "./tokenAndArchive.ts": {
        acquireEdgeMutualLockAndPace: vi.fn(async () => ({
          ok: true,
          lockOwner: "edge-owner",
          lockedInRedis: true,
          progWasNew: false, // /api/seen already burned used:feed_progress
        })),
        archiveExhaustedAd: vi.fn(async () => {}),
        extractFeedTokenParams: () => ({ token: "tok-seen-first", servedAtRaw: String(Date.now() - 2000) }),
        getEarnSigningCandidateSecrets: () => [EARN_SECRET],
        getEarnSigningSecret: () => EARN_SECRET,
        hashEdgeToken: async () => "edgehash123",
        releaseEdgeMutualLock: vi.fn(async () => {}),
        signHmacToken: async () => "sig",
        tryBurnEdgeFeedProgressWithStatus: async () => "duplicate",
        verifyFeedTokenMandatory: vi.fn(async () => null),
        verifyHmacToken: async () => true,
      },
      "./claimGuards.ts": {
        releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: true })),
      },
    });

    const supabase = {
      rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
        rpcCalls.push({ fn, params });
        return {
          data: {
            success: true,
            code: "MUTUAL_RECORDED",
            clicks: 10,
            prev_clicks: 10,
            monetized: false,
            has_cancelled_monetization: false,
            atw_tier: "ATW1",
            prev_atw_tier: "ATW1",
          },
          error: null,
        };
      }),
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data:
                table === "addsactive"
                  ? { id: "ad-edge-p03", user_email: "pub@test.com", is_paused: false, completed_at: null, impressions: 100 }
                  : { id: "u-1", monetization_clicks: 10, monetized: "false", mutual_count: 1 },
            }),
          }),
        }),
      }),
    };

    const handleMutualAction = mod.handleMutualAction as (
      sb: unknown,
      adId: string,
      cleanEmail: string,
      requestedEmail: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;

    const res = await handleMutualAction(supabase, "ad-edge-p03", "viewer@test.com", "viewer@test.com", {});
    expect(res.status).toBe(200);
    expect(rpcCalls[0].fn).toBe("record_mutual_click_atomic");
    expect(rpcCalls[0].params.p_skip_progress_counter).toBe(true);
    expect(rpcCalls[0].params.p_skip_ad_impression).toBe(true);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_impressions}"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_impressions}"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("user:freq"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "SET" && String(c[1]).startsWith("user:live_clicks"))).toBe(false);
  });

  it("9. Edge handleMutualAction does NOT inflate buffer:{ad_mutual_impressions} or user:freq for non-mutual viewers", async () => {
    const pipelineCalls: Array<Array<string | number>> = [];
    const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", level: 1 }) },
      "../_shared/cors.ts": {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status: number, extra: Record<string, unknown> = {}) =>
          new Response(JSON.stringify({ success: false, error: msg, ...extra }), { status }),
        jsonResponse: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/milestoneNotifications.ts": {
        checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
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
        computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
      },
      "./tokenAndArchive.ts": {
        acquireEdgeMutualLockAndPace: vi.fn(async () => ({
          ok: true,
          lockOwner: "edge-owner",
          lockedInRedis: true,
          progWasNew: true,
        })),
        archiveExhaustedAd: vi.fn(async () => {}),
        extractFeedTokenParams: () => ({ token: "tok-non-mutual", servedAtRaw: String(Date.now() - 2000) }),
        getEarnSigningCandidateSecrets: () => [EARN_SECRET],
        getEarnSigningSecret: () => EARN_SECRET,
        hashEdgeToken: async () => "edgenonmutual",
        releaseEdgeMutualLock: vi.fn(async () => {}),
        signHmacToken: async () => "sig",
        tryBurnEdgeFeedProgressWithStatus: async () => "ok",
        verifyFeedTokenMandatory: vi.fn(async () => null),
        verifyHmacToken: async () => true,
      },
      "./claimGuards.ts": {
        releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: true })),
      },
    });

    const supabase = {
      rpc: vi.fn(async () => ({
        data: {
          success: true,
          code: "MUTUAL_RECORDED",
          is_mutual_target: false,
          clicks: 11,
          prev_clicks: 10,
          monetized: false,
          has_cancelled_monetization: false,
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
                  ? {
                      id: "ad-edge-nonmut",
                      user_email: "pub@test.com",
                      is_paused: false,
                      completed_at: null,
                      impressions: 100,
                      mutual_targets: ["alice@test.com"],
                    }
                  : { id: "u-1", monetization_clicks: 10, monetized: "false", mutual_count: 1 },
            }),
          }),
        }),
      }),
    };

    const handleMutualAction = mod.handleMutualAction as (
      sb: unknown,
      adId: string,
      cleanEmail: string,
      requestedEmail: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;

    const res = await handleMutualAction(supabase, "ad-edge-nonmut", "stranger@test.com", "stranger@test.com", {});
    expect(res.status).toBe(200);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_impressions}"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_impressions}"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("user:freq"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "SADD" && String(c[1]).startsWith("seen:ads:"))).toBe(false);
    expect(pipelineCalls.some((c) => c[0] === "SET" && String(c[1]).startsWith("user:live_clicks:v2:stranger@test.com"))).toBe(true);
  });

  it("10. Edge checkEdgeEarnTokenReplay reports mutualOnlyProgress=true after Mutual+ and false after paid claim", async () => {
    const store = new Map<string, string>();
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
      "../_shared/completedAdSnapshot.ts": { buildCompletedAdSnapshot: () => ({}) },
      "../_shared/cors.ts": {
        jsonResponse: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/rateLimit.ts": {
        upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) =>
          cmds.map((cmd) => {
            const [op, key, val, ...rest] = cmd;
            const k = String(key);
            if (op === "GET") return { result: store.get(k) ?? null };
            if (op === "EXISTS") return { result: store.has(k) ? 1 : 0 };
            if (op === "SET") {
              if (rest.includes("NX") && store.has(k)) return { result: null };
              store.set(k, String(val));
              return { result: "OK" };
            }
            if (op === "EVAL") {
              const evalKey = String(rest[0] ?? "");
              const owner = String(rest[1] ?? "");
              if (store.get(evalKey) === owner) {
                store.delete(evalKey);
                return { result: 1 };
              }
              return { result: 0 };
            }
            return { result: "OK" };
          }),
        ),
      },
    });

    const hashEdgeToken = mod.hashEdgeToken as (t: string) => Promise<string>;
    const acquireEdgeMutualLockAndPace = mod.acquireEdgeMutualLockAndPace as (
      email: string,
      hash: string,
    ) => Promise<{ ok: boolean; lockOwner?: string; lockedInRedis?: boolean; progWasNew?: boolean }>;
    const releaseEdgeMutualLock = mod.releaseEdgeMutualLock as (
      hash: string,
      owner: string,
      relProg: boolean,
    ) => Promise<void>;
    const checkEdgeEarnTokenReplay = mod.checkEdgeEarnTokenReplay as (
      email: string,
      tok: string,
    ) => Promise<{ ok: boolean; progressAlreadyCounted?: boolean; mutualOnlyProgress?: boolean }>;

    const tok = "edge-mutual-then-earn-token";
    const tokHash = await hashEdgeToken(tok);

    // Acquire Mutual+ lock -> sets used:feed_progress & used:feed_progress_mutual
    const acq = await acquireEdgeMutualLockAndPace("e@test.com", tokHash);
    expect(acq.ok).toBe(true);
    expect(acq.progWasNew).toBe(true);
    expect(store.has(`used:feed_progress:${tokHash}`)).toBe(true);
    expect(store.has(`used:feed_progress_mutual:${tokHash}`)).toBe(true);

    // Earn+ replay check sees mutualOnlyProgress=true
    const check1 = await checkEdgeEarnTokenReplay("e@test.com", tok);
    expect(check1.ok).toBe(true);
    expect(check1.progressAlreadyCounted).toBe(true);
    expect(check1.mutualOnlyProgress).toBe(true);

    // After paid claim sets used:feed_progress_paid -> mutualOnlyProgress=false
    store.set(`used:feed_progress_paid:${tokHash}`, "1");
    const check2 = await checkEdgeEarnTokenReplay("e@test.com", tok);
    expect(check2.progressAlreadyCounted).toBe(true);
    expect(check2.mutualOnlyProgress).toBe(false);

    // Rollback on ALREADY_MUTUAL clears used:mutual_token, used:feed_progress & used:feed_progress_mutual
    store.delete(`used:feed_progress_paid:${tokHash}`);
    await releaseEdgeMutualLock(tokHash, acq.lockOwner!, true);
    expect(store.has(`used:mutual_token:${tokHash}`)).toBe(false);
    expect(store.has(`used:feed_progress:${tokHash}`)).toBe(false);
    expect(store.has(`used:feed_progress_mutual:${tokHash}`)).toBe(false);
  });
});
