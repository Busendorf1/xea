"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Clock, ArrowLeft, Users, ChevronLeft, ChevronRight } from "lucide-react";
import { sendMoneySchema } from "@/lib/validationSchemas";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import { UserProfile } from "./types";
import { TransferSuccessData } from "@/components/ui/TransferSuccessModal";
import Avatar from "@/components/ui/Avatar";
import Button from "@/components/ui/Button";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { TransferBeneficiary } from "@/lib/payments/beneficiariesHelper";
import styles from "./DashboardModals.module.css";

interface SendMoneyModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: UserProfile;
  walletUnlockToken?: string;
  onUnlockExpired?: () => void;
  currentUserEmail: string;
  formatCurrency: (amount: number | string) => string;
  onSuccess: (data: TransferSuccessData) => void;
  onUpdateBalance: (newBalance: number) => void;
  onRefreshProfile: () => void;
  onFetchNotifications: () => void;
}

function formatHistoryDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleDateString();
  }
}

export default function SendMoneyModal({
  isOpen,
  onClose,
  user,
  walletUnlockToken = "",
  onUnlockExpired,
  currentUserEmail,
  formatCurrency,
  onSuccess,
  onUpdateBalance,
  onRefreshProfile,
  onFetchNotifications,
}: SendMoneyModalProps) {
  const { t } = useI18n();
  const [sendRecipientEmail, setSendRecipientEmail] = useState("");
  const [sendAmount, setSendAmount] = useState("");
  const [submittingSend, setSubmittingSend] = useState(false);
  const [sendMoneyError, setSendMoneyError] = useState("");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [beneficiaries, setBeneficiaries] = useState<TransferBeneficiary[]>([]);
  const [loadingBeneficiaries, setLoadingBeneficiaries] = useState(false);
  const [beneficiarySearch, setBeneficiarySearch] = useState("");
  const [beneficiaryScrollState, setBeneficiaryScrollState] = useState({
    canLeft: false,
    canRight: false,
  });
  const [activeHistoryBeneficiary, setActiveHistoryBeneficiary] =
    useState<TransferBeneficiary | null>(null);
  const [recipientLookup, setRecipientLookup] = useState<{
    status: "idle" | "resolving" | "resolved" | "not_found" | "error";
    key: string;
    displayName?: string;
    handle?: string | null;
    inputType?: "username" | "email";
    error?: string;
  }>({ status: "idle", key: "" });
  const lookupAbortRef = useRef<AbortController | null>(null);
  const beneficiariesAbortRef = useRef<AbortController | null>(null);
  const skipLookupKeyRef = useRef<string>("");
  const selectedBeneficiaryRefRef = useRef<{ ref: string; displayInput: string } | null>(null);
  const needsFreshBeneficiariesRef = useRef<boolean>(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const beneficiariesRowRef = useRef<HTMLDivElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const submittingSendRef = useRef<boolean>(false);
  const transferIdempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  const loadBeneficiaries = useCallback(async (forceRefresh = false) => {
    beneficiariesAbortRef.current?.abort();
    const controller = new AbortController();
    beneficiariesAbortRef.current = controller;
    setLoadingBeneficiaries(true);
    try {
      const qs = forceRefresh ? "?refresh=true" : "";
      const res = await fetch(`/api/payments/beneficiaries${qs}`, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (Array.isArray(data?.beneficiaries)) {
        setBeneficiaries(data.beneficiaries);
        if (forceRefresh) {
          needsFreshBeneficiariesRef.current = false;
        }
      }
    } catch {
      // Non-fatal: manual recipient entry still works
    } finally {
      if (!controller.signal.aborted) {
        setLoadingBeneficiaries(false);
      }
    }
  }, []);

  useEffect(() => {
    const markFresh = () => {
      needsFreshBeneficiariesRef.current = true;
    };
    window.addEventListener("paayh:transfer_completed", markFresh);
    return () => {
      window.removeEventListener("paayh:transfer_completed", markFresh);
    };
  }, []);

  useEffect(() => {
    if (isOpen) {
      setSendMoneyError("");
      setBeneficiarySearch("");
      setActiveHistoryBeneficiary(null);
      if (formRef.current) {
        formRef.current.scrollTop = 0;
      }
      const shouldForceRefresh = needsFreshBeneficiariesRef.current;
      void loadBeneficiaries(shouldForceRefresh);
    } else {
      lookupAbortRef.current?.abort();
      beneficiariesAbortRef.current?.abort();
    }
  }, [isOpen, loadBeneficiaries]);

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

    const overlayEl = overlayRef.current;
    return () => {
      document.body.style.overflow = previousBodyOverflow;
      vv?.removeEventListener("resize", updateViewport);
      vv?.removeEventListener("scroll", updateViewport);
      window.removeEventListener("resize", updateViewport);
      if (overlayEl) {
        overlayEl.style.removeProperty("top");
        overlayEl.style.removeProperty("height");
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
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = window.setTimeout(scrollTarget, 180);
  }, []);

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
          inputType: (data?.inputType ||
            (trimmed.includes("@") && !trimmed.startsWith("@") ? "email" : "username")) as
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
    const lowerKey = trimmed.toLowerCase();
    if (!trimmed || !isSyntacticallyResolvableRecipient(trimmed)) {
      skipLookupKeyRef.current = "";
      setRecipientLookup({ status: "idle", key: lowerKey });
      return;
    }

    // If pre-resolved via Beneficiaries click for this exact key, skip duplicate lookup
    // without putting recipientLookup state in deps (which would self-abort or loop on not_found).
    if (skipLookupKeyRef.current && skipLookupKeyRef.current === lowerKey) {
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
  }, [
    isOpen,
    sendRecipientEmail,
    isSyntacticallyResolvableRecipient,
    resolveRecipientNow,
  ]);

  const filteredBeneficiaries = useMemo(() => {
    const q = beneficiarySearch.trim().toLowerCase();
    if (!q) return beneficiaries;
    return beneficiaries.filter((b) => {
      const name = b.displayName.toLowerCase();
      const handle = (b.handle || "").toLowerCase();
      const input = b.recipientInput.toLowerCase();
      return name.includes(q) || handle.includes(q) || input.includes(q);
    });
  }, [beneficiaries, beneficiarySearch]);

  const updateBeneficiaryScrollState = useCallback(() => {
    const el = beneficiariesRowRef.current;
    if (!el) {
      setBeneficiaryScrollState((prev) =>
        prev.canLeft || prev.canRight ? { canLeft: false, canRight: false } : prev
      );
      return;
    }
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const canLeft = el.scrollLeft > 4;
    const canRight = maxScroll - el.scrollLeft > 4;
    setBeneficiaryScrollState((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight ? prev : { canLeft, canRight }
    );
  }, []);

  useEffect(() => {
    if (!isOpen || activeHistoryBeneficiary) return;
    const raf = window.requestAnimationFrame(updateBeneficiaryScrollState);
    window.addEventListener("resize", updateBeneficiaryScrollState);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateBeneficiaryScrollState);
    };
  }, [isOpen, activeHistoryBeneficiary, filteredBeneficiaries, updateBeneficiaryScrollState]);

  const scrollBeneficiariesBy = useCallback((direction: "left" | "right") => {
    const el = beneficiariesRowRef.current;
    if (!el) return;
    const step = Math.max(220, Math.floor(el.clientWidth * 0.72));
    el.scrollBy({
      left: direction === "left" ? -step : step,
      behavior: "smooth",
    });
  }, []);

  const handleBeneficiariesWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = beneficiariesRowRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 4) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
      const atStart = el.scrollLeft <= 1 && e.deltaY < 0;
      const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 && e.deltaY > 0;
      if (!atStart && !atEnd) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }
  }, []);

  const matchedBeneficiary = useMemo(() => {
    const clean = sendRecipientEmail.trim().toLowerCase();
    if (!clean) return null;
    const stripped = clean.replace(/^@+/, "");
    return (
      beneficiaries.find((b) => {
        const inputNorm = b.recipientInput.toLowerCase();
        const handleNorm = (b.handle || "").toLowerCase().replace(/^@+/, "");
        return inputNorm === clean || (handleNorm && handleNorm === stripped);
      }) || null
    );
  }, [beneficiaries, sendRecipientEmail]);

  const handleSelectBeneficiary = useCallback(
    (beneficiary: TransferBeneficiary, prefillAmount?: number) => {
      const targetInput = beneficiary.recipientInput;
      const isMaskedNoHandle =
        !beneficiary.handle && targetInput.includes("*") && Boolean(beneficiary.history?.[0]?.reference);
      const isEmail =
        !isMaskedNoHandle &&
        targetInput.includes("@") &&
        targetInput.includes(".") &&
        !targetInput.startsWith("@");
      selectedBeneficiaryRefRef.current = isMaskedNoHandle
        ? { ref: beneficiary.history[0].reference, displayInput: targetInput.toLowerCase() }
        : null;
      skipLookupKeyRef.current = targetInput.toLowerCase();
      setSendRecipientEmail(targetInput);
      setRecipientLookup({
        status: "resolved",
        key: targetInput.toLowerCase(),
        displayName: beneficiary.displayName,
        handle: beneficiary.handle,
        inputType: isEmail ? "email" : "username",
      });
      if (typeof prefillAmount === "number" && Number.isFinite(prefillAmount) && prefillAmount > 0) {
        setSendAmount(String(prefillAmount));
      }
      setSendMoneyError("");
      setActiveHistoryBeneficiary(null);
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        try {
          amountInputRef.current?.focus();
        } catch {}
      }, 60);
    },
    []
  );

  const handleSendMoneySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Synchronous mutex prevents rapid double-clicks and DevTools disabled-button bypasses
    if (submittingSend || submittingSendRef.current) return;
    setSendMoneyError("");

    const rawRecipient = sendRecipientEmail.trim();
    const cleanEmail = rawRecipient.toLowerCase();
    const amountNum = parseFloat(sendAmount);
    const activeBeneficiaryRef =
      selectedBeneficiaryRefRef.current &&
      selectedBeneficiaryRefRef.current.displayInput === cleanEmail
        ? selectedBeneficiaryRefRef.current.ref
        : null;

    if (activeBeneficiaryRef) {
      if (!Number.isFinite(amountNum) || amountNum < 1 || amountNum > 1_000_000_000) {
        setSendMoneyError(
          !Number.isFinite(amountNum) || amountNum < 1
            ? "Minimum transfer amount is ₦1"
            : "Transfer limit exceeded"
        );
        return;
      }
    } else {
      const validation = sendMoneySchema.safeParse({
        recipientEmail: rawRecipient,
        amount: amountNum,
      });

      if (!validation.success) {
        setSendMoneyError(validation.error.issues[0]?.message || "Invalid transfer details.");
        return;
      }
    }

    const userHandle = (user?.username || "").toLowerCase().trim().replace(/^@/, "");
    const cleanSearch = cleanEmail.replace(/^@/, "");

    if (
      cleanEmail === currentUserEmail.toLowerCase().trim() ||
      (userHandle && cleanSearch === userHandle)
    ) {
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
      setSendMoneyError("Insufficient fund");
      return;
    }

    if (!walletUnlockToken) {
      onUnlockExpired?.();
      return;
    }

    if (recipientLookup.key === cleanEmail && recipientLookup.status === "not_found") {
      setSendMoneyError(recipientLookup.error || "Recipient account could not be verified.");
      return;
    }

    submittingSendRef.current = true;
    setSubmittingSend(true);
    try {
      if (!activeBeneficiaryRef && (recipientLookup.key !== cleanEmail || recipientLookup.status !== "resolved")) {
        const precheck = await resolveRecipientNow(rawRecipient);
        if (precheck && (precheck.status === "not_found" || precheck.status === "error")) {
          setSendMoneyError(precheck.error || "Recipient account could not be verified.");
          submittingSendRef.current = false;
          setSubmittingSend(false);
          return;
        }
      }

      // Reuse a stable idempotency key per (recipient, amount) intent so network retries never double-debit
      const intentKey = activeBeneficiaryRef || cleanEmail;
      const intentSig = `${intentKey}|${amountNum.toFixed(2)}`;
      if (!transferIdempotencyRef.current || transferIdempotencyRef.current.sig !== intentSig) {
        const freshKey =
          typeof crypto !== "undefined" && crypto.randomUUID
            ? `trf_web_${crypto.randomUUID()}`
            : `trf_web_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
        transferIdempotencyRef.current = { sig: intentSig, key: freshKey };
      }
      const idempotencyKey = transferIdempotencyRef.current.key;

      const res = await fetch("/api/payments/transfer", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          ...(activeBeneficiaryRef
            ? { beneficiaryReference: activeBeneficiaryRef }
            : { recipientEmail: rawRecipient }),
          amount: amountNum,
          idempotencyKey,
          walletUnlockToken,
        }),
      });

      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        transferIdempotencyRef.current = null;
        selectedBeneficiaryRefRef.current = null;
        needsFreshBeneficiariesRef.current = true;
        skipLookupKeyRef.current = "";
        onClose();
        setSendRecipientEmail("");
        setSendAmount("");
        const finalBal =
          typeof data.new_balance === "number"
            ? data.new_balance
            : Math.max(0, (user.balance || 0) - amountNum);
        onUpdateBalance(finalBal);

        // Invalidate client-side statement cache and notify any mounted dashboard/statement views
        try {
          sessionStorage.removeItem("paayh_statement_cache");
          window.dispatchEvent(
            new CustomEvent("paayh:payment_verified", { detail: { reference: data.reference } })
          );
          window.dispatchEvent(
            new CustomEvent("paayh:transfer_completed", { detail: { reference: data.reference } })
          );
          window.dispatchEvent(
            new CustomEvent("xea:wallet-updated", {
              detail: { newBalance: finalBal, reference: data.reference },
            })
          );
          window.dispatchEvent(new CustomEvent("xea:notifications-updated"));
          window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
        } catch {}

        const recipientUserHandle =
          data.recipient_username ||
          (cleanEmail.includes("@") ? `@${cleanEmail.split("@")[0]}` : `@${cleanEmail}`);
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
        if (
          res.status === 401 &&
          (data?.code === "PIN_UNLOCK_EXPIRED" ||
            /wallet unlock expired/i.test(String(data?.error || data?.message || "")))
        ) {
          onUnlockExpired?.();
          return;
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
      submittingSendRef.current = false;
      setSubmittingSend(false);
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
          className={`${styles.modalOverlay} notranslate ${keyboardOpen ? styles.modalOverlayKeyboardOpen : ""}`}
          translate="no"
          lang="en"
          dir="ltr"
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
              <h3>
                {activeHistoryBeneficiary
                  ? t("transfer.historyTitle", "Transfer History")
                  : t("transfer.title", "Send Money to User")}
              </h3>
              <button onClick={onClose} className={styles.closeBtn} aria-label="Close">
                <X size={18} />
              </button>
            </div>

            {activeHistoryBeneficiary ? (
              <div className={styles.modalBody}>
                <div className={styles.historyViewWrap}>
                  <div className={styles.historyTopBar}>
                    <button
                      type="button"
                      className={styles.historyBackBtn}
                      onClick={() => setActiveHistoryBeneficiary(null)}
                    >
                      <ArrowLeft size={14} />
                      <span>{t("transfer.backToSend", "Back to Send")}</span>
                    </button>
                  </div>

                  <div className={styles.historyProfileCard}>
                    <div className={styles.historyProfileLeft}>
                      <Avatar
                        src={activeHistoryBeneficiary.avatarUrl}
                        name={activeHistoryBeneficiary.displayName}
                        gender={activeHistoryBeneficiary.gender}
                        size={40}
                        alt={activeHistoryBeneficiary.displayName}
                        className={styles.beneficiaryAvatar}
                      />
                      <div className={styles.historyProfileInfo}>
                        <span className={styles.historyProfileName}>
                          {activeHistoryBeneficiary.displayName}
                        </span>
                        <span className={styles.historyProfileHandle}>
                          {activeHistoryBeneficiary.handle || activeHistoryBeneficiary.recipientInput}
                        </span>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      className={styles.historySendAgainBtn}
                      onClick={() => handleSelectBeneficiary(activeHistoryBeneficiary)}
                    >
                      {t("transfer.sendAgain", "Send Again")}
                    </Button>
                  </div>

                  <div className={styles.historyStatsGrid}>
                    <div className={styles.historyStatBox}>
                      <span className={styles.historyStatLabel}>{t("transfer.totalSent", "Total Sent")}</span>
                      <span className={styles.historyStatValue}>
                        {formatCurrency(activeHistoryBeneficiary.totalAmountSent)}
                      </span>
                    </div>
                    <div className={styles.historyStatBox}>
                      <span className={styles.historyStatLabel}>{t("transfer.transfers", "Transfers")}</span>
                      <span className={styles.historyStatValue}>
                        {activeHistoryBeneficiary.transferCount}
                      </span>
                    </div>
                  </div>

                  <div className={styles.historyList}>
                    {activeHistoryBeneficiary.history.map((item) => (
                      <div key={item.id} className={styles.historyRow}>
                        <div className={styles.historyRowLeft}>
                          <span className={styles.historyRowAmount}>
                            {formatCurrency(item.amount)}
                          </span>
                          <span className={styles.historyRowMeta}>
                            {formatHistoryDate(item.createdAt)}
                            {item.reference ? ` · #${item.reference.slice(-8)}` : ""}
                          </span>
                        </div>
                        <div className={styles.historyRowRight}>
                          <span className={styles.historyStatusPill}>{t("transfer.sent", "Sent")}</span>
                          <button
                            type="button"
                            className={styles.historyRepeatBtn}
                            onClick={() =>
                              handleSelectBeneficiary(activeHistoryBeneficiary, item.amount)
                            }
                          >
                            {t("transfer.repeat", "Repeat")}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <form
                ref={formRef}
                onSubmit={handleSendMoneySubmit}
                onFocusCapture={handleFieldFocusCapture}
                className={styles.modalBody}
              >
                <div className={styles.balanceRow}>
                  <span>{t("transfer.availableBalance", "Available Balance:")}</span>
                  <span className={styles.balanceValue}>{formatCurrency(user.balance ?? 0)}</span>
                </div>

                <div className={styles.balanceRowSub}>
                  <span>{t("transfer.maxLimit", "Max Transfer Limit (20%):")}</span>
                  <span className={styles.maxAllowedValue}>
                    {formatCurrency((user.balance ?? 0) * 0.2)}
                  </span>
                </div>

                {/* Fintech Beneficiaries Quick-Pick & History */}
                {(loadingBeneficiaries || beneficiaries.length > 0) && (
                  <div className={styles.beneficiariesSection} data-testid="beneficiaries-section">
                    <div className={styles.beneficiariesHeader}>
                      <div className={styles.beneficiariesTitleRow}>
                        <Users size={13} />
                        <span className={styles.beneficiariesTitle}>{t("transfer.beneficiaries", "Beneficiaries")}</span>
                        {beneficiaries.length > 0 && (
                          <span className={styles.beneficiariesCountPill}>
                            {beneficiaries.length}
                          </span>
                        )}
                      </div>
                      {(beneficiaryScrollState.canLeft || beneficiaryScrollState.canRight) && (
                        <div className={styles.beneficiariesNavControls}>
                          <button
                            type="button"
                            className={styles.beneficiariesScrollBtn}
                            onClick={() => scrollBeneficiariesBy("left")}
                            disabled={!beneficiaryScrollState.canLeft}
                            aria-label="Scroll beneficiaries left"
                          >
                            <ChevronLeft size={14} />
                          </button>
                          <button
                            type="button"
                            className={styles.beneficiariesScrollBtn}
                            onClick={() => scrollBeneficiariesBy("right")}
                            disabled={!beneficiaryScrollState.canRight}
                            aria-label="Scroll beneficiaries right"
                          >
                            <ChevronRight size={14} />
                          </button>
                        </div>
                      )}
                    </div>

                    {beneficiaries.length > 5 && (
                      <input
                        type="text"
                        value={beneficiarySearch}
                        onChange={(e) => setBeneficiarySearch(e.target.value)}
                        placeholder="Search saved beneficiaries..."
                        className={styles.beneficiariesSearchInput}
                      />
                    )}

                    {loadingBeneficiaries && beneficiaries.length === 0 ? (
                      <span className={styles.beneficiaryLoadingText}>
                        Loading recent beneficiaries...
                      </span>
                    ) : filteredBeneficiaries.length === 0 ? (
                      <span className={styles.beneficiaryLoadingText}>
                        No saved beneficiaries match &ldquo;{beneficiarySearch.trim()}&rdquo;.
                      </span>
                    ) : (
                      <div
                        className={`${styles.beneficiariesCarouselWrap} ${
                          beneficiaryScrollState.canLeft ? styles.beneficiariesCanScrollLeft : ""
                        } ${
                          beneficiaryScrollState.canRight ? styles.beneficiariesCanScrollRight : ""
                        }`}
                      >
                        <div
                          ref={beneficiariesRowRef}
                          className={styles.beneficiariesRow}
                          onScroll={updateBeneficiaryScrollState}
                          onWheel={handleBeneficiariesWheel}
                        >
                          {filteredBeneficiaries.map((b) => {
                            const isSelected = matchedBeneficiary?.id === b.id;
                            return (
                              <div
                                key={b.id}
                                className={`${styles.beneficiaryChip} ${
                                  isSelected ? styles.beneficiaryChipActive : ""
                                }`}
                              >
                                <button
                                  type="button"
                                  className={styles.beneficiaryChipSelectBtn}
                                  onClick={() => handleSelectBeneficiary(b)}
                                  aria-label={`Select beneficiary ${b.displayName}`}
                                >
                                  <Avatar
                                    src={b.avatarUrl}
                                    name={b.displayName}
                                    gender={b.gender}
                                    size={36}
                                    alt={b.displayName}
                                    className={styles.beneficiaryAvatar}
                                  />
                                  <span className={styles.beneficiaryName}>{b.displayName}</span>
                                  <span className={styles.beneficiaryMeta}>
                                    {b.handle || `${b.transferCount} sent`}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className={styles.beneficiaryChipHistoryBtn}
                                  onClick={() => setActiveHistoryBeneficiary(b)}
                                  aria-label={`View transfer history with ${b.displayName}`}
                                >
                                  <Clock size={10} />
                                  <span>{t("transfer.history", "History")} ({b.transferCount})</span>
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {matchedBeneficiary && (
                      <div className={styles.beneficiarySelectedSummary}>
                        <span className={styles.beneficiarySelectedText}>
                          Last sent {formatCurrency(matchedBeneficiary.lastAmountSent)} ·{" "}
                          {matchedBeneficiary.transferCount}{" "}
                          {matchedBeneficiary.transferCount === 1 ? "transfer" : "transfers"}
                        </span>
                        <button
                          type="button"
                          className={styles.beneficiaryHistoryActionBtn}
                          onClick={() => setActiveHistoryBeneficiary(matchedBeneficiary)}
                        >
                          <Clock size={11} />
                          <span>{t("transfer.viewHistory", "View History")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>{t("transfer.recipientLabel", "Recipient (Username or Email)")}</label>
                  <input
                    type="text"
                    placeholder="Enter exact @username or email"
                    value={sendRecipientEmail}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      skipLookupKeyRef.current = "";
                      selectedBeneficiaryRefRef.current = null;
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
                    <div className={styles.resolvingPill}>{t("transfer.verifyingRecipient", "Verifying recipient...")}</div>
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
                  <span className={styles.formHintSmall}>
                    Enter the exact @username (e.g. @alex) or registered email of the recipient.
                  </span>
                </div>

                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>{t("transfer.amountLabel", "Amount to Send")} (₦)</label>
                  <input
                    ref={amountInputRef}
                    type="number"
                    step="0.01"
                    min={1}
                    max={user.balance * 0.2}
                    placeholder={`Max ₦${((user.balance ?? 0) * 0.2).toLocaleString("en-NG", {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}`}
                    value={sendAmount}
                    onChange={(e) => setSendAmount(e.target.value)}
                    required
                    className={styles.formInput}
                  />
                  <span className={styles.formHintSmall}>
                    Security Rules: Max 20% of your total balance per transfer. Limit of 6 total
                    transfers per day.
                  </span>
                </div>

                <div className={styles.balanceWarningBox} role="note">
                  <span>
                    <strong>Irreversible transfer:</strong> Transfers settle instantly and cannot be
                    undone or reversed. Please double-check the recipient&apos;s @username or email
                    and amount before sending. Total transfer limit is <strong>6 per day</strong>.
                  </span>
                </div>

                {sendMoneyError && <div className={styles.errorText}>{sendMoneyError}</div>}

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={submittingSend}
                  disabled={
                    submittingSend ||
                    user.balance <= 0 ||
                    recipientLookup.status === "resolving" ||
                    recipientLookup.status === "not_found"
                  }
                  className={styles.submitBtn}
                >
                  {t("transfer.sendBtn", "Send Funds Instantly")}
                </Button>
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
