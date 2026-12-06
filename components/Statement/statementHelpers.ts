import React from "react";
import {
  CategoryFilter,
  StatementTransaction,
  extractEarningDetails,
  isStatementEarning,
} from "./statementUtils";

export function computeStatementTotals(
  payments: StatementTransaction[],
  withdrawals: StatementTransaction[]
): {
  totalSent: number;
  totalReceived: number;
  totalEarnings: number;
  totalWithdrawn: number;
} {
  let sent = 0;
  let received = 0;
  let earned = 0;
  for (const p of payments) {
    if ((p.status || "").toLowerCase() === "success") {
      if (p.type === "transfer_sent") sent += Number(p.amount || 0);
      else if (p.type === "transfer_received") received += Number(p.amount || 0);
      else if (isStatementEarning(p.type)) earned += Number(p.amount || 0);
    }
  }
  const withdrawn = withdrawals
    .filter((w) => (w.status || "").toLowerCase() === "success")
    .reduce((sum, w) => sum + Number(w.amount || 0), 0);

  return {
    totalSent: sent,
    totalReceived: received,
    totalEarnings: earned,
    totalWithdrawn: withdrawn,
  };
}

export function filterStatementPayments(
  payments: StatementTransaction[],
  categoryFilter: CategoryFilter,
  normalizedSearch: string,
  normalizedStatus: string
): StatementTransaction[] {
  return payments.filter((tx) => {
    if (categoryFilter === "transfer_sent" && tx.type !== "transfer_sent") return false;
    if (categoryFilter === "transfer_received" && tx.type !== "transfer_received") return false;
    if (categoryFilter === "earning" && !isStatementEarning(tx.type)) return false;
    const earning = extractEarningDetails(tx);
    const matchesSearch =
      !normalizedSearch ||
      (tx.reference || "").toLowerCase().includes(normalizedSearch) ||
      (tx.description || "").toLowerCase().includes(normalizedSearch) ||
      (tx.type || "").toLowerCase().includes(normalizedSearch) ||
      (earning.brandName || "").toLowerCase().includes(normalizedSearch) ||
      (earning.adId || "").toLowerCase().includes(normalizedSearch) ||
      (earning.categoryLabel || "").toLowerCase().includes(normalizedSearch) ||
      (earning.sourceLabel || "").toLowerCase().includes(normalizedSearch);
    const matchesStatus =
      normalizedStatus === "all" || (tx.status || "").toLowerCase() === normalizedStatus;
    return matchesSearch && matchesStatus;
  });
}

export function filterStatementWithdrawals(
  withdrawals: StatementTransaction[],
  categoryFilter: CategoryFilter,
  normalizedSearch: string,
  normalizedStatus: string
): StatementTransaction[] {
  return withdrawals.filter((tx) => {
    const s = (tx.status || "").toLowerCase();
    if (
      categoryFilter === "pending_withdrawal" &&
      s !== "pending" &&
      s !== "processing" &&
      s !== "queued"
    ) {
      return false;
    }
    if (categoryFilter === "withdrawn" && s !== "success") return false;
    const matchesSearch =
      !normalizedSearch ||
      (tx.reference || "").toLowerCase().includes(normalizedSearch) ||
      (tx.description || "").toLowerCase().includes(normalizedSearch) ||
      (tx.type || "").toLowerCase().includes(normalizedSearch);
    const matchesStatus = normalizedStatus === "all" || s === normalizedStatus;
    return matchesSearch && matchesStatus;
  });
}

export function verifyRecentPendingTransactions(
  fetchedPayments: StatementTransaction[],
  fetchedWithdrawals: StatementTransaction[],
  setPayments: React.Dispatch<React.SetStateAction<StatementTransaction[]>>,
  setWithdrawals: React.Dispatch<React.SetStateAction<StatementTransaction[]>>
): void {
  const fifteenMinsMs = 15 * 60 * 1000;
  const isRecentPending = (tx: StatementTransaction) =>
    (tx.status === "pending" || tx.status === "processing") &&
    Date.now() - new Date(tx.created_at).getTime() < fifteenMinsMs;

  const pendingBatch = [
    ...(fetchedPayments || []).filter(isRecentPending).map((tx) => ({ tx, kind: "payment" as const })),
    ...(fetchedWithdrawals || [])
      .filter(isRecentPending)
      .map((tx) => ({ tx, kind: "withdrawal" as const })),
  ].slice(0, 5);

  if (pendingBatch.length === 0) return;

  void (async () => {
    let anyResolved = false;
    for (let i = 0; i < pendingBatch.length; i += 2) {
      const chunk = pendingBatch.slice(i, i + 2);
      await Promise.all(
        chunk.map(async ({ tx, kind }) => {
          try {
            const r = await fetch(
              `/api/payments/verify?reference=${encodeURIComponent(tx.reference)}`
            );
            const resData = await r.json().catch(() => null);
            if (resData?.success || resData?.status === "success") {
              anyResolved = true;
              if (kind === "payment") {
                setPayments((prev) =>
                  prev.map((item) =>
                    item.reference === tx.reference ? { ...item, status: "success" } : item
                  )
                );
              } else {
                setWithdrawals((prev) =>
                  prev.map((item) =>
                    item.reference === tx.reference ? { ...item, status: "success" } : item
                  )
                );
              }
            } else if (kind === "withdrawal" && resData?.status === "failed") {
              anyResolved = true;
              setWithdrawals((prev) =>
                prev.map((item) =>
                  item.reference === tx.reference ? { ...item, status: "failed" } : item
                )
              );
            }
          } catch {}
        })
      );
    }
    if (anyResolved && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:wallet-updated"));
      window.dispatchEvent(new CustomEvent("xea:notifications-updated"));
    }
  })();
}
