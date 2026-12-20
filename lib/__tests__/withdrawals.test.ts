import { describe, it, expect } from "vitest";
import { initiateWithdrawalApiSchema } from "../validationSchemas";
import { PayoutProvider } from "../payment/payoutProvider";
import {
  encodeStatementCursor,
  decodeStatementCursor,
  normalizeReceiptTransaction,
} from "../payment/historyHelpers";

describe("Withdrawal Validation, Kora-Only Fees & Receipt Normalization", () => {
  it("initiateWithdrawalApiSchema accepts valid NUBAN withdrawal payloads and rejects malformed inputs", () => {
    const valid = initiateWithdrawalApiSchema.safeParse({
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "0123456789",
      amount: "25000",
      phone: "+2348012345678",
      pin: "4829",
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.amount).toBe(25000);
    }

    const badAccount = initiateWithdrawalApiSchema.safeParse({
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "12345",
      amount: 15000,
      phone: "+2348012345678",
    });
    expect(badAccount.success).toBe(false);

    const zeroAmount = initiateWithdrawalApiSchema.safeParse({
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "0123456789",
      amount: 0,
      phone: "+2348012345678",
    });
    expect(zeroAmount.success).toBe(false);
  });

  it("PayoutProvider enforces Kora-only active gateway and 3-tier Kora transfer fees", () => {
    expect(PayoutProvider.getActiveGateway()).toBe("kora");
    expect(PayoutProvider.calculateTransferFee(5000)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(10000)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(50000)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(50001)).toBe(53.75);
    expect(PayoutProvider.calculateTransferFee(250000)).toBe(53.75);
  });

  it("normalizeReceiptTransaction computes Kora fees by default while preserving historical Paystack receipt fees read-only", () => {
    const koraRow = normalizeReceiptTransaction({
      id: "wd-kora-1",
      type: "withdrawal",
      amount: 25000,
      status: "paid",
      created_at: "2026-11-29T08:00:00.000Z",
      metadata: {},
    });
    expect(koraRow.provider).toBe("kora");
    expect(koraRow.fee).toBe(53.75);
    expect(koraRow.net_amount).toBe(24946.25);

    const historicalRow = normalizeReceiptTransaction({
      id: "wd-old-1",
      type: "withdrawal",
      amount: 25000,
      status: "paid",
      created_at: "2025-10-01T08:00:00.000Z",
      metadata: { provider: "paystack" },
    });
    expect(historicalRow.provider).toBe("paystack");
    expect(historicalRow.fee).toBe(26.88);
    expect(historicalRow.net_amount).toBe(24973.12);
  });

  it("encodeStatementCursor and decodeStatementCursor round-trip valid cursors and reject tampered cursors", () => {
    const cursor = encodeStatementCursor({
      id: "row_123",
      created_at: "2026-11-29T08:00:00.000Z",
    });
    expect(cursor).toBeTruthy();
    expect(decodeStatementCursor(cursor)).toEqual({
      createdAt: "2026-11-29T08:00:00.000Z",
      id: "row_123",
    });

    const badCursor = Buffer.from(
      JSON.stringify({ c: "not-a-date", i: "bad;drop table" }),
      "utf8"
    ).toString("base64url");
    expect(decodeStatementCursor(badCursor)).toBeNull();
  });
});
