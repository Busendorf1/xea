import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { hashWalletPinAsync } from "../security/piiCrypto";
import { isWalletPinErrorResponse } from "../../components/ui/WalletPinField";

const ORIG_ENV = { ...process.env };
const TEST_EMAIL = "rec5-user@paayh.com";
const TEST_PIN = "7391";

function makeWalletPayRequest(body: Record<string, unknown>) {
  return new NextRequest("https://paayh.com/api/payments/wallet-pay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeBoostRequest(body: Record<string, unknown>) {
  return new NextRequest("https://paayh.com/api/campaigns/boost", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeCancelRequest(body: Record<string, unknown>) {
  return new NextRequest("https://paayh.com/api/monetize/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Recommendation #5 — walletUnlockToken parity across Web verifyTransactionPin callers", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.PII_ENCRYPTION_KEY = "rec5-test-cnsa-master-key-0123456789abcdef";
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function setupWalletPayMocks(storedPinHash: string) {
    const spendSpy = vi.fn().mockResolvedValue({ success: true, newBalance: 4000 });
    const refundSpy = vi.fn().mockResolvedValue({ success: true });
    const redisStore = new Map<string, string>();
    const redisTtls = new Map<string, number>();
    const redisMock = {
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: any[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, String(v));
        const exIdx = args.indexOf("EX");
        if (exIdx >= 0 && typeof args[exIdx + 1] === "number") {
          redisTtls.set(k, args[exIdx + 1]);
        }
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let count = 0;
        for (const k of keys) {
          redisTtls.delete(k);
          if (redisStore.delete(k)) count++;
        }
        return count;
      }),
      incr: vi.fn(async (k: string) => {
        const next = Number(redisStore.get(k) ?? "0") + 1;
        redisStore.set(k, String(next));
        return next;
      }),
      expire: vi.fn(async (k: string, seconds: number) => {
        redisTtls.set(k, seconds);
        return 1;
      }),
      ttl: vi.fn(async (k: string) => redisTtls.get(k) ?? -1),
      eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
        if (redisStore.get(key) === token) {
          redisStore.delete(key);
          redisTtls.delete(key);
          return 1;
        }
        return 0;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(TEST_EMAIL),
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: redisMock,
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      spendWalletBalanceAtomic: spendSpy,
      refundWalletDeductionAtomic: refundSpy,
    }));
    vi.doMock("@/lib/security/securityHoldHelper", () => ({
      resolveActiveSecurityHold: vi.fn().mockResolvedValue({ active: false }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          if (table === "users") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: "user-rec5-1",
                  email: TEST_EMAIL,
                  balance: 10000,
                  country: "NG",
                  wallet_pin_hash: storedPinHash,
                  passphrase: null,
                  security_hold_until: null,
                  ad_account_status: "active",
                },
                error: null,
              }),
            };
            return chain;
          }
          if (table === "adds") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
            return chain;
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      },
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const route = await import("../../app/api/payments/wallet-pay/route");
    return { POST: route.POST, pinHelper, spendSpy, refundSpy, redisStore };
  }

  it("wallet-pay accepts a valid walletUnlockToken without a raw PIN (passes PIN auth into pre-validation)", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const { POST, pinHelper, spendSpy } = await setupWalletPayMocks(storedPinHash);
    const token = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    expect(token).toBeTruthy();

    const res = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: token,
        metadata: { adId: "missing-ad-id" },
      })
    );
    const body = await res.json();
    // 404 proves PIN auth succeeded and execution proceeded into publish_ad lookup
    expect(res.status).toBe(404);
    expect(body.error).toBe("Campaign not found in review queue");
    expect(spendSpy).not.toHaveBeenCalled();
  });

  it("wallet-pay rejects expired, forged, and revoked walletUnlockToken with 401 PIN_UNLOCK_EXPIRED shape", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const { POST, pinHelper, spendSpy } = await setupWalletPayMocks(storedPinHash);

    // 1. Expired token
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);

    const expRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: expiredToken,
        metadata: { adId: "ad-1" },
      })
    );
    const expBody = await expRes.json();
    nowSpy.mockRestore();

    expect(expRes.status).toBe(401);
    expect(expBody).toEqual({
      error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
      code: "PIN_UNLOCK_EXPIRED",
    });

    // 2. Forged / tampered token
    const validToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    const forgedToken = `${validToken.slice(0, -2)}${validToken.endsWith("00") ? "ff" : "00"}`;
    const forgedRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: forgedToken,
        metadata: { adId: "ad-1" },
      })
    );
    const forgedBody = await forgedRes.json();
    expect(forgedRes.status).toBe(401);
    expect(forgedBody).toEqual({
      error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
      code: "PIN_UNLOCK_EXPIRED",
    });

    // 3. Revoked token
    const revBase = Date.now();
    const revSpy = vi.spyOn(Date, "now").mockReturnValue(revBase - 2_000);
    const toRevoke = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    revSpy.mockReturnValue(revBase);
    await pinHelper.revokeWalletUnlockTokens(TEST_EMAIL);
    revSpy.mockRestore();

    const revRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: toRevoke,
        metadata: { adId: "ad-1" },
      })
    );
    const revBody = await revRes.json();
    expect(revRes.status).toBe(401);
    expect(revBody).toEqual({
      error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
      code: "PIN_UNLOCK_EXPIRED",
    });

    expect(spendSpy).not.toHaveBeenCalled();
  });

  it("wallet-pay falls back to raw pin / walletPin / transactionPin when walletUnlockToken is expired, forged, or revoked", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const { POST, pinHelper } = await setupWalletPayMocks(storedPinHash);

    const revBase = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(revBase - 2_000);
    const revokedToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    nowSpy.mockReturnValue(revBase);
    await pinHelper.revokeWalletUnlockTokens(TEST_EMAIL);
    nowSpy.mockRestore();

    for (const pinField of ["pin", "walletPin", "transactionPin"] as const) {
      const res = await POST(
        makeWalletPayRequest({
          type: "publish_ad",
          amount: 1000,
          walletUnlockToken: revokedToken,
          [pinField]: TEST_PIN,
          metadata: { adId: "missing-ad-id" },
        })
      );
      expect(res.status, `fallback via ${pinField} should pass PIN auth`).toBe(404);
    }
  });

  it("wallet-pay rejects oversized (>256) and non-string walletUnlockToken with 400, accepts boundary length 256 and null/empty absent values", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const { POST, spendSpy } = await setupWalletPayMocks(storedPinHash);

    // Oversized (257 chars) -> 400 even with raw pin
    const overRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: "wut:v1:" + "a".repeat(250),
        pin: TEST_PIN,
        metadata: { adId: "ad-1" },
      })
    );
    expect(overRes.status).toBe(400);
    expect((await overRes.json()).error).toBe("Invalid wallet unlock token.");

    // Non-string values -> 400
    for (const badVal of [12345, true, {}, ["wut:v1:abc"]]) {
      const badRes = await POST(
        makeWalletPayRequest({
          type: "publish_ad",
          amount: 1000,
          walletUnlockToken: badVal,
          metadata: { adId: "ad-1" },
        })
      );
      expect(badRes.status).toBe(400);
      expect((await badRes.json()).error).toBe("Invalid wallet unlock token.");
    }

    // Exact 256-char invalid string -> passes type/length check, rejected by verifyTransactionPin as 401 PIN_UNLOCK_EXPIRED
    const exact256 = "wut:v1:" + "a".repeat(249);
    expect(exact256.length).toBe(256);
    const exactRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: exact256,
        metadata: { adId: "ad-1" },
      })
    );
    expect(exactRes.status).toBe(401);
    expect((await exactRes.json()).code).toBe("PIN_UNLOCK_EXPIRED");

    // null and empty/whitespace treated as absent -> fails closed as missing 4-digit PIN (400), or passes with raw PIN
    for (const emptyVal of [null, "", "   "]) {
      const noPinRes = await POST(
        makeWalletPayRequest({
          type: "publish_ad",
          amount: 1000,
          walletUnlockToken: emptyVal,
          metadata: { adId: "ad-1" },
        })
      );
      expect(noPinRes.status).toBe(400);
      expect((await noPinRes.json()).error).toMatch(/4-digit Wallet PIN is required/i);

      const withPinRes = await POST(
        makeWalletPayRequest({
          type: "publish_ad",
          amount: 1000,
          walletUnlockToken: emptyVal,
          pin: TEST_PIN,
          metadata: { adId: "missing-ad-id" },
        })
      );
      expect(withPinRes.status).toBe(404);
    }

    expect(spendSpy).not.toHaveBeenCalled();
  });

  it("campaigns/boost accepts valid walletUnlockToken, rejects expired with 401 PIN_UNLOCK_EXPIRED, supports transactionPin fallback, and rejects oversized/non-string tokens with 400", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const applyUpdateSpy = vi.fn().mockResolvedValue(undefined);
    const redisStore = new Map<string, string>();
    const redisMock = {
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: any[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, String(v));
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
      eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
        if (redisStore.get(key) === token) {
          redisStore.delete(key);
          return 1;
        }
        return 0;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(TEST_EMAIL),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: redisMock,
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(),
      },
    }));
    vi.doMock("../../lib/ads/boostHelpers", () => ({
      resolveBoostTargetAndContext: vi.fn().mockResolvedValue({
        ad: {
          id: "ad-rec5",
          user_email: TEST_EMAIL,
          ad_type: "standard",
          impressions: 1000,
          remaining_impressions: 500,
          cost_per_impression: 1,
          is_bidded: false,
          admin_statement: null,
        },
        sourceTable: "addsactive",
        isHighlight: false,
        userRow: {
          country: "NG",
          wallet_pin_hash: storedPinHash,
          passphrase: null,
          security_hold_until: null,
        },
        userFetchError: null,
      }),
      checkAccountSecurityHold: vi.fn().mockResolvedValue({ active: false }),
      computeBoostPricingAndPayload: vi.fn().mockResolvedValue({
        totalCost: 0,
        effectiveCost: 1,
        currentCost: 1,
        adFloorRate: 1,
        customPriorityBidNgn: 0,
        updatePayload: { interest: "Tech" },
      }),
      applyCampaignBoostDatabaseUpdates: applyUpdateSpy,
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const { POST } = await import("../../app/api/campaigns/boost/route");

    // Valid token -> 200 success on zero-cost edit
    const validToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    const okRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5",
        paymentMethod: "wallet",
        walletUnlockToken: validToken,
      })
    );
    expect(okRes.status).toBe(200);
    expect(applyUpdateSpy).toHaveBeenCalledTimes(1);

    // Expired token -> 401 PIN_UNLOCK_EXPIRED
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    const expRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5",
        paymentMethod: "wallet",
        walletUnlockToken: expiredToken,
      })
    );
    const expBody = await expRes.json();
    nowSpy.mockRestore();
    expect(expRes.status).toBe(401);
    expect(expBody).toEqual({
      error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
      code: "PIN_UNLOCK_EXPIRED",
    });

    // Expired token + fallback transactionPin -> 200 success
    const fbRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5",
        paymentMethod: "wallet",
        walletUnlockToken: expiredToken,
        transactionPin: TEST_PIN,
      })
    );
    expect(fbRes.status).toBe(200);
    expect(applyUpdateSpy).toHaveBeenCalledTimes(2);

    // Oversized & non-string -> 400
    const overRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5",
        paymentMethod: "wallet",
        walletUnlockToken: "x".repeat(257),
      })
    );
    expect(overRes.status).toBe(400);

    const nonStrRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5",
        paymentMethod: "wallet",
        walletUnlockToken: { bad: true },
      })
    );
    expect(nonStrRes.status).toBe(400);
  });

  it("monetize/cancel rejects oversized/non-string walletUnlockToken with 400, returns 401 PIN_UNLOCK_EXPIRED for expired token, and accepts valid token", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const updateEqSpy = vi.fn().mockResolvedValue({ error: null });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(TEST_EMAIL),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        incr: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { wallet_pin_hash: storedPinHash, passphrase: null },
                error: null,
              }),
            }),
          }),
          update: vi.fn().mockReturnValue({
            eq: updateEqSpy,
          }),
        })),
      },
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const { POST } = await import("../../app/api/monetize/cancel/route");

    // Non-string -> 400 (must NOT silently bypass PIN check!)
    const badRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        walletUnlockToken: 9999,
      })
    );
    expect(badRes.status).toBe(400);
    expect(updateEqSpy).not.toHaveBeenCalled();

    // Oversized -> 400
    const overRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        walletUnlockToken: "wut:v1:" + "b".repeat(250),
      })
    );
    expect(overRes.status).toBe(400);
    expect(updateEqSpy).not.toHaveBeenCalled();

    // Expired -> 401 PIN_UNLOCK_EXPIRED
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    const expRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        walletUnlockToken: expiredToken,
      })
    );
    const expBody = await expRes.json();
    nowSpy.mockRestore();
    expect(expRes.status).toBe(401);
    expect(expBody.code).toBe("PIN_UNLOCK_EXPIRED");
    expect(updateEqSpy).not.toHaveBeenCalled();

    // Valid token -> 200
    const validToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    const okRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        walletUnlockToken: validToken,
      })
    );
    expect(okRes.status).toBe(200);
    expect(updateEqSpy).toHaveBeenCalledTimes(1);
  });

  it("recognizes PIN_UNLOCK_EXPIRED in isWalletPinErrorResponse and keeps deactivate explicitly disallowing walletUnlockToken", () => {
    expect(isWalletPinErrorResponse(401, { code: "PIN_UNLOCK_EXPIRED", error: "Session expired." })).toBe(true);
    expect(isWalletPinErrorResponse(400, { code: "PIN_UNLOCK_EXPIRED", error: "Expired." })).toBe(true);

    const deactivateSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/profile/deactivate/route.ts"),
      "utf8"
    );
    expect(deactivateSrc).toContain("walletUnlockToken: null");
  });

  it("wallet-pay falls through blank pin aliases without letting wrong explicit pin fall through", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const { POST, pinHelper } = await setupWalletPayMocks(storedPinHash);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);

    // Blank pin: "" should fall through to valid walletPin
    const blankRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: expiredToken,
        pin: "",
        walletPin: TEST_PIN,
        metadata: { adId: "missing-ad-id" },
      })
    );
    expect(blankRes.status).toBe(404);

    // Whitespace pin: "   " and blank walletPin should fall through to valid transactionPin
    const wsRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: expiredToken,
        pin: "   ",
        walletPin: "",
        transactionPin: TEST_PIN,
        metadata: { adId: "missing-ad-id" },
      })
    );
    expect(wsRes.status).toBe(404);

    // Explicit wrong pin MUST NOT fall through to valid walletPin
    const wrongRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: expiredToken,
        pin: "9999",
        walletPin: TEST_PIN,
        metadata: { adId: "missing-ad-id" },
      })
    );
    const wrongBody = await wrongRes.json();
    nowSpy.mockRestore();

    expect(wrongRes.status).toBe(401);
    expect(wrongBody.code).toBe("INVALID_PIN");
    expect(typeof wrongBody.attemptsRemaining).toBe("number");
  });

  it("wallet-pay rejects cross-user token replay, PIN-change stale tokens, active lockouts, and disabled legacy hash:v1 tokens", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const otherHash = await hashWalletPinAsync(TEST_PIN, "other-user@paayh.com");
    const rotatedHash = await hashWalletPinAsync("8426", TEST_EMAIL);
    const { POST, pinHelper } = await setupWalletPayMocks(storedPinHash);

    // 1. Cross-user token replay -> 401 PIN_UNLOCK_EXPIRED
    const otherUserToken = pinHelper.mintWalletUnlockToken("other-user@paayh.com", otherHash)!;
    const crossRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: otherUserToken,
        metadata: { adId: "ad-1" },
      })
    );
    expect(crossRes.status).toBe(401);
    expect((await crossRes.json()).code).toBe("PIN_UNLOCK_EXPIRED");

    // 2. Token minted for previous PIN hash (simulating PIN change) -> 401 PIN_UNLOCK_EXPIRED
    const stalePinToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, rotatedHash)!;
    const staleRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: stalePinToken,
        metadata: { adId: "ad-1" },
      })
    );
    expect(staleRes.status).toBe(401);
    expect((await staleRes.json()).code).toBe("PIN_UNLOCK_EXPIRED");

    // 3. Active 45-min PIN lockout blocks even a valid walletUnlockToken -> 429
    const validToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    for (let i = 0; i < 5; i++) {
      await POST(
        makeWalletPayRequest({
          type: "publish_ad",
          amount: 1000,
          pin: "9999",
          metadata: { adId: "ad-1" },
        })
      );
    }
    const lockedRes = await POST(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: validToken,
        metadata: { adId: "ad-1" },
      })
    );
    const lockedBody = await lockedRes.json();
    expect(lockedRes.status).toBe(429);
    expect(typeof lockedBody.retryAfter).toBe("number");
    expect(lockedBody.retryAfter).toBeGreaterThan(0);

    // 4. DISABLE_LEGACY_PIN_HASH_V1=true blocks valid token bound to hash:v1: -> 403 PIN_RESET_REQUIRED
    vi.resetModules();
    process.env.PII_ENCRYPTION_KEY = "rec5-test-cnsa-master-key-0123456789abcdef";
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    const legacyEmail = "legacy-rec5@paayh.com";
    const crypto = await import("node:crypto");
    const legacyHash = `hash:v1:${crypto.createHash("sha256").update(TEST_PIN).digest("hex")}`;

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(legacyEmail),
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        incr: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
        eval: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/security/securityHoldHelper", () => ({
      resolveActiveSecurityHold: vi.fn().mockResolvedValue({ active: false }),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      spendWalletBalanceAtomic: vi.fn(),
      refundWalletDeductionAtomic: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: "legacy-user-1",
                  email: legacyEmail,
                  wallet_pin_hash: legacyHash,
                  passphrase: null,
                  country: "NG",
                  security_hold_until: null,
                },
                error: null,
              }),
            }),
          }),
        })),
      },
    }));

    const legacyPinHelper = await import("../security/walletPinHelper");
    const legacyToken = legacyPinHelper.mintWalletUnlockToken(legacyEmail, legacyHash)!;
    const { POST: legacyPost } = await import("../../app/api/payments/wallet-pay/route");
    const legacyRes = await legacyPost(
      makeWalletPayRequest({
        type: "publish_ad",
        amount: 1000,
        walletUnlockToken: legacyToken,
        metadata: { adId: "ad-1" },
      })
    );
    expect(legacyRes.status).toBe(403);
    expect((await legacyRes.json()).code).toBe("PIN_RESET_REQUIRED");
  });

  it("campaigns/boost paid wallet boost (totalCost > 0) authorizes via walletUnlockToken and blank pin falls through", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const executeWalletSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, newBalance: 5000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(TEST_EMAIL),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        eval: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(),
      },
    }));
    vi.doMock("../../lib/ads/boostHelpers", () => ({
      resolveBoostTargetAndContext: vi.fn().mockResolvedValue({
        ad: {
          id: "ad-rec5-paid",
          user_email: TEST_EMAIL,
          ad_type: "standard",
          impressions: 1000,
          remaining_impressions: 500,
          cost_per_impression: 1,
          is_bidded: false,
          admin_statement: null,
        },
        sourceTable: "addsactive",
        isHighlight: false,
        userRow: {
          country: "NG",
          wallet_pin_hash: storedPinHash,
          passphrase: null,
          security_hold_until: null,
        },
        userFetchError: null,
      }),
      checkAccountSecurityHold: vi.fn().mockResolvedValue({ active: false }),
      computeBoostPricingAndPayload: vi.fn().mockResolvedValue({
        totalCost: 2500,
        effectiveCost: 1,
        currentCost: 1,
        adFloorRate: 1,
        customPriorityBidNgn: 0,
        updatePayload: { impressions: 3500 },
      }),
      applyCampaignBoostDatabaseUpdates: vi.fn(),
    }));
    vi.doMock("../../lib/ads/boostPaymentHandlers", () => ({
      executeBoostWalletPayment: executeWalletSpy,
      executeBoostCardCheckout: vi.fn(),
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const { POST } = await import("../../app/api/campaigns/boost/route");

    const validToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash)!;
    const paidRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5-paid",
        addImpressions: 2500,
        paymentMethod: "wallet",
        walletUnlockToken: validToken,
      })
    );
    expect(paidRes.status).toBe(200);
    expect(executeWalletSpy).toHaveBeenCalledTimes(1);

    // Blank pin + expired token falls through to valid transactionPin
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    const fbRes = await POST(
      makeBoostRequest({
        adId: "ad-rec5-paid",
        addImpressions: 2500,
        paymentMethod: "wallet",
        walletUnlockToken: expiredToken,
        pin: "",
        walletPin: "   ",
        transactionPin: TEST_PIN,
      })
    );
    nowSpy.mockRestore();
    expect(fbRes.status).toBe(200);
    expect(executeWalletSpy).toHaveBeenCalledTimes(2);
  });

  it("monetize/cancel honors transactionPin, forwards attemptsRemaining on invalid PIN, and falls back from expired token", async () => {
    const storedPinHash = await hashWalletPinAsync(TEST_PIN, TEST_EMAIL);
    const updatePayloads: Record<string, unknown>[] = [];
    const updateEqSpy = vi.fn().mockResolvedValue({ error: null });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(TEST_EMAIL),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        incr: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { wallet_pin_hash: storedPinHash, passphrase: null },
                error: null,
              }),
            }),
          }),
          update: vi.fn((payload: Record<string, unknown>) => {
            updatePayloads.push(payload);
            return { eq: updateEqSpy };
          }),
        })),
      },
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const { POST } = await import("../../app/api/monetize/cancel/route");

    // Wrong transactionPin alone MUST NOT silently bypass PIN verification; must forward attemptsRemaining
    const badTxPinRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        transactionPin: "9999",
      })
    );
    const badTxPinBody = await badTxPinRes.json();
    expect(badTxPinRes.status).toBe(401);
    expect(badTxPinBody.code).toBe("INVALID_PIN");
    expect(typeof badTxPinBody.attemptsRemaining).toBe("number");
    expect(updatePayloads.filter((p) => p.monetized === "false")).toHaveLength(0);

    // Expired token + blank pin + valid transactionPin -> 200
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expiredToken = pinHelper.mintWalletUnlockToken(TEST_EMAIL, storedPinHash, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    const okRes = await POST(
      makeCancelRequest({
        confirmText: "DEACTIVATE",
        walletUnlockToken: expiredToken,
        pin: "",
        transactionPin: TEST_PIN,
      })
    );
    nowSpy.mockRestore();
    expect(okRes.status).toBe(200);
    expect(updatePayloads.filter((p) => p.monetized === "false")).toHaveLength(1);
  });
});
