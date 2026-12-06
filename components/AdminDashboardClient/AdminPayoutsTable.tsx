"use client";

import React from "react";
import {
  RotateCw,
  AlertCircle,
  CheckCircle2,
  Clock,
  ChevronLeft,
  ChevronRight,
  FileText,
} from "lucide-react";
import styles from "./adminStyles";
import payoutStyles from "./AdminPayouts.module.css";

export interface PayoutItem {
  id: string;
  reference: string;
  user_email: string;
  amount: number;
  status: string;
  description?: string;
  metadata?: {
    bankCode?: string;
    bankName?: string;
    accountNumber?: string;
    accountName?: string;
    gateway?: string;
    gateway_status?: string;
    failure_reason?: string;
    queued_reason?: string;
    error?: string;
    fee?: number;
    gateway_fee?: number;
    transfer_fee?: number;
    net_amount?: number;
    [key: string]: any;
  };
  created_at: string;
}

interface AdminPayoutsTableProps {
  payouts: PayoutItem[];
  loading: boolean;
  actionLoading: boolean;
  selectedRefs: Set<string>;
  toggleSelectAll: () => void;
  toggleSelectRef: (ref: string) => void;
  onSelectReceipt: (item: PayoutItem) => void;
  onRetrySingle: (ref: string) => void;
  page: number;
  totalPages: number;
  totalCount: number;
  onPageChange: (nextPage: number) => void;
}

function getStatusBadge(status: string) {
  const s = (status || "").toLowerCase();
  switch (s) {
    case "success":
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgeSuccess}`}>
          <CheckCircle2 size={12} /> Completed
        </span>
      );
    case "queued":
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgeQueued}`}>
          <Clock size={12} /> Queued
        </span>
      );
    case "processing":
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgeProcessing}`}>
          <RotateCw size={12} className={payoutStyles.spin} /> Processing
        </span>
      );
    case "pending":
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgePending}`}>Pending</span>
      );
    case "failed":
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgeFailed}`}>
          <AlertCircle size={12} /> Failed
        </span>
      );
    default:
      return (
        <span className={`${payoutStyles.badge} ${payoutStyles.badgeDefault}`}>{status}</span>
      );
  }
}

export function AdminPayoutsTable({
  payouts,
  loading,
  actionLoading,
  selectedRefs,
  toggleSelectAll,
  toggleSelectRef,
  onSelectReceipt,
  onRetrySingle,
  page,
  totalPages,
  totalCount,
  onPageChange,
}: AdminPayoutsTableProps) {
  const bulkEligiblePayouts = payouts.filter(
    (p) => p.status === "queued" || p.status === "pending"
  );
  const allEligibleSelected =
    bulkEligiblePayouts.length > 0 &&
    bulkEligiblePayouts.every((p) => selectedRefs.has(p.reference));

  return (
    <>
      <div className={`${styles.tableContainer} ${payoutStyles.tableScroll}`}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={`${styles.th} ${payoutStyles.checkboxCol}`}>
                <input
                  type="checkbox"
                  checked={allEligibleSelected}
                  disabled={bulkEligiblePayouts.length === 0}
                  title="Select all queued/pending payouts on this page"
                  onChange={toggleSelectAll}
                />
              </th>
              <th className={styles.th}>Reference & Date</th>
              <th className={styles.th}>User Email</th>
              <th className={styles.th}>Amount</th>
              <th className={styles.th}>Bank Destination</th>
              <th className={styles.th}>Status</th>
              <th className={styles.th}>Reason / Notes</th>
              <th className={`${styles.th} ${payoutStyles.actionsCol}`}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={8} className={`${styles.td} ${payoutStyles.emptyCell}`}>
                  <RotateCw
                    size={24}
                    className={`${payoutStyles.spin} ${payoutStyles.loadingSpinner}`}
                  />
                  <div>Loading withdrawal payouts...</div>
                </td>
              </tr>
            ) : payouts.length === 0 ? (
              <tr>
                <td colSpan={8} className={`${styles.td} ${payoutStyles.emptyCell}`}>
                  No withdrawal records found matching this filter.
                </td>
              </tr>
            ) : (
              payouts.map((item) => {
                const meta = item.metadata || {};
                const isRetryable =
                  item.status === "failed" ||
                  item.status === "queued" ||
                  item.status === "pending";
                const isBulkSelectable =
                  item.status === "queued" || item.status === "pending";
                const rawAmount = parseFloat((item.amount as any) || (meta.amount as any) || 0);
                const dynamicFee = meta.gateway_fee ?? meta.transfer_fee ?? meta.fee;
                const dynamicNet = meta.net_amount;

                return (
                  <tr key={item.id} className={styles.tr}>
                    <td className={styles.td}>
                      <input
                        type="checkbox"
                        disabled={!isBulkSelectable}
                        checked={isBulkSelectable && selectedRefs.has(item.reference)}
                        title={
                          isBulkSelectable
                            ? "Select for bulk retry"
                            : item.status === "failed"
                            ? "Use individual Retry for refunded failed payouts"
                            : `Cannot bulk-retry ${item.status} payout`
                        }
                        onChange={() => isBulkSelectable && toggleSelectRef(item.reference)}
                      />
                    </td>
                    <td className={styles.td}>
                      <div className={payoutStyles.refCode}>{item.reference}</div>
                      <div className={payoutStyles.timestamp}>
                        {new Date(item.created_at).toLocaleString("en-US", {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                      </div>
                    </td>
                    <td className={styles.td}>
                      <div className={payoutStyles.userEmail}>{item.user_email}</div>
                    </td>
                    <td className={styles.td}>
                      <div className={payoutStyles.amountValue}>
                        ₦{rawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                      </div>
                      {(typeof dynamicFee === "number" || typeof dynamicNet === "number") && (
                        <div className={payoutStyles.amountMeta}>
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
                    <td className={styles.td}>
                      <div className={payoutStyles.bankName}>
                        {meta.bankName || "Bank Transfer"}
                      </div>
                      <div className={payoutStyles.accountDetails}>
                        {meta.accountNumber} {meta.accountName ? `(${meta.accountName})` : ""}
                      </div>
                    </td>
                    <td className={styles.td}>{getStatusBadge(item.status)}</td>
                    <td className={`${styles.td} ${payoutStyles.notesCell}`}>
                      {meta.queued_reason ||
                        meta.failure_reason ||
                        meta.error ||
                        item.description ||
                        "—"}
                    </td>
                    <td className={`${styles.td} ${payoutStyles.actionsCol}`}>
                      <div className={payoutStyles.rowActions}>
                        <button
                          type="button"
                          onClick={() => onSelectReceipt(item)}
                          className={payoutStyles.receiptBtn}
                          title="View & Print Payout Receipt"
                        >
                          <FileText size={12} />
                          <span>Receipt</span>
                        </button>
                        {isRetryable && (
                          <button
                            type="button"
                            onClick={() => onRetrySingle(item.reference)}
                            disabled={actionLoading}
                            className={`${payoutStyles.retryBtn} ${
                              item.status === "failed"
                                ? payoutStyles.retryBtnFailed
                                : payoutStyles.retryBtnQueued
                            }`}
                          >
                            <RotateCw size={12} />
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Controls */}
      <div className={payoutStyles.paginationFooter}>
        <div className={payoutStyles.paginationInfo}>
          Showing Page {page} of {totalPages} ({totalCount} total withdrawals)
        </div>

        <div className={payoutStyles.paginationControls}>
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, page - 1))}
            disabled={page <= 1 || loading}
            className={payoutStyles.pageBtn}
          >
            <ChevronLeft size={16} />
            <span>Previous</span>
          </button>

          <button
            type="button"
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages || loading}
            className={payoutStyles.pageBtn}
          >
            <span>Next</span>
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
    </>
  );
}
