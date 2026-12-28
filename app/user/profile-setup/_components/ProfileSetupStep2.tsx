"use client";

import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import CustomSelect from "@/components/ui/CustomSelect";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import {
  ALL_INDUSTRIES as industries,
  ALL_INTERESTS as interests,
  ALL_BEHAVIORS as behaviors,
  ALL_LIFESTYLES as lifestyles,
  ALL_PERSONALITY_TRAITS as personalityTraits,
} from "@/lib/categoryTargetingMap";
import styles from "../page.module.css";
import controlStyles from "./stepControls.module.css";
import { DropdownKey, OpenDropdownsState, ProfileFormData } from "./types";

interface ProfileSetupStep2Props {
  formData: ProfileFormData;
  setFormData: React.Dispatch<React.SetStateAction<ProfileFormData>>;
  openDropdowns: OpenDropdownsState;
  toggleDropdown: (key: DropdownKey) => void;
  handleCheckboxChange: (name: string, value: string, checked: boolean) => void;
  handleClearAll: (name: string) => void;
  capNotice?: { field: string; message: string } | null;
  loading: boolean;
  onLogout: () => void;
  onBack: () => void;
}

export default function ProfileSetupStep2({
  formData,
  setFormData,
  openDropdowns,
  toggleDropdown,
  handleCheckboxChange,
  handleClearAll,
  capNotice,
  loading,
  onLogout,
  onBack,
}: ProfileSetupStep2Props) {
  const { t } = useI18n();
  const renderMultiSelect = (label: string, name: DropdownKey, options: string[]) => {
    const selectedArr = (formData[name] as string[]) || [];
    const maxAllowed = Math.floor(options.length * 0.8);
    const isAtCap = maxAllowed > 0 && selectedArr.length >= maxAllowed;
    return (
      <div className={controlStyles.dropdownContainer}>
        <label className={styles.inputLabel}>{label}</label>
        <div
          role="button"
          tabIndex={0}
          aria-expanded={Boolean(openDropdowns[name])}
          aria-label={`Select ${label}`}
          className={controlStyles.dropdownHeader}
          onClick={() => toggleDropdown(name)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleDropdown(name);
            }
          }}
        >
          <span>
            {selectedArr.length > 0
              ? formatUiTemplate(
                  t("prof.selectedCap", "{count} / {max} {label} selected (80% max)"),
                  { count: selectedArr.length, max: maxAllowed, label }
                )
              : formatUiTemplate(t("prof.selectMax", "Select {label} (max {max})"), {
                  label,
                  max: maxAllowed,
                })}
          </span>
          <span>{openDropdowns[name] ? "▲" : "▼"}</span>
        </div>
        <AnimatePresence>
          {openDropdowns[name] && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
              className={controlStyles.checkboxGroup}
            >
              <div className={controlStyles.dropdownActionsBar}>
                <span className={controlStyles.capIndicator}>
                  {selectedArr.length} / {maxAllowed} (80% max)
                </span>
                {selectedArr.length > 0 && (
                  <button
                    type="button"
                    className={controlStyles.quickActionBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearAll(name);
                    }}
                  >
                    {formatUiTemplate(t("prof.clearBtn", "Clear ({count})"), {
                      count: selectedArr.length,
                    })}
                  </button>
                )}
              </div>
              {(isAtCap || capNotice?.field === name) && (
                <div className={controlStyles.capLimitNotice} role="status">
                  {capNotice?.field === name
                    ? capNotice.message
                    : formatUiTemplate(
                        t("prof.capReached", "Maximum {max} selections (80% cap) reached for {label}."),
                        { max: maxAllowed, label }
                      )}
                </div>
              )}
              {options.map((opt, i) => {
                const isSelected = selectedArr.includes(opt);
                const isDisabled = !isSelected && isAtCap;
                return (
                  <motion.label
                    key={i}
                    className={`${controlStyles.checkboxLabel} ${isDisabled ? controlStyles.checkboxLabelDisabled : ""}`}
                    whileHover={isDisabled ? undefined : { x: 2 }}
                    whileTap={isDisabled ? undefined : { scale: 0.98 }}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={isDisabled}
                      onChange={(e) => handleCheckboxChange(name, opt, e.target.checked)}
                    />
                    <span>{opt}</span>
                  </motion.label>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  };

  return (
    <div className={styles.formStep}>
      <div className={controlStyles.dropdownsGrid}>
        {renderMultiSelect(t("ad.reviewIndustries", "Industries"), "industry", industries)}
        {renderMultiSelect(t("ad.reviewInterests", "Interests"), "interest", interests)}
        {renderMultiSelect(t("prof.behaviors", "Behaviors"), "behavior", behaviors)}
        {renderMultiSelect(t("prof.lifestyles", "Lifestyles"), "lifestyle", lifestyles)}
        {renderMultiSelect(t("prof.traits", "Personality Traits"), "personality", personalityTraits)}
      </div>

      <div className={styles.grid2}>
        <div className={styles.inputGroup}>
          <label htmlFor="intlTravel" className={styles.inputLabel}>
            {t("profile.intlTraveller", "International Traveller?")}
          </label>
          <CustomSelect
            id="intlTravel"
            name="intlTravel"
            value={formData.intlTravel || "no"}
            onChange={(val) => setFormData((prev) => ({ ...prev, intlTravel: val }))}
            options={[
              { value: "no", label: t("profile.no", "No") },
              { value: "yes", label: t("profile.yes", "Yes") },
            ]}
          />
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="localTravel" className={styles.inputLabel}>
            {t("profile.localTraveller", "Local Air Traveller?")}
          </label>
          <CustomSelect
            id="localTravel"
            name="localTravel"
            value={formData.localTravel || "no"}
            onChange={(val) => setFormData((prev) => ({ ...prev, localTravel: val }))}
            options={[
              { value: "no", label: t("profile.no", "No") },
              { value: "yes", label: t("profile.yes", "Yes") },
            ]}
          />
        </div>
      </div>

      <div className={styles.buttonGroup}>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.02 }}
          transition={{ type: "spring", stiffness: 450, damping: 25 }}
          type="button"
          onClick={onLogout}
          className={`${styles.backBtn} ${styles.logoutBtn}`}
          disabled={loading}
        >
          {t("nav.logout", "Logout")}
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.02 }}
          transition={{ type: "spring", stiffness: 450, damping: 25 }}
          type="button"
          onClick={onBack}
          className={styles.backBtn}
          disabled={loading}
        >
          {t("common.back", "Back")}
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.02 }}
          transition={{ type: "spring", stiffness: 450, damping: 25 }}
          type="submit"
          className={styles.submitBtn}
          disabled={loading}
        >
          {loading ? t("common.saving", "Saving...") : t("setup.completeSetup", "Complete Setup")}
        </motion.button>
      </div>
    </div>
  );
}
