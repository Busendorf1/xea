import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  KoraService,
  appendPaymentRefToRedirectUrl,
  normalizeKoraReference,
  verifyKoraCheckoutSessionUsable,
} from "../payment/kora";
import {
  formatPublisherProfile,
  getOpaquePublisherKey,
  sanitizePublicFeedItems,
} from "../feed/publisherProfiles";
import { getHighlightScheduleInfo } from "../../components/MyNews/types";

describe("Kora, Admin Free Publish PIN Bypass, Highlight Schedule & 500M Scale Fixes", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  it("Kora verifyCharge maps 404 / 'charge not found' cleanly to status='not_found' without throwing", async () => {
    vi.stubEnv("KORAPAY_SECRET_KEY", "sk_test_live_unit_key_123");
    vi.stubEnv("NODE_ENV", "test");
    delete process.env.PAYSTACK_USE_MOCK;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ status: false, message: "Charge not found" }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const res = await KoraService.verifyCharge("paayh_kora_missing_123");
    expect(res.status).toBe("not_found");
    expect(res.reference).toBe("paayh_kora_missing_123");
    expect(res.amount).toBe(0);
  });

  it("Kora verifyKoraCheckoutSessionUsable validates URL structurally without sending an HTTP GET probe", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    expect(await verifyKoraCheckoutSessionUsable("https://checkout.korapay.com/pay/KPY-123")).toBe(true);
    expect(await verifyKoraCheckoutSessionUsable("javascript:alert(1)")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Kora appendPaymentRefToRedirectUrl & normalizeKoraReference bind canonical payment_ref onto redirect_url", () => {
    expect(normalizeKoraReference("  kora_ref_abc ")).toBe("kora_ref_abc");
    const updated = appendPaymentRefToRedirectUrl(
      "https://paayh.com/user/logged-in?tab=mynews",
      "kora_ref_abc",
      "publish_highlight"
    );
    const parsed = new URL(updated);
    expect(parsed.searchParams.get("payment_ref")).toBe("kora_ref_abc");
    expect(parsed.searchParams.get("payment_type")).toBe("publish_highlight");
  });

  it("Admin free publish bypasses Wallet PIN across wallet-pay, boost, and Web Publish modals", () => {
    const walletPaySrc = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/payments/wallet-pay/route.ts"),
      "utf8"
    );
    const edgeWalletSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/payments-action/walletHandlers.ts"),
      "utf8"
    );
    const publishAdModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/MyAds/PublishAdPaymentModal.tsx"),
      "utf8"
    );
    const publishHlModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), "components/MyNews/PublishHighlightPaymentModal.tsx"),
      "utf8"
    );

    expect(walletPaySrc).toContain("const isFreeAdminPublish = isAdmin && amountNum <= 0");
    expect(edgeWalletSrc).toContain("const skipPinForFreeAdmin = isAdmin && effectiveCost <= 0");
    expect(publishAdModalSrc).toContain("isAdmin?: boolean");
    expect(publishAdModalSrc).toContain("const requiresWalletPin = !isFree && paymentMethod === \"wallet\"");
    expect(publishHlModalSrc).toContain("isAdmin?: boolean");
    expect(publishHlModalSrc).toContain("if (isAdmin || hl.is_admin_post) return 0;");
  });

  it("Highlight schedule reflects boosted extended days & explicit expires_at monotonically", () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const createdAt = new Date(now - 2 * 86_400_000).toISOString();
    const extendedEnd = new Date(now + 5 * 86_400_000).toISOString();

    const schedule = getHighlightScheduleInfo(
      {
        id: "hl-boosted-1",
        image_url: "",
        title: "Boosted Highlight",
        content: "Body",
        interest: "Art",
        campaign_days: 7,
        created_at: createdAt,
        expires_at: extendedEnd,
      },
      now
    );

    expect(schedule.scheduledDays).toBe(7);
    expect(schedule.isExpired).toBe(false);
    expect(schedule.remainingDays).toBe(5);
    expect(schedule.remainingText).toContain("remaining");
  });

  it("formatPublisherProfile & sanitizePublicFeedItems use neutral labels without deriving handles from email or leaking PII", () => {
    const formatted = formatPublisherProfile({
      email: "jane.doe@example.com",
      firstName: "",
      lastName: "SecretSurname",
      username: "",
      business_name: "",
      monetized: true,
    });

    expect(formatted.username).toBe("");
    expect(formatted.firstName).toBe("Member");
    expect(JSON.stringify(formatted)).not.toContain("jane.doe");
    expect(JSON.stringify(formatted)).not.toContain("Jane Doe");
    expect(JSON.stringify(formatted)).not.toContain("SecretSurname");
    expect(JSON.stringify(formatted)).not.toContain("@example.com");

    const pubKey = getOpaquePublisherKey("jane.doe@example.com");
    const rawItems: Array<Record<string, any>> = [
      { id: "hl-1", user_email: "jane.doe@example.com", title: "Hi" },
      { id: "hl-2", user_email: "sponsor@example.com", is_platform_post: true, title: "Announcement" },
    ];
    const { items } = sanitizePublicFeedItems(
      rawItems,
      { "jane.doe@example.com": formatted },
      { viewerEmail: "viewer@example.com" }
    );
    expect(items[0].publisher_key).toBe(pubKey);
    expect(items[0].author_name).toBe("Member");
    expect(items[0].author_handle).toBeUndefined();
    expect(items[0].user_email).toBeUndefined();
    expect(items[1].author_name).toBe("Sponsor");
    expect(items[1].author_handle).toBeUndefined();
    expect(items[1].user_email).toBeUndefined();
    expect(JSON.stringify(items)).not.toContain("SecretSurname");
    expect(JSON.stringify(items)).not.toContain("jane.doe");
    expect(JSON.stringify(items)).not.toContain("Jane Doe");
  });

  it("Edge notificationsStatement queries global_announcements with read column and 500M audit removes exact email ilike calls", () => {
    const edgeNotifSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/user-action/notificationsStatement.ts"),
      "utf8"
    );
    const authHelperSrc = fs.readFileSync(
      path.resolve(process.cwd(), "lib/authHelper.ts"),
      "utf8"
    );
    const processPaymentSrc = fs.readFileSync(
      path.resolve(process.cwd(), "lib/payment/processPayment.ts"),
      "utf8"
    );
    const reportRouteSrc = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/campaigns/report/route.ts"),
      "utf8"
    );
    const cronCleanupSrc = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/cron/database-cleanup/route.ts"),
      "utf8"
    );

    expect(edgeNotifSrc).toContain('.from("global_announcements")');
    expect(edgeNotifSrc).not.toContain('.from("announcements")');
    expect(edgeNotifSrc).toContain('.eq("read", false)');
    expect(authHelperSrc).not.toContain('.ilike("email"');
    expect(processPaymentSrc).not.toContain('.ilike("user_email"');
    expect(reportRouteSrc).toContain("evictUserFromL1FeedCache");
    expect(cronCleanupSrc).toContain("deleteTableRowsInBoundedBatches");
  });

  it("Rejects public keys (pk_*) placed in KORA_SECRET_KEY across Web and Edge helpers", async () => {
    const { getKoraSecretKey, hasLiveKoraKey } = await import("../payment/koraTypesAndUtils");
    process.env.KORA_SECRET_KEY = "pk_live_accidental_public_key";
    expect(hasLiveKoraKey()).toBe(false);
    expect(() => getKoraSecretKey()).toThrow(/public key \(pk_\*\)/i);

    process.env.KORA_SECRET_KEY = "sk_live_valid_secret_key";
    expect(hasLiveKoraKey()).toBe(true);
    expect(getKoraSecretKey()).toBe("sk_live_valid_secret_key");

    const edgeProviderSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/_shared/payoutProvider.ts"),
      "utf8"
    );
    expect(edgeProviderSrc).toContain('key.startsWith("pk_")');
  });

  it("KoraService.listBanks uses public key (pk_*) and getNairaBalance throws on API failure instead of returning 0", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("KORA_SECRET_KEY", "sk_live_secret_only");
    vi.stubEnv("NEXT_PUBLIC_KORA_PUBLIC_KEY", "pk_live_public_only");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: [{ name: "Opay", code: "305" }],
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ status: false, message: "Invalid authentication token" }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const banks = await KoraService.listBanks();
    expect(banks).toEqual([{ name: "Opay", code: "305", slug: undefined, country: undefined }]);
    expect((fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> })?.headers?.Authorization).toBe(
      "Bearer pk_live_public_only"
    );

    await expect(KoraService.getNairaBalance(true)).rejects.toThrow(/Invalid authentication token/i);
  });

  it("KoraService.verifyPayout preserves 404 not-found on empty response bodies so retries can safely dispatch", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("KORA_SECRET_KEY", "sk_live_secret_only");

    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    }) as unknown as typeof fetch;

    await expect(KoraService.verifyPayout("trsf_never_dispatched_1")).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/not found/i),
    });
  });

  it("Admin batch/bulk payout handlers recover processing+needs_reconciliation rows confirmed 404 on Kora", () => {
    const actionsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "lib/admin/adminPayoutActions.ts"),
      "utf8"
    );
    const retrySrc = fs.readFileSync(
      path.resolve(process.cwd(), "lib/admin/adminPayoutRetryActions.ts"),
      "utf8"
    );
    const helpersSrc = fs.readFileSync(
      path.resolve(process.cwd(), "lib/admin/adminPayoutHelpers.ts"),
      "utf8"
    );

    expect(actionsSrc).toContain('else if (check.outcome === "safe_to_dispatch")');
    expect(actionsSrc).toContain("rejectionReasons");
    expect(retrySrc).toContain("isReconcileProcessing");
    expect(retrySrc).toContain("rejectionReasons");
    expect(helpersSrc).toContain('classified.kind === "deterministic_4xx" && !hasAttemptedDispatch');
  });
});
