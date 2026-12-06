"use client";

import React, { useEffect, useState } from "react";
import { Lock } from "lucide-react";
import styles from "./WalletPinField.module.css";

const PIN_ERROR_CODES = new Set([
  "PIN_REQUIRED",
  "PIN_INVALID",
  "PIN_LOCKED",
  "PIN_NOT_SET",
  "NO_PIN",
]);

/**
 * Checks whether an API error payload represents a Wallet PIN validation,
 * setup, or 45-minute lockout failure.
 */
export function isWalletPinErrorResponse(status: number, data: Record<string, any> | null | undefined): boolean {
  if (!data && status !== 401 && status !== 429) return false;
  if (data?.requiresPinSetup) return true;
  if (typeof data?.code === "string" && PIN_ERROR_CODES.has(data.code)) return true;
  if (status === 401 || status === 429) {
    const errText = String(data?.error || "").toLowerCase();
    if (!errText || errText.includes("pin") || errText.includes("lockout") || errText.includes("locked")) {
      return true;
    }
  }
  return typeof data?.error === "string" && data.error.toLowerCase().includes("wallet pin");
}

/**
 * Formats Wallet PIN API failures (setup required, invalid attempts remaining,
 * or 45-minute lockout) into clear user-facing guidance.
 */
export function formatWalletPinErrorMessage(
  data: Record<string, any> | null | undefined,
  fallback = "Wallet PIN verification failed. Please check your 4-digit PIN and try again."
): string {
  const baseMsg = typeof data?.error === "string" && data.error.trim() ? data.error.trim() : fallback;
  if (data?.requiresPinSetup || data?.code === "PIN_NOT_SET" || data?.code === "NO_PIN") {
    return `${baseMsg} Set your 4-digit Wallet PIN on your Dashboard Wallet card before paying from Wallet Balance.`;
  }
  if (typeof data?.attemptsRemaining === "number" && !baseMsg.toLowerCase().includes("attempt")) {
    return `${baseMsg} (${data.attemptsRemaining} ${data.attemptsRemaining === 1 ? "attempt" : "attempts"} remaining before 45-minute lockout.)`;
  }
  return baseMsg;
}

interface WalletPinFieldProps {
  value: string;
  onChange: (pin: string) => void;
  disabled?: boolean;
  error?: string | null;
  id?: string;
  label?: string;
  hint?: string;
}

export default function WalletPinField({
  value,
  onChange,
  disabled = false,
  error = null,
  id = "wallet-pin-input",
  label = "4-Digit Wallet PIN",
  hint = "Enter the 4-digit Wallet PIN from your Dashboard Wallet card to authorize this payment.",
}: WalletPinFieldProps) {
  const [hasPin, setHasPin] = useState<boolean>(true);
  const [setupPin, setSetupPin] = useState("");
  const [confirmSetupPin, setConfirmSetupPin] = useState("");
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupMsg, setSetupMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [showReset, setShowReset] = useState(false);
  const [resetEmail, setResetEmail] = useState("");
  const [resetNewPin, setResetNewPin] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMsg, setResetMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/wallet/pin", { method: "GET", credentials: "same-origin" })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((data) => {
        if (active && data && typeof data.hasPin === "boolean") {
          setHasPin(data.hasPin);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleSetupSubmit = async () => {
    if (setupBusy) return;
    const p1 = setupPin.replace(/\D/g, "").slice(0, 4);
    const p2 = confirmSetupPin.replace(/\D/g, "").slice(0, 4);
    if (!/^\d{4}$/.test(p1)) {
      setSetupMsg({ type: "err", text: "Enter a 4-digit PIN." });
      return;
    }
    if (p1 !== p2) {
      setSetupMsg({ type: "err", text: "PINs do not match." });
      return;
    }
    setSetupBusy(true);
    setSetupMsg(null);
    try {
      const res = await fetch("/api/wallet/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "setup",
          pin: p1,
          confirmPin: p2,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSetupMsg({ type: "err", text: data?.error || "Failed to create Wallet PIN." });
        return;
      }
      setHasPin(true);
      onChange(p1);
      setSetupPin("");
      setConfirmSetupPin("");
      setSetupMsg({ type: "ok", text: "Wallet PIN created! You can confirm your payment now." });
    } catch {
      setSetupMsg({ type: "err", text: "Something went wrong, please try again." });
    } finally {
      setSetupBusy(false);
    }
  };

  const handleResetSubmit = async () => {
    if (resetBusy) return;
    if (!resetEmail.trim() || !/^\d{4}$/.test(resetNewPin)) {
      setResetMsg({ type: "err", text: "Enter your registered email and a 4-digit new PIN." });
      return;
    }
    setResetBusy(true);
    setResetMsg(null);
    try {
      const res = await fetch("/api/wallet/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "reset",
          confirmEmail: resetEmail.trim(),
          newPin: resetNewPin,
          confirmPin: resetNewPin,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setResetMsg({ type: "err", text: data?.error || "Failed to reset Wallet PIN." });
        return;
      }
      onChange(resetNewPin);
      setResetMsg({ type: "ok", text: "Wallet PIN reset! You can confirm below now." });
      setShowReset(false);
      setResetNewPin("");
    } catch {
      setResetMsg({ type: "err", text: "Something went wrong, please try again." });
    } finally {
      setResetBusy(false);
    }
  };

  if (!hasPin) {
    return (
      <div className={styles.setupCard}>
        <div className={styles.setupHeader}>
          <Lock size={14} strokeWidth={2.2} />
          <span>Create 4-Digit Wallet PIN</span>
        </div>
        <span className={styles.setupSubtitle}>
          Set a 4-digit Wallet PIN once to authorize wallet payments.
        </span>
        <div className={styles.setupInputsRow}>
          <input
            type="password"
            inputMode="numeric"
            maxLength={4}
            placeholder="4-digit PIN"
            value={setupPin}
            disabled={disabled || setupBusy}
            onChange={(e) => setSetupPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            className={styles.setupPinInput}
          />
          <input
            type="password"
            inputMode="numeric"
            maxLength={4}
            placeholder="Confirm"
            value={confirmSetupPin}
            disabled={disabled || setupBusy}
            onChange={(e) => setConfirmSetupPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            className={styles.setupPinInput}
          />
        </div>
        {setupMsg && (
          <span className={setupMsg.type === "ok" ? styles.setupMsgOk : styles.setupMsgErr}>
            {setupMsg.text}
          </span>
        )}
        <button
          type="button"
          onClick={handleSetupSubmit}
          disabled={disabled || setupBusy}
          className={styles.primaryBtn}
        >
          {setupBusy ? "Saving PIN..." : "Save Wallet PIN"}
        </button>
      </div>
    );
  }

  return (
    <div className={`${styles.fieldCard} ${error ? styles.fieldCardError : ""}`.trim()}>
      <div className={styles.headerRow}>
        <label htmlFor={id} className={styles.label}>
          <Lock size={14} strokeWidth={2.2} />
          <span>{label}</span>
        </label>
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            setShowReset((prev) => !prev);
            setResetMsg(null);
          }}
          className={styles.resetToggleBtn}
        >
          {showReset ? "Back to PIN" : "Forgot / Reset PIN?"}
        </button>
      </div>

      <input
        id={id}
        type="password"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={4}
        pattern="\d{4}"
        placeholder="••••"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 4))}
        className={`${styles.pinInput} ${error ? styles.pinInputError : ""}`.trim()}
      />

      {showReset && (
        <div className={styles.resetPanel}>
          <span className={styles.resetTitle}>
            Reset Forgotten Wallet PIN
          </span>
          <input
            type="email"
            placeholder="Registered account email"
            value={resetEmail}
            onChange={(e) => setResetEmail(e.target.value)}
            disabled={resetBusy}
            className={styles.resetEmailInput}
          />
          <input
            type="password"
            inputMode="numeric"
            maxLength={4}
            placeholder="New 4-digit PIN"
            value={resetNewPin}
            onChange={(e) => setResetNewPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            disabled={resetBusy}
            className={styles.resetPinInput}
          />
          <button
            type="button"
            onClick={handleResetSubmit}
            disabled={resetBusy}
            className={styles.resetSubmitBtn}
          >
            {resetBusy ? "Resetting PIN..." : "Set New PIN"}
          </button>
        </div>
      )}

      {resetMsg && (
        <div className={resetMsg.type === "ok" ? styles.statusBannerOk : styles.statusBannerErr}>
          {resetMsg.text}
        </div>
      )}

      <span className={styles.hintText}>
        {hint}
      </span>

      {error && (
        <div role="alert" className={styles.errorAlert}>
          {error}
        </div>
      )}
    </div>
  );
}
