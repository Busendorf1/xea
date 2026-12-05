"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { LineChart, Download, RefreshCw, X } from "lucide-react";
import styles from "./page.module.css";
import AdminStockChart from "./AdminStockChart";
import {
  GRANULARITY_OPTIONS,
  type ChartLaunchRequest,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";

export function GraphTriggerButton({
  title,
  ariaLabel,
  onClick,
  size = "sm",
}: {
  title: string;
  ariaLabel?: string;
  onClick: () => void;
  size?: "sm" | "md";
}) {
  return (
    <button
      type="button"
      className={`${styles.edGraphBtn} ${size === "md" ? styles.edGraphBtnMd : ""}`}
      title={title}
      aria-label={ariaLabel || title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <LineChart size={size === "md" ? 14 : 12} />
    </button>
  );
}

interface AdminMetricChartModalProps {
  request: ChartLaunchRequest | null;
  onClose: () => void;
  formatCurrency: (amount: number | string) => string;
  showAdminBalance: boolean;
}

function getContextualSeriesOptions(
  metric: TimeseriesMetricKey
): Array<{ metric: TimeseriesMetricKey; label: string }> {
  if (
    metric === "advertiser_spend" ||
    metric === "advertiser_ads_count" ||
    metric === "advertiser_highlights_count"
  ) {
    return [
      { metric: "advertiser_spend", label: "Spending" },
      { metric: "advertiser_ads_count", label: "Ads Launched" },
      { metric: "advertiser_highlights_count", label: "Highlights Published" },
    ];
  }
  if (
    metric === "user_earnings_single" ||
    metric === "user_views_single" ||
    metric === "user_platform_retained"
  ) {
    return [
      { metric: "user_earnings_single", label: "Earnings" },
      { metric: "user_views_single", label: "Ad Views" },
      { metric: "user_platform_retained", label: "Platform Earned" },
    ];
  }
  if (metric === "campaign_views" || metric === "campaign_spend") {
    return [
      { metric: "campaign_views", label: "Views Delivered" },
      { metric: "campaign_spend", label: "Budget Booked" },
    ];
  }
  if (metric === "category_spend" || metric === "category_attention_worth") {
    return [
      { metric: "category_spend", label: "Category Spend" },
      { metric: "category_attention_worth", label: "Attention Worth" },
    ];
  }
  if (metric.startsWith("attention_worth")) {
    return [
      { metric: "attention_worth", label: "Total Worth" },
      { metric: "attention_worth_1", label: "1 Attention" },
      { metric: "attention_worth_16s", label: "16s" },
      { metric: "attention_worth_60s", label: "60s" },
      { metric: "attention_worth_1h", label: "1 Hr" },
      { metric: "attention_worth_1d", label: "1 Day" },
      { metric: "attention_worth_1w", label: "1 Wk" },
      { metric: "attention_worth_1m", label: "1 Mo" },
    ];
  }
  if (
    metric === "bidding_pool" ||
    metric === "boosted_pool" ||
    metric === "bid_and_boost_pool"
  ) {
    return [
      { metric: "bidding_pool", label: "Bidding Pool" },
      { metric: "boosted_pool", label: "Boosted Pool" },
      { metric: "bid_and_boost_pool", label: "Combined Bid + Boost" },
    ];
  }
  return [];
}

export default function AdminMetricChartModal({
  request,
  onClose,
  formatCurrency,
  showAdminBalance,
}: AdminMetricChartModalProps) {
  const [granularity, setGranularity] = useState<TimeseriesGranularity>("days");
  const [activeMetric, setActiveMetric] = useState<TimeseriesMetricKey>("gdp");
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [data, setData] = useState<TimeseriesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    setActiveMetric(request.metric);
    setGranularity(request.defaultGranularity || "days");
    setData(null);
  }, [request]);

  useEffect(() => {
    if (!request) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [request, onClose]);

  const fetchSeries = useCallback(
    async (silent = false, fresh = false) => {
      if (!request) return;
      try {
        if (!silent) setLoading(true);
        setErrorMsg(null);
        const params = new URLSearchParams({
          metric: activeMetric,
          granularity,
        });
        if (request.entityId) params.set("entityId", request.entityId);
        if (fresh) params.set("fresh", "true");

        const res = await fetch(`/api/admin/timeseries?${params.toString()}`, {
          cache: "no-store",
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "Failed to load metric chart");
        }
        setData(json as TimeseriesResponse);
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : "Failed to load chart data");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [request, activeMetric, granularity]
  );

  useEffect(() => {
    if (!request) return;
    void fetchSeries(false, false);
  }, [request, activeMetric, granularity, fetchSeries]);

  useEffect(() => {
    if (!request || !liveEnabled) return;
    if (granularity !== "seconds" && granularity !== "minutes") return;
    const intervalMs = granularity === "seconds" ? 3000 : 15000;
    const id = setInterval(() => {
      void fetchSeries(true, true);
    }, intervalMs);
    return () => clearInterval(id);
  }, [request, liveEnabled, granularity, fetchSeries]);

  const seriesTabs = useMemo(
    () => (request ? getContextualSeriesOptions(request.metric) : []),
    [request]
  );

  if (!request) return null;

  const currentWindowLabel =
    GRANULARITY_OPTIONS.find((g) => g.id === granularity)?.windowLabel || "";

  const handleDownloadCsv = () => {
    if (!data?.points?.length) return;
    const lines = [
      ["Timestamp", "Bucket Label", "Value", "Count", "Metric", "Granularity"].join(","),
      ...data.points.map((p) =>
        [p.ts, `"${p.label}"`, p.value, p.count ?? 0, data.metric, data.granularity].join(",")
      ),
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `paayh-${data.metric}-${data.granularity}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className={styles.edChartModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={request.title}
      onClick={onClose}
    >
      <div
        className={styles.edChartModalPanel}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className={styles.edChartModalHeader}>
          <div>
            <p className={styles.edSectionEyebrow}>
              Time-Series Stock Intelligence · {currentWindowLabel}
            </p>
            <h2 className={styles.edChartModalTitle}>{request.title}</h2>
            {(request.subtitle || request.entityId) && (
              <p className={styles.edChartModalSub}>
                {request.subtitle || request.entityId}
              </p>
            )}
          </div>

          <div className={styles.edChartModalActions}>
            {(granularity === "seconds" || granularity === "minutes") && (
              <button
                type="button"
                onClick={() => setLiveEnabled((v) => !v)}
                className={`${styles.edLivePill} ${
                  liveEnabled ? styles.edLivePillActive : ""
                }`}
                title="Toggle automatic live streaming refresh"
              >
                <span className={styles.edLiveDot} />
                <span>{liveEnabled ? "LIVE" : "PAUSED"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={!data?.points?.length}
              className={styles.edGhostBtn}
              title="Export chart series CSV"
            >
              <Download size={14} />
              <span>CSV</span>
            </button>

            <button
              type="button"
              onClick={() => void fetchSeries(false, true)}
              disabled={loading}
              className={styles.edGhostBtn}
              title="Refresh chart now"
            >
              <RefreshCw size={14} className={loading ? "spin" : ""} />
            </button>

            <button
              type="button"
              onClick={onClose}
              className={styles.edGhostBtn}
              aria-label="Close chart modal"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Context Switcher + Granularity Selector */}
        <div className={styles.edChartControlBar}>
          <div className={styles.edGranularityBar} role="tablist" aria-label="Timeframe">
            {GRANULARITY_OPTIONS.map((g) => (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={granularity === g.id}
                onClick={() => setGranularity(g.id)}
                className={`${styles.edGranularityBtn} ${
                  granularity === g.id ? styles.edGranularityBtnActive : ""
                }`}
                title={g.windowLabel}
              >
                {g.shortLabel}
              </button>
            ))}
          </div>

          {seriesTabs.length > 0 && (
            <div className={styles.edMetricQuickPills}>
              {seriesTabs.map((t) => (
                <button
                  key={t.metric}
                  type="button"
                  onClick={() => setActiveMetric(t.metric)}
                  className={`${styles.edMetricQuickPill} ${
                    activeMetric === t.metric ? styles.edMetricQuickPillActive : ""
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {errorMsg ? (
          <div className={styles.errorText}>{errorMsg}</div>
        ) : (
          <AdminStockChart
            data={data}
            loading={loading}
            height={280}
            formatCurrency={formatCurrency}
            showAdminBalance={showAdminBalance}
          />
        )}
      </div>
    </div>
  );
}
