"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X } from "lucide-react";
import { sendMoneySchema } from "@/lib/validationSchemas";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import { UserProfile } from "./types";
import { TransferSuccessData } from "@/components/ui/TransferSuccessModal";
import styles from "./DashboardModals.module.css";

interface SendMoneyModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: UserProfile;
  defaultPin?: string;
  currentUserEmail: string;
  formatCurrency: (amount: number | string) => string;
  onSuccess: (data: TransferSuccessData) => void;
  onUpdateBalance: (newBalance: number) => void;
  onRefreshProfile: () => void;
  onFetchNotifications: () => void;
}

export default function SendMoneyModal({
  isOpen,
  onClose,
  user,
  defaultPin = "",
  currentUserEmail,
  formatCurrency,
  onSuccess,
  onUpdateBalance,
  onRefreshProfile,
  onFetchNotifications,
}: SendMoneyModalProps) {
  const [sendRecipientEmail, setSendRecipientEmail] = useState("");
  const [sendAmount, setSendAmount] = useState("");
  const [walletPin, setWalletPin] = useState("");
  const [submittingSend, setSubmittingSend] = useState(false);
  const [sendMoneyError, setSendMoneyError] = useState("");
  const [recipientLookup, setRecipientLookup] = useState<{
    status: "idle" | "resolving" | "resolved" | "not_found" | "error";
    key: string;
    displayName?: string;
    handle?: string | null;
    inputType?: "username" | "email";
    error?: string;
  }>({ status: "idle", key: "" });
  const lookupAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (isOpen) {
      setWalletPin(defaultPin || "");
      setSendMoneyError("");
    } else {
      lookupAbortRef.current?.abort();
    }
  }, [isOpen, defaultPin]);

  const isSyntacticallyResolvableRecipient = useCallback((rawValue: string): boolean => {
    const trimmed = rawValue.trim();
    if (!trimmed || trimmed.length < 2) return false;
    const isEmail = trimmed.includes("@") && trimmed.includes(".") && !trimmed.startsWith("@");
    if (isEmail) {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed.toLowerCase());
    }
    return /^@[a-zA-Z0-9_.-]{2,30}$/.test(trimmed) || /^[a-zA-Z0-9_]{2,30}$/.test(trimmed);
  }, []);

  const resolveRecipientNow = useCallback(
    async (rawValue: string, signal?: AbortSignal) => {
      const trimmed = rawValue.trim();
      const lowerKey = trimmed.toLowerCase();
      if (!trimmed || !isSyntacticallyResolvableRecipient(trimmed)) {
        setRecipientLookup({ status: "idle", key: lowerKey });
        return null;
      }

      const ownEmail = currentUserEmail.toLowerCase().trim();
      const ownHandle = (user?.username || "").toLowerCase().trim().replace(/^@+/, "");
      const cleanSearch = lowerKey.replace(/^@+/, "");
      if (lowerKey === ownEmail || (ownHandle && cleanSearch === ownHandle)) {
        const selfResult = {
          status: "error" as const,
          key: lowerKey,
          error: "You cannot send money to your own account.",
        };
        setRecipientLookup(selfResult);
        return selfResult;
      }

      setRecipientLookup({ status: "resolving", key: lowerKey });
      try {
        const res = await fetch(
          `/api/payments/resolve-recipient?recipient=${encodeURIComponent(trimmed)}`,
          { method: "GET", signal, cache: "no-store" }
        );
        const data = await res.json().catch(() => null);
        if (signal?.aborted) return null;

        if (res.ok && data?.found) {
          const okResult = {
            status: "resolved" as const,
            key: lowerKey,
            displayName: String(data.displayName || "").trim(),
            handle: data.handle ? String(data.handle) : null,
            inputType: data.inputType as "username" | "email",
          };
          setRecipientLookup(okResult);
          return okResult;
        }

        const isGenuineNotFound =
          res.status === 404 &&
          Boolean(data && (data.code === "RECIPIENT_NOT_FOUND" || data.found === false));
        const isClientRejection =
          res.status >= 400 && res.status < 500 && Boolean(data && typeof data === "object");

        if (!isClientRejection) {
          setRecipientLookup({ status: "idle", key: lowerKey });
          return null;
        }

        const errMsg = toClientFriendlyApiError(
          res.status,
          data,
          isGenuineNotFound && !trimmed.includes("@")
            ? "Username not found. Try their email instead."
            : "Could not verify recipient account."
        );
        const failResult = {
          status: (isGenuineNotFound ? "not_found" : "error") as "not_found" | "error",
          key: lowerKey,
          inputType: (data?.inputType || (trimmed.includes("@") && !trimmed.startsWith("@") ? "email" : "username")) as
            | "username"
            | "email",
          error: errMsg,
        };
        setRecipientLookup(failResult);
        return failResult;
      } catch (err: any) {
        if (err?.name === "AbortError" || signal?.aborted) return null;
        setRecipientLookup({ status: "idle", key: lowerKey });
        return null;
      }
    },
    [currentUserEmail, user?.username, isSyntacticallyResolvableRecipient]
  );

  useEffect(() => {
    if (!isOpen) return;
    lookupAbortRef.current?.abort();
    const trimmed = sendRecipientEmail.trim();
    if (!trimmed || !isSyntacticallyResolvableRecipient(trimmed)) {
      setRecipientLookup({ status: "idle", key: trimmed.toLowerCase() });
      return;
    }

    const controller = new AbortController();
    lookupAbortRef.current = controller;
    const timer = setTimeout(() => {
      void resolveRecipientNow(trimmed, controller.signal);
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, sendRecipientEmail, isSyntacticallyResolvableRecipient, resolveRecipientNow]);

  const handleSendMoneySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingSend) return;
    setSendMoneyError("");

    const rawRecipient = sendRecipientEmail.trim();
    const cleanEmail = rawRecipient.toLowerCase();
    const amountNum = parseFloat(sendAmount);

    const validation = sendMoneySchema.safeParse({
      recipientEmail: rawRecipient,
      amount: amountNum,
    });

    if (!validation.success) {
      setSendMoneyError(validation.error.issues[0]?.message || "Invalid transfer details.");
      return;
    }

    const userHandle = (user?.username || "").toLowerCase().trim().replace(/^@/, "");
    const cleanSearch = cleanEmail.replace(/^@/, "");

    if (cleanEmail === currentUserEmail.toLowerCase().trim() || (userHandle && cleanSearch === userHandle)) {
      setSendMoneyError("You cannot send money to your own account.");
      return;
    }

    const max20Percent = user.balance * 0.2;
    if (amountNum > max20Percent + 0.01) {
      setSendMoneyError(
        `Transfer amount cannot exceed 20% of your total balance (${formatCurrency(max20Percent)} max at a time).`
      );
      return;
    }

    if (amountNum > user.balance) {
      setSendMoneyError("Insufficient wallet balance for this transfer.");
      return;
    }

    const cleanPin = walletPin.trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      setSendMoneyError("Please enter your 4-digit Wallet PIN.");
      return;
    }

    if (recipientLookup.key === cleanEmail && recipientLookup.status === "not_found") {
      setSendMoneyError(recipientLookup.error || "Recipient account could not be verified.");
      return;
    }

    setSubmittingSend(true);
    try {
      if (recipientLookup.key !== cleanEmail || recipientLookup.status !== "resolved") {
        const precheck = await resolveRecipientNow(rawRecipient);
        if (precheck && (precheck.status === "not_found" || precheck.status === "error")) {
          setSendMoneyError(precheck.error || "Recipient account could not be verified.");
          setSubmittingSend(false);
          return;
        }
      }

      const idempotencyKey =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `trf_web_${crypto.randomUUID()}`
          : `trf_web_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;

      const res = await fetch("/api/payments/transfer", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          recipientEmail: rawRecipient,
          amount: amountNum,
          idempotencyKey,
          pin: cleanPin,
        }),
      });

      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        onClose();
        setSendRecipientEmail("");
        setSendAmount("");
        const finalBal =
          typeof data.new_balance === "number" ? data.new_balance : Math.max(0, (user.balance || 0) - amountNum);
        onUpdateBalance(finalBal);

        // Invalidate client-side statement cache and notify any mounted dashboard/statement views
        try {
          sessionStorage.removeItem("paayh_statement_cache");
          window.dispatchEvent(new CustomEvent("paayh:payment_verified", { detail: { reference: data.reference } }));
          window.dispatchEvent(new CustomEvent("paayh:transfer_completed", { detail: { reference: data.reference } }));
          window.dispatchEvent(new CustomEvent("xea:wallet-updated", { detail: { newBalance: finalBal, reference: data.reference } }));
          window.dispatchEvent(new CustomEvent("xea:notifications-updated"));
          window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
        } catch {}

        const recipientUserHandle = data.recipient_username || (cleanEmail.includes("@") ? `@${cleanEmail.split("@")[0]}` : `@${cleanEmail}`);
        onSuccess({
          amount: amountNum,
          recipientUsername: recipientUserHandle,
          recipientEmail: cleanEmail,
          reference: data.reference,
          newBalance: finalBal,
        });
        onRefreshProfile();
        onFetchNotifications();
      } else {
        if (res.status === 401 || res.status === 429) {
          setWalletPin("");
        }
        setSendMoneyError(
          toClientFriendlyApiError(
            res.status,
            data,
            "Failed to process transfer. Your balance remains unchanged."
          )
        );
      }
    } catch (e: any) {
      setSendMoneyError(toClientFriendlyError(e, "Try again later"));
    } finally {
      setSubmittingSend(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className={styles.modalOverlay}
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className={styles.modalContent}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h3>Send Money to User</h3>
              <button onClick={onClose} className={styles.closeBtn} aria-label="Close">
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSendMoneySubmit} className={styles.modalBody}>
              <div className={styles.balanceRow}>
                <span>Available Balance:</span>
                <span className={styles.balanceValue}>{formatCurrency(user.balance ?? 0)}</span>
              </div>

              <div className={styles.balanceRowSub}>
                <span>Max Transfer Limit (20%):</span>
                <span className={styles.maxAllowedValue}>{formatCurrency((user.balance ?? 0) * 0.2)}</span>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Recipient (Username or Email)</label>
                <input
                  type="text"
                  placeholder="Enter exact @username or email"
                  value={sendRecipientEmail}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setSendRecipientEmail(nextVal);
                    setRecipientLookup({ status: "idle", key: nextVal.trim().toLowerCase() });
                    if (sendMoneyError) setSendMoneyError("");
                  }}
                  required
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className={styles.formInput}
                />
                {recipientLookup.status === "resolving" && (
                  <div className={styles.resolvingPill}>Verifying recipient...</div>
                )}
                {recipientLookup.status === "resolved" && (
                  <div className={styles.resolvedPill}>
                    <span className={styles.resolvedNameCheck}>✓</span>
                    <span className={styles.resolvedName}>
                      {recipientLookup.displayName}
                      {recipientLookup.handle &&
                      recipientLookup.handle.toLowerCase() !==
                        (recipientLookup.displayName || "").toLowerCase()
                        ? ` (${recipientLookup.handle})`
                        : ""}
                    </span>
                  </div>
                )}
                {(recipientLookup.status === "not_found" || recipientLookup.status === "error") &&
                  recipientLookup.error && (
                    <div className={styles.errorText}>{recipientLookup.error}</div>
                  )}
                <span className={styles.formHintSmall}>Enter the exact @username (e.g. @alex) or registered email of the recipient.</span>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Amount to Send (₦)</label>
                <input
                  type="number"
                  step="0.01"
                  min={1}
                  max={user.balance * 0.2}
                  placeholder={`Max ₦${((user.balance ?? 0) * 0.2).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  value={sendAmount}
                  onChange={(e) => setSendAmount(e.target.value)}
                  required
                  className={styles.formInput}
                />
                <span className={styles.formHintSmall}>
                  Security Rules: Max 20% of your total balance at a time. Max 6 recipient users per day.
                </span>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>4-Digit Wallet PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={4}
                  placeholder="Enter 4-digit PIN"
                  value={walletPin}
                  onChange={(e) => setWalletPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  required
                  autoComplete="off"
                  className={styles.formInput}
                />
                <span className={styles.formHintSmall}>
                  5 incorrect PIN attempts lock PIN verification for 45 minutes.
                </span>
              </div>

              {sendMoneyError && <div className={styles.errorText}>{sendMoneyError}</div>}

              <button
                type="submit"
                disabled={
                  submittingSend ||
                  user.balance <= 0 ||
                  !/^\d{4}$/.test(walletPin) ||
                  recipientLookup.status === "resolving" ||
                  recipientLookup.status === "not_found"
                }
                className={styles.submitBtn}
              >
                {submittingSend ? "Processing Transfer..." : "Send Funds Instantly"}
              </button>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
