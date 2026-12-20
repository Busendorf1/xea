import { describe, it, expect } from "vitest";
import { hasAdminPermission, roleAtLeast } from "@/lib/security/adminRbac";
import { determineApprovalTier } from "@/lib/security/payoutApprovals";
import {
  getPaayhPlatformFee,
  PAAYH_PLATFORM_FEE_NGN,
  PAAYH_PLATFORM_FEE_USD,
} from "@/lib/utils/currency";
import { extractKoraFee, formatKoraNarration } from "@/lib/payment/koraTypesAndUtils";

describe("5-Tier Admin RBAC, Dual Approval Thresholds, Narrations & Paayh Fees", () => {
  it("enforces least-privilege permissions across L1..L4 admin tiers", () => {
    expect(hasAdminPermission("L1_SUPPORT", "payouts:read")).toBe(true);
    expect(hasAdminPermission("L1_SUPPORT", "payouts:inspect")).toBe(true);
    expect(hasAdminPermission("L1_SUPPORT", "payouts:approve_l2")).toBe(false);
    expect(hasAdminPermission("L1_SUPPORT", "payouts:process_batch")).toBe(false);

    expect(hasAdminPermission("L2_PAYOUT_OFFICER", "payouts:approve_l2")).toBe(true);
    expect(hasAdminPermission("L2_PAYOUT_OFFICER", "payouts:retry")).toBe(true);
    expect(hasAdminPermission("L2_PAYOUT_OFFICER", "payouts:approve_l3")).toBe(false);
    expect(hasAdminPermission("L2_PAYOUT_OFFICER", "caps:update")).toBe(false);

    expect(hasAdminPermission("L3_FINANCE_RISK", "payouts:approve_l3")).toBe(true);
    expect(hasAdminPermission("L3_FINANCE_RISK", "payouts:process_batch")).toBe(true);
    expect(hasAdminPermission("L3_FINANCE_RISK", "caps:update")).toBe(true);
    expect(hasAdminPermission("L3_FINANCE_RISK", "payouts:approve_l4")).toBe(false);
    expect(hasAdminPermission("L3_FINANCE_RISK", "system:emergency_pause")).toBe(false);

    expect(hasAdminPermission("L4_SUPER_ADMIN", "payouts:approve_l4")).toBe(true);
    expect(hasAdminPermission("L4_SUPER_ADMIN", "system:emergency_pause")).toBe(true);
    expect(hasAdminPermission("L4_SUPER_ADMIN", "rbac:manage")).toBe(true);

    expect(roleAtLeast("L3_FINANCE_RISK", "L2_PAYOUT_OFFICER")).toBe(true);
    expect(roleAtLeast("L2_PAYOUT_OFFICER", "L3_FINANCE_RISK")).toBe(false);
  });

  it("enforces >= ₦50,000 dual approval and respects admin-adjustable threshold", () => {
    expect(determineApprovalTier(49_999, 50_000, 10)).toBe("tier_0_auto");
    expect(determineApprovalTier(49_999, 50_000, 65)).toBe("tier_1_l2");
    expect(determineApprovalTier(50_000, 50_000, 0)).toBe("tier_2_dual");
    expect(determineApprovalTier(250_000, 50_000, 0)).toBe("tier_2_dual");
    expect(determineApprovalTier(500_001, 50_000, 0)).toBe("tier_3_triple");

    // Admin adjusts instantMaxNgn dynamically
    expect(determineApprovalTier(30_000, 25_000, 0)).toBe("tier_2_dual");
    expect(determineApprovalTier(120_000, 150_000, 0)).toBe("tier_0_auto");
  });

  it("computes Paayh platform fee as ₦10 (NGN) or $0.01 (USD)", () => {
    expect(PAAYH_PLATFORM_FEE_NGN).toBe(10);
    expect(PAAYH_PLATFORM_FEE_USD).toBe(0.01);

    expect(getPaayhPlatformFee("Nigeria")).toEqual({
      currency: "NGN",
      amountLocal: 10,
      amountNgn: 10,
      formatted: "₦10.00",
    });
    expect(getPaayhPlatformFee("United States")).toEqual({
      currency: "USD",
      amountLocal: 0.01,
      amountNgn: 15,
      formatted: "$0.01",
    });
  });

  it("sanitizes Kora narrations to short bank-safe strings and parses Kora fees", () => {
    expect(formatKoraNarration("Paayh Withdrawal to John Doe / #12345", "Paayh Withdrawal")).toBe(
      "Paayh Withdrawal to John"
    );
    expect(formatKoraNarration("", "Paayh Withdrawal")).toBe("Paayh Withdrawal");
    expect(formatKoraNarration("Paayh Ad Payment", "Paayh Payment")).toBe("Paayh Ad Payment");

    expect(extractKoraFee(53.75)).toBe(53.75);
    expect(extractKoraFee("53.75")).toBe(53.75);
    expect(extractKoraFee("0")).toBe(0);
    expect(extractKoraFee(null)).toBeUndefined();
    expect(extractKoraFee(-5)).toBeUndefined();
  });
});
