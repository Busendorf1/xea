import { Ad } from "@/types/ads";
import {
  computeCampaignBroadeningPlan,
  rankAndFilterTargetedAds,
  ViewerTargetingProfile,
} from "@/lib/targetingEngine";
import { getEffectiveBidPrice } from "./poolLoader";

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

  // Helper: 3:1 Bidded-to-Floor auction interleaver with advertiser deduplication
  const interleaveBiddedAndFloor = (sourceList: Ad[]): Ad[] => {
    const biddedTier: Ad[] = [];
    const standardTier: Ad[] = [];

    sourceList.forEach((ad: Ad) => {
      const isBiddedAd =
        (ad as any).is_bidded ||
        ((ad as any).bid_price && Number((ad as any).bid_price) > Number(ad.cost_per_impression || 0));
      if (isBiddedAd) {
        biddedTier.push(ad);
      } else {
        standardTier.push(ad);
      }
    });

    biddedTier.sort((a, b) => getEffectiveBidPrice(b) - getEffectiveBidPrice(a));
    standardTier.sort((a, b) => getEffectiveBidPrice(b) - getEffectiveBidPrice(a));

    const out: Ad[] = [];
    let bIdx = 0;
    let sIdx = 0;

    while (bIdx < biddedTier.length || sIdx < standardTier.length) {
      for (let k = 0; k < 3 && bIdx < biddedTier.length; k++) {
        const candidate = biddedTier[bIdx++];
        if (
          out.length > 0 &&
          out[out.length - 1].user_email === candidate.user_email &&
          bIdx < biddedTier.length
        ) {
          const nextCandidate = biddedTier[bIdx];
          biddedTier[bIdx] = candidate;
          out.push(nextCandidate);
          bIdx++;
        } else {
          out.push(candidate);
        }
      }
      if (sIdx < standardTier.length) {
        out.push(standardTier[sIdx++]);
      }
    }
    return out;
  };

  // Interleave 3:1 bidded/floor WITHIN fresh and retargeted tiers FIRST, then preserve 3-fresh-to-1-retargeted spacing (M-07)
  const orderedFresh = interleaveBiddedAndFloor(freshAdsList);
  const orderedRetargeted = interleaveBiddedAndFloor(retargetedAdsList);

  const interleavedAds: Ad[] = [];
  let fIdx = 0;
  let rIdx = 0;
  let itemsSinceLastRetarget = 3;

  while (fIdx < orderedFresh.length || rIdx < orderedRetargeted.length) {
    let freshAdded = 0;
    while (freshAdded < 3 && fIdx < orderedFresh.length) {
      interleavedAds.push(orderedFresh[fIdx++]);
      itemsSinceLastRetarget++;
      freshAdded++;
    }
    if (rIdx < orderedRetargeted.length) {
      if (itemsSinceLastRetarget >= 3 || fIdx >= orderedFresh.length) {
        interleavedAds.push(orderedRetargeted[rIdx++]);
        itemsSinceLastRetarget = 0;
      }
    }
  }

  return { orderedCandidateAds: interleavedAds, completedOrCappedAdIds };
}
