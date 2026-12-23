"use client";

import React, { useState, useEffect } from "react";
import {
  X,
  Download,
  Copy,
  Check,
  CheckCircle2,
  Clock,
  AlertCircle,
  RotateCcw,
  Building2,
  ArrowDown,
} from "lucide-react";
import styles from "./TransactionReceiptModal.module.css";
import Button from "@/components/ui/Button";
import { formatCurrency } from "@/lib/utils/currency";
import { openPrintableReceiptWindow } from "./receiptPrintBuilder";
import {
  buildPrintableReceiptPayload,
  ReceiptTransaction,
  resolveReceiptData,
} from "./receiptFormatters";

export type { ReceiptTransaction };

interface TransactionReceiptModalProps {
  transaction: ReceiptTransaction | null;
  onClose: () => void;
  currentUserEmail?: string;
  currentUserName?: string;
  currentUserCountry?: string | null;
}

export default function TransactionReceiptModal({
  transaction,
  onClose,
  currentUserEmail,
  currentUserName,
  currentUserCountry,
}: TransactionReceiptModalProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  if (!transaction) return null;

  const txTypeLower = String(transaction.type || "").toLowerCase().trim();
  const isEarning =
    txTypeLower === "earning" ||
    txTypeLower === "earn" ||
    txTypeLower === "ad_earning" ||
    txTypeLower === "poll_earning";

  const data = resolveReceiptData(
    transaction,
    currentUserEmail,
    currentUserName,
    currentUserCountry
  );
  const earningSourceLabel = data.earningSourceLabel;
  const formatNaira = (val: number) =>
    formatCurrency(val, currentUserCountry, { convertFromNgn: true });
  const typeLabel = isEarning
    ? earningSourceLabel
      ? `Earnings (${earningSourceLabel})`
      : "Earnings"
    : data.typeLabel;

  const handleCopyRef = () => {
    if (!transaction.reference) return;
    navigator.clipboard.writeText(transaction.reference);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const getStatusBadge = (status: string) => {
    const s = (status || "").toLowerCase();
    if (s === "success" || s === "completed") {
      return (
        <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
          <CheckCircle2 size={13} /> Completed
        </span>
      );
    }
    if (s === "queued") {
      return (
        <span className={`${styles.statusBadge} ${styles.statusPending}`}>
          <Clock size={13} /> Queued (Scheduled Window)
        </span>
      );
    }
    if (s === "pending" || s === "processing") {
      return (
        <span className={`${styles.statusBadge} ${styles.statusPending}`}>
          <Clock size={13} /> Processing
        </span>
      );
    }
    if (s === "reversed") {
      return (
        <span className={`${styles.statusBadge} ${styles.statusReversed}`}>
          <RotateCcw size={13} /> Reversed (Balance Refunded)
        </span>
      );
    }
    return (
      <span className={`${styles.statusBadge} ${styles.statusFailed}`}>
        <AlertCircle size={13} />{" "}
        {data.isWithdrawal ? "Failed (Balance Refunded)" : "Failed"}
      </span>
    );
  };

  const handlePrint = () => {
    const printContent = document.getElementById("paayh-receipt-voucher");
    if (!printContent) {
      window.print();
      return;
    }

    const opened = openPrintableReceiptWindow(
      buildPrintableReceiptPayload(transaction, data)
    );

    if (!opened) {
      window.print();
    }
  };

  const statusLower = transaction.status?.toLowerCase();

  return (
    <div className={styles.overlay} onClick={onClose} role="presentation">
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Transaction Receipt"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          className={styles.closeBtn}
          title="Close Receipt"
          aria-label="Close Receipt"
        >
          <X size={18} />
        </button>

        <div id="paayh-receipt-voucher" className={`${styles.receiptCard} notranslate`} translate="no" lang="en" dir="ltr">
          <div className={styles.receiptHeader}>
            <div className={styles.brandBox}>
              <span className={styles.brandLogo}>Paayh</span>
            </div>
            <div className={styles.headerRight}>
              <div className={styles.receiptLabel}>Transaction Receipt</div>
            </div>
          </div>

          <div className={styles.amountBox}>
            <span className={styles.amountLabel}>
              {data.isCredit ? "Amount Credited" : "Amount Paid / Transferred"}
            </span>
            <div className={styles.amountFigure}>
              {data.isEarning && (
                <ArrowDown
                  size={18}
                  color="#10b981"
                  strokeWidth={2.5}
                  className={styles.earningArrowIcon}
                  aria-hidden="true"
                />
              )}
              <span className={data.isCredit ? styles.creditSign : styles.debitSign}>
                {data.isCredit ? "+ " : "- "}
              </span>
              {formatNaira(data.rawAmount)}
            </div>
          </div>

          <div className={styles.statusRow}>
            <span className={styles.statusRowLabel}>Transaction Status</span>
            {getStatusBadge(transaction.status)}
          </div>

          <div className={styles.detailsList}>
            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>Payment For</span>
              <span className={styles.detailValue} title={data.purpose}>
                {data.purpose}
              </span>
            </div>

            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>Transaction Type</span>
              <span
                className={
                  data.isEarning
                    ? `${styles.detailValue} ${styles.detailValueEarning}`
                    : styles.detailValue
                }
              >
                {data.isEarning && (
                  <ArrowDown
                    size={13}
                    color="#10b981"
                    strokeWidth={2.5}
                    aria-hidden="true"
                  />
                )}
                {typeLabel}
              </span>
            </div>

            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>Timestamp</span>
              <span className={styles.detailValue}>{data.formattedDateTime}</span>
            </div>

            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>Reference</span>
              <div className={styles.refValBox}>
                <span className={styles.refText}>{transaction.reference}</span>
                <button
                  type="button"
                  onClick={handleCopyRef}
                  className={styles.copyBtn}
                  title="Copy Reference"
                >
                  {copied ? <Check size={12} color="#10b981" /> : <Copy size={12} />}
                </button>
              </div>
            </div>

            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>
                {data.isEarning ? "Credited To" : "Paid By"}
              </span>
              <span className={styles.detailValue}>{data.payerUsername}</span>
            </div>

            {data.isEarning && data.earningBrandName && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Earned From (Brand)</span>
                <span className={styles.detailValue}>{data.earningBrandName}</span>
              </div>
            )}

            {data.isEarning && data.earningCategoryLabel && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Ad Category</span>
                <span className={styles.detailValue}>{data.earningCategoryLabel}</span>
              </div>
            )}

            {data.isEarning && data.earningSourceLabel && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Earning Source</span>
                <span className={styles.detailValue}>{data.earningSourceLabel}</span>
              </div>
            )}

            {data.isEarning && data.earningAdId && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Ad ID</span>
                <span className={`${styles.detailValue} ${styles.monoValue}`}>
                  {data.earningAdId}
                </span>
              </div>
            )}

            {data.destinationBank && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Destination Bank</span>
                <span className={styles.detailValue}>
                  <Building2 size={13} className={styles.inlineIcon} />
                  {data.destinationBank}
                </span>
              </div>
            )}

            {data.destinationAccount && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Account Number</span>
                <span className={styles.detailValue}>{data.destinationAccount}</span>
              </div>
            )}

            {data.destinationName && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Beneficiary Name</span>
                <span className={styles.detailValue}>{data.destinationName}</span>
              </div>
            )}

            {data.recipientUsername &&
              data.recipientUsername !== data.destinationName && (
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Recipient</span>
                  <span className={styles.detailValue}>{data.recipientUsername}</span>
                </div>
              )}

            {data.koraFee > 0 && data.paayhFee > 0 ? (
              <>
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Bank Transfer Fee (Kora)</span>
                  <span className={`${styles.detailValue} ${styles.chargeValue}`}>
                    {data.formatNaira(data.koraFee)}
                  </span>
                </div>
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Paayh Service Fee</span>
                  <span className={`${styles.detailValue} ${styles.chargeValue}`}>
                    {data.formatNaira(data.paayhFee)}
                  </span>
                </div>
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Total Charges</span>
                  <span className={`${styles.detailValue} ${styles.chargeValue}`}>
                    {data.formatNaira(data.charge)}
                  </span>
                </div>
              </>
            ) : (
              data.charge > 0 && (
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Withdrawal Charge</span>
                  <span className={`${styles.detailValue} ${styles.chargeValue}`}>
                    {data.formatNaira(data.charge)}
                  </span>
                </div>
              )
            )}

            {data.discount > 0 && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Discount</span>
                <span className={`${styles.detailValue} ${styles.discountValue}`}>
                  -{data.formatNaira(data.discount)}
                </span>
              </div>
            )}

            {(data.charge > 0 || data.discount > 0) && (
              <div className={`${styles.detailRow} ${styles.netRow}`}>
                <span className={styles.netLabel}>
                  {data.isWithdrawal ? "You Received" : "Net Settled Amount"}
                </span>
                <span className={styles.netValue}>
                  {data.formatNaira(data.netAmount)}
                </span>
              </div>
            )}

            {data.gatewayRef && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Gateway Ref</span>
                <span className={styles.detailValue}>{data.gatewayRef}</span>
              </div>
            )}

            {statusLower === "queued" && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>Queue Status</span>
                <span className={styles.detailValue}>
                  {data.meta.queued_reason ||
                    "Queued for next scheduled batch disbursement"}
                </span>
              </div>
            )}

            {data.isWithdrawal &&
              (statusLower === "failed" || statusLower === "reversed") && (
                <div className={styles.detailRow}>
                  <span className={styles.detailLabel}>Refund Protection</span>
                  <span className={`${styles.detailValue} ${styles.refundRestoredValue}`}>
                    {formatNaira(data.rawAmount)} Restored to Wallet
                  </span>
                </div>
              )}
          </div>

          <div className={styles.receiptFooter}>
            <span className={styles.footerRef}>Paayh</span>
          </div>
        </div>

        <div className={styles.actionRow}>
          <Button
            type="button"
            variant="primary"
            size="md"
            onClick={handlePrint}
            className={styles.downloadActionBtn}
            title="Download or Print Receipt as PDF"
            icon={<Download size={15} />}
          >
            Download Receipt (PDF)
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={handleCopyRef}
            className={styles.copyActionBtn}
            title="Copy Transaction Reference"
            icon={copied ? <Check size={14} color="#10b981" /> : <Copy size={14} />}
          >
            {copied ? "Copied Reference" : "Copy Reference"}
          </Button>
        </div>
      </div>
    </div>
  );
}
