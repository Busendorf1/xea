"use client";

import React, { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Info, XCircle } from "lucide-react";
import { HighlightItem } from "./types";
import { formatCurrency } from "@/lib/utils/currency";
import {
  clampDailyRetargetCap,
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateNgn,
  normalizeHighlightType,
} from "@/lib/highlights/highlightLifecycle";
import WalletPinField, {
  isWalletPinErrorResponse,
  formatWalletPinErrorMessage,
} from "@/components/ui/WalletPinField";
import Button from "@/components/ui/Button";
import styles from "./PublishHighlightPaymentModal.module.css";

interface PublishHighlightPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  item: HighlightItem | null;
  userBalance: number;
  userCountry?: string | null;
  isAdmin?: boolean;
  onSuccess: (publishedHl: HighlightItem) => void;
}

export default function PublishHighlightPaymentModal({
  isOpen,
  onClose,
  item,
  userBalance,
  userCountry = null,
  isAdmin = false,
  onSuccess,
}: PublishHighlightPaymentModalProps) {
  const [step, setStep] = useState<"options" | "confirm">("options");
  const [paymentMethod, setPaymentMethod] = useState<"wallet" | "card">("wallet");
  const [walletPin, setWalletPin] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  const calculateCost = (hl: HighlightItem) => {
    if (isAdmin || hl.is_admin_post) return 0;
    const days = hl.campaign_days || 1;
    const hlType = normalizeHighlightType(hl.highlight_type);
    const baseFloorNgn = getHighlightDailyFloorRateNgn(hlType, userCountry || hl.country || null);
    const tierFloorNgn =
      hlType === "feed"
        ? computeFeedRetargetDailyCost(clampDailyRetargetCap(hl.daily_retarget_cap), baseFloorNgn)
        : baseFloorNgn;
    const bidNgn = hl.is_bidded && hl.bid_price ? Number(hl.bid_price) : 0;
    const dailyRate = hl.is_bidded ? Math.max(tierFloorNgn, bidNgn) : tierFloorNgn;
    return Math.round(dailyRate * days);
  };

  useEffect(() => {
    if (isOpen && item) {
      setStep("options");
      setWalletPin("");
      inFlightRef.current = false;
      idempotencyRef.current = null;
      setIsSubmitting(false);
      setErrorMsg(null);
      const cost = calculateCost(item);
      if (userBalance >= cost) {
        setPaymentMethod("wallet");
      } else {
        setPaymentMethod("card");
      }
    }
  }, [isOpen, item, userBalance]);

  if (!isOpen || !item) return null;

  const totalCost = calculateCost(item);
  const isFree = totalCost <= 0 || Boolean(item.is_admin_post) || Boolean(isAdmin);
  const hasInsufficientWallet = !isFree && paymentMethod === "wallet" && userBalance < totalCost;

  const handlePayClick = () => {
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

  const handlePublish = async () => {
    if (isSubmitting || inFlightRef.current) return;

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
    const intentSig = `publish_highlight|${item.id}|${methodTag}|${isFree ? 0 : totalCost}`;
    if (!idempotencyRef.current || idempotencyRef.current.sig !== intentSig) {
      const freshKey =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `pub_hl_${crypto.randomUUID()}`
          : `pub_hl_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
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
            type: "publish_highlight",
            amount: isFree ? 0 : totalCost,
            idempotencyKey,
            ...(requiresWalletPin ? { pin: walletPin } : {}),
            metadata: {
              type: "publish_highlight",
              highlightId: item.id,
            },
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          if (isWalletPinErrorResponse(res.status, data)) {
            setWalletPin("");
            throw new Error(formatWalletPinErrorMessage(data, `Wallet PIN verification failed (${res.status}).`));
          }
          throw new Error(data.error || `Failed to publish highlight (${res.status}).`);
        }

        idempotencyRef.current = null;
        try {
          sessionStorage.removeItem("paayh_statement_cache");
          window.dispatchEvent(new CustomEvent("paayh:balance_updated"));
        } catch {}

        onSuccess(data.highlight || item);
        onClose();
      } else {
        const res = await fetch("/api/payments/initialize", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            type: "publish_highlight",
            amount: totalCost,
            idempotencyKey,
            metadata: {
              type: "publish_highlight",
              highlightId: item.id,
              user_email: item.user_email,
            },
            callbackUrl: `${window.location.origin}/logged-in?view=myads&tab=highlights`,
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
                {isFree ? "Publish Highlight" : step === "options" ? "Publish Highlight" : "Confirm Payment"}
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
                {item.highlight_type === "feed"
                  ? "Your Feed Highlight has been reviewed and approved. Launch it into the live feed & highlights."
                  : "Your Flash Highlight has been reviewed and approved. Launch it directly into the highlights tray."}
              </p>
            ) : step === "options" ? (
              <>
                <p className={styles.noticeModalBodyPara}>
                  Your highlight has been reviewed. Pay{" "}
                  <strong>{formatCurrency(totalCost, userCountry || item.country, { convertFromNgn: true })}</strong> to launch
                  it into{" "}
                  {item.highlight_type === "feed" ? "the live feed & highlights" : "the highlights tray"}.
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
                          Available: {formatCurrency(userBalance, userCountry || item.country, { convertFromNgn: true })}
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
                  Pay <strong>{formatCurrency(totalCost, userCountry || item.country, { convertFromNgn: true })}</strong> via{" "}
                  {paymentMethod === "wallet" ? "Wallet" : "Card / Bank Transfer"} to
                  launch directly into the live feed.
                </p>
                {requiresWalletPin && (
                  <WalletPinField
                    id="publish-highlight-wallet-pin"
                    value={walletPin}
                    onChange={(val) => {
                      setWalletPin(val);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    disabled={isSubmitting}
                  />
                )}
              </>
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
                    disabled={isSubmitting}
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
                    disabled={isSubmitting || hasInsufficientWallet}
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
                    disabled={isSubmitting || !isWalletPinReady}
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
