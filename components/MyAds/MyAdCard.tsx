"use client";

import React from "react";
import { motion } from "framer-motion";
import { Info, AlertTriangle, BarChart2, Ban, Clock } from "lucide-react";
import { formatCurrency, NGN_AD_RATES } from "@/lib/utils/currency";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import { buildCampaignPerformanceReport } from "@/lib/ads/campaignReport";
import { buildAdCreditAchievementSummary } from "@/lib/ads/adCredits";
import { buildGeoDistributionSummary } from "@/lib/ads/geoDistribution";
import { BOOKMARK_EXPLANATION_TEXT } from "@/lib/bookmarks/messageValidation";
import {
  Ad,
  AnalyticsSeriesPoint,
  BookmarkRestrictionInfo,
  parseTargetingList,
  formatAgeRange,
  parseMyAdPollBreakdown,
} from "./types";
import {
  formatAdTimestamp,
  getCampaignDaysInfo,
  getDeletionCountdown,
  getAdminCustomNote,
  parseApprovedCountdown,
  getAdSeenCount,
  getAdMutualSeenCount,
  getAdMutualTargetCount,
  getAdTotalSeenCount,
  getAdTotalTargetCount,
  getTotalAdClicks,
  getCampaignSpend,
  getCampaignEffectiveCpc,
  resolveAdBookmarkModerationBanner,
} from "./adUtils";
import {
  MODERATION_BOOST_FREEZE_THRESHOLD,
  isBoostFrozenByReports,
} from "@/lib/ads/moderationConstants";
import MultimediaCarousel from "./MultimediaCarousel";
import AdPerformanceChart from "./AdPerformanceChart";
import CampaignSpecsDrawer from "./CampaignSpecsDrawer";
import MyAdCardFooter from "./MyAdCardFooter";
import AiContentTag from "@/components/ui/AiContentTag";
import styles from "./MyAdCard.module.css";

export { getCampaignDaysInfo };

interface MyAdCardProps {
  ad: Ad;
  status: "review" | "active";
  reportsCount: number;
  hasEscalatedReport?: boolean;
  dismissalsCount: number;
  advertiserBlockCount: number;
  bookmarkRestriction?: BookmarkRestrictionInfo | null;
  analyticsSeries?: AnalyticsSeriesPoint[];
  isSpecsOpen: boolean;
  onToggleSpecs: () => void;
  onOpenBooster: (ad: Ad) => void;
  onOpenDeliveryControl?: (ad: Ad) => void;
  onOpenRating: (adId: string) => void;
  onTogglePause: (adId: string, currentPausedState: boolean, adminStatement?: string | null) => void;
  onShare: (adId: string) => void;
  onEdit: (adId: string) => void;
  onCancel: (adId: string) => void;
  onExportCsv: (ad: Ad) => void;
  onShowNotice: (title: string, message: string, adId?: string) => void;
  onPublish?: (ad: Ad) => void;
  onOpenBookmarkReminder?: (ad: Ad) => void;
  actionLoading?: boolean;
  userCountry?: string | null;
  ratedAdIds: Set<string>;
  timeNow: number;
}

function MyAdCard({
  ad,
  status,
  reportsCount,
  hasEscalatedReport = false,
  dismissalsCount,
  advertiserBlockCount,
  bookmarkRestriction,
  analyticsSeries,
  isSpecsOpen,
  onToggleSpecs,
  onOpenBooster,
  onOpenDeliveryControl,
  onOpenRating,
  onTogglePause,
  onShare,
  onEdit,
  onCancel,
  onExportCsv,
  onShowNotice,
  onPublish,
  onOpenBookmarkReminder,
  actionLoading = false,
  userCountry = null,
  ratedAdIds,
  timeNow,
}: MyAdCardProps) {
  const pricingCountry = userCountry || null;
  const rawMediaString = ad.ad_media || ad.ad_media_url || (ad as any).image_url || (ad as any).media_url || "";
  const isVideoMedia = ad.ad_media_type === "video" || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(rawMediaString);
  const mediaType = isVideoMedia ? "video" : "image";

  const actionButtons = ["action_phone", "action_whatsapp", "action_email", "action_website"].filter(
    (key) => isCtaButtonAllowedForCategory(ad.ad_type, key.replace("action_", "")) && ad[key as keyof Ad]
  ) as string[];

  const daysInfo = getCampaignDaysInfo(ad, timeNow);

  const { isApproved, isApprovedExpired, approvedCountdownText } = parseApprovedCountdown(ad.admin_statement, timeNow);
  const isRejected = !!(ad.admin_statement && ad.admin_statement.startsWith("REJECTED:"));
  const rejectionFeedback = isRejected ? ad.admin_statement?.replace("REJECTED:", "").trim() : null;
  const adminCustomNote = getAdminCustomNote(ad.admin_statement);
  const bookmarkModBanner = resolveAdBookmarkModerationBanner(ad, bookmarkRestriction, timeNow);

  const seenCount = getAdSeenCount(ad);
  const mutualSeenCount = getAdMutualSeenCount(ad);
  const mutualTargetCount = getAdMutualTargetCount(ad);
  const totalSeenCount = getAdTotalSeenCount(ad);
  const totalTargetCount = getAdTotalTargetCount(ad);
  const hasMutualAudience = mutualTargetCount > 0 || mutualSeenCount > 0;
  const phoneClicks = ad.clicks_phone ?? 0;
  const whatsappClicks = ad.clicks_whatsapp ?? 0;
  const websiteClicks = ad.clicks_website ?? 0;
  const shareClicks = ad.clicks_share ?? 0;
  const emailClicks = ad.clicks_email ?? 0;
  const productCtaClicks = ad.clicks_product_cta ?? 0;
  const iosClicks = ad.clicks_ios ?? 0;
  const androidClicks = ad.clicks_android ?? 0;
  const watchNowClicks = ad.clicks_watch_now ?? 0;
  const readMoreClicks = ad.clicks_read_more ?? 0;
  const pollClicks = ad.clicks_poll ?? 0;
  const pollBreakdown = parseMyAdPollBreakdown(ad);
  const clicksCount = getTotalAdClicks(ad);
  const ctr = totalSeenCount > 0 ? ((clicksCount / totalSeenCount) * 100).toFixed(1) : "0.0";
  const totalSpend = getCampaignSpend(ad);
  const effectiveCpc = getCampaignEffectiveCpc(ad);

  const industryList = parseTargetingList(ad.industry);
  const interestList = parseTargetingList(ad.interest);
  const lifestyleList = parseTargetingList(ad.lifestyle);
  const behaviorList = parseTargetingList(ad.behavior);
  const personalityList = parseTargetingList(ad.personality);
  const employmentList = parseTargetingList(ad.employment_status);
  const ageRangeText = formatAgeRange(ad.age_range);
  const geoText =
    [ad.province, ad.state, ad.country].filter(Boolean).join(" • ") || (ad.country ? ad.country : "Global");
  const geoSummaryPill = React.useMemo(() => {
    const clickOnlySort =
      !ad.geo_views || Object.values(ad.geo_views).every((v) => !Number(v));
    const s = buildGeoDistributionSummary(
      ad.geo_views,
      ad.geo_clicks,
      undefined,
      undefined,
      clickOnlySort ? "clicks" : "views"
    );
    if (s.countries.length === 0) return null;
    const isClicksOnly = s.totalLocatedViews === 0 && s.totalLocatedClicks > 0;
    const topTwo = s.countries
      .slice(0, 2)
      .map((c) => (isClicksOnly ? `${c.code} ${c.clickSharePct}% clk` : `${c.code} ${c.viewSharePct}%`))
      .join(" · ");
    return `Geo: ${topTwo}${s.countries.length > 2 ? ` +${s.countries.length - 2}` : ""}`;
  }, [ad.geo_views, ad.geo_clicks]);
  const totalCategoriesCount =
    industryList.length +
    interestList.length +
    lifestyleList.length +
    behaviorList.length +
    personalityList.length +
    employmentList.length;

  const targetImpressions = Math.max(0, Number(ad.impressions ?? 0));
  const remainingImpressions = targetImpressions > 0 ? Math.max(0, targetImpressions - seenCount) : 0;
  const deliveryPercent =
    targetImpressions > 0 ? Math.min(100, Math.round((seenCount / targetImpressions) * 100)) : 0;
  const mutualDeliveryPercent =
    mutualTargetCount > 0 ? Math.min(100, Math.round((mutualSeenCount / mutualTargetCount) * 100)) : 0;

  const isAdCreditCampaign = Boolean(ad.is_ad_credit_campaign || ad.unmonetized_only);
  const creditStartMs = Date.parse(String(ad.approved_at || ad.created_at || "")) || 0;
  const creditEndMs =
    Date.parse(String(ad.scheduled_end_at || "")) ||
    (creditStartMs > 0 ? creditStartMs + Math.max(1, Number(ad.campaign_days || 1)) * 86_400_000 : 0);
  const isCreditExpired = isAdCreditCampaign && creditEndMs > 0 && timeNow >= creditEndMs;
  const isCompleted =
    !!ad.completed_at ||
    isCreditExpired ||
    (targetImpressions > 0 && seenCount >= targetImpressions);
  const perfReport = isCompleted ? buildCampaignPerformanceReport(ad) : null;
  const creditSummary =
    isCompleted && isAdCreditCampaign
      ? buildAdCreditAchievementSummary(ad, { nowMs: timeNow })
      : null;
  const deletionCountdown = ad.completed_at ? getDeletionCountdown(ad.completed_at, timeNow) : null;
  if (isCompleted && ad.completed_at && deletionCountdown === null) {
    return null;
  }

  const hasValidMedia =
    !!rawMediaString &&
    rawMediaString.trim() !== "" &&
    rawMediaString.toLowerCase() !== "text" &&
    rawMediaString.toLowerCase() !== "null";

  const boostedAmount = Number((ad as any).boosted_amount || 0);
  const boostedAt = (ad as any).boosted_at as string | undefined;
  const isBoosted = Boolean((ad as any).is_boosted || boostedAmount > 0 || boostedAt);
  const categoryFloorNgn = NGN_AD_RATES[(ad.ad_type || "individual").toLowerCase()] ?? NGN_AD_RATES.individual ?? 35;
  const isBiddedOrBoosted = isBoosted || !!ad.is_bidded || Number(ad.cost_per_impression || categoryFloorNgn) > categoryFloorNgn;
  const fraudInterceptedCount = Math.max(0, Number(ad.fraud_intercepted_count ?? 0));

  return (
    <motion.div
      key={ad.id}
      initial={false}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className={styles.card}
    >
      <div className={styles.rowBody}>
        <div className={styles.mediaCol}>
          <MultimediaCarousel rawMedia={rawMediaString} adMediaType={ad.ad_media_type} />
        </div>

        <div className={styles.mainInfoCol}>
          <div className={styles.tagsRow}>
            <span className={`${styles.tagPill} ${styles.tagPillMediaType}`}>
              {hasValidMedia ? (mediaType === "video" ? "Video" : "Image") : "Text"}
            </span>

            {status === "active" ? (
              ad.is_paused ? (
                <span className={`${styles.tagPill} ${styles.tagPillReview}`}>
                  {daysInfo.isOverduePaused && daysInfo.overdueDays
                    ? `Paused (Overdue +${daysInfo.overdueDays}d)`
                    : "Paused"}
                </span>
              ) : isCompleted ? (
                <span className={`${styles.tagPill} ${styles.tagPillReview}`}>Completed</span>
              ) : daysInfo.isRollover ? (
                <span className={`${styles.tagPill} ${styles.tagPillApproved}`}>
                  Rollover (+{daysInfo.rolloverDays}d)
                </span>
              ) : (
                <span className={`${styles.tagPill} ${styles.tagPillActive}`}>
                  Live
                </span>
              )
            ) : isApproved ? (
              <span className={`${styles.tagPill} ${styles.tagPillApproved}`}>
                Approved{approvedCountdownText ? ` • ${approvedCountdownText}` : ""}
              </span>
            ) : isRejected ? (
              <span className={`${styles.tagPill} ${styles.tagPillRejected}`}>Rejected</span>
            ) : (
              <span className={`${styles.tagPill} ${styles.tagPillReview}`}>Pending review</span>
            )}

            {isBiddedOrBoosted && (
              <span
                className={`${styles.tagPill} ${styles.tagPillBidded}`}
                title="Boosted Priority Ad: Higher priority guarantees top placement in feeds."
              >
                {isBoosted ? (
                  <>
                    Boosted •{" "}
                    {formatCurrency(boostedAmount > 0 ? boostedAmount : ad.cost_per_impression, pricingCountry, { convertFromNgn: true })}
                    {boostedAt ? ` • ${formatAdTimestamp(boostedAt)}` : ""}
                  </>
                ) : (
                  <>
                    {ad.is_bidded ? "Priority" : "Boosted"} •{" "}
                    {formatCurrency(ad.cost_per_impression, pricingCountry, { convertFromNgn: true })}/attention
                  </>
                )}
              </span>
            )}

            {ad.display_mutual_button && (
              <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>Mutual+</span>
            )}

            {pollBreakdown && (
              <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>Poll</span>
            )}

            {(ad.is_ai_content || (ad as any).isAiContent) && (
              <AiContentTag />
            )}

            {isAdCreditCampaign && (
              <span className={`${styles.tagPill} ${styles.tagPillApproved}`}>
                Ad Credit · Unmonetized
              </span>
            )}
          </div>

          <p className={styles.adDescription}>{ad.ad_content}</p>

          {isRejected && rejectionFeedback && (
            <div className={styles.statusReasonBanner}>
              <AlertTriangle size={15} className={`${styles.statusReasonIcon} ${styles.statusReasonIconDanger}`} />
              <div>
                <strong className={styles.statusReasonLabel}>Reason: </strong>
                <span className={styles.statusReasonText}>{rejectionFeedback}</span>
              </div>
            </div>
          )}

          {adminCustomNote && (
            <div className={styles.statusReasonBanner}>
              <Info size={15} className={`${styles.statusReasonIcon} ${styles.statusReasonIconInfo}`} />
              <div>
                <strong className={styles.statusReasonLabel}>Admin Note: </strong>
                <span className={styles.statusReasonText}>{adminCustomNote}</span>
              </div>
            </div>
          )}

          {bookmarkModBanner && (
            <div
              className={`${styles.bookmarkModerationBanner} ${
                bookmarkModBanner.severity === "danger"
                  ? styles.bookmarkModerationBannerDanger
                  : styles.bookmarkModerationBannerWarning
              }`}
              role="status"
            >
              <div className={styles.bookmarkModerationHeader}>
                <span className={styles.bookmarkModerationTitleWrap}>
                  {bookmarkModBanner.severity === "danger" ? (
                    <Ban size={15} className={styles.statusReasonIcon} />
                  ) : (
                    <Clock size={15} className={styles.statusReasonIcon} />
                  )}
                  <strong className={styles.statusReasonLabel}>{bookmarkModBanner.title}</strong>
                </span>
                <span className={styles.bookmarkModerationBadge}>
                  {bookmarkModBanner.banTypeLabel}
                </span>
              </div>
              {(bookmarkModBanner.durationLabel ||
                bookmarkModBanner.remainingLabel ||
                bookmarkModBanner.untilLabel) && (
                <div className={styles.bookmarkModerationMeta}>
                  {bookmarkModBanner.durationLabel && (
                    <span>Duration: {bookmarkModBanner.durationLabel}</span>
                  )}
                  {bookmarkModBanner.remainingLabel && (
                    <span>Time left: {bookmarkModBanner.remainingLabel}</span>
                  )}
                  {bookmarkModBanner.untilLabel && (
                    <span>Until: {bookmarkModBanner.untilLabel}</span>
                  )}
                </div>
              )}
              <div className={styles.bookmarkModerationReason}>
                <strong>Reason: </strong>
                <span>{bookmarkModBanner.reason}</span>
              </div>
            </div>
          )}

          <div className={styles.targetTagsRow}>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>{geoText}</span>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>
              {ad.gender
                ? ad.gender.toLowerCase() === "both"
                  ? "All Genders"
                  : ad.gender.charAt(0).toUpperCase() + ad.gender.slice(1)
                : "All Genders"}{" "}
              • {ageRangeText}
            </span>
            <button
              type="button"
              onClick={onToggleSpecs}
              className={`${styles.tagPill} ${styles.tagPillInteractive}`}
              title="Click to inspect full audience targeting matrix"
            >
              {totalCategoriesCount > 0 ? `${totalCategoriesCount} Segments` : "Broad Delivery"}
            </button>
            <button
              type="button"
              onClick={onToggleSpecs}
              className={`${styles.tagPill} ${styles.tagPillInteractive}`}
              title="Click to view viewer and click location distribution"
            >
              {geoSummaryPill || "Locations"}
            </button>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>
              {ad.user_frequency_cap || 1}× / Viewer / Day
            </span>
            <span className={styles.tagPill}>
              {status === "active" && !isCompleted
                ? ad.is_paused && daysInfo.isOverduePaused && daysInfo.overdueDays
                  ? `Paused (+${daysInfo.overdueDays}d overdue)`
                  : daysInfo.isRollover
                  ? `Rollover (+${daysInfo.rolloverDays}d)`
                  : `${daysInfo.remaining} ${daysInfo.remaining === 1 ? "day" : "days"} remaining`
                : `${daysInfo.scheduled} ${daysInfo.scheduled === 1 ? "day" : "days"}`}
            </span>
          </div>

          <div className={styles.deliveryProgressWrapper}>
            <div className={styles.deliveryProgressRow}>
              <span className={styles.deliveryLabel}>
                {hasMutualAudience ? "Paid Delivery" : "Delivery Progress"} • <strong>{deliveryPercent}%</strong>
              </span>
              <span className={styles.deliveryCountText}>
                {seenCount.toLocaleString()} / {targetImpressions.toLocaleString()} {hasMutualAudience ? "paid" : "attentions"}
                {remainingImpressions > 0 ? ` (${remainingImpressions.toLocaleString()} left)` : ""}
              </span>
            </div>
            <div className={styles.deliveryProgressTrack}>
              <motion.div
                className={styles.deliveryProgressFill}
                initial={false}
                animate={{ width: `${deliveryPercent}%` }}
                transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>

            {hasMutualAudience && (
              <>
                <div className={`${styles.deliveryProgressRow} ${styles.mutualProgressRow}`}>
                  <span className={styles.deliveryLabel}>
                    Mutuals Seen{mutualTargetCount > 0 ? <> • <strong>{mutualDeliveryPercent}%</strong></> : null}
                  </span>
                  <span className={styles.deliveryCountText}>
                    {mutualSeenCount.toLocaleString()}
                    {mutualTargetCount > 0 ? ` / ${mutualTargetCount.toLocaleString()}` : ""} mutuals active
                  </span>
                </div>
                <div className={styles.deliveryProgressTrack}>
                  <motion.div
                    className={styles.mutualProgressFill}
                    initial={false}
                    animate={{ width: `${mutualDeliveryPercent}%` }}
                    transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
                  />
                </div>
                <div className={styles.totalReachSummaryRow}>
                  <span>
                    Total Reach: <strong>{totalSeenCount.toLocaleString()} / {totalTargetCount.toLocaleString()}</strong>
                  </span>
                  <span className={styles.totalReachNote}>
                    Completes at {targetImpressions.toLocaleString()} paid
                  </span>
                </div>
              </>
            )}
          </div>

          {status === "active" && isCompleted && creditSummary && (
            <div
              className={`${styles.perfReportCard} ${
                creditSummary.performanceTier === "Outstanding" || creditSummary.performanceTier === "Strong"
                  ? styles.perfReportSuccess
                  : creditSummary.performanceTier === "Low"
                  ? styles.perfReportUnsuccessful
                  : ""
              }`}
            >
              <div className={styles.perfReportHeader}>
                <span className={styles.perfReportTitle}>
                  Ad Credit Achievement Summary • {creditSummary.deliveryPercent}%
                </span>
                <span
                  className={`${styles.perfRatingPill} ${
                    creditSummary.performanceTier === "Outstanding"
                      ? styles.perfRatingExcellent
                      : creditSummary.performanceTier === "Strong"
                      ? styles.perfRatingVeryGood
                      : creditSummary.performanceTier === "Moderate"
                      ? styles.perfRatingGood
                      : styles.perfRatingPoor
                  }`}
                >
                  {creditSummary.performanceTier}
                </span>
              </div>
              <p className={styles.perfReportSummary}>
                <strong>{creditSummary.durationLabel}</strong> ·{" "}
                {creditSummary.attentionsDelivered.toLocaleString()} /{" "}
                {creditSummary.attentionsGoal.toLocaleString()} attentions ·{" "}
                {creditSummary.isEstimatedUnique ? "~" : ""}
                {creditSummary.uniquePeopleReached.toLocaleString()} unique unmonetized users
                {creditSummary.avgViewsPerPerson > 0
                  ? ` (avg ${creditSummary.avgViewsPerPerson}x/person)`
                  : ""}{" "}
                · {creditSummary.totalActions.toLocaleString()} actions ({creditSummary.ctrPercent}%)
                {creditSummary.fraudBlocked > 0
                  ? ` · ${creditSummary.fraudBlocked.toLocaleString()} blocked`
                  : ""}
              </p>
              <p className={styles.perfReportSummary}>{creditSummary.headline}.</p>
              {creditSummary.actionHighlights.length > 0 && (
                <div className={styles.perfReportCtaList}>
                  {creditSummary.actionHighlights.map((h) => (
                    <span key={h.key} className={styles.perfReportCtaChip}>
                      {h.count.toLocaleString()} {h.label}
                    </span>
                  ))}
                </div>
              )}
              <p className={styles.perfReportAdvice}>{creditSummary.adviceMessage}</p>
            </div>
          )}

          {status === "active" && isCompleted && !creditSummary && perfReport && (
            <div
              className={`${styles.perfReportCard} ${
                perfReport.isSuccessful
                  ? styles.perfReportSuccess
                  : perfReport.isUnsuccessful
                  ? styles.perfReportUnsuccessful
                  : ""
              }`}
            >
              <div className={styles.perfReportHeader}>
                <span className={styles.perfReportTitle}>
                  Campaign Performance Report • {perfReport.successPercentage}%
                </span>
                <span
                  className={`${styles.perfRatingPill} ${
                    perfReport.rating === "Excellent"
                      ? styles.perfRatingExcellent
                      : perfReport.rating === "Very Good"
                      ? styles.perfRatingVeryGood
                      : perfReport.rating === "Good"
                      ? styles.perfRatingGood
                      : styles.perfRatingPoor
                  }`}
                >
                  {perfReport.rating}
                </span>
              </div>
              <p className={styles.perfReportSummary}>{perfReport.summaryText}</p>
              {perfReport.ctaBreakdown.length > 0 && (
                <div className={styles.perfReportCtaList}>
                  {perfReport.ctaBreakdown.map((cta) => (
                    <span key={cta.key} className={styles.perfReportCtaChip}>
                      {cta.clicks.toLocaleString()} {cta.label}
                    </span>
                  ))}
                </div>
              )}
              {perfReport.adviceText && (
                <p className={styles.perfReportAdvice}>{perfReport.adviceText}</p>
              )}
            </div>
          )}

          <div className={styles.clickBreakdownBox}>
            <span className={styles.clickBreakdownTitle}>Detailed Click Type Breakdown</span>
            <div className={styles.ctaClickRow}>
              {(isCtaButtonAllowedForCategory(ad.ad_type, "phone") || phoneClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Phone: <strong>{phoneClicks.toLocaleString()}</strong>
                </span>
              )}
              {(isCtaButtonAllowedForCategory(ad.ad_type, "whatsapp") || whatsappClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  WhatsApp: <strong>{whatsappClicks.toLocaleString()}</strong>
                </span>
              )}
              {(isCtaButtonAllowedForCategory(ad.ad_type, "website") || websiteClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Website: <strong>{websiteClicks.toLocaleString()}</strong>
                </span>
              )}
              <span className={styles.ctaClickItem}>
                Share: <strong>{shareClicks.toLocaleString()}</strong>
              </span>
              {(isCtaButtonAllowedForCategory(ad.ad_type, "email") || emailClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Email: <strong>{emailClicks.toLocaleString()}</strong>
                </span>
              )}
              {(Boolean((ad as any).product_cta_link) || productCtaClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Product CTA: <strong>{productCtaClicks.toLocaleString()}</strong>
                </span>
              )}
              {(Boolean(ad.action_ios) || iosClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  iOS App: <strong>{iosClicks.toLocaleString()}</strong>
                </span>
              )}
              {(Boolean(ad.action_android) || androidClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Android App: <strong>{androidClicks.toLocaleString()}</strong>
                </span>
              )}
              {(Boolean(ad.action_watch_now) || watchNowClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Watch Now: <strong>{watchNowClicks.toLocaleString()}</strong>
                </span>
              )}
              {((ad.ad_content || "").length > 180 || readMoreClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Read More: <strong>{readMoreClicks.toLocaleString()}</strong>
                </span>
              )}
              {(pollBreakdown !== null || pollClicks > 0) && (
                <span className={styles.ctaClickItem}>
                  Poll Votes: <strong>{Math.max(pollClicks, pollBreakdown?.totalVotes ?? 0).toLocaleString()}</strong>
                </span>
              )}
            </div>
          </div>

          {pollBreakdown && (
            <div className={styles.pollResultsBox}>
              <div className={styles.pollResultsHeader}>
                <span className={styles.pollResultsTitle}>
                  <BarChart2 size={13} /> Poll Results
                </span>
                <span className={styles.pollResultsTotalBadge}>
                  {pollBreakdown.totalVotes.toLocaleString()}{" "}
                  {pollBreakdown.totalVotes === 1 ? "vote" : "votes"}
                </span>
              </div>
              <p className={styles.pollResultsQuestion}>{pollBreakdown.question}</p>
              <div className={styles.pollResultsList}>
                {pollBreakdown.options.map((opt, idx) => (
                  <div key={`myad-poll-${ad.id}-${idx}`} className={styles.pollResultsRow}>
                    <svg
                      className={styles.pollResultsFillSvg}
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <rect
                        x={0}
                        y={0}
                        width={Math.max(0, Math.min(100, opt.percent))}
                        height={100}
                        className={styles.pollResultsFillRect}
                      />
                    </svg>
                    <div className={styles.pollResultsRowContent}>
                      <span className={styles.pollResultsOptionLabel}>{opt.label}</span>
                      <span className={styles.pollResultsStat}>
                        {opt.count.toLocaleString()} ({opt.percent}%)
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className={styles.metricsCol}>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Views Delivered</span>
            <span className={styles.metricVal}>{totalSeenCount.toLocaleString()}</span>
            {hasMutualAudience && (
              <span className={styles.metricSubValBlock}>
                {seenCount.toLocaleString()} paid + {mutualSeenCount.toLocaleString()} mutual
              </span>
            )}
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Clicks / CTR</span>
            <span className={styles.metricVal}>
              {clicksCount} <span className={styles.metricSubVal}>({ctr}%)</span>
            </span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Mutual Adds</span>
            <span className={styles.metricVal}>{(ad.mutual_adds_count ?? 0).toLocaleString()}</span>
          </div>
          <div className={styles.metricCell} title={BOOKMARK_EXPLANATION_TEXT}>
            <span className={styles.metricTitle}>Bookmarked</span>
            <span className={styles.metricVal}>
              {ad.allow_bookmark === false ? "Off" : (ad.bookmark_count ?? 0).toLocaleString()}
            </span>
            {ad.allow_bookmark !== false && (
              <span className={styles.metricSubValBlock} data-testid="ad-pin-count">
                {Math.max(0, Number(ad.pin_count ?? 0)).toLocaleString()} pinned
              </span>
            )}
            <span className={styles.metricSubValBlock}>
              {ad.allow_bookmark === false
                ? "Bookmarks disabled on this ad"
                : BOOKMARK_EXPLANATION_TEXT}
            </span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Total Spend</span>
            <span className={styles.metricVal}>
              {ad.is_admin_post
                ? `${formatCurrency(0, pricingCountry, { convertFromNgn: true })} (Platform)`
                : formatCurrency(totalSpend, pricingCountry, { convertFromNgn: true })}
            </span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Eff. CPC</span>
            <span className={styles.metricVal}>
              {effectiveCpc !== null ? formatCurrency(effectiveCpc, pricingCountry, { convertFromNgn: true }) : "—"}
            </span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Safety Status</span>
            {isBoostFrozenByReports(reportsCount, hasEscalatedReport) ? (
              <span className={`${styles.metricVal} ${styles.metricValRed}`}>
                {hasEscalatedReport
                  ? "Hold Active"
                  : `${reportsCount} Flags (Frozen)`}
              </span>
            ) : reportsCount > 0 ? (
              <span
                className={`${styles.metricVal} ${styles.metricValAmber}`}
                title={`Pending viewer reports below boost freeze threshold (${MODERATION_BOOST_FREEZE_THRESHOLD}).`}
              >
                {reportsCount}/{MODERATION_BOOST_FREEZE_THRESHOLD} Pending
              </span>
            ) : advertiserBlockCount > 0 ? (
              <span className={`${styles.metricVal} ${styles.metricValAmber}`}>
                {advertiserBlockCount} {advertiserBlockCount === 1 ? "Block" : "Blocks"}
              </span>
            ) : (
              <span className={`${styles.metricVal} ${styles.metricValGreen}`}>Clean</span>
            )}
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Fraud Intercepted</span>
            <span
              className={`${styles.metricVal} ${
                fraudInterceptedCount > 0 ? styles.metricValAmber : styles.metricValGreen
              }`}
              title="Blocked bot clicks and automated earn-farming attempts"
            >
              {fraudInterceptedCount.toLocaleString()}
            </span>
          </div>
        </div>
      </div>

      {(status === "active" || (ad.impression_count || 0) > 0) && (
        <div className={styles.perAdChartSection}>
          <AdPerformanceChart ad={ad} series={analyticsSeries} timeNow={timeNow} />
        </div>
      )}

      <MyAdCardFooter
        ad={ad}
        status={status}
        isCompleted={isCompleted}
        isApproved={isApproved}
        isApprovedExpired={isApprovedExpired}
        isRejected={isRejected}
        deletionCountdown={deletionCountdown}
        actionButtons={actionButtons}
        reportsCount={reportsCount}
        hasEscalatedReport={hasEscalatedReport}
        isSpecsOpen={isSpecsOpen}
        actionLoading={actionLoading}
        ratedAdIds={ratedAdIds}
        onToggleSpecs={onToggleSpecs}
        onOpenBooster={onOpenBooster}
        onOpenDeliveryControl={onOpenDeliveryControl}
        onOpenRating={onOpenRating}
        onTogglePause={onTogglePause}
        onShare={onShare}
        onEdit={onEdit}
        onCancel={onCancel}
        onExportCsv={onExportCsv}
        onShowNotice={onShowNotice}
        onPublish={onPublish}
        onOpenBookmarkReminder={ad.allow_bookmark !== false ? onOpenBookmarkReminder : undefined}
        onContinue={(targetAd) =>
          onPublish && onPublish({ ...targetAd, __continueCampaign: true } as Ad)
        }
        isUnsuccessful={!!perfReport?.isUnsuccessful}
      />

      <CampaignSpecsDrawer
        ad={ad}
        userCountry={pricingCountry}
        isOpen={isSpecsOpen}
        reportsCount={reportsCount}
        hasEscalatedReport={hasEscalatedReport}
        dismissalsCount={dismissalsCount}
        advertiserBlockCount={advertiserBlockCount}
        daysInfo={daysInfo}
      />
    </motion.div>
  );
}

export default React.memo(MyAdCard);
