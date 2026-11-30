import {
  assessAdDeliveryCapacityEdge,
  isConcreteTargetingValue,
  toPublicEdgeCapacityResponse,
} from "../_shared/adCapacity.ts";
import {
  applyProductSalesSubsidyEdge,
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  isVerifiedSubscriberProductLinkEdge,
  MAX_AD_DURATION_DAYS,
  MIN_AD_ATTENTIONS,
  resolveUserPricingCountryEdge,
} from "../_shared/adPricing.ts";
import { errorResponse } from "../_shared/cors.ts";

export interface BoostPlanResult {
  ok: true;
  totalCost: number;
  effectiveCostPerUnit: number;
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
    const addImpNum = Math.max(
      0,
      Math.floor(Number(body?.additionalImpressions ?? body?.additional_impressions ?? body?.addImpressions ?? body?.add_impressions ?? 0)),
    );
    const addDays = Math.max(0, Math.floor(Number(body?.additionalDays ?? body?.additional_days ?? body?.addDays ?? body?.add_days ?? 0)));
    const currentDays = Math.max(1, Number(item.campaign_days || 1));
    if (addDays > 0 && currentDays + addDays > MAX_AD_DURATION_DAYS) {
      return { ok: false, response: errorResponse(`Maximum campaign duration is ${MAX_AD_DURATION_DAYS} days.`, 400) };
    }

    const currentImp = Math.max(0, Number(item.impressions || MIN_AD_ATTENTIONS));
    const deliveredImp = Math.max(0, Number(item.impression_count || 0));
    const remainingImp = Math.max(0, currentImp - deliveredImp);

    const userCountry = await resolveUserPricingCountryEdge(supabase, cleanEmail);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const adCategory = String(item.ad_type || "individual").trim().toLowerCase();
    const baseFloorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
    const subsidyQualified = adCategory === "product_sales"
      ? await isVerifiedSubscriberProductLinkEdge(supabase, item.product_cta_link)
      : false;
    const floorLocal = subsidyQualified ? applyProductSalesSubsidyEdge(baseFloorLocal) : baseFloorLocal;
    const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;

    const currentCpi = isAdmin
      ? 0
      : Math.max(adFloorRate, Number(item.cost_per_impression || item.bid_price || adFloorRate));
    const rawRequestedCpi = Number(
      body?.newCostPerImpression ?? body?.newBidPrice ?? body?.new_cpi ?? body?.bidPrice ?? currentCpi,
    );
    const requestedNewCpi = isUsdUser && rawRequestedCpi > 0 && rawRequestedCpi < 50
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
        campaignDays: Math.min(MAX_AD_DURATION_DAYS, currentDays + addDays),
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

    return {
      ok: true,
      totalCost,
      effectiveCostPerUnit: effectiveCpi,
      addImpNum,
      addDays,
      normalizedBoostFreqCap,
      updateFields: {
        impressions: currentImp + addImpNum,
        ...(addDays > 0 ? { campaign_days: currentDays + addDays } : {}),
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
        total_cost: isAdmin ? 0 : Number(item.total_cost || 0) + totalCost,
        is_admin_post: isAdmin || Boolean(item.is_admin_post),
        completed_at: null,
        is_paused: false,
      },
    };
  }

  const userCountry = await resolveUserPricingCountryEdge(supabase, cleanEmail);
  const hlFloorNgn = getCanonicalHighlightFloorRateNgnEdge(userCountry);
  const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
  const addDays = Math.max(0, Math.floor(Number(body?.additionalDays ?? body?.additional_days ?? body?.addDays ?? body?.add_days ?? 0)));
  const currentDaily = item.is_bidded && Number(item.bid_price || 0) >= hlFloorNgn
    ? Number(item.bid_price)
    : hlFloorNgn;
  const rawRequestedDaily = Number(body?.newBidPrice ?? body?.newCostPerImpression ?? currentDaily);
  const requestedDaily = isUsdUser && rawRequestedDaily > 0 && rawRequestedDaily < 500
    ? convertUsdToNgnEdge(rawRequestedDaily)
    : rawRequestedDaily;
  const effectiveDaily = requestedDaily > currentDaily ? requestedDaily : currentDaily;
  const explicitIncrease = Number(body?.bidIncrease ?? body?.amount ?? 0);
  const currentDays = Math.max(1, Number(item.campaign_days || 1));
  if (currentDays + addDays > MAX_AD_DURATION_DAYS) {
    return {
      ok: false,
      response: errorResponse(`Highlights cannot exceed ${MAX_AD_DURATION_DAYS} total campaign days.`, 400),
    };
  }

  const rateUpgradeCost = effectiveDaily > currentDaily
    ? (effectiveDaily - currentDaily) * currentDays
    : explicitIncrease > 0
    ? (isUsdUser && explicitIncrease < 500 ? convertUsdToNgnEdge(explicitIncrease) : explicitIncrease)
    : 0;
  const totalCost = isAdmin ? 0 : Math.round((addDays * effectiveDaily + rateUpgradeCost) * 100) / 100;
  const curExpiry = item.expires_at ? new Date(item.expires_at).getTime() : Date.now();
  const baseExpiry = Number.isFinite(curExpiry) ? Math.max(curExpiry, Date.now()) : Date.now();

  return {
    ok: true,
    totalCost,
    effectiveCostPerUnit: effectiveDaily,
    addImpNum: 0,
    addDays,
    normalizedBoostFreqCap: undefined,
    updateFields: {
      campaign_days: currentDays + addDays,
      expires_at: addDays > 0 ? new Date(baseExpiry + addDays * 86400 * 1000).toISOString() : item.expires_at,
      bid_price: isAdmin ? 0 : Math.max(effectiveDaily, currentDaily),
      is_bidded: !isAdmin && (Boolean(item.is_bidded) || effectiveDaily > hlFloorNgn + 0.01),
      total_cost: isAdmin ? 0 : Number(item.total_cost || 0) + totalCost,
      is_admin_post: isAdmin || Boolean(item.is_admin_post),
      is_paused: false,
    },
  };
}
