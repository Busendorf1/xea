"use client";

import React from "react";
import {
  RefreshCw,
  Play,
  RotateCw,
  Search,
  CheckCircle2,
  X,
  AlertTriangle,
  FlaskConical,
  Eye,
  EyeOff,
} from "lucide-react";
import payoutStyles from "./AdminPayouts.module.css";

export interface PayoutMetrics {
  floatBalance: number;
  activeGateway: string;
  queuedCount: number;
  failedCount: number;
  pendingCount: number;
  processingCount: number;
  totalQueuedAmount: number;
}

interface AdminPayoutsMetricsAndActionsProps {
  metrics: PayoutMetrics;
  showBalance: boolean;
  toggleShowBalance: () => void;
  testMode: boolean;
  setTestMode: (val: boolean) => void;
  actionLoading: boolean;
  loading: boolean;
  selectedCount: number;
  manualRef: string;
  setManualRef: (val: string) => void;
  feedback: { text: string; type: "success" | "error" | "info" } | null;
  setFeedback: (val: null) => void;
  statusFilter: string;
  search: string;
  setSearch: (val: string) => void;
  onManualProcessAll: () => void;
  onBulkRetry: () => void;
  onRefresh: () => void;
  onRetrySingle: (ref: string) => void;
  onStatusFilterChange: (status: string) => void;
  onSearchSubmit: (e: React.FormEvent) => void;
}

export function AdminPayoutsMetricsAndActions({
  metrics,
  showBalance,
  toggleShowBalance,
  testMode,
  setTestMode,
  actionLoading,
  loading,
  selectedCount,
  manualRef,
  setManualRef,
  feedback,
  setFeedback,
  statusFilter,
  search,
  setSearch,
  onManualProcessAll,
  onBulkRetry,
  onRefresh,
  onRetrySingle,
  onStatusFilterChange,
  onSearchSubmit,
}: AdminPayoutsMetricsAndActionsProps) {
  const feedbackVariantClass =
    feedback?.type === "success"
      ? payoutStyles.feedbackSuccess
      : feedback?.type === "error"
      ? payoutStyles.feedbackError
      : payoutStyles.feedbackInfo;

  return (
    <>
      {/* Top Banner / Metrics */}
      <div className={payoutStyles.metricsGrid}>
        <div className={payoutStyles.metricCard}>
          <div className={payoutStyles.metricHeader}>
            <span className={payoutStyles.metricLabel}>
              Live Gateway Float ({(metrics.activeGateway || "kora").toUpperCase()})
            </span>
            <button
              type="button"
              onClick={toggleShowBalance}
              className={payoutStyles.iconToggleBtn}
              title={showBalance ? "Hide float balance" : "Show float balance"}
            >
              {showBalance ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <span className={`${payoutStyles.metricValue} ${payoutStyles.metricValuePositive}`}>
            {showBalance
              ? `₦${metrics.floatBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
              : "₦••••••••"}
          </span>
          <span
            className={`${payoutStyles.floatStatus} ${
              metrics.floatBalance > 0
                ? payoutStyles.floatStatusReady
                : payoutStyles.floatStatusEmpty
            }`}
          >
            {metrics.floatBalance > 0 ? (
              <>
                <CheckCircle2 size={13} />
                <span>Float Ready for Live Payouts</span>
              </>
            ) : (
              <>
                <AlertTriangle size={13} />
                <span>Float Empty (₦0.00) — Test Mode Ready</span>
              </>
            )}
          </span>
        </div>

        <div className={payoutStyles.metricCard}>
          <span className={`${payoutStyles.metricLabel} ${payoutStyles.metricLabelWarn}`}>
            Queued Withdrawals
          </span>
          <span className={`${payoutStyles.metricValue} ${payoutStyles.metricValueWarn}`}>
            {metrics.queuedCount}
          </span>
          <span className={payoutStyles.metricCaption}>
            Total Value:{" "}
            {showBalance
              ? `₦${metrics.totalQueuedAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
              : "₦••••••••"}
          </span>
        </div>

        <div className={payoutStyles.metricCard}>
          <span className={`${payoutStyles.metricLabel} ${payoutStyles.metricLabelDanger}`}>
            Failed Withdrawals
          </span>
          <span className={`${payoutStyles.metricValue} ${payoutStyles.metricValueDanger}`}>
            {metrics.failedCount}
          </span>
          <span className={payoutStyles.metricCaption}>Ready for instant one-click retry</span>
        </div>

        <div className={payoutStyles.metricCard}>
          <span className={`${payoutStyles.metricLabel} ${payoutStyles.metricLabelInfo}`}>
            In-Flight Processing
          </span>
          <span className={`${payoutStyles.metricValue} ${payoutStyles.metricValueInfo}`}>
            {metrics.processingCount + metrics.pendingCount}
          </span>
          <span className={payoutStyles.metricCaption}>Awaiting bank network settlement</span>
        </div>
      </div>

      {/* Action Bar */}
      <div className={payoutStyles.actionBar}>
        <div className={payoutStyles.actionGroup}>
          <button
            type="button"
            onClick={onManualProcessAll}
            disabled={actionLoading}
            className={`${payoutStyles.btnExecute} ${
              testMode ? payoutStyles.btnExecuteTest : payoutStyles.btnExecuteLive
            }`}
          >
            {testMode ? <FlaskConical size={16} /> : <Play size={16} />}
            <span>
              {actionLoading
                ? "Processing..."
                : testMode
                ? "Execute Test Payout Window"
                : "Execute Manual Payout Window"}
            </span>
          </button>

          <button
            type="button"
            onClick={onBulkRetry}
            disabled={actionLoading}
            className={payoutStyles.btnBulkRetry}
          >
            <RotateCw size={16} className={actionLoading ? payoutStyles.spin : undefined} />
            <span>
              {selectedCount > 0 ? `Retry Selected (${selectedCount})` : "Retry All Failed/Queued"}
            </span>
          </button>

          <label
            className={`${payoutStyles.testModeLabel} ${
              testMode ? payoutStyles.testModeLabelActive : ""
            } ${actionLoading ? payoutStyles.testModeLabelDisabled : ""}`}
          >
            <input
              type="checkbox"
              checked={testMode}
              disabled={actionLoading}
              onChange={(e) => setTestMode(e.target.checked)}
              className={payoutStyles.testModeCheckbox}
            />
            <FlaskConical size={14} />
            <span>{testMode ? "Test Mode: ACTIVE" : "Test Mode: OFF"}</span>
          </label>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading || actionLoading}
            className={payoutStyles.btnSecondary}
          >
            <RefreshCw size={15} className={loading ? payoutStyles.spin : undefined} />
            <span>Refresh</span>
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onRetrySingle(manualRef);
          }}
          className={payoutStyles.manualRetryForm}
        >
          <input
            type="text"
            placeholder="Retry by Reference (e.g. trsf_...)"
            value={manualRef}
            onChange={(e) => setManualRef(e.target.value)}
            className={payoutStyles.manualRefInput}
          />
          <button
            type="submit"
            disabled={actionLoading || !manualRef.trim()}
            className={payoutStyles.btnPrimary}
          >
            {actionLoading ? "Retrying..." : "Retry Payout"}
          </button>
        </form>
      </div>

      {/* Feedback Toast */}
      {feedback && (
        <div role="status" className={`${payoutStyles.feedbackBanner} ${feedbackVariantClass}`}>
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className={payoutStyles.dismissBtn}
            aria-label="Dismiss feedback"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className={payoutStyles.filterSearchBar}>
        <div className={payoutStyles.statusPills}>
          {["all", "queued", "failed", "processing", "pending", "success"].map((st) => (
            <button
              key={st}
              type="button"
              disabled={loading}
              onClick={() => onStatusFilterChange(st)}
              className={`${payoutStyles.statusPill} ${
                statusFilter === st ? payoutStyles.statusPillActive : ""
              }`}
            >
              {st}
            </button>
          ))}
        </div>

        <form onSubmit={onSearchSubmit} className={payoutStyles.searchForm}>
          <div className={payoutStyles.searchInputWrap}>
            <Search size={15} className={payoutStyles.searchIcon} />
            <input
              type="text"
              placeholder="Search email, ref, or account..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className={payoutStyles.searchInput}
            />
          </div>
          <button type="submit" disabled={loading} className={payoutStyles.btnSearch}>
            Search
          </button>
        </form>
      </div>
    </>
  );
}
