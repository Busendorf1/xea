import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { recordSignalMock, trackFingerprintMock, markOnlineMock, verifyAdminMock, onlineCountsMock, snapshotMock } =
  vi.hoisted(() => ({
    recordSignalMock: vi.fn(async () => {}),
    trackFingerprintMock: vi.fn(async () => {}),
    markOnlineMock: vi.fn(),
    verifyAdminMock: vi.fn(),
    onlineCountsMock: vi.fn(async () => ({
      available: true,
      onlineNow: 12,
      activeLast15m: 25,
      windowMinutes: 5,
    })),
    snapshotMock: vi.fn(async () => ({
      available: true,
      generatedAt: "2026-01-01T00:00:00.000Z",
      overallStatus: "ok" as const,
      signals: [],
      recentEvents: [],
    })),
  }));

vi.mock("@/lib/security/securitySignals", () => ({
  recordSecuritySignal: recordSignalMock,
  trackAdminFingerprint: trackFingerprintMock,
  markUserOnline: markOnlineMock,
  getOnlineUserCounts: onlineCountsMock,
  getSecuritySignalsSnapshot: snapshotMock,
}));

vi.mock("../security/securitySignals", () => ({
  recordSecuritySignal: recordSignalMock,
  trackAdminFingerprint: trackFingerprintMock,
  markUserOnline: markOnlineMock,
  getOnlineUserCounts: onlineCountsMock,
  getSecuritySignalsSnapshot: snapshotMock,
}));

vi.mock("@/lib/authHelper", () => ({
  verifyAdminUser: verifyAdminMock,
}));

vi.mock("@/lib/auth0", () => ({
  auth0: { getSession: vi.fn(async () => null) },
}));

vi.mock("@/lib/redis", () => ({
  default: {},
  redisConnection: {},
  isRedisReady: () => false,
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
    })),
  },
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn(async () => {}),
}));

vi.mock("@/lib/payment/kora", () => ({
  KoraService: {},
}));

vi.mock("@/lib/payment/processPayment", () => ({
  processSuccessfulPayment: vi.fn(async () => {}),
}));

vi.mock("@/lib/logger", () => ({
  captureApiException: vi.fn(),
}));

vi.mock("@/lib/services/payoutSettlementService", () => ({
  settleWithdrawalByReference: vi.fn(async () => {}),
}));

vi.mock("../../lib/payment/paymentLookup", () => ({
  findPaymentByAnyReference: vi.fn(async () => ({ data: null, error: null })),
}));

import { GET as getSecuritySignals } from "@/app/api/admin/security-signals/route";
import { POST as koraWebhookPost } from "@/app/api/payments/kora-webhook/route";
import { POST as earnWebhookPost } from "@/app/api/webhooks/earn/route";
import { GET as rolloverCronGet } from "@/app/api/cron/process-rollover/route";
import { verifyAdminUserCore } from "@/lib/auth/bearerAndAdminVerifier";
import { checkRateLimit, clearInMemoryRateLimitPrefix } from "@/lib/edgeRateLimit";
import { recordFailedPinAttempt } from "@/lib/security/walletPinHelper";

const flushAsync = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  recordSignalMock.mockClear();
  trackFingerprintMock.mockClear();
  markOnlineMock.mockClear();
  verifyAdminMock.mockReset();
  clearInMemoryRateLimitPrefix("test_rl");
  process.env.ADMIN_EMAIL = "admin@paayh.com";
});

describe("GET /api/admin/security-signals", () => {
  it("returns 403 when caller is not an admin", async () => {
    verifyAdminMock.mockResolvedValue(null);
    const req = new NextRequest("https://paayh.com/api/admin/security-signals");
    const res = await getSecuritySignals(req);
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("returns online counts and security snapshot for verified admins", async () => {
    verifyAdminMock.mockResolvedValue({ email: "admin@paayh.com" });
    const req = new NextRequest("https://paayh.com/api/admin/security-signals");
    const res = await getSecuritySignals(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(markOnlineMock).toHaveBeenCalledWith("admin@paayh.com");
    expect(body.online).toMatchObject({ available: true, onlineNow: 12, activeLast15m: 25 });
    expect(body.overallStatus).toBe("ok");
  });
});

describe("security signal wiring", () => {
  it("flags rejected admin origin, unauthenticated admin calls, denied non-admins, and fingerprints valid admins", async () => {
    // 1. Foreign origin on POST
    const badOriginReq = new NextRequest("https://paayh.com/api/admin/users", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(await verifyAdminUserCore(badOriginReq, async () => "admin@paayh.com")).toBeNull();
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "admin_origin_rejected",
      expect.objectContaining({ detail: expect.stringContaining("https://evil.example") })
    );

    recordSignalMock.mockClear();
    // 2. Unauthenticated
    const unauthReq = new NextRequest("https://paayh.com/api/admin/stats");
    expect(await verifyAdminUserCore(unauthReq, async () => null)).toBeNull();
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith("admin_unauthenticated", expect.any(Object));

    recordSignalMock.mockClear();
    // 3. Non-admin probing
    const nonAdminReq = new NextRequest("https://paayh.com/api/admin/stats");
    expect(await verifyAdminUserCore(nonAdminReq, async () => "user@example.com")).toBeNull();
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "admin_access_denied",
      expect.objectContaining({ email: "user@example.com" })
    );

    // 4. Valid admin -> fingerprint tracked
    const okReq = new NextRequest("https://paayh.com/api/admin/stats");
    expect(await verifyAdminUserCore(okReq, async () => "admin@paayh.com")).toEqual({
      email: "admin@paayh.com",
    });
    await flushAsync();
    expect(trackFingerprintMock).toHaveBeenCalledWith("admin@paayh.com", okReq);
  });

  it("emits rate_limit_exceeded when checkRateLimit blocks a request", async () => {
    const req = new NextRequest("https://paayh.com/api/test", {
      headers: { "x-real-ip": "203.0.113.5" },
    });
    const r1 = await checkRateLimit(req, { limit: 1, windowSeconds: 60, identifierPrefix: "test_rl" });
    expect(r1.allowed).toBe(true);
    const r2 = await checkRateLimit(req, { limit: 1, windowSeconds: 60, identifierPrefix: "test_rl" });
    expect(r2.allowed).toBe(false);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "rate_limit_exceeded",
      expect.objectContaining({ detail: "limiter=test_rl" })
    );
  });

  it("emits wallet_pin_failed and wallet_pin_lockout on repeated failed PIN attempts", async () => {
    const key = `pin_verify:victim_${Date.now()}@example.com`;
    for (let i = 0; i < 4; i++) {
      const res = await recordFailedPinAttempt(key);
      expect(res.locked).toBe(false);
    }
    const lockedRes = await recordFailedPinAttempt(key);
    expect(lockedRes.locked).toBe(true);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "wallet_pin_failed",
      expect.objectContaining({ detail: "bucket=pin_verify" })
    );
    expect(recordSignalMock).toHaveBeenCalledWith(
      "wallet_pin_lockout",
      expect.objectContaining({ detail: expect.stringContaining("locked") })
    );
  });

  it("emits webhook_signature_invalid on missing or invalid Kora webhook signatures", async () => {
    process.env.KORA_SECRET_KEY = "sk_test_real_secret_key_for_hmac";
    const missingSigReq = new NextRequest("https://paayh.com/api/payments/kora-webhook", {
      method: "POST",
      body: JSON.stringify({ event: "charge.success", data: { reference: "ref-1" } }),
    });
    const res1 = await koraWebhookPost(missingSigReq);
    expect(res1.status).toBe(401);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "webhook_signature_invalid",
      expect.objectContaining({ detail: "kora: missing signature header" })
    );

    recordSignalMock.mockClear();
    const badSigReq = new NextRequest("https://paayh.com/api/payments/kora-webhook", {
      method: "POST",
      headers: { "x-korapay-signature": "deadbeef" },
      body: JSON.stringify({ event: "charge.success", data: { reference: "ref-forged-99" } }),
    });
    const res2 = await koraWebhookPost(badSigReq);
    expect(res2.status).toBe(401);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "webhook_signature_invalid",
      expect.objectContaining({ detail: "kora: signature mismatch ref=ref-forged-99" })
    );
  });

  it("emits webhook_signature_invalid on /api/webhooks/earn and cron_unauthorized_probe on /api/cron/*", async () => {
    process.env.WEBHOOK_SECRET_KEY = "test-webhook-secret";
    const badEarnReq = new NextRequest("https://paayh.com/api/webhooks/earn", {
      method: "POST",
      headers: { "x-webhook-secret": "wrong-secret" },
      body: JSON.stringify({ event: "earn", data: {} }),
    });
    const earnRes = await earnWebhookPost(badEarnReq);
    expect(earnRes.status).toBe(403);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "webhook_signature_invalid",
      expect.objectContaining({ detail: "earn: invalid x-webhook-secret" })
    );

    recordSignalMock.mockClear();
    process.env.CRON_SECRET = "real-cron-secret";
    const badCronReq = new NextRequest("https://paayh.com/api/cron/process-rollover", {
      headers: { authorization: "Bearer wrong-cron-secret" },
    });
    const cronRes = await rolloverCronGet(badCronReq);
    expect(cronRes.status).toBe(401);
    await flushAsync();
    expect(recordSignalMock).toHaveBeenCalledWith(
      "cron_unauthorized_probe",
      expect.objectContaining({ detail: "cron: process-rollover" })
    );
  });
});
