"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "../MyAds/page.module.css";

interface HighlightKpiSummaryProps {
  activeLiveCount: number;
  pendingCount: number;
  approvedTotalCount: number;
  biddedCount: number;
  totalScheduleDays: number;
  totalImpressions?: number;
}

export default function HighlightKpiSummary({
  activeLiveCount,
  pendingCount,
  approvedTotalCount,
  biddedCount,
  totalScheduleDays,
  totalImpressions = 0,
}: HighlightKpiSummaryProps) {
  const { t } = useI18n();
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
          <span className={styles.kpiLabel}>{t("myads.activeHighlights", "Active Highlights")}</span>
        </div>
        <span className={styles.kpiValue}>{activeLiveCount}</span>
        <span className={styles.kpiSub}>
          <span className={styles.liveDot} /> {t("kpi.liveInCarousel", "Live in daily carousel")}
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
          <span className={styles.kpiLabel}>{t("myads.pendingReview", "Pending Review")}</span>
        </div>
        <span className={`${styles.kpiValue} ${pendingCount === 0 ? styles.kpiValueMuted : ""}`}>
          {pendingCount}
        </span>
        <span className={`${styles.kpiSub} ${styles.kpiSubMuted}`}>
          {pendingCount > 0 ? t("kpi.awaitingModeration", "Awaiting moderation") : t("kpi.queueClear", "Queue clear")}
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
          <span className={styles.kpiLabel}>{t("myads.approvedTotal", "Approved Total")}</span>
        </div>
        <span className={styles.kpiValue}>{approvedTotalCount}</span>
        <span className={styles.kpiSub}>{t("kpi.approvedPublished", "Approved & published")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("myads.spotlightBidded", "Spotlight Bidded")}</span>
        </div>
        <div className={styles.kpiValueGroup}>
          <span className={styles.kpiValue}>{biddedCount}</span>
          {biddedCount > 0 && <span className={styles.kpiTrendBadge}>#1 Auction</span>}
        </div>
        <span className={styles.kpiSub}>{t("kpi.priorityTopCarousel", "Priority top-carousel rank")}</span>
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
        <span className={styles.kpiSub}>{t("kpi.totalHighlightImpressions", "Total highlight impressions")}</span>
      </motion.div>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 10 },
          show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } },
        }}
        className={styles.kpiCard}
      >
        <div className={styles.kpiHeaderRow}>
          <span className={styles.kpiLabel}>{t("kpi.coverageWindow", "Coverage Window")}</span>
        </div>
        <span className={styles.kpiValue}>
          {totalScheduleDays} {totalScheduleDays === 1 ? t("form.day", "Day") : t("form.days", "Days")}
        </span>
        <span className={styles.kpiSub}>{t("kpi.combinedDuration", "Combined spotlight duration")}</span>
      </motion.div>
    </motion.div>
  );
}
