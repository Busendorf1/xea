"use client";

import React from "react";
import { AlertCircle, CheckCircle2, Info } from "lucide-react";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import Step3MediaSection from "./Step3MediaSection";
import Step3OfferAndCopySection from "./Step3OfferAndCopySection";
import Step3ContactButtonsSection from "./Step3ContactButtonsSection";
import styles from "./page.module.css";

interface Step3CreativeProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  adType: string;
  isAdmin: boolean;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
  onRetryCapacity?: () => void;
}

export default function Step3Creative({
  formSelections,
  setFormSelections,
  adType,
  isAdmin,
  capacity,
  checkingCapacity,
  onRetryCapacity,
}: Step3CreativeProps) {
  const safeCap = !isAdmin ? normalizePrivacySafeCapacity(capacity) : null;

  return (
    <>
      {!isAdmin && checkingCapacity && !safeCap && (
        <div
          style={{
            marginBottom: 12,
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontSize: "0.78rem",
            color: "var(--text-muted)",
          }}
        >
          <Info size={14} />
          <span>Checking audience availability...</span>
        </div>
      )}
      {safeCap && (
        <div
          className={`${styles.capacityStatusBox} ${
            !safeCap.telemetryAvailable
              ? ""
              : safeCap.availability === "unavailable"
              ? styles.capacityStatusUnavailable
              : safeCap.availability === "tight"
              ? styles.capacityStatusTight
              : styles.capacityStatusAvailable
          }`}
          style={{ marginBottom: 14 }}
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
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted)", fontWeight: 600 }}>
                <Info size={14} />
                <span>Availability Check</span>
              </span>
            )}
            {safeCap.telemetryAvailable === false && onRetryCapacity && !checkingCapacity && (
              <button type="button" onClick={onRetryCapacity} className={styles.capacityRetryBtn}>
                Retry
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
      <div className={styles.adCreativeSection}>
        <Step3OfferAndCopySection
          formSelections={formSelections}
          setFormSelections={setFormSelections}
          adType={adType}
          isAdmin={isAdmin}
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
