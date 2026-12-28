"use client";

import React, { useState } from "react";
import { Info } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./updateStyles";
import LocationSelector from "../LocationSelector";
import {
  formatPhoneInputLive,
  maskPhoneNumber,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
} from "@/lib/utils/phoneFormat";

export interface UpdatePersonalStepProps {
  dbProfile: any;
  formData: any;
  handleChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  setFormData: React.Dispatch<React.SetStateAction<any>>;
  isFormDisabled: boolean;
}

export function UpdatePersonalStep({
  dbProfile,
  formData,
  handleChange,
  setFormData,
  isFormDisabled,
}: UpdatePersonalStepProps) {
  const { t } = useI18n();
  const [isEditingPhone, setIsEditingPhone] = useState(false);
  const resolvedCountry =
    formData.country !== undefined ? formData.country : dbProfile.country || "";
  const maskedSavedPhone = maskPhoneNumber(dbProfile.phone_masked || dbProfile.phone);

  const handlePhoneChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const formatted = formatPhoneInputLive(e.target.value);
    setFormData((prev: any) => ({ ...prev, phone: formatted }));
  };

  const handlePhoneBlur = () => {
    const raw = typeof formData.phone === "string" ? formData.phone.trim() : "";
    if (!raw) return;
    const normalized = normalizePhoneToE164(raw, resolvedCountry);
    if (normalized) {
      setFormData((prev: any) => ({ ...prev, phone: normalized }));
    }
  };

  const handleCancelPhoneChange = () => {
    setFormData((prev: any) => {
      const next = { ...prev };
      delete next.phone;
      return next;
    });
    setIsEditingPhone(false);
  };

  return (
    <div className={styles.formSection}>
      <div className={styles.formGrid}>
        <div className={`${styles.formGroup} ${styles.colSpanFull}`}>
          <label>{t("profile.usernameHandle", "Username / Handle")}</label>
          <input
            name="username"
            placeholder={dbProfile.username || "e.g. alex_dev"}
            value={formData.username || ""}
            onChange={handleChange}
            disabled={isFormDisabled}
          />
          <div className={styles.privacyNoticeBox}>
            <Info size={15} color="#6366f1" className={styles.privacyNoticeIcon} />
            <span>
              <strong>{t("prof.publicHandleTitle", "Public Handle vs. Private Email:")}</strong>{" "}
              {t(
                "prof.publicHandleDesc",
                "Your @username is publicly visible across the platform and not encrypted, whereas your account email remains private (used only for login, notifications, and wallet activities) and is never displayed on the feed."
              )}
            </span>
          </div>
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.firstName", "First Name")}</label>
          <input
            name="firstName"
            placeholder={dbProfile.firstName || "First Name"}
            value={formData.firstName || ""}
            onChange={handleChange}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.lastName", "Last Name")}</label>
          <input
            name="lastName"
            placeholder={dbProfile.lastName || "Last Name"}
            value={formData.lastName || ""}
            onChange={handleChange}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.dateOfBirth", "Date of Birth")}</label>
          <input
            type="date"
            name="dob"
            value={formData.dob || ""}
            onChange={handleChange}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="update-phone-input">{t("profile.phoneNumber", "Phone Number")}</label>
          {!isEditingPhone && !formData.phone ? (
            <div className={styles.maskedPhoneRow}>
              <span className={styles.maskedPhoneValue} data-testid="masked-saved-phone">
                {maskedSavedPhone || t("profile.notSet", "Not set")}
              </span>
              <button
                type="button"
                className={styles.maskedPhoneToggleBtn}
                disabled={isFormDisabled}
                onClick={() => setIsEditingPhone(true)}
              >
                {maskedSavedPhone ? t("profile.change", "Change") : t("profile.add", "Add")}
              </button>
            </div>
          ) : (
            <div className={styles.phoneEditStack}>
              <input
                id="update-phone-input"
                name="phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                maxLength={16}
                placeholder={PHONE_PLACEHOLDER}
                value={formData.phone || ""}
                onChange={handlePhoneChange}
                onBlur={handlePhoneBlur}
                disabled={isFormDisabled}
              />
              <div className={styles.phoneHintRow}>
                <span>
                  {maskedSavedPhone
                    ? `Current: ${maskedSavedPhone}. ${PHONE_FORMAT_HINT}`
                    : PHONE_FORMAT_HINT}
                </span>
                <button
                  type="button"
                  className={styles.maskedPhoneToggleBtn}
                  disabled={isFormDisabled}
                  onClick={handleCancelPhoneChange}
                >
                  {t("common.cancel", "Cancel")}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.emailAddress", "Email Address")}</label>
          <input
            name="email"
            type="email"
            placeholder={dbProfile.email || "Email"}
            value={dbProfile.email || formData.email || ""}
            readOnly
            disabled
            title={t("prof.emailReadonlyHint", "Account email address cannot be modified")}
          />
        </div>

        <div className={styles.formGroup}>
          <label>{t("profile.businessName", "Business Name (Optional)")}</label>
          <input
            name="business_name"
            placeholder={dbProfile.business_name || "Business Name"}
            maxLength={25}
            value={formData.business_name || ""}
            onChange={handleChange}
            disabled={isFormDisabled}
          />
        </div>

        <div className={styles.colSpanFull}>
          <LocationSelector
            email={dbProfile.email}
            country={formData.country !== undefined ? formData.country : (dbProfile.country || "")}
            state={formData.state !== undefined ? formData.state : (dbProfile.state || "")}
            location={formData.location !== undefined ? formData.location : (dbProfile.location || "")}
            onChange={({ country, state, location }) =>
              setFormData((prev: any) => ({ ...prev, country, state, location }))
            }
            showLabels={true}
            groupClass={styles.formGroup}
            cityGroupClass={styles.formGroup}
            cityLabel="City/Location"
            disabled={isFormDisabled}
            gpsEnforced={true}
          />
        </div>
      </div>
    </div>
  );
}

export default UpdatePersonalStep;
