"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Activity, BarChart3, Globe2, RefreshCw } from "lucide-react";
import styles from "./ClientAnalyticsPage.module.css";
import { useI18n } from "@/lib/i18n/I18nProvider";
import ClientAnalyticsMarketTab from "./ClientAnalyticsMarketTab";
import ClientAnalyticsPersonalTab from "./ClientAnalyticsPersonalTab";
import {
  CLIENT_ATTENTION_UNIT_ORDER,
  type ClientAttentionUnitKey,
  type ClientMarketAnalyticsResponse,
  type ClientPersonalAnalyticsResponse,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import { formatCurrency, getCurrencyConfig } from "@/lib/utils/currency";

interface ClientAnalyticsPageProps {
  user?: {
    country?: string | null;
    email?: string | null;
    [key: string]: unknown;
  } | null;
  email?: string | null;
}

type AnalyticsTab = "market" | "me";

function formatSyncClock(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function ClientAnalyticsPage({ user }: ClientAnalyticsPageProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<AnalyticsTab>("market");
  const [range, setRange] = useState<ClientTimeframe>("7D");
  const [selectedUnit, setSelectedUnit] = useState<ClientAttentionUnitKey>("attention_16s");

  const [marketData, setMarketData] = useState<ClientMarketAnalyticsResponse | null>(null);
  const [personalData, setPersonalData] = useState<ClientPersonalAnalyticsResponse | null>(null);
  const [loadingMarket, setLoadingMarket] = useState<boolean>(true);
  const [loadingPersonal, setLoadingPersonal] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const marketCacheRef = useRef<Partial<Record<ClientTimeframe, ClientMarketAnalyticsResponse>>>(
    {}
  );
  const personalCacheRef = useRef<
    Partial<Record<ClientTimeframe, ClientPersonalAnalyticsResponse>>
  >({});
  const marketAbortRef = useRef<AbortController | null>(null);
  const personalAbortRef = useRef<AbortController | null>(null);

  const userCountry = user?.country ?? null;
  const currencyConfig = useMemo(() => getCurrencyConfig(userCountry), [userCountry]);

  const formatMoney = useCallback(
    (ngnVal: number | null | undefined) =>
      formatCurrency(ngnVal ?? 0, userCountry, { convertFromNgn: true }),
    [userCountry]
  );

  const fetchMarket = useCallback(async (tf: ClientTimeframe, force = false) => {
    const cached = !force ? marketCacheRef.current[tf] : undefined;
    if (cached) {
      setMarketData(cached);
    }
    marketAbortRef.current?.abort();
    const ctrl = new AbortController();
    marketAbortRef.current = ctrl;
    setLoadingMarket(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/analytics/market?range=${encodeURIComponent(tf)}`, {
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(
          res.status === 401 || res.status === 403
            ? t("analytics.errSignInMarket", "Please sign in with an active account to view analytics.")
            : t("analytics.errLoadMarket", "Unable to load attention market rates right now.")
        );
      }
      const json = (await res.json()) as ClientMarketAnalyticsResponse;
      marketCacheRef.current[tf] = json;
      setMarketData(json);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "AbortError") return;
      setErrorMsg(err instanceof Error ? err.message : t("analytics.errLoadMarket", "Failed to load market analytics."));
    } finally {
      setLoadingMarket(false);
    }
  }, [t]);

  const fetchPersonal = useCallback(async (tf: ClientTimeframe, force = false) => {
    const cached = !force ? personalCacheRef.current[tf] : undefined;
    if (cached) {
      setPersonalData(cached);
    }
    personalAbortRef.current?.abort();
    const ctrl = new AbortController();
    personalAbortRef.current = ctrl;
    setLoadingPersonal(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/analytics/me?range=${encodeURIComponent(tf)}`, {
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(
          res.status === 401 || res.status === 403
            ? t("analytics.errSignInMe", "Please sign in with an active account to view personal analytics.")
            : t("analytics.errLoadMe", "Unable to load your personal analytics right now.")
        );
      }
      const json = (await res.json()) as ClientPersonalAnalyticsResponse;
      personalCacheRef.current[tf] = json;
      setPersonalData(json);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "AbortError") return;
      setErrorMsg(err instanceof Error ? err.message : t("analytics.errLoadMe", "Failed to load personal analytics."));
    } finally {
      setLoadingPersonal(false);
    }
  }, [t]);

  useEffect(() => {
    void fetchMarket(range);
    if (activeTab === "me") {
      void fetchPersonal(range);
    }
  }, [activeTab, range, fetchMarket, fetchPersonal]);

  useEffect(() => {
    return () => {
      marketAbortRef.current?.abort();
      personalAbortRef.current?.abort();
    };
  }, []);

  const handleManualRefresh = () => {
    if (activeTab === "market") {
      void fetchMarket(range, true);
    } else {
      void fetchPersonal(range, true);
    }
  };

  const isRefreshing = activeTab === "market" ? loadingMarket : loadingPersonal;
  const unitOrder = marketData?.unitOrder?.length
    ? marketData.unitOrder
    : CLIENT_ATTENTION_UNIT_ORDER;
  const activeUnitSummary = marketData?.units?.[selectedUnit] ?? null;
  const generatedStamp = formatSyncClock(
    activeTab === "market" ? marketData?.generatedAt : personalData?.generatedAt
  );

  const listener = personalData?.listener ?? null;
  const advertiser = personalData?.advertiser ?? null;

  return (
    <div className={styles.analyticsShell}>
      {/* Page Header */}
      <motion.header
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
        className={styles.pageHeader}
      >
        <div className={styles.headerTitleBlock}>
         
          <h1 className={styles.pageTitle}>{t("analytics.title", "Analytics")}</h1>
          <p className={styles.pageSubtitle}>
            {t(
              "analytics.subtitle",
              "Live attention worth unit rates, marketplace demand intensity, and your verified listener and campaign performance."
            )}
          </p>
        </div>

        <div className={styles.headerActions}>
          <span className={styles.currencyBadge} title="Converted to your account currency">
            <Globe2 size={14} />
            <span>
              {currencyConfig.code} ({currencyConfig.symbol})
            </span>
          </span>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isRefreshing}
            className={styles.refreshBtn}
          >
            <RefreshCw size={14} className={isRefreshing ? styles.spinIcon : undefined} />
            <span>{isRefreshing ? t("common.updating", "Updating...") : t("common.refresh", "Refresh")}</span>
          </button>
        </div>
      </motion.header>

      {/* Segmented Tab Bar */}
      <div className={styles.tabBarWrap}>
        <div className={styles.segmentedTabs} role="tablist" aria-label="Analytics sections">
          {(
            [
              { id: "market" as const, label: t("analytics.marketTab", "Attention Market"), Icon: Activity },
              { id: "me" as const, label: t("analytics.personalTab", "My Analytics"), Icon: BarChart3 },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(id)}
                className={`${styles.segmentedTabBtn} ${
                  active ? styles.segmentedTabBtnActive : ""
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="client-analytics-main-tab"
                    className={styles.segmentedTabBg}
                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                  />
                )}
                <span className={styles.segmentedTabLabel}>
                  <Icon size={15} />
                  <span>{label}</span>
                </span>
              </button>
            );
          })}
        </div>

        {generatedStamp && (
          <span className={styles.syncCaption}>{t("analytics.updated", "Updated")} {generatedStamp}</span>
        )}
      </div>

      {errorMsg && (
        <div className={styles.errorBanner} role="alert">
          <span>{errorMsg}</span>
          <button type="button" onClick={handleManualRefresh} className={styles.retryBtn}>
            {t("common.retry", "Retry")}
          </button>
        </div>
      )}

      {/* TAB 1: ATTENTION MARKET */}
      {activeTab === "market" && (
        <ClientAnalyticsMarketTab
          marketData={marketData}
          unitOrder={unitOrder}
          selectedUnit={selectedUnit}
          onSelectUnit={setSelectedUnit}
          activeUnitSummary={activeUnitSummary}
          range={range}
          onSelectRange={setRange}
          userCountry={userCountry}
          loadingMarket={loadingMarket}
          formatMoney={formatMoney}
        />
      )}

      {/* TAB 2: MY ANALYTICS */}
      {activeTab === "me" && (
        <ClientAnalyticsPersonalTab
          listener={listener}
          advertiser={advertiser}
          range={range}
          onSelectRange={setRange}
          userCountry={userCountry}
          loadingPersonal={loadingPersonal}
          formatMoney={formatMoney}
        />
      )}
    </div>
  );
}
