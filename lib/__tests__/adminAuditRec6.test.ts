import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRedis = vi.hoisted(() => ({
  ready: true,
  store: new Map<string, string>(),
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  incr: vi.fn(async () => 1),
  expire: vi.fn(async () => 1),
  ttl: vi.fn(async () => 60),
  eval: vi.fn(),
  mget: vi.fn(),
  multi: vi.fn(),
}));

const mockDb = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
}));

const mockAdminRbac = vi.hoisted(() => ({
  requireAdminAccess: vi.fn(),
  hasAdminPermission: vi.fn(() => true),
  monitorCompromisedAdminAction: vi.fn(async () => {}),
  resolveAdminRole: vi.fn(async () => ({ role: "L3_FINANCE_RISK" })),
  isProtectedAdminAccount: vi.fn(async (email: string) => email === "admin@paayh.com"),
  invalidateAdminRbacCache: vi.fn(async () => {}),
}));

const mockAdminGuard = vi.hoisted(() => ({
  checkAdminVelocityLimit: vi.fn(async () => ({ allowed: true, code: "OK" })),
  recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
  createPendingAdminRequest: vi.fn(async () => ({ id: "req-1" })),
}));

const mockKora = vi.hoisted(() => ({
  hasLiveKey: vi.fn(() => true),
  getNairaBalance: vi.fn(async () => 1_000_000),
  verifyPayout: vi.fn(),
  invalidateBalanceCache: vi.fn(async () => {}),
}));

const mockPayoutProvider = vi.hoisted(() => ({
  getActiveGateway: vi.fn(() => "kora"),
  calculateTransferFee: vi.fn(() => 25),
  resolveAccount: vi.fn(async () => ({ account_name: "VERIFIED USER", account_number: "0123456789" })),
  initiatePayout: vi.fn(),
}));

const mockAutoRestore = vi.hoisted(() => ({
  sweepExpiredWithdrawalsForAutoRestore: vi.fn(),
  getAutoRestoreExpiryDetails: vi.fn(() => ({
    expired: false,
    anchorAt: new Date().toISOString(),
    ageHours: 0.5,
  })),
  restoreSingleExpiredWithdrawal: vi.fn(),
}));

const mockApprovals = vi.hoisted(() => ({
  checkOrCreatePayoutApproval: vi.fn(),
  markPayoutApprovalExecuted: vi.fn(async () => true),
}));

const mockRateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, response: undefined })),
  getTrustedClientIp: vi.fn(() => "198.51.100.10"),
}));

const mockSecuritySignals = vi.hoisted(() => ({
  recordSecuritySignal: vi.fn(async () => {}),
}));

const mockSettlement = vi.hoisted(() => ({
  settleWithdrawalByReference: vi.fn(async () => ({ success: true, alreadySettled: false })),
}));

const mockAuthHelper = vi.hoisted(() => ({
  getAuthenticatedEmail: vi.fn(async () => "admin@paayh.com"),
  verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
  invalidateAuthStatusCache: vi.fn(async () => {}),
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  redisConnection: mockRedis,
  isRedisReady: () => mockRedis.ready,
  scanDeletePattern: vi.fn(async () => {}),
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
  supabaseReadOnly: mockDb,
}));

vi.mock("@/lib/security/adminRbac", () => mockAdminRbac);
vi.mock("@/lib/security/adminGuard", () => mockAdminGuard);
vi.mock("@/lib/payment/kora", () => ({ KoraService: mockKora }));
vi.mock("@/lib/payment/payoutProvider", () => ({ PayoutProvider: mockPayoutProvider }));
vi.mock("@/lib/services/payoutAutoRestoreService", () => mockAutoRestore);
vi.mock("@/lib/security/payoutApprovals", () => mockApprovals);
vi.mock("@/lib/edgeRateLimit", () => mockRateLimit);
vi.mock("@/lib/security/securitySignals", () => mockSecuritySignals);
vi.mock("@/lib/services/payoutSettlementService", () => mockSettlement);
vi.mock("@/lib/authHelper", () => mockAuthHelper);
vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn(async () => {}),
}));
vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: vi.fn(async () => {}),
}));
vi.mock("@/lib/security/rateLimiter", () => ({
  checkEmergencyPause: vi.fn(async () => ({ allowed: true, reason: "", statusCode: 200 })),
}));
vi.mock("@/lib/webhookDispatcher", () => ({
  dispatchNotificationWebhook: vi.fn(async () => {}),
}));

import {
  consumeWithdrawalClearanceTicket,
  mintWithdrawalClearanceTicket,
  updateWithdrawalCapConfig,
} from "@/lib/security/withdrawalSecurityGate";
import {
  REDIS_AUDIT_CREDITS_KEY,
  REDIS_AUDIT_DEBITS_KEY,
  freezeUserAccount,
  recordLiveTransferDelta,
  runAutomatedDiscrepancyCheck,
} from "@/lib/security/discrepancyAuditor";
import { areSameRedisSlot } from "@/lib/redis/clusterKeys";
import { GET as payoutsGET, POST as payoutsPOST } from "@/app/api/admin/payouts/route";
import { POST as capPOST } from "@/app/api/admin/payouts/cap/route";
import { GET as requestsGET } from "@/app/api/admin/requests/route";
import { GET as reconciliationGET } from "@/app/api/admin/reconciliation/route";
import { GET as helpTicketsGET } from "@/app/api/admin/help-tickets/route";
import {
  getBookmarkMessageDetailResult,
  listBookmarkMessagesLeanResult,
} from "@/lib/admin/bookmarkMessagesQueries";
import {
  handleDeleteSinglePayout,
  handleResumeSinglePayout,
} from "@/lib/admin/adminPayoutControlActions";
import {
  handleRetryBulkPayouts,
  handleRetrySinglePayout,
} from "@/lib/admin/adminPayoutRetryActions";
import { handleProcessAllQueuedPayouts } from "@/lib/admin/adminPayoutActions";

function makeChain(result: { data?: any; error?: any; count?: number | null } = { data: null, error: null, count: 0 }) {
  const chain: any = {
    select: vi.fn(() => chain),
    insert: vi.fn(() => chain),
    update: vi.fn(() => chain),
    upsert: vi.fn(() => chain),
    delete: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    neq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    or: vi.fn(() => chain),
    is: vi.fn(() => chain),
    lt: vi.fn(() => chain),
    gt: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    lte: vi.fn(() => chain),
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
  mockRedis.ready = true;
  mockRedis.store.clear();
  mockRedis.get.mockImplementation(async (k: string) => mockRedis.store.get(k) ?? null);
  mockRedis.set.mockImplementation(async (k: string, v: string, ...args: any[]) => {
    if (args.includes("NX") && mockRedis.store.has(k)) return null;
    mockRedis.store.set(k, String(v));
    return "OK";
  });
  mockRedis.del.mockImplementation(async (...keys: string[]) => {
    for (const k of keys) mockRedis.store.delete(k);
    return keys.length;
  });
  mockRedis.eval.mockImplementation(async (_lua: string, _numKeys: number, key: string, token: string) => {
    if (mockRedis.store.get(key) === token) {
      mockRedis.store.delete(key);
      return 1;
    }
    return 0;
  });
  mockRedis.mget.mockResolvedValue(["0", "0"]);
  mockRedis.multi.mockReturnValue({
    incrby: vi.fn(),
    exec: vi.fn(async () => []),
  });

  mockAdminRbac.requireAdminAccess.mockResolvedValue({
    response: null,
    admin: { email: "admin@paayh.com" },
    access: { role: "L4_SUPER_ADMIN" },
  });
  mockAdminRbac.hasAdminPermission.mockReturnValue(true);
  mockAdminRbac.resolveAdminRole.mockResolvedValue({ role: "L3_FINANCE_RISK" });
  mockAdminRbac.isProtectedAdminAccount.mockImplementation(async (e: string) => e === "admin@paayh.com");
  mockAdminGuard.checkAdminVelocityLimit.mockResolvedValue({ allowed: true, code: "OK" });
  mockRateLimit.checkRateLimit.mockResolvedValue({ allowed: true, response: undefined });
  mockAutoRestore.getAutoRestoreExpiryDetails.mockReturnValue({
    expired: false,
    anchorAt: new Date().toISOString(),
    ageHours: 0.5,
  });
  mockAutoRestore.sweepExpiredWithdrawalsForAutoRestore.mockResolvedValue({
    checkedCount: 0,
    restoredCount: 0,
    settledSuccessCount: 0,
    keptProcessingCount: 0,
    skippedCount: 0,
    errorCount: 0,
    restoredReferences: [],
    details: [],
  });
  mockKora.getNairaBalance.mockResolvedValue(1_000_000);
  mockKora.hasLiveKey.mockReturnValue(true);
  mockDb.rpc.mockResolvedValue({ data: null, error: null });
  mockDb.from.mockImplementation(() => makeChain({ data: [], error: null, count: 0 }));
});

afterEach(() => {
  restoreEnv();
});

describe("Rec #6.1 — withdrawalSecurityGate secret separation & cap bounds", () => {
  it("fails closed in strict prod when WITHDRAWAL_GATE_SECRET is unset even if cross-domain secrets exist", async () => {
    delete process.env.WITHDRAWAL_GATE_SECRET;
    delete process.env.VITEST;
    vi.stubEnv("NODE_ENV", "production");
    process.env.PII_ENCRYPTION_KEY = "pii-secret-that-must-never-be-borrowed";
    process.env.EARN_TOKEN_SECRET = "earn-secret-that-must-never-be-borrowed";
    process.env.AUTH0_SECRET = "auth0-secret-that-must-never-be-borrowed";

    const ticket = mintWithdrawalClearanceTicket({
      userEmail: "user@example.com",
      reference: "wd_1",
      grossAmount: 5000,
      bankCode: "058",
      accountLast4: "1234",
      source: "web",
    });
    expect(ticket).toBeNull();

    const verified = await consumeWithdrawalClearanceTicket("wdc:v1:9999999999999:0123456789abcdef:deadbeef", {
      userEmail: "user@example.com",
      reference: "wd_1",
      grossAmount: 5000,
      bankCode: "058",
      accountLast4: "1234",
      source: "web",
    });
    expect(verified.valid).toBe(false);
    expect(verified.reason).toMatch(/not configured/i);
    vi.unstubAllEnvs();
  });

  it("never borrows PII_ENCRYPTION_KEY outside strict prod when WITHDRAWAL_GATE_SECRET is missing", async () => {
    delete process.env.WITHDRAWAL_GATE_SECRET;
    process.env.PII_ENCRYPTION_KEY = "pii-secret-1";
    const expected = {
      userEmail: "user@example.com",
      reference: "wd_dev_1",
      grossAmount: 5000,
      bankCode: "058",
      accountLast4: "1234",
      source: "web" as const,
    };
    const t1 = mintWithdrawalClearanceTicket(expected);
    expect(t1).not.toBeNull();

    // Changing PII_ENCRYPTION_KEY must NOT invalidate the ticket (proving it was not borrowed)
    process.env.PII_ENCRYPTION_KEY = "pii-secret-2-completely-different";
    mockDb.rpc.mockResolvedValueOnce({ data: true, error: null });
    const check = await consumeWithdrawalClearanceTicket(t1, expected);
    expect(check.valid).toBe(true);
  });

  it("rejects instantMaxNgn > hourlyCapNgn and non-finite bounds in updateWithdrawalCapConfig and cap route", async () => {
    const res = await updateWithdrawalCapConfig({
      hourlyCapNgn: 10_000,
      dailyCapNgn: 200_000,
      instantMaxNgn: 100_000_000,
      adminEmail: "admin@paayh.com",
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/instantMaxNgn.*hourlyCapNgn/i);
    expect(mockDb.rpc).not.toHaveBeenCalled();

    const nanRes = await updateWithdrawalCapConfig({
      hourlyCapNgn: Number.NaN,
      adminEmail: "admin@paayh.com",
    });
    expect(nanRes.success).toBe(false);

    const routeRes = await capPOST(
      new NextRequest("https://paayh.com/api/admin/payouts/cap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hourlyCapNgn: 50_000,
          dailyCapNgn: 500_000,
          instantMaxNgn: 100_000,
        }),
      })
    );
    expect(routeRes.status).toBe(400);
    expect(mockAdminRbac.monitorCompromisedAdminAction).not.toHaveBeenCalled();
  });
});

describe("Rec #6.2 — discrepancyAuditor Redis Cluster {hashTag} and audit log error checks", () => {
  it("co-locates debits and credits keys in the same Redis Cluster slot", async () => {
    expect(REDIS_AUDIT_DEBITS_KEY).toBe("{audit:live}:debits_kobo");
    expect(REDIS_AUDIT_CREDITS_KEY).toBe("{audit:live}:credits_kobo");
    expect(areSameRedisSlot(REDIS_AUDIT_DEBITS_KEY, REDIS_AUDIT_CREDITS_KEY)).toBe(true);

    const incrby = vi.fn();
    const exec = vi.fn(async () => []);
    mockRedis.multi.mockReturnValue({ incrby, exec });
    await recordLiveTransferDelta(5000);
    expect(incrby).toHaveBeenCalledWith("{audit:live}:debits_kobo", 5000);
    expect(incrby).toHaveBeenCalledWith("{audit:live}:credits_kobo", 5000);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("logs admin_audit_logs insert errors and records IP/UA context in runAutomatedDiscrepancyCheck and freezeUserAccount", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insertedAudits: any[] = [];
    mockDb.from.mockImplementation((table: string) => {
      if (table === "admin_audit_logs") {
        return {
          insert: vi.fn(async (rows: any[]) => {
            insertedAudits.push(...rows);
            return { error: { message: "audit table unavailable" } };
          }),
        };
      }
      if (table === "users") {
        return { update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })) };
      }
      if (table === "notifications") {
        return { insert: vi.fn(async () => ({ error: null })) };
      }
      return makeChain({ data: null, error: null });
    });

    // Variance triggers circuit breaker & audit log insert
    mockRedis.mget.mockResolvedValue(["10000", "5000"]);
    const check = await runAutomatedDiscrepancyCheck({ ip: "203.0.113.5", userAgent: "auditor/1.0" });
    expect(check.circuitBreakerTripped).toBe(true);
    expect(insertedAudits[0]?.new_state?._security_context).toMatchObject({
      ip: "203.0.113.5",
      user_agent: "auditor/1.0",
    });

    // Protected admin cannot be frozen
    const adminFreeze = await freezeUserAccount("admin@paayh.com", "nope", 24);
    expect(adminFreeze.success).toBe(false);

    // Regular user freeze records context and logs audit insert failure
    const userFreeze = await freezeUserAccount("bad@example.com", "abuse", 12, "admin@paayh.com", {
      ip: "198.51.100.77",
      userAgent: "admin-ui",
    });
    expect(userFreeze.success).toBe(true);
    expect(insertedAudits[1]?.new_state?._security_context).toMatchObject({
      ip: "198.51.100.77",
      user_agent: "admin-ui",
    });
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist admin_audit_logs"),
      expect.anything()
    );
    errSpy.mockRestore();
  });
});

describe("Rec #6.3 — Redis cache-key sanitization across admin endpoints", () => {
  it("allowlists status in /api/admin/payouts and sends no-store headers on cache HIT", async () => {
    const evilStatus = "queued_" + "x".repeat(500);
    const cachedKey = "admin:payouts:list:v1:all:1:20:0";
    mockRedis.store.set(
      cachedKey,
      JSON.stringify({ success: true, payouts: [], pagination: { page: 1, limit: 20, status: "all" } })
    );

    const res = await payoutsGET(
      new NextRequest(`https://paayh.com/api/admin/payouts?status=${encodeURIComponent(evilStatus)}`)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
    expect(mockRedis.get).toHaveBeenCalledWith(cachedKey);
    expect((await res.json()).cached).toBe(true);
  });

  it("allowlists status in /api/admin/requests and forfeitStatus in /api/admin/reconciliation", async () => {
    const huge = "BOGUS_" + "z".repeat(400);
    await requestsGET(new NextRequest(`https://paayh.com/api/admin/requests?status=${huge}&limit=10`));
    expect(mockRedis.get).toHaveBeenCalledWith("admin:dual_auth:ver");
    expect(mockRedis.get).toHaveBeenCalledWith("admin:dual_auth:v0:page_PENDING_10");

    await reconciliationGET(
      new NextRequest(`https://paayh.com/api/admin/reconciliation?forfeitStatus=${huge}&forfeitLimit=20`)
    );
    expect(mockRedis.get).toHaveBeenCalledWith("admin:reconciliation:forfeited_page_ALL_20");
  });

  it("hashes search params and applies consistent no-store headers in /api/admin/help-tickets", async () => {
    const search = "victim@example.com";
    const expectedHash = crypto.createHash("sha256").update(search).digest("hex").slice(0, 32);
    const expectedKey = `admin:tickets:page:v0:0:10:q:${expectedHash}`;

    // MISS
    const missRes = await helpTicketsGET(
      new NextRequest(`https://paayh.com/api/admin/help-tickets?search=${encodeURIComponent(search)}`)
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
    expect(mockRedis.get).toHaveBeenCalledWith("admin:tickets:ver");
    expect(mockRedis.set).toHaveBeenCalledWith(expectedKey, expect.any(String), "EX", 30);

    // HIT
    const hitRes = await helpTicketsGET(
      new NextRequest(`https://paayh.com/api/admin/help-tickets?search=${encodeURIComponent(search)}`)
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
    expect(hitRes.headers.get("x-cache")).toBe("HIT");

    // Very long search (>256 chars) is never written to Redis
    mockRedis.set.mockClear();
    const veryLong = "a".repeat(300) + "@example.com";
    await helpTicketsGET(
      new NextRequest(`https://paayh.com/api/admin/help-tickets?search=${encodeURIComponent(veryLong)}`)
    );
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("hashes search params in bookmarkMessagesQueries and skips caching oversized keys", async () => {
    const search = "user@example.com";
    const expectedHash = crypto.createHash("sha256").update(search).digest("hex").slice(0, 32);
    mockDb.from.mockImplementation(() => makeChain({ data: [], error: null }));

    await listBookmarkMessagesLeanResult({
      dbClient: mockDb as any,
      page: 0,
      search,
      filter: "all",
      fresh: false,
    });
    expect(mockRedis.get).toHaveBeenCalledWith(`admin:bookmark_messages:lean:v1:0:all:h:${expectedHash}`);

    mockRedis.set.mockClear();
    await getBookmarkMessageDetailResult({
      dbClient: mockDb as any,
      messageId: "x".repeat(300),
      adId: "",
      fresh: false,
    });
    expect(mockRedis.set).not.toHaveBeenCalled();

    // Preserves safe short ID key contract and separates id vs adId keys
    mockRedis.get.mockClear();
    await getBookmarkMessageDetailResult({
      dbClient: mockDb as any,
      messageId: "m1",
      adId: "",
      fresh: false,
    });
    expect(mockRedis.get).toHaveBeenCalledWith("admin:bookmark_messages:detail:v1:m1");

    mockRedis.get.mockClear();
    await getBookmarkMessageDetailResult({
      dbClient: mockDb as any,
      messageId: "",
      adId: "m1",
      fresh: false,
    });
    expect(mockRedis.get).toHaveBeenCalledWith("admin:bookmark_messages:detail:v1:ad:m1");

    // Unsafe special characters in detail ID are hashed
    const unsafeId = "m1*?[bad]";
    const unsafeHash = crypto.createHash("sha256").update(unsafeId).digest("hex").slice(0, 32);
    mockRedis.get.mockClear();
    await getBookmarkMessageDetailResult({
      dbClient: mockDb as any,
      messageId: unsafeId,
      adId: "",
      fresh: false,
    });
    expect(mockRedis.get).toHaveBeenCalledWith(`admin:bookmark_messages:detail:v1:h:${unsafeHash}`);
  });

  it("skips caching help-tickets beyond page 10 and includes no-store on 500 errors", async () => {
    mockRedis.set.mockClear();
    await helpTicketsGET(new NextRequest("https://paayh.com/api/admin/help-tickets?page=11"));
    expect(mockRedis.set).not.toHaveBeenCalled();

    mockDb.from.mockImplementationOnce(() => makeChain({ data: null, error: { message: "boom" } }));
    const errRes = await helpTicketsGET(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0")
    );
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
  });
});

describe("Rec #6.4 — Payouts route hygiene & action handler fixes", () => {
  it("rate-limits ?refresh=true on GET /api/admin/payouts before calling Kora balance", async () => {
    mockRateLimit.checkRateLimit.mockResolvedValueOnce({
      allowed: false,
      response: undefined,
    });
    const res = await payoutsGET(new NextRequest("https://paayh.com/api/admin/payouts?refresh=true"));
    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
    expect(mockKora.getNairaBalance).not.toHaveBeenCalled();
  });

  it("returns HTTP 503 when restore_expired sweep reports lockUnavailable: true", async () => {
    mockAutoRestore.sweepExpiredWithdrawalsForAutoRestore.mockResolvedValueOnce({
      checkedCount: 0,
      restoredCount: 0,
      settledSuccessCount: 0,
      keptProcessingCount: 0,
      skippedCount: 0,
      errorCount: 0,
      restoredReferences: [],
      details: [],
      lockUnavailable: true,
    });

    const res = await payoutsPOST(
      new NextRequest("https://paayh.com/api/admin/payouts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "restore_expired" }),
      })
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.lockUnavailable).toBe(true);
  });

  it("handleResumeSinglePayout adds status predicate and preserves non-hardlocked verification status", async () => {
    let capturedPayload: any = null;
    const eqCalls: Array<[string, any]> = [];
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        const c = makeChain({
          data: {
            id: "pay_resume_1",
            reference: "trsf_resume_1",
            status: "queued",
            metadata: {
              admin_paused: true,
              previous_security_status: "pending_recon",
              security_status: "hold_review",
            },
          },
          error: null,
        });
        c.update = vi.fn((payload: any) => {
          capturedPayload = payload;
          return c;
        });
        c.eq = vi.fn((col: string, val: any) => {
          eqCalls.push([col, val]);
          return c;
        });
        return c;
      }
      return makeChain({ data: null, error: null });
    });

    const res = await handleResumeSinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_resume_1",
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(res.status).toBe(200);
    expect(capturedPayload.metadata.security_status).toBe("pending_recon");
    expect(eqCalls).toContainEqual(["status", "queued"]);

    // Rejects resuming terminal success rows
    mockDb.from.mockImplementationOnce(() =>
      makeChain({
        data: {
          id: "pay_done",
          reference: "trsf_done",
          status: "success",
          metadata: { admin_paused: true },
        },
        error: null,
      })
    );
    const doneRes = await handleResumeSinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_done",
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(doneRes.status).toBe(409);
  });

  it("handleDeleteSinglePayout adds .eq('status', currentStatus) on failed rows and returns 409 on conflict", async () => {
    const eqCalls: Array<[string, any]> = [];
    let callCount = 0;
    mockDb.from.mockImplementation(() => {
      callCount++;
      const c = makeChain({
        data:
          callCount === 1
            ? { id: "pay_failed_1", reference: "trsf_failed_1", status: "failed", amount: 5000, metadata: {} }
            : null, // simulate concurrent status change on update
        error: null,
      });
      c.eq = vi.fn((col: string, val: any) => {
        eqCalls.push([col, val]);
        return c;
      });
      return c;
    });

    const res = await handleDeleteSinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_failed_1",
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(res.status).toBe(409);
    expect(eqCalls).toContainEqual(["status", "failed"]);
  });

  it("handleRetrySinglePayout checks dual approval and security gate BEFORE burning admin hourly velocity", async () => {
    const recentIso = new Date().toISOString();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: {
            id: "pay_big",
            reference: "trsf_big",
            user_email: "alice@example.com",
            amount: 100_000,
            status: "queued",
            created_at: recentIso,
            metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Alice" },
          },
          error: null,
        });
      }
      return makeChain({ data: null, error: null });
    });
    mockApprovals.checkOrCreatePayoutApproval.mockResolvedValueOnce({
      success: false,
      readyToExecute: false,
      status: "pending_checker",
      requestId: "apr-1",
      httpStatus: 202,
      error: "Awaiting checker approval",
    });

    const approvalRes = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_big",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(approvalRes.status).toBe(202);
    expect(mockAdminGuard.checkAdminVelocityLimit).not.toHaveBeenCalled();

    // Now approval passes, but security gate blocks -> still must NOT burn velocity
    mockApprovals.checkOrCreatePayoutApproval.mockResolvedValueOnce({
      success: true,
      readyToExecute: true,
      status: "approved",
      requestId: "apr-1",
    });
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "block",
            risk_score: 100,
            reasons: ["Restricted"],
            code: "ACCOUNT_RESTRICTED",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const blockedRes = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_big",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(blockedRes.status).toBe(403);
    expect(mockAdminGuard.checkAdminVelocityLimit).not.toHaveBeenCalled();
  });

  it("handleRetryBulkPayouts caps array length and rejects invalid references before DB query", async () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => `trsf_${i}`);
    const r1 = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: tooMany,
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(r1.status).toBe(400);
    expect(mockDb.from).not.toHaveBeenCalled();

    const r2 = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: ["trsf_ok", "bad ref with spaces; DROP TABLE"],
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(r2.status).toBe(400);
    expect(mockDb.from).not.toHaveBeenCalled();

    // Explicit empty array must return 400 (never silently retry all 50 payouts)
    const r3 = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: [],
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(r3.status).toBe(400);
    expect(mockDb.from).not.toHaveBeenCalled();
  });

  it("handleRetrySinglePayout validates destination before dual approval and allows dual-approved ABOVE_INSTANT_MAX to execute", async () => {
    const recentIso = new Date().toISOString();

    // 1. Missing bank details -> 400 WITHOUT creating a dual-approval request
    mockDb.from.mockImplementationOnce(() =>
      makeChain({
        data: {
          id: "pay_nodest",
          reference: "trsf_nodest",
          user_email: "alice@example.com",
          amount: 100_000,
          status: "queued",
          created_at: recentIso,
          metadata: {},
        },
        error: null,
      })
    );
    const badDestRes = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_nodest",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(badDestRes.status).toBe(400);
    expect(mockApprovals.checkOrCreatePayoutApproval).not.toHaveBeenCalled();

    // 2. Dual-approved payout with gate code ABOVE_INSTANT_MAX proceeds to dispatch
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: {
            id: "pay_approved_big",
            reference: "trsf_approved_big",
            user_email: "alice@example.com",
            amount: 100_000,
            status: "queued",
            created_at: recentIso,
            metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Alice" },
          },
          error: null,
        });
      }
      return makeChain({ data: null, error: null });
    });
    mockApprovals.checkOrCreatePayoutApproval.mockResolvedValueOnce({
      success: true,
      readyToExecute: true,
      status: "approved",
      requestId: "apr-approved-1",
    });
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "hold_review",
            risk_score: 25,
            reasons: ["Amount meets or exceeds admin approval threshold"],
            code: "ABOVE_INSTANT_MAX",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    mockKora.verifyPayout.mockRejectedValueOnce(Object.assign(new Error("not found"), { status: 404 }));
    mockPayoutProvider.initiatePayout.mockResolvedValueOnce({
      status: "processing",
      reference: "trsf_approved_big",
    });

    const approvedExecRes = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_approved_big",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(approvedExecRes.status).toBe(200);
    expect(mockPayoutProvider.initiatePayout).toHaveBeenCalledTimes(1);
    expect(mockApprovals.markPayoutApprovalExecuted).toHaveBeenCalledWith(
      "apr-approved-1",
      "admin@paayh.com",
      expect.any(NextRequest)
    );

    // 3. Dual-approved payout with HIGH_RISK_SCORE is still held (409)
    mockPayoutProvider.initiatePayout.mockClear();
    mockApprovals.checkOrCreatePayoutApproval.mockResolvedValueOnce({
      success: true,
      readyToExecute: true,
      status: "approved",
      requestId: "apr-approved-2",
    });
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "hold_review",
            risk_score: 75,
            reasons: ["High risk score"],
            code: "HIGH_RISK_SCORE",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const highRiskRes = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "trsf_approved_big",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(highRiskRes.status).toBe(409);
    expect(mockPayoutProvider.initiatePayout).not.toHaveBeenCalled();
  });

  it("handleProcessAllQueuedPayouts lets ABOVE_INSTANT_MAX reach dual approval while skipping HIGH_RISK_SCORE", async () => {
    const recentIso = new Date().toISOString();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: [
            {
              id: "p_above",
              reference: "trsf_above",
              user_email: "alice@example.com",
              amount: 75_000,
              status: "queued",
              created_at: recentIso,
              metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Alice" },
            },
            {
              id: "p_risk",
              reference: "trsf_risk",
              user_email: "bob@example.com",
              amount: 75_000,
              status: "queued",
              created_at: recentIso,
              metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Bob" },
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: null, error: null });
    });

    mockDb.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === "evaluate_withdrawal_security_gate") {
        if (args.p_reference === "trsf_above") {
          return {
            data: {
              decision: "hold_review",
              risk_score: 25,
              reasons: ["Above instant max"],
              code: "ABOVE_INSTANT_MAX",
              ledger_verified: true,
            },
            error: null,
          };
        }
        return {
          data: {
            decision: "hold_review",
            risk_score: 75,
            reasons: ["High risk"],
            code: "HIGH_RISK_SCORE",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    mockApprovals.checkOrCreatePayoutApproval.mockResolvedValueOnce({
      success: false,
      readyToExecute: false,
      status: "pending_checker",
      requestId: "apr-batch-1",
      httpStatus: 202,
      error: "Awaiting checker",
    });

    const res = await handleProcessAllQueuedPayouts({
      adminEmail: "admin@paayh.com",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ approvalBlockedCount: 1, heldForReviewCount: 1 });
    expect(mockApprovals.checkOrCreatePayoutApproval).toHaveBeenCalledTimes(1);
    expect(mockApprovals.checkOrCreatePayoutApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "trsf_above" })
    );
  });

  it("handleProcessAllQueuedPayouts filters paused/blocked/expired rows before velocity estimate and gates before approval", async () => {
    const recentIso = new Date().toISOString();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return makeChain({
          data: [
            {
              id: "p_paused",
              reference: "trsf_paused",
              user_email: "a@example.com",
              amount: 500_000,
              status: "queued",
              created_at: recentIso,
              metadata: { admin_paused: true, bankCode: "058", accountNumber: "0123456789" },
            },
            {
              id: "p_blocked",
              reference: "trsf_blocked",
              user_email: "b@example.com",
              amount: 300_000,
              status: "queued",
              created_at: recentIso,
              metadata: { security_status: "blocked", bankCode: "058", accountNumber: "0123456789" },
            },
            {
              id: "p_ok",
              reference: "trsf_eligible",
              user_email: "c@example.com",
              amount: 75_000,
              status: "queued",
              created_at: recentIso,
              metadata: { bankCode: "058", accountNumber: "0123456789", accountName: "Eligible User" },
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    // Security gate blocks p_ok -> must NOT call checkOrCreatePayoutApproval
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "block",
            risk_score: 100,
            reasons: ["Hold"],
            code: "SECURITY_HOLD_ACTIVE",
            ledger_verified: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const res = await handleProcessAllQueuedPayouts({
      adminEmail: "admin@paayh.com",
      isTestMode: false,
      req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
    });
    expect(res.status).toBe(200);
    // Velocity estimate must ONLY include p_ok (₦75,000), NOT paused (₦500k) or blocked (₦300k)
    expect(mockAdminGuard.checkAdminVelocityLimit).toHaveBeenCalledTimes(1);
    expect(mockAdminGuard.checkAdminVelocityLimit).toHaveBeenCalledWith("admin@paayh.com", 75_000);
    // Security gate blocked p_ok BEFORE creating any dual-approval request
    expect(mockApprovals.checkOrCreatePayoutApproval).not.toHaveBeenCalled();
  });
});
