"use client";

import React from "react";
import { CheckCircle2, AlertCircle, Loader2, XCircle, Info } from "lucide-react";
import { motion } from "framer-motion";
import LocationSelector from "@/components/LocationSelector";
import CustomSelect from "@/components/ui/CustomSelect";
import TermsAgreementCheckbox from "@/components/ui/TermsAgreementCheckbox/TermsAgreementCheckbox";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "../page.module.css";
import controlStyles from "./stepControls.module.css";
import { ProfileFormData } from "./types";
import {
  formatPhoneInputLive,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
} from "@/lib/utils/phoneFormat";

interface ProfileSetupStep1Props {
  email?: string | null;
  formData: ProfileFormData;
  setFormData: React.Dispatch<React.SetStateAction<ProfileFormData>>;
  fieldErrors: Record<string, string>;
  setFieldErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  checkingUsername: boolean;
  usernameAvailable: boolean | null;
  usernameStatus: string | null;
  goodwillAgreed: boolean;
  setGoodwillAgreed: React.Dispatch<React.SetStateAction<boolean>>;
  termsError: string | null;
  setTermsError: React.Dispatch<React.SetStateAction<string | null>>;
  setErrorMessage: React.Dispatch<React.SetStateAction<string | null>>;
  handleInputChange: (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => void;
  onLogout: () => void;
  onNext: () => void;
}

export default function ProfileSetupStep1({
  email,
  formData,
  setFormData,
  fieldErrors,
  setFieldErrors,
  checkingUsername,
  usernameAvailable,
  usernameStatus,
  goodwillAgreed,
  setGoodwillAgreed,
  termsError,
  setTermsError,
  setErrorMessage,
  handleInputChange,
  onLogout,
  onNext,
}: ProfileSetupStep1Props) {
  const { t } = useI18n();
  return (
    <div className={styles.formStep}>
      <div className={styles.grid}>
        <div className={styles.inputGroupFull}>
          <label htmlFor="username" className={styles.inputLabel}>
            {t("profile.usernameHandle", "Username")}
          </label>
          <div className={controlStyles.usernameWrap}>
            <input
              type="text"
              id="username"
              name="username"
              placeholder="e.g. alex_dev"
              required
              maxLength={30}
              value={formData.username}
              onChange={handleInputChange}
              className={`${styles.inputField} ${controlStyles.usernameInput} ${
                usernameAvailable === true
                  ? controlStyles.usernameInputAvailable
                  : usernameAvailable === false
                  ? controlStyles.usernameInputTaken
                  : ""
              }`}
            />
            <span className={controlStyles.usernameAtSymbol}>@</span>
          </div>

          {checkingUsername && (
            <p className={controlStyles.usernameChecking}>
              <Loader2 size={14} className="animate-spin" color="var(--primary)" />
              <span>{t("setup.checkingUser", "Checking availability...")}</span>
            </p>
          )}

          {!checkingUsername && usernameStatus && (
            <p
              className={`${controlStyles.usernameStatus} ${
                usernameAvailable
                  ? controlStyles.usernameStatusAvailable
                  : controlStyles.usernameStatusTaken
              }`}
            >
              {usernameAvailable ? (
                <CheckCircle2 size={14} color="var(--primary)" />
              ) : (
                <XCircle size={14} color="var(--danger)" />
              )}
              <span>{usernameStatus}</span>
            </p>
          )}

          <div className={controlStyles.privacyNotice}>
            <Info size={15} color="var(--primary)" className={controlStyles.noticeIcon} />
            <span className="notranslate" translate="no" lang="en" dir="ltr">
              <strong>Public Handle Advisory:</strong> Your <code>@username</code> is what people
              see on the feed. Keep your email private and never use it as your username. Always
              set a username completely different from your email to keep your email hidden from
              databases and public feeds. Paayh is removed from all liability if you use your email
              or personal details as your username.
            </span>
          </div>

          {fieldErrors.username && <span className={styles.fieldError}>{fieldErrors.username}</span>}
        </div>

        <div className={styles.inputGroupFull}>
          <label htmlFor="referralCode" className={styles.inputLabel}>
            {t("setup.referralCode", "Agent Referral Code (Optional)")}
          </label>
          <input
            type="text"
            id="referralCode"
            name="referralCode"
            placeholder="e.g. PAAYH-A1B2"
            maxLength={24}
            autoCapitalize="characters"
            value={formData.referralCode || ""}
            onChange={(e) => {
              const cleaned = e.target.value
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, "")
                .slice(0, 24);
              setFormData((prev) => ({ ...prev, referralCode: cleaned }));
            }}
            className={styles.inputField}
          />
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="dob" className={styles.inputLabel}>
            {t("profile.dateOfBirth", "Date of Birth")}
          </label>
          <input
            type="date"
            id="dob"
            name="dob"
            required
            value={formData.dob}
            onChange={handleInputChange}
            className={styles.inputField}
          />
          {fieldErrors.dob && <span className={styles.fieldError}>{fieldErrors.dob}</span>}
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="phone" className={styles.inputLabel}>
            {t("profile.phoneNumber", "Phone Number")}
          </label>
          <input
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            id="phone"
            name="phone"
            placeholder={PHONE_PLACEHOLDER}
            required
            maxLength={24}
            value={formData.phone}
            onChange={(e) => {
              const formatted = formatPhoneInputLive(e.target.value);
              setFormData((prev) => ({ ...prev, phone: formatted }));
              if (fieldErrors.phone) {
                setFieldErrors((prev) => {
                  const next = { ...prev };
                  delete next.phone;
                  return next;
                });
              }
            }}
            onBlur={() => {
              const normalized = normalizePhoneToE164(formData.phone, formData.country);
              if (normalized && normalized !== formData.phone) {
                setFormData((prev) => ({ ...prev, phone: normalized }));
              }
            }}
            className={styles.inputField}
          />
          <span className={controlStyles.phoneFormatHint}>
            {PHONE_FORMAT_HINT}
          </span>
          {fieldErrors.phone && <span className={styles.fieldError}>{fieldErrors.phone}</span>}
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="gender" className={styles.inputLabel}>
            {t("ad.gender", "Gender")}
          </label>
          <CustomSelect
            id="gender"
            name="gender"
            value={formData.gender}
            onChange={(val) => {
              setFormData((prev) => ({ ...prev, gender: val }));
              if (fieldErrors.gender) {
                setFieldErrors((prev) => {
                  const next = { ...prev };
                  delete next.gender;
                  return next;
                });
              }
            }}
            options={[
              { value: "male", label: t("ad.genderMale", "Male") },
              { value: "female", label: t("ad.genderFemale", "Female") },
            ]}
            placeholder={t("ad.gender", "Select Gender")}
          />
          {fieldErrors.gender && <span className={styles.fieldError}>{fieldErrors.gender}</span>}
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="employment" className={styles.inputLabel}>
            {t("profile.employmentStatus", "Employment Status")}
          </label>
          <CustomSelect
            id="employment"
            name="employment"
            value={formData.employment}
            onChange={(val) => {
              setFormData((prev) => ({ ...prev, employment: val }));
              if (fieldErrors.employment) {
                setFieldErrors((prev) => {
                  const next = { ...prev };
                  delete next.employment;
                  return next;
                });
              }
            }}
            options={[
              { value: "employed", label: t("form.empEmployed", "Employed") },
              { value: "student", label: t("form.empStudent", "Student") },
              { value: "unemployed", label: t("form.empUnemployed", "Unemployed") },
              { value: "freelancer", label: t("form.empFreelancer", "Freelancer") },
              { value: "entrepreneur", label: t("form.empEntrepreneur", "Entrepreneur") },
              { value: "retired", label: t("form.empRetired", "Retired") },
            ]}
            placeholder={t("profile.employmentStatus", "Select Employment")}
          />
        </div>

        <div className={styles.inputGroupFull}>
          <LocationSelector
            email={email}
            country={formData.country}
            state={formData.state}
            location={formData.location}
            onChange={({ country, state, location }) =>
              setFormData((prev) => ({ ...prev, country, state, location }))
            }
            inputClass={styles.inputField}
            labelClass={styles.inputLabel}
            groupClass={styles.inputGroup}
            cityGroupClass={styles.inputGroupFull}
            cityLabel="City/Location details"
            gpsEnforced={true}
          />
          {(!formData.country || !formData.state || !formData.location) && (
            <div className={controlStyles.locationNotice}>
              <AlertCircle size={15} className={controlStyles.noticeIcon} />
              <span>
                {t(
                  "setup.locationOptional",
                  "Optional at setup. Location verification is required later for localized campaigns and rewards."
                )}
              </span>
            </div>
          )}
        </div>

        <div className={styles.inputGroupFull}>
          <label htmlFor="businessName" className={styles.inputLabel}>
            {t("profile.businessName", "Business Name (Optional)")}
          </label>
          <input
            type="text"
            id="businessName"
            name="businessName"
            placeholder="e.g. ABC Ltd"
            maxLength={25}
            value={formData.businessName}
            onChange={handleInputChange}
            className={styles.inputField}
          />
        </div>

        <div className={styles.inputGroupFull}>
          <label htmlFor="bio" className={styles.inputLabel}>
            {t("prof.bioLabel", "Bio")}
          </label>
          <textarea
            id="bio"
            name="bio"
            placeholder="Tell us a bit about yourself..."
            maxLength={90}
            value={formData.bio}
            onChange={handleInputChange}
            className={styles.textareaField}
          />
        </div>
      </div>

      <TermsAgreementCheckbox
        id="profile-setup-terms"
        checked={goodwillAgreed}
        onChange={(checked) => {
          setGoodwillAgreed(checked);
          if (checked) {
            setTermsError(null);
            setErrorMessage(null);
          }
        }}
        instruction="Please read and review the terms and policies below, and tick the box if you accept:"
        terms={[
          { label: "Terms of Service", href: "/terms" },
          { label: "Privacy Policy", href: "/privacy" },
          { label: "Good Will & Community Guidelines", href: "/terms" },
        ]}
        checkboxLabel="I have read, reviewed, and accept the Terms of Service & Privacy Policy, and pledge to participate in good will and fair attention exchange."
        errorMessage={termsError}
        required
      />

      <div className={styles.buttonGroup}>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.02 }}
          transition={{ type: "spring", stiffness: 450, damping: 25 }}
          type="button"
          onClick={onLogout}
          className={`${styles.backBtn} ${styles.logoutBtn}`}
        >
          {t("nav.logout", "Logout")}
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.02 }}
          transition={{ type: "spring", stiffness: 450, damping: 25 }}
          type="button"
          onClick={onNext}
          className={styles.nextBtn}
        >
          {t("setup.nextStep", "Next Step")}
        </motion.button>
      </div>
    </div>
  );
}
