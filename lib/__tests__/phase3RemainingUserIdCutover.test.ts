import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { NextRequest } from "next/server";

const TEST_EMAIL = "phase33.user@example.com";
const TEST_UUID = "22222222-3333-4444-8555-666666666666";
const TEST_AD_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

const mockResolveUserId = vi.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => TEST_UUID
);
const mockResolveUserIds = vi.fn<(...args: unknown[]) => Promise<Map<string, string>>>(
  async (emails: unknown) => {
    const map = new Map<string, string>();
    if (Array.isArray(emails)) {
      for (const e of emails) {
        if (typeof e === "string") map.set(e.toLowerCase().trim(), TEST_UUID);
      }
    }
    return map;
  }
);
const mockPrimeUserId = vi.fn<(...args: unknown[]) => void>();
const mockEvictUserId = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});

vi.mock("@/lib/auth/userIdResolver", () => ({
  resolveUserIdByEmail: (...args: unknown[]) => mockResolveUserId(...args),
  resolveUserIdsByEmails: (...args: unknown[]) => mockResolveUserIds(...args),
  primeUserIdCache: (...args: unknown[]) => mockPrimeUserId(...args),
  evictUserIdCache: (...args: unknown[]) => mockEvictUserId(...args),
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: async () => TEST_EMAIL,
  isAdminEmail: () => false,
  invalidateAuthStatusCache: async () => {},
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: async () => ({ allowed: true, response: null }),
}));

vi.mock("@/lib/utils/cache", () => ({
  getCachedProfile: async () => null,
  invalidateCachedProfile: async () => {},
  invalidateCachedRecipient: async () => {},
  invalidateCachedUserCampaigns: async () => {},
  getCachedUserCampaignAnalytics: async () => null,
  setCachedUserCampaignAnalytics: async () => {},
  invalidateAllHighlights: async () => {},
  evictAdFromL1FeedCaches: () => {},
}));

vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: async () => {},
}));

vi.mock("@/lib/agent/agentCache", () => ({
  purgeDeletedUserFromAgentCaches: async () => {},
}));

vi.mock("@/lib/security/auth0Management", () => ({
  deleteAuth0IdentitiesByEmail: async () => true,
}));

vi.mock("@/lib/utils/storageCleaner", () => ({
  extractStoragePaths: () => [],
  purgeStorageMedia: async () => {},
}));

vi.mock("@/lib/admin/timeseriesBuffer", () => ({
  recordLiveTimeseriesTick: async () => {},
}));

vi.mock("@/lib/security/fraudTelemetry", () => ({
  getPendingFraudInterceptedDeltas: async () => ({}),
}));

vi.mock("@/lib/atwBuffer", () => ({
  getPendingAtwScoreDelta: async () => 0,
}));

vi.mock("@/lib/ads/biddedAdsSync", () => ({
  syncBiddedAdActivation: async () => {},
}));

vi.mock("@/lib/webhookDispatcher", () => ({
  dispatchNotificationWebhook: async () => {},
  dispatchFeedDropWebhook: async () => {},
}));

vi.mock("@/lib/redis", () => ({
  default: {
    get: async () => null,
    set: async () => "OK",
    del: async () => 1,
    incr: async () => 1,
    mget: async () => [null, null],
    hdel: async () => 1,
    sadd: async () => 1,
    eval: async () => 1,
  },
  isRedisReady: () => false,
  isRedisQuotaExceeded: () => false,
  scanDeletePattern: async () => 0,
}));

interface RecordedOp {
  table: string;
  op: "select" | "insert" | "upsert" | "update" | "delete" | "rpc";
  filters: Array<{ method: string; args: unknown[] }>;
  payload?: unknown;
}

const recordedOps: RecordedOp[] = [];
let mockDbResponder: (op: RecordedOp) => { data?: unknown; error?: unknown; count?: number } = () => ({
  data: [],
  error: null,
  count: 0,
});

function createMockSupabase() {
  return {
    rpc: async (name: string, params: unknown) => {
      const rec: RecordedOp = { table: name, op: "rpc", filters: [], payload: params };
      recordedOps.push(rec);
      return mockDbResponder(rec);
    },
    from: (table: string) => {
      const rec: RecordedOp = { table, op: "select", filters: [] };
      const builder: Record<string, unknown> = {
        select: (...args: unknown[]) => {
          if (rec.op === "select") rec.filters.push({ method: "select", args });
          return builder;
        },
        insert: (payload: unknown) => {
          rec.op = "insert";
          rec.payload = payload;
          return builder;
        },
        upsert: (payload: unknown) => {
          rec.op = "upsert";
          rec.payload = payload;
          return builder;
        },
        update: (payload: unknown) => {
          rec.op = "update";
          rec.payload = payload;
          return builder;
        },
        delete: () => {
          rec.op = "delete";
          return builder;
        },
        eq: (...args: unknown[]) => {
          rec.filters.push({ method: "eq", args });
          return builder;
        },
        neq: (...args: unknown[]) => {
          rec.filters.push({ method: "neq", args });
          return builder;
        },
        in: (...args: unknown[]) => {
          rec.filters.push({ method: "in", args });
          return builder;
        },
        gte: (...args: unknown[]) => {
          rec.filters.push({ method: "gte", args });
          return builder;
        },
        or: (...args: unknown[]) => {
          rec.filters.push({ method: "or", args });
          return builder;
        },
        order: (...args: unknown[]) => {
          rec.filters.push({ method: "order", args });
          return builder;
        },
        limit: (...args: unknown[]) => {
          rec.filters.push({ method: "limit", args });
          return builder;
        },
        maybeSingle: async () => {
          recordedOps.push(rec);
          return mockDbResponder(rec);
        },
        single: async () => {
          recordedOps.push(rec);
          return mockDbResponder(rec);
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown
        ) => {
          recordedOps.push(rec);
          return Promise.resolve(mockDbResponder(rec)).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

const mockSupabase = createMockSupabase();

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockSupabase,
  supabaseAdmin: mockSupabase,
  supabaseReadOnly: mockSupabase,
}));

describe("Phase 3.3 remaining user-facing user_id dual-write/read cutover & eviction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recordedOps.length = 0;
    mockResolveUserId.mockResolvedValue(TEST_UUID);
    mockDbResponder = () => ({ data: [], error: null, count: 0 });
  });

  it("campaigns/analytics reads addsactive by user_id when UUID resolved and falls back to user_email when null", async () => {
    const { GET } = await import("@/app/api/campaigns/analytics/route");

    mockDbResponder = (op) => {
      if (op.table === "get_campaign_moderation_counts") {
        return { data: { reportsMap: {}, dismissalsMap: {} }, error: null };
      }
      if (op.table === "addsactive") {
        return { data: [{ id: TEST_AD_ID, fraud_intercepted_count: 2 }], error: null };
      }
      return { data: [], error: null, count: 0 };
    };

    const res1 = await GET(new NextRequest("http://localhost/api/campaigns/analytics?refresh=true"));
    expect(res1.status).toBe(200);
    const activeRead1 = recordedOps.find((o) => o.table === "addsactive" && o.op === "select");
    expect(activeRead1?.filters).toContainEqual({ method: "eq", args: ["user_id", TEST_UUID] });

    recordedOps.length = 0;
    mockResolveUserId.mockResolvedValueOnce(null);

    const res2 = await GET(new NextRequest("http://localhost/api/campaigns/analytics?refresh=true"));
    expect(res2.status).toBe(200);
    const activeRead2 = recordedOps.find((o) => o.table === "addsactive" && o.op === "select");
    expect(activeRead2?.filters).toContainEqual({ method: "eq", args: ["user_email", TEST_EMAIL] });
  });

  it("monetize GET primes user_id cache from already-fetched users.id row", async () => {
    const { GET } = await import("@/app/api/monetize/route");
    mockDbResponder = (op) => {
      if (op.table === "users" && op.op === "select") {
        return {
          data: {
            id: TEST_UUID,
            balance: 100,
            monetized: "false",
            monetization_clicks: 10,
            atw_tier: "ATW1",
            attention_worth_score: 0.1,
            has_cancelled_monetization: false,
            is_affiliate: false,
            is_career: false,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const res = await GET(new NextRequest("http://localhost/api/monetize"));
    expect(res.status).toBe(200);
    expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
  });

  it("sendIdempotentNotification queries by user_id and dual-writes user_id + user_email (with null fallback)", async () => {
    const { sendIdempotentNotification } = await import("@/lib/payment/processPaymentHighlights");

    mockDbResponder = () => ({ data: [], error: null });
    await sendIdempotentNotification(TEST_EMAIL, "Test Title", "Test Body");

    const read1 = recordedOps.find((o) => o.table === "notifications" && o.op === "select");
    const ins1 = recordedOps.find((o) => o.table === "notifications" && o.op === "insert");
    expect(read1?.filters).toContainEqual({ method: "eq", args: ["user_id", TEST_UUID] });
    expect(ins1?.payload).toMatchObject({
      user_email: TEST_EMAIL,
      user_id: TEST_UUID,
      title: "Test Title",
      message: "Test Body",
    });

    recordedOps.length = 0;
    mockResolveUserId.mockResolvedValueOnce(null);
    await sendIdempotentNotification(TEST_EMAIL, "Fallback Title", "Fallback Body");

    const read2 = recordedOps.find((o) => o.table === "notifications" && o.op === "select");
    const ins2 = recordedOps.find((o) => o.table === "notifications" && o.op === "insert");
    expect(read2?.filters).toContainEqual({ method: "eq", args: ["user_email", TEST_EMAIL] });
    expect(ins2?.payload).toMatchObject({
      user_email: TEST_EMAIL,
      title: "Fallback Title",
      message: "Fallback Body",
    });
    expect(ins2?.payload).not.toHaveProperty("user_id");
  });

  it("persistBoostedAdAndSync dual-writes user_id when reactivating completed ad into addsactive", async () => {
    const { persistBoostedAdAndSync } = await import("@/lib/payment/processPaymentAdActions");
    mockDbResponder = (op) => {
      if (op.table === "apply_ad_boost_atomic" && op.op === "rpc") {
        return { error: { code: "PGRST202", message: "Could not find the function public.apply_ad_boost_atomic" } };
      }
      return { data: [], error: null, count: 0 };
    };

    await persistBoostedAdAndSync({
      ad_id: TEST_AD_ID,
      user_email: TEST_EMAIL,
      ad: { id: TEST_AD_ID, user_email: TEST_EMAIL, ad_type: "business", industry: "tech" },
      updatePayload: { boosted_amount: 500, is_boosted: true },
      isCompletedTable: true,
      isBiddedBoost: false,
      effectiveCost: 15,
      sourceTable: "completed_ads",
    });

    const up1 = recordedOps.find((o) => o.table === "addsactive" && o.op === "upsert");
    expect(Array.isArray(up1?.payload)).toBe(true);
    expect((up1?.payload as Record<string, unknown>[])[0]).toMatchObject({
      id: TEST_AD_ID,
      user_email: TEST_EMAIL,
      user_id: TEST_UUID,
    });

    recordedOps.length = 0;
    mockResolveUserId.mockResolvedValueOnce(null);
    await persistBoostedAdAndSync({
      ad_id: TEST_AD_ID,
      user_email: TEST_EMAIL,
      ad: { id: TEST_AD_ID, user_email: TEST_EMAIL, ad_type: "business", industry: "tech" },
      updatePayload: { boosted_amount: 500, is_boosted: true },
      isCompletedTable: true,
      isBiddedBoost: false,
      effectiveCost: 15,
      sourceTable: "completed_ads",
    });

    const up2 = recordedOps.find((o) => o.table === "addsactive" && o.op === "upsert");
    expect((up2?.payload as Record<string, unknown>[])[0]).toMatchObject({
      id: TEST_AD_ID,
      user_email: TEST_EMAIL,
    });
    expect((up2?.payload as Record<string, unknown>[])[0]).not.toHaveProperty("user_id");
  });

  it("POST /api/profile/deactivate reads pending withdrawals by user_id and calls evictUserIdCache", async () => {
    const { POST } = await import("@/app/api/profile/deactivate/route");

    mockDbResponder = (op) => {
      if (op.table === "users" && op.op === "select") {
        return {
          data: {
            id: TEST_UUID,
            username: "phase33",
            balance: 0,
            country: "Nigeria",
            profileImage: null,
            wallet_pin_hash: null,
            passphrase: null,
          },
          error: null,
        };
      }
      if (op.table === "payments" && op.op === "select") {
        return { data: [], error: null };
      }
      if (op.table === "deactivate_user_atomic" && op.op === "rpc") {
        return {
          data: {
            success: true,
            referrer_email: null,
            referee_emails: [],
            mutual_holder_emails: [],
          },
          error: null,
        };
      }
      return { data: [], error: null };
    };

    const freshJwt = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })
    ).toString("base64url")}.sig`;
    const req = new NextRequest("http://localhost/api/profile/deactivate", {
      method: "POST",
      body: JSON.stringify({ confirmText: "DEACTIVATE" }),
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${freshJwt}`,
      },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    expect(mockPrimeUserId).toHaveBeenCalledWith(TEST_EMAIL, TEST_UUID);
    const pendingPayRead = recordedOps.find((o) => o.table === "payments" && o.op === "select");
    expect(pendingPayRead?.filters).toContainEqual({ method: "eq", args: ["user_id", TEST_UUID] });
    expect(mockEvictUserId).toHaveBeenCalledWith(TEST_EMAIL);
  });

  it("withdrawals/beneficiaries, withdrawals/history, and payments/beneficiaries query payments by user_id and fall back to user_email", async () => {
    const { GET: getWdBen } = await import("@/app/api/withdrawals/beneficiaries/route");
    const { GET: getWdHist } = await import("@/app/api/withdrawals/history/route");
    const { GET: getPayBen } = await import("@/app/api/payments/beneficiaries/route");

    mockDbResponder = () => ({ data: [], error: null });

    for (const [label, fn, url] of [
      ["wdBen", getWdBen, "http://localhost/api/withdrawals/beneficiaries?refresh=true"],
      ["wdHist", getWdHist, "http://localhost/api/withdrawals/history?refresh=true"],
      ["payBen", getPayBen, "http://localhost/api/payments/beneficiaries?refresh=true"],
    ] as const) {
      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValueOnce(TEST_UUID);
      const r1 = await fn(new NextRequest(url));
      expect(r1.status, `${label} UUID status`).toBe(200);
      const read1 = recordedOps.find((o) => o.table === "payments" && o.op === "select");
      expect(read1?.filters, `${label} UUID filter`).toContainEqual({
        method: "eq",
        args: ["user_id", TEST_UUID],
      });

      recordedOps.length = 0;
      mockResolveUserId.mockResolvedValueOnce(null);
      const r2 = await fn(new NextRequest(url));
      expect(r2.status, `${label} fallback status`).toBe(200);
      const read2 = recordedOps.find((o) => o.table === "payments" && o.op === "select");
      expect(read2?.filters, `${label} fallback filter`).toContainEqual({
        method: "eq",
        args: ["user_email", TEST_EMAIL],
      });
    }
  });

  it("Edge deactivation, activator, milestone, pitch, pin, and payment/withdrawal handlers wire dual-writes, reads, and evictUserIdCacheEdge cleanly", () => {
    const root = process.cwd();
    const edgeFiles = [
      "supabase/functions/payments-action/checkoutHandlers.ts",
      "supabase/functions/payments-action/walletHandlers.ts",
      "supabase/functions/withdrawals-action/index.ts",
      "supabase/functions/user-action/deactivation.ts",
      "supabase/functions/user-action/profileUpdate.ts",
      "supabase/functions/_shared/paymentResourceActivator.ts",
      "supabase/functions/_shared/milestoneNotifications.ts",
      "supabase/functions/campaigns-action/pitch.ts",
      "supabase/functions/user-action/pin.ts",
    ];

    for (const rel of edgeFiles) {
      const fullPath = path.join(root, rel);
      const source = fs.readFileSync(fullPath, "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: rel,
        reportDiagnostics: true,
        compilerOptions: {
          strict: true,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      });
      const errors = (transpiled.diagnostics || []).filter(
        (d) => d.category === ts.DiagnosticCategory.Error
      );
      expect(
        errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")),
        `Strict transpile errors in ${rel}`
      ).toEqual([]);
    }

    const deactSrc = fs.readFileSync(
      path.join(root, "supabase/functions/user-action/deactivation.ts"),
      "utf8"
    );
    expect(deactSrc.match(/evictUserIdCacheEdge\(cleanEmail\)/g)?.length).toBe(2);
    expect(deactSrc).toContain("primeUserIdCacheEdge(cleanEmail, deactUserId)");
    expect(deactSrc).toContain("deactUserId ? pendingBaseQuery.eq(\"user_id\", deactUserId)");

    const checkoutSrc = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/checkoutHandlers.ts"),
      "utf8"
    );
    expect(checkoutSrc).toContain("user_email: cleanEmail");
    expect(checkoutSrc.match(/\.\.\.\(resolvedUserId \? \{ user_id: resolvedUserId \} : \{\}\)/g)?.length).toBe(2);

    const walletSrc = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/walletHandlers.ts"),
      "utf8"
    );
    expect(walletSrc).toContain("...(payUserId ? { user_id: payUserId } : {})");
    expect(walletSrc).toContain("benUserId ? benBaseQuery.eq(\"user_id\", benUserId)");

    const wdSrc = fs.readFileSync(
      path.join(root, "supabase/functions/withdrawals-action/index.ts"),
      "utf8"
    );
    expect(wdSrc).toContain("...(withdrawalUserId ? { user_id: withdrawalUserId } : {})");
    expect(wdSrc).toContain("primeUserIdCacheEdge(cleanEmail, withdrawalUserId)");
    expect(wdSrc).toContain("benUserId ? benBaseQuery.eq(\"user_id\", benUserId)");

    const webInitSrc = fs.readFileSync(
      path.join(root, "app/api/payments/initialize/route.ts"),
      "utf8"
    );
    expect(webInitSrc.match(/\.\.\.\(resolvedUserId \? \{ user_id: resolvedUserId \} : \{\}\)/g)?.length).toBe(2);
    expect(webInitSrc).toContain("user_email: emailLower");

    const webWalletSrc = fs.readFileSync(
      path.join(root, "app/api/payments/wallet-pay/route.ts"),
      "utf8"
    );
    expect(webWalletSrc).toContain("...(resolvedUserId ? { user_id: resolvedUserId } : {})");
    expect(webWalletSrc).toContain("user_email: emailLower");

    const activatorSrc = fs.readFileSync(
      path.join(root, "supabase/functions/_shared/paymentResourceActivator.ts"),
      "utf8"
    );
    expect(
      activatorSrc.match(/\.\.\.\(ownerUserId \? \{ user_id: ownerUserId \} : \{\}\)/g)?.length
    ).toBe(3);

    const milestoneSrc = fs.readFileSync(
      path.join(root, "supabase/functions/_shared/milestoneNotifications.ts"),
      "utf8"
    );
    expect(milestoneSrc).toContain("existingBaseQuery.eq(\"user_id\", userId)");
    expect(milestoneSrc).toContain("...(userId ? { user_id: userId } : {})");

    const pitchSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/pitch.ts"),
      "utf8"
    );
    expect(pitchSrc).toContain("...(buyerUserId ? { user_id: buyerUserId } : {})");

    const edgePinSrc = fs.readFileSync(
      path.join(root, "supabase/functions/user-action/pin.ts"),
      "utf8"
    );
    expect(
      edgePinSrc.match(/\.\.\.\(notifUserId \? \{ user_id: notifUserId \} : \{\}\)/g)?.length
    ).toBe(2);

    const webPinSrc = fs.readFileSync(
      path.join(root, "app/api/wallet/pin/pinStorageAndReset.ts"),
      "utf8"
    );
    expect(webPinSrc).toContain("...(resolvedUserId ? { user_id: resolvedUserId } : {})");

    const hlSubmitSrc = fs.readFileSync(
      path.join(root, "app/api/highlights/submit/route.ts"),
      "utf8"
    );
    expect(hlSubmitSrc).toContain("primeUserIdCache(emailLower, String(userProfile.id))");
    expect(
      hlSubmitSrc.match(/\.\.\.\(ownerUserId \? \{ user_id: ownerUserId \} : \{\}\)/g)?.length
    ).toBe(2);

    const wdDispatchSrc = fs.readFileSync(
      path.join(root, "lib/withdrawals/initiatePayoutDispatch.ts"),
      "utf8"
    );
    expect(
      wdDispatchSrc.match(/\.\.\.\(notifUserId \? \{ user_id: notifUserId \} : \{\}\)/g)?.length
    ).toBe(3);

    const boostPaySrc = fs.readFileSync(
      path.join(root, "lib/ads/boostPaymentHandlers.ts"),
      "utf8"
    );
    expect(
      boostPaySrc.match(/\.\.\.\(boostUserId \? \{ user_id: boostUserId \} : \{\}\)/g)?.length
    ).toBe(3);

    const profileUpdSrc = fs.readFileSync(
      path.join(root, "supabase/functions/user-action/profileUpdate.ts"),
      "utf8"
    );
    expect(profileUpdSrc).toContain("primeUserIdCacheEdge(cleanEmail, String(updated?.id || existingUser.id))");
  });
});
