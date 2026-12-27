"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import styles from "./adminStyles";
import type {
  ChartLaunchRequest,
  TimeseriesGranularity,
  TimeseriesMetricKey,
  TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import type {
  AdFinancialSummary,
  AdvertiserLeaderboardEntry,
  TopListenerEntry,
} from "@/lib/admin/adminMarketMetrics";
import type { AdSectorFilter, AdSectorsResponse } from "@/lib/admin/adminAdSectors";
import {
  PAGE_LIMIT,
  computeCategoryTotals,
  exportMarketCsv,
  type AdminMarketIntelligenceTabProps,
  type AdvertiserFilter,
  type CampaignSort,
  type CampaignStatusFilter,
  type ListenerMonetizedFilter,
  type ListenerSort,
  type SummaryViewResponse,
  type WorkspaceTab,
} from "./market/marketIntelShared";
import MarketHeaderAndTabs from "./market/MarketHeaderAndTabs";
import OverviewHeadlineAndPulse from "./market/OverviewHeadlineAndPulse";
import OverviewLedgersSection from "./market/OverviewLedgersSection";
import OverviewCategoryBoards from "./market/OverviewCategoryBoards";
import AdvertisersExplorerSection from "./market/AdvertisersExplorerSection";
import CampaignsExplorerSection from "./market/CampaignsExplorerSection";
import ListenersExplorerSection from "./market/ListenersExplorerSection";
import BidBoostSectorsSection from "./market/BidBoostSectorsSection";

export type { AdminMarketIntelligenceTabProps };

export default function AdminMarketIntelligenceTab({
  showAdminBalance,
  toggleAdminBalance,
  formatCurrency,
  onInspectAd,
  onSelectUser,
  onOpenChart,
}: AdminMarketIntelligenceTabProps) {
  const [summaryData, setSummaryData] = useState<SummaryViewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pulseMetric, setPulseMetric] = useState<TimeseriesMetricKey>("gdp");
  const [pulseGranularity, setPulseGranularity] = useState<TimeseriesGranularity>("days");
  const [pulseData, setPulseData] = useState<TimeseriesResponse | null>(null);
  const [pulseLoading, setPulseLoading] = useState(false);

  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("overview");
  const [advertiserCategory, setAdvertiserCategory] = useState<string>("all");
  const [campaignCategory, setCampaignCategory] = useState<string>("all");
  const [advertiserFilter, setAdvertiserFilter] = useState<AdvertiserFilter>("all");
  const [campaignStatusFilter, setCampaignStatusFilter] = useState<CampaignStatusFilter>("all");
  const [campaignSort, setCampaignSort] = useState<CampaignSort>("spend");
  const [listenerSort, setListenerSort] = useState<ListenerSort>("earned");
  const [listenerMonetized, setListenerMonetized] = useState<ListenerMonetizedFilter>("all");
  const [sectorFilter, setSectorFilter] = useState<AdSectorFilter>("all");
  const [sectorData, setSectorData] = useState<AdSectorsResponse | null>(null);
  const [sectorLoading, setSectorLoading] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  // Lazy server-paginated table state
  const [page, setPage] = useState(1);
  const [advertiserItems, setAdvertiserItems] = useState<AdvertiserLeaderboardEntry[]>([]);
  const [campaignItems, setCampaignItems] = useState<AdFinancialSummary[]>([]);
  const [listenerItems, setListenerItems] = useState<TopListenerEntry[]>([]);
  const [tableTotal, setTableTotal] = useState(0);
  const [tableHasMore, setTableHasMore] = useState(false);
  const [tableLoading, setTableLoading] = useState(false);

  // Lazy per-advertiser expanded campaign cache & error state
  const [expandedAdvertiser, setExpandedAdvertiser] = useState<string | null>(null);
  const [advertiserAdsMap, setAdvertiserAdsMap] = useState<Record<string, AdFinancialSummary[]>>({});
  const [advertiserAdsErrorMap, setAdvertiserAdsErrorMap] = useState<Record<string, string>>({});
  const [loadingAdvertiserEmail, setLoadingAdvertiserEmail] = useState<string | null>(null);

  const tableAbortRef = useRef<AbortController | null>(null);
  const tableSeqRef = useRef(0);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const summarySeqRef = useRef(0);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === debouncedSearch) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput, debouncedSearch]);

  useEffect(() => {
    return () => {
      tableAbortRef.current?.abort();
      summaryAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (workspaceTab !== "overview") return;
    let active = true;
    const loadPulse = async (silent = false) => {
      try {
        if (!silent) setPulseLoading(true);
        const res = await fetch(
          `/api/admin/timeseries?metric=${encodeURIComponent(pulseMetric)}&granularity=${encodeURIComponent(pulseGranularity)}`,
          { cache: "no-store" }
        );
        const json = await res.json().catch(() => null);
        if (active && res.ok && json?.success) {
          setPulseData(json as TimeseriesResponse);
        }
      } catch {
      } finally {
        if (active && !silent) setPulseLoading(false);
      }
    };
    void loadPulse(false);
    if (pulseGranularity === "seconds") {
      const id = setInterval(() => {
        if (
          typeof document !== "undefined" &&
          (document.hidden === true || document.visibilityState === "hidden")
        ) {
          return;
        }
        void loadPulse(true);
      }, 30_000);
      return () => {
        active = false;
        clearInterval(id);
      };
    }
    return () => {
      active = false;
    };
  }, [workspaceTab, pulseMetric, pulseGranularity]);

  const launchChart = (req: ChartLaunchRequest) => {
    onOpenChart?.(req);
  };

  const fetchSummary = useCallback(async (fresh = false) => {
    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    const seq = ++summarySeqRef.current;

    try {
      if (fresh) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      const res = await fetch(
        `/api/admin/market-intelligence?view=summary${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      const json = await res.json().catch(() => ({}));
      if (seq !== summarySeqRef.current) return;
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to load market intelligence summary");
      }
      setSummaryData(json as SummaryViewResponse);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "AbortError" || seq !== summarySeqRef.current) {
        return;
      }
      const msg = err instanceof Error ? err.message : "Failed to load market intelligence";
      setErrorMsg(msg);
    } finally {
      if (seq === summarySeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  const fetchExplorerPage = useCallback(
    async (fresh = false) => {
      if (workspaceTab === "overview") return;

      if (workspaceTab === "sectors") {
        tableAbortRef.current?.abort();
        const controller = new AbortController();
        tableAbortRef.current = controller;
        const seq = ++tableSeqRef.current;

        const params = new URLSearchParams();
        params.set("sector", sectorFilter);
        params.set("page", String(page));
        params.set("limit", String(PAGE_LIMIT));
        if (fresh) params.set("fresh", "true");

        setSectorLoading(true);
        setErrorMsg(null);
        try {
          const res = await fetch(`/api/admin/ad-sectors?${params.toString()}`, {
            cache: "no-store",
            signal: controller.signal,
          });
          const json = await res.json().catch(() => ({}));
          if (seq !== tableSeqRef.current) return;
          if (!res.ok || !json?.success) {
            throw new Error(json?.error || "Failed to load active bidded and boosted sectors");
          }
          setSectorData(json as AdSectorsResponse);
          setTableTotal(Number(json.accountsTotal ?? 0));
          setTableHasMore(Boolean(json.hasMore));
        } catch (err: unknown) {
          if ((err as { name?: string })?.name === "AbortError" || seq !== tableSeqRef.current) {
            return;
          }
          const msg = err instanceof Error ? err.message : "Failed to load sector data";
          setErrorMsg(msg);
        } finally {
          if (seq === tableSeqRef.current) {
            setSectorLoading(false);
          }
        }
        return;
      }

      tableAbortRef.current?.abort();
      const controller = new AbortController();
      tableAbortRef.current = controller;
      const seq = ++tableSeqRef.current;

      const params = new URLSearchParams();
      params.set("view", workspaceTab);
      params.set("page", String(page));
      params.set("limit", String(PAGE_LIMIT));
      if (fresh) params.set("fresh", "true");
      if (debouncedSearch) params.set("search", debouncedSearch);

      if (workspaceTab === "advertisers") {
        params.set("status", advertiserFilter);
        if (advertiserCategory !== "all") params.set("category", advertiserCategory);
      } else if (workspaceTab === "campaigns") {
        params.set("status", campaignStatusFilter);
        params.set("sort", campaignSort);
        if (campaignCategory !== "all") params.set("category", campaignCategory);
      } else {
        params.set("sort", listenerSort);
        if (listenerMonetized !== "all") params.set("monetized", listenerMonetized);
      }

      setTableLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch(`/api/admin/market-intelligence?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (seq !== tableSeqRef.current) return;
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "Failed to load table data");
        }
        const items = Array.isArray(json.items) ? json.items : [];
        if (workspaceTab === "advertisers") {
          setAdvertiserItems(items as AdvertiserLeaderboardEntry[]);
        } else if (workspaceTab === "campaigns") {
          setCampaignItems(items as AdFinancialSummary[]);
        } else {
          setListenerItems(items as TopListenerEntry[]);
        }
        setTableTotal(Number(json.total ?? items.length));
        setTableHasMore(Boolean(json.hasMore));
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === "AbortError" || seq !== tableSeqRef.current) {
          return;
        }
        const msg = err instanceof Error ? err.message : "Failed to load table page";
        setErrorMsg(msg);
      } finally {
        if (seq === tableSeqRef.current) {
          setTableLoading(false);
        }
      }
    },
    [
      workspaceTab,
      page,
      debouncedSearch,
      advertiserFilter,
      advertiserCategory,
      campaignCategory,
      campaignStatusFilter,
      campaignSort,
      listenerSort,
      listenerMonetized,
      sectorFilter,
    ]
  );

  useEffect(() => {
    void fetchSummary(false);
  }, [fetchSummary]);

  useEffect(() => {
    void fetchExplorerPage(false);
  }, [fetchExplorerPage]);

  const switchWorkspaceTab = (next: WorkspaceTab) => {
    setWorkspaceTab(next);
    setPage(1);
    setTableTotal(0);
    setTableHasMore(false);
    setErrorMsg(null);
    setExpandedAdvertiser(null);
    setSearchInput("");
    setDebouncedSearch("");
  };

  const fetchAdvertiserAds = async (email: string) => {
    setLoadingAdvertiserEmail(email);
    setAdvertiserAdsErrorMap((prev) => {
      const next = { ...prev };
      delete next[email];
      return next;
    });
    try {
      const res = await fetch(
        `/api/admin/market-intelligence?view=advertiser_ads&email=${encodeURIComponent(email)}`,
        { cache: "no-store" }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success || !Array.isArray(json.items)) {
        throw new Error(json?.error || "Failed to load advertiser campaigns");
      }
      setAdvertiserAdsMap((prev) => ({ ...prev, [email]: json.items }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to load advertiser campaigns";
      setAdvertiserAdsErrorMap((prev) => ({ ...prev, [email]: msg }));
    } finally {
      setLoadingAdvertiserEmail((cur) => (cur === email ? null : cur));
    }
  };

  const handleToggleAdvertiserExpand = async (email: string) => {
    if (expandedAdvertiser === email) {
      setExpandedAdvertiser(null);
      return;
    }
    setExpandedAdvertiser(email);
    if (advertiserAdsMap[email]) return;
    await fetchAdvertiserAds(email);
  };

  const handleLiveSync = async () => {
    setAdvertiserAdsMap({});
    setAdvertiserAdsErrorMap({});
    setExpandedAdvertiser(null);
    await Promise.all([
      fetchSummary(true),
      workspaceTab === "overview" ? Promise.resolve() : fetchExplorerPage(true),
    ]);
  };

  const handleLiveSyncRef = useRef(handleLiveSync);
  handleLiveSyncRef.current = handleLiveSync;
  useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "market-intelligence") {
        void handleLiveSyncRef.current();
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, []);

  const maskMoney = (v: number | string) =>
    showAdminBalance ? formatCurrency(v) : "₦••••••••";

  const categories = summaryData?.categories || [];
  const categoryMarketBoard = summaryData?.categoryMarketBoard || [];
  const boostIndex = summaryData?.boostHighlightPriceIndex;
  const filterableCategories = categories.filter((c) => !c.isHighlightRow);
  const resolveCategoryLabel = (catValue: string) =>
    catValue === "all"
      ? null
      : filterableCategories.find((c) => c.category === catValue)?.label || catValue;
  const activeAdvertiserCategoryLabel = resolveCategoryLabel(advertiserCategory);
  const activeCampaignCategoryLabel = resolveCategoryLabel(campaignCategory);

  // Category circulation totals rendered inside OverviewCategoryBoards <tfoot>
  const categoryTotals = computeCategoryTotals(categories);
  const categoryTotalsCtr =
    categoryTotals.views > 0 ? (categoryTotals.clicks / categoryTotals.views) * 100 : 0;

  const canExport =
    workspaceTab === "overview"
      ? categories.length > 0
      : workspaceTab === "sectors"
      ? Boolean(sectorData?.accounts?.length)
      : workspaceTab === "advertisers"
      ? advertiserItems.length > 0
      : workspaceTab === "campaigns"
      ? campaignItems.length > 0
      : listenerItems.length > 0;

  const handleExportCsv = () => {
    exportMarketCsv({
      workspaceTab,
      page,
      categories,
      advertiserItems,
      campaignItems,
      listenerItems,
      sectorAccounts: sectorData?.accounts || [],
    });
  };

  const s = summaryData?.summary;
  const activeCount =
    workspaceTab === "advertisers"
      ? advertiserItems.length
      : workspaceTab === "campaigns"
      ? campaignItems.length
      : listenerItems.length;
  const startRow = tableTotal === 0 ? 0 : (page - 1) * PAGE_LIMIT + 1;
  const endRow = Math.min(tableTotal, (page - 1) * PAGE_LIMIT + activeCount);
  const totalPages = Math.max(1, Math.ceil(tableTotal / PAGE_LIMIT));

  const totalPayoutUniverse = s ? s.totalPaidOutWithdrawals + s.totalUnpaidLiability : 0;
  const paidOutPct =
    totalPayoutUniverse > 0
      ? Math.min(100, Math.max(0, (s!.totalPaidOutWithdrawals / totalPayoutUniverse) * 100))
      : 0;

  return (
    <div className={styles.edPage}>
      <MarketHeaderAndTabs
        generatedAt={summaryData?.generatedAt}
        showAdminBalance={showAdminBalance}
        toggleAdminBalance={toggleAdminBalance}
        canExport={canExport}
        onExportCsv={handleExportCsv}
        refreshing={refreshing}
        loading={loading}
        onLiveSync={() => void handleLiveSync()}
        workspaceTab={workspaceTab}
        onSelectTab={switchWorkspaceTab}
        summary={s}
      />

      {errorMsg && <div className={styles.errorText}>{errorMsg}</div>}

      {loading && !summaryData ? (
        <div className={styles.emptyStateText}>
          Loading market circulation, spend, and revenue ledger...
        </div>
      ) : summaryData && s ? (
        <>
          {workspaceTab === "overview" && (
            <>
              <OverviewHeadlineAndPulse
                summary={s}
                showAdminBalance={showAdminBalance}
                formatCurrency={formatCurrency}
                maskMoney={maskMoney}
                pulseMetric={pulseMetric}
                setPulseMetric={setPulseMetric}
                pulseGranularity={pulseGranularity}
                setPulseGranularity={setPulseGranularity}
                pulseData={pulseData}
                pulseLoading={pulseLoading}
                onOpenChart={onOpenChart}
                launchChart={launchChart}
              />

              <OverviewLedgersSection
                summary={s}
                paidOutPct={paidOutPct}
                maskMoney={maskMoney}
                onOpenChart={onOpenChart}
                launchChart={launchChart}
                onViewRunningAdvertisers={() => {
                  setAdvertiserFilter("running");
                  switchWorkspaceTab("advertisers");
                }}
              />

              <OverviewCategoryBoards
                boostIndex={boostIndex}
                categoryMarketBoard={categoryMarketBoard}
                categories={categories}
                categoryTotals={categoryTotals}
                categoryTotalsCtr={categoryTotalsCtr}
                maskMoney={maskMoney}
                onOpenChart={onOpenChart}
                launchChart={launchChart}
                onBrowseAllCampaigns={() => switchWorkspaceTab("campaigns")}
                onOpenCategoryCampaigns={(category) => {
                  setCampaignCategory(category);
                  setCampaignStatusFilter("all");
                  switchWorkspaceTab("campaigns");
                }}
              />
            </>
          )}

          {workspaceTab === "sectors" && (
            <BidBoostSectorsSection
              data={sectorData}
              loading={sectorLoading}
              sectorFilter={sectorFilter}
              onChangeSectorFilter={(next) => {
                setSectorFilter(next);
                setPage(1);
              }}
              page={page}
              limit={PAGE_LIMIT}
              onPrevPage={() => setPage((p) => Math.max(1, p - 1))}
              onNextPage={() => setPage((p) => p + 1)}
              onSelectUser={onSelectUser}
              maskMoney={maskMoney}
            />
          )}

          {workspaceTab === "advertisers" && (
            <AdvertisersExplorerSection
              advertiserFilter={advertiserFilter}
              onChangeFilter={(next) => {
                setAdvertiserFilter(next);
                setPage(1);
              }}
              advertiserCategory={advertiserCategory}
              onChangeCategory={(next) => {
                setAdvertiserCategory(next);
                setPage(1);
              }}
              activeAdvertiserCategoryLabel={activeAdvertiserCategoryLabel}
              filterableCategories={filterableCategories}
              searchInput={searchInput}
              onChangeSearch={setSearchInput}
              tableLoading={tableLoading}
              page={page}
              startRow={startRow}
              endRow={endRow}
              tableTotal={tableTotal}
              totalPages={totalPages}
              tableHasMore={tableHasMore}
              onPrevPage={() => setPage((p) => Math.max(1, p - 1))}
              onNextPage={() => setPage((p) => p + 1)}
              advertiserItems={advertiserItems}
              expandedAdvertiser={expandedAdvertiser}
              advertiserAdsMap={advertiserAdsMap}
              advertiserAdsErrorMap={advertiserAdsErrorMap}
              loadingAdvertiserEmail={loadingAdvertiserEmail}
              onToggleExpand={(email) => void handleToggleAdvertiserExpand(email)}
              onRetryAdvertiserAds={(email) => void fetchAdvertiserAds(email)}
              onSelectUser={onSelectUser}
              onInspectAd={onInspectAd}
              maskMoney={maskMoney}
              onOpenChart={onOpenChart}
              launchChart={launchChart}
            />
          )}

          {workspaceTab === "campaigns" && (
            <CampaignsExplorerSection
              campaignStatusFilter={campaignStatusFilter}
              onChangeStatusFilter={(next) => {
                setCampaignStatusFilter(next);
                setPage(1);
              }}
              campaignCategory={campaignCategory}
              onChangeCategory={(next) => {
                setCampaignCategory(next);
                setPage(1);
              }}
              campaignSort={campaignSort}
              onChangeSort={(next) => {
                setCampaignSort(next);
                setPage(1);
              }}
              activeCampaignCategoryLabel={activeCampaignCategoryLabel}
              filterableCategories={filterableCategories}
              searchInput={searchInput}
              onChangeSearch={setSearchInput}
              tableLoading={tableLoading}
              page={page}
              startRow={startRow}
              endRow={endRow}
              tableTotal={tableTotal}
              totalPages={totalPages}
              tableHasMore={tableHasMore}
              onPrevPage={() => setPage((p) => Math.max(1, p - 1))}
              onNextPage={() => setPage((p) => p + 1)}
              campaignItems={campaignItems}
              onInspectAd={onInspectAd}
              onSelectUser={onSelectUser}
              maskMoney={maskMoney}
              onOpenChart={onOpenChart}
              launchChart={launchChart}
            />
          )}

          {workspaceTab === "listeners" && (
            <ListenersExplorerSection
              listenerMonetized={listenerMonetized}
              onChangeMonetized={(next) => {
                setListenerMonetized(next);
                if (next === "unmonetized" && listenerSort === "earned") {
                  setListenerSort("platform_earned");
                }
                setPage(1);
              }}
              listenerSort={listenerSort}
              onChangeSort={(next) => {
                setListenerSort(next);
                setPage(1);
              }}
              searchInput={searchInput}
              onChangeSearch={setSearchInput}
              tableLoading={tableLoading}
              page={page}
              startRow={startRow}
              endRow={endRow}
              tableTotal={tableTotal}
              totalPages={totalPages}
              tableHasMore={tableHasMore}
              onPrevPage={() => setPage((p) => Math.max(1, p - 1))}
              onNextPage={() => setPage((p) => p + 1)}
              listenerItems={listenerItems}
              onSelectUser={onSelectUser}
              maskMoney={maskMoney}
              onOpenChart={onOpenChart}
              launchChart={launchChart}
            />
          )}
        </>
      ) : null}
    </div>
  );
}
