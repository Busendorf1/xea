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
  private static readonly L1_RESOLVE_TTL_MS = 10 * 60 * 1000;
  private static readonly L1_RESOLVE_NEG_TTL_MS = 5 * 60 * 1000;
  private static readonly REDIS_RESOLVE_NEG_TTL_S = 5 * 60;
  private static readonly L1_RESOLVE_MAX = 2000;
  private static readonly L1_RESOLVE_NEG_MAX = 5000;
  private static readonly L1_BANKS_TTL_MS = 60 * 60 * 1000;
  private static readonly L1_BANKS_FALLBACK_TTL_MS = 30 * 1000;
  private static readonly L1_FLOAT_TTL_MS = 15 * 1000;
  private static readonly L1_FLOAT_AUTH_FAIL_TTL_MS = 5 * 60 * 1000;
  private static l1ResolveCache = new Map<string, { expiresAt: number; value: KoraResolveAccountResponse }>();
  private static l1ResolveNegCache = new Map<string, { expiresAt: number; status: number; message: string }>();
  private static inFlightResolveMap = new Map<string, Promise<KoraResolveAccountResponse>>();
  private static l1BanksCache: { expiresAt: number; value: KoraBank[] } | null = null;
  private static l1BanksFallbackUntil = 0;
  private static inFlightBanksPromise: Promise<{ banks: KoraBank[]; isFallback: boolean }> | null = null;
  private static l1FloatCache: { expiresAt: number; value: number } | null = null;
  private static l1FloatAuthFail: { expiresAt: number; status: number; message: string } | null = null;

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
    const { banks } = await this.listBanksWithSource();
    return banks;
  }

  /**
   * Fetch the list of supported Nigerian banks from Kora along with whether the
   * static fallback list was returned (so CDN routes apply a short TTL on fallback
   * instead of pinning it for 24h or bypassing the CDN completely).
   */
  static async listBanksWithSource(): Promise<{ banks: KoraBank[]; isFallback: boolean }> {
    const publicKey = getKoraPublicKey();
    if (this.isMock() || (!this.hasLiveKey() && !publicKey)) {
      console.warn(
        "⚠️ Kora listBanks: No live Kora public/secret key configured; returning static fallback banks."
      );
      return { banks: KORA_FALLBACK_NG_BANKS, isFallback: true };
    }

    const now = Date.now();
    if (this.l1BanksCache && this.l1BanksCache.expiresAt > now && this.l1BanksCache.value.length > 0) {
      return { banks: this.l1BanksCache.value, isFallback: false };
    }

    if (this.l1BanksFallbackUntil > now) {
      return { banks: KORA_FALLBACK_NG_BANKS, isFallback: true };
    }

    if (this.inFlightBanksPromise) {
      return this.inFlightBanksPromise;
    }

    const banksCacheKey = "payouts:banks:ng";
    const task = (async (): Promise<{ banks: KoraBank[]; isFallback: boolean }> => {
      try {
        const cached = await redisConnection.get(banksCacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            this.l1BanksCache = { expiresAt: Date.now() + this.L1_BANKS_TTL_MS, value: parsed };
            this.l1BanksFallbackUntil = 0;
            return { banks: parsed, isFallback: false };
          }
        }
      } catch {}

      try {
        const bankListToken = publicKey || this.getSecretKey();
        if (!publicKey) {
          console.warn(
            "⚠️ Kora listBanks: NEXT_PUBLIC_KORA_PUBLIC_KEY / KORA_PUBLIC_KEY is missing; /misc/banks requires a pk_* public key."
          );
        }
        const response = await fetch(`${this.getBaseUrl()}/misc/banks?countryCode=NG`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${bankListToken}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(8_000),
        });

        const result = await response.json().catch(() => ({}));
        if (response.ok && result?.status && Array.isArray(result.data)) {
          const banks = result.data
            .map((b: any) => ({
              name: String(b.name || "").trim(),
              code: String(b.code || "").trim(),
              slug: b.slug ? String(b.slug).trim() : undefined,
              country: b.country ? String(b.country).trim() : undefined,
            }))
            .filter((b: KoraBank) => Boolean(b.name && b.code))
            .sort((a: KoraBank, b: KoraBank) => String(a.name || "").localeCompare(String(b.name || "")));
          if (banks.length > 0) {
            this.l1BanksCache = { expiresAt: Date.now() + this.L1_BANKS_TTL_MS, value: banks };
            this.l1BanksFallbackUntil = 0;
            try {
              await redisConnection.set(banksCacheKey, JSON.stringify(banks), "EX", 86400); // 24 hours
            } catch {}
            return { banks, isFallback: false };
          }
        }
        console.warn(
          `⚠️ Kora listBanks: Live bank fetch failed (status=${response.status}, message=${result?.message || "unknown"}); returning static fallback banks.`
        );
      } catch (err) {
        console.warn("⚠️ Kora: Using fallback bank list due to fetch error:", err);
      }

      this.l1BanksFallbackUntil = Date.now() + this.L1_BANKS_FALLBACK_TTL_MS;
      return { banks: KORA_FALLBACK_NG_BANKS, isFallback: true };
    })();

    this.inFlightBanksPromise = task;
    try {
      return await task;
    } finally {
      if (this.inFlightBanksPromise === task) {
        this.inFlightBanksPromise = null;
      }
    }
  }

  private static isTerminalResolveFailure(status: number, message: string): boolean {
    if (status !== 400 && status !== 404) return false;
    return !/authorization|unauthorized|whitelist|ip address|timeout|timed out|temporarily|deferred|network|fetch failed/i.test(
      message
    );
  }

  private static retryDelayWithJitter(baseMs = 450): number {
    return Math.round(baseMs * (0.75 + Math.random() * 0.5));
  }

  private static setL1ResolveNegCache(key: string, status: number, message: string): void {
    const now = Date.now();
    if (this.l1ResolveNegCache.has(key)) {
      this.l1ResolveNegCache.delete(key);
    } else if (this.l1ResolveNegCache.size >= this.L1_RESOLVE_NEG_MAX) {
      let scanned = 0;
      for (const [k, entry] of this.l1ResolveNegCache.entries()) {
        if (entry.expiresAt <= now) this.l1ResolveNegCache.delete(k);
        scanned += 1;
        if (this.l1ResolveNegCache.size < this.L1_RESOLVE_NEG_MAX || scanned >= 4) break;
      }
      if (this.l1ResolveNegCache.size >= this.L1_RESOLVE_NEG_MAX) {
        const oldest = this.l1ResolveNegCache.keys().next().value;
        if (oldest) this.l1ResolveNegCache.delete(oldest);
      }
    }
    this.l1ResolveNegCache.set(key, {
      expiresAt: now + this.L1_RESOLVE_NEG_TTL_MS,
      status,
      message,
    });
  }

  /**
   * Resolve a Nigerian NUBAN bank account number to get verified account name
   */
  static async resolveAccount(
    accountNumber: string,
    bankCode: string
  ): Promise<KoraResolveAccountResponse> {
    const cleanAccount = String(accountNumber || "").replace(/\D/g, "");
    const cleanBankCode = String(bankCode || "").trim();

    if (this.isMock()) {
      console.warn("⚠️ Using Mock Kora implementation for resolveAccount");
      if (cleanAccount.length !== 10) {
        throw new Error(
          cleanAccount.length < 10 ? "Account number is too short" : "Account number is too long"
        );
      }
      return {
        account_number: cleanAccount,
        account_name: "JOHN DOE (KORA VERIFIED)",
        bank_code: cleanBankCode,
      };
    }

    // Check bounded L1 in-process cache first (matches Edge; eliminates duplicate Kora/Fixie round-trips
    // between modal resolve and withdrawal submit even when Redis is degraded or over quota)
    const resolveCacheKey = `bank:resolve:${cleanBankCode}:${cleanAccount}`;
    const resolveNegCacheKey = `bank:resolve:neg:${cleanBankCode}:${cleanAccount}`;
    const now = Date.now();
    const l1Hit = this.l1ResolveCache.get(resolveCacheKey);
    if (l1Hit && l1Hit.expiresAt > now) {
      const cachedName = String(l1Hit.value?.account_name || "").trim();
      if (cachedName && !/enc:v[12]:/i.test(cachedName)) {
        return l1Hit.value;
      }
      this.l1ResolveCache.delete(resolveCacheKey);
    } else if (l1Hit) {
      this.l1ResolveCache.delete(resolveCacheKey);
    }

    const l1NegHit = this.l1ResolveNegCache.get(resolveNegCacheKey);
    if (l1NegHit && l1NegHit.expiresAt > now) {
      const negErr: Error & { status?: number } = new Error(l1NegHit.message);
      negErr.status = l1NegHit.status;
      throw negErr;
    } else if (l1NegHit) {
      this.l1ResolveNegCache.delete(resolveNegCacheKey);
    }

    // Coalesce concurrent identical lookups on the same instance (single-flight)
    const inFlight = this.inFlightResolveMap.get(resolveCacheKey);
    if (inFlight) {
      return inFlight;
    }

    const task = (async (): Promise<KoraResolveAccountResponse> => {
      // Check Redis positive & negative caches to prevent duplicate external calls across instances
      try {
        const cached = await redisConnection.get(resolveCacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          const cachedName = String(parsed?.account_name || "").trim();
          if (cachedName && !/enc:v[12]:/i.test(cachedName)) {
            this.setL1ResolveCache(resolveCacheKey, parsed);
            return parsed;
          }
        }
        const negCached = await redisConnection.get(resolveNegCacheKey);
        if (negCached) {
          const parsedNeg = JSON.parse(negCached);
          const negStatus = Number(parsedNeg?.status || 400);
          const negMessage = String(parsedNeg?.message || "").trim();
          if (negMessage && this.isTerminalResolveFailure(negStatus, negMessage)) {
            this.setL1ResolveNegCache(resolveNegCacheKey, negStatus, negMessage);
            const negErr: Error & { status?: number } = new Error(negMessage);
            negErr.status = negStatus;
            throw negErr;
          }
        }
      } catch (cacheErr: any) {
        if (cacheErr?.status === 400 || cacheErr?.status === 404) {
          throw cacheErr;
        }
      }

      const maxAttempts = 2;
      let lastError: (Error & { status?: number }) | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const response = await koraFetch(
            `${this.getBaseUrl()}/misc/banks/resolve`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${this.getSecretKey()}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                bank: cleanBankCode,
                account: cleanAccount,
                currency: "NGN",
              }),
            },
            10_000,
            { allowDirectFallback: true }
          );

          const result = await response.json().catch(() => ({}));
          const rawName = String(result?.data?.account_name || "").trim();
          const isTransientStatus =
            response.status === 408 ||
            response.status === 429 ||
            response.status >= 500;

          if (!response.ok || !result?.status || !rawName) {
            const err: Error & { status?: number } = new Error(
              result?.message ||
                (response.status === 401 || response.status === 403
                  ? "Bank verification gateway authorization failed."
                  : "Could not resolve bank account details on Kora. Please check the details.")
            );
            err.status = response.ok ? 502 : response.status;
            lastError = err;

            console.warn(
              `⚠️ Kora resolveAccount failed (attempt ${attempt}/${maxAttempts}, status=${response.status}, bank=${cleanBankCode}): ${err.message}`
            );

            // Cache explicit terminal 400/404 invalid-account responses briefly (5m) to stop repeat upstream hits
            if (this.isTerminalResolveFailure(err.status, err.message)) {
              this.setL1ResolveNegCache(resolveNegCacheKey, err.status, err.message);
              try {
                await redisConnection.set(
                  resolveNegCacheKey,
                  JSON.stringify({ status: err.status, message: err.message }),
                  "EX",
                  this.REDIS_RESOLVE_NEG_TTL_S
                );
              } catch {}
            }

            if (attempt < maxAttempts && isTransientStatus) {
              await new Promise((r) => setTimeout(r, this.retryDelayWithJitter(450)));
              continue;
            }
            throw err;
          }

          const resolved = {
            account_number: String(result.data.account_number || cleanAccount).trim(),
            account_name: rawName,
            bank_name: result.data.bank_name ? String(result.data.bank_name).trim() : undefined,
            bank_code: String(result.data.bank_code || cleanBankCode).trim(),
          };

          // Cache only verified non-empty, non-encrypted account names (L1 10m + Redis 24h)
          if (!/enc:v[12]:/i.test(resolved.account_name)) {
            this.l1ResolveNegCache.delete(resolveNegCacheKey);
            this.setL1ResolveCache(resolveCacheKey, resolved);
            try {
              await redisConnection.set(resolveCacheKey, JSON.stringify(resolved), "EX", 86400);
            } catch {}
          }

          return resolved;
        } catch (err: any) {
          const status = Number(err?.status || 0);
          const isExplicitNonRetryable =
            status === 400 || status === 401 || status === 403 || status === 404;
          const wrapped: Error & { status?: number } =
            err instanceof Error ? err : new Error(String(err || "Bank resolution error"));
          if (!wrapped.status) {
            wrapped.status = 502;
          }
          lastError = wrapped;

          if (!isExplicitNonRetryable && attempt < maxAttempts) {
            console.warn(
              `⚠️ Kora resolveAccount transient error (attempt ${attempt}/${maxAttempts}, bank=${cleanBankCode}): ${wrapped.message}`
            );
            await new Promise((r) => setTimeout(r, this.retryDelayWithJitter(450)));
            continue;
          }
          throw wrapped;
        }
      }

      throw lastError || new Error("Could not resolve bank account details on Kora.");
    })();

    this.inFlightResolveMap.set(resolveCacheKey, task);
    try {
      return await task;
    } finally {
      if (this.inFlightResolveMap.get(resolveCacheKey) === task) {
        this.inFlightResolveMap.delete(resolveCacheKey);
      }
    }
  }

  private static parseRetryAfterMs(response: Response): number | undefined {
    const raw = response?.headers?.get?.("retry-after");
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const asSeconds = Number(trimmed);
    if (Number.isFinite(asSeconds) && asSeconds >= 0) {
      return Math.min(Math.round(asSeconds * 1000), 10 * 60 * 1000);
    }
    const asDateMs = Date.parse(trimmed);
    if (Number.isFinite(asDateMs)) {
      const delta = asDateMs - Date.now();
      return delta > 0 ? Math.min(delta, 10 * 60 * 1000) : 0;
    }
    return undefined;
  }

  private static attachHttpErrorMeta(
    err: Error & { status?: number; retryAfterMs?: number },
    response: Response
  ): Error & { status?: number; retryAfterMs?: number } {
    err.status = response.status;
    const retryAfterMs = this.parseRetryAfterMs(response);
    if (retryAfterMs !== undefined) {
      err.retryAfterMs = retryAfterMs;
    }
    return err;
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
      throw this.attachHttpErrorMeta(
        new Error(result.message || "Failed to fetch balances from Kora"),
        response
      );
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

  private static setL1ResolveCache(key: string, value: KoraResolveAccountResponse): void {
    const now = Date.now();
    if (this.l1ResolveCache.has(key)) {
      this.l1ResolveCache.delete(key);
    } else if (this.l1ResolveCache.size >= this.L1_RESOLVE_MAX) {
      let scanned = 0;
      for (const [k, entry] of this.l1ResolveCache.entries()) {
        if (entry.expiresAt <= now) this.l1ResolveCache.delete(k);
        scanned += 1;
        if (this.l1ResolveCache.size < this.L1_RESOLVE_MAX || scanned >= 4) break;
      }
      if (this.l1ResolveCache.size >= this.L1_RESOLVE_MAX) {
        const oldest = this.l1ResolveCache.keys().next().value;
        if (oldest) this.l1ResolveCache.delete(oldest);
      }
    }
    this.l1ResolveCache.set(key, { expiresAt: now + this.L1_RESOLVE_TTL_MS, value });
  }

  /**
   * Helper to invalidate float balance cache (e.g. after payouts or on manual refresh)
   */
  static async invalidateBalanceCache(): Promise<void> {
    this.l1FloatCache = null;
    this.l1FloatAuthFail = null;
    try {
      await redisConnection.del(this.FLOAT_CACHE_KEY);
    } catch {}
  }

  /**
   * Helper to get NGN available balance specifically (L1 15s + Redis 30s; 5m auth backoff on 401/403)
   */
  static async getNairaBalance(bypassCache = false): Promise<number> {
    if (!bypassCache) {
      if (this.l1FloatCache && this.l1FloatCache.expiresAt > Date.now()) {
        return this.l1FloatCache.value;
      }
      if (this.l1FloatAuthFail && this.l1FloatAuthFail.expiresAt > Date.now()) {
        const cachedErr: Error & { status?: number; isAuthBackoff?: boolean } = new Error(
          this.l1FloatAuthFail.message
        );
        cachedErr.status = this.l1FloatAuthFail.status;
        cachedErr.isAuthBackoff = true;
        throw cachedErr;
      }
      try {
        const cached = await redisConnection.get(this.FLOAT_CACHE_KEY);
        if (cached !== null && !isNaN(parseFloat(cached))) {
          const parsed = parseFloat(cached);
          this.l1FloatCache = { expiresAt: Date.now() + this.L1_FLOAT_TTL_MS, value: parsed };
          return parsed;
        }
      } catch {}
    }

    let balances: KoraBalanceItem[];
    try {
      balances = await this.getBalances();
    } catch (err: any) {
      const status = Number(err?.status || 0);
      if (status === 401 || status === 403) {
        this.l1FloatAuthFail = {
          expiresAt: Date.now() + this.L1_FLOAT_AUTH_FAIL_TTL_MS,
          status,
          message: String(err?.message || "Kora balance endpoint unauthorized"),
        };
      }
      throw err;
    }

    this.l1FloatAuthFail = null;
    const ngn = balances.find((b) => b.currency?.toUpperCase() === "NGN");
    const balance = ngn ? ngn.available_balance : 0;

    // Cache briefly (L1 15s, Redis 30s) to avoid hammering external Kora API on every withdrawal
    this.l1FloatCache = { expiresAt: Date.now() + this.L1_FLOAT_TTL_MS, value: balance };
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
      throw this.attachHttpErrorMeta(
        new Error(result.message || "Failed to initiate payout on Kora"),
        response
      );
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
      throw this.attachHttpErrorMeta(
        new Error(result.message || "Failed to initiate bulk payout on Kora"),
        response
      );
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
      throw this.attachHttpErrorMeta(new Error(msg), response);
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
