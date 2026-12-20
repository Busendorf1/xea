// lib/payment/kora.ts
import redisConnection from "@/lib/redis";
import { initializeKoraCharge, verifyKoraCharge } from "./koraCharges";
import { encryptKoraPayload, isKoraDisburseEncryptionEnabled } from "./koraEncryption";
import { koraFetch } from "./koraFetch";
import {
  KORA_FALLBACK_NG_BANKS,
  appendPaymentRefToRedirectUrl,
  formatKoraNarration,
  getKoraBaseUrl,
  getKoraPublicKey,
  getKoraSecretKey,
  hasLiveKoraKey,
  isKoraMockMode,
  normalizeKoraReference,
  verifyKoraCheckoutSessionUsable,
  type KoraBalanceItem,
  type KoraBank,
  type KoraBulkPayoutItem,
  type KoraBulkPayoutParams,
  type KoraResolveAccountResponse,
  type KoraSinglePayoutParams,
} from "./koraTypesAndUtils";

export {
  appendPaymentRefToRedirectUrl,
  normalizeKoraReference,
  verifyKoraCheckoutSessionUsable,
  type KoraBalanceItem,
  type KoraBank,
  type KoraBulkPayoutItem,
  type KoraBulkPayoutParams,
  type KoraResolveAccountResponse,
  type KoraSinglePayoutParams,
};

export class KoraService {
  static hasLiveKey(): boolean {
    return hasLiveKoraKey();
  }

  private static getBaseUrl(): string {
    return getKoraBaseUrl();
  }

  private static getSecretKey(): string {
    return getKoraSecretKey();
  }

  private static isMock(): boolean {
    return isKoraMockMode();
  }

  /**
   * Fetch the list of supported Nigerian banks from Kora
   */
  static async listBanks(): Promise<KoraBank[]> {
    if (this.isMock() || !this.hasLiveKey()) {
      return KORA_FALLBACK_NG_BANKS;
    }

    const banksCacheKey = "payouts:banks:ng";
    try {
      const cached = await redisConnection.get(banksCacheKey);
      if (cached) return JSON.parse(cached);
    } catch {}

    try {
      const bankListToken = getKoraPublicKey() || this.getSecretKey();
      const response = await fetch(`${this.getBaseUrl()}/misc/banks?countryCode=NG`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${bankListToken}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(8_000),
      });

      const result = await response.json();
      if (response.ok && result.status && Array.isArray(result.data)) {
        const banks = result.data
          .map((b: any) => ({
            name: b.name,
            code: b.code,
            slug: b.slug,
            country: b.country,
          }))
          .sort((a: KoraBank, b: KoraBank) => String(a.name || "").localeCompare(String(b.name || "")));
        try {
          await redisConnection.set(banksCacheKey, JSON.stringify(banks), "EX", 86400); // 24 hours
        } catch {}
        return banks;
      }
    } catch (err) {
      console.warn("⚠️ Kora: Using fallback bank list due to fetch error:", err);
    }

    return KORA_FALLBACK_NG_BANKS;
  }

  /**
   * Resolve a Nigerian NUBAN bank account number to get verified account name
   */
  static async resolveAccount(
    accountNumber: string,
    bankCode: string
  ): Promise<KoraResolveAccountResponse> {
    if (this.isMock()) {
      console.warn("⚠️ Using Mock Kora implementation for resolveAccount");
      if (accountNumber.length !== 10) {
        throw new Error(
          accountNumber.length < 10 ? "Account number is too short" : "Account number is too long"
        );
      }
      return {
        account_number: accountNumber,
        account_name: "JOHN DOE (KORA VERIFIED)",
        bank_code: bankCode,
      };
    }

    // Check Redis cache to prevent duplicate external calls during withdrawal modal & submit
    const resolveCacheKey = `bank:resolve:${bankCode}:${accountNumber}`;
    try {
      const cached = await redisConnection.get(resolveCacheKey);
      if (cached) return JSON.parse(cached);
    } catch {}

    const response = await koraFetch(
      `${this.getBaseUrl()}/misc/banks/resolve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.getSecretKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bank: bankCode,
          account: accountNumber,
          currency: "NGN",
        }),
      },
      8_000
    );

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.status) {
      const err: Error & { status?: number } = new Error(
        result.message || "Could not resolve bank account details on Kora. Please check the details."
      );
      err.status = response.status;
      throw err;
    }

    const resolved = {
      account_number: result.data.account_number || accountNumber,
      account_name: result.data.account_name,
      bank_name: result.data.bank_name,
      bank_code: result.data.bank_code || bankCode,
    };

    // Cache resolved account for 24 hours
    try {
      await redisConnection.set(resolveCacheKey, JSON.stringify(resolved), "EX", 86400);
    } catch {}

    return resolved;
  }

  /**
   * Check your current positive merchant balance on Kora
   */
  static async getBalances(): Promise<KoraBalanceItem[]> {
    if (this.isMock()) {
      return [{ currency: "NGN", available_balance: 5000000, pending_balance: 0 }];
    }

    const response = await koraFetch(
      `${this.getBaseUrl()}/balances`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.getSecretKey()}`,
          "Content-Type": "application/json",
        },
      },
      8_000
    );

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.status) {
      const err: Error & { status?: number } = new Error(
        result.message || "Failed to fetch balances from Kora"
      );
      err.status = response.status;
      throw err;
    }

    const data = result.data;
    if (Array.isArray(data)) {
      return data;
    } else if (typeof data === "object" && data !== null) {
      // Sometimes Kora returns object with currencies as keys
      return Object.entries(data).map(([currency, val]: [string, any]) => ({
        currency,
        available_balance: typeof val === "object" ? val.available_balance || 0 : Number(val) || 0,
        pending_balance: typeof val === "object" ? val.pending_balance || 0 : 0,
      }));
    }

    return [];
  }

  static readonly FLOAT_CACHE_KEY = "payouts:float_balance:kora";

  /**
   * Helper to invalidate float balance cache (e.g. after payouts or on manual refresh)
   */
  static async invalidateBalanceCache(): Promise<void> {
    try {
      await redisConnection.del(this.FLOAT_CACHE_KEY);
    } catch {}
  }

  /**
   * Helper to get NGN available balance specifically (Cached in Redis for 30s)
   */
  static async getNairaBalance(bypassCache = false): Promise<number> {
    if (!bypassCache) {
      try {
        const cached = await redisConnection.get(this.FLOAT_CACHE_KEY);
        if (cached !== null && !isNaN(parseFloat(cached))) {
          return parseFloat(cached);
        }
      } catch {}
    }

    const balances = await this.getBalances();
    const ngn = balances.find((b) => b.currency?.toUpperCase() === "NGN");
    const balance = ngn ? ngn.available_balance : 0;

    // Cache for 30 seconds to prevent hammering external Kora API
    try {
      await redisConnection.set(this.FLOAT_CACHE_KEY, balance.toString(), "EX", 30);
    } catch {}
    return balance;
  }

  /**
   * Initiate a single instant payout to a user's bank account
   */
  static async initiateSinglePayout(
    params: KoraSinglePayoutParams
  ): Promise<{ status: string; reference: string }> {
    if (this.isMock()) {
      console.warn(`⚠️ Using Mock Kora implementation for single payout (ref=${params.reference})`);
      return {
        status: "pending",
        reference: params.reference,
      };
    }

    const payload = {
      reference: params.reference,
      destination: {
        type: "bank_account",
        amount: params.amount,
        currency: "NGN",
        narration: formatKoraNarration(params.narration, "Paayh Withdrawal"),
        bank_account: {
          bank: params.bankCode,
          account: params.accountNumber,
        },
        customer: {
          name: params.accountName || "Paayh User",
          email: params.customerEmail,
        },
      },
    };

    const requestBody = isKoraDisburseEncryptionEnabled()
      ? encryptKoraPayload(payload)
      : payload;

    const response = await koraFetch(
      `${this.getBaseUrl()}/transactions/disburse`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.getSecretKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
      },
      15_000
    );

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.status) {
      const err: Error & { status?: number } = new Error(
        result.message || "Failed to initiate payout on Kora"
      );
      err.status = response.status;
      throw err;
    }

    return {
      status: result.data?.status || "pending",
      reference: result.data?.reference || params.reference,
    };
  }

  /**
   * Initiate a bulk payout to multiple bank accounts (batch size 2 to 50)
   */
  static async initiateBulkPayout(params: KoraBulkPayoutParams): Promise<{
    status: string;
    reference: string;
    totalAmount: number;
  }> {
    if (this.isMock()) {
      console.warn(
        `⚠️ Using Mock Kora implementation for bulk payout (batchRef=${params.batchReference})`
      );
      return {
        status: "pending",
        reference: params.batchReference,
        totalAmount: params.payouts.reduce((sum, p) => sum + p.amount, 0),
      };
    }

    if (!params.payouts || params.payouts.length === 0) {
      throw new Error("No payouts provided for bulk disbursement");
    }

    const payload = {
      reference: params.batchReference,
      merchant_bears_cost: params.merchantBearsCost ?? false, // User bears payout fee
      currency: "NGN",
      description: params.description || "Paayh Batch Withdrawal Payouts",
      payouts: params.payouts.map((p) => ({
        reference: p.reference,
        amount: p.amount,
        type: "bank_account",
        narration: formatKoraNarration(p.narration, "Paayh Withdrawal"),
        bank_account: {
          bank_code: p.bankCode,
          account_number: p.accountNumber,
        },
        customer: {
          name: p.accountName || "Paayh User",
          email: p.customerEmail,
        },
      })),
    };

    const requestBody = isKoraDisburseEncryptionEnabled()
      ? encryptKoraPayload(payload)
      : payload;

    const response = await koraFetch(
      `${this.getBaseUrl()}/transactions/disburse/bulk`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.getSecretKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
      },
      15_000
    );

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.status) {
      const err: Error & { status?: number } = new Error(
        result.message || "Failed to initiate bulk payout on Kora"
      );
      err.status = response.status;
      throw err;
    }

    return {
      status: result.data?.status || "pending",
      reference: result.data?.reference || params.batchReference,
      totalAmount: result.data?.total_chargeable_amount || 0,
    };
  }

  /**
   * Verify an individual payout transaction status
   */
  static async verifyPayout(reference: string): Promise<any> {
    if (this.isMock()) {
      return {
        status: "success",
        reference,
        amount: 10000,
        currency: "NGN",
      };
    }

    const cleanRef = String(reference || "").trim();
    if (!cleanRef || /[\/\\]|\.\./.test(cleanRef)) {
      throw new Error("Invalid Kora payout reference format");
    }

    const response = await koraFetch(
      `${this.getBaseUrl()}/transactions/${encodeURIComponent(cleanRef)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.getSecretKey()}`,
          "Content-Type": "application/json",
        },
      },
      8_000
    );

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.status) {
      const msg =
        result?.message ||
        (response.status === 404
          ? "Transaction not found on Kora (404)"
          : `Failed to verify transaction on Kora (${response.status})`);
      const err: Error & { status?: number } = new Error(msg);
      err.status = response.status;
      throw err;
    }

    return result.data;
  }

  /**
   * Verify an inbound checkout charge on Kora (for Ads & Highlights)
   */
  static async verifyCharge(reference: string): Promise<{
    status: string;
    reference: string;
    amount: number;
    currency: string;
    metadata?: Record<string, unknown>;
  }> {
    return verifyKoraCharge(reference);
  }

  /**
   * Initialize an inbound checkout charge on Kora (for Ads & Highlights)
   */
  static async initializeCharge(
    email: string,
    amountInNaira: number,
    redirectUrl: string,
    metadata: Record<string, unknown> = {},
    narration: string = "Paayh Campaign Payment",
    channels?: string[],
    providedReference?: string
  ): Promise<{ checkout_url: string; reference: string }> {
    return initializeKoraCharge(
      email,
      amountInNaira,
      redirectUrl,
      metadata,
      narration,
      channels,
      providedReference
    );
  }
}
