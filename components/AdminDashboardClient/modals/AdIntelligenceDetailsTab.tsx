"use client";

import React from "react";
import { Globe, ExternalLink, RefreshCw, ArrowRight } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminAdIntelligenceModal.module.css";
import { AdminAdMediaBox } from "../AdminAdMediaBox";
import { AdminPollResultsBox } from "../AdminPollResultsBox";
import GeoDistributionCard from "@/components/MyAds/GeoDistributionCard";
import { sanitizeSafeHttpHref } from "@/lib/utils/adShare";
import {
  getAdClickBreakdown,
  getAdPollSummary,
} from "../adminMetricsHelpers";
import type {
  AdAudienceIntelligence,
  AdFinancialSummary,
} from "@/lib/admin/adminMarketMetrics";
import {
  formatDateTimeShort,
  formatDurationCompact,
  formatTargetingList,
} from "./adIntelligenceHelpers";

interface AdIntelligenceDetailsTabProps {
  adObj: Record<string, unknown>;
  fin: AdFinancialSummary | null;
  audience: AdAudienceIntelligence | null;
  loading: boolean;
  hasAudienceLoaded: boolean;
  platformEarnedOnAd: number | null;
  maskMoney: (v: number | string) => string;
  onSelectUser?: (email: string) => void;
  onInspectAudience: () => void;
}

export function AdIntelligenceDetailsTab({
  adObj,
  fin,
  audience,
  loading,
  hasAudienceLoaded,
  platformEarnedOnAd,
  maskMoney,
  onSelectUser,
  onInspectAudience,
}: AdIntelligenceDetailsTabProps) {
  const clickBreakdown = getAdClickBreakdown(adObj);
  const pollSummary = getAdPollSummary(adObj);
  const targetUrl =
    adObj.action_website ||
    adObj.product_cta_link ||
    adObj.destination_url ||
    adObj.link_url ||
    adObj.target_url ||
    adObj.link ||
    adObj.website;

  const targetingIndustries = formatTargetingList(adObj.industry);
  const targetingInterests = formatTargetingList(adObj.interest);
  const targetingAgeRange =
    Array.isArray(adObj.age_range) && adObj.age_range.length >= 2
      ? `${adObj.age_range[0]}–${adObj.age_range[1]} yrs`
      : null;
  const targetingGender =
    typeof adObj.gender === "string" && adObj.gender.trim() ? adObj.gender.trim() : null;
  const campaignDays = Number(adObj.campaign_days || 0);
  const freqCap = Number(adObj.user_frequency_cap || 0);

  if (!fin && loading) {
    return (
      <div className={styles.emptyStateText}>
        <RefreshCw size={14} className={`spin ${localStyles.inlineSpinIcon}`} />
        Loading campaign details &amp; financials...
      </div>
    );
  }

  const clampedProgress = fin
    ? Math.min(100, Math.max(0, fin.progressPercent))
    : 0;

  return (
    <>
      {/* Creative & Campaign Specs */}
      <div className={styles.edModalSection}>
        <div className={styles.edModalSplit}>
          <div className={styles.edMediaFrame}>
            <AdminAdMediaBox
              adMedia={String(adObj.ad_media || adObj.ad_media_url || "")}
              adMediaType={String(adObj.ad_media_type || "")}
            />
          </div>

          <div className={localStyles.specsColumn}>
            {/* Delivery Progress */}
            {fin && (
              <div>
                <div className={`${styles.edRatioLegend} ${localStyles.ratioLegendSpaced}`}>
                  <span>Delivery Progress</span>
                  <span>
                    <strong>{fin.totalViews.toLocaleString()}</strong> /{" "}
                    {fin.targetImpressions > 0
                      ? fin.targetImpressions.toLocaleString()
                      : "∞"}{" "}
                    views ({fin.progressPercent}%)
                  </span>
                </div>
                <progress
                  className={localStyles.deliveryProgress}
                  value={clampedProgress}
                  max={100}
                  aria-label="Campaign delivery progress"
                />
                <div className={`${styles.edCellSub} ${localStyles.progressCaption}`}>
                  {fin.totalCtaClicks.toLocaleString()} CTA clicks · {fin.ctr.toFixed(2)}%
                  CTR
                </div>
              </div>
            )}

            {/* Clean Key-Value Spec Ledger */}
            <div className={styles.edLedgerList}>
              <div className={styles.edLedgerRow}>
                <span className={styles.edLedgerKey}>Advertiser</span>
                <span className={styles.edLedgerVal}>
                  {fin?.userEmail ? (
                    <button
                      type="button"
                      className={styles.edLinkBtn}
                      onClick={() => onSelectUser?.(fin.userEmail)}
                    >
                      {fin.userEmail}
                    </button>
                  ) : (
                    "—"
                  )}
                </span>
              </div>

              <div className={styles.edLedgerRow}>
                <span className={styles.edLedgerKey}>Geo Targeting</span>
                <span className={styles.edLedgerVal}>
                  {[adObj.province, adObj.state, adObj.country]
                    .filter(Boolean)
                    .join(", ") || "Global"}
                </span>
              </div>

              {(targetingGender || targetingAgeRange) && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Audience Profile</span>
                  <span className={styles.edLedgerVal}>
                    {[targetingGender, targetingAgeRange].filter(Boolean).join(" · ")}
                  </span>
                </div>
              )}

              {(campaignDays > 0 || freqCap > 0) && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Schedule &amp; Cap</span>
                  <span className={styles.edLedgerVal}>
                    {[
                      campaignDays > 0 ? `${campaignDays} days` : null,
                      freqCap > 0 ? `${freqCap}/user cap` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              )}

              {targetingIndustries && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Industries</span>
                  <span className={`${styles.edLedgerVal} ${localStyles.ledgerValWrapped}`}>
                    {targetingIndustries}
                  </span>
                </div>
              )}

              {targetingInterests && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Interests</span>
                  <span className={`${styles.edLedgerVal} ${localStyles.ledgerValWrapped}`}>
                    {targetingInterests}
                  </span>
                </div>
              )}

              <div className={styles.edLedgerRow}>
                <span className={styles.edLedgerKey}>Created</span>
                <span className={styles.edLedgerVal}>
                  {formatDateTimeShort(fin?.createdAt)}
                </span>
              </div>

              {fin?.completedAt && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Concluded</span>
                  <span className={styles.edLedgerVal}>
                    {formatDateTimeShort(fin.completedAt)}
                  </span>
                </div>
              )}

              {fin && fin.mutualAddsCount > 0 && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Mutuals Gained</span>
                  <span className={styles.edLedgerVal}>
                    {fin.mutualAddsCount.toLocaleString()}
                  </span>
                </div>
              )}

              {fin && fin.fraudIntercepted > 0 && (
                <div className={styles.edLedgerRow}>
                  <span className={styles.edLedgerKey}>Fraud Shield</span>
                  <span className={`${styles.edLedgerVal} ${styles.edLedgerValPositive}`}>
                    
                    {fin.fraudIntercepted.toLocaleString()} blocked
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Financial Breakdown */}
      <div className={styles.edModalSection}>
        <p className={styles.edSectionEyebrow}>Campaign Financials</p>
        <div className={`${styles.edModalFinGrid} ${localStyles.finGridSpaced}`}>
          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>Total Budget</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {fin?.isAdminPost ? "₦0 (Free)" : maskMoney(fin?.totalBudget || 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>Spent So Far</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {fin?.isAdminPost ? "₦0" : maskMoney(fin?.consumedSpend || 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>In Circulation</span>
            <span
              className={`${styles.edMetricValue} ${styles.edMetricValueMd} ${styles.edMetricValuePositive}`}
            >
              {fin?.isAdminPost ? "₦0" : maskMoney(fin?.remainingCirculation || 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>Paid to Earners</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {!hasAudienceLoaded && loading
                ? "—"
                : maskMoney(audience?.summary.totalPaidToEarners ?? 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>Est. Platform Margin</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {fin?.isAdminPost
                ? "₦0"
                : platformEarnedOnAd === null && loading
                ? "—"
                : maskMoney(platformEarnedOnAd ?? 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat}>
            <span className={styles.edMetricLabel}>CPI / Bid</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {fin?.isAdminPost ? "₦0" : maskMoney(fin?.costPerImpression || 0)}
            </span>
          </div>

          <div className={styles.edMetricCellFlat} title="users that saved to take action later">
            <span className={styles.edMetricLabel}>Bookmarked</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {adObj.allow_bookmark === false
                ? "Off"
                : (fin?.bookmarkCount ?? Number(adObj.bookmark_count || 0)).toLocaleString()}
            </span>
            <span className={styles.edMetricNote}>users that saved to take action later</span>
          </div>

          <div className={styles.edMetricCellFlat} title="users who pinned this bookmark to the top">
            <span className={styles.edMetricLabel}>Pinned Bookmarks</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {adObj.allow_bookmark === false
                ? "Off"
                : (fin?.pinCount ?? Number(adObj.pin_count || 0)).toLocaleString()}
            </span>
            <span className={styles.edMetricNote}>users who pinned this ad to the top</span>
          </div>
        </div>
      </div>

      {/* Copy, CTA Channels, Poll & Target URL */}
      {(Boolean(adObj.ad_content) ||
        clickBreakdown.length > 0 ||
        Boolean(pollSummary) ||
        Boolean(targetUrl)) && (
        <div className={styles.edModalSection}>
          {Boolean(adObj.ad_content) && (
            <div className={localStyles.detailSubBlock}>
              <p className={styles.edSectionEyebrow}>Ad Copy</p>
              <p className={styles.edModalCopyText}>{String(adObj.ad_content)}</p>
            </div>
          )}

          {clickBreakdown.length > 0 && (
            <div className={localStyles.detailSubBlock}>
              <p className={styles.edSectionEyebrow}>Detailed Click Type Breakdown</p>
              <div className={styles.edChannelList}>
                {clickBreakdown.map((ch) => (
                  <span key={ch.key} className={styles.edChannelTag}>
                    {ch.label}: <strong>{ch.count.toLocaleString()}</strong>
                  </span>
                ))}
              </div>
            </div>
          )}

          {pollSummary && (
            <div className={localStyles.detailSubBlock}>
              <AdminPollResultsBox ad={adObj} />
            </div>
          )}

          {Boolean(targetUrl) && (
            <div>
              <p className={styles.edSectionEyebrow}>Destination URL</p>
              <div className={styles.edUrlRow}>
                <div className={localStyles.urlLinkWrap}>
                  <Globe size={15} className={localStyles.shrinkIcon} />
                  <a
                    href={sanitizeSafeHttpHref(String(targetUrl))}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {String(targetUrl)}
                  </a>
                </div>
                <ExternalLink size={14} className={localStyles.shrinkIcon} />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Viewer & Click Location Distribution */}
      <div className={styles.edModalSection}>
        <GeoDistributionCard
          title="Location Distribution (Viewers & Clicks)"
          geoViews={adObj.geo_views as Record<string, number> | null | undefined}
          geoClicks={adObj.geo_clicks as Record<string, number> | null | undefined}
          geoRegionViews={adObj.geo_region_views as Record<string, number> | null | undefined}
          geoRegionClicks={adObj.geo_region_clicks as Record<string, number> | null | undefined}
          expectedTotalViews={fin?.totalViews}
          expectedTotalClicks={fin?.totalCtaClicks}
          compact
        />
      </div>

      {/* Quick Transition to Audience View */}
      <div className={styles.edAudienceCtaRow}>
        <span className={styles.edCellSub}>
          {audience
            ? `${audience.summary.uniqueViewers.toLocaleString()} people saw this ad · ${audience.summary.uniqueClickers.toLocaleString()} clicked · ${audience.summary.uniqueEarners.toLocaleString()} earned · Avg focus ${formatDurationCompact(audience.summary.avgFocusSecondsPerViewer)}`
            : "Loading audience telemetry..."}
        </span>
        <button
          type="button"
          onClick={onInspectAudience}
          className={styles.edPrimaryBtn}
        >
          <span>Inspect Audience &amp; Earners</span>
          <ArrowRight size={14} />
        </button>
      </div>
    </>
  );
}
