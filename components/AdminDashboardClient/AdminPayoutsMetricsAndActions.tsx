"use client";

import React, { useEffect, useState } from "react";
import {
  RefreshCw,
  Play,
  Pause,
  RotateCw,
  Search,
  CheckCircle2,
  X,
  AlertTriangle,
  FlaskConical,
  Eye,
  EyeOff,
  ShieldAlert,
  SlidersHorizontal,
  History,
} from "lucide-react";
import Button from "@/components/ui/Button";
import payoutStyles from "./AdminPayouts.module.css";

export interface PayoutCapConfig {
  hourlyCapNgn: number;
  dailyCapNgn: number;
  instantMaxNgn: number;
  autoRestoreHours: number;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export interface PayoutCapUsage {
  globalHourlyOutflow: number;
  globalDailyOutflow: number;
  withdrawalsPaused: boolean;
}

export interface UpdateCapPayload {
  hourlyCapNgn: number;
  dailyCapNgn?: number;
  instantMaxNgn?: number;
  reason: string;
}

export interface PayoutMetrics {
  floatBalance: number;
  activeGateway: string;
  queuedCount: number;
  failedCount: number;
  pendingCount: number;
  processingCount: number;
  totalQueuedAmount: number;
  circuitBreakerCap?: Partial<PayoutCapConfig> & Partial<PayoutCapUsage>;
}

interface AdminPayoutsMetricsAndActionsProps {
  metrics: PayoutMetrics;
  capConfig: PayoutCapConfig;
  capUsage: PayoutCapUsage;
  capSaving: boolean;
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
  onRestoreExpired: () => void;
  onToggleQueuePause: () => void;
  onUpdateCap: (payload: UpdateCapPayload) => Promise<boolean>;
  onRefresh: () => void;
  onRetrySingle: (ref: string) => void;
  onStatusFilterChange: (status: string) => void;
  onSearchSubmit: (e: React.FormEvent) => void;
}

function formatNgn(amount: number, showBalance: boolean, compact = false): string {
  if (!showBalance) return "₦••••••";
  return `₦${Number(amount || 0).toLocaleString("en-NG", {
    minimumFractionDigits: compact ? 0 : 2,
    maximumFractionDigits: compact ? 0 : 2,
  })}`;
}

export function AdminPayoutsMetricsAndActions({
  metrics,
  capConfig,
  capUsage,
  capSaving,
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
  onRestoreExpired,
  onToggleQueuePause,
  onUpdateCap,
  onRefresh,
  onRetrySingle,
  onStatusFilterChange,
  onSearchSubmit,
}: AdminPayoutsMetricsAndActionsProps) {
  const [capPanelOpen, setCapPanelOpen] = useState(false);
  const [hourlyCapInput, setHourlyCapInput] = useState(String(capConfig.hourlyCapNgn || 500000));
  const [dailyCapInput, setDailyCapInput] = useState(String(capConfig.dailyCapNgn || 2000000));
  const [instantMaxInput, setInstantMaxInput] = useState(String(capConfig.instantMaxNgn || 50000));
  const [capReason, setCapReason] = useState("");
  const [capError, setCapError] = useState("");

  useEffect(() => {
    if (!capPanelOpen) {
      setHourlyCapInput(String(capConfig.hourlyCapNgn || 500000));
      setDailyCapInput(String(capConfig.dailyCapNgn || 2000000));
      setInstantMaxInput(String(capConfig.instantMaxNgn || 50000));
      setCapError("");
    }
  }, [capConfig.hourlyCapNgn, capConfig.dailyCapNgn, capConfig.instantMaxNgn, capPanelOpen]);

  const hourlyCap = Math.max(1, Number(capConfig.hourlyCapNgn || 500000));
  const hourlyUsed = Math.max(0, Number(capUsage.globalHourlyOutflow || 0));
  const hourlyPct = Math.min(100, Math.round((hourlyUsed / hourlyCap) * 100));
  const isNearCap = hourlyPct >= 70;
  const isCriticalCap = capUsage.withdrawalsPaused || hourlyPct >= 90;

  const progressVariant = isCriticalCap
    ? payoutStyles.capProgressDanger
    : isNearCap
    ? payoutStyles.capProgressWarn
    : payoutStyles.capProgressOk;

  const capValueClass = isCriticalCap
    ? payoutStyles.metricValueDanger
    : isNearCap
    ? payoutStyles.metricValueWarn
    : payoutStyles.metricValuePositive;

  const feedbackVariantClass =
    feedback?.type === "success"
      ? payoutStyles.feedbackSuccess
      : feedback?.type === "error"
      ? payoutStyles.feedbackError
      : payoutStyles.feedbackInfo;

  const handleToggleCapPanel = () => {
    setCapPanelOpen((prev) => {
      const next = !prev;
      if (next) {
        setHourlyCapInput(String(capConfig.hourlyCapNgn || 500000));
        setDailyCapInput(String(capConfig.dailyCapNgn || 2000000));
        setInstantMaxInput(String(capConfig.instantMaxNgn || 50000));
        setCapReason("");
        setCapError("");
      }
      return next;
    });
  };

  const handleCapSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCapError("");

    const parsedHourly = Number(hourlyCapInput);
    if (!Number.isFinite(parsedHourly) || parsedHourly < 10000 || parsedHourly > 100000000) {
      setCapError("Hourly cap must be between ₦10,000 and ₦100,000,000.");
      return;
    }

    const parsedDaily = dailyCapInput.trim() ? Number(dailyCapInput) : undefined;
    if (
      parsedDaily !== undefined &&
      (!Number.isFinite(parsedDaily) || parsedDaily < 10000 || parsedDaily > 100000000)
    ) {
      setCapError("Daily cap must be between ₦10,000 and ₦100,000,000.");
      return;
    }

    const parsedInstant = instantMaxInput.trim() ? Number(instantMaxInput) : undefined;
    if (
      parsedInstant !== undefined &&
      (!Number.isFinite(parsedInstant) || parsedInstant < 10000 || parsedInstant > 100000000)
    ) {
      setCapError("Instant max must be between ₦10,000 and ₦100,000,000.");
      return;
    }

    const trimmedReason = capReason.trim();
    if (trimmedReason.length < 4) {
      setCapError("Please enter a brief reason for adjusting the cap.");
      return;
    }

    const ok = await onUpdateCap({
      hourlyCapNgn: parsedHourly,
      dailyCapNgn: parsedDaily,
      instantMaxNgn: parsedInstant,
      reason: trimmedReason,
    });
    if (ok) {
      setCapReason("");
      setCapPanelOpen(false);
    }
  };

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
              aria-label={showBalance ? "Hide balances" : "Show balances"}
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

        {/* Circuit Breaker Cap Card */}
        <div className={payoutStyles.metricCard}>
          <div className={payoutStyles.metricHeader}>
            <span className={payoutStyles.metricLabel}>Circuit Breaker Cap (1h)</span>
            <div className={payoutStyles.capCardHeaderRight}>
              {capUsage.withdrawalsPaused && (
                <span className={payoutStyles.capPausedPill}>Paused</span>
              )}
              <ShieldAlert
                size={15}
                className={capValueClass}
                aria-hidden="true"
              />
            </div>
          </div>
          <span className={`${payoutStyles.metricValue} ${capValueClass}`}>
            {formatNgn(hourlyUsed, showBalance, true)}{" "}
            <span className={payoutStyles.metricCaption}>
              / {formatNgn(hourlyCap, showBalance, true)}
            </span>
          </span>
          <div
            className={payoutStyles.capProgressTrack}
            role="progressbar"
            aria-valuenow={hourlyPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Hourly withdrawal outflow usage"
          >
            <div
              className={`${payoutStyles.capProgressFill} ${progressVariant}`}
              style={{ width: `${hourlyPct}%` }}
            />
          </div>
          <span className={payoutStyles.metricCaption}>
            {hourlyPct}% of 1h cap · Daily {formatNgn(capUsage.globalDailyOutflow, showBalance, true)} /{" "}
            {formatNgn(capConfig.dailyCapNgn, showBalance, true)}
          </span>
          <button
            type="button"
            onClick={handleToggleCapPanel}
            disabled={capSaving}
            aria-expanded={capPanelOpen}
            className={`${payoutStyles.capAdjustBtn} ${
              isCriticalCap ? payoutStyles.capAdjustBtnDanger : ""
            }`}
          >
            <SlidersHorizontal size={12} />
            <span>
              {capPanelOpen
                ? "Close Cap Editor"
                : isCriticalCap || isNearCap
                ? "Increase Cap"
                : "Adjust Cap"}
            </span>
          </button>
        </div>
      </div>

      {/* Inline Circuit Breaker Cap Panel */}
      {capPanelOpen && (
        <form onSubmit={handleCapSubmit} className={payoutStyles.capPanel} aria-label="Adjust withdrawal circuit breaker caps">
          <div className={payoutStyles.capPanelHeader}>
            <div>
              <h4 className={payoutStyles.capPanelTitle}>
                <SlidersHorizontal size={15} />
                <span>Adjust Withdrawal Circuit Breaker Caps</span>
              </h4>
              <p className={payoutStyles.capPanelSubtitle}>
                Controls automatic outflow protection across Web and Mobile withdrawals. Changes are audited.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCapPanelOpen(false)}
              className={payoutStyles.iconToggleBtn}
              aria-label="Close cap adjustment panel"
            >
              <X size={16} />
            </button>
          </div>

          <div className={payoutStyles.capFormGrid}>
            <div className={payoutStyles.capField}>
              <label htmlFor="cap-hourly-input" className={payoutStyles.capFieldLabel}>
                Hourly Cap (₦ NGN) *
              </label>
              <input
                id="cap-hourly-input"
                type="number"
                min={10000}
                max={100000000}
                step={1000}
                required
                value={hourlyCapInput}
                onChange={(e) => setHourlyCapInput(e.target.value)}
                className={payoutStyles.capFieldInput}
                placeholder="e.g. 500000"
              />
            </div>

            <div className={payoutStyles.capField}>
              <label htmlFor="cap-daily-input" className={payoutStyles.capFieldLabel}>
                Daily Cap (₦ NGN, optional)
              </label>
              <input
                id="cap-daily-input"
                type="number"
                min={10000}
                max={100000000}
                step={1000}
                value={dailyCapInput}
                onChange={(e) => setDailyCapInput(e.target.value)}
                className={payoutStyles.capFieldInput}
                placeholder="e.g. 2000000"
              />
            </div>

            <div className={payoutStyles.capField}>
              <label htmlFor="cap-instant-input" className={payoutStyles.capFieldLabel}>
                Instant Payout Max (₦ NGN, optional)
              </label>
              <input
                id="cap-instant-input"
                type="number"
                min={10000}
                max={100000000}
                step={1000}
                value={instantMaxInput}
                onChange={(e) => setInstantMaxInput(e.target.value)}
                className={payoutStyles.capFieldInput}
                placeholder="e.g. 100000"
              />
            </div>

            <div className={payoutStyles.capField}>
              <label htmlFor="cap-reason-input" className={payoutStyles.capFieldLabel}>
                Reason for Change *
              </label>
              <input
                id="cap-reason-input"
                type="text"
                required
                maxLength={240}
                value={capReason}
                onChange={(e) => setCapReason(e.target.value)}
                className={payoutStyles.capFieldInput}
                placeholder="e.g. High payday volume approved"
              />
            </div>
          </div>

          {capError && (
            <div role="alert" className={payoutStyles.capFormError}>
              {capError}
            </div>
          )}

          <div className={payoutStyles.capFormFooter}>
            <span className={payoutStyles.capFormMeta}>
              Auto-restore window: {capConfig.autoRestoreHours || 24}h
              {capConfig.updatedBy
                ? ` · Last updated by ${capConfig.updatedBy}${
                    capConfig.updatedAt
                      ? ` (${new Date(capConfig.updatedAt).toLocaleString("en-US", {
                          dateStyle: "short",
                          timeStyle: "short",
                        })})`
                      : ""
                  }`
                : ""}
            </span>
            <div className={payoutStyles.capFormActions}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setCapPanelOpen(false)}
                disabled={capSaving}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={capSaving}
                disabled={capSaving || !capReason.trim()}
              >
                Save Cap
              </Button>
            </div>
          </div>
        </form>
      )}

      {/* Action Bar */}
      <div className={payoutStyles.actionBar}>
        <div className={payoutStyles.actionGroup}>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={actionLoading}
            disabled={actionLoading}
            icon={testMode ? <FlaskConical size={15} /> : <Play size={15} />}
            onClick={onManualProcessAll}
          >
            {testMode ? "Execute Test Payout Window" : "Execute Manual Payout Window"}
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={actionLoading}
            disabled={actionLoading}
            icon={<RotateCw size={15} />}
            onClick={onBulkRetry}
          >
            {selectedCount > 0 ? `Retry Selected (${selectedCount})` : "Retry All Failed/Queued"}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={actionLoading}
            disabled={actionLoading}
            icon={<History size={15} />}
            onClick={onRestoreExpired}
            title="Verify with Kora and automatically restore eligible withdrawals older than 24 hours"
          >
            Auto-Restore Expired (&gt;24h)
          </Button>

          <Button
            type="button"
            variant={capUsage.withdrawalsPaused ? "primary" : "danger"}
            size="sm"
            loading={actionLoading}
            disabled={actionLoading}
            icon={capUsage.withdrawalsPaused ? <Play size={14} /> : <Pause size={14} />}
            onClick={onToggleQueuePause}
            title={
              capUsage.withdrawalsPaused
                ? "Resume payout queue processing"
                : "Emergency pause all payout queue & withdrawal disbursements"
            }
          >
            {capUsage.withdrawalsPaused ? "Resume Queue" : "Pause Queue"}
          </Button>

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

          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={loading}
            disabled={loading || actionLoading}
            icon={<RefreshCw size={14} />}
            onClick={onRefresh}
          >
            Refresh
          </Button>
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
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={actionLoading}
            disabled={actionLoading || !manualRef.trim()}
          >
            Retry Payout
          </Button>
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
          <Button type="submit" variant="primary" size="sm" loading={loading} disabled={loading}>
            Search
          </Button>
        </form>
      </div>
    </>
  );
}
