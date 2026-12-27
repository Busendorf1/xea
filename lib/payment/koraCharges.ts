// lib/payment/koraCharges.ts
import { bridgeMobilePaymentCallbackUrl, resolvePublicPaymentOrigin } from "./paymentLookup";
import { koraFetch } from "./koraFetch";
import {
  appendPaymentRefToRedirectUrl,
  formatKoraNarration,
  getKoraBaseUrl,
  getKoraSecretKey,
  isKoraMockMode,
  normalizeKoraReference,
  verifyKoraCheckoutSessionUsable,
} from "./koraTypesAndUtils";

/**
 * Verify an inbound checkout charge on Kora (for Ads & Highlights)
 */
export async function verifyKoraCharge(reference: string): Promise<{
  status: string;
  reference: string;
  amount: number;
  currency: string;
  metadata?: Record<string, unknown>;
}> {
  if (isKoraMockMode()) {
    return {
      status: "success",
      reference,
      amount: 1000,
      currency: "NGN",
    };
  }

  const cleanRef = String(reference || "").trim();
  if (!cleanRef || /[\/\\]|\.\./.test(cleanRef)) {
    throw new Error("Invalid Kora charge reference format");
  }

  const response = await koraFetch(
    `${getKoraBaseUrl()}/charges/${encodeURIComponent(cleanRef)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${getKoraSecretKey()}`,
        "Content-Type": "application/json",
      },
    },
    8_000
  );

  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.status) {
    const errMsg = String(result?.message || "").toLowerCase();
    if (response.status === 404 || errMsg.includes("not found")) {
      return {
        status: "not_found",
        reference,
        amount: 0,
        currency: "",
      };
    }
    throw new Error(result.message || "Failed to verify charge on Kora");
  }

  const data = result.data || {};
  const normalizedStatus = String(data.status || "").toLowerCase().trim() || "pending";
  return {
    status: normalizedStatus,
    reference: data.reference || reference,
    amount: parseFloat(String(data.amount ?? data.amount_paid ?? 0)),
    currency: String(data.currency || "").toUpperCase().trim(),
    metadata: data.metadata,
  };
}

/**
 * Initialize an inbound checkout charge on Kora (for Ads & Highlights)
 */
export async function initializeKoraCharge(
  email: string,
  amountInNaira: number,
  redirectUrl: string,
  metadata: Record<string, unknown> = {},
  narration: string = "Paayh Campaign Payment",
  channels?: string[],
  providedReference?: string
): Promise<{ checkout_url: string; reference: string }> {
  const normalizedAmount = Math.round(Number(amountInNaira) * 100) / 100;
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    throw new Error("Payment amount must be greater than zero.");
  }

  const reference =
    normalizeKoraReference(providedReference) ||
    `kora_pay_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const redirectWithRef = appendPaymentRefToRedirectUrl(
    redirectUrl,
    reference,
    typeof metadata?.type === "string" ? metadata.type : null
  );
  const safeRedirectUrl = bridgeMobilePaymentCallbackUrl(redirectWithRef);

  if (isKoraMockMode()) {
    console.log(`⚠️ Kora MOCK mode: Initializing mock checkout charge ref=${reference}`);
    const url = new URL(safeRedirectUrl);
    url.searchParams.set("reference", reference);
    url.searchParams.set("status", "success");
    return {
      checkout_url: url.toString(),
      reference,
    };
  }

  // Kora's metadata schema strictly requires primitive types (string, number, boolean),
  // rejects null/nested objects, and limits string length to <= 50 characters.
  // The complete campaign metadata is already preserved in Supabase payments table.
  const cleanMetadata: Record<string, string | number | boolean> = {
    type: String(metadata?.type || "campaign").slice(0, 50),
    user_email: String(metadata?.user_email || email).slice(0, 50),
  };

  if (typeof metadata?.campaign_days === "number") {
    cleanMetadata.campaign_days = metadata.campaign_days;
  }
  if (typeof metadata?.ad_id === "string" && metadata.ad_id) {
    cleanMetadata.ad_id = metadata.ad_id.slice(0, 50);
  }
  if (typeof metadata?.highlight_id === "string" && metadata.highlight_id) {
    cleanMetadata.highlight_id = metadata.highlight_id.slice(0, 50);
  }
  if (typeof metadata?.boost_reference === "string" && metadata.boost_reference) {
    cleanMetadata.boost_reference = metadata.boost_reference.slice(0, 50);
  }

  const customerName =
    String((metadata?.name as string) || email.split("@")[0] || "Paayh Customer").trim() ||
    "Paayh Customer";
  const publicBaseUrl = resolvePublicPaymentOrigin(process.env.NEXT_PUBLIC_BASE_URL);
  const isCustomScheme =
    redirectUrl && !redirectUrl.startsWith("http://") && !redirectUrl.startsWith("https://");

  const buildPayload = (targetRedirectUrl: string) => ({
    amount: normalizedAmount,
    currency: "NGN",
    reference,
    narration: formatKoraNarration(narration, "Paayh Payment"),
    redirect_url: targetRedirectUrl,
    notification_url: `${publicBaseUrl}/api/payments/kora-webhook`,
    merchant_bears_cost: true,
    ...(channels && channels.length > 0 ? { channels, default_channel: channels[0] } : {}),
    customer: {
      name: customerName.slice(0, 60),
      email: email.toLowerCase().trim(),
    },
    metadata: cleanMetadata,
  });

  let response = await koraFetch(
    `${getKoraBaseUrl()}/charges/initialize`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${getKoraSecretKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildPayload(safeRedirectUrl)),
    },
    15_000
  );

  let result = await response.json().catch(() => ({}));

  // Fallback safety if caller still passed a relative/unbridged URL and first request fails
  if ((!response.ok || !result.status) && isCustomScheme && safeRedirectUrl === redirectWithRef) {
    const bounceUrl = bridgeMobilePaymentCallbackUrl(redirectWithRef, publicBaseUrl);
    response = await koraFetch(
      `${getKoraBaseUrl()}/charges/initialize`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${getKoraSecretKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(buildPayload(bounceUrl)),
      },
      15_000
    );
    result = await response.json().catch(() => ({}));
  }
  if (!response.ok || !result.status) {
    let detailedErr = result.message || "Failed to initialize payment checkout on Korapay";
    if (result.data?.amount?.message) {
      detailedErr = `Korapay Limit: ${result.data.amount.message} (maximum ₦1,000,000 per card transaction).`;
    } else if (result.data) {
      detailedErr = typeof result.data === "string" ? result.data : JSON.stringify(result.data);
    }
    throw new Error(detailedErr);
  }

  const checkoutUrl =
    result.data?.checkout_url || result.data?.authorization_url || result.data?.url;
  const isSessionUsable = await verifyKoraCheckoutSessionUsable(String(checkoutUrl || ""));
  if (!isSessionUsable) {
    throw new Error(
      "Korapay checkout session is currently unavailable (missing or invalid checkout URL)."
    );
  }

  return {
    checkout_url: checkoutUrl,
    reference: result.data?.reference || reference,
  };
}
