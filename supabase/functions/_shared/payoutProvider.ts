import {
  initiatePayoutWithProvider,
  listBanksWithProvider,
  resolveBankAccountWithProvider,
} from "./koraDisbursement.ts";

export {
  initiatePayoutWithProvider,
  listBanksWithProvider,
  resolveBankAccountWithProvider,
};
export const listBanks = listBanksWithProvider;
export const resolveBankAccount = resolveBankAccountWithProvider;
export const initiatePayout = initiatePayoutWithProvider;

export type GatewayName = "kora";

export interface BankItem {
  name: string;
  code: string;
}

export interface InitializePaymentParams {
  email: string;
  amount: number;
  reference: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
  channels?: string[];
  customerName?: string;
}

export interface InitializePaymentResult {
  success: boolean;
  provider: GatewayName;
  authorization_url?: string;
  checkout_url?: string;
  reference: string;
  access_code?: string;
  error?: string;
}

export interface VerifyPaymentResult {
  success: boolean;
  provider: GatewayName;
  status: string;
  amountPaid: number;
  currency: string;
  reference: string;
  customerEmail?: string;
  error?: string;
}

export interface PayoutResult {
  success: boolean;
  provider: GatewayName;
  status: string;
  reference: string;
  transferCode?: string;
  fee: number;
  ambiguous?: boolean;
  error?: string;
}

export function getKoraSecretKey(): string {
  const key = (
    Deno.env.get("KORAPAY_SECRET_KEY") ||
    Deno.env.get("KORA_SECRET_KEY") ||
    ""
  ).trim();
  if (key.startsWith("pk_")) {
    console.error("❌ KORA_SECRET_KEY is configured with a public key (pk_*); expected sk_*.");
    return "";
  }
  return key;
}

export function getKoraPublicKey(): string {
  const key = (
    Deno.env.get("KORA_PUBLIC_KEY") ||
    Deno.env.get("KORAPAY_PUBLIC_KEY") ||
    Deno.env.get("NEXT_PUBLIC_KORA_PUBLIC_KEY") ||
    ""
  ).trim();
  if (!key || key.startsWith("sk_")) {
    return "";
  }
  return key;
}

export function getActiveGateway(): GatewayName {
  return "kora";
}

/**
 * Kora transfer fee schedule:
 * - KORA_TRANSFER_FEE env if valid, else <= 5,000 -> 15; <= 50,000 -> 25; > 50,000 -> 35
 */
export function calculateTransferFee(
  amountNaira: number,
  _provider: GatewayName = "kora",
): number {
  const amt = Math.max(0, Number(amountNaira) || 0);
  const envFee = Number(Deno.env.get("KORA_TRANSFER_FEE") || "");
  if (Number.isFinite(envFee) && envFee >= 0 && Deno.env.get("KORA_TRANSFER_FEE")) {
    return Math.round(envFee * 100) / 100;
  }
  if (amt <= 5000) return 15;
  if (amt <= 50000) return 25;
  return 35;
}

export function calculateGatewayCharge(amountNaira: number): {
  baseAmount: number;
  fee: number;
  totalCharge: number;
} {
  const baseAmount = Math.round(Math.max(0, Number(amountNaira) || 0) * 100) / 100;
  if (baseAmount <= 0) {
    return { baseAmount: 0, fee: 0, totalCharge: 0 };
  }
  const rawFee = Math.min(2000, Math.round(baseAmount * 0.015 * 100) / 100);
  return {
    baseAmount,
    fee: rawFee,
    totalCharge: Math.round((baseAmount + rawFee) * 100) / 100,
  };
}

function bridgeEdgeCallbackUrl(callbackUrl?: string): string {
  const raw = String(callbackUrl || "").trim();
  if (!raw) return "https://paayh.com/logged-in";
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return raw;
  }
  const baseCallback = (Deno.env.get("APP_BASE_URL") || "https://paayh.com").replace(/\/+$/, "");
  if (raw.startsWith("/")) {
    return `${baseCallback}${raw}`;
  }
  const qIndex = raw.indexOf("?");
  const baseScheme = qIndex === -1 ? raw : raw.slice(0, qIndex);
  const url = new URL(`${baseCallback}/api/payments/mobile-callback`);
  url.searchParams.set("redirect", baseScheme);
  if (qIndex !== -1) {
    const extra = new URLSearchParams(raw.slice(qIndex + 1));
    extra.forEach((v, k) => {
      if (k !== "redirect") url.searchParams.set(k, v);
    });
  }
  return url.toString();
}

function sanitizeKoraMetadata(
  email: string,
  metadata?: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const clean: Record<string, string | number | boolean> = {
    type: String(metadata?.type || "campaign").slice(0, 50),
    user_email: String(metadata?.user_email || email).slice(0, 50),
  };
  if (!metadata) return clean;
  for (const [key, val] of Object.entries(metadata)) {
    if (key === "type" || key === "user_email" || val === null || val === undefined) continue;
    if (typeof val === "number" && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === "boolean") {
      clean[key] = val;
    } else if (typeof val === "string" && val.trim() !== "") {
      clean[key] = val.slice(0, 50);
    }
  }
  return clean;
}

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

function appendPaymentRefEdge(url: string, reference: string, payType?: unknown): string {
  const trimmed = String(url || "").trim();
  if (!trimmed || !reference) return trimmed;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = hasScheme ? new URL(trimmed) : new URL(trimmed, "https://paayh.com");
    if (!parsed.searchParams.get("payment_ref")) {
      parsed.searchParams.set("payment_ref", reference);
    }
    if (typeof payType === "string" && payType.trim() && !parsed.searchParams.get("payment_type")) {
      parsed.searchParams.set("payment_type", payType.trim());
    }
    return hasScheme ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = trimmed.includes("?") ? "&" : "?";
    return `${trimmed}${sep}payment_ref=${encodeURIComponent(reference)}`;
  }
}

export async function initializePayment(
  params: InitializePaymentParams,
): Promise<InitializePaymentResult> {
  const secret = getKoraSecretKey();
  if (!secret) {
    return {
      success: false,
      provider: "kora",
      reference: params.reference,
      error: "Payment gateway is not configured.",
    };
  }

  const normalizedAmount = Math.round(Number(params.amount) * 100) / 100;
  const resolvedCallback = bridgeEdgeCallbackUrl(
    appendPaymentRefEdge(params.callbackUrl, params.reference, params.metadata?.type),
  );
  const koraMeta = sanitizeKoraMetadata(params.email, params.metadata);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    const res = await fetch("https://api.korapay.com/merchant/api/v1/charges/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        amount: normalizedAmount,
        redirect_url: resolvedCallback,
        notification_url:
          Deno.env.get("KORA_WEBHOOK_URL") ||
          "https://paayh.com/api/payments/kora-webhook",
        currency: "NGN",
        reference: params.reference,
        narration: String(params.metadata?.type || "XEA Campaign Payment").slice(0, 100),
        merchant_bears_cost: true,
        ...(params.channels && params.channels.length > 0
          ? { channels: params.channels, default_channel: params.channels[0] }
          : {}),
        customer: {
          email: params.email.toLowerCase().trim(),
          name: (params.customerName || params.email.split("@")[0] || "XEA User").slice(0, 60),
        },
        metadata: koraMeta,
      }),
    });
    clearTimeout(timeout);

    const data = await res.json().catch(() => ({}));
    const rawCheckoutUrl =
      data?.data?.checkout_url || data?.data?.authorization_url || data?.data?.url;
    if (res.ok && data?.status && rawCheckoutUrl) {
      const usable = await verifyKoraCheckoutSessionUsable(String(rawCheckoutUrl));
      if (usable) {
        return {
          success: true,
          provider: "kora",
          authorization_url: String(rawCheckoutUrl),
          checkout_url: String(rawCheckoutUrl),
          reference: data.data.reference || params.reference,
        };
      }
      return {
        success: false,
        provider: "kora",
        reference: params.reference,
        error: "Korapay checkout session unavailable.",
      };
    }

    return {
      success: false,
      provider: "kora",
      reference: params.reference,
      error: data?.message || "Kora initialization failed",
    };
  } catch (e: unknown) {
    return {
      success: false,
      provider: "kora",
      reference: params.reference,
      error: e instanceof Error ? e.message : "Kora request failed",
    };
  }
}

export async function verifyPaymentWithProvider(
  reference: string,
  _preferredProvider?: GatewayName,
): Promise<VerifyPaymentResult> {
  const cleanRef = String(reference || "").trim();
  const secret = getKoraSecretKey();
  if (!secret) {
    return {
      success: false,
      provider: "kora",
      status: "failed",
      amountPaid: 0,
      currency: "NGN",
      reference: cleanRef,
      error: "Payment gateway is not configured.",
    };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(
      `https://api.korapay.com/merchant/api/v1/charges/${encodeURIComponent(cleanRef)}`,
      {
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      },
    );
    clearTimeout(timeout);

    const data = await res.json().catch(() => ({}));
    const koraStatus = String(data?.data?.status || "").toLowerCase().trim();
    if (res.ok && data?.status && (koraStatus === "success" || koraStatus === "successful")) {
      return {
        success: true,
        provider: "kora",
        status: "success",
        amountPaid: Number(data.data.amount ?? data.data.amount_paid ?? 0),
        currency: String(data.data.currency || "NGN").toUpperCase(),
        reference: String(data.data.reference || cleanRef),
        customerEmail: data.data.customer?.email
          ? String(data.data.customer.email).toLowerCase().trim()
          : undefined,
      };
    }

    const errLower = String(data?.message || "").toLowerCase();
    const mappedStatus =
      res.status === 404 || errLower.includes("not found") || koraStatus === "pending" || koraStatus === "processing"
        ? "pending"
        : "failed";
    return {
      success: false,
      provider: "kora",
      status: mappedStatus,
      amountPaid: 0,
      currency: "NGN",
      reference: cleanRef,
      error: data?.message || `Kora status: ${koraStatus || "unknown"}`,
    };
  } catch (e: unknown) {
    return {
      success: false,
      provider: "kora",
      status: "pending",
      amountPaid: 0,
      currency: "NGN",
      reference: cleanRef,
      error: e instanceof Error ? e.message : "Kora verify failed",
    };
  }
}
