import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  redisStore,
  redisReadyState,
  mockRedis,
  mockDb,
  mockRecordLiveTransferDelta,
  mockRunAutomatedDiscrepancyCheck,
} = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  const redisReadyState = { ready: true };
  const mockRedis: Record<string, any> = {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, val: string, ...args: any[]) => {
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      return "OK";
    }),
    del: vi.fn(async (key: string) => (redisStore.delete(key) ? 1 : 0)),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async () => 1),
    zadd: vi.fn(async () => 1),
    eval: vi.fn(async () => 1),
  };

  const mockDb = {
    from: vi.fn(),
    rpc: vi.fn(),
  };

  return {
    redisStore,
    redisReadyState,
    mockRedis,
    mockDb,
    mockRecordLiveTransferDelta: vi.fn(async () => {}),
    mockRunAutomatedDiscrepancyCheck: vi.fn(async () => ({
      healthy: true,
      varianceNaira: 0,
      circuitBreakerTripped: false,
      message: "ok",
    })),
  };
});

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: vi.fn(async () => "sender@paayh.com"),
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  isRedisReady: () => redisReadyState.ready,
  isRedisQuotaExceeded: () => false,
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn(async () => {}),
}));

vi.mock("@/lib/payments/recipientResolver", () => ({
  resolveTransferRecipientAccount: vi.fn(async () => ({
    ok: true,
    user: { email: "recipient@paayh.com", username: "@recipient" },
  })),
}));

vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: vi.fn(async () => {}),
}));

vi.mock("@/lib/queue", () => ({
  paymentQueue: { add: vi.fn(async () => {}) },
}));

vi.mock("@/lib/security/rateLimiter", () => ({
  checkEmergencyPause: vi.fn(async () => ({ allowed: true })),
  checkSenderRateLimit: vi.fn(async () => ({ allowed: true })),
  checkRecipientRateLimit: vi.fn(async () => ({ allowed: true })),
  reserveSenderBalance: vi.fn(async () => ({ success: true, currentBalance: 10000 })),
  acquireWalletLock: vi.fn(async () => true),
  acquireWalletLockWithToken: vi.fn(async () => "wallet-lock-token"),
  releaseWalletLock: vi.fn(async () => {}),
}));

vi.mock("@/lib/security/clientIp", () => ({
  getTrustedClientIpFromHeaders: vi.fn(() => "203.0.113.10"),
}));

vi.mock("@/lib/security/discrepancyAuditor", () => ({
  recordLiveTransferDelta: mockRecordLiveTransferDelta,
  runAutomatedDiscrepancyCheck: mockRunAutomatedDiscrepancyCheck,
  freezeUserAccount: vi.fn(async () => ({ success: true, message: "ok" })),
  isUserAccountFrozen: vi.fn(async () => ({ frozen: false })),
}));

vi.mock("@/lib/logger", () => ({
  captureApiException: vi.fn(),
}));

vi.mock("@/lib/security/walletPinHelper", () => ({
  verifyTransactionPin: vi.fn(async () => ({ valid: true })),
  resolveStoredWalletPinHash: vi.fn(() => "hashed-pin"),
}));

vi.mock("@/lib/payment/platformFeeService", () => ({
  recordPaayhPlatformFee: vi.fn(async () => {}),
}));

import { POST } from "@/app/api/payments/transfer/route";

function makeTransferReq(idempotencyKey: string) {
  return new NextRequest("https://paayh.com/api/payments/transfer", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-idempotency-key": idempotencyKey,
      "user-agent": "vitest-transfer-agent",
    },
    body: JSON.stringify({
      recipientEmail: "@recipient",
      amount: 500,
      pin: "1234",
      idempotencyKey,
    }),
  });
}

beforeEach(() => {
  redisStore.clear();
  redisReadyState.ready = true;
  vi.clearAllMocks();
  mockDb.from.mockImplementation((table: string) => {
    if (table === "users") {
      return {
        select: (cols: string) => ({
          eq: () => ({
            maybeSingle: async () =>
              cols.includes("wallet_pin_hash")
                ? {
                    data: {
                      username: "sender",
                      wallet_pin_hash: "hashed-pin",
                      passphrase: null,
                      security_hold_until: null,
                    },
                    error: null,
                  }
                : {
                    data: {
                      security_hold_until: null,
                      ad_account_status: "active",
                      suspended_until: null,
                    },
                    error: null,
                  },
          }),
        }),
      };
    }
    return {
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    };
  });
  mockDb.rpc.mockResolvedValue({
    data: {
      success: true,
      reference: "TX-REF-1",
      new_sender_balance: 9500,
      recipient_handle: "@recipient",
    },
    error: null,
  });
});

describe("Step 4 H2.1: POST /api/payments/transfer discrepancy check throttle lock", () => {
  it("runs runAutomatedDiscrepancyCheck once across consecutive transfers via lock:discrepancy_check:throttle EX 60 NX", async () => {
    const res1 = await POST(makeTransferReq("idem-transfer-key-0001"));
    expect(res1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockRecordLiveTransferDelta).toHaveBeenCalledTimes(1);
    expect(mockRunAutomatedDiscrepancyCheck).toHaveBeenCalledTimes(1);
    expect(mockRunAutomatedDiscrepancyCheck).toHaveBeenCalledWith({
      ip: "203.0.113.10",
      userAgent: "vitest-transfer-agent",
    });
    expect(mockRedis.set).toHaveBeenCalledWith(
      "lock:discrepancy_check:throttle",
      "1",
      "EX",
      60,
      "NX"
    );

    // Second transfer within 60s sees throttle lock already held -> skips RPC check
    const res2 = await POST(makeTransferReq("idem-transfer-key-0002"));
    expect(res2.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockRecordLiveTransferDelta).toHaveBeenCalledTimes(2);
    expect(mockRunAutomatedDiscrepancyCheck).toHaveBeenCalledTimes(1);
  });

  it("skips runAutomatedDiscrepancyCheck cleanly when Redis is down", async () => {
    redisReadyState.ready = false;
    const res = await POST(makeTransferReq("idem-transfer-key-0003"));
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockRunAutomatedDiscrepancyCheck).not.toHaveBeenCalled();
  });

  it("does NOT turn a succeeded transfer into HTTP 500 if redisConnection.set throws synchronously on throttle lock", async () => {
    mockRedis.set.mockImplementation((key: string, val: string, ...args: any[]) => {
      if (key === "lock:discrepancy_check:throttle") {
        throw new Error("sync redis error");
      }
      if (args.includes("NX") && redisStore.has(key)) return Promise.resolve(null);
      redisStore.set(key, String(val));
      return Promise.resolve("OK");
    });

    const res = await POST(makeTransferReq("idem-transfer-key-0004"));
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockRunAutomatedDiscrepancyCheck).not.toHaveBeenCalled();
  });
});
