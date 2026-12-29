"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import { AlertCircle } from "lucide-react";
import styles from "./page.module.css";
import FormStepProgress from "@/components/ui/FormStepProgress";
import Button from "@/components/ui/Button";
import { categoryTargetingMap, TARGETING_DIMENSIONS, type AdCategory } from "@/lib/categoryTargetingMap";
import { isAdminEmail } from "@/lib/adminHelper";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { formatCurrency as globalFormatCurrency, getLocalizedAdFloorRate } from "@/lib/utils/currency";
import { useI18n } from "@/lib/i18n/I18nProvider";
import NoticeModal from "@/components/MyAds/NoticeModal";

import {
  AUTO_BROADEN_REQUIRED_MESSAGE,
  isAutoBroadenDeclined,
} from "@/lib/ads/savedAudience";
import {
  Session,
  MultiStepAdFormProps,
  steps,
  Category,
  normalizePrivacySafeCapacity,
} from "./types";
import {
  AdFormUserProfile,
  hasPendingQueueLimitReached,
  mergeFetchedAdProfile,
  normalizeAdInitialProfile,
  validateAdStep2Budget,
  validateAdStep3Creative,
} from "./adFormValidation";
import Step0Category from "./Step0Category";
import Step1Targeting from "./Step1Targeting";
import Step2Budget from "./Step2Budget";
import Step3Creative from "./Step3Creative";
import Step4Summary from "./Step4Summary";
import Step5Launch from "./Step5Launch";
import AdAccountSuspendedCard from "./AdAccountSuspendedCard";
import AdPendingLimitBanner from "./AdPendingLimitBanner";
import { useAdFormDraftAndEdit } from "./useAdFormDraftAndEdit";
import { useAdSubmission } from "./useAdSubmission";
import { useAdCapacityCheck } from "@/lib/hooks/useAdCapacityCheck";
import { fetchUserCampaignsShared } from "@/lib/campaignsClient";

export type { Session, MultiStepAdFormProps };

export default function MultiStepAdForm({ session, initialProfile }: MultiStepAdFormProps) {
  const { t } = useI18n();
  const effectiveEmail = session?.user?.email || initialProfile?.email || null;
  const translatedSteps = useMemo(
    () => [
      t("ad.stepCategory", steps[0]),
      t("ad.stepAudience", steps[1]),
      t("ad.stepBudget", steps[2]),
      t("ad.stepCreative", steps[3]),
      t("ad.stepSummary", steps[4]),
      t("ad.stepLaunch", steps[5]),
    ],
    [t]
  );

  const isAdmin = useMemo(() => {
    return Boolean((session?.user as any)?.isAdmin ?? isAdminEmail(effectiveEmail));
  }, [session?.user, effectiveEmail]);

  const [userProfile, setUserProfile] = useState<AdFormUserProfile | null>(() =>
    normalizeAdInitialProfile(initialProfile, effectiveEmail)
  );

  const advertiserCountry = userProfile?.country || null;
  const formatCurrency = (amount: number | string) => globalFormatCurrency(amount, advertiserCountry);

  const {
    editingId,
    isDeliveringActive,
    originalTotalCost,
    step,
    setStep,
    adType,
    setAdType,
    isBiddingEnabled,
    setIsBiddingEnabled,
    bidPrice,
    setBidPrice,
    isAiContent,
    setIsAiContent,
    formSelections,
    setFormSelections,
    clearDraft,
    discardDraft,
    exitEditMode,
    hasDraft,
  } = useAdFormDraftAndEdit(effectiveEmail, advertiserCountry);

  const [agreedToPolicy, setAgreedToPolicy] = useState(false);
  const [showPaymentConfirmModal, setShowPaymentConfirmModal] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"card" | "wallet">("card");

  const optionsMap = useMemo(
    () => categoryTargetingMap[adType as AdCategory] ?? categoryTargetingMap["individual"],
    [adType]
  );

  const activeCategories = useMemo(
    () => TARGETING_DIMENSIONS.filter((dim) => optionsMap[dim]?.length > 0),
    [optionsMap]
  );

  const [adAccountRestriction, setAdAccountRestriction] = useState<{
    restricted: boolean;
    status: string;
    reason: string;
    until: string | null;
  }>({ restricted: false, status: "", reason: "", until: null });

  useEffect(() => {
    if (!effectiveEmail) return;
    const controller = new AbortController();
    const fetchUserProfile = async () => {
      try {
        const res = await fetch("/api/profile", {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (res.ok) {
          const data = await res.json();
          setUserProfile((prev) => mergeFetchedAdProfile(prev, data, effectiveEmail));

          const status = data.ad_account_status;
          const until = data.ad_ban_until;
          const reason = data.ad_ban_reason || "";
          const isTempBanned = status === "temp_banned" && until && new Date(until).getTime() > Date.now();
          const isPermBanned = status === "perm_banned";
          const isDeactivated = status === "deactivated";

          if (isTempBanned || isPermBanned || isDeactivated) {
            setAdAccountRestriction({
              restricted: true,
              status: isTempBanned ? "temp_banned" : isPermBanned ? "perm_banned" : "deactivated",
              reason,
              until,
            });
          }
        }
      } catch (e: unknown) {
        if ((e as Error)?.name === "AbortError") return;
        console.error("Error fetching user profile:", e);
      }
    };
    void fetchUserProfile();
    return () => {
      controller.abort();
    };
  }, [effectiveEmail]);

  const toggleSelection = (type: Category, value: string) => {
    setFormSelections((prev) => {
      const list = prev[type] || [];
      const updated = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
      return { ...prev, [type]: updated };
    });
  };

  const toggleEmploymentStatus = (status: string) => {
    setFormSelections((prev) => {
      const currentList = Array.isArray(prev.employmentStatus)
        ? prev.employmentStatus
        : prev.employmentStatus
        ? (prev.employmentStatus as string).split(",").map((s) => s.trim())
        : [];

      let updated: string[];
      if (currentList.includes(status)) {
        updated = currentList.filter((s) => s !== status);
      } else {
        if (currentList.length >= 4) {
          showAppleAlert("You can select up to 4 employment statuses.", "warning");
          return prev;
        }
        updated = [...currentList, status];
      }
      return { ...prev, employmentStatus: updated };
    });
  };

  const handleTargetAll = (cat: Category, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    const allOptions = optionsMap[cat] ?? [];
    setFormSelections((prev) => {
      const currentList = prev[cat] || [];
      const isAllSelected = allOptions.length > 0 && allOptions.every((opt) => currentList.includes(opt));
      return {
        ...prev,
        [cat]: isAllSelected ? [] : [...allOptions],
      };
    });
  };

  const calculateTotalCostPerImpression = () => {
    if (isAdmin) return 0;
    const floorRate = getLocalizedAdFloorRate(adType, advertiserCountry);
    let baseRate = floorRate;
    if (isBiddingEnabled && bidPrice > 0) {
      baseRate = Math.max(floorRate, bidPrice);
    }
    return baseRate;
  };

  const [hasSetAttentions, setHasSetAttentions] = useState<boolean>(false);
  const [savedAudienceVisible, setSavedAudienceVisible] = useState<boolean>(false);
  const prevEditingIdRef = useRef<string | null>(editingId);

  useEffect(() => {
    const wasEditing = Boolean(prevEditingIdRef.current);
    prevEditingIdRef.current = editingId;
    if (editingId || step >= 3 || (step === 2 && Number(formSelections.impressions) !== 100)) {
      setHasSetAttentions(true);
    } else if (wasEditing && !editingId && step < 3 && Number(formSelections.impressions) === 100) {
      setHasSetAttentions(false);
    } else if (!editingId && step === 0 && !hasDraft) {
      setHasSetAttentions(false);
    }
  }, [editingId, step, formSelections.impressions, hasDraft]);

  const calculateTotalCost = () => {
    if (isAdmin) return 0;
    return Number((calculateTotalCostPerImpression() * formSelections.impressions).toFixed(2));
  };

  const { capacity, checkingCapacity, retryCapacityCheck } = useAdCapacityCheck({
    enabled:
      !isAdmin &&
      ((hasSetAttentions && step === 1) ||
        (step >= 2 && Number(formSelections.impressions) >= 100)),
    impressions: formSelections.impressions,
    campaignDays: formSelections.campaignDays,
    userFrequencyCap: formSelections.userFrequencyCap,
    targetingAll: formSelections.targetingAll,
    country: formSelections.country,
    state: formSelections.state,
    province:
      formSelections.targetLocations && formSelections.targetLocations.length > 0
        ? formSelections.targetLocations.join("; ")
        : formSelections.province,
    gender: formSelections.gender,
    ageRange: formSelections.ageRange,
    employmentStatus: formSelections.employmentStatus,
    industry: formSelections.industry,
    interest: formSelections.interest,
    lifestyle: formSelections.lifestyle,
    behavior: formSelections.behavior,
    personality: formSelections.personality,
  });

  const normalizedCapacity = useMemo(
    () => (isAdmin ? null : normalizePrivacySafeCapacity(capacity)),
    [isAdmin, capacity]
  );

  const {
    isSubmitting,
    stepError,
    setStepError,
    noticeModal,
    setNoticeModal,
    pendingLimitReached,
    setPendingLimitReached,
    handleInitiateSubmit,
    submitAd,
  } = useAdSubmission({
    session,
    isAdmin,
    editingId,
    isDeliveringActive,
    savedAudienceVisible,
    originalTotalCost,
    formSelections,
    adType,
    isBiddingEnabled,
    bidPrice,
    isAiContent,
    paymentMethod,
    userProfile,
    agreedToPolicy,
    canPublish: isAdmin ? true : normalizedCapacity?.canPublish ?? true,
    checkingCapacity: isAdmin ? false : checkingCapacity,
    calculateTotalCost,
    calculateTotalCostPerImpression,
    formatCurrency,
    onDraftClear: () => clearDraft(true),
  });

  const [, setFraudSummary] = useState<{
    totalIntercepted: number;
    campaignCount: number;
    loaded: boolean;
  }>({ totalIntercepted: 0, campaignCount: 0, loaded: false });

  useEffect(() => {
    if (!effectiveEmail) return;
    let active = true;
    fetchUserCampaignsShared(effectiveEmail, false)
      .then((data) => {
        if (!active || !data) return;
        const queueList = Array.isArray(data?.adsQueue || data?.reviewAds)
          ? (data?.adsQueue || data?.reviewAds)
          : [];
        const activeList = Array.isArray(data?.adsActive) ? data.adsActive : [];
        const seenIds = new Set<string>();
        let totalIntercepted = 0;
        let campaignCount = 0;
        for (const item of [...activeList, ...queueList]) {
          const id = String(item?.id || "");
          if (id && seenIds.has(id)) continue;
          if (id) seenIds.add(id);
          campaignCount += 1;
          totalIntercepted += Math.max(0, Number(item?.fraud_intercepted_count || 0));
        }
        totalIntercepted = Math.max(
          totalIntercepted,
          Number(data?.analyticsSummary?.totalFraudIntercepted || 0)
        );
        setFraudSummary({ totalIntercepted, campaignCount, loaded: true });

        if (!editingId && hasPendingQueueLimitReached(queueList)) {
          setPendingLimitReached(true);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveEmail, editingId, setPendingLimitReached]);

  const validateStep2 = (): boolean => {
    setStepError("");
    const err = validateAdStep2Budget(formSelections, isAdmin, normalizedCapacity);
    if (err) {
      setStepError(err);
      return false;
    }
    return true;
  };

  const validateStep3 = (): boolean => {
    setStepError("");
    const err = validateAdStep3Creative(formSelections, adType);
    if (err) {
      setStepError(err);
      return false;
    }
    return true;
  };

  if (adAccountRestriction.restricted) {
    return <AdAccountSuspendedCard adAccountRestriction={adAccountRestriction} />;
  }

  return (
    <div className={styles.pageWrapper}>
      <div className={styles.adFormContainer}>
        <FormStepProgress
          className={styles.adStepProgress}
          steps={translatedSteps}
          currentStep={step}
          onStepClick={(idx) => {
            setStepError("");
            setStep(idx);
          }}
        />

        <div className={styles.pageHeaderGroup}>
          <h1 className={styles.pageHeading}>
            {editingId ? t("ad.editCampaign", "Edit Campaign") : t("ad.newCampaign", "New Campaign")}
          </h1>
          <p className={styles.pageSubtitle}>
            {editingId
              ? t("ad.editSubtitle", "Update targeting, creative, or duration.")
              : t("ad.newSubtitle", "Target verified audiences across the feed.")}
          </p>
        </div>

        {editingId && (
          <div className={styles.editingSwitchWrapper}>
            <button
              type="button"
              onClick={exitEditMode}
              className={styles.switchCampaignBtn}
            >
              {t("ad.switchToCreate", "Switch to Create New Campaign")}
            </button>
          </div>
        )}

        {!editingId && hasDraft && (
          <div className={styles.editingSwitchWrapper}>
            <button
              type="button"
              onClick={discardDraft}
              className={styles.switchCampaignBtn}
            >
              {t("common.discardDraft", "Discard Draft")}
            </button>
          </div>
        )}

        <AdPendingLimitBanner pendingLimitReached={pendingLimitReached} editingId={editingId} />

        {step === 0 && (
          <Step0Category adType={adType} setAdType={setAdType} formatCurrency={formatCurrency} country={advertiserCountry} />
        )}

        {step === 1 && (
          <Step1Targeting
            adType={adType}
            activeCategories={activeCategories as Category[]}
            optionsMap={optionsMap}
            formSelections={formSelections}
            toggleSelection={toggleSelection}
            handleTargetAll={handleTargetAll}
            capacity={isAdmin || !hasSetAttentions ? null : capacity}
            checkingCapacity={isAdmin || !hasSetAttentions ? false : checkingCapacity}
            hasSetAttentions={hasSetAttentions}
            isEditingActive={Boolean(editingId && isDeliveringActive)}
            onSavedAudienceVisibilityChange={setSavedAudienceVisible}
            onRetargetSpecChange={(next) => {
              setFormSelections((prev) => ({ ...prev, retargetSpec: next }));
              if (!next || !isAutoBroadenDeclined(next)) {
                setStepError((prev) =>
                  prev === AUTO_BROADEN_REQUIRED_MESSAGE ? "" : prev
                );
              }
            }}
          />
        )}

        {step === 2 && (
          <Step2Budget
            formSelections={formSelections}
            setFormSelections={setFormSelections}
            userProfile={userProfile}
            toggleEmploymentStatus={toggleEmploymentStatus}
            capacity={isAdmin ? null : capacity}
            checkingCapacity={isAdmin ? false : checkingCapacity}
            onRetryCapacity={isAdmin ? undefined : retryCapacityCheck}
            hasSetAttentions={hasSetAttentions || step >= 2}
            onAttentionsTouched={() => setHasSetAttentions(true)}
          />
        )}

        {step === 3 && (
          <Step3Creative
            formSelections={formSelections}
            setFormSelections={setFormSelections}
            adType={adType}
            isAdmin={isAdmin}
            capacity={isAdmin ? null : capacity}
            checkingCapacity={isAdmin ? false : checkingCapacity}
            onRetryCapacity={isAdmin ? undefined : retryCapacityCheck}
          />
        )}

        {step === 4 && (
          <Step4Summary
            formSelections={formSelections}
            adType={adType}
            country={advertiserCountry}
            userProfile={userProfile}
            formatCurrency={formatCurrency}
            calculateTotalCostPerImpression={calculateTotalCostPerImpression}
            calculateTotalCost={calculateTotalCost}
            isBiddingEnabled={isBiddingEnabled}
            setIsBiddingEnabled={setIsBiddingEnabled}
            bidPrice={bidPrice}
            setBidPrice={setBidPrice}
            capacity={isAdmin ? null : capacity}
            showSavedAudience={savedAudienceVisible || Boolean(editingId && isDeliveringActive)}
          />
        )}

        {step === 5 && (
          <Step5Launch
            formSelections={formSelections}
            adType={adType}
            isAdmin={isAdmin}
            paymentMethod={paymentMethod}
            setPaymentMethod={setPaymentMethod}
            userProfile={userProfile}
            sessionImage={session?.user?.image || null}
            formatCurrency={formatCurrency}
            isAiContent={isAiContent}
            setIsAiContent={setIsAiContent}
            agreedToPolicy={agreedToPolicy}
            setAgreedToPolicy={setAgreedToPolicy}
            isSubmitting={isSubmitting}
            handleInitiateSubmit={handleInitiateSubmit}
            showPaymentConfirmModal={showPaymentConfirmModal}
            setShowPaymentConfirmModal={setShowPaymentConfirmModal}
            submitAd={submitAd}
            calculateTotalCost={calculateTotalCost}
            capacity={isAdmin ? null : capacity}
            checkingCapacity={isAdmin ? false : checkingCapacity}
          />
        )}

        <div className={styles.buttonGroup}>
          {step > 0 && (
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={isSubmitting}
              onClick={() => {
                setStepError("");
                setStep(step - 1);
              }}
            >
              {t("common.back", "Back")}
            </Button>
          )}
          {stepError && !stepError.includes("limit of 2") && (
            <span className={styles.stepValidationError}>
              <AlertCircle size={14} color="var(--danger)" /> {stepError}
            </span>
          )}
          {step < 5 && (
            <Button
              type="button"
              variant="primary"
              size="md"
              loading={step >= 2 && !isAdmin && checkingCapacity}
              disabled={isSubmitting}
              onClick={() => {
                if (
                  step === 1 &&
                  (savedAudienceVisible || Boolean(editingId && isDeliveringActive)) &&
                  isAutoBroadenDeclined(formSelections.retargetSpec)
                ) {
                  setStepError(AUTO_BROADEN_REQUIRED_MESSAGE);
                  return;
                }
                if (step === 2) {
                  setHasSetAttentions(true);
                  if (!validateStep2()) return;
                }
                if (step >= 2 && !isAdmin) {
                  if (checkingCapacity) {
                    setStepError(t("ad.checkingAvailability", "Checking audience availability. Please wait a moment."));
                    return;
                  }
                  if (normalizedCapacity?.telemetryAvailable && !normalizedCapacity.canPublish) {
                    setStepError(
                      normalizedCapacity.message ||
                        "Insufficient audience capacity for the requested attentions."
                    );
                    return;
                  }
                }
                if (step === 3 && !validateStep3()) return;
                setStepError("");
                setStep(step + 1);
              }}
            >
              {t("common.next", "Next")}
            </Button>
          )}
        </div>
      </div>
      <NoticeModal notice={noticeModal} onClose={() => setNoticeModal(null)} />
    </div>
  );
}
