"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import TransactionReceiptModal from "@/components/Receipt/TransactionReceiptModal";
import {
  AdminPayoutsMetricsAndActions,
  type PayoutMetrics,
  type PayoutCapConfig,
  type PayoutCapUsage,
  type UpdateCapPayload,
} from "./AdminPayoutsMetricsAndActions";
import { AdminPayoutsTable, type PayoutItem } from "./AdminPayoutsTable";
import payoutStyles from "./AdminPayouts.module.css";

const DEFAULT_CAP_CONFIG: PayoutCapConfig = {
  hourlyCapNgn: 500000,
  dailyCapNgn: 2000000,
  instantMaxNgn: 50000,
  autoRestoreHours: 24,
  updatedBy: null,
  updatedAt: null,
};

const DEFAULT_CAP_USAGE: PayoutCapUsage = {
  globalHourlyOutflow: 0,
  globalDailyOutflow: 0,
  withdrawalsPaused: false,
};

export default function AdminPayoutsTab() {
  const [payouts, setPayouts] = useState<PayoutItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [manualRef, setManualRef] = useState("");
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(new Set());
  const [selectedReceiptPayout, setSelectedReceiptPayout] = useState<PayoutItem | null>(null);
  const [testMode, setTestMode] = useState(false);
  const [capConfig, setCapConfig] = useState<PayoutCapConfig>(DEFAULT_CAP_CONFIG);
  const [capUsage, setCapUsage] = useState<PayoutCapUsage>(DEFAULT_CAP_USAGE);
  const [capSaving, setCapSaving] = useState(false);
  const [checkingRef, setCheckingRef] = useState<string | null>(null);
  const [showBalance, setShowBalance] = useState(true);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("admin_show_balance");
      if (saved !== null) setShowBalance(saved === "true");
    } catch {}
  }, []);

  const actionLockRef = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const toggleShowBalance = () => {
    setShowBalance((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("admin_show_balance", String(next));
      } catch {}
      return next;
    });
  };

  const [metrics, setMetrics] = useState<PayoutMetrics>({
    floatBalance: 0,
    activeGateway: "kora",
    queuedCount: 0,
    failedCount: 0,
    pendingCount: 0,
    processingCount: 0,
    totalQueuedAmount: 0,
  });
  const [pagination, setPagination] = useState({
    totalPages: 1,
    totalCount: 0,
  });
  const [feedback, setFeedback] = useState<{
    text: string;
    type: "success" | "error" | "info";
  } | null>(null);

  const { alertDialog, confirmDialog } = useAdminDialog();

  const fetchCapStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/payouts/cap", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data?.success) return;
      if (data.config) {
        setCapConfig((prev) => ({
          hourlyCapNgn: Number(data.config.hourlyCapNgn ?? prev.hourlyCapNgn),
          dailyCapNgn: Number(data.config.dailyCapNgn ?? prev.dailyCapNgn),
          instantMaxNgn: Number(data.config.instantMaxNgn ?? prev.instantMaxNgn),
          autoRestoreHours: Number(data.config.autoRestoreHours ?? prev.autoRestoreHours),
          updatedBy: data.config.updatedBy ?? prev.updatedBy ?? null,
          updatedAt: data.config.updatedAt ?? prev.updatedAt ?? null,
        }));
      }
      if (data.usage) {
        setCapUsage({
          globalHourlyOutflow: Number(data.usage.globalHourlyOutflow ?? 0),
          globalDailyOutflow: Number(data.usage.globalDailyOutflow ?? 0),
          withdrawalsPaused: Boolean(data.usage.withdrawalsPaused),
        });
      }
    } catch {
      // Gracefully tolerant if cap endpoint is unavailable during render
    }
  }, []);

  const fetchPayouts = useCallback(
    async (
      targetPage = page,
      targetStatus = statusFilter,
      targetSearch = appliedSearch,
      forceRefresh = false
    ) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (!hasLoadedRef.current) setLoading(true);
      try {
        const queryParams = new URLSearchParams({
          page: targetPage.toString(),
          limit: "20",
          status: targetStatus,
          search: targetSearch,
        });
        if (forceRefresh) {
          queryParams.set("refresh", "true");
        }

        const res = await fetch(`/api/admin/payouts?${queryParams.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== requestSeqRef.current) return;

        if (res.ok && data.success) {
          setPayouts(data.payouts || []);
          setPagination({
            totalPages: data.pagination?.totalPages || 1,
            totalCount: data.pagination?.totalCount || 0,
          });
          if (data.metrics) {
            setMetrics(data.metrics);
          }
          const inlineCap = data.capConfig || data.metrics?.circuitBreakerCap;
          if (inlineCap) {
            setCapConfig((prev) => ({
              hourlyCapNgn: Number(inlineCap.hourlyCapNgn ?? prev.hourlyCapNgn),
              dailyCapNgn: Number(inlineCap.dailyCapNgn ?? prev.dailyCapNgn),
              instantMaxNgn: Number(inlineCap.instantMaxNgn ?? prev.instantMaxNgn),
              autoRestoreHours: Number(inlineCap.autoRestoreHours ?? prev.autoRestoreHours),
              updatedBy: inlineCap.updatedBy ?? prev.updatedBy ?? null,
              updatedAt: inlineCap.updatedAt ?? prev.updatedAt ?? null,
            }));
          }
          hasLoadedRef.current = true;
        } else {
          setFeedback({
            text: data.error || `Failed to fetch payouts (${res.status})`,
            type: "error",
          });
        }
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== requestSeqRef.current) return;
        setFeedback({
          text: err?.message || "Network error loading payouts",
          type: "error",
        });
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [page, statusFilter, appliedSearch]
  );

  useEffect(() => {
    fetchPayouts(page, statusFilter, appliedSearch);
  }, [page, statusFilter, appliedSearch, fetchPayouts]);

  useEffect(() => {
    fetchCapStatus();
  }, [fetchCapStatus]);

  const scrollToTopSmooth = () => {
    containerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    const trimmed = search.trim();
    setPage(1);
    if (trimmed === appliedSearch) {
      fetchPayouts(1, statusFilter, trimmed);
    } else {
      setAppliedSearch(trimmed);
    }
  };

  const handleStatusFilterChange = (status: string) => {
    if (loading) return;
    setStatusFilter(status);
    setPage(1);
    scrollToTopSmooth();
  };

  const handlePageChange = (nextPage: number) => {
    if (loading) return;
    setPage(nextPage);
    scrollToTopSmooth();
  };

  const executeBatch = async (forceTestMode = testMode) => {
    setActionLoading(true);
    setFeedback({
      text: forceTestMode
        ? "Processing payout window in Test Simulation Mode..."
        : "Dispatching payout batch to gateway...",
      type: "info",
    });
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "process_all_queued",
          allowTestMode: forceTestMode,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        setFeedback({
          text: data.message || "Manual payout batch executed!",
          type: "success",
        });
        await alertDialog(
          data.message || "Manual payout batch executed successfully!",
          "Batch Complete"
        );
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else if (data.canSimulate) {
        const runSimulation = await confirmDialog(
          "Kora Live Float balance is ₦0.00. Since this is for testing, would you like to execute in Test Simulation Mode (settles withdrawals for testing without live bank float)?",
          "Kora Float is ₦0.00",
          false
        );
        if (runSimulation) {
          setTestMode(true);
          await executeBatch(true);
        } else {
          setFeedback({ text: data.error || "Batch cancelled", type: "error" });
        }
      } else {
        setFeedback({
          text: data.error || `Failed to execute payout batch (${res.status})`,
          type: "error",
        });
        await alertDialog(data.error || "Failed to execute payout batch", "Payout Error");
      }
    } catch (e: any) {
      setFeedback({
        text: e?.message || "Error running manual payout batch",
        type: "error",
      });
      await alertDialog(e?.message || "Error running manual payout batch", "Error");
    } finally {
      setActionLoading(false);
    }
  };

  const handleManualProcessAll = async () => {
    if (actionLockRef.current || actionLoading) return;
    actionLockRef.current = true;
    try {
      const ok = await confirmDialog(
        "Are you sure you want to execute an immediate payout window for all queued & pending withdrawals?",
        "Execute Manual Payout Window"
      );
      if (!ok) return;
      await executeBatch(testMode);
    } finally {
      actionLockRef.current = false;
    }
  };

  const handleRetrySingle = async (ref: string, forceTest = testMode) => {
    if (actionLockRef.current && !forceTest) return;
    if (!ref.trim()) {
      await alertDialog("Please enter or select a valid transaction reference.", "Missing Reference");
      return;
    }

    actionLockRef.current = true;
    setActionLoading(true);
    setFeedback({ text: `Retrying payout for [${ref}]...`, type: "info" });
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "retry_single",
          reference: ref.trim(),
          allowTestMode: forceTest,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        setFeedback({
          text: data.message || `Payout [${ref}] processed!`,
          type: "success",
        });
        await alertDialog(data.message || `Payout [${ref}] processed!`, "Payout Settled");
        setManualRef("");
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else if (data.canSimulate) {
        const runSimulation = await confirmDialog(
          "Kora Live Float is ₦0.00. Would you like to process this payout in Test Simulation Mode?",
          "Kora Float Empty"
        );
        if (runSimulation) {
          setTestMode(true);
          await handleRetrySingle(ref, true);
        } else {
          setFeedback({
            text: data.error || `Retry failed for [${ref}]`,
            type: "error",
          });
        }
      } else {
        setFeedback({
          text: data.error || `Retry failed for [${ref}] (${res.status})`,
          type: "error",
        });
        await alertDialog(data.error || `Retry failed for [${ref}]`, "Retry Failed");
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Error retrying payout", type: "error" });
      await alertDialog(e?.message || "Error retrying payout", "Error");
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleBulkRetry = async (forceTest = testMode) => {
    if (actionLockRef.current && !forceTest) return;
    actionLockRef.current = true;
    try {
      const refsToRetry = Array.from(selectedRefs);
      if (!forceTest) {
        const confirmMsg =
          refsToRetry.length > 0
            ? `Retry ${refsToRetry.length} selected payout(s)?`
            : "Retry all currently failed & queued payouts?";

        const ok = await confirmDialog(confirmMsg, "Confirm Bulk Retry");
        if (!ok) return;
      }

      setActionLoading(true);
      setFeedback({ text: "Executing bulk retry...", type: "info" });
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "retry_bulk",
          references: refsToRetry.length > 0 ? refsToRetry : undefined,
          allowTestMode: forceTest,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        setFeedback({
          text: data.message || "Bulk retry completed!",
          type: "success",
        });
        await alertDialog(data.message || "Bulk retry completed!", "Bulk Retry Result");
        setSelectedRefs(new Set());
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else if (data.canSimulate) {
        const runSimulation = await confirmDialog(
          "Kora Live Float is ₦0.00. Would you like to process bulk retry in Test Simulation Mode?",
          "Run in Test Mode?"
        );
        if (runSimulation) {
          setTestMode(true);
          await handleBulkRetry(true);
        } else {
          setFeedback({ text: data.error || "Bulk retry failed", type: "error" });
        }
      } else {
        setFeedback({
          text: data.error || `Bulk retry failed (${res.status})`,
          type: "error",
        });
        await alertDialog(data.error || "Bulk retry failed", "Bulk Retry Failed");
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Bulk retry failed", type: "error" });
      await alertDialog(e?.message || "Bulk retry failed", "Error");
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleRefresh = () => {
    fetchPayouts(page, statusFilter, appliedSearch, true);
    fetchCapStatus();
  };

  const handleRefreshRef = useRef(handleRefresh);
  handleRefreshRef.current = handleRefresh;
  useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "payout-management") {
        handleRefreshRef.current();
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, []);

  const handleUpdateCap = async (payload: UpdateCapPayload): Promise<boolean> => {
    if (capSaving) return false;
    const summaryParts = [`Hourly Cap: ₦${payload.hourlyCapNgn.toLocaleString("en-NG")}`];
    if (typeof payload.dailyCapNgn === "number") {
      summaryParts.push(`Daily Cap: ₦${payload.dailyCapNgn.toLocaleString("en-NG")}`);
    }
    if (typeof payload.instantMaxNgn === "number") {
      summaryParts.push(`Instant Max: ₦${payload.instantMaxNgn.toLocaleString("en-NG")}`);
    }
    const ok = await confirmDialog(
      `Apply new withdrawal circuit breaker limits?\n${summaryParts.join(" · ")}\nReason: ${payload.reason}`,
      "Confirm Circuit Breaker Cap Update"
    );
    if (!ok) return false;

    setCapSaving(true);
    setFeedback({ text: "Updating withdrawal circuit breaker caps...", type: "info" });
    try {
      const res = await fetch("/api/admin/payouts/cap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.config) {
          setCapConfig((prev) => ({
            hourlyCapNgn: Number(data.config.hourlyCapNgn ?? payload.hourlyCapNgn),
            dailyCapNgn: Number(data.config.dailyCapNgn ?? prev.dailyCapNgn),
            instantMaxNgn: Number(data.config.instantMaxNgn ?? prev.instantMaxNgn),
            autoRestoreHours: Number(data.config.autoRestoreHours ?? prev.autoRestoreHours),
            updatedBy: data.config.updatedBy ?? prev.updatedBy ?? null,
            updatedAt: data.config.updatedAt ?? prev.updatedAt ?? null,
          }));
        }
        setFeedback({
          text:
            data.message ||
            `Circuit breaker hourly cap updated to ₦${payload.hourlyCapNgn.toLocaleString("en-NG")}.`,
          type: "success",
        });
        fetchCapStatus();
        return true;
      }
      setFeedback({
        text: data.error || `Failed to update circuit breaker cap (${res.status})`,
        type: "error",
      });
      return false;
    } catch (e: any) {
      setFeedback({
        text: e?.message || "Network error updating circuit breaker cap",
        type: "error",
      });
      return false;
    } finally {
      setCapSaving(false);
    }
  };

  const handleRestoreExpired = async () => {
    if (actionLockRef.current || actionLoading) return;
    actionLockRef.current = true;
    try {
      const ok = await confirmDialog(
        "Scan queued, failed, and pending withdrawals older than 24 hours? Each row is verified with Kora first so settled payouts are never refunded.",
        "Auto-Restore Expired Withdrawals (>24h)"
      );
      if (!ok) return;

      setActionLoading(true);
      setFeedback({
        text: "Scanning and restoring eligible withdrawals older than 24h...",
        type: "info",
      });
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restore_expired" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const restored = data.restoredCount ?? data.autoRestoredCount;
        const settled = data.settledSuccessCount;
        const summary =
          data.message ||
          `Auto-restore complete${
            typeof restored === "number" ? `: ${restored} restored` : ""
          }${typeof settled === "number" && settled > 0 ? `, ${settled} settled as success` : ""}.`;
        setFeedback({ text: summary, type: "success" });
        fetchPayouts(page, statusFilter, appliedSearch, true);
        fetchCapStatus();
      } else {
        setFeedback({
          text: data.error || `Auto-restore failed (${res.status})`,
          type: "error",
        });
      }
    } catch (e: any) {
      setFeedback({
        text: e?.message || "Error running 24h auto-restore",
        type: "error",
      });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleReconcileSingle = async (reference: string) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setActionLoading(true);
    setFeedback({ text: `Syncing "${reference}" with Kora...`, type: "info" });
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconcile_single", reference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setFeedback({
          text: data.message || `Synced "${reference}" with Kora.`,
          type: data.reconciled ? "success" : "info",
        });
        fetchPayouts(page, statusFilter, appliedSearch, true);
        fetchCapStatus();
      } else {
        setFeedback({ text: data.error || `Failed to sync "${reference}"`, type: "error" });
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Error syncing payout with Kora", type: "error" });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleToggleQueuePause = async () => {
    if (actionLockRef.current) return;
    const isPaused = capUsage.withdrawalsPaused;
    const ok = await confirmDialog(
      isPaused
        ? "Resume payout queue processing and withdrawals? (May require dual approval depending on admin tier.)"
        : "Immediately pause ALL payout queue batches and outgoing withdrawals across Web and Mobile?",
      isPaused ? "Resume Payout Queue" : "Pause Payout Queue"
    );
    if (!ok) return;

    actionLockRef.current = true;
    setActionLoading(true);
    setFeedback({
      text: isPaused ? "Resuming payout queue..." : "Pausing payout queue...",
      type: "info",
    });
    try {
      const res = await fetch("/api/admin/security-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "emergency_pause",
          reason: isPaused
            ? "Resumed from Admin Payout Queue"
            : "Paused from Admin Payout Queue",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && (data.success || data.queued)) {
        setFeedback({
          text:
            data.message ||
            (isPaused ? "Payout queue resumed." : "Payout queue paused."),
          type: "success",
        });
        await Promise.all([fetchCapStatus(), fetchPayouts(page, statusFilter, appliedSearch, true)]);
      } else {
        setFeedback({
          text: data.error || `Failed to update queue pause state (${res.status})`,
          type: "error",
        });
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Network error updating queue pause state", type: "error" });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handlePauseSingle = async (reference: string, status: string) => {
    if (actionLockRef.current) return;
    const ok = await confirmDialog(
      status === "processing"
        ? `Stop automated retries on "${reference}"? Note: if Kora already sent this transfer to the bank, it may still settle.`
        : `Pause withdrawal "${reference}"? Cron and manual payout batches will skip it until you click Resume.`,
      status === "processing" ? "Stop Processing Payout" : "Pause Queued Payout"
    );
    if (!ok) return;

    actionLockRef.current = true;
    setActionLoading(true);
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pause_single", reference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setFeedback({ text: data.message || `Paused "${reference}".`, type: "success" });
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else {
        setFeedback({ text: data.error || `Failed to pause "${reference}"`, type: "error" });
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Error pausing withdrawal", type: "error" });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleResumeSingle = async (reference: string) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setActionLoading(true);
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume_single", reference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setFeedback({ text: data.message || `Resumed "${reference}".`, type: "success" });
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else {
        setFeedback({ text: data.error || `Failed to resume "${reference}"`, type: "error" });
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Error resuming withdrawal", type: "error" });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleDeleteSingle = async (item: PayoutItem) => {
    if (actionLockRef.current) return;
    const isUnsettled = item.status === "queued" || item.status === "pending";
    const ok = await confirmDialog(
      isUnsettled
        ? `Cancel & delete "${item.reference}" (₦${Number(item.amount || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })})? Kora will be checked first — if unpaid, the full amount is refunded to ${item.user_email}'s wallet and removed from the queue.`
        : `Remove "${item.reference}" from the admin queue? The immutable audit record stays preserved in the database.`,
      isUnsettled ? "Cancel, Refund & Delete Payout" : "Delete Payout from Queue"
    );
    if (!ok) return;

    actionLockRef.current = true;
    setActionLoading(true);
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_single",
          reference: item.reference,
          allowTestMode: testMode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSelectedRefs((prev) => {
          const next = new Set(prev);
          next.delete(item.reference);
          return next;
        });
        setFeedback({ text: data.message || `Removed "${item.reference}".`, type: "success" });
        fetchPayouts(page, statusFilter, appliedSearch, true);
        fetchCapStatus();
      } else {
        setFeedback({ text: data.error || `Failed to delete "${item.reference}"`, type: "error" });
      }
    } catch (e: any) {
      setFeedback({ text: e?.message || "Error deleting withdrawal", type: "error" });
    } finally {
      setActionLoading(false);
      actionLockRef.current = false;
    }
  };

  const handleSecurityCheckRow = async (reference: string) => {
    if (!reference.trim() || checkingRef) return;
    setCheckingRef(reference);
    setFeedback({ text: `Running Security Gate check for [${reference}]...`, type: "info" });
    try {
      const res = await fetch("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "security_check", reference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const decision = String(data.decision || data.securityStatus || data.result?.decision || "inspected");
        const riskScore = data.riskScore ?? data.risk_score ?? data.result?.riskScore;
        const reasons: string[] = Array.isArray(data.reasons)
          ? data.reasons
          : Array.isArray(data.result?.reasons)
          ? data.result.reasons
          : [];
        const expired = data.isExpired24h ?? data.expired;
        const parts = [`Security check [${reference}]: ${decision.toUpperCase()}`];
        if (typeof riskScore === "number") parts.push(`risk ${riskScore}`);
        if (expired === true) parts.push("24h EXPIRED");
        if (reasons.length > 0) parts.push(`(${reasons.join(", ")})`);
        const isClean = decision === "allow" || decision === "cleared";
        setFeedback({
          text: data.message || parts.join(" · "),
          type: isClean ? "success" : decision === "block" || decision === "blocked" ? "error" : "info",
        });
        fetchPayouts(page, statusFilter, appliedSearch, true);
      } else {
        setFeedback({
          text: data.error || `Security check failed for [${reference}] (${res.status})`,
          type: "error",
        });
      }
    } catch (e: any) {
      setFeedback({
        text: e?.message || `Error checking security for [${reference}]`,
        type: "error",
      });
    } finally {
      setCheckingRef(null);
    }
  };

  const toggleSelectRef = (ref: string) => {
    setSelectedRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };

  const bulkEligiblePayouts = payouts.filter((p) => {
    const secStatus = p.securityStatus || p.metadata?.security_status || (p.metadata?.auto_restored_24h ? "expired_restored" : "unverified");
    return (
      (p.status === "queued" || p.status === "pending") &&
      !p.metadata?.admin_paused &&
      secStatus !== "blocked" &&
      secStatus !== "ledger_mismatch" &&
      secStatus !== "expired_restored"
    );
  });

  const toggleSelectAll = () => {
    if (
      bulkEligiblePayouts.length > 0 &&
      bulkEligiblePayouts.every((p) => selectedRefs.has(p.reference))
    ) {
      setSelectedRefs(new Set());
    } else {
      setSelectedRefs(new Set(bulkEligiblePayouts.map((p) => p.reference)));
    }
  };

  return (
    <div ref={containerRef} className={payoutStyles.container}>
      <AdminPayoutsMetricsAndActions
        metrics={metrics}
        capConfig={capConfig}
        capUsage={capUsage}
        capSaving={capSaving}
        showBalance={showBalance}
        toggleShowBalance={toggleShowBalance}
        testMode={testMode}
        setTestMode={setTestMode}
        actionLoading={actionLoading}
        loading={loading}
        selectedCount={selectedRefs.size}
        manualRef={manualRef}
        setManualRef={setManualRef}
        feedback={feedback}
        setFeedback={setFeedback}
        statusFilter={statusFilter}
        search={search}
        setSearch={setSearch}
        onManualProcessAll={handleManualProcessAll}
        onBulkRetry={() => handleBulkRetry()}
        onRestoreExpired={handleRestoreExpired}
        onToggleQueuePause={handleToggleQueuePause}
        onUpdateCap={handleUpdateCap}
        onRefresh={handleRefresh}
        onRetrySingle={(ref) => handleRetrySingle(ref)}
        onStatusFilterChange={handleStatusFilterChange}
        onSearchSubmit={handleSearchSubmit}
      />

      <AdminPayoutsTable
        payouts={payouts}
        loading={loading}
        actionLoading={actionLoading}
        checkingRef={checkingRef}
        selectedRefs={selectedRefs}
        toggleSelectAll={toggleSelectAll}
        toggleSelectRef={toggleSelectRef}
        onSelectReceipt={setSelectedReceiptPayout}
        onRetrySingle={(ref) => handleRetrySingle(ref)}
        onReconcileSingle={handleReconcileSingle}
        onPauseSingle={handlePauseSingle}
        onResumeSingle={handleResumeSingle}
        onDeleteSingle={handleDeleteSingle}
        onSecurityCheckRow={handleSecurityCheckRow}
        page={page}
        totalPages={pagination.totalPages}
        totalCount={pagination.totalCount}
        onPageChange={handlePageChange}
      />

      {selectedReceiptPayout && (
        <TransactionReceiptModal
          transaction={{
            ...selectedReceiptPayout,
            type: "withdrawal",
          }}
          onClose={() => setSelectedReceiptPayout(null)}
        />
      )}
    </div>
  );
}
