import { calculateTransferFee, getKoraPublicKey, getKoraSecretKey, type BankItem, type GatewayName, type PayoutResult } from "./payoutProvider.ts";

const koraEncoder = new TextEncoder();
let cachedKoraProxyUrl = "";
let cachedKoraProxyClient: unknown = null;

function getKoraProxyFetchOptions(secretKey: string): Record<string, unknown> {
  if (!secretKey.startsWith("sk_live_")) return {};
  const proxyUrl = (
    Deno.env.get("KORA_PROXY_URL") ||
    Deno.env.get("FIXIE_URL") ||
    ""
  ).trim();
  if (!proxyUrl) return {};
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
      return { client: cachedKoraProxyClient };
    }
  } catch {
    // Fall back to direct fetch if runtime disallows createHttpClient
  }
  return {};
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

export async function listBanksWithProvider(): Promise<{
  success: boolean;
  provider: GatewayName;
  banks: BankItem[];
  error?: string;
}> {
  const koraKey = getKoraPublicKey() || getKoraSecretKey();
  if (!koraKey) {
    return { success: false, provider: "kora", banks: [], error: "Payment gateway is not configured." };
  }

  try {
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
      return {
        success: true,
        provider: "kora",
        banks: data.data
          .map((b: Record<string, unknown>) => ({
            name: String(b.name || ""),
            code: String(b.code || ""),
          }))
          .sort((a: BankItem, b: BankItem) => a.name.localeCompare(b.name)),
      };
    }
    return { success: false, provider: "kora", banks: [], error: data?.message || "Failed to load Nigerian bank list." };
  } catch {
    return { success: false, provider: "kora", banks: [], error: "Failed to load Nigerian bank list." };
  }
}

const RESOLVE_CACHE_TTL_MS = 10 * 60 * 1000;
const RESOLVE_CACHE_MAX_ENTRIES = 500;
const resolveCache = new Map<
  string,
  { expiresAt: number; account_name: string; account_number: string }
>();

export async function resolveBankAccountWithProvider(
  accountNumber: string,
  bankCode: string,
): Promise<{
  success: boolean;
  provider: GatewayName;
  account_name?: string;
  account_number?: string;
  statusCode?: number;
  retryable?: boolean;
  error?: string;
}> {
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

  const cleanDigits = String(accountNumber || "").replace(/\D/g, "");
  const cleanAccount =
    cleanDigits.length === 11 && /^0[789][01]\d{8}$/.test(cleanDigits)
      ? cleanDigits.slice(1)
      : cleanDigits.length === 13 && /^234[789][01]\d{8}$/.test(cleanDigits)
      ? cleanDigits.slice(3)
      : cleanDigits;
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
  const cached = resolveCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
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

  const maxAttempts = 2;
  let lastError = "Could not verify bank account details.";
  let lastStatusCode = 502;
  let lastRetryable = true;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(
        "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${koraKey}`,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            bank: cleanBankCode,
            account: cleanAccount,
            currency: "NGN",
          }),
          ...getKoraProxyFetchOptions(koraKey),
        },
      );
      clearTimeout(timeout);

      const data = await res.json().catch(() => ({}));
      const rawName = String(data?.data?.account_name || "").trim();

      if (res.ok && data?.status && rawName && !/enc:v[12]:/i.test(rawName)) {
        const resolvedNum = String(data?.data?.account_number || cleanAccount).trim();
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

      const isTerminal =
        (res.status === 400 || res.status === 404) &&
        !/authorization|unauthorized|whitelist|ip address|timeout|temporarily/i.test(msg);
      const isTransient =
        res.status === 408 || res.status === 429 || res.status >= 500 || (res.ok && !rawName);

      lastError = msg;
      lastStatusCode = isTerminal ? 400 : 502;
      lastRetryable = !isTerminal;

      console.warn(
        `⚠️ Edge Kora resolve failed (attempt ${attempt}/${maxAttempts}, status=${res.status}, bank=${cleanBankCode}): ${msg}`,
      );

      if (attempt < maxAttempts && isTransient) {
        await new Promise((r) => setTimeout(r, 450));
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
      clearTimeout(timeout);
      const errMsg = err instanceof Error ? err.message : String(err || "Network error");
      lastError = "Bank verification timed out or could not reach the bank. Please try again.";
      lastStatusCode = 502;
      lastRetryable = true;
      console.warn(
        `⚠️ Edge Kora resolve exception (attempt ${attempt}/${maxAttempts}, bank=${cleanBankCode}): ${errMsg}`,
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 450));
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
        ...getKoraProxyFetchOptions(koraKey),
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
