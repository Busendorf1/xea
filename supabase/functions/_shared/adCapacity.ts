// Shared Edge Helper: Opaque Broadening-Aware Ad Delivery Capacity Estimator
// Never exposes raw user counts or unquantized segment sizes.

import {
  adjustOwnerPoolCount,
  applyExactCaseFilter,
  CAPACITY_WILDCARDS,
  classifyEdgeLocationPrecision,
  type CachedEdgeCounts,
  type EdgeAdCapacityAssessment,
  type EdgeAdCapacityInput,
  type EdgePublicAdCapacityResponse,
  type EdgePublicCapacityAvailability,
  getEdgeL1Counts,
  getEdgeReserveFactor,
  isConcreteTargetingValue,
  MAX_CAPACITY_TOKEN_LEN,
  normalizeTokenList,
  parseAgeSpan,
  quantizeDeliverableCapacity,
  setEdgeL1Counts,
  toPublicEdgeCapacityResponse,
} from "./adCapacityHelpers.ts";

export {
  adjustOwnerPoolCount,
  isConcreteTargetingValue,
  toPublicEdgeCapacityResponse,
  type EdgeAdCapacityAssessment,
  type EdgeAdCapacityInput,
  type EdgePublicAdCapacityResponse,
  type EdgePublicCapacityAvailability,
};

async function runHeadCountQueryEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  // deno-lint-ignore no-explicit-any
  applyFilters: (q: any) => any,
): Promise<{ available: boolean; count: number }> {
  try {
    const usersTable = supabase?.from?.("users");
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

export async function assessAdDeliveryCapacityEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  input: EdgeAdCapacityInput,
): Promise<EdgeAdCapacityAssessment> {
  const requested = Math.max(0, Math.floor(Number(input.requestedImpressions) || 0));
  const baseCap = Math.max(1, Math.min(5_000_000, Math.floor(Number(input.userFrequencyCap) || 1)));
  const days = Math.max(1, Math.min(365, Math.floor(Number(input.campaignDays) || 1)));
  const isTargetingAll = Boolean(input.targetingAll);
  const unmonetizedOnly = Boolean(input.unmonetizedOnly);

  const countries = normalizeTokenList(input.country);
  const states = [
    ...normalizeTokenList(input.state),
    ...(typeof input.province === "string" && !input.province.includes(";") && !input.province.includes(",")
      ? normalizeTokenList(input.province)
      : []),
  ];
  const hasMultiLocations =
    typeof input.province === "string" &&
    (input.province.includes(";") || input.province.includes(","));
  const genders = normalizeTokenList(input.gender);

  const industries = normalizeTokenList(input.industry);
  const interests = normalizeTokenList(input.interest);
  const lifestyles = normalizeTokenList(input.lifestyle);
  const behaviors = normalizeTokenList(input.behavior);
  const personalities = normalizeTokenList(input.personality);
  const employmentFilters = normalizeTokenList(input.employmentStatus);

  let primaryCountry: string | null = null;
  if (!isTargetingAll && countries.length === 1) {
    primaryCountry = countries[0];
  } else if (
    !isTargetingAll &&
    typeof input.province === "string" &&
    input.province.includes(";")
  ) {
    const countryTokens = Array.from(
      new Set(
        input.province
          .slice(0, 1000)
          .split(";")
          .slice(0, 50)
          .map((e) => e.split(",").pop()?.trim().toLowerCase().slice(0, MAX_CAPACITY_TOKEN_LEN) || "")
          .filter((c) => c && !CAPACITY_WILDCARDS.has(c)),
      ),
    );
    if (countryTokens.length === 1) {
      primaryCountry = countryTokens[0];
    }
  }

  const primaryState = !isTargetingAll && states.length === 1 ? states[0] : null;
  const primaryGender = !isTargetingAll && genders.length === 1 ? genders[0] : null;
  const hasNarrowFilters =
    !isTargetingAll &&
    (countries.length > 0 ||
      states.length > 0 ||
      genders.length > 0 ||
      hasMultiLocations ||
      interests.length > 0 ||
      industries.length > 0 ||
      lifestyles.length > 0 ||
      behaviors.length > 0 ||
      personalities.length > 0 ||
      employmentFilters.length > 0 ||
      parseAgeSpan(input.ageRange) <= 40);

  const sortTokens = (arr: string[]) => [...arr].sort();
  const filterKey = JSON.stringify({
    isTargetingAll,
    unmonetizedOnly,
    primaryCountry,
    primaryState,
    primaryGender,
    interests: isTargetingAll ? [] : sortTokens(interests),
    industries: isTargetingAll ? [] : sortTokens(industries),
    lifestyles: isTargetingAll ? [] : sortTokens(lifestyles),
    behaviors: isTargetingAll ? [] : sortTokens(behaviors),
    personalities: isTargetingAll ? [] : sortTokens(personalities),
  });

  let counts: CachedEdgeCounts | null = getEdgeL1Counts(supabase, filterKey);

  if (!counts && typeof supabase?.rpc === "function") {
    try {
      const rpcParams: Record<string, unknown> = {
        p_country: primaryCountry,
        p_state: primaryState,
        p_gender: primaryGender,
        p_interest: !isTargetingAll && interests.length > 0 ? interests : null,
        p_industry: !isTargetingAll && industries.length > 0 ? industries : null,
        p_lifestyle: !isTargetingAll && lifestyles.length > 0 ? lifestyles : null,
        p_behavior: !isTargetingAll && behaviors.length > 0 ? behaviors : null,
        p_personality: !isTargetingAll && personalities.length > 0 ? personalities : null,
      };
      if (unmonetizedOnly) {
        rpcParams.p_unmonetized_only = true;
      }
      let { data: rpcData, error: rpcErr } = await supabase.rpc(
        "get_ad_capacity_counts",
        rpcParams,
      );
      let usedLegacyAllUsersFallback = false;
      if (
        rpcErr &&
        unmonetizedOnly &&
        (String(rpcErr.code || "") === "PGRST202" ||
          String(rpcErr.code || "") === "42883" ||
          String(rpcErr.message || "").toLowerCase().includes("p_unmonetized_only"))
      ) {
        delete rpcParams.p_unmonetized_only;
        const retry = await supabase.rpc("get_ad_capacity_counts", rpcParams);
        rpcData = retry.data;
        rpcErr = retry.error;
        usedLegacyAllUsersFallback = true;
      }

      if (
        !rpcErr &&
        rpcData &&
        rpcData.available === true &&
        typeof rpcData.global_users === "number" &&
        Number.isFinite(rpcData.global_users)
      ) {
        const globalCount = Math.max(0, Math.floor(rpcData.global_users));
        const countryCount = Math.max(
          0,
          Math.floor(typeof rpcData.country_users === "number" ? rpcData.country_users : globalCount),
        );
        const strictCount = Math.max(
          0,
          Math.floor(typeof rpcData.strict_users === "number" ? rpcData.strict_users : countryCount),
        );
        counts = { globalCount, countryCount, strictCount };
        if (!usedLegacyAllUsersFallback) {
          setEdgeL1Counts(supabase, filterKey, counts);
        }
      }
    } catch {
      // Fallback below
    }
  }

  if (!counts) {
    // deno-lint-ignore no-explicit-any
    const withUnmon = (q: any) => {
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
    const globalRes = await runHeadCountQueryEdge(supabase, (q) => withUnmon(q));
    if (!globalRes.available) {
      return {
        telemetryAvailable: false,
        allowed: true,
        canPublish: true,
        availability: "available",
        status: "unavailable",
        requestedImpressions: requested,
        maxOrderableImpressions: 5_000_000,
        strictTierImpressions: 5_000_000,
        broadeningApplied: false,
        suggestBroadenTarget: false,
        suggestIncreaseFrequency: false,
        message: "Audience availability check temporarily unavailable.",
      };
    }

    const globalCount = globalRes.count;
    let countryCount = globalCount;

    if (primaryCountry) {
      const countryRes = await runHeadCountQueryEdge(supabase, (q) =>
        applyExactCaseFilter(withUnmon(q), "country", primaryCountry),
      );
      if (countryRes.available) countryCount = countryRes.count;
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
        const strictRes = await runHeadCountQueryEdge(supabase, (q) => {
          let next = withUnmon(q);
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
        if (strictRes.available) strictCount = strictRes.count;
      }
    }

    counts = { globalCount, countryCount, strictCount };
    setEdgeL1Counts(supabase, filterKey, counts);
  }

  const ownerAdjustment = input.advertiserEmail ? 1 : 0;
  const globalUsers = adjustOwnerPoolCount(counts.globalCount, ownerAdjustment);
  const countryUsers = adjustOwnerPoolCount(counts.countryCount, ownerAdjustment);
  let strictUsers = adjustOwnerPoolCount(counts.strictCount, ownerAdjustment);

  const locationPrecision = classifyEdgeLocationPrecision(input);
  const hasLocationSelected = locationPrecision !== "none";
  const hasFineLocation = locationPrecision === "city";

  if (!isTargetingAll) {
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

  const strictCapPerUser = baseCap <= 100 ? Math.min(baseCap, days * 6) : baseCap;
  const stage1CapPerUser =
    baseCap <= 100
      ? Math.min(Math.min(102, baseCap + 1), Math.max(days, 3) * 6)
      : Math.min(5_000_000, baseCap + 1);
  const stage2CapPerUser =
    baseCap <= 100
      ? Math.min(Math.min(102, baseCap + 2), Math.max(days, 7) * 6)
      : Math.min(5_000_000, baseCap + 2);

  const strictRaw = Math.floor(strictUsers * strictCapPerUser);
  const stage1Raw = Math.floor(countryUsers * stage1CapPerUser);
  const stage2Raw = Math.floor(globalUsers * stage2CapPerUser);

  const reserveFactor = await getEdgeReserveFactor();
  const strictTier = quantizeDeliverableCapacity(strictRaw, reserveFactor);
  const maxOrderable = quantizeDeliverableCapacity(
    Math.max(strictRaw, stage1Raw, stage2Raw),
    reserveFactor,
  );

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
