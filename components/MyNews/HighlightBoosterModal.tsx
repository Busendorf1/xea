"use client";

import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp, X, Wallet, CreditCard } from "lucide-react";
import { formatCurrency, getCurrencyConfig } from "@/lib/utils/currency";
import { computeHighlightBoostQuote } from "@/lib/ads/boostQuote";
import { computeFeedRetargetDailyCost, getHighlightDailyFloorRateLocal, normalizeHighlightType } from "@/lib/highlights/highlightLifecycle";
import LocationSelector from "../LocationSelector";
import PaymentConfirmationModal from "@/components/ui/PaymentConfirmationModal";
import { isWalletPinErrorResponse, formatWalletPinErrorMessage } from "@/components/ui/WalletPinField";
import { HighlightItem } from "./types";
import styles from "../MyAds/page.module.css";

interface HighlightBoosterModalProps {
  item: HighlightItem | null;
  onClose: () => void;
  userBalance?: number;
  userCountry?: string | null;
  isAdmin?: boolean;
  onSuccess: (message?: string) => void;
  onShowNotice: (title: string, message: string) => void;
}

export default function HighlightBoosterModal({
  item,
  onClose,
  userBalance,
  userCountry,
  isAdmin = false,
  onSuccess,
  onShowNotice,
}: HighlightBoosterModalProps) {
  const [addDays, setAddDays] = useState(0);
  const [customPriorityBid, setCustomPriorityBid] = useState(0);
  const [dailyRetargetCap, setDailyRetargetCap] = useState<1 | 2 | 3>(1);
  const [boosterCountry, setBoosterCountry] = useState("");
  const [boosterState, setBoosterState] = useState("");
  const [boosterProvince, setBoosterProvince] = useState("");
  const [boosterMultiLocations, setBoosterMultiLocations] = useState<string[]>([]);
  const [boosterPaymentMethod, setBoosterPaymentMethod] = useState<"wallet" | "card">("wallet");
  const [showBoosterPaymentConfirmModal, setShowBoosterPaymentConfirmModal] = useState(false);
  const [walletPin, setWalletPin] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [boosting, setBoosting] = useState(false);

  const pricingCountry = userCountry || item?.country || null;
  const hlType = normalizeHighlightType((item as any)?.highlight_type);
  const currentRetargetCap = hlType === "feed"
    ? (Math.max(1, Math.min(3, Math.floor(Number((item as any)?.daily_retarget_cap || 1)))) as 1 | 2 | 3)
    : 1;

  useEffect(() => {
    if (item) {
      const initCap =
        normalizeHighlightType((item as any)?.highlight_type) === "feed"
          ? (Math.max(1, Math.min(3, Math.floor(Number((item as any)?.daily_retarget_cap || 1)))) as 1 | 2 | 3)
          : 1;
      setCustomPriorityBid(0);
      setDailyRetargetCap(initCap);
      setBoosterCountry(item.country || "Nigeria");
      setBoosterState(item.state || "");
      setBoosterProvince(item.province || "");
      setBoosterMultiLocations(item.province ? item.province.split("; ") : []);
      setAddDays(0);
      setBoosterPaymentMethod("wallet");
      setShowBoosterPaymentConfirmModal(false);
      setWalletPin("");
      setPinError(null);
    }
  }, [item, userCountry]);

  if (!item) return null;

  const boostQuote = computeHighlightBoostQuote({
    pricingCountry,
    highlightType: hlType,
    campaignDays: item.campaign_days,
    isBidded: item.is_bidded,
    bidPriceNgn: item.bid_price,
    currentRetargetCap,
    dailyRetargetCap,
    additionalDays: addDays,
    customPriorityBidLocal: Math.max(0, Number(customPriorityBid || 0)),
  });

  const currencySymbol = getCurrencyConfig(pricingCountry).symbol;
  const formatMoney = (ngnAmount: number) =>
    formatCurrency(ngnAmount, pricingCountry, { convertFromNgn: true });

  const isFreeAdminBoost = Boolean(isAdmin || item.is_admin_post);
  const totalCost = isFreeAdminBoost ? 0 : boostQuote.totalCostNgn;
  const currentDays = boostQuote.currentDays;
  const maxExtendDays = Math.min(30, boostQuote.maxExtendDays);
  const effectiveAddDays = Math.min(addDays, maxExtendDays);
  const requiresWalletPin = !isFreeAdminBoost && (totalCost === 0 || boosterPaymentMethod === "wallet");

  const handleInitiateBoost = () => {
    if (boosting) return;
    const isPausedByAdmin = Boolean(
      item.admin_statement &&
      typeof item.admin_statement === "string" &&
      item.admin_statement.trim() !== "" &&
      !item.admin_statement.startsWith("APPROVED:") &&
      !item.admin_statement.toLowerCase().startsWith("status:") &&
      !item.admin_statement.startsWith("REJECTED:")
    );
    if (isPausedByAdmin) {
      onShowNotice("Boosting Unavailable", `This highlight was paused by an administrator. Reason: "${item.admin_statement}". Please resolve the notice or wait for admin review.`);
      onClose();
      return;
    }

    if (item.is_paused) {
      onShowNotice("Boosting Unavailable", "This highlight is currently paused. Please resume the highlight first to boost it.");
      onClose();
      return;
    }

    if (
      totalCost > 0 &&
      boosterPaymentMethod === "wallet" &&
      typeof userBalance === "number" &&
      totalCost > userBalance
    ) {
      onClose();
      onShowNotice(
        "Insufficient Wallet Balance",
        `Your wallet balance (${formatMoney(userBalance)}) is insufficient to cover this highlight boost (${formatMoney(totalCost)}). Please choose Card / Bank Transfer or fund your wallet.`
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
    if (requiresWalletPin && !/^\d{4}$/.test(walletPin)) {
      setPinError(
        totalCost > 0
          ? "Please enter your 4-digit Wallet PIN to authorize wallet payment."
          : "Please enter your 4-digit Wallet PIN to authorize this campaign update."
      );
      return;
    }

    if (
      totalCost > 0 &&
      boosterPaymentMethod === "wallet" &&
      typeof userBalance === "number" &&
      totalCost > userBalance
    ) {
      setShowBoosterPaymentConfirmModal(false);
      onClose();
      onShowNotice(
        "Insufficient Wallet Balance",
        `Your wallet balance (${formatMoney(userBalance)}) is insufficient to cover this highlight boost (${formatMoney(totalCost)}). Please choose Card / Bank Transfer or fund your wallet.`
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
          adId: item.id,
          additionalDays: effectiveAddDays,
          newCostPerImpression: boostQuote.effectiveDailyNgn,
          newBidPrice: boostQuote.effectiveDailyNgn,
          dailyRetargetCap: hlType === "feed" ? dailyRetargetCap : 1,
          customPriorityBid: Math.max(0, Number(customPriorityBid || 0)),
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
        throw new Error(data.error || `Failed to boost highlight (${res.status})`);
      }

      if (boosterPaymentMethod === "card" && data.paymentUrl) {
        try {
          sessionStorage.setItem("paayh_boost_ref", data.reference);
          sessionStorage.setItem("paayh_boost_type", "highlight");
          sessionStorage.setItem("paayh_publications_subtab", "highlights");
        } catch {}
        window.location.href = data.paymentUrl;
        return;
      }

      try {
        sessionStorage.removeItem("paayh_statement_cache");
        window.dispatchEvent(new CustomEvent("paayh:balance_updated"));
      } catch {}

      setShowBoosterPaymentConfirmModal(false);
      onClose();
      onSuccess(data.message || "Your highlight has been boosted successfully! Schedule duration and priority delivery have been updated and are actively delivering.");
    } catch (e: any) {
      setShowBoosterPaymentConfirmModal(false);
      onClose();
      const rawError = e.message || "An error occurred while boosting your highlight.";
      const isInsufficient = rawError.toLowerCase().includes("insufficient");
      onShowNotice(
        isInsufficient ? "Insufficient Wallet Balance" : "Boost Notice",
        rawError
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
          className={styles.modalOverlay}
          onClick={boosting ? undefined : onClose}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0, y: 10 }}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={{ scale: 0.95, opacity: 0, y: 10 }}
            transition={{ type: "spring", damping: 25, stiffness: 350 }}
            className={styles.modalContent}
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 540 }}
          >
            {/* Header */}
            <div className={styles.modalHeader}>
              <div className={styles.modalHeaderInner}>
                <TrendingUp size={20} color="var(--primary)" />
                <h3 className={styles.modalTitle}>Boost Highlight Priority &amp; Reach</h3>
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
              <div
                className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}
                style={{
                  background: "var(--input-bg, rgba(148, 163, 184, 0.08))",
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--card-border)",
                  fontSize: "0.78rem",
                  color: "var(--text-muted)",
                  lineHeight: 1.4,
                }}
              >
                <strong style={{ color: "var(--foreground)" }}>
                  {hlType === "feed" ? "Feed Highlight Boost" : "Flash Highlights Boost"}:
                </strong>{" "}
                {hlType === "feed"
                  ? `Adds days (${formatMoney(boostQuote.highlightFloorNgn)}/day base), up to 3 daily retargets (+175%/tier), and a custom priority bid to outrank competitors. 3x tier unlocks up to 3 spaced views/24h per viewer.`
                  : `Extends days (${formatMoney(boostQuote.highlightFloorNgn)}/day) and raises your priority bid to move forward in the Highlights tray ahead of lower bids.`}
              </div>

              <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                <div className={styles.boosterLabelRow}>
                  <label className={styles.boosterLabel}>Extend Schedule Duration</label>
                  <span className={styles.boosterDaysValue}>+{addDays} Days</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={maxExtendDays}
                  step={1}
                  value={addDays}
                  disabled={maxExtendDays === 0}
                  onChange={(e) => setAddDays(Number(e.target.value))}
                  className={styles.boosterSliderBlue}
                />
                <span className={styles.boosterSliderHint}>
                  {maxExtendDays > 0
                    ? `Add up to ${maxExtendDays} active days (${formatMoney(boostQuote.highlightFloorNgn)}/day base; currently ${currentDays}d).`
                    : "Maximum 90-day highlight schedule reached."}
                </span>
              </div>

              {hlType === "feed" && (
                <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                  <label className={styles.boosterLabel}>
                    Daily Retargets (Max 3/day · +175% per tier)
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
                    {([1, 2, 3] as const).map((tier) => {
                      const baseFeeLocal = getHighlightDailyFloorRateLocal("feed", pricingCountry);
                      const tierCostLocal = computeFeedRetargetDailyCost(tier, baseFeeLocal);
                      const isSel = dailyRetargetCap === tier;
                      return (
                        <button
                          key={tier}
                          type="button"
                          onClick={() => setDailyRetargetCap(tier)}
                          style={{
                            padding: "8px 10px",
                            borderRadius: 10,
                            border: isSel ? "1.5px solid var(--primary)" : "1px solid var(--card-border)",
                            background: isSel ? "rgba(16, 185, 129, 0.1)" : "transparent",
                            color: "var(--foreground)",
                            textAlign: "left",
                            cursor: "pointer",
                          }}
                        >
                          <div style={{ fontWeight: 700, fontSize: "0.8rem" }}>
                            {tier} {tier === 1 ? "Retarget" : "Retargets"}
                          </div>
                          <div style={{ fontSize: "0.74rem", color: "var(--text-muted)" }}>
                            {formatCurrency(tierCostLocal, pricingCountry)}/day
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <span className={styles.boosterSliderHint}>
                    3x retarget tier shows up to 3 spaced views/24h per viewer (every 8h); 1x/2x tiers remain capped at 2 views/brand per 24h.
                  </span>
                </div>
              )}

              <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                <label className={styles.boosterLabel}>
                  Custom Priority Ranking Bid ({currencySymbol})
                </label>
                <input
                  type="number"
                  min={0}
                  step={boostQuote.isUsd ? 1 : 500}
                  className={styles.boosterInput}
                  value={customPriorityBid || ""}
                  placeholder="Enter any custom boost amount (e.g. 5000)"
                  onChange={(e) => setCustomPriorityBid(Math.max(0, Number(e.target.value) || 0))}
                />
                <span className={styles.boosterSliderHint}>
                  Current effective daily rank: {formatMoney(boostQuote.currentDailyNgn)}/day. Enter any amount to rank higher than competitors.
                </span>
              </div>

              <div className={`${styles.boosterGroup} ${styles.boosterFullWidth}`}>
                <label className={styles.boosterLabel}>Targeting Region &amp; Audience</label>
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

            {totalCost > 0 && (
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
                  Schedule Extension (+{effectiveAddDays}d ×{" "}
                  {formatMoney(
                    effectiveAddDays > 0
                      ? Number((boostQuote.extensionCostNgn / effectiveAddDays).toFixed(2))
                      : hlType === "feed"
                      ? computeFeedRetargetDailyCost(dailyRetargetCap, boostQuote.highlightFloorNgn)
                      : boostQuote.highlightFloorNgn
                  )}
                  /day)
                </span>
                <span>{formatMoney(boostQuote.extensionCostNgn)}</span>
              </div>
              {boostQuote.retargetUpgradeCostNgn > 0 && (
                <div className={styles.boosterCostRow}>
                  <span>
                    Daily Retarget Upgrade ({boostQuote.currentRetargetCap}→{boostQuote.targetRetargetCap}/day × {currentDays}d)
                  </span>
                  <span>{formatMoney(boostQuote.retargetUpgradeCostNgn)}</span>
                </div>
              )}
              {boostQuote.isBidUpgraded && (
                <div className={styles.boosterCostRow}>
                  <span>Custom Priority Rank Boost</span>
                  <span>{formatMoney(boostQuote.bidUpgradeCostNgn)}</span>
                </div>
              )}
              <div className={styles.boosterCostTotal}>
                <span>Total Boost Cost</span>
                <span>{formatMoney(totalCost)}</span>
              </div>
            </div>

            <button
              type="button"
              className={`${styles.boostBtn} ${styles.boostLaunchBtn}`}
              onClick={handleInitiateBoost}
              disabled={boosting}
            >
              {boosting
                ? "Processing Booster..."
                : totalCost > 0
                ? `Boost Highlight (${formatMoney(totalCost)})`
                : "Update Highlight Settings"}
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
        serviceTitle={totalCost > 0 ? "Highlight Priority Booster" : "Confirm Highlight Update"}
        amountFormatted={formatMoney(totalCost)}
        paymentMethodText={
          isFreeAdminBoost
            ? "Admin Free Boost (No Charge)"
            : totalCost === 0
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
          { label: "Highlight Title", value: item.title },
          { label: "Schedule Extension", value: `+${effectiveAddDays} ${effectiveAddDays === 1 ? "day" : "days"} (${formatMoney(boostQuote.extensionCostNgn)})` },
          ...(boostQuote.retargetUpgradeCostNgn > 0
            ? [
                {
                  label: `Retarget Upgrade (${boostQuote.currentRetargetCap}→${boostQuote.targetRetargetCap}/day)`,
                  value: `${currentDays}d (${formatMoney(boostQuote.retargetUpgradeCostNgn)})`,
                },
              ]
            : []),
          ...(boostQuote.isBidUpgraded
            ? [
                {
                  label: "Custom Priority Rank Boost",
                  value: formatMoney(boostQuote.bidUpgradeCostNgn),
                },
              ]
            : []),
          {
            label: "Priority Daily Rank",
            value: `${formatMoney(boostQuote.effectiveDailyNgn)} / day`,
          },
        ]}
        isSubmitting={boosting}
      />
    </>
  );
}
