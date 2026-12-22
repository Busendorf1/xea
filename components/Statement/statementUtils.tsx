import React from "react";
import {
  ArrowUpRight,
  ArrowDownLeft,
  TrendingUp,
  CreditCard,
  Building,
  ArrowDown,
} from "lucide-react";
import { formatCurrency, getAdCategoryLabel } from "@/lib/utils/currency";
import styles from "./StatementTable.module.css";

export interface StatementTransaction {
  id: string;
  reference: string;
  amount: number;
  status: string;
  type: string;
  description: string;
  metadata?: Record<string, any>;
  created_at: string;
}

export type CategoryFilter =
  | "all"
  | "earning"
  | "pending_withdrawal"
  | "transfer_sent"
  | "transfer_received"
  | "withdrawn";

export const EARNING_TRANSACTION_TYPES = new Set([
  "earning",
  "earn",
  "ad_earning",
  "poll_earning",
]);

export const CREDIT_TRANSACTION_TYPES = new Set([
  "transfer_received",
  "refund",
  "campaign_refund",
  "wallet_credit",
  "earning",
  "earn",
  "ad_earning",
  "poll_earning",
  "funding",
  "deposit",
]);

export function isStatementEarning(type?: string): boolean {
  return EARNING_TRANSACTION_TYPES.has(String(type || "").toLowerCase().trim());
}

export function isStatementCredit(type?: string): boolean {
  return CREDIT_TRANSACTION_TYPES.has(String(type || "").toLowerCase().trim());
}

export interface EarningDisplayDetails {
  isEarning: boolean;
  brandName: string | null;
  adId: string | null;
  transactionId: string;
  categoryKey: string | null;
  categoryLabel: string | null;
  isBidded: boolean;
  isPoll: boolean;
  sourceKind: "bidded_poll" | "bidded_ad" | "poll" | "ad" | null;
  sourceLabel: string | null;
}

function cleanSafeText(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed || /^enc:v[12]:/.test(trimmed)) return null;
  return trimmed;
}

export function extractEarningDetails(tx: Partial<StatementTransaction>): EarningDisplayDetails {
  const typeLower = String(tx?.type || "").toLowerCase().trim();
  const isEarning = isStatementEarning(typeLower);
  const meta = tx?.metadata && typeof tx.metadata === "object" ? tx.metadata : {};

  const brandName =
    cleanSafeText(meta.brand_name) ||
    cleanSafeText(meta.brandName) ||
    cleanSafeText(meta.custom_brand_name) ||
    cleanSafeText(meta.advertiser_name) ||
    null;

  const adId = cleanSafeText(meta.ad_id) || cleanSafeText(meta.adId) || null;
  const transactionId =
    cleanSafeText(meta.transaction_id) ||
    cleanSafeText(tx?.reference) ||
    cleanSafeText(tx?.id) ||
    "";

  const categoryKey = cleanSafeText(meta.ad_category) || cleanSafeText(meta.category) || null;
  const categoryLabel =
    cleanSafeText(meta.ad_category_label) ||
    (categoryKey ? getAdCategoryLabel(categoryKey) : null);

  const isBidded = Boolean(
    meta.is_bidded === true ||
      meta.earning_source === "bidded_ad" ||
      meta.earning_source === "bidded_poll"
  );
  const isPoll = Boolean(
    meta.is_poll === true ||
      meta.earning_source === "poll" ||
      meta.earning_source === "bidded_poll" ||
      typeLower === "poll_earning"
  );

  let sourceKind: EarningDisplayDetails["sourceKind"] = null;
  let sourceLabel: string | null = null;
  if (isEarning) {
    if (isBidded && isPoll) {
      sourceKind = "bidded_poll";
      sourceLabel = "Bidded Ad • From Poll";
    } else if (isBidded) {
      sourceKind = "bidded_ad";
      sourceLabel = "Bidded Ad";
    } else if (isPoll) {
      sourceKind = "poll";
      sourceLabel = "From Poll";
    } else {
      sourceKind = "ad";
      sourceLabel = "Ad View";
    }
  }

  return {
    isEarning,
    brandName,
    adId,
    transactionId,
    categoryKey,
    categoryLabel,
    isBidded,
    isPoll,
    sourceKind,
    sourceLabel,
  };
}

export function readStatementCache(expectedEmail?: string): {
  profile: any | null;
  payments: StatementTransaction[];
  withdrawals: StatementTransaction[];
  hasCachedLists: boolean;
} {
  if (typeof window !== "undefined") {
    try {
      const cached = sessionStorage.getItem("paayh_statement_cache");
      if (cached) {
        const parsed = JSON.parse(cached);
        const normExpected = (expectedEmail || "").toLowerCase().trim();
        const storedEmail = String(parsed?.email || parsed?.profile?.email || "").toLowerCase().trim();
        if (normExpected && (!storedEmail || storedEmail !== normExpected)) {
          return { profile: null, payments: [], withdrawals: [], hasCachedLists: false };
        }
        return {
          profile: parsed.profile || null,
          payments: Array.isArray(parsed.payments) ? parsed.payments : [],
          withdrawals: Array.isArray(parsed.withdrawals) ? parsed.withdrawals : [],
          hasCachedLists: Boolean(parsed.payments || parsed.withdrawals),
        };
      }
    } catch {}
  }
  return { profile: null, payments: [], withdrawals: [], hasCachedLists: false };
}

export function escapeStatementCsvCell(value: unknown): string {
  const str = String(value ?? "");
  const trimmedStart = str.replace(/^[\s\u00A0]+/, "");
  const neutralized = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${str}` : str;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function formatStatementAmount(amt: number | string, country?: string | null): string {
  return formatCurrency(amt, country, { convertFromNgn: true });
}

export function formatStatementDate(dateStr: string): string {
  return new Date(dateStr).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function getStatementStatusBadge(status: string): React.ReactNode {
  const s = (status || "").toLowerCase();
  switch (s) {
    case "success":
      return <span className={`${styles.status} ${styles.statusSuccess}`}>Completed</span>;
    case "queued":
      return <span className={`${styles.status} ${styles.statusPending}`}>Queued</span>;
    case "processing":
      return <span className={`${styles.status} ${styles.statusPending}`}>Processing</span>;
    case "pending":
      return <span className={`${styles.status} ${styles.statusPending}`}>Pending</span>;
    case "failed":
      return <span className={`${styles.status} ${styles.statusFailed}`}>Failed</span>;
    case "reversed":
      return <span className={`${styles.status} ${styles.statusReversed}`}>Reversed</span>;
    default:
      return <span className={styles.status}>{status}</span>;
  }
}

export function getStatementTypeBadge(type: string, metadata?: Record<string, any>): React.ReactNode {
  const t = (type || "").toLowerCase().trim();
  if (isStatementEarning(t)) {
    const isBidded = Boolean(
      metadata?.is_bidded === true ||
        metadata?.earning_source === "bidded_ad" ||
        metadata?.earning_source === "bidded_poll"
    );
    const isPoll = Boolean(
      metadata?.is_poll === true ||
        metadata?.earning_source === "poll" ||
        metadata?.earning_source === "bidded_poll" ||
        t === "poll_earning"
    );
    const label =
      isBidded && isPoll
        ? "Bidded Poll Earnings"
        : isBidded
        ? "Bidded Earnings"
        : isPoll
        ? "Poll Earnings"
        : "Earnings";
    return (
      <span className={`${styles.typeBadge} ${styles.typeEarning}`}>
        <ArrowDown size={13} color="#10b981" strokeWidth={2.5} />
        {label}
      </span>
    );
  }
  if (t === "transfer_sent") {
    return (
      <span className={`${styles.typeBadge} ${styles.typeTransferSent}`}>
        <ArrowUpRight size={13} />
        Sent Money
      </span>
    );
  }
  if (t === "transfer_received") {
    return (
      <span className={`${styles.typeBadge} ${styles.typeTransferReceived}`}>
        <ArrowDownLeft size={13} />
        Received Money
      </span>
    );
  }
  if (t === "withdrawal") {
    return (
      <span className={`${styles.typeBadge} ${styles.typeWithdrawal}`}>
        <Building size={13} />
        Withdrawal
      </span>
    );
  }
  if (t === "ad" || t === "publish_ad") {
    return (
      <span className={`${styles.typeBadge} ${styles.typeAd}`}>
        <TrendingUp size={13} />
        Ad Campaign
      </span>
    );
  }
  if (t === "highlight" || t === "publish_highlight") {
    return (
      <span className={`${styles.typeBadge} ${styles.typeHighlight}`}>
        <CreditCard size={13} />
        Highlight
      </span>
    );
  }
  return <span className={styles.typeBadge}>{String(type || "").replace("_", " ")}</span>;
}
