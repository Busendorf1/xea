"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./updateStyles";
import CustomSelect from "@/components/ui/CustomSelect";
import { hasManualAvatar } from "@/lib/utils/avatar";

export interface UpdateDemographicsStepProps {
  dbProfile: any;
  formData: any;
  setFormData: React.Dispatch<React.SetStateAction<any>>;
  isFormDisabled: boolean;
  imageFile: File | null;
  setImageFile: (f: File | null) => void;
}

export function UpdateDemographicsStep({
  dbProfile,
  formData,
  setFormData,
  isFormDisabled,
  imageFile,
  setImageFile,
}: UpdateDemographicsStepProps) {
  const { t } = useI18n();
  return (
    <div className={styles.formSection}>
      <div className={styles.formGrid}>
        <div className={styles.formGroup}>
          <label>{t("ad.gender", "Gender")}</label>
          <CustomSelect
            value={formData.gender || ""}
            onChange={(val) => setFormData((prev: any) => ({ ...prev, gender: val }))}
            options={[
              { value: "male", label: t("ad.genderMale", "Male") },
              { value: "female", label: t("ad.genderFemale", "Female") },
            ]}
            placeholder={t("ad.gender", "Select Gender")}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.employmentStatus", "Employment Status")}</label>
          <CustomSelect
            value={formData.employment || ""}
            onChange={(val) => setFormData((prev: any) => ({ ...prev, employment: val }))}
            options={[
              { value: "employed", label: t("form.empEmployed", "Employed") },
              { value: "student", label: t("form.empStudent", "Student") },
              { value: "unemployed", label: t("form.empUnemployed", "Unemployed") },
              { value: "freelancer", label: t("form.empFreelancer", "Freelancer") },
              { value: "entrepreneur", label: t("form.empEntrepreneur", "Entrepreneur") },
              { value: "retired", label: t("form.empRetired", "Retired") },
            ]}
            placeholder={t("profile.employmentStatus", "Select Employment")}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.intlTraveller", "International Traveller?")}</label>
          <CustomSelect
            value={formData.intlTravel || "no"}
            onChange={(val) => setFormData((prev: any) => ({ ...prev, intlTravel: val }))}
            options={[
              { value: "no", label: t("profile.no", "No") },
              { value: "yes", label: t("profile.yes", "Yes") },
            ]}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.localTraveller", "Local Traveller by Air?")}</label>
          <CustomSelect
            value={formData.localTravel || "no"}
            onChange={(val) => setFormData((prev: any) => ({ ...prev, localTravel: val }))}
            options={[
              { value: "no", label: t("profile.no", "No") },
              { value: "yes", label: t("profile.yes", "Yes") },
            ]}
            disabled={isFormDisabled}
          />
        </div>

        <div className={`${styles.formGroup} ${styles.colSpanFull}`}>
          <label>
            {t("profile.pictureLabel", "Profile Picture / Brand Logo")}{" "}
            <span className={styles.optionalLabelText}>({t("form.optional", "Optional")})</span>
          </label>
          <label className={`${styles.fileUpload} ${isFormDisabled ? styles.fileUploadDisabled : ""}`}>
            {imageFile ? `Selected: ${imageFile.name}` : t("profile.choosePicture", "Choose Profile Picture or Brand Logo (Optional)")}
            <input
              type="file"
              accept="image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) setImageFile(file);
              }}
              disabled={isFormDisabled}
            />
          </label>
          {hasManualAvatar(dbProfile.profileImage) ? (
            <p className={styles.uploadHelperText}>
              {t("profile.choosePicture", "Choose profile photo/logo.")}
            </p>
          ) : (
            <p className={styles.uploadHelperText}>
              {t(
                "prof.photoHint",
                "Optional. If no photo or logo is uploaded, a default silhouette avatar will be displayed."
              )}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

export default UpdateDemographicsStep;
