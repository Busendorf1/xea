import { useState, useRef, useCallback } from "react";
import type React from "react";
import { Ad } from "@/components/ui/AdCard";
import { shareAdToDeviceOrClipboard } from "@/lib/utils/adShare";
import { toClientFriendlyApiError, toClientFriendlyError } from "@/lib/utils/clientError";
import type {
  EarnOutcome,
  EarnOutcomeCode,
  InteractionData,
  UseFeedActionsProps,
} from "./feedActions/types";
import {
  dispatchAdMetricsUpdated,
  dispatchToast,
  persistMonotonicMonetizeCacheHelper,
  syncEarnSuccessResponse,
  syncMutualClicksResponse,
} from "./feedActions/monetizationSync";
import {
  buildEarnRequestPayload,
  computeOptimisticEarnContext,
  handlePostCapEarnError,
  handlePreCapEarnError,
  parseEarnErrorResponse,
} from "./feedActions/earnHelpers";
import { executeAdSeenAction } from "./feedActions/handleAdSeenAction";

export type { EarnOutcomeCode, EarnOutcome, InteractionData };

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
      persistMonotonicMonetizeCacheHelper(
        userEmail,
        clicksCount,
        isMonetized,
        atwTier,
        forceDisabled
      );
    },
    [userEmail]
  );

  // Record Seen click (keepalive + single transient retry + sendBeacon fallback)
  const handleAdSeen = useCallback(
    async (ad: Ad): Promise<boolean> =>
      executeAdSeenAction(ad, {
        userEmail,
        viewerProfile,
        setViewerProfile,
        incrementClicks,
        onAdInteracted,
        persistMonotonicMonetizeCache,
        processingRef,
        seenIdsRef,
        setProcessingAds,
        setSeenAds,
      }),
    [incrementClicks, setViewerProfile, userEmail, viewerProfile, persistMonotonicMonetizeCache, onAdInteracted]
  );

  // Claim Earn reward
  const handleAdEarn = useCallback(
    async (ad: Ad, interactionData?: InteractionData): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      if (processingRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);
      setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      // Keep wallet balance strictly server-authoritative: never optimistically inflate
      // balance with a client-side max-bonus/floor guess (public feed strips CPI and server
      // clamps bonusSeconds to verified dwell), which caused overshoot + rollback UX.
      const { bonusSecs, expectedRate, vpAny, monStatus, isMonetized } =
        computeOptimisticEarnContext(ad, userEmail, viewerProfile, interactionData);
      const hadAlreadySeen = seenIdsRef.current.has(ad.id);

      if (!hadAlreadySeen) {
        incrementClicks?.(1);
      }
      seenIdsRef.current.add(ad.id);
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const rollbackOptimisticEarn = (keepSeen = false) => {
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
          body: buildEarnRequestPayload(ad, interactionData, bonusSecs),
        });

        if (!response.ok) {
          const { errData, errCode, errMessage } = await parseEarnErrorResponse(response);
          console.warn(
            `⚠️ Earn API rejected claim (${response.status}${errCode ? ` ${errCode}` : ""}): ${errMessage}`
          );
          if (
            handlePreCapEarnError({
              adId: ad.id,
              responseStatus: response.status,
              errData,
              interactionData,
              rollbackOptimisticEarn,
              seenIdsRef,
              setSeenAdsSynced,
              setEarnedAds,
              setViewerProfile,
            })
          ) {
            return false;
          }
          if (
            errData?.code === "FREQUENCY_CAP_REACHED" ||
            errData?.code === "CAMPAIGN_COMPLETED" ||
            errData?.code === "SELF_EARN_FORBIDDEN" ||
            errData?.code === "MUTUAL_AD_NOT_EARNABLE" ||
            errData?.code === "RETARGET_COOLDOWN" ||
            errData?.code === "TOKEN_REPLAYED"
          ) {
            rollbackOptimisticEarn(true);
            seenIdsRef.current.add(ad.id);
            setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
            const capMsg =
              errData?.error ||
              (errData.code === "CAMPAIGN_COMPLETED"
                ? "This campaign has ended."
                : errData.code === "SELF_EARN_FORBIDDEN"
                  ? "You cannot earn from your own campaign."
                  : errData.code === "MUTUAL_AD_NOT_EARNABLE"
                    ? "Mutual ads do not pay earning rewards."
                    : errData.code === "RETARGET_COOLDOWN"
                      ? "Reward cooldown active for this retargeted ad."
                      : errData.code === "TOKEN_REPLAYED"
                        ? "Reward verification already processed for this view."
                        : "Maximum views reached for this ad.");
            dispatchToast(capMsg, "warning");
            interactionData?.onEarnOutcome?.({ ok: false, code: errData.code, message: capMsg });
            return false;
          }
          handlePostCapEarnError({
            responseStatus: response.status,
            errData,
            interactionData,
            rollbackOptimisticEarn,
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

        if (typeof resData.impressionCount === "number") {
          dispatchAdMetricsUpdated(ad.id, resData.impressionCount);
        }

        if (typeof resData.balance === "number" && !isNaN(resData.balance)) {
          syncEarnSuccessResponse({
            resData,
            rate,
            userEmail,
            vpAny,
            monStatus,
            setViewerProfile,
            persistMonotonicMonetizeCache,
            onEarnSuccess,
          });
        } else if (isMonetized && Number.isFinite(rate) && rate > 0) {
          updateBalance(rate);
          onEarnSuccess?.(rate);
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
    [userEmail, viewerProfile, updateBalance, incrementClicks, suspendAccount, onEarnSuccess, setViewerProfile, persistMonotonicMonetizeCache, onAdInteracted, setSeenAdsSynced]
  );

  // Add Mutual (Real-time optimistic addition + server sync)
  const handleAdMutual = useCallback(
    async (ad: Ad): Promise<boolean> => {
      if (!ad || !ad.id) return false;
      const publisherEmail = String(ad.user_email || ad.custom_sponsor_handle || "")
        .toLowerCase()
        .trim();
      const publisherKey = String((ad as any).publisher_key || "")
        .toLowerCase()
        .trim();
      const optimisticMutualKey = publisherEmail || publisherKey;

      if (viewerProfile && viewerProfile.mutual_count >= 50) {
        dispatchToast("Mutual limit reached (50 max)");
        return false;
      }
      if (processingRef.current.has(ad.id)) return false;
      processingRef.current.add(ad.id);
      setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const hadAlreadySeen = seenIdsRef.current.has(ad.id);
      const hadAlreadyMutual = Boolean(
        optimisticMutualKey &&
          Array.isArray(viewerProfile?.mutuals) &&
          viewerProfile.mutuals.some(
            (m) => String(m || "").toLowerCase().trim() === optimisticMutualKey
          )
      );

      // Optimistic 0ms mutual + click increment
      if (optimisticMutualKey && !hadAlreadyMutual) {
        addMutual(optimisticMutualKey);
      }
      if (!hadAlreadySeen) {
        incrementClicks?.(1);
      }
      seenIdsRef.current.add(ad.id);
      setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));

      const rollbackOptimisticMutual = () => {
        if (optimisticMutualKey && !hadAlreadyMutual && setViewerProfile) {
          setViewerProfile((prev) => {
            if (!prev) return null;
            const current = Array.isArray(prev.mutuals) ? prev.mutuals : [];
            const nextMutuals = current.filter(
              (m) => String(m || "").toLowerCase().trim() !== optimisticMutualKey
            );
            if (nextMutuals.length === current.length) return prev;
            return {
              ...prev,
              mutuals: nextMutuals,
              mutual_count: Math.max(0, (prev.mutual_count || 0) - 1),
            };
          });
        }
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
          }),
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          if (errData?.code === "ALREADY_MUTUAL" || errData?.alreadyMutual === true) {
            // Keep the advertiser in viewerProfile.mutuals; only roll back optimistic click/seen inflation.
            if (!hadAlreadySeen) {
              incrementClicks?.(-1);
              seenIdsRef.current.delete(ad.id);
              setSeenAds((prev) => prev.filter((id) => id !== ad.id));
            }
            return false;
          }
          rollbackOptimisticMutual();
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
          throw new Error(
            toClientFriendlyApiError(response.status, errData, "Could not add mutual. Try again later")
          );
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
          dispatchToast("Clicking suspended: Rate limit reached");
          suspendAccount(2);
          return false;
        }

        if (typeof resData.impressionCount === "number") {
          dispatchAdMetricsUpdated(ad.id, resData.impressionCount);
        }

        syncMutualClicksResponse({
          resData,
          userEmail,
          viewerProfile,
          persistMonotonicMonetizeCache,
        });

        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:mutual-added", {
              detail: {
                adId: ad.id,
                publisherKey: (ad as any).publisher_key || null,
                publisherEmail: publisherEmail || null,
              },
            })
          );
        }
        onAdInteracted?.(ad, "mutual");
        onMutualSuccess?.();
        return true;
      } catch (e: unknown) {
        rollbackOptimisticMutual();
        console.error("❌ Unexpected error in handleAdMutual:", e);
        dispatchToast(toClientFriendlyError(e, "Try again later"));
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
      dispatchToast(message);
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
