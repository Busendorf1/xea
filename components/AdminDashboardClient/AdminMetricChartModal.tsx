"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { RefreshCw } from "lucide-react";
import styles from "./adminStyles";
import localStyles from "./AdminMetricChartModal.module.css";
import AdminStockChart from "./AdminStockChart";
import ErrorBoundary from "@/components/ui/ErrorBoundary";
import {
  GRANULARITY_OPTIONS,
  PLATFORM_METRICS_CATALOG,
  getMetricDisplayTitle,
  getMetricMeta,
  isRateOrLevelMetric,
  isScopedEntityMetric,
  type ChartLaunchRequest,
  type PlatformMetricCatalogItem,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import { MagneticButton, GraphTriggerButton } from "./modals/MetricChartButtons";
import {
  chooseBestGranularityForLastActivity,
  extractEntityBaseName,
  getAccentTokenClass,
  getContextualSeriesOptions,
  getFocusedScopeLabel,
  renderMetricIcon,
} from "./modals/metricChartHelpers";
import { MetricChartTopBar } from "./modals/MetricChartTopBar";
import { MetricChartSidebar } from "./modals/MetricChartSidebar";

export { MagneticButton, GraphTriggerButton };

interface AdminMetricChartModalProps {
  request: ChartLaunchRequest | null;
  onClose: () => void;
  formatCurrency: (amount: number | string) => string;
  showAdminBalance: boolean;
}

export default function AdminMetricChartModal({
  request,
  onClose,
  formatCurrency,
  showAdminBalance,
}: AdminMetricChartModalProps) {
  const viewUid = useId().replace(/:/g, "");
  const screenRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef(0);

  const [granularity, setGranularity] = useState<TimeseriesGranularity>(
    () => request?.defaultGranularity || "days"
  );
  const [activeMetric, setActiveMetric] = useState<TimeseriesMetricKey>(
    () => request?.metric || "gdp"
  );
  const [activeEntityId, setActiveEntityId] = useState<string | null>(
    () => request?.entityId ?? null
  );
  const [entityBaseName, setEntityBaseName] = useState<string | null>(() =>
    request?.entityId ? extractEntityBaseName(request.title) : null
  );
  const [customHeader, setCustomHeader] = useState<{ title: string; subtitle?: string } | null>(
    () => (request ? { title: request.title, subtitle: request.subtitle } : null)
  );
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [metricsQuery, setMetricsQuery] = useState("");
  const [data, setData] = useState<TimeseriesResponse | null>(null);
  const [loading, setLoading] = useState(() => Boolean(request));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [prevRequest, setPrevRequest] = useState<ChartLaunchRequest | null>(request);
  const userPickedGranularityRef = useRef(false);
  const autoExpandedMetricsRef = useRef<Set<string>>(new Set());

  if (request !== prevRequest) {
    setPrevRequest(request);
    if (request) {
      setActiveMetric(request.metric);
      setActiveEntityId(request.entityId ?? null);
      setEntityBaseName(request.entityId ? extractEntityBaseName(request.title) : null);
      setCustomHeader({ title: request.title, subtitle: request.subtitle });
      setGranularity(request.defaultGranularity || "days");
      setMetricsQuery("");
      setData(null);
      setLoading(true);
      setErrorMsg(null);
    }
  }

  useEffect(() => {
    userPickedGranularityRef.current = Boolean(request?.defaultGranularity);
    autoExpandedMetricsRef.current.clear();
  }, [request]);

  const handleSelectGranularity = useCallback((next: TimeseriesGranularity) => {
    userPickedGranularityRef.current = true;
    setGranularity(next);
  }, []);

  // Lock background page scroll while the full-screen metrics view is open
  useEffect(() => {
    if (!request) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [request, onClose]);

  const fetchSeries = useCallback(
    async (silent = false, fresh = false) => {
      if (!request) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++fetchSeqRef.current;

      try {
        if (!silent) setLoading(true);
        setErrorMsg(null);
        const params = new URLSearchParams({
          metric: activeMetric,
          granularity,
        });
        if (activeEntityId) params.set("entityId", activeEntityId);
        if (fresh) params.set("fresh", "true");

        const res = await fetch(`/api/admin/timeseries?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (controller.signal.aborted || seq !== fetchSeqRef.current) return;
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "Failed to load metric chart");
        }
        const payload = json as TimeseriesResponse;
        setData(payload);

        // If a focused entity opens on default "days" with zero recent activity but real
        // all-time history, auto-fit once to the tightest timeframe that reveals the data.
        const autoFitKey = `${activeMetric}:${activeEntityId || ""}`;
        if (
          !silent &&
          !userPickedGranularityRef.current &&
          granularity === "days" &&
          activeEntityId &&
          !isRateOrLevelMetric(activeMetric) &&
          payload.total === 0 &&
          (payload.allTimeTotal ?? 0) > 0 &&
          !autoExpandedMetricsRef.current.has(autoFitKey)
        ) {
          autoExpandedMetricsRef.current.add(autoFitKey);
          const nextGran = chooseBestGranularityForLastActivity(payload.lastActivityAt);
          if (nextGran !== granularity) {
            setGranularity(nextGran);
          }
        }
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === "AbortError" || seq !== fetchSeqRef.current) {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : "Failed to load chart data");
      } finally {
        if (!silent && seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [request, activeMetric, activeEntityId, granularity]
  );

  useEffect(() => {
    if (!request) return;
    void fetchSeries(false, false);
    return () => {
      abortRef.current?.abort();
    };
  }, [request, fetchSeries]);

  useEffect(() => {
    if (!request || !liveEnabled) return;
    if (granularity !== "seconds" && granularity !== "minutes") return;
    const intervalMs = granularity === "seconds" ? 30_000 : 60_000;
    const id = setInterval(() => {
      if (
        typeof document !== "undefined" &&
        (document.hidden === true || document.visibilityState === "hidden")
      ) {
        return;
      }
      void fetchSeries(true, true);
    }, intervalMs);
    return () => clearInterval(id);
  }, [request, liveEnabled, granularity, fetchSeries]);

  // Contextual sub-series switcher (advertiser_spend, advertiser_views, user_earnings_single, etc.)
  const seriesTabs = useMemo(() => getContextualSeriesOptions(activeMetric), [activeMetric]);
  const metricMeta = useMemo(() => getMetricMeta(activeMetric), [activeMetric]);
  const accentClass = getAccentTokenClass(metricMeta.accent);
  const currentWindowLabel =
    GRANULARITY_OPTIONS.find((g) => g.id === granularity)?.windowLabel || "";

  const isFocusedView = useMemo(
    () => Boolean(request?.focused || activeEntityId || isScopedEntityMetric(activeMetric)),
    [request?.focused, activeEntityId, activeMetric]
  );

  const scopeLabel = useMemo(() => getFocusedScopeLabel(activeMetric), [activeMetric]);

  const filteredMetrics = useMemo(() => {
    const q = metricsQuery.trim().toLowerCase();
    if (!q) return PLATFORM_METRICS_CATALOG;
    return PLATFORM_METRICS_CATALOG.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.code.toLowerCase().includes(q) ||
        m.category.toLowerCase().includes(q) ||
        m.subtitle.toLowerCase().includes(q)
    );
  }, [metricsQuery]);

  const displayTitle = useMemo(() => {
    if (customHeader?.title) return customHeader.title;
    if (entityBaseName) {
      const tabMatch = seriesTabs.find((t) => t.metric === activeMetric);
      if (tabMatch) return `${entityBaseName} — ${tabMatch.label}`;
    }
    return getMetricDisplayTitle(activeMetric, activeEntityId);
  }, [customHeader?.title, entityBaseName, seriesTabs, activeMetric, activeEntityId]);

  const displaySubtitle = customHeader?.subtitle ?? activeEntityId ?? null;

  const handleSelectPlatformMetric = (item: PlatformMetricCatalogItem) => {
    setActiveMetric(item.metric);
    setActiveEntityId(item.defaultEntityId ?? null);
    setEntityBaseName(item.defaultEntityId ? "Business" : null);
    setCustomHeader({
      title: item.defaultEntityId ? `Business — ${item.label}` : item.label,
      subtitle: item.subtitle,
    });
    if (screenRef.current) {
      screenRef.current.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const escapeCsvCell = (val: unknown): string => {
    const str = String(val ?? "");
    const trimmedStart = str.replace(/^[\s\u00A0]+/, "");
    const neutralized = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${str}` : str;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };

  const handleDownloadCsv = () => {
    if (!data?.points?.length) return;
    const lines = [
      ["Timestamp", "Bucket Label", "Value", "Count", "Metric", "Granularity"]
        .map(escapeCsvCell)
        .join(","),
      ...data.points.map((p) =>
        [p.ts, p.label, p.value, p.count ?? 0, data.metric, data.granularity]
          .map(escapeCsvCell)
          .join(",")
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
    <AnimatePresence>
      {request && (
        <motion.div
          ref={screenRef}
          className={`${styles.edTradingScreen} ${localStyles.modalScreenRoot}`}
          role="dialog"
          aria-modal="true"
          aria-label={displayTitle}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
        >
          <MetricChartTopBar
            isFocusedView={isFocusedView}
            scopeLabel={scopeLabel}
            categoryLabel={metricMeta.category}
            accentHex={metricMeta.accent}
            granularity={granularity}
            liveEnabled={liveEnabled}
            hasPoints={Boolean(data?.points?.length)}
            loading={loading}
            onClose={onClose}
            onToggleLive={() => setLiveEnabled((v) => !v)}
            onDownloadCsv={handleDownloadCsv}
            onRefresh={() => void fetchSeries(false, true)}
          />

          <div
            className={`${styles.edTradingBody} ${
              isFocusedView ? styles.edTradingBodyFocused : ""
            }`}
          >
            <main className={styles.edTradingMain}>
              <div className={styles.edModalIdentity}>
                <div
                  className={`${styles.edMetricBadge} ${accentClass} ${localStyles.metricBadgeAccent}`}
                >
                  {renderMetricIcon(activeMetric, 22)}
                </div>
                <div className={localStyles.identityTextCol}>
                  <div className={styles.edModalEyebrowRow}>
                    <span className={styles.edSectionEyebrow}>{metricMeta.category}</span>
                    <span className={styles.edModalWindowBadge}>· {currentWindowLabel}</span>
                  </div>
                  <h1 className={styles.edTradingHeroTitle}>{displayTitle}</h1>
                  {displaySubtitle && (
                    <p className={styles.edChartModalSub}>{displaySubtitle}</p>
                  )}
                </div>
              </div>

              {/* Contextual Sub-Series Segmented Switcher */}
              {seriesTabs.length > 0 && (
                <div className={styles.edModalContextTabsWrap}>
                  <div
                    className={styles.edModalContextTabs}
                    role="tablist"
                    aria-label="Metric dimension"
                  >
                    {seriesTabs.map((t) => {
                      const active = activeMetric === t.metric;
                      return (
                        <MagneticButton
                          key={t.metric}
                          role="tab"
                          ariaSelected={active}
                          strength={0.14}
                          onClick={() => {
                            setActiveMetric(t.metric);
                            setCustomHeader(
                              entityBaseName
                                ? {
                                    title: `${entityBaseName} — ${t.label}`,
                                    subtitle: activeEntityId || undefined,
                                  }
                                : null
                            );
                          }}
                          className={`${styles.edModalContextTab} ${
                            active ? styles.edModalContextTabActive : ""
                          }`}
                        >
                          {active && (
                            <motion.span
                              layoutId={`ctx-tab-pill-${viewUid}`}
                              className={styles.edModalContextTabBg}
                              transition={{ type: "spring", stiffness: 430, damping: 32 }}
                            />
                          )}
                          <span className={styles.edModalContextTabLabel}>{t.label}</span>
                        </MagneticButton>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Primary Graph & Key Statistics */}
              <div className={styles.edModalChartStage}>
                {errorMsg ? (
                  <div className={styles.edChartErrorBox} role="alert">
                    <span>{errorMsg}</span>
                    <button
                      type="button"
                      onClick={() => void fetchSeries(false, true)}
                      className={styles.edAppleActionBtn}
                    >
                      <RefreshCw size={13} />
                      <span>Retry</span>
                    </button>
                  </div>
                ) : (
                  <ErrorBoundary label="Chart">
                    <AdminStockChart
                      data={data}
                      metric={activeMetric}
                      loading={loading}
                      height={isFocusedView ? 264 : 236}
                      formatCurrency={formatCurrency}
                      showAdminBalance={showAdminBalance}
                      granularity={granularity}
                      onSelectGranularity={handleSelectGranularity}
                    />
                  </ErrorBoundary>
                )}
              </div>

              {/* Bottom Timeframe Selector Bar */}
              <div className={styles.edModalTimeframeDock}>
                <div className={styles.edGranularityBar} role="tablist" aria-label="Timeframe">
                  {GRANULARITY_OPTIONS.map((g) => {
                    const active = granularity === g.id;
                    return (
                      <MagneticButton
                        key={g.id}
                        role="tab"
                        ariaSelected={active}
                        onClick={() => handleSelectGranularity(g.id)}
                        className={`${styles.edGranularityBtn} ${
                          active ? styles.edGranularityBtnActive : ""
                        }`}
                        title={g.windowLabel}
                        strength={0.18}
                      >
                        {active && (
                          <motion.span
                            layoutId={`gran-pill-${viewUid}`}
                            className={styles.edGranularityActiveBg}
                            transition={{ type: "spring", stiffness: 430, damping: 32 }}
                          />
                        )}
                        <span className={styles.edGranularityLabel}>{g.shortLabel}</span>
                      </MagneticButton>
                    );
                  })}
                </div>
                <span className={styles.edDockHint}>{currentWindowLabel}</span>
              </div>
            </main>

            {!isFocusedView && (
              <MetricChartSidebar
                heading="Platform Metrics"
                metricsQuery={metricsQuery}
                onChangeMetricsQuery={setMetricsQuery}
                filteredMetrics={filteredMetrics}
                activeMetric={activeMetric}
                activeEntityId={activeEntityId}
                onSelectMetric={handleSelectPlatformMetric}
              />
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
