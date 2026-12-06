"use client";

import React from "react";
import { BarChart3 } from "lucide-react";
import styles from "./adminStyles";
import campaignStyles from "./AdminCampaignsExtras.module.css";
import { getAdPollSummary } from "./adminMetricsHelpers";

export interface AdminPollResultsBoxProps {
  ad: any;
  compact?: boolean;
}

export const AdminPollResultsBox: React.FC<AdminPollResultsBoxProps> = React.memo(
  function AdminPollResultsBox({ ad, compact = false }) {
    const poll = getAdPollSummary(ad);
    if (!poll) return null;

    const highestVotes = poll.options.reduce(
      (max, opt) => (opt.votes > max ? opt.votes : max),
      0
    );

    return (
      <div
        className={`${styles.adminPollResultsBox} ${
          compact ? styles.adminPollResultsBoxCompact : ""
        }`}
      >
        <div className={styles.adminPollHeader}>
          <div className={styles.adminPollTitleWrap}>
            <BarChart3 size={15} className={styles.adminPollIcon} />
            <span className={styles.adminPollQuestion}>{poll.question}</span>
          </div>
          <span className={styles.adminPollTotalBadge}>
            {poll.totalVotes.toLocaleString()}{" "}
            {poll.totalVotes === 1 ? "vote" : "votes"}
            {poll.clicksPoll > 0 && poll.clicksPoll !== poll.totalVotes
              ? ` • ${poll.clicksPoll.toLocaleString()} poll clicks`
              : ""}
          </span>
        </div>

        <div className={styles.adminPollOptionsList}>
          {poll.options.map((opt) => {
            const isLeading = highestVotes > 0 && opt.votes === highestVotes;
            const barWidth = Math.min(100, Math.max(0, opt.percent));
            const formattedPercent = Number.isInteger(opt.percent)
              ? `${opt.percent}%`
              : `${opt.percent.toFixed(1)}%`;

            return (
              <div key={opt.index} className={styles.adminPollOptionRow}>
                <svg
                  className={campaignStyles.pollFillSvg}
                  viewBox="0 0 100 10"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <rect
                    x="0"
                    y="0"
                    width={barWidth}
                    height="10"
                    className={`${campaignStyles.pollFillRect} ${
                      isLeading ? campaignStyles.pollFillRectLeading : ""
                    }`}
                  />
                </svg>
                <div className={styles.adminPollOptionContent}>
                  <span className={styles.adminPollOptionLabel}>
                    {opt.label}
                  </span>
                  <span className={styles.adminPollOptionStats}>
                    {opt.votes.toLocaleString()} ({formattedPercent})
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }
);
