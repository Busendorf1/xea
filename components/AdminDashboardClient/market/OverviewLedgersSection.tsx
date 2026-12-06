"use client";

import React from "react";
import { ArrowRight } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import { formatDurationCompact } from "../AdminAdIntelligenceModal";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type { PlatformFinancialSummary } from "@/lib/admin/adminMarketMetrics";
import { MetricInfoTip } from "./marketIntelShared";

interface OverviewLedgersSectionProps {
  summary: PlatformFinancialSummary;
  paidOutPct: number;
  maskMoney: (v: number | string) => string;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
  onViewRunningAdvertisers: () => void;
}

export default function OverviewLedgersSection({
  summary: s,
  paidOutPct,
  maskMoney,
  onOpenChart,
  launchChart,
  onViewRunningAdvertisers,
}: OverviewLedgersSectionProps) {
  return (
    <>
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
                <span className={styles.edLedgerVal}>{maskMoney(s.beingSpentCommitted)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>
                  Pending Approval Ads ({s.pendingAdsCount.toLocaleString()} waiting)
                </span>
                <span className={styles.edLedgerVal}>{maskMoney(s.pendingApprovalBudget)}</span>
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
                <span className={styles.edLedgerVal}>{maskMoney(s.activeHighlightsSpend)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>
                  Pending Highlights ({s.pendingHighlightsCount.toLocaleString()} waiting)
                </span>
                <span className={styles.edLedgerVal}>{maskMoney(s.pendingHighlightsBudget)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>Concluded / Expired Highlights</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.concludedHighlightsSpend)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>Highlights Boosted Portion</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.highlightsBoostedSpend)}</span>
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
                  Total Economic Value of Attention
                  <MetricInfoTip text="Total economic value paid by advertisers for user attention: Delivered Ads + Live Active Circulation + Highlights Spend." />
                </span>
                <span
                  className={`${styles.edLedgerVal} ${styles.edLedgerValStrong} ${styles.edLedgerValPositive}`}
                >
                  {maskMoney(s.totalWorthOfAttention)}
                </span>
              </div>
              <div className={styles.edLedgerRow}>
                <span className={styles.edLedgerKey}>Total Paid Views &amp; Attention Time</span>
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
          <button type="button" className={styles.edTextLink} onClick={onViewRunningAdvertisers}>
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
                <span className={styles.edLedgerVal}>{maskMoney(s.platformEarnedRealized)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>
                  15% Total Ad Fee Benchmark
                  <MetricInfoTip text="13.5% net company fee + 1.5% affiliate pool = 15% minimum floor on Delivered Ad Spend." />
                </span>
                <span className={styles.edLedgerVal}>{maskMoney(s.platformFee15Benchmark)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>Net Company Ad Fee (13.5%)</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.netCompanyAdFee13_5Pct)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>Affiliate Pool Earned (1.5% Share)</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.affiliatePool1_5Pct)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>
                  Agent / Follower Pool Commissions
                  <MetricInfoTip text="1%–2% referral/upline commissions distributed from monetized downline earnings." />
                </span>
                <span className={styles.edLedgerVal}>{maskMoney(s.agentFollowerPoolEarned)}</span>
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
                  Highlights Earned (Active {maskMoney(s.activeHighlightsSpend)} · Concluded{" "}
                  {maskMoney(s.concludedHighlightsSpend)})
                </span>
                <span className={styles.edLedgerVal}>{maskMoney(s.highlightsSpend)}</span>
              </div>
              <div className={`${styles.edLedgerRow} ${styles.edLedgerRowIndent}`}>
                <span className={styles.edLedgerKey}>Forfeited Absorbed</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.forfeitedAbsorbed)}</span>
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
                    <span className={styles.edRunRateVal} title={maskMoney(s.platformEarning7d)}>
                      {maskMoney(s.platformEarning7d)}
                    </span>
                  </div>
                  <div className={styles.edRunRateItem}>
                    <span className={styles.edRunRateLabel}>30 Days</span>
                    <span className={styles.edRunRateVal} title={maskMoney(s.platformEarning30d)}>
                      {maskMoney(s.platformEarning30d)}
                    </span>
                  </div>
                </div>
              </div>
              <div className={styles.edLedgerRow}>
                <span className={styles.edLedgerKey}>Platform Treasury Balance</span>
                <span className={styles.edLedgerVal}>{maskMoney(s.treasuryBalance)}</span>
              </div>
            </div>
          </div>

          {/* Right: Payouts Paid vs Yet to Pay */}
          <div className={styles.edLedgerCol}>
            <div className={styles.edLedgerHeading}>
              <h3 className={styles.edLedgerTitle}>User Earnings &amp; Payouts</h3>
              <span className={styles.edLedgerSub}>{paidOutPct.toFixed(0)}% disbursed</span>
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
              <progress
                className={localStyles.ratioProgress}
                value={paidOutPct}
                max={100}
                aria-label={`${paidOutPct.toFixed(0)}% disbursed`}
              />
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
                <span className={styles.edLedgerKey}>In User Wallets (Yet to Withdraw)</span>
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
    </>
  );
}
