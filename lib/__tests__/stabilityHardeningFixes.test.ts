import { createHmac } from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getUserFeedCacheKeys,
  resolveUserFeedCacheKeys,
} from "../feed/categoryPoolKeys";
import {
  scrubRecord,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
} from "../security/sentryScrub";

describe("Stability & Hardening Fixes", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe("1. Kora webhook idempotency-lock release & stale Redis lock bypass", () => {
    function makeKoraRequest(secret: string, payload: Record<string, unknown>) {
      const sig = createHmac("sha256", secret)
        .update(JSON.stringify(payload.data))
        .digest("hex");
      return new NextRequest("https://paayh.com/api/payments/kora-webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-korapay-signature": sig,
        },
        body: JSON.stringify(payload),
      });
    }

    it("retries webhook_events delete once when first delete returns { error }", async () => {
      const secret = "sk_live_test_retry_del_12345";
      process.env.KORA_SECRET_KEY = secret;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const captureSpy = vi.fn();
      let deleteAttempts = 0;

      vi.doMock("@/lib/logger", () => ({ captureApiException: captureSpy }));
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyCharge: vi.fn().mockRejectedValue(new Error("gateway timeout")),
          verifyPayout: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({ data: null, error: null }),
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: vi.fn() }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({ settleWithdrawalByReference: vi.fn() }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn().mockResolvedValue("OK"),
          eval: vi.fn().mockRejectedValue(new Error("redis reset")),
        },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(async () => {
                  deleteAttempts += 1;
                  return deleteAttempts === 1
                    ? { error: { message: "transient db blip" } }
                    : { error: null };
                }),
              })),
            })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      const res = await POST(
        makeKoraRequest(secret, {
          event: "charge.success",
          data: { reference: "ref_retry_1", status: "success", currency: "NGN", amount: 1000 },
        })
      );

      expect(res.status).toBe(500);
      expect(deleteAttempts).toBe(2);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("kora_webhook_redis_lock_release_failed"));
      expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining("kora_webhook_idempotency_lock_leak"));
      expect(captureSpy).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ route: "POST /api/payments/kora-webhook" })
      );
      expect(captureSpy.mock.calls[0][1]).not.toHaveProperty("webhookLockLeak");
    });

    it("logs critical lock-leak alert and flags captureApiException when delete persistently fails", async () => {
      const secret = "sk_live_test_leak_del_12345";
      process.env.KORA_SECRET_KEY = secret;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const captureSpy = vi.fn();

      vi.doMock("@/lib/logger", () => ({ captureApiException: captureSpy }));
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyCharge: vi.fn().mockRejectedValue(new Error("gateway down")),
          verifyPayout: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({ data: null, error: null }),
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: vi.fn() }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({ settleWithdrawalByReference: vi.fn() }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), eval: vi.fn().mockResolvedValue(1) },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn().mockResolvedValue({ error: { message: "permission denied" } }),
              })),
            })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      const res = await POST(
        makeKoraRequest(secret, {
          event: "charge.success",
          data: { reference: "ref_leak_1", status: "success", currency: "NGN", amount: 1000 },
        })
      );

      expect(res.status).toBe(500);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("kora_webhook_idempotency_lock_leak"));
      expect(captureSpy).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          route: "POST /api/payments/kora-webhook",
          reference: "ref_leak_1",
          extra: {
            webhookLockLeak: true,
            dbEventKey: "ref_leak_1:charge.success:success",
          },
        })
      );
    });

    it("throws and releases DB lock when settleWithdrawalByReference returns { success: false } on transfer.success", async () => {
      const secret = "sk_live_test_wd_succ_fail_12345";
      process.env.KORA_SECRET_KEY = secret;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const deleteEq2 = vi.fn().mockResolvedValue({ error: null });

      vi.doMock("@/lib/logger", () => ({ captureApiException: vi.fn() }));
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyPayout: vi.fn().mockResolvedValue({
            status: "success",
            currency: "NGN",
            amount: 4950,
            fee: 50,
          }),
          verifyCharge: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({
          data: {
            reference: "wdr_succ_fail_1",
            type: "withdrawal",
            status: "processing",
            user_email: "alice@paayh.com",
            amount: 5000,
            metadata: { net_amount: 4950 },
          },
          error: null,
        }),
      }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({
        settleWithdrawalByReference: vi.fn().mockResolvedValue({
          success: false,
          alreadySettled: false,
          status: "rpc_error",
          error: "statement timeout",
        }),
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), eval: vi.fn().mockResolvedValue(1) },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({ eq: vi.fn(() => ({ eq: deleteEq2 })) })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      const res = await POST(
        makeKoraRequest(secret, {
          event: "transfer.success",
          data: { reference: "wdr_succ_fail_1", status: "success", currency: "NGN", amount: 4950 },
        })
      );
      expect(res.status).toBe(500);
      expect(deleteEq2).toHaveBeenCalledWith("event_key", "wdr_succ_fail_1:transfer.success:success");
    });

    it("returns 400 for valid JSON non-object payloads (null, array) and propagates webhookLockLeak through real captureApiException", async () => {
      const secret = "sk_live_test_null_body_12345";
      process.env.KORA_SECRET_KEY = secret;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      for (const body of ["null", "[]", '"hello"']) {
        const sig = createHmac("sha256", secret).update(body).digest("hex");
        const res = await POST(
          new NextRequest("https://paayh.com/api/payments/kora-webhook", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-korapay-signature": sig },
            body,
          })
        );
        expect(res.status).toBe(400);
      }

      vi.resetModules();
      vi.doUnmock("@/lib/logger");
      process.env.KORA_SECRET_KEY = secret;
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyCharge: vi.fn().mockRejectedValue(new Error("boom")),
          verifyPayout: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({ data: null, error: null }),
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: vi.fn() }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({ settleWithdrawalByReference: vi.fn() }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), eval: vi.fn().mockResolvedValue(1) },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn().mockResolvedValue({ error: { message: "delete denied" } }),
              })),
            })),
          })),
        },
      }));
      const { POST: PostWithRealLogger } = await import("../../app/api/payments/kora-webhook/route");
      const resLeak = await PostWithRealLogger(
        makeKoraRequest(secret, {
          event: "charge.success",
          data: { reference: "ref_real_logger_1", status: "success", currency: "NGN", amount: 500 },
        })
      );
      expect(resLeak.status).toBe(500);
      const loggedLines = errSpy.mock.calls.map((c) => String(c[0]));
      expect(
        loggedLines.some(
          (l) => l.includes('"webhookLockLeak":true') && l.includes("ref_real_logger_1:charge.success:success")
        )
      ).toBe(true);
    });

    it("proceeds under authoritative DB lock when Redis SET NX reports stale existing lock", async () => {
      const secret = "sk_live_test_stale_redis_12345";
      process.env.KORA_SECRET_KEY = secret;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const processSpy = vi.fn().mockResolvedValue({ alreadyProcessed: false });

      vi.doMock("@/lib/logger", () => ({ captureApiException: vi.fn() }));
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyCharge: vi.fn().mockResolvedValue({
            status: "success",
            currency: "NGN",
            amount: 2500,
            reference: "ref_stale_1",
          }),
          verifyPayout: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({
          data: {
            reference: "ref_stale_1",
            type: "ad_campaign",
            user_email: "buyer@paayh.com",
            metadata: { ad_id: "ad_1" },
          },
          error: null,
        }),
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: processSpy }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({ settleWithdrawalByReference: vi.fn() }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          // Simulate stale residual lock left behind after prior failed attempt
          set: vi.fn().mockResolvedValue(null),
          eval: vi.fn().mockResolvedValue(1),
        },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })) })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      const res = await POST(
        makeKoraRequest(secret, {
          event: "charge.success",
          data: { reference: "ref_stale_1", status: "success", currency: "NGN", amount: 2500 },
        })
      );

      expect(res.status).toBe(200);
      expect(processSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("stale Redis lock bypassed"));
    });

    it("throws and releases DB lock when Branch B isFailed payments.update returns { error }, overwrites stale failure metadata, handles sync Redis eval throws, and succeeds when error is null", async () => {
      const secret = "sk_live_test_b_fail_upd_12345";
      process.env.KORA_SECRET_KEY = secret;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const deleteEq2 = vi.fn().mockResolvedValue({ error: null });
      const capturedUpdates: Array<Record<string, any>> = [];
      let updateErr: { message: string } | null = { message: "deadlock detected" };
      const redisEval = vi.fn().mockResolvedValue(1);

      vi.doMock("@/lib/logger", () => ({ captureApiException: vi.fn() }));
      vi.doMock("@/lib/payment/kora", () => ({
        KoraService: {
          verifyCharge: vi.fn().mockResolvedValue({
            status: "failed",
            currency: "NGN",
            amount: 3000,
            reference: "pay_fail_upd_1",
          }),
          verifyPayout: vi.fn(),
        },
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn().mockResolvedValue({
          data: {
            reference: "pay_fail_upd_1",
            type: "ad_campaign",
            status: "pending",
            user_email: "buyer@paayh.com",
            metadata: { ad_id: "ad_fail_1", failure_reason: "old stale reason", kora_data: { old: true } },
          },
          error: null,
        }),
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({ processSuccessfulPayment: vi.fn() }));
      vi.doMock("@/lib/services/payoutSettlementService", () => ({ settleWithdrawalByReference: vi.fn() }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), eval: redisEval },
        isRedisReady: () => true,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            delete: vi.fn(() => ({ eq: vi.fn(() => ({ eq: deleteEq2 })) })),
            update: vi.fn((payload: Record<string, any>) => {
              capturedUpdates.push(payload);
              return {
                eq: vi.fn(() => ({
                  in: vi.fn(async () => ({ error: updateErr })),
                })),
              };
            }),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      // Sync throw from redisConnection.eval must NOT skip DB lock release
      redisEval.mockImplementationOnce(() => {
        throw new Error("sync eval boom");
      });
      const failRes = await POST(
        makeKoraRequest(secret, {
          event: "charge.failed",
          data: { reference: "pay_fail_upd_1", status: "failed", message: "insufficient funds" },
        })
      );
      expect(failRes.status).toBe(500);
      expect(deleteEq2).toHaveBeenCalledWith("event_key", "pay_fail_upd_1:charge.failed:failed");
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("kora_webhook_redis_lock_release_failed"))).toBe(true);

      // eval returning 0 emits miss warning
      redisEval.mockResolvedValueOnce(0);
      const missRes = await POST(
        makeKoraRequest(secret, {
          event: "charge.failed",
          data: { reference: "pay_fail_upd_1", status: "failed", message: "insufficient funds" },
        })
      );
      expect(missRes.status).toBe(500);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("kora_webhook_redis_lock_release_miss"))).toBe(true);

      updateErr = null;
      const okRes = await POST(
        makeKoraRequest(secret, {
          event: "charge.failed",
          data: { reference: "pay_fail_upd_1", status: "failed", message: "insufficient funds" },
        })
      );
      expect(okRes.status).toBe(200);
      const lastUpdatePayload = capturedUpdates[capturedUpdates.length - 1];
      expect(lastUpdatePayload?.metadata?.ad_id).toBe("ad_fail_1");
      expect(lastUpdatePayload?.metadata?.failure_reason).toBe("insufficient funds");
      expect(lastUpdatePayload?.metadata?.kora_data).toEqual({
        reference: "pay_fail_upd_1",
        status: "failed",
        message: "insufficient funds",
      });
    });
  });

  describe("2. feed-drop webhook Redis error fallback", () => {
    it("falls back to durable webhook_events instead of falsely returning duplicate when Redis throws", async () => {
      process.env.WEBHOOK_SECRET_KEY = "test-feed-drop-secret";
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const dispatchSpy = vi.fn().mockResolvedValue(undefined);
      const dbInsertSpy = vi.fn().mockResolvedValue({ error: null });

      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockRejectedValue(new Error("ECONNRESET")) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn(() => ({ insert: dbInsertSpy })) },
      }));
      vi.doMock("@/lib/webhookDispatcher", async () => {
        const actual = await vi.importActual<typeof import("../webhookDispatcher")>("../webhookDispatcher");
        return {
          ...actual,
          getWebhookSecret: () => "test-feed-drop-secret",
          dispatchFeedDropWebhook: dispatchSpy,
        };
      });
      vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn() }));

      const { POST } = await import("../../app/api/webhooks/feed-drop/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/webhooks/feed-drop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-feed-drop-secret",
            "x-xea-nonce": "nonce_redis_err_1",
          },
          body: JSON.stringify({ event: "ad.dropped", data: { ad: { id: "ad_drop_1" } } }),
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, event: "ad.dropped", adId: "ad_drop_1" });
      expect(dbInsertSpy).toHaveBeenCalledTimes(1);
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    });

    it("returns duplicate:true when Redis throws and DB fallback hits 23505", async () => {
      process.env.WEBHOOK_SECRET_KEY = "test-feed-drop-secret";
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const dispatchSpy = vi.fn();

      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockRejectedValue(new Error("ECONNRESET")) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: { code: "23505", message: "duplicate key" } }),
          })),
        },
      }));
      vi.doMock("@/lib/webhookDispatcher", async () => {
        const actual = await vi.importActual<typeof import("../webhookDispatcher")>("../webhookDispatcher");
        return {
          ...actual,
          getWebhookSecret: () => "test-feed-drop-secret",
          dispatchFeedDropWebhook: dispatchSpy,
        };
      });
      vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn() }));

      const { POST } = await import("../../app/api/webhooks/feed-drop/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/webhooks/feed-drop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-feed-drop-secret",
            "x-xea-nonce": "nonce_dup_1",
          },
          body: JSON.stringify({ event: "ad.dropped", data: { ad: { id: "ad_drop_2" } } }),
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, duplicate: true });
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it("returns 400 on malformed JSON without burning nonce, and releases Redis/DB replay locks on downstream failure", async () => {
      process.env.WEBHOOK_SECRET_KEY = "test-feed-drop-secret";
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const redisSet = vi.fn().mockResolvedValue("OK");
      const redisDel = vi.fn().mockResolvedValue(1);
      const dbInsert = vi.fn().mockResolvedValue({ error: null });
      const dbDeleteEq2 = vi.fn().mockResolvedValue({ error: null });
      const dispatchSpy = vi.fn().mockRejectedValue(new Error("pubsub down"));

      vi.doMock("@/lib/redis", () => ({
        default: { set: redisSet, del: redisDel },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: dbInsert,
            delete: vi.fn(() => ({ eq: vi.fn(() => ({ eq: dbDeleteEq2 })) })),
          })),
        },
      }));
      vi.doMock("@/lib/webhookDispatcher", async () => {
        const actual = await vi.importActual<typeof import("../webhookDispatcher")>("../webhookDispatcher");
        return {
          ...actual,
          getWebhookSecret: () => "test-feed-drop-secret",
          dispatchFeedDropWebhook: dispatchSpy,
        };
      });
      vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn() }));

      const { POST } = await import("../../app/api/webhooks/feed-drop/route");
      const badJsonRes = await POST(
        new NextRequest("https://paayh.com/api/webhooks/feed-drop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-feed-drop-secret",
            "x-xea-nonce": "nonce_bad_json",
          },
          body: "{not-json",
        })
      );
      expect(badJsonRes.status).toBe(400);
      expect(redisSet).not.toHaveBeenCalled();
      expect(dbInsert).not.toHaveBeenCalled();

      const failRes = await POST(
        new NextRequest("https://paayh.com/api/webhooks/feed-drop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-feed-drop-secret",
            "x-xea-nonce": "nonce_release_redis",
          },
          body: JSON.stringify({ event: "ad.dropped", data: { ad: { id: "ad_rel_1" } } }),
        })
      );
      expect(failRes.status).toBe(500);
      expect(redisDel).toHaveBeenCalledWith("webhook:feed_drop:nonce:nonce_release_redis");

      // Now verify DB lock release when Redis throws during SET
      redisSet.mockRejectedValueOnce(new Error("redis down"));
      const failDbRes = await POST(
        new NextRequest("https://paayh.com/api/webhooks/feed-drop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-feed-drop-secret",
            "x-xea-nonce": "nonce_release_db",
          },
          body: JSON.stringify({ event: "ad.dropped", data: { ad: { id: "ad_rel_2" } } }),
        })
      );
      expect(failDbRes.status).toBe(500);
      expect(dbDeleteEq2).toHaveBeenCalledWith("event_key", "nonce_release_db");
    });
  });

  describe("3. Shared versioned user feed cache key helpers", () => {
    it("includes base feed:ads key and appends :vN keys when pool version > 0", async () => {
      expect(getUserFeedCacheKeys("user@paayh.com", "0")).toEqual([
        "feed:ad_ids:user@paayh.com",
        "feed:ads:user@paayh.com",
        "feed:profiles:user@paayh.com",
      ]);

      const versioned = await resolveUserFeedCacheKeys(
        { get: vi.fn().mockResolvedValue("9") },
        "user@paayh.com"
      );
      expect(versioned).toEqual([
        "feed:ad_ids:user@paayh.com",
        "feed:ads:user@paayh.com",
        "feed:profiles:user@paayh.com",
        "feed:ad_ids:user@paayh.com:v9",
        "feed:profiles:user@paayh.com:v9",
      ]);

      const fallback = await resolveUserFeedCacheKeys(
        { get: vi.fn().mockRejectedValue(new Error("down")) },
        "user@paayh.com"
      );
      expect(fallback).toEqual([
        "feed:ad_ids:user@paayh.com",
        "feed:ads:user@paayh.com",
        "feed:profiles:user@paayh.com",
      ]);
    });
  });

  describe("4. lib/env.ts fail-fast production checks", () => {
    it("throws on missing required keys or weak AUTH0_SECRET in production runtime", async () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.NEXT_PHASE;
      delete process.env.VITEST;
      delete process.env.AUTH0_SECRET;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      await expect(import("../env")).rejects.toThrow(/CRITICAL SECURITY MISCONFIGURATION/);

      vi.resetModules();
      process.env.AUTH0_SECRET = "xea-default-auth0-secret-key-32ch";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
      await expect(import("../env")).rejects.toThrow(/insecure default placeholder/);

      vi.resetModules();
      process.env.AUTH0_SECRET = " ".repeat(40);
      await expect(import("../env")).rejects.toThrow(/insecure default placeholder/);
    });

    it("does not throw during phase-production-build or when only EARN_TOKEN_SECRET is missing", async () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.VITEST;
      process.env.NEXT_PHASE = "phase-production-build";
      delete process.env.AUTH0_SECRET;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const { getEnv } = await import("../env");
      expect(() => getEnv()).not.toThrow();

      delete process.env.NEXT_PHASE;
      process.env.AUTH0_SECRET = "a".repeat(40);
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
      delete process.env.EARN_TOKEN_SECRET;
      expect(() => getEnv()).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("EARN_TOKEN_SECRET"));
    });
  });

  describe("5. Shared Sentry PII scrubber", () => {
    it("recursively scrubs nested objects, arrays, circular refs, and string request.data", () => {
      const circular: Record<string, unknown> = { email: "alice@paayh.com", note: "contact bob@paayh.com" };
      circular.self = circular;

      const event = {
        message: "Error for alice@paayh.com with Bearer secretToken123",
        request: {
          url: "https://paayh.com/api/test?pin=4321&ok=1",
          headers: { Authorization: "Bearer abc.def.ghi", "x-custom": "ok" },
          cookies: { appSession: "raw" },
          data: {
            nested: {
              pin: "9999",
              items: [{ account_number: "0123456789", msg: "mail test@example.com" }],
            },
            circular,
          },
        },
        extra: { deep: { list: [{ token: "xyz", safe: "keep" }] } },
      } as any;

      const scrubbed = scrubSentryEvent(event);
      expect(scrubbed.message).toContain("[EMAIL_REDACTED]");
      expect(scrubbed.message).toContain("Bearer [REDACTED]");
      expect(scrubbed.request?.url).toContain("pin=[REDACTED]");
      expect(scrubbed.request?.headers?.Authorization).toBe("[REDACTED]");
      expect(scrubbed.request?.cookies).toEqual({});
      expect((scrubbed.request?.data as any).nested.pin).toBe("[REDACTED]");
      expect((scrubbed.request?.data as any).nested.items[0].account_number).toBe("[REDACTED]");
      expect((scrubbed.request?.data as any).nested.items[0].msg).toContain("[EMAIL_REDACTED]");
      expect((scrubbed.request?.data as any).circular.email).toBe("[REDACTED]");
      expect((scrubbed.request?.data as any).circular.self).toBe("[CIRCULAR]");
      expect((scrubbed.extra as any).deep.list[0].token).toBe("[REDACTED]");
      expect((scrubbed.extra as any).deep.list[0].safe).toBe("keep");

      const strData = scrubSentryEvent({
        request: { data: "token=secret123 email=a@b.com password=pw" },
      } as any);
      expect(strData.request?.data).toBe("token=[REDACTED] email=[REDACTED] password=[REDACTED]");

      const jsonStrData = scrubSentryEvent({
        request: {
          data: JSON.stringify({ pin: "4321", account_number: "0123456789", nested: { otp: "999999", ok: true } }),
          query_string: [["pin", "1234"], ["ok", "yes"]],
        },
        tags: { email: "tag@paayh.com", route: "/api/test" },
        contexts: { payload: { bvn: "12345678901", when: new Date("2026-01-01T00:00:00.000Z") } },
        breadcrumbs: [{ message: "Basic dXNlcjpwYXNz", data: { "x-korapay-signature": "sig123" } }],
      } as any);
      expect(JSON.parse(String(jsonStrData.request?.data))).toEqual({
        pin: "[REDACTED]",
        account_number: "[REDACTED]",
        nested: { otp: "[REDACTED]", ok: true },
      });
      expect(jsonStrData.request?.query_string).toEqual([["pin", "[REDACTED]"], ["ok", "yes"]]);
      expect(jsonStrData.tags).toEqual({ email: "[REDACTED]", route: "/api/test" });
      expect((jsonStrData.contexts as any).payload).toEqual({
        bvn: "[REDACTED]",
        when: "2026-01-01T00:00:00.000Z",
      });
      expect(jsonStrData.breadcrumbs?.[0].message).toBe("Basic [REDACTED]");
      expect((jsonStrData.breadcrumbs?.[0].data as any)["x-korapay-signature"]).toBe("[REDACTED]");

      const truncJson = scrubSentryEvent({
        request: { data: '{"token":"partialSecret999' },
      } as any);
      expect(String(truncJson.request?.data)).not.toContain("partialSecret999");

      const encodedMail = scrubSentryEvent({
        request: { url: "https://paayh.com/?u=alice%40example.com" },
      } as any);
      expect(encodedMail.request?.url).toBe("https://paayh.com/?u=[EMAIL_REDACTED]");

      // Max depth guard
      let deepObj: Record<string, unknown> = { email: "leaf@example.com" };
      for (let i = 0; i < 10; i++) deepObj = { next: deepObj };
      const deepScrubbed = scrubRecord(deepObj);
      expect(JSON.stringify(deepScrubbed)).toContain("[MAX_DEPTH_REDACTED]");

      const bc = scrubSentryBreadcrumb({
        message: "Called with Bearer myjwt",
        data: { nested: { bvn: "12345678901" } },
      });
      expect(bc.message).toBe("Called with Bearer [REDACTED]");
      expect((bc.data as any).nested.bvn).toBe("[REDACTED]");
    });
  });

  describe("6. Worker readiness & CI Deno edge-check contracts", () => {
    it("scripts/run-worker.ts deduplicates shutdownWorkers() across mid-boot/post-boot SIGTERM races, serves query-stripped health checks, and exits 1 on uncaughtException", async () => {
      const ts = await import("typescript");
      const raw = fs.readFileSync(path.join(process.cwd(), "scripts/run-worker.ts"), "utf8");
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: "scripts/run-worker.ts",
      }).outputText;

      async function runScenario(opts: {
        mode:
          | "mid-boot-sigterm"
          | "post-boot-pre-queue-sigterm"
          | "queue-reject-during-sigterm"
          | "uncaught-during-sigterm"
          | "uncaught-exception";
      }) {
        let resolveStart!: (v: { role: "all"; enabledWorkers: string[] }) => void;
        let resolveQueue!: (v: Record<string, unknown>) => void;
        let rejectQueue!: (err: Error) => void;
        let resolveShutdown!: () => void;
        const startPromise = new Promise<{ role: "all"; enabledWorkers: string[] }>((r) => {
          resolveStart = r;
        });
        const queuePromise = new Promise<Record<string, unknown>>((r, j) => {
          resolveQueue = r;
          rejectQueue = j;
        });
        const shutdownPromiseGate = new Promise<void>((r) => {
          resolveShutdown = r;
        });
        const shutdownWorkers = vi.fn(() => shutdownPromiseGate);
        const exitCalls: number[] = [];
        let reqHandler: ((req: { url?: string }, res: { writeHead: (c: number, h: Record<string, string>) => void; end: (b: string) => void }) => Promise<void> | void) | null = null;
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const fakeInterval = vi.fn();

        const probe = async (url: string) => {
          let code = 0;
          let body = "";
          await reqHandler!(
            { url },
            {
              writeHead: (c) => {
                code = c;
              },
              end: (b) => {
                body = b;
              },
            }
          );
          return { code, body };
        };

        const fakeProcess = {
          cwd: () => process.cwd(),
          env: { ...process.env, WORKER_ROLE: "all", PORT: "0" },
          on: (event: string, cb: (...args: unknown[]) => void) => {
            const list = listeners.get(event) || [];
            list.push(cb);
            listeners.set(event, list);
          },
          exit: (code: number) => {
            exitCalls.push(code);
          },
        };

        const customRequire = (spec: string) => {
          if (spec === "http") {
            return {
              createServer: (fn: typeof reqHandler) => {
                reqHandler = fn;
                return {
                  listen: (_port: unknown, cb?: () => void) => {
                    cb?.();
                    return { close: (closeCb?: () => void) => closeCb?.() };
                  },
                };
              },
            };
          }
          if (spec === "dotenv") return { config: () => {} };
          if (spec === "path") return path;
          if (spec === "../lib/workers/lifecycle") {
            return {
              startWorkers: () => startPromise,
              shutdownWorkers,
            };
          }
          if (spec === "../lib/queue") {
            return queuePromise;
          }
          throw new Error(`Unexpected require in run-worker.ts: ${spec}`);
        };

        const fakeModule = { exports: {} };
        const wrapped = transpiled.replace(
          /Promise\.resolve\(\)\.then\(\(\) => __importStar\(require\(([^)]+)\)\)\)/g,
          (_m, spec) => `Promise.resolve().then(() => require(${spec}))`
        );
        const consoleSpy = {
          log: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        };
        const fn = new Function(
          "require",
          "module",
          "exports",
          "process",
          "console",
          "setInterval",
          "clearInterval",
          wrapped
        );
        fn(
          customRequire,
          fakeModule,
          fakeModule.exports,
          fakeProcess,
          consoleSpy,
          fakeInterval,
          vi.fn()
        );

        // Wait a tick for dynamic import("../lib/workers/lifecycle") to call startWorkers()
        await new Promise((r) => setImmediate(r));
        const liveStarting = await probe("/livez?probe=1");
        const healthStarting = await probe("/health?probe=1");
        expect(liveStarting.code).toBe(200);
        expect(healthStarting.code).toBe(503);
        expect(JSON.parse(healthStarting.body).status).toBe("starting");

        if (opts.mode === "mid-boot-sigterm") {
          listeners.get("SIGTERM")?.[0]?.();
          listeners.get("SIGINT")?.[0]?.();
          expect((await probe("/health")).code).toBe(503);
          expect((await probe("/livez")).code).toBe(503);
          resolveStart({ role: "all", enabledWorkers: ["feed"] });
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(exitCalls).toEqual([]);
          resolveShutdown();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(exitCalls).toEqual([0]);
          expect(fakeInterval).not.toHaveBeenCalled();
          resolveQueue({});
        } else if (opts.mode === "post-boot-pre-queue-sigterm") {
          resolveStart({ role: "all", enabledWorkers: ["feed"] });
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          // Ready now, waiting on queue import
          expect((await probe("/ready?check=1")).code).toBe(200);
          listeners.get("SIGTERM")?.[0]?.();
          listeners.get("SIGINT")?.[0]?.();
          expect((await probe("/health?check=1")).code).toBe(503);
          expect(JSON.parse((await probe("/health")).body).status).toBe("draining");
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          resolveQueue({});
          resolveShutdown();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(fakeInterval).not.toHaveBeenCalled();
          expect(exitCalls).toEqual([0]);
        } else if (opts.mode === "queue-reject-during-sigterm") {
          resolveStart({ role: "all", enabledWorkers: ["feed"] });
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          listeners.get("SIGTERM")?.[0]?.();
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          rejectQueue(new Error("queue import aborted"));
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          // In-flight graceful drain must NOT be aborted with exit(1)
          expect(exitCalls).toEqual([]);
          resolveShutdown();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(exitCalls).toEqual([0]);
        } else if (opts.mode === "uncaught-during-sigterm") {
          resolveStart({ role: "all", enabledWorkers: ["feed"] });
          resolveQueue({
            feedQueue: { getWaitingCount: async () => 0 },
            paymentQueue: { getWaitingCount: async () => 0 },
            campaignsQueue: { getWaitingCount: async () => 0 },
            hlsQueue: { getWaitingCount: async () => 0 },
          });
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          listeners.get("SIGTERM")?.[0]?.();
          listeners.get("uncaughtException")?.[0]?.(new Error("boom during drain"));
          resolveShutdown();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(exitCalls).toEqual([1]);
        } else {
          resolveStart({ role: "all", enabledWorkers: ["feed"] });
          resolveQueue({
            feedQueue: { getWaitingCount: async () => 0 },
            paymentQueue: { getWaitingCount: async () => 0 },
            campaignsQueue: { getWaitingCount: async () => 0 },
            hlsQueue: { getWaitingCount: async () => 0 },
          });
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect((await probe("/health")).code).toBe(200);
          listeners.get("uncaughtException")?.[0]?.(new Error("fatal boom"));
          resolveShutdown();
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          expect(shutdownWorkers).toHaveBeenCalledTimes(1);
          expect(exitCalls).toEqual([1]);
        }
      }

      await runScenario({ mode: "mid-boot-sigterm" });
      await runScenario({ mode: "post-boot-pre-queue-sigterm" });
      await runScenario({ mode: "queue-reject-during-sigterm" });
      await runScenario({ mode: "uncaught-during-sigterm" });
      await runScenario({ mode: "uncaught-exception" });
    });

    it("earn webhook validates payload before locking and rolls back Redis/DB locks on downstream failure", async () => {
      vi.doUnmock("@/lib/logger");
      process.env.WEBHOOK_SECRET_KEY = "test-earn-secret";
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const redisSet = vi.fn().mockResolvedValue("OK");
      const redisEval = vi.fn().mockResolvedValue(1);
      const dbInsert = vi.fn().mockResolvedValue({ error: null });
      let dbDeleteAttempts = 0;
      let dbDeleteErr: { message: string } | null = null;
      const dbDeleteEq2 = vi.fn(async () => {
        dbDeleteAttempts += 1;
        if (dbDeleteErr && dbDeleteAttempts === 1) return { error: dbDeleteErr };
        return { error: dbDeleteErr && dbDeleteErr.message === "persist" ? dbDeleteErr : null };
      });
      const publishSpy = vi.fn().mockResolvedValue(undefined);
      const invalidateSpy = vi.fn().mockResolvedValue(undefined);

      vi.doMock("@/lib/redis", () => ({
        default: { set: redisSet, eval: redisEval },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            insert: dbInsert,
            delete: vi.fn(() => ({ eq: vi.fn(() => ({ eq: dbDeleteEq2 })) })),
          })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        publishLiveBalanceUpdate: publishSpy,
        invalidateCachedProfile: invalidateSpy,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn() }));

      const { POST } = await import("../../app/api/webhooks/earn/route");
      const makeEarnReq = (body: string, nonce: string) =>
        new NextRequest("https://paayh.com/api/webhooks/earn", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-earn-secret",
            "x-xea-nonce": nonce,
          },
          body,
        });

      for (const badBody of [
        "",
        "{invalid-json",
        "null",
        "[]",
        '"str"',
        JSON.stringify({ event: "earn", data: null }),
        JSON.stringify({ event: "earn", data: [] }),
        JSON.stringify({ event: "earn", data: { userEmail: 123 } }),
        JSON.stringify({ event: "earn", data: { userEmail: "   " } }),
      ]) {
        const res = await POST(makeEarnReq(badBody, "nonce_bad"));
        expect(res.status, `body=${badBody}`).toBe(400);
      }
      expect(redisSet).not.toHaveBeenCalled();
      expect(dbInsert).not.toHaveBeenCalled();

      // Downstream failure rolls back Redis lock via owner-token Lua eval
      publishSpy.mockRejectedValueOnce(new Error("pubsub down"));
      const redisFailRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_r_fail")
      );
      expect(redisFailRes.status).toBe(500);
      expect(redisEval).toHaveBeenCalledWith(
        expect.stringContaining("DEL"),
        1,
        "webhook:nonce:nonce_r_fail",
        expect.any(String)
      );

      // Redis throws -> DB fallback acquires -> invalidateCachedProfile throws -> DB delete retried once
      redisSet.mockRejectedValueOnce(new Error("redis reset"));
      dbDeleteAttempts = 0;
      dbDeleteErr = { message: "transient" };
      invalidateSpy.mockRejectedValueOnce(new Error("cache boom"));
      const dbFailRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_db_fail")
      );
      expect(dbFailRes.status).toBe(500);
      expect(dbDeleteAttempts).toBe(2);
      expect(dbDeleteEq2).toHaveBeenCalledWith("event_key", "nonce_db_fail");

      // Persistent DB delete failure logs critical alert
      redisSet.mockRejectedValueOnce(new Error("redis reset"));
      dbDeleteAttempts = 0;
      dbDeleteErr = { message: "persist" };
      publishSpy.mockRejectedValueOnce(new Error("pubsub down 2"));
      errSpy.mockClear();
      const leakRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_db_leak")
      );
      expect(leakRes.status).toBe(500);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("earn_webhook_idempotency_lock_leak"))).toBe(true);
      expect(
        errSpy.mock.calls.some(
          (c) => String(c[0]).includes('"webhookLockLeak":true') && String(c[0]).includes("nonce_db_leak")
        )
      ).toBe(true);

      // Whitespace-only x-xea-nonce falls back to sha384 payload hash instead of storing blank Redis key
      redisSet.mockClear();
      const wsNonceRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "   ")
      );
      expect(wsNonceRes.status).toBe(200);
      expect(String(redisSet.mock.calls[0][0])).toMatch(/^webhook:nonce:hash:[0-9a-f]{96}$/);

      // Trailing junk in x-xea-timestamp is rejected with 401
      const badTsRes = await POST(
        new NextRequest("https://paayh.com/api/webhooks/earn", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-secret": "test-earn-secret",
            "x-xea-timestamp": `${Date.now()}junk`,
          },
          body: JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }),
        })
      );
      expect(badTsRes.status).toBe(401);

      // eval returning 0 warns; eval rejecting logs error
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      redisEval.mockResolvedValueOnce(0);
      publishSpy.mockRejectedValueOnce(new Error("eval zero"));
      expect(
        (
          await POST(
            makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_eval_0")
          )
        ).status
      ).toBe(500);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("earn_webhook_redis_lock_release_miss"))).toBe(true);

      redisEval.mockRejectedValueOnce(new Error("NOSCRIPT"));
      publishSpy.mockRejectedValueOnce(new Error("eval reject"));
      errSpy.mockClear();
      expect(
        (
          await POST(
            makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_eval_err")
          )
        ).status
      ).toBe(500);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("earn_webhook_redis_lock_release_failed"))).toBe(true);

      // Happy path returns 200 and passes normalized email
      dbDeleteErr = null;
      const okRes = await POST(
        makeEarnReq(
          JSON.stringify({ event: "earn", data: { userEmail: "  Alice@Paayh.com ", amount: 10, newBalance: 50 } }),
          "nonce_ok"
        )
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ success: true, userEmail: "alice@paayh.com" });

      // Duplicate Redis nonce returns 200 without publishing
      publishSpy.mockClear();
      redisSet.mockResolvedValueOnce(null);
      const dupRedisRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_dup_r")
      );
      expect(dupRedisRes.status).toBe(200);
      expect(publishSpy).not.toHaveBeenCalled();

      // Redis down + DB 23505 duplicate returns 200; non-duplicate DB error fails closed with 503
      redisSet.mockRejectedValueOnce(new Error("redis down"));
      dbInsert.mockResolvedValueOnce({ error: { code: "23505", message: "duplicate key" } });
      const dupDbRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_dup_db")
      );
      expect(dupDbRes.status).toBe(200);
      expect(publishSpy).not.toHaveBeenCalled();

      redisSet.mockRejectedValueOnce(new Error("redis down"));
      dbInsert.mockResolvedValueOnce({ error: { code: "08006", message: "connection failure" } });
      const dbOutageRes = await POST(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_503_db")
      );
      expect(dbOutageRes.status).toBe(503);
      expect(publishSpy).not.toHaveBeenCalled();

      // Falls back to redis.del when eval is unavailable
      vi.resetModules();
      process.env.WEBHOOK_SECRET_KEY = "test-earn-secret";
      const redisDel = vi.fn().mockResolvedValue(1);
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), del: redisDel },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: vi.fn() } }));
      vi.doMock("@/lib/utils/cache", () => ({
        publishLiveBalanceUpdate: vi.fn().mockRejectedValue(new Error("boom")),
        invalidateCachedProfile: vi.fn(),
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({ recordSecuritySignal: vi.fn() }));
      const { POST: PostDelFallback } = await import("../../app/api/webhooks/earn/route");
      const delFallbackRes = await PostDelFallback(
        makeEarnReq(JSON.stringify({ event: "earn", data: { userEmail: "u@paayh.com", amount: 5 } }), "nonce_del_fb")
      );
      expect(delFallbackRes.status).toBe(500);
      expect(redisDel).toHaveBeenCalledWith("webhook:nonce:nonce_del_fb");
    });

    it("lib/logger.ts redacts expanded secrets/PII while preserving telemetry email hashing", async () => {
      vi.doUnmock("@/lib/logger");
      vi.doUnmock("../logger");
      const { hashEmailForTelemetry, redactPiiString, redactPiiValue } = await import("../logger");
      const rawEmail = "alice@paayh.com";
      const expectedHash = hashEmailForTelemetry(rawEmail)!;

      // Standalone raw & %40-encoded emails hash identically
      expect(redactPiiString("User alice@paayh.com failed")).toBe(`User ${expectedHash} failed`);
      expect(redactPiiString("User alice%40paayh.com failed")).toBe(`User ${expectedHash} failed`);

      // Key-value secrets & PII
      const kv = redactPiiString(
        "phone=+2348012345678&account_number=0123456789&accountNumber=9876543210&password=pw&email=bob@paayh.com&bvn=12345678901&nin=10987654321&otp=654321&cvv=999"
      );
      expect(kv).toBe(
        "phone=[REDACTED]&account_number=[REDACTED]&accountNumber=[REDACTED]&password=[REDACTED]&email=[REDACTED]&bvn=[REDACTED]&nin=[REDACTED]&otp=[REDACTED]&cvv=[REDACTED]"
      );

      // Basic auth & JSON strings & secret headers
      expect(redactPiiString("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [REDACTED]");
      const jsonStr = redactPiiString(
        JSON.stringify({
          password: "secret",
          "x-webhook-secret": "whsec_123",
          "x-korapay-signature": "sig_123",
          "x-cron-secret": "cron_123",
          email: "bob@paayh.com",
          ok: true,
        })
      );
      expect(JSON.parse(jsonStr)).toEqual({
        password: "[REDACTED]",
        "x-webhook-secret": "[REDACTED]",
        "x-korapay-signature": "[REDACTED]",
        "x-cron-secret": "[REDACTED]",
        email: "[REDACTED]",
        ok: true,
      });

      // Object redaction: email key hashed (including %40), secret headers redacted, Date/Buffer/circular safe
      const circular: Record<string, unknown> = { email: "alice%40paayh.com", otp: "112233" };
      circular.self = circular;
      const redactedObj = redactPiiValue({
        "x-webhook-secret": "topsecret",
        "x-api-key": "key123",
        when: new Date("2026-01-01T00:00:00.000Z"),
        raw: Buffer.from("secret-bytes"),
        circular,
      }) as Record<string, any>;
      expect(redactedObj["x-webhook-secret"]).toBe("[REDACTED]");
      expect(redactedObj["x-api-key"]).toBe("[REDACTED]");
      expect(redactedObj.when).toBe("2026-01-01T00:00:00.000Z");
      expect(redactedObj.raw).toBe("[BINARY_REDACTED]");
      expect(redactedObj.circular.email).toBe(expectedHash);
      expect(redactedObj.circular.otp).toBe("[REDACTED]");
      expect(redactedObj.circular.self).toBe("[CIRCULAR]");

      // Prefixed underscore keys, colon-separated headers, escaped nested JSON, truncated quoted JSON,
      // JSON validity on embedded kv strings, camelCase keys, ArrayBuffer, and non-string email values
      expect(
        redactPiiString(
          "foo_secret=bar&my_token=abc&user_password=pw123&bank_account_number=0123456789&auth_api_key=k999"
        )
      ).toBe(
        "foo_secret=[REDACTED]&my_token=[REDACTED]&user_password=[REDACTED]&bank_account_number=[REDACTED]&auth_api_key=[REDACTED]"
      );
      expect(
        redactPiiString("email_verified=true&token_count=5&spin=1&opinion=good&password_reset=true")
      ).toBe("email_verified=true&token_count=5&spin=1&opinion=good&password_reset=true");

      const headerStr = redactPiiString(
        "x-webhook-secret: whsec_12345\nx-api-key: ak_999\nx-korapay-signature: sig_abc\nCookie: appSession=secret; other=1\nAuthorization: raw_api_key\nAuthorization: Basic dXNlcjpwYXNz\nAuthorization: Bearer eyJhbGciOi\nAuthorization: Basic [REDACTED] trailing_secret"
      );
      expect(headerStr).toBe(
        "x-webhook-secret: [REDACTED]\nx-api-key: [REDACTED]\nx-korapay-signature: [REDACTED]\nCookie: [REDACTED]\nAuthorization: [REDACTED]\nAuthorization: Basic [REDACTED]\nAuthorization: Bearer [REDACTED]\nAuthorization: [REDACTED]"
      );
      expect(
        scrubSentryEvent({
          message: "Authorization: Basic dXNlcjpwYXNz\nAuthorization: Bearer eyJhbGciOi\nAuthorization: Basic [REDACTED] extra",
        } as any).message
      ).toBe(
        "Authorization: Basic [REDACTED]\nAuthorization: Bearer [REDACTED]\nAuthorization: [REDACTED]"
      );

      expect(redactPiiString('{"password":"abc,def')).toBe('{"password":"[REDACTED]"');
      const doubleJson = JSON.stringify(JSON.stringify({ password: 'a"b\\c', ok: true }));
      const redactedDoubleJson = redactPiiString(doubleJson);
      expect(redactedDoubleJson).not.toContain('a\\"b');
      expect(redactedDoubleJson).toContain('\\"[REDACTED]\\"');
      expect(JSON.parse(redactPiiString('{"msg":"pin=1234"}'))).toEqual({ msg: "pin=[REDACTED]" });

      const expandedObj = redactPiiValue({
        userEmail: "alice@paayh.com",
        phoneNumber: "+2348012345678",
        phone_number: "+2348099999999",
        accessToken: "tok123",
        refreshToken: "ref123",
        idToken: "id123",
        authToken: "at123",
        auth_token: "at_123",
        sessionToken: "st123",
        session_token: "st_123",
        webhookSecret: "whsec_999",
        koraSecret: "sk_live_999",
        clientSecret: "cs_999",
        cardNumber: "4111111111111111",
        buf: new ArrayBuffer(8),
        email: 12345,
      }) as Record<string, unknown>;
      expect(expandedObj.userEmail).toBe(expectedHash);
      expect(expandedObj.email).toBe("[REDACTED]");
      expect(expandedObj.buf).toBe("[BINARY_REDACTED]");
      for (const k of [
        "phoneNumber",
        "phone_number",
        "accessToken",
        "refreshToken",
        "idToken",
        "authToken",
        "auth_token",
        "sessionToken",
        "session_token",
        "webhookSecret",
        "koraSecret",
        "clientSecret",
        "cardNumber",
      ]) {
        expect(expandedObj[k], `expected ${k} redacted`).toBe("[REDACTED]");
      }
      expect(
        scrubRecord({
          userEmail: "bad@local",
          phoneNumber: "+2348012345678",
          webhookSecret: "whsec_999",
          buf: new ArrayBuffer(8),
        })
      ).toEqual({
        userEmail: "[REDACTED]",
        phoneNumber: "[REDACTED]",
        webhookSecret: "[REDACTED]",
        buf: "[BINARY_REDACTED]",
      });

      // Quoted KV redaction, escaped JSON backslash/quote grammar, JSON header preservation,
      // apikey/api_key/proxy_authorization headers, and BASIC_AUTH_RE false-positive avoidance
      expect(
        redactPiiString(
          'password="mysecret123" phone="+2348012345678" email="alice@paayh.com" account_number="0123456789" otp="123456" pin="4321"'
        )
      ).toBe(
        'password="[REDACTED]" phone="[REDACTED]" email="[REDACTED]" account_number="[REDACTED]" otp="[REDACTED]" pin="[REDACTED]"'
      );
      expect(
        JSON.parse(JSON.parse(redactPiiString(JSON.stringify(JSON.stringify({ msg: "password=secret", ok: true })))))
      ).toEqual({ msg: "password=[REDACTED]", ok: true });
      expect(
        JSON.parse(JSON.parse(redactPiiString(JSON.stringify(JSON.stringify({ password: "abc\\", ok: true })))))
      ).toEqual({ password: "[REDACTED]", ok: true });
      expect(
        JSON.parse(JSON.parse(redactPiiString(JSON.stringify(JSON.stringify({ password: 'a\\"b', ok: true })))))
      ).toEqual({ password: "[REDACTED]", ok: true });
      expect(
        JSON.parse(redactPiiString(JSON.stringify({ err: "Authorization: Bearer secret123", ok: true })))
      ).toEqual({ err: "Authorization: Bearer [REDACTED]", ok: true });
      expect(
        JSON.parse(redactPiiString(JSON.stringify({ err: "x-webhook-secret: whsec_123", ok: true })))
      ).toEqual({ err: "x-webhook-secret: [REDACTED]", ok: true });
      expect(
        JSON.parse(redactPiiString(JSON.stringify({ err: "Cookie: a=1; b=2", ok: true })))
      ).toEqual({ err: "Cookie: [REDACTED]", ok: true });
      expect(redactPiiString('Authorization: Basic [REDACTED]" evil')).toBe("Authorization: [REDACTED]");
      expect(redactPiiString('Authorization: "secret"')).toBe("Authorization: [REDACTED]");
      expect(redactPiiString("apikey: sk_live_123\napi_key: ak_456\nproxy_authorization: raw_secret")).toBe(
        "apikey: [REDACTED]\napi_key: [REDACTED]\nproxy_authorization: [REDACTED]"
      );
      expect(redactPiiString("basic configuration error; Basic validation failed; Basic Config")).toBe(
        "basic configuration error; Basic validation failed; Basic Config"
      );
      expect(redactPiiString("Basic dXNlcjpwYXNz basic abc123 Basic secret==")).toBe(
        "Basic [REDACTED] Basic [REDACTED] Basic [REDACTED]"
      );
    });

    it("lib/redis.ts skips eager connect and marks Redis unready during phase-production-build", async () => {
      vi.doUnmock("@/lib/redis");
      vi.doUnmock("../redis");
      process.env.NEXT_PHASE = "phase-production-build";
      process.env.REDIS_URL = "redis://127.0.0.1:6399";
      const redisMod = await import("../redis");
      expect(redisMod.isRedisReady()).toBe(false);
      expect(await redisMod.ensureRedisConnected(50)).toBe(false);
    });

    it(".github/workflows/ci.yml runs Deno typecheck for all 5 Edge Function entrypoints", () => {
      const ci = fs.readFileSync(path.join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
      expect(ci).toContain("edge-check:");
      expect(ci).toContain("denoland/setup-deno@v2");
      expect(ci).toContain("deno check --no-lock");
      for (const fn of [
        "campaigns-action/index.ts",
        "earn-payout/index.ts",
        "payments-action/index.ts",
        "user-action/index.ts",
        "withdrawals-action/index.ts",
      ]) {
        expect(ci).toContain(`supabase/functions/${fn}`);
      }
    });
  });
});
