"use client";

import { useEffect, useState, useTransition, useRef, useCallback } from "react";
import { subscribeUserBroadcast } from "@/lib/realtime/userBroadcastHub";
import styles from "./page.module.css";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  postCancelMonetization,
  postResumeMonetization,
  isMonetizeCancelPinError,
  shouldClearCancelPin,
  dispatchMonetizationStatusChanged,
  startHoldTimer,
  resolveInitialMonetizeState,
} from "./monetizeActions";
import { MonetizeCancelModal, MonetizeLoadingSkeleton } from "./MonetizeSubcomponents";
import {
  MonetizeStatusCard,
  MonetizeProgressCard,
  MonetizePolicyCard,
} from "./MonetizeCards";
import MonetizationCharts from "./MonetizationCharts";
import {
  MonetizeCachePayload,
  readInitialMonetizeCache,
  writeMonetizeCache,
} from "./monetizeCache";

interface Session {
  user?: {
    email?: string | null;
    name?: string | null;
    image?: string | null;
  };
}

type MonetizeProps = {
  session: Session;
  initialMonetized?: boolean;
  initialHasCancelled?: boolean;
  initialMonetizationDisabled?: boolean;
  initialClicks?: number;
  initialAtwTier?: string;
  userCountry?: string | null;
};

export default function Monetize({
  session,
  initialMonetized,
  initialHasCancelled,
  initialMonetizationDisabled,
  initialClicks,
  initialAtwTier,
  userCountry,
}: MonetizeProps) {
  const { t } = useI18n();
  const email = session?.user?.email;
  const [, startTransition] = useTransition();
  const isExempt = isExemptFromBarriersAndInactivity(email);

  const hasCancelledRef = useRef<boolean>(false);
  const monetizationDisabledRef = useRef<boolean>(false);
  const [initialState] = useState(() =>
    resolveInitialMonetizeState({
      isExempt,
      initialMonetized,
      initialHasCancelled,
      initialMonetizationDisabled,
      initialClicks,
      initialAtwTier,
      initialCache: readInitialMonetizeCache(email),
    })
  );

  const [hasResolved, setHasResolved] = useState(initialState.hasResolved);
  const [hasCancelled, setHasCancelled] = useState(initialState.hasCancelled);
  hasCancelledRef.current = hasCancelled;
  const [monetizationDisabled, setMonetizationDisabled] = useState(
    initialState.monetizationDisabled
  );
  monetizationDisabledRef.current = monetizationDisabled;
  const [isMonetized, setIsMonetized] = useState(initialState.isMonetized);
  const [attentionScore, setAttentionScore] = useState<number>(initialState.attentionScore);
  const [clicksCount, setClicksCount] = useState(initialState.clicksCount);
  const [atwTier, setAtwTier] = useState(initialState.atwTier);

  const [daysInactive, setDaysInactive] = useState(0);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [confirmEmailInput, setConfirmEmailInput] = useState("");
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");
  const [hasPinOverride, setHasPinOverride] = useState<boolean | null>(null);
  const [isSubmittingCancel, setIsSubmittingCancel] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const pinInputRef = useRef<string>("");
  pinInputRef.current = pinInput;
  const cancelInFlightRef = useRef<boolean>(false);

  // Live refs so event listeners, broadcasts, and polls never read stale closures
  const isMonetizedRef = useRef<boolean>(isMonetized);
  isMonetizedRef.current = isMonetized;
  const attentionScoreRef = useRef<number>(attentionScore);
  attentionScoreRef.current = attentionScore;
  const clicksCountRef = useRef<number>(clicksCount);
  clicksCountRef.current = clicksCount;
  const atwTierRef = useRef<string>(atwTier);
  atwTierRef.current = atwTier;

  // Anti-flicker request coordination: sequence guard + AbortController + weak ETag + focus throttle
  const fetchSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const etagRef = useRef<string | null>(null);
  const lastFetchAtRef = useRef<number>(0);

  const persistCache = useCallback(
    (payload: MonetizeCachePayload) => {
      writeMonetizeCache(email, payload);
    },
    [email]
  );

  const [isResuming, setIsResuming] = useState(false);
  const [holdProgress, setHoldProgress] = useState(0);
  const holdIntervalRef = useRef<NodeJS.Timeout | null>(null);

  const fetchStatus = useCallback(
    async (options?: { force?: boolean; allowReset?: boolean }) => {
      if (!email) return;
      const force = Boolean(options?.force);
      const allowReset = Boolean(options?.allowReset);
      if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;

      const now = Date.now();
      if (!force && now - lastFetchAtRef.current < 1500) {
        return;
      }
      lastFetchAtRef.current = now;

      const seq = ++fetchSeqRef.current;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const headers: Record<string, string> = {};
        if (!force && etagRef.current) {
          headers["If-None-Match"] = etagRef.current;
        }
        const res = await fetch("/api/monetize", {
          cache: "no-store",
          credentials: "same-origin",
          headers,
          signal: controller.signal,
        });

        if (seq !== fetchSeqRef.current) return;

        // 304 Not Modified: keep current state intact with zero re-render / flicker
        if (res.status === 304) {
          setHasResolved(true);
          return;
        }

        if (!res.ok) {
          setHasResolved(true);
          return;
        }

        const nextEtag = res.headers.get("etag");
        if (nextEtag) {
          etagRef.current = nextEtag;
        }

        const data = await res.json();
        if (seq !== fetchSeqRef.current) return;

        if (data.success) {
          const serverClicks =
            typeof data.clicksCount === "number"
              ? data.clicksCount
              : typeof data.clicks === "number"
              ? data.clicks
              : 0;
          const serverDaysInactive = Number(data.daysInactive || 0);
          const isInactivityReset =
            serverDaysInactive >= 30 ||
            (typeof data.statusMessage === "string" &&
              data.statusMessage.toLowerCase().includes("reset"));

          // Monotonic floor during active session so stale polls never snap clicks backward;
          // still honors explicit reapply resets and 30-day inactivity resets.
          const resolvedClicks =
            allowReset || isInactivityReset
              ? Math.max(0, serverClicks)
              : Math.max(Math.max(0, serverClicks), clicksCountRef.current);

          const resolvedScore =
            typeof data.attentionWorthScore === "number"
              ? data.attentionWorthScore
              : typeof data.attention_worth_score === "number"
              ? data.attention_worth_score
              : attentionScoreRef.current;

          const details = computeAtwTierDetails(
            resolvedClicks,
            allowReset || isInactivityReset ? data.atwTier : data.atwTier || atwTierRef.current,
            isExempt || Boolean(data.isUnlimited),
            resolvedScore
          );
          const resolvedRemaining =
            resolvedClicks === serverClicks && typeof data.clicksRemaining === "number"
              ? data.clicksRemaining
              : details.clicksRemaining;
          const isCancelled = Boolean(data.hasCancelled);
          const isAdminDisabled = Boolean(
            data.monetizationDisabled ||
              data.monetization_disabled ||
              (typeof data.monetized === "string" &&
                data.monetized.trim().toLowerCase() === "no")
          );
          const serverMonetizedFlag =
            typeof data.isMonetized === "boolean"
              ? data.isMonetized
              : typeof data.monetized === "boolean"
              ? data.monetized
              : undefined;

          const resolvedMonetized =
            isCancelled || isAdminDisabled
              ? false
              : Boolean(
                  isExempt ||
                    data.isUnlimited ||
                    (typeof serverMonetizedFlag === "boolean"
                      ? serverMonetizedFlag
                      : details.effectiveClicks >= 500)
                );

          hasCancelledRef.current = isCancelled;
          monetizationDisabledRef.current = isAdminDisabled;
          isMonetizedRef.current = resolvedMonetized;
          clicksCountRef.current = resolvedClicks;
          attentionScoreRef.current = resolvedScore;
          atwTierRef.current = details.tierCode;

          startTransition(() => {
            setHasCancelled(isCancelled);
            setMonetizationDisabled(isAdminDisabled);
            setIsMonetized(resolvedMonetized);
            setClicksCount(resolvedClicks);
            setAttentionScore(resolvedScore);
            setAtwTier(details.tierCode);
            setDaysInactive(serverDaysInactive);
            setHasResolved(true);
          });

          persistCache({
            hasCancelled: isCancelled,
            monetizationDisabled: isAdminDisabled,
            isMonetized: resolvedMonetized,
            clicksCount: resolvedClicks,
            clicksRemaining: resolvedRemaining,
            atwTier: details.tierCode,
            attentionScore: resolvedScore,
            daysInactive: serverDaysInactive,
          });
        } else {
          setHasResolved(true);
        }
      } catch (e: unknown) {
        if ((e as Error)?.name === "AbortError") return;
        console.error("Error fetching monetization:", e);
        setHasResolved(true);
      }
    },
    [email, isExempt, persistCache]
  );

  const cancelHold = () => {
    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
    setHoldProgress(0);
  };

  const resetCancelModalState = () => {
    cancelHold();
    setConfirmEmailInput("");
    setPinInput("");
    pinInputRef.current = "";
    setPinError("");
    setCancelError("");
    setHasPinOverride(null);
  };

  const startHold = () => {
    if (isSubmittingCancel || cancelInFlightRef.current) return;
    const cleanPin = pinInputRef.current.trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      setPinError("Enter your 4-digit Wallet PIN first.");
      setCancelError("");
      return;
    }
    cancelHold();
    setHoldProgress(0);
    holdIntervalRef.current = startHoldTimer(
      (progress) => setHoldProgress(progress),
      () => {
        holdIntervalRef.current = null;
        void executeCancel({ holdConfirmed: true, pin: pinInputRef.current.trim() });
      }
    );
  };

  const executeCancel = async (payload: {
    confirmEmail?: string;
    holdConfirmed?: boolean;
    pin?: string;
    walletUnlockToken?: string;
  }) => {
    if (cancelInFlightRef.current || isSubmittingCancel) return;
    cancelHold();
    const cleanPin = String(payload.pin ?? pinInputRef.current ?? "")
      .replace(/\D/g, "")
      .slice(0, 4);
    const cleanToken =
      typeof payload.walletUnlockToken === "string" ? payload.walletUnlockToken.trim() : "";
    if (!cleanToken && !/^\d{4}$/.test(cleanPin)) {
      setPinError("Enter your 4-digit Wallet PIN to cancel monetization.");
      setCancelError("");
      return;
    }

    cancelInFlightRef.current = true;
    setIsSubmittingCancel(true);
    setCancelError("");
    setPinError("");
    try {
      const result = await postCancelMonetization({
        ...payload,
        ...(cleanToken ? { walletUnlockToken: cleanToken } : { pin: cleanPin }),
      });
      if (!result.ok) {
        if (shouldClearCancelPin(result)) {
          setPinInput("");
          pinInputRef.current = "";
        }
        if (result.code === "PIN_NOT_SET" || result.code === "NO_PIN") {
          setHasPinOverride(false);
        }
        if (isMonetizeCancelPinError(result)) {
          setPinError(result.error);
          setCancelError("");
        } else {
          setCancelError(result.error);
          setPinError("");
        }
        return;
      }
      const nextTier = isExempt ? "Unlimited" : "ATW1";
      const nextRemaining = isExempt ? 0 : 500;
      setShowCancelModal(false);
      resetCancelModalState();
      etagRef.current = null;
      hasCancelledRef.current = true;
      isMonetizedRef.current = false;
      clicksCountRef.current = 0;
      attentionScoreRef.current = 0.1;
      atwTierRef.current = nextTier;
      setHasCancelled(true);
      setIsMonetized(false);
      setClicksCount(0);
      setAttentionScore(0.1);
      setAtwTier(nextTier);
      setDaysInactive(0);
      persistCache({
        hasCancelled: true,
        monetizationDisabled: monetizationDisabledRef.current,
        isMonetized: false,
        clicksCount: 0,
        clicksRemaining: nextRemaining,
        atwTier: nextTier,
        attentionScore: 0.1,
        daysInactive: 0,
      });
      dispatchMonetizationStatusChanged({
        isMonetized: false,
        hasCancelled: true,
        clicksCount: 0,
      });
      void fetchStatus({ force: true, allowReset: true });
    } finally {
      cancelInFlightRef.current = false;
      setIsSubmittingCancel(false);
    }
  };

  const handleResumeMonetization = async () => {
    setIsResuming(true);
    try {
      const result = await postResumeMonetization();
      if (!result.ok) {
        showAppleAlert(result.error, "error");
        return;
      }
      const nextTier = isExempt ? "Unlimited" : "ATW1";
      etagRef.current = null;
      hasCancelledRef.current = false;
      monetizationDisabledRef.current = false;
      isMonetizedRef.current = Boolean(isExempt);
      clicksCountRef.current = 0;
      attentionScoreRef.current = 0.1;
      atwTierRef.current = nextTier;
      setHasCancelled(false);
      setMonetizationDisabled(false);
      setIsMonetized(Boolean(isExempt));
      setClicksCount(0);
      setAttentionScore(0.1);
      setAtwTier(nextTier);
      persistCache({
        hasCancelled: false,
        monetizationDisabled: false,
        isMonetized: Boolean(isExempt),
        clicksCount: 0,
        clicksRemaining: 500,
        atwTier: nextTier,
        attentionScore: 0.1,
        daysInactive: 0,
      });
      dispatchMonetizationStatusChanged({
        isMonetized: Boolean(isExempt),
        hasCancelled: false,
        clicksCount: 0,
      });
      await fetchStatus({ force: true, allowReset: true });
    } finally {
      setIsResuming(false);
    }
  };

  useEffect(() => {
    etagRef.current = null;
    void fetchStatus({ force: true });

    const onFocus = () => {
      void fetchStatus();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchStatus();
      }
    };

    const applyRealtimeClicks = (
      totalClicks?: number,
      isMon?: boolean,
      tier?: string,
      score?: number,
      incomingDisabled?: boolean
    ) => {
      if (typeof totalClicks === "number") {
        const currentCancelled = hasCancelledRef.current;
        const currentDisabled =
          typeof incomingDisabled === "boolean"
            ? incomingDisabled
            : monetizationDisabledRef.current;
        monetizationDisabledRef.current = currentDisabled;
        if (typeof incomingDisabled === "boolean") {
          setMonetizationDisabled(incomingDisabled);
        }
        const monotonicClicks = Math.max(totalClicks, clicksCountRef.current);
        const nextScore = typeof score === "number" ? score : attentionScoreRef.current;
        const details = computeAtwTierDetails(
          monotonicClicks,
          tier || atwTierRef.current,
          isExempt,
          nextScore
        );
        clicksCountRef.current = monotonicClicks;
        attentionScoreRef.current = nextScore;
        atwTierRef.current = details.tierCode;

        setClicksCount(monotonicClicks);
        if (typeof score === "number") setAttentionScore(score);
        setAtwTier(details.tierCode);

        const finalMon =
          currentCancelled || currentDisabled
            ? false
            : Boolean(
                isExempt || (typeof isMon === "boolean" ? isMon : details.effectiveClicks >= 500)
              );
        if (currentCancelled || currentDisabled) {
          isMonetizedRef.current = false;
          setIsMonetized(false);
        } else if (finalMon) {
          isMonetizedRef.current = true;
          setIsMonetized(true);
        }

        persistCache({
          hasCancelled: currentCancelled,
          monetizationDisabled: currentDisabled,
          isMonetized:
            currentCancelled || currentDisabled ? false : finalMon || isMonetizedRef.current,
          clicksCount: monotonicClicks,
          clicksRemaining: details.clicksRemaining,
          atwTier: details.tierCode,
          attentionScore: nextScore,
          daysInactive: 0,
        });
      }
    };

    const handleClickIncrement = (e: Event) => {
      const customEvent = e as CustomEvent;
      const totalClicks = customEvent.detail?.totalClicks;
      const incomingDisabled =
        typeof customEvent.detail?.monetizationDisabled === "boolean"
          ? customEvent.detail.monetizationDisabled
          : typeof customEvent.detail?.monetization_disabled === "boolean"
          ? customEvent.detail.monetization_disabled
          : undefined;
      if (typeof totalClicks === "number") {
        applyRealtimeClicks(
          totalClicks,
          customEvent.detail?.isMonetized,
          customEvent.detail?.atwTier,
          customEvent.detail?.attentionWorthScore,
          incomingDisabled
        );
      } else {
        const delta = Number(customEvent.detail?.delta ?? 1);
        if (!Number.isFinite(delta) || delta === 0) return;
        const currentCancelled = hasCancelledRef.current;
        const currentDisabled =
          typeof incomingDisabled === "boolean"
            ? incomingDisabled
            : monetizationDisabledRef.current;
        monetizationDisabledRef.current = currentDisabled;
        if (typeof incomingDisabled === "boolean") {
          setMonetizationDisabled(incomingDisabled);
        }
        const next = Math.max(0, clicksCountRef.current + delta);
        const details = computeAtwTierDetails(
          next,
          atwTierRef.current,
          isExempt,
          attentionScoreRef.current
        );
        clicksCountRef.current = next;
        atwTierRef.current = details.tierCode;
        setClicksCount(next);
        setAtwTier(details.tierCode);
        if (currentCancelled || currentDisabled) {
          isMonetizedRef.current = false;
          setIsMonetized(false);
        } else if (details.effectiveClicks >= 500 || isExempt) {
          isMonetizedRef.current = true;
          setIsMonetized(true);
        }
        persistCache({
          hasCancelled: currentCancelled,
          monetizationDisabled: currentDisabled,
          isMonetized:
            currentCancelled || currentDisabled
              ? false
              : isMonetizedRef.current || details.effectiveClicks >= 500 || isExempt,
          clicksCount: next,
          clicksRemaining: details.clicksRemaining,
          atwTier: details.tierCode,
          attentionScore: attentionScoreRef.current,
          daysInactive: 0,
        });
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("xea:click-increment", handleClickIncrement);

    const unsubscribeBroadcast = email
      ? subscribeUserBroadcast(email, "monetization_updated", (msg) => {
          const p = msg?.payload as Record<string, any> | undefined;
          if (p && typeof p.clicksCount === "number") {
            const bcastDisabled =
              typeof p.monetized === "string" && p.monetized.trim().toLowerCase() === "no"
                ? true
                : p.monetizationDisabled === true || p.monetization_disabled === true
                ? true
                : p.monetizationDisabled === false || p.monetization_disabled === false
                ? false
                : undefined;
            applyRealtimeClicks(
              p.clicksCount,
              p.isMonetized,
              p.atwTier,
              p.attentionWorthScore,
              bcastDisabled
            );
          }
        })
      : () => {};

    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetchStatus();
    }, 60000);

    return () => {
      if (holdIntervalRef.current) {
        clearInterval(holdIntervalRef.current);
        holdIntervalRef.current = null;
      }
      abortControllerRef.current?.abort();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("xea:click-increment", handleClickIncrement);
      clearInterval(interval);
      unsubscribeBroadcast();
    };
  }, [email, isExempt, fetchStatus, persistCache]);

  const tierDetails = computeAtwTierDetails(clicksCount, atwTier, isExempt, attentionScore);

  if (!hasResolved) {
    return <MonetizeLoadingSkeleton />;
  }

  return (
    <div className={styles.container}>
      <main className={styles.main}>
        <div className={styles.header}>
          <h1 className={styles.title}>{t("monetize.title")}</h1>
          <p className={styles.subtitle}>
            {t("monetize.subtitle")}
          </p>
        </div>

        <div className={styles.contentGrid}>
          <MonetizeStatusCard
            hasCancelled={hasCancelled}
            monetizationDisabled={monetizationDisabled}
            isMonetized={isMonetized}
            isUnlimited={tierDetails.isUnlimited}
            isMaxTier={tierDetails.isMaxTier}
            atwLevelNum={tierDetails.level}
            displayAtwTier={tierDetails.tierCode}
            holdingCapFormatted={tierDetails.holdingCapFormatted}
            clicksPercent={tierDetails.clicksPercent}
            isResuming={isResuming}
            onResume={handleResumeMonetization}
            onOpenCancel={() => {
              resetCancelModalState();
              setShowCancelModal(true);
            }}
          />

          {showCancelModal && (
            <MonetizeCancelModal
              confirmEmailInput={confirmEmailInput}
              setConfirmEmailInput={setConfirmEmailInput}
              pinInput={pinInput}
              setPinInput={(val) => {
                setPinInput(val);
                pinInputRef.current = val;
                if (pinError) setPinError("");
                if (cancelError) setCancelError("");
                if (val.trim().length < 4) cancelHold();
              }}
              pinError={pinError}
              hasPinOverride={hasPinOverride}
              onPinSetupSuccess={() => {
                setHasPinOverride(true);
                setPinError("");
                setCancelError("");
              }}
              holdProgress={holdProgress}
              isSubmittingCancel={isSubmittingCancel}
              cancelError={cancelError}
              setCancelError={setCancelError}
              startHold={startHold}
              cancelHold={cancelHold}
              onClose={() => {
                if (isSubmittingCancel) return;
                resetCancelModalState();
                setShowCancelModal(false);
              }}
              onExecuteCancel={executeCancel}
            />
          )}

          <MonetizeProgressCard
            hasCancelled={hasCancelled}
            monetizationDisabled={monetizationDisabled}
            isUnlimited={tierDetails.isUnlimited}
            isMaxTier={tierDetails.isMaxTier}
            clicksCount={clicksCount}
            currentMilestoneTarget={tierDetails.currentMilestoneTarget}
            nextAtwLevel={tierDetails.nextAtwLevel}
            nextHoldingCap={tierDetails.nextHoldingCap}
            clicksPercent={tierDetails.clicksPercent}
            ratingBonusClicks={tierDetails.ratingBonusClicks}
            attentionScore={attentionScore}
            effectiveRemaining={tierDetails.clicksRemaining}
          />

          <MonetizePolicyCard daysInactive={daysInactive} />

          <MonetizationCharts
            isMonetized={isMonetized}
            hasCancelled={hasCancelled}
            userCountry={userCountry}
          />
        </div>
      </main>
    </div>
  );
}
