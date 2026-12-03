"use client";

import React, { useState } from "react";
import { RefreshCw, Download, Printer, ArrowDown } from "lucide-react";
import styles from "./page.module.css";
import { formatCurrency as globalFormatCurrency, convertNgnToUsd, getCurrencyConfig } from "@/lib/utils/currency";
import {
  extractEarningDetails,
  isStatementCredit,
  escapeStatementCsvCell,
} from "@/components/Statement/statementUtils";

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country, { convertFromNgn: true });

export interface AdminUserSuiteStatementTabProps {
  activeUser: any;
  userStatement: any[];
  loadingDetails: boolean;
  userActionSubmitting: boolean;
  activeActionId?: string | null;
  fetchDetails: (userId: string) => void;
  handleAdjustBalance: (user: any, amount: number) => void;
}

export function AdminUserSuiteStatementTab({
  activeUser,
  userStatement,
  loadingDetails,
  userActionSubmitting,
  activeActionId,
  fetchDetails,
  handleAdjustBalance,
}: AdminUserSuiteStatementTabProps) {
  const [downloadingCsv, setDownloadingCsv] = useState(false);

  const handleDownloadUserStatementCsv = async () => {
    if (downloadingCsv) return;
    setDownloadingCsv(true);
    try {
      const targetId = activeUser?.id ? `userId=${encodeURIComponent(activeUser.id)}` : `email=${encodeURIComponent(activeUser?.email || "")}`;
      const res = await fetch(`/api/admin/users?type=user_statement&${targetId}&exportCsv=true`, {
        cache: "no-store",
      });
      if (res.ok) {
        const csvText = await res.text();
        const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        const safeHandle = String(activeUser?.username || activeUser?.id || "user")
          .replace(/^@+/, "")
          .replace(/[^a-zA-Z0-9_-]/g, "_");
        a.href = url;
        a.download = `Paayh_Statement_${safeHandle}_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return;
      }
    } catch {
      // Fallback to client-side CSV export from loaded statement rows
    } finally {
      setDownloadingCsv(false);
    }

    if (!userStatement || userStatement.length === 0) return;
    const currencyCfg = getCurrencyConfig(activeUser?.country);
    const headers = [
      "Date & Time",
      "Transaction ID / Reference",
      "Type",
      "Description",
      `Amount (${currencyCfg.code})`,
      "Status",
    ];
    const rows = userStatement.map((tx: any) => {
      const earning = extractEarningDetails(tx);
      const isCredit = isStatementCredit(tx.type);
      const rawAmt = Number(tx.amount || 0);
      const localized = currencyCfg.code === "USD" ? convertNgnToUsd(rawAmt) : rawAmt;
      const formattedSigned = `${isCredit ? "+" : "-"}${currencyCfg.symbol}${localized.toFixed(2)}`;
      const fullDesc = earning.isEarning
        ? [
            tx.description || (earning.brandName ? `Earned from ${earning.brandName}` : "Earnings"),
            earning.brandName ? `Brand: ${earning.brandName}` : "",
            earning.categoryLabel ? `Category: ${earning.categoryLabel}` : "",
            earning.adId ? `Ad ID: ${earning.adId}` : "",
            earning.sourceLabel ? `Source: ${earning.sourceLabel}` : "",
          ]
            .filter(Boolean)
            .join(" | ")
        : tx.description || tx.reference || "";
      const typeCell = earning.isEarning && earning.sourceLabel ? `${tx.type} (${earning.sourceLabel})` : tx.type || "transaction";
      return [
        escapeStatementCsvCell(tx.created_at ? new Date(tx.created_at).toISOString() : ""),
        escapeStatementCsvCell(tx.reference || tx.id || ""),
        escapeStatementCsvCell(typeCell),
        escapeStatementCsvCell(fullDesc),
        escapeStatementCsvCell(formattedSigned),
        escapeStatementCsvCell(tx.status || "success"),
      ].join(",");
    });

    const blob = new Blob([[headers.join(","), ...rows].join("\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeHandle = String(activeUser?.username || activeUser?.id || "user")
      .replace(/^@+/, "")
      .replace(/[^a-zA-Z0-9_-]/g, "_");
    a.href = url;
    a.download = `Paayh_Statement_${safeHandle}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handlePrintUserStatement = () => {
    if (!userStatement || userStatement.length === 0) return;
    const printWin = window.open("", "_blank", "width=960,height=720");
    if (!printWin || !printWin.document) {
      window.print();
      return;
    }
    const doc = printWin.document;
    const handle = activeUser?.username ? `@${String(activeUser.username).replace(/^@+/, "")}` : activeUser?.email || "User";
    doc.title = `Paayh_Statement_${handle}`;
    while (doc.head.firstChild) doc.head.removeChild(doc.head.firstChild);
    while (doc.body.firstChild) doc.body.removeChild(doc.body.firstChild);

    const styleEl = doc.createElement("style");
    styleEl.textContent = `
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; color: #0f172a; }
      h1 { font-size: 20px; margin: 0 0 4px 0; }
      .meta { font-size: 12px; color: #475569; margin-bottom: 16px; }
      table { width: 100%; border-collapse: collapse; font-size: 12px; }
      th, td { border-bottom: 1px solid #e2e8f0; padding: 8px 6px; text-align: left; vertical-align: top; }
      th { background: #f8fafc; font-weight: 700; text-transform: uppercase; font-size: 11px; color: #475569; }
      .credit { color: #059669; font-weight: 700; }
      .debit { color: #dc2626; font-weight: 700; }
      .sub { font-size: 11px; color: #64748b; margin-top: 2px; }
    `;
    doc.head.appendChild(styleEl);

    const heading = doc.createElement("h1");
    heading.textContent = `Paayh Account Statement — ${handle}`;
    const metaDiv = doc.createElement("div");
    metaDiv.className = "meta";
    metaDiv.textContent = `Email: ${activeUser?.email || "—"} | Available Balance: ${formatCurrency(activeUser?.balance || 0, activeUser?.country)} | Generated: ${new Date().toLocaleString()}`;
    doc.body.appendChild(heading);
    doc.body.appendChild(metaDiv);

    const table = doc.createElement("table");
    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    ["Date", "Type", "Description / Ref", "Amount", "Status"].forEach((col) => {
      const th = doc.createElement("th");
      th.textContent = col;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = doc.createElement("tbody");
    userStatement.forEach((tx: any) => {
      const earning = extractEarningDetails(tx);
      const isCredit = isStatementCredit(tx.type);
      const tr = doc.createElement("tr");

      const tdDate = doc.createElement("td");
      tdDate.textContent = tx.created_at ? new Date(tx.created_at).toLocaleString() : "";
      const tdType = doc.createElement("td");
      tdType.textContent = earning.isEarning && earning.sourceLabel
        ? `Earnings (${earning.sourceLabel})`
        : String(tx.type || "transaction").replace(/_/g, " ");

      const tdDesc = doc.createElement("td");
      const mainDesc = doc.createElement("div");
      mainDesc.textContent = tx.description || tx.reference || "";
      tdDesc.appendChild(mainDesc);
      const subParts: string[] = [];
      if (tx.reference) subParts.push(`Tx ID: ${tx.reference}`);
      if (earning.brandName) subParts.push(`Brand: ${earning.brandName}`);
      if (earning.categoryLabel) subParts.push(`Category: ${earning.categoryLabel}`);
      if (earning.adId) subParts.push(`Ad ID: ${earning.adId}`);
      if (subParts.length > 0) {
        const subDiv = doc.createElement("div");
        subDiv.className = "sub";
        subDiv.textContent = subParts.join(" • ");
        tdDesc.appendChild(subDiv);
      }

      const tdAmt = doc.createElement("td");
      tdAmt.className = isCredit ? "credit" : "debit";
      tdAmt.textContent = `${isCredit ? "+" : "-"}${formatCurrency(tx.amount || 0, activeUser?.country)}`;

      const tdStatus = doc.createElement("td");
      tdStatus.textContent = tx.status || "completed";

      tr.appendChild(tdDate);
      tr.appendChild(tdType);
      tr.appendChild(tdDesc);
      tr.appendChild(tdAmt);
      tr.appendChild(tdStatus);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    doc.body.appendChild(table);

    printWin.focus();
    setTimeout(() => {
      try {
        printWin.print();
      } catch {}
    }, 120);
  };

  return (
    <>
      <div className={styles.gridTwoCol}>
        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>Available Balance</span>
          <span className={`${styles.metricValue} ${styles.textSuccess}`}>
            {formatCurrency(activeUser.balance || 0, activeUser?.country)}
          </span>
        </div>
        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>Pending Withdrawal</span>
          <span className={`${styles.metricValue} ${styles.textInfo}`}>
            {formatCurrency(activeUser.withdrawal || 0, activeUser?.country)}
          </span>
        </div>
      </div>

      {/* Quick Wallet Adjustments removed for security (prevents unauthorized admin balance disbursements) */}

      <div className={styles.flexBetweenCenter}>
        <h4 className={`${styles.modalSectionTitle} ${styles.m0Bold}`}>
          Live Statement Ledger ({userStatement.length})
        </h4>
        <div className={styles.flexRowWrapGapSm}>
          <button
            type="button"
            onClick={handleDownloadUserStatementCsv}
            disabled={loadingDetails || downloadingCsv}
            className={`${styles.btnAction} ${styles.btnSuccess} ${styles.subTabActionBtn}`}
            title="Download user's account statement as CSV"
          >
            <Download size={13} />
            {downloadingCsv ? "Downloading..." : "Download Statement (CSV)"}
          </button>
          <button
            type="button"
            onClick={handlePrintUserStatement}
            disabled={loadingDetails || userStatement.length === 0}
            className={`${styles.btnAction} ${styles.subTabActionBtn}`}
            title="Print or Save user's statement as PDF"
          >
            <Printer size={13} />
            Print / PDF
          </button>
          <button
            onClick={() => fetchDetails(activeUser.id)}
            disabled={loadingDetails}
            className={`${styles.btnAction} ${styles.subTabActionBtn}`}
          >
            <RefreshCw size={13} className={loadingDetails ? styles.spin : ""} />
            Refresh
          </button>
        </div>
      </div>

      {loadingDetails ? (
        <div className={styles.loadingText}>Loading statement records...</div>
      ) : userStatement.length === 0 ? (
        <div className={styles.emptyText}>No statement records found for this account.</div>
      ) : (
        <div className={styles.miniTableContainer}>
          <table className={styles.miniTable}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Description / Ref</th>
                <th>Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {userStatement.map((tx) => {
                const earning = extractEarningDetails(tx);
                const isCredit = isStatementCredit(tx.type);
                const isDebit = !isCredit;
                return (
                  <tr key={tx.id || tx.reference}>
                    <td>
                      {new Date(tx.created_at).toLocaleDateString("en-GB", {
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </td>
                    <td>
                      <span
                        className={styles.refCodeBold}
                        style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
                      >
                        {earning.isEarning && (
                          <ArrowDown size={12} color="#10b981" strokeWidth={2.5} />
                        )}
                        {earning.isEarning
                          ? earning.sourceLabel
                            ? `Earnings • ${earning.sourceLabel}`
                            : "Earnings"
                          : tx.type?.replace(/_/g, " ") || "transaction"}
                      </span>
                      {earning.isEarning && earning.categoryLabel && (
                        <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "2px" }}>
                          {earning.categoryLabel}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className={styles.statementDescTruncate}>
                        {tx.description || tx.reference}
                      </div>
                      <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "2px" }}>
                        {tx.reference ? `Tx ID: ${tx.reference}` : ""}
                        {earning.isEarning && earning.brandName ? ` • Brand: ${earning.brandName}` : ""}
                        {earning.isEarning && earning.adId ? ` • Ad ID: ${earning.adId}` : ""}
                      </div>
                    </td>
                    <td className={isDebit ? styles.reportTypeAdvertiser : styles.textSuccess}>
                      {isDebit ? "-" : "+"}
                      {formatCurrency(tx.amount || 0, activeUser?.country)}
                    </td>
                    <td>
                      <span
                        className={`${styles.userBadge} ${
                          tx.status === "success"
                            ? styles.monetizedYes
                            : tx.status === "pending"
                            ? styles.btnWarning
                            : styles.btnDanger
                        } ${styles.fontXs}`}
                      >
                        {tx.status || "completed"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default AdminUserSuiteStatementTab;
