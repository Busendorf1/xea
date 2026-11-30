"use client";

import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import styles from "./page.module.css";
import {
  ALL_INDUSTRIES as industries,
  ALL_INTERESTS as interests,
  ALL_BEHAVIORS as behaviors,
  ALL_LIFESTYLES as lifestyles,
  ALL_PERSONALITY_TRAITS as personalityTraits,
} from "@/lib/categoryTargetingMap";

export interface UpdateTargetingStepProps {
  dbProfile: any;
  formData: any;
  handleChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  openDropdowns: {
    industry: boolean;
    interest: boolean;
    behavior: boolean;
    lifestyle: boolean;
    personality: boolean;
  };
  toggleDropdown: (key: keyof UpdateTargetingStepProps["openDropdowns"]) => void;
  handleClearAll: (name: "industry" | "interest" | "behavior" | "lifestyle" | "personality") => void;
  capNotice?: { field: string; message: string } | null;
  isFormDisabled: boolean;
  timeRemaining: number | null;
}

export function UpdateTargetingStep({
  dbProfile,
  formData,
  handleChange,
  openDropdowns,
  toggleDropdown,
  handleClearAll,
  capNotice,
  isFormDisabled,
  timeRemaining,
}: UpdateTargetingStepProps) {
  const isLocked = isFormDisabled;

  const renderDropdown = (
    label: string,
    name: "industry" | "interest" | "behavior" | "lifestyle" | "personality",
    options: string[]
  ) => {
    const selectedArr = formData[name] || [];
    const maxAllowed = Math.floor(options.length * 0.8);
    const isAtCap = maxAllowed > 0 && selectedArr.length >= maxAllowed;

    return (
      <div className={styles.dropdownContainer}>
        <div
          className={styles.dropdownHeader}
          onClick={() => toggleDropdown(name)}
        >
          <span>
            {selectedArr.length > 0
              ? `${selectedArr.length} / ${maxAllowed} ${label} selected (80% max)`
              : `Select ${label} (max ${maxAllowed})`}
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
              className={styles.checkboxGroup}
            >
              <div className={styles.dropdownActionsBar}>
                <span className={styles.capIndicator}>
                  {selectedArr.length} / {maxAllowed} (80% max)
                </span>
                {selectedArr.length > 0 && (
                  <button
                    type="button"
                    className={styles.quickActionBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearAll(name);
                    }}
                    disabled={isLocked}
                  >
                    Clear ({selectedArr.length})
                  </button>
                )}
              </div>
              {(isAtCap || capNotice?.field === name) && (
                <div className={styles.capLimitNotice} role="status">
                  {capNotice?.field === name
                    ? capNotice.message
                    : `Maximum ${maxAllowed} selections (80% cap) reached for ${label}.`}
                </div>
              )}
              {options.map((opt) => {
                const isSelected = formData[name]?.includes(opt) || false;
                const isDisabled = isLocked || (!isSelected && isAtCap);
                return (
                  <motion.label
                    key={opt}
                    className={isDisabled && !isLocked ? styles.checkboxLabelDisabled : undefined}
                    whileHover={isDisabled ? undefined : { x: 2 }}
                    whileTap={isDisabled ? undefined : { scale: 0.98 }}
                  >
                    <input
                      type="checkbox"
                      name={name}
                      value={opt}
                      checked={isSelected}
                      onChange={handleChange}
                      disabled={isDisabled}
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
    <div className={styles.formSection}>
      <p className={styles.stepSectionIntro}>
        Select your relevant industries and interests to receive targeted ads and business highlights.
      </p>

      {renderDropdown("Industries (Required)", "industry", industries)}
      {renderDropdown("Interests (Required)", "interest", interests)}
      {renderDropdown("Behaviors", "behavior", behaviors)}
      {renderDropdown("Lifestyles", "lifestyle", lifestyles)}
      {renderDropdown("Personality Traits", "personality", personalityTraits)}

      <div className={styles.bioGroup}>
        <label className={styles.bioLabel}>
          Bio / Tagline
        </label>
        <textarea
          name="bio"
          placeholder={dbProfile.bio || "Short Bio (max 90 characters)"}
          maxLength={90}
          value={formData.bio || ""}
          onChange={handleChange}
          disabled={isFormDisabled}
          className={styles.textbo}
        />
      </div>
    </div>
  );
}

export default UpdateTargetingStep;
