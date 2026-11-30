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

export type NewsPreviewUserProfile = ProfileDisplayLike;

export interface NewsStepPreviewProps {
  mediaPreview: string | null;
  setMediaPreview: (v: string | null) => void;
  interest: string;
  title: string;
  content: string;
  country: string;
  state: string;
  campaignDays: number;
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
  state,
  campaignDays,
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
            Targeting: {country} {state ? `· ${state}` : ""} · {campaignDays}{" "}
            {campaignDays === 1 ? "Day" : "Days"}{" "}
            {isBiddingEnabled ? `· Bidded (₦${bidPrice}/day)` : ""}
          </div>
        </div>
      </div>

      {isAdmin ? (
        <div className={styles.adminPrivilegeBox}>
          <h4 className={styles.adminPrivilegeHeading}>Admin: Free Publishing</h4>
          <p className={styles.adminPrivilegeSubtext}>
            No payment gateway or wallet balance deduction required.
          </p>
        </div>
      ) : (
        <div style={{ margin: "1.25rem 0 1rem", textAlign: "left" }}>
          <h4
            style={{
              margin: "0 0 0.35rem",
              fontSize: "0.95rem",
              fontWeight: 600,
              color: "var(--foreground)",
            }}
          >
            Review First • Pay on Approval
          </h4>
          <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)", lineHeight: 1.5 }}>
            No payment now. Once approved, click Publish &amp; Pay on My Ads to launch.
          </p>
        </div>
      )}

      <div className={styles.aiDisclosureBox}>
        <div className={styles.aiDisclosureTextContainer}>
          <span className={styles.aiDisclosureTitle}>AI-generated content</span>
          <span className={styles.aiDisclosureDesc}>Enable if content is AI-generated.</span>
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
        instruction="Please read and review the highlight terms and policies below, and tick the box if you accept:"
        terms={[
          { label: "Terms of Service", href: "/terms" },
          { label: "Advertising Guidelines", href: "/advertiser-guidelines" },
          { label: "Non-Refundable Policy", href: "/terms" },
          { label: "Privacy Policy", href: "/privacy" },
        ]}
        checkboxLabel="I have read, reviewed, and accept the Highlight Promotion Policies and Non-Refundable Terms."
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
