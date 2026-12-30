import type { BroadeningStage, CampaignBroadeningPlan, TargetableAd } from "./types";
import { normalizeDeliveryControl } from "@/lib/ads/deliveryControl";

/**
 * Determines whether a campaign is an unpaid / platform post rather than a paid
 * impression-budgeted campaign eligible for Rollover Mode.
 */
export function isUnpaidPlatformCampaign(ad: TargetableAd): boolean {
  const hasExplicitZeroCpi =
    ad.cost_per_impression !== undefined &&
    ad.cost_per_impression !== null &&
    Number(ad.cost_per_impression) <= 0;
  const hasExplicitZeroImps =
    ad.impressions !== undefined &&
    ad.impressions !== null &&
    Number(ad.impressions) <= 0;
  const isUnpaidAdmin = Boolean(ad.is_admin_post) && Number(ad.cost_per_impression || 0) <= 0;

  return Boolean(isUnpaidAdmin || hasExplicitZeroCpi || hasExplicitZeroImps);
}

/**
 * Computes progressive broadening and rollover schedule plan for a campaign.
 * Paid campaigns enter Stage 2 Rollover Mode when endMs passes with remaining
 * impressions; unpaid platform posts never enter rollover and expire at endMs.
 */
export function computeCampaignBroadeningPlan(
  ad: TargetableAd,
  nowMs: number = Date.now()
): CampaignBroadeningPlan {
  const scheduledStartMs = ad.scheduled_start_at ? new Date(ad.scheduled_start_at).getTime() : NaN;
  const scheduledEndMs = ad.scheduled_end_at ? new Date(ad.scheduled_end_at).getTime() : NaN;
  const approvedMs = ad.approved_at ? new Date(ad.approved_at).getTime() : NaN;
  const createdMs = ad.created_at ? new Date(ad.created_at).getTime() : NaN;

  const baseLaunchMs =
    !isNaN(approvedMs) && approvedMs > 0
      ? approvedMs
      : !isNaN(createdMs) && createdMs > 0
      ? createdMs
      : nowMs;

  const startMs =
    !isNaN(scheduledStartMs) && scheduledStartMs > 0
      ? Math.max(baseLaunchMs, scheduledStartMs)
      : baseLaunchMs;
  const isScheduledFuture = !isNaN(scheduledStartMs) && scheduledStartMs > nowMs;

  const isAdCreditCampaign =
    ad.is_ad_credit_campaign === true || ad.unmonetized_only === true;
  const isPlatformPost = !isAdCreditCampaign && isUnpaidPlatformCampaign(ad);
  const campaignDays = Math.max(1, Math.min(365, Number(ad.campaign_days) || 1));
  const computedEndMs = startMs + campaignDays * 86_400_000;
  const endMs =
    !isNaN(scheduledEndMs) && scheduledEndMs > startMs ? scheduledEndMs : computedEndMs;

  const durationMs = Math.max(3600_000, endMs - startMs);
  const elapsedMs = isScheduledFuture ? 0 : Math.max(0, nowMs - startMs);
  const durationRatio = durationMs > 0 ? elapsedMs / durationMs : 0;

  const rawImpressions = Number(ad.impressions);
  const targetImpressions = isPlatformPost
    ? Math.max(0, Number.isFinite(rawImpressions) ? rawImpressions : 0)
    : Math.max(1, Number.isFinite(rawImpressions) && rawImpressions > 0 ? rawImpressions : 1000);

  const deliveredImpressions = Math.max(
    0,
    Math.max(Number(ad.impression_count) || 0, Number(ad.view_count) || 0)
  );
  const impressionRatio =
    isPlatformPost || targetImpressions <= 0
      ? 1
      : Math.min(1, deliveredImpressions / targetImpressions);
  const remainingRatio = isPlatformPost ? 0 : Math.max(0, 1 - impressionRatio);

  const baseUserCap = Math.max(1, Math.min(5_000_000, Number(ad.user_frequency_cap) || 1));
  const control = normalizeDeliveryControl(ad);
  const holdStrictTargeting = Boolean(
    control.configured &&
      !control.allowSmartBroadening &&
      !control.allowNewSignups &&
      !isPlatformPost &&
      durationRatio < 1.0
  );
  const remainingImpressions = isPlatformPost
    ? 0
    : Math.max(0, targetImpressions - deliveredImpressions);

  let broadeningStage: BroadeningStage = 0;
  let capExpansion = 0;

  if (!isPlatformPost && !isAdCreditCampaign && !isScheduledFuture && durationRatio >= 1.0 && remainingRatio > 0) {
    // At >=100% duration with remaining impressions and no further extension taken,
    // proceed with Stage 2 Rollover per platform broadening policy.
    broadeningStage = 2;
    if (impressionRatio < 0.5) capExpansion = 2;
    else if (impressionRatio < 0.85) capExpansion = 1;
  } else if (
    !isPlatformPost &&
    !isAdCreditCampaign &&
    !isScheduledFuture &&
    !holdStrictTargeting &&
    durationRatio >= 0.8 &&
    impressionRatio < 0.8
  ) {
    broadeningStage = 1;
    // Stage 1 keeps user_frequency_cap unchanged (zero expansion); broaden audience first.
    capExpansion = 0;
  }

  const prioritizeNewSignups = Boolean(
    !isPlatformPost &&
      !isAdCreditCampaign &&
      !isScheduledFuture &&
      remainingRatio > 0 &&
      control.allowNewSignups
  );

  // Ad-credit campaigns never enter rollover or expand frequency cap; they run for
  // their assigned days until exhausted, then expire cleanly at endMs.
  const isExpiredPlatformPost =
    (isPlatformPost || isAdCreditCampaign) && !isScheduledFuture && durationRatio >= 1.0;
  const isRollover =
    !isPlatformPost &&
    !isAdCreditCampaign &&
    !isScheduledFuture &&
    broadeningStage === 2 &&
    remainingRatio > 0;
  const effectiveUserCap = baseUserCap + capExpansion;
  const maxPossibleUserCap =
    isPlatformPost || isAdCreditCampaign ? baseUserCap : Math.min(5_000_000, baseUserCap + 2);

  const remainingDays = Math.max(
    1,
    Math.ceil((durationMs - Math.min(elapsedMs, durationMs * 0.95)) / 86_400_000)
  );
  const baseDailyCap = Math.max(1, Math.ceil(baseUserCap / campaignDays));

  const dailyUserCap =
    broadeningStage === 2
      ? Math.max(baseDailyCap + 1, Math.ceil(effectiveUserCap / Math.max(1, remainingDays)))
      : broadeningStage === 1
      ? Math.max(baseDailyCap, Math.ceil(effectiveUserCap / Math.max(1, remainingDays)))
      : baseDailyCap;

  // Unified strict spacing across Feed, SQL, Edge, and /api/earn:
  // Always equals `24h / dailyUserCap` so a retargeted ad is NEVER shown before it can be earned.
  let minSpacingMs: number;
  if (effectiveUserCap <= 1) {
    minSpacingMs = durationMs * 2;
  } else {
    const rawSpacingMs = Math.floor(86_400_000 / Math.max(1, dailyUserCap));
    minSpacingMs =
      dailyUserCap > 12
        ? Math.max(5 * 60_000, rawSpacingMs)
        : Math.max(2 * 3600_000, Math.min(86_400_000, rawSpacingMs));
  }

  const deliveryLag = Math.max(0, Math.min(1.5, durationRatio) - impressionRatio);
  const boostFactor = ad.is_boosted || Number(ad.boosted_amount || 0) > 0 ? 1.25 : 1.0;
  const stageUrgency =
    broadeningStage === 2 ? 1.45 : broadeningStage === 1 ? 1.22 : 1.0 + deliveryLag * 0.35;
  const urgencyMultiplier = Number((boostFactor * stageUrgency).toFixed(3));

  return {
    isScheduledFuture,
    isPlatformPost,
    isRollover,
    isExpiredPlatformPost,
    startMs,
    endMs,
    durationMs,
    elapsedMs,
    durationRatio,
    impressionRatio,
    remainingRatio,
    broadeningStage,
    baseUserCap,
    effectiveUserCap,
    maxPossibleUserCap,
    dailyUserCap,
    minSpacingMs,
    urgencyMultiplier,
    allowNewSignups: control.allowNewSignups,
    allowSmartBroadening: control.allowSmartBroadening,
    deliveryControlConfigured: control.configured,
    extensionDaysUsed: control.extensionDaysUsed,
    remainingExtensionDays: control.remainingExtensionDays,
    holdStrictTargeting,
    prioritizeNewSignups,
    remainingImpressions,
  };
}
