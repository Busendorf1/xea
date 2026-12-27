import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const {
  mockGetAuthenticatedEmail,
  mockIsAdminEmail,
  mockCheckRateLimit,
  mockResolveAccount,
  mockUserRow,
  mockRedisGet,
  mockRedisSet,
  mockRedisDel,
  mockSupabaseUpdates,
  mockSupabaseInserts,
} = vi.hoisted(() => ({
  mockGetAuthenticatedEmail: vi.fn(),
  mockIsAdminEmail: vi.fn(),
  mockCheckRateLimit: vi.fn(),
  mockResolveAccount: vi.fn(),
  mockUserRow: { current: null as Record<string, any> | null },
  mockRedisGet: vi.fn(),
  mockRedisSet: vi.fn(),
  mockRedisDel: vi.fn(),
  mockSupabaseUpdates: [] as Array<{ table: string; payload: any }>,
  mockSupabaseInserts: [] as Array<{ table: string; payload: any }>,
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: (...args: any[]) => mockGetAuthenticatedEmail(...args),
  isAdminEmail: (...args: any[]) => mockIsAdminEmail(...args),
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: (...args: any[]) => mockCheckRateLimit(...args),
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/payment/payoutProvider", () => ({
  PayoutProvider: {
    resolveAccount: (...args: any[]) => mockResolveAccount(...args),
    listBanks: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/lib/redis", () => ({
  __esModule: true,
  isRedisReady: () => true,
  default: {
    get: (...args: any[]) => mockRedisGet(...args),
    set: (...args: any[]) => mockRedisSet(...args),
    del: (...args: any[]) => mockRedisDel(...args),
    incr: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
  },
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
  getCachedRecipient: vi.fn().mockResolvedValue(null),
  setCachedRecipient: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  __esModule: true,
  default: {
    rpc: vi.fn(async (fn: string) => {
      if (fn === "check_wallet_pin_lockout") {
        return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
      }
      if (fn === "reset_wallet_pin_atomic") {
        return { data: null, error: { message: "rpc unavailable in unit test" } };
      }
      return { data: null, error: { message: "rpc unavailable in unit test" } };
    }),
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: mockUserRow.current, error: null }),
        }),
      }),
      update: (payload: any) => {
        mockSupabaseUpdates.push({ table, payload });
        return {
          eq: async () => ({ error: null }),
        };
      },
      insert: (payload: any) => {
        mockSupabaseInserts.push({ table, payload });
        return Promise.resolve({ error: null });
      },
    }),
  },
}));

describe("Withdrawal resolve encryption fix, Kora bank list & 24h PIN change/reset hold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSupabaseUpdates.length = 0;
    mockSupabaseInserts.length = 0;
    mockGetAuthenticatedEmail.mockResolvedValue("user@paayh.com");
    mockIsAdminEmail.mockReturnValue(false);
    mockCheckRateLimit.mockResolvedValue({ allowed: true });
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockRedisDel.mockResolvedValue(1);
    mockUserRow.current = null;
  });

  it("POST /api/withdrawals/resolve returns 502 error instead of fake profile/username fallback when live lookup fails", async () => {
    const { encryptSensitiveField } = await import("@/lib/security/piiCrypto");
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    mockResolveAccount.mockRejectedValueOnce(new Error("GATEWAY_RESOLVE_DEFERRED: No live key"));
    mockUserRow.current = {
      firstName: encryptSensitiveField("Adeola"),
      lastName: encryptSensitiveField("Bello"),
      business_name: null,
      username: "adeola_b",
    };

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "8012345678", bankCode: "305" }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.deferred_verification).toBe(false);
    expect(body.error).toMatch(/could not verify this bank account/i);
    expect(body.account_name).toBeUndefined();
  });

  it("POST /api/withdrawals/resolve never leaks username or undecryptable ENC:v1: ciphertext when NIBSS fails", async () => {
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    mockResolveAccount.mockRejectedValueOnce(new Error("NIBSS temporarily unavailable"));
    mockUserRow.current = {
      firstName: "enc:v1:dda5f00112233445566778899aabbccddeeff0011223344",
      lastName: "enc:v1:aabbcc11223344556677889900aabbccddeeff",
      business_name: null,
      username: "opay_user",
    };

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "8012345678", bankCode: "305" }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toMatch(/enc:v[12]:/i);
    expect(JSON.stringify(body)).not.toMatch(/opay_user/i);
  });

  it("KORA_FALLBACK_NG_BANKS includes expanded Nigerian banks & fintechs including OPay, PalmPay, Kuda, Moniepoint", async () => {
    const { KORA_FALLBACK_NG_BANKS } = await import("@/lib/payment/koraTypesAndUtils");
    expect(KORA_FALLBACK_NG_BANKS.length).toBeGreaterThanOrEqual(35);
    const codes = new Set(KORA_FALLBACK_NG_BANKS.map((b) => b.code));
    expect(codes.has("305")).toBe(true); // OPay (Kora live code)
    expect(codes.has("100033")).toBe(true); // PalmPay (Kora live code)
    expect(codes.has("50211")).toBe(true); // Kuda
    expect(codes.has("090405")).toBe(true); // Moniepoint (Kora live code)
    expect(codes.has("103")).toBe(true); // Globus (Kora live code)
  });

  it("POST /api/wallet/pin action=change enforces 24-hour security hold in Postgres & Redis", async () => {
    const { hashWalletPinAsync } = await import("@/lib/security/piiCrypto");
    const { POST } = await import("@/app/api/wallet/pin/route");

    const currentHash = await hashWalletPinAsync("4829", "user@paayh.com");
    mockUserRow.current = {
      id: "user-uuid-1",
      email: "user@paayh.com",
      wallet_pin_hash: currentHash,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    };

    const req = new NextRequest("http://localhost:3000/api/wallet/pin", {
      method: "POST",
      body: JSON.stringify({
        action: "change",
        currentPin: "4829",
        newPin: "7391",
        confirmPin: "7391",
      }),
      headers: { "content-type": "application/json" },
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.securityHoldUntil).toBeTruthy();
    expect(Date.parse(body.securityHoldUntil)).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect(body.message).toMatch(/24-hour security hold/i);
    expect(body.message).toMatch(/outgoing transfers, incoming transfers, wallet-pay payments, and withdrawals/i);

    const userUpdate = mockSupabaseUpdates.find(
      (u) => u.table === "users" && Boolean(u.payload?.security_hold_until)
    );
    expect(userUpdate?.payload?.security_hold_until).toBe(body.securityHoldUntil);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "security:hold:user@paayh.com",
      body.securityHoldUntil,
      "EX",
      86400
    );
  });

  it("POST /api/payments/wallet-pay blocks payments with 403 during active 24-hour security hold", async () => {
    const { POST } = await import("@/app/api/payments/wallet-pay/route");
    const futureHold = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    mockUserRow.current = {
      wallet_pin_hash: "pin:v2:dummy",
      country: "Nigeria",
      security_hold_until: futureHold,
    };

    const req = new NextRequest("http://localhost:3000/api/payments/wallet-pay", {
      method: "POST",
      body: JSON.stringify({
        type: "highlight",
        amount: 5000,
        pin: "7391",
        metadata: { title: "Test", content: "Hello" },
      }),
      headers: { "content-type": "application/json" },
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/24-hour security hold/i);
    expect(body.error).toMatch(/Payments are restricted/i);
    expect(body.securityHoldUntil).toBe(futureHold);
  });

  it("POST /api/payments/initialize blocks external payments with 403 during active 24-hour security hold", async () => {
    const { POST } = await import("@/app/api/payments/initialize/route");
    const futureHold = new Date(Date.now() + 18 * 60 * 60 * 1000).toISOString();
    mockUserRow.current = {
      ad_account_status: "active",
      ad_ban_until: null,
      ad_ban_reason: null,
      country: "Nigeria",
      security_hold_until: futureHold,
    };

    const req = new NextRequest("http://localhost:3000/api/payments/initialize", {
      method: "POST",
      body: JSON.stringify({
        type: "highlight",
        amount: 5000,
        metadata: { title: "Test", content: "Hello", campaign_days: 1 },
      }),
      headers: { "content-type": "application/json" },
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/24-hour security hold/i);
    expect(body.error).toMatch(/Payments are restricted/i);
    expect(body.securityHoldUntil).toBe(futureHold);
  });

  it("Supabase Edge Functions enforce 24h security hold on PIN change, wallet-pay, checkout initialize, and decrypt names in withdrawals-action", () => {
    const root = process.cwd();
    const edgePin = fs.readFileSync(path.join(root, "supabase/functions/user-action/pin.ts"), "utf8");
    const edgeWalletHandlers = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/walletHandlers.ts"),
      "utf8"
    );
    const edgeCheckoutHandlers = fs.readFileSync(
      path.join(root, "supabase/functions/payments-action/checkoutHandlers.ts"),
      "utf8"
    );
    const edgeWithdrawals = fs.readFileSync(
      path.join(root, "supabase/functions/withdrawals-action/index.ts"),
      "utf8"
    );
    const edgeBoost = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
      "utf8"
    );
    const webTypes = fs.readFileSync(
      path.join(root, "components/DashboardClient/types.ts"),
      "utf8"
    );

    expect(edgePin).toContain("Security Alert: Wallet PIN Changed");
    expect(edgePin).toContain("syncResetSecurityHoldAndClearRedis(cleanEmail, securityHoldUntil)");
    expect(edgeWalletHandlers).toContain(
      "Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires"
    );
    expect(edgeCheckoutHandlers).toContain(
      "Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires"
    );
    expect(edgeBoost).toContain("security_hold_until");
    expect(edgeBoost).toContain(
      "Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires"
    );
    expect(edgeWithdrawals).toContain("decryptSensitiveFieldEdge(String(user.firstName))");
    expect(edgeWithdrawals).toContain("decryptSensitiveFieldEdge(String(user.lastName))");
    expect(edgeWithdrawals).toContain("/enc:v[12]:/i.test(rawResolvedName)");
    expect(webTypes).toContain("Globus Bank");
    expect(webTypes).toContain("FairMoney Microfinance Bank");
  });

  it("POST /api/withdrawals/resolve sanitizes embedded ENC:v1: ciphertext returned from provider", async () => {
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    mockResolveAccount.mockResolvedValueOnce({
      account_number: "8012345678",
      account_name: "JOHN ENC:V1:DDA5F00112233445566778899AABBCC",
    });

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "8012345678", bankCode: "999992" }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.account_name).toBe("VERIFIED ACCOUNT HOLDER");
  });

  it("POST /api/withdrawals/resolve normalizes 11-digit Nigerian phone wallet accounts and trims bankCode", async () => {
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    mockResolveAccount.mockResolvedValueOnce({
      account_number: "8012345678",
      account_name: "ADEOLA BELLO",
    });

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "08012345678", bankCode: " 305 " }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(mockResolveAccount).toHaveBeenCalledWith("8012345678", "305");
    const body = await res.json();
    expect(body.account_name).toBe("ADEOLA BELLO");
    expect(body.account_number).toBe("8012345678");
  });

  it("POST /api/withdrawals/resolve returns 502 retryable=true on Kora 401/503 even with generic message", async () => {
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    const authErr: Error & { status?: number } = new Error(
      "Could not resolve bank account details on Kora. Please check the details."
    );
    authErr.status = 401;
    mockResolveAccount.mockRejectedValueOnce(authErr);

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "8012345678", bankCode: "305" }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.retryable).toBe(true);
    expect(body.deferred_verification).toBe(false);
  });

  it("POST /api/withdrawals/resolve returns 400 retryable=false on explicit Kora 400 invalid account", async () => {
    const { POST } = await import("@/app/api/withdrawals/resolve/route");

    const badErr: Error & { status?: number } = new Error("Invalid account number");
    badErr.status = 400;
    mockResolveAccount.mockRejectedValueOnce(badErr);

    const req = new NextRequest("http://localhost:3000/api/withdrawals/resolve", {
      method: "POST",
      body: JSON.stringify({ accountNumber: "1234567890", bankCode: "011" }),
      headers: { "content-type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.retryable).toBe(false);
  });
});
