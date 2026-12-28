"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { MIN_WITHDRAWAL_NGN } from "@/lib/utils/currency";
import styles from "./page.module.css";
import { CheckCircle2, AlertCircle, X, AlertTriangle } from "lucide-react";
import Button from "@/components/ui/Button";
import { motion, AnimatePresence } from "framer-motion";
import { clearClientAuthCaches } from "@/lib/utils/clientLogout";
import { useI18n } from "@/lib/i18n/I18nProvider";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

function sanitizeRelativeAppUrl(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (s.startsWith("/") && !s.startsWith("//") && !s.includes("\\")) {
    return s;
  }
  return fallback;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `deact_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

interface Session {
  user?: {
    email?: string | null;
    name?: string | null;
    image?: string | null;
  };
}

type DeactivateAccountProps = {
  session: Session;
};

export default function DeactivateAccount({ session }: DeactivateAccountProps) {
  const { t } = useI18n();
  const [step, setStep] = useState<"confirm" | "done">("confirm");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [walletPin, setWalletPin] = useState("");
  const [hasWalletPin, setHasWalletPin] = useState(false);
  const [pinStatusFailed, setPinStatusFailed] = useState(false);
  const [walletBalance, setWalletBalance] = useState<number>(0);
  const [forfeitRequiredAmount, setForfeitRequiredAmount] = useState<number | null>(null);
  const [forfeitConfirmed, setForfeitConfirmed] = useState(false);
  const [stepUpReauthUrl, setStepUpReauthUrl] = useState<string | null>(null);
  const [pinNotSetError, setPinNotSetError] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [holdProgress, setHoldProgress] = useState(0);
  const holdIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const redirectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const email = session?.user?.email;

  const cancelHold = useCallback(() => {
    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
    setHoldProgress(0);
  }, []);

  const loadPinStatus = useCallback(async () => {
    try {
      const r = await fetch("/api/wallet/pin", { method: "GET", cache: "no-store" });
      if (!r.ok) {
        setPinStatusFailed(true);
        return;
      }
      const d = await r.json().catch(() => null);
      if (typeof d?.hasPin === "boolean") {
        setHasWalletPin(d.hasPin);
        setPinStatusFailed(false);
      } else {
        setPinStatusFailed(true);
      }
    } catch {
      setPinStatusFailed(true);
    }
  }, []);

  useEffect(() => {
    let active = true;
    loadPinStatus();
    fetch("/api/profile", { method: "GET", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d) return;
        const bal = Number(d.balance ?? 0);
        if (Number.isFinite(bal) && bal > 0) {
          setWalletBalance(bal);
          if (bal < 10000) {
            setForfeitRequiredAmount(bal);
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      cancelHold();
      if (redirectTimeoutRef.current) {
        clearTimeout(redirectTimeoutRef.current);
        redirectTimeoutRef.current = null;
      }
    };
  }, [cancelHold, loadPinStatus]);

  const closeModal = useCallback(() => {
    if (loading || inFlightRef.current) return;
    cancelHold();
    setShowModal(false);
    setWalletPin("");
    setForfeitConfirmed(false);
    setError("");
  }, [loading, cancelHold]);

  useEffect(() => {
    if (!showModal) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeModal();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [showModal, closeModal]);

  const startHold = () => {
    if (loading || inFlightRef.current) return;
    if (hasWalletPin && !/^\d{4}$/.test(walletPin.trim())) {
      setError("Please enter your 4-digit Wallet PIN before holding to delete.");
      return;
    }
    const needsForfeit = (forfeitRequiredAmount !== null && forfeitRequiredAmount > 0) || walletBalance > 0;
    if (needsForfeit && !forfeitConfirmed) {
      setError("Please tick the box confirming forfeiture of your remaining wallet balance.");
      return;
    }
    cancelHold();
    const startTime = Date.now();
    const duration = 2000;

    holdIntervalRef.current = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(100, (elapsed / duration) * 100);
      setHoldProgress(progress);
      if (elapsed >= duration) {
        if (holdIntervalRef.current) {
          clearInterval(holdIntervalRef.current);
          holdIntervalRef.current = null;
        }
        void handleFinalDelete();
      }
    }, 25);
  };

  const handleOpenConfirmation = () => {
    if (!email) {
      setError("No active session found.");
      return;
    }
    setError("");
    idempotencyKeyRef.current = makeIdempotencyKey();
    setShowModal(true);
  };

  const handleFinalDelete = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError("");
    setStepUpReauthUrl(null);
    setPinNotSetError(false);

    const idemKey = idempotencyKeyRef.current || makeIdempotencyKey();
    idempotencyKeyRef.current = idemKey;

    try {
      const res = await fetch("/api/profile/deactivate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idemKey,
        },
        body: JSON.stringify({
          confirmEmail: (email || "").trim().toLowerCase(),
          forfeitConfirmed: forfeitConfirmed === true,
          ...(walletPin.trim() ? { pin: walletPin.trim() } : {}),
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.success) {
        if (data?.code === "STEP_UP_AUTH_REQUIRED") {
          setStepUpReauthUrl(
            sanitizeRelativeAppUrl(
              data.reauthUrl,
              "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in"
            )
          );
          setError(
            data.error ||
              "Recent re-authentication required. Please sign in again to deactivate your account."
          );
          setShowModal(false);
          inFlightRef.current = false;
          return;
        }
        if (data?.code === "PIN_REQUIRED") {
          setHasWalletPin(true);
          setPinStatusFailed(false);
          setError(data.error || "Please enter your 4-digit Wallet PIN to authorize deletion.");
          inFlightRef.current = false;
          return;
        }
        if (data?.code === "PIN_NOT_SET") {
          setPinNotSetError(true);
          setError(
            data.error ||
              "Please set up your 4-digit Wallet PIN before deactivating an account with a remaining balance."
          );
          setShowModal(false);
          inFlightRef.current = false;
          return;
        }
        if (data?.error === "FORFEIT_REQUIRED" || data?.code === "FORFEIT_REQUIRED") {
          const amt = Number(data?.balance ?? walletBalance);
          if (Number.isFinite(amt) && amt > 0) {
            setForfeitRequiredAmount(amt);
            setWalletBalance(amt);
          }
          setForfeitConfirmed(false);
          setError(
            data.message ||
              "Please confirm that you agree to forfeit your remaining wallet balance before deactivating."
          );
          inFlightRef.current = false;
          return;
        }
        throw new Error(data.message || data.error || "Failed to deactivate account.");
      }

      if (typeof window !== "undefined") {
        clearClientAuthCaches();
      }

      setShowModal(false);
      setStep("done");

      // Redirect to Auth0 logout to clear session
      redirectTimeoutRef.current = setTimeout(() => {
        window.location.href = "/user/logout";
      }, 2000);
    } catch (err: any) {
      console.error("❌ Deactivation error:", err);
      inFlightRef.current = false;
      setError(err.message || "An unexpected error occurred during deactivation.");
      setShowModal(false);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.container}>
        <h1 className={styles.title}>{t("deact.title", "Deactivate Account")}</h1>

        {step === "confirm" && (
          <div className={styles.card}>
            <div className={styles.warningHeader}>
              
              <p className={styles.warningText}>
                {t("deact.subtitle", "Review what happens before permanently deactivating your account.")}
              </p>
            </div>

            <div className="notranslate" translate="no" lang="en" dir="ltr">
            <p className={styles.subtitle}>
              ALL account deactivation (self-deletion, 60-day dormancy, or admin removal) is immediate and permanent with
              no recovery trash or 30-day restore window. Accounts holding ₦10,000 or more must withdraw funds first
              (NGN withdrawals start at ₦{MIN_BALANCE_TO_WITHDRAW_NGN} available balance: ₦{MIN_WITHDRAWAL_NGN} minimum
              withdrawal plus the ₦{MIN_WALLET_RESERVE_NGN} Paayh Platform Payment Rail and Maintenance Fee minimum balance). This deletes all associated data:
            </p>

            <ul className={styles.list}>
              <li> Active Advertisements</li>
              <li> Highlights and Campaigns</li>
              <li> Account Monetization Progress</li>
              <li> Followers, Invites and Agent Network</li>
              <li> Wallet Balance and Payment Records</li>
              <li> User Profile and Demographics</li>
            </ul>
            </div>

            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>
                Account to be permanently deleted:
              </label>
              <div className={styles.accountEmailBox}>
                {email || "Current Account"}
              </div>
            </div>

            {pinStatusFailed && !hasWalletPin && (
              <div className={styles.errorBox}>
                <AlertCircle size={16} color="var(--danger)" />
                <span>
                  Unable to verify your Wallet PIN status.{" "}
                  <button
                    type="button"
                    onClick={() => void loadPinStatus()}
                    style={{ textDecoration: "underline", background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0 }}
                  >
                    Retry
                  </button>
                </span>
              </div>
            )}

            {error && (
              <div className={styles.errorBox}>
                <AlertCircle size={16} color="var(--danger)" />
                <span>{error}</span>
              </div>
            )}

            {stepUpReauthUrl && (
              <div style={{ marginTop: "8px", marginBottom: "12px" }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={() => {
                    window.location.href = stepUpReauthUrl;
                  }}
                >
                  Re-authenticate to Continue
                </Button>
              </div>
            )}

            {pinNotSetError && (
              <div style={{ marginTop: "8px", marginBottom: "12px" }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={() => {
                    window.location.href = "/logged-in?view=profile";
                  }}
                >
                  Set Up Wallet PIN
                </Button>
              </div>
            )}

            <div className={styles.buttons}>
              <Button
                type="button"
                variant="danger"
                size="md"
                onClick={handleOpenConfirmation}
                disabled={loading}
                className={styles.danger}
              >
                {t("deact.continueBtn", "Permanently Delete")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                onClick={() => {
                  document.cookie = "paayh_active_tab=feed; path=/; max-age=604800; SameSite=Lax";
                  try {
                    sessionStorage.setItem("paayh_active_tab", "feed");
                  } catch {}
                  window.location.href = "/";
                }}
                disabled={loading}
                className={styles.cancel}
              >
                {t("deact.cancelBtn", "Not now")}
              </Button>
            </div>
          </div>
        )}

        {step === "done" && (
          <div className={styles.card}>
            <div className={styles.doneHeader}>
              <CheckCircle2 size={32} className={styles.doneIcon} />
              <h2>{t("deact.doneTitle", "Account Deleted")}</h2>
            </div>
            <p className={styles.doneText}>
              {t("deact.doneSub", "Your account, campaigns, and data have been permanently deleted.")}
            </p>
          </div>
        )}

        {/* Apple-styled Destructive Confirmation Modal */}
        <AnimatePresence>
          {showModal && (
            <div
              role="presentation"
              className={styles.modalOverlay}
              onClick={closeModal}
            >
              <motion.div
                role="dialog"
                aria-modal="true"
                aria-labelledby="deactivate-modal-title"
                initial={{ opacity: 0, scale: 0.95, y: 15 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 10 }}
                transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                className={styles.modalContent}
                onClick={(e) => e.stopPropagation()}
              >
                <div className={styles.modalHeader}>
                  <div className={styles.modalIconBadge}>
                    <AlertTriangle size={24} color="var(--danger)" />
                  </div>
                  <button
                    type="button"
                    aria-label="Close confirmation dialog"
                    className={styles.modalCloseBtn}
                    onClick={closeModal}
                    disabled={loading}
                  >
                    <X size={18} />
                  </button>
                </div>

                <div className={styles.modalBody}>
                  <h3 id="deactivate-modal-title" className={styles.modalTitle}>{t("deact.modalTitle", "Irreversible Account Deletion")}</h3>
                  <div className="notranslate" translate="no" lang="en" dir="ltr">
                  <p className={styles.modalDescription}>
                    You are about to permanently delete <strong>{email}</strong> with no recovery trash or 30-day restore window. All remaining wallet balances under ₦10,000 (forfeited to the Paayh Platform Payment Rail &amp; Maintenance Fee), campaign credits, and user data will be permanently purged.
                  </p>
                  <p className={styles.modalWarningNote}>
                    This action cannot be undone. Are you absolutely certain?
                  </p>
                  {walletBalance >= 10000 && (
                    <div className={styles.errorBox} style={{ marginTop: "12px" }}>
                      <AlertCircle size={16} color="var(--danger)" />
                      <span>
                        Accounts holding ₦10,000 or more must withdraw funds before deactivating.
                      </span>
                    </div>
                  )}
                  {error && (
                    <div className={styles.errorBox} role="alert" style={{ marginTop: "12px" }}>
                      <AlertCircle size={16} color="var(--danger)" />
                      <span>{error}</span>
                    </div>
                  )}
                  {hasWalletPin && (
                    <div className={styles.inputGroup} style={{ marginTop: "12px" }}>
                      <label className={styles.inputLabel} htmlFor="deactivate-wallet-pin">
                        Enter 4-Digit Wallet PIN to Authorize Deletion:
                      </label>
                      <input
                        id="deactivate-wallet-pin"
                        type="password"
                        inputMode="numeric"
                        maxLength={4}
                        autoComplete="off"
                        placeholder="••••"
                        value={walletPin}
                        onChange={(e) => {
                          setWalletPin(e.target.value.replace(/\D/g, "").slice(0, 4));
                          if (error) setError("");
                        }}
                        disabled={loading}
                        style={{
                          width: "100%",
                          padding: "10px 12px",
                          borderRadius: "10px",
                          border: "1px solid var(--border, #334155)",
                          background: "var(--card, transparent)",
                          color: "inherit",
                          fontSize: "16px",
                          letterSpacing: "0.35em",
                          textAlign: "center",
                        }}
                      />
                    </div>
                  )}
                  {((forfeitRequiredAmount !== null && forfeitRequiredAmount > 0) || walletBalance > 0) && (
                    <label
                      htmlFor="deactivate-forfeit-confirm"
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: "8px",
                        marginTop: "12px",
                        padding: "10px 12px",
                        borderRadius: "10px",
                        border: "1px solid var(--danger, #ef4444)",
                        fontSize: "13px",
                        lineHeight: "1.4",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        id="deactivate-forfeit-confirm"
                        type="checkbox"
                        checked={forfeitConfirmed}
                        onChange={(e) => {
                          setForfeitConfirmed(e.target.checked);
                          if (error) setError("");
                        }}
                        disabled={loading}
                        style={{ marginTop: "2px" }}
                      />
                      <span>
                        I confirm that I agree to permanently forfeit my remaining wallet balance of{" "}
                        <strong>
                          ₦{(forfeitRequiredAmount ?? walletBalance).toLocaleString()}
                        </strong>{" "}
                        to the Paayh Platform Payment Rail &amp; Maintenance Fee.
                      </span>
                    </label>
                  )}
                  </div>
                </div>

                <div className={styles.modalActions}>
                  {(() => {
                    const radius = 9;
                    const circumference = 2 * Math.PI * radius;
                    const strokeDashoffset = circumference - (holdProgress / 100) * circumference;

                    return (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        onMouseDown={startHold}
                        onMouseUp={cancelHold}
                        onMouseLeave={cancelHold}
                        onTouchStart={startHold}
                        onTouchEnd={cancelHold}
                        disabled={loading}
                        className={styles.confirmDeleteBtn}
                      >
                        {loading ? (
                          "Deleting Account..."
                        ) : (
                          <>
                            <svg width="20" height="20" viewBox="0 0 24 24" className={styles.holdRingSvg}>
                              <circle cx="12" cy="12" r={radius} stroke="rgba(255,255,255,0.25)" strokeWidth="2.5" fill="none" />
                              <circle
                                cx="12"
                                cy="12"
                                r={radius}
                                stroke="#ffffff"
                                strokeWidth="2.5"
                                fill="none"
                                strokeDasharray={circumference}
                                strokeDashoffset={strokeDashoffset}
                                strokeLinecap="round"
                              />
                            </svg>
                            <span>{holdProgress > 0 ? t("deact.holding", "Hold to confirm...") : t("deact.holdBtn", "Hold 2s to Delete")}</span>
                          </>
                        )}
                      </motion.button>
                    );
                  })()}
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    onClick={closeModal}
                    disabled={loading}
                    className={styles.cancelModalBtn}
                  >
                    {t("common.cancel", "Cancel")}
                  </Button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
