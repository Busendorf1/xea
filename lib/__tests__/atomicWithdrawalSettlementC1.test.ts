import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const MIGRATION_PATH = path.resolve(
  __dirname,
  "../../supabase/migrations/20261226190000_atomic_withdrawal_settlement_c1.sql"
);

describe("Step 2 (C-1 + N-3): SQL migration 20261226190000_atomic_withdrawal_settlement_c1.sql", () => {
  const sql = fs.readFileSync(MIGRATION_PATH, "utf8");

  it("drops the legacy 3-arg overload and defines the 4-arg hardened function", () => {
    expect(sql).toMatch(/BEGIN;/i);
    expect(sql).toMatch(/COMMIT;/i);
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.settle_withdrawal_atomic(TEXT, TEXT, TEXT);");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.settle_withdrawal_atomic(");
    expect(sql).toContain("p_extra_metadata JSONB DEFAULT '{}'::jsonb");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(sql).toContain("SET statement_timeout = '10s'");
    expect(sql).toContain("SET lock_timeout = '2s'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) TO service_role;"
    );
  });

  it("uses wallet_atomic_ops.op_reference (append-only INSERT only) and locks users before inserting", () => {
    expect(sql).toContain("INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)");
    expect(sql).toContain("ON CONFLICT (op_reference, op_type) DO NOTHING");
    expect(sql).toContain("RETURNING id INTO v_inserted_op_id");
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.wallet_atomic_ops/i);
    expect(sql).not.toMatch(/UPDATE\s+public\.wallet_atomic_ops/i);
    expect(sql).toContain("v_retry_deduct_ref := NULLIF(TRIM(COALESCE(v_payment.metadata->>'retry_deduct_reference', '')), '');");
    expect(sql).toContain("v_debit_ref := COALESCE(v_retry_deduct_ref, v_ref);");
    expect(sql).toContain("p_extra_metadata - 'retry_deduct_reference'");
    expect(sql).toContain("jsonb_build_object('retry_refunded_at', v_now)");

    // Lock order invariant: payments FOR UPDATE -> users FOR UPDATE -> wallet_atomic_ops INSERT
    const lockPaymentIdx = sql.indexOf("FROM public.payments");
    const lockUserIdx = sql.indexOf("FROM public.users");
    const insertOpIdx = sql.indexOf("INSERT INTO public.wallet_atomic_ops");
    expect(lockPaymentIdx).toBeGreaterThan(-1);
    expect(lockUserIdx).toBeGreaterThan(lockPaymentIdx);
    expect(insertOpIdx).toBeGreaterThan(lockUserIdx);
  });
});

describe("Step 2 (C-1 + N-3): settleWithdrawalByReference", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupCommonMocks() {
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn().mockResolvedValue(1), del: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
  }

  it("passes sanitized p_extra_metadata atomically into settle_withdrawal_atomic without follow-up payments.update", async () => {
    setupCommonMocks();
    const rpcSpy = vi.fn().mockResolvedValue({
      data: {
        success: true,
        already_settled: false,
        status: "failed",
        user_email: "alice@paayh.com",
        gross_amount: 5000,
      },
      error: null,
    });
    const paymentsUpdateSpy = vi.fn();
    const notificationsInsertSpy = vi.fn().mockResolvedValue({ error: null });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "notifications") return { insert: notificationsInsertSpy };
          if (table === "payments") return { update: paymentsUpdateSpy };
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_1", "failed", "bank_rejected", {
      admin_deleted: true,
      refunded_at: "2026-12-26T20:00:00.000Z",
      retry_deduct_reference: "spoofed_ref",
    });

    expect(res.success).toBe(true);
    expect(res.alreadySettled).toBe(false);
    expect(res.metadataPersisted).toBe(true);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith("settle_withdrawal_atomic", {
      p_reference: "wdr_1",
      p_outcome: "failed",
      p_gateway_response: "bank_rejected",
      p_extra_metadata: {
        admin_deleted: true,
        refunded_at: "2026-12-26T20:00:00.000Z",
      },
    });
    expect(paymentsUpdateSpy).not.toHaveBeenCalled();
    expect(notificationsInsertSpy).toHaveBeenCalledTimes(1);
  });

  it("retries 3-arg RPC on PGRST202 and surfaces metadata update error instead of swallowing it", async () => {
    setupCommonMocks();
    const errLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rpcSpy = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: { code: "PGRST202", message: "Could not find the function settle_withdrawal_atomic" },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          already_settled: false,
          status: "failed",
          user_email: "bob@paayh.com",
          gross_amount: 2500,
        },
        error: null,
      });

    const updateSpy = vi.fn().mockReturnValue({
      eq: vi.fn().mockResolvedValue({ error: { message: "db write rejected" } }),
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { metadata: { retry_deduct_reference: "retry_ref_9" } },
                    error: null,
                  }),
                }),
              }),
              update: updateSpy,
            };
          }
          if (table === "notifications") {
            return { insert: vi.fn().mockResolvedValue({ error: null }) };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_2", "failed", "timeout", {
      auto_restored_24h: true,
    });

    expect(rpcSpy).toHaveBeenCalledTimes(2);
    expect(rpcSpy).toHaveBeenNthCalledWith(2, "settle_withdrawal_atomic", {
      p_reference: "wdr_2",
      p_outcome: "failed",
      p_gateway_response: "timeout",
    });
    expect(updateSpy).toHaveBeenCalledWith({
      metadata: expect.objectContaining({
        retry_deduct_reference: "retry_ref_9",
        auto_restored_24h: true,
        refunded_at: expect.any(String),
        retry_refunded_at: expect.any(String),
      }),
    });
    expect(res.success).toBe(true);
    expect(res.metadataPersisted).toBe(false);
    expect(res.error).toContain("db write rejected");
    expect(errLogSpy).toHaveBeenCalled();
  });

  it("does NOT enter JS fallback on non-missing RPC errors (e.g. statement timeout 57014)", async () => {
    setupCommonMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fromSpy = vi.fn();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "57014", message: "canceling statement due to statement timeout" },
        }),
        from: fromSpy,
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_timeout", "failed", "bank_err");

    expect(res.success).toBe(false);
    expect(res.status).toBe("rpc_error");
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it("JS fallback (42883) skips balance credit when wallet_atomic_ops returns 23505 duplicate refund", async () => {
    setupCommonMocks();
    const userUpdateSpy = vi.fn();
    const paymentUpdateSpy = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        in: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: "pay_1" }, error: null }),
          }),
        }),
      }),
    });
    const opsInsertSpy = vi.fn().mockResolvedValue({ error: { code: "23505", message: "duplicate key" } });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        }),
        from: vi.fn((table: string) => {
          if (table === "payments") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: {
                        id: "pay_1",
                        user_email: "carol@paayh.com",
                        amount: 4000,
                        status: "processing",
                        metadata: { retry_deduct_reference: "retry_deduct_carol" },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: paymentUpdateSpy,
            };
          }
          if (table === "wallet_atomic_ops") {
            return { insert: opsInsertSpy };
          }
          if (table === "users") {
            return { update: userUpdateSpy };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_fb", "failed", "bank_err");

    expect(opsInsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        op_reference: "retry_deduct_carol",
        op_type: "refund",
        user_email: "carol@paayh.com",
        amount: 4000,
      })
    );
    expect(paymentUpdateSpy).toHaveBeenCalledWith({
      status: "failed",
      metadata: expect.objectContaining({
        refunded_at: expect.any(String),
        retry_refunded_at: expect.any(String),
      }),
    });
    expect(userUpdateSpy).not.toHaveBeenCalled();
    expect(res.success).toBe(true);
    expect(res.alreadySettled).toBe(true);
  });

  it("JS fallback surfaces payment update DB errors instead of returning alreadySettled: true", async () => {
    setupCommonMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        }),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: {
                    id: "pay_err",
                    user_email: "dan@paayh.com",
                    amount: 1000,
                    status: "queued",
                    metadata: {},
                  },
                  error: null,
                }),
              }),
            }),
          }),
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              in: vi.fn().mockReturnValue({
                select: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: null,
                    error: { message: "write failed" },
                  }),
                }),
              }),
            }),
          }),
        })),
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_err", "failed", "bank_err");

    expect(res.success).toBe(false);
    expect(res.alreadySettled).toBe(false);
    expect(res.status).toBe("error");
    expect(res.error).toContain("write failed");
  });
});

describe("Step 2 (C-1 + N-3): Callers pass explicit refund markers & do not spread stale prevMeta", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handleDeleteSinglePayout stops spreading prevMeta and passes explicit refunded_at + retry_refunded_at", async () => {
    const settleSpy = vi.fn().mockResolvedValue({
      success: true,
      alreadySettled: false,
      status: "failed",
    });

    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleSpy,
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      acquirePayoutLock: vi.fn().mockResolvedValue("tok"),
      releasePayoutLock: vi.fn().mockResolvedValue(undefined),
      invalidatePayoutCaches: vi.fn().mockResolvedValue(undefined),
      verifyKoraPayoutBeforeDispatch: vi.fn().mockResolvedValue({ outcome: "safe_to_dispatch" }),
    }));
    vi.doMock("@/lib/security/adminAudit", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "admin_audit_logs") {
            return { insert: vi.fn().mockResolvedValue({ error: null }) };
          }
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      id: "p1",
                      reference: "wdr_del_1",
                      amount: 5000,
                      status: "queued",
                      metadata: {
                        stale_key: "should_not_be_spread",
                        retry_deduct_reference: "retry_del_1",
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }),
      },
    }));

    const { handleDeleteSinglePayout } = await import("@/lib/admin/adminPayoutControlActions");
    const res = await handleDeleteSinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "wdr_del_1",
      reason: "Test cancel",
      isTestMode: true,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.refunded).toBe(true);
    expect(settleSpy).toHaveBeenCalledTimes(1);
    const passedMeta = settleSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(passedMeta).not.toHaveProperty("stale_key");
    expect(passedMeta).not.toHaveProperty("retry_deduct_reference");
    expect(passedMeta.admin_deleted).toBe(true);
    expect(typeof passedMeta.refunded_at).toBe("string");
    expect(typeof passedMeta.retry_refunded_at).toBe("string");
  });

  it("verifyKoraPayoutBeforeDispatch passes refunded_at + retry_refunded_at and returns ambiguous_verify_error on settle failure", async () => {
    vi.doUnmock("@/lib/admin/adminPayoutHelpers");
    const settleSpy = vi.fn().mockResolvedValueOnce({
      success: false,
      alreadySettled: false,
      status: "rpc_error",
      error: "lock timeout",
    });

    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleSpy,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => true,
        verifyPayout: vi.fn().mockResolvedValue({ status: "failed", reference: "kora_ref_1" }),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: vi.fn() } }));

    const { verifyKoraPayoutBeforeDispatch } = await import("@/lib/admin/adminPayoutHelpers");
    const res = await verifyKoraPayoutBeforeDispatch(
      {
        id: "p2",
        reference: "wdr_v_1",
        status: "processing",
        metadata: { retry_deduct_reference: "retry_v_1" },
      },
      "admin@paayh.com",
      "admin_check",
      true
    );

    expect(res.outcome).toBe("ambiguous_verify_error");
    const passedMeta = settleSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(typeof passedMeta.refunded_at).toBe("string");
    expect(typeof passedMeta.retry_refunded_at).toBe("string");
  });

  it("POST /api/payments/kora-webhook passes refunded_at + retry_refunded_at on transfer.failed and throws if settlement fails", async () => {
    process.env.KORAPAY_SECRET_KEY = "sk_live_test_wh_c1";
    const settleSpy = vi.fn().mockResolvedValueOnce({
      success: false,
      alreadySettled: false,
      status: "rpc_error",
      error: "db unavailable",
    });

    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleSpy,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        verifyPayout: vi.fn().mockResolvedValue({ status: "failed", reference: "wdr_wh_1" }),
        verifyCharge: vi.fn(),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => true,
      isRedisQuotaExceeded: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/payment/processPayment", () => ({
      processSuccessfulPayment: vi.fn(),
    }));
    vi.doMock("@/lib/logger", () => ({ captureApiException: vi.fn() }));
    vi.doMock("@/lib/payment/paymentLookup", () => ({
      findPaymentByAnyReference: vi.fn().mockResolvedValue({
        data: {
          id: "p_wh_1",
          reference: "wdr_wh_1",
          type: "withdrawal",
          amount: 3000,
          status: "processing",
          user_email: "wh@paayh.com",
          metadata: { retry_deduct_reference: "retry_wh_1" },
        },
        error: null,
      }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          insert: vi.fn().mockResolvedValue({ error: null }),
          delete: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
        })),
      },
    }));

    const payload = {
      event: "transfer.failed",
      data: { reference: "wdr_wh_1", status: "failed", message: "Bank rejected" },
    };
    const sig = createHmac("sha256", "sk_live_test_wh_c1")
      .update(JSON.stringify(payload.data))
      .digest("hex");

    const { POST } = await import("../../app/api/payments/kora-webhook/route");
    const req = new NextRequest("https://paayh.com/api/payments/kora-webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-korapay-signature": sig },
      body: JSON.stringify(payload),
    });

    const res = await POST(req);
    expect(res.status).toBe(500);
    expect(settleSpy).toHaveBeenCalledTimes(1);
    const passedMeta = settleSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(typeof passedMeta.refunded_at).toBe("string");
    expect(typeof passedMeta.retry_refunded_at).toBe("string");
  });

  it("GET /api/payments/verify passes refunded_at + retry_refunded_at on failed withdrawal and returns 500 on settle failure", async () => {
    const settleSpy = vi.fn().mockResolvedValueOnce({
      success: false,
      alreadySettled: false,
      status: "rpc_error",
      error: "settlement failed",
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("ver@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleSpy,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        verifyPayout: vi.fn().mockResolvedValue({ status: "reversed" }),
      },
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({ PayoutProvider: {} }));
    vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: vi.fn() }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
    vi.doMock("@/lib/redis", () => ({ default: {} }));
    vi.doMock("@/lib/logger", () => ({ captureApiException: vi.fn() }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: vi.fn() } }));
    vi.doMock("@/lib/payment/paymentLookup", () => ({
      findPaymentByAnyReference: vi.fn().mockResolvedValue({
        data: {
          id: "p_ver_1",
          reference: "wdr_ver_1",
          type: "withdrawal",
          amount: 1500,
          status: "processing",
          user_email: "ver@paayh.com",
          metadata: { retry_deduct_reference: "retry_ver_1" },
        },
        error: null,
      }),
    }));

    const { GET } = await import("../../app/api/payments/verify/route");
    const req = new NextRequest("https://paayh.com/api/payments/verify?reference=wdr_ver_1");
    const res = await GET(req);

    expect(res.status).toBe(500);
    expect(settleSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy.mock.calls[0][1]).toBe("reversed");
    const passedMeta = settleSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(typeof passedMeta.refunded_at).toBe("string");
    expect(typeof passedMeta.retry_refunded_at).toBe("string");
  });
});
