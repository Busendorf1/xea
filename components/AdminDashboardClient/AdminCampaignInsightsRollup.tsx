"use client";

import React from "react";
import type { CampaignInsightsRollup } from "@/lib/ads/campaignInsightsRollup";
import insightStyles from "./AdminCampaignInsights.module.css";

interface AdminCampaignInsightsRollupProps {
  rollup: CampaignInsightsRollup | null;
  totalCount?: number;
}

export default function AdminCampaignInsightsRollup({
  rollup,
  totalCount,
}: AdminCampaignInsightsRollupProps) {
  if (!rollup || rollup.sampleSize === 0) return null;

  const { totals, byCategory, byCountry, byCta } = rollup;
  const isTruncatedSample = typeof totalCount === "number" && totalCount > rollup.sampleSize;
  const totalInquiryReplies =
    totals.inquiryBought + totals.inquiryTalking + totals.inquiryNotYet;

  return (
    <section className={insightStyles.rollupWrapper} aria-label="Campaign insights summary">
      <div className={insightStyles.kpiStrip}>
        <div
          className={insightStyles.kpiCard}
          title={
            isTruncatedSample
              ? `Rollup computed from the latest ${rollup.sampleSize.toLocaleString()} of ${totalCount!.toLocaleString()} records`
              : undefined
          }
        >
          <span className={insightStyles.kpiLabel}>
            {isTruncatedSample ? "Latest Sample" : "Sample"}
          </span>
          <span className={insightStyles.kpiValue}>
            {isTruncatedSample
              ? `${totals.campaigns.toLocaleString()} / ${totalCount!.toLocaleString()}`
              : totals.campaigns.toLocaleString()}
          </span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Avg Completion</span>
          <span className={insightStyles.kpiValue}>{totals.avgSuccessPct}%</span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Avg CTR</span>
          <span className={insightStyles.kpiValue}>{totals.avgCtrPct}%</span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Bookmarks</span>
          <span className={insightStyles.kpiValue}>{totals.totalBookmarks.toLocaleString()}</span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Pinned</span>
          <span className={insightStyles.kpiValue}>{totals.totalPins.toLocaleString()}</span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Pitch Requests</span>
          <span className={insightStyles.kpiValue}>
            {totals.totalPitchRequests.toLocaleString()}
          </span>
        </div>
        <div className={insightStyles.kpiCard}>
          <span className={insightStyles.kpiLabel}>Blocked</span>
          <span className={insightStyles.kpiValue}>
            {totals.totalFraudIntercepted.toLocaleString()}
          </span>
        </div>
        {totalInquiryReplies > 0 && (
          <div className={insightStyles.kpiCard} title="Bought or booked / Talking / Not yet">
            <span className={insightStyles.kpiLabel}>Replies (B/T/N)</span>
            <span className={insightStyles.kpiValue}>
              {totals.inquiryBought}/{totals.inquiryTalking}/{totals.inquiryNotYet}
            </span>
          </div>
        )}
      </div>

      <div className={insightStyles.rollupGrid}>
        <div className={insightStyles.rollupPanel}>
          <div className={insightStyles.rollupPanelTitle}>By Category</div>
          {byCategory.length === 0 ? (
            <div className={insightStyles.rollupEmpty}>No category data</div>
          ) : (
            <div className={insightStyles.rollupList}>
              {byCategory.map((item) => (
                <div key={item.key} className={insightStyles.rollupRow}>
                  <span className={insightStyles.rollupRowLabel}>{item.label}</span>
                  <span className={insightStyles.rollupRowMeta}>
                    {item.campaigns} {item.campaigns === 1 ? "ad" : "ads"} · {item.avgSuccessPct}% · {item.bookmarks} {item.bookmarks === 1 ? "save" : "saves"} · {item.pins} pinned
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className={insightStyles.rollupPanel}>
          <div className={insightStyles.rollupPanelTitle}>By Country</div>
          {byCountry.length === 0 ? (
            <div className={insightStyles.rollupEmpty}>No country data</div>
          ) : (
            <div className={insightStyles.rollupList}>
              {byCountry.map((item) => (
                <div key={item.key} className={insightStyles.rollupRow}>
                  <span className={insightStyles.rollupRowLabel}>{item.label}</span>
                  <span className={insightStyles.rollupRowMeta}>
                    {item.campaigns} {item.campaigns === 1 ? "ad" : "ads"} · {item.avgSuccessPct}% · {item.totalClicks.toLocaleString()} {item.totalClicks === 1 ? "click" : "clicks"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className={insightStyles.rollupPanel}>
          <div className={insightStyles.rollupPanelTitle}>By CTA Channel</div>
          {byCta.length === 0 ? (
            <div className={insightStyles.rollupEmpty}>No CTA activity recorded</div>
          ) : (
            <div className={insightStyles.rollupList}>
              {byCta.map((item) => (
                <div key={item.key} className={insightStyles.rollupRow}>
                  <span className={insightStyles.rollupRowLabel}>{item.label}</span>
                  <span className={insightStyles.rollupRowMeta}>
                    {item.clicks.toLocaleString()} {item.clicks === 1 ? "click" : "clicks"} · {item.campaigns} {item.campaigns === 1 ? "ad" : "ads"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
