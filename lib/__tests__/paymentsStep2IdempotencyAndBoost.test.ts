import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIG_ENV = { ...process.env };
const root = process.cwd();

function sha256Prefix24(emailLower: string, key: string): string {
  return crypto
    .createHash("sha256")
    .update(`${emailLower}:${key}`)
    .digest("hex")
    .slice(0, 24);
}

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
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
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
    neq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    ilike: vi.fn(() => chain),
    contains: vi.fn(() => chain),
    order: vi.fn(() => chain),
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
    zadd: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
      if (store.get(key) === token) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
  };
}

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(error: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonResponse({ error, ...(extra || {}) }, status);
}

describe("Step 2 (P0-4, P0-5, P0-6) — unified cross-backend op_reference idempotency, boost fail-closed & replay safety", () => {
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

  describe("1. P2P Transfer (trf_) Web vs Edge parity & cross-user isolation", () => {
    async function runWebTransfer(senderEmail: string, idempotencyKey: string, rpcOverride?: any) {
      vi.resetModules();
      const redis = makeRedisMock();
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => senderEmail),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/payments/recipientResolver", () => ({
        resolveTransferRecipientAccount: vi.fn(async () => ({
          ok: true,
          user: { id: "rec-1", email: "charlie@paayh.com", username: "charlie" },
        })),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/queue", () => ({
        paymentQueue: { add: vi.fn(async () => {}) },
      }));
      vi.doMock("@/lib/security/rateLimiter", () => ({
        checkEmergencyPause: vi.fn(async () => ({ allowed: true })),
        checkSenderRateLimit: vi.fn(async () => ({ allowed: true })),
        checkRecipientRateLimit: vi.fn(async () => ({ allowed: true })),
        reserveSenderBalance: vi.fn(async () => ({ success: true, currentBalance: 50000 })),
        acquireWalletLock: vi.fn(async () => true),
        acquireWalletLockWithToken: vi.fn(async () => "lock-tok"),
        releaseWalletLock: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/discrepancyAuditor", () => ({
        recordLiveTransferDelta: vi.fn(async () => {}),
        runAutomatedDiscrepancyCheck: vi.fn(async () => {}),
        freezeUserAccount: vi.fn(async () => {}),
        isUserAccountFrozen: vi.fn(async () => ({ frozen: false })),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "pin:v2:valid"),
      }));
      vi.doMock("@/lib/security/clientIp", () => ({
        getTrustedClientIpFromHeaders: vi.fn(() => "127.0.0.1"),
      }));
      vi.doMock("@/lib/logger", () => ({
        captureApiException: vi.fn(),
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        recordPaayhPlatformFee: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/securityHoldHelper", () => ({
        resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) =>
            table === "users"
              ? makeChain({
                  data: {
                    username: senderEmail.split("@")[0],
                    wallet_pin_hash: "pin:v2:valid",
                    security_hold_until: null,
                  },
                  error: null,
                })
              : makeChain({ data: null, error: null })
          ),
          rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
            rpcCalls.push({ fn, params });
            return rpcOverride
              ? rpcOverride(params)
              : {
                  data: {
                    success: true,
                    already_processed: false,
                    reference: params.p_idempotency_key,
                    new_sender_balance: 49000,
                    recipient_handle: "@charlie",
                  },
                  error: null,
                };
          }),
        },
      }));

      const { POST } = await import("../../app/api/payments/transfer/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/payments/transfer", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": idempotencyKey },
          body: JSON.stringify({
            recipientEmail: "@charlie",
            amount: 1000,
            pin: "4829",
          }),
        })
      );
      return { res, rpcCalls, redis };
    }

    function loadEdgeWalletHandlers(rpcImpl: (fn: string, params: Record<string, unknown>) => Promise<any>) {
      return loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
            isAdminEmail: () => false,
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: async (v: string) => v,
          },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(async () => ({ success: true, activatedId: "act-1" })),
            deductWalletAtomic: vi.fn(async (_sb: any, _em: string, _amt: number, _type: string, ref: string) => {
              return rpcImpl("deduct_wallet_atomic", { ref });
            }),
            refundWalletAtomic: vi.fn(async () => ({ success: true })),
            validatePayableResource: vi.fn(async () => ({
              valid: true,
              serverCost: 1000,
              validatedMeta: { ad_id: "ad-1" },
            })),
          },
          "../_shared/walletPin.ts": {
            verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })),
          },
          "../_shared/rateLimit.ts": {
            upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
          },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true })),
            checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
            checkEdgeTransferVelocityAndRecipients: vi.fn(async () => ({ allowed: true })),
            recordEdgeTransferRecipient: vi.fn(async () => {}),
          },
          "../_shared/userIdResolver.ts": {
            resolveUserIdByEmailEdge: vi.fn(async () => "user-1"),
          },
        },
        env: {
          UPSTASH_REDIS_REST_URL: "https://redis.example",
          UPSTASH_REDIS_REST_TOKEN: "tok",
        },
      }) as {
        handleTransfer: (...args: any[]) => Promise<Response>;
        handleWalletPay: (...args: any[]) => Promise<Response>;
      };
    }

    it("produces identical trf_<sha256> on Web & Edge and isolates identical keys across users", async () => {
      const sharedKey = "shared-trf-key-2026";
      const expectedAlice = `trf_${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedBob = `trf_${sha256Prefix24("bob@paayh.com", sharedKey)}`;
      expect(expectedAlice).not.toBe(expectedBob);

      const webAlice = await runWebTransfer("alice@paayh.com", sharedKey);
      const webBob = await runWebTransfer("bob@paayh.com", sharedKey);
      expect(webAlice.res.status).toBe(200);
      expect(webBob.res.status).toBe(200);
      expect(webAlice.rpcCalls[0].params.p_idempotency_key).toBe(expectedAlice);
      expect(webBob.rpcCalls[0].params.p_idempotency_key).toBe(expectedBob);

      const edgeRefs: string[] = [];
      const edgeMod = loadEdgeWalletHandlers(async () => ({
        data: { success: true, already_processed: false, new_sender_balance: 49000 },
        error: null,
      }));
      const edgeSb = {
        from: vi.fn((table: string) => {
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") {
            let eqVal = "";
            const c = makeChain({ data: null, error: null });
            c.eq = vi.fn((_col: string, val: string) => {
              eqVal = val;
              return c;
            });
            c.maybeSingle = vi.fn(async () => {
              if (eqVal === "charlie") {
                return { data: { email: "charlie@paayh.com", username: "charlie" }, error: null };
              }
              if (eqVal === "charlie@paayh.com") {
                return { data: { security_hold_until: null, ad_account_status: "active" }, error: null };
              }
              return {
                data: {
                  email: eqVal,
                  username: eqVal.split("@")[0],
                  balance: 50000,
                  ad_account_status: "active",
                  security_hold_until: null,
                },
                error: null,
              };
            });
            return c;
          }
          return makeChain({ data: null, error: null });
        }),
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          if (fn === "execute_p2p_transfer_atomic") {
            edgeRefs.push(String(params.p_idempotency_key));
          }
          return {
            data: {
              success: true,
              already_processed: false,
              reference: params.p_idempotency_key,
              new_sender_balance: 49000,
              recipient_handle: "@charlie",
            },
            error: null,
          };
        }),
      };

      const edgeAliceRes = await edgeMod.handleTransfer(edgeSb, "alice@paayh.com", {
        recipientEmail: "@charlie",
        amount: 1000,
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      const edgeBobRes = await edgeMod.handleTransfer(edgeSb, "bob@paayh.com", {
        recipientEmail: "@charlie",
        amount: 1000,
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      expect(edgeAliceRes.status).toBe(200);
      expect(edgeBobRes.status).toBe(200);
      expect(edgeRefs).toEqual([expectedAlice, expectedBob]);
    });

    it("rejects invalid transfer idempotency keys and maps IDEMPOTENCY_CONFLICT -> 409 and LOCK_TIMEOUT -> 503 on both Web & Edge", async () => {
      const badWeb = await runWebTransfer("alice@paayh.com", "short");
      expect(badWeb.res.status).toBe(400);

      const conflictWeb = await runWebTransfer("alice@paayh.com", "valid-key-1234", () => ({
        data: { success: false, code: "IDEMPOTENCY_CONFLICT", error: "Conflict" },
        error: null,
      }));
      expect(conflictWeb.res.status).toBe(409);

      const lockWeb = await runWebTransfer("alice@paayh.com", "valid-key-5678", () => ({
        data: { success: false, code: "LOCK_TIMEOUT", error: "Busy" },
        error: null,
      }));
      expect(lockWeb.res.status).toBe(503);

      const edgeMod = loadEdgeWalletHandlers(async () => ({ success: true }));
      let nextCode = "IDEMPOTENCY_CONFLICT";
      const edgeSb = {
        from: vi.fn((table: string) => {
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") {
            let eqVal = "";
            const c = makeChain({ data: null, error: null });
            c.eq = vi.fn((_col: string, val: string) => {
              eqVal = val;
              return c;
            });
            c.maybeSingle = vi.fn(async () => {
              if (eqVal === "charlie") {
                return { data: { email: "charlie@paayh.com", username: "charlie" }, error: null };
              }
              return { data: { email: eqVal, username: "alice", balance: 50000, ad_account_status: "active" }, error: null };
            });
            return c;
          }
          return makeChain({ data: null, error: null });
        }),
        rpc: vi.fn(async () => ({
          data: { success: false, code: nextCode, error: "Rejected" },
          error: null,
        })),
      };

      const badEdge = await edgeMod.handleTransfer(edgeSb, "alice@paayh.com", {
        recipientEmail: "@charlie",
        amount: 1000,
        idempotencyKey: "bad key!",
        pin: "4829",
      });
      expect(badEdge.status).toBe(400);

      const conflictEdge = await edgeMod.handleTransfer(edgeSb, "alice@paayh.com", {
        recipientEmail: "@charlie",
        amount: 1000,
        idempotencyKey: "valid-key-1234",
        pin: "4829",
      });
      expect(conflictEdge.status).toBe(409);

      nextCode = "LOCK_TIMEOUT";
      const lockEdge = await edgeMod.handleTransfer(edgeSb, "alice@paayh.com", {
        recipientEmail: "@charlie",
        amount: 1000,
        idempotencyKey: "valid-key-5678",
        pin: "4829",
      });
      expect(lockEdge.status).toBe(503);
    });
  });

  describe("2. Withdrawal (trsf_) Web vs Edge parity & cross-user isolation", () => {
    async function runWebWithdrawal(email: string, idempotencyKey: string) {
      vi.resetModules();
      const redis = makeRedisMock();
      const deductRefs: string[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
        getTrustedClientIp: vi.fn(() => "127.0.0.1"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/security/rateLimiter", () => ({
        checkEmergencyPause: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/security/discrepancyAuditor", () => ({
        isUserAccountFrozen: vi.fn(async () => ({ frozen: false })),
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptSensitiveField: (v: string) => v,
        encryptSensitiveField: (v: string) => `enc:${v}`,
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "pin:v2:valid"),
      }));
      vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
        checkPhoneAttemptLockout: vi.fn(async () => ({ locked: false })),
        recordFailedPhoneAttempt: vi.fn(async () => ({ locked: false })),
        clearFailedPhoneAttempts: vi.fn(async () => {}),
        evaluateWithdrawalSecurityGate: vi.fn(async () => ({ decision: "allow", riskScore: 0, reasons: [] })),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          resolveAccount: vi.fn(async () => ({ account_name: "Test User" })),
          getActiveGateway: vi.fn(() => "kora"),
          calculateTransferFee: vi.fn(() => 53.75),
        },
      }));
      vi.doMock("@/lib/withdrawals/initiatePayoutDispatch", () => ({
        dispatchImmediateOrQueuedWithdrawal: vi.fn(async (args: any) =>
          makeJsonResponse({ success: true, reference: args.reference }, 200)
        ),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "users") {
              return makeChain({
                data: {
                  balance: 50000,
                  withdrawal: 0,
                  phone: "08012345678",
                  country: "Nigeria",
                  wallet_pin_hash: "pin:v2:valid",
                  ad_account_status: "active",
                  security_hold_until: null,
                },
                error: null,
              });
            }
            return makeChain({ data: [], error: null });
          }),
          rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
            if (fn === "deduct_wallet_atomic") {
              deductRefs.push(String(params.p_reference));
              return { data: { success: true, already_processed: false, new_balance: 45000 }, error: null };
            }
            return { data: { success: true }, error: null };
          }),
        },
      }));

      const { POST } = await import("../../app/api/withdrawals/initiate/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/withdrawals/initiate", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": idempotencyKey },
          body: JSON.stringify({
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 5000,
            phone: "08012345678",
            pin: "4829",
          }),
        })
      );
      return { res, deductRefs };
    }

    async function runEdgeWithdrawal(email: string, idempotencyKey: string, deductOverride?: any) {
      let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
      const deductRefs: string[] = [];
      const mockSb = {
        from: vi.fn((table: string) => {
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") {
            return makeChain({
              data: {
                id: "uid-1",
                email,
                country: "Nigeria",
                balance: 50000,
                withdrawal: 0,
                phone: "08012345678",
                phone_hash: null,
                ad_account_status: "active",
                suspended_until: null,
                security_hold_until: null,
                firstName: "Test",
                lastName: "User",
                username: "testuser",
                wallet_pin_hash: "pin:v2:valid",
              },
              error: null,
            });
          }
          if (table === "payments") {
            return {
              select: vi.fn(() => makeChain({ data: null, error: null })),
              insert: vi.fn(async () => ({ error: null })),
              update: vi.fn(() => makeChain({ data: null, error: null })),
            };
          }
          return makeChain({ data: null, error: null });
        }),
        rpc: vi.fn(async (fn: string) => {
          if (fn === "evaluate_withdrawal_security_gate") {
            return { data: { decision: "allow", risk_score: 0, reasons: [] }, error: null };
          }
          return { data: { success: true }, error: null };
        }),
      };

      loadEdgeModule("supabase/functions/withdrawals-action/index.ts", {
        moduleExports: {
          "https://deno.land/std@0.224.0/http/server.ts": {
            serve: (fn: (req: Request) => Promise<Response>) => {
              capturedHandler = fn;
            },
          },
          "https://esm.sh/@supabase/supabase-js@2": {
            createClient: () => mockSb,
          },
          "../_shared/adPricing.ts": {
            getUserCurrencyEdge: () => "NGN",
          },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: async () => ({ blocked: false }),
            getVerifiedUserEmail: async () => email,
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            withCors: (r: Response) => r,
          },
          "../_shared/koraDisbursement.ts": {
            normalizeNigerianAccountNumberEdge: (v: string) => String(v || "").replace(/\D/g, ""),
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: async (v: string) => v,
            encryptSensitiveFieldEdge: async (v: string) => `enc:${v}`,
            getPhoneBlindHashCandidatesEdge: async () => [],
            matchesCandidatePhoneHashEdge: () => false,
          },
          "../_shared/ledgerSeal.ts": {
            recordWithdrawalLedgerSealEdge: async () => ({
              hmac_seal: "seal",
              hmac_prev_hash: "prev",
              hmac_seal_version: "v1",
              persisted: true,
            }),
          },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: async (_sb: any, _em: string, _amt: number, _reason: string, ref: string) => {
              deductRefs.push(ref);
              return deductOverride ?? { success: true, alreadyProcessed: false, newBalance: 45000 };
            },
            refundWalletAtomic: async () => ({ success: true }),
          },
          "../_shared/payoutProvider.ts": {
            calculateTransferFee: () => 53.75,
            getActiveGateway: () => "kora",
            listBanksWithProvider: async () => [],
            initiatePayoutWithProvider: async (args: any) => ({
              success: true,
              status: "processing",
              provider: "kora",
              reference: args.reference,
            }),
            resolveBankAccountWithProvider: async () => ({
              success: true,
              account_name: "Test User",
            }),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true }),
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: async () => [{ result: "OK" }],
          },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
            checkEdgeSecurityControls: async () => ({ allowed: true }),
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: async () => "uid-1",
          },
          "../_shared/walletPin.ts": {
            verifyTransactionPinEdge: async () => ({ valid: true }),
          },
        },
        env: {
          UPSTASH_REDIS_REST_URL: "https://redis.example",
          UPSTASH_REDIS_REST_TOKEN: "tok",
        },
      });

      const req = new Request("https://example.supabase.co/functions/v1/withdrawals-action", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-user-email": email,
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          action: "initiate",
          bankCode: "058",
          bankName: "GTBank",
          accountNumber: "0123456789",
          amount: 5000,
          phone: "08012345678",
          pin: "4829",
        }),
      });
      const res = await capturedHandler!(req);
      return { res, deductRefs };
    }

    it("produces identical trsf_<sha256> on Web & Edge and isolates keys across users", async () => {
      const sharedKey = "shared-wd-key-2026";
      const expectedAlice = `trsf_${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedBob = `trsf_${sha256Prefix24("bob@paayh.com", sharedKey)}`;
      expect(expectedAlice).not.toBe(expectedBob);

      const webAlice = await runWebWithdrawal("alice@paayh.com", sharedKey);
      const webBob = await runWebWithdrawal("bob@paayh.com", sharedKey);
      expect(webAlice.res.status).toBe(200);
      expect(webBob.res.status).toBe(200);
      expect(webAlice.deductRefs).toEqual([expectedAlice]);
      expect(webBob.deductRefs).toEqual([expectedBob]);

      const edgeAlice = await runEdgeWithdrawal("alice@paayh.com", sharedKey);
      const edgeBob = await runEdgeWithdrawal("bob@paayh.com", sharedKey);
      expect(edgeAlice.res.status).toBe(200);
      expect(edgeBob.res.status).toBe(200);
      expect(edgeAlice.deductRefs).toEqual([expectedAlice]);
      expect(edgeBob.deductRefs).toEqual([expectedBob]);

      const edgeConflict = await runEdgeWithdrawal("bob@paayh.com", sharedKey, {
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Conflict",
      });
      expect(edgeConflict.res.status).toBe(409);

      const edgeBusy = await runEdgeWithdrawal("bob@paayh.com", sharedKey, {
        success: false,
        code: "LOCK_TIMEOUT",
        rpcFailed: true,
        error: "Lock timeout",
      });
      expect(edgeBusy.res.status).toBe(503);

      const edgeBadKey = await runEdgeWithdrawal("alice@paayh.com", "bad key! spaces");
      expect(edgeBadKey.res.status).toBe(400);
    });
  });

  describe("3. Wallet-Pay (wallet_) Web vs Edge parity", () => {
    it("produces identical wallet_<sha256> on Web & Edge and rejects invalid Edge key", async () => {
      const sharedKey = "shared-wpay-key-2026";
      const expectedAlice = `wallet_${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedBob = `wallet_${sha256Prefix24("bob@paayh.com", sharedKey)}`;

      const webRefs: string[] = [];
      for (const email of ["alice@paayh.com", "bob@paayh.com"]) {
        vi.resetModules();
        const redis = makeRedisMock();
        vi.doMock("@/lib/authHelper", () => ({
          getAuthenticatedEmail: vi.fn(async () => email),
          isAdminEmail: vi.fn(() => false),
        }));
        vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
        vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => true }));
        vi.doMock("@/lib/utils/cache", () => ({
          invalidateCachedProfile: vi.fn(async () => {}),
          invalidateCachedUserCampaigns: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/security/securityHoldHelper", () => ({
          resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
        }));
        vi.doMock("@/lib/security/walletPinHelper", () => ({
          resolveStoredWalletPinHash: vi.fn(() => "pin:v2:valid"),
          verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        }));
        vi.doMock("@/lib/auth/userIdResolver", () => ({
          primeUserIdCache: vi.fn(),
          resolveUserIdByEmail: vi.fn(async () => "uid-1"),
        }));
        vi.doMock("@/lib/ads/pricingEnforcement", () => ({
          validateAndComputeAdPricing: vi.fn(async () => ({
            ok: true,
            adCategory: "individual",
            impressionsCount: 100,
            isBidded: false,
            canonicalRateNgn: 10,
            canonicalTotalCostNgn: 1000,
          })),
        }));
        vi.doMock("@/lib/payment/walletPayActivations", () => ({
          checkWalletAdCapacity: vi.fn(async () => null),
          evaluateHighlightWalletCost: vi.fn(),
          executeWalletActivation: vi.fn(async () => null),
          isApprovalValidWithin72Hours: vi.fn(() => ({ valid: true })),
        }));
        vi.doMock("@/lib/services/payoutSettlementService", () => ({
          spendWalletBalanceAtomic: vi.fn(async (_em: string, _amt: number, _r: string, ref: string) => {
            webRefs.push(ref);
            return { success: true, alreadyProcessed: false, newBalance: 49000 };
          }),
          refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            from: vi.fn((table: string) =>
              table === "users"
                ? makeChain({
                    data: {
                      id: "uid-1",
                      balance: 50000,
                      country: "Nigeria",
                      wallet_pin_hash: "pin:v2:valid",
                      ad_account_status: "active",
                    },
                    error: null,
                  })
                : makeChain({ data: null, error: null })
            ),
          },
        }));

        const { POST } = await import("../../app/api/payments/wallet-pay/route");
        const res = await POST(
          new NextRequest("https://paayh.com/api/payments/wallet-pay", {
            method: "POST",
            headers: { "content-type": "application/json", "x-idempotency-key": sharedKey },
            body: JSON.stringify({
              type: "ad",
              amount: 1000,
              pin: "4829",
              metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
            }),
          })
        );
        expect(res.status).toBe(200);
      }
      expect(webRefs).toEqual([expectedAlice, expectedBob]);

      const edgeRefs: string[] = [];
      const edgeMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
            isAdminEmail: () => false,
          },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: async () => ({ success: true, activatedId: "ad-1" }),
            deductWalletAtomic: async (_sb: any, _em: string, _amt: number, _t: string, ref: string) => {
              edgeRefs.push(ref);
              return { success: true, alreadyProcessed: false, newBalance: 49000 };
            },
            refundWalletAtomic: async () => ({ success: true }),
            validatePayableResource: async () => ({
              valid: true,
              serverCost: 1000,
              validatedMeta: { ad_id: "ad-1" },
            }),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
          "../_shared/rateLimit.ts": { upstashPipeline: async () => [{ result: "OK" }] },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
            checkEdgeTransferVelocityAndRecipients: async () => ({ allowed: true }),
            recordEdgeTransferRecipient: async () => {},
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "uid-1" },
        },
        env: { UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "tok" },
      }) as { handleWalletPay: (...args: any[]) => Promise<Response> };

      const sb = {
        from: vi.fn((table: string) =>
          table === "deactivated_users"
            ? makeChain({ data: null, error: null })
            : table === "users"
              ? makeChain({ data: { security_hold_until: null }, error: null })
              : { insert: vi.fn(async () => ({ error: null })) }
        ),
      };

      const resA = await edgeMod.handleWalletPay(sb, "alice@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      const resB = await edgeMod.handleWalletPay(sb, "bob@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      const resBad = await edgeMod.handleWalletPay(sb, "alice@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: "x",
        pin: "4829",
      });
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(resBad.status).toBe(400);
      expect(edgeRefs).toEqual([expectedAlice, expectedBob]);
    });
  });

  describe("4. Card Initialize (pay_) parity, pending URL replay & Redis key release on failure", () => {
    it("produces identical pay_<sha256> on Web & Edge, replays pending checkout URL, and releases Redis key on validation/gateway failure", async () => {
      const sharedKey = "shared-init-key-2026";
      const expectedAlice = `pay_${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedBob = `pay_${sha256Prefix24("bob@paayh.com", sharedKey)}`;

      const redis = makeRedisMock();
      const paymentRows = new Map<string, any>();
      let gatewayShouldFail = false;

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/security/clientIp", () => ({
        getTrustedClientIpFromHeaders: vi.fn(() => "127.0.0.1"),
      }));
      vi.doMock("@/lib/logger", () => ({
        captureApiException: vi.fn(),
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        recordPaayhPlatformFee: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/securityHoldHelper", () => ({
        resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({ sanitizeRedirectUrl: (u: string) => u }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/ads/pricingEnforcement", () => ({
        validateAndComputeAdPricing: vi.fn(async () => ({
          ok: true,
          adCategory: "individual",
          impressionsCount: 100,
          isBidded: false,
          canonicalRateNgn: 10,
          canonicalTotalCostNgn: 1000,
        })),
      }));
      vi.doMock("@/lib/ads/capacityEstimator", () => ({
        assessAdDeliveryCapacity: vi.fn(async () => ({ telemetryAvailable: true, allowed: true })),
      }));
      vi.doMock("@/lib/payment/kora", () => ({
        appendPaymentRefToRedirectUrl: (url: string, ref: string) => `${url}?ref=${ref}`,
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          getActiveGateway: () => "kora",
          initializePayment: vi.fn(async (args: any) => {
            if (gatewayShouldFail) throw new Error("Kora down");
            return {
              authorization_url: `https://checkout.korapay.com/${args.reference}`,
              reference: args.reference,
            };
          }),
        },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "users") {
              return makeChain({
                data: { id: "uid-1", ad_account_status: "active", country: "Nigeria", security_hold_until: null },
                error: null,
              });
            }
            if (table === "payments") {
              return {
                select: vi.fn(() => {
                  let ref = "";
                  const c = makeChain({ data: null, error: null });
                  c.eq = vi.fn((col: string, val: string) => {
                    if (col === "reference") ref = val;
                    return c;
                  });
                  c.maybeSingle = vi.fn(async () => ({ data: paymentRows.get(ref) ?? null, error: null }));
                  return c;
                }),
                insert: vi.fn(async (row: any) => {
                  paymentRows.set(row.reference, { ...row });
                  return { error: null };
                }),
                update: vi.fn((patch: any) => {
                  const filters: Record<string, string> = {};
                  const applyPatch = () => {
                    const prev = paymentRows.get(filters.reference);
                    if (!prev) return { data: null, error: null };
                    if (filters.user_email && String(prev.user_email || "") !== filters.user_email) {
                      return { data: null, error: null };
                    }
                    if (filters.status && String(prev.status || "") !== filters.status) {
                      return { data: null, error: null };
                    }
                    const next = { ...prev, ...patch };
                    paymentRows.set(filters.reference, next);
                    return { data: next, error: null };
                  };
                  const c: any = {
                    eq: vi.fn((col: string, val: string) => {
                      filters[col] = val;
                      return c;
                    }),
                    select: vi.fn(() => c),
                    maybeSingle: vi.fn(async () => applyPatch()),
                    then: (resolve: any, reject: any) =>
                      Promise.resolve(applyPatch()).then(resolve, reject),
                  };
                  return c;
                }),
              };
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      const { POST } = await import("../../app/api/payments/initialize/route");

      // Pre-init validation failure must release Redis key
      const valFailRes = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": sharedKey },
          body: JSON.stringify({ type: "wallet_fund", amount: 1000 }),
        })
      );
      expect(valFailRes.status).toBe(400);
      expect(redis.store.has(`idempotency:pay_init:alice@paayh.com:${sharedKey}`)).toBe(false);

      // Gateway failure must mark DB row failed AND release Redis key
      gatewayShouldFail = true;
      const gwFailRes = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": sharedKey },
          body: JSON.stringify({
            type: "ad",
            amount: 1000,
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          }),
        })
      );
      expect(gwFailRes.status).toBe(500);
      expect(paymentRows.get(expectedAlice)?.status).toBe("failed");
      expect(redis.store.has(`idempotency:pay_init:alice@paayh.com:${sharedKey}`)).toBe(false);

      // Retry after gateway failure resets failed row cleanly and succeeds with deterministic pay_ ref
      gatewayShouldFail = false;
      const okRes = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": sharedKey },
          body: JSON.stringify({
            type: "ad",
            amount: 1000,
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          }),
        })
      );
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json();
      expect(okBody.reference).toBe(expectedAlice);
      expect(okBody.authorization_url).toBe(`https://checkout.korapay.com/${expectedAlice}`);

      // Duplicate request with same key returns existing pending checkout URL
      const replayRes = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": sharedKey },
          body: JSON.stringify({
            type: "ad",
            amount: 1000,
            metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
          }),
        })
      );
      expect(replayRes.status).toBe(200);
      const replayBody = await replayRes.json();
      expect(replayBody.reused).toBe(true);
      expect(replayBody.reference).toBe(expectedAlice);
      expect(replayBody.authorization_url).toBe(okBody.authorization_url);

      // Edge handleInitialize produces exact same pay_ ref and isolates cross-user keys
      const edgeRows = new Map<string, any>();
      const edgeMod = loadEdgeModule("supabase/functions/payments-action/checkoutHandlers.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
            isAdminEmail: () => false,
          },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: async () => ({ success: true }),
            refundWalletAtomic: async () => ({ success: true }),
            validatePayableResource: async () => ({
              valid: true,
              serverCost: 1000,
              validatedMeta: { ad_id: "ad-1" },
            }),
          },
          "../_shared/payoutProvider.ts": {
            initializePayment: async (args: any) => ({
              success: true,
              provider: "kora",
              reference: args.reference,
              authorization_url: `https://checkout.korapay.com/${args.reference}`,
              checkout_url: `https://checkout.korapay.com/${args.reference}`,
            }),
            verifyPaymentWithProvider: async () => ({ success: false, status: "pending" }),
          },
          "../_shared/urlValidation.ts": {
            validateSafeUrl: (u: string) => ({ valid: true, sanitized: u }),
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: async () => "uid-1",
          },
        },
      }) as { handleInitialize: (...args: any[]) => Promise<Response> };

      const edgeSb = {
        from: vi.fn((table: string) => {
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") return makeChain({ data: { id: "uid-1", ad_account_status: "active" }, error: null });
          if (table === "payments") {
            return {
              select: vi.fn(() => {
                let ref = "";
                const c = makeChain({ data: null, error: null });
                c.eq = vi.fn((col: string, val: string) => {
                  if (col === "reference") ref = val;
                  return c;
                });
                c.maybeSingle = vi.fn(async () => ({ data: edgeRows.get(ref) ?? null, error: null }));
                return c;
              }),
              insert: vi.fn(async (rows: any[]) => {
                const row = Array.isArray(rows) ? rows[0] : rows;
                edgeRows.set(row.reference, { ...row });
                return { error: null };
              }),
              update: vi.fn((patch: any) => {
                const filters: Record<string, string> = {};
                const applyPatch = () => {
                  const prev = edgeRows.get(filters.reference);
                  if (!prev) return { data: null, error: null };
                  if (filters.user_email && String(prev.user_email || "") !== filters.user_email) {
                    return { data: null, error: null };
                  }
                  if (filters.status && String(prev.status || "") !== filters.status) {
                    return { data: null, error: null };
                  }
                  const next = { ...prev, ...patch };
                  edgeRows.set(filters.reference, next);
                  return { data: next, error: null };
                };
                const c: any = {
                  eq: vi.fn((col: string, val: string) => {
                    filters[col] = val;
                    return c;
                  }),
                  select: vi.fn(() => c),
                  maybeSingle: vi.fn(async () => applyPatch()),
                  then: (resolve: any, reject: any) =>
                    Promise.resolve(applyPatch()).then(resolve, reject),
                };
                return c;
              }),
            };
          }
          return makeChain({ data: null, error: null });
        }),
      };

      const edgeA = await edgeMod.handleInitialize(edgeSb, "alice@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: sharedKey,
      });
      const edgeAJson = await edgeA.json();
      expect(edgeA.status).toBe(200);
      expect(edgeAJson.reference).toBe(expectedAlice);

      const edgeAReplay = await edgeMod.handleInitialize(edgeSb, "alice@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: sharedKey,
      });
      const edgeAReplayJson = await edgeAReplay.json();
      expect(edgeAReplay.status).toBe(200);
      expect(edgeAReplayJson.reused).toBe(true);
      expect(edgeAReplayJson.reference).toBe(expectedAlice);

      const edgeB = await edgeMod.handleInitialize(edgeSb, "bob@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        idempotencyKey: sharedKey,
      });
      const edgeBJson = await edgeB.json();
      expect(edgeB.status).toBe(200);
      expect(edgeBJson.reference).toBe(expectedBob);
      expect(edgeAJson.reference).not.toBe(edgeBJson.reference);
    });
  });

  describe("5. Boost (wallet_boost_ & BOOST-) idempotency, Redis-down fail-closed, reference & replay", () => {
    function mockWebBoostDeps(opts: { redisReady: boolean; lockResult?: any; spendResult?: any; refundSpy?: any; initPay?: any; paymentRows?: Map<string, any> }) {
      const redis = makeRedisMock();
      if (opts.lockResult !== undefined) {
        redis.set = vi.fn(async () => {
          if (opts.lockResult === "THROW") throw new Error("Redis down");
          return opts.lockResult;
        });
      }
      const spendSpy = vi.fn(async (_em: string, _amt: number, _r: string, ref: string) =>
        opts.spendResult ?? { success: true, alreadyProcessed: false, newBalance: 15000, reference: ref }
      );
      const refundSpy = opts.refundSpy ?? vi.fn(async () => ({ success: true }));
      const paymentRows = opts.paymentRows ?? new Map<string, any>();

      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: () => opts.redisReady,
        runWithRedisErrorsThrown: vi.fn((cb: () => Promise<any>) => cb()),
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: spendSpy,
        refundWalletDeductionAtomic: refundSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({
        sanitizeRedirectUrl: (u: string) => u,
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          initializePayment:
            opts.initPay ??
            vi.fn(async (args: any) => ({
              authorization_url: `https://checkout.korapay.com/${args.reference}`,
              reference: args.reference,
            })),
        },
      }));
      vi.doMock("@/lib/ads/boostHelpers", () => ({
        applyCampaignBoostDatabaseUpdates: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "payments") {
              return {
                select: vi.fn(() => {
                  let ref = "";
                  const c = makeChain({ data: null, error: null });
                  c.eq = vi.fn((col: string, val: string) => {
                    if (col === "reference") ref = val;
                    return c;
                  });
                  c.maybeSingle = vi.fn(async () => ({ data: paymentRows.get(ref) ?? null, error: null }));
                  return c;
                }),
                insert: vi.fn(async (row: any) => {
                  paymentRows.set(row.reference, { ...row });
                  return { error: null };
                }),
                update: vi.fn((patch: any) => {
                  const filters: Record<string, string> = {};
                  const applyPatch = () => {
                    const prev = paymentRows.get(filters.reference);
                    if (!prev) return { data: null, error: null };
                    if (filters.user_email && String(prev.user_email || "") !== filters.user_email) {
                      return { data: null, error: null };
                    }
                    if (filters.status && String(prev.status || "") !== filters.status) {
                      return { data: null, error: null };
                    }
                    const next = { ...prev, ...patch };
                    paymentRows.set(filters.reference, next);
                    return { data: next, error: null };
                  };
                  const c: any = {
                    eq: vi.fn((col: string, val: string) => {
                      filters[col] = val;
                      return c;
                    }),
                    select: vi.fn(() => c),
                    maybeSingle: vi.fn(async () => applyPatch()),
                    then: (resolve: any, reject: any) =>
                      Promise.resolve(applyPatch()).then(resolve, reject),
                  };
                  return c;
                }),
              };
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      return { spendSpy, refundSpy, paymentRows };
    }

    it("fails closed (503, zero debit) when Redis is down or lock errors, returns 429 on contention, returns reference on success, and 409 without refund on alreadyProcessed", async () => {
      const baseCtx = {
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-1", ad_type: "individual" },
        adId: "ad-1",
        emailLower: "alice@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive" as const,
        updatePayload: { is_boosted: true },
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
        idempotencyKey: "boost-idem-key-1234",
      };

      // Redis down -> 503, zero debit
      const down = mockWebBoostDeps({ redisReady: false });
      const { executeBoostWalletPayment: execDown } = await import("../ads/boostPaymentHandlers");
      const resDown = await execDown(baseCtx);
      expect(resDown.status).toBe(503);
      expect(down.spendSpy).not.toHaveBeenCalled();

      // Redis lock throws -> 503, zero debit
      vi.resetModules();
      const errLock = mockWebBoostDeps({ redisReady: true, lockResult: "THROW" });
      const { executeBoostWalletPayment: execErr } = await import("../ads/boostPaymentHandlers");
      const resErr = await execErr(baseCtx);
      expect(resErr.status).toBe(503);
      expect(errLock.spendSpy).not.toHaveBeenCalled();

      // Lock held -> 429, zero debit
      vi.resetModules();
      const busy = mockWebBoostDeps({ redisReady: true, lockResult: null });
      const { executeBoostWalletPayment: execBusy } = await import("../ads/boostPaymentHandlers");
      const resBusy = await execBusy(baseCtx);
      expect(resBusy.status).toBe(429);
      expect(busy.spendSpy).not.toHaveBeenCalled();

      // Invalid idempotency key -> 400
      vi.resetModules();
      const bad = mockWebBoostDeps({ redisReady: true });
      const { executeBoostWalletPayment: execBad } = await import("../ads/boostPaymentHandlers");
      const resBad = await execBad({ ...baseCtx, idempotencyKey: "bad" });
      expect(resBad.status).toBe(400);
      expect(bad.spendSpy).not.toHaveBeenCalled();

      // Success returns deterministic wallet_boost_<sha256> reference
      const expectedWalletRef = `wallet_boost_${sha256Prefix24("alice@paayh.com", "boost-idem-key-1234")}`;
      vi.resetModules();
      const ok = mockWebBoostDeps({ redisReady: true });
      const { executeBoostWalletPayment: execOk } = await import("../ads/boostPaymentHandlers");
      const resOk = await execOk(baseCtx);
      expect(resOk.status).toBe(200);
      const okBody = await resOk.json();
      expect(okBody.reference).toBe(expectedWalletRef);
      expect(ok.spendSpy.mock.calls[0][3]).toBe(expectedWalletRef);

      // Replay (alreadyProcessed: true) -> 409, zero refund
      vi.resetModules();
      const replay = mockWebBoostDeps({
        redisReady: true,
        spendResult: { success: true, alreadyProcessed: true, newBalance: 15000 },
      });
      const { executeBoostWalletPayment: execReplay } = await import("../ads/boostPaymentHandlers");
      const resReplay = await execReplay(baseCtx);
      expect(resReplay.status).toBe(409);
      const replayBody = await resReplay.json();
      expect(replayBody.already_processed).toBe(true);
      expect(replayBody.reference).toBe(expectedWalletRef);
      expect(replay.refundSpy).not.toHaveBeenCalled();
    });

    it("matches Web and Edge wallet_boost_ and BOOST- deterministic refs and replays pending card boost checkout", async () => {
      const sharedKey = "boost-cross-backend-999";
      const expectedWalletAlice = `wallet_boost_${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedWalletBob = `wallet_boost_${sha256Prefix24("bob@paayh.com", sharedKey)}`;
      const expectedCardAlice = `BOOST-${sha256Prefix24("alice@paayh.com", sharedKey)}`;
      const expectedCardBob = `BOOST-${sha256Prefix24("bob@paayh.com", sharedKey)}`;

      // Web card checkout + pending replay
      const webCardRows = new Map<string, any>();
      mockWebBoostDeps({ redisReady: true, paymentRows: webCardRows });
      const { executeBoostCardCheckout } = await import("../ads/boostPaymentHandlers");
      const cardResA = await executeBoostCardCheckout({
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-1" },
        adId: "ad-1",
        emailLower: "alice@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
        idempotencyKey: sharedKey,
      });
      const cardJsonA = await cardResA.json();
      expect(cardResA.status).toBe(200);
      expect(cardJsonA.reference).toBe(expectedCardAlice);

      const cardReplayA = await executeBoostCardCheckout({
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-1" },
        adId: "ad-1",
        emailLower: "alice@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive",
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
        idempotencyKey: sharedKey,
      });
      const cardReplayJsonA = await cardReplayA.json();
      expect(cardReplayA.status).toBe(200);
      expect(cardReplayJsonA.reused).toBe(true);
      expect(cardReplayJsonA.reference).toBe(expectedCardAlice);

      // Edge manageBoostAndList.ts parity (wallet_boost_ + BOOST-)
      const edgeDeductRefs: string[] = [];
      const edgeCardRows = new Map<string, any>();
      const edgeBoostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
            isAdminEmail: () => false,
          },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "tok" },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: async (_sb: any, _em: string, _amt: number, _action: string, ref: string) => {
              edgeDeductRefs.push(ref);
              return { success: true, alreadyProcessed: false, newBalance: 15000 };
            },
            refundWalletAtomic: async () => ({ success: true }),
          },
          "../_shared/payoutProvider.ts": {
            initializePayment: async (args: any) => ({
              success: true,
              provider: "kora",
              reference: args.reference,
              authorization_url: `https://checkout.korapay.com/${args.reference}`,
            }),
          },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: async () => {},
            invalidateAdBudgetCacheEdge: async () => {},
            invalidateHighlightsPoolCacheEdge: async () => {},
            invalidateUserCampaignsCacheEdge: async () => {},
            syncBiddedAdActivationEdge: async () => {},
          },
          "../_shared/rateLimit.ts": {
            upstashPipeline: async () => [{ result: "OK" }],
          },
          "../_shared/bufferShards.ts": {
            getBufferRoutedAndLegacyKeysEdge: (k: string) => [k],
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: async () => "uid-1",
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
          },
          "../_shared/urlValidation.ts": {
            validateSafeUrl: (u: string) => ({ valid: true, sanitized: u }),
          },
          "../_shared/walletPin.ts": {
            verifyTransactionPinEdge: async () => ({ valid: true }),
          },
          "./analytics.ts": {
            buildEdgeCampaignAnalyticsPayload: () => ({}),
            computeAdSpendMetricsEdge: () => ({}),
          },
          "./engagementPollVote.ts": {
            normalizePollCountsEdge: () => ({}),
            normalizePollOptionsEdge: () => [],
          },
          "./manageBoostPlan.ts": {
            buildBoostPlan: async () => ({
              ok: true,
              totalCost: 5000,
              effectiveCostPerUnit: 25,
              customPriorityNgn: 0,
              addImpNum: 200,
              addDays: 1,
              normalizedBoostFreqCap: 1,
              updateFields: { is_boosted: true, boosted_amount: 5000 },
            }),
          },
          "../_shared/moderation.ts": {
            ACTIVE_MODERATION_REPORT_STATUSES: ["pending"],
            MODERATION_BOOST_FREEZE_THRESHOLD: 3,
            aggregateModerationReportsByAdEdge: () => ({}),
            evaluateBoostModerationHoldEdge: () => ({ hasActiveReports: false }),
          },
        },
        env: {
          UPSTASH_REDIS_REST_URL: "https://redis.example",
          UPSTASH_REDIS_REST_TOKEN: "tok",
        },
      }) as { handleBoostCampaignOrHighlight: (...args: any[]) => Promise<Response> };

      const makeEdgeSb = (ownerEmail: string) => ({
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: vi.fn(() => makeChain({ data: { id: "ad-1", user_email: ownerEmail, ad_type: "individual", status: "active" }, error: null })),
              update: vi.fn(() => makeChain({ data: null, error: null })),
            };
          }
          if (table === "adds") {
            return { update: vi.fn(() => makeChain({ data: null, error: null })) };
          }
          if (table === "ad_reports") return makeChain({ data: [], error: null });
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") return makeChain({ data: { id: "uid-1", security_hold_until: null }, error: null });
          if (table === "payments") {
            return {
              select: vi.fn(() => {
                let ref = "";
                const c = makeChain({ data: null, error: null });
                c.eq = vi.fn((col: string, val: string) => {
                  if (col === "reference") ref = val;
                  return c;
                });
                c.maybeSingle = vi.fn(async () => ({ data: edgeCardRows.get(ref) ?? null, error: null }));
                return c;
              }),
              insert: vi.fn(async (rows: any[]) => {
                const row = Array.isArray(rows) ? rows[0] : rows;
                edgeCardRows.set(row.reference, { ...row });
                return { error: null };
              }),
              update: vi.fn((patch: any) => {
                const filters: Record<string, string> = {};
                const applyPatch = () => {
                  const prev = edgeCardRows.get(filters.reference);
                  if (!prev) return { data: null, error: null };
                  if (filters.user_email && String(prev.user_email || "") !== filters.user_email) {
                    return { data: null, error: null };
                  }
                  if (filters.status && String(prev.status || "") !== filters.status) {
                    return { data: null, error: null };
                  }
                  const next = { ...prev, ...patch };
                  edgeCardRows.set(filters.reference, next);
                  return { data: next, error: null };
                };
                const c: any = {
                  eq: vi.fn((col: string, val: string) => {
                    filters[col] = val;
                    return c;
                  }),
                  select: vi.fn(() => c),
                  maybeSingle: vi.fn(async () => applyPatch()),
                  then: (resolve: any, reject: any) =>
                    Promise.resolve(applyPatch()).then(resolve, reject),
                };
                return c;
              }),
            };
          }
          return makeChain({ data: null, error: null });
        }),
      });

      const ewA = await edgeBoostMod.handleBoostCampaignOrHighlight(makeEdgeSb("alice@paayh.com"), "alice@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "wallet",
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      const ewB = await edgeBoostMod.handleBoostCampaignOrHighlight(makeEdgeSb("bob@paayh.com"), "bob@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "wallet",
        idempotencyKey: sharedKey,
        pin: "4829",
      });
      expect(ewA.status).toBe(200);
      expect(ewB.status).toBe(200);
      expect((await ewA.json()).reference).toBe(expectedWalletAlice);
      expect((await ewB.json()).reference).toBe(expectedWalletBob);
      expect(edgeDeductRefs).toEqual([expectedWalletAlice, expectedWalletBob]);

      const ecA = await edgeBoostMod.handleBoostCampaignOrHighlight(makeEdgeSb("alice@paayh.com"), "alice@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "card",
        idempotencyKey: sharedKey,
      });
      const ecAReplay = await edgeBoostMod.handleBoostCampaignOrHighlight(makeEdgeSb("alice@paayh.com"), "alice@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "card",
        idempotencyKey: sharedKey,
      });
      const ecB = await edgeBoostMod.handleBoostCampaignOrHighlight(makeEdgeSb("bob@paayh.com"), "bob@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "card",
        idempotencyKey: sharedKey,
      });
      expect((await ecA.json()).reference).toBe(expectedCardAlice);
      const ecAReplayJson = await ecAReplay.json();
      expect(ecAReplayJson.reused).toBe(true);
      expect(ecAReplayJson.reference).toBe(expectedCardAlice);
      expect((await ecB.json()).reference).toBe(expectedCardBob);
    });
  });

  describe("6. Review regressions: wallet-pay invalid key 400, whitespace headers, target/spec replay mismatch, 23505 race & failed->pending CAS", () => {
    it("Web wallet-pay returns 400 (zero debit) on explicitly invalid x-idempotency-key or body.idempotencyKey", async () => {
      vi.resetModules();
      const spendSpy = vi.fn(async () => ({ success: true, newBalance: 5000 }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: makeRedisMock(),
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: spendSpy,
        refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "pin:v2:valid"),
      }));
      vi.doMock("@/lib/security/securityHoldHelper", () => ({
        resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
      }));
      vi.doMock("@/lib/ads/pricingEnforcement", () => ({
        validateAndComputeAdPricing: vi.fn(async () => ({
          ok: true,
          adCategory: "individual",
          impressionsCount: 100,
          isBidded: false,
          canonicalRateNgn: 10,
          canonicalTotalCostNgn: 1000,
        })),
      }));
      vi.doMock("@/lib/payment/walletPayActivations", () => ({
        checkWalletAdCapacity: vi.fn(async () => null),
        evaluateHighlightWalletCost: vi.fn(() => ({ ok: true, expectedCost: 1000, dailyRateNgn: 1000 })),
        executeWalletActivation: vi.fn(async () => null),
        isApprovalValidWithin72Hours: vi.fn(() => ({ valid: true })),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "users") {
              return makeChain({
                data: { id: "uid-1", balance: 10000, wallet_pin_hash: "pin:v2:valid", country: "Nigeria", ad_account_status: "active" },
                error: null,
              });
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      const { POST } = await import("../../app/api/payments/wallet-pay/route");
      const adBody = {
        type: "ad",
        amount: 1000,
        pin: "4829",
        metadata: { adData: { adType: "individual", impressions: 100, costPerImpression: 10, campaignDays: 1 } },
      };

      const badHdr = await POST(
        new NextRequest("https://paayh.com/api/payments/wallet-pay", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "bad" },
          body: JSON.stringify(adBody),
        })
      );
      expect(badHdr.status).toBe(400);

      const badBody = await POST(
        new NextRequest("https://paayh.com/api/payments/wallet-pay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...adBody, idempotencyKey: "has space!" }),
        })
      );
      expect(badBody.status).toBe(400);
      expect(spendSpy).not.toHaveBeenCalled();

      // Whitespace header must NOT shadow valid body key
      const validBody = await POST(
        new NextRequest("https://paayh.com/api/payments/wallet-pay", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "   " },
          body: JSON.stringify({ ...adBody, idempotencyKey: "valid-body-key-123" }),
        })
      );
      expect(validBody.status).toBe(200);
      const validJson = await validBody.json();
      expect(validJson.reference).toBe(`wallet_${sha256Prefix24("alice@paayh.com", "valid-body-key-123")}`);
    });

    it("Web initialize rejects different adId replay with 409, recovers from 23505 race, and guards failed->pending CAS", async () => {
      vi.resetModules();
      const key = "init-race-key-2026";
      const expectedRef = `pay_${sha256Prefix24("alice@paayh.com", key)}`;
      const redis = makeRedisMock();
      const paymentRows = new Map<string, any>();
      let forceDuplicateInsertOnce = false;
      let forceFailedCasMiss = false;
      const initSpy = vi.fn(async (args: any) => ({
        authorization_url: `https://checkout.korapay.com/${args.reference}`,
        reference: args.reference,
      }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: redis,
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/security/securityHoldHelper", () => ({
        resolveActiveSecurityHold: vi.fn(async () => ({ active: false })),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({ sanitizeRedirectUrl: (u: string) => u }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/ads/pricingEnforcement", () => ({
        validateAndComputeAdPricing: vi.fn(async () => ({
          ok: true,
          adCategory: "individual",
          impressionsCount: 100,
          isBidded: false,
          canonicalRateNgn: 10,
          canonicalTotalCostNgn: 1000,
        })),
      }));
      vi.doMock("@/lib/ads/capacityEstimator", () => ({
        assessAdDeliveryCapacity: vi.fn(async () => ({ telemetryAvailable: true, allowed: true })),
      }));
      vi.doMock("@/lib/payment/kora", () => ({
        appendPaymentRefToRedirectUrl: (url: string, ref: string) => `${url}?ref=${ref}`,
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { getActiveGateway: () => "kora", initializePayment: initSpy },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "users") {
              return makeChain({
                data: { id: "uid-1", ad_account_status: "active", country: "Nigeria", security_hold_until: null },
                error: null,
              });
            }
            if (table === "adds") {
              return makeChain({
                data: {
                  ad_type: "individual",
                  impressions: 100,
                  cost_per_impression: 10,
                  total_cost: 1000,
                  is_bidded: false,
                  is_admin_post: false,
                  admin_statement: `APPROVED: ${new Date().toISOString()}`,
                  user_email: "alice@paayh.com",
                },
                error: null,
              });
            }
            if (table === "payments") {
              return {
                select: vi.fn(() => {
                  let ref = "";
                  const c = makeChain({ data: null, error: null });
                  c.eq = vi.fn((col: string, val: string) => {
                    if (col === "reference") ref = val;
                    return c;
                  });
                  c.maybeSingle = vi.fn(async () => ({ data: paymentRows.get(ref) ?? null, error: null }));
                  return c;
                }),
                insert: vi.fn(async (row: any) => {
                  if (forceDuplicateInsertOnce) {
                    forceDuplicateInsertOnce = false;
                    paymentRows.set(row.reference, {
                      ...row,
                      status: "pending",
                      metadata: { ...row.metadata, authorization_url: "https://checkout.korapay.com/winner" },
                    });
                    return { error: { code: "23505", message: "duplicate key" } };
                  }
                  paymentRows.set(row.reference, { ...row });
                  return { error: null };
                }),
                update: vi.fn((patch: any) => {
                  const filters: Record<string, string> = {};
                  const apply = () => {
                    if (forceFailedCasMiss && filters.status === "failed") {
                      return { data: null, error: null };
                    }
                    const prev = paymentRows.get(filters.reference);
                    if (!prev) return { data: null, error: null };
                    if (filters.status && prev.status !== filters.status) return { data: null, error: null };
                    const next = { ...prev, ...patch };
                    paymentRows.set(filters.reference, next);
                    return { data: next, error: null };
                  };
                  const c: any = {
                    eq: vi.fn((col: string, val: string) => {
                      filters[col] = val;
                      return c;
                    }),
                    select: vi.fn(() => c),
                    maybeSingle: vi.fn(async () => apply()),
                    then: (res: any, rej: any) => Promise.resolve(apply()).then(res, rej),
                  };
                  return c;
                }),
              };
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      const { POST } = await import("../../app/api/payments/initialize/route");

      // 1. First publish_ad for ad-1 succeeds
      const r1 = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": key },
          body: JSON.stringify({ type: "publish_ad", amount: 1000, metadata: { adId: "ad-1" } }),
        })
      );
      expect(r1.status).toBe(200);

      // 2. Replay same key for ad-2 MUST return 409, not ad-1's checkout URL
      const rMismatch = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": key },
          body: JSON.stringify({ type: "publish_ad", amount: 1000, metadata: { adId: "ad-2" } }),
        })
      );
      expect(rMismatch.status).toBe(409);

      // 3. Redis empty + 23505 race returns winner's pending checkout URL (never 500)
      redis.store.clear();
      paymentRows.clear();
      forceDuplicateInsertOnce = true;
      const rRace = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": key },
          body: JSON.stringify({ type: "publish_ad", amount: 1000, metadata: { adId: "ad-1" } }),
        })
      );
      expect(rRace.status).toBe(200);
      const raceBody = await rRace.json();
      expect(raceBody.reused).toBe(true);
      expect(raceBody.authorization_url).toBe("https://checkout.korapay.com/winner");

      // 4. Concurrent failed->pending CAS miss returns 409 without invoking initializePayment again
      const callsBeforeCas = initSpy.mock.calls.length;
      redis.store.clear();
      paymentRows.set(expectedRef, {
        user_email: "alice@paayh.com",
        reference: expectedRef,
        type: "publish_ad",
        amount: 1000,
        status: "failed",
        metadata: { adId: "ad-1" },
      });
      forceFailedCasMiss = true;
      const rCasMiss = await POST(
        new NextRequest("https://paayh.com/api/payments/initialize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": key },
          body: JSON.stringify({ type: "publish_ad", amount: 1000, metadata: { adId: "ad-1" } }),
        })
      );
      expect(rCasMiss.status).toBe(409);
      expect(initSpy.mock.calls.length).toBe(callsBeforeCas);
    });

    it("Web & Edge boost card checkout reject changed additional_impressions at same totalCost and recover from 23505", async () => {
      const key = "boost-spec-mismatch-2026";
      const expectedRef = `BOOST-${sha256Prefix24("alice@paayh.com", key)}`;
      const webCardRows = new Map<string, any>();
      let insertDup = false;
      const initSpy = vi.fn(async (args: any) => ({
        authorization_url: `https://checkout.korapay.com/${args.reference}`,
        reference: args.reference,
      }));

      vi.resetModules();
      vi.doMock("@/lib/redis", () => ({ default: makeRedisMock(), isRedisReady: () => true }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        spendWalletBalanceAtomic: vi.fn(),
        refundWalletDeductionAtomic: vi.fn(),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "uid-1"),
      }));
      vi.doMock("@/lib/security/redirectHelper", () => ({ sanitizeRedirectUrl: (u: string) => u }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({ PayoutProvider: { initializePayment: initSpy } }));
      vi.doMock("@/lib/ads/boostHelpers", () => ({ applyCampaignBoostDatabaseUpdates: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "payments") {
              return {
                select: vi.fn(() => {
                  let ref = "";
                  const c = makeChain({ data: null, error: null });
                  c.eq = vi.fn((col: string, val: string) => {
                    if (col === "reference") ref = val;
                    return c;
                  });
                  c.maybeSingle = vi.fn(async () => ({ data: webCardRows.get(ref) ?? null, error: null }));
                  return c;
                }),
                insert: vi.fn(async (row: any) => {
                  if (insertDup) {
                    insertDup = false;
                    webCardRows.set(row.reference, {
                      ...row,
                      status: "pending",
                      metadata: { ...row.metadata, paymentUrl: "https://checkout.korapay.com/boost-win" },
                    });
                    return { error: { code: "23505", message: "duplicate key" } };
                  }
                  webCardRows.set(row.reference, { ...row });
                  return { error: null };
                }),
                update: vi.fn((patch: any) => {
                  const filters: Record<string, string> = {};
                  const apply = () => {
                    const prev = webCardRows.get(filters.reference);
                    if (!prev) return { data: null, error: null };
                    if (filters.status && prev.status !== filters.status) return { data: null, error: null };
                    const next = { ...prev, ...patch };
                    webCardRows.set(filters.reference, next);
                    return { data: next, error: null };
                  };
                  const c: any = {
                    eq: vi.fn((col: string, val: string) => {
                      filters[col] = val;
                      return c;
                    }),
                    select: vi.fn(() => c),
                    maybeSingle: vi.fn(async () => apply()),
                    then: (res: any, rej: any) => Promise.resolve(apply()).then(res, rej),
                  };
                  return c;
                }),
              };
            }
            return makeChain({ data: null, error: null });
          }),
        },
      }));

      const { executeBoostCardCheckout } = await import("../ads/boostPaymentHandlers");
      const baseCtx = {
        req: new NextRequest("https://paayh.com/api/campaigns/boost", { method: "POST" }),
        ad: { id: "ad-1" },
        adId: "ad-1",
        emailLower: "alice@paayh.com",
        isHighlight: false,
        sourceTable: "addsactive" as const,
        updatePayload: {},
        effectiveCost: 25,
        adFloorRate: 15,
        totalCost: 5000,
        addImpressionsNum: 200,
        addDaysNum: 1,
        idempotencyKey: key,
      };
      const first = await executeBoostCardCheckout(baseCtx);
      expect(first.status).toBe(200);

      // Same totalCost (5000), different impressions (500 @ 10) -> MUST 409
      const mismatch = await executeBoostCardCheckout({
        ...baseCtx,
        addImpressionsNum: 500,
        effectiveCost: 10,
      });
      expect(mismatch.status).toBe(409);

      // 23505 insert race returns winner's URL instead of 500
      webCardRows.clear();
      insertDup = true;
      const race = await executeBoostCardCheckout(baseCtx);
      expect(race.status).toBe(200);
      const raceJson = await race.json();
      expect(raceJson.reused).toBe(true);
      expect(raceJson.paymentUrl).toBe("https://checkout.korapay.com/boost-win");
      expect(raceJson.boostReference).toBe(expectedRef);

      // Edge manageBoostAndList.ts also rejects changed additional_impressions at same totalCost
      const edgeCardRows = new Map<string, any>([
        [
          expectedRef,
          {
            user_email: "alice@paayh.com",
            reference: expectedRef,
            type: "boost_campaign",
            amount: 5000,
            status: "pending",
            metadata: {
              ad_id: "ad-1",
              additional_impressions: 200,
              additional_days: 1,
              cost_per_impression: 25,
              paymentUrl: `https://checkout.korapay.com/${expectedRef}`,
            },
          },
        ],
      ]);
      const edgeBoostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": { errorResponse: makeErrorResponse, jsonResponse: makeJsonResponse, isAdminEmail: () => false },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "tok" },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
          "../_shared/paymentActivation.ts": { deductWalletAtomic: async () => ({ success: true }), refundWalletAtomic: async () => ({ success: true }) },
          "../_shared/payoutProvider.ts": { initializePayment: initSpy },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: async () => {},
            invalidateAdBudgetCacheEdge: async () => {},
            invalidateHighlightsPoolCacheEdge: async () => {},
            invalidateUserCampaignsCacheEdge: async () => {},
            syncBiddedAdActivationEdge: async () => {},
          },
          "../_shared/rateLimit.ts": { upstashPipeline: async () => [{ result: "OK" }] },
          "../_shared/bufferShards.ts": { getBufferRoutedAndLegacyKeysEdge: (k: string) => [k] },
          "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => "uid-1" },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: (u: string) => ({ valid: true, sanitized: u }) },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
          "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: () => ({}), computeAdSpendMetricsEdge: () => ({}) },
          "./engagementPollVote.ts": { normalizePollCountsEdge: () => ({}), normalizePollOptionsEdge: () => [] },
          "./manageBoostPlan.ts": {
            buildBoostPlan: async () => ({
              ok: true,
              totalCost: 5000,
              effectiveCostPerUnit: 10,
              customPriorityNgn: 0,
              addImpNum: 500,
              addDays: 1,
              normalizedBoostFreqCap: 1,
              updateFields: { is_boosted: true },
            }),
          },
          "../_shared/moderation.ts": {
            ACTIVE_MODERATION_REPORT_STATUSES: ["pending"],
            MODERATION_BOOST_FREEZE_THRESHOLD: 3,
            aggregateModerationReportsByAdEdge: () => ({}),
            evaluateBoostModerationHoldEdge: () => ({ hasActiveReports: false }),
          },
        },
        env: { UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "tok" },
      }) as { handleBoostCampaignOrHighlight: (...args: any[]) => Promise<Response> };

      const edgeSb = {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return makeChain({ data: { id: "ad-1", user_email: "alice@paayh.com", ad_type: "individual", status: "active" }, error: null });
          }
          if (table === "ad_reports") return makeChain({ data: [], error: null });
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "users") return makeChain({ data: { id: "uid-1", security_hold_until: null }, error: null });
          if (table === "payments") {
            return {
              select: vi.fn(() => {
                let ref = "";
                const c = makeChain({ data: null, error: null });
                c.eq = vi.fn((col: string, val: string) => {
                  if (col === "reference") ref = val;
                  return c;
                });
                c.maybeSingle = vi.fn(async () => ({ data: edgeCardRows.get(ref) ?? null, error: null }));
                return c;
              }),
            };
          }
          return makeChain({ data: null, error: null });
        }),
      };
      const edgeMismatch = await edgeBoostMod.handleBoostCampaignOrHighlight(edgeSb, "alice@paayh.com", "boost_ad", {
        adId: "ad-1",
        paymentMethod: "card",
        idempotencyKey: key,
      });
      expect(edgeMismatch.status).toBe(409);
    });

    it("Edge payments-action/index.ts & campaigns-action/index.ts forward x-idempotency-key even when body key is whitespace", async () => {
      const capturedTransferBodies: any[] = [];
      let paymentsServeHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/payments-action/index.ts", {
        moduleExports: {
          "https://deno.land/std@0.224.0/http/server.ts": {
            serve: (fn: (req: Request) => Promise<Response>) => {
              paymentsServeHandler = fn;
            },
          },
          "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: async () => ({ blocked: false }),
            getVerifiedUserEmail: async () => "alice@paayh.com",
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }) },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: async () => ({ allowed: true }) },
          "./handlers.ts": {
            handleGetBeneficiaries: async () => makeJsonResponse({ ok: true }),
            handleInitialize: async (_sb: any, _em: string, b: any) => {
              capturedTransferBodies.push({ action: "initialize", body: b });
              return makeJsonResponse({ ok: true });
            },
            handleResolveRecipient: async () => makeJsonResponse({ ok: true }),
            handleTransfer: async (_sb: any, _em: string, b: any) => {
              capturedTransferBodies.push({ action: "transfer", body: b });
              return makeJsonResponse({ ok: true });
            },
            handleVerify: async () => makeJsonResponse({ ok: true }),
            handleWalletPay: async (_sb: any, _em: string, b: any) => {
              capturedTransferBodies.push({ action: "wallet_pay", body: b });
              return makeJsonResponse({ ok: true });
            },
          },
        },
      });
      expect(paymentsServeHandler).toBeTruthy();
      await paymentsServeHandler!(
        new Request("https://example.supabase.co/functions/v1/payments-action", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hdr-trf-123456" },
          body: JSON.stringify({ action: "transfer", idempotencyKey: "   ", amount: 500 }),
        })
      );
      await paymentsServeHandler!(
        new Request("https://example.supabase.co/functions/v1/payments-action", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hdr-init-123456" },
          body: JSON.stringify({ action: "initialize", amount: 500 }),
        })
      );
      expect(capturedTransferBodies).toEqual([
        { action: "transfer", body: { action: "transfer", idempotencyKey: "hdr-trf-123456", amount: 500 } },
        { action: "initialize", body: { action: "initialize", amount: 500, idempotencyKey: "hdr-init-123456" } },
      ]);

      const capturedBoostBodies: any[] = [];
      let campaignsServeHandler: ((req: Request) => Promise<Response>) | null = null;
      loadEdgeModule("supabase/functions/campaigns-action/index.ts", {
        moduleExports: {
          "https://deno.land/std@0.224.0/http/server.ts": {
            serve: (fn: (req: Request) => Promise<Response>) => {
              campaignsServeHandler = fn;
            },
          },
          "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: async () => ({ blocked: false }),
            getVerifiedUserEmail: async () => "alice@paayh.com",
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJsonResponse,
            withCors: (r: Response) => r,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }) },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls: async () => ({ allowed: true }) },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: () => {} },
          "./engagement.ts": {},
          "./feed.ts": {},
          "./manage.ts": {
            handleBoostCampaignOrHighlight: async (_sb: any, _em: string, action: string, b: any) => {
              capturedBoostBodies.push({ action, body: b });
              return makeJsonResponse({ ok: true });
            },
            handleCheckCapacity: async () => makeJsonResponse({ ok: true }),
            handleListCampaigns: async () => makeJsonResponse({ ok: true }),
            handleSubmitAd: async () => makeJsonResponse({ ok: true }),
            handleSubmitHighlight: async () => makeJsonResponse({ ok: true }),
          },
          "./bookmarks.ts": {},
          "./pitch.ts": {},
        },
      });
      expect(campaignsServeHandler).toBeTruthy();
      await campaignsServeHandler!(
        new Request("https://example.supabase.co/functions/v1/campaigns-action", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hdr-bst-123456" },
          body: JSON.stringify({ action: "boost_ad", idempotencyKey: "   ", adId: "ad-1" }),
        })
      );
      expect(capturedBoostBodies).toEqual([
        { action: "boost_ad", body: { action: "boost_ad", idempotencyKey: "hdr-bst-123456", adId: "ad-1" } },
      ]);
    });
  });
});
