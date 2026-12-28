"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import {
  Activity,
  Award,
  Clock,
  Megaphone,
  MousePointerClick,
  TrendingUp,
  UserCheck,
} from "lucide-react";
import styles from "./ClientAnalyticsTabs.module.css";
import ClientAnalyticsChart from "./ClientAnalyticsChart";
import {
  type ClientAdvertiserAnalytics,
  type ClientListenerAnalytics,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";

interface ClientAnalyticsPersonalTabProps {
  listener: ClientListenerAnalytics | null;
  advertiser: ClientAdvertiserAnalytics | null;
  range: ClientTimeframe;
  onSelectRange: (range: ClientTimeframe) => void;
  userCountry: string | null;
  loadingPersonal: boolean;
  formatMoney: (ngnVal: number | null | undefined) => string;
}

function formatAttentionDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export default function ClientAnalyticsPersonalTab({
  listener,
  advertiser,
  range,
  onSelectRange,
  userCountry,
  loadingPersonal,
  formatMoney,
}: ClientAnalyticsPersonalTabProps) {
  const { t } = useI18n();
  return (
    <div>
      {/* Listener Stats */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.08 }}
        transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
        className={`${styles.sectionBlock} ${styles.sectionBlockFirst}`}
      >
        <div className={styles.sectionHead}>
          <div>
            <div className={styles.sectionEyebrow}>{t("analytics.listenerTelemetry", "Listener Telemetry")}</div>
            <h2 className={styles.sectionTitle}>{t("analytics.listenerTitle", "Your Attention & Earnings")}</h2>
            <p className={styles.sectionSub}>
              {t(
                "analytics.listenerSub",
                "Verified attention time, engagement clicks, ATW tier payout share, and estimated earning rates."
              )}
            </p>
          </div>
        </div>

        <div className={styles.kpiGrid4}>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>
              <Award size={13} />
              <span>{t("analytics.tierAndPayout", "ATW Tier & Payout")}</span>
            </span>
            <strong className={styles.kpiValue}>
              {listener ? `${listener.atwTier} · ${listener.payoutMultiplierPct}%` : "—"}
            </strong>
            <span className={styles.kpiSub}>
              {listener
                ? `${listener.isMonetized ? t("profile.monetized", "Monetized") : t("analytics.pendingUnlock", "Pending Unlock")} · ${
                    listener.isMaxTier ? t("analytics.maxTier", "Max Tier") : `${t("analytics.levelLabel", "Level")} ${listener.atwLevel}`
                  } (${listener.payoutShareRangePct.base16s}%–${
                    listener.payoutShareRangePct.max32s
                  }% ${t("analytics.shareLabel", "share")})`
                : t("analytics.loadingTier", "Loading tier...")}
            </span>
          </div>

          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>
              <Clock size={13} />
              <span>{t("analytics.verifiedAttention", "Verified Attention")}</span>
            </span>
            <strong className={styles.kpiValue}>
              {listener ? formatAttentionDuration(listener.verifiedAttentionSeconds) : "—"}
            </strong>
            <span className={styles.kpiSub}>
              {listener
                ? formatUiTemplate(
                    t("analytics.viewsClicksMeta", "{views} verified views · {clicks} engagement clicks"),
                    {
                      views: listener.verifiedViews.toLocaleString(),
                      clicks: listener.verifiedEngagementClicks.toLocaleString(),
                    }
                  )
                : t("analytics.loadingAttention", "Loading attention...")}
            </span>
          </div>

          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>
              <UserCheck size={13} />
              <span>{t("analytics.estRate", "Est. Rate (Your Tier)")}</span>
            </span>
            <strong className={styles.kpiValue}>
              {listener ? `${formatMoney(listener.estimated1hNgn)} ${t("analytics.perHr", "/ hr")}` : "—"}
            </strong>
            <span className={styles.kpiSub}>
              {listener
                ? formatUiTemplate(t("analytics.est24hPace", "Estimated daily pace: {rate}"), {
                    rate: `${formatMoney(listener.estimated1dNgn)} ${t("analytics.perDay", "/ day")}`,
                  })
                : t("analytics.loadingEstimate", "Loading estimate...")}
            </span>
          </div>

          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>
              <TrendingUp size={13} />
              <span>{t("analytics.earnings", "Earnings")} ({range})</span>
            </span>
            <strong className={styles.kpiValue}>
              {listener ? formatMoney(listener.totalEarnedInPeriodNgn) : "—"}
            </strong>
            <span className={styles.kpiSub}>
              {listener
                ? formatUiTemplate(t("analytics.allTimeCredited", "All-time credited: {amount}"), {
                    amount: formatMoney(listener.allTimeEarnedNgn),
                  })
                : t("analytics.loadingEarnings", "Loading earnings...")}
            </span>
          </div>
        </div>

        <ClientAnalyticsChart
          series={listener?.earningsSeries ?? null}
          range={range}
          onSelectRange={onSelectRange}
          userCountry={userCountry}
          loading={loadingPersonal}
          eyebrow={t("analytics.earningsTrend", "Personal Earnings Trend")}
        />
      </motion.section>

      {/* Advertiser Stats — ONLY rendered if advertiser.hasCampaigns is true */}
      {advertiser?.hasCampaigns === true && (
        <motion.section
          initial={{ opacity: 0, y: 14 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.08 }}
          transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
          className={styles.sectionBlock}
        >
          <div className={styles.sectionHead}>
            <div>
              <div className={styles.sectionEyebrow}>{t("analytics.campaignTelemetry", "Campaign Telemetry")}</div>
              <h2 className={styles.sectionTitle}>{t("analytics.advertiserTitle", "Advertiser Performance")}</h2>
              <p className={styles.sectionSub}>
                {t(
                  "analytics.advertiserSub",
                  "Your personal campaign spend, delivered human views, click-through rate, and CPI benchmark."
                )}
              </p>
            </div>
          </div>

          <div className={styles.kpiGrid4}>
            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <Megaphone size={13} />
                <span>{t("analytics.campaigns", "Campaigns")}</span>
              </span>
              <strong className={styles.kpiValue}>
                {formatUiTemplate(t("analytics.activeCount", "{count} active"), {
                  count: advertiser.activeCampaignsCount.toLocaleString(),
                })}
              </strong>
              <span className={styles.kpiSub}>
                {formatUiTemplate(t("analytics.totalCreated", "{count} total campaigns created"), {
                  count: advertiser.totalCampaignsCount.toLocaleString(),
                })}
              </span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <TrendingUp size={13} />
                <span>{t("analytics.spend", "Spend")} ({range})</span>
              </span>
              <strong className={styles.kpiValue}>
                {formatMoney(advertiser.totalSpendInPeriodNgn)}
              </strong>
              <span className={styles.kpiSub}>
                {formatUiTemplate(t("analytics.allTimeSpend", "All-time spend: {amount}"), {
                  amount: formatMoney(advertiser.totalSpendAllTimeNgn),
                })}
              </span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <Activity size={13} />
                <span>{t("analytics.viewsDelivered", "Views Delivered")}</span>
              </span>
              <strong className={styles.kpiValue}>
                {advertiser.totalViews.toLocaleString()}
              </strong>
              <span className={styles.kpiSub}>{t("analytics.verifiedImpressions", "Verified human impressions")}</span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>
                <MousePointerClick size={13} />
                <span>{t("analytics.ctaEngagement", "CTA Engagement")}</span>
              </span>
              <strong className={styles.kpiValue}>{advertiser.ctrPct.toFixed(2)}% CTR</strong>
              <span className={styles.kpiSub}>
                {formatUiTemplate(t("analytics.ctaRecorded", "{count} CTA clicks recorded"), {
                  count: advertiser.totalCtaClicks.toLocaleString(),
                })}
              </span>
            </div>
          </div>

          {/* Personal Avg CPI vs Platform Average Attention Rate */}
          <div className={styles.benchmarkBarCard}>
            <div className={styles.benchmarkCol}>
              <span className={styles.benchmarkCaption}>{t("analytics.personalAvgCpi", "Personal Avg CPI")}</span>
              <strong className={styles.benchmarkVal}>
                {formatMoney(advertiser.personalAvgCpiNgn)}
              </strong>
            </div>
            <div className={styles.benchmarkCol}>
              <span className={styles.benchmarkCaption}>{t("analytics.platformAvgRate", "Platform Avg Attention Rate")}</span>
              <strong className={styles.benchmarkVal}>
                {formatMoney(advertiser.platformAvgAttentionRateNgn)}
              </strong>
            </div>
            <div className={styles.benchmarkCol}>
              <span className={styles.benchmarkCaption}>{t("analytics.benchmarkVariance", "Benchmark Variance")}</span>
              <strong className={styles.benchmarkVal}>
                {advertiser.cpiBenchmarkDeltaPct >= 0 ? "+" : ""}
                {advertiser.cpiBenchmarkDeltaPct.toFixed(2)}% {t("analytics.vsPlatformAvg", "vs platform avg")}
              </strong>
            </div>
          </div>

          <div className={styles.chartStack}>
            <ClientAnalyticsChart
              series={advertiser.spendSeries}
              range={range}
              onSelectRange={onSelectRange}
              userCountry={userCountry}
              loading={loadingPersonal}
              eyebrow={t("analytics.spendTrend", "Personal Campaign Spend")}
            />

            <ClientAnalyticsChart
              series={advertiser.viewsSeries}
              range={range}
              onSelectRange={onSelectRange}
              userCountry={userCountry}
              loading={loadingPersonal}
              eyebrow={t("analytics.viewsTrend", "Personal Views Delivered")}
            />
          </div>
        </motion.section>
      )}
    </div>
  );
}
