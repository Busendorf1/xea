"use client";

import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp, X, AlertCircle, Info, CheckCircle2 } from "lucide-react";
import { formatCurrency, getCurrencyConfig } from "@/lib/utils/currency";
import { computeAdBoostQuote } from "@/lib/ads/boostQuote";
import CustomSelect from "@/components/ui/CustomSelect";
import Button from "@/components/ui/Button";
import { useAdCapacityCheck } from "@/lib/hooks/useAdCapacityCheck";
import {
  FREQUENCY_CAP_PRESETS,
  FREQUENCY_CAP_SLIDER_MAX_POS,
  MAX_FREQUENCY_CAP,
  MIN_FREQUENCY_CAP,
  SLIDER_MAX_FREQUENCY_CAP,
  clampFrequencyCap,
  computeAudienceDailyViewSummary,
  freqCapToSliderPos,
  sliderPosToFreqCap,
} from "@/lib/ads/frequencyCap";
import { Ad } from "./types";
import {
  isConcreteBoostVal,
  validateBoosterInitiation,
  submitCampaignBoostRequest,
  CampaignBoosterTargetingFields,
  BoosterPaymentMethodRow,
  BoosterCostSummaryCard,
  BoosterPaymentConfirmDialog,
  BoosterDurationAndBidFields,
} from "./CampaignBoosterTargetingFields";
import styles from "./CampaignBoosterModal.module.css";

interface CampaignBoosterModalProps {
  boosterAd: Ad | null;
  onClose: () => void;
  reportsCount: number;
  hasEscalatedReport?: boolean;
  userBalance?: number;
  userCountry?: string | null;
  isAdmin?: boolean;
  onSuccess: (message?: string) => void;
  onShowNotice: (title: string, message: string, adId?: string) => void;
}

export default function CampaignBoosterModal({
  boosterAd,
  onClose,
  reportsCount,
  hasEscalatedReport = false,
  userBalance,
  userCountry,
  isAdmin = false,
  onSuccess,
  onShowNotice,
}: CampaignBoosterModalProps) {
  const [addImpressions, setAddImpressions] = useState(0);
  const [addDays, setAddDays] = useState(0);
  const [newBidPrice, setNewBidPrice] = useState(15);
  const [boosterFrequencyCap, setBoosterFrequencyCap] = useState(1);
  const [boosterFreqInputText, setBoosterFreqInputText] = useState("1");
  const [boosterGender, setBoosterGender] = useState("All");
  const [boosterCountry, setBoosterCountry] = useState("");
  const [boosterState, setBoosterState] = useState("");
  const [boosterProvince, setBoosterProvince] = useState("");
  const [boosterMultiLocations, setBoosterMultiLocations] = useState<string[]>([]);
  const [boosterPaymentMethod, setBoosterPaymentMethod] = useState<"wallet" | "card">("wallet");
  const [showBoosterPaymentConfirmModal, setShowBoosterPaymentConfirmModal] = useState(false);
  const [walletPin, setWalletPin] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [boosting, setBoosting] = useState(false);

  const pricingCountry = userCountry || null;

  useEffect(() => {
    if (boosterAd) {
      const initialQuote = computeAdBoostQuote({
        adType: boosterAd.ad_type,
        industry: boosterAd.industry,
        pricingCountry: userCountry || null,
        currentImpressions: Number(boosterAd.impressions || 0),
        deliveredImpressions: Number(boosterAd.impression_count || 0),
        currentCostPerImpressionNgn: Number(boosterAd.cost_per_impression || 0),
        currentBidPriceNgn: Number(boosterAd.bid_price || 0),
        additionalImpressions: 0,
      });
      setNewBidPrice(initialQuote.currentCostLocal);
      const initialCap = clampFrequencyCap(boosterAd.user_frequency_cap || 1, 1);
      setBoosterFrequencyCap(initialCap);
      setBoosterFreqInputText(String(initialCap));
      setBoosterGender(boosterAd.gender || "All");
      setBoosterCountry(boosterAd.country || "");
      setBoosterState(boosterAd.state || "");
      setBoosterProvince(boosterAd.province || "");
      setBoosterMultiLocations(boosterAd.province ? boosterAd.province.split("; ") : []);
      setAddImpressions(0);
      setAddDays(0);
      setBoosterPaymentMethod("wallet");
      setShowBoosterPaymentConfirmModal(false);
      setWalletPin("");
      setPinError(null);
    }
  }, [boosterAd, userCountry]);

  const remainingBoostBase = boosterAd
    ? Math.max(0, Number(boosterAd.impressions || 0) - Number(boosterAd.impression_count || 0))
    : 0;
  const extensionDaysUsed = boosterAd
    ? Math.max(0, Math.min(30, Math.floor(Number(boosterAd.extension_days_used || 0))))
    : 0;
  const maxTotalCampaignDays = 90 + extensionDaysUsed;
  const currentCampaignDays = boosterAd
    ? Math.max(1, Math.min(365, Math.floor(Number(boosterAd.campaign_days || 1))))
    : 1;
  const maxAdditionalBoostDays = Math.max(0, maxTotalCampaignDays - currentCampaignDays);
  const origFreqCap = boosterAd ? clampFrequencyCap(boosterAd.user_frequency_cap || 1, 1) : 1;
  const normalizedBoostFreqCap = clampFrequencyCap(boosterFrequencyCap, origFreqCap);
  const effectiveBoostDays = Math.min(365, currentCampaignDays + Math.max(0, addDays));
  const boostDailySummary = computeAudienceDailyViewSummary(
    remainingBoostBase + addImpressions,
    effectiveBoostDays,
    normalizedBoostFreqCap
  );
  const handleSetBoosterFreqCap = (nextCap: number) => {
    const normalized = clampFrequencyCap(nextCap, 1);
    setBoosterFrequencyCap(normalized);
    setBoosterFreqInputText(String(normalized));
  };
  const freqCapChanged = normalizedBoostFreqCap !== origFreqCap;
  const origGenderNorm = String(boosterAd?.gender || "All").trim().toLowerCase();
  const nextGenderNorm = String(boosterGender || "All").trim().toLowerCase();
  const nextProvinceJoined =
    boosterProvince || (boosterMultiLocations.length > 0 ? boosterMultiLocations.join("; ") : "");
  const targetingChanged = Boolean(
    boosterAd &&
      (nextGenderNorm !== origGenderNorm ||
        String(boosterCountry || "").trim() !== String(boosterAd.country || "").trim() ||
        String(boosterState || "").trim() !== String(boosterAd.state || "").trim() ||
        String(nextProvinceJoined || "").trim() !== String(boosterAd.province || "").trim())
  );
  const effectiveProvince = nextProvinceJoined || boosterAd?.province || null;
  const effectiveTargetingAll =
    Boolean(boosterAd?.targeting_all) &&
    !(
      isConcreteBoostVal(boosterCountry || boosterAd?.country) ||
      isConcreteBoostVal(boosterState || boosterAd?.state) ||
      isConcreteBoostVal(effectiveProvince) ||
      (boosterGender !== "All" && isConcreteBoostVal(boosterGender))
    );
  const shouldCheckBoostCapacity = Boolean(
    boosterAd &&
      remainingBoostBase + addImpressions > 0 &&
      (addImpressions > 0 || freqCapChanged || targetingChanged)
  );

  const {
    capacity: boostCapacity,
    checkingCapacity: checkingBoostCapacity,
    retryCapacityCheck: retryBoostCapacityCheck,
  } = useAdCapacityCheck({
    enabled: shouldCheckBoostCapacity,
    impressions: remainingBoostBase + addImpressions,
    minImpressions: 1,
    campaignDays: Math.min(365, currentCampaignDays + Math.max(0, addDays)),
    userFrequencyCap: normalizedBoostFreqCap,
    targetingAll: effectiveTargetingAll,
    country: boosterCountry || boosterAd?.country || null,
    state: boosterState || boosterAd?.state || null,
    province: effectiveProvince,
    gender: boosterGender !== "All" ? boosterGender : null,
    ageRange: boosterAd?.age_range || null,
    employmentStatus: boosterAd?.employment_status || null,
    industry: boosterAd?.industry || null,
    interest: boosterAd?.interest || null,
    lifestyle: boosterAd?.lifestyle || null,
    behavior: boosterAd?.behavior || null,
    personality: boosterAd?.personality || null,
  });

  if (!boosterAd) return null;

  const boostQuote = computeAdBoostQuote({
    adType: boosterAd.ad_type,
    industry: boosterAd.industry,
    pricingCountry,
    currentImpressions: Number(boosterAd.impressions || 0),
    deliveredImpressions: Number(boosterAd.impression_count || 0),
    currentCostPerImpressionNgn: Number(boosterAd.cost_per_impression || 0),
    currentBidPriceNgn: Number(boosterAd.bid_price || 0),
    additionalImpressions: addImpressions,
    requestedBidLocal: newBidPrice,
  });

  const currencySymbol = getCurrencyConfig(pricingCountry).symbol;
  const formatMoney = (ngnAmount: number) =>
    formatCurrency(ngnAmount, pricingCountry, { convertFromNgn: true });
  const isFreeAdminBoost = Boolean(isAdmin || boosterAd.is_admin_post);
  const totalCostNgn = isFreeAdminBoost ? 0 : boostQuote.totalCostNgn;
  const effectiveAddDays = Math.min(addDays, maxAdditionalBoostDays);
  const requiresWalletPin = !isFreeAdminBoost && (totalCostNgn === 0 || boosterPaymentMethod === "wallet");

  const handleInitiateBoost = () => {
    if (boosting) return;
    const ok = validateBoosterInitiation({
      boosterAd,
      reportsCount,
      hasEscalatedReport,
      totalCostNgn,
      effectiveCostLocal: boostQuote.effectiveCostLocal,
      boosterPaymentMethod,
      userBalance,
      formatMoney,
      onClose,
      onShowNotice,
    });
    if (!ok) return;

    setWalletPin("");
    setPinError(null);
    setShowBoosterPaymentConfirmModal(true);
  };

  const handleExecuteBoost = async () => {
    if (boosting) return;
    setPinError(null);
    setBoosting(true);
    try {
      await submitCampaignBoostRequest({
        boosterAd,
        reportsCount,
        hasEscalatedReport,
        effectiveCostLocal: boostQuote.effectiveCostLocal,
        effectiveCostNgn: boostQuote.effectiveCostNgn,
        addImpressions: boostQuote.addImpressions,
        effectiveAddDays,
        normalizedBoostFreqCap,
        boosterGender,
        boosterCountry,
        boosterState,
        boosterProvince,
        boosterMultiLocations,
        boosterPaymentMethod,
        requiresWalletPin,
        walletPin,
        totalCostNgn,
        userBalance,
        formatMoney,
        onPinError: setPinError,
        onClearPin: () => setWalletPin(""),
        onCloseConfirm: () => setShowBoosterPaymentConfirmModal(false),
        onCloseModal: onClose,
        onSuccess,
        onShowNotice,
      });
    } catch (e: any) {
      setShowBoosterPaymentConfirmModal(false);
      onClose();
      const rawError = e.message || "An error occurred while boosting your campaign.";
      const isInsufficient = rawError.toLowerCase().includes("insufficient");
      onShowNotice(
        isInsufficient ? "Insufficient fund" : "Boost Notice",
        isInsufficient ? "Insufficient fund" : rawError,
        boosterAd.id
      );
    } finally {
      setBoosting(false);
    }
  };

  return (
    <>
      <AnimatePresence>
        {!showBoosterPaymentConfirmModal && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className={styles.modalOverlay}
          onClick={boosting ? undefined : onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 10 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className={styles.modalContent}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <div className={styles.modalHeaderLeft}>
                <TrendingUp size={18} className={styles.headerIcon} />
                <h3 className={styles.modalTitle}>Boost &amp; Top Up Campaign</h3>
              </div>
              <button
                type="button"
                className={styles.modalClose}
                onClick={boosting ? undefined : onClose}
                disabled={boosting}
                aria-label="Close modal"
              >
                <X size={16} />
              </button>
            </div>

            <div className={styles.boosterGrid}>
              <div className={styles.boosterGroup}>
                <label className={styles.boosterLabel}>Add Extra Attention Target</label>
                <CustomSelect
                  value={String(addImpressions)}
                  onChange={(val) => setAddImpressions(Number(val))}
                  options={[
                    { value: "0", label: "+0 Attention", badge: "Current" },
                    ...([0, 100, 500, 1000, 2500, 5000, 10000].includes(addImpressions) || addImpressions <= 0
                      ? []
                      : [{ value: String(addImpressions), label: `+${addImpressions.toLocaleString()} Attention`, badge: "Custom" }]),
                    { value: "100", label: "+100 Attention", badge: "Mini" },
                    { value: "500", label: "+500 Attention", badge: "Starter" },
                    { value: "1000", label: "+1,000 Attention", badge: "Popular" },
                    { value: "2500", label: "+2,500 Attention", badge: "Growth" },
                    { value: "5000", label: "+5,000 Attention", badge: "High Reach" },
                    { value: "10000", label: "+10,000 Attention", badge: "Scale" },
                  ]}
                  placeholder="Select Extra Attention"
                  leadingIcon={<TrendingUp size={16} />}
                />
                <input
                  type="number"
                  min={0}
                  step={1}
                  aria-label="Custom extra attentions"
                  placeholder="Or enter exact extra attentions (e.g. 501)"
                  className={`${styles.boosterInput} ${styles.boosterInputMt}`}
                  value={addImpressions}
                  onChange={(e) => {
                    const parsed = Math.max(0, Math.floor(Number(e.target.value) || 0));
                    setAddImpressions(parsed);
                  }}
                />
              </div>

              <BoosterDurationAndBidFields
                addDays={addDays}
                maxAdditionalBoostDays={maxAdditionalBoostDays}
                maxTotalCampaignDays={maxTotalCampaignDays}
                onChangeAddDays={setAddDays}
                currencySymbol={currencySymbol}
                currentCostLocal={boostQuote.currentCostLocal}
                currentCostNgn={boostQuote.currentCostNgn}
                isUsd={boostQuote.isUsd}
                newBidPrice={newBidPrice}
                onChangeBidPrice={setNewBidPrice}
                formatMoney={formatMoney}
              />

              <div className={styles.boosterGroup}>
                <div className={styles.boosterLabelRow}>
                  <label className={styles.boosterLabel}>Frequency per user</label>
                  <span className={styles.boosterFreqValue}>
                    {normalizedBoostFreqCap.toLocaleString()}x / user
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={FREQUENCY_CAP_SLIDER_MAX_POS}
                  step={1}
                  value={freqCapToSliderPos(normalizedBoostFreqCap)}
                  onChange={(e) => handleSetBoosterFreqCap(sliderPosToFreqCap(Number(e.target.value)))}
                  className={styles.boosterSliderPurple}
                  aria-label="Boost frequency cap slider"
                />
                <div className={styles.boosterFreqPresets}>
                  {FREQUENCY_CAP_PRESETS.map((preset) => {
                    const active = normalizedBoostFreqCap === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => handleSetBoosterFreqCap(preset)}
                        className={`${styles.boosterFreqPresetBtn} ${active ? styles.boosterFreqPresetBtnActive : ""}`}
                      >
                        {preset.toLocaleString()}x
                      </button>
                    );
                  })}
                </div>
                <div className={styles.boosterFreqInputRow}>
                  <span className={styles.boosterFreqInputLabel}>
                    Manual cap (up to {MAX_FREQUENCY_CAP.toLocaleString()}x)
                  </span>
                  <input
                    type="number"
                    min={MIN_FREQUENCY_CAP}
                    max={MAX_FREQUENCY_CAP}
                    value={boosterFreqInputText}
                    onChange={(e) => {
                      const raw = e.target.value.replace(/[^0-9]/g, "");
                      setBoosterFreqInputText(raw);
                      if (!raw) return;
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= MIN_FREQUENCY_CAP) {
                        setBoosterFrequencyCap(clampFrequencyCap(parsed, origFreqCap));
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(boosterFreqInputText, 10);
                      handleSetBoosterFreqCap(Number.isFinite(parsed) ? parsed : normalizedBoostFreqCap);
                    }}
                    className={styles.boosterFreqInput}
                    placeholder="e.g. 25"
                  />
                </div>
                <div className={styles.boosterDailyViewCard}>
                  <div className={styles.boosterDailyViewTitle}>
                    Approximate Daily View ({effectiveBoostDays}d · {boostDailySummary.targetAttentions.toLocaleString()} left)
                  </div>
                  <div className={styles.boosterDailyViewRow}>
                    <span className={styles.boosterDailyViewKey}>Est. daily delivery</span>
                    <span className={styles.boosterDailyViewVal}>
                      ~{boostDailySummary.approxDailyAttentions.toLocaleString()} attentions/day
                    </span>
                  </div>
                  <div className={styles.boosterDailyViewRow}>
                    <span className={styles.boosterDailyViewKey}>Max per viewer / day</span>
                    <span className={styles.boosterDailyViewVal}>
                      ~{boostDailySummary.maxViewsPerViewerPerDay.toLocaleString()} views/day
                    </span>
                  </div>
                  <div className={styles.boosterDailyViewRow}>
                    <span className={styles.boosterDailyViewKey}>Min. unique audience</span>
                    <span className={styles.boosterDailyViewVal}>
                      ~{boostDailySummary.minUniqueAudience.toLocaleString()} viewers
                    </span>
                  </div>
                </div>
                <span className={styles.boosterSliderHint}>
                  Slide 1x to {SLIDER_MAX_FREQUENCY_CAP.toLocaleString()}x or enter higher manually (up to {MAX_FREQUENCY_CAP.toLocaleString()}x).
                </span>
              </div>

              <CampaignBoosterTargetingFields
                boosterGender={boosterGender}
                onChangeGender={setBoosterGender}
                boosterCountry={boosterCountry}
                boosterState={boosterState}
                boosterProvince={boosterProvince}
                boosterMultiLocations={boosterMultiLocations}
                onChangeLocation={({ country, state, location, multiLocations }) => {
                  setBoosterCountry(country);
                  setBoosterState(state);
                  setBoosterProvince(location);
                  if (multiLocations) setBoosterMultiLocations(multiLocations);
                }}
              />
            </div>

            <BoosterPaymentMethodRow
              totalCostNgn={totalCostNgn}
              boosterPaymentMethod={boosterPaymentMethod}
              onSelectMethod={setBoosterPaymentMethod}
              boosting={boosting}
            />

            <BoosterCostSummaryCard
              addImpressions={boostQuote.addImpressions}
              effectiveCostNgn={boostQuote.effectiveCostNgn}
              extraImpressionsCostNgn={boostQuote.extraImpressionsCostNgn}
              isBidUpgraded={boostQuote.isBidUpgraded}
              currentCostNgn={boostQuote.currentCostNgn}
              remainingImpressions={boostQuote.remainingImpressions}
              bidUpgradeCostNgn={boostQuote.bidUpgradeCostNgn}
              totalCostNgn={totalCostNgn}
              formatMoney={formatMoney}
            />

            {shouldCheckBoostCapacity && checkingBoostCapacity && (
              <div className={styles.capacityCheckingText}>
                Checking delivery capacity...
              </div>
            )}

            {shouldCheckBoostCapacity &&
              !checkingBoostCapacity &&
              boostCapacity &&
              (boostCapacity.telemetryAvailable || boostCapacity.status === "unavailable") &&
              (() => {
                const isUnavailable = !boostCapacity.telemetryAvailable || boostCapacity.status === "unavailable";
                const statusClass = isUnavailable
                  ? styles.capacityStatusUnavailable
                  : boostCapacity.status === "capped"
                  ? styles.capacityStatusCapped
                  : boostCapacity.status === "optimal"
                  ? styles.capacityStatusOptimal
                  : styles.capacityStatusTight;

                return (
                  <div className={`${styles.capacityStatusBox} ${statusClass}`}>
                    <div className={styles.capacityStatusInner}>
                      {isUnavailable ? (
                        <Info size={14} className={`${styles.capacityStatusIcon} ${styles.capacityIconMuted}`} />
                      ) : boostCapacity.status === "capped" ? (
                        <AlertCircle size={14} className={`${styles.capacityStatusIcon} ${styles.capacityIconDanger}`} />
                      ) : boostCapacity.status === "optimal" ? (
                        <CheckCircle2 size={14} className={`${styles.capacityStatusIcon} ${styles.capacityIconSuccess}`} />
                      ) : (
                        <Info size={14} className={`${styles.capacityStatusIcon} ${styles.capacityIconWarning}`} />
                      )}
                      <span>{boostCapacity.message}</span>
                    </div>
                    {isUnavailable && (
                      <button
                        type="button"
                        onClick={retryBoostCapacityCheck}
                        className={styles.capacityActionBtn}
                      >
                        Retry
                      </button>
                    )}
                    {boostCapacity.status === "capped" &&
                      boostCapacity.maxOrderableImpressions - remainingBoostBase > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setAddImpressions(
                              Math.max(0, boostCapacity.maxOrderableImpressions - remainingBoostBase)
                            )
                          }
                          className={styles.capacityActionBtn}
                        >
                          Use +
                          {Math.max(
                            0,
                            boostCapacity.maxOrderableImpressions - remainingBoostBase
                          ).toLocaleString()}
                        </button>
                      )}
                  </div>
                );
              })()}

            <Button
              type="button"
              variant="primary"
              size="lg"
              loading={boosting}
              className={`${styles.boostBtn} ${styles.boostLaunchBtn}`}
              onClick={handleInitiateBoost}
              disabled={
                boosting ||
                (shouldCheckBoostCapacity && checkingBoostCapacity) ||
                Boolean(shouldCheckBoostCapacity && boostCapacity?.telemetryAvailable && !boostCapacity.allowed)
              }
            >
              {totalCostNgn > 0
                ? `Boost Campaign (${formatMoney(totalCostNgn)})`
                : "Update Boost Settings"}
            </Button>
          </motion.div>
        </motion.div>
        )}
      </AnimatePresence>

      <BoosterPaymentConfirmDialog
        isOpen={showBoosterPaymentConfirmModal}
        boosting={boosting}
        onClose={() => {
          if (!boosting) {
            setShowBoosterPaymentConfirmModal(false);
            setWalletPin("");
            setPinError(null);
          }
        }}
        onConfirm={handleExecuteBoost}
        totalCostNgn={totalCostNgn}
        isFreeAdminBoost={isFreeAdminBoost}
        boosterPaymentMethod={boosterPaymentMethod}
        requiresWalletPin={requiresWalletPin}
        walletPin={walletPin}
        onWalletPinChange={(val) => {
          setWalletPin(val);
          if (pinError) setPinError(null);
        }}
        pinError={pinError}
        effectiveAddDays={effectiveAddDays}
        addImpressions={boostQuote.addImpressions}
        extraImpressionsCostNgn={boostQuote.extraImpressionsCostNgn}
        isBidUpgraded={boostQuote.isBidUpgraded}
        remainingImpressions={boostQuote.remainingImpressions}
        bidUpgradeCostNgn={boostQuote.bidUpgradeCostNgn}
        effectiveCostNgn={boostQuote.effectiveCostNgn}
        formatMoney={formatMoney}
      />
    </>
  );
}
