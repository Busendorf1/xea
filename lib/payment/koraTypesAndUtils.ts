// lib/payment/koraTypesAndUtils.ts

export interface KoraBank {
  name: string;
  code: string;
  slug?: string;
  country?: string;
}

export interface KoraResolveAccountResponse {
  account_number: string;
  account_name: string;
  bank_name?: string;
  bank_code?: string;
}

export interface KoraBalanceItem {
  currency: string;
  available_balance: number;
  pending_balance: number;
}

export interface KoraSinglePayoutParams {
  reference: string;
  amount: number; // in Naira (not kobo)
  bankCode: string;
  accountNumber: string;
  accountName?: string;
  customerEmail: string;
  narration?: string;
}

export interface KoraBulkPayoutItem {
  reference: string;
  amount: number; // in Naira
  bankCode: string;
  accountNumber: string;
  accountName?: string;
  customerEmail: string;
  narration?: string;
}

export interface KoraBulkPayoutParams {
  batchReference: string;
  merchantBearsCost?: boolean;
  description?: string;
  payouts: KoraBulkPayoutItem[];
}

export const KORA_FALLBACK_NG_BANKS: KoraBank[] = [
  { name: "Access Bank", code: "044" },
  { name: "Carbon", code: "565" },
  { name: "Citibank Nigeria", code: "023" },
  { name: "Ecobank Nigeria", code: "050" },
  { name: "FairMoney Microfinance Bank", code: "51318" },
  { name: "Fidelity Bank", code: "070" },
  { name: "First Bank of Nigeria", code: "011" },
  { name: "First City Monument Bank (FCMB)", code: "214" },
  { name: "Globus Bank", code: "00103" },
  { name: "Guaranty Trust Bank (GTBank)", code: "058" },
  { name: "Heritage Bank", code: "030" },
  { name: "Jaiz Bank", code: "301" },
  { name: "Keystone Bank", code: "082" },
  { name: "Kuda Bank", code: "50211" },
  { name: "Lotus Bank", code: "303" },
  { name: "Moniepoint MFB", code: "50515" },
  { name: "Opay (Paycom)", code: "999992" },
  { name: "Palmpay", code: "999991" },
  { name: "Parallex Bank", code: "104" },
  { name: "Polaris Bank", code: "076" },
  { name: "PremiumTrust Bank", code: "105" },
  { name: "Providus Bank", code: "101" },
  { name: "Rubies Microfinance Bank", code: "125" },
  { name: "Sparkle Microfinance Bank", code: "51310" },
  { name: "Stanbic IBTC Bank", code: "221" },
  { name: "Standard Chartered Bank", code: "068" },
  { name: "Sterling Bank", code: "232" },
  { name: "SunTrust Bank", code: "100" },
  { name: "Taj Bank", code: "302" },
  { name: "Titan Trust Bank", code: "102" },
  { name: "Union Bank of Nigeria", code: "032" },
  { name: "United Bank for Africa (UBA)", code: "033" },
  { name: "Unity Bank", code: "215" },
  { name: "VFD Microfinance Bank", code: "566" },
  { name: "Wema Bank", code: "035" },
  { name: "Zenith Bank", code: "057" },
];

function readConfiguredKoraSecret(): string {
  return (
    process.env.KORA_SECRET_KEY ||
    process.env.KORAPAY_SECRET_KEY ||
    process.env.KORA_SECRET ||
    ""
  ).trim();
}

export function hasLiveKoraKey(): boolean {
  const key = readConfiguredKoraSecret();
  return Boolean(key && !key.startsWith("sk_test_mock") && !key.startsWith("pk_"));
}

export function getKoraPublicKey(): string {
  const key = (
    process.env.KORA_PUBLIC_KEY ||
    process.env.KORAPAY_PUBLIC_KEY ||
    process.env.KORA_LIVE_PUBLIC_KEY ||
    process.env.NEXT_PUBLIC_KORA_PUBLIC_KEY ||
    ""
  ).trim();
  if (!key || key.startsWith("sk_")) {
    return "";
  }
  return key;
}

export function getKoraBaseUrl(): string {
  return process.env.KORA_BASE_URL || "https://api.korapay.com/merchant/api/v1";
}

export function getKoraSecretKey(): string {
  const key = readConfiguredKoraSecret();
  if (key.startsWith("pk_")) {
    throw new Error(
      "KORA_SECRET_KEY is configured with a Kora public key (pk_*). Set KORA_SECRET_KEY to your sk_* secret key."
    );
  }
  if (!key) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Kora gateway key is not configured.");
    }
    return "sk_test_mock_kora_1234567890";
  }
  return key;
}

export function isKoraMockMode(): boolean {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  const key = getKoraSecretKey();
  return key.startsWith("sk_test_mock");
}

/**
 * Validates that a Kora checkout URL is structurally safe and non-empty without
 * issuing an extra GET `/session/KPY-...` request (which can consume/invalidate
 * single-use checkout session tokens on Kora).
 */
export async function verifyKoraCheckoutSessionUsable(checkoutUrl: string): Promise<boolean> {
  if (!checkoutUrl || typeof checkoutUrl !== "string") return false;
  try {
    const parsed = new URL(checkoutUrl.trim());
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "https:" && protocol !== "http:") return false;
    return Boolean(parsed.hostname && parsed.pathname && parsed.pathname !== "/");
  } catch {
    return false;
  }
}

export function normalizeKoraReference(rawRef?: string | null): string | null {
  if (!rawRef || typeof rawRef !== "string") return null;
  const clean = rawRef.trim().replace(/[^A-Za-z0-9_-]/g, "");
  if (clean.length < 6 || clean.length > 50) return null;
  return clean;
}

export function appendPaymentRefToRedirectUrl(
  rawUrl: string,
  reference: string,
  paymentType?: string | null
): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || !reference) return trimmed;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = hasScheme ? new URL(trimmed) : new URL(trimmed, "https://paayh.com");
    if (!parsed.searchParams.get("payment_ref")) {
      parsed.searchParams.set("payment_ref", reference);
    }
    if (paymentType && !parsed.searchParams.get("payment_type")) {
      parsed.searchParams.set("payment_type", String(paymentType));
    }
    return hasScheme ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = trimmed.includes("?") ? "&" : "?";
    return `${trimmed}${sep}payment_ref=${encodeURIComponent(reference)}`;
  }
}
