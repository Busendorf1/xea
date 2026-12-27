import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIG_ENV = { ...process.env };
const root = process.cwd();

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

function makeChain(result: { data?: any; error?: any } = { data: null, error: null }) {
  const chain: any = {
    select: vi.fn(() => chain),
    insert: vi.fn(() => chain),
    update: vi.fn(() => chain),
    upsert: vi.fn(() => chain),
    delete: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    ilike: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
    single: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function makeRedisMock() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: any[]) => {
      if (args.includes("NX") && store.has(k)) return null;
      store.set(k, String(v));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let c = 0;
      for (const k of keys) {
        if (store.delete(k)) c++;
      }
      return c;
    }),
    incr: vi.fn(async (k: string) => {
      const next = Number(store.get(k) ?? "0") + 1;
      store.set(k, String(next));
      return next;
    }),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
      if (store.get(key) === token) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
  };
}

function makeWalletPayRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest("https://paayh.com/api/payments/wallet-pay", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("Step 1 (P0-1, P0-2, P0-3) — wallet-pay mint/replay fix, RPC-only fail-closed & refund_wallet_atomic hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...ORIG_ENV };
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe("P0-1: Web /api/payments/wallet-pay user-scoped ref, already_processed & conflict handling", () => {
    async function setupWalletPayEnv(opts: {
      authEmail: string;
      spendResult: any;
      refundResult?: any;
      paymentInsertError?: any;
    }) {
      const redis = makeRedisMock();
      const spendSpy = vi.fn().mockResolvedValue(opts.spendResult);
      const refundSpy = vi
        .fn()
        .mockResolvedValue(opts.refundResult ?? { success: true, alreadyProcessed: false });
      const paymentInserts: any[] = [];
      const paymentUpdates: any[] = [];
      const activationSpy = vi.fn().mockResolvedValue(null);

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(opts.authEmail),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: vi.fn().mockReturnValue(true),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/security/securityHoldHelper", () => ({
        resolveActiveSecurityHold: vi.fn().mockResolvedValue({ active: false }),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        resolveStoredWalletPinHash: vi.fn().mockReturnValue("pin:v2:valid"),
        verifyTransactionPin: vi.fn().mockResolvedValue({ valid: true }),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn().mockResolvedValue("11111111-1111-4111-8111-111111111111"),
      }));
      vi.doMock("@/lib/ads/pricingEnforcement", () => ({
        validateAndComputeAdPricing: vi.fn().mockResolvedValue({
          ok: true,
          adCategory: "individual",
          impressionsCount: 100,
          isBidded: false,
          canonicalRateNgn: 10,
          canonicalTotalCostNgn: 1000,
        }),
      }));
      vi.doMock("@/lib/payment/walletPayActivations", () => ({
        checkWalletAdCapacity: vi.fn().mockResolvedValue(null),
        evaluateHighlightWalletCost: vi.fn(),
        executeWalletActivation: activationSpy,
        isApprovalValidWithin72Hours: vi.fn().mockReturnValue({ valid: true }),
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: spendSpy,
        refundWalletDeductionAtomic: refundSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "users") {
              return makeChain({
                data: {
                  id: "11111111-1111-4111-8111-111111111111",
                  balance: 50000,
                  country: "Nigeria",
                  wallet_pin_hash: "pin:v2:valid",
                  ad_account_status: "active",
                  security_hold_until: null,
                },
                error: null,
              });
            }
            if (table === "payments") {
              return {
                insert: vi.fn(async (row: any) => {
                  paymentInserts.push(row);
                  return { error: opts.paymentInsertError ?? null };
                }),
                update: vi.fn((payload: any) => {
                  paymentUpdates.push(payload);
                  return makeChain({ data: null, error: null });
                }),
              };
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      const { POST } = await import("../../app/api/payments/wallet-pay/route");
      return { POST, redis, spendSpy, refundSpy, paymentInserts, paymentUpdates, activationSpy };
    }

    it("derives distinct user-scoped wallet_ SHA-256 references for identical client idempotency keys", async () => {
      const sharedKey = "shared-idem-key-1234";
      const adPayload = {
        type: "ad",
        amount: 1000,
        pin: "4829",
        metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
      };

      const envA = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
      });
      const resA = await envA.POST(makeWalletPayRequest(adPayload, { "x-idempotency-key": sharedKey }));
      expect(resA.status).toBe(200);
      const refA = envA.spendSpy.mock.calls[0][3];
      const expectedA = `wallet_${crypto.createHash("sha256").update(`alice@paayh.com:${sharedKey}`).digest("hex").slice(0, 24)}`;
      expect(refA).toBe(expectedA);

      vi.resetModules();
      const envB = await setupWalletPayEnv({
        authEmail: "bob@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
      });
      const resB = await envB.POST(makeWalletPayRequest(adPayload, { "x-idempotency-key": sharedKey }));
      expect(resB.status).toBe(200);
      const refB = envB.spendSpy.mock.calls[0][3];
      const expectedB = `wallet_${crypto.createHash("sha256").update(`bob@paayh.com:${sharedKey}`).digest("hex").slice(0, 24)}`;
      expect(refB).toBe(expectedB);
      expect(refA).not.toBe(refB);
    });

    it("returns 409 and never refunds or inserts payment on cross-user IDEMPOTENCY_CONFLICT", async () => {
      const sharedKey = "collide-key-9999";
      const env = await setupWalletPayEnv({
        authEmail: "bob@paayh.com",
        spendResult: {
          success: false,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key conflict.",
        },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": sharedKey }
        )
      );

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(env.paymentInserts).toHaveLength(0);
      expect(env.activationSpy).not.toHaveBeenCalled();
      expect(env.refundSpy).not.toHaveBeenCalled();
      expect(env.redis.store.has(`idempotency:wallet_pay:bob@paayh.com:${sharedKey}`)).toBe(true);
    });

    it("returns 409 and never refunds or activates on single-user already_processed replay", async () => {
      const sharedKey = "replay-after-24h-key";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: {
          success: true,
          alreadyProcessed: true,
          newBalance: 49000,
        },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": sharedKey }
        )
      );

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.already_processed).toBe(true);
      expect(env.paymentInserts).toHaveLength(0);
      expect(env.activationSpy).not.toHaveBeenCalled();
      expect(env.refundSpy).not.toHaveBeenCalled();
      expect(env.redis.store.has(`idempotency:wallet_pay:alice@paayh.com:${sharedKey}`)).toBe(true);
    });

    it("does NOT blindly refund or release idempotency when payments.insert hits 23505", async () => {
      const key = "dup-insert-after-deduct";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
        paymentInsertError: { code: "23505", message: "duplicate key value violates unique constraint" },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.needsReconciliation).toBe(true);
      expect(env.refundSpy).not.toHaveBeenCalled();
      expect(env.redis.store.has(`idempotency:wallet_pay:alice@paayh.com:${key}`)).toBe(true);
    });

    it("reports needsReconciliation and does not claim restored when insert-rollback refund fails", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const key = "insert-fail-refund-fail";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
        paymentInsertError: { code: "XX000", message: "disk full" },
        refundResult: { success: false, error: "timeout", needsReconciliation: true },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.needsReconciliation).toBe(true);
      expect(body.error).not.toMatch(/restored/i);
      expect(env.redis.store.has(`idempotency:wallet_pay:alice@paayh.com:${key}`)).toBe(true);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("wallet_pay_insert_rollback_failed"))).toBe(true);
    });

    it("returns 503 and preserves idempotency key when spendWalletBalanceAtomic reports rpcFailed on non-timeout SQLSTATE (e.g. 55000/40P01)", async () => {
      const key = "sqlstate-55000-debit";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: {
          success: false,
          code: "40P01",
          error: "Unable to process wallet payment safely right now.",
          isAmbiguousTimeout: false,
          rpcFailed: true,
        },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(503);
      expect(env.paymentInserts).toHaveLength(0);
      expect(env.refundSpy).not.toHaveBeenCalled();
      expect(env.redis.store.has(`idempotency:wallet_pay:alice@paayh.com:${key}`)).toBe(true);
    });

    it("overrides activationResponse with 500 needsReconciliation when rollbackWallet fails inside executeWalletActivation", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const key = "activation-rollback-fail";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
        refundResult: { success: false, code: "RPC_ERROR", error: "refund db down", needsReconciliation: true },
      });
      env.activationSpy.mockImplementationOnce(async ({ rollbackWallet }: any) => {
        await rollbackWallet("ad_rpc_failed");
        const { NextResponse } = await import("next/server");
        return NextResponse.json(
          { error: "Failed to submit ad campaign. Wallet balance has been restored." },
          { status: 500 }
        );
      });

      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.needsReconciliation).toBe(true);
      expect(body.reference).toBeTruthy();
      expect(body.error).not.toMatch(/restored/i);
      expect(env.paymentUpdates).toHaveLength(0);
    });

    it("returns 500 needsReconciliation when catch-block refund fails after unexpected throw", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const key = "unexpected-throw-refund-fail";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: { success: true, alreadyProcessed: false, newBalance: 49000 },
        refundResult: { success: false, code: "RPC_ERROR", error: "refund down", needsReconciliation: true },
      });
      env.activationSpy.mockRejectedValueOnce(new Error("boom"));

      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.needsReconciliation).toBe(true);
      expect(body.reference).toBeTruthy();
    });

    it("returns 503 and preserves idempotency key on ambiguous spendWalletBalanceAtomic timeout", async () => {
      const key = "timeout-debit-key-1234";
      const env = await setupWalletPayEnv({
        authEmail: "alice@paayh.com",
        spendResult: {
          success: false,
          code: "57014",
          error: "Wallet transaction status is temporarily uncertain.",
          isAmbiguousTimeout: true,
        },
      });
      const res = await env.POST(
        makeWalletPayRequest(
          {
            type: "ad",
            amount: 1000,
            pin: "4829",
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          },
          { "x-idempotency-key": key }
        )
      );

      expect(res.status).toBe(503);
      expect(env.paymentInserts).toHaveLength(0);
      expect(env.refundSpy).not.toHaveBeenCalled();
      expect(env.redis.store.has(`idempotency:wallet_pay:alice@paayh.com:${key}`)).toBe(true);
    });
  });

  describe("P0-2: payoutSettlementService removes non-idempotent JS fallbacks & boostPaymentHandlers checks alreadyProcessed/refund", () => {
    it("spendWalletBalanceAtomic preserves alreadyProcessed and NEVER falls back to JS .from('users') on RPC errors", async () => {
      const fromSpy = vi.fn(() => {
        throw new Error("JS fallback MUST NOT run");
      });
      const rpcSpy = vi.fn();
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doUnmock("@/lib/services/payoutSettlementService");
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: fromSpy },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));

      const { spendWalletBalanceAtomic } = await import("@/lib/services/payoutSettlementService");

      // already_processed: true preserved
      rpcSpy.mockResolvedValueOnce({
        data: { success: true, already_processed: true, previous_balance: 5000, new_balance: 5000 },
        error: null,
      });
      const replay = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref1");
      expect(replay).toEqual({
        success: true,
        alreadyProcessed: true,
        previousBalance: 5000,
        newBalance: 5000,
      });

      // IDEMPOTENCY_CONFLICT preserved
      rpcSpy.mockResolvedValueOnce({
        data: { success: false, code: "IDEMPOTENCY_CONFLICT", error: "Idempotency key conflict." },
        error: null,
      });
      const conflict = await spendWalletBalanceAtomic("bob@paayh.com", 1000, "wallet_pay_ad", "wallet_ref1");
      expect(conflict).toEqual({
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Idempotency key conflict.",
      });

      // Timeout error -> fails closed with isAmbiguousTimeout: true, zero JS fallback
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      });
      const timedOut = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref2");
      expect(timedOut.success).toBe(false);
      expect(timedOut.isAmbiguousTimeout).toBe(true);

      // Missing RPC (42883 / PGRST202) -> fails closed with RPC_UNAVAILABLE, zero JS fallback
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "PGRST202", message: "Could not find the function public.spend_wallet_balance_atomic" },
      });
      const missing = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref3");
      expect(missing.success).toBe(false);
      expect(missing.code).toBe("RPC_UNAVAILABLE");

      // Generic error (55000) -> fails closed with rpcFailed: true, zero JS fallback
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "55000", message: "immutable ledger" },
      });
      const generic = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref4");
      expect(generic.success).toBe(false);
      expect(generic.rpcFailed).toBe(true);

      // Non-missing SQLSTATE mentioning 'does not exist' MUST NOT be classified as RPC_UNAVAILABLE
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "42P01", message: "function spend_wallet_balance_atomic relation does not exist" },
      });
      const wrongCode = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref5");
      expect(wrongCode.success).toBe(false);
      expect(wrongCode.code).toBe("42P01");
      expect(wrongCode.rpcFailed).toBe(true);

      // Message-only missing RPC error matches spend_wallet_balance_atomic
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { message: "function spend_wallet_balance_atomic does not exist" },
      });
      const msgOnlyMissing = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref6");
      expect(msgOnlyMissing.success).toBe(false);
      expect(msgOnlyMissing.code).toBe("RPC_UNAVAILABLE");
      expect(msgOnlyMissing.rpcFailed).toBe(true);

      // Malformed non-boolean response {} -> fails closed as ambiguous rpcFailed
      rpcSpy.mockResolvedValueOnce({
        data: {},
        error: null,
      });
      const malformed = await spendWalletBalanceAtomic("alice@paayh.com", 1000, "wallet_pay_ad", "wallet_ref7");
      expect(malformed.success).toBe(false);
      expect(malformed.isAmbiguousTimeout).toBe(true);
      expect(malformed.rpcFailed).toBe(true);
      expect(fromSpy).not.toHaveBeenCalled();
    });

    it("refundWalletDeductionAtomic NEVER falls back to JS CAS loop on success:false OR RPC error/timeout", async () => {
      const fromSpy = vi.fn(() => {
        throw new Error("JS CAS refund loop MUST NOT run");
      });
      const rpcSpy = vi.fn();
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doUnmock("@/lib/services/payoutSettlementService");
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: fromSpy },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));

      const { refundWalletDeductionAtomic } = await import("@/lib/services/payoutSettlementService");

      // Invalid amount rejected without RPC or JS fallback
      const invalid = await refundWalletDeductionAtomic("alice@paayh.com", 0, "reason", "ref0");
      expect(invalid.success).toBe(false);
      expect(rpcSpy).not.toHaveBeenCalled();

      // SQL rejection (e.g. settled withdrawal guard) -> returns immediately, never overrides
      rpcSpy.mockResolvedValueOnce({
        data: {
          success: false,
          code: "WITHDRAWAL_ALREADY_SETTLED",
          error: "Cannot refund an already-settled withdrawal",
        },
        error: null,
      });
      const rejected = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "withdrawal_failed", "trsf_1");
      expect(rejected).toEqual({
        success: false,
        code: "WITHDRAWAL_ALREADY_SETTLED",
        error: "Cannot refund an already-settled withdrawal",
        needsReconciliation: false,
      });

      // RPC timeout -> returns needsReconciliation: true, zero JS fallback
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "57014", message: "statement timeout" },
      });
      const errRes = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "boost_db_apply_failed", "wallet_b1");
      expect(errRes.success).toBe(false);
      expect(errRes.needsReconciliation).toBe(true);

      // Missing RPC -> returns RPC_UNAVAILABLE + needsReconciliation: true, zero JS fallback
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "42883", message: "function refund_wallet_deduction_atomic does not exist" },
      });
      const missRes = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "boost_db_apply_failed", "wallet_b2");
      expect(missRes.success).toBe(false);
      expect(missRes.code).toBe("RPC_UNAVAILABLE");
      expect(missRes.needsReconciliation).toBe(true);

      // Already processed refund -> returns success + alreadyProcessed
      rpcSpy.mockResolvedValueOnce({
        data: { success: true, already_processed: true, new_balance: 12000 },
        error: null,
      });
      const dupRes = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "boost_db_apply_failed", "wallet_b3");
      expect(dupRes).toEqual({
        success: true,
        alreadyProcessed: true,
        newBalance: 12000,
      });

      // Malformed non-boolean response {} -> fails closed with needsReconciliation: true
      rpcSpy.mockResolvedValueOnce({ data: {}, error: null });
      const malRefund = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "boost_db_apply_failed", "wallet_b4");
      expect(malRefund.success).toBe(false);
      expect(malRefund.needsReconciliation).toBe(true);

      // Non-missing SQLSTATE mentioning 'does not exist' MUST NOT be classified as RPC_UNAVAILABLE
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "42P01", message: "could not find the function relation does not exist" },
      });
      const wrongCodeRefund = await refundWalletDeductionAtomic("alice@paayh.com", 5000, "boost_db_apply_failed", "wallet_b5");
      expect(wrongCodeRefund.success).toBe(false);
      expect(wrongCodeRefund.code).toBe("42P01");
      expect(wrongCodeRefund.needsReconciliation).toBe(true);

      expect(fromSpy).not.toHaveBeenCalled();
    });

    it("executeBoostWalletPayment handles alreadyProcessed=true as 409 and refund failure as needsReconciliation", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const applySpy = vi.fn().mockRejectedValue(new Error("db write failed"));
      const spendSpy = vi.fn().mockResolvedValueOnce({
        success: true,
        alreadyProcessed: true,
        newBalance: 15000,
      });
      const refundSpy = vi.fn().mockResolvedValue({
        success: false,
        code: "RPC_ERROR",
        error: "timeout",
        needsReconciliation: true,
      });

      vi.doMock("@/lib/ads/boostHelpers", () => ({
        applyCampaignBoostDatabaseUpdates: applySpy,
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: spendSpy,
        refundWalletDeductionAtomic: refundSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: vi.fn() } }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { initializePayment: vi.fn() },
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({
        sanitizeRedirectUrl: (u: string) => u,
      }));

      const { executeBoostWalletPayment } = await import("@/lib/ads/boostPaymentHandlers");
      const baseArgs: any = {
        ad: { id: "ad-1" },
        adId: "ad-1",
        emailLower: "alice@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 10,
        adFloorRate: 10,
        totalCost: 5000,
        addImpressionsNum: 500,
        addDaysNum: 1,
      };

      const replayRes = await executeBoostWalletPayment(baseArgs);
      expect(replayRes.status).toBe(409);
      expect(applySpy).not.toHaveBeenCalled();
      expect(refundSpy).not.toHaveBeenCalled();

      spendSpy.mockResolvedValueOnce({
        success: true,
        alreadyProcessed: false,
        newBalance: 10000,
      });
      const failRefundRes = await executeBoostWalletPayment(baseArgs);
      expect(failRefundRes.status).toBe(500);
      const failRefundBody = await failRefundRes.json();
      expect(failRefundBody.needsReconciliation).toBe(true);
      expect(failRefundBody.error).not.toMatch(/restored/i);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("boost_refund_failed"))).toBe(true);

      applySpy.mockClear();
      spendSpy.mockResolvedValueOnce({
        success: false,
        code: "55000",
        error: "Unable to process wallet payment safely right now.",
        isAmbiguousTimeout: false,
        rpcFailed: true,
      });
      const rpcFailRes = await executeBoostWalletPayment(baseArgs);
      expect(rpcFailRes.status).toBe(503);
      expect(applySpy).not.toHaveBeenCalled();
    });
  });

  describe("P0-2: Web /api/withdrawals/initiate only falls back on missing RPC (42883/PGRST202)", () => {
    async function runInitiateWithdrawal(deductRpcResponse: { data: any; error: any }) {
      const rpcCalls: string[] = [];
      const releaseIdemSpy = vi.fn(async () => {});
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/withdrawals/initiateGuards", () => ({
        acquireWithdrawalMutex: vi.fn(async () => ({
          l1Acquired: true,
          redisMutexKey: "lock:wd:user@paayh.com",
          errorResponse: null,
        })),
        releaseWithdrawalMutex: vi.fn(async () => {}),
        checkWithdrawalSecurityGuards: vi.fn(async () => null),
        acquireWithdrawalIdempotency: vi.fn(async () => ({
          l1IdempotencyKey: "idem_l1",
          redisIdempotencyKey: "idem_redis",
          suppliedIdempotencyKey: "wd-idem-key-1234",
          effectiveIdemToken: "wd-idem-key-1234",
          errorResponse: null,
        })),
        releaseWithdrawalIdempotency: releaseIdemSpy,
        fetchAndFlushWithdrawalUser: vi.fn(async () => ({
          user: {
            email: "user@paayh.com",
            balance: 10000,
            withdrawal: 0,
            phone: "08012345678",
            country: "Nigeria",
            wallet_pin_hash: "pin:v2:test:hash",
          },
          flushedAgentCredit: 0,
          isExemptFromBarriers: () => false,
          errorResponse: null,
        })),
        invalidateWithdrawalSyncCaches: vi.fn(async () => {}),
        isTerminalBankAccountError: vi.fn(() => false),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "pin:v2:test:hash"),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptSensitiveField: vi.fn((v: string) => v),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          resolveAccount: vi.fn(async () => ({ account_name: "TEST USER" })),
          getActiveGateway: vi.fn(() => "kora"),
          calculateTransferFee: vi.fn(() => 53.75),
        },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) => {
            rpcCalls.push(fn);
            if (fn === "evaluate_withdrawal_security_gate") {
              return {
                data: {
                  decision: "allow",
                  risk_score: 0,
                  reasons: [],
                  code: "ALLOW",
                  ledger_verified: true,
                },
                error: null,
              };
            }
            if (fn === "deduct_wallet_atomic") {
              return deductRpcResponse;
            }
            if (fn === "initiate_atomic_withdrawal") {
              return { data: { success: false, error: "legacy reached" }, error: null };
            }
            return { data: { success: true }, error: null };
          }),
          from: vi.fn(() => makeChain({ data: null, error: null })),
        },
      }));

      const { POST } = await import("../../app/api/withdrawals/initiate/route");
      const req = new NextRequest("https://paayh.com/api/withdrawals/initiate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-idempotency-key": "wd-idem-key-1234" },
        body: JSON.stringify({
          bankCode: "058",
          bankName: "GTBank",
          accountNumber: "0123456789",
          amount: 5000,
          phone: "08012345678",
          pin: "4829",
          idempotencyKey: "wd-idem-key-1234",
        }),
      });
      const res = await POST(req);
      return { res, rpcCalls, releaseIdemSpy };
    }

    it("does NOT fall back to initiate_atomic_withdrawal on timeout (57014) or generic error", async () => {
      const timeoutRun = await runInitiateWithdrawal({
        data: null,
        error: { code: "57014", message: "statement timeout" },
      });
      expect(timeoutRun.res.status).toBe(503);
      expect(timeoutRun.rpcCalls).not.toContain("initiate_atomic_withdrawal");
      expect(timeoutRun.releaseIdemSpy).not.toHaveBeenCalled();
      const timeoutBody = await timeoutRun.res.json();
      expect(timeoutBody.needsReconciliation).toBe(true);

      vi.resetModules();
      const genericRun = await runInitiateWithdrawal({
        data: null,
        error: { code: "XX000", message: "internal db error" },
      });
      expect(genericRun.res.status).toBe(503);
      expect(genericRun.rpcCalls).not.toContain("initiate_atomic_withdrawal");
      expect(genericRun.releaseIdemSpy).not.toHaveBeenCalled();

      vi.resetModules();
      const wrongCodeRun = await runInitiateWithdrawal({
        data: null,
        error: { code: "42P01", message: "deduct_wallet_atomic relation does not exist" },
      });
      expect(wrongCodeRun.res.status).toBe(503);
      expect(wrongCodeRun.rpcCalls).not.toContain("initiate_atomic_withdrawal");
      expect(wrongCodeRun.releaseIdemSpy).not.toHaveBeenCalled();

      vi.resetModules();
      const malformedRun = await runInitiateWithdrawal({
        data: {},
        error: null,
      });
      expect(malformedRun.res.status).toBe(503);
      const malformedBody = await malformedRun.res.json();
      expect(malformedBody.needsReconciliation).toBe(true);
      expect(malformedRun.rpcCalls).not.toContain("initiate_atomic_withdrawal");
      expect(malformedRun.releaseIdemSpy).not.toHaveBeenCalled();
    });

    it("falls back to initiate_atomic_withdrawal ONLY when deduct_wallet_atomic is missing (42883/PGRST202)", async () => {
      const missingRun = await runInitiateWithdrawal({
        data: null,
        error: { code: "PGRST202", message: "Could not find the function public.deduct_wallet_atomic" },
      });
      expect(missingRun.rpcCalls).toContain("initiate_atomic_withdrawal");
    });

    it("maps IDEMPOTENCY_CONFLICT from deduct_wallet_atomic to 409 without refund or fallback", async () => {
      const conflictRun = await runInitiateWithdrawal({
        data: { success: false, code: "IDEMPOTENCY_CONFLICT", error: "Idempotency key conflict." },
        error: null,
      });
      expect(conflictRun.res.status).toBe(409);
      expect(conflictRun.rpcCalls).not.toContain("initiate_atomic_withdrawal");
      expect(conflictRun.rpcCalls).not.toContain("refund_wallet_atomic");
      expect(conflictRun.releaseIdemSpy).not.toHaveBeenCalled();
    });
  });

  describe("P0-2 & P0-3: Edge paymentActivation.ts, walletHandlers.ts & manageBoostAndList.ts", () => {
    function loadPaymentActivation() {
      return loadEdgeModule("supabase/functions/_shared/paymentActivation.ts", {
        moduleExports: {
          "./paymentValidation.ts": { validatePayableResource: vi.fn() },
          "./paymentResourceActivator.ts": { activatePaidResource: vi.fn() },
        },
      }) as {
        deductWalletAtomic: (...args: any[]) => Promise<any>;
        refundWalletAtomic: (...args: any[]) => Promise<any>;
      };
    }

    it("Edge deductWalletAtomic / refundWalletAtomic fall back ONLY on 42883/PGRST202", async () => {
      const { deductWalletAtomic, refundWalletAtomic } = loadPaymentActivation();

      // Non-missing error (57014 timeout) -> NO fallback RPC call
      const callsTimeout: string[] = [];
      const sbTimeout = {
        rpc: vi.fn(async (fn: string) => {
          callsTimeout.push(fn);
          return { data: null, error: { code: "57014", message: "statement timeout" } };
        }),
      };
      const dTimeout = await deductWalletAtomic(sbTimeout, "a@b.com", 500, "ad", "ref1");
      expect(dTimeout.success).toBe(false);
      expect(dTimeout.code).toBe("57014");
      expect(callsTimeout).toEqual(["deduct_wallet_atomic"]);

      const rTimeoutCalls: string[] = [];
      const sbRefTimeout = {
        rpc: vi.fn(async (fn: string) => {
          rTimeoutCalls.push(fn);
          return { data: null, error: { code: "55000", message: "immutable violation" } };
        }),
      };
      const rTimeout = await refundWalletAtomic(sbRefTimeout, "a@b.com", 500, "ad_rollback", "ref1");
      expect(rTimeout.success).toBe(false);
      expect(rTimeout.code).toBe("55000");
      expect(rTimeout.rpcFailed).toBe(true);
      expect(rTimeoutCalls).toEqual(["refund_wallet_atomic"]);

      // Non-missing SQLSTATE (42P01) whose message mentions 'does not exist' MUST NOT fall back
      const nonMissingCalls: string[] = [];
      const sbNonMissing = {
        rpc: vi.fn(async (fn: string) => {
          nonMissingCalls.push(fn);
          return { data: null, error: { code: "42P01", message: "function does not exist in relation" } };
        }),
      };
      const dNonMissing = await deductWalletAtomic(sbNonMissing, "a@b.com", 500, "ad", "ref1b");
      expect(dNonMissing.success).toBe(false);
      expect(dNonMissing.rpcFailed).toBe(true);
      expect(nonMissingCalls).toEqual(["deduct_wallet_atomic"]);

      // Malformed {} response fails closed with rpcFailed: true
      const sbMalformed = { rpc: vi.fn(async () => ({ data: {}, error: null })) };
      const dMalformed = await deductWalletAtomic(sbMalformed, "a@b.com", 500, "ad", "ref1c");
      expect(dMalformed.success).toBe(false);
      expect(dMalformed.rpcFailed).toBe(true);

      // Missing RPC (42883 / PGRST202) -> fallback allowed
      const callsMissingD: string[] = [];
      const sbMissingD = {
        rpc: vi.fn(async (fn: string) => {
          callsMissingD.push(fn);
          if (fn === "deduct_wallet_atomic") {
            return { data: null, error: { code: "42883", message: "function does not exist" } };
          }
          return { data: { success: true, already_processed: false, new_balance: 4500 }, error: null };
        }),
      };
      const dOk = await deductWalletAtomic(sbMissingD, "a@b.com", 500, "ad", "ref2");
      expect(dOk).toEqual({ success: true, alreadyProcessed: false, newBalance: 4500 });
      expect(callsMissingD).toEqual(["deduct_wallet_atomic", "spend_wallet_balance_atomic"]);

      const callsMissingR: string[] = [];
      const sbMissingR = {
        rpc: vi.fn(async (fn: string) => {
          callsMissingR.push(fn);
          if (fn === "refund_wallet_atomic") {
            return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
          }
          return { data: { success: true, already_processed: true, new_balance: 5000 }, error: null };
        }),
      };
      const rOk = await refundWalletAtomic(sbMissingR, "a@b.com", 500, "ad_rollback", "ref2");
      expect(rOk).toEqual({ success: true, alreadyProcessed: true, newBalance: 5000 });
      expect(callsMissingR).toEqual(["refund_wallet_atomic", "refund_wallet_deduction_atomic"]);
    });

    it("Edge handleWalletPay passes exact payRef (never refund_${payRef}) to refundWalletAtomic and maps IDEMPOTENCY_CONFLICT to 409", async () => {
      const deductSpy = vi.fn().mockResolvedValueOnce({ success: true, alreadyProcessed: false, newBalance: 4000 });
      const refundSpy = vi.fn().mockResolvedValue({ success: true, newBalance: 5000 });
      const activateSpy = vi.fn().mockResolvedValue({ success: false, error: "activation boom" });

      const corsStub = {
        errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
          new Response(JSON.stringify({ error, ...extra }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
        isAdminEmail: () => false,
      };

      const mod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        moduleExports: {
          "../_shared/cors.ts": corsStub,
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            validatePayableResource: vi.fn(async () => ({ valid: true, serverCost: 1000, validatedMeta: {} })),
            deductWalletAtomic: deductSpy,
            refundWalletAtomic: refundSpy,
            activatePaidResource: activateSpy,
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })) },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => [{ result: "OK" }]) },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true })),
            checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
            checkEdgeTransferVelocityAndRecipients: vi.fn(async () => ({ allowed: true })),
            recordEdgeTransferRecipient: vi.fn(async () => {}),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: vi.fn(async () => null) },
        },
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
      }) as { handleWalletPay: (...args: any[]) => Promise<Response> };

      const sb = {
        from: vi.fn((table: string) =>
          makeChain({
            data: table === "deactivated_users" ? null : { security_hold_until: null },
            error: null,
          })
        ),
      };

      const res = await mod.handleWalletPay(sb, "alice@paayh.com", {
        type: "ad",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "edge-idem-key-1234",
        metadata: {},
      });
      expect(res.status).toBe(400);
      expect(deductSpy).toHaveBeenCalledTimes(1);
      expect(refundSpy).toHaveBeenCalledTimes(1);
      const deductRef = deductSpy.mock.calls[0][4];
      const refundRef = refundSpy.mock.calls[0][4];
      expect(refundRef).toBe(deductRef);
      expect(refundRef).not.toMatch(/^refund_/);

      // IDEMPOTENCY_CONFLICT -> 409
      deductSpy.mockResolvedValueOnce({
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Idempotency key conflict.",
      });
      const conflictRes = await mod.handleWalletPay(sb, "bob@paayh.com", {
        type: "ad",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "edge-idem-key-1234",
        metadata: {},
      });
      expect(conflictRes.status).toBe(409);
      expect(refundSpy).toHaveBeenCalledTimes(1);

      // rpcFailed deduction -> 503 needsReconciliation
      deductSpy.mockResolvedValueOnce({
        success: false,
        code: "55000",
        error: "db error",
        rpcFailed: true,
      });
      const rpcFailRes = await mod.handleWalletPay(sb, "bob@paayh.com", {
        type: "ad",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "edge-idem-key-5678",
        metadata: {},
      });
      expect(rpcFailRes.status).toBe(503);
      expect((await rpcFailRes.json()).needsReconciliation).toBe(true);

      // Failed refund on activation failure -> 500 needsReconciliation (never claims refunded!)
      vi.spyOn(console, "error").mockImplementation(() => {});
      deductSpy.mockResolvedValueOnce({ success: true, alreadyProcessed: false, newBalance: 4000 });
      refundSpy.mockResolvedValueOnce({ success: false, code: "RPC_ERROR", error: "timeout" });
      const failRefundRes = await mod.handleWalletPay(sb, "alice@paayh.com", {
        type: "ad",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "edge-idem-key-9999",
        metadata: {},
      });
      expect(failRefundRes.status).toBe(500);
      const failRefundJson = await failRefundRes.json();
      expect(failRefundJson.needsReconciliation).toBe(true);
      expect(failRefundJson.error).not.toMatch(/refunded/i);
    });

    it("Edge manageBoostAndList passes exact boostRef (never refund_${boostRef}) and handles alreadyProcessed/IDEMPOTENCY_CONFLICT/rpcFailed", () => {
      const src = fs.readFileSync(
        path.join(root, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
        "utf8"
      );
      expect(src).not.toContain("`refund_${boostRef}`");
      expect(src).toMatch(/refundWalletAtomic\(\s*supabase,\s*cleanEmail,\s*effectiveCost,\s*`\$\{action\}_rollback`,\s*boostRef,/);
      expect(src).toContain('deduction.code === "IDEMPOTENCY_CONFLICT"');
      expect(src).toContain("deduction.rpcFailed");
      expect(src).toContain("deduction.alreadyProcessed");
    });
  });

  describe("P0-1 & P0-3: SQL migration 20261227030000 structural invariants", () => {
    const sqlPath = path.join(
      root,
      "supabase/migrations/20261227030000_harden_deduct_and_refund_wallet_atomic_step1.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    const stripComments = (s: string) => s.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const body = stripComments(sql);

    const deductStart = body.indexOf("CREATE OR REPLACE FUNCTION public.deduct_wallet_atomic(");
    const refundStart = body.indexOf("CREATE OR REPLACE FUNCTION public.refund_wallet_atomic(");
    const wrapperStart = body.indexOf("CREATE OR REPLACE FUNCTION public.spend_wallet_balance_atomic(");
    const deductBlock = body.slice(deductStart, refundStart);
    const refundBlock = body.slice(refundStart, wrapperStart);
    const wrapperBlock = body.slice(wrapperStart);

    it("contains zero DELETE FROM public.wallet_atomic_ops and zero SET LOCAL statements", () => {
      expect(body).not.toMatch(/DELETE\s+FROM\s+public\.wallet_atomic_ops/i);
      expect(body).not.toMatch(/SET\s+LOCAL\s+(statement_timeout|lock_timeout)/i);
    });

    it("hardens deduct_wallet_atomic with user_email + amount conflict check, NaN/overflow guard, timeouts & service_role-only grant", () => {
      expect(deductStart).toBeGreaterThan(-1);
      expect(deductBlock).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(deductBlock).toMatch(/SET\s+statement_timeout\s*=\s*'5s'/i);
      expect(deductBlock).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(deductBlock).toContain("'NaN'::numeric");
      expect(deductBlock).toContain("p_amount > 9999999999.99");
      expect(deductBlock).toContain("lower(trim(user_email)), ROUND(amount::numeric, 2)");
      expect(deductBlock.match(/IDEMPOTENCY_CONFLICT/g)?.length).toBeGreaterThanOrEqual(2);
      expect(deductBlock).toContain("is_financial_circuit_breaker_active");
      expect(deductBlock).toContain("WITHDRAWAL_RESERVE_VIOLATION");
      expect(deductBlock).toContain("LOCK_TIMEOUT");
      expect(deductBlock).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.deduct_wallet_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);
      expect(deductBlock).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.deduct_wallet_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+TO\s+service_role/i);
    });

    it("hardens refund_wallet_atomic with payments->users lock order, payout_retry_ guard, universal deduct verification & re-affirmed wrappers", () => {
      expect(refundStart).toBeGreaterThan(-1);
      expect(wrapperStart).toBeGreaterThan(refundStart);
      expect(refundBlock).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(refundBlock).toMatch(/SET\s+statement_timeout\s*=\s*'5s'/i);
      expect(refundBlock).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(refundBlock).toContain("'NaN'::numeric");
      expect(refundBlock).toContain("p_amount > 9999999999.99");
      expect(refundBlock).toContain("IF v_ref IS NULL THEN");
      expect(refundBlock).toContain("lower(trim(COALESCE(p_reason, ''))) LIKE 'withdrawal%'");
      expect(refundBlock).toContain("lower(trim(COALESCE(v_deduct_reason, ''))) LIKE 'withdrawal%'");
      expect(refundBlock).toContain("starts_with(v_ref, 'payout_retry_')");
      expect(refundBlock).toContain("metadata->>'retry_deduct_reference' = v_ref");

      const deductCheckIdx = refundBlock.indexOf("WHERE op_reference = v_ref AND op_type = 'deduct'");
      const lockPaymentsIdx = refundBlock.indexOf("FROM public.payments");
      const lockPaymentsForUpdateIdx = refundBlock.indexOf("FOR UPDATE;", lockPaymentsIdx);
      const lockUsersIdx = refundBlock.indexOf("FROM public.users\n    WHERE lower(email) = v_email\n    FOR UPDATE;");
      const insertOpIdx = refundBlock.indexOf("INSERT INTO public.wallet_atomic_ops");
      expect(deductCheckIdx).toBeGreaterThan(-1);
      expect(lockPaymentsIdx).toBeGreaterThan(deductCheckIdx);
      expect(lockPaymentsForUpdateIdx).toBeGreaterThan(lockPaymentsIdx);
      expect(lockUsersIdx).toBeGreaterThan(lockPaymentsForUpdateIdx);
      expect(insertOpIdx).toBeGreaterThan(lockUsersIdx);

      expect(refundBlock).toContain("MISSING_DEDUCTION_RECORD");
      expect(refundBlock).toContain("WITHDRAWAL_ALREADY_SETTLED");
      expect(refundBlock).toContain("IDEMPOTENCY_CONFLICT");
      expect(refundBlock).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.refund_wallet_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);
      expect(refundBlock).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.refund_wallet_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+TO\s+service_role/i);

      // Re-affirmed delegation wrappers
      expect(wrapperBlock).toContain("RETURN public.deduct_wallet_atomic(p_user_email, p_amount, p_reason, p_reference);");
      expect(wrapperBlock).toContain("RETURN public.refund_wallet_atomic(p_user_email, p_amount, p_reason, p_reference);");
      expect(wrapperBlock).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.spend_wallet_balance_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+TO\s+service_role/i);
      expect(wrapperBlock).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.refund_wallet_deduction_atomic\(TEXT,\s*NUMERIC,\s*TEXT,\s*TEXT\)\s+TO\s+service_role/i);
    });
  });
});
