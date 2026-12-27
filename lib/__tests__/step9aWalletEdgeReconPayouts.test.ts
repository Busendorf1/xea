import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashWalletPinAsync } from "@/lib/security/piiCrypto";

const root = process.cwd();
const TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
) {
  const absPath = path.join(root, relPath);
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

function makeJsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorRes(error: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonRes({ error, ...(extra || {}) }, status);
}

function installDenoEnv(env: Record<string, string | undefined>) {
  (globalThis as Record<string, unknown>).Deno = {
    env: { get: (k: string) => env[k] },
  };
}

describe("Step 9A — Edge fail-closed mutexes", () => {
  const origFetch = globalThis.fetch;
  const origDeno = (globalThis as Record<string, unknown>).Deno;

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
    vi.unstubAllEnvs();
  });

  it("Edge walletHandlers fails closed (503) on handleTransfer and handleWalletPay when Upstash env vars are missing or pipeline errors", async () => {
    const sb = {
      rpc: vi.fn(),
      from: vi.fn((table: string) => {
        let eqEmail = "";
        const c: any = {
          select: vi.fn(() => c),
          eq: vi.fn((col: string, val: unknown) => {
            if (col === "email") eqEmail = String(val || "").toLowerCase();
            return c;
          }),
          limit: vi.fn(() => c),
          maybeSingle: vi.fn(async () => {
            if (table === "deactivated_users") return { data: null, error: null };
            if (table === "users") {
              if (eqEmail === "bob@paayh.com") {
                return {
                  data: {
                    id: "u2",
                    email: "bob@paayh.com",
                    username: "bob",
                    ad_account_status: "active",
                    suspended_until: null,
                    security_hold_until: null,
                  },
                  error: null,
                };
              }
              return {
                data: {
                  id: "u1",
                  email: "alice@paayh.com",
                  username: "alice",
                  balance: 10000,
                  ad_account_status: "active",
                  suspended_until: null,
                  security_hold_until: null,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        };
        return c;
      }),
    };

    const upstashPipeline = vi.fn(async () => null);
    const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
      env: {}, // UPSTASH_REDIS_REST_URL / TOKEN intentionally unset
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: makeErrorRes,
          isAdminEmail: () => false,
          jsonResponse: makeJsonRes,
        },
        "../_shared/crypto.ts": { decryptSensitiveFieldEdge: vi.fn() },
        "../_shared/paymentActivation.ts": {
          activatePaidResource: vi.fn(),
          deductWalletAtomic: vi.fn(),
          refundWalletAtomic: vi.fn(),
          validatePayableResource: vi.fn(),
        },
        "../_shared/walletPin.ts": {
          verifyTransactionPinEdge: vi.fn(async () => ({ valid: true, statusCode: 200 })),
        },
        "../_shared/rateLimit.ts": { upstashPipeline },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
          checkEdgeTransferVelocityAndRecipients: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          recordEdgeTransferRecipient: vi.fn(async () => {}),
        },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: vi.fn(async () => "u1") },
      },
    });

    const handleTransfer = walletMod.handleTransfer as (
      s: unknown,
      e: string,
      b: Record<string, unknown>
    ) => Promise<Response>;
    const handleWalletPay = walletMod.handleWalletPay as (
      s: unknown,
      e: string,
      b: Record<string, unknown>
    ) => Promise<Response>;

    // 1. upstashPipeline returns null (as real rateLimit.ts does when env vars are unset)
    const trfRes = await handleTransfer(sb, "alice@paayh.com", {
      recipientEmail: "alice@paayh.com".replace("alice", "bob"),
      amount: 100,
      pin: "4829",
    });
    expect(trfRes.status).toBe(503);
    expect(sb.rpc).not.toHaveBeenCalled();

    const wpRes = await handleWalletPay(sb, "alice@paayh.com", {
      type: "publish_ad",
      amount: 1000,
      pin: "4829",
      metadata: { adId: "ad-1" },
    });
    expect(wpRes.status).toBe(503);

    // 2. upstashPipeline returns error entry -> still 503
    upstashPipeline.mockResolvedValueOnce([{ error: "ERR down" }] as any);
    const wpErrRes = await handleWalletPay(sb, "alice@paayh.com", {
      type: "publish_ad",
      amount: 1000,
      pin: "4829",
      metadata: { adId: "ad-1" },
    });
    expect(wpErrRes.status).toBe(503);

    // 3. empty / malformed pipeline responses -> still 503 (never 409)
    upstashPipeline.mockResolvedValueOnce([] as any);
    const wpEmptyRes = await handleWalletPay(sb, "alice@paayh.com", {
      type: "publish_ad",
      amount: 1000,
      pin: "4829",
      metadata: { adId: "ad-1" },
    });
    expect(wpEmptyRes.status).toBe(503);

    upstashPipeline.mockResolvedValueOnce([{ result: "UNEXPECTED" }] as any);
    const wpMalformedRes = await handleWalletPay(sb, "alice@paayh.com", {
      type: "publish_ad",
      amount: 1000,
      pin: "4829",
      metadata: { adId: "ad-1" },
    });
    expect(wpMalformedRes.status).toBe(503);

    // 4. lock already held -> 409
    upstashPipeline.mockResolvedValueOnce([{ result: null }] as any);
    const wpHeldRes = await handleWalletPay(sb, "alice@paayh.com", {
      type: "publish_ad",
      amount: 1000,
      pin: "4829",
      metadata: { adId: "ad-1" },
    });
    expect(wpHeldRes.status).toBe(409);
  });

  it("Edge _shared/walletPin.ts acquirePinVerifyLockEdge fails closed (503 PIN_SERVICE_UNAVAILABLE) when Upstash env vars are missing", async () => {
    vi.stubEnv("PII_ENCRYPTION_KEY", TEST_MASTER_KEY);
    const email = "pin-no-env@paayh.com";
    const storedPinHash = await hashWalletPinAsync("4829", email);
    const sb = {
      rpc: vi.fn(async () => ({ data: { is_locked: false, failed_attempts: 0 }, error: null })),
      from: vi.fn(() => {
        const c: any = {
          select: vi.fn(() => c),
          eq: vi.fn(() => c),
          maybeSingle: vi.fn(async () => ({
            data: {
              wallet_pin_hash: storedPinHash,
              passphrase: null,
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          })),
        };
        return c;
      }),
    };

    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: "",
      UPSTASH_REDIS_REST_TOKEN: "",
    });
    const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeShared = await import(/* @vite-ignore */ edgeSharedPath);

    const missingUrlRes = await edgeShared.verifyTransactionPinEdge(sb, email, "4829");
    expect(missingUrlRes.valid).toBe(false);
    expect(missingUrlRes.statusCode).toBe(503);
    expect(missingUrlRes.code).toBe("PIN_SERVICE_UNAVAILABLE");

    // Token missing also fails closed
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "",
    });
    const missingTokRes = await edgeShared.verifyTransactionPinEdge(sb, email, "4829");
    expect(missingTokRes.valid).toBe(false);
    expect(missingTokRes.statusCode).toBe(503);
    expect(missingTokRes.code).toBe("PIN_SERVICE_UNAVAILABLE");

    // With env vars configured and Upstash returning OK, succeeds
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "mock-token",
    });
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      return new Response(
        JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : null }))),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const okRes = await edgeShared.verifyTransactionPinEdge(sb, email, "4829");
    expect(okRes.valid).toBe(true);
    expect(okRes.statusCode).toBe(200);

    // Malformed non-OK/non-null SET result -> 503 PIN_SERVICE_UNAVAILABLE (not 429)
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      return new Response(
        JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "UNEXPECTED" : null }))),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const malformedPinRes = await edgeShared.verifyTransactionPinEdge(sb, email, "4829");
    expect(malformedPinRes.valid).toBe(false);
    expect(malformedPinRes.statusCode).toBe(503);
    expect(malformedPinRes.code).toBe("PIN_SERVICE_UNAVAILABLE");

    // Held lock ({ result: null }) -> 429 PIN_CHECK_IN_PROGRESS
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      return new Response(
        JSON.stringify(cmds.map(() => ({ result: null }))),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const heldPinRes = await edgeShared.verifyTransactionPinEdge(sb, email, "4829");
    expect(heldPinRes.valid).toBe(false);
    expect(heldPinRes.statusCode).toBe(429);
    expect(heldPinRes.code).toBe("PIN_CHECK_IN_PROGRESS");
  });
});

describe("Step 9A — Web wallet-pay idempotency payload hash & Redis-down fail-closed", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function setupWalletPay(opts: {
    redisReady: boolean;
    redisSetThrows?: boolean;
  }) {
    const store = new Map<string, string>();
    const spendSpy = vi.fn(async () => ({ success: true, alreadyProcessed: false, newBalance: 9000 }));
    const redisMock = {
      store,
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: any[]) => {
        if (k.startsWith("idempotency:wallet_pay:") && opts.redisSetThrows) {
          throw new Error("redis write timeout");
        }
        if (args.includes("NX") && store.has(k)) return null;
        store.set(k, String(v));
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let count = 0;
        for (const k of keys) {
          if (store.delete(k)) count++;
        }
        return count;
      }),
      incr: vi.fn(async () => 1),
      eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
      isAdminEmail: () => false,
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: redisMock,
      isRedisReady: () => opts.redisReady,
    }));
    vi.doMock("@/lib/security/securityHoldHelper", () => ({
      resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      verifyTransactionPin: vi.fn(async () => ({ valid: true, statusCode: 200 })),
      resolveStoredWalletPinHash: () => "pin:v2:abc",
    }));
    vi.doMock("@/lib/ads/pricingEnforcement", () => ({
      validateAndComputeAdPricing: vi.fn(async (_db: unknown, input: any) => ({
        ok: true,
        adCategory: input.adType || "individual",
        impressionsCount: Number(input.impressions || 100),
        canonicalRateNgn: 10,
        canonicalTotalCostNgn: Number(input.clientTotalCost || 1000),
        isBidded: false,
      })),
    }));
    vi.doMock("@/lib/payment/walletPayActivations", () => ({
      checkWalletAdCapacity: vi.fn(async () => null),
      evaluateHighlightWalletCost: vi.fn(() => ({ ok: true, expectedCost: 1000, dailyRateNgn: 1000 })),
      executeWalletActivation: vi.fn(async () => null),
      isApprovalValidWithin72Hours: () => ({ valid: true }),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      spendWalletBalanceAtomic: spendSpy,
      refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn(async () => "u-alice"),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            insert: vi.fn(async () => ({ error: null })),
            update: vi.fn(() => c),
            maybeSingle: vi.fn(async () => {
              if (table === "users") {
                return {
                  data: {
                    id: "u-alice",
                    balance: 10000,
                    wallet_pin_hash: "pin:v2:abc",
                    country: "NG",
                    ad_account_status: "active",
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          };
          return c;
        }),
      },
    }));

    const { POST } = await import("@/app/api/payments/wallet-pay/route");
    return { POST, redisMock, spendSpy };
  }

  function makeReq(body: Record<string, unknown>, idemKey: string) {
    return new NextRequest("https://paayh.com/api/payments/wallet-pay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-idempotency-key": idemKey,
      },
      body: JSON.stringify(body),
    });
  }

  it("rejects reusing the same x-idempotency-key when target adId, impressions, campaignDays, or currency changes", async () => {
    const { POST, spendSpy } = await setupWalletPay({ redisReady: true });
    const key = "wp-bind-key-001";

    const first = await POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          currency: "NGN",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 },
          },
        },
        key
      )
    );
    expect(first.status).toBe(200);
    expect(spendSpy).toHaveBeenCalledTimes(1);

    // Different adData.id with identical amount & type -> 409 hash conflict
    const diffAd = await POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          currency: "NGN",
          metadata: {
            adData: { id: "ad-B", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 },
          },
        },
        key
      )
    );
    expect(diffAd.status).toBe(409);
    expect((await diffAd.json()).error).toContain("different payment parameters");

    // Different impressions
    const diffImp = await POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          currency: "NGN",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 200, costPerImpression: 10, campaignDays: 1 },
          },
        },
        key
      )
    );
    expect(diffImp.status).toBe(409);

    // Different campaignDays
    const diffDays = await POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          currency: "NGN",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 7 },
          },
        },
        key
      )
    );
    expect(diffDays.status).toBe(409);

    // Different currency
    const diffCurrency = await POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          currency: "USD",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 },
          },
        },
        key
      )
    );
    expect(diffCurrency.status).toBe(409);
    expect(spendSpy).toHaveBeenCalledTimes(1);
  });

  it("returns 503 instead of bypassing hash check when explicit idempotency key is provided during Redis outage or error", async () => {
    // 1. Redis not ready (even outside prod)
    const down = await setupWalletPay({ redisReady: false });
    const downRes = await down.POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 },
          },
        },
        "wp-redis-down-1"
      )
    );
    expect(downRes.status).toBe(503);
    expect(down.spendSpy).not.toHaveBeenCalled();

    // 2. Redis ready but idempotency SET throws
    vi.resetModules();
    const errEnv = await setupWalletPay({ redisReady: true, redisSetThrows: true });
    const errRes = await errEnv.POST(
      makeReq(
        {
          type: "ad",
          amount: 1000,
          pin: "4829",
          metadata: {
            adData: { id: "ad-A", adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 },
          },
        },
        "wp-redis-err-1"
      )
    );
    expect(errRes.status).toBe(503);
    expect(errEnv.spendSpy).not.toHaveBeenCalled();
  });
});

describe("Step 9A — discrepancyAuditor live delta & fail-closed RPC handling", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("wires recordLiveTransferDelta in transfer route and fails closed on RPC error, null response, and DEGRADED status", async () => {
    const transferSrc = fs.readFileSync(path.join(root, "app/api/payments/transfer/route.ts"), "utf8");
    expect(transferSrc).toContain("await recordLiveTransferDelta(amountKobo)");

    const store = new Map<string, string>();
    const redisMock = {
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return "OK";
      }),
      del: vi.fn(async () => 1),
      eval: vi.fn(async () => 0),
      multi: vi.fn(() => {
        const ops: Array<() => void> = [];
        const m = {
          incrby: (k: string, amt: number) => {
            ops.push(() => store.set(k, String(BigInt(store.get(k) || "0") + BigInt(amt))));
            return m;
          },
          exec: async () => {
            ops.forEach((fn) => fn());
            return [[new Error("partial_warn"), null]];
          },
        };
        return m;
      }),
    };
    const rpcMock = vi.fn();
    const controlsUpsert = vi.fn(async () => ({ error: null }));

    vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          if (table === "system_controls") return { upsert: controlsUpsert };
          return { insert: vi.fn(async () => ({ error: null })) };
        }),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/adminRbac", () => ({ isProtectedAdminAccount: vi.fn(async () => false) }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn(async () => {}) }));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const {
      recordLiveTransferDelta,
      runAutomatedDiscrepancyCheck,
      REDIS_AUDIT_DEBITS_KEY,
      REDIS_AUDIT_CREDITS_KEY,
    } = await import("@/lib/security/discrepancyAuditor");

    await expect(recordLiveTransferDelta(5000)).resolves.toBeUndefined();
    expect(store.get(REDIS_AUDIT_DEBITS_KEY)).toBe("5000");
    expect(store.get(REDIS_AUDIT_CREDITS_KEY)).toBe("5000");
    expect(warnSpy).toHaveBeenCalled();

    // 1. RPC error -> healthy: false, status: "DEGRADED", circuit breaker NOT falsely tripped
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "pg timeout" } });
    const rpcErrRes = await runAutomatedDiscrepancyCheck();
    expect(rpcErrRes).toMatchObject({
      healthy: false,
      status: "DEGRADED",
      reconciliationError: "pg timeout",
      circuitBreakerTripped: false,
      varianceNaira: 0,
    });
    expect(controlsUpsert).not.toHaveBeenCalled();

    // 2. Empty RPC payload -> DEGRADED
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const emptyRes = await runAutomatedDiscrepancyCheck();
    expect(emptyRes.healthy).toBe(false);
    expect(emptyRes.status).toBe("DEGRADED");

    // 3. status: "DEGRADED" with spurious variance -> DEGRADED, no breaker trip
    rpcMock.mockResolvedValueOnce({
      data: { status: "DEGRADED", error: "lock_busy", variance_naira: 999 },
      error: null,
    });
    const degradedRes = await runAutomatedDiscrepancyCheck();
    expect(degradedRes).toMatchObject({
      healthy: false,
      status: "DEGRADED",
      reconciliationError: "lock_busy",
      circuitBreakerTripped: false,
      varianceNaira: 0,
    });
    expect(controlsUpsert).not.toHaveBeenCalled();

    // 4. Real Redis delta variance STILL trips circuit breaker even when RPC errors
    store.set(REDIS_AUDIT_DEBITS_KEY, "10000");
    store.set(REDIS_AUDIT_CREDITS_KEY, "5000");
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "pg unavailable" } });
    const combinedRes = await runAutomatedDiscrepancyCheck();
    expect(combinedRes).toMatchObject({
      healthy: false,
      status: "DEGRADED",
      reconciliationError: "pg unavailable",
      circuitBreakerTripped: true,
      varianceNaira: 50,
    });
    expect(controlsUpsert).toHaveBeenCalledTimes(1);

    // 5. Malformed / case-variant DEGRADED / missing or non-finite variance / FLAGGED-without-variance fail closed
    store.set(REDIS_AUDIT_DEBITS_KEY, "5000");
    store.set(REDIS_AUDIT_CREDITS_KEY, "5000");
    const malformedCases: Array<unknown> = [
      "not-an-object",
      { status: "degraded", error: "lock_busy", variance_naira: 0 },
      { error: "db_down", variance_naira: 0 },
      { status: "HEALTHY" },
      { status: "HEALTHY", variance_naira: "NaN" },
      { status: "HEALTHY", variance_naira: 0, extended_variance_naira: "abc" },
      { status: "FLAGGED", variance_naira: 0, extended_has_anomalies: false, extended_alerts: [] },
    ];
    for (const payload of malformedCases) {
      rpcMock.mockResolvedValueOnce({ data: payload, error: null });
      const r = await runAutomatedDiscrepancyCheck();
      expect(r.healthy).toBe(false);
      expect(r.status).toBe("DEGRADED");
    }
    expect(controlsUpsert).toHaveBeenCalledTimes(1);

    // 6. Invalid Redis live delta also returns status: "DEGRADED"
    store.set(REDIS_AUDIT_DEBITS_KEY, "corrupt");
    const badRedisRes = await runAutomatedDiscrepancyCheck();
    expect(badRedisRes.healthy).toBe(false);
    expect(badRedisRes.status).toBe("DEGRADED");
    errSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe("Step 9A — adminPayoutHelpers mergeFreshPaymentMetadata", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("preserves concurrent refunded_at, needs_reconciliation, and security_status in runPreDispatchSecurityGateForPayment", async () => {
    const updatedPayloads: any[] = [];
    vi.doMock("@/lib/security/ledgerSeal", () => ({
      verifyWithdrawalLedgerSeal: vi.fn(async () => ({ valid: false, reason: "bad seal" })),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      evaluateWithdrawalSecurityGate: vi.fn(),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      restoreSingleExpiredWithdrawal: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  metadata: {
                    refunded_at: "2026-12-27T12:00:00.000Z",
                    needs_reconciliation: true,
                    concurrent_note: "preserve-me",
                  },
                },
                error: null,
              }),
            }),
          }),
          update: (payload: any) => {
            updatedPayloads.push(payload);
            return { eq: async () => ({ error: null }) };
          },
        }),
      },
    }));

    const { mergeFreshPaymentMetadata, runPreDispatchSecurityGateForPayment } = await import(
      "@/lib/admin/adminPayoutHelpers"
    );

    const directMerge = await mergeFreshPaymentMetadata(
      { id: "p1" },
      { stale: true },
      { security_status: undefined }
    );
    expect(directMerge.refunded_at).toBe("2026-12-27T12:00:00.000Z");
    expect(directMerge.needs_reconciliation).toBe(true);

    const gateRes = await runPreDispatchSecurityGateForPayment(
      {
        id: "p1",
        reference: "wdr_merge_1",
        user_email: "alice@paayh.com",
        amount: 5000,
        status: "queued",
        metadata: {
          bankCode: "011",
          accountNumber: "0123456789",
          accountName: "Alice",
        },
      },
      "admin_single",
      "admin@paayh.com",
      { skipAutoRestore: true }
    );

    expect(gateRes.outcome).toBe("blocked");
    expect(updatedPayloads[0].metadata).toMatchObject({
      security_status: "ledger_mismatch",
      refunded_at: "2026-12-27T12:00:00.000Z",
      needs_reconciliation: true,
      concurrent_note: "preserve-me",
    });
  });

  it("preserves Step 9A reconciliation fields over undefined patch entries and surfaces outOfOrderSuccessAfterRefund in verifyKoraPayoutBeforeDispatch & handleReconcileSinglePayout", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const auditSpy = vi.fn(async () => {});
    const settleMock = vi.fn(async () => ({
      success: true,
      alreadySettled: true,
      outOfOrderSuccessAfterRefund: true,
      needsReconciliation: true,
      status: "failed",
    }));

    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleMock,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => true,
        verifyPayout: vi.fn(async () => ({ status: "success", fee: 50, reference: "kora_ref_1" })),
        invalidateBalanceCache: vi.fn(async () => {}),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        eval: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
      scanDeletePattern: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: auditSpy,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => {
            const c: any = {
              eq: () => c,
              maybeSingle: async () => ({
                data: {
                  id: "p_ooo",
                  reference: "wdr_reconcile_ooo",
                  type: "withdrawal",
                  status: "failed",
                  amount: 5000,
                  user_email: "alice@paayh.com",
                  metadata: {
                    refunded_at: "2026-12-27T10:00:00.000Z",
                    out_of_order_success_after_refund: true,
                    out_of_order_success_detected_at: "2026-12-27T11:00:00.000Z",
                    reconciliation_reason: "prior alert",
                    pending_user_ledger_reconciliation: true,
                    cas_exhausted_at: "2026-12-27T10:05:00.000Z",
                  },
                },
                error: null,
              }),
            };
            return c;
          },
        }),
      },
    }));

    const { mergeFreshPaymentMetadata, verifyKoraPayoutBeforeDispatch } = await import(
      "@/lib/admin/adminPayoutHelpers"
    );
    const merged = await mergeFreshPaymentMetadata(
      { id: "p_ooo" },
      {},
      {
        out_of_order_success_after_refund: undefined,
        out_of_order_success_detected_at: undefined,
        reconciliation_reason: undefined,
        pending_user_ledger_reconciliation: undefined,
        cas_exhausted_at: undefined,
        cleared_note: null,
      }
    );
    expect(merged).toMatchObject({
      out_of_order_success_after_refund: true,
      out_of_order_success_detected_at: "2026-12-27T11:00:00.000Z",
      reconciliation_reason: "prior alert",
      pending_user_ledger_reconciliation: true,
      cas_exhausted_at: "2026-12-27T10:05:00.000Z",
      cleared_note: null,
    });

    const vRes = await verifyKoraPayoutBeforeDispatch(
      { id: "p_ooo", reference: "wdr_reconcile_ooo", metadata: {} },
      "admin@paayh.com",
      "admin_reconcile_single",
      true
    );
    expect(vRes).toEqual({
      outcome: "already_settled",
      status: "failed",
      priorStatus: "failed",
      outOfOrderSuccessAfterRefund: true,
      needsReconciliation: true,
    });

    const { handleReconcileSinglePayout } = await import("@/lib/admin/adminPayoutControlActions");
    const recRes = await handleReconcileSinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "wdr_reconcile_ooo",
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(recRes.status).toBe(409);
    const recJson = await recRes.json();
    expect(recJson.success).toBe(false);
    expect(recJson.outOfOrderSuccessAfterRefund).toBe(true);
    expect(recJson.needsReconciliation).toBe(true);
    expect(recJson.message).not.toContain("marked Completed");
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: "admin_payout_out_of_order_success_flagged" })
    );

    // Non-success settleWithdrawalByReference on remote "success" returns ambiguous_verify_error
    settleMock.mockResolvedValueOnce({
      success: false,
      alreadySettled: false,
      status: "rpc_error",
      error: "db down",
    } as any);
    const errVRes = await verifyKoraPayoutBeforeDispatch(
      { id: "p_ooo", reference: "wdr_reconcile_ooo", metadata: {} },
      "admin@paayh.com",
      "admin_reconcile_single",
      true
    );
    expect(errVRes).toEqual({ outcome: "ambiguous_verify_error", message: "db down" });
    errSpy.mockRestore();
  });
});

describe("Step 9A — payoutSettlementService fee durability, 42P01 fail-closed & out-of-order alerts", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.doUnmock("@/lib/services/payoutSettlementService");
    vi.doUnmock("@/lib/payment/platformFeeService");
    vi.doUnmock("@/lib/security/securitySignals");
    vi.doUnmock("@/lib/payment/paymentLookup");
    vi.doUnmock("@/lib/payment/kora");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/notifications/notificationCache");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function setupBaseMocks() {
    const signalSpy = vi.fn(async () => {});
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn(async () => 1), del: vi.fn(async () => 1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: signalSpy,
    }));
    return { signalSpy };
  }

  it("awaits recordPaayhPlatformFee and emits structured error + signal when recording returns recorded=false", async () => {
    const { signalSpy } = setupBaseMocks();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const feeSpy = vi.fn(async () => ({ recorded: false, duplicate: false, feeAmountNgn: 10 }));

    vi.doMock("@/lib/payment/platformFeeService", () => ({
      recordPaayhPlatformFee: feeSpy,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            already_settled: false,
            status: "success",
            user_email: "alice@paayh.com",
            gross_amount: 5000,
          },
          error: null,
        })),
        from: vi.fn(() => ({ insert: vi.fn(async () => ({ error: null })) })),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_fee_fail", "success", "ok");
    expect(res.success).toBe(true);
    expect(feeSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("withdrawal_platform_fee_record_failed"));
    expect(signalSpy).toHaveBeenCalledWith(
      "ledger_variance_alert",
      expect.objectContaining({ detail: expect.stringContaining("wdr_fee_fail") })
    );

    // Numeric string kora_fee is parsed and forwarded cleanly
    await settleWithdrawalByReference("wdr_fee_str", "success", "ok", { kora_fee: "75.5" });
    expect(feeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ reference: "wdr_fee_str", koraFeeNgn: 75.5 })
    );
    errSpy.mockRestore();
  });

  it("fails closed on wallet_atomic_ops 42P01 in production instead of unguarded refund", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setupBaseMocks();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const paymentUpdates: any[] = [];
    const userUpdateSpy = vi.fn();

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        })),
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_42p01",
                        user_email: "alice@paayh.com",
                        amount: 4000,
                        status: "processing",
                        metadata: {},
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return {
                  eq: () => ({
                    in: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: "pay_42p01" }, error: null }),
                      }),
                    }),
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "wallet_atomic_ops") {
            return {
              insert: async () => ({ error: { code: "42P01", message: "relation wallet_atomic_ops does not exist" } }),
            };
          }
          if (table === "users") {
            return { update: userUpdateSpy };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_42p01", "failed", "bank_err");
    expect(res.success).toBe(false);
    expect(res.status).toBe("needs_reconciliation");
    expect(userUpdateSpy).not.toHaveBeenCalled();
    expect(paymentUpdates[1]).toMatchObject({
      status: "processing",
      metadata: expect.objectContaining({ needs_reconciliation: true }),
    });
    errSpy.mockRestore();
  });

  it("alerts loudly on RPC out_of_order_success_after_refund and in JS fallback persists metadata + recon log", async () => {
    const { signalSpy } = setupBaseMocks();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            already_settled: true,
            out_of_order_success_after_refund: true,
            needs_reconciliation: true,
            status: "failed",
            user_email: "alice@paayh.com",
            gross_amount: 7500,
          },
          error: null,
        })),
        from: vi.fn(() => ({ insert: vi.fn(async () => ({ error: null })) })),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const rpcRes = await settleWithdrawalByReference("wdr_ooo_rpc", "success", "late_webhook");
    expect(rpcRes.outOfOrderSuccessAfterRefund).toBe(true);
    expect(rpcRes.needsReconciliation).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("withdrawal_out_of_order_success_after_refund"));
    expect(signalSpy).toHaveBeenCalled();

    // Verify JS fallback path too
    vi.resetModules();
    const { signalSpy: fbSignalSpy } = setupBaseMocks();
    const reconInserts: any[] = [];
    const paymentUpdates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        })),
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_ooo_fb",
                        user_email: "bob@paayh.com",
                        amount: 3200,
                        status: "failed",
                        metadata: { refunded_at: "2026-12-27T10:00:00.000Z" },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return { eq: async () => ({ error: null }) };
              },
            };
          }
          if (table === "system_reconciliation_logs") {
            return {
              insert: async (row: any) => {
                reconInserts.push(row);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference: settleFb } = await import("@/lib/services/payoutSettlementService");
    const fbRes = await settleFb("wdr_ooo_fb", "success", "late_kora_ok");
    expect(fbRes.outOfOrderSuccessAfterRefund).toBe(true);
    expect(fbRes.needsReconciliation).toBe(true);
    expect(paymentUpdates[0].metadata.out_of_order_success_after_refund).toBe(true);
    expect(paymentUpdates[0].metadata.needs_reconciliation).toBe(true);
    expect(reconInserts[0]).toMatchObject({ status: "FLAGGED", variance_kobo: 320000 });
    expect(fbSignalSpy).toHaveBeenCalled();

    // Retry-aware JS fallback: succeeded retry with stale attempt-1 refunded_at does NOT false-alert,
    // while refunded retry (retry_refunded_at set) DOES alert and preserves refund markers + logs DB write errors.
    vi.resetModules();
    const { signalSpy: retrySignalSpy } = setupBaseMocks();
    let currentRow: any = {
      id: "pay_retry_ok",
      user_email: "bob@paayh.com",
      amount: 3200,
      status: "success",
      metadata: {
        retry_deduct_reference: "wdr_r2",
        refunded_at: "2026-12-27T09:00:00.000Z",
        auto_restored_24h: true,
      },
    };
    const retryUpdates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        })),
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: currentRow, error: null }) }) }) }),
              update: (payload: any) => {
                retryUpdates.push(payload);
                return { eq: async () => ({ error: { message: "update_failed" } }) };
              },
            };
          }
          if (table === "system_reconciliation_logs") {
            return { insert: async () => ({ error: { message: "recon_insert_failed" } }) };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference: settleRetryFb } = await import("@/lib/services/payoutSettlementService");
    const benignRetryRes = await settleRetryFb("wdr_retry_ok", "success", "dup_webhook");
    expect(benignRetryRes.outOfOrderSuccessAfterRefund).toBeUndefined();
    expect(retryUpdates).toHaveLength(0);
    expect(retrySignalSpy).not.toHaveBeenCalled();

    currentRow = {
      id: "pay_retry_refunded",
      user_email: "bob@paayh.com",
      amount: 3200,
      status: "success",
      metadata: {
        retry_deduct_reference: "wdr_r2",
        refunded_at: "2026-12-27T09:00:00.000Z",
        retry_refunded_at: "2026-12-27T10:30:00.000Z",
      },
    };
    const refundedRetryRes = await settleRetryFb("wdr_retry_ref", "success", "late_webhook", {
      refunded_at: null,
      retry_refunded_at: null,
    });
    expect(refundedRetryRes.outOfOrderSuccessAfterRefund).toBe(true);
    expect(retryUpdates[0].metadata.refunded_at).toBe("2026-12-27T09:00:00.000Z");
    expect(retryUpdates[0].metadata.retry_refunded_at).toBe("2026-12-27T10:30:00.000Z");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("withdrawal_ooo_metadata_persist_failed"));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("withdrawal_ooo_recon_log_insert_failed"));
    expect(retrySignalSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("verify route returns non-success reconciliation warning when outOfOrderSuccessAfterRefund is true", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        verifyPayout: vi.fn(async () => ({ status: "success", fee: 50 })),
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(async () => ({
        success: true,
        alreadySettled: true,
        outOfOrderSuccessAfterRefund: true,
        needsReconciliation: true,
        status: "failed",
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  reference: "wdr_v_ooo",
                  user_email: "alice@paayh.com",
                  type: "withdrawal",
                  status: "processing",
                  amount: 5000,
                },
                error: null,
              }),
            }),
          }),
        })),
      },
    }));
    vi.doMock("@/lib/payment/paymentLookup", () => ({
      findPaymentByAnyReference: vi.fn(async () => ({
        data: {
          reference: "wdr_v_ooo",
          user_email: "alice@paayh.com",
          type: "withdrawal",
          status: "processing",
          amount: 5000,
        },
        error: null,
      })),
    }));

    const { GET } = await import("@/app/api/payments/verify/route");
    const req = new NextRequest("https://paayh.com/api/payments/verify?reference=wdr_v_ooo");
    const res = await GET(req);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.outOfOrderSuccessAfterRefund).toBe(true);
    expect(json.needsReconciliation).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("verify_route_out_of_order_success_after_refund"));
    errSpy.mockRestore();
  });

  it("kora-webhook logs critical alert without throwing on outOfOrderSuccessAfterRefund", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "test-kora-secret-key-12345";
    vi.stubEnv("KORA_SECRET_KEY", secret);
    const payload = {
      event: "transfer.success",
      data: { reference: "wdr_wh_ooo", status: "success", currency: "NGN", amount: 4950, fee: 50 },
    };
    const sig = crypto
      .createHmac("sha256", secret)
      .update(JSON.stringify(payload.data))
      .digest("hex");

    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        verifyPayout: vi.fn(async () => ({
          status: "success",
          currency: "NGN",
          amount: 4950,
          fee: 50,
        })),
      },
    }));
    vi.doMock("@/lib/payment/paymentLookup", () => ({
      findPaymentByAnyReference: vi.fn(async () => ({
        data: {
          reference: "wdr_wh_ooo",
          type: "withdrawal",
          status: "failed",
          user_email: "alice@paayh.com",
          amount: 5000,
          metadata: { net_amount: 4950, refunded_at: "2026-12-27T10:00:00.000Z" },
        },
        error: null,
      })),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(async () => ({
        success: true,
        alreadySettled: true,
        outOfOrderSuccessAfterRefund: true,
        needsReconciliation: true,
        status: "failed",
      })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        eval: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
      isRedisQuotaExceeded: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ insert: vi.fn(async () => ({ error: null })) })) },
    }));

    const { POST } = await import("@/app/api/payments/kora-webhook/route");
    const req = new NextRequest("https://paayh.com/api/payments/kora-webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-korapay-signature": sig,
      },
      body: JSON.stringify(payload),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("kora_webhook_out_of_order_success_after_refund"));
    errSpy.mockRestore();
  });
});

describe("Step 9A — SQL migration contracts", () => {
  it("20261227180000_settle_withdrawal_alert_step9a.sql preserves atomic lock order & grants and adds out-of-order alert", () => {
    const sql = fs.readFileSync(
      path.join(root, "supabase/migrations/20261227180000_settle_withdrawal_alert_step9a.sql"),
      "utf8"
    );
    expect(sql).toMatch(/BEGIN;/i);
    expect(sql).toMatch(/COMMIT;/i);
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.settle_withdrawal_atomic(");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toContain("SET statement_timeout = '10s'");
    expect(sql).toContain("SET lock_timeout = '2s'");
    expect(sql).toContain("out_of_order_success_after_refund");
    expect(sql).toContain("needs_reconciliation");
    expect(sql).toContain("to_regclass('public.system_reconciliation_logs')");
    expect(sql).toContain("INSERT INTO public.system_reconciliation_logs");
    expect(sql).toContain("NOT v_already_flagged_ooo");
    expect(sql).toContain("jsonb_typeof(v_payment.metadata) = 'object'");
    expect(sql).toContain("v_existing_retry_refunded_at IS NOT NULL");
    expect(sql).toContain("v_retry_deduct_ref IS NULL");
    expect(sql).toContain("INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)");
    expect(sql).toContain("ON CONFLICT (op_reference, op_type) DO NOTHING");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) TO service_role;"
    );
    const lockPaymentIdx = sql.indexOf("FROM public.payments");
    const lockUserIdx = sql.indexOf("FROM public.users");
    const insertOpIdx = sql.indexOf("INSERT INTO public.wallet_atomic_ops");
    expect(lockPaymentIdx).toBeGreaterThan(-1);
    expect(lockUserIdx).toBeGreaterThan(lockPaymentIdx);
    expect(insertOpIdx).toBeGreaterThan(lockUserIdx);
  });

  it("20261227180100_payments_idempotency_key_index_step9a.sql is standalone non-transactional CONCURRENTLY index", () => {
    const sql = fs.readFileSync(
      path.join(root, "supabase/migrations/20261227180100_payments_idempotency_key_index_step9a.sql"),
      "utf8"
    );
    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_idempotency_key"
    );
    expect(sql).toContain("ON public.payments ((metadata->>'idempotency_key'))");
    expect(sql).toContain("WHERE metadata->>'idempotency_key' IS NOT NULL;");
  });
});
