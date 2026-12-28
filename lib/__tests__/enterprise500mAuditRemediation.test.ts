import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

describe("Enterprise 500M Audit Remediation Verification Suite", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/payment/payoutProvider");
    vi.doUnmock("@/lib/payment/kora");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/earn/redisSync");
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
  });

  it("1. Enforces Kora-only gateway, removes Paystack files/CSP, and hardens next.config.ts headers", async () => {
    const root = process.cwd();
    expect(fs.existsSync(path.join(root, "lib/payment/paystack.ts"))).toBe(false);
    expect(fs.existsSync(path.join(root, "app/api/payments/webhook/route.ts"))).toBe(false);

    const nextConfigSrc = fs.readFileSync(path.join(root, "next.config.ts"), "utf8");
    expect(nextConfigSrc).not.toContain("checkout.paystack.com");
    expect(nextConfigSrc).not.toContain('key: "Content-Security-Policy"');

    const { buildContentSecurityPolicy } = await import("../security/csp");
    const prodCsp = buildContentSecurityPolicy("test-nonce-123", { isProd: true });
    expect(prodCsp).not.toContain("checkout.paystack.com");
    expect(prodCsp).toContain("frame-ancestors 'none'");
    expect(prodCsp).toContain(
      "script-src 'self' 'nonce-test-nonce-123' 'strict-dynamic' https://challenges.cloudflare.com https://cdn.auth0.com;"
    );
    expect(prodCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(prodCsp).not.toMatch(/img-src[^;]*\shttps:(?!\/\/)/);
    expect(prodCsp).not.toMatch(/connect-src[^;]*\s(?:https|wss):(?!\/\/)/);

    const faqSrc = fs.readFileSync(path.join(root, "components/FaqAccordion.tsx"), "utf8");
    expect(faqSrc.toLowerCase()).not.toContain("paystack");

    const newsDisplaySrc = fs.readFileSync(path.join(root, "components/Newsdisplay/page.tsx"), "utf8");
    expect(newsDisplaySrc).not.toContain("postgres_changes");

    process.env.PAYMENT_PROVIDER = "paystack";
    vi.doMock("@/lib/payment/kora", () => ({ KoraService: {} }));
    const { PayoutProvider } = await import("../payment/payoutProvider");
    expect(PayoutProvider.getActiveGateway()).toBe("kora");
    expect(PayoutProvider.calculateTransferFee(5000)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(25000)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(100000)).toBe(53.75);
  });

  it("2. Enforces weak-PIN rejection, DB reset lockout, and 24h internal security hold on Wallet PIN reset & phone change", async () => {
    const { isWeakWalletPin } = await import("../security/walletPinHelper");
    for (const weak of ["0000", "1234", "4321", "1111", "7777", "9999", "1212", "0123", "2580"]) {
      expect(isWeakWalletPin(weak)).toBe(true);
    }
    expect(isWeakWalletPin("4829")).toBe(false);

    // 2a. POST /api/wallet/pin reset: weak PIN rejected, wrong phone records DB lockout, valid reset sets 24h hold
    const rpcSpy = vi.fn().mockResolvedValue({
      data: { allowed: true, attempts: 1, locked: false },
      error: null,
    });
    const userUpdates: any[] = [];
    const notifInserts: any[] = [];
    const redisSetSpy = vi.fn().mockResolvedValue("OK");

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("pinuser@paayh.com"),
    }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: vi.fn().mockResolvedValue({
          user: { email: "pinuser@paayh.com", authTime: Date.now() },
        }),
      },
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      getClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: redisSetSpy,
        del: vi.fn().mockResolvedValue(1),
        incr: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
        ttl: vi.fn().mockResolvedValue(60),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/security/piiCrypto", async () => {
      const actual = await vi.importActual<any>("../security/piiCrypto");
      return {
        ...actual,
        decryptSensitiveField: vi.fn((v: string) => v),
      };
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "users") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              ilike: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: "u-pin-1",
                  wallet_pin_hash: "pin:v1:existing",
                  passphrase: null,
                  phone: "+2348012345678",
                },
                error: null,
              }),
              update: vi.fn((payload: any) => {
                userUpdates.push(payload);
                return {
                  eq: vi.fn().mockResolvedValue({ error: null }),
                  ilike: vi.fn().mockResolvedValue({ error: null }),
                };
              }),
            };
          }
          if (table === "notifications") {
            return {
              insert: vi.fn((payload: any) => {
                notifInserts.push(payload);
                return Promise.resolve({ error: null });
              }),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      },
    }));

    const { POST: pinPost } = await import("../../app/api/wallet/pin/route");

    // Weak PIN rejected 400
    const weakRes = await pinPost(
      new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reset",
          confirmEmail: "pinuser@paayh.com",
          newPin: "1234",
          confirmPin: "1234",
          phone: "+2348012345678",
        }),
      })
    );
    expect(weakRes.status).toBe(400);

    // Wrong account email triggers 400/403 + DB lockout via record_wallet_pin_attempt
    const wrongEmailRes = await pinPost(
      new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reset",
          confirmEmail: "wrong@paayh.com",
          newPin: "4829",
          confirmPin: "4829",
        }),
      })
    );
    expect([400, 403]).toContain(wrongEmailRes.status);
    expect(rpcSpy).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({
        p_user_email: "pinuser@paayh.com",
        p_success: false,
      })
    );

    // Valid email-only reset sets 24h security_hold_until + Redis security:hold + internal notification
    const okResetRes = await pinPost(
      new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reset",
          confirmEmail: "pinuser@paayh.com",
          newPin: "4829",
          confirmPin: "4829",
        }),
      })
    );
    expect(okResetRes.status).toBe(200);
    expect(userUpdates.some((u) => typeof u.security_hold_until === "string")).toBe(true);
    expect(
      redisSetSpy.mock.calls.some(([key]) => String(key) === "security:hold:pinuser@paayh.com")
    ).toBe(true);
    expect(notifInserts.length).toBeGreaterThan(0);

    // 2b. Verify POST /api/update sets 24h security hold on phone change & never scans plaintext phone column
    const updateRouteSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/update/route.ts"),
      "utf8"
    );
    expect(updateRouteSrc).toContain("security_hold_until");
    expect(updateRouteSrc).toContain("security:hold:");
    expect(updateRouteSrc).not.toMatch(/\.eq\(\s*["']phone["']\s*,/);
  });

  it("3. Blocks ALLOW_UNVERIFIED_MOBILE_HEADER outside NODE_ENV === 'test' and verifies .env cleanliness", async () => {
    const root = process.cwd();
    for (const envFile of [".env", ".env.local"]) {
      const fullPath = path.join(root, envFile);
      if (fs.existsSync(fullPath)) {
        const content = fs.readFileSync(fullPath, "utf8");
        expect(content).not.toContain("ALLOW_UNVERIFIED_MOBILE_HEADER");
      }
    }

    (process.env as any).NODE_ENV = "production";
    process.env.ALLOW_UNVERIFIED_MOBILE_HEADER = "true";
    vi.doMock("@/lib/auth0", () => ({
      auth0: { getSession: vi.fn().mockResolvedValue(null) },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: {} }));

    const { getAuthenticatedEmail } = await import("../authHelper");
    const req = new NextRequest("https://paayh.com/api/profile", {
      headers: { "x-user-email": "spoof@paayh.com" },
    });
    const email = await getAuthenticatedEmail(req);
    expect(email).toBeNull();
  });

  it("4. Enforces cookie CSRF same-origin protection on mutating admin POSTs while allowing same-origin", async () => {
    process.env.ADMIN_EMAILS = "admin@paayh.com";
    process.env.NEXT_PUBLIC_BASE_URL = "https://paayh.com";

    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: vi.fn().mockResolvedValue({
          user: { email: "admin@paayh.com", email_verified: true },
        }),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          ilike: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: table === "deactivated_users" ? null : { ad_account_status: "active" },
            error: null,
          }),
        })),
      },
    }));

    const { verifyAdminUser } = await import("../authHelper");

    // Cross-origin cookie-authenticated POST -> rejected (null)
    const crossOriginPost = new NextRequest("https://paayh.com/api/admin/payouts", {
      method: "POST",
      headers: {
        origin: "https://evil-attacker.example",
        cookie: "appSession=valid_cookie",
      },
    });
    expect(await verifyAdminUser(crossOriginPost)).toBeNull();

    // Missing Origin & Referer on cookie-authenticated POST -> rejected (null)
    const missingOriginPost = new NextRequest("https://paayh.com/api/admin/payouts", {
      method: "POST",
      headers: {
        cookie: "appSession=valid_cookie",
      },
    });
    expect(await verifyAdminUser(missingOriginPost)).toBeNull();

    // Same-origin cookie-authenticated POST -> allowed
    const sameOriginPost = new NextRequest("https://paayh.com/api/admin/payouts", {
      method: "POST",
      headers: {
        origin: "https://paayh.com",
        cookie: "appSession=valid_cookie",
      },
    });
    const verified = await verifyAdminUser(sameOriginPost);
    expect(verified?.email).toBe("admin@paayh.com");
  });

  it("5. Holds /admin payouts in processing + needs_reconciliation on ambiguous timeout (never reverting to queued)", async () => {
    const paymentUpdates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          update: vi.fn((payload: any) => {
            paymentUpdates.push(payload);
            const eqChain: any = {
              eq: vi.fn(() => eqChain),
              then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
            };
            return eqChain;
          }),
        })),
      },
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({ PayoutProvider: {} }));
    vi.doMock("@/lib/payment/kora", () => ({ KoraService: { invalidateBalanceCache: vi.fn() } }));
    vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(),
    }));

    const { classifyPayoutDispatchError, handleDisbursementFailure } = await import(
      "../admin/adminPayoutHelpers"
    );

    expect(classifyPayoutDispatchError(new Error("Request timed out (504 Gateway Timeout)")).kind).toBe(
      "ambiguous_gateway"
    );
    expect(classifyPayoutDispatchError(Object.assign(new Error("Bad Gateway"), { status: 502 })).kind).toBe(
      "ambiguous_gateway"
    );
    expect(
      classifyPayoutDispatchError(Object.assign(new Error("Invalid account number"), { status: 400 })).kind
    ).toBe("deterministic_4xx");

    const payment = {
      id: "pay-ambig-1",
      reference: "trsf_ambig_1",
      status: "processing",
      metadata: { bank_code: "058" },
    };

    const nextStatus = await handleDisbursementFailure(
      payment,
      Object.assign(new Error("fetch failed ETIMEDOUT"), { code: "ETIMEDOUT" }),
      "admin@paayh.com"
    );
    expect(nextStatus).toBe("processing");
    expect(paymentUpdates[0].status).toBe("processing");
    expect(paymentUpdates[0].metadata.needs_reconciliation).toBe(true);
    expect(paymentUpdates[0].status).not.toBe("queued");

    const detStatus = await handleDisbursementFailure(
      payment,
      Object.assign(new Error("Invalid account number"), { status: 400 }),
      "admin@paayh.com"
    );
    expect(detStatus).toBe("queued");
    expect(paymentUpdates[1].status).toBe("queued");
  });

  it("6. Routes /api/admin/queues DLQ retries to the originating BullMQ queue and logs audit trail", async () => {
    process.env.ADMIN_EMAIL = "admin@paayh.com";
    const feedAdd = vi.fn().mockResolvedValue({});
    const campaignsAdd = vi.fn().mockResolvedValue({});
    const paymentAdd = vi.fn().mockResolvedValue({});
    const ratingAdd = vi.fn().mockResolvedValue({});
    const hlsAdd = vi.fn().mockResolvedValue({});
    const auditSpy = vi.fn().mockResolvedValue(undefined);
    const hdelSpy = vi.fn().mockResolvedValue(1);

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn().mockResolvedValue({ email: "admin@paayh.com" }),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: auditSpy,
    }));
    vi.doMock("@/lib/queue", () => ({
      feedQueue: { add: feedAdd },
      campaignsQueue: { add: campaignsAdd },
      paymentQueue: { add: paymentAdd },
      adRatingQueue: { add: ratingAdd },
      hlsQueue: { add: hlsAdd },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        })),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => false,
      default: {
        hgetall: vi.fn().mockResolvedValue({
          "job-1": JSON.stringify({ queueName: "payment-processing", name: "retry-pay", data: { ref: "r1" } }),
          "job-2": JSON.stringify({ queueName: "hls-transcode-events", name: "retry-hls", data: { id: "v1" } }),
        }),
        hdel: hdelSpy,
      },
    }));

    const { POST } = await import("../../app/api/admin/queues/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/admin/queues", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "retry_all" }),
      })
    );
    expect(res.status).toBe(200);
    expect(paymentAdd).toHaveBeenCalledWith("retry-pay", { ref: "r1" });
    expect(hlsAdd).toHaveBeenCalledWith("retry-hls", { id: "v1" });
    expect(feedAdd).not.toHaveBeenCalled();
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "admin@paayh.com",
        action: "dlq_retry_all",
        targetType: "bullmq_dlq",
      })
    );
  });

  it("7. Cleans bidded_ads on /api/admin/reports deactivate_ad and returns sanitized HTTP 500 on DB errors", async () => {
    process.env.ADMIN_EMAIL = "admin@paayh.com";
    const deletedTables: string[] = [];
    const updatedTables: string[] = [];

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn().mockResolvedValue({ email: "admin@paayh.com" }),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      hasAdminPermission: vi.fn(() => true),
      invalidateAdminRbacCache: vi.fn().mockResolvedValue(undefined),
      isProtectedAdminAccount: vi.fn().mockResolvedValue(false),
      requireAdminAccess: vi.fn().mockResolvedValue({
        response: null,
        admin: { email: "admin@paayh.com" },
        context: { email: "admin@paayh.com", role: "super_admin", permissions: new Set(["*"]) },
      }),
    }));
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => false,
      default: { del: vi.fn().mockResolvedValue(1), smembers: vi.fn().mockResolvedValue([]) },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: vi.fn().mockResolvedValue({
            data: table === "ad_reports" ? { id: "rep-1", ad_id: "ad-99", advertiser_email: "adv@paayh.com" } : null,
            error: null,
          }),
          delete: vi.fn(() => {
            deletedTables.push(table);
            return {
              eq: vi.fn().mockResolvedValue({ error: null }),
            };
          }),
          update: vi.fn(() => {
            updatedTables.push(table);
            return {
              eq: vi.fn().mockResolvedValue({ error: null }),
            };
          }),
          insert: vi.fn().mockResolvedValue({ error: null }),
        })),
      },
    }));

    const { POST } = await import("../../app/api/admin/reports/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/admin/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reportId: "rep-1",
          action: "deactivate_ad",
          adId: "ad-99",
          advertiserEmail: "adv@paayh.com",
        }),
      })
    );
    expect(res.status).toBe(200);
    expect(deletedTables).toContain("bidded_ads");
    expect(updatedTables).toContain("addsactive");

    // Verify GET returns HTTP 500 (never 200) with sanitized error on DB failure
    vi.resetModules();
    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn().mockResolvedValue({ email: "admin@paayh.com" }),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue(undefined),
    }));
    const errDbMock = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue(
          table === "admin_roles"
            ? { data: null, error: null }
            : { data: null, error: { message: "secret internal pg syntax error at relation ad_reports" } }
        ),
        range: vi.fn().mockResolvedValue({
          data: null,
          error: { message: "secret internal pg syntax error at relation ad_reports" },
        }),
        limit: vi.fn().mockResolvedValue({
          data: null,
          error: { message: "secret internal pg syntax error at relation ad_reports" },
        }),
      })),
    };
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => false,
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: errDbMock,
      supabaseReadOnly: errDbMock,
    }));

    const { GET } = await import("../../app/api/admin/reports/route");
    const errRes = await GET(new NextRequest("https://paayh.com/api/admin/reports"));
    expect(errRes.status).toBe(500);
    const errJson = await errRes.json();
    expect(JSON.stringify(errJson)).not.toContain("secret internal pg syntax error");
  });

  it("8. Verifies canonical Edge contract parity and clean deletion of duplicate mobile supabase/", () => {
    const root = process.cwd();
    const mobileSupabaseDir = "C:\\Users\\USER\\Desktop\\xea-mobile\\supabase";
    const mobileSupabaseEntries = fs.existsSync(mobileSupabaseDir)
      ? fs.readdirSync(mobileSupabaseDir).filter((name) => name !== ".temp")
      : [];
    expect(mobileSupabaseEntries).toEqual([]);

    const manageAdsSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/manageAds.ts"),
      "utf8"
    );
    const manageHighlightsSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/manageHighlights.ts"),
      "utf8"
    );
    expect(manageAdsSrc).toContain("body?.adData");
    expect(manageHighlightsSrc).toContain("body?.highlightData");
    expect(manageHighlightsSrc).toMatch(/image_url.*imageUrl.*media_url.*mediaUrl/);

    const feedAdsSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/feedAds.ts"),
      "utf8"
    );
    expect(feedAdsSrc).toContain("verification_token");
    expect(feedAdsSrc).toContain("served_at");
    expect(feedAdsSrc).not.toContain("SUPABASE_SERVICE_ROLE_KEY");

    const campaignsIndexSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    const engagementSrc = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8"
    );
    expect(campaignsIndexSrc).toContain('action === "record_click"');
    expect(engagementSrc).toContain("handleRecordClick");

    const checkoutHandlersSrc = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/checkoutHandlers.ts"),
      "utf8"
    );
    const walletHandlersSrc = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/walletHandlers.ts"),
      "utf8"
    );
    const paymentValSrc = fs.readFileSync(
      path.join(root, "supabase/functions/_shared/paymentValidation.ts"),
      "utf8"
    );
    expect(checkoutHandlersSrc).toContain("ad_id");
    expect(checkoutHandlersSrc).toContain("adId");
    expect(checkoutHandlersSrc).toContain("highlight_id");
    expect(checkoutHandlersSrc).toContain("highlightId");
    expect(checkoutHandlersSrc).toContain("wallet_fund");
    expect(walletHandlersSrc).toContain("wallet_fund");
    expect(paymentValSrc).toContain("wallet_fund");
  });

  it("9. Enforces claimProcessor single-impression counting (no double-billing) & Redis degraded/worker { error } safety", async () => {
    // 9a. When reserveAdBudgetSlot returns reserved:false (SQL incremented impression_count), bufferAdImpression must NOT be called
    const bufferAdImpressionSpy = vi.fn().mockResolvedValue(undefined);
    const reserveSlotSpy = vi.fn().mockResolvedValue({ reserved: false, exhausted: false });

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", del: vi.fn().mockResolvedValue(1), get: vi.fn().mockResolvedValue(null) },
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn().mockResolvedValue({ allowed: true }),
      evictAdFromL1FeedCaches: vi.fn(),
      getCachedProfile: vi.fn().mockResolvedValue(null),
      setCachedProfile: vi.fn().mockResolvedValue(undefined),
      publishLiveBalanceUpdate: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      reserveAdBudgetSlot: reserveSlotSpy,
      releaseAdBudgetSlot: vi.fn().mockResolvedValue(undefined),
      bufferAdImpression: bufferAdImpressionSpy,
    }));
    vi.doMock("@/lib/affiliateEngine", () => ({
      creditAffiliatePlatformShare: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      syncPostEarnCaches: vi.fn().mockResolvedValue(undefined),
      publishEarnSideEffects: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: {
            success: true,
            balance: 1000,
            clicks: 501,
            amount: 12.5,
            views: 1,
            cap: 1,
            monetized: true,
            atw_tier: "ATW1",
            affiliate_credited: true,
          },
          error: null,
        }),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        })),
      },
    }));

    const { processEarnClaim } = await import("../earn/claimProcessor");
    const resNoReserve = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-single-count-1",
      emailKey: "earner@paayh.com",
      rawCpi: 25,
      bonusSeconds: 16,
      attentionSharePercent: 0.5,
      now: Date.now(),
      logToTerminal: () => {},
    });
    expect(resNoReserve.errorResponse).toBeUndefined();
    expect(bufferAdImpressionSpy).not.toHaveBeenCalled();

    // When reserveAdBudgetSlot returns reserved:true (SQL passed p_skip_ad_counter: true), bufferAdImpression IS called once
    reserveSlotSpy.mockResolvedValueOnce({ reserved: true, exhausted: false });
    const resReserved = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-single-count-2",
      emailKey: "earner@paayh.com",
      rawCpi: 25,
      bonusSeconds: 16,
      attentionSharePercent: 0.5,
      now: Date.now(),
      logToTerminal: () => {},
    });
    expect(resReserved.errorResponse).toBeUndefined();
    expect(bufferAdImpressionSpy).toHaveBeenCalledTimes(1);
    expect(bufferAdImpressionSpy).toHaveBeenCalledWith("ad-single-count-2");

    // 9b. Verify Redis degraded helper export + worker { error } handling
    const root = process.cwd();
    const redisSrc = fs.readFileSync(path.join(root, "lib/redis.ts"), "utf8");
    expect(redisSrc).toContain("export const isRedisDegradedOrCooldown");

    const feedWorkerSrc = fs.readFileSync(path.join(root, "lib/workers/feedWorker.ts"), "utf8");
    const flushWorkerSrc = fs.readFileSync(path.join(root, "lib/ads/impressionFlushWorker.ts"), "utf8");
    expect(feedWorkerSrc).toContain("notif:wallet_cap:");
    expect(feedWorkerSrc).toMatch(/const\s*\{\s*error\b.*\}\s*=\s*await\s+supabaseAdmin\.rpc\(/);
    expect(flushWorkerSrc).toMatch(/const\s*\{\s*error\b.*\}\s*=\s*await\s+supabaseAdmin\.rpc\(/);
  });
});
