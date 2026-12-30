"use client";

import React from "react";
import dynamic from "next/dynamic";
import { AlertCircle, BarChart2, CheckCircle2, Info, RotateCw } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { getAdCategoryLabel } from "@/lib/utils/currency";
import { computeAdCreditReachSummary, type UserAdCreditRecord } from "@/lib/ads/adCredits";
import { computeAudienceDailyViewSummary } from "@/lib/ads/frequencyCap";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  type ProfileDisplayLike,
} from "@/lib/utils/profileDisplay";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import styles from "./AdStudioRail.module.css";

const AdPreviewCard = dynamic(() => import("../Adreview/page"), { ssr: false });

export type StudioRailTab = "preview" | "summary";

export interface AdStudioRailProps {
  formSelections: AdFormSelections;
  adType: string;
  isAdmin: boolean;
  isBiddingEnabled: boolean;
  userProfile:
    | (ProfileDisplayLike & {
        mutual_count: number;
        mutuals: string[];
        balance: number;
      })
    | null;
  sessionImage?: string | null;
  formatCurrency: (amount: number | string) => string;
  calculateTotalCostPerImpression: () => number;
  calculateTotalCost: () => number;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
  onRetryCapacity?: () => void;
  hasSetAttentions?: boolean;
  adCredit?: UserAdCreditRecord | null;
  activeTab: StudioRailTab;
  onTabChange: (tab: StudioRailTab) => void;
  compactMode?: boolean;
}

export function AdStudioPanelContent({
  formSelections,
  adType,
  isAdmin,
  isBiddingEnabled,
  userProfile,
  sessionImage,
  formatCurrency,
  calculateTotalCostPerImpression,
  calculateTotalCost,
  capacity,
  checkingCapacity = false,
  onRetryCapacity,
  hasSetAttentions = false,
  adCredit = null,
  activeTab,
  onTabChange,
}: AdStudioRailProps) {
  const { t } = useI18n();
  const safeCap =
    !isAdmin && !adCredit && hasSetAttentions ? normalizePrivacySafeCapacity(capacity) : null;
  const isTelemetryOffline = Boolean(safeCap && !safeCap.telemetryAvailable);

  const freeMutuals =
    formSelections.displayMutualButton && userProfile && userProfile.mutual_count > 0
      ? userProfile.mutual_count
      : 0;
  const totalTargetAttentions = (Number(formSelections.impressions) || 0) + freeMutuals;
  const dailySummary = computeAudienceDailyViewSummary(
    totalTargetAttentions,
    formSelections.campaignDays,
    formSelections.userFrequencyCap
  );
  const creditReach = adCredit
    ? computeAdCreditReachSummary({
        totalAttentions: Number(adCredit.total_attentions),
        frequencyCap: Number(adCredit.frequency_cap),
        campaignDays: Number(adCredit.campaign_days),
      })
    : null;

  const hasPollPreview =
    formSelections.adActionButtons.includes("poll") &&
    (formSelections.pollOptions || []).filter((o) => o.trim().length > 0).length >= 2;
  const previewPollOptions = (formSelections.pollOptions || [])
    .map((o) => o.trim())
    .filter(Boolean)
    .slice(0, 5);
  const contactPreviewButtons = formSelections.adActionButtons.filter((b) => b !== "poll");

  const sponsorLogo = resolveUserLogoUrl(formSelections.customSponsorLogo, userProfile, sessionImage);
  const sponsorName = resolvePublisherDisplayName({
    customName: formSelections.customSponsorName,
    profile: userProfile,
    email: userProfile?.email,
    fallbackName: "Advertiser",
  });
  const sponsorHandle = resolvePublisherHandle(
    formSelections.customSponsorHandle,
    userProfile,
    userProfile?.email
  );
  const isVerified = isProfileMonetizedBadgeEligible(userProfile);

  const ratePerAttn = calculateTotalCostPerImpression();
  const totalCost = calculateTotalCost();

  const statusToneClass = !safeCap || isTelemetryOffline
    ? styles.statusMuted
    : safeCap.availability === "unavailable"
    ? styles.statusDanger
    : safeCap.availability === "tight"
    ? styles.statusWarn
    : styles.statusOk;

  return (
    <div className={styles.panelInner}>
      <div className={styles.railHeader}>
        <div className={styles.segmentedTrack} role="tablist" aria-label="Studio panel view">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "preview"}
            className={`${styles.segmentBtn} ${activeTab === "preview" ? styles.segmentBtnActive : ""}`}
            onClick={() => onTabChange("preview")}
          >
            {t("ad.adPreview", "Live Preview")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "summary"}
            className={`${styles.segmentBtn} ${activeTab === "summary" ? styles.segmentBtnActive : ""}`}
            onClick={() => onTabChange("summary")}
          >
            Cost &amp; Specs
          </button>
        </div>
      </div>

      {/* Single Privacy-Safe Availability Signal */}
      {isAdmin ? (
        <div className={`${styles.statusRow} ${styles.statusOk}`}>
          <span className={styles.statusHeader}>
            <span className={styles.statusLabel}>Admin Mode</span>
          </span>
          <span className={styles.statusMsg}>
            {t("ad.adminFreeSubtext", "No charge or wallet deduction required.")}
          </span>
        </div>
      ) : adCredit && creditReach ? (
        <div className={`${styles.statusRow} ${styles.statusOk}`}>
          <span className={styles.statusHeader}>
            <span className={styles.statusLabel}>Free Ad Credit</span>
          </span>
          <span className={styles.statusMsg}>
            {creditReach.totalAttentions.toLocaleString()} attentions · {creditReach.campaignDays}d · unmonetized only
          </span>
        </div>
      ) : hasSetAttentions && (checkingCapacity || safeCap) ? (
        <div
          className={`${styles.statusRow} ${statusToneClass}`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.statusTop}>
            <span className={styles.statusHeader}>
              {safeCap && !isTelemetryOffline && (
                safeCap.availability === "unavailable" ? (
                  <AlertCircle size={13} className={styles.statusIcon} />
                ) : safeCap.availability === "tight" ? (
                  <Info size={13} className={styles.statusIcon} />
                ) : (
                  <CheckCircle2 size={13} className={styles.statusIcon} />
                )
              )}
              <span className={styles.statusLabel}>
                {!safeCap
                  ? t("ad.checkingAvailability", "Checking availability...")
                  : isTelemetryOffline
                  ? t("ad.availCheck", "Availability Check")
                  : safeCap.badgeLabel}
              </span>
            </span>
            <span className={styles.statusActions}>
              {checkingCapacity && safeCap && (
                <span className={styles.statusUpdating}>{t("common.updating", "Updating...")}</span>
              )}
              {isTelemetryOffline && onRetryCapacity && !checkingCapacity && (
                <button
                  type="button"
                  className={styles.retryBtn}
                  onClick={onRetryCapacity}
                >
                  <RotateCw size={11} />
                  <span>{t("common.retry", "Retry")}</span>
                </button>
              )}
            </span>
          </div>
          {safeCap && <span className={styles.statusMsg}>{safeCap.message}</span>}
          {safeCap?.actionableGuidance && (
            <span className={styles.statusGuidance}>{safeCap.actionableGuidance}</span>
          )}
        </div>
      ) : (
        <div className={`${styles.statusRow} ${styles.statusMuted}`}>
          <span className={styles.statusHeader}>
            <span className={styles.statusLabel}>{getAdCategoryLabel(adType)}</span>
          </span>
          <span className={styles.statusMsg}>
            Set attentions in Budget &amp; Schedule to verify live reach.
          </span>
        </div>
      )}

      {activeTab === "preview" ? (
        <div className={styles.previewBody}>
          <div className={styles.previewStage}>
            <AdPreviewCard
              mediaFiles={formSelections.adMediaFiles}
              mediaType={formSelections.adMediaType}
              existingMedia={formSelections.existingMedia}
              adContent={formSelections.adContent}
              actionButtons={contactPreviewButtons}
              actionDetails={formSelections.actionDetails}
              displayMutualButton={formSelections.displayMutualButton}
              adType={adType}
              productName={formSelections.productName}
              productPrice={formSelections.productPrice}
              productCtaType={formSelections.productCtaType}
              productCtaLink={formSelections.productCtaLink}
              sponsorLogo={sponsorLogo}
              sponsorName={sponsorName}
              sponsorHandle={sponsorHandle}
              sponsorEmail={userProfile?.email || null}
              sponsorGender={userProfile?.gender || null}
              isVerified={isVerified}
            />
          </div>

          {hasPollPreview && (
            <div className={styles.pollCard}>
              <div className={styles.pollHead}>
                <span className={styles.pollTitle}>
                  <BarChart2 size={12} />
                  <span>{t("ad.pollPreview", "Poll Preview")}</span>
                </span>
                <span className={styles.pollMeta}>{t("engage.voteToEarn", "Vote to earn")}</span>
              </div>
              <p className={styles.pollQuestion}>
                {formSelections.pollQuestion || "Poll Question"}
              </p>
              <div className={styles.pollOpts}>
                {previewPollOptions.map((opt, idx) => (
                  <div key={`rail-poll-${idx}`} className={styles.pollOptPill}>
                    <span className={styles.pollOptText}>{opt}</span>
                    <span className={styles.pollOptPct}>0%</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className={styles.specsList}>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.stepCategory", "Category")}</span>
            <span className={styles.specVal}>{getAdCategoryLabel(adType)}</span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.reviewDuration", "Duration")}</span>
            <span className={styles.specVal}>
              {formSelections.campaignDays}{" "}
              {formSelections.campaignDays === 1 ? t("form.day", "day") : t("form.days", "days")}
            </span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.frequencyCap", "Frequency cap")}</span>
            <span className={styles.specVal}>{dailySummary.frequencyCap.toLocaleString()}x / user</span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.estDailyDelivery", "Est. daily pace")}</span>
            <span className={styles.specVal}>
              ~{dailySummary.approxDailyAttentions.toLocaleString()}/day
            </span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.minUniqueAudience", "Min. unique reach")}</span>
            <span className={styles.specVal}>
              ~{dailySummary.minUniqueAudience.toLocaleString()} viewers
            </span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.reviewLocation", "Location")}</span>
            <span className={styles.specVal}>
              {formSelections.targetLocations?.length
                ? `${formSelections.targetLocations.length} locations`
                : [formSelections.state, formSelections.country].filter(Boolean).join(", ") ||
                  t("form.allLocations", "All locations")}
            </span>
          </div>
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ad.reviewBookmarks", "Bookmarks")}</span>
            <span className={styles.specVal}>
              {formSelections.allowBookmark !== false ? t("ad.reviewBookmarksOn", "Enabled") : t("ad.bookmarksOff", "Disabled")}
            </span>
          </div>
        </div>
      )}

      {/* Persistent Stripe-Style Tabular Cost Ledger */}
      <div className={styles.ledger}>
        <div className={styles.ledgerRow}>
          <span className={styles.ledgerKey}>{t("ad.reviewPaidAttentions", "Paid attentions")}</span>
          <span className={styles.ledgerVal}>{(Number(formSelections.impressions) || 0).toLocaleString()}</span>
        </div>
        {freeMutuals > 0 && (
          <div className={styles.ledgerRow}>
            <span className={styles.ledgerKey}>{t("ad.reviewFreeMutuals", "Free mutuals")}</span>
            <span className={`${styles.ledgerVal} ${styles.ledgerOk}`}>+{freeMutuals.toLocaleString()}</span>
          </div>
        )}
        <div className={styles.ledgerRow}>
          <span className={styles.ledgerKey}>{t("ad.reviewRatePerAttn", "Rate / attention")}</span>
          <span className={styles.ledgerVal}>
            {formatCurrency(ratePerAttn)}
            {isBiddingEnabled && !adCredit && !isAdmin ? (
              <span className={styles.bidTag}>Bid</span>
            ) : null}
          </span>
        </div>
        <div className={styles.ledgerTotal}>
          <span className={styles.ledgerTotalLabel}>{t("ad.reviewTotalCost", "Total")}</span>
          <span className={styles.ledgerTotalAmount}>{formatCurrency(totalCost)}</span>
        </div>
        <p className={styles.ledgerFootnote}>
          {isAdmin
            ? "Admin publishing is free."
            : adCredit
            ? "Covered by one-time free ad credit."
            : "No charge now — pay from My Ads after approval."}
        </p>
      </div>
    </div>
  );
}

export default function AdStudioRail(props: AdStudioRailProps) {
  return (
    <aside className={styles.rail} aria-label="Live ad preview and campaign cost">
      <div className={styles.railCard}>
        <AdStudioPanelContent {...props} />
      </div>
    </aside>
  );
}
