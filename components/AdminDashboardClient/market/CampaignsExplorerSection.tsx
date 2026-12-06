"use client";

import React from "react";
import { Search, ArrowRight, X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type {
  AdFinancialSummary,
  CategoryCirculationRow,
} from "@/lib/admin/adminMarketMetrics";
import {
  MarketPaginationBar,
  formatCampaignStatusLabel,
  handleRowKeyDown,
  type CampaignSort,
  type CampaignStatusFilter,
} from "./marketIntelShared";

interface CampaignsExplorerSectionProps {
  campaignStatusFilter: CampaignStatusFilter;
  onChangeStatusFilter: (next: CampaignStatusFilter) => void;
  campaignCategory: string;
  onChangeCategory: (next: string) => void;
  campaignSort: CampaignSort;
  onChangeSort: (next: CampaignSort) => void;
  activeCampaignCategoryLabel: string | null;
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
  campaignItems: AdFinancialSummary[];
  onInspectAd: (ad: AdFinancialSummary) => void;
  onSelectUser: (email: string) => void;
  maskMoney: (v: number | string) => string;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
}

export default function CampaignsExplorerSection({
  campaignStatusFilter,
  onChangeStatusFilter,
  campaignCategory,
  onChangeCategory,
  campaignSort,
  onChangeSort,
  activeCampaignCategoryLabel,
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
  campaignItems,
  onInspectAd,
  onSelectUser,
  maskMoney,
  onOpenChart,
  launchChart,
}: CampaignsExplorerSectionProps) {
  return (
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
                onClick={() => onChangeStatusFilter(st.id)}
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
            onChange={(e) => onChangeCategory(e.target.value)}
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
            onChange={(e) => onChangeSort(e.target.value as CampaignSort)}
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
              onClick={() => onChangeCategory("all")}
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
            onChange={(e) => onChangeSearch(e.target.value)}
            placeholder="Search campaign title or email..."
            className={styles.edSearchInput}
          />
        </div>
      </div>

      {tableLoading ? (
        <div className={styles.emptyStateText}>Loading campaigns (page {page})...</div>
      ) : campaignItems.length === 0 ? (
        <div className={styles.emptyStateText}>No campaigns match your current filters.</div>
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
                      <div className={styles.edCellSub}>ID: {ad.id.slice(0, 8)}…</div>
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
                      <div className={localStyles.cellActionRow}>
                        {onOpenChart && (
                          <GraphTriggerButton
                            title={`Graph views & spend for ${ad.title}`}
                            onClick={() =>
                              launchChart({
                                metric: "campaign_views",
                                title: `${ad.title} — Views Delivered`,
                                subtitle: `${ad.categoryLabel} · ${ad.userEmail}`,
                                entityId: ad.id,
                                focused: true,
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
