"use client";

import React from "react";
import { HelpCircle } from "lucide-react";
import styles from "../adminStyles";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type {
  AdFinancialSummary,
  AdvertiserLeaderboardEntry,
  BoostHighlightPriceIndex,
  CategoryCirculationRow,
  CategoryMarketBoardRow,
  DemandHeatLevel,
  PlatformFinancialSummary,
  TopListenerEntry,
} from "@/lib/admin/adminMarketMetrics";

import type { AdSectorAccountRow } from "@/lib/admin/adminAdSectors";

export interface SummaryViewResponse {
  success: boolean;
  mode?: "rollup" | "fallback";
  cached?: boolean;
  summary: PlatformFinancialSummary;
  categories: CategoryCirculationRow[];
  categoryMarketBoard?: CategoryMarketBoardRow[];
  boostHighlightPriceIndex?: BoostHighlightPriceIndex;
  generatedAt: string;
}

export interface AdminMarketIntelligenceTabProps {
  showAdminBalance: boolean;
  toggleAdminBalance: () => void;
  formatCurrency: (amount: number | string) => string;
  onInspectAd: (ad: AdFinancialSummary) => void;
  onSelectUser: (email: string) => void;
  onOpenChart?: (req: ChartLaunchRequest) => void;
}

export type WorkspaceTab = "overview" | "sectors" | "advertisers" | "campaigns" | "listeners";
export type AdvertiserFilter = "all" | "running" | "concluded";
export type CampaignStatusFilter = "all" | "active" | "concluded";
export type CampaignSort = "spend" | "views" | "clicks";
export type ListenerSort = "earned" | "platform_earned" | "clicks" | "buy_clicks" | "time" | "views";
export type ListenerMonetizedFilter = "all" | "monetized" | "unmonetized";

export interface CategoryTotals {
  activeAds: number;
  concludedAds: number;
  inCirculation: number;
  beingSpent: number;
  spentSoFar: number;
  worthOfAttention: number;
  views: number;
  clicks: number;
}

export const PAGE_LIMIT = 25;

export function MetricInfoTip({ text }: { text: string }) {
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

interface MarketPaginationBarProps {
  startRow: number;
  endRow: number;
  tableTotal: number;
  page: number;
  totalPages: number;
  tableHasMore: boolean;
  tableLoading: boolean;
  onPrev: () => void;
  onNext: () => void;
}

export function MarketPaginationBar({
  startRow,
  endRow,
  tableTotal,
  page,
  totalPages,
  tableHasMore,
  tableLoading,
  onPrev,
  onNext,
}: MarketPaginationBarProps) {
  return (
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
          onClick={onPrev}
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
          onClick={onNext}
        >
          Next
        </button>
      </div>
    </div>
  );
}

export function escapeCsv(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  const trimmedStart = s.replace(/^[\s\u00A0]+/, "");
  const neutralized = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${s}` : s;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function formatSyncTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatCampaignStatusLabel(status?: string | null): string {
  if (status === "active") return "Running";
  if (status === "paused") return "Paused";
  if (status === "pending") return "Pending";
  return "Concluded";
}

export function getHeatBadgeClass(heat: DemandHeatLevel): string {
  if (heat === "Surging") return styles.edHeatBadgeSurging;
  if (heat === "High") return styles.edHeatBadgeHigh;
  if (heat === "Steady") return styles.edHeatBadgeSteady;
  return styles.edHeatBadgeQuiet;
}

export function handleRowKeyDown(e: React.KeyboardEvent, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
}

export function computeCategoryTotals(categories: CategoryCirculationRow[]): CategoryTotals {
  return categories.reduce(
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
}

export function exportMarketCsv(params: {
  workspaceTab: WorkspaceTab;
  page: number;
  categories: CategoryCirculationRow[];
  advertiserItems: AdvertiserLeaderboardEntry[];
  campaignItems: AdFinancialSummary[];
  listenerItems: TopListenerEntry[];
  sectorAccounts?: AdSectorAccountRow[];
}) {
  const {
    workspaceTab,
    page,
    categories,
    advertiserItems,
    campaignItems,
    listenerItems,
    sectorAccounts = [],
  } = params;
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
  } else if (workspaceTab === "sectors") {
    filename = `paayh_bid_boost_sectors_p${page}.csv`;
    headers = [
      "Rank",
      "Account",
      "Email",
      "Sector",
      "Active Bidded Ads",
      "Active Boosted Ads",
      "Bidded Amount (NGN)",
      "Boosted Amount (NGN)",
      "Highlights Amount (NGN)",
      "Total Sector Amount (NGN)",
      "Gross Fees (NGN)",
      "Net Company Fees (NGN)",
      "Affiliate Pool Fees (NGN)",
    ];
    rows = sectorAccounts.map((a, i) => [
      rankOffset + i + 1,
      a.displayName || a.userEmail,
      a.userEmail,
      a.sectorTag,
      a.activeBiddedAdsCount,
      a.activeBoostedAdsCount,
      a.biddedAdAmount,
      a.boostedAdAmount,
      a.highlightAmount,
      a.totalSectorAmount,
      a.grossFeesNgn,
      a.netCompanyFeesNgn,
      a.affiliateFeesNgn,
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
}
