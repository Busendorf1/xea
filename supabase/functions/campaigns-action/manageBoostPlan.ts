import {
  assessAdDeliveryCapacityEdge,
  isConcreteTargetingValue,
  toPublicEdgeCapacityResponse,
} from "../_shared/adCapacity.ts";
import {
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  MAX_AD_DURATION_DAYS,
  MIN_AD_ATTENTIONS,
  resolveUserPricingCountryEdge,
} from "../_shared/adPricing.ts";
import { errorResponse } from "../_shared/cors.ts";
import { computeExtendedScheduleEdge } from "../_shared/deliveryControl.ts";

export interface BoostPlanResult {
  ok: true;
  totalCost: number;
  effectiveCostPerUnit: number;
  hlFloorNgn?: number;
  customPriorityNgn?: number;
  addImpNum: number;
  addDays: number;
  normalizedBoostFreqCap: number | undefined;
  updateFields: Record<string, unknown>;
}

export async function buildBoostPlan(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  isAdmin: boolean,
  action: "boost_ad" | "boost_highlight",
  // deno-lint-ignore no-explicit-any
  item: Record<string, any>,
  body: Record<string, unknown>,
): Promise<BoostPlanResult | { ok: false; response: Response }> {
  if (action === "boost_ad") {
    const rawAddImp = Number(
      body?.additionalImpressions ?? body?.additional_impressions ?? body?.addImpressions ?? body?.add_impressions ?? 0,
    );
    if (!Number.isFinite(rawAddImp) || rawAddImp < 0 || rawAddImp > 50_000_000) {
      return { ok: false, response: errorResponse("Invalid additional impressions amount.", 400) };
    }
    const addImpNum = Math.floor(rawAddImp);
    const rawAddDays = Number(
      body?.additionalDays ?? body?.additional_days ?? body?.addDays ?? body?.add_days ?? 0,
    );
    if (!Number.isFinite(rawAddDays) || rawAddDays < 0 || rawAddDays > MAX_AD_DURATION_DAYS) {
      return { ok: false, response: errorResponse("Invalid additional campaign days.", 400) };
    }
    const addDays = Math.floor(rawAddDays);
    const currentDays = Math.max(1, Math.min(365, Math.floor(Number(item.campaign_days || 1))));
    const extensionDaysUsed = Math.max(0, Math.min(30, Math.floor(Number(item.extension_days_used || 0))));
    const maxTotalCampaignDays = MAX_AD_DURATION_DAYS + extensionDaysUsed;
    if (addDays > 0 && currentDays + addDays > maxTotalCampaignDays) {
      return {
        ok: false,
        response: errorResponse(
          extensionDaysUsed > 0
            ? `Maximum paid campaign duration is ${MAX_AD_DURATION_DAYS} days (+${extensionDaysUsed} extended days = ${maxTotalCampaignDays} max).`
            : `Maximum campaign duration is ${MAX_AD_DURATION_DAYS} days.`,
          400,
        ),
      };
    }

    const currentImp = Math.max(0, Number(item.impressions || MIN_AD_ATTENTIONS));
    const deliveredImp = Math.max(0, Number(item.impression_count || 0));
    const remainingImp = Math.max(0, currentImp - deliveredImp);

    const userCountry = await resolveUserPricingCountryEdge(supabase, cleanEmail);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const explicitCurrency = String(body?.currency ?? "").trim().toUpperCase();
    const isExplicitUsdInput = explicitCurrency === "USD";
    const adCategory = String(item.ad_type || "individual").trim().toLowerCase();
    const floorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
    const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;

    const currentCpi = isAdmin
      ? 0
      : Math.max(adFloorRate, Number(item.cost_per_impression || item.bid_price || adFloorRate));
    const rawRequestedCpi = Number(
      body?.newCostPerImpression ?? body?.newBidPrice ?? body?.new_cpi ?? body?.bidPrice ?? currentCpi,
    );
    const requestedNewCpi = isExplicitUsdInput && rawRequestedCpi > 0
      ? convertUsdToNgnEdge(rawRequestedCpi)
      : rawRequestedCpi;
    const eps = 0.01;
    if (!isAdmin && (!Number.isFinite(requestedNewCpi) || requestedNewCpi < currentCpi - eps || requestedNewCpi < adFloorRate - eps)) {
      return {
        ok: false,
        response: errorResponse(`Boost rate cannot be below category floor (${adFloorRate}) or current CPI (${currentCpi}).`, 400),
      };
    }

    const effectiveCpi = isAdmin ? 0 : Math.round(Math.max(requestedNewCpi, currentCpi) * 10000) / 10000;
    const rawFreqCap = body?.userFrequencyCap ?? body?.user_frequency_cap;
    const normalizedBoostFreqCap =
      rawFreqCap !== undefined && rawFreqCap !== null && rawFreqCap !== "" &&
      Number.isFinite(Number(rawFreqCap)) && Number(rawFreqCap) > 0
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rawFreqCap))))
        : undefined;

    const existingFreqCap = Math.max(1, Math.min(5_000_000, Math.floor(Number(item.user_frequency_cap ?? 1))));
    const freqCapLowered = normalizedBoostFreqCap !== undefined && normalizedBoostFreqCap < existingFreqCap;
    const hasTargetingSupplied = ["country", "state", "province", "gender", "industry", "interest"].some(
      (k) => body?.[k] !== undefined,
    );
    const nextRemainingTarget = remainingImp + addImpNum;

    if (!isAdmin && nextRemainingTarget > 0 && (addImpNum > 0 || freqCapLowered || hasTargetingSupplied)) {
      const capacity = await assessAdDeliveryCapacityEdge(supabase, {
        requestedImpressions: nextRemainingTarget,
        userFrequencyCap: normalizedBoostFreqCap ?? existingFreqCap,
        campaignDays: Math.min(365, currentDays + addDays),
        targetingAll: Boolean(item.targeting_all) && !(
          isConcreteTargetingValue(body?.country) ||
          isConcreteTargetingValue(body?.state) ||
          isConcreteTargetingValue(body?.province) ||
          isConcreteTargetingValue(body?.gender)
        ),
        country: (body?.country !== undefined ? body.country : item.country) as string | string[] | null,
        state: (body?.state !== undefined ? body.state : item.state) as string | string[] | null,
        province: (body?.province !== undefined ? body.province : item.province) as string | string[] | null,
        gender: (body?.gender !== undefined ? body.gender : item.gender) as string | string[] | null,
        ageRange: (item.age_range ?? null) as number[] | string[] | string | null,
        employmentStatus: (item.employment_status ?? null) as string | string[] | null,
        industry: (body?.industry !== undefined ? body.industry : item.industry) as string[] | string | null,
        interest: (body?.interest !== undefined ? body.interest : item.interest) as string[] | string | null,
        lifestyle: (item.lifestyle ?? null) as string[] | string | null,
        behavior: (item.behavior ?? null) as string[] | string | null,
        personality: (item.personality ?? null) as string[] | string | null,
        advertiserEmail: cleanEmail,
      });
      if (capacity.telemetryAvailable && !capacity.allowed) {
        const publicCap = toPublicEdgeCapacityResponse(capacity);
        return {
          ok: false,
          response: errorResponse(publicCap.message, 400, {
            capacityCapped: true,
            canPublish: false,
            availability: publicCap.availability,
            status: publicCap.status,
            suggestBroadenTarget: publicCap.suggestBroadenTarget,
            suggestIncreaseFrequency: publicCap.suggestIncreaseFrequency,
          }),
        };
      }
    }

    const upgradeCost = effectiveCpi > currentCpi ? (effectiveCpi - currentCpi) * remainingImp : 0;
    const totalCost = isAdmin
      ? 0
      : Math.round(((addImpNum > 0 ? addImpNum * effectiveCpi : 0) + upgradeCost) * 100) / 100;

    if (!isAdmin && totalCost === 0 && effectiveCpi > currentCpi + 0.01) {
      return {
        ok: false,
        response: errorResponse(
          "Add additional impressions to increase the bid rate on a completed campaign.",
          400,
        ),
      };
    }

    const boostScheduleUpdate: Record<string, unknown> = (() => {
      if (addDays <= 0) return {};
      const sched = computeExtendedScheduleEdge(item, addDays, Date.now());
      const prevStage = Number(item.broadening_stage || 0) >= 2 ? 2 : Number(item.broadening_stage || 0) === 1 ? 1 : 0;
      const prevRollover = Boolean(item.is_rollover);
      const nextTargetImps = currentImp + addImpNum;
      const impRatio = nextTargetImps > 0 ? Math.min(1, deliveredImp / nextTargetImps) : 1;
      const allowNew = Boolean(item.allow_new_signups);
      const allowSmart = item.allow_smart_broadening !== false;
      let nextStage = prevStage;
      let nextRollover = prevRollover;
      if (sched.durationRatioAfter < 0.8) {
        nextStage = 0;
        nextRollover = false;
      } else if (sched.durationRatioAfter < 1.0) {
        nextRollover = false;
        if ((!allowSmart && !allowNew) || impRatio >= 0.8) nextStage = 0;
        else if (nextStage >= 2) nextStage = 1;
      }
      return {
        campaign_days: Math.min(365, sched.nextCampaignDays),
        scheduled_end_at: new Date(sched.nextEndMs).toISOString(),
        is_rollover: nextRollover,
        broadening_stage: nextStage,
        ...(!nextRollover
          ? {
              rollover_started_at: null,
              ...(prevRollover ? { rollover_notified_at: null } : {}),
            }
          : {}),
      };
    })();

    return {
      ok: true,
      totalCost,
      effectiveCostPerUnit: effectiveCpi,
      addImpNum,
      addDays,
      normalizedBoostFreqCap,
      updateFields: {
        impressions: currentImp + addImpNum,
        ...boostScheduleUpdate,
        ...(normalizedBoostFreqCap !== undefined ? { user_frequency_cap: normalizedBoostFreqCap } : {}),
        ...(body?.gender ? { gender: body.gender } : {}),
        ...(body?.country !== undefined ? { country: body.country } : {}),
        ...(body?.state !== undefined ? { state: body.state } : {}),
        ...(body?.province !== undefined ? { province: body.province } : {}),
        ...(body?.industry ? { industry: Array.isArray(body.industry) ? body.industry : [body.industry] } : {}),
        ...(body?.interest ? { interest: Array.isArray(body.interest) ? body.interest : [body.interest] } : {}),
        cost_per_impression: effectiveCpi,
        bid_price: isAdmin ? 0 : Math.max(Number(item.bid_price || 0), effectiveCpi),
        is_bidded: !isAdmin && Boolean(item.is_bidded || effectiveCpi > adFloorRate + eps),
        ...(isAdmin
          ? { total_cost: 0, boosted_amount: 0 }
          : totalCost > 0
          ? {
              is_boosted: true,
              boosted_amount: Number((Number(item.boosted_amount || 0) + totalCost).toFixed(2)),
              boosted_at: new Date().toISOString(),
            }
          : {}),
        is_admin_post: isAdmin || Boolean(item.is_admin_post),
        completed_at: null,
        is_paused: false,
      },
    };
  }

  const userCountry = await resolveUserPricingCountryEdge(supabase, cleanEmail);
  const hlType = String(item.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const hlFloorNgn = getCanonicalHighlightFloorRateNgnEdge(userCountry, hlType);
  const explicitCurrency = String(body?.currency ?? "").trim().toUpperCase();
  const isExplicitUsdInput = explicitCurrency === "USD";
  const rawAddDaysHl = Number(
    body?.additionalDays ?? body?.additional_days ?? body?.addDays ?? body?.add_days ?? 0,
  );
  if (!Number.isFinite(rawAddDaysHl) || rawAddDaysHl < 0 || rawAddDaysHl > MAX_AD_DURATION_DAYS) {
    return { ok: false, response: errorResponse("Invalid additional highlight days.", 400) };
  }
  const addDays = Math.floor(rawAddDaysHl);
  const currentRetargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(item.daily_retarget_cap || 1)))) : 1;
  const targetRetargetCap = hlType === "feed"
    ? Math.max(1, Math.min(3, Math.floor(Number(body?.dailyRetargetCap ?? body?.daily_retarget_cap ?? currentRetargetCap))))
    : 1;
  const retargetCost = (cap: number) => {
    let fee = hlFloorNgn;
    for (let i = 1; i < cap; i++) fee = Number((fee * 2.75).toFixed(2));
    return fee;
  };
  const tierDaily = hlType === "feed" ? retargetCost(targetRetargetCap) : hlFloorNgn;
  const prevTierDaily = hlType === "feed" ? retargetCost(currentRetargetCap) : hlFloorNgn;
  const currentDaily = item.is_bidded && Number(item.bid_price || 0) >= prevTierDaily
    ? Number(item.bid_price)
    : prevTierDaily;
  const rawCustomPriority = Number(body?.customPriorityBid ?? body?.custom_priority_bid ?? 0);
  if (!Number.isFinite(rawCustomPriority) || rawCustomPriority < 0) {
    return { ok: false, response: errorResponse("Invalid priority bid amount.", 400) };
  }
  const customPriorityNgn = rawCustomPriority > 0
    ? (isExplicitUsdInput ? convertUsdToNgnEdge(rawCustomPriority) : rawCustomPriority)
    : 0;
  const rawRequestedDaily = Number(body?.newBidPrice ?? body?.newCostPerImpression ?? currentDaily);
  if (!Number.isFinite(rawRequestedDaily) || rawRequestedDaily < 0) {
    return { ok: false, response: errorResponse("Invalid highlight daily bid rate.", 400) };
  }
  const requestedDaily = isExplicitUsdInput && rawRequestedDaily > 0
    ? convertUsdToNgnEdge(rawRequestedDaily)
    : rawRequestedDaily;
  const explicitIncrease = Number(body?.bidIncrease ?? body?.amount ?? 0);
  if (!Number.isFinite(explicitIncrease) || explicitIncrease < 0) {
    return { ok: false, response: errorResponse("Invalid bid increase amount.", 400) };
  }
  const currentDays = Math.max(1, Number(item.campaign_days || 1));
  if (currentDays + addDays > MAX_AD_DURATION_DAYS) {
    return {
      ok: false,
      response: errorResponse(`Highlights cannot exceed ${MAX_AD_DURATION_DAYS} total campaign days.`, 400),
    };
  }
  const totalHighlightDays = Math.max(1, currentDays + addDays);
  const baseDailyNgn = Math.max(currentDaily, tierDaily);
  const effectiveDaily = customPriorityNgn > 0
    ? Math.round((baseDailyNgn + customPriorityNgn / totalHighlightDays) * 100) / 100
    : Math.max(tierDaily, requestedDaily > currentDaily ? requestedDaily : currentDaily);

  const retargetUpgradeCost = hlType === "feed" && targetRetargetCap > currentRetargetCap
    ? (tierDaily - prevTierDaily) * currentDays
    : 0;
  const rateUpgradeCost = customPriorityNgn > 0
    ? customPriorityNgn
    : effectiveDaily > currentDaily
    ? (effectiveDaily - currentDaily) * currentDays
    : explicitIncrease > 0
    ? (isExplicitUsdInput ? convertUsdToNgnEdge(explicitIncrease) : explicitIncrease)
    : 0;
  const totalUpgradeCost = customPriorityNgn > 0
    ? retargetUpgradeCost + rateUpgradeCost
    : Math.max(retargetUpgradeCost, rateUpgradeCost);
  const totalCost = isAdmin
    ? 0
    : Math.round((addDays * (customPriorityNgn > 0 ? baseDailyNgn : effectiveDaily) + totalUpgradeCost) * 100) / 100;
  const createdMs = item.created_at ? new Date(String(item.created_at)).getTime() : Date.now();
  const schedStartMs = item.scheduled_start_at ? new Date(String(item.scheduled_start_at)).getTime() : NaN;
  const startMs =
    !Number.isNaN(schedStartMs) && schedStartMs > 0
      ? Math.max(createdMs, schedStartMs)
      : Number.isNaN(createdMs)
      ? Date.now()
      : createdMs;
  const curExpiry = item.expires_at
    ? new Date(String(item.expires_at)).getTime()
    : item.scheduled_end_at
    ? new Date(String(item.scheduled_end_at)).getTime()
    : NaN;
  const derivedExpiry = startMs + currentDays * 86400 * 1000;
  const baseExpiry = Math.max(
    Date.now(),
    Number.isFinite(curExpiry) ? curExpiry : 0,
    derivedExpiry,
  );
  const nextExpiryIso = addDays > 0
    ? new Date(baseExpiry + addDays * 86400 * 1000).toISOString()
    : item.expires_at || new Date(baseExpiry).toISOString();

  return {
    ok: true,
    totalCost,
    effectiveCostPerUnit: effectiveDaily,
    hlFloorNgn,
    customPriorityNgn,
    addImpNum: 0,
    addDays,
    normalizedBoostFreqCap: undefined,
    updateFields: {
      campaign_days: currentDays + addDays,
      daily_retarget_cap: targetRetargetCap,
      expires_at: nextExpiryIso,
      ...(addDays > 0 || item.scheduled_end_at ? { scheduled_end_at: nextExpiryIso } : {}),
      bid_price: isAdmin ? 0 : Math.max(effectiveDaily, currentDaily),
      is_bidded: !isAdmin && (Boolean(item.is_bidded) || effectiveDaily > hlFloorNgn + 0.01),
      ...(isAdmin
        ? { total_cost: 0, boosted_amount: 0 }
        : addDays > 0 || effectiveDaily > currentDaily || totalCost > 0
        ? {
            is_boosted: true,
            boosted_amount: Number((Number(item.boosted_amount || 0) + totalCost).toFixed(2)),
            boosted_at: new Date().toISOString(),
          }
        : {}),
      is_admin_post: isAdmin || Boolean(item.is_admin_post),
      is_paused: false,
      ...(body?.country !== undefined ? { country: body.country } : {}),
      ...(body?.state !== undefined ? { state: body.state } : {}),
      ...(body?.province !== undefined ? { province: body.province } : {}),
      ...(body?.interest
        ? { interest: Array.isArray(body.interest) ? body.interest[0] : body.interest }
        : {}),
    },
  };
}
