"use client";

import React from "react";
import { ArrowRight } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type {
  BoostHighlightPriceIndex,
  CategoryCirculationRow,
  CategoryMarketBoardRow,
} from "@/lib/admin/adminMarketMetrics";
import {
  getHeatBadgeClass,
  handleRowKeyDown,
  type CategoryTotals,
} from "./marketIntelShared";

interface OverviewCategoryBoardsProps {
  boostIndex?: BoostHighlightPriceIndex;
  categoryMarketBoard: CategoryMarketBoardRow[];
  categories: CategoryCirculationRow[];
  categoryTotals: CategoryTotals;
  categoryTotalsCtr: number;
  maskMoney: (v: number | string) => string;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
  onBrowseAllCampaigns: () => void;
  onOpenCategoryCampaigns: (category: string) => void;
}

export default function OverviewCategoryBoards({
  boostIndex,
  categoryMarketBoard,
  categories,
  categoryTotals,
  categoryTotalsCtr,
  maskMoney,
  onOpenChart,
  launchChart,
  onBrowseAllCampaigns,
  onOpenCategoryCampaigns,
}: OverviewCategoryBoardsProps) {
  return (
    <>
      {/* 3a. Admin-Only Boost & Highlight Price Index + Category Attention Market Board */}
      {(boostIndex || categoryMarketBoard.length > 0) && (
        <section className={styles.edSection}>
          {boostIndex && (
            <div className={styles.edBoostIndexBlock}>
              <div className={styles.edSectionHead}>
                <div>
                  <p className={styles.edSectionEyebrow}>
                    Admin-Only · Boost &amp; Highlight Index
                  </p>
                  <h2 className={styles.edSectionTitle}>
                    Boost &amp; Highlight Price Index
                    {onOpenChart && (
                      <GraphTriggerButton
                        title="Graph Boost & Highlight Price Index over time"
                        onClick={() =>
                          launchChart({
                            metric: "highlight_boost_rate",
                            title: "Boost & Highlight Price Index",
                            subtitle:
                              "Admin-only highlight floor vs active boost clearing rate",
                          })
                        }
                      />
                    )}
                  </h2>
                </div>
                <span className={getHeatBadgeClass(boostIndex.demandHeat)}>
                  {boostIndex.demandHeat} Demand
                </span>
              </div>

              <div className={styles.edMetricGrid}>
                <div className={styles.edMetricCell}>
                  <span className={styles.edMetricLabel}>Highlight Floor Rate</span>
                  <span className={styles.edMetricValue}>
                    {maskMoney(boostIndex.highlightFloorRate)}
                  </span>
                  <span className={styles.edMetricNote}>Canonical NGN base rate</span>
                </div>

                <div className={styles.edMetricCell}>
                  <span className={styles.edMetricLabel}>Active Boost Clearing Rate</span>
                  <span className={`${styles.edMetricValue} ${styles.edMetricValuePositive}`}>
                    {maskMoney(boostIndex.activeBoostClearingRate)}
                  </span>
                  <span className={styles.edMetricNote}>
                    {boostIndex.changePct >= 0 ? "+" : ""}
                    {boostIndex.changePct.toFixed(1)}% vs floor
                  </span>
                </div>

                <div className={styles.edMetricCell}>
                  <span className={styles.edMetricLabel}>Active Boosted Slots</span>
                  <span className={styles.edMetricValue}>
                    {boostIndex.activeBoostedCount.toLocaleString()}
                  </span>
                  <span className={styles.edMetricNote}>Live boosted ads &amp; highlights</span>
                </div>

                <div className={styles.edMetricCell}>
                  <span className={styles.edMetricLabel}>Index Demand Heat</span>
                  <span className={styles.edMetricValue}>{boostIndex.demandHeat}</span>
                  <span className={styles.edMetricNote}>
                    Admin-only priority boost pressure
                  </span>
                </div>
              </div>
            </div>
          )}

          {categoryMarketBoard.length > 0 && (
            <div className={styles.edMarketBoardBlock}>
              <div className={styles.edSectionHead}>
                <div>
                  <p className={styles.edSectionEyebrow}>
                    Admin-Only · Attention Category Rates
                  </p>
                  <h2 className={styles.edSectionTitle}>Category Attention Market Board</h2>
                  <p className={styles.edSectionDesc}>
                    Live category floor rates, highest active priority bids, boost spend, and
                    demand heat across all attention categories.
                  </p>
                </div>
              </div>

              <div className={styles.edTableWrap}>
                <table className={styles.edTable}>
                  <thead>
                    <tr>
                      <th className={styles.edTh}>Attention Category</th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>Floor Rate</th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>Highest Bid</th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>vs Floor</th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>Active Bids</th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>
                        Active Boost Spend
                      </th>
                      <th className={`${styles.edTh} ${styles.edThRight}`}>Demand Heat</th>
                      <th className={styles.edTh} aria-label="Trend graph" />
                    </tr>
                  </thead>
                  <tbody>
                    {categoryMarketBoard.map((row) => (
                      <tr key={row.category}>
                        <td className={styles.edTd}>
                          <div className={styles.edCellPrimary}>{row.label}</div>
                        </td>
                        <td className={`${styles.edTd} ${styles.edTdRight}`}>
                          {maskMoney(row.floorRate)}
                        </td>
                        <td
                          className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumStrong}`}
                        >
                          {maskMoney(row.highestBid)}
                        </td>
                        <td
                          className={`${styles.edTd} ${styles.edTdRight} ${
                            row.changePct > 0 ? styles.edNumPositive : ""
                          }`}
                        >
                          {row.changePct >= 0 ? "+" : ""}
                          {row.changePct.toFixed(1)}%
                        </td>
                        <td className={`${styles.edTd} ${styles.edTdRight}`}>
                          {row.activeBidsCount.toLocaleString()}
                        </td>
                        <td className={`${styles.edTd} ${styles.edTdRight}`}>
                          {maskMoney(row.activeBoostSpend)}
                        </td>
                        <td className={`${styles.edTd} ${styles.edTdRight}`}>
                          <span className={getHeatBadgeClass(row.demandHeat)}>
                            {row.demandHeat}
                          </span>
                        </td>
                        <td className={`${styles.edTd} ${styles.edTdRight}`}>
                          {onOpenChart && (
                            <GraphTriggerButton
                              title={`Graph ${row.label} category bid rate`}
                              onClick={() =>
                                launchChart({
                                  metric: "category_bid_rate",
                                  title: `${row.label} — Category Bid Rate`,
                                  subtitle: "Admin-only attention category clearing rate",
                                  entityId: row.category,
                                  focused: true,
                                })
                              }
                            />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 3b. Circulation by Ad Category */}
      <section className={styles.edSection}>
        <div className={styles.edSectionHead}>
          <div>
            <p className={styles.edSectionEyebrow}>Category Allocation</p>
            <h2 className={styles.edSectionTitle}>Circulation &amp; Spending by Ad Category</h2>
            <p className={styles.edSectionDesc}>
              Select any ad category row to inspect its running and concluded campaigns.
            </p>
          </div>
          <button type="button" className={styles.edTextLink} onClick={onBrowseAllCampaigns}>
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
                      onOpenCategoryCampaigns(cat.category);
                    }
                  };
                  const sharePct = Math.min(100, Math.max(0, cat.shareOfCirculationPct));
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
                          <progress
                            className={localStyles.inlineShareProgress}
                            value={sharePct}
                            max={100}
                            aria-label={`${cat.label} share ${cat.shareOfCirculationPct.toFixed(1)}%`}
                          />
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
                        <div className={localStyles.cellActionRow}>
                          {onOpenChart && (
                            <GraphTriggerButton
                              title={`Graph ${cat.label} spend & attention worth`}
                              onClick={() =>
                                launchChart({
                                  metric: "category_spend",
                                  title: `${cat.label} — Category Spend`,
                                  subtitle: "Category performance metrics",
                                  entityId: cat.category,
                                  focused: true,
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
                  <td className={styles.edTdRight}>{maskMoney(categoryTotals.inCirculation)}</td>
                  <td className={styles.edTdRight}>
                    {categoryTotals.inCirculation > 0 ? "100.0%" : "0.0%"}
                  </td>
                  <td className={styles.edTdRight}>{maskMoney(categoryTotals.beingSpent)}</td>
                  <td className={styles.edTdRight}>{maskMoney(categoryTotals.spentSoFar)}</td>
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
  );
}
