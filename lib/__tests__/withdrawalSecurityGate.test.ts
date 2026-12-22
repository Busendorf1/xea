import crypto from "crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

// ---- Shared hoistable mocks ----
const mockRedis = vi.hoisted(() => ({
  ready: false,
  store: new Map<string, string>(),
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  incr: vi.fn(),
  expire: vi.fn(),
  ttl: vi.fn(),
  eval: vi.fn(),
  lrange: vi.fn(),
  pipeline: vi.fn(),
}));

const mockDb = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
}));

const mockAuth = vi.hoisted(() => ({
  getAuthenticatedEmail: vi.fn(),
  verifyAdminUser: vi.fn(),
}));

const mockEdgeRateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, response: undefined })),
  getTrustedClientIp: vi.fn(() => "127.0.0.1"),
}));

const mockSecuritySignals = vi.hoisted(() => ({
  recordSecuritySignal: vi.fn(async () => {}),
}));

const mockRateLimiter = vi.hoisted(() => ({
  checkEmergencyPause: vi.fn(async () => ({ allowed: true, reason: "", statusCode: 200 })),
}));

const mockAuditor = vi.hoisted(() => ({
  isUserAccountFrozen: vi.fn(async () => ({ frozen: false, reason: "" })),
}));

const mockAdminGuard = vi.hoisted(() => ({
  checkAdminVelocityLimit: vi.fn(async () => ({ allowed: true })),
  recordAdminAuditTrail: vi.fn(async () => {}),
}));

const mockKora = vi.hoisted(() => ({
  hasLiveKey: vi.fn(() => true),
  getNairaBalance: vi.fn(async () => 5_000_000),
  verifyPayout: vi.fn(),
  initiateSinglePayout: vi.fn(),
  initiateBulkPayout: vi.fn(),
  invalidateBalanceCache: vi.fn(async () => {}),
}));

const mockPayoutProvider = vi.hoisted(() => ({
  getActiveGateway: vi.fn(() => "kora"),
  calculateTransferFee: vi.fn(() => 25),
  resolveAccount: vi.fn(async () => ({ account_name: "VERIFIED USER", account_number: "0123456789" })),
  initiatePayout: vi.fn(),
}));

const mockSettlement = vi.hoisted(() => ({
  settleWithdrawalByReference: vi.fn(async () => ({ success: true, alreadySettled: false })),
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  isRedisReady: () => mockRedis.ready,
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
  supabaseReadOnly: mockDb,
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: mockAuth.getAuthenticatedEmail,
  verifyAdminUser: mockAuth.verifyAdminUser,
  isAdminEmail: vi.fn((e: string) => e === "admin@paayh.com"),
}));

vi.mock("@/lib/edgeRateLimit", () => mockEdgeRateLimit);
vi.mock("@/lib/security/securitySignals", () => mockSecuritySignals);
vi.mock("@/lib/security/rateLimiter", () => mockRateLimiter);
vi.mock("@/lib/security/discrepancyAuditor", () => mockAuditor);
vi.mock("@/lib/security/adminGuard", () => mockAdminGuard);
vi.mock("@/lib/payment/kora", () => ({ KoraService: mockKora }));
vi.mock("@/lib/payment/payoutProvider", () => ({ PayoutProvider: mockPayoutProvider }));
vi.mock("@/lib/services/payoutSettlementService", () => mockSettlement);
vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn(async () => {}),
}));
vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: vi.fn(async () => {}),
}));

import {
  isKoraDisburseEncryptionEnabled,
  getKoraEncryptionFormat,
  encryptKoraPayload,
  decryptKoraPayload,
} from "@/lib/payment/koraEncryption";
import {
  DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
  DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
  DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
  DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
  CLEARANCE_TICKET_TTL_MS,
  PHONE_LOCKOUT_SECONDS,
  PHONE_MAX_ATTEMPTS,
  mintWithdrawalClearanceTicket,
  consumeWithdrawalClearanceTicket,
  isWithdrawalExpiredForAutoRestore,
  verifyS2SGateSignature,
  checkPhoneAttemptLockout,
  recordFailedPhoneAttempt,
  clearFailedPhoneAttempts,
  getWithdrawalCapConfig,
} from "@/lib/security/withdrawalSecurityGate";
import {
  mintWithdrawalAuthToken,
  verifyAndConsumeWithdrawalAuthToken,
} from "@/lib/security/withdrawalAuthToken";
import { hmacSha384Hex } from "@/lib/security/cnsa2Crypto";
import { POST as securityCheckPOST } from "@/app/api/withdrawals/security-check/route";
import { GET as capGET, POST as capPOST } from "@/app/api/admin/payouts/cap/route";
import { restoreSingleExpiredWithdrawal } from "@/lib/services/payoutAutoRestoreService";
import {
  handleRetrySinglePayout,
  handleRetryBulkPayouts,
} from "@/lib/admin/adminPayoutRetryActions";
import { handleProcessAllQueuedPayouts } from "@/lib/admin/adminPayoutActions";
import { acquirePayoutLock } from "@/lib/admin/adminPayoutHelpers";
import {
  acquireWithdrawalMutex,
  acquireWithdrawalIdempotency,
} from "@/lib/withdrawals/initiateGuards";
import { POST as cronProcessPayoutsPOST } from "@/app/api/cron/process-payouts/route";

/** Minimal chainable Supabase mock builder */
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
    gte: vi.fn(() => chain),
    lte: vi.fn(() => chain),
    contains: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    range: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
    single: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

const savedEnv = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
}

beforeEach(() => {
  vi.clearAllMocks();
  restoreEnv();
  process.env.WITHDRAWAL_GATE_SECRET = "test-s2s-gate-secret-cnsa2-value-123456";
  process.env.CRON_SECRET = "test-cron-secret-value-xyz";
  mockRedis.ready = false;
  mockRedis.store.clear();
  mockRedis.get.mockImplementation(async (k: string) => mockRedis.store.get(k) ?? null);
  mockRedis.set.mockImplementation(async (k: string, v: string, ...args: any[]) => {
    const hasNx = args.includes("NX");
    if (hasNx && mockRedis.store.has(k)) return null;
    mockRedis.store.set(k, String(v));
    return "OK";
  });
  mockRedis.del.mockImplementation(async (k: string) => {
    mockRedis.store.delete(k);
    return 1;
  });
  mockRedis.ttl.mockResolvedValue(PHONE_LOCKOUT_SECONDS);
  mockRedis.eval.mockResolvedValue(1);
  mockRedis.lrange.mockResolvedValue([]);
  mockRedis.pipeline.mockReturnValue({ lrem: vi.fn(), exec: vi.fn(async () => []) });
  mockAuth.getAuthenticatedEmail.mockResolvedValue(null);
  mockAuth.verifyAdminUser.mockResolvedValue(null);
  mockRateLimiter.checkEmergencyPause.mockResolvedValue({ allowed: true, reason: "", statusCode: 200 });
  mockAuditor.isUserAccountFrozen.mockResolvedValue({ frozen: false, reason: "" });
  mockAdminGuard.checkAdminVelocityLimit.mockResolvedValue({ allowed: true });
  mockKora.hasLiveKey.mockReturnValue(true);
  mockKora.getNairaBalance.mockResolvedValue(5_000_000);
  mockSettlement.settleWithdrawalByReference.mockResolvedValue({ success: true, alreadySettled: false });
  mockEdgeRateLimit.checkRateLimit.mockResolvedValue({ allowed: true, response: undefined });
  mockDb.rpc.mockResolvedValue({ data: null, error: { code: "PGRST202", message: "function does not exist" } });
  mockDb.from.mockImplementation(() => makeChain({ data: null, error: null }));
});

afterEach(() => {
  restoreEnv();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. Kora AES-256-GCM Encryption
// ---------------------------------------------------------------------------
describe("Kora AES-256-GCM disbursement encryption", () => {
  const samplePayload = {
    reference: "trsf_enc_1",
    destination: {
      type: "bank_account",
      amount: 15000,
      currency: "NGN",
      bank_account: { bank: "058", account: "0123456789" },
    },
  };
  const hexKey = crypto.randomBytes(32).toString("hex");
  const utf8Key = "1234567890abcdef1234567890abcdef"; // exact 32 bytes

  it("is disabled by default (opt-in)", () => {
    delete process.env.KORA_ENCRYPT_DISBURSE;
    expect(isKoraDisburseEncryptionEnabled()).toBe(false);
    process.env.KORA_ENCRYPT_DISBURSE = "false";
    expect(isKoraDisburseEncryptionEnabled()).toBe(false);
    process.env.KORA_ENCRYPT_DISBURSE = "true";
    expect(isKoraDisburseEncryptionEnabled()).toBe(true);
  });

  it("round-trips both iv_cipher_tag and iv_tag_cipher formats with hex and UTF-8 keys", () => {
    for (const key of [hexKey, utf8Key]) {
      for (const format of ["iv_cipher_tag", "iv_tag_cipher"] as const) {
        const enc = encryptKoraPayload(samplePayload, { key, format });
        expect(typeof enc.encrypted_data).toBe("string");
        const parts = enc.encrypted_data.split(":");
        expect(parts).toHaveLength(3);
        const dec = decryptKoraPayload(enc.encrypted_data, { key, format });
        expect(dec).toEqual(samplePayload);
      }
    }
  });

  it("fails to decrypt with wrong format or tampered ciphertext", () => {
    const enc = encryptKoraPayload(samplePayload, { key: hexKey, format: "iv_cipher_tag" });
    expect(() =>
      decryptKoraPayload(enc.encrypted_data, { key: hexKey, format: "iv_tag_cipher" })
    ).toThrow();
    const parts = enc.encrypted_data.split(":");
    const tampered = `${parts[0]}:${parts[1].slice(0, -2)}${parts[1].endsWith("00") ? "ff" : "00"}:${parts[2]}`;
    expect(() =>
      decryptKoraPayload(tampered, { key: hexKey, format: "iv_cipher_tag" })
    ).toThrow();
  });

  it("fails closed when flag=true and key is missing/invalid or format is invalid", () => {
    process.env.KORA_ENCRYPT_DISBURSE = "true";
    delete process.env.KORA_ENCRYPTION_KEY;
    expect(() => encryptKoraPayload(samplePayload)).toThrow(/KORA_ENCRYPTION_KEY/);

    process.env.KORA_ENCRYPTION_KEY = "too-short";
    expect(() => encryptKoraPayload(samplePayload)).toThrow(/length/i);

    process.env.KORA_ENCRYPTION_KEY = hexKey;
    process.env.KORA_ENCRYPTION_FORMAT = "bogus_format";
    expect(() => getKoraEncryptionFormat()).toThrow(/KORA_ENCRYPTION_FORMAT/);
    expect(() => encryptKoraPayload(samplePayload)).toThrow(/KORA_ENCRYPTION_FORMAT/);
  });
});

// ---------------------------------------------------------------------------
// 2. Clearance Ticket Mint / Consume
// ---------------------------------------------------------------------------
describe("Withdrawal clearance tickets (wdc:v1:)", () => {
  const baseExpected = {
    userEmail: "alice@paayh.com",
    reference: "trsf_ticket_1",
    grossAmount: 25000,
    netAmount: 24975,
    bankCode: "058",
    accountLast4: "6789",
    source: "web_initiate" as const,
  };

  it("mints and consumes a valid ticket once, then rejects replay", async () => {
    const ticket = mintWithdrawalClearanceTicket(baseExpected);
    expect(ticket).toBeTruthy();
    expect(ticket!.startsWith("wdc:v1:")).toBe(true);

    const first = await consumeWithdrawalClearanceTicket(ticket, baseExpected);
    expect(first.valid).toBe(true);

    const replay = await consumeWithdrawalClearanceTicket(ticket, baseExpected);
    expect(replay.valid).toBe(false);
    expect(replay.reason).toMatch(/already been used/i);
  });

  it("rejects tampered signature, wrong source, wrong amount, and wrong account/email", async () => {
    const ticket = mintWithdrawalClearanceTicket(baseExpected)!;

    const tampered = `${ticket.slice(0, -2)}${ticket.endsWith("00") ? "ff" : "00"}`;
    expect((await consumeWithdrawalClearanceTicket(tampered, baseExpected)).valid).toBe(false);

    expect(
      (await consumeWithdrawalClearanceTicket(ticket, { ...baseExpected, source: "admin_single" })).valid
    ).toBe(false);
    expect(
      (await consumeWithdrawalClearanceTicket(ticket, { ...baseExpected, grossAmount: 25001 })).valid
    ).toBe(false);
    expect(
      (await consumeWithdrawalClearanceTicket(ticket, { ...baseExpected, userEmail: "eve@paayh.com" })).valid
    ).toBe(false);
    expect(
      (await consumeWithdrawalClearanceTicket(ticket, { ...baseExpected, accountLast4: "0000" })).valid
    ).toBe(false);
  });

  it("rejects expired tickets", async () => {
    const baseNow = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const ticket = mintWithdrawalClearanceTicket(baseExpected, 15_000)!;
    spy.mockReturnValue(baseNow + CLEARANCE_TICKET_TTL_MS + 1000);
    const res = await consumeWithdrawalClearanceTicket(ticket, baseExpected);
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/expired/i);
  });

  it("enforces single-use atomically via Redis SET NX", async () => {
    mockRedis.ready = true;
    mockDb.rpc.mockResolvedValue({ data: true, error: null });
    const ticket = mintWithdrawalClearanceTicket(baseExpected)!;
    expect((await consumeWithdrawalClearanceTicket(ticket, baseExpected)).valid).toBe(true);
    expect((await consumeWithdrawalClearanceTicket(ticket, baseExpected)).valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. WithdrawalAuthToken Mint / Verify / Consume
// ---------------------------------------------------------------------------
describe("WithdrawalAuthToken (wauth:v1:)", () => {
  const payload = {
    email: "alice@paayh.com",
    amount: 50000,
    bankCode: "044",
    accountNumber: "0123456789",
  };

  it("mints, verifies once, and rejects replay", async () => {
    const token = mintWithdrawalAuthToken(payload);
    expect(token).toBeTruthy();
    expect(token!.startsWith("wauth:v1:")).toBe(true);

    expect((await verifyAndConsumeWithdrawalAuthToken(token, payload)).valid).toBe(true);
    const replay = await verifyAndConsumeWithdrawalAuthToken(token, payload);
    expect(replay.valid).toBe(false);
    expect(replay.reason).toMatch(/already been used/i);
  });

  it("binds cryptographically to email, amount, bankCode, and accountNumber", async () => {
    const token = mintWithdrawalAuthToken(payload)!;
    expect((await verifyAndConsumeWithdrawalAuthToken(token, { ...payload, email: "bob@paayh.com" })).valid).toBe(false);
    expect((await verifyAndConsumeWithdrawalAuthToken(token, { ...payload, amount: 50001 })).valid).toBe(false);
    expect((await verifyAndConsumeWithdrawalAuthToken(token, { ...payload, bankCode: "058" })).valid).toBe(false);
    expect((await verifyAndConsumeWithdrawalAuthToken(token, { ...payload, accountNumber: "9999999999" })).valid).toBe(false);
  });

  it("rejects expired tokens", async () => {
    const baseNow = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const token = mintWithdrawalAuthToken({ ...payload, ttlMs: 10_000 })!;
    spy.mockReturnValue(baseNow + 20_000);
    const res = await verifyAndConsumeWithdrawalAuthToken(token, payload);
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/expired/i);
  });
});

// ---------------------------------------------------------------------------
// 4. Phone Attempt Lockout (5 fails -> 45 min lock)
// ---------------------------------------------------------------------------
describe("Phone attempt lockout", () => {
  it("locks for 45 minutes after 5 failed attempts and clears cleanly", async () => {
    const email = "lockout_test@paayh.com";
    await clearFailedPhoneAttempts(email);

    for (let i = 1; i < PHONE_MAX_ATTEMPTS; i++) {
      const status = await recordFailedPhoneAttempt(email);
      expect(status.locked).toBe(false);
      expect(status.attempts).toBe(i);
      expect(status.remainingAttempts).toBe(PHONE_MAX_ATTEMPTS - i);
    }

    const fifth = await recordFailedPhoneAttempt(email);
    expect(fifth.locked).toBe(true);
    expect(fifth.attempts).toBe(PHONE_MAX_ATTEMPTS);
    expect(fifth.remainingAttempts).toBe(0);
    expect(fifth.retryAfterSeconds).toBeGreaterThan(2600);
    expect(fifth.retryAfterSeconds).toBeLessThanOrEqual(PHONE_LOCKOUT_SECONDS);

    const checked = await checkPhoneAttemptLockout(email);
    expect(checked.locked).toBe(true);

    await clearFailedPhoneAttempts(email);
    const cleared = await checkPhoneAttemptLockout(email);
    expect(cleared.locked).toBe(false);
    expect(cleared.attempts).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. POST /api/withdrawals/security-check
// ---------------------------------------------------------------------------
describe("POST /api/withdrawals/security-check", () => {
  const validBody = JSON.stringify({
    userEmail: "alice@paayh.com",
    reference: "trsf_sec_1",
    source: "s2s",
    mode: "pre_dispatch",
    grossAmount: 20000,
    netAmount: 19975,
    bankCode: "058",
    accountLast4: "6789",
  });

  function signS2S(body: string, tsSeconds = Math.floor(Date.now() / 1000)) {
    const secret = process.env.WITHDRAWAL_GATE_SECRET!;
    const sig = hmacSha384Hex(secret, `${tsSeconds}.${body}`);
    return {
      "x-gate-timestamp": String(tsSeconds),
      "x-gate-signature": sig,
    };
  }

  it("returns 401 for anonymous caller", async () => {
    const req = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: validBody,
    });
    const res = await securityCheckPOST(req);
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 403 for authenticated non-admin caller", async () => {
    mockAuth.getAuthenticatedEmail.mockResolvedValue("alice@paayh.com");
    mockAuth.verifyAdminUser.mockResolvedValue(null);
    const req = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: validBody,
    });
    const res = await securityCheckPOST(req);
    expect(res.status).toBe(403);
  });

  it("returns 401 for bad or stale S2S HMAC signature", async () => {
    const badReq = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gate-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-gate-signature": "deadbeef",
      },
      body: validBody,
    });
    expect((await securityCheckPOST(badReq)).status).toBe(401);

    const staleTs = Math.floor(Date.now() / 1000) - 120;
    const staleReq = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: { "content-type": "application/json", ...signS2S(validBody, staleTs) },
      body: validBody,
    });
    expect((await securityCheckPOST(staleReq)).status).toBe(401);
    expect(verifyS2SGateSignature(staleReq.headers, validBody).valid).toBe(false);
  });

  it("returns 200 for admin inspect mode and strips clearanceTicket", async () => {
    mockAuth.getAuthenticatedEmail.mockResolvedValue("admin@paayh.com");
    mockAuth.verifyAdminUser.mockResolvedValue({ email: "admin@paayh.com" });
    mockDb.rpc.mockResolvedValue({
      data: {
        decision: "allow",
        risk_score: 5,
        reasons: [],
        code: "ALLOW",
        ledger_verified: true,
        hourly_cap_ngn: 500000,
        daily_cap_ngn: 2000000,
        instant_max_ngn: 100000,
        auto_restore_hours: 24,
      },
      error: null,
    });
    const req = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: validBody,
    });
    const res = await securityCheckPOST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.decision).toBe("allow");
    expect(json.clearanceTicket).toBeUndefined();
    expect(mockDb.rpc).toHaveBeenCalledWith(
      "evaluate_withdrawal_security_gate",
      expect.objectContaining({ p_mode: "inspect" })
    );
  });

  it("returns 200 with clearanceTicket for valid S2S HMAC request", async () => {
    mockDb.rpc.mockResolvedValue({
      data: {
        decision: "allow",
        risk_score: 0,
        reasons: [],
        code: "ALLOW",
        ledger_verified: true,
        hourly_cap_ngn: 500000,
        daily_cap_ngn: 2000000,
        instant_max_ngn: 100000,
        auto_restore_hours: 24,
      },
      error: null,
    });
    const req = new NextRequest("https://paayh.com/api/withdrawals/security-check", {
      method: "POST",
      headers: { "content-type": "application/json", ...signS2S(validBody) },
      body: validBody,
    });
    const res = await securityCheckPOST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.decision).toBe("allow");
    expect(typeof json.clearanceTicket).toBe("string");
    expect(json.clearanceTicket.startsWith("wdc:v1:")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. GET / POST /api/admin/payouts/cap
// ---------------------------------------------------------------------------
describe("GET / POST /api/admin/payouts/cap", () => {
  it("returns default 500,000 / 2,000,000 / 100,000 / 24h config", async () => {
    const cfg = await getWithdrawalCapConfig({ bypassCache: true });
    expect(cfg.hourlyCapNgn).toBe(DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN);
    expect(cfg.hourlyCapNgn).toBe(500_000);
    expect(cfg.dailyCapNgn).toBe(DEFAULT_WITHDRAWAL_DAILY_CAP_NGN);
    expect(cfg.instantMaxNgn).toBe(DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN);
    expect(cfg.autoRestoreHours).toBe(DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS);
  });

  it("rejects anonymous (401) and non-admin (403) callers", async () => {
    const anonGet = new NextRequest("https://paayh.com/api/admin/payouts/cap", { method: "GET" });
    expect((await capGET(anonGet)).status).toBe(401);

    mockAuth.getAuthenticatedEmail.mockResolvedValue("user@paayh.com");
    mockAuth.verifyAdminUser.mockResolvedValue(null);
    const userGet = new NextRequest("https://paayh.com/api/admin/payouts/cap", { method: "GET" });
    expect((await capGET(userGet)).status).toBe(403);
    const userPost = new NextRequest("https://paayh.com/api/admin/payouts/cap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hourlyCapNgn: 1_000_000 }),
    });
    expect((await capPOST(userPost)).status).toBe(403);
  });

  it("validates bounds (10k..100M and daily >= hourly)", async () => {
    process.env.ADMIN_EMAIL = "admin@paayh.com";
    mockAuth.getAuthenticatedEmail.mockResolvedValue("admin@paayh.com");
    mockAuth.verifyAdminUser.mockResolvedValue({ email: "admin@paayh.com" });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "admin_roles") {
        return makeChain({ data: null, error: null });
      }
      return makeChain({ data: [], error: null });
    });

    const tooLow = new NextRequest("https://paayh.com/api/admin/payouts/cap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hourlyCapNgn: 5_000 }),
    });
    expect((await capPOST(tooLow)).status).toBe(400);

    const tooHigh = new NextRequest("https://paayh.com/api/admin/payouts/cap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hourlyCapNgn: 200_000_000 }),
    });
    expect((await capPOST(tooHigh)).status).toBe(400);

    const dailyLtHourly = new NextRequest("https://paayh.com/api/admin/payouts/cap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hourlyCapNgn: 2_000_000, dailyCapNgn: 1_000_000 }),
    });
    expect((await capPOST(dailyLtHourly)).status).toBe(400);
  });

  it("updates cap, records audit trail, and emits withdrawal_cap_updated signal", async () => {
    process.env.ADMIN_EMAIL = "admin@paayh.com";
    mockAuth.getAuthenticatedEmail.mockResolvedValue("admin@paayh.com");
    mockAuth.verifyAdminUser.mockResolvedValue({ email: "admin@paayh.com" });
    mockDb.rpc.mockResolvedValue({
      data: {
        success: true,
        updated: { hourlyCapNgn: 1_500_000, dailyCapNgn: 5_000_000, instantMaxNgn: 200_000 },
      },
      error: null,
    });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "admin_roles") {
        return makeChain({ data: null, error: null });
      }
      if (table === "system_controls") {
        return makeChain({
          data: {
            withdrawal_hourly_cap_ngn: 1_500_000,
            withdrawal_daily_cap_ngn: 5_000_000,
            withdrawal_instant_max_ngn: 200_000,
            withdrawal_auto_restore_hours: 24,
            withdrawals_paused: false,
            transfers_paused: false,
          },
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const req = new NextRequest("https://paayh.com/api/admin/payouts/cap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hourlyCapNgn: 1_500_000,
        dailyCapNgn: 5_000_000,
        instantMaxNgn: 200_000,
        reason: "High campaign payout day",
      }),
    });
    const res = await capPOST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.config.hourlyCapNgn).toBe(1_500_000);
    expect(mockDb.rpc).toHaveBeenCalledWith(
      "update_withdrawal_circuit_breaker_cap",
      expect.objectContaining({
        p_hourly_cap_ngn: 1_500_000,
        p_admin_email: "admin@paayh.com",
      })
    );
    expect(mockSecuritySignals.recordSecuritySignal).toHaveBeenCalledWith(
      "withdrawal_cap_updated",
      expect.objectContaining({ email: "admin@paayh.com" })
    );
  });
});

// ---------------------------------------------------------------------------
// 7. 24h Auto-Restore
// ---------------------------------------------------------------------------
describe("24h auto-restore safety invariants", () => {
  it("anchors to earliest timestamp and NEVER resets when last_retry_at is recent", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const twentyFiveHoursAgo = new Date(now - 25 * 3_600_000).toISOString();
    const tenMinutesAgo = new Date(now - 10 * 60_000).toISOString();

    expect(
      isWithdrawalExpiredForAutoRestore(
        {
          created_at: twentyFiveHoursAgo,
          metadata: { queued_at: twentyFiveHoursAgo, last_retry_at: tenMinutesAgo },
        },
        24,
        now
      )
    ).toBe(true);

    expect(
      isWithdrawalExpiredForAutoRestore(
        {
          created_at: tenMinutesAgo,
          metadata: { failed_at: twentyFiveHoursAgo, last_retry_at: tenMinutesAgo },
        },
        24,
        now
      )
    ).toBe(true);

    expect(
      isWithdrawalExpiredForAutoRestore(
        {
          created_at: new Date(now - 23 * 3_600_000).toISOString(),
          metadata: { queued_at: new Date(now - 23 * 3_600_000).toISOString() },
        },
        24,
        now
      )
    ).toBe(false);
  });

  it("verify-before-refund: settles success instead of refunding if Kora confirms payout paid", async () => {
    const oldIso = new Date(Date.now() - 26 * 3_600_000).toISOString();
    mockKora.verifyPayout.mockResolvedValue({ status: "success", reference: "trsf_r99" });

    const res = await restoreSingleExpiredWithdrawal({
      id: "p1",
      reference: "trsf_1",
      user_email: "alice@paayh.com",
      amount: 10000,
      status: "processing",
      created_at: oldIso,
      metadata: { last_dispatch_reference: "trsf_r99", queued_at: oldIso },
    });

    expect(res.outcome).toBe("settled_success");
    expect(mockKora.verifyPayout).toHaveBeenCalledWith("trsf_r99");
    expect(mockSettlement.settleWithdrawalByReference).toHaveBeenCalledWith(
      "trsf_1",
      "success",
      expect.any(String),
      expect.any(Object)
    );
  });

  it("never double-refunds already refunded rows", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const res = await restoreSingleExpiredWithdrawal({
      id: "p2",
      reference: "trsf_2",
      user_email: "alice@paayh.com",
      amount: 10000,
      status: "failed",
      created_at: oldIso,
      metadata: { refunded_at: oldIso },
    });
    expect(res.outcome).toBe("skipped_already_settled");
    expect(mockSettlement.settleWithdrawalByReference).not.toHaveBeenCalled();
    expect(mockKora.verifyPayout).not.toHaveBeenCalled();
  });

  it("restores balance for queued payout >24h when Kora confirms 404 (never dispatched)", async () => {
    const oldIso = new Date(Date.now() - 27 * 3_600_000).toISOString();
    const err404: any = new Error("Transaction not found (404)");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);

    const res = await restoreSingleExpiredWithdrawal({
      id: "p3",
      reference: "trsf_3",
      user_email: "alice@paayh.com",
      amount: 15000,
      status: "queued",
      created_at: oldIso,
      metadata: { queued_at: oldIso },
    });

    expect(res.outcome).toBe("restored");
    expect(res.restoredAmount).toBe(15000);
    expect(mockSettlement.settleWithdrawalByReference).toHaveBeenCalledWith(
      "trsf_3",
      "failed",
      "auto_restored_after_24h",
      expect.objectContaining({ auto_restored_24h: true, security_status: "expired_restored" })
    );
  });

  it("holds in processing when Kora returns still pending or network error", async () => {
    const oldIso = new Date(Date.now() - 27 * 3_600_000).toISOString();
    mockKora.verifyPayout.mockResolvedValue({ status: "processing" });

    const res = await restoreSingleExpiredWithdrawal({
      id: "p4",
      reference: "trsf_4",
      user_email: "alice@paayh.com",
      amount: 15000,
      status: "processing",
      created_at: oldIso,
      metadata: { queued_at: oldIso },
    });

    expect(res.outcome).toBe("kept_processing");
    expect(mockSettlement.settleWithdrawalByReference).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 8. Admin Retry / Batch Controls
// ---------------------------------------------------------------------------
describe("Admin retry & batch security controls", () => {
  it("single retry blocks banned/security-held users without calling Kora", async () => {
    const recentIso = new Date().toISOString();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: {
            id: "pay_banned",
            reference: "trsf_banned",
            user_email: "banned@paayh.com",
            amount: 5000,
            status: "queued",
            created_at: recentIso,
            metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Banned User" },
          },
          error: null,
        });
      }
      return makeChain({ data: null, error: null });
    });
    mockDb.rpc.mockResolvedValue({
      data: {
        decision: "block",
        risk_score: 100,
        reasons: ["Account status restricted: banned"],
        code: "ACCOUNT_RESTRICTED",
        ledger_verified: true,
      },
      error: null,
    });

    const req = new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" });
    const res = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_banned",
      isTestMode: false,
      req,
    });
    expect(res.status).toBe(403);
    expect(mockPayoutProvider.initiatePayout).not.toHaveBeenCalled();
  });

  it("single retry persists last_dispatch_reference BEFORE calling PayoutProvider.initiatePayout", async () => {
    const events: string[] = [];
    const recentIso = new Date().toISOString();
    const err404: any = new Error("not found 404");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);
    mockRedis.ready = true;

    mockDb.rpc.mockImplementation(async (name: string) => {
      if (name === "evaluate_withdrawal_security_gate") {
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
      if (name === "consume_withdrawal_clearance_nonce") {
        return { data: true, error: null };
      }
      if (name === "deduct_wallet_atomic") {
        return { data: { success: true, new_balance: 50000 }, error: null };
      }
      return { data: null, error: null };
    });

    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        const c = makeChain({
          data: {
            id: "pay_ok",
            reference: "trsf_ok",
            user_email: "alice@paayh.com",
            amount: 5000,
            status: "failed",
            created_at: recentIso,
            metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Alice" },
          },
          error: null,
        });
        c.update = vi.fn((payload: any) => {
          if (payload?.metadata?.last_dispatch_reference) {
            events.push(`persist:${payload.metadata.last_dispatch_reference}`);
          }
          return c;
        });
        return c;
      }
      return makeChain({ data: null, error: null });
    });

    mockPayoutProvider.initiatePayout.mockImplementation(async (p: any) => {
      events.push(`kora:${p.reference}`);
      return { status: "processing", reference: p.reference };
    });

    const req = new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" });
    const res = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_ok",
      isTestMode: false,
      req,
    });
    expect(res.status).toBe(200);
    const persistIdx = events.findIndex((e) => e.startsWith("persist:trsf_ok_r"));
    const koraIdx = events.findIndex((e) => e.startsWith("kora:trsf_ok_r"));
    expect(persistIdx).toBeGreaterThanOrEqual(0);
    expect(koraIdx).toBeGreaterThan(persistIdx);
  });

  it("bulk retry acquires global lock:admin_payout_batch mutex and returns 409 on conflict", async () => {
    mockRedis.ready = true;
    mockRedis.store.set("lock:admin_payout_batch", "other-worker");

    const req = new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" });
    const res = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: ["trsf_1"],
      isTestMode: false,
      req,
    });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/batch lock/i);
  });

  it("batch processor handles snake_case bank_code from mobile/Edge withdrawals", async () => {
    mockRedis.ready = true;
    const recentIso = new Date().toISOString();
    mockDb.rpc.mockImplementation(async (name: string) => {
      if (name === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "block",
            risk_score: 100,
            reasons: ["Security check"],
            code: "SECURITY_HOLD_ACTIVE",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: [
            {
              id: "edge_row_1",
              reference: "wd_edge_1",
              user_email: "mobile@paayh.com",
              amount: 10000,
              status: "queued",
              created_at: recentIso,
              metadata: {
                bank_code: "058",
                bank_name: "GTBank",
                accountNumber: "0123456789",
                account_last4: "6789",
                queued_at: recentIso,
              },
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const req = new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" });
    const res = await handleProcessAllQueuedPayouts({
      adminEmail: "admin@paayh.com",
      isTestMode: false,
      req,
    });
    const json = await res.json();
    // Should evaluate the Edge row (blockedBySecurityCount === 1), NOT silently skip due to missing camelCase bankCode
    expect(json.blockedBySecurityCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 9. Cron process-payouts checks security_hold_until & runs pre-dispatch gate
// ---------------------------------------------------------------------------
describe("Cron /api/cron/process-payouts", () => {
  it("holds payouts for users with active security_hold_until and runs pre-dispatch gate on others", async () => {
    mockRedis.ready = true;
    const recentIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 12 * 3_600_000).toISOString();

    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: [
            {
              id: "c1",
              reference: "trsf_held",
              user_email: "held@paayh.com",
              amount: 5000,
              status: "queued",
              created_at: recentIso,
              metadata: { bankCode: "058", accountNumber: "0123456789" },
            },
            {
              id: "c2",
              reference: "trsf_gate_blocked",
              user_email: "normal@paayh.com",
              amount: 5000,
              status: "queued",
              created_at: recentIso,
              metadata: { bankCode: "058", accountNumber: "0123456789" },
            },
          ],
          error: null,
        });
      }
      if (table === "users") {
        return makeChain({
          data: [
            { email: "held@paayh.com", ad_account_status: "active", suspended_until: null, security_hold_until: futureIso },
            { email: "normal@paayh.com", ad_account_status: "active", suspended_until: null, security_hold_until: null },
          ],
          error: null,
        });
      }
      if (table === "deactivated_users") {
        return makeChain({ data: [], error: null });
      }
      return makeChain({ data: null, error: null });
    });

    mockDb.rpc.mockImplementation(async (name: string) => {
      if (name === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "block",
            risk_score: 95,
            reasons: ["Ledger debit missing"],
            code: "LEDGER_DEBIT_MISSING",
            ledger_verified: false,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const req = new NextRequest("https://paayh.com/api/cron/process-payouts", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const res = await cronProcessPayoutsPOST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.heldRestrictedCount).toBe(1);
    expect(json.blockedBySecurityCount).toBe(1);
    expect(mockKora.initiateSinglePayout).not.toHaveBeenCalled();
    expect(mockKora.initiateBulkPayout).not.toHaveBeenCalled();
    expect(mockDb.rpc).toHaveBeenCalledWith(
      "evaluate_withdrawal_security_gate",
      expect.objectContaining({ p_user_email: "normal@paayh.com", p_source: "cron_auto" })
    );
  });
});

// ---------------------------------------------------------------------------
// 10. Fail-closed Redis mutex in production mode
// ---------------------------------------------------------------------------
describe("Fail-closed Redis mutex in production mode", () => {
  it("rejects withdrawal mutex & idempotency with 503 when Redis is offline in production", async () => {
    (process.env as any).NODE_ENV = "production";
    delete process.env.VITEST;
    mockRedis.ready = false;

    const mutexRes = await acquireWithdrawalMutex("prod@paayh.com", Date.now());
    expect(mutexRes.l1Acquired).toBe(false);
    expect(mutexRes.errorResponse?.status).toBe(503);

    const idemRes = await acquireWithdrawalIdempotency({
      emailClean: "prod@paayh.com",
      bankCode: "058",
      accountNumber: "0123456789",
      withdrawAmount: 5000,
      nowMs: Date.now(),
      rawHeaderKey: "idem_prod_key_1234",
      rawBodyKey: null,
    });
    expect(idemRes.errorResponse?.status).toBe(503);

    const payoutLock = await acquirePayoutLock("lock:admin_payout_batch", 120);
    expect(payoutLock).toBeNull();
  });
});
