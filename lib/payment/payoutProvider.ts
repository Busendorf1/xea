// lib/payment/payoutProvider.ts
/**
 * Unified Payout & Payment Provider (Korapay / Kora)
 *
 * All inbound collections (Ads, Highlights, Brand Subscriptions) and outbound
 * bank withdrawals are processed exclusively through Korapay Technologies Limited (Kora).
 */

import { KoraService } from "./kora";

export type PayoutGateway = "kora";

export class PayoutProvider {
  /**
   * Returns current active payout gateway ("kora").
   */
  static getActiveGateway(): PayoutGateway {
    return "kora";
  }

  /**
   * Fetch Nigerian bank list from Kora.
   */
  static async listBanks(): Promise<{ name: string; code: string }[]> {
    const banks = await KoraService.listBanks();
    return (banks || []).map((b) => ({ name: b.name, code: b.code }));
  }

  /**
   * Resolve a bank account number to get verified account name via Kora.
   */
  static async resolveAccount(
    accountNumber: string,
    bankCode: string
  ): Promise<{ account_number: string; account_name: string }> {
    const cleanAccount = String(accountNumber || "").replace(/\D/g, "");
    if (cleanAccount.length !== 10) {
      throw new Error(
        cleanAccount.length < 10 ? "Account number is too short" : "Account number is too long"
      );
    }

    const isProd = process.env.NODE_ENV === "production";
    if (isProd && !KoraService.hasLiveKey()) {
      throw new Error("GATEWAY_RESOLVE_DEFERRED: No live Kora payout key configured for instant NUBAN lookup.");
    }

    const res = await KoraService.resolveAccount(cleanAccount, bankCode);
    return {
      account_number: res.account_number,
      account_name: res.account_name,
    };
  }

  /**
   * Check available NGN disbursement balance on Kora.
   */
  static async getAvailableBalance(): Promise<{ currency: string; amount: number }> {
    const nairaBalance = await KoraService.getNairaBalance();
    return { currency: "NGN", amount: nairaBalance };
  }

  /**
   * Initiate a single instant payout to a user's bank account via Kora.
   */
  static async initiatePayout(params: {
    reference: string;
    amount: number;
    bankCode: string;
    accountNumber: string;
    accountName?: string;
    customerEmail: string;
    narration?: string;
  }): Promise<{ status: string; reference: string }> {
    try {
      return await KoraService.initiateSinglePayout({
        reference: params.reference,
        amount: params.amount,
        bankCode: params.bankCode,
        accountNumber: params.accountNumber,
        accountName: params.accountName,
        customerEmail: params.customerEmail,
        narration: params.narration,
      });
    } catch (err: unknown) {
      console.error("❌ Kora payout initiation failed:", err);
      throw err;
    }
  }

  /**
   * Initialize an inbound payment (Ads, Highlights, Brand Subscriptions) via Kora.
   */
  static async initializePayment(params: {
    email: string;
    amountInNaira: number;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
    channels?: string[];
    narration?: string;
    reference?: string;
  }): Promise<{ authorization_url: string; reference: string; access_code?: string }> {
    const res = await KoraService.initializeCharge(
      params.email,
      params.amountInNaira,
      params.callbackUrl,
      params.metadata,
      params.narration,
      params.channels,
      params.reference
    );
    return {
      authorization_url: res.checkout_url,
      reference: res.reference,
    };
  }

  /**
   * Verify an inbound payment transaction via Kora.
   */
  static async verifyPayment(reference: string): Promise<{
    success: boolean;
    status: string;
    amount: number; // in Naira
    currency?: string;
    reference: string;
    metadata?: Record<string, unknown>;
  }> {
    const cleanRef = String(reference || "").trim();
    const res = await KoraService.verifyCharge(cleanRef);
    const normalized = String(res.status || "").toLowerCase().trim();
    return {
      success: normalized === "success" || normalized === "successful",
      status: normalized,
      amount: res.amount,
      currency: res.currency,
      reference: res.reference,
      metadata: res.metadata,
    };
  }

  /**
   * Dynamically calculates the exact interbank payout charge levied by Kora:
   * - <= ₦5,000        -> ₦15.00
   * - ₦5,001 - ₦50,000 -> ₦25.00
   * - > ₦50,000        -> ₦35.00 (or custom KORA_TRANSFER_FEE when > 50,000)
   */
  static calculateTransferFee(amount: number, _provider?: PayoutGateway): number {
    const parsedAmount = Math.max(0, Number(amount) || 0);

    if (parsedAmount <= 5000) {
      return 15;
    } else if (parsedAmount <= 50000) {
      return 25;
    }

    const envKoraFee = parseFloat(process.env.KORA_TRANSFER_FEE || "");
    if (Number.isFinite(envKoraFee) && envKoraFee >= 0) {
      return envKoraFee;
    }
    return 35;
  }
}

export function calculateTransferFee(amount: number, provider?: PayoutGateway): number {
  return PayoutProvider.calculateTransferFee(amount, provider);
}
