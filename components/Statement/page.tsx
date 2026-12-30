"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  Wallet,
  ArrowUpRight,
  ArrowDownLeft,
  Building,
  Clock,
  ArrowDown,
} from "lucide-react";
import styles from "./page.module.css";
import TransactionReceiptModal from "@/components/Receipt/TransactionReceiptModal";
import { StatementSkeleton } from "@/components/ui/PageSkeletons";
import StatementTableViews from "./StatementTableViews";
import {
  StatementHeader,
  StatementControlsBar,
  StatementStatCard,
} from "./StatementControlsBar";
import { convertNgnToUsd, getCurrencyConfig } from "@/lib/utils/currency";
import {
  StatementTransaction,
  CategoryFilter,
  extractEarningDetails,
  readStatementCache,
  escapeStatementCsvCell,
  isStatementCredit,
  formatStatementAmount,
} from "./statementUtils";
import {
  computeStatementTotals,
  filterStatementPayments,
  filterStatementWithdrawals,
  verifyRecentPendingTransactions,
} from "./statementHelpers";

export type { CategoryFilter };

export default function StatementComponent({ initialProfile }: { initialProfile?: any } = {}) {
  const [initialCache] = useState(() => readStatementCache(initialProfile?.email));
  const [profile, setProfile] = useState<any>(() => initialProfile || initialCache.profile);
  const [payments, setPayments] = useState<StatementTransaction[]>(initialCache.payments);
  const [withdrawals, setWithdrawals] = useState<StatementTransaction[]>(initialCache.withdrawals);
  const [loading, setLoading] = useState<boolean>(!initialCache.hasCachedLists);
  const [activeTab, setActiveTab] = useState<"payments" | "withdrawals">("payments");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [copiedRef, setCopiedRef] = useState<string | null>(null);
  const [selectedReceiptTx, setSelectedReceiptTx] = useState<StatementTransaction | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMoreServer, setHasMoreServer] = useState(false);
  const [loadingMoreServer, setLoadingMoreServer] = useState(false);
  const pageSize = 15;

  const inFlightFetchRef = useRef(false);
  const statementEtagRef = useRef<string | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);

  const fetchData = useCallback(async (isRefresh = false, cursorParam: string | null = null) => {
    if (inFlightFetchRef.current && !cursorParam) return;
    inFlightFetchRef.current = true;
    setErrorMessage(null);

    try {
      const refreshQuery = isRefresh ? "&refresh=true" : "";
      const cursorQuery = cursorParam ? `&cursor=${encodeURIComponent(cursorParam)}` : "";

      if (isRefresh && !cursorParam) {
        statementEtagRef.current = null;
      }

      const historyHeaders: HeadersInit = {};
      if (!cursorParam && !isRefresh && statementEtagRef.current) {
        historyHeaders["If-None-Match"] = statementEtagRef.current;
      }

      const [profileRes, unifiedRes] = await Promise.all([
        cursorParam ? Promise.resolve(null) : fetch("/api/profile").catch(() => null),
        fetch(`/api/payments/history?type=all${refreshQuery}${cursorQuery}`, {
          headers: historyHeaders,
        }),
      ]);

      let newProfile = profile || initialProfile;
      let newPayments = payments;
      let newWithdrawals = withdrawals;

      if (profileRes && profileRes.ok) {
        const parsedProfile = await profileRes.json().catch(() => null);
        if (parsedProfile) {
          newProfile = parsedProfile;
          setProfile(parsedProfile);
        }
      }

      if (unifiedRes.status === 304) {
        return;
      }

      if (!unifiedRes.ok) {
        const errPayload = await unifiedRes.json().catch(() => null);
        throw new Error(errPayload?.error || `Unable to load statement (${unifiedRes.status})`);
      }

      if (!cursorParam) {
        const nextEtag = unifiedRes.headers.get("etag");
        if (nextEtag) {
          statementEtagRef.current = nextEtag;
        }
      }

      const unifiedData = await unifiedRes.json().catch(() => null);
      const fetchedPayments: StatementTransaction[] = Array.isArray(unifiedData?.payments)
        ? unifiedData.payments
        : Array.isArray(unifiedData)
        ? unifiedData
        : [];
      const fetchedWithdrawals: StatementTransaction[] = Array.isArray(unifiedData?.withdrawals)
        ? unifiedData.withdrawals
        : [];

      if (cursorParam) {
        setPayments((prev) => {
          const existing = new Set(prev.map((p) => p.id));
          return [...prev, ...fetchedPayments.filter((p) => !existing.has(p.id))];
        });
        setWithdrawals((prev) => {
          const existing = new Set(prev.map((w) => w.id));
          return [...prev, ...fetchedWithdrawals.filter((w) => !existing.has(w.id))];
        });
      } else {
        newPayments = fetchedPayments;
        newWithdrawals = fetchedWithdrawals;
        setPayments(newPayments);
        setWithdrawals(newWithdrawals);

        try {
          const cacheEmail = String(newProfile?.email || initialProfile?.email || "")
            .toLowerCase()
            .trim();
          sessionStorage.setItem(
            "paayh_statement_cache",
            JSON.stringify({
              email: cacheEmail,
              profile: newProfile,
              payments: newPayments,
              withdrawals: newWithdrawals,
            })
          );
        } catch {}
      }

      setNextCursor(typeof unifiedData?.nextCursor === "string" ? unifiedData.nextCursor : null);
      setHasMoreServer(Boolean(unifiedData?.hasMore && unifiedData?.nextCursor));

      verifyRecentPendingTransactions(
        fetchedPayments,
        fetchedWithdrawals,
        setPayments,
        setWithdrawals
      );
    } catch (err: any) {
      console.error("❌ Error fetching statement data:", err);
      setErrorMessage(err?.message || "Failed to load statement records. Please try again.");
    } finally {
      inFlightFetchRef.current = false;
      setLoading(false);
      setRefreshing(false);
      setLoadingMoreServer(false);
    }
  }, [initialProfile, payments, profile, withdrawals]);

  const hasPendingTransactions = useMemo(() => {
    const isPendingStatus = (s?: string) => {
      const lower = (s || "").toLowerCase();
      return lower === "pending" || lower === "processing" || lower === "queued";
    };
    return (
      payments.some((p) => isPendingStatus(p.status)) ||
      withdrawals.some((w) => isPendingStatus(w.status))
    );
  }, [payments, withdrawals]);

  useEffect(() => {
    fetchData();

    const handleStatementRefresh = () => {
      fetchData(true);
    };

    const handleVisibilityOrFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        fetchData(false);
      }
    };

    window.addEventListener("paayh:payment_verified", handleStatementRefresh);
    window.addEventListener("paayh:transfer_completed", handleStatementRefresh);
    window.addEventListener("paayh:balance_updated", handleStatementRefresh);
    window.addEventListener("xea:wallet-updated", handleStatementRefresh);
    window.addEventListener("xea:live-balance-sync", handleStatementRefresh);
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      window.removeEventListener("paayh:payment_verified", handleStatementRefresh);
      window.removeEventListener("paayh:transfer_completed", handleStatementRefresh);
      window.removeEventListener("paayh:balance_updated", handleStatementRefresh);
      window.removeEventListener("xea:wallet-updated", handleStatementRefresh);
      window.removeEventListener("xea:live-balance-sync", handleStatementRefresh);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Visibility-gated conditional ETag polling (10s when pending txs exist, 25s steady-state, stopped when hidden)
  useEffect(() => {
    const pollMs = hasPendingTransactions ? 10_000 : 25_000;
    let interval: ReturnType<typeof setInterval> | null = null;

    const startPoll = () => {
      if (interval) clearInterval(interval);
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      interval = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        fetchData(false);
      }, pollMs);
    };

    startPoll();

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        startPoll();
      } else if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPendingTransactions]);

  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    fetchData(true);
  };

  const handleLoadMoreServer = () => {
    if (!nextCursor || loadingMoreServer) return;
    setLoadingMoreServer(true);
    fetchData(false, nextCursor);
  };

  const handleCopy = async (ref: string) => {
    try {
      await navigator.clipboard.writeText(ref);
      setCopiedRef(ref);
      setTimeout(() => setCopiedRef(null), 2000);
    } catch {
      setErrorMessage("Could not copy reference to clipboard.");
    }
  };

  const scrollToTableTop = () => {
    try {
      controlsRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch {}
  };

  const { totalSent, totalReceived, totalEarnings, totalWithdrawn } = useMemo(
    () => computeStatementTotals(payments, withdrawals),
    [payments, withdrawals]
  );

  const normalizedSearch = searchTerm.toLowerCase();
  const normalizedStatus = statusFilter.toLowerCase();

  const handleCardClick = (cat: CategoryFilter) => {
    if (categoryFilter === cat) {
      setCategoryFilter("all");
    } else {
      setCategoryFilter(cat);
      if (cat === "pending_withdrawal" || cat === "withdrawn") {
        setActiveTab("withdrawals");
      } else if (cat === "transfer_sent" || cat === "transfer_received" || cat === "earning") {
        setActiveTab("payments");
      }
    }
    setCurrentPage(1);
    scrollToTableTop();
  };

  const handleCardKeyDown = (e: React.KeyboardEvent, cat: CategoryFilter) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleCardClick(cat);
    }
  };

  const filteredPayments = useMemo(
    () => filterStatementPayments(payments, categoryFilter, normalizedSearch, normalizedStatus),
    [payments, normalizedSearch, normalizedStatus, categoryFilter]
  );

  const filteredWithdrawals = useMemo(
    () =>
      filterStatementWithdrawals(withdrawals, categoryFilter, normalizedSearch, normalizedStatus),
    [withdrawals, normalizedSearch, normalizedStatus, categoryFilter]
  );

  const currentList = activeTab === "payments" ? filteredPayments : filteredWithdrawals;
  const totalPages = Math.max(1, Math.ceil(currentList.length / pageSize));
  const validPage = Math.min(currentPage, totalPages);
  const startIndex = (validPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, currentList.length);

  const paginatedPayments = useMemo(
    () => filteredPayments.slice(startIndex, startIndex + pageSize),
    [filteredPayments, startIndex, pageSize]
  );
  const paginatedWithdrawals = useMemo(
    () => filteredWithdrawals.slice(startIndex, startIndex + pageSize),
    [filteredWithdrawals, startIndex, pageSize]
  );

  const handleDownloadCSV = () => {
    const dataToExport = activeTab === "payments" ? filteredPayments : filteredWithdrawals;
    if (!dataToExport || dataToExport.length === 0) return;

    const currencyCfg = getCurrencyConfig(profile?.country);
    const headers =
      activeTab === "payments"
        ? ["Date & Time", "Reference", "Type", "Description", `Amount (${currencyCfg.code})`, "Status"]
        : ["Date & Time", "Reference", "Destination Account", `Amount (${currencyCfg.code})`, "Status"];

    const rows = dataToExport.map((tx) => {
      const formattedDate = escapeStatementCsvCell(new Date(tx.created_at).toLocaleString("en-US"));
      const ref = escapeStatementCsvCell(tx.reference);
      const earning = extractEarningDetails(tx);
      const enrichedDesc = earning.isEarning
        ? [
            tx.description || (earning.brandName ? `Earned from ${earning.brandName}` : "Earnings"),
            earning.brandName ? `Brand: ${earning.brandName}` : "",
            earning.categoryLabel ? `Category: ${earning.categoryLabel}` : "",
            earning.adId ? `Ad ID: ${earning.adId}` : "",
            earning.sourceLabel ? `Source: ${earning.sourceLabel}` : "",
          ]
            .filter(Boolean)
            .join(" | ")
        : tx.description || "";
      const desc = escapeStatementCsvCell(enrichedDesc);
      const status = escapeStatementCsvCell(tx.status);
      const rawAmt = Number(tx.amount || 0);
      const localizedAbs = currencyCfg.code === "USD" ? convertNgnToUsd(rawAmt) : rawAmt;

      if (activeTab === "payments") {
        const typeLabel =
          earning.isEarning && earning.sourceLabel ? `${tx.type} (${earning.sourceLabel})` : tx.type;
        const type = escapeStatementCsvCell(typeLabel);
        const amt = isStatementCredit(tx.type) ? localizedAbs : -localizedAbs;
        return [formattedDate, ref, type, desc, amt, status].join(",");
      }
      return [formattedDate, ref, desc, -localizedAbs, status].join(",");
    });

    const blob = new Blob([[headers.join(","), ...rows].join("\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Paayh_Statement_${activeTab}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handlePageChange = (nextPage: number) => {
    setCurrentPage(nextPage);
    scrollToTableTop();
  };

  const handleTabChange = (tab: "payments" | "withdrawals") => {
    setActiveTab(tab);
    if (
      tab === "payments" &&
      (categoryFilter === "pending_withdrawal" || categoryFilter === "withdrawn")
    ) {
      setCategoryFilter("all");
    } else if (
      tab === "withdrawals" &&
      (categoryFilter === "transfer_sent" ||
        categoryFilter === "transfer_received" ||
        categoryFilter === "earning")
    ) {
      setCategoryFilter("all");
    }
    handlePageChange(1);
  };

  return (
    <main className={`${styles.container} notranslate`} translate="no" lang="en" dir="ltr">
      <StatementHeader
        loading={loading}
        refreshing={refreshing}
        hasExportableRows={currentList.length > 0}
        onDownloadCSV={handleDownloadCSV}
        onRefresh={handleRefresh}
      />

      {errorMessage && (
        <div role="alert" className={styles.errorBanner}>
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className={styles.errorRetryBtn}
          >
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <StatementSkeleton />
      ) : (
        <>
          <div className={styles.statsGrid}>
            <StatementStatCard
              active={categoryFilter === "all"}
              onClick={() => handleCardClick("all")}
              onKeyDown={(e) => handleCardKeyDown(e, "all")}
              title="Click to view all transactions"
              icon={<Wallet size={18} color="var(--primary)" />}
              label="Available Balance"
              value={formatStatementAmount(profile?.balance ?? 0, profile?.country)}
            />

            <div
              className={`${styles.statCard} ${categoryFilter === "earning" ? styles.statCardActive : ""}`}
              onClick={() => handleCardClick("earning")}
              onKeyDown={(e) => handleCardKeyDown(e, "earning")}
              role="button"
              tabIndex={0}
              title="Click to sieve statement by Ad & Poll Earnings"
            >
              <div className={styles.statIconWrap}>
                <ArrowDown size={18} color="#10b981" strokeWidth={2.5} />
              </div>
              <div className={styles.statContent}>
                <div className={styles.statLabel}>Earnings</div>
                <div className={styles.statValue}>
                  {formatStatementAmount(totalEarnings, profile?.country)}
                </div>
              </div>
            </div>

            <StatementStatCard
              active={categoryFilter === "pending_withdrawal"}
              onClick={() => handleCardClick("pending_withdrawal")}
              onKeyDown={(e) => handleCardKeyDown(e, "pending_withdrawal")}
              title="Click to sieve statement by Pending Withdrawals"
              icon={<Clock size={18} color="var(--primary)" />}
              label="Pending Withdrawal"
              value={formatStatementAmount(profile?.withdrawal ?? 0, profile?.country)}
            />

            <StatementStatCard
              active={categoryFilter === "transfer_sent"}
              onClick={() => handleCardClick("transfer_sent")}
              onKeyDown={(e) => handleCardKeyDown(e, "transfer_sent")}
              title="Click to sieve statement by Sent Money"
              icon={<ArrowUpRight size={18} color="var(--danger)" />}
              label="Total P2P Sent"
              value={formatStatementAmount(totalSent, profile?.country)}
            />

            <StatementStatCard
              active={categoryFilter === "transfer_received"}
              onClick={() => handleCardClick("transfer_received")}
              onKeyDown={(e) => handleCardKeyDown(e, "transfer_received")}
              title="Click to sieve statement by Received Money"
              icon={<ArrowDownLeft size={18} color="var(--primary)" />}
              label="Total P2P Received"
              value={formatStatementAmount(totalReceived, profile?.country)}
            />

            <StatementStatCard
              active={categoryFilter === "withdrawn"}
              onClick={() => handleCardClick("withdrawn")}
              onKeyDown={(e) => handleCardKeyDown(e, "withdrawn")}
              title="Click to sieve statement by Completed Withdrawals"
              icon={<Building size={18} color="var(--primary)" />}
              label="Total Withdrawn"
              value={formatStatementAmount(totalWithdrawn, profile?.country)}
            />
          </div>

          <StatementControlsBar
            controlsRef={controlsRef}
            activeTab={activeTab}
            categoryFilter={categoryFilter}
            paymentsCount={payments.length}
            withdrawalsCount={withdrawals.length}
            searchTerm={searchTerm}
            statusFilter={statusFilter}
            onTabChange={handleTabChange}
            onSearchChange={(val) => {
              setSearchTerm(val);
              setCurrentPage(1);
            }}
            onStatusChange={(val) => {
              setStatusFilter(val);
              setCurrentPage(1);
            }}
          />

          <StatementTableViews
            activeTab={activeTab}
            userCountry={profile?.country}
            filteredPayments={filteredPayments}
            filteredWithdrawals={filteredWithdrawals}
            paginatedPayments={paginatedPayments}
            paginatedWithdrawals={paginatedWithdrawals}
            copiedRef={copiedRef}
            onCopy={handleCopy}
            onSelectReceipt={setSelectedReceiptTx}
            currentListLength={currentList.length}
            startIndex={startIndex}
            endIndex={endIndex}
            totalPages={totalPages}
            validPage={validPage}
            onPageChange={handlePageChange}
            hasMoreServer={hasMoreServer}
            loadingMoreServer={loadingMoreServer}
            onLoadMoreServer={handleLoadMoreServer}
          />
        </>
      )}

      {selectedReceiptTx && (
        <TransactionReceiptModal
          transaction={selectedReceiptTx}
          onClose={() => setSelectedReceiptTx(null)}
          currentUserEmail={profile?.email}
          currentUserCountry={profile?.country}
          currentUserName={
            profile?.username
              ? `@${String(profile.username).replace(/^@+/, "").trim()}`
              : profile?.firstName
              ? `${profile.firstName} ${profile.lastName || ""}`.trim()
              : undefined
          }
        />
      )}
    </main>
  );
}
