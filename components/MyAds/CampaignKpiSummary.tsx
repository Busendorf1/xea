"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./page.module.css";

interface CampaignKpiSummaryProps {
  activeCount: number;
  reviewCount: number;
  totalImpressions: number;
  totalClicks: number;
  totalMutuals: number;
  totalFraudIntercepted: number;
  totalBookmarked?: number;
  totalPitched?: number;
  totalPitchRequests?: number;
  totalPendingPitches?: number;
  totalRemindersSent?: number;
  totalPinnedBookmarks?: number;
}

export default function CampaignKpiSummary({
  activeCount,
  reviewCount,
  totalImpressions,
  totalClicks,
  totalMutuals,
  totalFraudIntercepted,
  totalBookmarked = 0,
  totalPitched = 0,
  totalPitchRequests = 0,
  totalPendingPitches = 0,
  totalRemindersSent = 0,
  totalPinnedBookmarks = 0,
}: CampaignKpiSummaryProps) {
  const { t } = useI18n();
  const avgCtr =
    totalImpressions > 0 ? ((totalClicks / totalImpressions) * 100).toFixed(1) : "0.0";

  return (
    <motion.div
      initial="hidden"
      animate="show"
      variants={{
        hidden: { opacity: 0 },
        show: {
          opacity: 1,
          transition: { staggerChildren: 0.05 },
        },
      }}
      className={styles.kpiContainer}
    >
      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.activeCampaigns", "Active Campaigns")}</span>
        </div>
        <span className={styles.kpiValue}>{activeCount}</span>
        <span className={styles.kpiSub}>
          <span className={styles.liveDot} /> {t("kpi.deliveringInFeed", "Delivering in feed")}
        </span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.inReviewQueue", "In Review Queue")}</span>
        </div>
        <span className={`${styles.kpiValue} ${reviewCount === 0 ? styles.kpiValueMuted : ""}`}>
          {reviewCount}
        </span>
        <span className={`${styles.kpiSub} ${styles.kpiSubMuted}`}>
          {reviewCount > 0 ? t("kpi.awaitingModeration", "Awaiting moderation") : t("kpi.queueClear", "Queue clear")}
        </span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.verifiedViews", "Verified Views")}</span>
        </div>
        <span className={styles.kpiValue}>{totalImpressions.toLocaleString()}</span>
        <span className={styles.kpiSub}>{t("kpi.totalImpressionsServed", "Total impressions served")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.ctaConversions", "CTA Conversions")}</span>
        </div>
        <div className={styles.kpiValueGroup}>
          <span className={styles.kpiValue}>{totalClicks.toLocaleString()}</span>
          <span className={styles.kpiTrendBadge}>{avgCtr}% CTR</span>
        </div>
        <span className={styles.kpiSub}>{t("kpi.directActionClicks", "Direct action clicks")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.mutualsGained", "Mutual+ Gained")}</span>
        </div>
        <span className={styles.kpiValue}>{totalMutuals.toLocaleString()}</span>
        <span className={styles.kpiSub}>{t("kpi.audienceConnections", "Audience connections")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.fraudIntercepted", "Fraud Intercepted")}</span>
        </div>
        <span
          className={`${styles.kpiValue} ${
            totalFraudIntercepted > 0 ? styles.kpiValueFraud : styles.kpiValueMuted
          }`}
        >
          {totalFraudIntercepted.toLocaleString()}
        </span>
        <span className={styles.kpiSub}>{t("kpi.botClicksBlocked", "Bot clicks & earn-farming blocked")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.totalBookmarked", "Total Bookmarked")}</span>
        </div>
        <span className={styles.kpiValue}>{totalBookmarked.toLocaleString()}</span>
        <span className={styles.kpiSub}>{t("kpi.savedByAudience", "Saved by audience")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.totalPitched", "Total Pitched")}</span>
        </div>
        <div className={styles.kpiValueGroup}>
          <span className={styles.kpiValue}>{totalPitched.toLocaleString()}</span>
          {totalPendingPitches > 0 && (
            <span className={styles.kpiTrendBadge}>
              {totalPendingPitches.toLocaleString()} {t("campaigns.awaiting", "awaiting")}
            </span>
          )}
        </div>
        <span className={styles.kpiSub}>
          {totalPitchRequests > 0
            ? `${totalPitchRequests.toLocaleString()} ${t("kpi.totalPitchRequests", "total requests")}`
            : t("kpi.pitchesSentToBuyers", "Pitches sent to buyers")}
        </span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.totalRemindersSent", "Total Reminders Sent")}</span>
        </div>
        <span className={styles.kpiValue}>{totalRemindersSent.toLocaleString()}</span>
        <span className={styles.kpiSub}>{t("kpi.bookmarkRemindersSent", "Bookmark follow-ups sent")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.totalPinnedBookmarks", "Total Pinned Bookmarks")}</span>
        </div>
        <span className={styles.kpiValue}>{totalPinnedBookmarks.toLocaleString()}</span>
        <span className={styles.kpiSub}>{t("kpi.pinnedByAudience", "Pinned by audience")}</span>
      </motion.div>
    </motion.div>
  );
}
