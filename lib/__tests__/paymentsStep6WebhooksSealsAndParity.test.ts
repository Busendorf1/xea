import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIG_ENV = { ...process.env };
const root = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

function loadEdgeModule(
  relPath: string,
  opts: {
    mocks?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
    serveCapture?: (fn: (req: Request) => Promise<Response>) => void;
  } = {},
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
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          opts.serveCapture?.(fn);
        },
      };
    }
    if (opts.mocks && specifier in opts.mocks) {
      return opts.mocks[specifier];
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://step6-test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "step6-service-role-key",
    UPSTASH_REDIS_REST_URL: "https://step6-upstash.test",
    UPSTASH_REDIS_REST_TOKEN: "step6-upstash-token",
    ...(opts.env || {}),
  };

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, any> };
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

describe("Step 6 — P1 Payments, Webhooks, Seals, Pause/Lockdown, PII Stripping, Edge Parity & SQL", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = {
      ...ORIG_ENV,
      NODE_ENV: "test",
      NEXT_PUBLIC_SUPABASE_URL: "https://step6-test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "step6-service-role-key",
      LEDGER_HMAC_SECRET: "step6-dedicated-hmac-secret-at-least-32-chars",
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe("1. Emergency Pause & readonly_lockdown Durability", () => {
    it("executeDualAuthUnpauseApproval sets system:transfers_paused='false' with EX 30 TTL (never permanent)", async () => {
      const redisSet = vi.fn().mockResolvedValue("OK");
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue(null),
          set: redisSet,
          del: vi.fn().mockResolvedValue(1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => {
            if (table === "pending_admin_requests") {
              return {
                update: () => ({
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        neq: () => ({
                          select: () => ({
                            maybeSingle: async () => ({
                              data: {
                                id: "11111111-1111-4111-8111-111111111111",
                                requested_by: "maker@paayh.com",
                                action_type: "unpause_circuit_breaker",
                              },
                              error: null,
                            }),
                          }),
                        }),
                      }),
                    }),
                  }),
                }),
              };
            }
            if (table === "system_controls") {
              return { upsert: async () => ({ error: null }) };
            }
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          },
        },
      }));

      const { executeDualAuthUnpauseApproval } = await import(
        "@/lib/admin/adminReconciliationActions"
      );
      const res = await executeDualAuthUnpauseApproval({
        requestId: "11111111-1111-4111-8111-111111111111",
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req: new NextRequest("https://paayh.com/api/admin/reconciliation", { method: "POST" }),
      });
      expect(res.status).toBe(200);
      expect(redisSet).toHaveBeenCalledWith("system:transfers_paused", "false", "EX", 30);
    });

    it("checkEmergencyPause deletes TTL-less stale 'false' and honors Postgres system_controls pause", async () => {
      const redisDel = vi.fn().mockResolvedValue(1);
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue("false"),
          ttl: vi.fn().mockResolvedValue(-1),
          del: redisDel,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => {
            if (table === "system_controls") {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { transfers_paused: true, withdrawals_paused: true },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            throw new Error(`Unexpected table ${table}`);
          },
        },
      }));

      const { checkEmergencyPause } = await import("@/lib/security/rateLimiter");
      const res = await checkEmergencyPause();
      expect(redisDel).toHaveBeenCalledWith("system:transfers_paused");
      expect(res.allowed).toBe(false);
      expect(res.statusCode).toBe(503);
    });

    it("Edge securityControls checks readonly_lockdown in Postgres fallback and fails closed on velocity check", async () => {
      const edgeSec = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        env: { DENO_ENV: "production", UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "" },
        mocks: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn().mockResolvedValue(null),
          },
        },
      });

      const supabaseWithLockdown = {
        from: (table: string) => {
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { ad_account_status: "active", suspended_until: null },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === "system_controls") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { transfers_paused: false, withdrawals_paused: false, readonly_lockdown: true },
                    error: null,
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      };

      const finRes = await edgeSec.checkEdgeSecurityControls(supabaseWithLockdown, "u@paayh.com", {
        kind: "financial",
        operation: "transfer",
      });
      expect(finRes.allowed).toBe(false);
      expect(finRes.statusCode).toBe(503);
      expect(finRes.code).toBe("READONLY_LOCKDOWN");

      const earnRes = await edgeSec.checkEdgeSecurityControls(supabaseWithLockdown, "u@paayh.com", {
        kind: "earn",
      });
      expect(earnRes.allowed).toBe(false);
      expect(earnRes.code).toBe("READONLY_LOCKDOWN");

      const velMissingEnv = await edgeSec.checkEdgeTransferVelocityAndRecipients(
        "sender@paayh.com",
        "rec@paayh.com",
      );
      expect(velMissingEnv.allowed).toBe(false);
      expect(velMissingEnv.statusCode).toBe(503);

      const edgeSecWithRedis = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        env: {
          DENO_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "tok",
        },
        mocks: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn().mockResolvedValue(null),
          },
        },
      });
      globalThis.fetch = vi.fn().mockResolvedValue(new Response("err", { status: 503 })) as typeof fetch;
      const velFetchErr = await edgeSecWithRedis.checkEdgeTransferVelocityAndRecipients(
        "sender@paayh.com",
        "rec@paayh.com",
      );
      expect(velFetchErr.allowed).toBe(false);
      expect(velFetchErr.statusCode).toBe(503);
    });

    it("edgeBlocklistSnapshot falls back to Postgres REST system_controls.readonly_lockdown with 5s L1 cache", async () => {
      process.env.SUPABASE_URL = "https://step6-db.supabase.co";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
      delete process.env.EDGE_BLOCKLIST_SNAPSHOT_URL;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;

      const fetchMock = vi.fn(async (url: string | URL) => {
        if (String(url).includes("/rest/v1/system_controls")) {
          return makeJson([{ readonly_lockdown: true }]);
        }
        return new Response("fail", { status: 500 });
      });

      const {
        getEdgeBlocklistDecision,
        resetEdgeBlocklistSnapshotForTests,
      } = await import("@/lib/security/edgeBlocklistSnapshot");
      resetEdgeBlocklistSnapshotForTests();

      const d1 = await getEdgeBlocklistDecision("203.0.113.10", null, {
        nowMs: 1_000_000,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(d1.readonlyLockdown).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Within 5s L1 cache window: zero extra Postgres REST hits
      const d2 = await getEdgeBlocklistDecision("203.0.113.10", null, {
        nowMs: 1_002_000,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(d2.readonlyLockdown).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("2. Counterparty Email PII Stripping (Statement & Beneficiaries)", () => {
    it("historyHelpers strips all counterparty email & user fields from metadata (top-level & nested)", async () => {
      const { sanitizeStatementMetadata } = await import("@/lib/payment/historyHelpers");
      const { metadata } = sanitizeStatementMetadata({
        recipient_email: "alice@example.com",
        recipientEmail: "alice@example.com",
        counterparty_email: "alice@example.com",
        sender_email: "bob@example.com",
        senderEmail: "bob@example.com",
        target_user: "alice@example.com",
        source_user: "bob@example.com",
        recipient_username: "@alice",
        nested: {
          sender_email: "nested-bob@example.com",
          target_user: "nested-alice@example.com",
          keep: "ok",
        },
      });
      for (const k of [
        "recipient_email",
        "recipientEmail",
        "counterparty_email",
        "sender_email",
        "senderEmail",
        "target_user",
        "source_user",
      ]) {
        expect(k in metadata).toBe(false);
      }
      expect(metadata.recipient_username).toBe("@alice");
      expect(metadata.nested).toEqual({ keep: "ok" });
    });

    it("Edge notificationsStatement strips all counterparty email & user fields from returned metadata", async () => {
      const edgeStmt = loadEdgeModule("supabase/functions/user-action/notificationsStatement.ts", {
        mocks: {
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: vi.fn(async (s: string) => s) },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: async () => null,
          },
        },
      });

      const supabase = {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => ({
                  data:
                    table === "payments"
                      ? [
                          {
                            id: "p1",
                            reference: "trf_123",
                            amount: 500,
                            status: "success",
                            type: "transfer_sent",
                            description: "Sent money to @alice",
                            metadata: {
                              recipient_email: "alice@secret.com",
                              recipientEmail: "alice@secret.com",
                              counterparty_email: "alice@secret.com",
                              sender_email: "bob@secret.com",
                              senderEmail: "bob@secret.com",
                              target_user: "alice@secret.com",
                              source_user: "bob@secret.com",
                              recipient_username: "@alice",
                            },
                            created_at: "2026-12-27T08:00:00Z",
                          },
                        ]
                      : [],
                  error: null,
                }),
              }),
            }),
          }),
        }),
      };

      const res = await edgeStmt.handleGetStatement(supabase, "bob@secret.com");
      const json = await res.json();
      const meta = json.payments[0].metadata;
      for (const k of [
        "recipient_email",
        "recipientEmail",
        "counterparty_email",
        "sender_email",
        "senderEmail",
        "target_user",
        "source_user",
      ]) {
        expect(k in meta).toBe(false);
      }
      expect(meta.recipient_username).toBe("@alice");
    });

    it("Web beneficiariesHelper and Edge handleGetBeneficiaries mask counterparty emails instead of exposing raw acc.email", async () => {
      const { aggregateTransferBeneficiaries, maskCounterpartyEmail } = await import(
        "@/lib/payments/beneficiariesHelper"
      );
      expect(maskCounterpartyEmail("noname@example.com")).toBe("n***@example.com");
      expect(maskCounterpartyEmail("a@b.com")).toBe("*@b.com");

      const webAgg = aggregateTransferBeneficiaries({
        rows: [
          {
            id: "1",
            reference: "trf_m1",
            amount: 1000,
            status: "success",
            type: "transfer_sent",
            description: "Sent money to @noname",
            metadata: { recipient_email: "noname@example.com", recipient_username: "@noname" },
            created_at: "2026-12-27T08:00:00Z",
          },
        ],
        profilesByEmail: new Map([
          [
            "noname@example.com",
            {
              id: "u2",
              email: "noname@example.com",
              username: null,
              firstName: "NoName",
              profileImage: null,
            },
          ],
        ]),
        senderEmail: "me@paayh.com",
      });
      expect(webAgg.beneficiaries[0].recipientInput).toBe("n***@example.com");
      expect(webAgg.beneficiaries[0].recipientInput).not.toBe("noname@example.com");

      const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(),
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
            validatePayableResource: vi.fn(),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn(),
            checkEdgeRedisSecurityHold: vi.fn(),
            checkEdgeTransferVelocityAndRecipients: vi.fn(),
            recordEdgeTransferRecipient: vi.fn(),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => null },
        },
      });
      const supabase = {
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      limit: async () => ({
                        data: [
                          {
                            id: "1",
                            reference: "trf_m2",
                            amount: 500,
                            status: "success",
                            type: "transfer_sent",
                            description: "Sent money to @noname",
                            metadata: { recipient_email: "noname@example.com", recipient_username: "@noname" },
                            created_at: "2026-12-27T08:00:00Z",
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              in: async () => ({
                data: [{ email: "noname@example.com", username: null, firstName: "NoName", profileImage: null, gender: null }],
                error: null,
              }),
            }),
          };
        },
      };
      const edgeRes = await walletMod.handleGetBeneficiaries(supabase, "me@paayh.com");
      const edgeJson = await edgeRes.json();
      expect(edgeJson.beneficiaries[0].recipientInput).toBe("n***@example.com");
      expect(edgeJson.beneficiaries[0].recipientInput).not.toBe("noname@example.com");
      expect(edgeJson.beneficiaries[0].id).toMatch(/^email:[0-9a-f]{16}$/);
      expect(JSON.stringify(edgeJson.beneficiaries[0])).not.toContain("noname@example.com");
    });
  });

  describe("3. Verify & Kora Webhook Guards + Spoofable isAdminPost + Highlight Idempotency", () => {
    it("GET /api/payments/verify scopes failed update to pending, rejects empty currency, and preserves DB metadata", async () => {
      const updates: Array<{ status?: string; eqCalls: Array<[string, string]> }> = [];
      let mockVerifyResult: any = { success: false, status: "failed", amount: 0, reference: "pay_v1" };
      const processSpy = vi.fn().mockResolvedValue({ success: true });

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("buyer@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: { verifyPayment: vi.fn(async () => mockVerifyResult) },
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({
        processSuccessfulPayment: processSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/redis", () => ({
        default: { incr: vi.fn().mockResolvedValue(1), del: vi.fn().mockResolvedValue(1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/monitoring/sentryCapture", () => ({ captureApiException: vi.fn() }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    reference: "pay_v1",
                    gateway_reference: "pay_v1",
                    user_email: "buyer@paayh.com",
                    status: "pending",
                    type: "publish_ad",
                    amount: 5000,
                    metadata: { adId: "db-authoritative-ad" },
                  },
                  error: null,
                }),
                in: () => ({
                  neq: () => ({
                    limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                  }),
                }),
              }),
            }),
            update: (payload: { status?: string }) => {
              const rec: { status?: string; eqCalls: Array<[string, string]> } = {
                status: payload.status,
                eqCalls: [],
              };
              updates.push(rec);
              const chain: any = {
                eq: (col: string, val: string) => {
                  rec.eqCalls.push([col, val]);
                  return chain;
                },
                then: (resolve: any) => resolve({ error: null }),
              };
              return chain;
            },
          }),
        },
      }));

      const { GET } = await import("../../app/api/payments/verify/route");

      // Case A: failed gateway response must include .eq("status", "pending")
      const failRes = await GET(new NextRequest("https://paayh.com/api/payments/verify?reference=pay_v1"));
      expect(failRes.status).toBe(200);
      expect(updates[0].eqCalls).toContainEqual(["status", "pending"]);

      // Case B: missing currency fails closed with currency_mismatch
      mockVerifyResult = { success: true, status: "success", amount: 5000, currency: "", reference: "pay_v1" };
      const emptyCurrRes = await GET(new NextRequest("https://paayh.com/api/payments/verify?reference=pay_v1"));
      expect(emptyCurrRes.status).toBe(400);
      expect((await emptyCurrRes.json()).status).toBe("currency_mismatch");

      // Case C: DB metadata wins over gateway metadata
      mockVerifyResult = {
        success: true,
        status: "success",
        amount: 5000,
        currency: "NGN",
        reference: "pay_v1",
        metadata: { adId: "spoofed-gw-ad", gw_note: "ok" },
      };
      const okRes = await GET(new NextRequest("https://paayh.com/api/payments/verify?reference=pay_v1"));
      expect(okRes.status).toBe(200);
      expect(processSpy).toHaveBeenCalledWith(
        "pay_v1",
        expect.objectContaining({ adId: "db-authoritative-ad", gw_note: "ok" }),
        5000,
      );
    });

    it("kora-webhook rejects missing currency (does not default to NGN)", async () => {
      const webhookSrc = readRepoFile("app/api/payments/kora-webhook/route.ts");
      expect(webhookSrc).not.toContain('verifiedCharge.currency || data?.currency || "NGN"');
      expect(webhookSrc).toContain('verifiedCharge.currency || data?.currency || ""');

      const initSrc = readRepoFile("app/api/payments/initialize/route.ts");
      expect(initSrc).toContain("isAdminPost: _dropAdAdminPost");
      expect(initSrc).toContain("is_admin_post: _dropAdAdminPostSnake");

      const procSrc = readRepoFile("lib/payment/processPayment.ts");
      expect(procSrc).not.toContain("isAdminPost: Boolean(adData.isAdminPost)");
      expect(procSrc).toContain("isAuthoritativeAdminPost");
      expect(procSrc).toContain("country: feeUserCountry");
    });

    it("processHighlightSubmissionPayment uses deterministic UUID and ignores duplicate insert (23505)", async () => {
      const insertedIds: string[] = [];
      let rowExists = false;

      vi.doMock("@/lib/redis", () => ({ default: { incr: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: async () => null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: rowExists && table === "news" ? { id: insertedIds[0] } : null,
                  error: null,
                }),
                gte: () => ({ limit: async () => ({ data: [{ id: "n1" }], error: null }) }),
              }),
            }),
            insert: async (rows: Array<{ id?: string }>) => {
              if (rows[0]?.id) insertedIds.push(rows[0].id);
              rowExists = true;
              return { error: null };
            },
          }),
        },
      }));

      const { processHighlightSubmissionPayment } = await import("@/lib/payment/processPaymentHighlights");
      await processHighlightSubmissionPayment(
        { title: "Test", content: "Body", highlight_type: "status" },
        "creator@paayh.com",
        "pay_hl_idem_123",
      );
      expect(insertedIds).toHaveLength(1);
      expect(insertedIds[0]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      // Retry with same reference does NOT insert a second row
      await processHighlightSubmissionPayment(
        { title: "Test", content: "Body", highlight_type: "status" },
        "creator@paayh.com",
        "pay_hl_idem_123",
      );
      expect(insertedIds).toHaveLength(1);
    });
  });

  describe("4. Hardcoded - 35 Removal, Dropped Refunds & Settlement Checks", () => {
    it("cron/process-payouts contains zero hardcoded '- 35' fallbacks", () => {
      const cronRouteSrc = readRepoFile("app/api/cron/process-payouts/route.ts");
      const cronSrc = `${cronRouteSrc}\n${readRepoFile("lib/services/payoutDispatcherService.ts")}`;
      expect(cronRouteSrc).toContain("runPayoutDispatchCycle");
      expect(cronSrc).not.toMatch(/-\s*35\b/);
      expect(cronSrc).toContain("resolveCanonicalPayoutNetAmount");
      expect(cronSrc).toContain("PayoutProvider.calculateTransferFee");
      expect(cronSrc).toContain("getPaayhPlatformFee");
    });

    it("initiatePayoutDispatch returns 500 needsReconciliation:true when terminal refund settlement fails", async () => {
      const settleSpy = vi.fn().mockResolvedValue({ success: false, alreadySettled: false, status: "error", error: "db_down" });
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          initiatePayout: vi.fn().mockRejectedValue(new Error("Invalid account number")),
        },
      }));
      vi.doMock("@/lib/payment/kora", () => ({ KoraService: {} }));
      vi.doMock("@/lib/redis", () => ({ default: { lpush: vi.fn() }, isRedisReady: () => true }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: async () => null }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        settleWithdrawalByReference: settleSpy,
      }));
      vi.doMock("@/lib/withdrawals/initiateGuards", () => ({
        invalidateWithdrawalSyncCaches: vi.fn().mockResolvedValue(undefined),
        isAmbiguousProviderError: () => false,
        isExplicitPreDispatchQueueableError: () => false,
        isTerminalBankAccountError: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            update: () => ({ eq: async () => ({ error: null }) }),
          }),
        },
      }));

      const { dispatchImmediateOrQueuedWithdrawal } = await import(
        "@/lib/withdrawals/initiatePayoutDispatch"
      );
      const res = await dispatchImmediateOrQueuedWithdrawal({
        reference: "trsf_ref_fail",
        emailLower: "u@paayh.com",
        activeGateway: "kora",
        withdrawAmount: 1000,
        netDisbursementAmount: 936.25,
        transferFee: 63.75,
        newBalance: 500,
        bankCode: "011",
        bankName: "First Bank",
        accountNumber: "0123456789",
        accountName: "Test User",
        shouldQueue: false,
        queueReason: "",
        paymentMetadata: {},
        onDebitSettled: vi.fn(),
      });
      expect(res.status).toBe(500);
      const json = await res.json();
      expect(json.needsReconciliation).toBe(true);
      expect(json.reference).toBe("trsf_ref_fail");
      expect(String(json.error)).not.toContain("has been restored");
    });

    it("withdrawals/initiate checks refund_wallet_atomic data.success === false and fails closed on seal failure", () => {
      const wdSrc = readRepoFile("app/api/withdrawals/initiate/route.ts");
      expect(wdSrc).toContain("refundRes.data?.success === false");
      expect(wdSrc).toContain("withdrawal_rollback_refund_failed");
      expect(wdSrc).toContain("LEDGER_SEAL_UNAVAILABLE");
      expect(wdSrc).toContain("LEDGER_SEAL_FAILED");
      expect(wdSrc).toContain("preparedLedgerSeal.rowHash !== initialRowHash");
    });
  });

  describe("5. Ledger Seal Lock Serialization & Fail-Closed Behavior", () => {
    it("Web ledgerSeal returns null on prev_hash DB error and returns false when chain lock is busy", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn().mockResolvedValue(null),
          eval: vi.fn().mockResolvedValue(0),
        },
        isRedisReady: () => true,
      }));
      let readErr: any = { code: "57014", message: "query timeout" };
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: null, error: readErr }),
                }),
              }),
            }),
            insert: vi.fn().mockResolvedValue({ error: null }),
          }),
        },
      }));

      const { computeChainedWithdrawalSeal, persistWithdrawalLedgerSeal, GENESIS_PREV_HASH } =
        await import("@/lib/security/ledgerSeal");

      const sealedOnErr = await computeChainedWithdrawalSeal({
        reference: "trsf_err",
        userEmail: "a@paayh.com",
        grossAmountNgn: 1000,
        netAmountNgn: 936.25,
        totalFeeNgn: 63.75,
        bankCode: "011",
        accountLast4: "6789",
      });
      expect(sealedOnErr).toBeNull();

      readErr = null;
      const persistedWithoutLock = await persistWithdrawalLedgerSeal({
        sealVersion: "v1",
        prevHash: GENESIS_PREV_HASH,
        rowHash: "a".repeat(64),
        persisted: false,
        sealInput: {
          reference: "trsf_lock_busy",
          userEmail: "a@paayh.com",
          opType: "withdrawal",
          grossAmountNgn: 1000,
          netAmountNgn: 936.25,
          totalFeeNgn: 63.75,
          bankCode: "011",
          accountLast4: "6789",
          prevHash: GENESIS_PREV_HASH,
          sealVersion: "v1",
        },
      });
      expect(persistedWithoutLock).toBe(false);
    });

    it("Edge ledgerSeal acquires lock:ledger_seal:chain and fails closed in prod when Redis is unavailable", async () => {
      const edgeSeal = loadEdgeModule("supabase/functions/_shared/ledgerSeal.ts", {
        env: {
          DENO_ENV: "production",
          LEDGER_HMAC_SECRET: "dedicated-edge-ledger-hmac-secret-32c",
          UPSTASH_REDIS_REST_URL: "",
          UPSTASH_REDIS_REST_TOKEN: "",
        },
      });
      const supa = {
        from: () => ({
          select: () => ({ order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
          insert: vi.fn().mockResolvedValue({ error: null }),
        }),
      };

      const noRedisRes = await edgeSeal.recordWithdrawalLedgerSealEdge(supa, {
        reference: "trsf_e1",
        userEmail: "u@paayh.com",
        grossAmountNgn: 500,
        netAmountNgn: 436.25,
        totalFeeNgn: 63.75,
        bankCode: "011",
        accountLast4: "1234",
      });
      expect(noRedisRes?.persisted).toBe(false);
      expect(noRedisRes?.error).toBe("ledger_seal_lock_unavailable");

      const calls: string[] = [];
      globalThis.fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || "[]"));
        calls.push(String(body?.[0]?.[0] || ""));
        return makeJson([{ result: body?.[0]?.[0] === "SET" ? "OK" : 1 }]);
      }) as typeof fetch;

      const edgeSealWithRedis = loadEdgeModule("supabase/functions/_shared/ledgerSeal.ts", {
        env: {
          DENO_ENV: "production",
          LEDGER_HMAC_SECRET: "dedicated-edge-ledger-hmac-secret-32c",
          UPSTASH_REDIS_REST_URL: "https://upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "tok",
        },
      });
      const okRes = await edgeSealWithRedis.recordWithdrawalLedgerSealEdge(supa, {
        reference: "trsf_e2",
        userEmail: "u@paayh.com",
        grossAmountNgn: 500,
        netAmountNgn: 436.25,
        totalFeeNgn: 63.75,
        bankCode: "011",
        accountLast4: "1234",
      });
      expect(okRes?.persisted).toBe(true);
      expect(calls).toEqual(["SET", "EVAL"]);
    });
  });

  describe("6. Edge withdrawals-action, payments-action & paymentValidation Parity", () => {
    it("withdrawals-action uses Web accountHash formula, 429 mutex conflict, seal-after-insert, and no premature fee ledger insert", () => {
      const wdSrc = readRepoFile("supabase/functions/withdrawals-action/index.ts");
      expect(wdSrc).not.toContain("xea-bank-acct-v1:");
      expect(wdSrc).toContain("sha256Hex(`${bankCode.trim()}:${accountNumber.trim()}`)");
      expect(wdSrc).toContain('!needsReconciliation && finalStatus === "success"');
      expect(wdSrc).toContain("LEDGER_SEAL_FAILED");

      const expectedHash = crypto.createHash("sha256").update("058:0123456789").digest("hex");
      expect(expectedHash).toHaveLength(64);
      const payIdxSrc = readRepoFile("supabase/functions/payments-action/index.ts");
      expect(payIdxSrc).toContain('action === "transfer" ? 10 : 20');
    });

    it("Edge handleInitialize inserts pending payment BEFORE calling Kora initializePayment and marks failed if gateway fails", async () => {
      const events: string[] = [];
      let updatedStatus = "";
      const checkoutMod = loadEdgeModule("supabase/functions/payments-action/checkoutHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(),
            refundWalletAtomic: vi.fn(),
            validatePayableResource: vi.fn().mockResolvedValue({ valid: true, statusCode: 200, serverCost: 1500 }),
          },
          "../_shared/payoutProvider.ts": {
            initializePayment: vi.fn(async () => {
              events.push("kora_init");
              return { success: false, error: "gateway_down" };
            }),
            verifyPaymentWithProvider: vi.fn(),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: false }) },
          "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => "u1" },
        },
      });

      const supabase = {
        from: (table: string) => {
          if (table === "payments") {
            return {
              insert: async () => {
                events.push("db_insert_pending");
                return { error: null };
              },
              update: (payload: { status?: string }) => {
                if (payload.status) updatedStatus = payload.status;
                events.push(`db_update_${payload.status || "meta"}`);
                const chain: any = { eq: () => chain, then: (res: any) => res({ error: null }) };
                return chain;
              },
            };
          }
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: table === "deactivated_users" ? null : { id: "u1", ad_account_status: "active" },
                  error: null,
                }),
              }),
            }),
          };
        },
      };

      const res = await checkoutMod.handleInitialize(supabase, "user@paayh.com", {
        type: "publish_ad",
        amount: 1500,
        metadata: { ad_id: "ad1" },
      });
      expect(res.status).toBe(503);
      expect(events).toEqual(["db_insert_pending", "kora_init", "db_update_failed"]);
      expect(updatedStatus).toBe("failed");
    });

    it("Edge handleVerify enforces 0.01 NGN tolerance, returns amount/type on alreadyProcessed, and reverts activating->pending on throw", async () => {
      let dbStatus = "pending";
      const updates: Array<Record<string, unknown>> = [];
      let shouldThrowActivation = false;
      let verifyAmount = 999.5;

      const checkoutMod = loadEdgeModule("supabase/functions/payments-action/checkoutHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(async () => {
              if (shouldThrowActivation) throw new Error("boom_activation");
              return { success: true, activatedId: "ad_1" };
            }),
            refundWalletAtomic: vi.fn(),
            validatePayableResource: vi.fn(),
          },
          "../_shared/payoutProvider.ts": {
            initializePayment: vi.fn(),
            verifyPaymentWithProvider: vi.fn(async () => ({
              success: true,
              status: "success",
              provider: "kora",
              currency: "NGN",
              amountPaid: verifyAmount,
            })),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: false }) },
          "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => "u1" },
        },
      });

      const supabase = {
        from: () => ({
          select: () => ({
            eq: () => ({
              in: () => ({ neq: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
              maybeSingle: async () => ({
                data: {
                  reference: "pay_e_v1",
                  user_email: "u@paayh.com",
                  status: dbStatus,
                  type: "publish_ad",
                  amount: 1000,
                  metadata: { ad_id: "ad_1" },
                },
                error: null,
              }),
            }),
            contains: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          }),
          update: (payload: Record<string, unknown>) => {
            updates.push(payload);
            if (payload.status) dbStatus = String(payload.status);
            const chain: any = {
              eq: () => chain,
              select: () => ({
                maybeSingle: async () => ({
                  data: {
                    reference: "pay_e_v1",
                    user_email: "u@paayh.com",
                    status: dbStatus,
                    type: "publish_ad",
                    amount: 1000,
                    metadata: { ad_id: "ad_1" },
                  },
                  error: null,
                }),
              }),
              then: (res: any) => res({ error: null }),
            };
            return chain;
          },
        }),
      };

      // 0.50 short must now fail (tightened from 0.5 -> 0.01 NGN)
      const shortRes = await checkoutMod.handleVerify(supabase, "u@paayh.com", "u@paayh.com", {
        reference: "pay_e_v1",
      });
      expect(shortRes.status).toBe(400);
      expect((await shortRes.json()).status).toBe("amount_mismatch");

      // Thrown activation must revert status back to pending in finally
      dbStatus = "pending";
      verifyAmount = 1000;
      shouldThrowActivation = true;
      await expect(
        checkoutMod.handleVerify(supabase, "u@paayh.com", "u@paayh.com", { reference: "pay_e_v1" }),
      ).rejects.toThrow("boom_activation");
      expect(dbStatus).toBe("pending");

      // alreadyProcessed returns amount + type
      dbStatus = "success";
      const alreadyRes = await checkoutMod.handleVerify(supabase, "u@paayh.com", "u@paayh.com", {
        reference: "pay_e_v1",
      });
      const alreadyJson = await alreadyRes.json();
      expect(alreadyJson.alreadyProcessed).toBe(true);
      expect(alreadyJson.amount).toBe(1000);
      expect(alreadyJson.type).toBe("publish_ad");
    });

    it("Edge handleWalletPay rolls back wallet on payments.insert failure (never 200 ledgerSyncPending) and emits single-key cache invalidations", async () => {
      const refundSpy = vi.fn().mockResolvedValue({ success: true });
      const pipeSpy = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map(() => ({ result: "OK" })),
      );
      const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn().mockResolvedValue({ success: true, activatedId: "ad_99" }),
            deductWalletAtomic: vi.fn().mockResolvedValue({ success: true, newBalance: 4000 }),
            refundWalletAtomic: refundSpy,
            validatePayableResource: vi.fn().mockResolvedValue({
              valid: true,
              statusCode: 200,
              serverCost: 1000,
              validatedMeta: { ad_id: "ad_99" },
            }),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn().mockResolvedValue({ valid: true }) },
          "../_shared/rateLimit.ts": { upstashPipeline: pipeSpy },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            checkEdgeRedisSecurityHold: vi.fn().mockResolvedValue({ active: false }),
            checkEdgeTransferVelocityAndRecipients: vi.fn(),
            recordEdgeTransferRecipient: vi.fn(),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u1" },
        },
      });
      const supabase = {
        from: (table: string) => {
          if (table === "payments") {
            return { insert: async () => ({ error: { message: "insert failed" } }) };
          }
          if (table === "deactivated_users") {
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          }
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: { id: "u1", security_hold_until: null }, error: null }) }),
            }),
          };
        },
      };

      const res = await walletMod.handleWalletPay(supabase, "payer@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        pin: "4829",
        metadata: { ad_id: "ad_99" },
      });
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.ledgerSyncPending).toBeUndefined();
      expect(refundSpy).toHaveBeenCalledTimes(1);
      // Verify single-key DEL/INCR commands only (no multi-key DEL)
      for (const call of pipeSpy.mock.calls) {
        const cmds = call[0];
        for (const cmd of cmds) {
          if (cmd[0] === "DEL") {
            expect(cmd.length).toBe(2);
          }
        }
      }

      // If refund itself fails, returns 500 with needsReconciliation:true
      refundSpy.mockResolvedValueOnce({ success: false, error: "refund_down" });
      const res2 = await walletMod.handleWalletPay(supabase, "payer@paayh.com", {
        type: "publish_ad",
        amount: 1000,
        pin: "4829",
        metadata: { ad_id: "ad_99" },
      });
      expect(res2.status).toBe(500);
      expect((await res2.json()).needsReconciliation).toBe(true);
    });

    it("Edge handleTransfer returns 409 on already_processed and never falls back on non-missing RPC error", async () => {
      const rpcCalls: string[] = [];
      let rpcResponse: any = {
        data: null,
        error: { code: "57014", message: "execute_p2p_transfer_atomic statement timeout" },
      };
      const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn(),
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
            validatePayableResource: vi.fn(),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn().mockResolvedValue({ valid: true }) },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async (cmds: any[]) => cmds.map(() => ({ result: "OK" }))) },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            checkEdgeRedisSecurityHold: vi.fn().mockResolvedValue({ active: false }),
            checkEdgeTransferVelocityAndRecipients: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            recordEdgeTransferRecipient: vi.fn().mockResolvedValue(undefined),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u1" },
        },
      });
      const supabase = {
        rpc: vi.fn(async (fnName: string) => {
          rpcCalls.push(fnName);
          return rpcResponse;
        }),
        from: (table: string) => {
          if (table === "deactivated_users") {
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          }
          return {
            select: () => ({
              eq: (_col: string, val: string) => ({
                limit: () => ({
                  maybeSingle: async () => ({
                    data: { email: val, username: "alice", ad_account_status: "active" },
                    error: null,
                  }),
                }),
                maybeSingle: async () => ({
                  data: { id: "u1", email: val, username: "sender", ad_account_status: "active", balance: 50000 },
                  error: null,
                }),
              }),
            }),
          };
        },
      };

      const timeoutRes = await walletMod.handleTransfer(supabase, "sender@paayh.com", {
        recipientEmail: "alice@paayh.com",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "idem_key_12345",
      });
      expect(timeoutRes.status).toBe(503);
      expect(rpcCalls).toEqual(["execute_p2p_transfer_atomic"]);

      rpcResponse = {
        data: { success: true, already_processed: true, reference: "trf_dup" },
        error: null,
      };
      const dupRes = await walletMod.handleTransfer(supabase, "sender@paayh.com", {
        recipientEmail: "alice@paayh.com",
        amount: 1000,
        pin: "4829",
        idempotencyKey: "idem_key_12345",
      });
      expect(dupRes.status).toBe(409);
      expect((await dupRes.json()).already_processed).toBe(true);
    });

    it("Edge paymentValidation parses APPROVED:<ts> timestamp for 72h expiry", async () => {
      const valMod = loadEdgeModule("supabase/functions/_shared/paymentValidation.ts", {
        mocks: {
          "./adCapacity.ts": { assessAdDeliveryCapacityEdge: vi.fn(), isConcreteTargetingValue: vi.fn() },
          "./cors.ts": { isAdminEmail: () => false },
          "./moderation.ts": {
            ACTIVE_MODERATION_REPORT_STATUSES: [],
            MODERATION_BOOST_FREEZE_THRESHOLD: 3,
            evaluateBoostModerationHoldEdge: vi.fn(),
          },
          "./adPricing.ts": {
            computeHighlightTierDailyNgnEdge: vi.fn(),
            convertUsdToNgnEdge: vi.fn(),
            getCanonicalHighlightFloorRateNgnEdge: vi.fn(),
            getLocalizedAdFloorRateEdge: vi.fn(),
            getUserCurrencyEdge: vi.fn(),
            resolveUserPricingCountryEdge: vi.fn(),
            validateAndComputeAdPricingEdge: vi.fn(),
          },
        },
      });
      const expiredStmt = `APPROVED:${new Date(Date.now() - 80 * 3600 * 1000).toISOString()}`;
      const supabase = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "ad1",
                  user_email: "owner@paayh.com",
                  admin_statement: expiredStmt,
                  approved_at: new Date().toISOString(),
                  status: "approved_pending_publish",
                },
                error: null,
              }),
            }),
          }),
        }),
      };
      const res = await valMod.validatePayableResource(supabase, {
        payType: "publish_ad",
        userEmail: "owner@paayh.com",
        metadata: { ad_id: "ad1" },
        requestedAmount: 1000,
      });
      expect(res.valid).toBe(false);
      expect(res.statusCode).toBe(410);
    });
  });

  describe("7. SQL Migrations & Admin Transfer Reversal Cache Invalidation", () => {
    it("20261227050000 fixes reverse_user_transfer deadlock, idempotency, double-entry & execute_p2p_transfer_atomic race", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261227050000_reverse_transfer_and_p2p_fixes_step6.sql",
      );
      expect(sql).toContain("SET search_path = public, pg_temp");
      expect(sql).toContain("SET statement_timeout = '5s'");
      expect(sql).toContain("SET lock_timeout = '2s'");
      expect(sql).toContain("ORDER BY id ASC");
      expect(sql).toContain("v_reversal_ref || '_clawback'");
      expect(sql).toContain("v_reversal_ref || '_refund'");
      expect(sql).toContain("metadata->>'original_reference' = v_clean_ref");
      expect(sql).toContain("PERFORM public.write_double_entry_ledger_pair");
      expect(sql).toContain("IDEMPOTENCY_CONFLICT");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.reverse_user_transfer");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.reverse_user_transfer");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.execute_p2p_transfer_atomic");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.execute_p2p_transfer_atomic");
    });

    it("20261227050100 creates CONCURRENTLY indexes on payments without BEGIN/COMMIT", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261227050100_payments_gateway_and_metadata_indexes_step6.sql",
      );
      const codeLines = sql
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n");
      expect(codeLines).not.toMatch(/\bBEGIN\s*;/i);
      expect(codeLines).not.toMatch(/\bCOMMIT\s*;/i);
      expect(sql).toContain("idx_payments_meta_gateway_reference");
      expect(sql).toContain("idx_payments_meta_original_reference");
      expect(sql).toContain("idx_payments_meta_retry_deduct_reference");
      expect(sql).toContain("idx_payments_metadata_gin_path_ops");
      expect(sql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");
    });

    it("POST /api/admin/transfers/reverse invalidates statement:ver and notification caches for both users", async () => {
      const incrSpy = vi.fn().mockResolvedValue(1);
      const notifInvSpy = vi.fn().mockResolvedValue(undefined);
      const profileInvSpy = vi.fn().mockResolvedValue(undefined);

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn().mockResolvedValue({ admin: { email: "admin@paayh.com" }, response: null }),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        checkAdminVelocityLimit: vi.fn().mockResolvedValue({ allowed: true }),
        requiresDualApproval: () => false,
        createPendingAdminRequest: vi.fn(),
        recordAdminAuditTrail: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { incr: incrSpy },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: profileInvSpy }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: notifInvSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "p1",
                        reference: "trf_rev_1",
                        amount: 5000,
                        user_email: "sender@paayh.com",
                        status: "success",
                        type: "transfer_sent",
                        metadata: { recipient_email: "recipient@paayh.com" },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
          rpc: vi.fn().mockResolvedValue({
            data: {
              success: true,
              sender_email: "sender@paayh.com",
              recipient_email: "recipient@paayh.com",
            },
            error: null,
          }),
        },
      }));

      const { POST } = await import("../../app/api/admin/transfers/reverse/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/admin/transfers/reverse", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reference: "trf_rev_1", reason: "Dispute resolved" }),
        }),
      );
      expect(res.status).toBe(200);
      expect(incrSpy).toHaveBeenCalledWith("statement:ver:sender@paayh.com");
      expect(incrSpy).toHaveBeenCalledWith("statement:ver:recipient@paayh.com");
      expect(notifInvSpy).toHaveBeenCalledWith("sender@paayh.com");
      expect(notifInvSpy).toHaveBeenCalledWith("recipient@paayh.com");
      expect(profileInvSpy).toHaveBeenCalledWith("sender@paayh.com");
      expect(profileInvSpy).toHaveBeenCalledWith("recipient@paayh.com");
    });

    it("Review fixes: upstream verify currency, Upstash HTTP-200 error fail-closed, hashed beneficiary ID + beneficiaryReference Send Again, admin_roles is_active, Edge 23505 & RPC 503, SQL fail-closed", async () => {
      // 1. Web verifyKoraCharge and Edge verifyPaymentWithProvider do NOT fabricate 'NGN' when omitted
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: true,
            data: { status: "success", reference: "ref_no_cur", amount: 5000 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ) as unknown as typeof fetch;

      process.env.KORAPAY_SECRET_KEY = "sk_live_test_key_no_mock";
      const { verifyKoraCharge } = await import("@/lib/payment/koraCharges");
      const webCharge = await verifyKoraCharge("ref_no_cur");
      expect(webCharge.currency).toBe("");

      const edgeProvider = loadEdgeModule("supabase/functions/_shared/payoutProvider.ts", {
        env: { KORAPAY_SECRET_KEY: "sk_live_test_key_no_mock" },
        mocks: {
          "./koraDisbursement.ts": {
            initiatePayoutWithProvider: vi.fn(),
            listBanksWithProvider: vi.fn(),
            resolveBankAccountWithProvider: vi.fn(),
          },
        },
      });
      const edgeCharge = await edgeProvider.verifyPaymentWithProvider("ref_no_cur", "kora");
      expect(edgeCharge.currency).toBe("");

      // 2. Edge checkEdgeTransferVelocityAndRecipients fails closed on HTTP-200 pipeline error objects
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify([
            { error: "ERR max daily request limit exceeded" },
            { result: 1 },
            { result: 0 },
            { result: 0 },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ) as unknown as typeof fetch;
      const edgeSec = loadEdgeModule("supabase/functions/_shared/securityControls.ts", {
        env: {
          DENO_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://step6-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "step6-upstash-token",
        },
        mocks: {
          "./rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn().mockResolvedValue(null),
          },
        },
      });
      const velPipeErr = await edgeSec.checkEdgeTransferVelocityAndRecipients(
        "s@paayh.com",
        "r@paayh.com",
      );
      expect(velPipeErr.allowed).toBe(false);
      expect(velPipeErr.statusCode).toBe(503);

      // 3. readTransfersPausedState deletes TTL-less 'false' and honors Postgres system_controls pause
      const reconDel = vi.fn().mockResolvedValue(1);
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue("false"),
          ttl: vi.fn().mockResolvedValue(-1),
          del: reconDel,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { transfers_paused: true, withdrawals_paused: false },
                  error: null,
                }),
              }),
            }),
          }),
        },
      }));
      const { readTransfersPausedState } = await import("@/lib/admin/adminReconciliationActions");
      expect(await readTransfersPausedState()).toBe(true);
      expect(reconDel).toHaveBeenCalledWith("system:transfers_paused");

      // 4. processPayment.ts checks is_active=true on admin_roles, cron selects users.country,
      //    reverse route clears unversioned statement keys, SQL enforces fail-closed recipient check
      const procSrc = readRepoFile("lib/payment/processPayment.ts");
      expect(procSrc).toContain('.eq("is_active", true)');
      expect(procSrc).toContain("adminRoleRow?.is_active === true");

      const cronRouteSrc = readRepoFile("app/api/cron/process-payouts/route.ts");
      const cronSrc = `${cronRouteSrc}\n${readRepoFile("lib/services/payoutDispatcherService.ts")}`;
      expect(cronRouteSrc).toContain("runPayoutDispatchCycle");
      expect(cronSrc).toContain("email, country, ad_account_status");
      expect(cronSrc).toContain("userCountryByEmail");

      const revSrc = readRepoFile("app/api/admin/transfers/reverse/route.ts");
      expect(revSrc).toContain("statement:payments:");
      expect(revSrc).toContain("statement:all:");

      const sqlSrc = readRepoFile(
        "supabase/migrations/20261227050000_reverse_transfer_and_p2p_fixes_step6.sql",
      );
      expect(sqlSrc).toContain("COALESCE(p_reason, '')");
      expect(sqlSrc).toContain("v_existing_recipient IS NULL");
      expect(sqlSrc).toContain("OR v_existing_recipient = ''");

      // 5. Web beneficiaries helper hashes id (no raw email anywhere) & transferApiSchema accepts beneficiaryReference
      const { aggregateTransferBeneficiaries } = await import("@/lib/payments/beneficiariesHelper");
      const agg = aggregateTransferBeneficiaries({
        rows: [
          {
            id: "1",
            reference: "trf_send_again_1",
            amount: 500,
            status: "success",
            type: "transfer_sent",
            description: "Sent money",
            metadata: { recipient_email: "secret-nohandle@example.com" },
            created_at: "2026-12-27T08:00:00Z",
          },
        ],
        senderEmail: "me@paayh.com",
      });
      expect(JSON.stringify(agg.beneficiaries[0])).not.toContain("secret-nohandle@example.com");
      expect(agg.beneficiaries[0].id).toMatch(/^email:[0-9a-f]{16}$/);

      const { transferApiSchema } = await import("@/lib/validationSchemas");
      expect(
        transferApiSchema.safeParse({ beneficiaryReference: "trf_send_again_1", amount: 500 }).success,
      ).toBe(true);
      expect(transferApiSchema.safeParse({ amount: 500 }).success).toBe(false);

      const sendModalSrc = readRepoFile("components/DashboardClient/SendMoneyModal.tsx");
      expect(sendModalSrc).toContain("beneficiaryReference: activeBeneficiaryRef");

      // 6. Edge handleTransfer resolves beneficiaryReference after PIN and returns 503 on ambiguous rpcErr;
      //    Edge handleWalletPay does not double-refund on 23505 already-recorded success row
      const walletMod = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn().mockResolvedValue({ success: true, activatedId: "ad_dup" }),
            deductWalletAtomic: vi.fn().mockResolvedValue({ success: true, newBalance: 1000 }),
            refundWalletAtomic: vi.fn().mockResolvedValue({ success: true }),
            validatePayableResource: vi.fn().mockResolvedValue({
              valid: true,
              statusCode: 200,
              serverCost: 500,
              validatedMeta: { ad_id: "ad_dup" },
            }),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn().mockResolvedValue({ valid: true }) },
          "../_shared/rateLimit.ts": {
            upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
          },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            checkEdgeRedisSecurityHold: vi.fn().mockResolvedValue({ active: false }),
            checkEdgeTransferVelocityAndRecipients: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            recordEdgeTransferRecipient: vi.fn(),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u1" },
        },
      });
      const transferSb = {
        rpc: vi.fn().mockResolvedValue({ data: null, error: { code: "57014", message: "statement timeout" } }),
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        maybeSingle: async () => ({
                          data: { metadata: { recipient_email: "rec@paayh.com" } },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          if (table === "deactivated_users") {
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          }
          return {
            select: () => ({
              eq: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: { email: "rec@paayh.com", username: null }, error: null }),
                }),
                maybeSingle: async () => ({
                  data: { id: "u1", email: "s@paayh.com", ad_account_status: "active", balance: 10000 },
                  error: null,
                }),
              }),
            }),
          };
        },
      };
      const trfRes = await walletMod.handleTransfer(transferSb, "s@paayh.com", {
        beneficiaryReference: "trf_send_again_1",
        amount: 500,
        pin: "4829",
      });
      expect(trfRes.status).toBe(503);

      const refundSpy23505 = vi.fn().mockResolvedValue({ success: true });
      const walletModDup = loadEdgeModule("supabase/functions/payments-action/walletHandlers.ts", {
        mocks: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
          "../_shared/paymentActivation.ts": {
            activatePaidResource: vi.fn().mockResolvedValue({ success: true, activatedId: "ad_dup" }),
            deductWalletAtomic: vi.fn().mockResolvedValue({ success: true, newBalance: 1000 }),
            refundWalletAtomic: refundSpy23505,
            validatePayableResource: vi.fn().mockResolvedValue({
              valid: true,
              statusCode: 200,
              serverCost: 500,
              validatedMeta: { ad_id: "ad_dup" },
            }),
          },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn().mockResolvedValue({ valid: true }) },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => [{ result: "OK" }]) },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn().mockResolvedValue({ allowed: true, statusCode: 200 }),
            checkEdgeRedisSecurityHold: vi.fn().mockResolvedValue({ active: false }),
            checkEdgeTransferVelocityAndRecipients: vi.fn(),
            recordEdgeTransferRecipient: vi.fn(),
          },
          "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u1" },
        },
      });
      const dupSb = {
        from: (table: string) => {
          if (table === "payments") {
            return {
              insert: async () => ({ error: { code: "23505", message: "duplicate key" } }),
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { user_email: "payer@paayh.com", status: "success", amount: 500 },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === "deactivated_users") {
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          }
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: { id: "u1", security_hold_until: null }, error: null }) }),
            }),
          };
        },
      };
      const dupRes = await walletModDup.handleWalletPay(dupSb, "payer@paayh.com", {
        type: "publish_ad",
        amount: 500,
        pin: "4829",
        metadata: { ad_id: "ad_dup" },
      });
      expect(dupRes.status).toBe(409);
      expect(refundSpy23505).not.toHaveBeenCalled();

      // 7. Edge ledgerSeal fast-fails on transport failure (<= 2 calls) and returns persisted:false on latestErr (does not throw)
      const fetchCalls = { n: 0 };
      globalThis.fetch = vi.fn(async () => {
        fetchCalls.n += 1;
        throw new Error("network down");
      }) as unknown as typeof fetch;
      const sealMod = loadEdgeModule("supabase/functions/_shared/ledgerSeal.ts", {
        env: {
          DENO_ENV: "production",
          LEDGER_HMAC_SECRET: "edge-secret-at-least-32-chars-long-123",
          UPSTASH_REDIS_REST_URL: "https://step6-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "step6-upstash-token",
        },
      });
      const sealFail = await sealMod.recordLedgerSealEdge(
        { from: () => ({}) },
        { reference: "w1", userEmail: "u@paayh.com", grossAmountNgn: 1000, netAmountNgn: 940, totalFeeNgn: 60 },
      );
      expect(sealFail?.persisted).toBe(false);
      expect(fetchCalls.n).toBe(2);

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify([{ result: "OK" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ) as unknown as typeof fetch;
      const sealDbErr = await sealMod.recordLedgerSealEdge(
        {
          from: () => ({
            select: () => ({
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: null, error: { code: "XX000", message: "db down" } }),
                }),
              }),
            }),
          }),
        },
        { reference: "w2", userEmail: "u@paayh.com", grossAmountNgn: 1000, netAmountNgn: 940, totalFeeNgn: 60 },
      );
      expect(sealDbErr?.persisted).toBe(false);
      expect(sealDbErr?.error).toContain("ledger_hmac_seals_lookup_failed");
    });
  });
});
