"use client";

import React from "react";
import { RefreshCw } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminAdIntelligenceModal.module.css";
import type {
  AdAudienceIntelligence,
  AdAudienceUserEntry,
  AdFinancialSummary,
} from "@/lib/admin/adminMarketMetrics";
import {
  AUDIENCE_PAGE_LIMIT,
  CLICK_CHANNEL_LABELS,
  formatDateTimeShort,
  formatDurationCompact,
  type AudienceSubTab,
} from "./adIntelligenceHelpers";

interface AdIntelligenceAudienceTabProps {
  fin: AdFinancialSummary | null;
  audience: AdAudienceIntelligence | null;
  loading: boolean;
  hasAudienceLoaded: boolean;
  audienceTab: AudienceSubTab;
  audiencePage: number;
  audienceHasMore: boolean;
  activeAudienceRows: AdAudienceUserEntry[];
  totalAudienceCount: number;
  totalAudiencePages: number;
  maskMoney: (v: number | string) => string;
  onSelectUser?: (email: string) => void;
  onChangeAudienceTab: (tab: AudienceSubTab) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

export function AdIntelligenceAudienceTab({
  fin,
  audience,
  loading,
  hasAudienceLoaded,
  audienceTab,
  audiencePage,
  audienceHasMore,
  activeAudienceRows,
  totalAudienceCount,
  totalAudiencePages,
  maskMoney,
  onSelectUser,
  onChangeAudienceTab,
  onPrevPage,
  onNextPage,
}: AdIntelligenceAudienceTabProps) {
  const segmentOptions = [
    {
      id: "viewers" as const,
      label: hasAudienceLoaded
        ? `Who Saw (${audience!.summary.uniqueViewers.toLocaleString()})`
        : "Who Saw",
    },
    {
      id: "clickers" as const,
      label: hasAudienceLoaded
        ? `Who Clicked (${audience!.summary.uniqueClickers.toLocaleString()})`
        : "Who Clicked",
    },
    { id: "time" as const, label: "Most Time Spent" },
    {
      id: "earners" as const,
      label: hasAudienceLoaded
        ? `Earned Most (${audience!.summary.uniqueEarners.toLocaleString()})`
        : "Earned Most",
    },
  ];

  return (
    <>
      {/* 4-Metric Audience Summary Strip */}
      <div className={styles.edModalSection}>
        <div className={styles.edMetricGrid}>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>People Who Saw</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {!hasAudienceLoaded && loading
                ? "—"
                : (audience?.summary.uniqueViewers ?? 0).toLocaleString()}
            </span>
            <span className={styles.edMetricNote}>
              {(audience?.summary.totalViews ?? fin?.totalViews ?? 0).toLocaleString()}{" "}
              total views
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>People Who Clicked</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {!hasAudienceLoaded && loading
                ? "—"
                : (audience?.summary.uniqueClickers ?? 0).toLocaleString()}
            </span>
            <span className={styles.edMetricNote}>
              {(fin?.totalCtaClicks ?? 0).toLocaleString()} total CTA clicks
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>Unique Earners</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {!hasAudienceLoaded && loading
                ? "—"
                : (audience?.summary.uniqueEarners ?? 0).toLocaleString()}
            </span>
            <span className={styles.edMetricNote}>
              {!hasAudienceLoaded && loading
                ? "Syncing earner payouts..."
                : `${maskMoney(audience?.summary.totalPaidToEarners ?? 0)} paid out`}
            </span>
          </div>

          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>Avg Focus Time</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {!hasAudienceLoaded && loading
                ? "—"
                : formatDurationCompact(audience?.summary.avgFocusSecondsPerViewer ?? 0)}
            </span>
            <span className={styles.edMetricNote}>
              {!hasAudienceLoaded && loading
                ? "Syncing attention time..."
                : `Total ${formatDurationCompact(audience?.summary.totalFocusSeconds ?? 0)}`}
            </span>
          </div>
        </div>
      </div>

      {/* Audience Filter & Full-Height Table */}
      <div className={styles.edModalSection}>
        <div className={styles.edToolbar}>
          <div className={styles.edSegmented} role="group" aria-label="Audience segment">
            {segmentOptions.map((seg) => (
              <button
                key={seg.id}
                type="button"
                onClick={() => onChangeAudienceTab(seg.id)}
                className={`${styles.edSegBtn} ${
                  audienceTab === seg.id ? styles.edSegBtnActive : ""
                }`}
              >
                {seg.label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className={styles.emptyStateText}>
            <RefreshCw size={14} className={`spin ${localStyles.inlineSpinIcon}`} />
            Loading audience (page {audiencePage})...
          </div>
        ) : activeAudienceRows.length === 0 ? (
          <div className={styles.emptyStateText}>
            {audienceTab === "clickers" && fin && fin.totalCtaClicks > 0
              ? `Aggregate CTA clicks recorded: ${fin.totalCtaClicks.toLocaleString()}. Individual clicker records will appear here as new clicks are logged.`
              : "No individual user records captured in this category yet."}
          </div>
        ) : (
          <>
            <div className={styles.edTableWrap}>
              <table className={styles.edTable}>
                <thead>
                  <tr>
                    <th className={styles.edTh}>#</th>
                    <th className={styles.edTh}>User</th>
                    <th className={`${styles.edTh} ${styles.edThRight}`}>Views</th>
                    <th className={styles.edTh}>Clicks / Channels</th>
                    <th className={`${styles.edTh} ${styles.edThRight}`}>Time Spent</th>
                    <th className={`${styles.edTh} ${styles.edThRight}`}>Earned</th>
                    <th className={`${styles.edTh} ${styles.edThRight}`}>Last Seen</th>
                  </tr>
                </thead>
                <tbody>
                  {activeAudienceRows.map((row, idx) => (
                    <tr key={row.userEmail}>
                      <td className={styles.edTd}>
                        <span className={styles.edCellSub}>
                          {(audiencePage - 1) * AUDIENCE_PAGE_LIMIT + idx + 1}
                        </span>
                      </td>
                      <td className={styles.edTd}>
                        <button
                          type="button"
                          className={styles.edLinkBtn}
                          onClick={() => onSelectUser?.(row.userEmail)}
                        >
                          {row.displayName}
                        </button>
                        <div className={styles.edCellSub}>
                          {row.username ? `${row.username} · ` : ""}
                          {row.userEmail}
                        </div>
                      </td>
                      <td className={`${styles.edTd} ${styles.edTdRight}`}>
                        {row.views.toLocaleString()}
                      </td>
                      <td className={styles.edTd}>
                        {row.totalClicks > 0 ? (
                          <div className={localStyles.clickChannelsWrap}>
                            {row.clickChannels.map((ch) => (
                              <span key={ch.clickType} className={styles.edChannelTag}>
                                {CLICK_CHANNEL_LABELS[ch.clickType] || ch.clickType} (
                                {ch.count})
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className={styles.edCellSub}>—</span>
                        )}
                      </td>
                      <td className={`${styles.edTd} ${styles.edTdRight}`}>
                        {formatDurationCompact(row.focusSeconds)}
                        {row.focusIsEstimated && (
                          <span
                            title="Derived from verified view count & payout share"
                            className={`${styles.edCellSub} ${localStyles.estimatedTag}`}
                          >
                            (est.)
                          </span>
                        )}
                      </td>
                      <td
                        className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumPositive}`}
                      >
                        {maskMoney(row.totalEarned)}
                      </td>
                      <td className={`${styles.edTd} ${styles.edTdRight}`}>
                        <span className={styles.edCellSub}>
                          {formatDateTimeShort(row.lastActiveAt)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className={styles.edPaginationBar}>
              <span>
                Showing {(audiencePage - 1) * AUDIENCE_PAGE_LIMIT + 1}–
                {Math.min(
                  totalAudienceCount,
                  (audiencePage - 1) * AUDIENCE_PAGE_LIMIT + activeAudienceRows.length
                )}{" "}
                of {totalAudienceCount.toLocaleString()}
              </span>
              <div className={styles.edPaginationControls}>
                <button
                  type="button"
                  className={styles.edGhostBtn}
                  disabled={audiencePage <= 1 || loading}
                  onClick={onPrevPage}
                >
                  Previous
                </button>
                <span>
                  Page {audiencePage} / {totalAudiencePages}
                </span>
                <button
                  type="button"
                  className={styles.edGhostBtn}
                  disabled={!audienceHasMore || loading}
                  onClick={onNextPage}
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}
