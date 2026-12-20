"use client";

import React from "react";
import {
  ArrowDown,
  Download,
  RotateCw,
  RotateCcw,
  Pause,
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

function parseMoney(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = typeof raw === "number" ? raw : parseFloat(String(raw));
  return Number.isFinite(num) ? num : null;
}

function formatNgn(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function isOutflow(type: string) {
  const t = (type || "").toLowerCase().trim();
  return t === "withdrawal" || t === "transfer_sent" || t === "transfer_reversal_debit";
}

function formatDestination(tx: MasterTransaction): { primary: string; secondary: string } {
  const meta = tx.metadata || {};
  const bankName = String(meta.bankName || meta.bank_name || "").trim();
  const rawAcct = String(meta.accountNumber || meta.account_number || "").trim();
  const explicitLast4 = String(meta.account_last4 || "").trim();
  const maskedAcct =
    explicitLast4.length >= 4
      ? `••••${explicitLast4.slice(-4)}`
      : rawAcct && !/^enc:v[12]:/i.test(rawAcct)
      ? rawAcct.includes("•")
        ? rawAcct
        : rawAcct.length >= 4
        ? `••••${rawAcct.slice(-4)}`
        : "••••"
      : rawAcct
      ? "••••"
      : "";
  const holder = String(meta.accountName || meta.account_name || "").trim();

  if (bankName) {
    return {
      primary: `${bankName}${maskedAcct ? ` · ${maskedAcct}` : ""}`,
      secondary: holder || tx.description || "",
    };
  }
  const gateway = String(meta.gateway || meta.provider || "").trim();
  const desc = String(tx.description || "").trim();
  return {
    primary: desc || (gateway ? gateway.toUpperCase() : "—"),
    secondary: desc && gateway ? `Via ${gateway.toUpperCase()}` : "",
  };
}

function getStatusBadge(status: string, metadata?: Record<string, any>) {
  const s = (status || "").toLowerCase().trim();
  const isPaused = metadata?.admin_paused === true;

  const base = (() => {
    switch (s) {
      case "success":
      case "completed":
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
      case "reversed":
        return (
          <span className={`${stmtStyles.badge} ${stmtStyles.badgeQueued}`}>
            <RotateCcw size={11} /> Reversed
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
  })();

  if (!isPaused) return base;
  return (
    <div className={stmtStyles.statusStack}>
      {base}
      <span
        className={`${stmtStyles.badge} ${stmtStyles.badgeFailed}`}
        title={metadata?.admin_pause_reason || "Paused by admin"}
      >
        <Pause size={10} /> Paused
      </span>
    </div>
  );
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
  if (t.includes("ad") || t.includes("highlight") || t.includes("boost")) {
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
        <table className={`${styles.table} ${stmtStyles.stmtTable}`}>
          <thead>
            <tr>
              <th className={styles.th}>Date &amp; Time</th>
              <th className={styles.th}>Reference</th>
              <th className={styles.th}>User Account</th>
              <th className={styles.th}>Type</th>
              <th className={`${styles.th} ${stmtStyles.numCol}`}>Gross Amount</th>
              <th className={`${styles.th} ${stmtStyles.numCol}`}>Charges</th>
              <th className={`${styles.th} ${stmtStyles.numCol}`}>Net Amount</th>
              <th className={styles.th}>Status</th>
              <th className={styles.th}>Destination &amp; Notes</th>
              <th className={`${styles.th} ${stmtStyles.actionCol}`}>Receipt</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={10} className={`${styles.td} ${stmtStyles.emptyCell}`}>
                  <RotateCw
                    size={24}
                    className={`${stmtStyles.spin} ${stmtStyles.loadingSpinner}`}
                  />
                  <div>Loading master statement...</div>
                </td>
              </tr>
            ) : transactions.length === 0 ? (
              <tr>
                <td colSpan={10} className={`${styles.td} ${stmtStyles.emptyCell}`}>
                  No transactions found matching your criteria.
                </td>
              </tr>
            ) : (
              transactions.map((tx) => {
                const meta = tx.metadata || {};
                const outflow = isOutflow(tx.type);
                const isWithdrawal = String(tx.type || "").toLowerCase().trim() === "withdrawal";
                const rawAmount = parseMoney(tx.amount ?? meta.amount) ?? 0;

                const explicitKoraFee = parseMoney(
                  meta.kora_fee ?? meta.gateway_fee ?? meta.kora_data?.fee ?? meta.transfer_fee
                );
                const explicitPaayhFee = parseMoney(meta.paayh_fee) ?? 0;
                const explicitFee = parseMoney(meta.fee);
                const koraFee =
                  explicitKoraFee !== null
                    ? explicitKoraFee
                    : isWithdrawal && explicitFee !== null
                    ? Math.max(0, Math.round((explicitFee - explicitPaayhFee) * 100) / 100)
                    : 0;
                const totalCharges =
                  explicitKoraFee !== null || explicitPaayhFee > 0
                    ? Math.round((koraFee + explicitPaayhFee) * 100) / 100
                    : explicitFee ?? 0;
                const explicitNet = parseMoney(meta.net_amount);
                const netAmount =
                  explicitNet !== null
                    ? explicitNet
                    : isWithdrawal
                    ? Math.max(0, Math.round((rawAmount - totalCharges) * 100) / 100)
                    : rawAmount;

                const dest = formatDestination(tx);

                return (
                  <tr key={tx.id} className={`${styles.tr} ${stmtStyles.stmtRow}`}>
                    <td className={`${styles.td} ${stmtStyles.nowrapCell}`}>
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
                    <td className={`${styles.td} ${stmtStyles.nowrapCell}`}>
                      <div className={stmtStyles.refRow}>
                        <span className={stmtStyles.refCode} title={tx.reference}>
                          {tx.reference}
                        </span>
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
                    <td className={`${styles.td} ${stmtStyles.nowrapCell}`}>
                      {getTypeBadge(tx.type, tx.metadata)}
                    </td>
                    <td className={`${styles.td} ${stmtStyles.numCol}`}>
                      <span
                        className={`${stmtStyles.amountValue} ${
                          outflow ? stmtStyles.amountOutflow : stmtStyles.amountInflow
                        }`}
                      >
                        {outflow ? "-" : "+"}
                        {formatNgn(rawAmount)}
                      </span>
                    </td>
                    <td className={`${styles.td} ${stmtStyles.numCol}`}>
                      {totalCharges > 0 ? (
                        <div className={stmtStyles.chargesStack}>
                          <span className={stmtStyles.chargesTotal}>{formatNgn(totalCharges)}</span>
                          {(koraFee > 0 || explicitPaayhFee > 0) && (
                            <span className={stmtStyles.amountMeta}>
                              {koraFee > 0 ? `Kora ${formatNgn(koraFee)}` : ""}
                              {koraFee > 0 && explicitPaayhFee > 0 ? " · " : ""}
                              {explicitPaayhFee > 0 ? `Paayh ${formatNgn(explicitPaayhFee)}` : ""}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className={stmtStyles.mutedDash}>—</span>
                      )}
                    </td>
                    <td className={`${styles.td} ${stmtStyles.numCol}`}>
                      <span className={stmtStyles.netValue}>{formatNgn(netAmount)}</span>
                    </td>
                    <td className={`${styles.td} ${stmtStyles.nowrapCell}`}>
                      {getStatusBadge(tx.status, tx.metadata)}
                    </td>
                    <td className={`${styles.td} ${stmtStyles.descriptionCell}`}>
                      <div className={stmtStyles.destPrimary}>{dest.primary}</div>
                      {dest.secondary && (
                        <div className={stmtStyles.destSecondary}>{dest.secondary}</div>
                      )}
                    </td>
                    <td className={`${styles.td} ${stmtStyles.actionCol}`}>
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
