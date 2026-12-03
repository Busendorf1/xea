"use client";

import React from "react";
import { motion } from "framer-motion";
import styles from "./page.module.css";
import TermsAgreementCheckbox from "@/components/ui/TermsAgreementCheckbox/TermsAgreementCheckbox";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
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
    userProfile ? { ...userProfile, email: resolvedEmail } : resolvedEmail ? { email: resolvedEmail } : null
  );

  const pricingCountry = billingCountry || country;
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
      <div className={styles.previewCard}>
        <div className={styles.previewAuthorHeader}>
          <Avatar
            src={resolvedLogo}
            name={resolvedName}
            email={resolvedEmail}
            size={36}
            gender={userProfile?.gender}
            alt={resolvedName}
          />
          <div className={styles.previewAuthorInfo}>
            <div className={styles.previewAuthorNameRow}>
              <span className={styles.previewAuthorName}>{resolvedName}</span>
              {isVerified && <VerifiedBadge size={14} title="Verified Account" />}
            </div>
            {resolvedHandle && (
              <span className={styles.previewAuthorHandle}>{resolvedHandle}</span>
            )}
          </div>
        </div>
        {mediaPreview ? (
          <img
            src={mediaPreview}
            alt="Preview"
            className={styles.previewImage}
            onError={() => setMediaPreview(null)}
          />
        ) : (
          <div className={styles.previewImageFallback}>
            <span>{interest ? `${interest} Highlight` : "Cover Image Preview"}</span>
          </div>
        )}
        <div className={styles.previewContent}>
          <span className={styles.previewBadge}>{interest}</span>
          <h3 className={styles.previewTitle}>{capitalizeFirst(title)}</h3>
          <p className={styles.previewText}>{content}</p>
          <div className={styles.previewTargeting}>
            {highlightType === "feed"
              ? `Feed Highlight (${dailyRetargetCap}x/day)`
              : "Flash Highlights (Tray)"}{" "}
            · {country} {state ? `· ${state}` : ""} · {safeDays}{" "}
            {safeDays === 1 ? "Day" : "Days"} ·{" "}
            {`${formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}/day${isBiddingEnabled ? " (Priority)" : ""}`}
          </div>
        </div>
      </div>

      {/* Flush Apple Cost Breakdown on Review & Submit */}
      <div
        data-testid="highlight-review-cost"
        style={{
          padding: "14px 0",
          borderTop: "1px solid var(--divider-hairline)",
          borderBottom: "1px solid var(--divider-hairline)",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          fontSize: "0.875rem",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ color: "var(--text-muted)" }}>Placement</span>
          <strong style={{ color: "var(--foreground)", fontWeight: 600 }}>
            {highlightType === "feed" ? `Feed (${dailyRetargetCap}x/day)` : "Flash Highlights (Tray)"}
          </strong>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ color: "var(--text-muted)" }}>Daily Rate</span>
          <strong style={{ color: "var(--foreground)", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
            {formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}/day
          </strong>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ color: "var(--text-muted)" }}>Duration</span>
          <strong style={{ color: "var(--foreground)", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
            {safeDays} {safeDays === 1 ? "day" : "days"}
          </strong>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            paddingTop: "10px",
            marginTop: "2px",
            borderTop: "1px solid var(--divider-hairline)",
          }}
        >
          <span style={{ color: "var(--foreground)", fontWeight: 600 }}>
            {isAdmin ? "Total (Admin Free)" : "Total (Pay on Approval)"}
          </span>
          <strong
            style={{
              color: "var(--foreground)",
              fontSize: "1.125rem",
              fontWeight: 700,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {isAdmin ? formatCurrency(0, pricingCountry) : formatCurrency(totalCostNgn, pricingCountry, { convertFromNgn: true })}
          </strong>
        </div>
      </div>

      {isAdmin ? (
        <div className={styles.adminPrivilegeBox}>
          <h4 className={styles.adminPrivilegeHeading}>Admin Publishing</h4>
          <p className={styles.adminPrivilegeSubtext}>No payment required.</p>
        </div>
      ) : (
        <div style={{ margin: "0.75rem 0", textAlign: "left" }}>
          <h4
            style={{
              margin: "0 0 0.25rem",
              fontSize: "0.9375rem",
              fontWeight: 600,
              color: "var(--foreground)",
            }}
          >
            Pay on Approval
          </h4>
          <p style={{ margin: 0, fontSize: "0.8125rem", color: "var(--text-muted)", lineHeight: 1.45 }}>
            No charge now. Pay from My Ads after approval.
          </p>
        </div>
      )}

      <div className={styles.aiDisclosureBox}>
        <div className={styles.aiDisclosureTextContainer}>
          <span className={styles.aiDisclosureTitle}>AI-generated content</span>
          <span className={styles.aiDisclosureDesc}>Toggle if AI-assisted.</span>
        </div>
        <label className={styles.aiSwitch}>
          <input
            type="checkbox"
            checked={isAiContent}
            onChange={(e) => setIsAiContent(e.target.checked)}
            className={styles.aiSwitchInput}
          />
          <span
            className={`${styles.aiSwitchSlider} ${
              isAiContent ? styles.aiSwitchSliderActive : ""
            }`}
          >
            <span
              className={`${styles.aiSwitchThumb} ${
                isAiContent ? styles.aiSwitchThumbActive : ""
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
        <button type="button" disabled={isSubmitting} onClick={() => setStep(3)} className={styles.secondaryNavBtn}>
          Back
        </button>
        <button
          type="button"
          disabled={isSubmitting || !agreedToPolicy}
          onClick={handleInitiateSubmit}
          className={styles.primaryNavBtn}
        >
          {isSubmitting ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <span className="btnSpinner" aria-hidden="true" />
              <span>Submitting for Review...</span>
            </span>
          ) : isAdmin ? (
            <>Publish (Admin)</>
          ) : (
            "Submit Highlight for Review"
          )}
        </button>
      </div>
    </motion.div>
  );
});
