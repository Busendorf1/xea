import {
  type CampaignBroadeningPlanEdge,
  computeCampaignBroadeningLevel,
  computeCampaignBroadeningPlanEdge,
  interleaveBiddedAndStandardAds,
  rankAndSpaceAds,
} from "./targetingRank.ts";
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
  [key: string]: unknown;
}

const WILDCARDS = new Set([
  "all", "any", "both", "global", "everyone", "worldwide", "none", "placeholder", "*",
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
  if (g === "m" || g === "male" || g === "man") return "male";
  if (g === "f" || g === "female" || g === "woman") return "female";
  return g;
}

export function normalizeStringList(val: unknown): string[] {
  if (!val) return [];
  let items: unknown[] = [];
  if (Array.isArray(val)) {
    items = val;
  } else if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        items = Array.isArray(parsed) ? parsed : [trimmed];
      } catch {
        items = trimmed.split(/[;,]/);
      }
    } else if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      items = trimmed
        .slice(1, -1)
        .split(",")
        .map((s) => s.replace(/^"+|"+$/g, ""));
    } else {
      items = trimmed.split(/[;,]/);
    }
  } else {
    items = [String(val)];
  }
  return Array.from(
    new Set(
      items
        .map((item) =>
          String(item || "")
            .replace(/[\u2010-\u2015\u2212]/g, "-")
            .replace(/\s+/g, " ")
            .toLowerCase()
            .trim()
        )
        .filter((item) => item && !WILDCARDS.has(item)),
    ),
  );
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
  if (Array.isArray(targetAge)) {
    if (targetAge.length >= 2) {
      const a = Number(targetAge[0]);
      const b = Number(targetAge[1]);
      if (Number.isFinite(a) && Number.isFinite(b) && (a > 0 || b > 0)) return true;
    }
    return targetAge.length > 0 && targetAge.some((v) => !WILDCARDS.has(String(v || "").toLowerCase().trim()));
  }
  const raw = String(targetAge || "").trim().toLowerCase();
  return Boolean(raw && !WILDCARDS.has(raw));
}

export function matchesAgeRange(targetAge: unknown, viewerAge: number | null): boolean {
  if (targetAge === null || targetAge === undefined) return true;
  if (viewerAge === null) return true;
  if (Array.isArray(targetAge)) {
    if (targetAge.length >= 2) {
      const a = Number(targetAge[0]);
      const b = Number(targetAge[1]);
      if (Number.isFinite(a) && Number.isFinite(b) && (a > 0 || b > 0)) {
        const min = Math.min(a, b);
        const max = Math.max(a, b);
        return viewerAge >= min && viewerAge <= max;
      }
    }
    if (targetAge.length === 0) return true;
  }

  const raw = String(targetAge || "").trim().toLowerCase();
  if (!raw || WILDCARDS.has(raw)) return true;

  const plusMatch = raw.match(/^(\d{1,3})\s*\+$/);
  if (plusMatch) return viewerAge >= Number(plusMatch[1]);

  const rangeMatch = raw.match(/^(\d{1,3})\s*[-–to,]+\s*(\d{1,3})$/);
  if (rangeMatch) {
    const min = Math.min(Number(rangeMatch[1]), Number(rangeMatch[2]));
    const max = Math.max(Number(rangeMatch[1]), Number(rangeMatch[2]));
    return viewerAge >= min && viewerAge <= max;
  }

  const singleNum = Number(raw);
  if (Number.isFinite(singleNum) && singleNum > 0) return viewerAge === singleNum;
  return true;
}

function overlaps(adVals: string[], viewerVals: string[]): boolean {
  if (adVals.length === 0) return true;
  if (viewerVals.length === 0) return false;
  const viewerSet = new Set(viewerVals);
  return adVals.some((v) => viewerSet.has(v));
}

export function evaluateAdTargeting(
  ad: CampaignCandidate,
  viewer: ViewerTargetingProfile | null,
  options?: { allowRolloverPsychographics?: boolean; broadeningStage?: number },
): { eligible: boolean; relevanceScore: number } {
  if (!viewer) {
    const targetCountries = normalizeStringList(ad.country);
    const targetStates = [...normalizeStringList(ad.state), ...normalizeStringList(ad.province)];
    const targetGenders = normalizeStringList(ad.gender).map(normalizeGender).filter((g) => g !== "all");
    const targetAgeVal = ad.age_range ?? ad.age;
    const hasGeoRestriction = targetCountries.length > 0 || targetStates.length > 0;
    const hasDemoRestriction = targetGenders.length > 0 || isAgeTargetRestricted(targetAgeVal);
    return {
      eligible: Boolean(ad.targeting_all || ad.is_admin_post || (!hasGeoRestriction && !hasDemoRestriction)),
      relevanceScore: 1,
    };
  }

  // Priority Mutual Network Match: Advertiser's mutuals receive the ad directly (non-earning Mutual Ad)
  const viewerEmailLower = String(viewer.email || "").toLowerCase().trim();
  if (viewerEmailLower && Array.isArray(ad.mutual_targets) && ad.mutual_targets.length > 0) {
    const isMutualTarget = ad.mutual_targets.some(
      (entry) => String(entry ?? "").toLowerCase().trim() === viewerEmailLower,
    );
    if (isMutualTarget) {
      return { eligible: true, relevanceScore: 150 };
    }
  }

  if (ad.targeting_all === true || ad.is_admin_post === true) {
    return { eligible: true, relevanceScore: 20 };
  }

  const plan = computeCampaignBroadeningPlanEdge(ad);
  const broadening = Math.max(plan.broadeningStage, Number(options?.broadeningStage ?? 0));
  const allowRelaxedPsych = Boolean(options?.allowRolloverPsychographics || broadening >= 1);
  let relevanceScore = 0;

  const targetCountries = normalizeStringList(ad.country);
  if (targetCountries.length > 0) {
    const viewerCountry = normalizeLocationToken(viewer.country);
    if (!viewerCountry || !targetCountries.includes(viewerCountry)) {
      return { eligible: false, relevanceScore: 0 };
    }
    relevanceScore += 10;
  }

  const targetStates = [
    ...normalizeStringList(ad.state),
    ...normalizeStringList(ad.province),
    ...normalizeStringList(ad.location),
  ]
    .map(normalizeStateToken)
    .filter(Boolean);

  if (broadening < 2 && targetStates.length > 0) {
    const viewerStateTokens = [
      viewer.state ? normalizeStateToken(String(viewer.state)) : "",
      viewer.location ? normalizeStateToken(String(viewer.location)) : "",
    ].filter(Boolean);
    if (viewerStateTokens.length > 0) {
      const stateMatched = targetStates.some((ts) =>
        viewerStateTokens.some((vs) => vs === ts || vs.includes(ts) || ts.includes(vs)),
      );
      if (!stateMatched) return { eligible: false, relevanceScore: 0 };
      relevanceScore += 8;
    }
  }

  const targetGenders = normalizeStringList(ad.gender).map(normalizeGender).filter((g) => g !== "all");
  if (broadening < 2 && targetGenders.length > 0) {
    const viewerGender = normalizeGender(viewer.gender);
    if (viewerGender !== "all" && !targetGenders.includes(viewerGender)) {
      return { eligible: false, relevanceScore: 0 };
    }
    relevanceScore += 6;
  }

  if (broadening < 2) {
    const viewerAge = computeAgeFromDob(viewer.dob, viewer.age);
    if (!matchesAgeRange(ad.age_range ?? ad.age, viewerAge)) {
      return { eligible: false, relevanceScore: 0 };
    }
  }

  const targetEmps = normalizeStringList(ad.employment_status ?? ad.employment);
  if (broadening < 2 && targetEmps.length > 0) {
    const viewerEmp = normalizeLocationToken(viewer.employment_status ?? viewer.employment);
    if (viewerEmp && !targetEmps.includes(viewerEmp)) {
      return { eligible: false, relevanceScore: 0 };
    }
    relevanceScore += 4;
  }

  const pairs: Array<[unknown, unknown, number]> = [
    [ad.interest, viewer.interest, 8],
    [ad.industry, viewer.industry, 6],
    [ad.behavior, viewer.behavior, 5],
    [ad.lifestyle, viewer.lifestyle, 4],
    [ad.personality, viewer.personality, 3],
  ];

  let populatedDimensions = 0;
  let matchedDimensions = 0;
  for (const [adRaw, viewerRaw, weight] of pairs) {
    const adArr = normalizeStringList(adRaw);
    if (adArr.length === 0) continue;
    populatedDimensions += 1;
    const viewerArr = normalizeStringList(viewerRaw);
    if (overlaps(adArr, viewerArr)) {
      matchedDimensions += 1;
      relevanceScore += weight;
    }
  }

  if (populatedDimensions > 0 && matchedDimensions === 0 && !allowRelaxedPsych) {
    return { eligible: false, relevanceScore: 0 };
  }

  if (matchedDimensions > 0) relevanceScore += 12;
  return { eligible: true, relevanceScore };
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
      }
    }
  }

  return { countryMatched, stateMatched };
}
