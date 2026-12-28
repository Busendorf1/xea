"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import styles from "./updateStyles";
import { ProfileSkeleton } from "@/components/ui/PageSkeletons";
import Button from "@/components/ui/Button";
import { CheckCircle2, AlertCircle, Clock } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import FormStepProgress from "@/components/ui/FormStepProgress";
import FairAttentionModal from "@/components/ui/FairAttentionModal";
import ProofOfLocationModal from "@/components/ui/ProofOfLocationModal";

import UpdatePersonalStep from "./UpdatePersonalStep";
import UpdateDemographicsStep from "./UpdateDemographicsStep";
import UpdateTargetingStep from "./UpdateTargetingStep";
import UpdateReviewStep from "./UpdateReviewStep";
import {
  useUpdateProfile,
  UPDATE_STEPS,
  type UserProfileData,
} from "./useUpdateProfile";

export {
  UpdatePersonalStep,
  UpdateDemographicsStep,
  UpdateTargetingStep,
  UpdateReviewStep,
};
export type { UserProfileData };

interface Props {
  email: string;
}

const CooldownBanner = React.memo(function CooldownBanner({
  nextAvailableMs,
  onExpire,
}: {
  nextAvailableMs: number;
  onExpire: () => void;
}) {
  const { t } = useI18n();
  const [countdownText, setCountdownText] = useState("");

  useEffect(() => {
    const updateCountdown = () => {
      const diff = nextAvailableMs - Date.now();
      if (diff <= 0) {
        setCountdownText("");
        onExpire();
      } else {
        const days = Math.floor(diff / (1000 * 60 * 60 * 24));
        const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((diff % (1000 * 60)) / 1000);
        setCountdownText(`${days}d ${hours}h ${minutes}m ${seconds}s`);
      }
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [nextAvailableMs, onExpire]);

  if (!countdownText) return null;

  return (
    <div className={styles.cooldownBanner}>
      <Clock size={16} className={styles.flexShrink0} />
      <span>{t("profile.nextUpdateIn", "Next update available in:")} </span>
      <span className={styles.cooldownCountdown}>{countdownText}</span>
    </div>
  );
});

export default function Update({ email }: Props) {
  const { t } = useI18n();
  const translatedSteps = useMemo(
    () => [
      t("profile.stepPersonal", UPDATE_STEPS[0]),
      t("profile.stepDemographics", UPDATE_STEPS[1]),
      t("profile.stepTargeting", UPDATE_STEPS[2]),
      t("profile.stepReview", UPDATE_STEPS[3]),
    ],
    [t]
  );
  const {
    isAdmin,
    currentStep,
    setCurrentStep,
    dbProfile,
    formData,
    setFormData,
    loading,
    isSaving,
    status,
    setStatus,
    openDropdowns,
    toggleDropdown,
    imageFile,
    setImageFile,
    nextAvailableMs,
    timeRemaining,
    goodwillAgreed,
    setGoodwillAgreed,
    termsError,
    setTermsError,
    showProofOfLocationModal,
    setShowProofOfLocationModal,
    capNotice,
    validateStep,
    handleNextStep,
    handlePrevStep,
    fetchProfile,
    handleCooldownExpire,
    handleChange,
    handleUpdate,
    handleClearAll,
  } = useUpdateProfile(email);

  if (loading) {
    return <ProfileSkeleton />;
  }
  if (!dbProfile) {
    return (
      <div className={styles.profileContainer}>
        <div className={`${styles.statusBanner} ${styles.statusBannerError}`}>
          <AlertCircle size={18} color="#ef4444" />
          <span>{status || "Profile not found."}</span>
        </div>
        <Button type="button" variant="primary" size="md" className={styles.nextBtn} onClick={fetchProfile}>
          {t("common.retry", "Retry")}
        </Button>
      </div>
    );
  }

  const isFormDisabled = !isAdmin && timeRemaining !== null && timeRemaining > 0;

  return (
    <div className={styles.profileContainer}>
      <FairAttentionModal onAccept={() => setGoodwillAgreed(true)} />
      <FormStepProgress
        steps={translatedSteps}
        currentStep={currentStep}
        onStepClick={(idx) => {
          if (isSaving) return;
          if (idx <= currentStep || validateStep(currentStep)) {
            setStatus(null);
            setCurrentStep(idx);
          }
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
      />

      <h1 className={styles.update}>{t("profile.updateTitle", "Update Profile")}</h1>

      {isAdmin && (
        <div className={styles.adminPrivilegeBanner}>
          
          <span>{t("prof.adminBypass", "Admin Privilege: Unlimited profile updates (15-day cooldown bypassed)")}</span>
        </div>
      )}

      {isFormDisabled && nextAvailableMs && (
        <CooldownBanner
          nextAvailableMs={nextAvailableMs}
          onExpire={handleCooldownExpire}
        />
      )}

      <AnimatePresence>
        {status && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{
              opacity: 1,
              y: 0,
              scale: 1,
              x:
                status.includes("Failed") ||
                status.includes("required") ||
                status.includes("blocked")
                  ? [-6, 6, -4, 4, -2, 2, 0]
                  : 0,
            }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.35, ease: "easeOut" }}
            className={`${styles.statusBanner} ${
              status.includes("Successful")
                ? styles.statusBannerSuccess
                : status.includes("Failed") ||
                  status.includes("required") ||
                  status.includes("blocked") ||
                  status.includes("only update")
                ? styles.statusBannerError
                : styles.statusBannerInfo
            }`}
          >
            {status.includes("Successful") ? (
              <CheckCircle2 size={18} color="#10b981" />
            ) : (
              <AlertCircle
                size={18}
                color={status.includes("Failed") ? "#ef4444" : "var(--primary)"}
              />
            )}
            <span>{status}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {currentStep === 0 && (
        <UpdatePersonalStep
          dbProfile={dbProfile}
          formData={formData}
          handleChange={handleChange}
          setFormData={setFormData}
          isFormDisabled={isFormDisabled}
        />
      )}

      {currentStep === 1 && (
        <UpdateDemographicsStep
          dbProfile={dbProfile}
          formData={formData}
          setFormData={setFormData}
          isFormDisabled={isFormDisabled}
          imageFile={imageFile}
          setImageFile={setImageFile}
        />
      )}

      {currentStep === 2 && (
        <UpdateTargetingStep
          dbProfile={dbProfile}
          formData={formData}
          handleChange={handleChange}
          openDropdowns={openDropdowns}
          toggleDropdown={toggleDropdown}
          handleClearAll={handleClearAll}
          capNotice={capNotice}
          isFormDisabled={isFormDisabled}
          timeRemaining={timeRemaining}
        />
      )}

      {currentStep === 3 && (
        <UpdateReviewStep
          dbProfile={dbProfile}
          formData={formData}
          imageFile={imageFile}
          goodwillAgreed={goodwillAgreed}
          setGoodwillAgreed={setGoodwillAgreed}
          termsError={termsError}
          setTermsError={setTermsError}
          setStatus={setStatus}
        />
      )}

      <div className={styles.stepNavigationRow}>
        {currentStep > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="md"
            className={styles.prevBtn}
            onClick={handlePrevStep}
            disabled={loading || isSaving}
          >
            {t("prof.prevStep", "Previous Step")}
          </Button>
        )}

        {currentStep < UPDATE_STEPS.length - 1 ? (
          <Button
            type="button"
            variant="primary"
            size="md"
            className={styles.nextBtn}
            onClick={handleNextStep}
            disabled={isFormDisabled || isSaving}
          >
            {formatUiTemplate(t("prof.continueTo", "Continue to {step}"), {
              step: translatedSteps[currentStep + 1] || UPDATE_STEPS[currentStep + 1],
            })}
          </Button>
        ) : (
          <Button
            type="button"
            variant="primary"
            size="md"
            loading={isSaving}
            className={`${styles.nextBtn} ${
              isFormDisabled ? styles.submitBtnDisabled : styles.submitBtnActive
            }`}
            onClick={handleUpdate}
            disabled={loading || isSaving || isFormDisabled}
          >
            {isFormDisabled
              ? t("prof.lockedCooldown", "Locked (Cooldown)")
              : t("prof.saveProfile", "Save Profile")}
          </Button>
        )}
      </div>

      <ProofOfLocationModal
        email={email || dbProfile?.email}
        user={{
          country: formData.country || dbProfile?.country,
          state: formData.state || dbProfile?.state,
          location: formData.location || dbProfile?.location,
        }}
        autoCheck={false}
        forceOpen={showProofOfLocationModal}
        onVerified={(verifiedLoc) => {
          setFormData((prev) => ({
            ...prev,
            country: verifiedLoc.country,
            state: verifiedLoc.state,
            location: verifiedLoc.location,
          }));
          setShowProofOfLocationModal(false);
          setCurrentStep(1);
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
      />
    </div>
  );
}
