"use client";

import React from "react";
import { Search } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMarketIntelligence.module.css";
import { formatDurationCompact } from "../AdminAdIntelligenceModal";
import { GraphTriggerButton } from "../AdminMetricChartModal";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";
import type { TopListenerEntry } from "@/lib/admin/adminMarketMetrics";
import {
  PAGE_LIMIT,
  MarketPaginationBar,
  MetricInfoTip,
  handleRowKeyDown,
  type ListenerMonetizedFilter,
  type ListenerSort,
} from "./marketIntelShared";

interface ListenersExplorerSectionProps {
  listenerMonetized: ListenerMonetizedFilter;
  onChangeMonetized: (next: ListenerMonetizedFilter) => void;
  listenerSort: ListenerSort;
  onChangeSort: (next: ListenerSort) => void;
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
  listenerItems: TopListenerEntry[];
  onSelectUser: (email: string) => void;
  maskMoney: (v: number | string) => string;
  onOpenChart?: (req: ChartLaunchRequest) => void;
  launchChart: (req: ChartLaunchRequest) => void;
}

export default function ListenersExplorerSection({
  listenerMonetized,
  onChangeMonetized,
  listenerSort,
  onChangeSort,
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
  listenerItems,
  onSelectUser,
  maskMoney,
  onOpenChart,
  launchChart,
}: ListenersExplorerSectionProps) {
  return (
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
                onClick={() => onChangeMonetized(m.id)}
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
            onChange={(e) => onChangeSort(e.target.value as ListenerSort)}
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
            onChange={(e) => onChangeSearch(e.target.value)}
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
                  <th className={`${styles.edTh} ${styles.edThRight}`}>Wallet / Withdrawn</th>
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
                        <span className={`${styles.edCellSub} ${localStyles.estimatedTag}`}>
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
                      <div className={localStyles.cellActionRow}>
                        {onOpenChart && (
                          <GraphTriggerButton
                            title={`Graph earnings & views for ${u.displayName}`}
                            onClick={() =>
                              launchChart({
                                metric: u.isMonetized
                                  ? "user_earnings_single"
                                  : "user_platform_retained",
                                title: u.isMonetized
                                  ? `${u.displayName} — Earnings`
                                  : `${u.displayName} — Platform Earned`,
                                subtitle: u.userEmail,
                                entityId: u.userEmail,
                                focused: true,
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
