"use client";

import React from "react";
import { AlertCircle, CheckCircle2, Info, BarChart2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import TermsAgreementCheckbox from "@/components/ui/TermsAgreementCheckbox/TermsAgreementCheckbox";
import dynamic from "next/dynamic";
import PaymentConfirmationModal from "@/components/ui/PaymentConfirmationModal";
import Button from "@/components/ui/Button";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { getAdCategoryLabel } from "@/lib/utils/currency";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import baseStyles from "./page.module.css";
import launchStyles from "./Step4And5SummaryLaunch.module.css";

const styles = { ...baseStyles, ...launchStyles };
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  type ProfileDisplayLike,
} from "../../lib/utils/profileDisplay";

const AdPreviewCard = dynamic(() => import("../Adreview/page"));

interface Step5LaunchProps {
  formSelections: AdFormSelections;
  adType: string;
  isAdmin: boolean;
  paymentMethod: "card" | "wallet";
  setPaymentMethod: (m: "card" | "wallet") => void;
  userProfile: (ProfileDisplayLike & {
    mutual_count: number;
    mutuals: string[];
    last_mutual_spent?: string;
    balance: number;
  }) | null;
  sessionImage?: string | null;
  formatCurrency: (amount: number | string) => string;
  isAiContent: boolean;
  setIsAiContent: (val: boolean) => void;
  agreedToPolicy: boolean;
  setAgreedToPolicy: (val: boolean) => void;
  isSubmitting: boolean;
  handleInitiateSubmit: () => void;
  showPaymentConfirmModal: boolean;
  setShowPaymentConfirmModal: (val: boolean) => void;
  submitAd: () => void;
  calculateTotalCost: () => number;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
}

export default function Step5Launch({
  formSelections,
  adType,
  isAdmin,
  paymentMethod,
  setPaymentMethod: _setPaymentMethod,
  userProfile,
  sessionImage,
  formatCurrency,
  isAiContent,
  setIsAiContent,
  agreedToPolicy,
  setAgreedToPolicy,
  isSubmitting,
  handleInitiateSubmit,
  showPaymentConfirmModal,
  setShowPaymentConfirmModal,
  submitAd,
  calculateTotalCost,
  capacity,
  checkingCapacity = false,
}: Step5LaunchProps) {
  const { t } = useI18n();
  const safeCapacity = !isAdmin ? normalizePrivacySafeCapacity(capacity) : null;
  const isCapacityBlocked = Boolean(safeCapacity && !safeCapacity.canPublish);
  const isCheckingCapacity = Boolean(!isAdmin && checkingCapacity);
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

  return (
    <>
      <h2 className={styles.centeredHeading}>{t("ad.adPreview", "Ad Preview")}</h2>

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

      {hasPollPreview && (
        <div className={styles.pollLaunchPreviewCard}>
          <div className={styles.pollPreviewHeaderRow}>
            <span className={styles.pollPreviewHeaderTitle}>
              <BarChart2 size={14} />
              <span>{t("ad.pollPreview", "Interactive Poll Preview")}</span>
            </span>
            <span className={styles.pollPreviewHeaderMeta}>
              {t("engage.voteToEarn", "Vote to earn")}
            </span>
          </div>
          <p className={styles.pollPreviewQuestion}>
            {formSelections.pollQuestion || "Poll Question"}
          </p>
          <div className={styles.pollPreviewOptionsStack}>
            {previewPollOptions.map((opt, idx) => (
              <div key={`launch-poll-prev-${idx}`} className={styles.pollPreviewOptionPill}>
                <span className={styles.pollPreviewOptionText}>{opt}</span>
                <span className={styles.pollPreviewOptionPct}>0%</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {safeCapacity && safeCapacity.telemetryAvailable && (
        <div
          className={`${styles.capacityStatusBox} ${styles.capacityBoxLaunch} ${
            safeCapacity.availability === "unavailable"
              ? styles.capacityStatusUnavailable
              : safeCapacity.availability === "tight"
              ? styles.capacityStatusTight
              : styles.capacityStatusAvailable
          }`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.capacityStatusHeaderRow}>
            <span
              className={`${styles.capacityBadgePill} ${
                safeCapacity.availability === "unavailable"
                  ? styles.capacityBadgeUnavailable
                  : safeCapacity.availability === "tight"
                  ? styles.capacityBadgeTight
                  : styles.capacityBadgeAvailable
              }`}
            >
              {safeCapacity.availability === "unavailable" ? (
                <AlertCircle size={12} />
              ) : safeCapacity.availability === "tight" ? (
                <Info size={12} />
              ) : (
                <CheckCircle2 size={12} />
              )}
              <span>{safeCapacity.badgeLabel}</span>
            </span>
          </div>
          <span>{safeCapacity.message}</span>
          {safeCapacity.actionableGuidance && (
            <p className={styles.capacityGuidanceText}>{safeCapacity.actionableGuidance}</p>
          )}
        </div>
      )}

      {isAdmin ? (
        <div className={styles.adminFreeBanner}>
          <p className={styles.adminFreeHeading}>
            {t("ad.adminFreeHeading", "Admin: Free Publishing")}
          </p>
          <p className={styles.adminFreeSubtext}>
            {t("ad.adminFreeSubtext", "No charge or wallet deduction required.")}
          </p>
        </div>
      ) : (
        <div className={styles.payOnApprovalBox}>
          <h4 className={styles.payOnApprovalTitle}>
            {t("ad.payOnApproval", "Pay on Approval")}
          </h4>
          <p className={styles.payOnApprovalDesc}>
            {t("ad.payOnApprovalDesc", "Once approved, pay and launch from My Ads.")}
          </p>
        </div>
      )}

      {/* AI Content Disclosure Toggle */}
      <div className={styles.aiDisclosureBox}>
        <div className={styles.aiDisclosureTextContainer}>
          <span className={styles.aiDisclosureTitle}>{t("ad.aiContentTitle", "AI-generated content")}</span>
          <span className={styles.aiDisclosureDesc}>
            {t("ad.aiContentDesc", "Enable if ad uses AI-generated media or copy.")}
          </span>
        </div>
        <label className={styles.aiSwitch}>
          <input
            type="checkbox"
            checked={isAiContent}
            onChange={(e) => setIsAiContent(e.target.checked)}
            className={styles.aiSwitchInput}
          />
          <span className={`${styles.aiSwitchSlider} ${isAiContent ? styles.aiSwitchSliderActive : ""}`}>
            <span className={`${styles.aiSwitchThumb} ${isAiContent ? styles.aiSwitchThumbActive : ""}`} />
          </span>
        </label>
      </div>

      <TermsAgreementCheckbox
        id="adTermsPolicyCheckbox"
        checked={agreedToPolicy}
        onChange={setAgreedToPolicy}
        instruction="Review advertising terms and policies:"
        terms={[
          { label: "Terms of Service", href: "/terms" },
          { label: "Advertising Guidelines", href: "/advertiser-guidelines" },
          { label: "Non-Refundable Policy", href: "/terms" },
          { label: "Privacy Policy", href: "/privacy" },
        ]}
        checkboxLabel="I accept the Advertising Policies and Non-Refundable Terms, and confirm this ad complies with guidelines."
        required
      />
      <p translate="no" lang="en" dir="ltr" className={`${styles.rolloverNoticeText} notranslate`}>
        Unexhausted campaigns enter Rollover to gradually broaden reach until fulfilled, and completed campaigns include a Campaign Performance Report in My Ads for 72 hours before archival.
      </p>

      <Button
        type="button"
        variant="primary"
        size="lg"
        loading={isSubmitting || isCheckingCapacity}
        className={`${styles.submitButton} ${styles.submitButtonContent}`}
        onClick={handleInitiateSubmit}
        disabled={isSubmitting || !agreedToPolicy || isCapacityBlocked || isCheckingCapacity}
      >
        {isCapacityBlocked
          ? t("ad.audienceUnavailable", "Audience Unavailable")
          : isAdmin
          ? t("ad.publishAdmin", "Publish (Admin)")
          : t("ad.submitForReview", "Submit for Review")}
      </Button>

      <PaymentConfirmationModal
        isOpen={showPaymentConfirmModal}
        onClose={() => setShowPaymentConfirmModal(false)}
        onConfirm={submitAd}
        serviceTitle="Sponsored Ad Campaign"
        amountFormatted={formatCurrency(calculateTotalCost())}
        paymentMethodText={paymentMethod === "wallet" ? "Wallet Balance" : "Card / Bank Transfer"}
        summaryItems={[
          { label: "Target Attention", value: `${formSelections.impressions.toLocaleString()} attentions` },
          {
            label: "Duration",
            value: `${formSelections.campaignDays} ${formSelections.campaignDays === 1 ? "day" : "days"}`,
          },
          { label: "Ad Type", value: getAdCategoryLabel(adType) },
        ]}
        isSubmitting={isSubmitting || isCapacityBlocked || isCheckingCapacity}
      />
    </>
  );
}
