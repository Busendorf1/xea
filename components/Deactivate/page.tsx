"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { MIN_WITHDRAWAL_NGN } from "@/lib/utils/currency";
import styles from "./page.module.css";
import { CheckCircle2, ShieldAlert, AlertCircle, X, AlertTriangle } from "lucide-react";
import Button from "@/components/ui/Button";
import { motion, AnimatePresence } from "framer-motion";

const MIN_WALLET_RESERVE_NGN = 100;
const MIN_BALANCE_TO_WITHDRAW_NGN = MIN_WITHDRAWAL_NGN + MIN_WALLET_RESERVE_NGN;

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
  const [step, setStep] = useState<"confirm" | "done">("confirm");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [walletPin, setWalletPin] = useState("");
  const [hasWalletPin, setHasWalletPin] = useState(false);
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

  useEffect(() => {
    let active = true;
    fetch("/api/wallet/pin", { method: "GET" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && typeof d?.hasPin === "boolean") {
          setHasWalletPin(d.hasPin);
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
  }, [cancelHold]);

  useEffect(() => {
    if (!showModal) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !loading && !inFlightRef.current) {
        cancelHold();
        setShowModal(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [showModal, loading, cancelHold]);

  const startHold = () => {
    if (loading || inFlightRef.current) return;
    if (hasWalletPin && !/^\d{4}$/.test(walletPin.trim())) {
      setError("Please enter your 4-digit Wallet PIN before holding to delete.");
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
          forfeitConfirmed: true,
          ...(walletPin.trim() ? { pin: walletPin.trim() } : {}),
        }),
      });

      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.message || data.error || "Failed to deactivate account.");
      }

      if (typeof window !== "undefined") {
        try {
          sessionStorage.clear();
          localStorage.clear();
        } catch {}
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
        <h1 className={styles.title}>Deactivate Account</h1>

        {step === "confirm" && (
          <div className={styles.card}>
            <div className={styles.warningHeader}>
              <ShieldAlert size={28} className={styles.warningIcon} />
              <p className={styles.warningText}>
                Are you sure you want to <strong>permanently delete</strong> your account?
              </p>
            </div>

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

            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>
                Account to be permanently deleted:
              </label>
              <div className={styles.accountEmailBox}>
                {email || "Current Account"}
              </div>
            </div>

            {error && (
              <div className={styles.errorBox}>
                <AlertCircle size={16} color="var(--danger)" />
                <span>{error}</span>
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
                Permanently Delete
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
                Not now
              </Button>
            </div>
          </div>
        )}

        {step === "done" && (
          <div className={styles.card}>
            <div className={styles.doneHeader}>
              <CheckCircle2 size={32} className={styles.doneIcon} />
              <h2>Account Deleted</h2>
            </div>
            <p className={styles.doneText}>
              Your account, campaigns, and data have been permanently deleted.
              <br />
              Redirecting you to the home page...
            </p>
          </div>
        )}

        {/* Apple-styled Destructive Confirmation Modal */}
        <AnimatePresence>
          {showModal && (
            <div
              role="presentation"
              className={styles.modalOverlay}
              onClick={() => !loading && setShowModal(false)}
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
                    onClick={() => {
                      if (!loading) {
                        cancelHold();
                        setShowModal(false);
                      }
                    }}
                    disabled={loading}
                  >
                    <X size={18} />
                  </button>
                </div>

                <div className={styles.modalBody}>
                  <h3 id="deactivate-modal-title" className={styles.modalTitle}>Irreversible Account Deletion</h3>
                  <p className={styles.modalDescription}>
                    You are about to permanently delete <strong>{email}</strong> with no recovery trash or 30-day restore window. All remaining wallet balances under ₦10,000 (forfeited to the Paayh Platform Payment Rail &amp; Maintenance Fee), campaign credits, and user data will be permanently purged.
                  </p>
                  <p className={styles.modalWarningNote}>
                    This action cannot be undone. Are you absolutely certain?
                  </p>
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
                            <span>{holdProgress > 0 ? "Hold to confirm..." : "Hold 2s to Delete"}</span>
                          </>
                        )}
                      </motion.button>
                    );
                  })()}
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      cancelHold();
                      setShowModal(false);
                    }}
                    disabled={loading}
                    className={styles.cancelModalBtn}
                  >
                    Cancel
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
