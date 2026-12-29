export const MAX_AD_EXTENSION_STEP_DAYS = 3;
export const MAX_AD_TOTAL_EXTENSION_DAYS = 30;
export const NEW_SIGNUP_WINDOW_DAYS = 14;
export const NEW_SIGNUP_WINDOW_MS = NEW_SIGNUP_WINDOW_DAYS * 86_400_000;
export const MIN_NEW_SIGNUP_SUPPLY_THRESHOLD = 1;
export const NEW_SIGNUP_SUPPLY_CACHE_CAP = 500;

export interface AdDeliveryControlStateEdge {
  extensionDaysUsed: number;
  remainingExtensionDays: number;
  allowNewSignups: boolean;
  allowSmartBroadening: boolean;
  configured: boolean;
  updatedAt: string | null;
}

const DAY_MS = 86_400_000;

export function isNewSignupViewerEdge(
  createdAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
  windowMs: number = NEW_SIGNUP_WINDOW_MS,
): boolean {
  if (!createdAt) return false;
  const createdMs =
    createdAt instanceof Date ? createdAt.getTime() : new Date(String(createdAt)).getTime();
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  const ageMs = nowMs - createdMs;
  return ageMs >= -60_000 && ageMs <= windowMs;
}

export function normalizeDeliveryControlEdge(
  ad: Record<string, unknown> | null | undefined,
): AdDeliveryControlStateEdge {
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

export function computeExtendedScheduleEdge(
  ad: Record<string, unknown>,
  extendDays: number,
  nowMs: number = Date.now(),
): {
  startMs: number;
  currentEndMs: number;
  nextEndMs: number;
  nextCampaignDays: number;
  durationRatioAfter: number;
} {
  const scheduledStartMs = ad.scheduled_start_at ? new Date(String(ad.scheduled_start_at)).getTime() : NaN;
  const scheduledEndMs = ad.scheduled_end_at ? new Date(String(ad.scheduled_end_at)).getTime() : NaN;
  const approvedMs = ad.approved_at ? new Date(String(ad.approved_at)).getTime() : NaN;
  const createdMs = ad.created_at ? new Date(String(ad.created_at)).getTime() : NaN;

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

export function hasSufficientNewSignupSupplyEdge(params: {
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
  const minimumUsefulPool = Math.min(
    NEW_SIGNUP_SUPPLY_CACHE_CAP,
    Math.max(1, Math.ceil(usersNeeded * 0.25)),
  );
  return count >= minimumUsefulPool;
}

export function isMissingDeliveryControlColumnErrorEdge(err: unknown): boolean {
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
