"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import CustomSelect from "@/components/ui/CustomSelect";
import { AdFormSelections } from "./types";
import styles from "./page.module.css";
import step2Styles from "./Step2Budget.module.css";

interface Step2DemographicsCardProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  toggleEmploymentStatus: (val: string) => void;
}

const GENDER_OPTIONS = [
  { value: "", label: "All" },
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
];

const EMPLOYMENT_OPTIONS = [
  { value: "employed", label: "Employed" },
  { value: "unemployed", label: "Unemployed" },
  { value: "student", label: "Student" },
  { value: "entrepreneur", label: "Entrepreneur" },
  { value: "freelancer", label: "Freelancer" },
  { value: "retired", label: "Retired" },
];

const AGE_OPTIONS = Array.from({ length: 83 }, (_, i) => ({
  value: String(i + 18),
  label: `${i + 18}`,
}));

export default function Step2DemographicsCard({
  formSelections,
  setFormSelections,
  toggleEmploymentStatus,
}: Step2DemographicsCardProps) {
  const { t } = useI18n();
  const genderLabels: Record<string, string> = {
    "": t("ad.genderAll", "All"),
    male: t("ad.genderMale", "Male"),
    female: t("ad.genderFemale", "Female"),
  };
  const empLabels: Record<string, string> = {
    employed: t("form.empEmployed", "Employed"),
    unemployed: t("form.empUnemployed", "Unemployed"),
    student: t("form.empStudent", "Student"),
    entrepreneur: t("form.empEntrepreneur", "Entrepreneur"),
    freelancer: t("form.empFreelancer", "Freelancer"),
    retired: t("form.empRetired", "Retired"),
  };
  const currentEmploymentList = Array.isArray(formSelections.employmentStatus)
    ? formSelections.employmentStatus
    : formSelections.employmentStatus
    ? (formSelections.employmentStatus as string).split(",").map((s) => s.trim())
    : [];

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("ad.demographics", "Demographics")}</span>
        <span className={styles.modernSectionBadge}>
          {formSelections.ageRange[0]}–{formSelections.ageRange[1]} {t("ad.yrsSuffix", "yrs")} ·{" "}
          {formSelections.gender
            ? genderLabels[formSelections.gender] ||
              formSelections.gender.charAt(0).toUpperCase() + formSelections.gender.slice(1)
            : t("form.allGenders", "All genders")}
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        <div className={step2Styles.compactFormGrid2}>
          <div className={styles.formGroup}>
            <label className={styles.fieldLabelBold}>{t("ad.gender", "Gender")}</label>
            <div className={step2Styles.genderSegmentGroup}>
              {GENDER_OPTIONS.map((g) => {
                const isSelected = formSelections.gender === g.value;
                return (
                  <button
                    key={g.value}
                    type="button"
                    onClick={() =>
                      setFormSelections((prev) => ({
                        ...prev,
                        gender: g.value,
                      }))
                    }
                    className={`${step2Styles.genderSegmentBtn} ${
                      isSelected ? step2Styles.genderSegmentBtnActive : ""
                    }`}
                  >
                    <span>{genderLabels[g.value] || g.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={step2Styles.ageRangeRow}>
            <div className={step2Styles.ageRangeField}>
              <label
                className={`${step2Styles.ageRangeLabel} ${styles.fieldLabelBold}`}
              >
                {t("ad.minAge", "Min Age")}
              </label>
              <CustomSelect
                value={String(formSelections.ageRange[0])}
                onChange={(val) => {
                  const min = parseInt(val, 10);
                  setFormSelections((prev) => {
                    const max = Math.max(min, prev.ageRange[1]);
                    return {
                      ...prev,
                      ageRange: [min, max],
                    };
                  });
                }}
                options={AGE_OPTIONS}
                placeholder={t("ad.minAge", "Min Age")}
              />
            </div>
            <div className={step2Styles.ageRangeField}>
              <label
                className={`${step2Styles.ageRangeLabel} ${styles.fieldLabelBold}`}
              >
                {t("ad.maxAge", "Max Age")}
              </label>
              <CustomSelect
                value={String(formSelections.ageRange[1])}
                onChange={(val) => {
                  const max = parseInt(val, 10);
                  setFormSelections((prev) => {
                    const min = Math.min(max, prev.ageRange[0]);
                    return {
                      ...prev,
                      ageRange: [min, max],
                    };
                  });
                }}
                options={AGE_OPTIONS}
                placeholder={t("ad.maxAge", "Max Age")}
              />
            </div>
          </div>
        </div>

        <div className={styles.formGroup}>
          <label className={styles.fieldLabelBold}>
            {t("ad.employmentStatus", "Employment Status (max 4)")}
          </label>
          <div className={step2Styles.checkboxGroup}>
            {EMPLOYMENT_OPTIONS.map((option) => {
              const isChecked = currentEmploymentList.includes(option.value);
              return (
                <label key={option.value} className={step2Styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => toggleEmploymentStatus(option.value)}
                  />
                  <span>{empLabels[option.value] || option.label}</span>
                </label>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
