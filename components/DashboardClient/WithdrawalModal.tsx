"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Check, AlertCircle, ShieldCheck, ChevronLeft, ChevronRight, CreditCard } from "lucide-react";
import type { WithdrawalBeneficiary } from "@/lib/withdrawals/beneficiariesHelper";
import { withdrawalSchema } from "@/lib/validationSchemas";
import {
  getMinWithdrawalAmount,
  getPaayhPlatformFee,
  getUserCurrency,
  NGN_PER_USD,
} from "@/lib/utils/currency";
import {
  formatPhoneInputLive,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
  validatePhoneNumber,
} from "@/lib/utils/phoneFormat";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import { UserProfile, DEFAULT_NIGERIAN_BANKS } from "./types";
import { TransferSuccessData } from "@/components/ui/TransferSuccessModal";
import Button from "@/components/ui/Button";
import styles from "./DashboardModals.module.css";

const TURNSTILE_SCRIPT_ID = "cf-turnstile-script";
const CONFIGURED_TURNSTILE_SITE_KEY = (
  process.env.NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY ||
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
  ""
).trim();

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (window.turnstile) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let script = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
    const onLoad = () => resolve();
    const onError = () => reject(new Error("Could not load security verification script"));

    if (script) {
      script.addEventListener("load", onLoad, { once: true });
      script.addEventListener("error", onError, { once: true });
      if (window.turnstile) resolve();
      return;
    }

    script = document.createElement("script");
    script.id = TURNSTILE_SCRIPT_ID;
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
    document.head.appendChild(script);
  });
}

function estimateKoraFee(_amount: number): number {
  return 53.75;
}

interface WithdrawalModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: UserProfile;
  walletUnlockToken?: string;
  onUnlockExpired?: () => void;
  formatCurrency: (amount: number | string) => string;
  onSuccess: (data: TransferSuccessData) => void;
  onUpdateBalance: (newBalance: number, newWithdrawal: number) => void;
  onRefreshProfile: () => void;
  onFetchNotifications: () => void;
}

function formatWithdrawalErrorMsg(msg: string, status?: number): string {
  if (!msg) {
    return "Withdrawal failed. Disbursements are processed via Nigerian clearing rails; please try using a verified Nigerian bank account (NUBAN).";
  }
  const lower = msg.toLowerCase();
  if (
    status === 403 ||
    status === 429 ||
    status === 503 ||
    lower.includes("nigeria") ||
    lower.includes("pin") ||
    lower.includes("locked") ||
    lower.includes("attempt") ||
    lower.includes("phone") ||
    lower.includes("balance") ||
    lower.includes("minimum") ||
    lower.includes("verification") ||
    lower.includes("human") ||
    lower.includes("security") ||
    lower.includes("review") ||
    lower.includes("paused") ||
    lower.includes("temporarily") ||
    lower.includes("limit") ||
    lower.includes("hold") ||
    lower.includes("suspended") ||
    lower.includes("blocked") ||
    lower.includes("restricted") ||
    lower.includes("origin")
  ) {
    return msg;
  }
  return `${msg}. Disbursements are processed via Nigerian clearing rails; please check your details or try using a Nigerian bank account (NUBAN).`;
}

export default function WithdrawalModal({
  isOpen,
  onClose,
  user,
  walletUnlockToken = "",
  onUnlockExpired,
  formatCurrency,
  onSuccess,
  onUpdateBalance,
  onRefreshProfile,
  onFetchNotifications,
}: WithdrawalModalProps) {
  const [banks, setBanks] = useState<any[]>(DEFAULT_NIGERIAN_BANKS);
  const [selectedBank, setSelectedBank] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [withdrawPhone, setWithdrawPhone] = useState("");
  const [resolvedAccountName, setResolvedAccountName] = useState("");
  const [resolvingAccount, setResolvingAccount] = useState(false);
  const [resolveAttempt, setResolveAttempt] = useState(0);
  const [resolveFailed, setResolveFailed] = useState(false);
  const [beneficiaries, setBeneficiaries] = useState<WithdrawalBeneficiary[]>([]);
  const [loadingBeneficiaries, setLoadingBeneficiaries] = useState(false);
  const [beneficiarySearch, setBeneficiarySearch] = useState("");
  const beneficiariesRowRef = useRef<HTMLDivElement | null>(null);
  const beneficiariesAbortRef = useRef<AbortController | null>(null);
  const [submittingWithdrawal, setSubmittingWithdrawal] = useState(false);
  const [withdrawalError, setWithdrawalError] = useState("");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [turnstileRequired, setTurnstileRequired] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileSiteKey, setTurnstileSiteKey] = useState(CONFIGURED_TURNSTILE_SITE_KEY);
  const [turnstileError, setTurnstileError] = useState("");
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const submittingWithdrawalRef = useRef<boolean>(false);
  const withdrawalIdempotencyRef = useRef<{ sig: string; key: string } | null>(null);
  const isUSD = getUserCurrency(user?.country) === "USD";
  const minWithdrawal = getMinWithdrawalAmount(user?.country);
  const minWithdrawalNgn = minWithdrawal.amountNgn;
  const minWithdrawalLabel = isUSD
    ? `${minWithdrawal.formatted} (₦${minWithdrawalNgn.toLocaleString("en-NG")})`
    : minWithdrawal.formatted;

  const resetTurnstileWidget = useCallback(() => {
    setTurnstileToken("");
    if (typeof window !== "undefined" && turnstileWidgetIdRef.current && window.turnstile) {
      try {
        window.turnstile.reset(turnstileWidgetIdRef.current);
      } catch {}
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setWithdrawAmount(user.balance.toString());
      setWithdrawPhone("");
      setWithdrawalError("");
      setTurnstileRequired(false);
      setTurnstileToken("");
      setTurnstileError("");
      setTurnstileSiteKey(CONFIGURED_TURNSTILE_SITE_KEY);
      if (formRef.current) {
        formRef.current.scrollTop = 0;
      }
    } else {
      setTurnstileRequired(false);
      setTurnstileToken("");
      setTurnstileError("");
    }
  }, [isOpen, user.balance]);

  useEffect(() => {
    const activeSiteKey = turnstileSiteKey || CONFIGURED_TURNSTILE_SITE_KEY;
    const shouldLoad = isOpen && Boolean(activeSiteKey) && (turnstileRequired || Boolean(CONFIGURED_TURNSTILE_SITE_KEY));
    if (!shouldLoad) return;

    let cancelled = false;
    setTurnstileError("");

    loadTurnstileScript()
      .then(() => {
        if (cancelled || !turnstileContainerRef.current || !window.turnstile) return;
        if (turnstileWidgetIdRef.current) {
          try {
            window.turnstile.remove(turnstileWidgetIdRef.current);
          } catch {}
          turnstileWidgetIdRef.current = null;
        }
        try {
          const activeThemeAttr =
            typeof document !== "undefined"
              ? document.documentElement.getAttribute("data-theme")
              : null;
          const resolvedTurnstileTheme: "dark" | "light" | "auto" =
            activeThemeAttr === "dark"
              ? "dark"
              : activeThemeAttr === "white" || activeThemeAttr === "light"
              ? "light"
              : "auto";
          turnstileWidgetIdRef.current = window.turnstile.render(turnstileContainerRef.current, {
            sitekey: activeSiteKey,
            action: "withdrawal",
            theme: resolvedTurnstileTheme,
            size: turnstileRequired ? "normal" : "invisible",
            callback: (token: string) => {
              if (!cancelled) {
                setTurnstileToken(token);
                setTurnstileError("");
              }
            },
            "error-callback": () => {
              if (!cancelled) {
                setTurnstileToken("");
                setTurnstileError(
                  turnstileRequired
                    ? "Security check could not complete. Please try again."
                    : ""
                );
              }
            },
            "expired-callback": () => {
              if (!cancelled) setTurnstileToken("");
            },
          });
        } catch {
          if (!cancelled && turnstileRequired) {
            setTurnstileError("Unable to initialize security verification. Please retry.");
          }
        }
      })
      .catch(() => {
        if (!cancelled && turnstileRequired) {
          setTurnstileError("Could not load security verification. Check your connection and try again.");
        }
      });

    return () => {
      cancelled = true;
      if (typeof window !== "undefined" && turnstileWidgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(turnstileWidgetIdRef.current);
        } catch {}
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [isOpen, turnstileRequired, turnstileSiteKey, turnstileAttempt]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") {
      setKeyboardOpen(false);
      return;
    }

    const previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const updateViewport = () => {
      const el = overlayRef.current;
      const vv = window.visualViewport;
      if (vv) {
        const isKbOpen = window.innerHeight - vv.height > 120;
        setKeyboardOpen(isKbOpen);
        if (el) {
          el.style.top = `${vv.offsetTop}px`;
          el.style.height = `${vv.height}px`;
        }
      } else {
        setKeyboardOpen(false);
        if (el) {
          el.style.removeProperty("top");
          el.style.removeProperty("height");
        }
      }
    };

    updateViewport();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", updateViewport);
    vv?.addEventListener("scroll", updateViewport);
    window.addEventListener("resize", updateViewport);

    return () => {
      document.body.style.overflow = previousBodyOverflow;
      vv?.removeEventListener("resize", updateViewport);
      vv?.removeEventListener("scroll", updateViewport);
      window.removeEventListener("resize", updateViewport);
      if (overlayRef.current) {
        overlayRef.current.style.removeProperty("top");
        overlayRef.current.style.removeProperty("height");
      }
    };
  }, [isOpen]);

  const handleFieldFocusCapture = useCallback((e: React.FocusEvent<HTMLFormElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target || !["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
    const scrollTarget = () => {
      try {
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch {}
    };
    scrollTarget();
    window.setTimeout(scrollTarget, 180);
  }, []);

  useEffect(() => {
    if (isOpen) {
      const fetchBanks = async () => {
        try {
          const res = await fetch("/api/withdrawals/banks");
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data) && data.length > 0) {
              setBanks(data);
            }
          }
        } catch (e) {
          console.error("Failed to fetch banks:", e);
        }
      };
      fetchBanks();

      beneficiariesAbortRef.current?.abort();
      const ctrl = new AbortController();
      beneficiariesAbortRef.current = ctrl;
      setLoadingBeneficiaries(true);
      setBeneficiarySearch("");
      fetch("/api/withdrawals/beneficiaries", { signal: ctrl.signal, cache: "no-store" })
        .then(async (res) => {
          if (!res.ok) return;
          const data = await res.json().catch(() => null);
          if (!ctrl.signal.aborted && Array.isArray(data?.beneficiaries)) {
            setBeneficiaries(data.beneficiaries);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!ctrl.signal.aborted) setLoadingBeneficiaries(false);
        });

      return () => {
        ctrl.abort();
      };
    } else {
      beneficiariesAbortRef.current?.abort();
    }
  }, [isOpen]);

  const filteredBeneficiaries = beneficiarySearch.trim()
    ? beneficiaries.filter((b) => {
        const q = beneficiarySearch.trim().toLowerCase();
        return (
          b.accountName.toLowerCase().includes(q) ||
          b.bankName.toLowerCase().includes(q) ||
          b.accountLast4.includes(q)
        );
      })
    : beneficiaries;

  const handleSelectBeneficiary = useCallback(
    (b: WithdrawalBeneficiary) => {
      setSelectedBank(b.bankCode);
      setAccountNumber(b.accountNumber);
      setResolvedAccountName(b.accountName !== "Saved Bank Account" ? b.accountName : "");
      setResolveFailed(false);
      setWithdrawalError("");
      // Ensure bank exists in dropdown even if live list hasn't returned it
      setBanks((prev) => {
        if (prev.some((item) => String(item.code) === String(b.bankCode))) return prev;
        return [...prev, { code: b.bankCode, name: b.bankName }];
      });
    },
    []
  );

  useEffect(() => {
    const cleanBank = String(selectedBank || "").trim();
    const cleanAcct = String(accountNumber || "").replace(/\D/g, "");
    if (cleanAcct.length === 10 && cleanBank) {
      let active = true;
      const timer = window.setTimeout(async () => {
        if (!active) return;
        setResolvingAccount(true);
        setResolveFailed(false);
        setWithdrawalError("");
        setResolvedAccountName("");
        try {
          const res = await fetch("/api/withdrawals/resolve", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ accountNumber: cleanAcct, bankCode: cleanBank }),
          });
          const data = await res.json().catch(() => null);
          if (!active) return;
          if (res.ok && data?.account_name) {
            const rawName = String(data.account_name || "").trim();
            setResolvedAccountName(
              /enc:v[12]:/i.test(rawName) ? "VERIFIED ACCOUNT HOLDER" : rawName
            );
            setResolveFailed(false);
          } else {
            setResolveFailed(true);
            setWithdrawalError(
              formatWithdrawalErrorMsg(
                toClientFriendlyApiError(res.status, data, "Could not resolve account details"),
                res.status
              )
            );
          }
        } catch (e: any) {
          if (!active) return;
          setResolveFailed(true);
          setWithdrawalError(toClientFriendlyError(e, "Try again later"));
        } finally {
          if (active) setResolvingAccount(false);
        }
      }, 180);

      return () => {
        active = false;
        window.clearTimeout(timer);
      };
    } else {
      setResolvingAccount(false);
      setResolveFailed(false);
      setResolvedAccountName("");
    }
  }, [accountNumber, selectedBank, resolveAttempt]);

  const handleWithdrawSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Synchronous mutex prevents rapid double-clicks and DevTools disabled-button bypasses
    if (submittingWithdrawal || submittingWithdrawalRef.current) return;
    setWithdrawalError("");

    const amountNum = parseFloat(withdrawAmount);
    const validation = withdrawalSchema.safeParse({
      amount: amountNum,
      bankCode: selectedBank,
      accountNumber,
      accountName: resolvedAccountName || "Resolving...",
    });

    if (!validation.success) {
      setWithdrawalError(validation.error.issues[0]?.message || "Invalid withdrawal details.");
      return;
    }

    if (user.balance < minWithdrawalNgn) {
      setWithdrawalError(`Minimum wallet balance required to initiate a withdrawal is ${minWithdrawalLabel}.`);
      return;
    }

    if (amountNum < minWithdrawalNgn) {
      setWithdrawalError(`Minimum withdrawal amount per transaction is ${minWithdrawalLabel}.`);
      return;
    }

    if (amountNum > user.balance) {
      setWithdrawalError("Insufficient wallet balance for this withdrawal amount.");
      return;
    }

    const phoneCheck = validatePhoneNumber(withdrawPhone, user.country);
    if (!phoneCheck.ok) {
      setWithdrawalError(phoneCheck.error);
      return;
    }
    const normalizedWithdrawPhone = phoneCheck.normalized;

    if (!walletUnlockToken) {
      onUnlockExpired?.();
      return;
    }

    if (!resolvedAccountName) {
      setWithdrawalError("Please resolve bank account details before submitting");
      return;
    }

    const effectiveSiteKey = turnstileSiteKey || CONFIGURED_TURNSTILE_SITE_KEY;
    if (turnstileRequired && effectiveSiteKey && !turnstileToken) {
      setWithdrawalError("Please complete the human verification check before submitting.");
      return;
    }

    submittingWithdrawalRef.current = true;
    setSubmittingWithdrawal(true);
    try {
      const bank = banks.find((b) => b.code === selectedBank);
      // Reuse a stable idempotency key per (bankCode, accountNumber, amount) intent so retries never double-payout
      const intentSig = `${selectedBank}|${accountNumber}|${amountNum.toFixed(2)}`;
      if (!withdrawalIdempotencyRef.current || withdrawalIdempotencyRef.current.sig !== intentSig) {
        const freshKey =
          typeof crypto !== "undefined" && crypto.randomUUID
            ? `wd_web_${crypto.randomUUID()}`
            : `wd_web_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
        withdrawalIdempotencyRef.current = { sig: intentSig, key: freshKey };
      }
      const idempotencyKey = withdrawalIdempotencyRef.current.key;
      const res = await fetch("/api/withdrawals/initiate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          bankCode: selectedBank,
          bankName: bank?.name || "Unknown Bank",
          accountNumber,
          amount: amountNum,
          phone: normalizedWithdrawPhone,
          walletUnlockToken,
          idempotencyKey,
          ...(turnstileToken ? { turnstileToken } : {}),
        }),
      });

      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        withdrawalIdempotencyRef.current = null;
        setTurnstileToken("");
        setTurnstileRequired(false);
        onClose();
        const finalBal =
          typeof data.newBalance === "number" ? data.newBalance : Math.max(0, (user.balance || 0) - amountNum);
        const koraFee = estimateKoraFee(amountNum);
        const paayhFee = getPaayhPlatformFee(user.country).amountNgn;
        const resolvedFee = typeof data.fee === "number" ? data.fee : koraFee + paayhFee;
        const resolvedNet =
          typeof data.netAmount === "number"
            ? data.netAmount
            : Math.max(0, amountNum - resolvedFee);
        const nextPendingWd = (user.withdrawal || 0) + amountNum;
        onUpdateBalance(finalBal, nextPendingWd);
        try {
          sessionStorage.removeItem("paayh_statement_cache");
          window.dispatchEvent(
            new CustomEvent("xea:wallet-updated", {
              detail: { newBalance: finalBal, newWithdrawal: nextPendingWd, reference: data.reference },
            })
          );
          window.dispatchEvent(new CustomEvent("xea:notifications-updated"));
          window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
          window.dispatchEvent(new CustomEvent("paayh:balance_updated"));
          window.dispatchEvent(new CustomEvent("paayh:payment_verified", { detail: { reference: data.reference } }));
        } catch {}
        const isQueued = data.queued === true || data.status === "queued";
        const isReviewHold =
          isQueued && typeof data.message === "string" && /review|hold/i.test(data.message);
        onSuccess({
          type: "withdrawal",
          title:
            data.status === "success"
              ? "Withdrawal Completed"
              : isReviewHold
              ? "Withdrawal Queued for Review"
              : isQueued
              ? "Withdrawal Queued"
              : "Withdrawal Processing",
          amount: resolvedNet,
          bankName: bank?.name || "Bank Account",
          accountNumber,
          accountName: resolvedAccountName,
          reference: data.reference,
          newBalance: finalBal,
        });
        onRefreshProfile();
        onFetchNotifications();
      } else {
        if (res.status === 401 && data?.code === "PIN_UNLOCK_EXPIRED") {
          onUnlockExpired?.();
          return;
        }
        if (res.status === 403 && data?.requiresTurnstile) {
          const responseSiteKey =
            typeof data.siteKey === "string" && data.siteKey.trim()
              ? data.siteKey.trim()
              : CONFIGURED_TURNSTILE_SITE_KEY;
          setTurnstileSiteKey(responseSiteKey);
          setTurnstileRequired(true);
          setTurnstileToken("");
          setTurnstileAttempt((prev) => prev + 1);
          setWithdrawalError(
            responseSiteKey
              ? (typeof data.error === "string" && data.error.trim()
                  ? data.error.trim()
                  : "Please complete the human verification check below to continue.")
              : "Human verification is temporarily unavailable. Please try again shortly."
          );
          return;
        }
        resetTurnstileWidget();
        setWithdrawalError(
          formatWithdrawalErrorMsg(
            toClientFriendlyApiError(res.status, data, "Failed to process withdrawal"),
            res.status
          )
        );
      }
    } catch (e: any) {
      setWithdrawalError(toClientFriendlyError(e, "Try again later"));
    } finally {
      submittingWithdrawalRef.current = false;
      setSubmittingWithdrawal(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          ref={overlayRef}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className={`${styles.modalOverlay} ${keyboardOpen ? styles.modalOverlayKeyboardOpen : ""}`}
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
              <div className={styles.modalTitleGroup}>
                <h3 className={styles.modalTitle}>Request Bank Withdrawal</h3>
                <div className={styles.modalSubtitle}>
                  Available: <span className={styles.balanceHighlight}>
                    {isUSD
                      ? `₦${(user.balance ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })} ($${((user.balance ?? 0) / NGN_PER_USD).toFixed(2)} USD)`
                      : `₦${(user.balance ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
                  </span>
                </div>
              </div>
              <button onClick={onClose} className={styles.closeBtn} aria-label="Close">
                <X size={18} />
              </button>
            </div>
            <form
              ref={formRef}
              onSubmit={handleWithdrawSubmit}
              onFocusCapture={handleFieldFocusCapture}
              className={styles.modalBodyColumn}
            >
              {(loadingBeneficiaries && beneficiaries.length === 0) ? (
                <div className={styles.beneficiaryLoadingText}>Loading saved bank accounts...</div>
              ) : beneficiaries.length > 0 ? (
                <div className={styles.beneficiariesSection}>
                  <div className={styles.beneficiariesHeader}>
                    <div className={styles.beneficiariesTitleRow}>
                      <span className={styles.beneficiariesTitle}>Saved Beneficiaries</span>
                      <span className={styles.beneficiariesCountPill}>{beneficiaries.length}</span>
                    </div>
                    <div className={styles.beneficiariesNavControls}>
                      <button
                        type="button"
                        aria-label="Scroll beneficiaries left"
                        className={styles.beneficiariesScrollBtn}
                        onClick={() => beneficiariesRowRef.current?.scrollBy({ left: -220, behavior: "smooth" })}
                      >
                        <ChevronLeft size={13} />
                      </button>
                      <button
                        type="button"
                        aria-label="Scroll beneficiaries right"
                        className={styles.beneficiariesScrollBtn}
                        onClick={() => beneficiariesRowRef.current?.scrollBy({ left: 220, behavior: "smooth" })}
                      >
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                  {beneficiaries.length > 5 && (
                    <input
                      type="text"
                      className={styles.beneficiariesSearchInput}
                      placeholder="Search saved bank accounts..."
                      value={beneficiarySearch}
                      onChange={(e) => setBeneficiarySearch(e.target.value)}
                    />
                  )}
                  <div ref={beneficiariesRowRef} className={styles.beneficiariesRow}>
                    {filteredBeneficiaries.map((b) => {
                      const isActive =
                        selectedBank === b.bankCode && accountNumber === b.accountNumber;
                      return (
                        <div
                          key={b.id}
                          className={`${styles.beneficiaryChip} ${isActive ? styles.beneficiaryChipActive : ""}`}
                        >
                          <button
                            type="button"
                            className={styles.beneficiaryChipSelectBtn}
                            onClick={() => handleSelectBeneficiary(b)}
                            title={`${b.accountName} · ${b.bankName} ••••${b.accountLast4}`}
                          >
                            <CreditCard size={14} strokeWidth={2} />
                            <span className={styles.beneficiaryName}>
                              {b.accountName.split(/\s+/)[0] || b.bankName}
                            </span>
                            <span className={styles.beneficiaryMeta}>
                              {`${b.bankName.split(/\s+/)[0]} · ••${b.accountLast4}`}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Select Bank</label>
                <select
                  value={selectedBank}
                  onChange={(e) => setSelectedBank(e.target.value)}
                  required
                  className={styles.formInput}
                >
                  <option value="">Choose Your Bank</option>
                  {banks.map((b, index) => (
                    <option key={`${b.code}-${index}`} value={b.code}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Account Number</label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={14}
                  placeholder="10 digit Account Number"
                  value={accountNumber}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, "");
                    const normalized =
                      digits.length === 11 && /^0[789][01]\d{8}$/.test(digits)
                        ? digits.slice(1)
                        : digits.length === 13 && /^234[789][01]\d{8}$/.test(digits)
                        ? digits.slice(3)
                        : digits.slice(0, 10);
                    setAccountNumber(normalized);
                  }}
                  required
                  className={styles.formInput}
                />
              </div>

              {resolvingAccount && (
                <div className={styles.resolvingPill}>Verifying account details with bank...</div>
              )}

              {!resolvingAccount && resolveFailed && !resolvedAccountName && accountNumber.length === 10 && selectedBank && (
                <button
                  type="button"
                  onClick={() => setResolveAttempt((prev) => prev + 1)}
                  style={{
                    alignSelf: "flex-start",
                    background: "transparent",
                    border: "1px solid currentColor",
                    borderRadius: 999,
                    padding: "4px 12px",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    opacity: 0.9,
                    marginTop: -4,
                    marginBottom: 8,
                  }}
                >
                  Retry account verification
                </button>
              )}

              {resolvedAccountName && (
                <div className={styles.resolvedPill}>
                  <span className={styles.resolvedNameCheck}>
                    <Check size={13} strokeWidth={2.5} />
                  </span>
                  <span className={styles.resolvedName}>{resolvedAccountName}</span>
                </div>
              )}

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>
                  Withdrawal Amount (₦ NGN)
                </label>
                <input
                  type="number"
                  min={minWithdrawalNgn}
                  max={user.balance}
                  placeholder={`Min ₦${minWithdrawalNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}${isUSD ? ` (${minWithdrawal.formatted} USD)` : ""}`}
                  value={withdrawAmount}
                  onChange={(e) => setWithdrawAmount(e.target.value)}
                  required
                  className={styles.formInput}
                />
                {isUSD && (
                  <p className={styles.usdDisbursementHint}>
                    Disbursements are cleared in Nigerian Naira (₦). Global reference: $1.00 USD = ₦1,500 NGN.
                  </p>
                )}
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Registered Phone</label>
                <input
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  maxLength={16}
                  placeholder={PHONE_PLACEHOLDER}
                  value={withdrawPhone}
                  onChange={(e) => setWithdrawPhone(formatPhoneInputLive(e.target.value))}
                  onBlur={() => {
                    const normalized = normalizePhoneToE164(withdrawPhone, user.country);
                    if (normalized && normalized !== withdrawPhone) {
                      setWithdrawPhone(normalized);
                    }
                  }}
                  required
                  className={styles.formInput}
                />
                <p className={styles.usdDisbursementHint}>{PHONE_FORMAT_HINT}</p>
              </div>

              {(user.balance ?? 0) < minWithdrawalNgn && (
                <div className={styles.balanceWarningBox}>
                  <AlertCircle size={15} />
                  <span>
                    Your wallet balance is below the minimum required limit of {minWithdrawalLabel}.
                  </span>
                </div>
              )}

              {withdrawAmount && parseFloat(withdrawAmount) > 0 && (() => {
                const amt = parseFloat(withdrawAmount) || 0;
                const koraFee = estimateKoraFee(amt);
                const paayhFeeSpec = getPaayhPlatformFee(user.country);
                const totalFee = Number((koraFee + paayhFeeSpec.amountNgn).toFixed(2));
                const netReceive = Math.max(0, Number((amt - totalFee).toFixed(2)));
                return (
                  <div className={styles.feeSummaryCard}>
                    <div className={styles.feeSummaryRow}>
                      <span>Bank Transfer Fee (Kora):</span>
                      <span className={styles.feeSummaryValBold}>
                        ₦{koraFee.toFixed(2)}
                      </span>
                    </div>
                    <div className={styles.feeSummaryRow}>
                      <span>Paayh Service Fee:</span>
                      <span className={styles.feeSummaryValBold}>
                        {isUSD
                          ? `${paayhFeeSpec.formatted} (₦${paayhFeeSpec.amountNgn.toFixed(2)})`
                          : `₦${paayhFeeSpec.amountNgn.toFixed(2)}`}
                      </span>
                    </div>
                    <div className={styles.feeSummaryRow}>
                      <span>Total Charges:</span>
                      <span className={styles.feeSummaryValBold}>
                        ₦{totalFee.toFixed(2)}
                      </span>
                    </div>
                    <div className={styles.feeSummaryRow}>
                      <span>Disbursement Schedule:</span>
                      <span className={styles.feeSummaryVal}>Instant / Payout Window</span>
                    </div>
                    <div className={styles.feeSummaryTotalRow}>
                      <span className={styles.receiveLabel}>You Receive:</span>
                      <span className={styles.receiveAmount}>
                        {`₦${netReceive.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                        {isUSD && ` (~$${(netReceive / NGN_PER_USD).toFixed(2)} USD)`}
                      </span>
                    </div>
                  </div>
                );
              })()}

              {(turnstileRequired || Boolean(CONFIGURED_TURNSTILE_SITE_KEY)) && (
                <div
                  className={turnstileRequired ? styles.turnstileBox : styles.turnstileHidden}
                  aria-hidden={!turnstileRequired}
                >
                  {turnstileRequired && (
                    <div className={styles.turnstileHeader}>
                      <ShieldCheck size={14} />
                      <span>Human Verification Required</span>
                    </div>
                  )}
                  <div ref={turnstileContainerRef} />
                  {turnstileRequired && turnstileError && (
                    <div className={styles.turnstileError}>{turnstileError}</div>
                  )}
                </div>
              )}

              {withdrawalError && <div className={styles.errorText} role="alert">{withdrawalError}</div>}

              <Button
                type="submit"
                variant="primary"
                size="lg"
                loading={submittingWithdrawal}
                disabled={
                  submittingWithdrawal ||
                  !resolvedAccountName ||
                  (turnstileRequired && Boolean(turnstileSiteKey || CONFIGURED_TURNSTILE_SITE_KEY) && !turnstileToken) ||
                  (user.balance ?? 0) < minWithdrawalNgn ||
                  (parseFloat(withdrawAmount) || 0) < minWithdrawalNgn ||
                  (parseFloat(withdrawAmount) || 0) > (user.balance ?? 0)
                }
                className={styles.brandSubmitBtn}
              >
                {submittingWithdrawal
                  ? "Processing Withdrawal..."
                  : turnstileRequired && Boolean(turnstileSiteKey || CONFIGURED_TURNSTILE_SITE_KEY) && !turnstileToken
                  ? "Complete Verification to Withdraw"
                  : (user.balance ?? 0) < minWithdrawalNgn
                  ? `Min. ${minWithdrawal.formatted} Balance Required`
                  : (parseFloat(withdrawAmount) || 0) > 0 && (parseFloat(withdrawAmount) || 0) < minWithdrawalNgn
                  ? `Min. Withdrawal is ${minWithdrawal.formatted}`
                  : (parseFloat(withdrawAmount) || 0) > (user.balance ?? 0)
                  ? "Amount Exceeds Balance"
                  : "Withdraw Funds"}
              </Button>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
