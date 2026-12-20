import type { CampaignCandidate } from "./targeting.ts";

export interface CampaignBroadeningPlanEdge {
  broadeningStage: number;
  isRolloverMode: boolean;
  isScheduledFuture: boolean;
  isExpiredPlatformPost: boolean;
  isUnpaidPlatform: boolean;
  baseUserCap: number;
  effectiveUserCap: number;
  dailyUserCap: number;
  minSpacingMs: number;
  urgencyMultiplier: number;
}

export function computeCampaignBroadeningPlanEdge(
  ad: CampaignCandidate,
  nowMs = Date.now(),
): CampaignBroadeningPlanEdge {
  const target = Math.max(0, Number(ad.impressions || 0));
  const delivered = Math.max(0, Number(ad.impression_count ?? ad.seen_count ?? 0));
  const cpi = Number(ad.cost_per_impression || 0);
  const isUnpaidAdmin = Boolean(ad.is_admin_post) && cpi <= 0;
  const baseUserCap = isUnpaidAdmin
    ? 10
    : Math.max(1, Math.min(5_000_000, Number(ad.user_frequency_cap ?? ad.frequency_cap ?? 1)));

  const isUnpaidPlatform = Boolean(
    isUnpaidAdmin ||
      (ad.cost_per_impression !== undefined && ad.cost_per_impression !== null && cpi <= 0) ||
      target <= 0,
  );

  const schedStart = ad.scheduled_start_at ? new Date(ad.scheduled_start_at).getTime() : NaN;
  const approved = ad.approved_at ? new Date(ad.approved_at).getTime() : NaN;
  const created = ad.created_at ? new Date(ad.created_at).getTime() : NaN;
  const baseLaunch = !Number.isNaN(approved) && approved > 0 ? approved : created;
  const isScheduledFuture = Boolean(!Number.isNaN(schedStart) && schedStart > nowMs);
  const startMs =
    !Number.isNaN(schedStart) && schedStart > 0 && !Number.isNaN(baseLaunch) && baseLaunch > 0
      ? Math.max(baseLaunch, schedStart)
      : !Number.isNaN(baseLaunch) && baseLaunch > 0
      ? baseLaunch
      : nowMs;

  const days = Math.max(1, Math.min(90, Number(ad.campaign_days) || 1));
  const schedEnd = ad.scheduled_end_at ? new Date(ad.scheduled_end_at).getTime() : NaN;
  const endMs =
    !Number.isNaN(schedEnd) && schedEnd > startMs
      ? schedEnd
      : startMs + days * 86_400_000;

  const durationMs = Math.max(3_600_000, endMs - startMs);
  const elapsedMs = isScheduledFuture ? 0 : Math.max(0, nowMs - startMs);
  const durationRatio = durationMs > 0 ? elapsedMs / durationMs : 0;
  const impressionRatio = isUnpaidPlatform || target <= 0 ? 1 : Math.min(1, delivered / target);
  const remainingRatio = isUnpaidPlatform ? 0 : Math.max(0, 1 - impressionRatio);

  const isExpiredPlatformPost = Boolean(isUnpaidPlatform && !isScheduledFuture && durationRatio >= 1.0);

  let broadeningStage = Math.max(0, Number(ad.broadening_stage ?? ad.broadening_level ?? 0));
  let capExpansion = 0;

  if (!isUnpaidPlatform && !isScheduledFuture && !ad.is_paused && !ad.completed_at && remainingRatio > 0) {
    if (durationRatio >= 1.0 || Boolean(ad.is_rollover) || broadeningStage >= 2) {
      broadeningStage = 2;
      if (impressionRatio < 0.5) capExpansion = 2;
      else if (impressionRatio < 0.85) capExpansion = 1;
    } else if ((durationRatio >= 0.8 && impressionRatio < 0.8) || broadeningStage === 1) {
      broadeningStage = 1;
      if (impressionRatio < 0.65) capExpansion = 1;
    }
  } else if (isUnpaidPlatform) {
    broadeningStage = 0;
    capExpansion = 0;
  }

  const isRolloverMode = Boolean(!isUnpaidPlatform && !isScheduledFuture && broadeningStage >= 2 && remainingRatio > 0);
  const effectiveUserCap = baseUserCap + capExpansion;
  const remainingDays = Math.max(1, Math.ceil((durationMs - Math.min(elapsedMs, durationMs * 0.95)) / 86_400_000));
  const baseDailyCap = Math.max(1, Math.ceil(baseUserCap / days));
  const dailyUserCap =
    broadeningStage >= 2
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
        : Math.max(2 * 3_600_000, Math.min(86_400_000, rawSpacingMs));
  }

  const deliveryLag = Math.max(0, Math.min(1.5, durationRatio) - impressionRatio);
  const boostFactor = ad.is_boosted || Number(ad.boosted_amount || 0) > 0 ? 1.25 : 1.0;
  const stageUrgency =
    broadeningStage >= 2 ? 1.45 : broadeningStage === 1 ? 1.22 : 1.0 + deliveryLag * 0.35;
  const urgencyMultiplier = Number((boostFactor * stageUrgency).toFixed(3));

  return {
    broadeningStage,
    isRolloverMode,
    isScheduledFuture,
    isExpiredPlatformPost,
    isUnpaidPlatform,
    baseUserCap,
    effectiveUserCap,
    dailyUserCap,
    minSpacingMs,
    urgencyMultiplier,
  };
}

export function computeCampaignBroadeningLevel(ad: CampaignCandidate): number {
  return computeCampaignBroadeningPlanEdge(ad).broadeningStage;
}

export function rankAndSpaceAds<T extends CampaignCandidate>(ads: T[]): T[] {
  const isBiddedCandidate = (ad: CampaignCandidate): boolean => {
    const bidVal = Number(ad.bid_price ?? 0);
    const cpiVal = Number(ad.cost_per_impression ?? 0);
    return Boolean(ad.is_bidded) || (bidVal > 0 && bidVal > cpiVal);
  };

  const sorted = [...ads].sort((a, b) => {
    const biddedA = isBiddedCandidate(a) ? 1 : 0;
    const biddedB = isBiddedCandidate(b) ? 1 : 0;
    if (biddedB !== biddedA) return biddedB - biddedA;

    const bidA = Number(a.bid_price ?? a.cost_per_impression ?? 0);
    const bidB = Number(b.bid_price ?? b.cost_per_impression ?? 0);
    if (bidB !== bidA) return bidB - bidA;

    const relA = Number((a as Record<string, unknown>)._relevanceScore ?? 0);
    const relB = Number((b as Record<string, unknown>)._relevanceScore ?? 0);
    if (relB !== relA) return relB - relA;

    const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tB - tA;
  });

  const spaced: T[] = [];
  const queue = [...sorted];
  while (queue.length > 0) {
    const lastAdv = spaced.length > 0
      ? String(spaced[spaced.length - 1].user_email || "").toLowerCase().trim()
      : "";
    const idx = queue.findIndex(
      (item) => String(item.user_email || "").toLowerCase().trim() !== lastAdv,
    );
    if (idx >= 0) {
      spaced.push(queue.splice(idx, 1)[0]);
    } else {
      spaced.push(queue.shift()!);
    }
  }
  return spaced;
}

export function interleaveBiddedAndStandardAds<T extends CampaignCandidate>(ads: T[]): T[] {
  const biddedQueue: T[] = [];
  const standardQueue: T[] = [];

  for (const ad of ads) {
    const bidVal = Number(ad.bid_price ?? 0);
    const cpiVal = Number(ad.cost_per_impression ?? 0);
    const isBiddedAd = Boolean(ad.is_bidded) || (bidVal > 0 && bidVal > cpiVal);
    if (isBiddedAd) biddedQueue.push(ad);
    else standardQueue.push(ad);
  }

  const getOwner = (ad: T): string =>
    String(ad.user_email || ad.email || "").toLowerCase().trim();

  const pickNextDeduped = (queue: T[], prevOwner: string): T => {
    if (prevOwner) {
      const altIdx = queue.findIndex((item) => getOwner(item) !== prevOwner);
      if (altIdx > 0) {
        return queue.splice(altIdx, 1)[0];
      }
    }
    return queue.shift()!;
  };

  const interleaved: T[] = [];

  while (biddedQueue.length > 0 || standardQueue.length > 0) {
    for (let k = 0; k < 3 && biddedQueue.length > 0; k++) {
      const prevOwner = interleaved.length > 0 ? getOwner(interleaved[interleaved.length - 1]) : "";
      interleaved.push(pickNextDeduped(biddedQueue, prevOwner));
    }
    if (standardQueue.length > 0) {
      const prevOwner = interleaved.length > 0 ? getOwner(interleaved[interleaved.length - 1]) : "";
      interleaved.push(pickNextDeduped(standardQueue, prevOwner));
    }
  }

  return interleaved;
}
