"use client";

import React from "react";
import {
  ArrowDown,
  Download,
  RotateCw,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Clock,
  AlertCircle,
  Copy,
  Check,
} from "lucide-react";
import styles from "./adminStyles";
import stmtStyles from "./AdminMasterStatement.module.css";

export interface MasterTransaction {
  id: string;
  reference: string;
  user_email: string;
  amount: number;
  type: string;
  status: string;
  description?: string;
  metadata?: Record<string, any>;
  created_at: string;
}

interface AdminMasterStatementTableProps {
  transactions: MasterTransaction[];
  loading: boolean;
  copiedRef: string | null;
  onCopyRef: (ref: string) => void;
  onSelectReceipt: (tx: MasterTransaction) => void;
  page: number;
  limit: number;
  totalPages: number;
  totalCount: number;
  onLimitChange: (nextLimit: number) => void;
  onPageChange: (nextPage: number) => void;
}

function isOutflow(type: string) {
  const t = (type || "").toLowerCase();
  return t === "withdrawal" || t === "transfer_sent" || t === "transfer_reversal_debit";
}

function getStatusBadge(status: string) {
  const s = (status || "").toLowerCase();
  switch (s) {
    case "success":
      return (
        <span className={`${stmtStyles.badge} ${stmtStyles.badgeSuccess}`}>
          <CheckCircle2 size={11} /> Completed
        </span>
      );
    case "queued":
      return (
        <span className={`${stmtStyles.badge} ${stmtStyles.badgeQueued}`}>
          <Clock size={11} /> Queued
        </span>
      );
    case "processing":
    case "pending":
      return (
        <span className={`${stmtStyles.badge} ${stmtStyles.badgeProcessing}`}>
          <RotateCw size={11} className={stmtStyles.spin} /> Processing
        </span>
      );
    case "failed":
      return (
        <span className={`${stmtStyles.badge} ${stmtStyles.badgeFailed}`}>
          <AlertCircle size={11} /> Failed
        </span>
      );
    default:
      return (
        <span className={`${stmtStyles.badge} ${stmtStyles.badgeDefault}`}>{status}</span>
      );
  }
}

function getTypeBadge(type: string, metadata?: Record<string, any>) {
  const t = (type || "").toLowerCase().trim();
  if (t === "earning" || t === "earn" || t === "ad_earning" || t === "poll_earning") {
    const label =
      metadata?.is_bidded && metadata?.is_poll
        ? "Bidded Poll Earnings"
        : metadata?.is_bidded
        ? "Bidded Earnings"
        : metadata?.is_poll
        ? "Poll Earnings"
        : "Earnings";
    return (
      <span className={`${stmtStyles.badge} ${stmtStyles.badgeEarning}`}>
        <ArrowDown size={12} strokeWidth={2.5} />
        {label}
      </span>
    );
  }
  if (t === "withdrawal") {
    return (
      <span className={`${stmtStyles.badge} ${stmtStyles.badgeWithdrawal}`}>Withdrawal</span>
    );
  }
  if (t.includes("ad") || t.includes("highlight")) {
    return (
      <span className={`${stmtStyles.badge} ${stmtStyles.badgeCampaign}`}>Campaign / Ad</span>
    );
  }
  if (t.includes("transfer")) {
    return (
      <span className={`${stmtStyles.badge} ${stmtStyles.badgeTransfer}`}>P2P Transfer</span>
    );
  }
  if (t.includes("monetiz")) {
    return (
      <span className={`${stmtStyles.badge} ${stmtStyles.badgeMonetization}`}>Monetization</span>
    );
  }
  return <span className={`${stmtStyles.badge} ${stmtStyles.badgeDefault}`}>{type}</span>;
}

export function AdminMasterStatementTable({
  transactions,
  loading,
  copiedRef,
  onCopyRef,
  onSelectReceipt,
  page,
  limit,
  totalPages,
  totalCount,
  onLimitChange,
  onPageChange,
}: AdminMasterStatementTableProps) {
  return (
    <>
      <div className={`${styles.tableContainer} ${stmtStyles.tableScroll}`}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.th}>Date & Timestamp</th>
              <th className={styles.th}>Reference ID</th>
              <th className={styles.th}>User Account</th>
              <th className={styles.th}>Type</th>
              <th className={styles.th}>Amount</th>
              <th className={styles.th}>Status</th>
              <th className={styles.th}>Description & Destination</th>
              <th className={styles.th}>Receipt</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={8} className={`${styles.td} ${stmtStyles.emptyCell}`}>
                  <RotateCw
                    size={24}
                    className={`${stmtStyles.spin} ${stmtStyles.loadingSpinner}`}
                  />
                  <div>Loading master statement...</div>
                </td>
              </tr>
            ) : transactions.length === 0 ? (
              <tr>
                <td colSpan={8} className={`${styles.td} ${stmtStyles.emptyCell}`}>
                  No transactions found matching your criteria.
                </td>
              </tr>
            ) : (
              transactions.map((tx) => {
                const meta = tx.metadata || {};
                const outflow = isOutflow(tx.type);
                const rawAmount = parseFloat((tx.amount as any) || (meta.amount as any) || 0);
                const dynamicFee = meta.gateway_fee ?? meta.transfer_fee ?? meta.fee;
                const dynamicNet = meta.net_amount;
                const destInfo = meta.bankName
                  ? `${meta.bankName} - ${meta.accountNumber} (${meta.accountName || ""})`
                  : meta.gateway || meta.provider || tx.description || "—";

                return (
                  <tr key={tx.id} className={styles.tr}>
                    <td className={styles.td}>
                      <div className={stmtStyles.datePrimary}>
                        {new Date(tx.created_at).toLocaleDateString("en-US", {
                          year: "numeric",
                          month: "short",
                          day: "numeric",
                        })}
                      </div>
                      <div className={stmtStyles.dateSecondary}>
                        {new Date(tx.created_at).toLocaleTimeString("en-US", {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                      </div>
                    </td>
                    <td className={styles.td}>
                      <div className={stmtStyles.refRow}>
                        <span className={stmtStyles.refCode}>{tx.reference}</span>
                        <button
                          type="button"
                          onClick={() => onCopyRef(tx.reference)}
                          title="Copy Reference"
                          className={stmtStyles.copyBtn}
                        >
                          {copiedRef === tx.reference ? (
                            <Check size={12} className={stmtStyles.copiedIcon} />
                          ) : (
                            <Copy size={12} />
                          )}
                        </button>
                      </div>
                    </td>
                    <td className={styles.td}>
                      <div className={stmtStyles.userEmail}>{tx.user_email}</div>
                    </td>
                    <td className={styles.td}>{getTypeBadge(tx.type, tx.metadata)}</td>
                    <td className={styles.td}>
                      <span
                        className={`${stmtStyles.amountValue} ${
                          outflow ? stmtStyles.amountOutflow : stmtStyles.amountInflow
                        }`}
                      >
                        {outflow ? "-" : "+"}₦
                        {rawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                      </span>
                      {(typeof dynamicFee === "number" || typeof dynamicNet === "number") && (
                        <div className={stmtStyles.amountMeta}>
                          {typeof dynamicNet === "number"
                            ? `Net: ₦${Number(dynamicNet).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
                            : null}
                          {typeof dynamicNet === "number" && typeof dynamicFee === "number"
                            ? " • "
                            : ""}
                          {typeof dynamicFee === "number"
                            ? `Fee: ₦${Number(dynamicFee).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
                            : null}
                        </div>
                      )}
                    </td>
                    <td className={styles.td}>{getStatusBadge(tx.status)}</td>
                    <td className={`${styles.td} ${stmtStyles.descriptionCell}`}>{destInfo}</td>
                    <td className={styles.td}>
                      <button
                        type="button"
                        onClick={() => onSelectReceipt(tx)}
                        className={stmtStyles.receiptBtn}
                        title="Download or View Receipt"
                      >
                        <Download size={12} className={stmtStyles.receiptIcon} />
                        <span>Receipt</span>
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      <div className={stmtStyles.paginationFooter}>
        <div className={stmtStyles.paginationInfo}>
          <span>
            Page {page} of {totalPages} ({totalCount.toLocaleString()} total rows)
          </span>

          <select
            value={limit}
            disabled={loading}
            onChange={(e) => onLimitChange(parseInt(e.target.value, 10))}
            className={stmtStyles.limitSelect}
          >
            <option value="25">25 per page</option>
            <option value="50">50 per page</option>
            <option value="100">100 per page</option>
          </select>
        </div>

        <div className={stmtStyles.paginationControls}>
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, page - 1))}
            disabled={page <= 1 || loading}
            className={stmtStyles.pageBtn}
          >
            <ChevronLeft size={16} />
            <span>Previous</span>
          </button>

          <button
            type="button"
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages || loading}
            className={stmtStyles.pageBtn}
          >
            <span>Next</span>
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
    </>
  );
}
