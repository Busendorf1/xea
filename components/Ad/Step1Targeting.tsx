"use client";

import React from "react";
import { AlertCircle, CheckCircle2, Info } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import type { SavedAudienceSpec } from "@/lib/ads/savedAudience";
import SavedAudienceSection from "./SavedAudienceSection";
import { Category, AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import baseStyles from "./page.module.css";
import step01Styles from "./AdSteps0And1AndBanners.module.css";

const styles = { ...baseStyles, ...step01Styles };

interface Step1TargetingProps {
  adType: string;
  activeCategories: Category[];
  optionsMap: Record<string, string[]>;
  formSelections: AdFormSelections;
  toggleSelection: (category: Category, item: string) => void;
  handleTargetAll: (category: Category, e: React.MouseEvent) => void;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
  hasSetAttentions?: boolean;
  onRetargetSpecChange?: (next: SavedAudienceSpec | null) => void;
  isEditingActive?: boolean;
  onSavedAudienceVisibilityChange?: (visible: boolean) => void;
}

export default function Step1Targeting({
  adType: _adType,
  activeCategories,
  optionsMap,
  formSelections,
  toggleSelection,
  handleTargetAll,
  capacity,
  checkingCapacity,
  hasSetAttentions = true,
  onRetargetSpecChange,
  isEditingActive = false,
  onSavedAudienceVisibilityChange,
}: Step1TargetingProps) {
  const { t } = useI18n();
  const safeCapacity = hasSetAttentions ? normalizePrivacySafeCapacity(capacity) : null;

  return (
    <>
      {safeCapacity && safeCapacity.telemetryAvailable && (safeCapacity.availability === "unavailable" || safeCapacity.availability === "tight") && (
        <div
          className={`${styles.capacityStatusBox} ${styles.capacityBoxSpacedBottom} ${
            safeCapacity.availability === "unavailable"
              ? styles.capacityStatusUnavailable
              : styles.capacityStatusTight
          }`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.capacityStatusHeaderRow}>
            <span
              className={`${styles.capacityBadgePill} ${
                safeCapacity.availability === "unavailable"
                  ? styles.capacityBadgeUnavailable
                  : styles.capacityBadgeTight
              }`}
            >
              {safeCapacity.availability === "unavailable" ? (
                <AlertCircle size={12} />
              ) : (
                <Info size={12} />
              )}
              <span>{safeCapacity.badgeLabel}</span>
            </span>
            {checkingCapacity && (
              <span className={styles.capacityUpdatingText}>{t("common.updating", "Updating...")}</span>
            )}
          </div>
          <span>{safeCapacity.message}</span>
          {safeCapacity.actionableGuidance && (
            <p className={styles.capacityGuidanceText}>{safeCapacity.actionableGuidance}</p>
          )}
        </div>
      )}

      {safeCapacity && safeCapacity.telemetryAvailable && safeCapacity.availability === "available" && (
        <div
          className={`${styles.capacityStatusBox} ${styles.capacityStatusAvailable} ${styles.capacityBoxSpacedBottom}`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.capacityStatusHeaderRow}>
            <span className={`${styles.capacityBadgePill} ${styles.capacityBadgeAvailable}`}>
              <CheckCircle2 size={12} />
              <span>{t("common.available", "Available")}</span>
            </span>
            {checkingCapacity && (
              <span className={styles.capacityUpdatingText}>{t("common.updating", "Updating...")}</span>
            )}
          </div>
          <span>{safeCapacity.message}</span>
        </div>
      )}
      {onRetargetSpecChange && (
        <SavedAudienceSection
          value={formSelections.retargetSpec ?? null}
          onChange={onRetargetSpecChange}
          isEditingActive={isEditingActive}
          onVisibilityChange={onSavedAudienceVisibilityChange}
        />
      )}
      {activeCategories.map((cat) => {
        const items = optionsMap[cat] || [];
        const selectedList = formSelections[cat] || [];
        const isAllSelected = items.length > 0 && items.every((item) => selectedList.includes(item));
        const selectedCount = selectedList.length;

        return (
          <div key={cat} className={`${styles.dropdownContainer} ${styles.modernSectionCard}`}>
            <details open>
              <summary className={`${styles.modernSectionHeader} ${styles.categorySummaryHeader}`}>
                <span className={styles.modernSectionTitle}>
                  {cat.charAt(0).toUpperCase() + cat.slice(1)}
                  {selectedCount > 0 && (
                    <span className={styles.modernSectionBadge}>
                      {formatUiTemplate(t("form.selectedCount", "{count} selected"), { count: selectedCount })}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={(e) => handleTargetAll(cat, e)}
                  className={`${styles.targetAllBtn} ${isAllSelected ? styles.targetAllBtnActive : ""}`}
                >
                  {isAllSelected ? t("ad.deselectAll", "Deselect All") : t("ad.targetAll", "Target All")}
                </button>
              </summary>
              <div className={`${styles.modernSectionBody} ${styles.categoryGridBody}`}>
                {items.map((item, i) => (
                  <label key={i} className={styles.categoryItemLabel}>
                    <input
                      type="checkbox"
                      checked={selectedList.includes(item)}
                      onChange={() => toggleSelection(cat, item)}
                    />
                    {item}
                  </label>
                ))}
              </div>
            </details>
          </div>
        );
      })}
      {activeCategories.length === 0 && (
        <p className={styles.targetingNote}>
          {t("ad.broadAudience", "Broad audience targeting without granular filters.")}
        </p>
      )}
    </>
  );
}
