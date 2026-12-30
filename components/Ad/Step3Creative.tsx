"use client";

import React from "react";
import { AlertCircle, CheckCircle2, Info } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import Step3MediaSection from "./Step3MediaSection";
import Step3OfferAndCopySection from "./Step3OfferAndCopySection";
import Step3ContactButtonsSection from "./Step3ContactButtonsSection";
import styles from "./page.module.css";
import step3Styles from "./Step3Creative.module.css";

interface Step3CreativeProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  adType: string;
  isAdmin: boolean;
  country?: string | null;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
  onRetryCapacity?: () => void;
  /** Hides inline capacity banner when Studio Rail already displays it. */
  hideInlineCapacity?: boolean;
}

export default function Step3Creative({
  formSelections,
  setFormSelections,
  adType,
  isAdmin,
  country,
  capacity,
  checkingCapacity,
  onRetryCapacity,
  hideInlineCapacity = false,
}: Step3CreativeProps) {
  const { t } = useI18n();
  const safeCap = !isAdmin && !hideInlineCapacity ? normalizePrivacySafeCapacity(capacity) : null;

  return (
    <>
      {!isAdmin && !hideInlineCapacity && checkingCapacity && !safeCap && (
        <div className={styles.capacityCheckingPill}>
          <Info size={14} />
          <span>{t("ad.checkingAvailability", "Checking audience availability...")}</span>
        </div>
      )}
      {safeCap && (
        <div
          className={`${styles.capacityStatusBox} ${styles.capacityBoxSpacedBottom} ${
            !safeCap.telemetryAvailable
              ? ""
              : safeCap.availability === "unavailable"
              ? styles.capacityStatusUnavailable
              : safeCap.availability === "tight"
              ? styles.capacityStatusTight
              : styles.capacityStatusAvailable
          }`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.capacityStatusHeaderRow}>
            {safeCap.telemetryAvailable ? (
              <span
                className={`${styles.capacityBadgePill} ${
                  safeCap.availability === "unavailable"
                    ? styles.capacityBadgeUnavailable
                    : safeCap.availability === "tight"
                    ? styles.capacityBadgeTight
                    : styles.capacityBadgeAvailable
                }`}
              >
                {safeCap.availability === "unavailable" ? (
                  <AlertCircle size={12} />
                ) : safeCap.availability === "tight" ? (
                  <Info size={12} />
                ) : (
                  <CheckCircle2 size={12} />
                )}
                <span>{safeCap.badgeLabel}</span>
              </span>
            ) : (
              <span className={styles.capacityOfflineLabel}>
                <Info size={14} />
                <span>{t("ad.availCheck", "Availability Check")}</span>
              </span>
            )}
            {safeCap.telemetryAvailable === false && onRetryCapacity && !checkingCapacity && (
              <button type="button" onClick={onRetryCapacity} className={styles.capacityRetryBtn}>
                {t("common.retry", "Retry")}
              </button>
            )}
          </div>
          <span>{safeCap.message}</span>
          {safeCap.actionableGuidance && (
            <p className={styles.capacityGuidanceText}>{safeCap.actionableGuidance}</p>
          )}
        </div>
      )}
      <Step3MediaSection
        formSelections={formSelections}
        setFormSelections={setFormSelections}
      />

      {/* Copy & Interactive Actions */}
      <div className={step3Styles.adCreativeSection}>
        <Step3OfferAndCopySection
          formSelections={formSelections}
          setFormSelections={setFormSelections}
          adType={adType}
          isAdmin={isAdmin}
          country={country}
        />

        <Step3ContactButtonsSection
          formSelections={formSelections}
          setFormSelections={setFormSelections}
          adType={adType}
        />
      </div>
    </>
  );
}
