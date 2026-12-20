import type React from "react";
import type { Ad } from "@/components/ui/AdCard";
import type { ViewerProfileState } from "../useViewerProfile";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import { toClientFriendlyApiError } from "@/lib/utils/clientError";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import type {
  EarnOutcomeCode,
  InteractionData,
  ViewerProfileWithMonetization,
} from "./types";
import { dispatchEarnStatusEvent, dispatchToast } from "./monetizationSync";

export function computeOptimisticEarnContext(
  ad: Ad,
  userEmail: string,
  viewerProfile: ViewerProfileState | null,
  interactionData?: InteractionData
) {
  const categoryFloor =
    NGN_AD_RATES[(ad.ad_type || "individual").toLowerCase()] ?? NGN_AD_RATES.individual ?? 25;
  const rawCpi =
    ad.cost_per_impression && Number(ad.cost_per_impression) > 0
      ? Number(ad.cost_per_impression)
      : categoryFloor;
  const bonusSecs = Math.min(20, Math.max(0, interactionData?.bonusSeconds ?? 0));
  const shareRate = 0.492 + (bonusSecs / 20.0) * 0.328;
  const expectedRate = Math.round(rawCpi * shareRate * 100) / 100;

  const vpAny = viewerProfile as ViewerProfileWithMonetization | null;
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

  return {
    bonusSecs,
    expectedRate,
    vpAny,
    monStatus,
    isMonetized,
    effectiveRate,
  };
}

export function buildEarnRequestPayload(
  ad: Ad,
  interactionData: InteractionData | undefined,
  bonusSecs: number
): string {
  return JSON.stringify({
    adId: ad.id,
    token: ad.verification_token || (ad as any)._token,
    servedAt: ad.served_at || (ad as any)._served_at,
    viewStartedAt: interactionData?.viewStartedAt,
    viewToken: interactionData?.viewToken,
    type: "earn",
    telemetry: interactionData?.telemetry || [],
    turnstileToken: interactionData?.turnstileToken || undefined,
    bonusSeconds: bonusSecs,
    focusDurationSeconds: 20 + bonusSecs,
  });
}

export async function parseEarnErrorResponse(response: Response): Promise<{
  errData: Record<string, any>;
  errCode: string;
  errMessage: string;
}> {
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

  return { errData, errCode, errMessage };
}

export function handlePreCapEarnError(params: {
  adId: string;
  responseStatus: number;
  errData: Record<string, any>;
  interactionData?: InteractionData;
  rollbackOptimisticEarn: (keepSeen?: boolean) => void;
  seenIdsRef: React.MutableRefObject<Set<string>>;
  setSeenAdsSynced: React.Dispatch<React.SetStateAction<string[]>>;
  setEarnedAds: React.Dispatch<React.SetStateAction<string[]>>;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
}): boolean {
  const {
    adId,
    responseStatus,
    errData,
    interactionData,
    rollbackOptimisticEarn,
    seenIdsRef,
    setSeenAdsSynced,
    setEarnedAds,
    setViewerProfile,
  } = params;

  if (errData?.code === "POLL_REQUIRED") {
    rollbackOptimisticEarn(false);
    const pollMsg = errData?.error || "Vote to earn";
    dispatchToast(pollMsg, "warning");
    interactionData?.onEarnOutcome?.({ ok: false, code: "POLL_REQUIRED", message: pollMsg });
    return true;
  }

  if (
    errData?.code === "ALREADY_EARNED" ||
    (errData?.error && String(errData.error).includes("already been claimed"))
  ) {
    rollbackOptimisticEarn(true);
    seenIdsRef.current.add(adId);
    setSeenAdsSynced((prev) => (prev.includes(adId) ? prev : [...prev, adId]));
    setEarnedAds((prev) => (prev.includes(adId) ? prev : [...prev, adId]));
    interactionData?.onEarnOutcome?.({
      ok: false,
      code: "ALREADY_EARNED",
      message: errData?.error || "Reward already claimed for this ad.",
    });
    return true;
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
              cooldown_type:
                errData.cooldownType ||
                (errData.code === "USER_SUSPENDED" ? "review_hours" : "pacing_15m"),
            }
          : null
      );
    }
    interactionData?.onEarnOutcome?.({ ok: false, code: errData.code, message: errData?.error });
    return true;
  }

  if (errData?.code === "FRAUD_INTERCEPTED" || (responseStatus === 403 && errData?.intercepted)) {
    rollbackOptimisticEarn(false);
    const blockedMsg =
      errData?.error || "Earn blocked: automated or invalid interaction detected.";
    dispatchToast(blockedMsg, "error");
    dispatchEarnStatusEvent({
      adId,
      code: "FRAUD_INTERCEPTED",
      message: blockedMsg,
      retryAttempt: errData?.retryAttempt,
      maxRetries: errData?.maxRetries ?? 2,
    });
    interactionData?.onEarnOutcome?.({
      ok: false,
      code: "FRAUD_INTERCEPTED",
      message: blockedMsg,
      retryAttempt: typeof errData?.retryAttempt === "number" ? errData.retryAttempt : undefined,
      maxRetries: typeof errData?.maxRetries === "number" ? errData.maxRetries : 2,
    });
    return true;
  }

  if (errData?.code === "POH_RETRY") {
    rollbackOptimisticEarn(false);
    const retryAttempt = typeof errData?.retryAttempt === "number" ? errData.retryAttempt : 1;
    const maxRetries = typeof errData?.maxRetries === "number" ? errData.maxRetries : 2;
    const retryMsg =
      errData?.error ||
      `Please interact again to refresh verification (${retryAttempt}/${maxRetries}).`;
    dispatchToast(retryMsg, "warning");
    dispatchEarnStatusEvent({
      adId,
      code: "POH_RETRY",
      message: retryMsg,
      retryAttempt,
      maxRetries,
    });
    interactionData?.onEarnOutcome?.({
      ok: false,
      code: "POH_RETRY",
      message: retryMsg,
      retryAttempt,
      maxRetries,
    });
    return true;
  }

  if (errData?.code === "MONETIZATION_REQUIRED") {
    rollbackOptimisticEarn(false);
    if (setViewerProfile) {
      setViewerProfile((prev) => (prev ? { ...prev, monetized: false } : prev));
    }
    const monMsg = errData?.error || "Complete monetization to earn from ads.";
    dispatchToast(monMsg, "warning");
    interactionData?.onEarnOutcome?.({
      ok: false,
      code: "MONETIZATION_REQUIRED",
      message: monMsg,
    });
    return true;
  }

  return false;
}

export function handlePostCapEarnError(params: {
  responseStatus: number;
  errData: Record<string, any>;
  interactionData?: InteractionData;
  rollbackOptimisticEarn: (keepSeen?: boolean) => void;
}) {
  const { responseStatus, errData, interactionData, rollbackOptimisticEarn } = params;

  if (
    errData?.code === "VIEW_START_REQUIRED" ||
    errData?.code === "INVALID_VIEW_TOKEN" ||
    errData?.code === "INVALID_TOKEN" ||
    errData?.code === "TOKEN_EXPIRED" ||
    errData?.code === "DWELL_TOO_SHORT" ||
    errData?.code === "SLOTS_RESERVED"
  ) {
    rollbackOptimisticEarn(false);
    const viewMsg =
      errData?.error ||
      (errData?.code === "SLOTS_RESERVED"
        ? "This campaign's remaining slots are currently reserved for enrolled viewers."
        : "Please wait a moment and try claiming again.");
    dispatchToast(viewMsg, "warning");
    interactionData?.onEarnOutcome?.({ ok: false, code: errData.code, message: viewMsg });
    return;
  }

  rollbackOptimisticEarn(false);
  const fallbackCode: EarnOutcomeCode = responseStatus === 403 ? "FORBIDDEN" : "ERROR";
  const friendlyMsg = toClientFriendlyApiError(
    responseStatus,
    errData,
    errData?.error || "Verification could not be completed."
  );
  dispatchToast(friendlyMsg, "warning");
  interactionData?.onEarnOutcome?.({
    ok: false,
    code: fallbackCode,
    message: friendlyMsg,
  });
}
