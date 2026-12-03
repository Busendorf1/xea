"use client";

import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp, X, Users, User, UserCheck, Wallet, CreditCard, AlertCircle, Info, CheckCircle2 } from "lucide-react";
import { boostSchema } from "@/lib/validationSchemas";
import { formatCurrency, getCurrencyConfig } from "@/lib/utils/currency";
import { computeAdBoostQuote } from "@/lib/ads/boostQuote";
import LocationSelector from "../LocationSelector";
import CustomSelect from "@/components/ui/CustomSelect";
import PaymentConfirmationModal from "@/components/ui/PaymentConfirmationModal";
import { isWalletPinErrorResponse, formatWalletPinErrorMessage } from "@/components/ui/WalletPinField";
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
import styles from "./page.module.css";

interface CampaignBoosterModalProps {
  boosterAd: Ad | null;
  onClose: () => void;
  reportsCount: number;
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

  const pricingCountry = userCountry || boosterAd?.country || null;

  useEffect(() => {
    if (boosterAd) {
      const initialQuote = computeAdBoostQuote({
        adType: boosterAd.ad_type,
        industry: boosterAd.industry,
        pricingCountry: userCountry || boosterAd.country || null,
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

  const isConcreteBoostVal = (val: unknown): boolean => {
    if (Array.isArray(val)) return val.some((entry) => isConcreteBoostVal(entry));
    const raw = String(val ?? "").trim().toLowerCase();
    if (!raw) return false;
    const wildcards = new Set([
      "",
      "all",
      "both",
      "everyone",
      "all countries",
      "all gender",
      "all genders",
      "all states",
      "all locations",
      "any",
      "worldwide",
      "global",
      "none",
      "placeholder",
    ]);
    return raw
      .split(/[;,]/)
      .map((p) => p.trim())
      .some((tok) => tok.length > 0 && !wildcards.has(tok));
  };

  const remainingBoostBase = boosterAd
    ? Math.max(0, Number(boosterAd.impressions || 0) - Number(boosterAd.impression_count || 0))
    : 0;
  const currentCampaignDays = boosterAd
    ? Math.max(1, Math.min(90, Math.floor(Number(boosterAd.campaign_days || 1))))
    : 1;
  const maxAdditionalBoostDays = Math.max(0, 90 - currentCampaignDays);
  const origFreqCap = boosterAd
    ? clampFrequencyCap(boosterAd.user_frequency_cap || 1, 1)
    : 1;
  const normalizedBoostFreqCap = clampFrequencyCap(boosterFrequencyCap, origFreqCap);
  const effectiveBoostDays = Math.min(90, currentCampaignDays + Math.max(0, addDays));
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
    campaignDays: Math.min(90, currentCampaignDays + Math.max(0, addDays)),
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

  const getBoostUnavailableReason = (ad: Ad, reports: number): string | null => {
    if (
      ad.payment_status === "unpaid" ||
      ad.status === "pending_review" ||
      ad.status === "approved_pending_publish"
    ) {
      return "Boosting is only available after your campaign has been approved, paid for, and published live to the feed.";
    }
    if (reports > 0) {
      return "This campaign has been reported by viewers and is currently under content safety review. Please wait for the moderation review to complete.";
    }
    const isPausedByAdmin = Boolean(
      ad.admin_statement &&
      typeof ad.admin_statement === "string" &&
      ad.admin_statement.trim() !== "" &&
      !ad.admin_statement.startsWith("APPROVED:") &&
      !ad.admin_statement.toLowerCase().startsWith("status:") &&
      !ad.admin_statement.startsWith("REJECTED:")
    );
    if (isPausedByAdmin) {
      return `This campaign was paused by an administrator. Reason: "${ad.admin_statement}". Please resolve the notice or wait for admin review.`;
    }
    if (ad.is_paused) {
      return "This campaign is currently paused. Please resume the campaign first to boost it.";
    }
    return null;
  };

  const handleInitiateBoost = () => {
    if (boosting) return;
    const reason = getBoostUnavailableReason(boosterAd, reportsCount);
    if (reason) {
      onShowNotice("Boosting Unavailable", reason, boosterAd.id);
      onClose();
      return;
    }

    if (boosterAd.status === "completed" && totalCostNgn <= 0) {
      onShowNotice(
        "Add Extra Attentions",
        "Completed campaigns require adding extra attentions to reactivate delivery.",
        boosterAd.id
      );
      return;
    }

    const validation = boostSchema.safeParse({
      adId: boosterAd.id,
      bidAmount: boostQuote.effectiveCostLocal,
      paymentMethod: boosterPaymentMethod,
    });

    if (!validation.success) {
      onShowNotice("Validation Notice", validation.error.issues[0]?.message || "Invalid boost parameters.");
      return;
    }

    if (
      totalCostNgn > 0 &&
      boosterPaymentMethod === "wallet" &&
      typeof userBalance === "number" &&
      totalCostNgn > userBalance
    ) {
      onClose();
      onShowNotice(
        "Insufficient Wallet Balance",
        `Your wallet balance (${formatMoney(userBalance)}) is insufficient to cover this campaign boost (${formatMoney(totalCostNgn)}). Please choose Card / Bank Transfer or fund your wallet.`,
        boosterAd.id
      );
      return;
    }

    // Always confirm (Wallet PIN is required by /api/campaigns/boost for both wallet charges and ₦0 live updates)
    setWalletPin("");
    setPinError(null);
    setShowBoosterPaymentConfirmModal(true);
  };

  const handleExecuteBoost = async () => {
    if (boosting) return;
    const reason = getBoostUnavailableReason(boosterAd, reportsCount);
    if (reason) {
      onShowNotice("Boosting Unavailable", reason, boosterAd.id);
      onClose();
      return;
    }

    const validation = boostSchema.safeParse({
      adId: boosterAd.id,
      bidAmount: boostQuote.effectiveCostLocal,
      paymentMethod: boosterPaymentMethod,
    });

    if (!validation.success) {
      onShowNotice("Validation Notice", validation.error.issues[0]?.message || "Invalid boost parameters.");
      return;
    }

    if (requiresWalletPin && !/^\d{4}$/.test(walletPin)) {
      setPinError(
        totalCostNgn > 0
          ? "Please enter your 4-digit Wallet PIN to authorize wallet payment."
          : "Please enter your 4-digit Wallet PIN to authorize this campaign update."
      );
      return;
    }

    if (
      totalCostNgn > 0 &&
      boosterPaymentMethod === "wallet" &&
      typeof userBalance === "number" &&
      totalCostNgn > userBalance
    ) {
      setShowBoosterPaymentConfirmModal(false);
      onClose();
      onShowNotice(
        "Insufficient Wallet Balance",
        `Your wallet balance (${formatMoney(userBalance)}) is insufficient to cover this campaign boost (${formatMoney(totalCostNgn)}). Please choose Card / Bank Transfer or fund your wallet.`,
        boosterAd.id
      );
      return;
    }

    setPinError(null);
    setBoosting(true);
    try {
      const res = await fetch("/api/campaigns/boost", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          adId: boosterAd.id,
          additionalImpressions: boostQuote.addImpressions,
          additionalDays: effectiveAddDays,
          newCostPerImpression: boostQuote.effectiveCostNgn,
          newBidPrice: boostQuote.effectiveCostNgn,
          userFrequencyCap: normalizedBoostFreqCap,
          gender: boosterGender,
          country: boosterCountry,
          state: boosterState,
          province: boosterProvince || (boosterMultiLocations.length > 0 ? boosterMultiLocations.join("; ") : ""),
          paymentMethod: boosterPaymentMethod,
          ...(requiresWalletPin ? { pin: walletPin } : {}),
          callbackUrl: typeof window !== "undefined" ? `${window.location.origin}/logged-in` : undefined,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (requiresWalletPin && isWalletPinErrorResponse(res.status, data)) {
          setWalletPin("");
          setPinError(formatWalletPinErrorMessage(data, `Wallet PIN verification failed (${res.status}).`));
          return;
        }
        throw new Error(data.error || `Failed to boost campaign (${res.status})`);
      }

      if (boosterPaymentMethod === "card" && data.paymentUrl) {
        try {
          sessionStorage.setItem("paayh_boost_ref", data.reference);
          sessionStorage.setItem("paayh_boost_type", "ad");
        } catch {}
        window.location.href = data.paymentUrl;
        return;
      }

      setShowBoosterPaymentConfirmModal(false);
      onClose();
      onSuccess(data.message || "Your campaign has been boosted successfully!");
    } catch (e: any) {
      setShowBoosterPaymentConfirmModal(false);
      onClose();
      const rawError = e.message || "An error occurred while boosting your campaign.";
      const isInsufficient = rawError.toLowerCase().includes("insufficient");
      onShowNotice(
        isInsufficient ? "Insufficient Wallet Balance" : "Boost Notice",
        rawError,
        boosterAd.id
      );
    } finally {
      setBoosting(false);
    }
  };

  return (
    <>
      <AnimatePresence>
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
                <TrendingUp size={18} color="var(--primary)" />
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

            {/* Responsive Form Grid */}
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
                  className={styles.boosterInput}
                  style={{ marginTop: 8 }}
                  value={addImpressions}
                  onChange={(e) => {
                    const parsed = Math.max(0, Math.floor(Number(e.target.value) || 0));
                    setAddImpressions(parsed);
                  }}
                />
              </div>

              <div className={styles.boosterGroup}>
                <div className={styles.boosterLabelRow}>
                  <label className={styles.boosterLabel}>Extend Duration</label>
                  <span className={styles.boosterDaysValue}>+{Math.min(addDays, maxAdditionalBoostDays)} Days</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.min(30, maxAdditionalBoostDays)}
                  step={1}
                  disabled={maxAdditionalBoostDays <= 0}
                  value={Math.min(addDays, maxAdditionalBoostDays)}
                  onChange={(e) => setAddDays(Math.min(maxAdditionalBoostDays, Math.max(0, Number(e.target.value))))}
                  className={styles.boosterSliderBlue}
                />
                <span className={styles.boosterSliderHint}>
                  {maxAdditionalBoostDays > 0
                    ? `Extend up to +${Math.min(30, maxAdditionalBoostDays)} days (90 days total max). No extra fee for day extensions.`
                    : "Maximum 90-day campaign duration reached."}
                </span>
              </div>

              <div className={styles.boosterGroup}>
                <label className={styles.boosterLabel}>
                  Priority Bid per Attention ({currencySymbol})
                </label>
                <input
                  type="number"
                  min={boostQuote.currentCostLocal}
                  step={boostQuote.isUsd ? 0.01 : 5}
                  className={styles.boosterInput}
                  value={newBidPrice}
                  onChange={(e) => setNewBidPrice(Number(e.target.value))}
                />
                <span className={styles.boosterSliderHint}>
                  Current bid: {formatMoney(boostQuote.currentCostNgn)}/attention. Higher bids boost feed placement priority.
                </span>
              </div>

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

              <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                <label className={styles.boosterLabel}>Target Gender</label>
                <div className={styles.boosterGenderGroup}>
                  {[
                    { value: "All", label: "All Genders", icon: <Users size={14} /> },
                    { value: "Male", label: "Male Only", icon: <User size={14} /> },
                    { value: "Female", label: "Female Only", icon: <UserCheck size={14} /> },
                  ].map((g) => {
                    const isSelected = boosterGender === g.value;
                    return (
                      <button
                        key={g.value}
                        type="button"
                        onClick={() => setBoosterGender(g.value)}
                        className={`${styles.boosterGenderBtn} ${isSelected ? styles.boosterGenderBtnActive : ""}`}
                      >
                        {g.icon}
                        <span>{g.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                <label className={styles.boosterLabel}>Multi-Location Targeting</label>
                <LocationSelector
                  country={boosterCountry}
                  state={boosterState}
                  location={boosterProvince}
                  multiLocation={true}
                  multiLocations={boosterMultiLocations}
                  inputClass={styles.boosterInput}
                  labelClass={styles.boosterLabel}
                  cityLabel="Province"
                  onChange={({ country, state, location, multiLocations }) => {
                    setBoosterCountry(country);
                    setBoosterState(state);
                    setBoosterProvince(location);
                    if (multiLocations) setBoosterMultiLocations(multiLocations);
                  }}
                />
              </div>
            </div>

            {totalCostNgn > 0 && (
              <div className={`${styles.boosterGroup} ${styles.boosterGroupMt}`}>
                <label className={styles.boosterLabel}>Payment Method</label>
                <div className={styles.paymentSelectRow}>
                  <button
                    type="button"
                    className={`${styles.paymentSelectBtn} ${styles.paymentSelectBtnFlex} ${boosterPaymentMethod === "wallet" ? styles.paymentSelectBtnActive : ""}`}
                    onClick={() => setBoosterPaymentMethod("wallet")}
                    disabled={boosting}
                  >
                    <Wallet size={12} /> Wallet Balance
                  </button>
                  <button
                    type="button"
                    className={`${styles.paymentSelectBtn} ${styles.paymentSelectBtnFlex} ${boosterPaymentMethod === "card" ? styles.paymentSelectBtnActive : ""}`}
                    onClick={() => setBoosterPaymentMethod("card")}
                    disabled={boosting}
                  >
                    <CreditCard size={12} /> Card / Bank Transfer
                  </button>
                </div>
              </div>
            )}

            <div className={styles.boosterCostCard}>
              <div className={styles.boosterCostRow}>
                <span>
                  Extra Attentions (+{boostQuote.addImpressions.toLocaleString()} × {formatMoney(boostQuote.effectiveCostNgn)})
                </span>
                <span>{formatMoney(boostQuote.extraImpressionsCostNgn)}</span>
              </div>
              {boostQuote.isBidUpgraded && (
                <div className={styles.boosterCostRow}>
                  <span>
                    Bid Upgrade (+{formatMoney(boostQuote.effectiveCostNgn - boostQuote.currentCostNgn)} × {boostQuote.remainingImpressions.toLocaleString()} remaining)
                  </span>
                  <span>{formatMoney(boostQuote.bidUpgradeCostNgn)}</span>
                </div>
              )}
              <div className={styles.boosterCostTotal}>
                <span>Total Boost Cost</span>
                <span>{formatMoney(totalCostNgn)}</span>
              </div>
            </div>

            {shouldCheckBoostCapacity && checkingBoostCapacity && (
              <div style={{ marginTop: 12, fontSize: "0.78rem", color: "var(--text-muted)" }}>
                Checking delivery capacity...
              </div>
            )}

            {shouldCheckBoostCapacity && !checkingBoostCapacity && boostCapacity && (boostCapacity.telemetryAvailable || boostCapacity.status === "unavailable") && (() => {
              const isUnavailable = !boostCapacity.telemetryAvailable || boostCapacity.status === "unavailable";
              return (
              <div
                style={{
                  marginTop: 12,
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: `1px solid ${
                    isUnavailable
                      ? "var(--card-border)"
                      : boostCapacity.status === "capped"
                      ? "rgba(239, 68, 68, 0.35)"
                      : boostCapacity.status === "optimal"
                      ? "rgba(16, 185, 129, 0.3)"
                      : "rgba(245, 158, 11, 0.35)"
                  }`,
                  background:
                    isUnavailable
                      ? "var(--sidebar-bg)"
                      : boostCapacity.status === "capped"
                      ? "rgba(239, 68, 68, 0.08)"
                      : boostCapacity.status === "optimal"
                      ? "rgba(16, 185, 129, 0.08)"
                      : "rgba(245, 158, 11, 0.08)",
                  fontSize: "0.78rem",
                  color: isUnavailable ? "var(--text-muted)" : "var(--foreground)",
                  display: "inline-flex",
                  width: "fit-content",
                  maxWidth: "100%",
                  alignSelf: "flex-start",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
                  {isUnavailable ? (
                    <Info size={14} color="var(--text-muted)" style={{ flexShrink: 0, marginTop: 2 }} />
                  ) : boostCapacity.status === "capped" ? (
                    <AlertCircle size={14} color="#ef4444" style={{ flexShrink: 0, marginTop: 2 }} />
                  ) : boostCapacity.status === "optimal" ? (
                    <CheckCircle2 size={14} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
                  ) : (
                    <Info size={14} color="#f59e0b" style={{ flexShrink: 0, marginTop: 2 }} />
                  )}
                  <span>{boostCapacity.message}</span>
                </div>
                {isUnavailable && (
                  <button
                    type="button"
                    onClick={retryBoostCapacityCheck}
                    style={{
                      fontSize: "0.72rem",
                      padding: "3px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--card-border)",
                      background: "transparent",
                      color: "inherit",
                      fontWeight: 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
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
                      style={{
                        fontSize: "0.72rem",
                        padding: "3px 8px",
                        borderRadius: 6,
                        border: "1px solid var(--card-border)",
                        background: "transparent",
                        color: "inherit",
                        fontWeight: 600,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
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

            <button
              type="button"
              className={`${styles.boostBtn} ${styles.boostLaunchBtn}`}
              onClick={handleInitiateBoost}
              disabled={
                boosting ||
                (shouldCheckBoostCapacity && checkingBoostCapacity) ||
                Boolean(shouldCheckBoostCapacity && boostCapacity?.telemetryAvailable && !boostCapacity.allowed)
              }
            >
              {boosting
                ? "Processing Booster..."
                : totalCostNgn > 0
                ? `Boost Campaign (${formatMoney(totalCostNgn)})`
                : "Update Boost Settings"}
            </button>
          </motion.div>
        </motion.div>
      </AnimatePresence>

      <PaymentConfirmationModal
        isOpen={showBoosterPaymentConfirmModal}
        onClose={() => {
          if (!boosting) {
            setShowBoosterPaymentConfirmModal(false);
            setWalletPin("");
            setPinError(null);
          }
        }}
        onConfirm={handleExecuteBoost}
        serviceTitle={totalCostNgn > 0 ? "Campaign Attention Booster" : "Confirm Campaign Update"}
        amountFormatted={formatMoney(totalCostNgn)}
        paymentMethodText={
          isFreeAdminBoost
            ? "Admin Free Boost (No Charge)"
            : totalCostNgn === 0
            ? "Wallet PIN Verification (No Charge)"
            : boosterPaymentMethod === "wallet"
            ? "Wallet Balance"
            : "Card / Bank Transfer"
        }
        requireWalletPin={requiresWalletPin}
        walletPin={walletPin}
        onWalletPinChange={(val) => {
          setWalletPin(val);
          if (pinError) setPinError(null);
        }}
        pinError={pinError}
        summaryItems={[
          {
            label: "Target Attention Added",
            value: `+${boostQuote.addImpressions.toLocaleString()} attentions (${formatMoney(boostQuote.extraImpressionsCostNgn)})`,
          },
          ...(boostQuote.isBidUpgraded
            ? [
                {
                  label: "Priority Bid Upgrade",
                  value: `${boostQuote.remainingImpressions.toLocaleString()} remaining (${formatMoney(boostQuote.bidUpgradeCostNgn)})`,
                },
              ]
            : []),
          { label: "Schedule Extension", value: `+${effectiveAddDays} ${effectiveAddDays === 1 ? "day" : "days"}` },
          {
            label: "Priority Bid Rate",
            value: `${formatMoney(boostQuote.effectiveCostNgn)} / attention`,
          },
        ]}
        isSubmitting={boosting}
      />
    </>
  );
}
