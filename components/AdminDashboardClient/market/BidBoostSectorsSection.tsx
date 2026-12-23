"use client";

import React from "react";
import localStyles from "./BidBoostSectorsSection.module.css";
import styles from "../adminStyles";
import type {
  AdSectorFilter,
  AdSectorsResponse,
} from "@/lib/admin/adminAdSectors";
import { MarketPaginationBar, handleRowKeyDown } from "./marketIntelShared";

interface BidBoostSectorsSectionProps {
  data: AdSectorsResponse | null;
  loading: boolean;
  sectorFilter: AdSectorFilter;
  onChangeSectorFilter: (next: AdSectorFilter) => void;
  page: number;
  limit: number;
  onPrevPage: () => void;
  onNextPage: () => void;
  onSelectUser: (email: string) => void;
  maskMoney: (v: number | string) => string;
}

const SECTOR_OPTIONS: Array<{ value: AdSectorFilter; label: string }> = [
  { value: "all", label: "All Active Accounts" },
  { value: "bidded", label: "Bidding Only / Active" },
  { value: "boosted", label: "Boosted Only / Active" },
  { value: "both", label: "Both Bid & Boost" },
];

export default function BidBoostSectorsSection({
  data,
  loading,
  sectorFilter,
  onChangeSectorFilter,
  page,
  limit,
  onPrevPage,
  onNextPage,
  onSelectUser,
  maskMoney,
}: BidBoostSectorsSectionProps) {
  if (loading && !data) {
    return (
      <div className={styles.emptyStateText}>
        Loading active bidded and boosted ad sectors...
      </div>
    );
  }

  if (!data) {
    return (
      <div className={styles.emptyStateText}>
        No active bidded or boosted sector data available yet.
      </div>
    );
  }

  const { biddedAds, boostedAds, highlights, combined, accounts, accountsTotal, hasMore } = data;
  const totalPages = Math.max(1, Math.ceil(accountsTotal / limit));
  const startRow = accountsTotal === 0 ? 0 : (page - 1) * limit + 1;
  const endRow = Math.min(accountsTotal, (page - 1) * limit + accounts.length);

  return (
    <section className={localStyles.root}>
      {data.migrationPending && (
        <div className={localStyles.notice}>
          Showing indexed fallback query while the latest SQL rollup migration (
          <code>20261223020000</code>) is pending deployment. Figures reconcile identically.
        </div>
      )}

      <div className={localStyles.sectorGrid}>
        {/* Active Bidded Ads */}
        <article className={localStyles.sectorCard}>
          <div className={localStyles.sectorCardHead}>
            <p className={localStyles.sectorEyebrow}>Active Bidded Ads</p>
            <span className={localStyles.sectorCountBadge}>
              {biddedAds.activeCount.toLocaleString()} live
            </span>
          </div>
          <p className={localStyles.primaryAmount}>{maskMoney(biddedAds.activeAmount)}</p>
          <div className={localStyles.metricList}>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Unique Accounts</span>
              <span className={localStyles.metricValStrong}>
                {biddedAds.uniqueAccountsCount.toLocaleString()}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Consumed / Remaining</span>
              <span className={localStyles.metricVal}>
                {maskMoney(biddedAds.consumedAmount)} / {maskMoney(biddedAds.remainingAmount)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Committed Fees (18% gross)</span>
              <span className={localStyles.metricValStrong}>
                {maskMoney(biddedAds.committedFeesGross18)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Net Company (16.2%) / Affiliate (1.8%)</span>
              <span className={localStyles.metricVal}>
                {maskMoney(biddedAds.committedFeesNet16_2)} /{" "}
                {maskMoney(biddedAds.committedFeesAffiliate1_8)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Earned So Far (18% delivered)</span>
              <span className={localStyles.metricVal}>
                {maskMoney(biddedAds.consumedFeesGross18)}
              </span>
            </div>
          </div>
        </article>

        {/* Active Boosted Ads */}
        <article className={localStyles.sectorCard}>
          <div className={localStyles.sectorCardHead}>
            <p className={localStyles.sectorEyebrow}>Active Boosted Ads</p>
            <span className={localStyles.sectorCountBadge}>
              {boostedAds.activeCount.toLocaleString()} live
            </span>
          </div>
          <p className={localStyles.primaryAmount}>{maskMoney(boostedAds.activeAmount)}</p>
          <div className={localStyles.metricList}>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Unique Accounts</span>
              <span className={localStyles.metricValStrong}>
                {boostedAds.uniqueAccountsCount.toLocaleString()}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Consumed / Remaining</span>
              <span className={localStyles.metricVal}>
                {maskMoney(boostedAds.consumedAmount)} / {maskMoney(boostedAds.remainingAmount)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Committed Fees (18% gross)</span>
              <span className={localStyles.metricValStrong}>
                {maskMoney(boostedAds.committedFeesGross18)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Net Company (16.2%) / Affiliate (1.8%)</span>
              <span className={localStyles.metricVal}>
                {maskMoney(boostedAds.committedFeesNet16_2)} /{" "}
                {maskMoney(boostedAds.committedFeesAffiliate1_8)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Earned So Far (18% delivered)</span>
              <span className={localStyles.metricVal}>
                {maskMoney(boostedAds.consumedFeesGross18)}
              </span>
            </div>
          </div>
        </article>

        {/* Combined Deduplicated + Highlights */}
        <article className={localStyles.sectorCard}>
          <div className={localStyles.sectorCardHead}>
            <p className={localStyles.sectorEyebrow}>Combined &amp; Highlights</p>
            <span className={localStyles.sectorCountBadge}>
              {combined.uniqueAccountsCombined.toLocaleString()} accounts
            </span>
          </div>
          <p className={localStyles.primaryAmount}>{maskMoney(combined.combinedAdAmount)}</p>
          <div className={localStyles.metricList}>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Overlap (Ads Both Bidded &amp; Boosted)</span>
              <span className={localStyles.metricVal}>
                {combined.overlapAdsCount.toLocaleString()} ads
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Combined Ad Fees (18% gross)</span>
              <span className={localStyles.metricValStrong}>
                {maskMoney(combined.combinedAdFeesGross18)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>
                Highlights (Bid {highlights.biddedCount} · Boost {highlights.boostedCount})
              </span>
              <span className={localStyles.metricVal}>
                {maskMoney(highlights.platformRevenue100)}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Highlight Accounts (100% platform fee)</span>
              <span className={localStyles.metricVal}>
                {highlights.uniqueAccountsCount.toLocaleString()}
              </span>
            </div>
            <div className={localStyles.metricRow}>
              <span className={localStyles.metricKey}>Total Fees incl. Highlights</span>
              <span className={localStyles.metricValStrong}>
                {maskMoney(combined.totalPlatformRevenueIncludingHighlights)}
              </span>
            </div>
          </div>
        </article>
      </div>

      <div className={localStyles.notice}>
        Bidded amounts reflect base campaign budgets (excluding boost top-ups); boosted amounts
        reflect separate boost top-ups so combined totals never double-count overlapping campaigns.
        Ads use the 18% gross fee split (16.2% net company / 1.8% affiliate pool); Highlights are
        100% platform revenue.
      </div>

      <div className={localStyles.filterRow}>
        <div className={localStyles.pillGroup} role="group" aria-label="Filter sector accounts">
          {SECTOR_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChangeSectorFilter(opt.value)}
              className={`${localStyles.filterPill} ${
                sectorFilter === opt.value ? localStyles.filterPillActive : ""
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <span className={localStyles.summaryMeta}>
          {accountsTotal.toLocaleString()} matching accounts
          {data.cached ? " · cached" : ""}
        </span>
      </div>

      {accounts.length === 0 ? (
        <div className={styles.emptyStateText}>
          No active accounts match the selected sector filter.
        </div>
      ) : (
        <>
          <div className={localStyles.tableWrap}>
            <table className={localStyles.table}>
              <thead>
                <tr>
                  <th className={localStyles.th}>Account</th>
                  <th className={localStyles.th}>Sector</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Bid Ads</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Boost Ads</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Bidded Amt</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Boosted Amt</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Highlights</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Fees (18% + HL)</th>
                  <th className={`${localStyles.th} ${localStyles.thNum}`}>Net Company</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((row) => (
                  <tr
                    key={row.userEmail}
                    className={localStyles.tr}
                    tabIndex={0}
                    onClick={() => onSelectUser(row.userEmail)}
                    onKeyDown={(e) => handleRowKeyDown(e, () => onSelectUser(row.userEmail))}
                  >
                    <td className={localStyles.td}>
                      <span className={localStyles.accountPrimary}>
                        {row.displayName || row.userEmail}
                      </span>
                      <span className={localStyles.accountSecondary}>
                        {row.username ? `${row.username} · ` : ""}
                        {row.userEmail}
                      </span>
                    </td>
                    <td className={localStyles.td}>
                      <span className={localStyles.sectorTag}>
                        {row.sectorTag === "both"
                          ? "Bid & Boost"
                          : row.sectorTag === "bidded"
                          ? "Bidded"
                          : "Boosted"}
                      </span>
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {row.activeBiddedAdsCount.toLocaleString()}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {row.activeBoostedAdsCount.toLocaleString()}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {maskMoney(row.biddedAdAmount)}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {maskMoney(row.boostedAdAmount)}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {maskMoney(row.highlightAmount)}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {maskMoney(row.grossFeesNgn)}
                    </td>
                    <td className={`${localStyles.td} ${localStyles.tdNum}`}>
                      {maskMoney(row.netCompanyFeesNgn)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <MarketPaginationBar
            startRow={startRow}
            endRow={endRow}
            tableTotal={accountsTotal}
            page={page}
            totalPages={totalPages}
            tableHasMore={hasMore}
            tableLoading={loading}
            onPrev={onPrevPage}
            onNext={onNextPage}
          />
        </>
      )}
    </section>
  );
}
