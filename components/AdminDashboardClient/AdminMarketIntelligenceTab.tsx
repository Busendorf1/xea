"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  RefreshCw,
  Search,
  Download,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  ArrowRight,
  HelpCircle,
  X,
} from "lucide-react";
import styles from "./page.module.css";
import { formatDurationCompact } from "./AdminAdIntelligenceModal";
import AdminStockChart from "./AdminStockChart";
import { GraphTriggerButton } from "./AdminMetricChartModal";
import {
  AT_A_GLANCE_METRICS,
  GRANULARITY_OPTIONS,
  type ChartLaunchRequest,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import type {
  AdFinancialSummary,
  AdvertiserLeaderboardEntry,
  CategoryCirculationRow,
  PlatformFinancialSummary,
  TopListenerEntry,
} from "@/lib/admin/adminMarketMetrics";

interface SummaryViewResponse {
  success: boolean;
  mode?: "rollup" | "fallback";
  cached?: boolean;
  summary: PlatformFinancialSummary;
  categories: CategoryCirculationRow[];
  generatedAt: string;
}

interface AdminMarketIntelligenceTabProps {
  showAdminBalance: boolean;
  toggleAdminBalance: () => void;
  formatCurrency: (amount: number | string) => string;
  onInspectAd: (ad: AdFinancialSummary) => void;
  onSelectUser: (email: string) => void;
  onOpenChart?: (req: ChartLaunchRequest) => void;
}

type WorkspaceTab = "overview" | "advertisers" | "campaigns" | "listeners";
type AdvertiserFilter = "all" | "running" | "concluded";
type CampaignSort = "spend" | "views" | "clicks";
type ListenerSort = "earned" | "platform_earned" | "clicks" | "buy_clicks" | "time" | "views";
type ListenerMonetizedFilter = "all" | "monetized" | "unmonetized";

function MetricInfoTip({ text }: { text: string }) {
  return (
    <span
      className={styles.edInfoWrap}
      tabIndex={0}
      aria-label={text}
      title={text}
      onClick={(e) => e.stopPropagation()}
    >
      <HelpCircle size={12} className={styles.edInfoIcon} />
      <span className={styles.edInfoTooltip} role="tooltip">
        {text}
      </span>
    </span>
  );
}

const PAGE_LIMIT = 25;

function escapeCsv(val: unknown): string {
  let s = val === null || val === undefined ? "" : String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function formatSyncTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatCampaignStatusLabel(status?: string | null): string {
  if (status === "active") return "Running";
  if (status === "paused") return "Paused";
  if (status === "pending") return "Pending";
  return "Concluded";
}

function handleRowKeyDown(e: React.KeyboardEvent, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
}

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
  const [campaignStatusFilter, setCampaignStatusFilter] = useState<"all" | "active" | "concluded">(
    "all"
  );
  const [campaignSort, setCampaignSort] = useState<CampaignSort>("spend");
  const [listenerSort, setListenerSort] = useState<ListenerSort>("earned");
  const [listenerMonetized, setListenerMonetized] = useState<ListenerMonetizedFilter>("all");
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
      const id = setInterval(() => void loadPulse(true), 3000);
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
    try {
      if (fresh) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      const res = await fetch(
        `/api/admin/market-intelligence?view=summary${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store" }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to load market intelligence summary");
      }
      setSummaryData(json as SummaryViewResponse);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to load market intelligence";
      setErrorMsg(msg);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const fetchExplorerPage = useCallback(
    async (fresh = false) => {
      if (workspaceTab === "overview") return;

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

  const maskMoney = (v: number | string) =>
    showAdminBalance ? formatCurrency(v) : "₦••••••••";

  const categories = summaryData?.categories || [];
  const filterableCategories = categories.filter((c) => !c.isHighlightRow);
  const resolveCategoryLabel = (catValue: string) =>
    catValue === "all"
      ? null
      : filterableCategories.find((c) => c.category === catValue)?.label || catValue;
  const activeAdvertiserCategoryLabel = resolveCategoryLabel(advertiserCategory);
  const activeCampaignCategoryLabel = resolveCategoryLabel(campaignCategory);

  const categoryTotals = categories.reduce(
    (acc, c) => {
      acc.activeAds += c.activeAdsCount;
      acc.concludedAds += c.concludedAdsCount;
      acc.inCirculation += c.inCirculation;
      acc.beingSpent += c.beingSpentCommitted;
      acc.spentSoFar += c.spentSoFar;
      acc.worthOfAttention += c.worthOfAttention;
      acc.views += c.totalViews;
      acc.clicks += c.totalCtaClicks;
      return acc;
    },
    {
      activeAds: 0,
      concludedAds: 0,
      inCirculation: 0,
      beingSpent: 0,
      spentSoFar: 0,
      worthOfAttention: 0,
      views: 0,
      clicks: 0,
    }
  );
  const categoryTotalsCtr =
    categoryTotals.views > 0 ? (categoryTotals.clicks / categoryTotals.views) * 100 : 0;

  const canExport =
    workspaceTab === "overview"
      ? categories.length > 0
      : workspaceTab === "advertisers"
      ? advertiserItems.length > 0
      : workspaceTab === "campaigns"
      ? campaignItems.length > 0
      : listenerItems.length > 0;

  const handleExportCsv = () => {
    let headers: string[] = [];
    let rows: Array<Array<string | number>> = [];
    let filename = "paayh_market_intelligence.csv";
    const rankOffset = (page - 1) * PAGE_LIMIT;

    if (workspaceTab === "overview") {
      filename = "paayh_category_circulation.csv";
      headers = [
        "Category",
        "Active Ads",
        "Concluded Ads",
        "In Circulation (NGN)",
        "Share %",
        "Being Spent (NGN)",
        "Spent So Far (NGN)",
        "Worth of Attention (NGN)",
        "Worth Per View (NGN)",
        "Views",
        "Clicks",
        "CTR %",
        "Avg CPI (NGN)",
      ];
      rows = categories.map((c) => [
        c.label,
        c.activeAdsCount,
        c.concludedAdsCount,
        c.inCirculation,
        Number(c.shareOfCirculationPct.toFixed(2)),
        c.beingSpentCommitted,
        c.spentSoFar,
        c.worthOfAttention,
        c.worthPerView,
        c.totalViews,
        c.totalCtaClicks,
        Number(c.ctr.toFixed(2)),
        c.avgCpi,
      ]);
    } else if (workspaceTab === "advertisers") {
      filename = `paayh_advertiser_spenders_p${page}.csv`;
      headers = [
        "Rank",
        "Advertiser",
        "Email",
        "Status",
        "Total Spend (NGN)",
        "Active Budget (NGN)",
        "Active In Circulation (NGN)",
        "Concluded Spend (NGN)",
        "Active Ads",
        "Concluded Ads",
        "Total Views",
        "Total Clicks",
        "CTR %",
      ];
      rows = advertiserItems.map((a, i) => [
        rankOffset + i + 1,
        a.displayName,
        a.userEmail,
        a.isCurrentlyRunning ? "Running" : "Concluded",
        a.totalSpend,
        a.activeSpendCommitted,
        a.activeRemainingCirculation,
        a.concludedSpend,
        a.activeAdsCount,
        a.concludedAdsCount,
        a.totalViews,
        a.totalCtaClicks,
        a.ctr,
      ]);
    } else if (workspaceTab === "campaigns") {
      filename = `paayh_campaigns_spend_p${page}.csv`;
      headers = [
        "Campaign ID",
        "Title",
        "Category",
        "Status",
        "Advertiser Email",
        "Budget (NGN)",
        "Spent So Far (NGN)",
        "In Circulation (NGN)",
        "Views",
        "CTA Clicks",
        "CTR %",
      ];
      rows = campaignItems.map((c) => [
        c.id,
        c.title,
        c.categoryLabel,
        c.status,
        c.userEmail,
        c.totalBudget,
        c.consumedSpend,
        c.remainingCirculation,
        c.totalViews,
        c.totalCtaClicks,
        c.ctr,
      ]);
    } else {
      filename = `paayh_top_listeners_p${page}.csv`;
      headers = [
        "Rank",
        "Listener",
        "Email",
        "Account Status",
        "Earned by User (NGN)",
        "Earned for Platform (NGN)",
        "Total Focus Seconds",
        "Ads Viewed",
        "Total CTA Clicks",
        "Buy CTA Clicks",
        "Wallet Balance (NGN)",
        "Withdrawn (NGN)",
        "ATW Tier",
      ];
      rows = listenerItems.map((l, i) => [
        rankOffset + i + 1,
        l.displayName,
        l.userEmail,
        l.isMonetized ? "Monetized" : "Unmonetized",
        l.totalEarned,
        l.platformRetainedRevenue,
        l.totalFocusSeconds,
        l.totalViews,
        l.totalClicks,
        l.buyClicks,
        l.walletBalance,
        l.totalWithdrawn,
        l.atwTier || "ATW1",
      ]);
    }

    const csv = [
      headers.map(escapeCsv).join(","),
      ...rows.map((r) => r.map(escapeCsv).join(",")),
    ].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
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
      {/* Page Header */}
      <header className={`${styles.edPageHeader} ${styles.edPageHeaderNoBorder}`}>
        <div className={styles.edHeaderText}>
          <div className={styles.edHeaderTitleRow}>
            <h1 className={styles.sectionTitle}>Market &amp; Revenue</h1>
            {summaryData?.generatedAt && (
              <span className={styles.edHeaderMeta}>
                Updated {formatSyncTime(summaryData.generatedAt)}
              </span>
            )}
          </div>
          <p className={styles.sectionSubtitle}>
            Circulation across ad categories, advertiser spending, platform revenue, and payout
            obligations.
          </p>
        </div>

        <div className={styles.edHeaderActions}>
          <button type="button" onClick={toggleAdminBalance} className={styles.edGhostBtn}>
            {showAdminBalance ? <EyeOff size={15} /> : <Eye size={15} />}
            <span>{showAdminBalance ? "Hide Figures" : "Show Figures"}</span>
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={!canExport}
            className={styles.edGhostBtn}
          >
            <Download size={15} />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            onClick={() => void handleLiveSync()}
            disabled={refreshing || loading}
            className={styles.edPrimaryBtn}
          >
            <RefreshCw size={14} className={refreshing ? "spin" : ""} />
            <span>{refreshing ? "Syncing..." : "Sync"}</span>
          </button>
        </div>
      </header>

      {/* Primary Workspace Tabs */}
      <nav className={styles.edTabNav} aria-label="Market intelligence views">
        <button
          type="button"
          onClick={() => switchWorkspaceTab("overview")}
          className={`${styles.edTabItem} ${
            workspaceTab === "overview" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Overview &amp; Categories</span>
        </button>

        <button
          type="button"
          onClick={() => switchWorkspaceTab("advertisers")}
          className={`${styles.edTabItem} ${
            workspaceTab === "advertisers" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Advertisers</span>
          {s && <span className={styles.edTabCount}>{s.totalAdvertisersCount.toLocaleString()}</span>}
        </button>

        <button
          type="button"
          onClick={() => switchWorkspaceTab("campaigns")}
          className={`${styles.edTabItem} ${
            workspaceTab === "campaigns" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Campaigns</span>
          {s && (
            <span className={styles.edTabCount}>
              {(s.activeAdsCount + s.concludedAdsCount).toLocaleString()}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => switchWorkspaceTab("listeners")}
          className={`${styles.edTabItem} ${
            workspaceTab === "listeners" ? styles.edTabItemActive : ""
          }`}
        >
          <span>Top Listeners</span>
        </button>
      </nav>

      {errorMsg && <div className={styles.errorText}>{errorMsg}</div>}

      {loading && !summaryData ? (
        <div className={styles.emptyStateText}>
          Loading market circulation, spend, and revenue ledger...
        </div>
      ) : summaryData && s ? (
        <>
          {/* ==============================================================
              VIEW 1: OVERVIEW & CATEGORIES
             ============================================================== */}
          {workspaceTab === "overview" && (
            <>
              {/* 1. Headline Financial Strip */}
              <section className={styles.edSection}>
                <div className={styles.edMetricGrid}>
                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>
                      Platform GDP (Total Entered)
                      <MetricInfoTip text="Total paid money entered into the platform across all Paid Ads (Active + Pending + Concluded) and Highlights (Active + Pending + Concluded), including boosts. Excludes free admin broadcasts." />
                      {onOpenChart && (
                        <GraphTriggerButton
                          title="Graph Platform GDP over time"
                          onClick={() =>
                            launchChart({
                              metric: "gdp",
                              title: "Platform GDP (Paid Volume Entered)",
                            })
                          }
                        />
                      )}
                    </span>
                    <span
                      className={styles.edMetricValue}
                      title={maskMoney(s.platformGdpTotal)}
                    >
                      {maskMoney(s.platformGdpTotal)}
                    </span>
                    <span className={styles.edMetricNote}>
                      Ads {maskMoney(s.totalAdsVolume)} · Highlights{" "}
                      {maskMoney(s.totalHighlightsVolume)}
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>
                      In Circulation (Live Ads)
                      <MetricInfoTip text="Unspent balance still inside ACTIVE running paid ads only (Active Budget minus Delivered Spend). Excludes pending approval queues and Highlights. This is the live pool users are exhausting right now." />
                      {onOpenChart && (
                        <GraphTriggerButton
                          title="Graph Money in Circulation"
                          onClick={() =>
                            launchChart({
                              metric: "circulation",
                              title: "Money in Circulation (Active Unexhausted Pool)",
                            })
                          }
                        />
                      )}
                    </span>
                    <span
                      className={styles.edMetricValue}
                      title={maskMoney(s.inCirculationTotal)}
                    >
                      {maskMoney(s.inCirculationTotal)}
                    </span>
                    <span className={styles.edMetricNote}>
                      85% earner pool left: {maskMoney(s.yetToBePaidOutActiveEarnerPool)}
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>
                      Bidding &amp; Boosted Pool
                      <MetricInfoTip text="Dedicated capital committed via priority Bidding (is_bidded / bid_price campaigns & highlights) plus Boosted add-on budgets." />
                      {onOpenChart && (
                        <GraphTriggerButton
                          title="Graph Bidding & Boosted Pool"
                          onClick={() =>
                            launchChart({
                              metric: "bidding_pool",
                              title: "Bidding Pool & Boosted Capital",
                            })
                          }
                        />
                      )}
                    </span>
                    <span
                      className={styles.edMetricValue}
                      title={maskMoney(s.totalBidAndBoostPoolWorth)}
                    >
                      {maskMoney(s.totalBidAndBoostPoolWorth)}
                    </span>
                    <span className={styles.edMetricNote}>
                      Bids {maskMoney(s.totalBiddingPoolWorth)} ({maskMoney(s.activeBiddingPoolWorth)} active) · Boosts {maskMoney(s.totalBoostedPoolWorth)}
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>
                      Platform Earned (Realized)
                      <MetricInfoTip text="Realized platform ad margin (Delivered Ad Spend minus User Earner Credits Issued — captures both the 15% fee and unmonetized retained views) + Total Highlights Revenue + Forfeited Absorbed." />
                      {onOpenChart && (
                        <GraphTriggerButton
                          title="Graph Platform Revenue"
                          onClick={() =>
                            launchChart({
                              metric: "platform_revenue",
                              title: "Platform Realized Revenue",
                            })
                          }
                        />
                      )}
                    </span>
                    <span
                      className={styles.edMetricValue}
                      title={maskMoney(s.platformTotalEarnedIncludingHighlights)}
                    >
                      {maskMoney(s.platformTotalEarnedIncludingHighlights)}
                    </span>
                    <span className={styles.edMetricNote}>
                      Accruing 15% live: {maskMoney(s.platformEarningAccruingMinFee)} · Today{" "}
                      {maskMoney(s.platformEarningToday)}
                    </span>
                  </div>
                </div>
              </section>

              {/* 1b. At-a-Glance Live Stock Pulse (Seconds -> Years) */}
              <section className={styles.edSection}>
                <div className={styles.edStockCard}>
                  <div className={styles.edStockHeader}>
                    <div>
                      <p className={styles.edSectionEyebrow}>Live Growth &amp; Decline Market Chart</p>
                      <h2 className={styles.edSectionTitle}>
                        {AT_A_GLANCE_METRICS.find((m) => m.metric === pulseMetric)?.label ||
                          "Platform Market Pulse"}
                      </h2>
                    </div>

                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                      <div className={styles.edGranularityBar} role="tablist" aria-label="Pulse timeframe">
                        {GRANULARITY_OPTIONS.map((g) => (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() => setPulseGranularity(g.id)}
                            className={`${styles.edGranularityBtn} ${
                              pulseGranularity === g.id ? styles.edGranularityBtnActive : ""
                            }`}
                            title={g.windowLabel}
                          >
                            {g.shortLabel}
                          </button>
                        ))}
                      </div>
                      {onOpenChart && (
                        <button
                          type="button"
                          className={styles.edGhostBtn}
                          onClick={() =>
                            launchChart({
                              metric: pulseMetric,
                              title:
                                AT_A_GLANCE_METRICS.find((m) => m.metric === pulseMetric)?.label ||
                                "Platform Pulse",
                              defaultGranularity: pulseGranularity,
                            })
                          }
                        >
                          <span>Expand</span>
                          <ArrowRight size={13} />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className={styles.edMetricQuickPills} style={{ marginBottom: "0.75rem" }}>
                    {AT_A_GLANCE_METRICS.map((m) => (
                      <button
                        key={m.metric}
                        type="button"
                        onClick={() => setPulseMetric(m.metric)}
                        className={`${styles.edMetricQuickPill} ${
                          pulseMetric === m.metric ? styles.edMetricQuickPillActive : ""
                        }`}
                        title={m.subtitle}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <AdminStockChart
                    data={pulseData}
                    loading={pulseLoading}
                    height={220}
                    formatCurrency={formatCurrency}
                    showAdminBalance={showAdminBalance}
                  />
                </div>
              </section>

              {/* 1c. Bidding Pool & Worth of Attention Across Time Units */}
              <section className={styles.edSection}>
                <div className={styles.edSectionHead}>
                  <div>
                    <p className={styles.edSectionEyebrow}>Attention Valuation &amp; Priority Pools</p>
                    <h2 className={styles.edSectionTitle}>
                      Worth of Attention (1 View, 16s, 60s, 1h, 1d, 1w, 1m) &amp; Bidding Pool
                    </h2>
                  </div>
                </div>

                <div className={styles.edAttentionUnitGrid}>
                  {(
                    [
                      {
                        label: "1 Attention (Avg View)",
                        val: maskMoney(s.worthOfOneAttention),
                        metric: "attention_worth_1" as const,
                      },
                      {
                        label: "16 Seconds Block",
                        val: maskMoney(s.worthOf16Seconds),
                        metric: "attention_worth_16s" as const,
                      },
                      {
                        label: "60 Seconds (1 Min)",
                        val: maskMoney(s.worthOf60Seconds),
                        metric: "attention_worth_60s" as const,
                      },
                      {
                        label: "1 Hour Attention",
                        val: maskMoney(s.worthOf1Hour),
                        metric: "attention_worth_1h" as const,
                      },
                      {
                        label: "1 Day (24h) Attention",
                        val: maskMoney(s.worthOf1Day),
                        metric: "attention_worth_1d" as const,
                      },
                      {
                        label: "1 Week Attention",
                        val: maskMoney(s.worthOf1Week),
                        metric: "attention_worth_1w" as const,
                      },
                      {
                        label: "1 Month (30d) Attention",
                        val: maskMoney(s.worthOf1Month),
                        metric: "attention_worth_1m" as const,
                      },
                    ] as const
                  ).map((item) => (
                    <div key={item.metric} className={styles.edMetricCellFlat}>
                      <span className={styles.edMetricLabel}>
                        {item.label}
                        {onOpenChart && (
                          <GraphTriggerButton
                            title={`Graph ${item.label} over time`}
                            onClick={() =>
                              launchChart({
                                metric: item.metric,
                                title: `Worth of ${item.label}`,
                              })
                            }
                          />
                        )}
                      </span>
                      <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                        {item.val}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              {/* 2. Platform Money Pools (GDP) & Total Worth of Attention */}
              <section className={styles.edSection}>
                <div className={styles.edSectionHead}>
                  <div>
                    <p className={styles.edSectionEyebrow}>Platform Liquidity &amp; Attention</p>
                    <h2 className={styles.edSectionTitle}>
                      Money Pools Breakdown (Active, Pending, Boosted) &amp; Worth of Attention
                    </h2>
                  </div>
                </div>

                <div className={styles.edSplitGrid}>
                  <div className={styles.edLedgerCol}>
                    <div className={styles.edLedgerHeading}>
                      <h3 className={styles.edLedgerTitle}>Platform Money Pools (GDP)</h3>
                      <span className={styles.edLedgerSub}>Ads + Highlights lifecycle</span>
                    </div>

                    <div className={styles.edLedgerList}>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Paid Ads Volume (All Stages)
                          <MetricInfoTip text="Sum of Active Committed Ads + Pending Ads Awaiting Approval + Concluded Ads." />
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalAdsVolume)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Active Ads Committed ({s.activeAdsCount.toLocaleString()} ads)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.beingSpentCommitted)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Pending Approval Ads ({s.pendingAdsCount.toLocaleString()} waiting)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.pendingApprovalBudget)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Concluded Paid Ads ({s.concludedAdsCount.toLocaleString()} finished)
                        </span>
                        <span className={styles.edLedgerVal}>{maskMoney(s.concludedAdsSpend)}</span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Ads Boosted Add-On Portion
                          <MetricInfoTip text="Extra boosted_amount budgets added on top of base campaigns (included inside Active & Concluded totals above)." />
                        </span>
                        <span className={styles.edLedgerVal}>{maskMoney(s.adsBoostedSpend)}</span>
                      </div>

                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Total Bidding Pool ({s.biddedAdsCount} ads · {s.biddedHighlightsCount} highlights)
                          <MetricInfoTip text="Base capital committed via priority Bidding campaigns (excluding separate boost top-ups)." />
                          {onOpenChart && (
                            <GraphTriggerButton
                              title="Graph Bidding Pool Worth"
                              onClick={() =>
                                launchChart({
                                  metric: "bidding_pool",
                                  title: "Bidding Pool Worth",
                                })
                              }
                            />
                          )}
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalBiddingPoolWorth)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Active Bidding Pool · Ads {maskMoney(s.adsBiddedSpend)} · Highlights{" "}
                          {maskMoney(s.highlightsBiddedSpend)}
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.activeBiddingPoolWorth)} live
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Highlights Volume (All Stages)
                          <MetricInfoTip text="Total Highlights spend across Active, Pending Approval, and Concluded/Expired Highlights (100% platform revenue)." />
                          {onOpenChart && (
                            <GraphTriggerButton
                              title="Graph Highlights Spend"
                              onClick={() =>
                                launchChart({
                                  metric: "highlights_spend",
                                  title: "Highlights Spend Volume",
                                })
                              }
                            />
                          )}
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalHighlightsVolume)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Active Highlights ({s.activeHighlightsCount.toLocaleString()} live)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.activeHighlightsSpend)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Pending Highlights ({s.pendingHighlightsCount.toLocaleString()} waiting)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.pendingHighlightsBudget)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Concluded / Expired Highlights
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.concludedHighlightsSpend)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>Highlights Boosted Portion</span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.highlightsBoostedSpend)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className={styles.edLedgerCol}>
                    <div className={styles.edLedgerHeading}>
                      <h3 className={styles.edLedgerTitle}>Worth of Attention</h3>
                      <span className={styles.edLedgerSub}>Total economic attention value</span>
                    </div>

                    <div className={styles.edLedgerList}>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Total Worth of Attention Traded
                          <MetricInfoTip text="Total economic value paid by advertisers for user attention: Delivered Ads + Live Active Circulation + Highlights Spend." />
                        </span>
                        <span
                          className={`${styles.edLedgerVal} ${styles.edLedgerValStrong} ${styles.edLedgerValPositive}`}
                        >
                          {maskMoney(s.totalWorthOfAttention)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>
                          Total Paid Views &amp; Attention Time
                        </span>
                        <span className={styles.edLedgerVal}>
                          {s.totalPaidViews.toLocaleString()} views ·{" "}
                          {formatDurationCompact(s.totalAttentionSeconds)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>
                          Avg Worth per Paid View
                          <MetricInfoTip text="Delivered Ads + Highlights divided by Total Paid Views — what 1 human impression is worth on average." />
                        </span>
                        <span className={styles.edLedgerVal}>{maskMoney(s.avgWorthPerView)}</span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>
                          Avg Worth per Attention Minute
                          <MetricInfoTip text="Delivered value per 60 seconds of measured human attention." />
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.avgWorthPerAttentionMinute)} / min
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Unmonetized Views Kept by Platform
                          <MetricInfoTip text="Paid ad impressions consumed by unmonetized users: they earn ₦0, so 100% of the ad impression fee stays with the platform." />
                        </span>
                        <span
                          className={`${styles.edLedgerVal} ${styles.edLedgerValStrong} ${styles.edLedgerValPositive}`}
                        >
                          {maskMoney(s.unmonetizedPlatformEarned)} (
                          {s.unmonetizedViewsCount.toLocaleString()} views)
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              {/* 3. Dedicated 2-Column Earnings & Payout Ledger */}
              <section className={styles.edSection}>
                <div className={styles.edSectionHead}>
                  <div>
                    <p className={styles.edSectionEyebrow}>Financial Ledger</p>
                    <h2 className={styles.edSectionTitle}>
                      Platform Revenue Pools &amp; User Payout Obligations
                    </h2>
                  </div>
                  <button
                    type="button"
                    className={styles.edTextLink}
                    onClick={() => {
                      setAdvertiserFilter("running");
                      switchWorkspaceTab("advertisers");
                    }}
                  >
                    <span>View running advertisers</span>
                    <ArrowRight size={14} />
                  </button>
                </div>

                <div className={styles.edSplitGrid}>
                  {/* Left: Platform Earnings */}
                  <div className={styles.edLedgerCol}>
                    <div className={styles.edLedgerHeading}>
                      <h3 className={styles.edLedgerTitle}>Revenue &amp; Fee Pools</h3>
                      <span className={styles.edLedgerSub}>15% floor, pools &amp; unmonetized</span>
                    </div>

                    <div className={styles.edLedgerList}>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Total Platform Earned (Realized)
                          <MetricInfoTip text="Net Realized Ad Margin (15% floor + unmonetized retained impressions) + Highlights Revenue + Forfeited Absorbed." />
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.platformTotalEarnedIncludingHighlights)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Realized Ad Margin (Spent − Paid to Users)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.platformEarnedRealized)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          15% Total Ad Fee Benchmark
                          <MetricInfoTip text="13.5% net company fee + 1.5% affiliate pool = 15% minimum floor on Delivered Ad Spend." />
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.platformFee15Benchmark)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>Net Company Ad Fee (13.5%)</span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.netCompanyAdFee13_5Pct)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Affiliate Pool Earned (1.5% Share)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.affiliatePool1_5Pct)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Agent / Follower Pool Commissions
                          <MetricInfoTip text="1%–2% referral/upline commissions distributed from monetized downline earnings." />
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.agentFollowerPoolEarned)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Unmonetized Views Retained (100% Platform)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.unmonetizedPlatformEarned)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          Highlights Earned (Active {maskMoney(s.activeHighlightsSpend)} ·
                          Concluded {maskMoney(s.concludedHighlightsSpend)})
                        </span>
                        <span className={styles.edLedgerVal}>{maskMoney(s.highlightsSpend)}</span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>Forfeited Absorbed</span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.forfeitedAbsorbed)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Earning Live (15% of Active Circulation)
                        </span>
                        <span
                          className={`${styles.edLedgerVal} ${styles.edLedgerValStrong} ${styles.edLedgerValPositive}`}
                        >
                          {maskMoney(s.platformEarningAccruingMinFee)}
                        </span>
                      </div>
                      <div className={styles.edRunRateBlock}>
                        <span className={styles.edLedgerKey}>Earning Run-Rate</span>
                        <div className={styles.edRunRateGrid}>
                          <div className={styles.edRunRateItem}>
                            <span className={styles.edRunRateLabel}>Today</span>
                            <span
                              className={styles.edRunRateVal}
                              title={maskMoney(s.platformEarningToday)}
                            >
                              {maskMoney(s.platformEarningToday)}
                            </span>
                          </div>
                          <div className={styles.edRunRateItem}>
                            <span className={styles.edRunRateLabel}>7 Days</span>
                            <span
                              className={styles.edRunRateVal}
                              title={maskMoney(s.platformEarning7d)}
                            >
                              {maskMoney(s.platformEarning7d)}
                            </span>
                          </div>
                          <div className={styles.edRunRateItem}>
                            <span className={styles.edRunRateLabel}>30 Days</span>
                            <span
                              className={styles.edRunRateVal}
                              title={maskMoney(s.platformEarning30d)}
                            >
                              {maskMoney(s.platformEarning30d)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>Platform Treasury Balance</span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.treasuryBalance)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Payouts Paid vs Yet to Pay */}
                  <div className={styles.edLedgerCol}>
                    <div className={styles.edLedgerHeading}>
                      <h3 className={styles.edLedgerTitle}>User Earnings &amp; Payouts</h3>
                      <span className={styles.edLedgerSub}>
                        {paidOutPct.toFixed(0)}% disbursed
                      </span>
                    </div>

                    <div className={styles.edRatioBlock}>
                      <div className={styles.edRatioLegend}>
                        <span>
                          Paid Out: <strong>{maskMoney(s.totalPaidOutWithdrawals)}</strong>
                        </span>
                        <span>
                          Yet to Pay: <strong>{maskMoney(s.totalUnpaidLiability)}</strong>
                        </span>
                      </div>
                      <div className={styles.edRatioTrack}>
                        <div
                          className={styles.edRatioFill}
                          style={{ width: `${paidOutPct}%` }}
                        />
                      </div>
                    </div>

                    <div className={styles.edLedgerList}>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Total Earned by Users So Far
                          <MetricInfoTip text="Total cumulative cash credited to all monetized users from the platform so far (withdrawn + still sitting in wallets)." />
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalEarningsCredited)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Paid Out (Completed Withdrawals)
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalPaidOutWithdrawals)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          Yet to Pay Out (Total Unpaid Liability)
                          <MetricInfoTip text="Everything users have earned that has NOT left the bank yet: Wallet Balances + Pending Withdrawals Queue." />
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.totalUnpaidLiability)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>
                          In User Wallets (Yet to Withdraw)
                        </span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.yetToBePaidOutWalletBalances)}
                        </span>
                      </div>
                      <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                        <span className={styles.edLedgerKey}>Pending Withdrawals Queue</span>
                        <span className={styles.edLedgerVal}>
                          {maskMoney(s.yetToBePaidOutPendingWithdrawals)}
                        </span>
                      </div>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKeyStrong}>
                          85% Active Pool Left (Yet to Be Exhausted)
                          <MetricInfoTip text="85% of money currently in circulation inside active paid ads waiting to be earned by monetized users as remaining views occur." />
                        </span>
                        <span className={`${styles.edLedgerVal} ${styles.edLedgerValStrong}`}>
                          {maskMoney(s.yetToBePaidOutActiveEarnerPool)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              {/* 3. Circulation by Ad Category */}
              <section className={styles.edSection}>
                <div className={styles.edSectionHead}>
                  <div>
                    <p className={styles.edSectionEyebrow}>Category Allocation</p>
                    <h2 className={styles.edSectionTitle}>
                      Circulation &amp; Spending by Ad Category
                    </h2>
                    <p className={styles.edSectionDesc}>
                      Select any ad category row to inspect its running and concluded campaigns.
                    </p>
                  </div>
                  <button
                    type="button"
                    className={styles.edTextLink}
                    onClick={() => switchWorkspaceTab("campaigns")}
                  >
                    <span>Browse all campaigns</span>
                    <ArrowRight size={14} />
                  </button>
                </div>

                {categories.length === 0 ? (
                  <div className={styles.emptyStateText}>
                    No ad category circulation records available yet.
                  </div>
                ) : (
                <div className={styles.edTableWrap}>
                  <table className={styles.edTable}>
                    <thead>
                      <tr>
                        <th className={styles.edTh}>Category</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Ads</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>In Circulation</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Share</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Being Spent</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Spent So Far</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Worth of Attention</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Views / CTR</th>
                        <th className={`${styles.edTh} ${styles.edThRight}`}>Avg CPI</th>
                        <th className={styles.edTh} aria-label="Drill down" />
                      </tr>
                    </thead>
                    <tbody>
                      {categories.map((cat) => {
                        const openCategory = () => {
                          if (!cat.isHighlightRow) {
                            setCampaignCategory(cat.category);
                            setCampaignStatusFilter("all");
                            switchWorkspaceTab("campaigns");
                          }
                        };
                        return (
                          <tr
                            key={cat.category}
                            className={!cat.isHighlightRow ? styles.edTrClickable : undefined}
                            tabIndex={!cat.isHighlightRow ? 0 : undefined}
                            onClick={openCategory}
                            onKeyDown={
                              !cat.isHighlightRow
                                ? (e) => handleRowKeyDown(e, openCategory)
                                : undefined
                            }
                          >
                            <td className={styles.edTd}>
                              <div className={styles.edCellPrimary}>{cat.label}</div>
                              {cat.pendingAdsCount > 0 && (
                                <div className={styles.edCellSub}>
                                  {cat.pendingAdsCount} pending approval
                                </div>
                              )}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div className={styles.edNumStrong}>
                                {cat.activeAdsCount.toLocaleString()} active
                              </div>
                              <div className={styles.edCellSub}>
                                {cat.concludedAdsCount.toLocaleString()} concluded
                              </div>
                            </td>
                            <td
                              className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumStrong}`}
                            >
                              {maskMoney(cat.inCirculation)}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div className={styles.edInlineBarWrap}>
                                <div className={styles.edInlineBarTrack}>
                                  <div
                                    className={styles.edInlineBarFill}
                                    style={{
                                      width: `${Math.min(
                                        100,
                                        Math.max(0, cat.shareOfCirculationPct)
                                      )}%`,
                                    }}
                                  />
                                </div>
                                <span>{cat.shareOfCirculationPct.toFixed(1)}%</span>
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              {maskMoney(cat.beingSpentCommitted)}
                            </td>
                            <td
                              className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumStrong}`}
                            >
                              {maskMoney(cat.spentSoFar)}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div className={styles.edNumStrong}>
                                {maskMoney(cat.worthOfAttention)}
                              </div>
                              <div className={styles.edCellSub}>
                                {maskMoney(cat.worthPerView)} / view
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div>{cat.totalViews.toLocaleString()}</div>
                              <div className={styles.edCellSub}>
                                {cat.totalCtaClicks.toLocaleString()} clicks ({cat.ctr.toFixed(2)}%)
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              {cat.avgCpi > 0 ? maskMoney(cat.avgCpi) : "—"}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                {onOpenChart && (
                                  <GraphTriggerButton
                                    title={`Graph ${cat.label} spend & attention worth`}
                                    onClick={() =>
                                      launchChart({
                                        metric: "category_spend",
                                        title: `${cat.label} — Category Spend & Attention Worth`,
                                        entityId: cat.category,
                                      })
                                    }
                                  />
                                )}
                                {!cat.isHighlightRow ? (
                                  <ArrowRight size={14} color="var(--text-muted)" />
                                ) : (
                                  <span className={styles.edCellSub}>—</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className={styles.edTfootRow}>
                        <td>All Categories</td>
                        <td className={styles.edTdRight}>
                          <div>{categoryTotals.activeAds.toLocaleString()} active</div>
                          <div className={styles.edCellSub}>
                            {categoryTotals.concludedAds.toLocaleString()} concluded
                          </div>
                        </td>
                        <td className={styles.edTdRight}>
                          {maskMoney(categoryTotals.inCirculation)}
                        </td>
                        <td className={styles.edTdRight}>
                          {categoryTotals.inCirculation > 0 ? "100.0%" : "0.0%"}
                        </td>
                        <td className={styles.edTdRight}>
                          {maskMoney(categoryTotals.beingSpent)}
                        </td>
                        <td className={styles.edTdRight}>
                          {maskMoney(categoryTotals.spentSoFar)}
                        </td>
                        <td className={styles.edTdRight}>
                          {maskMoney(categoryTotals.worthOfAttention)}
                        </td>
                        <td className={styles.edTdRight}>
                          <div>{categoryTotals.views.toLocaleString()}</div>
                          <div className={styles.edCellSub}>
                            {categoryTotals.clicks.toLocaleString()} clicks (
                            {categoryTotalsCtr.toFixed(2)}%)
                          </div>
                        </td>
                        <td className={styles.edTdRight}>—</td>
                        <td className={styles.edTdRight} />
                      </tr>
                    </tfoot>
                  </table>
                </div>
                )}
              </section>
            </>
          )}

          {/* ==============================================================
              VIEW 2: ADVERTISERS
             ============================================================== */}
          {workspaceTab === "advertisers" && (
            <section className={styles.edSection}>
              <div className={styles.edToolbar}>
                <div className={styles.edToolbarGroup}>
                  <div className={styles.edSegmented} role="group" aria-label="Advertiser status">
                    {(
                      [
                        { id: "all", label: "All Spenders" },
                        { id: "running", label: "Still Running" },
                        { id: "concluded", label: "Concluded" },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setAdvertiserFilter(f.id);
                          setPage(1);
                        }}
                        className={`${styles.edSegBtn} ${
                          advertiserFilter === f.id ? styles.edSegBtnActive : ""
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  <select
                    value={advertiserCategory}
                    onChange={(e) => {
                      setAdvertiserCategory(e.target.value);
                      setPage(1);
                    }}
                    className={styles.edSelect}
                    aria-label="Filter advertisers by category"
                  >
                    <option value="all">All Categories</option>
                    {filterableCategories.map((c) => (
                      <option key={c.category} value={c.category}>
                        {c.label}
                      </option>
                    ))}
                  </select>

                  {activeAdvertiserCategoryLabel && (
                    <button
                      type="button"
                      className={styles.edFilterChip}
                      onClick={() => {
                        setAdvertiserCategory("all");
                        setPage(1);
                      }}
                    >
                      <span>{activeAdvertiserCategoryLabel}</span>
                      <X size={13} />
                    </button>
                  )}
                </div>

                <div className={styles.edSearchWrap}>
                  <Search size={14} />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search advertiser email..."
                    className={styles.edSearchInput}
                  />
                </div>
              </div>

              {tableLoading ? (
                <div className={styles.emptyStateText}>Loading advertisers (page {page})...</div>
              ) : advertiserItems.length === 0 ? (
                <div className={styles.emptyStateText}>
                  No advertisers match your current filters.
                </div>
              ) : (
                <>
                  <div className={styles.edTableWrap}>
                    <table className={styles.edTable}>
                      <thead>
                        <tr>
                          <th className={styles.edTh}>#</th>
                          <th className={styles.edTh}>Advertiser</th>
                          <th className={styles.edTh}>Status</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Total Spend</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>
                            Active / In Circ.
                          </th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Concluded Spend</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Campaigns</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Views / CTR</th>
                        </tr>
                      </thead>
                      <tbody>
                        {advertiserItems.map((adv, idx) => {
                          const isExpanded = expandedAdvertiser === adv.userEmail;
                          const cachedAds = advertiserAdsMap[adv.userEmail];
                          const adsError = advertiserAdsErrorMap[adv.userEmail];
                          const isLoadingAds = loadingAdvertiserEmail === adv.userEmail;
                          const toggleExpand = () => void handleToggleAdvertiserExpand(adv.userEmail);
                          return (
                            <React.Fragment key={adv.userEmail}>
                              <tr
                                className={`${styles.edTrClickable} ${
                                  isExpanded ? styles.edTrSelected : ""
                                }`}
                                tabIndex={0}
                                aria-expanded={isExpanded}
                                onClick={toggleExpand}
                                onKeyDown={(e) => handleRowKeyDown(e, toggleExpand)}
                              >
                                <td className={styles.edTd}>
                                  <span className={styles.edCellSub}>
                                    {(page - 1) * PAGE_LIMIT + idx + 1}
                                  </span>
                                </td>
                                <td className={styles.edTd}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                    {isExpanded ? (
                                      <ChevronDown size={15} />
                                    ) : (
                                      <ChevronRight size={15} color="var(--text-muted)" />
                                    )}
                                    <div>
                                      <button
                                        type="button"
                                        className={styles.edLinkBtn}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onSelectUser(adv.userEmail);
                                        }}
                                      >
                                        {adv.displayName}
                                      </button>
                                      <div className={styles.edCellSub}>
                                        {adv.username ? `${adv.username} · ` : ""}
                                        {adv.userEmail}
                                      </div>
                                    </div>
                                  </div>
                                </td>
                                <td className={styles.edTd}>
                                  {adv.isCurrentlyRunning ? (
                                    <span className={styles.edStatus}>
                                      <span
                                        className={`${styles.edStatusDot} ${styles.edStatusDotLive}`}
                                      />
                                      Running ({adv.activeAdsCount})
                                    </span>
                                  ) : (
                                    <span className={`${styles.edStatus} ${styles.edStatusMuted}`}>
                                      <span className={styles.edStatusDot} />
                                      Concluded
                                    </span>
                                  )}
                                </td>
                                <td
                                  className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumStrong}`}
                                >
                                  <span>{maskMoney(adv.totalSpend)}</span>
                                  {onOpenChart && (
                                    <GraphTriggerButton
                                      title={`Graph spending, ads & highlights for ${adv.displayName}`}
                                      onClick={() =>
                                        launchChart({
                                          metric: "advertiser_spend",
                                          title: `${adv.displayName} — Advertiser Growth`,
                                          subtitle: adv.userEmail,
                                          entityId: adv.userEmail,
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                  <div>{maskMoney(adv.activeSpendCommitted)}</div>
                                  {adv.activeRemainingCirculation > 0 && (
                                    <div className={styles.edCellSub}>
                                      {maskMoney(adv.activeRemainingCirculation)} in circ.
                                    </div>
                                  )}
                                </td>
                                <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                  {maskMoney(adv.concludedSpend)}
                                </td>
                                <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                  <span>{adv.activeAdsCount} active</span>
                                  <div className={styles.edCellSub}>
                                    {adv.concludedAdsCount} concluded
                                  </div>
                                </td>
                                <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                  <div>{adv.totalViews.toLocaleString()}</div>
                                  <div className={styles.edCellSub}>
                                    {adv.totalCtaClicks.toLocaleString()} clicks (
                                    {adv.ctr.toFixed(2)}%)
                                  </div>
                                </td>
                              </tr>

                              {isExpanded && (
                                <tr>
                                  <td colSpan={8} className={styles.edExpandedCell}>
                                    <div className={styles.edSubListHeader}>
                                      Campaigns by {adv.displayName} — click any campaign to inspect
                                      audience &amp; earnings
                                    </div>
                                    {isLoadingAds && !cachedAds ? (
                                      <div className={styles.edCellSub}>
                                        Loading advertiser campaigns...
                                      </div>
                                    ) : adsError ? (
                                      <div
                                        style={{
                                          display: "flex",
                                          alignItems: "center",
                                          gap: "0.75rem",
                                          flexWrap: "wrap",
                                        }}
                                      >
                                        <span className={styles.edCellSub}>{adsError}</span>
                                        <button
                                          type="button"
                                          className={styles.edTextLink}
                                          onClick={() => void fetchAdvertiserAds(adv.userEmail)}
                                        >
                                          Retry
                                        </button>
                                      </div>
                                    ) : !cachedAds || cachedAds.length === 0 ? (
                                      <div className={styles.edCellSub}>
                                        No paid campaigns found for this advertiser.
                                      </div>
                                    ) : (
                                      <div className={styles.edSubList}>
                                        {cachedAds.map((ad) => (
                                          <button
                                            key={ad.id}
                                            type="button"
                                            className={styles.edSubListItem}
                                            onClick={() => onInspectAd(ad)}
                                          >
                                            <div className={styles.edSubListMain}>
                                              <div className={styles.edCellPrimary}>{ad.title}</div>
                                              <div className={styles.edCellSub}>
                                                {ad.categoryLabel}
                                              </div>
                                            </div>
                                            <div className={styles.edSubListMetrics}>
                                              <span
                                                className={`${styles.edStatus} ${
                                                  ad.status === "concluded"
                                                    ? styles.edStatusMuted
                                                    : ""
                                                }`}
                                              >
                                                <span
                                                  className={`${styles.edStatusDot} ${
                                                    ad.status === "active"
                                                      ? styles.edStatusDotLive
                                                      : ad.status === "paused" ||
                                                        ad.status === "pending"
                                                      ? styles.edStatusDotPaused
                                                      : ""
                                                  }`}
                                                />
                                                {formatCampaignStatusLabel(ad.status)}
                                              </span>
                                              <div className={styles.edSubListMetricCol}>
                                                <div className={styles.edNumStrong}>
                                                  {maskMoney(ad.totalBudget)}
                                                </div>
                                                <div className={styles.edCellSub}>Budget</div>
                                              </div>
                                              <div className={styles.edSubListMetricCol}>
                                                <div className={styles.edNumPositive}>
                                                  {maskMoney(ad.remainingCirculation)}
                                                </div>
                                                <div className={styles.edCellSub}>In circ.</div>
                                              </div>
                                              <div className={styles.edSubListMetricCol}>
                                                <div>{ad.totalViews.toLocaleString()} views</div>
                                                <div className={styles.edCellSub}>
                                                  {ad.totalCtaClicks.toLocaleString()} clicks
                                                </div>
                                              </div>
                                              <ArrowRight size={14} color="var(--text-muted)" />
                                            </div>
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className={styles.edPaginationBar}>
                    <span>
                      Showing {startRow.toLocaleString()}–{endRow.toLocaleString()} of{" "}
                      {tableTotal.toLocaleString()}
                    </span>
                    <div className={styles.edPaginationControls}>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={page <= 1 || tableLoading}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                      >
                        Previous
                      </button>
                      <span>
                        Page {page} / {totalPages}
                      </span>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={!tableHasMore || tableLoading}
                        onClick={() => setPage((p) => p + 1)}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>
          )}

          {/* ==============================================================
              VIEW 3: CAMPAIGNS (CLICKABLE ADS EXPLORER)
             ============================================================== */}
          {workspaceTab === "campaigns" && (
            <section className={styles.edSection}>
              <div className={styles.edToolbar}>
                <div className={styles.edToolbarGroup}>
                  <div className={styles.edSegmented} role="group" aria-label="Campaign status">
                    {(
                      [
                        { id: "all", label: "All Campaigns" },
                        { id: "active", label: "Still Running" },
                        { id: "concluded", label: "Concluded" },
                      ] as const
                    ).map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => {
                          setCampaignStatusFilter(st.id);
                          setPage(1);
                        }}
                        className={`${styles.edSegBtn} ${
                          campaignStatusFilter === st.id ? styles.edSegBtnActive : ""
                        }`}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>

                  <select
                    value={campaignCategory}
                    onChange={(e) => {
                      setCampaignCategory(e.target.value);
                      setPage(1);
                    }}
                    className={styles.edSelect}
                    aria-label="Campaign category filter"
                  >
                    <option value="all">All Categories</option>
                    {filterableCategories.map((c) => (
                      <option key={c.category} value={c.category}>
                        {c.label}
                      </option>
                    ))}
                  </select>

                  <select
                    value={campaignSort}
                    onChange={(e) => {
                      setCampaignSort(e.target.value as CampaignSort);
                      setPage(1);
                    }}
                    className={styles.edSelect}
                    aria-label="Campaign sort"
                  >
                    <option value="spend">Highest Spend</option>
                    <option value="views">Most Seen</option>
                    <option value="clicks">Most Clicked</option>
                  </select>

                  {activeCampaignCategoryLabel && (
                    <button
                      type="button"
                      className={styles.edFilterChip}
                      onClick={() => {
                        setCampaignCategory("all");
                        setPage(1);
                      }}
                    >
                      <span>{activeCampaignCategoryLabel}</span>
                      <X size={13} />
                    </button>
                  )}
                </div>

                <div className={styles.edSearchWrap}>
                  <Search size={14} />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search campaign title or email..."
                    className={styles.edSearchInput}
                  />
                </div>
              </div>

              {tableLoading ? (
                <div className={styles.emptyStateText}>Loading campaigns (page {page})...</div>
              ) : campaignItems.length === 0 ? (
                <div className={styles.emptyStateText}>
                  No campaigns match your current filters.
                </div>
              ) : (
                <>
                  <div className={styles.edTableWrap}>
                    <table className={styles.edTable}>
                      <thead>
                        <tr>
                          <th className={styles.edTh}>Campaign</th>
                          <th className={styles.edTh}>Category</th>
                          <th className={styles.edTh}>Status</th>
                          <th className={styles.edTh}>Advertiser</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Budget / Spent</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>In Circulation</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Views / Clicks</th>
                          <th className={styles.edTh} aria-label="Inspect" />
                        </tr>
                      </thead>
                      <tbody>
                        {campaignItems.map((ad) => (
                          <tr
                            key={ad.id}
                            className={styles.edTrClickable}
                            tabIndex={0}
                            onClick={() => onInspectAd(ad)}
                            onKeyDown={(e) => handleRowKeyDown(e, () => onInspectAd(ad))}
                          >
                            <td className={styles.edTd}>
                              <div className={styles.edCellPrimary}>{ad.title}</div>
                              <div className={styles.edCellSub}>
                                ID: {ad.id.slice(0, 8)}…
                              </div>
                            </td>
                            <td className={styles.edTd}>{ad.categoryLabel}</td>
                            <td className={styles.edTd}>
                              <span
                                className={`${styles.edStatus} ${
                                  ad.status === "concluded" ? styles.edStatusMuted : ""
                                }`}
                              >
                                <span
                                  className={`${styles.edStatusDot} ${
                                    ad.status === "active"
                                      ? styles.edStatusDotLive
                                      : ad.status === "paused" || ad.status === "pending"
                                      ? styles.edStatusDotPaused
                                      : ""
                                  }`}
                                />
                                {formatCampaignStatusLabel(ad.status)}
                              </span>
                            </td>
                            <td className={styles.edTd}>
                              <button
                                type="button"
                                className={styles.edLinkBtn}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectUser(ad.userEmail);
                                }}
                              >
                                {ad.userEmail}
                              </button>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div className={styles.edNumStrong}>{maskMoney(ad.totalBudget)}</div>
                              <div className={styles.edCellSub}>
                                Spent {maskMoney(ad.consumedSpend)} ({ad.progressPercent}%)
                              </div>
                            </td>
                            <td
                              className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumPositive}`}
                            >
                              {maskMoney(ad.remainingCirculation)}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div>
                                {ad.totalViews.toLocaleString()} /{" "}
                                {ad.targetImpressions > 0
                                  ? ad.targetImpressions.toLocaleString()
                                  : "∞"}
                              </div>
                              <div className={styles.edCellSub}>
                                {ad.totalCtaClicks.toLocaleString()} clicks ({ad.ctr.toFixed(2)}%)
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                {onOpenChart && (
                                  <GraphTriggerButton
                                    title={`Graph views & spend for ${ad.title}`}
                                    onClick={() =>
                                      launchChart({
                                        metric: "campaign_views",
                                        title: `${ad.title} — Delivery Growth`,
                                        subtitle: `${ad.categoryLabel} · ${ad.userEmail}`,
                                        entityId: ad.id,
                                      })
                                    }
                                  />
                                )}
                                <ArrowRight size={15} color="var(--text-muted)" />
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className={styles.edPaginationBar}>
                    <span>
                      Showing {startRow.toLocaleString()}–{endRow.toLocaleString()} of{" "}
                      {tableTotal.toLocaleString()}
                    </span>
                    <div className={styles.edPaginationControls}>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={page <= 1 || tableLoading}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                      >
                        Previous
                      </button>
                      <span>
                        Page {page} / {totalPages}
                      </span>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={!tableHasMore || tableLoading}
                        onClick={() => setPage((p) => p + 1)}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>
          )}

          {/* ==============================================================
              VIEW 4: TOP LISTENERS
             ============================================================== */}
          {workspaceTab === "listeners" && (
            <section className={styles.edSection}>
              <div className={styles.edToolbar}>
                <div className={styles.edToolbarGroup}>
                  <div className={styles.edSegmented} role="group" aria-label="Account monetization filter">
                    {(
                      [
                        { id: "all", label: "All Users" },
                        { id: "monetized", label: "Monetized" },
                        { id: "unmonetized", label: "Unmonetized (Platform Kept)" },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setListenerMonetized(m.id);
                          if (m.id === "unmonetized" && listenerSort === "earned") {
                            setListenerSort("platform_earned");
                          }
                          setPage(1);
                        }}
                        className={`${styles.edSegBtn} ${
                          listenerMonetized === m.id ? styles.edSegBtnActive : ""
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <select
                    value={listenerSort}
                    onChange={(e) => {
                      setListenerSort(e.target.value as ListenerSort);
                      setPage(1);
                    }}
                    className={styles.edSelect}
                    aria-label="Listener ranking sort"
                  >
                    <option value="earned">Sort: Earned Most (User)</option>
                    <option value="platform_earned">Sort: Earned for Platform (Unmonetized)</option>
                    <option value="clicks">Sort: Most Clicked</option>
                    <option value="buy_clicks">Sort: Clicked Buy Button</option>
                    <option value="time">Sort: Most Attention Time</option>
                    <option value="views">Sort: Most Ads Seen</option>
                  </select>
                </div>

                <div className={styles.edSearchWrap}>
                  <Search size={14} />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search listener email..."
                    className={styles.edSearchInput}
                  />
                </div>
              </div>

              {tableLoading ? (
                <div className={styles.emptyStateText}>Loading listeners (page {page})...</div>
              ) : listenerItems.length === 0 ? (
                <div className={styles.emptyStateText}>No listener engagement records found.</div>
              ) : (
                <>
                  <div className={styles.edTableWrap}>
                    <table className={styles.edTable}>
                      <thead>
                        <tr>
                          <th className={styles.edTh}>#</th>
                          <th className={styles.edTh}>Listener / Account</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>User Earned</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>
                            Earned for Platform
                            <MetricInfoTip text="Ad CPI retained by the platform when an unmonetized account viewed paid ads." />
                          </th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Attention Time</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Views / Clicks</th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>
                            Wallet / Withdrawn
                          </th>
                          <th className={`${styles.edTh} ${styles.edThRight}`}>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {listenerItems.map((u, idx) => (
                          <tr
                            key={u.userEmail}
                            className={styles.edTrClickable}
                            tabIndex={0}
                            onClick={() => onSelectUser(u.userEmail)}
                            onKeyDown={(e) => handleRowKeyDown(e, () => onSelectUser(u.userEmail))}
                          >
                            <td className={styles.edTd}>
                              <span className={styles.edCellSub}>
                                {(page - 1) * PAGE_LIMIT + idx + 1}
                              </span>
                            </td>
                            <td className={styles.edTd}>
                              <div className={styles.edCellPrimary}>{u.displayName}</div>
                              <div className={styles.edCellSub}>
                                {u.username ? `${u.username} · ` : ""}
                                {u.userEmail}
                              </div>
                            </td>
                            <td
                              className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumPositive}`}
                            >
                              {maskMoney(u.totalEarned)}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumStrong}`}>
                              {u.platformRetainedRevenue > 0
                                ? maskMoney(u.platformRetainedRevenue)
                                : "—"}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              {formatDurationCompact(u.totalFocusSeconds)}
                              {u.focusIsEstimated && (
                                <span className={styles.edCellSub} style={{ marginLeft: 4 }}>
                                  (est.)
                                </span>
                              )}
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div>{u.totalViews.toLocaleString()} views</div>
                              <div className={styles.edCellSub}>
                                {u.totalClicks.toLocaleString()} clicks
                                {u.buyClicks > 0 ? ` · ${u.buyClicks} buy` : ""}
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div>{maskMoney(u.walletBalance)}</div>
                              <div className={styles.edCellSub}>
                                Withdrawn {maskMoney(u.totalWithdrawn)}
                              </div>
                            </td>
                            <td className={`${styles.edTd} ${styles.edTdRight}`}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                {onOpenChart && (
                                  <GraphTriggerButton
                                    title={`Graph earnings & views for ${u.displayName}`}
                                    onClick={() =>
                                      launchChart({
                                        metric: u.isMonetized
                                          ? "user_earnings_single"
                                          : "user_platform_retained",
                                        title: `${u.displayName} — Account Growth`,
                                        subtitle: u.userEmail,
                                        entityId: u.userEmail,
                                      })
                                    }
                                  />
                                )}
                                <span
                                  className={
                                    u.isMonetized
                                      ? styles.edMonetizedBadge
                                      : styles.edUnmonetizedBadge
                                  }
                                >
                                  {u.isMonetized ? `Monetized · ${u.atwTier || "ATW1"}` : "Unmonetized"}
                                </span>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className={styles.edPaginationBar}>
                    <span>
                      Showing {startRow.toLocaleString()}–{endRow.toLocaleString()} of{" "}
                      {tableTotal.toLocaleString()}
                    </span>
                    <div className={styles.edPaginationControls}>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={page <= 1 || tableLoading}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                      >
                        Previous
                      </button>
                      <span>
                        Page {page} / {totalPages}
                      </span>
                      <button
                        type="button"
                        className={styles.edGhostBtn}
                        disabled={!tableHasMore || tableLoading}
                        onClick={() => setPage((p) => p + 1)}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
