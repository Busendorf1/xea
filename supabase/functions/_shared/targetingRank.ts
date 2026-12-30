import type { CampaignCandidate } from "./targeting.ts";
import { normalizeDeliveryControlEdge } from "./deliveryControl.ts";
import {
  getEffectiveBidPriceEdge,
  isBiddedAdCandidateEdge,
  resolveAdPoolCategoryEdge,
} from "./categoryPool.ts";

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
  durationMs: number;
  urgencyMultiplier: number;
  allowNewSignups?: boolean;
  allowSmartBroadening?: boolean;
  deliveryControlConfigured?: boolean;
  extensionDaysUsed?: number;
  remainingExtensionDays?: number;
  holdStrictTargeting?: boolean;
  prioritizeNewSignups?: boolean;
  remainingImpressions?: number;
}

export function computeCampaignBroadeningPlanEdge(
  ad: CampaignCandidate,
  nowMs = Date.now(),
): CampaignBroadeningPlanEdge {
  const target = Math.max(0, Number(ad.impressions || 0));
  const delivered = Math.max(0, Number(ad.impression_count ?? ad.seen_count ?? 0));
  const cpi = Number(ad.cost_per_impression || 0);
  const isUnpaidAdmin = Boolean(ad.is_admin_post) && cpi <= 0;
  const baseUserCap = Math.max(
    1,
    Math.min(5_000_000, Number(ad.user_frequency_cap ?? ad.frequency_cap ?? 1)),
  );

  const isAdCreditCampaign =
    ad.is_ad_credit_campaign === true || ad.unmonetized_only === true;
  const isUnpaidPlatform = Boolean(
    !isAdCreditCampaign &&
      (isUnpaidAdmin ||
        (ad.cost_per_impression !== undefined && ad.cost_per_impression !== null && cpi <= 0) ||
        target <= 0),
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

  const days = Math.max(1, Math.min(365, Number(ad.campaign_days) || 1));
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

  // Ad-credit campaigns never enter rollover or expand frequency cap; they expire at endMs.
  const isExpiredPlatformPost = Boolean(
    (isUnpaidPlatform || isAdCreditCampaign) && !isScheduledFuture && durationRatio >= 1.0,
  );
  const hasScheduleSignal = Boolean(
    (!Number.isNaN(schedStart) && schedStart > 0) ||
      (!Number.isNaN(schedEnd) && schedEnd > 0) ||
      (!Number.isNaN(baseLaunch) && baseLaunch > 0),
  );

  const control = normalizeDeliveryControlEdge(ad as Record<string, unknown>);
  const holdStrictTargeting = Boolean(
    control.configured &&
      !control.allowSmartBroadening &&
      !control.allowNewSignups &&
      !isUnpaidPlatform &&
      durationRatio < 1.0,
  );
  const remainingImpressions = isUnpaidPlatform ? 0 : Math.max(0, target - delivered);

  let broadeningStage = 0;
  let capExpansion = 0;

  if (!isUnpaidPlatform && !isAdCreditCampaign && !isScheduledFuture && !ad.is_paused && !ad.completed_at && remainingRatio > 0) {
    const dbStage = Math.max(0, Number(ad.broadening_stage ?? ad.broadening_level ?? 0));
    const useScheduleDerivedStage = hasScheduleSignal;
    if (
      durationRatio >= 1.0 ||
      (!useScheduleDerivedStage && (Boolean(ad.is_rollover) || dbStage >= 2))
    ) {
      broadeningStage = 2;
      if (impressionRatio < 0.5) capExpansion = 2;
      else if (impressionRatio < 0.85) capExpansion = 1;
    } else if (
      !holdStrictTargeting &&
      ((durationRatio >= 0.8 && impressionRatio < 0.8) ||
        (!useScheduleDerivedStage && dbStage === 1))
    ) {
      broadeningStage = 1;
      // Stage 1 keeps user_frequency_cap unchanged (zero expansion); broaden audience first.
      capExpansion = 0;
    }
  }

  const prioritizeNewSignups = Boolean(
    !isUnpaidPlatform &&
      !isAdCreditCampaign &&
      !isScheduledFuture &&
      remainingRatio > 0 &&
      control.allowNewSignups,
  );

  const isRolloverMode = Boolean(
    !isUnpaidPlatform &&
      !isAdCreditCampaign &&
      !isScheduledFuture &&
      broadeningStage >= 2 &&
      remainingRatio > 0,
  );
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
    durationMs,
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

export function computeCampaignBroadeningLevel(ad: CampaignCandidate): number {
  return computeCampaignBroadeningPlanEdge(ad).broadeningStage;
}

export function rankAndSpaceAds<T extends CampaignCandidate>(ads: T[]): T[] {
  const byCategory = new Map<string, T[]>();
  for (const ad of ads) {
    const cat = resolveAdPoolCategoryEdge(ad);
    const list = byCategory.get(cat);
    if (list) list.push(ad);
    else byCategory.set(cat, [ad]);
  }

  const sortWithinCategory = (list: T[]): T[] =>
    [...list].sort((a, b) => {
      const biddedA = isBiddedAdCandidateEdge(a) ? 1 : 0;
      const biddedB = isBiddedAdCandidateEdge(b) ? 1 : 0;
      if (biddedB !== biddedA) return biddedB - biddedA;

      const bidA = getEffectiveBidPriceEdge(a);
      const bidB = getEffectiveBidPriceEdge(b);
      if (bidB !== bidA) return bidB - bidA;

      const relA = Number((a as Record<string, unknown>)._relevanceScore ?? 0);
      const relB = Number((b as Record<string, unknown>)._relevanceScore ?? 0);
      if (relB !== relA) return relB - relA;

      const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tB - tA;
    });

  const buckets = Array.from(byCategory.entries()).map(([category, items]) => {
    const queue = sortWithinCategory(items);
    const maxRelevance = Math.max(
      ...items.map((a) => Number((a as Record<string, unknown>)._relevanceScore ?? 0)),
    );
    const maxEffectivePrice = Math.max(
      ...items.map((a) => Math.max(0, getEffectiveBidPriceEdge(a))),
    );
    const latestCreatedAtMs = Math.max(
      ...items.map((a) => (a.created_at ? new Date(a.created_at).getTime() || 0 : 0)),
    );
    return { category, queue, maxRelevance, maxEffectivePrice, latestCreatedAtMs };
  });

  buckets.sort(
    (a, b) =>
      b.maxRelevance - a.maxRelevance ||
      b.maxEffectivePrice - a.maxEffectivePrice ||
      b.latestCreatedAtMs - a.latestCreatedAtMs ||
      a.category.localeCompare(b.category),
  );

  const spaced: T[] = [];
  const getOwner = (ad: T): string =>
    String(ad.user_email || ad.email || "").toLowerCase().trim();

  while (buckets.some((b) => b.queue.length > 0)) {
    for (const bucket of buckets) {
      if (bucket.queue.length === 0) continue;
      const lastAdv = spaced.length > 0 ? getOwner(spaced[spaced.length - 1]) : "";
      if (lastAdv) {
        const idx = bucket.queue.findIndex((item) => getOwner(item) !== lastAdv);
        if (idx >= 0) {
          spaced.push(bucket.queue.splice(idx, 1)[0]);
          continue;
        }
        const altBucket = buckets.find(
          (cand) => cand !== bucket && cand.queue.some((item) => getOwner(item) !== lastAdv),
        );
        if (altBucket) {
          const altIdx = altBucket.queue.findIndex((item) => getOwner(item) !== lastAdv);
          spaced.push(altBucket.queue.splice(altIdx, 1)[0]);
          continue;
        }
      }
      spaced.push(bucket.queue.shift()!);
    }
  }
  return spaced;
}

/**
 * Strictly per-category 3:1 bidded-to-floor interleaver with fair cross-category
 * round-robin and lossless, case-insensitive advertiser dedup.
 * Mirrors Web `lib/feed/feedRankerAndInterleaver.ts`.
 */
export function interleaveBiddedAndStandardAds<T extends CampaignCandidate>(ads: T[]): T[] {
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

  const sortTierByAuctionBid = (list: T[]): T[] =>
    [...list].sort((a, b) => {
      const bidDiff = getEffectiveBidPriceEdge(b) - getEffectiveBidPriceEdge(a);
      if (bidDiff !== 0) return bidDiff;
      const relDiff =
        Number((b as Record<string, unknown>)._relevanceScore ?? 0) -
        Number((a as Record<string, unknown>)._relevanceScore ?? 0);
      if (relDiff !== 0) return relDiff;
      const tA = a.created_at ? new Date(a.created_at).getTime() || 0 : 0;
      const tB = b.created_at ? new Date(b.created_at).getTime() || 0 : 0;
      return tB - tA;
    });

  interface CategoryBucket {
    category: string;
    biddedQueue: T[];
    standardQueue: T[];
    biddedStreak: number;
    maxRelevance: number;
    maxEffectivePrice: number;
    latestCreatedAtMs: number;
  }

  const pickFromBucket = (
    bucket: CategoryBucket,
    prevOwner: string,
    requireNonPrevOwner: boolean,
  ): T | null => {
    const preferStandard =
      bucket.standardQueue.length > 0 &&
      (bucket.biddedQueue.length === 0 || bucket.biddedStreak >= 3);

    const primary = preferStandard ? bucket.standardQueue : bucket.biddedQueue;
    const secondary = preferStandard ? bucket.biddedQueue : bucket.standardQueue;

    if (requireNonPrevOwner && prevOwner) {
      const pIdx = primary.findIndex((item) => getOwner(item) !== prevOwner);
      if (pIdx >= 0) {
        const picked = primary.splice(pIdx, 1)[0];
        bucket.biddedStreak = preferStandard ? 0 : bucket.biddedStreak + 1;
        return picked;
      }
      const sIdx = secondary.findIndex((item) => getOwner(item) !== prevOwner);
      if (sIdx >= 0) {
        const picked = secondary.splice(sIdx, 1)[0];
        bucket.biddedStreak = preferStandard ? bucket.biddedStreak + 1 : 0;
        return picked;
      }
      return null;
    }

    if (primary.length > 0) {
      const picked = pickNextDeduped(primary, prevOwner);
      bucket.biddedStreak = preferStandard ? 0 : bucket.biddedStreak + 1;
      return picked;
    }
    if (secondary.length > 0) {
      const picked = pickNextDeduped(secondary, prevOwner);
      bucket.biddedStreak = preferStandard ? bucket.biddedStreak + 1 : 0;
      return picked;
    }
    return null;
  };

  const bucketMap = new Map<string, CategoryBucket>();

  for (const ad of ads) {
    const category = resolveAdPoolCategoryEdge(ad);
    let bucket = bucketMap.get(category);
    if (!bucket) {
      bucket = {
        category,
        biddedQueue: [],
        standardQueue: [],
        biddedStreak: 0,
        maxRelevance: 0,
        maxEffectivePrice: 0,
        latestCreatedAtMs: 0,
      };
      bucketMap.set(category, bucket);
    }
    const rel = Number((ad as Record<string, unknown>)._relevanceScore ?? 0);
    const effPrice = Math.max(0, getEffectiveBidPriceEdge(ad));
    const createdMs = ad.created_at ? new Date(ad.created_at).getTime() || 0 : 0;
    if (rel > bucket.maxRelevance) bucket.maxRelevance = rel;
    if (effPrice > bucket.maxEffectivePrice) bucket.maxEffectivePrice = effPrice;
    if (createdMs > bucket.latestCreatedAtMs) bucket.latestCreatedAtMs = createdMs;

    if (isBiddedAdCandidateEdge(ad)) bucket.biddedQueue.push(ad);
    else bucket.standardQueue.push(ad);
  }

  const buckets = Array.from(bucketMap.values());
  for (const bucket of buckets) {
    bucket.biddedQueue = sortTierByAuctionBid(bucket.biddedQueue);
    bucket.standardQueue = sortTierByAuctionBid(bucket.standardQueue);
  }

  buckets.sort(
    (a, b) =>
      b.maxRelevance - a.maxRelevance ||
      b.maxEffectivePrice - a.maxEffectivePrice ||
      b.latestCreatedAtMs - a.latestCreatedAtMs ||
      a.category.localeCompare(b.category),
  );

  const interleaved: T[] = [];
  while (true) {
    const activeBuckets = buckets.filter(
      (b) => b.biddedQueue.length > 0 || b.standardQueue.length > 0,
    );
    if (activeBuckets.length === 0) break;

    if (activeBuckets.length === 1) {
      const only = activeBuckets[0];
      const prevOwner = interleaved.length > 0 ? getOwner(interleaved[interleaved.length - 1]) : "";
      const picked = pickFromBucket(only, prevOwner, false);
      if (picked) interleaved.push(picked);
      continue;
    }

    for (const bucket of activeBuckets) {
      if (bucket.biddedQueue.length === 0 && bucket.standardQueue.length === 0) continue;
      const prevOwner = interleaved.length > 0 ? getOwner(interleaved[interleaved.length - 1]) : "";
      let picked = pickFromBucket(bucket, prevOwner, Boolean(prevOwner));
      if (!picked) {
        const altBucket = activeBuckets.find(
          (cand) =>
            cand !== bucket &&
            (cand.biddedQueue.some((i) => getOwner(i) !== prevOwner) ||
              cand.standardQueue.some((i) => getOwner(i) !== prevOwner)),
        );
        if (altBucket) {
          picked = pickFromBucket(altBucket, prevOwner, true);
        } else {
          picked = pickFromBucket(bucket, prevOwner, false);
        }
      }
      if (picked) interleaved.push(picked);
    }
  }

  return interleaved;
}
