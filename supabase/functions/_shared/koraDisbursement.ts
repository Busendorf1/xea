import { calculateTransferFee, getKoraPublicKey, getKoraSecretKey, type BankItem, type GatewayName, type PayoutResult } from "./payoutProvider.ts";

const koraEncoder = new TextEncoder();
const EDGE_PROXY_FAIL_THRESHOLD = 3;
const EDGE_PROXY_OPEN_MS = 60_000;
const EDGE_RESOLVE_PROXY_TIMEOUT_MS = 4_000;
let cachedKoraProxyUrl = "";
let cachedKoraProxyClient: unknown = null;
let edgeProxyConsecutiveFailures = 0;
let edgeProxyOpenUntil = 0;

function recordEdgeProxyFailure(proxyUrl: string): void {
  if (proxyUrl && proxyUrl !== cachedKoraProxyUrl) {
    cachedKoraProxyUrl = proxyUrl;
    cachedKoraProxyClient = null;
    edgeProxyConsecutiveFailures = 0;
    edgeProxyOpenUntil = 0;
  }
  edgeProxyConsecutiveFailures += 1;
  if (edgeProxyConsecutiveFailures >= EDGE_PROXY_FAIL_THRESHOLD) {
    edgeProxyOpenUntil = Date.now() + EDGE_PROXY_OPEN_MS;
    console.warn(
      `⚠️ Edge Kora proxy circuit breaker open for ${EDGE_PROXY_OPEN_MS / 1000}s after ${edgeProxyConsecutiveFailures} consecutive failures; routing read-only lookups directly.`,
    );
  }
}

function recordEdgeProxySuccess(): void {
  edgeProxyConsecutiveFailures = 0;
  edgeProxyOpenUntil = 0;
}

export function normalizeNigerianAccountNumberEdge(accountNumber: unknown): string {
  const cleanDigits = String(accountNumber || "").replace(/\D/g, "");
  return cleanDigits.length === 11 && /^0[789][01]\d{8}$/.test(cleanDigits)
    ? cleanDigits.slice(1)
    : cleanDigits.length === 13 && /^234[789][01]\d{8}$/.test(cleanDigits)
    ? cleanDigits.slice(3)
    : cleanDigits;
}

function isValidHttpProxyUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function getConfiguredKoraProxyUrl(secretKey: string): string {
  if (!secretKey.startsWith("sk_live_")) return "";
  return (
    Deno.env.get("KORA_PROXY_URL") ||
    Deno.env.get("FIXIE_URL") ||
    ""
  ).trim();
}

function getKoraProxyFetchOptions(
  secretKey: string,
  options: { allowDirectFallback?: boolean } = {},
): Record<string, unknown> {
  const proxyUrl = getConfiguredKoraProxyUrl(secretKey);
  if (!proxyUrl) return {};
  if (!isValidHttpProxyUrl(proxyUrl)) {
    if (options.allowDirectFallback) {
      recordEdgeProxyFailure(proxyUrl);
      console.warn(
        "⚠️ Edge Kora proxy URL is invalid (must be http: or https:); routing read-only lookup directly.",
      );
      return {};
    }
    throw new Error("Kora proxy URL is invalid (must be an http: or https: URL).");
  }
  if (
    options.allowDirectFallback &&
    proxyUrl === cachedKoraProxyUrl &&
    edgeProxyOpenUntil > Date.now()
  ) {
    return {};
  }
  try {
    if (cachedKoraProxyUrl === proxyUrl && cachedKoraProxyClient) {
      return { client: cachedKoraProxyClient };
    }
    const createClient = (
      Deno as unknown as {
        createHttpClient?: (opts: { proxy: { url: string } }) => unknown;
      }
    ).createHttpClient;
    if (typeof createClient === "function") {
      cachedKoraProxyClient = createClient({ proxy: { url: proxyUrl } });
      cachedKoraProxyUrl = proxyUrl;
      edgeProxyConsecutiveFailures = 0;
      edgeProxyOpenUntil = 0;
      return { client: cachedKoraProxyClient };
    }
    if (!options.allowDirectFallback) {
      throw new Error("HTTP proxy client (Deno.createHttpClient) is unavailable for live disbursement.");
    }
  } catch (err) {
    if (options.allowDirectFallback) {
      recordEdgeProxyFailure(proxyUrl);
      console.warn(
        `⚠️ Edge Kora proxy client error; falling back to direct fetch: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {};
    }
    // Fail closed during live disbursements — never bypass Fixie static-IP proxy
    throw err;
  }
  return {};
}

function retryDelayWithJitter(baseMs = 450): number {
  return Math.round(baseMs * (0.75 + Math.random() * 0.5));
}

export type KoraEncryptionFormat = "iv_cipher_tag" | "iv_tag_cipher";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isKoraDisburseEncryptionEnabledEdge(): boolean {
  return (Deno.env.get("KORA_ENCRYPT_DISBURSE") || "").trim().toLowerCase() === "true";
}

function getKoraEncryptionKeyBytes(): Uint8Array {
  const rawKey = (Deno.env.get("KORA_ENCRYPTION_KEY") || "").trim();
  if (!rawKey) {
    throw new Error("KORA_ENCRYPTION_KEY is missing.");
  }
  if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    return hexToBytes(rawKey);
  }
  const utf8Bytes = koraEncoder.encode(rawKey);
  if (utf8Bytes.byteLength === 32) {
    return utf8Bytes;
  }
  throw new Error("KORA_ENCRYPTION_KEY must be a 32-byte UTF-8 string or 64-char hex string.");
}

function getKoraEncryptionFormat(): KoraEncryptionFormat {
  const rawFormat = (Deno.env.get("KORA_ENCRYPTION_FORMAT") || "").trim().toLowerCase();
  if (!rawFormat || rawFormat === "iv_cipher_tag") return "iv_cipher_tag";
  if (rawFormat === "iv_tag_cipher") return "iv_tag_cipher";
  throw new Error("KORA_ENCRYPTION_FORMAT must be 'iv_cipher_tag' or 'iv_tag_cipher'.");
}

export async function encryptKoraPayloadEdge(
  payload: Record<string, unknown>,
): Promise<{ encrypted_data: string }> {
  const keyBytes = getKoraEncryptionKeyBytes();
  const format = getKoraEncryptionFormat();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const plaintext = koraEncoder.encode(JSON.stringify(payload));
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, tagLength: 128 },
    cryptoKey,
    plaintext,
  );
  const fullBytes = new Uint8Array(encryptedBuf);
  const cipherBytes = fullBytes.slice(0, fullBytes.length - 16);
  const authTagBytes = fullBytes.slice(fullBytes.length - 16);

  const encryptedData =
    format === "iv_tag_cipher"
      ? `${bytesToHex(iv)}:${bytesToHex(authTagBytes)}:${bytesToHex(cipherBytes)}`
      : `${bytesToHex(iv)}:${bytesToHex(cipherBytes)}:${bytesToHex(authTagBytes)}`;

  return { encrypted_data: encryptedData };
}

const BANKS_CACHE_TTL_MS = 60 * 60 * 1000;
const BANKS_FALLBACK_TTL_MS = 30 * 1000;
let edgeBanksCache: { expiresAt: number; banks: BankItem[] } | null = null;
let edgeBanksFallbackUntil = 0;
let inFlightBanksPromise: Promise<{
  success: boolean;
  provider: GatewayName;
  banks: BankItem[];
  isFallback?: boolean;
  error?: string;
}> | null = null;

export async function listBanksWithProvider(): Promise<{
  success: boolean;
  provider: GatewayName;
  banks: BankItem[];
  isFallback?: boolean;
  error?: string;
}> {
  const publicKey = getKoraPublicKey();
  const koraKey = publicKey || getKoraSecretKey();
  if (!koraKey) {
    console.warn("⚠️ Edge Kora listBanks: No Kora public/secret key configured.");
    return { success: false, provider: "kora", banks: [], error: "Payment gateway is not configured." };
  }

  const now = Date.now();
  if (edgeBanksCache && edgeBanksCache.expiresAt > now && edgeBanksCache.banks.length > 0) {
    return { success: true, provider: "kora", banks: edgeBanksCache.banks, isFallback: false };
  }
  if (edgeBanksFallbackUntil > now) {
    return { success: false, provider: "kora", banks: [], isFallback: true, error: "Bank list temporarily unavailable." };
  }
  if (inFlightBanksPromise) {
    return inFlightBanksPromise;
  }

  const task = (async () => {
    try {
      if (!publicKey) {
        console.warn(
          "⚠️ Edge Kora listBanks: KORA_PUBLIC_KEY / NEXT_PUBLIC_KORA_PUBLIC_KEY is missing; /misc/banks requires a pk_* public key.",
        );
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(
        "https://api.korapay.com/merchant/api/v1/misc/banks?countryCode=NG",
        {
          headers: { Authorization: `Bearer ${koraKey}`, "Content-Type": "application/json" },
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);

      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.status && Array.isArray(data.data)) {
        const banks = data.data
          .map((b: Record<string, unknown>) => ({
            name: String(b.name || "").trim(),
            code: String(b.code || "").trim(),
          }))
          .filter((b: BankItem) => Boolean(b.name && b.code))
          .sort((a: BankItem, b: BankItem) => a.name.localeCompare(b.name));
        if (banks.length > 0) {
          edgeBanksCache = { expiresAt: Date.now() + BANKS_CACHE_TTL_MS, banks };
          edgeBanksFallbackUntil = 0;
          return { success: true, provider: "kora" as GatewayName, banks, isFallback: false };
        }
      }
      console.warn(
        `⚠️ Edge Kora listBanks failed (status=${res.status}, message=${data?.message || "unknown"})`,
      );
      edgeBanksFallbackUntil = Date.now() + BANKS_FALLBACK_TTL_MS;
      return {
        success: false,
        provider: "kora" as GatewayName,
        banks: [],
        isFallback: true,
        error: data?.message || "Failed to load Nigerian bank list.",
      };
    } catch (err) {
      console.warn(
        `⚠️ Edge Kora listBanks exception: ${err instanceof Error ? err.message : String(err)}`,
      );
      edgeBanksFallbackUntil = Date.now() + BANKS_FALLBACK_TTL_MS;
      return {
        success: false,
        provider: "kora" as GatewayName,
        banks: [],
        isFallback: true,
        error: "Failed to load Nigerian bank list.",
      };
    }
  })();

  inFlightBanksPromise = task;
  try {
    return await task;
  } finally {
    if (inFlightBanksPromise === task) {
      inFlightBanksPromise = null;
    }
  }
}

const RESOLVE_CACHE_TTL_MS = 10 * 60 * 1000;
const RESOLVE_NEG_CACHE_TTL_MS = 5 * 60 * 1000;
const RESOLVE_CACHE_MAX_ENTRIES = 500;
const RESOLVE_NEG_CACHE_MAX_ENTRIES = 1000;
const resolveCache = new Map<
  string,
  { expiresAt: number; account_name: string; account_number: string }
>();
const resolveNegCache = new Map<
  string,
  { expiresAt: number; statusCode: number; error: string }
>();

interface ResolveBankResult {
  success: boolean;
  provider: GatewayName;
  account_name?: string;
  account_number?: string;
  statusCode?: number;
  retryable?: boolean;
  error?: string;
}

const inFlightResolveMap = new Map<string, Promise<ResolveBankResult>>();

function isTerminalEdgeResolveError(status: number, msg: string): boolean {
  if (status !== 400 && status !== 404) return false;
  return !/authorization|unauthorized|whitelist|ip address|timeout|timed out|temporarily|deferred|network|fetch failed/i.test(
    msg,
  );
}

function setEdgeResolveNegCache(key: string, statusCode: number, error: string): void {
  if (resolveNegCache.has(key)) {
    resolveNegCache.delete(key);
  } else if (resolveNegCache.size >= RESOLVE_NEG_CACHE_MAX_ENTRIES) {
    const oldestKey = resolveNegCache.keys().next().value;
    if (oldestKey) resolveNegCache.delete(oldestKey);
  }
  resolveNegCache.set(key, {
    expiresAt: Date.now() + RESOLVE_NEG_CACHE_TTL_MS,
    statusCode,
    error,
  });
}

async function fetchEdgeResolveWithFallback(
  koraKey: string,
  cleanBankCode: string,
  cleanAccount: string,
): Promise<Response> {
  const url = "https://api.korapay.com/merchant/api/v1/misc/banks/resolve";
  const body = JSON.stringify({
    bank: cleanBankCode,
    account: cleanAccount,
    currency: "NGN",
  });
  const headers = {
    Authorization: `Bearer ${koraKey}`,
    "Content-Type": "application/json",
  };
  const doDirect = async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      return await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body,
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  const proxyUrl = getConfiguredKoraProxyUrl(koraKey);
  const proxyOpts = getKoraProxyFetchOptions(koraKey, { allowDirectFallback: true });
  if (!proxyOpts.client) {
    return await doDirect();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EDGE_RESOLVE_PROXY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body,
      ...proxyOpts,
    });
    clearTimeout(timeout);
    if (res.status === 407) {
      recordEdgeProxyFailure(proxyUrl);
      console.warn("⚠️ Edge Kora proxy returned 407; retrying bank resolve directly.");
      return await doDirect();
    }
    recordEdgeProxySuccess();
    return res;
  } catch (proxyErr) {
    clearTimeout(timeout);
    recordEdgeProxyFailure(proxyUrl);
    console.warn(
      `⚠️ Edge Kora proxy resolve failed; retrying directly: ${proxyErr instanceof Error ? proxyErr.message : String(proxyErr)}`,
    );
    return await doDirect();
  }
}

export async function resolveBankAccountWithProvider(
  accountNumber: string,
  bankCode: string,
): Promise<ResolveBankResult> {
  const koraKey = getKoraSecretKey();
  if (!koraKey) {
    return {
      success: false,
      provider: "kora",
      statusCode: 502,
      retryable: true,
      error: "Payment gateway is not configured.",
    };
  }

  const cleanAccount = normalizeNigerianAccountNumberEdge(accountNumber);
  const cleanBankCode = String(bankCode || "").trim();

  if (cleanAccount.length !== 10 || !cleanBankCode) {
    return {
      success: false,
      provider: "kora",
      statusCode: 400,
      retryable: false,
      error: "Valid 10-digit account number and bank code are required.",
    };
  }

  const cacheKey = `${cleanBankCode}:${cleanAccount}`;
  const now = Date.now();
  const cached = resolveCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return {
      success: true,
      provider: "kora",
      account_name: cached.account_name,
      account_number: cached.account_number,
    };
  }
  if (cached) {
    resolveCache.delete(cacheKey);
  }

  const negCached = resolveNegCache.get(cacheKey);
  if (negCached && negCached.expiresAt > now) {
    return {
      success: false,
      provider: "kora",
      statusCode: negCached.statusCode,
      retryable: false,
      error: negCached.error,
    };
  }
  if (negCached) {
    resolveNegCache.delete(cacheKey);
  }

  const inFlight = inFlightResolveMap.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const task = (async (): Promise<ResolveBankResult> => {
    const maxAttempts = 2;
    let lastError = "Could not verify bank account details.";
    let lastStatusCode = 502;
    let lastRetryable = true;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetchEdgeResolveWithFallback(koraKey, cleanBankCode, cleanAccount);
        const data = await res.json().catch(() => ({}));
        const rawName = String(data?.data?.account_name || "").trim();

        if (res.ok && data?.status && rawName && !/enc:v[12]:/i.test(rawName)) {
          const resolvedNum = String(data?.data?.account_number || cleanAccount).trim();
          resolveNegCache.delete(cacheKey);
          if (resolveCache.size >= RESOLVE_CACHE_MAX_ENTRIES) {
            const oldestKey = resolveCache.keys().next().value;
            if (oldestKey) resolveCache.delete(oldestKey);
          }
          resolveCache.set(cacheKey, {
            expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS,
            account_name: rawName,
            account_number: resolvedNum,
          });
          return {
            success: true,
            provider: "kora",
            account_name: rawName,
            account_number: resolvedNum,
          };
        }

        const msg = String(
          data?.message ||
            (res.status === 401 || res.status === 403
              ? "Bank verification gateway authorization failed."
              : "Could not verify bank account details."),
        ).trim();

        const isTerminal = isTerminalEdgeResolveError(res.status, msg);
        const isTransient =
          res.status === 408 || res.status === 429 || res.status >= 500 || (res.ok && !rawName);

        lastError = msg;
        lastStatusCode = isTerminal ? 400 : 502;
        lastRetryable = !isTerminal;

        console.warn(
          `⚠️ Edge Kora resolve failed (attempt ${attempt}/${maxAttempts}, status=${res.status}, bank=${cleanBankCode}): ${msg}`,
        );

        if (isTerminal) {
          setEdgeResolveNegCache(cacheKey, 400, msg);
        }

        if (attempt < maxAttempts && isTransient) {
          await new Promise((r) => setTimeout(r, retryDelayWithJitter(450)));
          continue;
        }

        return {
          success: false,
          provider: "kora",
          statusCode: lastStatusCode,
          retryable: lastRetryable,
          error: msg,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || "Network error");
        lastError = "Bank verification timed out or could not reach the bank. Please try again.";
        lastStatusCode = 502;
        lastRetryable = true;
        console.warn(
          `⚠️ Edge Kora resolve exception (attempt ${attempt}/${maxAttempts}, bank=${cleanBankCode}): ${errMsg}`,
        );
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryDelayWithJitter(450)));
          continue;
        }
      }
    }

    return {
      success: false,
      provider: "kora",
      statusCode: lastStatusCode,
      retryable: lastRetryable,
      error: lastError,
    };
  })();

  inFlightResolveMap.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (inFlightResolveMap.get(cacheKey) === task) {
      inFlightResolveMap.delete(cacheKey);
    }
  }
}

export async function initiatePayoutWithProvider(params: {
  reference: string;
  amount: number;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  customerEmail: string;
  customerName: string;
  narration?: string;
}): Promise<PayoutResult> {
  const koraKey = getKoraSecretKey();
  const fee = calculateTransferFee(params.amount, "kora");
  if (!koraKey) {
    return {
      success: false,
      provider: "kora",
      status: "failed",
      reference: params.reference,
      fee,
      ambiguous: false,
      error: "Payment gateway is not configured.",
    };
  }

  const disbursePayload: Record<string, unknown> = {
    reference: params.reference,
    destination: {
      type: "bank_account",
      amount: params.amount,
      currency: "NGN",
      narration: params.narration || "Paayh Withdrawal",
      bank_account: { bank: params.bankCode, account: params.accountNumber },
      customer: { name: params.customerName || params.accountName, email: params.customerEmail },
    },
  };

  let requestBody: string;
  if (isKoraDisburseEncryptionEnabledEdge()) {
    try {
      const encryptedEnvelope = await encryptKoraPayloadEdge(disbursePayload);
      requestBody = JSON.stringify(encryptedEnvelope);
    } catch {
      // Fail closed before network dispatch when encryption is enabled but key/format is invalid
      return {
        success: false,
        provider: "kora",
        status: "failed",
        reference: params.reference,
        fee,
        ambiguous: false,
        error: "Payment gateway encryption configuration error.",
      };
    }
  } else {
    requestBody = JSON.stringify(disbursePayload);
  }

  let proxyOpts: Record<string, unknown> = {};
  try {
    proxyOpts = getKoraProxyFetchOptions(koraKey, { allowDirectFallback: false });
  } catch (proxyErr) {
    console.error(
      "❌ Edge Kora live disbursement proxy configuration error (failing closed):",
      proxyErr instanceof Error ? proxyErr.message : String(proxyErr),
    );
    return {
      success: false,
      provider: "kora",
      status: "failed",
      reference: params.reference,
      fee,
      ambiguous: false,
      error: "Payment gateway proxy configuration error.",
    };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(
      "https://api.korapay.com/merchant/api/v1/transactions/disburse",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${koraKey}`, "Content-Type": "application/json" },
        signal: controller.signal,
        body: requestBody,
        ...proxyOpts,
      },
    );
    clearTimeout(timeout);

    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status) {
      return {
        success: true,
        provider: "kora",
        status: String(data?.data?.status || "processing"),
        reference: String(data?.data?.reference || params.reference),
        fee,
        ambiguous: false,
      };
    }

    const isAmbiguous = res.status >= 500 || res.status === 408 || res.status === 429;
    return {
      success: false,
      provider: "kora",
      status: isAmbiguous ? "processing" : "failed",
      reference: params.reference,
      fee,
      ambiguous: isAmbiguous,
      error: data?.message || "Kora disbursement failed",
    };
  } catch (e: unknown) {
    return {
      success: false,
      provider: "kora",
      status: "processing",
      reference: params.reference,
      fee,
      ambiguous: true,
      error: e instanceof Error ? e.message : "Kora payout network timeout",
    };
  }
}
