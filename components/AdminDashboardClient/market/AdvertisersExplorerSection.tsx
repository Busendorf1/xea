"use client";

import React from "react";
import { Search, ChevronDown, ChevronRight, ArrowRight, X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type {
  AdFinancialSummary,
  AdvertiserLeaderboardEntry,
  CategoryCirculationRow,
} from "@/lib/admin/adminMarketMetrics";
import {
  PAGE_LIMIT,
  MarketPaginationBar,
  formatCampaignStatusLabel,
  handleRowKeyDown,
  type AdvertiserFilter,
} from "./marketIntelShared";

interface AdvertisersExplorerSectionProps {
  advertiserFilter: AdvertiserFilter;
  onChangeFilter: (next: AdvertiserFilter) => void;
  advertiserCategory: string;
  onChangeCategory: (next: string) => void;
  activeAdvertiserCategoryLabel: string | null;
  filterableCategories: CategoryCirculationRow[];
  searchInput: string;
  onChangeSearch: (value: string) => void;
  tableLoading: boolean;
  page: number;
  startRow: number;
  endRow: number;
  tableTotal: number;
  totalPages: number;
  tableHasMore: boolean;
  onPrevPage: () => void;
  onNextPage: () => void;
  advertiserItems: AdvertiserLeaderboardEntry[];
  expandedAdvertiser: string | null;
  advertiserAdsMap: Record<string, AdFinancialSummary[]>;
  advertiserAdsErrorMap: Record<string, string>;
  loadingAdvertiserEmail: string | null;
  onToggleExpand: (email: string) => void;
  onRetryAdvertiserAds: (email: string) => void;
  onSelectUser: (email: string) => void;
  onInspectAd: (ad: AdFinancialSummary) => void;
  maskMoney: (v: number | string) => string;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
}

export default function AdvertisersExplorerSection({
  advertiserFilter,
  onChangeFilter,
  advertiserCategory,
  onChangeCategory,
  activeAdvertiserCategoryLabel,
  filterableCategories,
  searchInput,
  onChangeSearch,
  tableLoading,
  page,
  startRow,
  endRow,
  tableTotal,
  totalPages,
  tableHasMore,
  onPrevPage,
  onNextPage,
  advertiserItems,
  expandedAdvertiser,
  advertiserAdsMap,
  advertiserAdsErrorMap,
  loadingAdvertiserEmail,
  onToggleExpand,
  onRetryAdvertiserAds,
  onSelectUser,
  onInspectAd,
  maskMoney,
  onOpenChart,
  launchChart,
}: AdvertisersExplorerSectionProps) {
  return (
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
                onClick={() => onChangeFilter(f.id)}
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
            onChange={(e) => onChangeCategory(e.target.value)}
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
              onClick={() => onChangeCategory("all")}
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
            onChange={(e) => onChangeSearch(e.target.value)}
            placeholder="Search advertiser email..."
            className={styles.edSearchInput}
          />
        </div>
      </div>

      {tableLoading ? (
        <div className={styles.emptyStateText}>Loading advertisers (page {page})...</div>
      ) : advertiserItems.length === 0 ? (
        <div className={styles.emptyStateText}>No advertisers match your current filters.</div>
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
                  <th className={`${styles.edTh} ${styles.edThRight}`}>Active / In Circ.</th>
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
                  const toggleExpand = () => onToggleExpand(adv.userEmail);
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
                          <div className={localStyles.advertiserNameRow}>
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
                          <div className={styles.edRightCellAction}>
                            <span>{maskMoney(adv.totalSpend)}</span>
                            {onOpenChart && (
                              <GraphTriggerButton
                                title={`View spending, ads, highlights & views for ${adv.displayName}`}
                                onClick={() =>
                                  launchChart({
                                    metric: "advertiser_spend",
                                    title: `${adv.displayName} — Spending`,
                                    subtitle: adv.userEmail,
                                    entityId: adv.userEmail,
                                    focused: true,
                                  })
                                }
                              />
                            )}
                          </div>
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
                            {adv.totalCtaClicks.toLocaleString()} clicks ({adv.ctr.toFixed(2)}%)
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
                              <div className={localStyles.errorRetryRow}>
                                <span className={styles.edCellSub}>{adsError}</span>
                                <button
                                  type="button"
                                  className={styles.edTextLink}
                                  onClick={() => onRetryAdvertiserAds(adv.userEmail)}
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
                                      <div className={styles.edCellSub}>{ad.categoryLabel}</div>
                                    </div>
                                    <div className={styles.edSubListMetrics}>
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

          <MarketPaginationBar
            startRow={startRow}
            endRow={endRow}
            tableTotal={tableTotal}
            page={page}
            totalPages={totalPages}
            tableHasMore={tableHasMore}
            tableLoading={tableLoading}
            onPrev={onPrevPage}
            onNext={onNextPage}
          />
        </>
      )}
    </section>
  );
}
