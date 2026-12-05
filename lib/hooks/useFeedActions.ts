import { useState, useRef, useCallback } from "react";
import { Ad } from "@/components/ui/AdCard";
import { ViewerProfileState } from "./useViewerProfile";
import { KinematicVector } from "@/lib/security/kinematicsEvaluator";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import {
  computeEffectiveMonetizationStatus,
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";
import { shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import { NGN_AD_RATES } from "@/lib/utils/currency";

export type EarnOutcomeCode =
  | "POH_RETRY"
  | "FRAUD_INTERCEPTED"
  | "ALREADY_EARNED"
  | "COOLDOWN_ACTIVE"
  | "USER_SUSPENDED"
  | "POLL_REQUIRED"
  | "MONETIZATION_REQUIRED"
  | "VIEW_START_REQUIRED"
  | "ERROR";

export interface EarnOutcome {
  ok: boolean;
  code?: EarnOutcomeCode;
  message?: string;
  retryAttempt?: number;
  maxRetries?: number;
}

export interface InteractionData {
  telemetry?: KinematicVector[];
  turnstileToken?: string;
  bonusSeconds?: number;
  focusDurationSeconds?: number;
  viewStartedAt?: number;
  viewToken?: string;
  onEarnOutcome?: (outcome: EarnOutcome) => void;
}

interface UseFeedActionsProps {
  userEmail: string;
  viewerProfile: ViewerProfileState | null;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
  updateBalance: (delta: number) => void;
  incrementClicks?: (delta?: number) => void;
  addMutual: (targetEmail: string) => void;
  suspendAccount: (hours?: number) => void;
  onEarnSuccess?: (earnedAmount?: number, newBalance?: number, newClicks?: number) => void;
  onMutualSuccess?: () => void;
  onAdInteracted?: (ad: Ad, kind: "seen" | "earn" | "mutual") => void;
}

export function useFeedActions({
  userEmail,
  viewerProfile,
  setViewerProfile,
  updateBalance,
  incrementClicks,
  addMutual,
  suspendAccount,
  onEarnSuccess,
  onMutualSuccess,
  onAdInteracted,
}: UseFeedActionsProps) {
  const [seenAds, setSeenAds] = useState<string[]>([]);
  const [earnedAds, setEarnedAds] = useState<string[]>([]);
  const [processingAds, setProcessingAds] = useState<string[]>([]);
  const processingRef = useRef<Set<string>>(new Set());
  const seenIdsRef = useRef<Set<string>>(new Set());

  const setSeenAdsSynced = useCallback<React.Dispatch<React.SetStateAction<string[]>>>((updater) => {
    setSeenAds((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      seenIdsRef.current = new Set(next);
      return next;
    });
  }, []);

  const persistMonotonicMonetizeCache = useCallback(
    (clicksCount: number, isMonetized: boolean, atwTier?: string, forceDisabled?: boolean) => {
      if (typeof window === "undefined") return;
      try {
        const existing = localStorage.getItem("paayh_monetize_cache_v2");
        const parsed = existing ? JSON.parse(existing) : {};
        const normalizedEmail = userEmail ? userEmail.toLowerCase().trim() : parsed.email;
        const sameUser = !parsed.email || !normalizedEmail || parsed.email === normalizedEmail;
        const monotonicClicks = sameUser
          ? Math.max(Number(parsed.clicksCount || 0), clicksCount)
          : clicksCount;
        const isExempt = isExemptFromBarriersAndInactivity(userEmail);
        const hasCancelled = sameUser ? Boolean(parsed.hasCancelled) : false;
        const details = computeAtwTierDetails(
          monotonicClicks,
          atwTier || (sameUser ? parsed.atwTier : undefined),
          isExempt,
          sameUser ? parsed.attentionScore : undefined
        );
        const updatedCache = {
          ...(sameUser ? parsed : {}),
          email: normalizedEmail,
          clicksCount: monotonicClicks,
          clicksRemaining: details.clicksRemaining,
          isMonetized:
            hasCancelled || forceDisabled
              ? false
              : Boolean(isMonetized || isExempt || (sameUser && parsed.isMonetized)),
          atwTier: details.tierCode,
        };
        const serialized = JSON.stringify(updatedCache);
        localStorage.setItem("paayh_monetize_cache_v2", serialized);
        sessionStorage.setItem("paayh_monetize_cache_v2", serialized);
      } catch {}
    },
    [userEmail]
  );

  // Record Seen click (keepalive + single transient retry + sendBeacon fallback)
  const handleAdSeen = useCallback(
    async (ad: Ad): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      if (processingRef.current.has(ad.id) || seenIdsRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);
      seenIdsRef.current.add(ad.id);
      setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
      const isPlatform = Boolean(
        ad.is_admin_post ||
        !ad.cost_per_impression ||
        Number(ad.cost_per_impression) <= 0 ||
        !ad.impressions ||
        Number(ad.impressions) <= 0
      );
      if (!isPlatform) {
        incrementClicks?.(1);
      }

      const payload = JSON.stringify({
        adId: ad.id,
        token: ad.verification_token || (ad as any)._token,
        servedAt: ad.served_at || (ad as any)._served_at,
      });

      const sendSeenRequest = () =>
        fetch("/api/seen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
          credentials: "same-origin",
        });

      try {
        let response: Response;
        try {
          response = await sendSeenRequest();
          if (!response.ok && (response.status >= 500 || response.status === 408)) {
            await new Promise((r) => setTimeout(r, 350));
            response = await sendSeenRequest();
          }
        } catch (networkErr) {
          await new Promise((r) => setTimeout(r, 350));
          try {
            response = await sendSeenRequest();
          } catch {
            if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
              try {
                const queued = navigator.sendBeacon(
                  "/api/seen",
                  new Blob([payload], { type: "application/json" })
                );
                if (queued) return true;
              } catch {}
            }
            throw networkErr;
          }
        }

        if (!response.ok) {
          if (response.status === 429) {
            const errData = await response.json().catch(() => ({}));
            if (errData?.code === "COOLDOWN_ACTIVE") {
              seenIdsRef.current.delete(ad.id);
              setSeenAds((prev) => prev.filter((id) => id !== ad.id));
              if (!isPlatform) incrementClicks?.(-1);
              if (setViewerProfile) {
                setViewerProfile((prev) =>
                  prev
                    ? {
                        ...prev,
                        cooldown_until: errData.cooldownUntil || prev.cooldown_until,
                        cooldown_type: errData.cooldownType || "pacing_15m",
                      }
                    : null
                );
              }
              return false;
            }
            return true;
          }
          if (response.status === 401) {
            seenIdsRef.current.delete(ad.id);
            setSeenAds((prev) => prev.filter((id) => id !== ad.id));
            if (!isPlatform) incrementClicks?.(-1);
            return false;
          }
          if (response.status >= 500 || response.status === 408) {
            seenIdsRef.current.delete(ad.id);
            setSeenAds((prev) => prev.filter((id) => id !== ad.id));
            if (!isPlatform) incrementClicks?.(-1);
            console.warn("⚠️ Transient status recording ad seen:", response.status);
            return false;
          }
          console.warn("⚠️ Non-critical status recording ad seen:", response.status);
          return true;
        }

        try {
          const data = await response.json();
          if (data && typeof data.impressionCount === "number" && typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("xea:ad-metrics-updated", {
                detail: { adId: ad.id, impressionCount: data.impressionCount },
              })
            );
          }
          if (data && typeof data.clicksCount === "number") {
            const vpCancelled =
              isCancelledMonetizationFlag(viewerProfile?.has_cancelled_monetization) ||
              isCancelledMonetizationFlag(data.hasCancelled) ||
              isCancelledMonetizationFlag(data.has_cancelled_monetization);
            const vpDisabled =
              Boolean(viewerProfile?.monetization_disabled) ||
              isExplicitlyDisabledMonetized(viewerProfile?.monetized) ||
              isExplicitlyDisabledMonetized(data.monetized);
            const effectiveStatus = computeEffectiveMonetizationStatus({
              email: userEmail || viewerProfile?.email,
              monetized: vpDisabled ? "no" : data.monetized ?? viewerProfile?.monetized,
              monetization_clicks: data.clicksCount,
              has_cancelled_monetization: vpCancelled,
              is_career: viewerProfile?.is_career,
              is_affiliate: viewerProfile?.is_affiliate,
              affiliate_role: viewerProfile?.affiliate_role,
            });
            const isNowMonetized =
              vpCancelled || vpDisabled || data.isMonetized === false
                ? false
                : effectiveStatus.isMonetized || Boolean(data.isMonetized);

            if (setViewerProfile) {
              setViewerProfile((prev) => {
                if (!prev) return null;
                const prevCancelled =
                  isCancelledMonetizationFlag(prev.has_cancelled_monetization) ||
                  isCancelledMonetizationFlag(data.hasCancelled) ||
                  isCancelledMonetizationFlag(data.has_cancelled_monetization);
                const prevDisabled =
                  Boolean(prev.monetization_disabled) ||
                  isExplicitlyDisabledMonetized(prev.monetized) ||
                  isExplicitlyDisabledMonetized(data.monetized);
                const nextClicks = prevCancelled
                  ? Math.max(0, data.clicksCount)
                  : Math.max(Number(prev.monetization_clicks || 0), data.clicksCount);
                const prevStatus = computeEffectiveMonetizationStatus({
                  email: userEmail || prev.email,
                  monetized: prevDisabled ? "no" : data.monetized ?? prev.monetized,
                  monetization_clicks: nextClicks,
                  has_cancelled_monetization: prevCancelled,
                  is_career: prev.is_career,
                  is_affiliate: prev.is_affiliate,
                  affiliate_role: prev.affiliate_role,
                });
                const resolvedMonetized =
                  prevCancelled || prevDisabled || data.isMonetized === false
                    ? false
                    : prevStatus.isMonetized || Boolean(data.isMonetized);
                return {
                  ...prev,
                  monetization_clicks: nextClicks,
                  monetized: resolvedMonetized,
                  has_cancelled_monetization: prevCancelled,
                  monetization_disabled: prevDisabled,
                };
              });
            }

            persistMonotonicMonetizeCache(
              data.clicksCount,
              isNowMonetized,
              data.atwTier,
              vpCancelled || vpDisabled || data.isMonetized === false
            );

            if (typeof window !== "undefined") {
              const details = computeAtwTierDetails(
                data.clicksCount,
                data.atwTier,
                effectiveStatus.isExempt
              );
              window.dispatchEvent(
                new CustomEvent("xea:click-increment", {
                  detail: {
                    delta: 0,
                    totalClicks: data.clicksCount,
                    isMonetized: isNowMonetized,
                    atwTier: details.tierCode,
                  },
                })
              );
              if (
                data.milestoneNotified ||
                data.monetizationUnlocked ||
                data.atwUpgraded ||
                (data.clicksCount >= 500 && data.clicksCount % 500 === 0)
              ) {
                window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
              }
            }
          }
        } catch {}

        onAdInteracted?.(ad, "seen");
        return true;
      } catch (e) {
        seenIdsRef.current.delete(ad.id);
        setSeenAds((prev) => prev.filter((id) => id !== ad.id));
        if (!isPlatform) incrementClicks?.(-1);
        console.warn("⚠️ Error recording ad seen:", e);
        return false;
      } finally {
        processingRef.current.delete(ad.id);
        setProcessingAds((prev) => prev.filter((id) => id !== ad.id));
      }
    },
    [incrementClicks, setViewerProfile, userEmail, viewerProfile, persistMonotonicMonetizeCache, onAdInteracted]
  );

  // Claim Earn reward
  const handleAdEarn = useCallback(
    async (ad: Ad, interactionData?: InteractionData): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      if (processingRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);
      setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const categoryFloor =
        NGN_AD_RATES[(ad.ad_type || "individual").toLowerCase()] ?? NGN_AD_RATES.individual ?? 15;
      const rawCpi =
        ad.cost_per_impression && Number(ad.cost_per_impression) > 0
          ? Number(ad.cost_per_impression)
          : categoryFloor;
      const bonusSecs = Math.min(16, Math.max(0, interactionData?.bonusSeconds ?? 0));
      const shareRate = 0.51 + (bonusSecs / 16.0) * 0.34;
      const expectedRate = Math.round(rawCpi * shareRate * 100) / 100;

      // 1. INSTANT OPTIMISTIC UI: Only monetized users receive balance increment
      const vpAny = viewerProfile as (ViewerProfileState & {
        email?: string | null;
        has_cancelled_monetization?: boolean | string | null;
        monetization_disabled?: boolean | null;
        is_career?: boolean | null;
        is_affiliate?: boolean | null;
        affiliate_role?: string | null;
      }) | null;
      const monStatus = computeEffectiveMonetizationStatus({
        email: userEmail || vpAny?.email,
        monetized: vpAny?.monetization_disabled ? "no" : vpAny?.monetized,
        monetization_clicks: vpAny?.monetization_clicks,
        has_cancelled_monetization: vpAny?.has_cancelled_monetization,
        is_career: vpAny?.is_career,
        is_affiliate: vpAny?.is_affiliate,
        affiliate_role: vpAny?.affiliate_role,
      });
      const isMonetized = Boolean(monStatus.isMonetized);
      const effectiveRate = isMonetized ? expectedRate : 0;
      const hadAlreadySeen = seenIdsRef.current.has(ad.id);

      if (effectiveRate > 0) {
        updateBalance(effectiveRate);
        onEarnSuccess?.(effectiveRate);
      }
      if (!hadAlreadySeen) {
        incrementClicks?.(1);
      }
      seenIdsRef.current.add(ad.id);
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const rollbackOptimisticEarn = (keepSeen = false) => {
        if (effectiveRate > 0) {
          updateBalance(-effectiveRate);
          onEarnSuccess?.(-effectiveRate);
        }
        if (!hadAlreadySeen) {
          incrementClicks?.(-1);
        }
        if (!keepSeen && !hadAlreadySeen) {
          seenIdsRef.current.delete(ad.id);
          setSeenAds((prev) => prev.filter((id) => id !== ad.id));
        }
      };

      try {
        const response = await fetch("/api/earn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            adId: ad.id,
            token: ad.verification_token || (ad as any)._token,
            servedAt: ad.served_at || (ad as any)._served_at,
            viewStartedAt: interactionData?.viewStartedAt,
            viewToken: interactionData?.viewToken,
            type: "earn",
            telemetry: interactionData?.telemetry || [],
            turnstileToken: interactionData?.turnstileToken || undefined,
            bonusSeconds: bonusSecs,
            focusDurationSeconds: 16 + bonusSecs,
          }),
        });

        if (!response.ok) {
          const rawErrText = await response.text().catch(() => "");
          let errData: Record<string, any> = {};
          if (rawErrText) {
            try {
              const parsed = JSON.parse(rawErrText);
              if (parsed && typeof parsed === "object") {
                errData = parsed;
              }
            } catch {}
          }
          const errCode = typeof errData?.code === "string" ? errData.code : "";
          const errMessage =
            (typeof errData?.error === "string" && errData.error) ||
            (typeof errData?.message === "string" && errData.message) ||
            rawErrText.slice(0, 200) ||
            "No error body";
          console.warn(
            `⚠️ Earn API rejected claim (${response.status}${errCode ? ` ${errCode}` : ""}): ${errMessage}`
          );
          if (errData?.code === "POLL_REQUIRED") {
            rollbackOptimisticEarn(false);
            const pollMsg = errData?.error || "Vote to earn";
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("xea:toast", {
                  detail: {
                    message: pollMsg,
                    type: "warning",
                  },
                })
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "POLL_REQUIRED",
              message: pollMsg,
            });
            return false;
          }
          if (errData?.code === "ALREADY_EARNED" || (errData?.error && String(errData.error).includes("already been claimed"))) {
            rollbackOptimisticEarn(true);
            seenIdsRef.current.add(ad.id);
            setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "ALREADY_EARNED",
              message: errData?.error || "Reward already claimed for this ad.",
            });
            return false;
          }
          if (errData?.code === "COOLDOWN_ACTIVE" || errData?.code === "USER_SUSPENDED") {
            rollbackOptimisticEarn(false);
            if (setViewerProfile) {
              const fallbackUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
              setViewerProfile((prev) =>
                prev
                  ? {
                      ...prev,
                      cooldown_until: errData.cooldownUntil || prev.suspended_until || fallbackUntil,
                      cooldown_type: errData.cooldownType || (errData.code === "USER_SUSPENDED" ? "review_hours" : "pacing_15m"),
                    }
                  : null
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: errData.code,
              message: errData?.error,
            });
            return false;
          }
          if (errData?.code === "FRAUD_INTERCEPTED" || (response.status === 403 && errData?.intercepted)) {
            rollbackOptimisticEarn(false);
            const blockedMsg =
              errData?.error || "Earn blocked: automated or invalid interaction detected.";
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("xea:toast", {
                  detail: {
                    message: blockedMsg,
                    type: "error",
                  },
                })
              );
              window.dispatchEvent(
                new CustomEvent("xea:ad-earn-status", {
                  detail: {
                    adId: ad.id,
                    code: "FRAUD_INTERCEPTED",
                    message: blockedMsg,
                    retryAttempt: errData?.retryAttempt,
                    maxRetries: errData?.maxRetries ?? 2,
                  },
                })
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "FRAUD_INTERCEPTED",
              message: blockedMsg,
              retryAttempt: typeof errData?.retryAttempt === "number" ? errData.retryAttempt : undefined,
              maxRetries: typeof errData?.maxRetries === "number" ? errData.maxRetries : 2,
            });
            return false;
          }
          if (errData?.code === "POH_RETRY") {
            rollbackOptimisticEarn(false);
            const retryAttempt = typeof errData?.retryAttempt === "number" ? errData.retryAttempt : 1;
            const maxRetries = typeof errData?.maxRetries === "number" ? errData.maxRetries : 2;
            const retryMsg =
              errData?.error ||
              `Please interact again to refresh verification (${retryAttempt}/${maxRetries}).`;
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("xea:toast", {
                  detail: {
                    message: retryMsg,
                    type: "warning",
                  },
                })
              );
              window.dispatchEvent(
                new CustomEvent("xea:ad-earn-status", {
                  detail: {
                    adId: ad.id,
                    code: "POH_RETRY",
                    message: retryMsg,
                    retryAttempt,
                    maxRetries,
                  },
                })
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "POH_RETRY",
              message: retryMsg,
              retryAttempt,
              maxRetries,
            });
            return false;
          }
          if (errData?.code === "MONETIZATION_REQUIRED") {
            rollbackOptimisticEarn(false);
            if (setViewerProfile) {
              setViewerProfile((prev) =>
                prev ? { ...prev, monetized: false } : prev
              );
            }
            const monMsg = errData?.error || "Complete monetization to earn from ads.";
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("xea:toast", {
                  detail: {
                    message: monMsg,
                    type: "warning",
                  },
                })
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "MONETIZATION_REQUIRED",
              message: monMsg,
            });
            return false;
          }
          if (errData?.code === "VIEW_START_REQUIRED") {
            rollbackOptimisticEarn(false);
            const viewMsg = errData?.error || "Please wait a moment and try claiming again.";
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("xea:toast", {
                  detail: {
                    message: viewMsg,
                    type: "warning",
                  },
                })
              );
            }
            interactionData?.onEarnOutcome?.({
              ok: false,
              code: "VIEW_START_REQUIRED",
              message: viewMsg,
            });
            return false;
          }
          rollbackOptimisticEarn(false);
          interactionData?.onEarnOutcome?.({
            ok: false,
            code: "ERROR",
            message: errData?.error || "Verification could not be completed.",
          });
          return false;
        }

        const resData = await response.json();

        if (resData.code === "COOLDOWN_ACTIVE") {
          rollbackOptimisticEarn(false);
          if (setViewerProfile) {
            setViewerProfile((prev) =>
              prev
                ? {
                    ...prev,
                    cooldown_until: resData.cooldownUntil,
                    cooldown_type: resData.cooldownType || "pacing_15m",
                  }
                : null
            );
          }
          return false;
        }

        const rate =
          resData.result !== undefined
            ? parseFloat(String(resData.result ?? 0))
            : expectedRate;

        if (rate === -1 || rate === -2) {
          rollbackOptimisticEarn(false);
          suspendAccount(2);
          return false;
        }

        if (typeof resData.impressionCount === "number" && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:ad-metrics-updated", {
              detail: { adId: ad.id, impressionCount: resData.impressionCount },
            })
          );
        }

        if (rate !== expectedRate) {
          const diff = isMonetized ? rate - expectedRate : 0;
          if (diff !== 0) {
            updateBalance(diff);
            onEarnSuccess?.(diff);
          }
        }

        if (typeof resData.balance === "number" && !isNaN(resData.balance)) {
          const authBal = resData.balance;
          const authClicks = typeof resData.clicks === "number" ? resData.clicks : undefined;

          if (setViewerProfile) {
            setViewerProfile((prev) => {
              if (!prev) return null;
              const prevCancelled =
                isCancelledMonetizationFlag(prev.has_cancelled_monetization) ||
                isCancelledMonetizationFlag(resData.hasCancelled) ||
                isCancelledMonetizationFlag(resData.has_cancelled_monetization);
              const prevDisabled =
                Boolean(prev.monetization_disabled) ||
                isExplicitlyDisabledMonetized(prev.monetized) ||
                isExplicitlyDisabledMonetized(resData.monetized);
              const nextClicks =
                typeof authClicks === "number"
                  ? prevCancelled
                    ? Math.max(0, authClicks)
                    : Math.max(Number(prev.monetization_clicks || 0), authClicks)
                  : prev.monetization_clicks;
              const status = computeEffectiveMonetizationStatus({
                email: userEmail || prev.email,
                monetized: prevDisabled ? "no" : resData.monetized ?? prev.monetized,
                monetization_clicks: nextClicks,
                has_cancelled_monetization: prevCancelled,
                is_career: prev.is_career,
                is_affiliate: prev.is_affiliate,
                affiliate_role: prev.affiliate_role,
              });
              return {
                ...prev,
                balance: authBal,
                monetization_clicks: nextClicks,
                monetized: prevCancelled || prevDisabled ? false : status.isMonetized,
                has_cancelled_monetization: prevCancelled,
                monetization_disabled: prevDisabled,
              };
            });
          }

          if (typeof window !== "undefined") {
            if (typeof authClicks === "number") {
              const postEarnCancelled =
                monStatus.hasCancelled ||
                isCancelledMonetizationFlag(resData.hasCancelled) ||
                isCancelledMonetizationFlag(resData.has_cancelled_monetization);
              const postEarnDisabled =
                monStatus.explicitlyDisabled ||
                Boolean(vpAny?.monetization_disabled) ||
                isExplicitlyDisabledMonetized(resData.monetized);
              const postEarnStatus = computeEffectiveMonetizationStatus({
                email: userEmail || vpAny?.email,
                monetized: postEarnDisabled ? "no" : resData.monetized ?? vpAny?.monetized,
                monetization_clicks: authClicks,
                has_cancelled_monetization: postEarnCancelled,
                is_career: vpAny?.is_career,
                is_affiliate: vpAny?.is_affiliate,
                affiliate_role: vpAny?.affiliate_role,
              });
              const details = computeAtwTierDetails(authClicks, resData.atwTier, postEarnStatus.isExempt);
              persistMonotonicMonetizeCache(
                authClicks,
                postEarnStatus.isMonetized,
                resData.atwTier,
                postEarnCancelled || postEarnDisabled
              );

              window.dispatchEvent(
                new CustomEvent("xea:click-increment", {
                  detail: {
                    delta: 0,
                    totalClicks: authClicks,
                    isMonetized: postEarnStatus.isMonetized,
                    atwTier: details.tierCode,
                  },
                })
              );
              if (
                resData.milestoneNotified ||
                resData.monetizationUnlocked ||
                resData.atwUpgraded ||
                (authClicks >= 500 && authClicks % 500 === 0)
              ) {
                window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
              }
            }

            window.dispatchEvent(
              new CustomEvent("xea:live-balance-sync", {
                detail: { newBalance: authBal, clicks: authClicks, earnedAmount: rate },
              })
            );
          }

          onEarnSuccess?.(rate, authBal, authClicks);
        }

        setEarnedAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
        onAdInteracted?.(ad, "earn");
        interactionData?.onEarnOutcome?.({ ok: true });
        return true;
      } catch (e: unknown) {
        rollbackOptimisticEarn(false);
        interactionData?.onEarnOutcome?.({
          ok: false,
          code: "ERROR",
          message: "Something went wrong, please try again.",
        });
        console.error("❌ Unexpected error in handleAdEarn:", e);
        return false;
      } finally {
        processingRef.current.delete(ad.id);
        setProcessingAds((prev) => prev.filter((id) => id !== ad.id));
      }
    },
    [userEmail, viewerProfile, updateBalance, incrementClicks, suspendAccount, onEarnSuccess, setViewerProfile, persistMonotonicMonetizeCache, onAdInteracted]
  );

  // Add Mutual (Real-time optimistic addition + server sync)
  const handleAdMutual = useCallback(
    async (ad: Ad): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      const publisherEmail = String(ad.user_email || ad.custom_sponsor_handle || "").toLowerCase().trim();

      if (viewerProfile && viewerProfile.mutual_count >= 50) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: "Mutual limit reached (50 max)" } }));
        }
        return false;
      }
      if (processingRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);
      setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const hadAlreadySeen = seenIdsRef.current.has(ad.id);

      // Optimistic 0ms mutual + click increment
      if (publisherEmail) {
        addMutual(publisherEmail);
      }
      if (!hadAlreadySeen) {
        incrementClicks?.(1);
      }
      seenIdsRef.current.add(ad.id);
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const rollbackOptimisticMutual = () => {
        if (!hadAlreadySeen) {
          incrementClicks?.(-1);
          seenIdsRef.current.delete(ad.id);
          setSeenAds((prev) => prev.filter((id) => id !== ad.id));
        }
      };

      try {
        const response = await fetch("/api/earn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            adId: ad.id,
            token: ad.verification_token || (ad as any)._token,
            servedAt: ad.served_at || (ad as any)._served_at,
            type: "mutual",
            turnstileToken: "no-turnstile-script",
          }),
        });

        if (!response.ok) {
          rollbackOptimisticMutual();
          const errData = await response.json().catch(() => ({}));
          if (response.status === 401) {
            console.warn("⚠️ Session expired or unauthorized in handleAdMutual");
            return false;
          }
          if (errData?.code === "COOLDOWN_ACTIVE" && setViewerProfile) {
            setViewerProfile((prev) =>
              prev
                ? {
                    ...prev,
                    cooldown_until: errData.cooldownUntil,
                    cooldown_type: errData.cooldownType || "pacing_15m",
                  }
                : null
            );
          }
          throw new Error(toClientFriendlyApiError(response.status, errData, "Could not add mutual. Try again later"));
        }

        const resData = await response.json();
        if (resData.code === "COOLDOWN_ACTIVE") {
          rollbackOptimisticMutual();
          if (setViewerProfile) {
            setViewerProfile((prev) =>
              prev
                ? {
                    ...prev,
                    cooldown_until: resData.cooldownUntil,
                    cooldown_type: resData.cooldownType || "pacing_15m",
                  }
                : null
            );
          }
          return false;
        }
        const mutualResult = resData.result !== undefined ? resData.result : 1;

        if (mutualResult === -1 || mutualResult === -2) {
          rollbackOptimisticMutual();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message: "Clicking suspended: Rate limit reached" } }));
          }
          suspendAccount(2);
          return false;
        }

        if (typeof resData.impressionCount === "number" && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:ad-metrics-updated", {
              detail: { adId: ad.id, impressionCount: resData.impressionCount },
            })
          );
        }

        if (typeof resData.clicks === "number" && typeof window !== "undefined") {
          const authClicks = resData.clicks;
          const vpCancelled =
            isCancelledMonetizationFlag(viewerProfile?.has_cancelled_monetization) ||
            isCancelledMonetizationFlag(resData.hasCancelled) ||
            isCancelledMonetizationFlag(resData.has_cancelled_monetization);
          const vpDisabled =
            Boolean(viewerProfile?.monetization_disabled) ||
            isExplicitlyDisabledMonetized(viewerProfile?.monetized) ||
            isExplicitlyDisabledMonetized(resData.monetized);
          const mutualStatus = computeEffectiveMonetizationStatus({
            email: userEmail || viewerProfile?.email,
            monetized: vpDisabled ? "no" : resData.monetized ?? viewerProfile?.monetized,
            monetization_clicks: authClicks,
            has_cancelled_monetization: vpCancelled,
            is_career: viewerProfile?.is_career,
            is_affiliate: viewerProfile?.is_affiliate,
            affiliate_role: viewerProfile?.affiliate_role,
          });
          const details = computeAtwTierDetails(authClicks, resData.atwTier, mutualStatus.isExempt);
          persistMonotonicMonetizeCache(
            authClicks,
            mutualStatus.isMonetized,
            resData.atwTier,
            vpCancelled || vpDisabled
          );

          window.dispatchEvent(
            new CustomEvent("xea:click-increment", {
              detail: {
                delta: 0,
                totalClicks: authClicks,
                isMonetized: mutualStatus.isMonetized,
                atwTier: details.tierCode,
              },
            })
          );
          if (
            resData.milestoneNotified ||
            resData.monetizationUnlocked ||
            resData.atwUpgraded ||
            (authClicks >= 500 && authClicks % 500 === 0)
          ) {
            window.dispatchEvent(new CustomEvent("xea:notifications-refresh"));
          }
        }

        onAdInteracted?.(ad, "mutual");
        onMutualSuccess?.();
        return true;
      } catch (e: unknown) {
        rollbackOptimisticMutual();
        console.error("❌ Unexpected error in handleAdMutual:", e);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:toast", {
              detail: { message: toClientFriendlyError(e, "Try again later") },
            })
          );
        }
        return false;
      } finally {
        processingRef.current.delete(ad.id);
        setProcessingAds((prev) => prev.filter((id) => id !== ad.id));
      }
    },
    [userEmail, viewerProfile, addMutual, incrementClicks, suspendAccount, onMutualSuccess, setViewerProfile, persistMonotonicMonetizeCache, onAdInteracted]
  );

  // Ad Sharing
  const handleShare = useCallback((adId: string) => {
    void shareAdToDeviceOrClipboard({ id: adId }, (message) => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:toast", { detail: { message } }));
      }
    });
  }, []);

  return {
    seenAds,
    setSeenAds: setSeenAdsSynced,
    earnedAds,
    setEarnedAds,
    processingAds,
    handleAdSeen,
    handleAdEarn,
    handleAdMutual,
    handleShare,
  };
}
