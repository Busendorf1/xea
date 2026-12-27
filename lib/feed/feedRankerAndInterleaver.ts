import { Ad } from "@/types/ads";
import {
  computeCampaignBroadeningPlan,
  rankAndFilterTargetedAds,
  ViewerTargetingProfile,
} from "@/lib/targetingEngine";
import {
  getEffectiveBidPrice,
  isBiddedAdCandidate,
  resolveAdPoolCategory,
} from "./categoryPoolKeys";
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

  // Helper: Strictly per-category 3:1 Bidded-to-Floor auction interleaver with fair
  // cross-category round-robin and lossless, case-insensitive advertiser dedup.
  // Bidded ads outrank floor ads ONLY within their own advert category.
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

  interface CategoryAuctionBucket {
    category: string;
    biddedQueue: Ad[];
    standardQueue: Ad[];
    biddedStreak: number;
    maxRelevance: number;
    maxEffectivePrice: number;
    latestCreatedAtMs: number;
  }

  const pickFromBucket = (
    bucket: CategoryAuctionBucket,
    prevOwner: string,
    requireNonPrevOwner: boolean
  ): Ad | null => {
    const preferStandard =
      bucket.standardQueue.length > 0 &&
      (bucket.biddedQueue.length === 0 || bucket.biddedStreak >= 3);

    const primary = preferStandard ? bucket.standardQueue : bucket.biddedQueue;
    const secondary = preferStandard ? bucket.biddedQueue : bucket.standardQueue;

    if (requireNonPrevOwner && prevOwner) {
      const pIdx = primary.findIndex((item) => getOwnerKey(item) !== prevOwner);
      if (pIdx >= 0) {
        const picked = primary.splice(pIdx, 1)[0];
        bucket.biddedStreak = preferStandard ? 0 : bucket.biddedStreak + 1;
        return picked;
      }
      const sIdx = secondary.findIndex((item) => getOwnerKey(item) !== prevOwner);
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

  const interleaveBiddedAndFloorByCategory = (sourceList: Ad[]): Ad[] => {
    const bucketMap = new Map<string, CategoryAuctionBucket>();

    sourceList.forEach((ad: Ad) => {
      const category = resolveAdPoolCategory(ad);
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

      const rel = Number((ad as any)._relevanceScore || 0);
      const effPrice = Math.max(0, getEffectiveBidPrice(ad));
      const createdMs = ad.created_at ? new Date(ad.created_at).getTime() || 0 : 0;
      if (rel > bucket.maxRelevance) bucket.maxRelevance = rel;
      if (effPrice > bucket.maxEffectivePrice) bucket.maxEffectivePrice = effPrice;
      if (createdMs > bucket.latestCreatedAtMs) bucket.latestCreatedAtMs = createdMs;

      if (isBiddedAdCandidate(ad)) {
        bucket.biddedQueue.push(ad);
      } else {
        bucket.standardQueue.push(ad);
      }
    });

    const buckets = Array.from(bucketMap.values());
    buckets.forEach((bucket) => {
      bucket.biddedQueue = sortTierByAuctionBid(bucket.biddedQueue);
      bucket.standardQueue = sortTierByAuctionBid(bucket.standardQueue);
    });

    // Order category rotation by targeting relevance, then category-neutral effective price
    // (so e.g. Politics ₦748 floor takes priority over Individual ₦26 bid on equal relevance).
    buckets.sort(
      (a, b) =>
        b.maxRelevance - a.maxRelevance ||
        b.maxEffectivePrice - a.maxEffectivePrice ||
        b.latestCreatedAtMs - a.latestCreatedAtMs ||
        a.category.localeCompare(b.category)
    );

    const out: Ad[] = [];
    while (true) {
      const activeBuckets = buckets.filter(
        (b) => b.biddedQueue.length > 0 || b.standardQueue.length > 0
      );
      if (activeBuckets.length === 0) break;

      if (activeBuckets.length === 1) {
        const only = activeBuckets[0];
        const prevOwner = out.length > 0 ? getOwnerKey(out[out.length - 1]) : "";
        const picked = pickFromBucket(only, prevOwner, false);
        if (picked) out.push(picked);
        continue;
      }

      // One fair slot per active category per round
      for (const bucket of activeBuckets) {
        if (bucket.biddedQueue.length === 0 && bucket.standardQueue.length === 0) continue;
        const prevOwner = out.length > 0 ? getOwnerKey(out[out.length - 1]) : "";
        let picked = pickFromBucket(bucket, prevOwner, Boolean(prevOwner));
        if (!picked) {
          // Try another active category with a different advertiser before repeating prevOwner
          const altBucket = activeBuckets.find(
            (cand) =>
              cand !== bucket &&
              (cand.biddedQueue.some((i) => getOwnerKey(i) !== prevOwner) ||
                cand.standardQueue.some((i) => getOwnerKey(i) !== prevOwner))
          );
          if (altBucket) {
            picked = pickFromBucket(altBucket, prevOwner, true);
          } else {
            picked = pickFromBucket(bucket, prevOwner, false);
          }
        }
        if (picked) out.push(picked);
      }
    }

    return out;
  };

  // Retarget-completion-first prioritization:
  // Due enrolled retargeted ads (`0 < view_count < effectiveUserCap`, past spacing & daily cap)
  // are served FIRST ahead of fresh ads so advertisers complete their full target frequency.
  // Within each tier, per-category 3:1 auction interleaving & cross-category round-robin apply.
  const orderedRetargeted = interleaveBiddedAndFloorByCategory(retargetedAdsList);
  const orderedFresh = interleaveBiddedAndFloorByCategory(freshAdsList);
  const orderedCandidateAds = [...orderedRetargeted, ...orderedFresh].map((ad) => {
    if ("_relevanceScore" in (ad as any)) {
      const cleaned = { ...(ad as any) };
      delete cleaned._relevanceScore;
      return cleaned as Ad;
    }
    return ad;
  });

  return {
    orderedCandidateAds,
    completedOrCappedAdIds,
  };
}
