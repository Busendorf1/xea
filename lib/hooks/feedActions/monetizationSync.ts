import type React from "react";
import type { ViewerProfileState } from "../useViewerProfile";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { patchClientSyncBalance } from "@/lib/sync/clientSyncCoordinator";
import {
  getMonetizeCacheKey,
  removeLegacyMonetizeCacheKeys,
} from "@/lib/utils/scopedClientStorage";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import {
  computeEffectiveMonetizationStatus,
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";

type EffectiveMonetizationStatus = ReturnType<typeof computeEffectiveMonetizationStatus>;
import type {
  PersistMonotonicMonetizeCacheFn,
  ViewerProfileWithMonetization,
} from "./types";

export function dispatchToast(message: string, type?: "warning" | "error" | "success" | "info") {
  if (typeof window === "undefined") return;
  const detail = type ? { message, type } : { message };
  window.dispatchEvent(new CustomEvent("xea:toast", { detail }));
}

export function dispatchAdMetricsUpdated(adId: string, impressionCount: number) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("xea:ad-metrics-updated", {
      detail: { adId, impressionCount },
    })
  );
}

export function dispatchEarnStatusEvent(detail: {
  adId: string;
  code: string;
  message: string;
  retryAttempt?: number;
  maxRetries?: number;
}) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("xea:ad-earn-status", { detail }));
}

export function persistMonotonicMonetizeCacheHelper(
  userEmail: string,
  clicksCount: number,
  isMonetized: boolean,
  atwTier?: string,
  forceDisabled?: boolean,
  adminDisabled?: boolean
) {
  if (typeof window === "undefined") return;
  const normalizedEmail = userEmail ? userEmail.toLowerCase().trim() : "";
  if (!normalizedEmail) return;
  try {
    removeLegacyMonetizeCacheKeys();
    const cacheKey = getMonetizeCacheKey(normalizedEmail);
    const existing = localStorage.getItem(cacheKey) || sessionStorage.getItem(cacheKey);
    const parsed = existing ? JSON.parse(existing) : {};
    const sameUser = !parsed.email || String(parsed.email).toLowerCase().trim() === normalizedEmail;
    const monotonicClicks = sameUser
      ? Math.max(Number(parsed.clicksCount || 0), clicksCount)
      : clicksCount;
    const isExempt = isExemptFromBarriersAndInactivity(userEmail);
    const hasCancelled = sameUser ? Boolean(parsed.hasCancelled) : false;
    const existingAdminDisabled = sameUser
      ? Boolean(parsed.monetizationDisabled || parsed.monetization_disabled)
      : false;
    const nextAdminDisabled =
      adminDisabled === true
        ? true
        : adminDisabled === false
        ? false
        : existingAdminDisabled;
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
      hasCancelled,
      monetizationDisabled: nextAdminDisabled,
      isMonetized:
        hasCancelled || nextAdminDisabled || forceDisabled
          ? false
          : Boolean(isMonetized || isExempt || (sameUser && parsed.isMonetized)),
      atwTier: details.tierCode,
    };
    const serialized = JSON.stringify(updatedCache);
    localStorage.setItem(cacheKey, serialized);
    sessionStorage.setItem(cacheKey, serialized);
  } catch {}
}

export function syncSeenMonetizationResponse(params: {
  data: Record<string, any>;
  userEmail: string;
  viewerProfile: ViewerProfileState | null;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
  persistMonotonicMonetizeCache: PersistMonotonicMonetizeCacheFn;
}) {
  const { data, userEmail, viewerProfile, setViewerProfile, persistMonotonicMonetizeCache } =
    params;

  const vpCancelled =
    isCancelledMonetizationFlag(viewerProfile?.has_cancelled_monetization) ||
    isCancelledMonetizationFlag(data.hasCancelled) ||
    isCancelledMonetizationFlag(data.has_cancelled_monetization);
  const vpDisabled =
    Boolean(viewerProfile?.monetization_disabled) ||
    Boolean(data.monetizationDisabled || data.monetization_disabled) ||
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
        Boolean(data.monetizationDisabled || data.monetization_disabled) ||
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
    vpCancelled || vpDisabled || data.isMonetized === false,
    vpDisabled ? true : data.monetizationDisabled === false || data.monetization_disabled === false ? false : undefined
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
          monetizationDisabled: vpDisabled,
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

export function syncEarnSuccessResponse(params: {
  resData: Record<string, any>;
  rate: number;
  userEmail: string;
  vpAny: ViewerProfileWithMonetization | null;
  monStatus: EffectiveMonetizationStatus;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
  persistMonotonicMonetizeCache: PersistMonotonicMonetizeCacheFn;
  onEarnSuccess?: (earnedAmount?: number, newBalance?: number, newClicks?: number) => void;
}) {
  const {
    resData,
    rate,
    userEmail,
    vpAny,
    monStatus,
    setViewerProfile,
    persistMonotonicMonetizeCache,
    onEarnSuccess,
  } = params;

  const authBal = resData.balance as number;
  const authClicks = typeof resData.clicks === "number" ? resData.clicks : undefined;
  patchClientSyncBalance(userEmail || vpAny?.email, authBal, {
    clicks: authClicks,
    isEarn: rate > 0,
  });

  if (setViewerProfile) {
    setViewerProfile((prev) => {
      if (!prev) return null;
      const prevCancelled =
        isCancelledMonetizationFlag(prev.has_cancelled_monetization) ||
        isCancelledMonetizationFlag(resData.hasCancelled) ||
        isCancelledMonetizationFlag(resData.has_cancelled_monetization);
      const prevDisabled =
        Boolean(prev.monetization_disabled) ||
        Boolean(resData.monetizationDisabled || resData.monetization_disabled) ||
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
        Boolean(resData.monetizationDisabled || resData.monetization_disabled) ||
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
        postEarnCancelled || postEarnDisabled,
        postEarnDisabled
          ? true
          : resData.monetizationDisabled === false || resData.monetization_disabled === false
          ? false
          : undefined
      );

      window.dispatchEvent(
        new CustomEvent("xea:click-increment", {
          detail: {
            delta: 0,
            totalClicks: authClicks,
            isMonetized: postEarnStatus.isMonetized,
            atwTier: details.tierCode,
            monetizationDisabled: postEarnDisabled,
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

export function syncMutualClicksResponse(params: {
  resData: Record<string, any>;
  userEmail: string;
  viewerProfile: ViewerProfileState | null;
  persistMonotonicMonetizeCache: PersistMonotonicMonetizeCacheFn;
}) {
  const { resData, userEmail, viewerProfile, persistMonotonicMonetizeCache } = params;
  if (typeof resData.clicks !== "number" || typeof window === "undefined") return;

  const authClicks = resData.clicks;
  const vpCancelled =
    isCancelledMonetizationFlag(viewerProfile?.has_cancelled_monetization) ||
    isCancelledMonetizationFlag(resData.hasCancelled) ||
    isCancelledMonetizationFlag(resData.has_cancelled_monetization);
  const vpDisabled =
    Boolean(viewerProfile?.monetization_disabled) ||
    Boolean(resData.monetizationDisabled || resData.monetization_disabled) ||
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
    vpCancelled || vpDisabled,
    vpDisabled
      ? true
      : resData.monetizationDisabled === false || resData.monetization_disabled === false
      ? false
      : undefined
  );

  window.dispatchEvent(
    new CustomEvent("xea:click-increment", {
      detail: {
        delta: 0,
        totalClicks: authClicks,
        isMonetized: mutualStatus.isMonetized,
        atwTier: details.tierCode,
        monetizationDisabled: vpDisabled,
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
