"use client";

import React, { useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, Info, Search, X } from "lucide-react";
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
  /** Hides the duplicate inline capacity banner when the Studio Rail already displays it. */
  hideCapacityBanner?: boolean;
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
  hideCapacityBanner = false,
}: Step1TargetingProps) {
  const { t } = useI18n();
  const safeCapacity =
    !hideCapacityBanner && hasSetAttentions ? normalizePrivacySafeCapacity(capacity) : null;
  const [searchByCat, setSearchByCat] = useState<Partial<Record<Category, string>>>({});
  const [collapsedCats, setCollapsedCats] = useState<Partial<Record<Category, boolean>>>({});

  const selectedChips = useMemo(() => {
    const chips: Array<{ cat: Category; item: string }> = [];
    for (const cat of activeCategories) {
      const list = formSelections[cat] || [];
      for (const item of list) {
        chips.push({ cat, item });
      }
    }
    return chips;
  }, [activeCategories, formSelections]);

  const toggleCollapse = (cat: Category) => {
    setCollapsedCats((prev) => ({ ...prev, [cat]: !prev[cat] }));
  };

  return (
    <>
      {safeCapacity &&
        safeCapacity.telemetryAvailable &&
        (safeCapacity.availability === "unavailable" || safeCapacity.availability === "tight") && (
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
                <span className={styles.capacityUpdatingText}>
                  {t("common.updating", "Updating...")}
                </span>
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
              <span className={styles.capacityUpdatingText}>
                {t("common.updating", "Updating...")}
              </span>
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

      {selectedChips.length > 0 && (
        <div className={styles.selectedTray} aria-label="Selected audience traits">
          <div className={styles.selectedTrayHeader}>
            <span className={styles.selectedTrayLabel}>
              {formatUiTemplate(t("form.selectedCount", "{count} selected"), {
                count: selectedChips.length,
              })}
            </span>
          </div>
          <div className={styles.selectedTrayList}>
            {selectedChips.slice(0, 14).map(({ cat, item }) => (
              <button
                key={`${cat}:${item}`}
                type="button"
                className={styles.selectedTrayChip}
                onClick={() => toggleSelection(cat, item)}
                title={`Remove ${item}`}
              >
                <span>{item}</span>
                <X size={11} aria-hidden="true" />
              </button>
            ))}
            {selectedChips.length > 14 && (
              <span className={styles.selectedTrayMore}>
                +{selectedChips.length - 14} more
              </span>
            )}
          </div>
        </div>
      )}

      {activeCategories.map((cat) => {
        const items = optionsMap[cat] || [];
        const selectedList = formSelections[cat] || [];
        const isAllSelected = items.length > 0 && items.every((item) => selectedList.includes(item));
        const selectedCount = selectedList.length;
        const isOpen = !collapsedCats[cat];
        const query = (searchByCat[cat] || "").trim().toLowerCase();
        const filteredItems = query
          ? items.filter((item) => item.toLowerCase().includes(query))
          : items;
        const showSearch = items.length > 6;

        return (
          <div key={cat} className={`${styles.dropdownContainer} ${styles.modernSectionCard}`}>
            <div className={styles.catAccordionHeader}>
              <button
                type="button"
                className={styles.catAccordionToggle}
                aria-expanded={isOpen}
                onClick={() => toggleCollapse(cat)}
              >
                <ChevronDown
                  size={15}
                  className={`${styles.catChevron} ${isOpen ? styles.catChevronOpen : ""}`}
                  aria-hidden="true"
                />
                <span className={styles.modernSectionTitle}>
                  {cat.charAt(0).toUpperCase() + cat.slice(1)}
                </span>
                {selectedCount > 0 && (
                  <span className={styles.catCountPill}>{selectedCount}</span>
                )}
              </button>
              <button
                type="button"
                onClick={(e) => handleTargetAll(cat, e)}
                className={`${styles.targetAllBtn} ${isAllSelected ? styles.targetAllBtnActive : ""}`}
              >
                {isAllSelected ? t("ad.deselectAll", "Deselect All") : t("ad.targetAll", "Target All")}
              </button>
            </div>

            {isOpen && (
              <div className={styles.catAccordionBody}>
                {showSearch && (
                  <div className={styles.catSearchWrap}>
                    <Search size={13} className={styles.catSearchIcon} aria-hidden="true" />
                    <input
                      type="text"
                      value={searchByCat[cat] || ""}
                      onChange={(e) =>
                        setSearchByCat((prev) => ({ ...prev, [cat]: e.target.value }))
                      }
                      placeholder={`Filter ${cat}...`}
                      className={styles.catSearchInput}
                      aria-label={`Filter ${cat}`}
                    />
                    {query && (
                      <button
                        type="button"
                        className={styles.catSearchClear}
                        onClick={() => setSearchByCat((prev) => ({ ...prev, [cat]: "" }))}
                        aria-label={`Clear ${cat} filter`}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                )}

                <div className={styles.chipCloud} role="group" aria-label={`${cat} options`}>
                  {filteredItems.map((item) => {
                    const checked = selectedList.includes(item);
                    return (
                      <label
                        key={item}
                        className={`${styles.traitChip} ${checked ? styles.traitChipActive : ""}`}
                      >
                        <input
                          type="checkbox"
                          className={styles.traitChipInput}
                          checked={checked}
                          onChange={() => toggleSelection(cat, item)}
                        />
                        <span>{item}</span>
                      </label>
                    );
                  })}
                  {filteredItems.length === 0 && (
                    <span className={styles.catEmptyHint}>No matches for &ldquo;{query}&rdquo;</span>
                  )}
                </div>
              </div>
            )}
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
