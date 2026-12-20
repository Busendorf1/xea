"use client";

import React from "react";
import {
  Download,
  Filter,
  RotateCw,
  ArrowUpRight,
  ArrowDownLeft,
  Eye,
  EyeOff,
  X,
} from "lucide-react";
import Button from "@/components/ui/Button";
import stmtStyles from "./AdminMasterStatement.module.css";

export interface StatementMetrics {
  totalInflows: number;
  totalOutflows: number;
  netPlatformFlow: number;
  totalSuccessfulCount: number;
}

interface AdminMasterStatementFiltersProps {
  metrics: StatementMetrics;
  showBalance: boolean;
  toggleShowBalance: () => void;
  emailFilter: string;
  setEmailFilter: (v: string) => void;
  referenceFilter: string;
  setReferenceFilter: (v: string) => void;
  typeFilter: string;
  onTypeFilterChange: (v: string) => void;
  statusFilter: string;
  onStatusFilterChange: (v: string) => void;
  yearFilter: string;
  setYearFilter: (v: string) => void;
  startDate: string;
  setStartDate: (v: string) => void;
  endDate: string;
  setEndDate: (v: string) => void;
  loading: boolean;
  exporting: boolean;
  errorMessage: string | null;
  setErrorMessage: (v: string | null) => void;
  onApplyFilter: (e: React.FormEvent) => void;
  onResetFilters: () => void;
  onExportCsv: () => void;
  onRefresh: () => void;
}

export function AdminMasterStatementFilters({
  metrics,
  showBalance,
  toggleShowBalance,
  emailFilter,
  setEmailFilter,
  referenceFilter,
  setReferenceFilter,
  typeFilter,
  onTypeFilterChange,
  statusFilter,
  onStatusFilterChange,
  yearFilter,
  setYearFilter,
  startDate,
  setStartDate,
  endDate,
  setEndDate,
  loading,
  exporting,
  errorMessage,
  setErrorMessage,
  onApplyFilter,
  onResetFilters,
  onExportCsv,
  onRefresh,
}: AdminMasterStatementFiltersProps) {
  return (
    <>
      {/* Financial Overview Cards */}
      <div className={stmtStyles.metricsGrid}>
        <div className={stmtStyles.metricCard}>
          <div className={stmtStyles.metricHeader}>
            <span className={stmtStyles.metricLabel}>Total Platform Inflows</span>
            <div className={stmtStyles.metricHeaderActions}>
              <button
                type="button"
                onClick={toggleShowBalance}
                className={stmtStyles.iconToggleBtn}
                title={showBalance ? "Hide balance figures" : "Show balance figures"}
                aria-label={showBalance ? "Hide balance figures" : "Show balance figures"}
              >
                {showBalance ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <div className={`${stmtStyles.metricIconBadge} ${stmtStyles.metricIconInflow}`}>
                <ArrowDownLeft size={16} />
              </div>
            </div>
          </div>
          <span className={`${stmtStyles.metricValue} ${stmtStyles.metricValueInflow}`}>
            {showBalance
              ? `₦${metrics.totalInflows.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
              : "₦••••••••"}
          </span>
          <span className={stmtStyles.metricCaption}>
            Ads, Highlights, Monetization & Fees
          </span>
        </div>

        <div className={stmtStyles.metricCard}>
          <div className={stmtStyles.metricHeader}>
            <span className={stmtStyles.metricLabel}>Total Platform Outflows</span>
            <div className={`${stmtStyles.metricIconBadge} ${stmtStyles.metricIconOutflow}`}>
              <ArrowUpRight size={16} />
            </div>
          </div>
          <span className={`${stmtStyles.metricValue} ${stmtStyles.metricValueOutflow}`}>
            {showBalance
              ? `₦${metrics.totalOutflows.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
              : "₦••••••••"}
          </span>
          <span className={stmtStyles.metricCaption}>
            Total User Withdrawals Disbursed
          </span>
        </div>

        <div className={stmtStyles.metricCard}>
          <div className={stmtStyles.metricHeader}>
            <span className={stmtStyles.metricLabel}>Net Platform Balance</span>
          </div>
          <span
            className={`${stmtStyles.metricValue} ${
              metrics.netPlatformFlow >= 0
                ? stmtStyles.metricValueNeutral
                : stmtStyles.metricValueOutflow
            }`}
          >
            {showBalance
              ? `₦${metrics.netPlatformFlow.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
              : "₦••••••••"}
          </span>
          <span className={stmtStyles.metricCaption}>
            Inflows minus completed outflows
          </span>
        </div>

        <div className={stmtStyles.metricCard}>
          <span className={stmtStyles.metricLabel}>Settled Transactions</span>
          <span className={`${stmtStyles.metricValue} ${stmtStyles.metricValueNeutral}`}>
            {metrics.totalSuccessfulCount.toLocaleString()}
          </span>
          <span className={stmtStyles.metricCaption}>Master payments record count</span>
        </div>
      </div>

      {/* Advanced Filter Panel */}
      <form onSubmit={onApplyFilter} className={stmtStyles.filterForm}>
        <div className={stmtStyles.filterGrid}>
          <div>
            <label className={stmtStyles.filterLabel}>Account Email</label>
            <input
              type="text"
              placeholder="e.g. user@example.com"
              value={emailFilter}
              onChange={(e) => setEmailFilter(e.target.value)}
              className={stmtStyles.filterInput}
            />
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>Transaction Reference ID</label>
            <input
              type="text"
              placeholder="e.g. trsf_... or kora_..."
              value={referenceFilter}
              onChange={(e) => setReferenceFilter(e.target.value)}
              className={stmtStyles.filterInput}
            />
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>Transaction Type</label>
            <select
              value={typeFilter}
              onChange={(e) => onTypeFilterChange(e.target.value)}
              className={stmtStyles.filterInput}
            >
              <option value="all">All Types</option>
              <option value="earning">Earnings</option>
              <option value="withdrawal">Withdrawals</option>
              <option value="campaigns">Ads & Highlights</option>
              <option value="transfers">P2P Transfers</option>
              <option value="monetization">Monetization</option>
            </select>
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>Status</label>
            <select
              value={statusFilter}
              onChange={(e) => onStatusFilterChange(e.target.value)}
              className={stmtStyles.filterInput}
            >
              <option value="all">All Statuses</option>
              <option value="success">Completed (Success)</option>
              <option value="queued">Queued</option>
              <option value="processing">Processing</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
            </select>
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>Year</label>
            <select
              value={yearFilter}
              onChange={(e) => setYearFilter(e.target.value)}
              className={stmtStyles.filterInput}
            >
              <option value="">Any Year</option>
              <option value="2026">2026</option>
              <option value="2025">2025</option>
              <option value="2024">2024</option>
            </select>
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>From Date</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className={stmtStyles.filterInput}
            />
          </div>

          <div>
            <label className={stmtStyles.filterLabel}>To Date</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className={stmtStyles.filterInput}
            />
          </div>
        </div>

        <div className={stmtStyles.filterActionsBar}>
          <div className={stmtStyles.buttonGroup}>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={loading}
              disabled={loading}
              icon={<Filter size={14} />}
            >
              Apply Filters
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={onResetFilters}
            >
              Reset
            </Button>
          </div>

          <div className={stmtStyles.buttonGroup}>
            <button
              type="button"
              onClick={onExportCsv}
              disabled={exporting || loading}
              className={stmtStyles.btnExport}
            >
              <Download size={14} />
              <span>{exporting ? "Generating CSV..." : "Export Statement (CSV)"}</span>
            </button>

            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className={stmtStyles.btnSecondary}
            >
              <RotateCw size={14} className={loading ? stmtStyles.spin : undefined} />
              <span>Refresh</span>
            </button>
          </div>
        </div>
      </form>

      {errorMessage && (
        <div role="alert" className={stmtStyles.errorBanner}>
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className={stmtStyles.dismissBtn}
            aria-label="Dismiss error"
          >
            <X size={15} />
          </button>
        </div>
      )}
    </>
  );
}
