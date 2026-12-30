import { MAX_FREQUENCY_CAP } from "./frequencyCap";
import {
  type AdCapacityAssessment,
  type AdCapacityInput,
  type CachedAudienceCounts,
  adjustOwnerPoolCount,
  applyExactCaseFilter,
  classifyLocationPrecision,
  getReserveFactor,
  parseAgeSpan,
  quantizeDeliverableCapacity,
} from "./capacityEstimatorTypes";

export async function runHeadCountQuery(
  supabaseAdmin: any,
  applyFilters: (query: any) => any
): Promise<{ available: boolean; count: number }> {
  try {
    const usersTable = supabaseAdmin?.from?.("users");
    if (!usersTable || typeof usersTable.select !== "function") {
      return { available: false, count: 0 };
    }

    let q = usersTable.select("id", { count: "exact", head: true });
    if (!q || typeof q.or !== "function") {
      return { available: false, count: 0 };
    }

    const cutoffIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    q = q
      .or("ad_account_status.is.null,ad_account_status.neq.deactivated")
      .or(`last_active_at.gte.${cutoffIso},and(last_active_at.is.null,created_at.gte.${cutoffIso})`);

    q = applyFilters(q);
    const res = await q;
    if (!res || res.error || typeof res.count !== "number" || !Number.isFinite(res.count)) {
      return { available: false, count: 0 };
    }
    return { available: true, count: Math.max(0, Math.floor(res.count)) };
  } catch {
    return { available: false, count: 0 };
  }
}

export async function fetchFallbackAudienceCounts(params: {
  supabaseAdmin: any;
  isTargetingAll: boolean;
  primaryCountry: string | null;
  countries: string[];
  states: string[];
  genders: string[];
  interests: string[];
  industries: string[];
  lifestyles: string[];
  behaviors: string[];
  personalities: string[];
  unmonetizedOnly?: boolean;
}): Promise<CachedAudienceCounts | null> {
  const {
    supabaseAdmin,
    isTargetingAll,
    primaryCountry,
    countries,
    states,
    genders,
    interests,
    industries,
    lifestyles,
    behaviors,
    personalities,
    unmonetizedOnly = false,
  } = params;

  const withUnmonetizedFilter = (q: any) => {
    if (!unmonetizedOnly) return q;
    let next = q;
    if (typeof next?.or === "function") {
      next = next.or("monetized.is.null,monetized.in.(false,no,0,f)");
    }
    if (typeof next?.lt === "function") {
      next = next.lt("monetization_clicks", 500);
    }
    return next;
  };

  const globalRes = await runHeadCountQuery(supabaseAdmin, (q) => withUnmonetizedFilter(q));
  if (!globalRes.available) {
    return null;
  }

  const globalCount = globalRes.count;
  let countryCount = globalCount;

  if (primaryCountry) {
    const countryRes = await runHeadCountQuery(supabaseAdmin, (q) =>
      applyExactCaseFilter(withUnmonetizedFilter(q), "country", primaryCountry)
    );
    if (countryRes.available) {
      countryCount = countryRes.count;
    }
  }

  let strictCount = countryCount;
  if (!isTargetingAll) {
    const hasStrictSqlFilters =
      countries.length === 1 ||
      states.length === 1 ||
      genders.length === 1 ||
      interests.length > 0 ||
      industries.length > 0 ||
      lifestyles.length > 0 ||
      behaviors.length > 0 ||
      personalities.length > 0;

    if (hasStrictSqlFilters) {
      const strictRes = await runHeadCountQuery(supabaseAdmin, (q) => {
        let next = withUnmonetizedFilter(q);
        if (countries.length === 1) {
          next = applyExactCaseFilter(next, "country", countries[0]);
        }
        if (states.length === 1) {
          next = applyExactCaseFilter(next, "state", states[0]);
        }
        if (genders.length === 1) {
          next = applyExactCaseFilter(next, "gender", genders[0]);
        }
        if (typeof next.overlaps === "function") {
          if (interests.length > 0) next = next.overlaps("interest", interests);
          if (industries.length > 0) next = next.overlaps("industry", industries);
          if (lifestyles.length > 0) next = next.overlaps("lifestyle", lifestyles);
          if (behaviors.length > 0) next = next.overlaps("behavior", behaviors);
          if (personalities.length > 0) next = next.overlaps("personality", personalities);
        }
        return next;
      });

      if (strictRes.available) {
        strictCount = strictRes.count;
      }
    }
  }

  return { globalCount, countryCount, strictCount };
}

export function evaluateCapacityVerdict(params: {
  counts: CachedAudienceCounts;
  input: AdCapacityInput;
  requested: number;
  baseCap: number;
  days: number;
  isTargetingAll: boolean;
  states: string[];
  hasMultiLocations: boolean;
  employmentFilters: string[];
  hasNarrowFilters: boolean;
}): AdCapacityAssessment {
  const {
    counts,
    input,
    requested,
    baseCap,
    days,
    isTargetingAll,
    states,
    hasMultiLocations,
    employmentFilters,
    hasNarrowFilters,
  } = params;

  const ownerAdjustment = input.advertiserEmail ? 1 : 0;
  const globalUsers = adjustOwnerPoolCount(counts.globalCount, ownerAdjustment);
  const countryUsers = adjustOwnerPoolCount(counts.countryCount, ownerAdjustment);
  let strictUsers = adjustOwnerPoolCount(counts.strictCount, ownerAdjustment);

  const locationPrecision = classifyLocationPrecision(input);
  const hasLocationSelected = locationPrecision !== "none";
  const hasFineLocation = locationPrecision === "city";

  if (!isTargetingAll) {
    // Apply conservative demographic selectivity for encrypted DOB / multi-location / employment / city-LGA filters
    const ageSpan = parseAgeSpan(input.ageRange);
    const ageFactor = ageSpan <= 10 ? 0.3 : ageSpan <= 22 ? 0.5 : ageSpan <= 40 ? 0.72 : 1.0;
    const empFactor = employmentFilters.length > 0 ? 0.5 : 1.0;
    const locFactor =
      locationPrecision === "city"
        ? 0.22
        : hasMultiLocations && states.length === 0
        ? 0.35
        : 1.0;
    strictUsers = Math.floor(strictUsers * ageFactor * empFactor * locFactor);
  }

  // Compute stage deliverable volumes honoring pacing and Rollover cap expansion (+1 Stage 1, +2 Stage 2).
  // Safety and privacy buffering is handled in one place via reserveFactor ([0.80..0.90]) inside
  // quantizeDeliverableCapacity; avoid an extra 0.95 multiplier here so high-frequency orders on small
  // active pools (e.g. 10 users × 550x for 3,750 attentions) are not double-discounted.
  const strictCapPerUser = baseCap <= 100 ? Math.min(baseCap, days * 6) : baseCap;
  const stage1CapPerUser =
    baseCap <= 100
      ? Math.min(Math.min(102, baseCap + 1), Math.max(days, 3) * 6)
      : Math.min(MAX_FREQUENCY_CAP, baseCap + 1);
  const stage2CapPerUser =
    baseCap <= 100
      ? Math.min(Math.min(102, baseCap + 2), Math.max(days, 7) * 6)
      : Math.min(MAX_FREQUENCY_CAP, baseCap + 2);

  const strictRaw = Math.floor(strictUsers * strictCapPerUser);
  const stage1Raw = Math.floor(countryUsers * stage1CapPerUser);
  const stage2Raw = Math.floor(globalUsers * stage2CapPerUser);

  const broadenedRaw = Math.max(strictRaw, stage1Raw, stage2Raw);

  const reserveFactor = getReserveFactor();
  const strictTier = quantizeDeliverableCapacity(strictRaw, reserveFactor);
  const maxOrderable = quantizeDeliverableCapacity(broadenedRaw, reserveFactor);

  if (requested <= 0) {
    const canPublish = maxOrderable >= 100;
    const locationAdvice =
      !canPublish && hasLocationSelected
        ? "Broaden target or pick another location."
        : null;
    return {
      telemetryAvailable: true,
      allowed: canPublish,
      canPublish,
      availability: canPublish ? "available" : "unavailable",
      status: canPublish ? "optimal" : "capped",
      requestedImpressions: requested,
      maxOrderableImpressions: maxOrderable,
      strictTierImpressions: strictTier,
      broadeningApplied: strictTier < maxOrderable,
      suggestBroadenTarget: !canPublish && hasNarrowFilters,
      suggestIncreaseFrequency: !canPublish,
      suggestChangeLocation: !canPublish && hasLocationSelected,
      locationPrecision,
      locationAdvice,
      message: canPublish
        ? "Audience available — ready to publish."
        : hasLocationSelected
        ? "Low reach here. Broaden your targeting or increase frequency, or pick another location."
        : hasNarrowFilters
        ? "Requested reach exceeds current availability for this target. Broaden your targeting or increase frequency per viewer to proceed."
        : "Requested reach exceeds current availability. Increase campaign duration or frequency per viewer to proceed.",
    };
  }

  if (requested > maxOrderable) {
    const locationAdvice = hasLocationSelected
      ? "Broaden target or pick another location."
      : null;
    return {
      telemetryAvailable: true,
      allowed: false,
      canPublish: false,
      availability: "unavailable",
      status: "capped",
      requestedImpressions: requested,
      maxOrderableImpressions: maxOrderable,
      strictTierImpressions: strictTier,
      broadeningApplied: false,
      suggestBroadenTarget: hasNarrowFilters,
      suggestIncreaseFrequency: true,
      suggestChangeLocation: hasLocationSelected,
      locationPrecision,
      locationAdvice,
      message: hasLocationSelected
        ? "Low reach here. Broaden your targeting or increase frequency, or pick another location."
        : hasNarrowFilters
        ? "Requested reach exceeds current availability for this target. Broaden your targeting or increase frequency per viewer to proceed."
        : "Requested reach exceeds current availability. Increase campaign duration or frequency per viewer to proceed.",
    };
  }

  if (requested > strictTier && maxOrderable >= requested) {
    const suggestAltLoc =
      hasFineLocation ||
      (hasLocationSelected && (countryUsers <= 1 || strictUsers <= 1 || stage1Raw < requested));
    const locationAdvice = suggestAltLoc
      ? "Broaden target or pick another location."
      : hasLocationSelected
      ? "Broaden target or increase frequency."
      : null;
    return {
      telemetryAvailable: true,
      allowed: true,
      canPublish: true,
      availability: "tight",
      status: "broadened_needed",
      requestedImpressions: requested,
      maxOrderableImpressions: maxOrderable,
      strictTierImpressions: strictTier,
      broadeningApplied: true,
      suggestBroadenTarget: hasNarrowFilters,
      suggestIncreaseFrequency: true,
      suggestChangeLocation: suggestAltLoc,
      locationPrecision,
      locationAdvice,
      message: suggestAltLoc
        ? "Tight reach here. Broaden target or pick another location."
        : hasNarrowFilters
        ? "Audience is tight for this target. Rollover will help deliver your campaign, or you can broaden targeting or increase frequency."
        : "Audience is tight at current pacing. Rollover will help deliver your campaign, or you can increase duration or frequency.",
    };
  }

  return {
    telemetryAvailable: true,
    allowed: true,
    canPublish: true,
    availability: "available",
    status: "optimal",
    requestedImpressions: requested,
    maxOrderableImpressions: maxOrderable,
    strictTierImpressions: strictTier,
    broadeningApplied: false,
    suggestBroadenTarget: false,
    suggestIncreaseFrequency: false,
    suggestChangeLocation: false,
    locationPrecision,
    locationAdvice: null,
    message: "Audience available — ready to publish.",
  };
}
