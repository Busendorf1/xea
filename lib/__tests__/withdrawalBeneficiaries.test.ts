import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  mockGetAuthenticatedEmail,
  mockRedisGet,
  mockRedisSet,
  mockRows,
} = vi.hoisted(() => ({
  mockGetAuthenticatedEmail: vi.fn(),
  mockRedisGet: vi.fn(),
  mockRedisSet: vi.fn(),
  mockRows: { current: [] as any[] },
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: (...args: any[]) => mockGetAuthenticatedEmail(...args),
}));

vi.mock("@/lib/redis", () => ({
  __esModule: true,
  isRedisReady: () => true,
  default: {
    get: (...args: any[]) => mockRedisGet(...args),
    set: (...args: any[]) => mockRedisSet(...args),
  },
}));

vi.mock("@/lib/utils/dbAdmin", () => {
  const chain = () => ({
    select: () => chain(),
    eq: () => chain(),
    order: () => chain(),
    limit: async () => ({ data: mockRows.current, error: null }),
  });
  return {
    __esModule: true,
    default: { from: () => chain() },
    supabaseAdmin: { from: () => chain() },
    supabaseReadOnly: { from: () => chain() },
  };
});

describe("Withdrawal Beneficiaries Helper & API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthenticatedEmail.mockResolvedValue("ada@paayh.com");
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockRows.current = [];
  });

  it("aggregates and decrypts both Web (camelCase) and Edge (snake_case) rows, deduplicates, and skips failed/deleted/undecryptable rows", async () => {
    const { encryptSensitiveField } = await import("@/lib/security/piiCrypto");
    const { aggregateWithdrawalBeneficiaries } = await import(
      "@/lib/withdrawals/beneficiariesHelper"
    );

    const encFirstBank = encryptSensitiveField("3012345678");
    const encOpay = encryptSensitiveField("08012345678");

    const result = aggregateWithdrawalBeneficiaries([
      {
        id: "w1",
        reference: "wd_1",
        type: "withdrawal",
        status: "success",
        amount: 5000,
        created_at: "2026-12-20T10:00:00.000Z",
        metadata: {
          bankCode: "011",
          bankName: "First Bank of Nigeria",
          accountNumber: encFirstBank,
          account_last4: "5678",
          accountName: "ADA OKE",
        },
      },
      {
        id: "w2",
        reference: "wd_2",
        type: "withdrawal",
        status: "queued",
        amount: 2500,
        created_at: "2026-12-19T10:00:00.000Z",
        metadata: {
          bank_code: "011",
          bank_name: "First Bank of Nigeria",
          account_number_enc: encFirstBank,
          account_last4: "5678",
          account_name: "ADA OKE",
        },
      },
      {
        id: "w3",
        reference: "wd_3",
        type: "withdrawal",
        status: "success",
        amount: 1000,
        created_at: "2026-12-20T12:00:00.000Z",
        metadata: {
          bank_code: "305",
          bank_name: "OPay",
          accountNumber: encOpay,
          account_last4: "5678",
          account_name: "ADA BELLO",
        },
      },
      // Failed row -> skipped
      {
        id: "w4",
        type: "withdrawal",
        status: "failed",
        amount: 9999,
        created_at: "2026-12-20T13:00:00.000Z",
        metadata: { bankCode: "058", bankName: "GTBank", accountNumber: "0123456789" },
      },
      // Admin-deleted row -> skipped
      {
        id: "w5",
        type: "withdrawal",
        status: "success",
        amount: 500,
        created_at: "2026-12-20T13:00:00.000Z",
        metadata: {
          bankCode: "058",
          bankName: "GTBank",
          accountNumber: "0123456789",
          admin_deleted: true,
        },
      },
      // Undecryptable ciphertext -> skipped
      {
        id: "w6",
        type: "withdrawal",
        status: "success",
        amount: 500,
        created_at: "2026-12-20T13:00:00.000Z",
        metadata: {
          bankCode: "058",
          bankName: "GTBank",
          accountNumber: "enc:v2:deadbeef:bad:bad:bad",
        },
      },
    ]);

    expect(result.totalBeneficiaries).toBe(2);
    expect(result.totalWithdrawals).toBe(3);
    // Most recent first: OPay (12:00) then First Bank (10:00)
    expect(result.beneficiaries[0].bankCode).toBe("305");
    expect(result.beneficiaries[0].accountNumber).toBe("8012345678");
    expect(result.beneficiaries[1].bankCode).toBe("011");
    expect(result.beneficiaries[1].withdrawalCount).toBe(2);
    expect(result.beneficiaries[1].totalAmountWithdrawn).toBe(7500);
    expect(result.beneficiaries[1].lastAmountWithdrawn).toBe(5000);
  });

  it("GET /api/withdrawals/beneficiaries enforces auth and returns decrypted beneficiaries", async () => {
    const { encryptSensitiveField } = await import("@/lib/security/piiCrypto");
    const { GET } = await import("@/app/api/withdrawals/beneficiaries/route");

    mockGetAuthenticatedEmail.mockResolvedValueOnce(null);
    const unauth = await GET(new NextRequest("https://paayh.com/api/withdrawals/beneficiaries"));
    expect(unauth.status).toBe(401);

    mockRows.current = [
      {
        id: "w1",
        reference: "wd_1",
        type: "withdrawal",
        status: "success",
        amount: 3000,
        created_at: "2026-12-20T10:00:00.000Z",
        metadata: {
          bankCode: "011",
          bankName: "First Bank of Nigeria",
          accountNumber: encryptSensitiveField("3012345678"),
          account_last4: "5678",
          accountName: "ADA OKE",
        },
      },
    ];

    const res = await GET(new NextRequest("https://paayh.com/api/withdrawals/beneficiaries"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.beneficiaries).toHaveLength(1);
    expect(json.beneficiaries[0].accountNumber).toBe("3012345678");
    expect(json.beneficiaries[0].bankCode).toBe("011");
    expect(json.beneficiaries[0].accountName).toBe("ADA OKE");
  });
});
