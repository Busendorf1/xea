"use client";

import React, { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Info, XCircle, AlertCircle, CheckCircle2 } from "lucide-react";
import { Ad } from "./types";
import { formatCurrency } from "@/lib/utils/currency";
import { normalizePrivacySafeCapacity } from "@/components/Ad/types";
import { useAdCapacityCheck } from "@/lib/hooks/useAdCapacityCheck";
import WalletPinField, {
  isWalletPinErrorResponse,
  formatWalletPinErrorMessage,
} from "@/components/ui/WalletPinField";
import Button from "@/components/ui/Button";
import styles from "./PublishAdPaymentModal.module.css";

interface PublishAdPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  ad: Ad | null;
  userBalance: number;
  isAdmin?: boolean;
  onSuccess: (publishedAd: Ad) => void;
}

export default function PublishAdPaymentModal({
  isOpen,
  onClose,
  ad,
  userBalance,
  isAdmin = false,
  onSuccess,
}: PublishAdPaymentModalProps) {
  const [step, setStep] = useState<"options" | "confirm">("options");
  const [paymentMethod, setPaymentMethod] = useState<"wallet" | "card">("wallet");
  const [walletPin, setWalletPin] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  const isFreeOrAdmin = Boolean(
    !ad || isAdmin || Number(ad.total_cost || (ad as any).cost || 0) <= 0 || ad.is_admin_post
  );

  const { capacity } = useAdCapacityCheck({
    enabled: Boolean(isOpen && ad && !isFreeOrAdmin),
    impressions: Number(ad?.impressions || 100),
    campaignDays: Number(ad?.campaign_days || 1),
    userFrequencyCap: Number(ad?.user_frequency_cap || 1),
    targetingAll: Boolean(ad?.targeting_all),
    country: ad?.country,
    state: ad?.state,
    province: ad?.province,
    gender: ad?.gender,
    ageRange: ad?.age_range,
    employmentStatus: ad?.employment_status,
    industry: ad?.industry,
    interest: ad?.interest,
    lifestyle: ad?.lifestyle,
    behavior: ad?.behavior,
    personality: ad?.personality,
  });

  const safeCapacity = !isFreeOrAdmin ? normalizePrivacySafeCapacity(capacity) : null;
  const isCapacityBlocked = Boolean(safeCapacity && !safeCapacity.canPublish);

  useEffect(() => {
    if (isOpen) {
      setStep("options");
      setWalletPin("");
      inFlightRef.current = false;
      idempotencyRef.current = null;
      setIsSubmitting(false);
      setErrorMsg(null);
      const costVal = Number(ad?.total_cost || (ad as any)?.cost || 0);
      if (ad && userBalance >= costVal) {
        setPaymentMethod("wallet");
      } else {
        setPaymentMethod("card");
      }
    }
  }, [isOpen, ad, userBalance]);

  if (!isOpen || !ad) return null;

  const totalCost =
    isAdmin || ad.is_admin_post ? 0 : Number(ad.total_cost || (ad as any).cost || 0);
  const isFree = totalCost <= 0 || Boolean(ad.is_admin_post) || Boolean(isAdmin);
  const hasInsufficientWallet = !isFree && paymentMethod === "wallet" && userBalance < totalCost;

  const handlePayClick = () => {
    if (isCapacityBlocked) {
      setErrorMsg(
        safeCapacity?.actionableGuidance ||
          "Broaden your targeting or increase frequency per viewer to proceed."
      );
      return;
    }
    if (isFree) {
      handlePublish();
      return;
    }
    if (hasInsufficientWallet) {
      setErrorMsg("Insufficient wallet balance. Please select Card / Bank Transfer to proceed.");
      return;
    }
    setWalletPin("");
    setErrorMsg(null);
    setStep("confirm");
  };

  const requiresWalletPin = !isFree && paymentMethod === "wallet";
  const isWalletPinReady = !requiresWalletPin || /^\d{4}$/.test(walletPin);

  const isContinueCampaign = Boolean((ad as any)?.__continueCampaign || ad.completed_at);
  const paymentActionType = isContinueCampaign ? "continue_campaign" : "publish_ad";

  const handlePublish = async () => {
    if (isSubmitting || inFlightRef.current) return;

    if (isCapacityBlocked) {
      setErrorMsg(
        safeCapacity?.actionableGuidance ||
          "Broaden your targeting or increase frequency per viewer to proceed."
      );
      return;
    }

    if (!isFree && hasInsufficientWallet) {
      setErrorMsg("Insufficient wallet balance. Please choose Card / Bank Transfer to pay.");
      return;
    }

    if (requiresWalletPin && !/^\d{4}$/.test(walletPin)) {
      setErrorMsg("Please enter your 4-digit Wallet PIN to authorize wallet payment.");
      return;
    }

    inFlightRef.current = true;
    setErrorMsg(null);
    setIsSubmitting(true);

    const methodTag = isFree || paymentMethod === "wallet" ? "wallet" : "card";
    const intentSig = `${paymentActionType}|${ad.id}|${methodTag}|${isFree ? 0 : totalCost}`;
    if (!idempotencyRef.current || idempotencyRef.current.sig !== intentSig) {
      const freshKey =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `pub_ad_${crypto.randomUUID()}`
          : `pub_ad_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      idempotencyRef.current = { sig: intentSig, key: freshKey };
    }
    const idempotencyKey = idempotencyRef.current.key;

    try {
      if (isFree || paymentMethod === "wallet") {
        const res = await fetch("/api/payments/wallet-pay", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            type: paymentActionType,
            amount: isFree ? 0 : totalCost,
            idempotencyKey,
            ...(requiresWalletPin ? { pin: walletPin } : {}),
            metadata: {
              type: paymentActionType,
              adId: ad.id,
            },
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          if (isWalletPinErrorResponse(res.status, data)) {
            setWalletPin("");
            throw new Error(formatWalletPinErrorMessage(data, `Wallet PIN verification failed (${res.status}).`));
          }
          throw new Error(data.error || `Failed to publish campaign (${res.status}).`);
        }

        idempotencyRef.current = null;
        try {
          sessionStorage.removeItem("paayh_statement_cache");
          window.dispatchEvent(new CustomEvent("paayh:balance_updated"));
        } catch {}

        onSuccess(data.ad || ad);
        onClose();
      } else {
        const res = await fetch("/api/payments/initialize", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            type: paymentActionType,
            amount: totalCost,
            idempotencyKey,
            metadata: {
              type: paymentActionType,
              adId: ad.id,
              user_email: ad.user_email,
            },
            callbackUrl: `${window.location.origin}/logged-in?view=myads`,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          throw new Error(data.error || `Failed to initialize payment gateway (${res.status}).`);
        }

        const authUrl = data.authorization_url || data.data?.authorization_url;
        if (authUrl) {
          idempotencyRef.current = null;
          window.location.href = authUrl;
        } else {
          throw new Error("Missing gateway authorization URL.");
        }
      }
    } catch (err: any) {
      setErrorMsg(err.message || "An unexpected error occurred during publishing.");
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        className={styles.modalOverlay}
        onClick={isSubmitting ? undefined : onClose}
      >
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 15 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.97, y: 10 }}
          transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
          className={styles.noticeModal}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Modal Header */}
          <div className={styles.modalHeader}>
            <div className={styles.modalHeaderLeft}>
              <Info size={22} color="var(--primary)" />
              <h3 className={styles.noticeModalTitle}>
                {isContinueCampaign
                  ? step === "options" || isFree
                    ? "Continue Approved Campaign"
                    : "Confirm Continuation Payment"
                  : isFree
                  ? "Publish Campaign"
                  : step === "options"
                  ? "Publish Campaign"
                  : "Confirm Payment"}
              </h3>
            </div>
            <button
              type="button"
              className={styles.modalClose}
              onClick={isSubmitting ? undefined : onClose}
              disabled={isSubmitting}
              aria-label="Close dialog"
            >
              <XCircle size={24} />
            </button>
          </div>

          {/* Modal Body */}
          <div className={styles.noticeModalBody}>
            {isFree ? (
              <p className={styles.noticeModalBodyPara}>
                {isContinueCampaign
                  ? "This campaign is already approved. Relaunch it directly into the live feed."
                  : "Your ad has been reviewed and approved. Launch it directly into the live feed."}
              </p>
            ) : step === "options" ? (
              <>
                <p className={styles.noticeModalBodyPara}>
                  {isContinueCampaign ? (
                    <>
                      This campaign is already approved. Pay{" "}
                      <strong>{formatCurrency(totalCost, ad.country, { convertFromNgn: true })}</strong> to continue and
                      relaunch it directly without waiting for review.
                    </>
                  ) : (
                    <>
                      Your ad has been reviewed. Pay{" "}
                      <strong>{formatCurrency(totalCost, ad.country, { convertFromNgn: true })}</strong> to launch
                      it directly into the live feed.
                    </>
                  )}
                </p>

                <div className={styles.paymentOptions}>
                  <div
                    className={`${styles.paymentOptionCard} ${
                      paymentMethod === "wallet" ? styles.paymentOptionActive : ""
                    }`}
                    onClick={() => {
                      if (!isSubmitting) {
                        setPaymentMethod("wallet");
                        setErrorMsg(null);
                      }
                    }}
                  >
                    <div className={styles.optionLeft}>
                      <div
                        className={`${styles.radioCircle} ${
                          paymentMethod === "wallet" ? styles.radioCircleActive : ""
                        }`}
                      >
                        {paymentMethod === "wallet" && <div className={styles.radioDot} />}
                      </div>
                      <div className={styles.optionText}>
                        <span className={styles.optionTitle}>Wallet</span>
                        <span className={styles.optionSub}>
                          Available: {formatCurrency(userBalance, ad.country, { convertFromNgn: true })}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div
                    className={`${styles.paymentOptionCard} ${
                      paymentMethod === "card" ? styles.paymentOptionActive : ""
                    }`}
                    onClick={() => {
                      if (!isSubmitting) {
                        setPaymentMethod("card");
                        setErrorMsg(null);
                      }
                    }}
                  >
                    <div className={styles.optionLeft}>
                      <div
                        className={`${styles.radioCircle} ${
                          paymentMethod === "card" ? styles.radioCircleActive : ""
                        }`}
                      >
                        {paymentMethod === "card" && <div className={styles.radioDot} />}
                      </div>
                      <div className={styles.optionText}>
                        <span className={styles.optionTitle}>Card / Bank Transfer</span>
                        <span className={styles.optionSub}>Debit card, bank transfer, USSD</span>
                      </div>
                    </div>
                  </div>
                </div>

                {hasInsufficientWallet && (
                  <div className={styles.insufficientWarning}>
                    Insufficient wallet balance. Please select Card / Bank Transfer to proceed.
                  </div>
                )}
              </>
            ) : (
              <>
                <p className={styles.noticeModalBodyPara}>
                  Payment is Non-refundable.
                </p>
                <p className={styles.noticeModalSubPara}>
                  Pay <strong>{formatCurrency(totalCost, ad.country, { convertFromNgn: true })}</strong> via{" "}
                  {paymentMethod === "wallet" ? "Wallet" : "Card / Bank Transfer"} to
                  launch directly into the live feed.
                </p>
                {requiresWalletPin && (
                  <WalletPinField
                    id="publish-ad-wallet-pin"
                    value={walletPin}
                    onChange={(val) => {
                      setWalletPin(val);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    disabled={isSubmitting}
                  />
                )}
                {paymentMethod === "card" && (
                  <p className={styles.cardProceedNote}>
                    Proceed with payment.
                  </p>
                )}
              </>
            )}

            {safeCapacity && safeCapacity.telemetryAvailable && (
              <div
                className={`${styles.capacityBanner} ${
                  safeCapacity.availability === "unavailable"
                    ? styles.capacityBannerUnavailable
                    : safeCapacity.availability === "tight"
                    ? styles.capacityBannerTight
                    : styles.capacityBannerAvailable
                }`}
                role="status"
                aria-live="polite"
              >
                <span
                  className={`${styles.capacityBadge} ${
                    safeCapacity.availability === "unavailable"
                      ? styles.capacityBadgeRed
                      : safeCapacity.availability === "tight"
                      ? styles.capacityBadgeAmber
                      : styles.capacityBadgeGreen
                  }`}
                >
                  {safeCapacity.availability === "unavailable" ? (
                    <AlertCircle size={13} />
                  ) : safeCapacity.availability === "tight" ? (
                    <Info size={13} />
                  ) : (
                    <CheckCircle2 size={13} />
                  )}
                  <span>{safeCapacity.badgeLabel}</span>
                </span>
                <span>{safeCapacity.message}</span>
                {safeCapacity.actionableGuidance && (
                  <strong className={styles.capacityGuidanceStrong}>{safeCapacity.actionableGuidance}</strong>
                )}
              </div>
            )}

            {errorMsg && <div className={styles.errorBanner}>{errorMsg}</div>}
          </div>

          {/* Modal Footer */}
          <div className={styles.noticeModalFooter}>
            <div className={styles.modalActionBtns}>
              {isFree ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    className={styles.modalCancelBtn}
                    onClick={onClose}
                    disabled={isSubmitting}
                  >
                    Not now
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    className={styles.modalPrimaryBtn}
                    onClick={handlePublish}
                    loading={isSubmitting}
                    disabled={isSubmitting || !isWalletPinReady || isCapacityBlocked}
                  >
                    Publish to Feed
                  </Button>
                </>
              ) : step === "options" ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    className={styles.modalCancelBtn}
                    onClick={onClose}
                    disabled={isSubmitting}
                  >
                    Not now
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    className={styles.modalPrimaryBtn}
                    onClick={handlePayClick}
                    loading={isSubmitting}
                    disabled={isSubmitting || hasInsufficientWallet || isCapacityBlocked}
                  >
                    Pay
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    className={styles.modalCancelBtn}
                    onClick={() => !isSubmitting && setStep("options")}
                    disabled={isSubmitting}
                  >
                    Not now
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    className={styles.modalPrimaryBtn}
                    onClick={handlePublish}
                    loading={isSubmitting}
                    disabled={isSubmitting || !isWalletPinReady || isCapacityBlocked}
                  >
                    Proceed
                  </Button>
                </>
              )}
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
