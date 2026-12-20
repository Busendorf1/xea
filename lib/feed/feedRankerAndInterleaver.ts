import { Ad } from "@/types/ads";
import {
  computeCampaignBroadeningPlan,
  rankAndFilterTargetedAds,
  ViewerTargetingProfile,
} from "@/lib/targetingEngine";
import { getEffectiveBidPrice } from "./poolLoader";
import { evaluateFreshCohortEnrollment } from "@/lib/ads/retargetCohort";

export interface UserImpressionInfo {
  view_count: number;
  today_view_count: number;
  last_viewed_at: string | null;
}

export interface BuildFeedCandidatesParams {
  rawAds: any[];
  viewerProfile: ViewerTargetingProfile;
  emailKey: string;
  isViewerAdmin: boolean;
  seenAdIdsSet: Set<string>;
  blockedAdIdsSet: Set<string>;
  blockedAdvertisersSet: Set<string>;
  userImpressionMap: Map<string, UserImpressionInfo>;
  todayPacingMap: Record<string, string>;
  todayDate: string;
  nowMs: number;
  reservedSlotsByAdId?: Record<string, number>;
}

export function buildOrderedCandidateFeed(params: BuildFeedCandidatesParams): {
  orderedCandidateAds: Ad[];
  completedOrCappedAdIds: string[];
} {
  const {
    rawAds,
    viewerProfile,
    emailKey,
    isViewerAdmin: _isViewerAdmin,
    seenAdIdsSet,
    blockedAdIdsSet,
    blockedAdvertisersSet,
    userImpressionMap,
    todayPacingMap,
    todayDate,
    nowMs,
    reservedSlotsByAdId,
  } = params;

  const userViewCounts = new Map<string, number>();
  userImpressionMap.forEach((info, id) => {
    userViewCounts.set(id, Number(info?.view_count || 0));
  });

  // Enforce strict demographic/geo/psychographic targeting WITHOUT unconditional Pass 3 fallback bypass
  const ads = rankAndFilterTargetedAds(rawAds, { ...viewerProfile, email: emailKey }, {
    minResults: 15,
    seenAdIds: seenAdIdsSet,
    userViewCounts,
    allowNearestFallback: false,
  });

  const freshAdsList: Ad[] = [];
  const retargetedAdsList: Ad[] = [];
  const seenCandidateIds = new Set<string>();
  const completedOrCappedAdIds: string[] = [];

  (ads || []).forEach((ad: any) => {
    if (!ad || !ad.id || seenCandidateIds.has(ad.id)) return;
    if (ad.completed_at || ad.is_paused === true) return;
    if (blockedAdIdsSet.has(ad.id)) return;
    if (ad.user_email && blockedAdvertisersSet.has(ad.user_email.toLowerCase())) return;

    const impressionsTarget = Number(ad.impressions || 0);
    const impressionCount = Number(ad.impression_count ?? ad.view_count ?? 0);
    if (impressionsTarget > 0 && impressionCount >= impressionsTarget) return;

    const plan = computeCampaignBroadeningPlan(ad, nowMs);
    if (plan.isScheduledFuture || plan.isExpiredPlatformPost) return;

    const isMutualTargetViewer =
      Array.isArray(ad.mutual_targets) &&
      ad.mutual_targets.some(
        (entry: unknown) => String(entry ?? "").toLowerCase().trim() === emailKey
      );

    const dailyCap = Number(ad.daily_impression_cap || 0);
    if (!isMutualTargetViewer && dailyCap > 0 && ad.last_reset_date === todayDate) {
      const effectiveDailyCap = dailyCap + Math.max(0, Number(ad.rollover_balance || 0));
      if (Number(ad.daily_impression_count || 0) >= effectiveDailyCap) return;
    }

    const imp = userImpressionMap.get(ad.id);
    const isToday = imp?.last_viewed_at && imp.last_viewed_at.slice(0, 10) === todayDate;
    const viewsToday = Math.max(
      Number(todayPacingMap[ad.id] || 0),
      isToday ? imp?.today_view_count || 0 : 0
    );
    const rawTotalViews = imp
      ? imp.view_count || 0
      : seenAdIdsSet.has(ad.id)
      ? plan.baseUserCap
      : 0;
    const totalViews = Math.max(rawTotalViews, viewsToday);

    const explicitAdminCap =
      ad.is_admin_post && Number(ad.user_frequency_cap) > 0
        ? Math.max(1, Math.floor(Number(ad.user_frequency_cap)))
        : null;

    if (isMutualTargetViewer && totalViews >= 1) {
      completedOrCappedAdIds.push(ad.id);
      return;
    }

    if (!isMutualTargetViewer && !ad.is_admin_post && totalViews >= plan.effectiveUserCap) {
      // Only add to long-lived seen:ads Redis set once user reaches maximum possible rollover cap
      if (totalViews >= plan.maxPossibleUserCap) {
        completedOrCappedAdIds.push(ad.id);
      }
      return;
    }
    if (explicitAdminCap !== null && totalViews >= explicitAdminCap) {
      completedOrCappedAdIds.push(ad.id);
      return;
    }

    if (totalViews > 0) {
      if (!ad.is_admin_post && viewsToday >= plan.dailyUserCap) return;
      if (imp?.last_viewed_at) {
        const lastViewedMs = new Date(imp.last_viewed_at).getTime();
        if (!isNaN(lastViewedMs) && nowMs - lastViewedMs < plan.minSpacingMs) return;
      }
    } else if (!isMutualTargetViewer && !ad.is_admin_post && plan.effectiveUserCap > 1) {
      // Cohort lock-in: block fresh enrollment when remaining budget is reserved for enrolled viewers
      const reservedSlots = Number(reservedSlotsByAdId?.[ad.id] ?? (ad as any).reserved_slots ?? 0);
      if (reservedSlots > 0 || (impressionsTarget > 0 && impressionsTarget - impressionCount < plan.effectiveUserCap)) {
        const cohortCheck = evaluateFreshCohortEnrollment({
          impressionsTarget,
          impressionCount,
          effectiveUserCap: plan.effectiveUserCap,
          broadeningStage: plan.broadeningStage,
          reservedSlots,
          isPlatformPost: plan.isPlatformPost,
        });
        if (!cohortCheck.allowed) return;
      }
    }

    ad.is_rollover = plan.isRollover;
    ad.broadening_stage = plan.broadeningStage;

    seenCandidateIds.add(ad.id);
    if (totalViews > 0) {
      retargetedAdsList.push(ad);
    } else {
      freshAdsList.push(ad);
    }
  });

  // Helper: 3:1 Bidded-to-Floor auction interleaver with lossless, case-insensitive advertiser dedup
  const getOwnerKey = (ad: Ad): string =>
    String((ad as any).user_email || (ad as any).email || "").toLowerCase().trim();

  const pickNextDeduped = (queue: Ad[], prevOwner: string): Ad => {
    if (prevOwner) {
      const altIdx = queue.findIndex((item) => getOwnerKey(item) !== prevOwner);
      if (altIdx > 0) {
        return queue.splice(altIdx, 1)[0];
      }
    }
    return queue.shift()!;
  };

  const sortTierByAuctionBid = (list: Ad[]): Ad[] =>
    [...list].sort((a, b) => {
      const bidDiff = getEffectiveBidPrice(b) - getEffectiveBidPrice(a);
      if (bidDiff !== 0) return bidDiff;
      const relDiff = Number((b as any)._relevanceScore || 0) - Number((a as any)._relevanceScore || 0);
      if (relDiff !== 0) return relDiff;
      const tA = a.created_at ? new Date(a.created_at).getTime() || 0 : 0;
      const tB = b.created_at ? new Date(b.created_at).getTime() || 0 : 0;
      return tB - tA;
    });

  const interleaveBiddedAndFloor = (sourceList: Ad[]): Ad[] => {
    const biddedTier: Ad[] = [];
    const standardTier: Ad[] = [];

    sourceList.forEach((ad: Ad) => {
      const isBiddedAd =
        Boolean((ad as any).is_bidded) ||
        (Number((ad as any).bid_price || 0) > Number(ad.cost_per_impression || 0));
      if (isBiddedAd) {
        biddedTier.push(ad);
      } else {
        standardTier.push(ad);
      }
    });

    const biddedQueue = sortTierByAuctionBid(biddedTier);
    const standardQueue = sortTierByAuctionBid(standardTier);

    const out: Ad[] = [];

    while (biddedQueue.length > 0 || standardQueue.length > 0) {
      for (let k = 0; k < 3 && biddedQueue.length > 0; k++) {
        const prevOwner = out.length > 0 ? getOwnerKey(out[out.length - 1]) : "";
        out.push(pickNextDeduped(biddedQueue, prevOwner));
      }
      if (standardQueue.length > 0) {
        const prevOwner = out.length > 0 ? getOwnerKey(out[out.length - 1]) : "";
        out.push(pickNextDeduped(standardQueue, prevOwner));
      }
    }
    return out;
  };

  // Retarget-completion-first prioritization:
  // Due enrolled retargeted ads (`0 < view_count < effectiveUserCap`, past spacing & daily cap)
  // are served FIRST ahead of fresh ads so advertisers complete their full target frequency.
  // Within each tier, the 3:1 bidded-to-floor auction interleaver & advertiser dedup still apply.
  const orderedRetargeted = interleaveBiddedAndFloor(retargetedAdsList);
  const orderedFresh = interleaveBiddedAndFloor(freshAdsList);

  return {
    orderedCandidateAds: [...orderedRetargeted, ...orderedFresh],
    completedOrCappedAdIds,
  };
}
