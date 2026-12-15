import { calculateTransferFee, getKoraPublicKey, getKoraSecretKey, type BankItem, type GatewayName, type PayoutResult } from "./payoutProvider.ts";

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

export async function resolveBankAccountWithProvider(
  accountNumber: string,
  bankCode: string,
): Promise<{
  success: boolean;
  provider: GatewayName;
  account_name?: string;
  account_number?: string;
  error?: string;
}> {
  const koraKey = getKoraSecretKey();
  if (!koraKey) {
    return { success: false, provider: "kora", error: "Payment gateway is not configured." };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(
      "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${koraKey}`, "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ bank: bankCode, account: accountNumber, currency: "NGN" }),
      },
    );
    clearTimeout(timeout);

    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status && data?.data?.account_name) {
      return {
        success: true,
        provider: "kora",
        account_name: String(data.data.account_name),
        account_number: String(data.data.account_number || accountNumber),
      };
    }
    return { success: false, provider: "kora", error: data?.message || "Could not verify bank account details." };
  } catch {
    return { success: false, provider: "kora", error: "Could not verify bank account details." };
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

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(
      "https://api.korapay.com/merchant/api/v1/transactions/disburse",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${koraKey}`, "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          reference: params.reference,
          destination: {
            type: "bank_account",
            amount: params.amount,
            currency: "NGN",
            narration: params.narration || "XEA Wallet Withdrawal",
            bank_account: { bank: params.bankCode, account: params.accountNumber },
            customer: { name: params.customerName || params.accountName, email: params.customerEmail },
          },
        }),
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
