import {
  type CampaignBroadeningPlanEdge,
  computeCampaignBroadeningLevel,
  computeCampaignBroadeningPlanEdge,
  interleaveBiddedAndStandardAds,
  rankAndSpaceAds,
} from "./targetingRank.ts";
import { isViewerMonetizedAccountEdge } from "./adCredits.ts";
import {
  isLocationHashValueEdge,
  matchesHashedLocationTokenEdge,
} from "./locationHash.ts";

export {
  type CampaignBroadeningPlanEdge,
  computeCampaignBroadeningLevel,
  computeCampaignBroadeningPlanEdge,
  interleaveBiddedAndStandardAds,
  rankAndSpaceAds,
};

export interface ViewerTargetingProfile {
  email?: string;
  created_at?: string | null;
  gender?: string | null;
  dob?: string | null;
  age?: number | null;
  country?: string | null;
  state?: string | null;
  location?: string | null;
  country_hash?: string | null;
  state_hash?: string | null;
  location_hash?: string | null;
  interest?: string[] | string | null;
  industry?: string[] | string | null;
  behavior?: string[] | string | null;
  lifestyle?: string[] | string | null;
  personality?: string[] | string | null;
  employment?: string | null;
  employment_status?: string | null;
  monetized?: boolean | string | null;
  monetization_clicks?: number | null;
}

export interface CampaignCandidate {
  id: string;
  user_email?: string;
  email?: string;
  ad_type?: string;
  gender?: string | null;
  age?: string | number[] | null;
  age_range?: string | number[] | null;
  country?: string | string[] | null;
  state?: string | string[] | null;
  location?: string | null;
  province?: string | string[] | null;
  interest?: string[] | string | null;
  industry?: string[] | string | null;
  behavior?: string[] | string | null;
  lifestyle?: string[] | string | null;
  personality?: string[] | string | null;
  employment?: string | string[] | null;
  employment_status?: string | string[] | null;
  targeting_all?: boolean | null;
  frequency_cap?: number | null;
  user_frequency_cap?: number | null;
  broadening_level?: number | null;
  created_at?: string | null;
  approved_at?: string | null;
  is_admin_post?: boolean | null;
  is_rollover?: boolean | null;
  is_boosted?: boolean | null;
  rollover_balance?: number | null;
  daily_impression_cap?: number | null;
  daily_impression_count?: number | null;
  last_reset_date?: string | null;
  broadening_stage?: number | null;
  extension_days_used?: number | null;
  allow_new_signups?: boolean | null;
  allow_smart_broadening?: boolean | null;
  broadening_control_updated_at?: string | null;
  bid_price?: number | null;
  is_bidded?: boolean | null;
  cost_per_impression?: number | null;
  impressions?: number | null;
  impression_count?: number | null;
  mutual_targets?: string[] | null;
  mutual_impression_count?: number | null;
  seen_count?: number | null;
  admin_statement?: string | null;
  status?: string | null;
  campaign_days?: number | null;
  expires_at?: string | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  completed_at?: string | null;
  is_paused?: boolean | null;
  is_ad_credit_campaign?: boolean | null;
  unmonetized_only?: boolean | null;
  ad_credit_id?: string | null;
  [key: string]: unknown;
}

const WILDCARDS = new Set([
  "all", "any", "both", "global", "everyone", "worldwide", "none", "n/a", "placeholder", "*",
]);

export function normalizeLocationToken(val: unknown): string {
  return String(val || "").toLowerCase().trim().replace(/\s+/g, " ");
}

function normalizeStateToken(val: string): string {
  const lower = val.toLowerCase().trim();
  if (
    lower === "fct" ||
    lower === "abuja" ||
    lower.includes("abuja") ||
    lower.includes("federal capital") ||
    /\bfct\b/.test(lower)
  ) {
    return "fct";
  }
  return lower
    .replace(/\b(state|province|region|territory)\b/gi, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

export function normalizeGender(val: unknown): string {
  const g = String(val || "").toLowerCase().trim();
  if (!g || WILDCARDS.has(g)) return "all";
  if (g === "m" || g === "male" || g === "man" || g === "men") return "male";
  if (g === "f" || g === "female" || g === "woman" || g === "women") return "female";
  return g;
}

function normalizeRawStringList(val: unknown): string[] {
  if (!val) return [];
  const flatten = (input: unknown): string[] => {
    if (!input) return [];
    if (Array.isArray(input)) {
      return input.flatMap((item) => flatten(item));
    }
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const parsed = JSON.parse(trimmed);
          return Array.isArray(parsed) ? flatten(parsed) : [trimmed];
        } catch {
          return trimmed.split(/[;,]/);
        }
      }
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        return trimmed
          .slice(1, -1)
          .split(",")
          .map((s) => s.replace(/^"+|"+$/g, ""));
      }
      return trimmed.split(/[;,]/);
    }
    return [String(input)];
  };
  return Array.from(
    new Set(
      flatten(val)
        .map((item) =>
          String(item || "")
            .replace(/[\u2010-\u2015\u2212]/g, "-")
            .replace(/\s+/g, " ")
            .toLowerCase()
            .trim(),
        )
        .filter(Boolean),
    ),
  );
}

function isUnrestrictedTargetList(tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  return tokens.some((t) => WILDCARDS.has(t));
}

export function normalizeStringList(val: unknown): string[] {
  return normalizeRawStringList(val).filter((item) => !WILDCARDS.has(item));
}

export function computeAgeFromDob(dob?: string | null, explicitAge?: number | null): number | null {
  if (typeof explicitAge === "number" && Number.isFinite(explicitAge) && explicitAge > 0) {
    return explicitAge;
  }
  if (!dob) return null;
  const dobStr = String(dob).trim();
  if (!dobStr || dobStr === "1970-01-01" || dobStr === "PLACEHOLDER") return null;
  const parsed = new Date(dobStr);
  if (Number.isNaN(parsed.getTime())) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - parsed.getUTCFullYear();
  const mDiff = now.getUTCMonth() - parsed.getUTCMonth();
  if (mDiff < 0 || (mDiff === 0 && now.getUTCDate() < parsed.getUTCDate())) {
    age -= 1;
  }
  return age > 0 && age <= 120 ? age : null;
}

function isAgeTargetRestricted(targetAge: unknown): boolean {
  if (targetAge === null || targetAge === undefined) return false;
  if (Array.isArray(targetAge) && targetAge.length === 2) {
    const a = Number(targetAge[0]);
    const b = Number(targetAge[1]);
    if (
      !Number.isNaN(a) &&
      !Number.isNaN(b) &&
      !String(targetAge[0]).includes("-") &&
      !String(targetAge[1]).includes("-")
    ) {
      return a > 0 || b > 0;
    }
  }
  const ranges = normalizeRawStringList(targetAge);
  if (ranges.length === 2 && /^\d{1,3}$/.test(ranges[0]) && /^\d{1,3}$/.test(ranges[1])) {
    return Number(ranges[0]) > 0 || Number(ranges[1]) > 0;
  }
  return !isUnrestrictedTargetList(ranges);
}

export function matchesAgeRange(targetAge: unknown, viewerAge: number | null): boolean {
  if (targetAge === null || targetAge === undefined) return true;
  if (viewerAge === null) return true;
  if (Array.isArray(targetAge)) {
    if (targetAge.length >= 2) {
      const a = Number(targetAge[0]);
      const b = Number(targetAge[1]);
      if (
        Number.isFinite(a) &&
        Number.isFinite(b) &&
        !String(targetAge[0]).includes("-") &&
        !String(targetAge[1]).includes("-")
      ) {
        if (a <= 0 && b <= 0) return true;
        const min = Math.min(a, b);
        const max = Math.max(a, b);
        return viewerAge >= min && viewerAge <= max;
      }
    }
    if (targetAge.length === 0) return true;
  }

  const ranges = normalizeRawStringList(targetAge);
  if (isUnrestrictedTargetList(ranges)) return true;

  if (ranges.length === 2 && /^\d{1,3}$/.test(ranges[0]) && /^\d{1,3}$/.test(ranges[1])) {
    const n0 = Number(ranges[0]);
    const n1 = Number(ranges[1]);
    if (n0 <= 0 && n1 <= 0) return true;
    const min = Math.min(n0, n1);
    const max = Math.max(n0, n1);
    return viewerAge >= min && viewerAge <= max;
  }

  for (const range of ranges) {
    if (WILDCARDS.has(range)) return true;
    const plusMatch = range.match(/^(\d{1,3})\s*\+$/);
    if (plusMatch && viewerAge >= Number(plusMatch[1])) return true;

    const rangeMatch = range.match(/^(\d{1,3})\s*[-–to,]+\s*(\d{1,3})$/);
    if (rangeMatch) {
      const min = Math.min(Number(rangeMatch[1]), Number(rangeMatch[2]));
      const max = Math.max(Number(rangeMatch[1]), Number(rangeMatch[2]));
      if (viewerAge >= min && viewerAge <= max) return true;
      continue;
    }

    const singleNum = Number(range);
    if (Number.isFinite(singleNum) && singleNum > 0 && viewerAge === singleNum) return true;
  }
  return false;
}

export function evaluateAdTargeting(
  ad: CampaignCandidate,
  viewer: ViewerTargetingProfile | null,
  options?: { allowRolloverPsychographics?: boolean; broadeningStage?: number },
): {
  eligible: boolean;
  relevanceScore: number;
  isStrictMatch?: boolean;
  reason?: string;
  matchedDimensions?: string[];
} {
  const matchedDimensions: string[] = [];

  if (ad.is_paused === true) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "paused" };
  }

  const isAdminPost = Boolean(ad.is_admin_post);
  if (!isAdminPost && ad.completed_at) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "completed" };
  }

  const maxImpressions = Number(ad.impressions || 0);
  const currentViews = Math.max(Number(ad.view_count || 0), Number(ad.impression_count || 0));
  if (!isAdminPost && maxImpressions > 0 && currentViews >= maxImpressions) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "impressions_exhausted" };
  }

  const plan = computeCampaignBroadeningPlanEdge(ad);
  if (plan.isScheduledFuture) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "scheduled_future" };
  }
  if (plan.isExpiredPlatformPost) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "expired" };
  }

  const isCreditOnlyAd = ad.is_ad_credit_campaign === true || ad.unmonetized_only === true;
  if (isCreditOnlyAd && (!viewer || isViewerMonetizedAccountEdge(viewer))) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "unmonetized_only" };
  }

  if (!viewer) {
    const rawCountries = normalizeRawStringList(ad.country);
    const rawStates = [
      ...normalizeRawStringList(ad.state),
      ...normalizeRawStringList(ad.province),
      ...normalizeRawStringList(ad.location),
    ];
    const rawGenders = normalizeRawStringList(ad.gender).map(normalizeGender).filter(Boolean);
    const rawEmps = normalizeRawStringList(ad.employment_status ?? ad.employment);
    const targetAgeVal = ad.age_range ?? ad.age;
    const hasGeoRestriction = !isUnrestrictedTargetList(rawCountries) || !isUnrestrictedTargetList(rawStates);
    const hasDemoRestriction =
      !isUnrestrictedTargetList(rawGenders) ||
      isAgeTargetRestricted(targetAgeVal) ||
      !isUnrestrictedTargetList(rawEmps);
    const hasPsychRestriction =
      normalizeStringList(ad.interest).length > 0 ||
      normalizeStringList(ad.industry).length > 0 ||
      normalizeStringList(ad.behavior).length > 0 ||
      normalizeStringList(ad.lifestyle).length > 0 ||
      normalizeStringList(ad.personality).length > 0;
    const open = Boolean(ad.targeting_all || ad.is_admin_post || (!hasGeoRestriction && !hasDemoRestriction && !hasPsychRestriction));
    return { eligible: open, isStrictMatch: open, relevanceScore: open ? 1 : 0, matchedDimensions };
  }

  const viewerEmailLower = String(viewer.email || "").toLowerCase().trim();
  const adOwnerEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
  if (!isAdminPost && viewerEmailLower && adOwnerEmail && viewerEmailLower === adOwnerEmail) {
    return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "own_ad" };
  }

  // Priority Mutual Network Match: Advertiser's mutuals receive the ad directly (non-earning Mutual Ad)
  if (viewerEmailLower && Array.isArray(ad.mutual_targets) && ad.mutual_targets.length > 0) {
    const isMutualTarget = ad.mutual_targets.some(
      (entry) => String(entry ?? "").toLowerCase().trim() === viewerEmailLower,
    );
    if (isMutualTarget) {
      return { eligible: true, isStrictMatch: true, relevanceScore: 150, matchedDimensions: ["mutual_network"] };
    }
  }

  const isTargetingAll = Boolean(ad.targeting_all);
  // Respect caller-provided broadeningStage directly so Stage 0 strict checks are never overridden.
  const stage: 0 | 1 | 2 =
    options?.broadeningStage === 2 ? 2 : options?.broadeningStage === 1 ? 1 : 0;
  let relevanceScore = 0;

  // Location targeting (mirrored 1:1 with Web lib/targeting/matchEvaluator.ts)
  const rawProvinceStr = typeof ad.province === "string" ? ad.province.trim() : "";
  const hasMultiLocations = rawProvinceStr.includes(";") || rawProvinceStr.includes(",");

  const viewerCountryNorm =
    viewer.country && !isLocationHashValueEdge(viewer.country)
      ? normalizeLocationToken(viewer.country)
      : "";
  const viewerStateNorm =
    viewer.state && !isLocationHashValueEdge(viewer.state)
      ? normalizeStateToken(String(viewer.state))
      : "";
  const viewerCityNorm =
    viewer.location && !isLocationHashValueEdge(viewer.location)
      ? normalizeStateToken(String(viewer.location))
      : "";
  const hasViewerCountryValue = Boolean(viewerCountryNorm) && viewerCountryNorm !== "placeholder";
  const hasViewerRegionValue = Boolean(viewerStateNorm) || Boolean(viewerCityNorm);

  const matchesViewerCountry = (adCountries: string[]): boolean => {
    if (!hasViewerCountryValue) return false;
    return adCountries.some((c) => normalizeLocationToken(c) === viewerCountryNorm);
  };

  const matchesViewerRegionTokens = (tokens: string[]): boolean => {
    if (tokens.length === 0) return true;
    if (!hasViewerRegionValue) return false;
    return tokens.some(
      (tok) =>
        (viewerCityNorm && (viewerCityNorm === tok || viewerCityNorm.includes(tok) || tok.includes(viewerCityNorm))) ||
        (viewerStateNorm && (viewerStateNorm === tok || viewerStateNorm.includes(tok) || tok.includes(viewerStateNorm))),
    );
  };

  if (!isTargetingAll && hasMultiLocations && rawProvinceStr) {
    const rawAdCountries = normalizeRawStringList(ad.country);
    const locationEntries = rawProvinceStr.split(";").map((s) => s.trim()).filter(Boolean);
    const entriesHaveExplicitCountries = locationEntries.some((entry) => entry.includes(","));

    if (!entriesHaveExplicitCountries && !isUnrestrictedTargetList(rawAdCountries)) {
      if (!matchesViewerCountry(rawAdCountries)) {
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
      }
      matchedDimensions.push("country");
      relevanceScore += 20;
    }

    let matchedAnyMultiLoc = false;
    let matchedCountryInMultiLoc = !entriesHaveExplicitCountries && !isUnrestrictedTargetList(rawAdCountries);

    for (const entry of locationEntries) {
      const parts = entry.split(",").map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) continue;

      const lastPartLower = parts[parts.length - 1].toLowerCase();
      if (parts.length >= 2) {
        if (!matchesViewerCountry([lastPartLower])) {
          continue;
        }
        matchedCountryInMultiLoc = true;
      }

      // Exclude the trailing country suffix from region tokens so e.g. "Niger" state
      // cannot falsely match "Lagos, Nigeria" at Stage 0.
      const regionParts = parts.length >= 2 ? parts.slice(0, -1) : parts;
      const entryTokens = regionParts.map(normalizeStateToken).filter(Boolean);
      if (entryTokens.length === 0) continue;

      if (hasViewerRegionValue && matchesViewerRegionTokens(entryTokens)) {
        matchedAnyMultiLoc = true;
        break;
      }
    }

    if (entriesHaveExplicitCountries && !matchedCountryInMultiLoc) {
      // Country remains strictly locked at Stages 0, 1, and 2 (no silent global spillover).
      return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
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
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "state_mismatch" };
      }
    } else {
      const hadCountry = matchedDimensions.includes("country");
      if (!hadCountry) matchedDimensions.push("country");
      matchedDimensions.push("state");
      relevanceScore += hadCountry ? 25 : 45;
    }
  } else {
    const rawAdCountries = normalizeRawStringList(ad.country);
    if (!isUnrestrictedTargetList(rawAdCountries)) {
      if (!matchesViewerCountry(rawAdCountries)) {
        // Country remains strictly locked at Stages 0, 1, and 2 (no silent global spillover).
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "country_mismatch" };
      }
      matchedDimensions.push("country");
      relevanceScore += 20;
    }

    const rawAdStates = [
      ...normalizeRawStringList(ad.state),
      ...normalizeRawStringList(ad.province),
      ...normalizeRawStringList(ad.location),
    ];
    if (!isTargetingAll && !isUnrestrictedTargetList(rawAdStates)) {
      const normalizedAdStates = rawAdStates.map(normalizeStateToken).filter(Boolean);
      const stateMatched = hasViewerRegionValue && matchesViewerRegionTokens(normalizedAdStates);
      if (!stateMatched) {
        if (stage >= 1) {
          matchedDimensions.push("state_broadened");
          relevanceScore += 10;
        } else {
          return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "state_mismatch" };
        }
      } else {
        matchedDimensions.push("state");
        relevanceScore += 25;
      }
    }
  }

  // Gender targeting (strict at Stages 0 & 1; relaxed only at Stage 2)
  const rawAdGenders = normalizeRawStringList(ad.gender).map(normalizeGender).filter(Boolean);
  if (!isTargetingAll && !isUnrestrictedTargetList(rawAdGenders)) {
    const viewerGender = normalizeGender(viewer.gender);
    const hasKnownViewerGender = Boolean(viewerGender) && !WILDCARDS.has(viewerGender);
    if (!hasKnownViewerGender || !rawAdGenders.includes(viewerGender)) {
      if (stage === 2) {
        matchedDimensions.push("gender_broadened");
      } else {
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "gender_mismatch" };
      }
    } else {
      matchedDimensions.push("gender");
      relevanceScore += 15;
    }
  }

  // Age range targeting (strict at Stage 0 including blank dob/age; relaxed at Stages 1 & 2)
  const viewerAge = computeAgeFromDob(viewer.dob, viewer.age);
  const adAgeRange = ad.age_range ?? ad.age;
  if (!isTargetingAll && isAgeTargetRestricted(adAgeRange)) {
    if (viewerAge === null || !matchesAgeRange(adAgeRange, viewerAge)) {
      if (stage >= 1) {
        matchedDimensions.push("age_broadened");
        relevanceScore += 5;
      } else {
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "age_mismatch" };
      }
    } else {
      matchedDimensions.push("age_range");
      relevanceScore += 15;
    }
  }

  // Employment status targeting (strict at Stage 0 including blank profile; relaxed at Stages 1 & 2)
  const rawAdEmps = normalizeRawStringList(ad.employment_status ?? ad.employment);
  if (!isTargetingAll && !isUnrestrictedTargetList(rawAdEmps)) {
    const viewerEmployment = [
      ...normalizeStringList(viewer.employment),
      ...normalizeStringList(viewer.employment_status),
    ];
    const empMatched = viewerEmployment.length > 0 && rawAdEmps.some((emp) => viewerEmployment.includes(emp));
    if (!empMatched) {
      if (stage >= 1) {
        matchedDimensions.push("employment_broadened");
        relevanceScore += 5;
      } else {
        return { eligible: false, isStrictMatch: false, relevanceScore: 0, matchedDimensions, reason: "employment_mismatch" };
      }
    } else {
      matchedDimensions.push("employment_status");
      relevanceScore += 15;
    }
  }

  if (isAdminPost || isTargetingAll) {
    return {
      eligible: true,
      isStrictMatch: true,
      relevanceScore: relevanceScore + 25,
      matchedDimensions: [...matchedDimensions, "broad_reach"],
    };
  }

  const adInterests = normalizeStringList(ad.interest);
  const adIndustries = normalizeStringList(ad.industry);
  const adBehaviors = normalizeStringList(ad.behavior);
  const adLifestyles = normalizeStringList(ad.lifestyle);
  const adPersonalities = normalizeStringList(ad.personality);

  const hasPsychographicTargets =
    adInterests.length > 0 ||
    adIndustries.length > 0 ||
    adBehaviors.length > 0 ||
    adLifestyles.length > 0 ||
    adPersonalities.length > 0;

  if (!hasPsychographicTargets) {
    return {
      eligible: true,
      isStrictMatch: stage === 0,
      relevanceScore: relevanceScore + 20,
      matchedDimensions,
    };
  }

  const viewerInterests = new Set(normalizeStringList(viewer.interest));
  const viewerIndustries = new Set(normalizeStringList(viewer.industry));
  const viewerBehaviors = new Set(normalizeStringList(viewer.behavior));
  const viewerLifestyles = new Set(normalizeStringList(viewer.lifestyle));
  const viewerPersonalities = new Set(normalizeStringList(viewer.personality));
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
      eligible: true,
      isStrictMatch: stage === 0,
      relevanceScore,
      matchedDimensions,
    };
  }

  // Stage 0 requires known psychographic match; zero-persona viewers cannot bypass targeting.
  if (stage >= 1) {
    return {
      eligible: true,
      isStrictMatch: false,
      relevanceScore: relevanceScore + (stage === 2 ? 12 : 8),
      matchedDimensions: [...matchedDimensions, `broadened_stage_${stage}`],
    };
  }

  return {
    eligible: false,
    isStrictMatch: false,
    relevanceScore: 0,
    matchedDimensions,
    reason: "psychographic_mismatch",
  };
}

/**
 * Async blind-index geo matcher for Edge Functions using WebCrypto HMAC-SHA256.
 * Supports dual-read (plaintext when present, `*_hash` when scrubbed or hashed).
 */
export async function matchesViewerLocationHashedEdge(params: {
  viewer: ViewerTargetingProfile;
  targetCountries: string[];
  targetStates: string[];
  secretOverride?: string;
}): Promise<{ countryMatched: boolean; stateMatched: boolean }> {
  const { viewer, targetCountries, targetStates, secretOverride } = params;

  const viewerCountryHash = isLocationHashValueEdge(viewer.country_hash)
    ? viewer.country_hash
    : isLocationHashValueEdge(viewer.country)
      ? viewer.country
      : null;
  const viewerStateHash = isLocationHashValueEdge(viewer.state_hash)
    ? viewer.state_hash
    : isLocationHashValueEdge(viewer.state)
      ? viewer.state
      : null;
  const viewerLocationHash = isLocationHashValueEdge(viewer.location_hash)
    ? viewer.location_hash
    : isLocationHashValueEdge(viewer.location)
      ? viewer.location
      : null;

  const viewerCountryPlain =
    viewer.country && !isLocationHashValueEdge(viewer.country)
      ? normalizeLocationToken(viewer.country)
      : "";
  const viewerStatePlain =
    viewer.state && !isLocationHashValueEdge(viewer.state)
      ? normalizeStateToken(String(viewer.state))
      : "";
  const viewerLocationPlain =
    viewer.location && !isLocationHashValueEdge(viewer.location)
      ? normalizeStateToken(String(viewer.location))
      : "";

  let countryMatched = true;
  if (targetCountries.length > 0) {
    if (viewerCountryPlain && viewerCountryPlain !== "placeholder") {
      countryMatched = targetCountries.some((c) => normalizeLocationToken(c) === viewerCountryPlain);
    } else if (viewerCountryHash) {
      countryMatched = await matchesHashedLocationTokenEdge(
        viewerCountryHash,
        targetCountries,
        "country",
        secretOverride,
      );
    } else {
      countryMatched = false;
    }
  }

  let stateMatched = true;
  if (targetStates.length > 0) {
    const normTargets = targetStates.map(normalizeStateToken).filter(Boolean);
    if (normTargets.length > 0) {
      if (viewerStatePlain || viewerLocationPlain) {
        const viewerTokens = [viewerStatePlain, viewerLocationPlain].filter(Boolean);
        stateMatched = normTargets.some((ts) =>
          viewerTokens.some((vs) => vs === ts || vs.includes(ts) || ts.includes(vs)),
        );
      } else if (viewerStateHash || viewerLocationHash) {
        const stateHit = viewerStateHash
          ? await matchesHashedLocationTokenEdge(viewerStateHash, targetStates, "state", secretOverride)
          : false;
        const locHit = !stateHit && viewerLocationHash
          ? await matchesHashedLocationTokenEdge(viewerLocationHash, targetStates, "location", secretOverride)
          : false;
        stateMatched = stateHit || locHit;
      } else {
        // Stage 0 blank-profile protection: missing viewer state/location must not bypass state targeting.
        stateMatched = false;
      }
    }
  }

  return { countryMatched, stateMatched };
}
