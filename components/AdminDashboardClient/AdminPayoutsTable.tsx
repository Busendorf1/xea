"use client";

import React from "react";
import {
  RotateCw,
  RotateCcw,
  Pause,
  Play,
  Trash2,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  ChevronLeft,
  ChevronRight,
  FileText,
  Shield,
  ShieldCheck,
  ShieldAlert,
  ShieldBan,
  Timer,
} from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./adminStyles";
import payoutStyles from "./AdminPayoutsTable.module.css";

export type PayoutSecurityStatus =
  | "cleared"
  | "hold_review"
  | "blocked"
  | "ledger_mismatch"
  | "expired_restored"
  | "pending_recon"
  | "unverified"
  | string;

export interface PayoutItem {
  id: string;
  reference: string;
  user_email: string;
  amount: number;
  status: string;
  description?: string;
  securityStatus?: PayoutSecurityStatus;
  securityReasons?: string[];
  riskScore?: number;
  isExpired24h?: boolean;
  ageHours?: number;
  anchorAt?: string;
  account_last4?: string;
  metadata?: {
    bankCode?: string;
    bankName?: string;
    accountNumber?: string;
    account_last4?: string;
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
    security_status?: string;
    security_reasons?: string[];
    risk_score?: number;
    queued_at?: string;
    failed_at?: string;
    ambiguous_error_at?: string;
    auto_restored_24h?: boolean;
    [key: string]: any;
  };
  created_at: string;
}

interface AdminPayoutsTableProps {
  payouts: PayoutItem[];
  loading: boolean;
  actionLoading: boolean;
  checkingRef?: string | null;
  selectedRefs: Set<string>;
  toggleSelectAll: () => void;
  toggleSelectRef: (ref: string) => void;
  onSelectReceipt: (item: PayoutItem) => void;
  onRetrySingle: (ref: string) => void;
  onReconcileSingle: (ref: string) => void;
  onPauseSingle: (ref: string, status: string) => void;
  onResumeSingle: (ref: string) => void;
  onDeleteSingle: (item: PayoutItem) => void;
  onSecurityCheckRow: (ref: string) => void;
  page: number;
  totalPages: number;
  totalCount: number;
  onPageChange: (nextPage: number) => void;
}

const RETRY_BLOCKED_STATUSES = new Set(["blocked", "ledger_mismatch", "expired_restored"]);

function deriveSecurityStatus(item: PayoutItem): string {
  if (item.securityStatus) return item.securityStatus;
  if (item.metadata?.auto_restored_24h) return "expired_restored";
  if (item.metadata?.security_status) return item.metadata.security_status;
  return "unverified";
}

function deriveSecurityReasons(item: PayoutItem): string[] {
  if (Array.isArray(item.securityReasons) && item.securityReasons.length > 0) {
    return item.securityReasons;
  }
  if (Array.isArray(item.metadata?.security_reasons) && item.metadata.security_reasons.length > 0) {
    return item.metadata.security_reasons;
  }
  return [];
}

function deriveAgeHours(item: PayoutItem): number | null {
  if (typeof item.ageHours === "number" && Number.isFinite(item.ageHours)) {
    return Math.max(0, item.ageHours);
  }
  const meta = item.metadata || {};
  const candidates = [
    item.anchorAt,
    meta.failed_at,
    meta.queued_at,
    meta.ambiguous_error_at,
    item.created_at,
  ]
    .map((val) => (val ? Date.parse(String(val)) : NaN))
    .filter((ms) => Number.isFinite(ms));
  if (candidates.length === 0) return null;
  const earliestMs = Math.min(...candidates);
  return Math.max(0, (Date.now() - earliestMs) / 3_600_000);
}

function formatDisplayAccount(item: PayoutItem): string {
  const meta = item.metadata || {};
  const raw = String(meta.accountNumber || "").trim();
  const last4 = String(item.account_last4 || meta.account_last4 || "").trim();
  const masked =
    !raw || /^enc:v[12]:/i.test(raw)
      ? last4
        ? `••••${last4}`
        : "••••"
      : raw;
  return `${masked}${meta.accountName ? ` (${meta.accountName})` : ""}`;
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

function getSecurityBadgeMeta(status: string): {
  label: string;
  className: string;
  icon: React.ReactNode;
} {
  switch (status) {
    case "cleared":
      return {
        label: "Cleared",
        className: payoutStyles.badgeSuccess,
        icon: <ShieldCheck size={12} />,
      };
    case "hold_review":
      return {
        label: "Review Hold",
        className: payoutStyles.badgeQueued,
        icon: <ShieldAlert size={12} />,
      };
    case "blocked":
      return {
        label: "Blocked",
        className: payoutStyles.badgeFailed,
        icon: <ShieldBan size={12} />,
      };
    case "ledger_mismatch":
      return {
        label: "Ledger Mismatch",
        className: payoutStyles.badgeFailed,
        icon: <AlertTriangle size={12} />,
      };
    case "expired_restored":
      return {
        label: "24h Restored",
        className: payoutStyles.badgeProcessing,
        icon: <RotateCcw size={12} />,
      };
    case "pending_recon":
      return {
        label: "Pending Recon",
        className: payoutStyles.badgePending,
        icon: <Clock size={12} />,
      };
    default:
      return {
        label: "Unverified",
        className: payoutStyles.badgeDefault,
        icon: <Shield size={12} />,
      };
  }
}

function formatTimerLabel(ageHours: number): string {
  const remaining = Math.max(0, 24 - ageHours);
  if (remaining < 1) return "<1h left";
  if (remaining < 2) {
    const mins = Math.max(1, Math.round((remaining % 1) * 60));
    return `1h ${mins}m left`;
  }
  return `${Math.ceil(remaining)}h left`;
}

export function AdminPayoutsTable({
  payouts,
  loading,
  actionLoading,
  checkingRef = null,
  selectedRefs,
  toggleSelectAll,
  toggleSelectRef,
  onSelectReceipt,
  onRetrySingle,
  onReconcileSingle,
  onPauseSingle,
  onResumeSingle,
  onDeleteSingle,
  onSecurityCheckRow,
  page,
  totalPages,
  totalCount,
  onPageChange,
}: AdminPayoutsTableProps) {
  const bulkEligiblePayouts = payouts.filter((p) => {
    const secStatus = deriveSecurityStatus(p);
    return (
      (p.status === "queued" || p.status === "pending") &&
      !p.metadata?.admin_paused &&
      !RETRY_BLOCKED_STATUSES.has(secStatus)
    );
  });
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
                  title="Select all eligible queued/pending payouts on this page"
                  aria-label="Select all eligible queued or pending payouts on this page"
                  onChange={toggleSelectAll}
                />
              </th>
              <th className={styles.th}>Reference & Date</th>
              <th className={styles.th}>User Email</th>
              <th className={styles.th}>Amount</th>
              <th className={styles.th}>Bank Destination</th>
              <th className={styles.th}>Status</th>
              <th className={styles.th}>Security Gate</th>
              <th className={styles.th}>Reason / Notes</th>
              <th className={`${styles.th} ${payoutStyles.actionsCol}`}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={9} className={`${styles.td} ${payoutStyles.emptyCell}`}>
                  <RotateCw
                    size={24}
                    className={`${payoutStyles.spin} ${payoutStyles.loadingSpinner}`}
                  />
                  <div>Loading withdrawal payouts...</div>
                </td>
              </tr>
            ) : payouts.length === 0 ? (
              <tr>
                <td colSpan={9} className={`${styles.td} ${payoutStyles.emptyCell}`}>
                  No withdrawal records found matching this filter.
                </td>
              </tr>
            ) : (
              payouts.map((item) => {
                const meta = item.metadata || {};
                const secStatus = deriveSecurityStatus(item);
                const secReasons = deriveSecurityReasons(item);
                const riskScore =
                  typeof item.riskScore === "number"
                    ? item.riskScore
                    : typeof meta.risk_score === "number"
                    ? meta.risk_score
                    : null;
                const ageHours = deriveAgeHours(item);
                const isExpired24h =
                  typeof item.isExpired24h === "boolean"
                    ? item.isExpired24h
                    : ageHours !== null && ageHours >= 24;

                const isPausedByAdmin = item.metadata?.admin_paused === true;
                const isRetryableStatus =
                  item.status === "failed" ||
                  item.status === "queued" ||
                  item.status === "pending";
                const isPausableStatus =
                  item.status === "queued" ||
                  item.status === "pending" ||
                  item.status === "processing";
                const isDeletableStatus =
                  item.status === "queued" ||
                  item.status === "pending" ||
                  item.status === "failed" ||
                  item.status === "reversed";
                const isRetryBlocked = isPausedByAdmin || RETRY_BLOCKED_STATUSES.has(secStatus);
                const isBulkSelectable =
                  (item.status === "queued" || item.status === "pending") && !isRetryBlocked;
                const isCheckEligible = item.status !== "success";
                const isCheckingThisRow = checkingRef === item.reference;

                const showTimerBadge =
                  (item.status === "queued" ||
                    item.status === "failed" ||
                    item.status === "pending") &&
                  secStatus !== "expired_restored" &&
                  !meta.auto_restored_24h &&
                  ageHours !== null;

                const secBadge = getSecurityBadgeMeta(secStatus);
                const tooltipParts = [`Security: ${secBadge.label}`];
                if (riskScore !== null) tooltipParts.push(`Risk Score: ${riskScore}`);
                if (ageHours !== null) tooltipParts.push(`Age: ${ageHours.toFixed(1)}h`);
                if (secReasons.length > 0) tooltipParts.push(`Reasons: ${secReasons.join(", ")}`);
                const secTooltip = tooltipParts.join(" · ");

                const retryDisabledTitle = isPausedByAdmin
                  ? "Retry disabled: payout is paused — click Resume first"
                  : secStatus === "blocked"
                  ? "Retry disabled: withdrawal is blocked by Security Gate"
                  : secStatus === "ledger_mismatch"
                  ? "Retry disabled: ledger integrity mismatch requires investigation"
                  : secStatus === "expired_restored"
                  ? "Retry disabled: withdrawal exceeded 24h and was auto-restored to user"
                  : "Retry this withdrawal";

                const rawAmount = parseFloat((item.amount as any) || (meta.amount as any) || 0);
                const dynamicFee =
                  meta.kora_fee ?? meta.gateway_fee ?? meta.kora_data?.fee ?? meta.transfer_fee ?? meta.fee;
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
                            : isRetryBlocked
                            ? retryDisabledTitle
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
                        {formatDisplayAccount(item)}
                      </div>
                    </td>
                    <td className={styles.td}>
                      <div className={payoutStyles.statusStack}>
                        {getStatusBadge(item.status)}
                        {isPausedByAdmin && (
                          <span
                            className={`${payoutStyles.badge} ${payoutStyles.badgeFailed}`}
                            title={item.metadata?.admin_pause_reason || "Paused by admin"}
                          >
                            <Pause size={10} /> Paused
                          </span>
                        )}
                        {showTimerBadge && (
                          <span
                            className={`${payoutStyles.timerBadge} ${
                              isExpired24h
                                ? payoutStyles.timerBadgeExpired
                                : payoutStyles.timerBadgeActive
                            }`}
                            title={
                              isExpired24h
                                ? `Exceeded 24h window (${ageHours.toFixed(1)}h elapsed) — eligible for auto-restore`
                                : `${ageHours.toFixed(1)}h elapsed since queued/failed — auto-restores at 24h`
                            }
                          >
                            <Timer size={10} />
                            <span>{isExpired24h ? "24h expired" : formatTimerLabel(ageHours)}</span>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={styles.td}>
                      <div className={payoutStyles.securityCell} title={secTooltip}>
                        <span className={`${payoutStyles.badge} ${secBadge.className}`}>
                          {secBadge.icon}
                          <span>{secBadge.label}</span>
                        </span>
                        {riskScore !== null && (
                          <span className={payoutStyles.riskMeta}>Risk {riskScore}</span>
                        )}
                      </div>
                    </td>
                    <td className={`${styles.td} ${payoutStyles.notesCell}`}>
                      {meta.queued_reason ||
                        meta.failure_reason ||
                        meta.error ||
                        item.description ||
                        "—"}
                    </td>
                    <td className={`${styles.td} ${payoutStyles.actionsCol}`}>
                      <div className={payoutStyles.rowActions}>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          icon={<FileText size={12} />}
                          onClick={() => onSelectReceipt(item)}
                          title="View & Print Payout Receipt"
                        >
                          Receipt
                        </Button>
                        {isCheckEligible && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            loading={isCheckingThisRow}
                            disabled={actionLoading || isCheckingThisRow}
                            icon={<ShieldCheck size={12} />}
                            onClick={() => onSecurityCheckRow(item.reference)}
                            title="Run live Security Gate & 24h expiry inspection"
                          >
                            Check
                          </Button>
                        )}
                        {item.status === "processing" && (
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={actionLoading}
                            icon={<RotateCw size={12} />}
                            title="Verify live status with Kora and update to Completed / Failed"
                            onClick={() => onReconcileSingle(item.reference)}
                          >
                            Sync Kora
                          </Button>
                        )}
                        {isPausableStatus &&
                          (isPausedByAdmin ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={actionLoading}
                              icon={<Play size={12} />}
                              title="Resume this paused withdrawal"
                              onClick={() => onResumeSingle(item.reference)}
                            >
                              Resume
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={actionLoading}
                              icon={<Pause size={12} />}
                              title={
                                item.status === "processing"
                                  ? "Stop automated retries on this processing payout"
                                  : "Pause this payout so cron and batches skip it"
                              }
                              onClick={() => onPauseSingle(item.reference, item.status)}
                            >
                              {item.status === "processing" ? "Stop" : "Pause"}
                            </Button>
                          ))}
                        {isRetryableStatus && (
                          <Button
                            type="button"
                            variant={item.status === "failed" ? "danger" : "primary"}
                            size="sm"
                            loading={actionLoading && !isRetryBlocked}
                            disabled={actionLoading || isRetryBlocked}
                            icon={<RotateCw size={12} />}
                            title={retryDisabledTitle}
                            onClick={() => onRetrySingle(item.reference)}
                          >
                            Retry
                          </Button>
                        )}
                        {isDeletableStatus && (
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            disabled={actionLoading}
                            icon={<Trash2 size={12} />}
                            title={
                              item.status === "queued" || item.status === "pending"
                                ? "Cancel, refund user balance (after Kora check), and remove from queue"
                                : "Remove from admin queue (audit record preserved)"
                            }
                            onClick={() => onDeleteSingle(item)}
                          >
                            Delete
                          </Button>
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
