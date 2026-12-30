"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertCircle, ChevronUp, Info } from "lucide-react";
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
import {
  COMPOSER_STAGES,
  formatRelativeDraftAge,
  legacyStepToStage,
  stageToLegacyStep,
} from "./adStageHelpers";
import Step0Category from "./Step0Category";
import Step1Targeting from "./Step1Targeting";
import Step2Budget from "./Step2Budget";
import Step2DemographicsCard from "./Step2DemographicsCard";
import Step3Creative from "./Step3Creative";
import Step4Summary from "./Step4Summary";
import Step5Launch from "./Step5Launch";
import AdStudioRail, { type StudioRailTab } from "./AdStudioRail";
import MobileSummarySheet from "./MobileSummarySheet";
import AdAccountSuspendedCard from "./AdAccountSuspendedCard";
import AdPendingLimitBanner from "./AdPendingLimitBanner";
import { useAdFormDraftAndEdit } from "./useAdFormDraftAndEdit";
import { useAdSubmission } from "./useAdSubmission";
import { useAdCapacityCheck } from "@/lib/hooks/useAdCapacityCheck";
import { fetchUserCampaignsShared } from "@/lib/campaignsClient";
import type { UserAdCreditRecord } from "@/lib/ads/adCredits";

const AttentionMarketTicker = dynamic(() => import("./AttentionMarketTicker"), { ssr: false });

export type { Session, MultiStepAdFormProps };

export default function MultiStepAdForm({ session, initialProfile }: MultiStepAdFormProps) {
  const { t } = useI18n();
  const prefersReducedMotion = useReducedMotion();
  const effectiveEmail = session?.user?.email || initialProfile?.email || null;

  const translatedStages = useMemo(
    () => [...COMPOSER_STAGES],
    []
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

  const stage = legacyStepToStage(step);
  const [maxVisitedStage, setMaxVisitedStage] = useState<number>(stage);
  const [railTab, setRailTab] = useState<StudioRailTab>("summary");
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [clockTick, setClockTick] = useState(0);
  const topAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMaxVisitedStage((prev) => (editingId ? COMPOSER_STAGES.length - 1 : Math.max(prev, stage)));
    if (stage === 2 || stage === 3) {
      setRailTab("preview");
    }
  }, [stage, editingId]);

  useEffect(() => {
    if (!hasDraft || editingId) {
      setLastSavedAt(null);
      return;
    }
    const timer = window.setTimeout(() => setLastSavedAt(Date.now()), 420);
    return () => window.clearTimeout(timer);
  }, [hasDraft, editingId, formSelections, adType, isBiddingEnabled, bidPrice, isAiContent, step]);

  useEffect(() => {
    if (!lastSavedAt) return;
    const interval = window.setInterval(() => setClockTick((c) => c + 1), 15_000);
    return () => window.clearInterval(interval);
  }, [lastSavedAt]);

  const draftStatusLabel = useMemo(
    () => formatRelativeDraftAge(lastSavedAt),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lastSavedAt, clockTick]
  );

  const goToStage = (nextStage: number) => {
    const clamped = Math.max(0, Math.min(COMPOSER_STAGES.length - 1, nextStage));
    setStepError("");
    setStep(stageToLegacyStep(clamped));
    if (typeof window !== "undefined") {
      topAnchorRef.current?.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "start" });
    }
  };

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
  const [adCredit, setAdCredit] = useState<UserAdCreditRecord | null>(null);
  const [useAdCredit, setUseAdCredit] = useState<boolean>(false);
  const prevEditingIdRef = useRef<string | null>(editingId);

  useEffect(() => {
    if (!effectiveEmail || isAdmin || editingId) {
      setAdCredit(null);
      setUseAdCredit(false);
      return;
    }
    let active = true;
    fetch("/api/ad-credits", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active) return;
        const c = d?.credit || null;
        const avail = c && c.status === "available" ? c : null;
        setAdCredit(avail);
        if (avail && typeof window !== "undefined") {
          let wantsQuickUse = false;
          try {
            const sp = new URLSearchParams(window.location.search);
            if (sp.get("useAdCredit") === "1") wantsQuickUse = true;
            if (sessionStorage.getItem("paayh_use_ad_credit") === "1") {
              wantsQuickUse = true;
              sessionStorage.removeItem("paayh_use_ad_credit");
            }
          } catch {}
          if (wantsQuickUse) {
            setUseAdCredit(true);
            setIsBiddingEnabled(false);
            setBidPrice(0);
            setHasSetAttentions(true);
            setFormSelections((prev) => ({
              ...prev,
              impressions: Number(avail.total_attentions),
              userFrequencyCap: Number(avail.frequency_cap),
              campaignDays: Number(avail.campaign_days),
            }));
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveEmail, isAdmin, editingId, setBidPrice, setIsBiddingEnabled, setFormSelections]);

  const handleToggleUseAdCredit = (next: boolean) => {
    if (!adCredit) {
      setUseAdCredit(false);
      return;
    }
    setUseAdCredit(next);
    if (next) {
      setIsBiddingEnabled(false);
      setBidPrice(0);
      setHasSetAttentions(true);
      setFormSelections((prev) => ({
        ...prev,
        impressions: Number(adCredit.total_attentions),
        userFrequencyCap: Number(adCredit.frequency_cap),
        campaignDays: Number(adCredit.campaign_days),
      }));
    }
  };

  useEffect(() => {
    const wasEditing = Boolean(prevEditingIdRef.current);
    prevEditingIdRef.current = editingId;
    if (
      editingId ||
      stage >= 2 ||
      (stage >= 1 && Number(formSelections.impressions) >= 100)
    ) {
      setHasSetAttentions(true);
    } else if (wasEditing && !editingId && stage < 2 && Number(formSelections.impressions) === 100) {
      setHasSetAttentions(false);
    } else if (!editingId && stage === 0 && !hasDraft) {
      setHasSetAttentions(false);
    }
  }, [editingId, stage, formSelections.impressions, hasDraft]);

  const calculateTotalCost = () => {
    if (isAdmin || (useAdCredit && adCredit)) return 0;
    return Number((calculateTotalCostPerImpression() * formSelections.impressions).toFixed(2));
  };

  const { capacity, checkingCapacity, retryCapacityCheck } = useAdCapacityCheck({
    enabled:
      !isAdmin &&
      ((hasSetAttentions && stage === 0) ||
        (stage >= 1 && Number(formSelections.impressions) >= 100)),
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
    unmonetizedOnly: Boolean(useAdCredit && adCredit && !editingId),
  });

  const normalizedCapacity = useMemo(
    () => (isAdmin ? null : normalizePrivacySafeCapacity(capacity)),
    [isAdmin, capacity]
  );

  const isUsingAdCredit = Boolean(useAdCredit && adCredit && !editingId);
  const bypassCapacityGate = isAdmin || isUsingAdCredit;

  useEffect(() => {
    if (!isUsingAdCredit || !adCredit) return;
    if (isBiddingEnabled) setIsBiddingEnabled(false);
    if (bidPrice !== 0) setBidPrice(0);
    const targetImp = Number(adCredit.total_attentions);
    const targetCap = Number(adCredit.frequency_cap);
    const targetDays = Number(adCredit.campaign_days);
    if (
      formSelections.impressions !== targetImp ||
      formSelections.userFrequencyCap !== targetCap ||
      formSelections.campaignDays !== targetDays
    ) {
      setFormSelections((prev) => ({
        ...prev,
        impressions: targetImp,
        userFrequencyCap: targetCap,
        campaignDays: targetDays,
      }));
    }
  }, [
    isUsingAdCredit,
    adCredit,
    isBiddingEnabled,
    bidPrice,
    formSelections.impressions,
    formSelections.userFrequencyCap,
    formSelections.campaignDays,
    setBidPrice,
    setIsBiddingEnabled,
    setFormSelections,
  ]);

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
    canPublish: bypassCapacityGate ? true : normalizedCapacity?.canPublish ?? true,
    checkingCapacity: bypassCapacityGate ? false : checkingCapacity,
    calculateTotalCost,
    calculateTotalCostPerImpression,
    formatCurrency,
    onDraftClear: () => clearDraft(true),
    adCredit: isUsingAdCredit ? adCredit : null,
  });

  useEffect(() => {
    if (!effectiveEmail) return;
    let active = true;
    fetchUserCampaignsShared(effectiveEmail, false)
      .then((data) => {
        if (!active || !data) return;
        const queueList = Array.isArray(data?.adsQueue || data?.reviewAds)
          ? data?.adsQueue || data?.reviewAds
          : [];
        if (!editingId && hasPendingQueueLimitReached(queueList)) {
          setPendingLimitReached(true);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveEmail, editingId, setPendingLimitReached]);

  const validateStageBudget = (): boolean => {
    setStepError("");
    const err = validateAdStep2Budget(formSelections, bypassCapacityGate, normalizedCapacity);
    if (err) {
      setStepError(err);
      return false;
    }
    return true;
  };

  const validateStageCreative = (): boolean => {
    setStepError("");
    const err = validateAdStep3Creative(formSelections, adType);
    if (err) {
      setStepError(err);
      return false;
    }
    return true;
  };

  const handleConfirmDiscardDraft = () => {
    setNoticeModal({
      title: "Discard Draft?",
      message:
        "This permanently removes your saved draft and any attached media files from this browser.",
      confirmText: "Discard Draft",
      cancelText: "Keep Editing",
      isDestructive: true,
      onConfirm: () => {
        discardDraft();
        setMaxVisitedStage(0);
        setLastSavedAt(null);
        setNoticeModal(null);
      },
    });
  };

  const handleContinue = () => {
    if (
      stage === 0 &&
      (savedAudienceVisible || Boolean(editingId && isDeliveringActive)) &&
      isAutoBroadenDeclined(formSelections.retargetSpec)
    ) {
      setStepError(AUTO_BROADEN_REQUIRED_MESSAGE);
      return;
    }
    if (stage === 1) {
      setHasSetAttentions(true);
      if (!validateStageBudget()) return;
    }
    if (stage >= 1 && !bypassCapacityGate) {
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
    if (stage === 2 && !validateStageCreative()) return;
    goToStage(stage + 1);
  };

  if (adAccountRestriction.restricted) {
    return <AdAccountSuspendedCard adAccountRestriction={adAccountRestriction} />;
  }

  const railSharedProps = {
    formSelections,
    adType,
    isAdmin,
    isBiddingEnabled,
    userProfile,
    sessionImage: session?.user?.image || null,
    formatCurrency,
    calculateTotalCostPerImpression,
    calculateTotalCost,
    capacity: isAdmin ? null : capacity,
    checkingCapacity: isAdmin ? false : checkingCapacity,
    onRetryCapacity: isAdmin ? undefined : retryCapacityCheck,
    hasSetAttentions: hasSetAttentions || stage >= 1,
    adCredit: isUsingAdCredit ? adCredit : null,
    activeTab: railTab,
    onTabChange: setRailTab,
  };

  return (
    <div ref={topAnchorRef} className={styles.pageWrapper}>
      <div className={styles.studioHeader}>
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

        <div className={styles.headerMetaActions}>
          {!editingId && hasDraft && (
            <>
              <span className={styles.draftSavedPill}>
                <span className={styles.draftSavedDot} aria-hidden="true" />
                <span>{draftStatusLabel}</span>
              </span>
              <button
                type="button"
                onClick={handleConfirmDiscardDraft}
                className={styles.switchCampaignBtn}
              >
                {t("common.discardDraft", "Discard")}
              </button>
            </>
          )}
          {editingId && (
            <button
              type="button"
              onClick={exitEditMode}
              className={styles.switchCampaignBtn}
            >
              {t("ad.switchToCreate", "Switch to Create New Campaign")}
            </button>
          )}
        </div>
      </div>

      <FormStepProgress
        className={styles.adStepProgress}
        steps={translatedStages}
        currentStep={stage}
        variant="monochrome"
        maxClickableStep={maxVisitedStage}
        onStepClick={(idx) => goToStage(idx)}
      />

      <AdPendingLimitBanner pendingLimitReached={pendingLimitReached} editingId={editingId} />

      <div className={styles.studioGrid}>
        <div className={styles.adFormContainer}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={`composer-stage-${stage}`}
              initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={prefersReducedMotion ? undefined : { opacity: 0, y: -4 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
              className={styles.stagePanel}
            >
              {stage === 0 && (
                <>
                  <Step0Category
                    adType={adType}
                    setAdType={setAdType}
                    formatCurrency={formatCurrency}
                    country={advertiserCountry}
                  />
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
                    hideCapacityBanner
                    onRetargetSpecChange={(next) => {
                      setFormSelections((prev) => ({ ...prev, retargetSpec: next }));
                      if (!next || !isAutoBroadenDeclined(next)) {
                        setStepError((prev) =>
                          prev === AUTO_BROADEN_REQUIRED_MESSAGE ? "" : prev
                        );
                      }
                    }}
                  />
                  <Step2DemographicsCard
                    formSelections={formSelections}
                    setFormSelections={setFormSelections}
                    toggleEmploymentStatus={toggleEmploymentStatus}
                  />
                  <Step2Budget
                    formSelections={formSelections}
                    setFormSelections={setFormSelections}
                    userProfile={userProfile}
                    toggleEmploymentStatus={toggleEmploymentStatus}
                    capacity={isAdmin ? null : capacity}
                    checkingCapacity={isAdmin ? false : checkingCapacity}
                    onRetryCapacity={isAdmin ? undefined : retryCapacityCheck}
                    hasSetAttentions={hasSetAttentions}
                    onAttentionsTouched={() => setHasSetAttentions(true)}
                    onlyLocation
                    hideInlineCapacity
                  />
                </>
              )}

              {stage === 1 && (
                <>
                  <Step2Budget
                    formSelections={formSelections}
                    setFormSelections={setFormSelections}
                    userProfile={userProfile}
                    toggleEmploymentStatus={toggleEmploymentStatus}
                    capacity={isAdmin ? null : capacity}
                    checkingCapacity={isAdmin ? false : checkingCapacity}
                    onRetryCapacity={isAdmin ? undefined : retryCapacityCheck}
                    hasSetAttentions={hasSetAttentions || stage >= 1}
                    onAttentionsTouched={() => setHasSetAttentions(true)}
                    adCredit={editingId || isAdmin ? null : adCredit}
                    useAdCredit={Boolean(useAdCredit && adCredit && !editingId)}
                    onToggleUseAdCredit={handleToggleUseAdCredit}
                    hideDemographics
                    hideLocation
                    hideInlineCapacity
                  />

                  <div className={styles.modernSectionCard}>
                    <div className={styles.modernSectionHeader}>
                      <span className={styles.modernSectionTitle}>
                        {t("bid.title", "Priority Spotlight Auction")}
                      </span>
                      <span className={styles.modernSectionBadge}>
                        {isUsingAdCredit
                          ? "Locked"
                          : isBiddingEnabled
                          ? t("bid.active", "Priority Active")
                          : t("bid.standard", "Standard Feed")}
                      </span>
                    </div>
                    <div className={styles.modernSectionBody}>
                      {isUsingAdCredit ? (
                        <div className={`${styles.capacityStatusBox} ${styles.capacityStatusAvailable}`} role="status">
                          <div className={styles.capacityStatusHeaderRow}>
                            <span className={`${styles.capacityBadgePill} ${styles.capacityBadgeAvailable}`}>
                              <Info size={12} />
                              <span>Free Ad Credit Mode</span>
                            </span>
                          </div>
                          <span>
                            Ad credits cannot be boosted, use bidding, or be combined with ad funds (₦0, shown exclusively to unmonetized users).
                          </span>
                        </div>
                      ) : (
                        <AttentionMarketTicker
                          selectedCategory={adType}
                          country={advertiserCountry}
                          isBiddingEnabled={isBiddingEnabled}
                          onToggleBidding={setIsBiddingEnabled}
                          bidPrice={bidPrice}
                          onBidPriceChange={setBidPrice}
                          impressions={formSelections.impressions}
                          hideTotalRow
                        />
                      )}
                    </div>
                  </div>
                </>
              )}

              {stage === 2 && (
                <Step3Creative
                  formSelections={formSelections}
                  setFormSelections={setFormSelections}
                  adType={adType}
                  isAdmin={isAdmin}
                  country={advertiserCountry}
                  capacity={isAdmin ? null : capacity}
                  checkingCapacity={isAdmin ? false : checkingCapacity}
                  onRetryCapacity={isAdmin ? undefined : retryCapacityCheck}
                  hideInlineCapacity
                />
              )}

              {stage === 3 && (
                <>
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
                    adCredit={isUsingAdCredit ? adCredit : null}
                    onEditStage={goToStage}
                    hideBidding
                    hideInlineCapacity
                    hidePricingCardOnDesktop
                  />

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
                    adCredit={useAdCredit && adCredit && !editingId ? adCredit : null}
                    compactForReview
                  />
                </>
              )}
            </motion.div>
          </AnimatePresence>

          {/* Desktop Action Bar & Mobile Sticky Summary Bar */}
          {stepError && !pendingLimitReached && (
            <div className={styles.stepValidationError} role="alert">
              <AlertCircle size={14} color="var(--danger)" />
              <span>{stepError}</span>
            </div>
          )}

          <div className={styles.buttonGroup}>
            <button
              type="button"
              className={styles.mobileSummaryTrigger}
              onClick={() => setMobileSheetOpen(true)}
              aria-label="Open live preview and cost summary"
            >
              <span className={styles.mobileTotalMeta}>
                <strong className={styles.mobileTotalVal}>{formatCurrency(calculateTotalCost())}</strong>
                <span className={styles.mobileTotalSub}>
                  {formSelections.campaignDays}d · Preview
                </span>
              </span>
              <ChevronUp size={14} className={styles.mobileChevron} aria-hidden="true" />
            </button>

            <div className={styles.navButtonsRow}>
              {stage > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={isSubmitting}
                  onClick={() => goToStage(stage - 1)}
                >
                  {t("common.back", "Back")}
                </Button>
              )}
              {stage < 3 && (
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  loading={stage >= 1 && !bypassCapacityGate && checkingCapacity}
                  disabled={isSubmitting}
                  onClick={handleContinue}
                >
                  {t("common.continue", "Continue")}
                </Button>
              )}
            </div>
          </div>
        </div>

        <AdStudioRail {...railSharedProps} />
      </div>

      <MobileSummarySheet
        isOpen={mobileSheetOpen}
        onClose={() => setMobileSheetOpen(false)}
        {...railSharedProps}
      />
      <NoticeModal notice={noticeModal} onClose={() => setNoticeModal(null)} />
    </div>
  );
}
