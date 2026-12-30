import { formatCurrency, getAdCategoryLabel } from "@/lib/utils/currency";
import {
  PrintableReceiptPayload,
  PrintableReceiptRow,
  resolveWithdrawalCharge,
} from "./receiptPrintBuilder";

export interface ReceiptTransaction {
  id?: string;
  reference: string;
  amount: number | string;
  status: string;
  type: string;
  description?: string;
  metadata?: Record<string, any>;
  created_at: string;
  user_email?: string;
  user_name?: string;
}

export interface ResolvedReceiptData {
  rawAmount: number;
  meta: Record<string, any>;
  isEarning: boolean;
  isCredit: boolean;
  isWithdrawal: boolean;
  earningBrandName: string;
  earningAdId: string;
  earningCategoryLabel: string;
  earningSourceLabel: string;
  charge: number;
  koraFee: number;
  paayhFee: number;
  discount: number;
  netAmount: number;
  formattedDateTime: string;
  typeLabel: string;
  destinationBank: string;
  destinationAccount: string;
  destinationName: string;
  recipientUsername: string;
  payerUsername: string;
  purpose: string;
  gatewayRef: string;
  formatNaira: (val: number) => string;
}

function maskAccountNumber(acct?: string | null, fallbackLast4?: string | null): string {
  const safeLast4 = String(fallbackLast4 || "").replace(/\D/g, "").slice(-4);
  if (!acct) return safeLast4 ? `••••${safeLast4}` : "";
  const trimmed = String(acct).trim();
  if (/^enc:v[12]:/i.test(trimmed)) {
    return safeLast4 ? `••••${safeLast4}` : "••••••••";
  }
  if (trimmed.includes("•")) return trimmed;
  if (trimmed.length <= 6) return trimmed;
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-3);
  const stars = "*".repeat(Math.max(4, trimmed.length - 6));
  return `${prefix}${stars}${suffix}`;
}

function maskAccountNumbersInText(text?: string | null): string {
  if (!text) return "";
  return String(text).replace(/\b(\d{3})\d{4,6}(\d{3})\b/g, "$1****$2");
}

function formatPrivacyUsername(val?: string): string {
  if (!val) return "";
  const trimmed = String(val).trim();
  if (!trimmed || trimmed.toLowerCase() === "recipient" || trimmed.toLowerCase() === "@member") {
    return "";
  }
  if (trimmed.includes("@") && !trimmed.startsWith("@")) {
    const handle = trimmed.split("@")[0]?.trim();
    return handle ? `@${handle}` : "";
  }
  if (/\s/.test(trimmed)) {
    return trimmed.replace(/^@+/, "");
  }
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function extractHandleFromText(text?: string): string {
  if (!text) return "";
  const atMatch = text.match(/@([a-zA-Z0-9_.-]+)/);
  if (atMatch && atMatch[1]) return `@${atMatch[1]}`;
  const toEmailMatch = text.match(/to\s+([a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+)/i);
  if (toEmailMatch && toEmailMatch[1]) return formatPrivacyUsername(toEmailMatch[1]);
  const toUserMatch = text.match(/to\s+([a-zA-Z0-9_.-]+)/i);
  if (
    toUserMatch &&
    toUserMatch[1] &&
    !["the", "our", "bank", "wallet", "recipient"].includes(toUserMatch[1].toLowerCase())
  ) {
    return formatPrivacyUsername(toUserMatch[1]);
  }
  return "";
}

function formatReceiptDateTime(createdAt: string): string {
  try {
    const d = new Date(createdAt);
    if (isNaN(d.getTime())) return createdAt || "—";
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(d);
  } catch {
    return createdAt || "—";
  }
}

function getReceiptTypeLabel(type: string, earningSourceLabel: string): string {
  switch ((type || "").toLowerCase().trim()) {
    case "earning":
    case "earn":
    case "ad_earning":
    case "poll_earning":
      return earningSourceLabel ? `Earnings (${earningSourceLabel})` : "Earnings";
    case "transfer_received":
      return "In-App Transfer (Credit)";
    case "transfer_sent":
      return "In-App Transfer (Debit)";
    case "funding":
    case "deposit":
      return "Wallet Funding";
    case "withdrawal":
      return "Bank Withdrawal / Payout";
    case "ad":
    case "ad_payment":
      return "Ad Campaign Budget";
    case "highlight":
    case "highlight_payment":
      return "Daily Highlight Promotion";
    case "monetization":
      return "Monetization";
    default:
      return type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

export function resolveReceiptData(
  transaction: ReceiptTransaction,
  currentUserEmail?: string,
  currentUserName?: string,
  currentUserCountry?: string | null
): ResolvedReceiptData {
  const rawAmount =
    typeof transaction.amount === "number"
      ? transaction.amount
      : parseFloat(transaction.amount || "0");

  const meta = transaction.metadata || {};
  const txTypeLower = String(transaction.type || "").toLowerCase().trim();
  const isEarning =
    txTypeLower === "earning" ||
    txTypeLower === "earn" ||
    txTypeLower === "ad_earning" ||
    txTypeLower === "poll_earning";
  const isCredit =
    isEarning ||
    txTypeLower === "transfer_received" ||
    txTypeLower === "funding" ||
    txTypeLower === "deposit" ||
    txTypeLower === "refund" ||
    txTypeLower === "campaign_refund" ||
    txTypeLower === "wallet_credit";
  const isWithdrawal = txTypeLower === "withdrawal";

  const earningBrandName =
    typeof meta.brand_name === "string" && !/^enc:v[12]:/.test(meta.brand_name)
      ? meta.brand_name.trim()
      : "";
  const earningAdId = typeof meta.ad_id === "string" ? meta.ad_id.trim() : "";
  const earningCategoryLabel =
    (typeof meta.ad_category_label === "string" && meta.ad_category_label.trim()) ||
    (typeof meta.ad_category === "string" && meta.ad_category.trim()
      ? getAdCategoryLabel(meta.ad_category)
      : "");
  const earningIsBidded = Boolean(
    meta.is_bidded === true ||
      meta.earning_source === "bidded_ad" ||
      meta.earning_source === "bidded_poll"
  );
  const earningIsPoll = Boolean(
    meta.is_poll === true ||
      meta.earning_source === "poll" ||
      meta.earning_source === "bidded_poll" ||
      txTypeLower === "poll_earning"
  );
  const earningSourceLabel = isEarning
    ? (typeof meta.earning_source_label === "string" && meta.earning_source_label.trim()) ||
      (earningIsBidded && earningIsPoll
        ? "Bidded Ad • From Poll"
        : earningIsBidded
        ? "Bidded Ad"
        : earningIsPoll
        ? "From Poll"
        : "Ad View")
    : "";

  const charge = resolveWithdrawalCharge(rawAmount, meta, isWithdrawal, currentUserCountry);
  const parseFeePart = (v: unknown): number => {
    if (v === undefined || v === null || String(v).trim() === "") return 0;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : 0;
  };
  const koraFee = isWithdrawal
    ? parseFeePart(meta.kora_fee ?? meta.gateway_fee ?? meta.kora_data?.fee)
    : 0;
  const paayhFee = isWithdrawal ? parseFeePart(meta.paayh_fee) : 0;
  const discount =
    typeof meta.discount === "number"
      ? meta.discount
      : meta.discount
      ? parseFloat(meta.discount)
      : 0;
  const netAmount = meta.net_amount
    ? parseFloat(meta.net_amount)
    : isWithdrawal
    ? Math.max(0, rawAmount - charge)
    : rawAmount - discount;

  const formatNaira = (val: number) =>
    formatCurrency(val, currentUserCountry, { convertFromNgn: true });

  const formattedDateTime = formatReceiptDateTime(transaction.created_at);
  const typeLabel = getReceiptTypeLabel(transaction.type, earningSourceLabel);

  const destinationBank = String(meta.bankName || meta.bank_name || "");
  const rawDestinationAccount = meta.accountNumber || meta.account_number;
  const destinationAccount = maskAccountNumber(
    rawDestinationAccount,
    meta.account_last4 || (transaction as any)?.account_last4
  );
  const destinationName = String(
    meta.accountName || meta.account_name || meta.recipientName || ""
  );

  const isTransferReceived = transaction.type === "transfer_received";
  const isTransferSent = transaction.type === "transfer_sent";
  const isPeerTransfer =
    isTransferReceived || isTransferSent || transaction.type === "transfer";

  const recipientUsernameRaw = isTransferReceived
    ? formatPrivacyUsername(
        (transaction as any).user_username ||
          currentUserName ||
          transaction.user_email ||
          currentUserEmail
      )
    : formatPrivacyUsername(
        meta.recipient_username ||
          meta.recipientUsername ||
          meta.counterparty_username ||
          (transaction as any).recipient_username ||
          (transaction as any).recipientUsername ||
          extractHandleFromText(transaction.description) ||
          meta.recipientEmail ||
          meta.recipient_email ||
          meta.counterparty_email ||
          (transaction as any).recipientEmail
      ) || (destinationName && !isWithdrawal ? destinationName : "");

  const recipientUsername =
    recipientUsernameRaw && recipientUsernameRaw.toLowerCase() !== "recipient"
      ? recipientUsernameRaw
      : isPeerTransfer
      ? "Paayh User"
      : "";

  const payerUsername = isTransferReceived
    ? formatPrivacyUsername(
        meta.sender_username ||
          meta.senderUsername ||
          meta.counterparty_username ||
          extractHandleFromText(transaction.description) ||
          meta.sender_email ||
          meta.senderEmail ||
          meta.counterparty_email
      ) || "Paayh User"
    : formatPrivacyUsername(
        (transaction as any).user_username ||
          currentUserName ||
          transaction.user_email ||
          currentUserEmail
      ) || "Account Holder";

  const rawPurpose = transaction.description || meta.purpose || typeLabel;
  const purpose = isWithdrawal ? maskAccountNumbersInText(rawPurpose) : rawPurpose;
  const gatewayRef = String(
    meta.gateway_reference || meta.batchReference || meta.transfer_code || ""
  );

  return {
    rawAmount,
    meta,
    isEarning,
    isCredit,
    isWithdrawal,
    earningBrandName,
    earningAdId,
    earningCategoryLabel,
    earningSourceLabel,
    charge,
    koraFee,
    paayhFee,
    discount,
    netAmount,
    formattedDateTime,
    typeLabel,
    destinationBank,
    destinationAccount,
    destinationName,
    recipientUsername,
    payerUsername,
    purpose,
    gatewayRef,
    formatNaira,
  };
}

export function buildPrintableReceiptPayload(
  transaction: ReceiptTransaction,
  data: ResolvedReceiptData
): PrintableReceiptPayload {
  const s = (transaction.status || "").toLowerCase();
  const statusTone: PrintableReceiptPayload["statusTone"] =
    s === "success" || s === "completed"
      ? "success"
      : s === "pending" || s === "processing" || s === "queued"
      ? "pending"
      : s === "reversed"
      ? "reversed"
      : "failed";

  const rows: PrintableReceiptRow[] = [
    { label: "Payment For", value: data.purpose },
    { label: "Transaction Type", value: data.typeLabel },
    { label: "Reference", value: transaction.reference, monospace: true },
    { label: "Timestamp", value: data.formattedDateTime },
    { label: data.isEarning ? "Credited To" : "Paid By", value: data.payerUsername },
  ];

  if (data.isEarning && data.earningBrandName) {
    rows.push({ label: "Earned From (Brand)", value: data.earningBrandName });
  }
  if (data.isEarning && data.earningCategoryLabel) {
    rows.push({ label: "Ad Category", value: data.earningCategoryLabel });
  }
  if (data.isEarning && data.earningSourceLabel) {
    rows.push({ label: "Earning Source", value: data.earningSourceLabel });
  }
  if (data.isEarning && data.earningAdId) {
    rows.push({ label: "Ad ID", value: data.earningAdId, monospace: true });
  }

  if (data.destinationBank) {
    rows.push({ label: "Destination Bank", value: data.destinationBank });
  }
  if (data.destinationAccount) {
    rows.push({ label: "Account Number", value: data.destinationAccount });
  }
  if (data.destinationName) {
    rows.push({ label: "Beneficiary Name", value: data.destinationName });
  }
  if (data.koraFee > 0 && data.paayhFee > 0) {
    rows.push({ label: "Bank Transfer Fee (Kora)", value: data.formatNaira(data.koraFee) });
    rows.push({ label: "Paayh Service Fee", value: data.formatNaira(data.paayhFee) });
    rows.push({ label: "Total Charges", value: data.formatNaira(data.charge) });
  } else if (data.charge > 0) {
    rows.push({ label: "Withdrawal Charge", value: data.formatNaira(data.charge) });
  }
  if (data.discount > 0) {
    rows.push({ label: "Discount", value: `-${data.formatNaira(data.discount)}` });
  }
  if (data.charge > 0 || data.discount > 0) {
    rows.push({
      label: data.isWithdrawal ? "You Received" : "Net Amount",
      value: data.formatNaira(data.netAmount),
      highlight: true,
    });
  }

  return {
    reference: transaction.reference || "tx",
    isCredit: data.isCredit,
    formattedAmount: data.formatNaira(data.rawAmount),
    statusText: transaction.status || "Unknown",
    statusTone,
    rows,
  };
}
