import type { TargetableAd, ViewerTargetingProfile } from "./types";
import { computeCampaignBroadeningPlan } from "./broadeningPlan";
import { evaluateAdTargeting } from "./matchEvaluator";
import {
  getEffectiveBidPrice,
  isBiddedAdCandidate,
  resolveAdPoolCategory,
} from "../feed/categoryPoolKeys";
import {
  WILDCARD_VALUES,
  getViewerAge,
  isUnrestrictedTarget,
  matchesAgeRange,
  normalizeGender,
  normalizeLocationToken,
  normalizeStringArray,
} from "./tokensAndGeo";

function scoreNearestAvailableMatch(ad: TargetableAd, viewer: ViewerTargetingProfile): number {
  let score = 0;

  const viewerCountryNorm = (viewer.country || "").trim().toLowerCase();
  const viewerStateNorm = viewer.state ? normalizeLocationToken(viewer.state) : "";
  const viewerCityNorm = viewer.location ? normalizeLocationToken(viewer.location) : "";

  const adCountries = normalizeStringArray(ad.country);
  if (isUnrestrictedTarget(adCountries)) {
    score += 30;
  } else if (viewerCountryNorm && adCountries.includes(viewerCountryNorm)) {
    score += 40;
  }

  const adStates = [...normalizeStringArray(ad.state), ...normalizeStringArray(ad.province)];
  if (isUnrestrictedTarget(adStates)) {
    score += 15;
  } else if (viewerStateNorm || viewerCityNorm) {
    const normAdStates = adStates.map(normalizeLocationToken).filter(Boolean);
    const viewerLocs = [viewerStateNorm, viewerCityNorm].filter(Boolean);
    if (normAdStates.some((st) => viewerLocs.some((vl) => vl === st || vl.includes(st) || st.includes(vl)))) {
      score += 25;
    }
  }

  const adGenders = normalizeStringArray(ad.gender).map(normalizeGender).filter(Boolean);
  const viewerGender = normalizeGender(viewer.gender);
  if (isUnrestrictedTarget(adGenders) || (viewerGender && adGenders.includes(viewerGender))) {
    score += 15;
  }

  const viewerAge = getViewerAge(viewer);
  if (matchesAgeRange(viewerAge, ad.age_range)) {
    score += 15;
  }

  const adEmployment = normalizeStringArray(ad.employment_status);
  const viewerEmp = [
    ...normalizeStringArray(viewer.employment),
    ...normalizeStringArray(viewer.employment_status),
  ];
  if (isUnrestrictedTarget(adEmployment) || viewerEmp.some((e) => adEmployment.includes(e))) {
    score += 10;
  }

  const viewerPersona = new Set([
    ...normalizeStringArray(viewer.interest),
    ...normalizeStringArray(viewer.industry),
    ...normalizeStringArray(viewer.behavior),
    ...normalizeStringArray(viewer.lifestyle),
    ...normalizeStringArray(viewer.personality),
  ]);
  const adPersona = [
    ...normalizeStringArray(ad.interest),
    ...normalizeStringArray(ad.industry),
    ...normalizeStringArray(ad.behavior),
    ...normalizeStringArray(ad.lifestyle),
    ...normalizeStringArray(ad.personality),
  ].filter((t) => !WILDCARD_VALUES.has(t));

  for (const tag of adPersona) {
    if (viewerPersona.has(tag)) {
      score += 20;
    }
  }

  return score;
}

/**
 * Ranks and filters candidate ads for a viewer, prioritizing `bid_price` auction weighting.
 * When `options.allowNearestFallback === false`, Pass 3 fallback is strictly disabled so
 * untargeted ads are never served on an empty candidate pool.
 */
export function rankAndFilterTargetedAds<T extends TargetableAd>(
  ads: T[],
  viewer: ViewerTargetingProfile,
  options: {
    minResults?: number;
    seenAdIds?: Set<string>;
    userViewCounts?: Map<string, number>;
    allowNearestFallback?: boolean;
  } = {}
): T[] {
  const minResults = options.minResults ?? 10;
  const seenAdIds = options.seenAdIds;
  const userViewCounts = options.userViewCounts;
  const nowMs = Date.now();
  const disableNearestFallback = options.allowNearestFallback === false;

  interface ScoredMatch<M> {
    ad: M;
    category: string;
    totalScore: number;
    relevanceScore: number;
    effectivePrice: number;
    bidPrice: number;
    createdAtMs: number;
  }

  const strictMatches: Array<ScoredMatch<T>> = [];
  const geoDemoMatches: Array<ScoredMatch<T>> = [];
  const nearestFallbackMatches: Array<ScoredMatch<T>> = [];

  for (const ad of ads) {
    if (!ad || !ad.id) continue;

    const plan = computeCampaignBroadeningPlan(ad, nowMs);
    if (plan.isScheduledFuture || plan.isExpiredPlatformPost) continue;

    if (!ad.is_admin_post && seenAdIds && seenAdIds.has(String(ad.id))) {
      const knownViews = userViewCounts?.get(String(ad.id));
      if (plan.broadeningStage === 0) continue;
      if (knownViews !== undefined) {
        if (knownViews >= plan.effectiveUserCap) continue;
      } else if (plan.effectiveUserCap <= plan.baseUserCap) {
        continue;
      }
    }

    const strictEval = evaluateAdTargeting(ad, viewer, {
      allowRolloverPsychographics: false,
      broadeningStage: 0,
    });
    const category = resolveAdPoolCategory(ad);
    const isBiddedAd = isBiddedAdCandidate(ad);
    const bidPrice = getEffectiveBidPrice(ad);
    const effectivePrice = Math.max(0, bidPrice);
    // Per-category bid bonus: strictly separates bidded ads from floor ads WITHIN the same
    // category bucket. Cross-category ordering below compares raw relevance & effectivePrice
    // so a bidded Individual ad (₦26) can NEVER outrank an unbidded Politics floor ad (₦748).
    const bidBonus = isBiddedAd
      ? (150 + effectivePrice) * plan.urgencyMultiplier
      : Math.min(100, effectivePrice * 0.1) * plan.urgencyMultiplier;
    const createdAtMs = ad.created_at ? new Date(ad.created_at).getTime() || 0 : 0;

    if (strictEval.matches && strictEval.isStrictMatch) {
      strictMatches.push({
        ad,
        category,
        totalScore: strictEval.relevanceScore * 2 * plan.urgencyMultiplier + bidBonus,
        relevanceScore: strictEval.relevanceScore * 2 * plan.urgencyMultiplier,
        effectivePrice,
        bidPrice,
        createdAtMs,
      });
      continue;
    }

    if (
      strictEval.reason === "paused" ||
      strictEval.reason === "completed" ||
      strictEval.reason === "impressions_exhausted" ||
      strictEval.reason === "own_ad" ||
      strictEval.reason === "scheduled_future"
    ) {
      continue;
    }

    if (plan.broadeningStage >= 1) {
      const broadenedEval = evaluateAdTargeting(ad, viewer, {
        allowRolloverPsychographics: true,
        broadeningStage: plan.broadeningStage,
      });
      if (broadenedEval.matches) {
        const nearestScore = scoreNearestAvailableMatch(ad, viewer);
        const combinedRelevance = Math.max(broadenedEval.relevanceScore, nearestScore);
        strictMatches.push({
          ad,
          category,
          totalScore: combinedRelevance * 1.35 * plan.urgencyMultiplier + bidBonus * 0.85,
          relevanceScore: combinedRelevance * 1.35 * plan.urgencyMultiplier,
          effectivePrice,
          bidPrice,
          createdAtMs,
        });
        continue;
      }
    }

    // Stage 0 campaigns strictly preserve paid psychographic targeting — relaxation only begins
    // once a campaign enters broadeningStage >= 1 (handled directly in broadenedEval above).

    if (!disableNearestFallback) {
      const nearestScore = scoreNearestAvailableMatch(ad, viewer);
      nearestFallbackMatches.push({
        ad,
        category,
        totalScore:
          plan.broadeningStage === 2 || plan.durationRatio >= 1.0
            ? (nearestScore + bidBonus * 0.35) * plan.urgencyMultiplier
            : nearestScore + bidBonus * 0.25,
        relevanceScore: nearestScore * plan.urgencyMultiplier,
        effectivePrice,
        bidPrice,
        createdAtMs,
      });
    }
  }

  const sortByScoreThenBid = (a: ScoredMatch<T>, b: ScoredMatch<T>) =>
    b.totalScore - a.totalScore || b.bidPrice - a.bidPrice || b.createdAtMs - a.createdAtMs;

  const orderByCategoryRoundRobin = (items: Array<ScoredMatch<T>>): T[] => {
    const byCategory = new Map<string, Array<ScoredMatch<T>>>();
    for (const item of items) {
      const arr = byCategory.get(item.category);
      if (arr) arr.push(item);
      else byCategory.set(item.category, [item]);
    }
    const buckets = Array.from(byCategory.entries()).map(([category, list]) => {
      list.sort(sortByScoreThenBid);
      const maxRelevance = Math.max(...list.map((i) => i.relevanceScore));
      const maxEffectivePrice = Math.max(...list.map((i) => i.effectivePrice));
      const latestCreatedAtMs = Math.max(...list.map((i) => i.createdAtMs));
      return { category, list, maxRelevance, maxEffectivePrice, latestCreatedAtMs };
    });
    buckets.sort(
      (a, b) =>
        b.maxRelevance - a.maxRelevance ||
        b.maxEffectivePrice - a.maxEffectivePrice ||
        b.latestCreatedAtMs - a.latestCreatedAtMs ||
        a.category.localeCompare(b.category)
    );
    const out: T[] = [];
    let cursor = 0;
    while (buckets.some((b) => b.list.length > 0)) {
      const bucket = buckets[cursor % buckets.length];
      cursor++;
      if (bucket.list.length > 0) {
        const picked = bucket.list.shift()!;
        out.push({ ...picked.ad, _relevanceScore: picked.relevanceScore } as T);
      }
    }
    return out;
  };

  if (strictMatches.length >= minResults) {
    return spaceFeedAdsByAdvertiser(orderByCategoryRoundRobin(strictMatches));
  }

  const geoDemoMatchByAd = new Map<T, ScoredMatch<T>>(geoDemoMatches.map((m) => [m.ad, m]));
  const combinedMatches: Array<ScoredMatch<T>> = [
    ...strictMatches,
    ...orderByCategoryRoundRobin(geoDemoMatches)
      .slice(0, minResults - strictMatches.length)
      .map((ad) => geoDemoMatchByAd.get((ad as any)) || geoDemoMatches.find((m) => m.ad.id === ad.id)!)
      .filter(Boolean),
  ];

  if (
    !disableNearestFallback &&
    (options.allowNearestFallback || combinedMatches.length === 0) &&
    combinedMatches.length < minResults &&
    nearestFallbackMatches.length > 0
  ) {
    const extraAds = orderByCategoryRoundRobin(nearestFallbackMatches).slice(
      0,
      minResults - combinedMatches.length
    );
    combinedMatches.push(
      ...extraAds
        .map((ad) => nearestFallbackMatches.find((m) => m.ad.id === ad.id)!)
        .filter(Boolean)
    );
  }

  return spaceFeedAdsByAdvertiser(orderByCategoryRoundRobin(combinedMatches));
}

export function spaceFeedAdsByAdvertiser<T extends TargetableAd>(ads: T[], minGap = 2): T[] {
  if (ads.length <= 2) return ads;
  const remaining = [...ads];
  const spaced: T[] = [];

  while (remaining.length > 0) {
    const recentOwners = new Set(
      spaced
        .slice(-minGap)
        .map((a) => (a.user_email || a.email || "").toLowerCase().trim())
        .filter(Boolean)
    );

    let pickIdx = remaining.findIndex((candidate) => {
      const owner = (candidate.user_email || candidate.email || "").toLowerCase().trim();
      return !owner || !recentOwners.has(owner);
    });

    if (pickIdx === -1) {
      pickIdx = 0;
    }

    spaced.push(remaining.splice(pickIdx, 1)[0]);
  }

  return spaced;
}
