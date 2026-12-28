"use client";

import React from "react";
import { motion } from "framer-motion";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./page.module.css";
import previewStyles from "./NewsStepPreview.module.css";
import TermsAgreementCheckbox from "@/components/ui/TermsAgreementCheckbox/TermsAgreementCheckbox";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import Button from "@/components/ui/Button";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  type ProfileDisplayLike,
} from "../../lib/utils/profileDisplay";
import { formatCurrency } from "@/lib/utils/currency";
import {
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateNgn,
} from "@/lib/highlights/highlightLifecycle";

export type NewsPreviewUserProfile = ProfileDisplayLike;

export interface NewsStepPreviewProps {
  mediaPreview: string | null;
  setMediaPreview: (v: string | null) => void;
  interest: string;
  title: string;
  content: string;
  country: string;
  billingCountry?: string | null;
  state: string;
  campaignDays: number;
  highlightType?: "status" | "feed";
  dailyRetargetCap?: 1 | 2 | 3;
  isBiddingEnabled: boolean;
  bidPrice: number;
  isAdmin: boolean;
  customSponsorName?: string;
  customSponsorHandle?: string;
  customSponsorLogo?: string;
  userProfile?: NewsPreviewUserProfile | null;
  userEmail?: string | null;
  userName?: string | null;
  userImage?: string | null;
  isAiContent: boolean;
  setIsAiContent: (v: boolean) => void;
  agreedToPolicy: boolean;
  setAgreedToPolicy: (v: boolean) => void;
  isSubmitting: boolean;
  setStep: (step: number) => void;
  handleInitiateSubmit: () => void;
  capitalizeFirst: (txt: string) => string;
}

export const NewsStepPreview = React.memo(function NewsStepPreview({
  mediaPreview,
  setMediaPreview,
  interest,
  title,
  content,
  country,
  billingCountry,
  state,
  campaignDays,
  highlightType = "status",
  dailyRetargetCap = 1,
  isBiddingEnabled,
  bidPrice,
  isAdmin,
  customSponsorName,
  customSponsorHandle,
  customSponsorLogo,
  userProfile,
  userEmail,
  userName,
  userImage,
  isAiContent,
  setIsAiContent,
  agreedToPolicy,
  setAgreedToPolicy,
  isSubmitting,
  setStep,
  handleInitiateSubmit,
  capitalizeFirst,
}: NewsStepPreviewProps) {
  const { t } = useI18n();
  const resolvedEmail = userProfile?.email || userEmail || null;
  const resolvedLogo = resolveUserLogoUrl(customSponsorLogo, userProfile, userImage);
  const resolvedName = resolvePublisherDisplayName({
    customName: customSponsorName,
    profile: userProfile,
    email: resolvedEmail,
    fallbackName: userName || "Paayh User",
  });
  const resolvedHandle = resolvePublisherHandle(customSponsorHandle, userProfile, resolvedEmail);
  const isVerified = isProfileMonetizedBadgeEligible(
    userProfile
      ? { ...userProfile, email: resolvedEmail }
      : resolvedEmail
      ? { email: resolvedEmail }
      : null
  );

  const pricingCountry = billingCountry || null;
  const baseFloor = getHighlightDailyFloorRateNgn(highlightType, pricingCountry);
  const tierFloor =
    highlightType === "feed"
      ? computeFeedRetargetDailyCost(dailyRetargetCap, baseFloor)
      : baseFloor;
  const dailyRate = isBiddingEnabled ? Math.max(tierFloor, Number(bidPrice || 0)) : tierFloor;
  const safeDays = Math.max(1, Number(campaignDays) || 1);
  const totalCostNgn = dailyRate * safeDays;

  return (
    <motion.div
      key="step-4"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={styles.formGroup}
    >
      <div className={previewStyles.previewCard}>
        <div className={previewStyles.previewAuthorHeader}>
          <Avatar
            src={resolvedLogo}
            name={resolvedName}
            email={resolvedEmail}
            size={36}
            gender={userProfile?.gender}
            alt={resolvedName}
          />
          <div className={previewStyles.previewAuthorInfo}>
            <div className={previewStyles.previewAuthorNameRow}>
              <span className={previewStyles.previewAuthorName}>{resolvedName}</span>
              {isVerified && <VerifiedBadge size={14} title="Verified Account" />}
            </div>
            {resolvedHandle && (
              <span className={previewStyles.previewAuthorHandle}>{resolvedHandle}</span>
            )}
          </div>
        </div>
        {mediaPreview ? (
          <img
            src={mediaPreview}
            alt="Preview"
            className={previewStyles.previewImage}
            onError={() => setMediaPreview(null)}
          />
        ) : (
          <div className={previewStyles.previewImageFallback}>
            <span>{interest ? `${interest} Highlight` : "Cover Image Preview"}</span>
          </div>
        )}
        <div className={previewStyles.previewContent}>
          <h3 className={previewStyles.previewTitle}>{capitalizeFirst(title)}</h3>
          <p className={previewStyles.previewText}>{content}</p>
          <div className={previewStyles.previewTargeting}>
            {highlightType === "feed"
              ? `${t("hl.feedTitle", "Feed Highlight")} (${dailyRetargetCap}x${t("form.perDay", "/day")})`
              : t("hl.flashTitle", "Flash Highlights (Tray)")}{" "}
            · {country} {state ? `· ${state}` : ""} · {safeDays}{" "}
            {safeDays === 1 ? t("form.day", "Day") : t("form.days", "Days")} ·{" "}
            {`${formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}${t("form.perDay", "/day")}${
              isBiddingEnabled ? ` (${t("bid.active", "Priority")})` : ""
            }`}
          </div>
        </div>
      </div>

      {/* Flush Apple Cost Breakdown on Review & Submit */}
      <div data-testid="highlight-review-cost" className={previewStyles.reviewCostSummary}>
        <div className={previewStyles.reviewCostRow}>
          <span className={previewStyles.reviewCostLabel}>{t("highlight.placement", "Placement")}</span>
          <strong className={previewStyles.reviewCostValue}>
            {highlightType === "feed"
              ? `${t("hl.feedTitle", "Feed Highlight")} (${dailyRetargetCap}x${t("form.perDay", "/day")})`
              : t("hl.flashTitle", "Flash Highlights (Tray)")}
          </strong>
        </div>
        <div className={previewStyles.reviewCostRow}>
          <span className={previewStyles.reviewCostLabel}>{t("highlight.dailyRate", "Daily Rate")}</span>
          <strong className={previewStyles.reviewCostValueNumeric}>
            {formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}{t("form.perDay", "/day")}
          </strong>
        </div>
        <div className={previewStyles.reviewCostRow}>
          <span className={previewStyles.reviewCostLabel}>{t("highlight.duration", "Duration")}</span>
          <strong className={previewStyles.reviewCostValueNumeric}>
            {safeDays} {safeDays === 1 ? t("form.day", "day") : t("form.days", "days")}
          </strong>
        </div>
        <div className={previewStyles.reviewCostTotalRow}>
          <span className={previewStyles.reviewCostTotalLabel}>
            {isAdmin
              ? t("hl.totalAdminFree", "Total (Admin Free)")
              : t("hl.totalPayApproval", "Total (Pay on Approval)")}
          </span>
          <strong className={previewStyles.reviewCostTotalAmount}>
            {isAdmin
              ? formatCurrency(0, pricingCountry)
              : formatCurrency(totalCostNgn, pricingCountry, { convertFromNgn: true })}
          </strong>
        </div>
      </div>

      {isAdmin ? (
        <div className={previewStyles.adminPrivilegeBox}>
          <h4 className={previewStyles.adminPrivilegeHeading}>{t("ad.adminFreeHeading", "Admin Publishing")}</h4>
          <p className={previewStyles.adminPrivilegeSubtext}>{t("hl.adminNoPay", "No payment required.")}</p>
        </div>
      ) : (
        <div className={previewStyles.payOnApprovalBox}>
          <h4 className={previewStyles.payOnApprovalHeading}>{t("ad.payOnApproval", "Pay on Approval")}</h4>
          <p className={previewStyles.payOnApprovalDesc}>
            {t("hl.payApprovalDesc", "No charge now. Pay from My Ads after approval.")}
          </p>
        </div>
      )}

      <div className={previewStyles.aiDisclosureBox}>
        <div className={previewStyles.aiDisclosureTextContainer}>
          <span className={previewStyles.aiDisclosureTitle}>{t("ad.aiContentTitle", "AI-generated content")}</span>
          <span className={previewStyles.aiDisclosureDesc}>{t("hl.aiAssisted", "Toggle if AI-assisted.")}</span>
        </div>
        <label className={previewStyles.aiSwitch}>
          <input
            type="checkbox"
            checked={isAiContent}
            onChange={(e) => setIsAiContent(e.target.checked)}
            className={previewStyles.aiSwitchInput}
          />
          <span
            className={`${previewStyles.aiSwitchSlider} ${
              isAiContent ? previewStyles.aiSwitchSliderActive : ""
            }`}
          >
            <span
              className={`${previewStyles.aiSwitchThumb} ${
                isAiContent ? previewStyles.aiSwitchThumbActive : ""
              }`}
            />
          </span>
        </label>
      </div>

      <TermsAgreementCheckbox
        id="newsTermsPolicyCheckbox"
        checked={agreedToPolicy}
        onChange={setAgreedToPolicy}
        instruction="Accept Highlight Terms to submit:"
        terms={[
          { label: "Terms", href: "/terms" },
          { label: "Ad Guidelines", href: "/advertiser-guidelines" },
          { label: "Non-Refundable", href: "/terms" },
          { label: "Privacy", href: "/privacy" },
        ]}
        checkboxLabel="I accept the Highlight Terms and Non-Refundable Policy."
        required
      />

      <div className={styles.stepActionsBetween}>
        <Button
          type="button"
          variant="secondary"
          size="md"
          disabled={isSubmitting}
          onClick={() => setStep(3)}
          className={styles.secondaryNavBtn}
        >
          {t("common.back", "Back")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="md"
          loading={isSubmitting}
          disabled={isSubmitting || !agreedToPolicy}
          onClick={handleInitiateSubmit}
          className={styles.primaryNavBtn}
        >
          {isAdmin
            ? t("ad.publishAdmin", "Publish (Admin)")
            : t("hl.submitHighlight", "Submit Highlight for Review")}
        </Button>
      </div>
    </motion.div>
  );
});
