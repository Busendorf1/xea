export const MAX_AD_EXTENSION_STEP_DAYS = 3;
export const MAX_AD_TOTAL_EXTENSION_DAYS = 30;
export const NEW_SIGNUP_WINDOW_DAYS = 14;
export const NEW_SIGNUP_WINDOW_MS = NEW_SIGNUP_WINDOW_DAYS * 86_400_000;
export const MIN_NEW_SIGNUP_SUPPLY_THRESHOLD = 1;

export const NEW_SIGNUP_SUPPLY_CACHE_CAP = 500;

export interface AdDeliveryControlState {
  extensionDaysUsed: number;
  remainingExtensionDays: number;
  allowNewSignups: boolean;
  allowSmartBroadening: boolean;
  configured: boolean;
  updatedAt: string | null;
}

export interface AdDeliveryControlInput {
  extendDays?: number | null;
  allowNewSignups?: boolean | null;
  allowSmartBroadening?: boolean | null;
  applyAll?: boolean | null;
}

export interface ValidatedDeliveryControlPlan {
  ok: true;
  appliedExtendDays: number;
  nextExtensionDaysUsed: number;
  remainingExtensionDays: number;
  nextAllowNewSignups: boolean;
  nextAllowSmartBroadening: boolean;
  nextCampaignDays: number;
  nextScheduledEndAt: string;
  durationRatioAfter: number;
  nextIsRollover: boolean;
  nextBroadeningStage: 0 | 1 | 2;
  resetRollover: boolean;
  exitedRollover: boolean;
  inRolloverExtensionRequired: boolean;
  updatedAt: string;
}

export interface RejectedDeliveryControlPlan {
  ok: false;
  code:
    | "INVALID_EXTENSION_STEP"
    | "EXTENSION_LIMIT_REACHED"
    | "CAMPAIGN_COMPLETED"
    | "PLATFORM_POST"
    | "NO_CHANGES";
  error: string;
}

export type DeliveryControlValidationResult =
  | ValidatedDeliveryControlPlan
  | RejectedDeliveryControlPlan;

const DAY_MS = 86_400_000;

export function isNewSignupViewer(
  createdAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
  windowMs: number = NEW_SIGNUP_WINDOW_MS
): boolean {
  if (!createdAt) return false;
  const createdMs =
    createdAt instanceof Date ? createdAt.getTime() : new Date(String(createdAt)).getTime();
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  const ageMs = nowMs - createdMs;
  return ageMs >= -60_000 && ageMs <= windowMs;
}

export function normalizeDeliveryControl(ad: Record<string, any> | null | undefined): AdDeliveryControlState {
  const rawUsed = Number(ad?.extension_days_used ?? 0);
  const extensionDaysUsed = Number.isFinite(rawUsed)
    ? Math.max(0, Math.min(MAX_AD_TOTAL_EXTENSION_DAYS, Math.floor(rawUsed)))
    : 0;
  const remainingExtensionDays = Math.max(0, MAX_AD_TOTAL_EXTENSION_DAYS - extensionDaysUsed);
  const allowNewSignups = Boolean(ad?.allow_new_signups);
  const allowSmartBroadening =
    ad?.allow_smart_broadening === undefined || ad?.allow_smart_broadening === null
      ? true
      : Boolean(ad.allow_smart_broadening);
  const updatedAt =
    typeof ad?.broadening_control_updated_at === "string" && ad.broadening_control_updated_at.trim()
      ? ad.broadening_control_updated_at.trim()
      : null;

  return {
    extensionDaysUsed,
    remainingExtensionDays,
    allowNewSignups,
    allowSmartBroadening,
    configured: Boolean(updatedAt),
    updatedAt,
  };
}

/**
 * Returns true when an advertiser is eligible to edit delivery control settings on this ad.
 */
export function isPaidActiveCampaignEligibleForControl(
  ad: Record<string, any> | null | undefined
): { eligible: boolean; code?: "CAMPAIGN_COMPLETED" | "PLATFORM_POST"; error?: string } {
  if (!ad) {
    return { eligible: false, code: "PLATFORM_POST", error: "Campaign not found." };
  }
  const targetImps = Math.max(0, Number(ad.impressions || 0));
  const deliveredImps = Math.max(0, Number(ad.impression_count ?? ad.seen ?? 0));
  const cpi = Number(ad.cost_per_impression || 0);
  const isPlatform =
    Boolean(ad.is_admin_post) ||
    Boolean(ad.is_ad_credit_campaign) ||
    Boolean(ad.unmonetized_only) ||
    cpi <= 0 ||
    targetImps <= 0;
  if (isPlatform) {
    return {
      eligible: false,
      code: "PLATFORM_POST",
      error: "Delivery controls apply to paid campaigns only.",
    };
  }
  if (ad.completed_at || deliveredImps >= targetImps) {
    return {
      eligible: false,
      code: "CAMPAIGN_COMPLETED",
      error: "Completed campaigns cannot be extended.",
    };
  }
  return { eligible: true };
}

export function computeExtendedSchedule(
  ad: Record<string, any>,
  extendDays: number,
  nowMs: number = Date.now()
): {
  startMs: number;
  currentEndMs: number;
  nextEndMs: number;
  nextCampaignDays: number;
  durationRatioAfter: number;
} {
  const scheduledStartMs = ad.scheduled_start_at ? new Date(ad.scheduled_start_at).getTime() : NaN;
  const scheduledEndMs = ad.scheduled_end_at ? new Date(ad.scheduled_end_at).getTime() : NaN;
  const approvedMs = ad.approved_at ? new Date(ad.approved_at).getTime() : NaN;
  const createdMs = ad.created_at ? new Date(ad.created_at).getTime() : NaN;

  const baseLaunchMs =
    Number.isFinite(approvedMs) && approvedMs > 0
      ? approvedMs
      : Number.isFinite(createdMs) && createdMs > 0
      ? createdMs
      : nowMs;

  const startMs =
    Number.isFinite(scheduledStartMs) && scheduledStartMs > 0
      ? Math.max(baseLaunchMs, scheduledStartMs)
      : baseLaunchMs;
  const isScheduledFuture = Number.isFinite(scheduledStartMs) && scheduledStartMs > nowMs;

  const curDays = Math.max(1, Math.min(365, Number(ad.campaign_days) || 1));
  const currentEndMs =
    Number.isFinite(scheduledEndMs) && scheduledEndMs > startMs
      ? scheduledEndMs
      : startMs + curDays * DAY_MS;

  const safeExtend = Math.max(0, Math.floor(extendDays));
  const nextEndMs =
    safeExtend > 0 ? Math.max(currentEndMs, nowMs) + safeExtend * DAY_MS : currentEndMs;
  const nextCampaignDays =
    safeExtend > 0
      ? Math.min(365, Math.max(curDays + safeExtend, Math.ceil((nextEndMs - startMs) / DAY_MS)))
      : curDays;

  const durationMs = Math.max(3_600_000, nextEndMs - startMs);
  const elapsedMs = isScheduledFuture ? 0 : Math.max(0, nowMs - startMs);
  const durationRatioAfter = elapsedMs / durationMs;

  return { startMs, currentEndMs, nextEndMs, nextCampaignDays, durationRatioAfter };
}

export function validateDeliveryControlInput(
  input: AdDeliveryControlInput,
  ad: Record<string, any>,
  nowMs: number = Date.now()
): DeliveryControlValidationResult {
  const eligibility = isPaidActiveCampaignEligibleForControl(ad);
  if (!eligibility.eligible) {
    return {
      ok: false,
      code: eligibility.code || "PLATFORM_POST",
      error: eligibility.error || "Delivery controls are unavailable for this campaign.",
    };
  }

  const current = normalizeDeliveryControl(ad);
  const applyAll = Boolean(input.applyAll);

  let appliedExtendDays = 0;
  let nextAllowNewSignups = current.allowNewSignups;
  let nextAllowSmartBroadening = current.allowSmartBroadening;

  if (applyAll) {
    appliedExtendDays = Math.min(MAX_AD_EXTENSION_STEP_DAYS, current.remainingExtensionDays);
    nextAllowNewSignups = true;
    nextAllowSmartBroadening = true;
  } else {
    const rawExtend =
      input.extendDays === undefined || input.extendDays === null ? 0 : Number(input.extendDays);
    if (!Number.isFinite(rawExtend) || !Number.isInteger(rawExtend)) {
      return {
        ok: false,
        code: "INVALID_EXTENSION_STEP",
        error: "Extension days must be a whole number between 0 and 3.",
      };
    }
    if (rawExtend < 0 || rawExtend > MAX_AD_EXTENSION_STEP_DAYS) {
      return {
        ok: false,
        code: "INVALID_EXTENSION_STEP",
        error: "You can only extend a campaign by 1 to 3 days at a time.",
      };
    }
    if (rawExtend > current.remainingExtensionDays) {
      return {
        ok: false,
        code: "EXTENSION_LIMIT_REACHED",
        error:
          current.remainingExtensionDays === 0
            ? `Maximum total extension of ${MAX_AD_TOTAL_EXTENSION_DAYS} days (1 month) has been reached.`
            : `Only ${current.remainingExtensionDays} extension ${
                current.remainingExtensionDays === 1 ? "day is" : "days are"
              } remaining (${MAX_AD_TOTAL_EXTENSION_DAYS}-day maximum).`,
      };
    }
    appliedExtendDays = rawExtend;

    if (typeof input.allowNewSignups === "boolean") {
      nextAllowNewSignups = input.allowNewSignups;
    }
    if (typeof input.allowSmartBroadening === "boolean") {
      nextAllowSmartBroadening = input.allowSmartBroadening;
    }
  }

  const nothingChanged =
    appliedExtendDays === 0 &&
    !applyAll &&
    (input.allowNewSignups === undefined || input.allowNewSignups === null) &&
    (input.allowSmartBroadening === undefined || input.allowSmartBroadening === null);
  if (nothingChanged) {
    return {
      ok: false,
      code: "NO_CHANGES",
      error: "Choose at least one option to update.",
    };
  }

  const nextExtensionDaysUsed = current.extensionDaysUsed + appliedExtendDays;
  const schedule = computeExtendedSchedule(ad, appliedExtendDays, nowMs);

  const prevStage: 0 | 1 | 2 =
    Number(ad.broadening_stage || 0) >= 2
      ? 2
      : Number(ad.broadening_stage || 0) === 1
      ? 1
      : 0;
  const prevIsRollover = Boolean(ad.is_rollover);
  const targetImps = Math.max(0, Number(ad.impressions || 0));
  const deliveredImps = Math.max(0, Number(ad.impression_count ?? ad.view_count ?? 0));
  const impressionRatio = targetImps > 0 ? Math.min(1, deliveredImps / targetImps) : 1;

  let nextBroadeningStage: 0 | 1 | 2 = prevStage;
  let nextIsRollover = prevIsRollover;
  let resetRollover = false;

  if (schedule.durationRatioAfter < 0.8) {
    resetRollover = prevIsRollover || prevStage > 0;
    nextBroadeningStage = 0;
    nextIsRollover = false;
  } else if (schedule.durationRatioAfter < 1.0) {
    resetRollover = prevIsRollover || prevStage >= 2;
    nextIsRollover = false;
    if ((!nextAllowSmartBroadening && !nextAllowNewSignups) || impressionRatio >= 0.8) {
      nextBroadeningStage = 0;
    } else if (nextBroadeningStage >= 2) {
      nextBroadeningStage = 1;
    }
  }

  const exitedRollover = prevIsRollover && !nextIsRollover;
  const inRolloverExtensionRequired =
    schedule.durationRatioAfter >= 1.0 &&
    appliedExtendDays === 0 &&
    (nextAllowNewSignups !== current.allowNewSignups ||
      nextAllowSmartBroadening !== current.allowSmartBroadening);

  return {
    ok: true,
    appliedExtendDays,
    nextExtensionDaysUsed,
    remainingExtensionDays: Math.max(0, MAX_AD_TOTAL_EXTENSION_DAYS - nextExtensionDaysUsed),
    nextAllowNewSignups,
    nextAllowSmartBroadening,
    nextCampaignDays: schedule.nextCampaignDays,
    nextScheduledEndAt: new Date(schedule.nextEndMs).toISOString(),
    durationRatioAfter: schedule.durationRatioAfter,
    nextIsRollover,
    nextBroadeningStage,
    resetRollover,
    exitedRollover,
    inRolloverExtensionRequired,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Determines whether recent new-signup supply is large enough to hold Stage 1
 * strictly for niche new sign-ups before falling back to smart broadening.
 * Fails open to `false` (go straight to smart broadening) when supply telemetry
 * is missing, zero, or clearly insufficient for remaining impressions.
 */
export function hasSufficientNewSignupSupply(params: {
  availableNewSignups: number | null | undefined;
  remainingImpressions: number;
  effectiveUserCap: number;
}): boolean {
  const count = Number(params.availableNewSignups);
  if (!Number.isFinite(count) || count < MIN_NEW_SIGNUP_SUPPLY_THRESHOLD) {
    return false;
  }
  const remaining = Math.max(0, Number(params.remainingImpressions || 0));
  const cap = Math.max(1, Number(params.effectiveUserCap || 1));
  if (remaining <= 0) return false;
  const usersNeeded = Math.ceil(remaining / cap);
  // Require at least 25% of needed remaining users, capped at the bounded supply
  // counter ceiling (500) rather than 10 so large campaigns don't stall on tiny pools.
  const minimumUsefulPool = Math.min(
    NEW_SIGNUP_SUPPLY_CACHE_CAP,
    Math.max(1, Math.ceil(usersNeeded * 0.25))
  );
  return count >= minimumUsefulPool;
}

export function isMissingDeliveryControlColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = String(rec.code || "").toUpperCase();
  const msg = String(rec.message || "").toLowerCase();
  return (
    (code === "42703" || code === "PGRST204" || msg.includes("does not exist") || msg.includes("could not find")) &&
    (msg.includes("extension_days_used") ||
      msg.includes("allow_new_signups") ||
      msg.includes("allow_smart_broadening") ||
      msg.includes("broadening_control_updated_at"))
  );
}
