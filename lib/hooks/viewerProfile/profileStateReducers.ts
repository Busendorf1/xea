import {
  computeEffectiveMonetizationStatus,
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
  isMonetizedFlag,
} from "@/lib/utils/monetizationStatus";
import type {
  InitialProfileInput,
  MonetizationStatusChangedEventDetail,
  UserDatabaseRow,
  ViewerProfileState,
} from "./types";

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function resolveNextClicks(params: {
  prevClicks: number;
  prevMonetized: boolean;
  prevCancelled: boolean;
  serverClicks: number | null;
  serverMonetized: unknown;
  nextCancelled: boolean;
  nextDisabled: boolean;
}): number {
  const {
    prevClicks,
    prevMonetized,
    prevCancelled,
    serverClicks,
    serverMonetized,
    nextCancelled,
    nextDisabled,
  } = params;
  if (serverClicks === null || !Number.isFinite(serverClicks)) {
    return prevClicks;
  }
  const cleanServerClicks = Math.max(0, serverClicks);
  const isAuthoritativeReset =
    nextCancelled ||
    nextDisabled ||
    (prevMonetized &&
      serverMonetized !== undefined &&
      !isMonetizedFlag(serverMonetized) &&
      cleanServerClicks < prevClicks) ||
    (prevCancelled && !nextCancelled && cleanServerClicks < prevClicks) ||
    (cleanServerClicks === 0 && prevClicks > 0);

  return isAuthoritativeReset
    ? cleanServerClicks
    : Math.max(prevClicks, cleanServerClicks);
}

export function buildStateFromInitialProfile(
  userEmail: string,
  initialProfile: InitialProfileInput
): ViewerProfileState {
  const clicks = Math.max(0, Number(initialProfile.monetization_clicks ?? 0) || 0);
  const explicitlyDisabled = isExplicitlyDisabledMonetized(initialProfile.monetized);
  const status = computeEffectiveMonetizationStatus({
    email: initialProfile.email ?? userEmail,
    monetized: explicitlyDisabled ? "no" : initialProfile.monetized,
    monetization_clicks: clicks,
    has_cancelled_monetization: initialProfile.has_cancelled_monetization,
    is_career: initialProfile.is_career,
    is_affiliate: initialProfile.is_affiliate,
    affiliate_role: initialProfile.affiliate_role,
  });

  return {
    email: initialProfile.email ?? userEmail,
    balance: parseFloat(String(initialProfile.balance ?? 0)) || 0,
    monetization_clicks: clicks,
    mutual_count: initialProfile.mutual_count ?? 0,
    mutuals: Array.isArray(initialProfile.mutuals) ? initialProfile.mutuals : [],
    monetized: status.isMonetized,
    has_cancelled_monetization: status.hasCancelled,
    monetization_disabled: explicitlyDisabled,
    is_career: Boolean(initialProfile.is_career),
    is_affiliate: Boolean(initialProfile.is_affiliate),
    affiliate_role: initialProfile.affiliate_role ?? null,
    suspended_until: initialProfile.suspended_until || null,
    cooldown_until: initialProfile.cooldown_until || null,
    cooldown_type: initialProfile.cooldown_type || null,
    interest: initialProfile.interest || null,
    country: initialProfile.country || null,
  };
}

export function mergeInitialProfileIntoState(
  prev: ViewerProfileState | null,
  userEmail: string,
  initialProfile: InitialProfileInput
): ViewerProfileState {
  if (!prev) {
    return buildStateFromInitialProfile(userEmail, initialProfile);
  }

  const nextHasCancelled =
    initialProfile.has_cancelled_monetization !== undefined
      ? isCancelledMonetizationFlag(initialProfile.has_cancelled_monetization)
      : Boolean(prev.has_cancelled_monetization);
  const rawMon =
    initialProfile.monetized !== undefined
      ? initialProfile.monetized
      : prev.monetization_disabled
      ? "no"
      : prev.monetized;
  const nextDisabled = isExplicitlyDisabledMonetized(rawMon);
  const initClicks =
    typeof initialProfile.monetization_clicks === "number" &&
    Number.isFinite(initialProfile.monetization_clicks)
      ? initialProfile.monetization_clicks
      : null;
  const nextClicks = resolveNextClicks({
    prevClicks: prev.monetization_clicks || 0,
    prevMonetized: prev.monetized,
    prevCancelled: Boolean(prev.has_cancelled_monetization),
    serverClicks: initClicks,
    serverMonetized: initialProfile.monetized,
    nextCancelled: nextHasCancelled,
    nextDisabled,
  });

  const nextCareer =
    initialProfile.is_career !== undefined
      ? Boolean(initialProfile.is_career)
      : prev.is_career;
  const nextAffiliate =
    initialProfile.is_affiliate !== undefined
      ? Boolean(initialProfile.is_affiliate)
      : prev.is_affiliate;
  const nextAffiliateRole =
    initialProfile.affiliate_role !== undefined
      ? initialProfile.affiliate_role
      : prev.affiliate_role;

  const status = computeEffectiveMonetizationStatus({
    email: initialProfile.email ?? prev.email ?? userEmail,
    monetized: nextDisabled ? "no" : rawMon,
    monetization_clicks: nextClicks,
    has_cancelled_monetization: nextHasCancelled,
    is_career: nextCareer,
    is_affiliate: nextAffiliate,
    affiliate_role: nextAffiliateRole,
  });

  const nextBalance =
    typeof initialProfile.balance !== "undefined" &&
    !isNaN(Number(initialProfile.balance))
      ? Number(initialProfile.balance)
      : prev.balance;

  const nextMutualCount =
    typeof initialProfile.mutual_count === "number"
      ? Math.max(prev.mutual_count, initialProfile.mutual_count)
      : prev.mutual_count;
  const nextMutuals = Array.isArray(initialProfile.mutuals)
    ? initialProfile.mutuals
    : prev.mutuals;

  if (
    prev.monetized === status.isMonetized &&
    Boolean(prev.has_cancelled_monetization) === status.hasCancelled &&
    Boolean(prev.monetization_disabled) === nextDisabled &&
    prev.monetization_clicks === nextClicks &&
    prev.balance === nextBalance &&
    prev.mutual_count === nextMutualCount &&
    areStringArraysEqual(prev.mutuals || [], nextMutuals || []) &&
    Boolean(prev.is_career) === Boolean(nextCareer) &&
    Boolean(prev.is_affiliate) === Boolean(nextAffiliate) &&
    (prev.affiliate_role ?? null) === (nextAffiliateRole ?? null)
  ) {
    return prev;
  }

  return {
    ...prev,
    email: initialProfile.email ?? prev.email ?? userEmail,
    balance: nextBalance,
    monetization_clicks: nextClicks,
    mutual_count: nextMutualCount,
    mutuals: nextMutuals,
    monetized: status.isMonetized,
    has_cancelled_monetization: status.hasCancelled,
    monetization_disabled: nextDisabled,
    is_career: Boolean(nextCareer),
    is_affiliate: Boolean(nextAffiliate),
    affiliate_role: nextAffiliateRole ?? null,
    suspended_until: initialProfile.suspended_until ?? prev.suspended_until ?? null,
    cooldown_until: initialProfile.cooldown_until ?? prev.cooldown_until ?? null,
    cooldown_type: initialProfile.cooldown_type ?? prev.cooldown_type ?? null,
  };
}

export function mergeFetchedProfileIntoState(
  prev: ViewerProfileState | null,
  userEmail: string,
  data: Record<string, any>
): ViewerProfileState {
  const currentClicks = prev?.monetization_clicks ?? 0;
  const currentBalance = prev?.balance ?? 0;
  const currentMutualCount = prev?.mutual_count ?? 0;
  const nextHasCancelled = isCancelledMonetizationFlag(data.has_cancelled_monetization);
  const nextDisabled =
    Boolean(data.monetization_disabled || data.monetizationDisabled) ||
    isExplicitlyDisabledMonetized(data.monetized);
  const serverClicks =
    typeof data.monetization_clicks !== "undefined" && !isNaN(Number(data.monetization_clicks))
      ? Number(data.monetization_clicks)
      : null;
  const clicks = resolveNextClicks({
    prevClicks: currentClicks,
    prevMonetized: Boolean(prev?.monetized),
    prevCancelled: Boolean(prev?.has_cancelled_monetization),
    serverClicks,
    serverMonetized: data.monetized,
    nextCancelled: nextHasCancelled,
    nextDisabled,
  });
  const balance =
    typeof data.balance !== "undefined" && !isNaN(Number(data.balance))
      ? Math.max(currentBalance, Number(data.balance))
      : currentBalance;
  const mutualCount = Math.max(currentMutualCount, Number(data.mutual_count) || 0);
  const nextCareer = data.is_career !== undefined ? Boolean(data.is_career) : prev?.is_career;
  const nextAffiliate =
    data.is_affiliate !== undefined ? Boolean(data.is_affiliate) : prev?.is_affiliate;
  const nextAffiliateRole =
    data.affiliate_role !== undefined ? data.affiliate_role : prev?.affiliate_role;
  const status = computeEffectiveMonetizationStatus({
    email: data.email ?? prev?.email ?? userEmail,
    monetized: nextDisabled ? "no" : data.monetized,
    monetization_clicks: clicks,
    has_cancelled_monetization: nextHasCancelled,
    is_career: nextCareer,
    is_affiliate: nextAffiliate,
    affiliate_role: nextAffiliateRole,
  });

  return {
    email: data.email ?? prev?.email ?? userEmail,
    balance,
    monetization_clicks: clicks,
    mutual_count: mutualCount,
    mutuals: Array.isArray(data.mutuals) ? data.mutuals : prev?.mutuals || [],
    monetized: status.isMonetized,
    has_cancelled_monetization: status.hasCancelled,
    monetization_disabled: nextDisabled,
    is_career: Boolean(nextCareer),
    is_affiliate: Boolean(nextAffiliate),
    affiliate_role: nextAffiliateRole ?? null,
    suspended_until: data.suspended_until || null,
    cooldown_until: data.cooldown_until || null,
    cooldown_type: data.cooldown_type || null,
    interest: data.interest || null,
    country: data.country || prev?.country || null,
  };
}

export function applyRealtimeUserRowUpdate(
  prev: ViewerProfileState | null,
  userEmail: string,
  newRow: UserDatabaseRow
): ViewerProfileState | null {
  if (!prev) return prev;
  const newBalance = Number(newRow.balance);
  const newClicks = Number(newRow.monetization_clicks);
  const newMutualCount = Number(newRow.mutual_count);
  const prevBalance = prev.balance;
  const updatedBalance = !isNaN(newBalance) ? newBalance : prevBalance;
  const nextHasCancelled =
    newRow.has_cancelled_monetization !== undefined
      ? isCancelledMonetizationFlag(newRow.has_cancelled_monetization)
      : Boolean(prev.has_cancelled_monetization);
  const rawMon =
    newRow.monetized !== undefined
      ? newRow.monetized
      : prev.monetization_disabled
      ? "no"
      : prev.monetized;
  const nextDisabled = isExplicitlyDisabledMonetized(rawMon);
  const updatedClicks = resolveNextClicks({
    prevClicks: prev.monetization_clicks,
    prevMonetized: prev.monetized,
    prevCancelled: Boolean(prev.has_cancelled_monetization),
    serverClicks: !isNaN(newClicks) ? newClicks : null,
    serverMonetized: newRow.monetized,
    nextCancelled: nextHasCancelled,
    nextDisabled,
  });
  const updatedMutualCount = !isNaN(newMutualCount)
    ? Math.max(prev.mutual_count, newMutualCount)
    : prev.mutual_count;
  const nextCareer = newRow.is_career !== undefined ? Boolean(newRow.is_career) : prev.is_career;
  const nextAffiliate =
    newRow.is_affiliate !== undefined ? Boolean(newRow.is_affiliate) : prev.is_affiliate;
  const nextAffiliateRole =
    newRow.affiliate_role !== undefined ? newRow.affiliate_role : prev.affiliate_role;
  const status = computeEffectiveMonetizationStatus({
    email: newRow.email ?? prev.email ?? userEmail,
    monetized: nextDisabled ? "no" : rawMon,
    monetization_clicks: updatedClicks,
    has_cancelled_monetization: nextHasCancelled,
    is_career: nextCareer,
    is_affiliate: nextAffiliate,
    affiliate_role: nextAffiliateRole,
  });

  return {
    ...prev,
    email: newRow.email ?? prev.email ?? userEmail,
    balance: updatedBalance,
    monetization_clicks: updatedClicks,
    mutual_count: updatedMutualCount,
    mutuals: Array.isArray(newRow.mutuals) ? newRow.mutuals : prev.mutuals,
    monetized: status.isMonetized,
    has_cancelled_monetization: status.hasCancelled,
    monetization_disabled: nextDisabled,
    is_career: Boolean(nextCareer),
    is_affiliate: Boolean(nextAffiliate),
    affiliate_role: nextAffiliateRole ?? null,
    suspended_until:
      newRow.suspended_until !== undefined ? newRow.suspended_until : prev.suspended_until,
    cooldown_until:
      newRow.cooldown_until !== undefined ? newRow.cooldown_until : prev.cooldown_until,
    cooldown_type:
      newRow.cooldown_type !== undefined ? newRow.cooldown_type : prev.cooldown_type,
  };
}

export function applyLocalBalanceSyncToState(
  prev: ViewerProfileState | null,
  userEmail: string,
  newBalance: number,
  clicks?: number
): ViewerProfileState | null {
  if (!prev) return null;
  const isCancelled = Boolean(prev.has_cancelled_monetization);
  const isDisabled =
    Boolean(prev.monetization_disabled) || isExplicitlyDisabledMonetized(prev.monetized);
  const nextClicks =
    typeof clicks === "number" && Number.isFinite(clicks)
      ? isCancelled || isDisabled
        ? Math.max(0, clicks)
        : Math.max(prev.monetization_clicks, clicks)
      : prev.monetization_clicks;
  const status = computeEffectiveMonetizationStatus({
    email: prev.email ?? userEmail,
    monetized: isDisabled ? "no" : prev.monetized,
    monetization_clicks: nextClicks,
    has_cancelled_monetization: isCancelled,
    is_career: prev.is_career,
    is_affiliate: prev.is_affiliate,
    affiliate_role: prev.affiliate_role,
  });
  return {
    ...prev,
    balance: newBalance,
    monetization_clicks: nextClicks,
    monetized: status.isMonetized,
  };
}

export function applyMonetizationStatusChangedToState(
  prev: ViewerProfileState | null,
  userEmail: string,
  detail: MonetizationStatusChangedEventDetail
): ViewerProfileState | null {
  if (!prev) return null;
  const nextHasCancelled =
    detail.hasCancelled !== undefined
      ? isCancelledMonetizationFlag(detail.hasCancelled)
      : Boolean(prev.has_cancelled_monetization);
  const rawMon =
    detail.monetized !== undefined
      ? detail.monetized
      : prev.monetization_disabled
      ? "no"
      : typeof detail.isMonetized === "boolean"
      ? detail.isMonetized
      : prev.monetized;
  const nextDisabled =
    Boolean(
      (detail.monetizationDisabled ?? detail.monetization_disabled) === true
    ) || isExplicitlyDisabledMonetized(rawMon);
  const nextClicks =
    typeof detail.clicksCount === "number" && Number.isFinite(detail.clicksCount)
      ? Math.max(0, detail.clicksCount)
      : prev.monetization_clicks;
  const status = computeEffectiveMonetizationStatus({
    email: prev.email ?? userEmail,
    monetized: nextDisabled ? "no" : rawMon,
    monetization_clicks: nextClicks,
    has_cancelled_monetization: nextHasCancelled,
    is_career: prev.is_career,
    is_affiliate: prev.is_affiliate,
    affiliate_role: prev.affiliate_role,
  });
  const resolvedMonetized =
    nextHasCancelled || nextDisabled
      ? false
      : typeof detail.isMonetized === "boolean"
      ? detail.isMonetized || status.isExempt
      : status.isMonetized;

  return {
    ...prev,
    has_cancelled_monetization: nextHasCancelled,
    monetization_disabled: nextDisabled,
    monetization_clicks: nextClicks,
    monetized: resolvedMonetized,
  };
}

export function applyIncrementClicksToState(
  prev: ViewerProfileState | null,
  userEmail: string,
  delta: number
): ViewerProfileState | null {
  if (!prev) return null;
  const nextClicks = Math.max(0, (prev.monetization_clicks || 0) + delta);
  const isDisabled =
    Boolean(prev.monetization_disabled) || isExplicitlyDisabledMonetized(prev.monetized);
  const status = computeEffectiveMonetizationStatus({
    email: prev.email ?? userEmail,
    monetized: isDisabled ? "no" : prev.monetized,
    monetization_clicks: nextClicks,
    has_cancelled_monetization: prev.has_cancelled_monetization,
    is_career: prev.is_career,
    is_affiliate: prev.is_affiliate,
    affiliate_role: prev.affiliate_role,
  });
  return {
    ...prev,
    monetization_clicks: nextClicks,
    monetized: status.isMonetized,
  };
}
