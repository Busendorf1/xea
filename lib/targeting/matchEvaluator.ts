import type { BroadeningStage, TargetableAd, TargetingMatchResult, ViewerTargetingProfile } from "./types";
import { isViewerMonetizedAccount } from "../ads/adCredits";
import { computeCampaignBroadeningPlan } from "./broadeningPlan";
import {
  isLocationHashValue,
  matchesHashedLocationToken,
} from "../security/locationHash";
import {
  WILDCARD_VALUES,
  getViewerAge,
  isAgeTargetRestricted,
  isUnrestrictedTarget,
  matchesAgeRange,
  normalizeGender,
  normalizeLocationToken,
  normalizeStringArray,
} from "./tokensAndGeo";

export function evaluateAdTargeting(
  ad: TargetableAd,
  viewer: ViewerTargetingProfile,
  options: { allowRolloverPsychographics?: boolean; broadeningStage?: BroadeningStage } = {}
): TargetingMatchResult {
  const matchedDimensions: string[] = [];
  let relevanceScore = 0;

  if (ad.is_paused === true) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "paused" };
  }

  const isAdminPost = Boolean(ad.is_admin_post);
  if (!isAdminPost && ad.completed_at) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "completed" };
  }

  const maxImpressions = Number(ad.impressions || 0);
  const currentViews = Math.max(Number(ad.view_count || 0), Number(ad.impression_count || 0));
  if (!isAdminPost && maxImpressions > 0 && currentViews >= maxImpressions) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "impressions_exhausted" };
  }

  const plan = computeCampaignBroadeningPlan(ad);
  if (plan.isScheduledFuture) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "scheduled_future" };
  }
  if (plan.isExpiredPlatformPost) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "expired" };
  }

  const stage: BroadeningStage =
    options.broadeningStage === 2 ? 2 : options.broadeningStage === 1 ? 1 : 0;

  const viewerEmail = (viewer.email || "").toLowerCase().trim();
  const adOwnerEmail = (ad.user_email || ad.email || "").toLowerCase().trim();
  if (!isAdminPost && viewerEmail && adOwnerEmail && viewerEmail === adOwnerEmail) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "own_ad" };
  }

  // Hard invariant: Ad-credit campaigns are ALWAYS shown exclusively to unmonetized users,
  // regardless of rollover/broadening stage or mutual network targeting.
  if (
    (ad.is_ad_credit_campaign === true || ad.unmonetized_only === true) &&
    isViewerMonetizedAccount(viewer)
  ) {
    return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "unmonetized_only" };
  }

  if (viewerEmail && Array.isArray(ad.mutual_targets) && ad.mutual_targets.length > 0) {
    const isMutualTarget = ad.mutual_targets.some((t) => String(t).toLowerCase().trim() === viewerEmail);
    if (isMutualTarget) {
      return {
        matches: true,
        isStrictMatch: true,
        relevanceScore: 150,
        matchedDimensions: ["mutual_network"],
      };
    }
  }

  const isTargetingAll = Boolean(ad.targeting_all);

  // Location targeting
  const rawProvinceStr = typeof ad.province === "string" ? ad.province.trim() : "";
  const hasMultiLocations = rawProvinceStr.includes(";") || rawProvinceStr.includes(",");

  const viewerCountryHash = isLocationHashValue(viewer.country_hash)
    ? viewer.country_hash
    : isLocationHashValue(viewer.country)
    ? viewer.country
    : null;
  const viewerStateHash = isLocationHashValue(viewer.state_hash)
    ? viewer.state_hash
    : isLocationHashValue(viewer.state)
    ? viewer.state
    : null;
  const viewerLocationHash = isLocationHashValue(viewer.location_hash)
    ? viewer.location_hash
    : isLocationHashValue(viewer.location)
    ? viewer.location
    : null;

  const viewerCountryNorm =
    viewer.country && !isLocationHashValue(viewer.country)
      ? viewer.country.trim().toLowerCase()
      : "";
  const viewerStateNorm =
    viewer.state && !isLocationHashValue(viewer.state)
      ? normalizeLocationToken(viewer.state)
      : "";
  const viewerCityNorm =
    viewer.location && !isLocationHashValue(viewer.location)
      ? normalizeLocationToken(viewer.location)
      : "";

  const matchesViewerCountry = (adCountries: string[]): boolean => {
    if (viewerCountryNorm && viewerCountryNorm !== "placeholder") {
      return adCountries.some((c) => c === viewerCountryNorm);
    }
    if (viewerCountryHash) {
      return matchesHashedLocationToken(viewerCountryHash, adCountries, "country");
    }
    return false;
  };

  const hasViewerCountryValue =
    (Boolean(viewerCountryNorm) && viewerCountryNorm !== "placeholder") ||
    Boolean(viewerCountryHash);
  const hasViewerRegionValue =
    Boolean(viewerStateNorm) ||
    Boolean(viewerCityNorm) ||
    Boolean(viewerStateHash) ||
    Boolean(viewerLocationHash);

  const matchesViewerRegionTokens = (tokens: string[]): boolean => {
    if (tokens.length === 0) return true;
    if (viewerStateNorm || viewerCityNorm) {
      return tokens.some(
        (tok) =>
          (viewerCityNorm && (viewerCityNorm === tok || viewerCityNorm.includes(tok) || tok.includes(viewerCityNorm))) ||
          (viewerStateNorm && (viewerStateNorm === tok || viewerStateNorm.includes(tok) || tok.includes(viewerStateNorm)))
      );
    }
    return Boolean(
      (viewerStateHash && matchesHashedLocationToken(viewerStateHash, tokens, "state")) ||
        (viewerLocationHash && matchesHashedLocationToken(viewerLocationHash, tokens, "location"))
    );
  };

  if (!isTargetingAll && hasMultiLocations && rawProvinceStr) {
    const adCountries = normalizeStringArray(ad.country);
    const locationEntries = rawProvinceStr.split(";").map((s) => s.trim()).filter(Boolean);
    const entriesHaveExplicitCountries = locationEntries.some((entry) => entry.includes(","));

    if (!entriesHaveExplicitCountries && !isUnrestrictedTarget(adCountries)) {
      if (!hasViewerCountryValue || !matchesViewerCountry(adCountries)) {
        return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
      }
      matchedDimensions.push("country");
      relevanceScore += 20;
    }

    let matchedAnyMultiLoc = false;
    let matchedCountryInMultiLoc = !entriesHaveExplicitCountries && !isUnrestrictedTarget(adCountries);

    for (const entry of locationEntries) {
      const parts = entry.split(",").map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) continue;

      const lastPartLower = parts[parts.length - 1].toLowerCase();
      if (parts.length >= 2) {
        if (!hasViewerCountryValue || !matchesViewerCountry([lastPartLower])) {
          continue;
        }
        matchedCountryInMultiLoc = true;
      }

      // Exclude the trailing country suffix from region tokens so e.g. "Niger" state
      // cannot falsely match "Lagos, Nigeria" at Stage 0.
      const regionParts = parts.length >= 2 ? parts.slice(0, -1) : parts;
      const entryTokens = regionParts.map(normalizeLocationToken).filter(Boolean);
      if (entryTokens.length === 0) continue;

      if (hasViewerRegionValue && matchesViewerRegionTokens(entryTokens)) {
        matchedAnyMultiLoc = true;
        break;
      }
    }

    if (entriesHaveExplicitCountries && !matchedCountryInMultiLoc) {
      // Country remains strictly locked at Stages 0, 1, and 2 (no silent global spillover).
      return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
    }

    if (!matchedAnyMultiLoc) {
      if (stage >= 1) {
        if (!matchedDimensions.includes("country") && matchedCountryInMultiLoc) {
          matchedDimensions.push("country");
          relevanceScore += 20;
        }
        matchedDimensions.push("state_broadened");
        relevanceScore += matchedCountryInMultiLoc ? 10 : 5;
      } else {
        return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "state_mismatch" };
      }
    } else {
      const hadCountry = matchedDimensions.includes("country");
      if (!hadCountry) matchedDimensions.push("country");
      matchedDimensions.push("state");
      relevanceScore += hadCountry ? 25 : 45;
    }
  } else {
    const adCountries = normalizeStringArray(ad.country);
    if (!isUnrestrictedTarget(adCountries)) {
      if (!hasViewerCountryValue || !matchesViewerCountry(adCountries)) {
        // Country remains strictly locked at Stages 0, 1, and 2 (no silent global spillover).
        return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
      }
      matchedDimensions.push("country");
      relevanceScore += 20;
    }

    const adStates = [
      ...normalizeStringArray(ad.state),
      ...normalizeStringArray(ad.province),
      ...normalizeStringArray(ad.location),
    ];
    if (!isTargetingAll && !isUnrestrictedTarget(adStates)) {
      const normalizedAdStates = adStates.map(normalizeLocationToken).filter(Boolean);
      const stateMatched = hasViewerRegionValue && matchesViewerRegionTokens(normalizedAdStates);
      if (!stateMatched) {
        if (stage >= 1) {
          matchedDimensions.push("state_broadened");
          relevanceScore += 10;
        } else {
          return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "state_mismatch" };
        }
      } else {
        matchedDimensions.push("state");
        relevanceScore += 25;
      }
    }
  }

  // Gender targeting (strict at Stages 0 & 1; relaxed only at Stage 2)
  const adGenders = normalizeStringArray(ad.gender).map(normalizeGender).filter(Boolean);
  if (!isTargetingAll && !isUnrestrictedTarget(adGenders)) {
    const viewerGender = normalizeGender(viewer.gender);
    const hasKnownViewerGender = Boolean(viewerGender) && !WILDCARD_VALUES.has(viewerGender);
    if (!hasKnownViewerGender || !adGenders.includes(viewerGender)) {
      if (stage === 2) {
        matchedDimensions.push("gender_broadened");
      } else {
        return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "gender_mismatch" };
      }
    } else {
      matchedDimensions.push("gender");
      relevanceScore += 15;
    }
  }

  // Age range targeting (strict at Stage 0 including blank dob/age; relaxed at Stages 1 & 2)
  const viewerAge = getViewerAge(viewer);
  const adAgeRange = ad.age_range ?? ad.age;
  if (!isTargetingAll && isAgeTargetRestricted(adAgeRange)) {
    if (viewerAge === null || !matchesAgeRange(viewerAge, adAgeRange)) {
      if (stage >= 1) {
        matchedDimensions.push("age_broadened");
        relevanceScore += 5;
      } else {
        return { matches: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "age_mismatch" };
      }
    } else {
      matchedDimensions.push("age_range");
      relevanceScore += 15;
    }
  }

  // Employment status targeting (strict at Stage 0 including blank profile; relaxed at Stages 1 & 2)
  const adEmployment = normalizeStringArray(ad.employment_status ?? ad.employment);
  if (!isTargetingAll && !isUnrestrictedTarget(adEmployment)) {
    const viewerEmployment = [
      ...normalizeStringArray(viewer.employment),
      ...normalizeStringArray(viewer.employment_status),
    ].filter((t) => !WILDCARD_VALUES.has(t));
    const empMatched = viewerEmployment.length > 0 && adEmployment.some((emp) => viewerEmployment.includes(emp));
    if (!empMatched) {
      if (stage >= 1) {
        matchedDimensions.push("employment_broadened");
        relevanceScore += 5;
      } else {
        return {
          matches: false,
          isStrictMatch: false,
          relevanceScore: 0,
          matchedDimensions,
          reason: "employment_mismatch",
        };
      }
    } else {
      matchedDimensions.push("employment_status");
      relevanceScore += 15;
    }
  }

  // Psychographic targeting
  if (isAdminPost || isTargetingAll) {
    return {
      matches: true,
      isStrictMatch: true,
      relevanceScore: relevanceScore + 25,
      matchedDimensions: [...matchedDimensions, "broad_reach"],
    };
  }

  const adInterests = normalizeStringArray(ad.interest).filter((t) => !WILDCARD_VALUES.has(t));
  const adIndustries = normalizeStringArray(ad.industry).filter((t) => !WILDCARD_VALUES.has(t));
  const adBehaviors = normalizeStringArray(ad.behavior).filter((t) => !WILDCARD_VALUES.has(t));
  const adLifestyles = normalizeStringArray(ad.lifestyle).filter((t) => !WILDCARD_VALUES.has(t));
  const adPersonalities = normalizeStringArray(ad.personality).filter((t) => !WILDCARD_VALUES.has(t));

  const hasPsychographicTargets =
    adInterests.length > 0 ||
    adIndustries.length > 0 ||
    adBehaviors.length > 0 ||
    adLifestyles.length > 0 ||
    adPersonalities.length > 0;

  if (!hasPsychographicTargets) {
    return {
      matches: true,
      isStrictMatch: stage === 0,
      relevanceScore: relevanceScore + 20,
      matchedDimensions,
    };
  }

  const viewerInterests = new Set(normalizeStringArray(viewer.interest));
  const viewerIndustries = new Set(normalizeStringArray(viewer.industry));
  const viewerBehaviors = new Set(normalizeStringArray(viewer.behavior));
  const viewerLifestyles = new Set(normalizeStringArray(viewer.lifestyle));
  const viewerPersonalities = new Set(normalizeStringArray(viewer.personality));
  const viewerAllPersona = new Set([
    ...viewerInterests,
    ...viewerIndustries,
    ...viewerBehaviors,
    ...viewerLifestyles,
    ...viewerPersonalities,
  ]);

  let psychographicHits = 0;

  for (const tag of adInterests) {
    if (viewerInterests.has(tag)) {
      psychographicHits++;
      relevanceScore += 30;
      if (!matchedDimensions.includes("interest")) matchedDimensions.push("interest");
    } else if (viewerAllPersona.has(tag)) {
      psychographicHits++;
      relevanceScore += 15;
      if (!matchedDimensions.includes("interest_cross")) matchedDimensions.push("interest_cross");
    }
  }

  for (const tag of adIndustries) {
    if (viewerIndustries.has(tag)) {
      psychographicHits++;
      relevanceScore += 25;
      if (!matchedDimensions.includes("industry")) matchedDimensions.push("industry");
    } else if (viewerAllPersona.has(tag)) {
      psychographicHits++;
      relevanceScore += 15;
      if (!matchedDimensions.includes("industry_cross")) matchedDimensions.push("industry_cross");
    }
  }

  for (const tag of adBehaviors) {
    if (viewerBehaviors.has(tag) || viewerAllPersona.has(tag)) {
      psychographicHits++;
      relevanceScore += 20;
      if (!matchedDimensions.includes("behavior")) matchedDimensions.push("behavior");
    }
  }

  for (const tag of adLifestyles) {
    if (viewerLifestyles.has(tag) || viewerAllPersona.has(tag)) {
      psychographicHits++;
      relevanceScore += 20;
      if (!matchedDimensions.includes("lifestyle")) matchedDimensions.push("lifestyle");
    }
  }

  for (const tag of adPersonalities) {
    if (viewerPersonalities.has(tag) || viewerAllPersona.has(tag)) {
      psychographicHits++;
      relevanceScore += 20;
      if (!matchedDimensions.includes("personality")) matchedDimensions.push("personality");
    }
  }

  if (psychographicHits > 0) {
    return {
      matches: true,
      isStrictMatch: stage === 0,
      relevanceScore,
      matchedDimensions,
    };
  }

  // Stage 0 requires known psychographic match; zero-persona viewers cannot bypass targeting.
  if (stage >= 1) {
    return {
      matches: true,
      isStrictMatch: false,
      relevanceScore: relevanceScore + (stage === 2 ? 12 : 8),
      matchedDimensions: [...matchedDimensions, `broadened_stage_${stage}`],
    };
  }

  return {
    matches: false,
    isStrictMatch: false,
    relevanceScore: 0,
    matchedDimensions,
    reason: "psychographic_mismatch",
  };
}
