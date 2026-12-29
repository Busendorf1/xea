"use client";

import React, { useEffect, useState } from "react";
import { Eye, EyeOff, ArrowRight } from "lucide-react";
import styles from "./adminStyles";
import type { PlatformFinancialSummary } from "@/lib/admin/adminMarketMetrics";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import { GraphTriggerButton } from "./AdminMetricChartModal";
import AdminSecuritySignalsSection from "./AdminSecuritySignalsSection";

export interface AdminStats {
  totalUsers: number;
  monetizedUsers: number;
  suspendedUsers?: number;
  activeAdsCount: number;
  pendingAdsCount: number;
  activeHighlightsCount: number;
  pendingHighlightsCount: number;
  totalBalance: number;
  totalWithdrawal: number;
  totalViews?: number;
  totalSeen?: number;
  totalCtaClicks?: number;
  totalClicks: number;
  totalPollVotes?: number;
  clickRate: number;
  ctr?: number;
  totalFraudIntercepted?: number;
  totalAdSpend?: number;
  totalMutuals: number;
  reportedCount: number;
  helpTicketsCount: number;
  pausedAdsCount: number;
  platformFeeSummary?: {
    totalFeeNgn: number;
    totalTransactions: number;
    todayFeeNgn: number;
    todayTransactions: number;
    last30dFeeNgn: number;
    last30dTransactions: number;
    totalFeeUsdNative: number;
    byType?: {
      withdrawal: number;
      p2p_transfer: number;
      ad_payment: number;
      highlight: number;
      boost: number;
    };
  } | null;
}

interface AdminOverviewTabProps {
  loading: boolean;
  stats: AdminStats;
  showAdminBalance: boolean;
  toggleAdminBalance: () => void;
  formatCurrency: (amount: number | string) => string;
  onOpenMarketIntelligence?: () => void;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  onInspectUser?: (email: string) => void;
  onOpenReconciliation?: () => void;
}

export default function AdminOverviewTab({
  loading,
  stats,
  showAdminBalance,
  toggleAdminBalance,
  formatCurrency,
  onOpenMarketIntelligence,
  onOpenChart,
  onInspectUser,
  onOpenReconciliation,
}: AdminOverviewTabProps) {
  const [marketSummary, setMarketSummary] = useState<PlatformFinancialSummary | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/admin/market-intelligence?view=summary", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.summary) {
          setMarketSummary(data.summary);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const maskMoney = (val: number | string) =>
    showAdminBalance ? formatCurrency(val) : "₦••••••••";

  const totalViews = Number(stats.totalViews ?? stats.totalSeen ?? 0) || 0;
  const totalCtaClicks = Number(stats.totalCtaClicks ?? stats.totalClicks ?? 0) || 0;
  const totalPollVotes = Number(stats.totalPollVotes ?? 0) || 0;
  const ctrValue = Number(stats.ctr ?? stats.clickRate ?? 0) || 0;
  const totalFraudIntercepted = Number(stats.totalFraudIntercepted ?? 0) || 0;
  const totalAdSpend = Number(stats.totalAdSpend ?? 0) || 0;

  return (
    <div className={styles.edPage}>
      <header className={styles.edPageHeader}>
        <div className={styles.edHeaderText}>
          <h1 className={styles.sectionTitle}>System Overview</h1>
          <p className={styles.sectionSubtitle}>
            Live operational snapshot across platform finances, active inventory, and trust operations.
          </p>
        </div>

        <div className={styles.edHeaderActions}>
          <button
            type="button"
            onClick={toggleAdminBalance}
            className={styles.edGhostBtn}
            title={showAdminBalance ? "Hide balance figures" : "Show balance figures"}
            aria-label={showAdminBalance ? "Hide balance figures" : "Show balance figures"}
          >
            {showAdminBalance ? <EyeOff size={15} /> : <Eye size={15} />}
            <span>{showAdminBalance ? "Hide Figures" : "Show Figures"}</span>
          </button>

          {onOpenMarketIntelligence && (
            <button
              type="button"
              onClick={onOpenMarketIntelligence}
              className={styles.edPrimaryBtn}
            >
              <span>Market &amp; Revenue</span>
              <ArrowRight size={14} />
            </button>
          )}
        </div>
      </header>

      {loading ? (
        <div className={styles.emptyStateText}>Syncing metrics with database...</div>
      ) : (
        <>
          {/* Live activity (online users) + security signals */}
          <AdminSecuritySignalsSection
            onInspectUser={onInspectUser}
            onOpenReconciliation={onOpenReconciliation}
          />

          {/* Section 1: Financial Pulse */}
          <section className={styles.edSection}>
            <div className={styles.edSectionHead}>
              <div>
                <p className={styles.edSectionEyebrow}>Financial Pulse</p>
                <h2 className={styles.edSectionTitle}>Circulation, Revenue &amp; Payouts</h2>
              </div>
              {onOpenMarketIntelligence && (
                <button
                  type="button"
                  onClick={onOpenMarketIntelligence}
                  className={styles.edTextLink}
                >
                  <span>Full financial breakdown</span>
                  <ArrowRight size={14} />
                </button>
              )}
            </div>

            <div className={styles.edMetricGrid}>
              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>
                  Money in Circulation
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Money in Circulation"
                      onClick={() =>
                        onOpenChart({
                          metric: "circulation",
                          title: "Money in Circulation (Live Pool)",
                        })
                      }
                    />
                  )}
                </span>
                <span
                  className={styles.edMetricValue}
                  title={marketSummary ? maskMoney(marketSummary.inCirculationTotal) : undefined}
                >
                  {marketSummary ? maskMoney(marketSummary.inCirculationTotal) : "—"}
                </span>
                <span className={styles.edMetricNote}>
                  {marketSummary
                    ? `Remaining across ${marketSummary.activeAdsCount.toLocaleString()} active paid ads`
                    : "Syncing live circulation..."}
                </span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>
                  Platform Earned So Far
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Platform Revenue"
                      onClick={() =>
                        onOpenChart({
                          metric: "platform_revenue",
                          title: "Platform Realized Revenue",
                        })
                      }
                    />
                  )}
                </span>
                <span
                  className={styles.edMetricValue}
                  title={
                    marketSummary
                      ? maskMoney(marketSummary.platformTotalEarnedIncludingHighlights)
                      : undefined
                  }
                >
                  {marketSummary
                    ? maskMoney(marketSummary.platformTotalEarnedIncludingHighlights)
                    : "—"}
                </span>
                <span className={styles.edMetricNote}>
                  {marketSummary
                    ? `Accruing ${maskMoney(marketSummary.platformEarningAccruingMinFee)} on active pool`
                    : "Syncing realized earnings..."}
                </span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>
                  Paid Out vs Yet to Pay
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Payouts Over Time"
                      onClick={() =>
                        onOpenChart({
                          metric: "payouts",
                          title: "Withdrawal Payouts Trajectory",
                        })
                      }
                    />
                  )}
                </span>
                <span
                  className={styles.edMetricValue}
                  title={
                    marketSummary ? maskMoney(marketSummary.totalPaidOutWithdrawals) : undefined
                  }
                >
                  {marketSummary ? maskMoney(marketSummary.totalPaidOutWithdrawals) : "—"}
                </span>
                <span className={styles.edMetricNote}>
                  {marketSummary
                    ? `Yet to pay: ${maskMoney(marketSummary.totalUnpaidLiability)}`
                    : "Syncing payout obligations..."}
                </span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>
                  Bidding &amp; Boosted Pools
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Bidding & Boosted Pools"
                      onClick={() =>
                        onOpenChart({
                          metric: "bid_and_boost_pool",
                          title: "Bidding & Boosted Capital Pool",
                        })
                      }
                    />
                  )}
                </span>
                <span
                  className={styles.edMetricValue}
                  title={
                    marketSummary
                      ? maskMoney(marketSummary.totalBidAndBoostPoolWorth)
                      : maskMoney(stats.totalBalance)
                  }
                >
                  {marketSummary
                    ? maskMoney(marketSummary.totalBidAndBoostPoolWorth)
                    : maskMoney(stats.totalBalance)}
                </span>
                <span className={styles.edMetricNote}>
                  {marketSummary
                    ? `Bids ${maskMoney(marketSummary.totalBiddingPoolWorth)} · Boosts ${maskMoney(marketSummary.totalBoostedPoolWorth)}`
                    : `${maskMoney(stats.totalWithdrawal)} in withdrawals processing`}
                </span>
              </div>
              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>
                  Paayh Charge Revenue (₦10 / $0.01)
                </span>
                <span
                  className={styles.edMetricValue}
                  title={
                    stats.platformFeeSummary
                      ? maskMoney(stats.platformFeeSummary.totalFeeNgn)
                      : undefined
                  }
                >
                  {stats.platformFeeSummary
                    ? maskMoney(stats.platformFeeSummary.totalFeeNgn)
                    : "—"}
                </span>
                <span className={styles.edMetricNote}>
                  {stats.platformFeeSummary
                    ? `Today ${maskMoney(stats.platformFeeSummary.todayFeeNgn)} · ${stats.platformFeeSummary.totalTransactions.toLocaleString()} txns · 30d ${maskMoney(stats.platformFeeSummary.last30dFeeNgn)}`
                    : "Apply fee ledger migration to track ₦10 / $0.01 charges"}
                </span>
              </div>
            </div>
          </section>

          {/* Section 2: Platform & Campaigns */}
          <section className={styles.edSection}>
            <div className={styles.edSectionHead}>
              <div>
                <p className={styles.edSectionEyebrow}>Growth &amp; Inventory</p>
                <h2 className={styles.edSectionTitle}>Platform &amp; Campaigns</h2>
              </div>
              {onOpenChart && (
                <div className={styles.edMetricQuickPills}>
                  <button
                    type="button"
                    className={styles.edMetricQuickPill}
                    onClick={() =>
                      onOpenChart({ metric: "signups", title: "New User Signups" })
                    }
                  >
                    Signups Graph
                  </button>
                  <button
                    type="button"
                    className={styles.edMetricQuickPill}
                    onClick={() =>
                      onOpenChart({ metric: "invite_signups", title: "Growth by Invites / Referrals" })
                    }
                  >
                    Invites Graph
                  </button>
                  <button
                    type="button"
                    className={styles.edMetricQuickPill}
                    onClick={() =>
                      onOpenChart({ metric: "deactivations", title: "Account Deactivations (Churn)" })
                    }
                  >
                    Deactivations Graph
                  </button>
                  <button
                    type="button"
                    className={styles.edMetricQuickPill}
                    onClick={() =>
                      onOpenChart({ metric: "attention_worth_16s", title: "Attention Worth (20s / 60s / 1h+)" })
                    }
                  >
                    Attention Rate Graph
                  </button>
                </div>
              )}
            </div>

            <div className={`${styles.edMetricGrid} ${styles.edMetricGrid5}`}>
              <div className={styles.edMetricCellFlat}>
                <span className={styles.edMetricLabel}>
                  Total Registrations
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Cumulative User Growth"
                      onClick={() =>
                        onOpenChart({
                          metric: "user_growth",
                          title: "Cumulative User Growth",
                        })
                      }
                    />
                  )}
                </span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.totalUsers.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  {stats.monetizedUsers.toLocaleString()} monetized profiles
                </span>
              </div>

              <div className={styles.edMetricCellFlat}>
                <span className={styles.edMetricLabel}>
                  Adverts Campaigns
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Campaigns Launched"
                      onClick={() =>
                        onOpenChart({
                          metric: "ads_count",
                          title: "Ad Campaigns Launched",
                        })
                      }
                    />
                  )}
                </span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.activeAdsCount.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  {stats.pendingAdsCount.toLocaleString()} awaiting admin approval
                </span>
              </div>

              <div className={styles.edMetricCellFlat}>
                <span className={styles.edMetricLabel}>
                  Daily Highlights
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Highlights Published"
                      onClick={() =>
                        onOpenChart({
                          metric: "highlights_count",
                          title: "Highlights Published",
                        })
                      }
                    />
                  )}
                </span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.activeHighlightsCount.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  {stats.pendingHighlightsCount.toLocaleString()} awaiting admin approval
                </span>
              </div>

              <div className={styles.edMetricCellFlat}>
                <span className={styles.edMetricLabel}>
                  Total Ad Views (Seen)
                  {onOpenChart && (
                    <GraphTriggerButton
                      title="Graph Live Ad Views"
                      onClick={() =>
                        onOpenChart({
                          metric: "views",
                          title: "Live Ad Views Delivered",
                          defaultGranularity: "minutes",
                        })
                      }
                    />
                  )}
                </span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {totalViews.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  {totalCtaClicks.toLocaleString()} CTA clicks
                  {totalPollVotes > 0 ? ` (${totalPollVotes.toLocaleString()} poll votes)` : ""} ·{" "}
                  {ctrValue.toFixed(2)}% CTR
                </span>
              </div>

              <div className={styles.edMetricCellFlat}>
                <span className={styles.edMetricLabel}>Aggregated Mutuals</span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.totalMutuals.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>Mutual bonds active across profiles</span>
              </div>
            </div>
          </section>

          {/* Section 3: Trust, Moderation & Operations */}
          <section className={styles.edSection}>
            <div className={styles.edSectionHead}>
              <div>
                <p className={styles.edSectionEyebrow}>Safety &amp; Support</p>
                <h2 className={styles.edSectionTitle}>Trust, Moderation &amp; Operations</h2>
              </div>
            </div>

            <div className={styles.edMetricGrid}>
              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>Fraud Shield Intercepts</span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {totalFraudIntercepted.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  Blocked bot attempts
                  {totalAdSpend > 0 ? ` · Ad spend: ${maskMoney(totalAdSpend)}` : ""}
                </span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>Ad Guard &amp; Reports</span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.reportedCount.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>
                  Reported ads, advertisers &amp; hidden items
                </span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>Help Center Complaints</span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.helpTicketsCount.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>Open / non-closed tickets</span>
              </div>

              <div className={styles.edMetricCell}>
                <span className={styles.edMetricLabel}>Paused Ad Campaigns</span>
                <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                  {stats.pausedAdsCount.toLocaleString()}
                </span>
                <span className={styles.edMetricNote}>Campaigns currently paused</span>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
