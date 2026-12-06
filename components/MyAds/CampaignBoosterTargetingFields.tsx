"use client";

import React from "react";
import { Users, User, UserCheck, Wallet, CreditCard } from "lucide-react";
import { boostSchema } from "@/lib/validationSchemas";
import LocationSelector from "../LocationSelector";
import PaymentConfirmationModal from "@/components/ui/PaymentConfirmationModal";
import { isWalletPinErrorResponse, formatWalletPinErrorMessage } from "@/components/ui/WalletPinField";
import { Ad } from "./types";
import styles from "./CampaignBoosterModal.module.css";

export function isConcreteBoostVal(val: unknown): boolean {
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
}

export function getBoosterUnavailableReason(ad: Ad, reports: number): string | null {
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
}

export async function submitCampaignBoostRequest(params: {
  boosterAd: Ad;
  reportsCount: number;
  effectiveCostLocal: number;
  effectiveCostNgn: number;
  addImpressions: number;
  effectiveAddDays: number;
  normalizedBoostFreqCap: number;
  boosterGender: string;
  boosterCountry: string;
  boosterState: string;
  boosterProvince: string;
  boosterMultiLocations: string[];
  boosterPaymentMethod: "wallet" | "card";
  requiresWalletPin: boolean;
  walletPin: string;
  totalCostNgn: number;
  userBalance?: number;
  formatMoney: (n: number) => string;
  onPinError: (msg: string) => void;
  onClearPin: () => void;
  onCloseConfirm: () => void;
  onCloseModal: () => void;
  onSuccess: (msg?: string) => void;
  onShowNotice: (title: string, message: string, adId?: string) => void;
}): Promise<void> {
  const {
    boosterAd,
    reportsCount,
    effectiveCostLocal,
    effectiveCostNgn,
    addImpressions,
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
    onPinError,
    onClearPin,
    onCloseConfirm,
    onCloseModal,
    onSuccess,
    onShowNotice,
  } = params;

  const reason = getBoosterUnavailableReason(boosterAd, reportsCount);
  if (reason) {
    onShowNotice("Boosting Unavailable", reason, boosterAd.id);
    onCloseModal();
    return;
  }

  const validation = boostSchema.safeParse({
    adId: boosterAd.id,
    bidAmount: effectiveCostLocal,
    paymentMethod: boosterPaymentMethod,
  });

  if (!validation.success) {
    onShowNotice("Validation Notice", validation.error.issues[0]?.message || "Invalid boost parameters.");
    return;
  }

  if (requiresWalletPin && !/^\d{4}$/.test(walletPin)) {
    onPinError(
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
    onCloseConfirm();
    onCloseModal();
    onShowNotice(
      "Insufficient Wallet Balance",
      `Your wallet balance (${formatMoney(userBalance)}) is insufficient to cover this campaign boost (${formatMoney(totalCostNgn)}). Please choose Card / Bank Transfer or fund your wallet.`,
      boosterAd.id
    );
    return;
  }

  const res = await fetch("/api/campaigns/boost", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      adId: boosterAd.id,
      additionalImpressions: addImpressions,
      additionalDays: effectiveAddDays,
      newCostPerImpression: effectiveCostNgn,
      newBidPrice: effectiveCostNgn,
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
      onClearPin();
      onPinError(formatWalletPinErrorMessage(data, `Wallet PIN verification failed (${res.status}).`));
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

  onCloseConfirm();
  onCloseModal();
  onSuccess(data.message || "Your campaign has been boosted successfully!");
}

interface CampaignBoosterTargetingFieldsProps {
  boosterGender: string;
  onChangeGender: (val: string) => void;
  boosterCountry: string;
  boosterState: string;
  boosterProvince: string;
  boosterMultiLocations: string[];
  onChangeLocation: (loc: {
    country: string;
    state: string;
    location: string;
    multiLocations?: string[];
  }) => void;
}

export function CampaignBoosterTargetingFields({
  boosterGender,
  onChangeGender,
  boosterCountry,
  boosterState,
  boosterProvince,
  boosterMultiLocations,
  onChangeLocation,
}: CampaignBoosterTargetingFieldsProps) {
  return (
    <>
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
                onClick={() => onChangeGender(g.value)}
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
          onChange={onChangeLocation}
        />
      </div>
    </>
  );
}

interface BoosterPaymentMethodRowProps {
  totalCostNgn: number;
  boosterPaymentMethod: "wallet" | "card";
  onSelectMethod: (m: "wallet" | "card") => void;
  boosting: boolean;
}

export function BoosterPaymentMethodRow({
  totalCostNgn,
  boosterPaymentMethod,
  onSelectMethod,
  boosting,
}: BoosterPaymentMethodRowProps) {
  if (totalCostNgn <= 0) return null;
  return (
    <div className={`${styles.boosterGroup} ${styles.boosterGroupMt}`}>
      <label className={styles.boosterLabel}>Payment Method</label>
      <div className={styles.paymentSelectRow}>
        <button
          type="button"
          className={`${styles.paymentSelectBtn} ${styles.paymentSelectBtnFlex} ${
            boosterPaymentMethod === "wallet" ? styles.paymentSelectBtnActive : ""
          }`}
          onClick={() => onSelectMethod("wallet")}
          disabled={boosting}
        >
          <Wallet size={12} /> Wallet Balance
        </button>
        <button
          type="button"
          className={`${styles.paymentSelectBtn} ${styles.paymentSelectBtnFlex} ${
            boosterPaymentMethod === "card" ? styles.paymentSelectBtnActive : ""
          }`}
          onClick={() => onSelectMethod("card")}
          disabled={boosting}
        >
          <CreditCard size={12} /> Card / Bank Transfer
        </button>
      </div>
    </div>
  );
}

interface BoosterCostSummaryCardProps {
  addImpressions: number;
  effectiveCostNgn: number;
  extraImpressionsCostNgn: number;
  isBidUpgraded: boolean;
  currentCostNgn: number;
  remainingImpressions: number;
  bidUpgradeCostNgn: number;
  totalCostNgn: number;
  formatMoney: (n: number) => string;
}

export function BoosterCostSummaryCard({
  addImpressions,
  effectiveCostNgn,
  extraImpressionsCostNgn,
  isBidUpgraded,
  currentCostNgn,
  remainingImpressions,
  bidUpgradeCostNgn,
  totalCostNgn,
  formatMoney,
}: BoosterCostSummaryCardProps) {
  return (
    <div className={styles.boosterCostCard}>
      <div className={styles.boosterCostRow}>
        <span>
          Extra Attentions (+{addImpressions.toLocaleString()} × {formatMoney(effectiveCostNgn)})
        </span>
        <span>{formatMoney(extraImpressionsCostNgn)}</span>
      </div>
      {isBidUpgraded && (
        <div className={styles.boosterCostRow}>
          <span>
            Bid Upgrade (+{formatMoney(effectiveCostNgn - currentCostNgn)} × {remainingImpressions.toLocaleString()} remaining)
          </span>
          <span>{formatMoney(bidUpgradeCostNgn)}</span>
        </div>
      )}
      <div className={styles.boosterCostTotal}>
        <span>Total Boost Cost</span>
        <span>{formatMoney(totalCostNgn)}</span>
      </div>
    </div>
  );
}

interface BoosterPaymentConfirmDialogProps {
  isOpen: boolean;
  boosting: boolean;
  onClose: () => void;
  onConfirm: () => void;
  totalCostNgn: number;
  isFreeAdminBoost: boolean;
  boosterPaymentMethod: "wallet" | "card";
  requiresWalletPin: boolean;
  walletPin: string;
  onWalletPinChange: (val: string) => void;
  pinError: string | null;
  effectiveAddDays: number;
  addImpressions: number;
  extraImpressionsCostNgn: number;
  isBidUpgraded: boolean;
  remainingImpressions: number;
  bidUpgradeCostNgn: number;
  effectiveCostNgn: number;
  formatMoney: (n: number) => string;
}

export function BoosterPaymentConfirmDialog({
  isOpen,
  boosting,
  onClose,
  onConfirm,
  totalCostNgn,
  isFreeAdminBoost,
  boosterPaymentMethod,
  requiresWalletPin,
  walletPin,
  onWalletPinChange,
  pinError,
  effectiveAddDays,
  addImpressions,
  extraImpressionsCostNgn,
  isBidUpgraded,
  remainingImpressions,
  bidUpgradeCostNgn,
  effectiveCostNgn,
  formatMoney,
}: BoosterPaymentConfirmDialogProps) {
  return (
    <PaymentConfirmationModal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={onConfirm}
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
      onWalletPinChange={onWalletPinChange}
      pinError={pinError}
      summaryItems={[
        {
          label: "Target Attention Added",
          value: `+${addImpressions.toLocaleString()} attentions (${formatMoney(extraImpressionsCostNgn)})`,
        },
        ...(isBidUpgraded
          ? [
              {
                label: "Priority Bid Upgrade",
                value: `${remainingImpressions.toLocaleString()} remaining (${formatMoney(bidUpgradeCostNgn)})`,
              },
            ]
          : []),
        { label: "Schedule Extension", value: `+${effectiveAddDays} ${effectiveAddDays === 1 ? "day" : "days"}` },
        {
          label: "Priority Bid Rate",
          value: `${formatMoney(effectiveCostNgn)} / attention`,
        },
      ]}
      isSubmitting={boosting}
    />
  );
}

export function validateBoosterInitiation(params: {
  boosterAd: Ad;
  reportsCount: number;
  totalCostNgn: number;
  effectiveCostLocal: number;
  boosterPaymentMethod: "wallet" | "card";
  userBalance?: number;
  formatMoney: (n: number) => string;
  onClose: () => void;
  onShowNotice: (title: string, message: string, adId?: string) => void;
}): boolean {
  const {
    boosterAd,
    reportsCount,
    totalCostNgn,
    effectiveCostLocal,
    boosterPaymentMethod,
    userBalance,
    formatMoney,
    onClose,
    onShowNotice,
  } = params;

  const reason = getBoosterUnavailableReason(boosterAd, reportsCount);
  if (reason) {
    onShowNotice("Boosting Unavailable", reason, boosterAd.id);
    onClose();
    return false;
  }

  if (boosterAd.status === "completed" && totalCostNgn <= 0) {
    onShowNotice(
      "Add Extra Attentions",
      "Completed campaigns require adding extra attentions to reactivate delivery.",
      boosterAd.id
    );
    return false;
  }

  const validation = boostSchema.safeParse({
    adId: boosterAd.id,
    bidAmount: effectiveCostLocal,
    paymentMethod: boosterPaymentMethod,
  });

  if (!validation.success) {
    onShowNotice("Validation Notice", validation.error.issues[0]?.message || "Invalid boost parameters.");
    return false;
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
    return false;
  }

  return true;
}

interface BoosterDurationAndBidFieldsProps {
  addDays: number;
  maxAdditionalBoostDays: number;
  onChangeAddDays: (days: number) => void;
  currencySymbol: string;
  currentCostLocal: number;
  currentCostNgn: number;
  isUsd: boolean;
  newBidPrice: number;
  onChangeBidPrice: (val: number) => void;
  formatMoney: (n: number) => string;
}

export function BoosterDurationAndBidFields({
  addDays,
  maxAdditionalBoostDays,
  onChangeAddDays,
  currencySymbol,
  currentCostLocal,
  currentCostNgn,
  isUsd,
  newBidPrice,
  onChangeBidPrice,
  formatMoney,
}: BoosterDurationAndBidFieldsProps) {
  return (
    <>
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
          onChange={(e) => onChangeAddDays(Math.min(maxAdditionalBoostDays, Math.max(0, Number(e.target.value))))}
          className={styles.boosterSliderBlue}
        />
        <span className={styles.boosterSliderHint}>
          {maxAdditionalBoostDays > 0
            ? `Extend up to +${Math.min(30, maxAdditionalBoostDays)} days (90 days total max). No extra fee for day extensions.`
            : "Maximum 90-day campaign duration reached."}
        </span>
      </div>

      <div className={styles.boosterGroup}>
        <label className={styles.boosterLabel}>Priority Bid per Attention ({currencySymbol})</label>
        <input
          type="number"
          min={currentCostLocal}
          step={isUsd ? 0.01 : 5}
          className={styles.boosterInput}
          value={newBidPrice}
          onChange={(e) => onChangeBidPrice(Number(e.target.value))}
        />
        <span className={styles.boosterSliderHint}>
          Current bid: {formatMoney(currentCostNgn)}/attention. Higher bids boost feed placement priority.
        </span>
      </div>
    </>
  );
}
