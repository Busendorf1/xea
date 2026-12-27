"use client";

import React, { useEffect, useRef } from "react";
import { motion, AnimatePresence, useDragControls, useMotionValue } from "framer-motion";
import { KeyRound, X, Check } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./DashboardWallet.module.css";

export type PinBoxMode = "closed" | "verify" | "setup" | "forgot" | "change" | "status_error";

interface WalletPinModalProps {
  pinMode: PinBoxMode;
  pendingAction: "none" | "withdraw" | "send";
  pinLoading: boolean;
  pinError: string;
  pinSuccessMsg: string;
  stepUpReauthUrl?: string | null;
  viewportBounds: { top: number; height: number; keyboardOpen: boolean } | null;
  pinDigits: string[];
  setPinDigits: React.Dispatch<React.SetStateAction<string[]>>;
  confirmDigits: string[];
  setConfirmDigits: React.Dispatch<React.SetStateAction<string[]>>;
  currentPinDigits: string[];
  setCurrentPinDigits: React.Dispatch<React.SetStateAction<string[]>>;
  pinRefs: React.MutableRefObject<Array<HTMLInputElement | null>>;
  confirmRefs: React.MutableRefObject<Array<HTMLInputElement | null>>;
  currentPinRefs: React.MutableRefObject<Array<HTMLInputElement | null>>;
  resetEmail: string;
  setResetEmail: React.Dispatch<React.SetStateAction<string>>;
  resetPhone: string;
  setResetPhone: React.Dispatch<React.SetStateAction<string>>;
  userEmail?: string;
  onClose: () => void;
  onSwitchMode: (mode: PinBoxMode) => void;
  onSubmitVerify: (fourDigitPin: string) => void;
  onSubmitSetup: (e: React.FormEvent) => void;
  onSubmitForgot: (e: React.FormEvent) => void;
  onSubmitChange: (e: React.FormEvent) => void;
  onResetInputs: () => void;
  onSetPinError: (msg: string) => void;
  onStepUpReauth?: () => void;
  onRetryStatus?: () => void;
}

export default function WalletPinModal({
  pinMode,
  pendingAction,
  pinLoading,
  pinError,
  pinSuccessMsg,
  stepUpReauthUrl,
  viewportBounds,
  pinDigits,
  setPinDigits,
  confirmDigits,
  setConfirmDigits,
  currentPinDigits,
  setCurrentPinDigits,
  pinRefs,
  confirmRefs,
  currentPinRefs,
  resetEmail,
  setResetEmail,
  resetPhone,
  setResetPhone,
  userEmail,
  onClose,
  onSwitchMode,
  onSubmitVerify,
  onSubmitSetup,
  onSubmitForgot,
  onSubmitChange,
  onResetInputs,
  onSetPinError,
  onStepUpReauth,
  onRetryStatus,
}: WalletPinModalProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const dragControls = useDragControls();
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);

  useEffect(() => {
    if (pinMode === "closed") {
      dragX.set(0);
      dragY.set(0);
      isDraggingRef.current = false;
    }
  }, [pinMode, dragX, dragY]);

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    if (viewportBounds) {
      el.style.top = `${viewportBounds.top}px`;
      el.style.height = `${viewportBounds.height}px`;
    } else {
      el.style.removeProperty("top");
      el.style.removeProperty("height");
    }
  }, [viewportBounds, pinMode]);

  const handleDragPointerDown = (e: React.PointerEvent) => {
    dragControls.start(e);
  };

  const handleDigitChange = (
    index: number,
    value: string,
    digits: string[],
    setDigits: React.Dispatch<React.SetStateAction<string[]>>,
    refs: React.MutableRefObject<Array<HTMLInputElement | null>>,
    autoSubmitOnFourth = false,
    nextGroupFirstRef?: HTMLInputElement | null
  ) => {
    const clean = value.replace(/\D/g, "");
    if (!clean) {
      const updated = [...digits];
      updated[index] = "";
      setDigits(updated);
      return;
    }

    if (clean.length >= 3 || (clean.length > 1 && !digits[index])) {
      const hasPriorDigits = index > 0 && digits.slice(0, index).some(Boolean);
      const startIdx = clean.length >= 4 || !hasPriorDigits ? 0 : index;
      const updated = startIdx === 0 ? ["", "", "", ""] : [...digits];
      const chars = clean.slice(0, 4 - startIdx).split("");
      chars.forEach((ch, offset) => {
        updated[startIdx + offset] = ch;
      });
      setDigits(updated);
      onSetPinError("");
      const nextIdx = startIdx + chars.length;
      if (nextIdx < 4) {
        refs.current[nextIdx]?.focus();
      } else if (nextGroupFirstRef) {
        nextGroupFirstRef.focus();
      } else {
        refs.current[3]?.focus();
        if (autoSubmitOnFourth && updated.every((d) => d.length === 1)) {
          onSubmitVerify(updated.join(""));
        }
      }
      return;
    }

    const digit = clean.slice(-1);
    const updated = [...digits];
    updated[index] = digit;
    setDigits(updated);
    onSetPinError("");

    if (index < 3) {
      refs.current[index + 1]?.focus();
    } else if (nextGroupFirstRef) {
      nextGroupFirstRef.focus();
    } else if (autoSubmitOnFourth && updated.every((d) => d.length === 1)) {
      onSubmitVerify(updated.join(""));
    }
  };

  const handleDigitKeyDown = (
    index: number,
    e: React.KeyboardEvent<HTMLInputElement>,
    digits: string[],
    setDigits: React.Dispatch<React.SetStateAction<string[]>>,
    refs: React.MutableRefObject<Array<HTMLInputElement | null>>
  ) => {
    if (e.key === "Backspace") {
      if (digits[index]) {
        const updated = [...digits];
        updated[index] = "";
        setDigits(updated);
      } else if (index > 0) {
        refs.current[index - 1]?.focus();
        const updated = [...digits];
        updated[index - 1] = "";
        setDigits(updated);
      }
    }
  };

  const renderFourDigitBoxes = (
    digits: string[],
    setDigits: React.Dispatch<React.SetStateAction<string[]>>,
    refs: React.MutableRefObject<Array<HTMLInputElement | null>>,
    autoSubmit = false,
    nextGroupFirstRef?: HTMLInputElement | null
  ) => (
    <div className={styles.pinBoxesRow}>
      {[0, 1, 2, 3].map((idx) => (
        <input
          key={idx}
          ref={(el) => {
            refs.current[idx] = el;
          }}
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          maxLength={4}
          value={digits[idx]}
          disabled={pinLoading || Boolean(pinSuccessMsg)}
          onFocus={(e) => {
            try {
              e.currentTarget.scrollIntoView({ block: "nearest", behavior: "smooth" });
            } catch {}
          }}
          onChange={(e) =>
            handleDigitChange(idx, e.target.value, digits, setDigits, refs, autoSubmit, nextGroupFirstRef)
          }
          onKeyDown={(e) => handleDigitKeyDown(idx, e, digits, setDigits, refs)}
          className={`${styles.pinDigitBox} ${digits[idx] ? styles.pinDigitBoxFilled : ""}`}
          aria-label={`PIN digit ${idx + 1}`}
        />
      ))}
    </div>
  );

  return (
    <AnimatePresence>
      {pinMode !== "closed" && (
        <motion.div
          ref={overlayRef}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className={`${styles.pinModalOverlay} notranslate ${viewportBounds?.keyboardOpen ? styles.pinModalOverlayTop : ""}`}
          translate="no"
          lang="en"
          dir="ltr"
          onClick={() => {
            if (!pinLoading && !isDraggingRef.current) onClose();
          }}
          role="dialog"
          aria-modal="true"
          aria-label="Wallet PIN Verification"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.97 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            drag
            dragControls={dragControls}
            dragListener={false}
            dragMomentum={false}
            dragElastic={0.05}
            dragConstraints={overlayRef}
            onDragStart={() => {
              isDraggingRef.current = true;
            }}
            onDragEnd={() => {
              setTimeout(() => {
                isDraggingRef.current = false;
              }, 60);
            }}
            style={{ x: dragX, y: dragY }}
            className={styles.pinModalSheet}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.pinDrawerBox}>
              <div
                className={styles.pinDragZone}
                onPointerDown={handleDragPointerDown}
                title="Drag to move"
                aria-label="Drag to reposition Wallet PIN modal"
              >
                <div className={styles.pinDragHandleBar} />
              </div>
              <div
                className={styles.pinDrawerHeader}
                onPointerDown={handleDragPointerDown}
                title="Drag to move"
              >
                <div className={styles.pinDrawerTitleRow}>
                  <KeyRound size={14} strokeWidth={2.2} />
                  <span>
                    {pinMode === "setup"
                      ? "Set 4-Digit Wallet PIN"
                      : pinMode === "verify"
                      ? "Enter 4-Digit Wallet PIN"
                      : pinMode === "forgot"
                      ? "Reset Forgotten PIN"
                      : pinMode === "status_error"
                      ? "Unable to Check PIN Status"
                      : "Change Wallet PIN"}
                  </span>
                </div>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={onClose}
                  className={styles.pinCloseBtn}
                  aria-label="Close PIN box"
                >
                  <X size={14} />
                </button>
              </div>

              {pinMode === "status_error" && (
                <div className={styles.pinFormSection}>
                  <p className={styles.pinSubText}>
                    We could not confirm whether your account already has a Wallet PIN right now. Please try again.
                  </p>
                  {pinError && <p className={styles.pinErrorText}>{pinError}</p>}
                  <div className={styles.pinFooterRow}>
                    <button
                      type="button"
                      onClick={onClose}
                      className={styles.pinTextLink}
                    >
                      Close
                    </button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={pinLoading}
                      disabled={pinLoading}
                      onClick={() => onRetryStatus?.()}
                      className={styles.pinSubmitBtn}
                    >
                      Retry
                    </Button>
                  </div>
                </div>
              )}

              {pinMode === "verify" && (
                <div className={styles.pinFormSection}>
                  <p className={styles.pinSubText}>
                    {pendingAction === "withdraw"
                      ? "Enter your 4-digit PIN to unlock withdrawals."
                      : pendingAction === "send"
                      ? "Enter your 4-digit PIN to send money."
                      : "Enter your 4-digit PIN to view balance and unlock transactions."}
                  </p>
                  {renderFourDigitBoxes(pinDigits, setPinDigits, pinRefs, true)}

                  {pinError && <p className={styles.pinErrorText}>{pinError}</p>}

                  <div className={styles.pinFooterRow}>
                    <button
                      type="button"
                      onClick={() => {
                        onResetInputs();
                        setResetEmail("");
                        onSwitchMode("forgot");
                      }}
                      className={styles.pinTextLink}
                    >
                      Forgot PIN?
                    </button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={pinLoading}
                      disabled={pinLoading || pinDigits.join("").length < 4}
                      onClick={() => onSubmitVerify(pinDigits.join(""))}
                      className={styles.pinSubmitBtn}
                    >
                      Unlock
                    </Button>
                  </div>
                </div>
              )}

              {pinMode === "setup" && (
                <form onSubmit={onSubmitSetup} className={styles.pinFormSection}>
                  <p className={styles.pinSubText}>
                    Create a 4-digit PIN to protect your wallet balance, transfers, and withdrawals. 5 incorrect attempts lock PIN access for 45 minutes.
                  </p>
                  <span className={styles.pinFieldLabel}>Create 4-Digit PIN</span>
                  {renderFourDigitBoxes(pinDigits, setPinDigits, pinRefs, false, confirmRefs.current[0])}

                  <span className={styles.pinFieldLabel}>Confirm 4-Digit PIN</span>
                  {renderFourDigitBoxes(confirmDigits, setConfirmDigits, confirmRefs, false)}

                  {pinError && <p className={styles.pinErrorText}>{pinError}</p>}

                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    loading={pinLoading}
                    disabled={
                      pinLoading ||
                      pinDigits.join("").length < 4 ||
                      confirmDigits.join("").length < 4
                    }
                    className={styles.pinPrimaryFullBtn}
                  >
                    Set PIN &amp; Unlock Wallet
                  </Button>
                </form>
              )}

              {pinMode === "forgot" && (
                <form onSubmit={onSubmitForgot} className={styles.pinFormSection}>
                  <p className={styles.pinSubText}>
                    Verify your registered account email to set a new 4-digit PIN.
                  </p>
                  <div className={styles.pinRecoveryField}>
                    <label className={styles.pinFieldLabel}>Registered Account Email</label>
                    <input
                      type="email"
                      name="email"
                      autoComplete="email"
                      placeholder="Type your registered email to confirm"
                      value={resetEmail}
                      disabled={pinLoading || Boolean(pinSuccessMsg)}
                      onChange={(e) => setResetEmail(e.target.value)}
                      className={styles.pinRecoveryInput}
                      required
                    />
                  </div>

                  <span className={styles.pinFieldLabel}>New 4-Digit PIN</span>
                  {renderFourDigitBoxes(pinDigits, setPinDigits, pinRefs, false, confirmRefs.current[0])}

                  <span className={styles.pinFieldLabel}>Confirm New PIN</span>
                  {renderFourDigitBoxes(confirmDigits, setConfirmDigits, confirmRefs, false)}

                  {pinError && <p className={styles.pinErrorText}>{pinError}</p>}
                  {pinSuccessMsg && (
                    <p className={styles.pinSuccessText}>
                      <Check size={13} /> {pinSuccessMsg}
                    </p>
                  )}

                  {stepUpReauthUrl && (
                    <Button
                      type="button"
                      variant="primary"
                      size="md"
                      disabled={pinLoading}
                      onClick={() => onStepUpReauth?.()}
                      className={styles.pinPrimaryFullBtn}
                    >
                      Sign in again to reset PIN
                    </Button>
                  )}

                  <div className={styles.pinFooterRow}>
                    <button
                      type="button"
                      onClick={() => {
                        onResetInputs();
                        onSwitchMode("verify");
                      }}
                      className={styles.pinTextLink}
                    >
                      Back to PIN
                    </button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      loading={pinLoading}
                      disabled={
                        pinLoading ||
                        Boolean(pinSuccessMsg) ||
                        pinDigits.join("").length < 4 ||
                        confirmDigits.join("").length < 4
                      }
                      className={styles.pinSubmitBtn}
                    >
                      Reset PIN
                    </Button>
                  </div>
                </form>
              )}

              {pinMode === "change" && (
                <form onSubmit={onSubmitChange} className={styles.pinFormSection}>
                  <span className={styles.pinFieldLabel}>Current 4-Digit PIN</span>
                  {renderFourDigitBoxes(
                    currentPinDigits,
                    setCurrentPinDigits,
                    currentPinRefs,
                    false,
                    pinRefs.current[0]
                  )}

                  <span className={styles.pinFieldLabel}>New 4-Digit PIN</span>
                  {renderFourDigitBoxes(pinDigits, setPinDigits, pinRefs, false, confirmRefs.current[0])}

                  <span className={styles.pinFieldLabel}>Confirm New PIN</span>
                  {renderFourDigitBoxes(confirmDigits, setConfirmDigits, confirmRefs, false)}

                  {pinError && <p className={styles.pinErrorText}>{pinError}</p>}
                  {pinSuccessMsg && (
                    <p className={styles.pinSuccessText}>
                      <Check size={13} /> {pinSuccessMsg}
                    </p>
                  )}

                  <div className={styles.pinFooterRow}>
                    <button
                      type="button"
                      onClick={() => {
                        onResetInputs();
                        setResetEmail("");
                        onSwitchMode("forgot");
                      }}
                      className={styles.pinTextLink}
                    >
                      Forgot current PIN?
                    </button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      loading={pinLoading}
                      disabled={
                        pinLoading ||
                        Boolean(pinSuccessMsg) ||
                        currentPinDigits.join("").length < 4 ||
                        pinDigits.join("").length < 4 ||
                        confirmDigits.join("").length < 4
                      }
                      className={styles.pinSubmitBtn}
                    >
                      Update PIN
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
