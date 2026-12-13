import {
  NGN_PER_USD,
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
  MAX_AD_DURATION_DAYS,
} from "../utils/currency";

export interface AdBoostQuoteInput {
  adType?: string | null;
  industry?: string | string[] | null;
  pricingCountry?: string | null;
  currentImpressions: number;
  deliveredImpressions: number;
  currentCostPerImpressionNgn?: number | null;
  currentBidPriceNgn?: number | null;
  additionalImpressions: number;
  /** Requested bid entered by user in localized currency (NGN for Nigeria, USD for Global). */
  requestedBidLocal?: number | null;
}

export interface AdBoostQuote {
  isUsd: boolean;
  pricingCountry: string | null;
  adFloorNgn: number;
  currentCostNgn: number;
  currentCostLocal: number;
  effectiveCostNgn: number;
  effectiveCostLocal: number;
  remainingImpressions: number;
  addImpressions: number;
  extraImpressionsCostNgn: number;
  bidUpgradeCostNgn: number;
  totalCostNgn: number;
  isBidUpgraded: boolean;
}

export function computeAdBoostQuote(input: AdBoostQuoteInput): AdBoostQuote {
  const pricingCountry = input.pricingCountry || null;
  const isUsd = getUserCurrency(pricingCountry) === "USD";

  const adCategory = String(
    input.adType ||
      (Array.isArray(input.industry) ? input.industry[0] : input.industry) ||
      "individual"
  )
    .trim()
    .toLowerCase();

  const baseFloorLocal = getLocalizedAdFloorRate(adCategory, pricingCountry);
  const adFloorNgn = isUsd ? convertUsdToNgn(baseFloorLocal) : baseFloorLocal;

  const storedRateNgn = Math.max(
    0,
    Number(input.currentCostPerImpressionNgn || input.currentBidPriceNgn || 0)
  );
  const currentCostNgn = Math.max(adFloorNgn, storedRateNgn || adFloorNgn);
  const currentCostLocal = isUsd
    ? Number((currentCostNgn / NGN_PER_USD).toFixed(4))
    : Number(currentCostNgn.toFixed(2));

  const rawRequestedLocal = Number(input.requestedBidLocal);
  const requestedNgn =
    Number.isFinite(rawRequestedLocal) && rawRequestedLocal > 0
      ? isUsd
        ? convertUsdToNgn(rawRequestedLocal)
        : rawRequestedLocal
      : currentCostNgn;

  const isBidUpgraded = requestedNgn > currentCostNgn + 0.0001;
  const effectiveCostNgn = isBidUpgraded
    ? Math.round(requestedNgn * 10000) / 10000
    : currentCostNgn;
  const effectiveCostLocal = isUsd
    ? Number((effectiveCostNgn / NGN_PER_USD).toFixed(4))
    : Number(effectiveCostNgn.toFixed(2));

  const remainingImpressions = Math.max(
    0,
    Math.floor(Number(input.currentImpressions || 0)) -
      Math.floor(Number(input.deliveredImpressions || 0))
  );
  const addImpressions = Math.max(0, Math.floor(Number(input.additionalImpressions || 0)));

  const extraImpressionsCostNgn =
    addImpressions > 0 ? Number((addImpressions * effectiveCostNgn).toFixed(2)) : 0;
  const bidUpgradeCostNgn =
    isBidUpgraded && remainingImpressions > 0
      ? Number(((effectiveCostNgn - currentCostNgn) * remainingImpressions).toFixed(2))
      : 0;
  const totalCostNgn = Number((extraImpressionsCostNgn + bidUpgradeCostNgn).toFixed(2));

  return {
    isUsd,
    pricingCountry,
    adFloorNgn,
    currentCostNgn,
    currentCostLocal,
    effectiveCostNgn,
    effectiveCostLocal,
    remainingImpressions,
    addImpressions,
    extraImpressionsCostNgn,
    bidUpgradeCostNgn,
    totalCostNgn,
    isBidUpgraded,
  };
}

export interface HighlightBoostQuoteInput {
  pricingCountry?: string | null;
  highlightType?: "status" | "feed" | string | null;
  campaignDays?: number | null;
  isBidded?: boolean | null;
  bidPriceNgn?: number | null;
  currentRetargetCap?: number | null;
  dailyRetargetCap?: number | null;
  additionalDays: number;
  /** Legacy absolute daily bid override (preserved for backward compatibility). */
  requestedDailyBidLocal?: number | null;
  /** Custom priority ranking bid added on top to outrank competitors (localized NGN/USD). */
  customPriorityBidLocal?: number | null;
}

export interface HighlightBoostQuote {
  isUsd: boolean;
  pricingCountry: string | null;
  highlightType: "status" | "feed";
  highlightFloorNgn: number;
  currentDays: number;
  maxExtendDays: number;
  addDays: number;
  currentRetargetCap: 1 | 2 | 3;
  targetRetargetCap: 1 | 2 | 3;
  currentDailyNgn: number;
  currentDailyLocal: number;
  effectiveDailyNgn: number;
  effectiveDailyLocal: number;
  extensionCostNgn: number;
  retargetUpgradeCostNgn: number;
  bidUpgradeCostNgn: number;
  customPriorityBidNgn: number;
  totalCostNgn: number;
  isBidUpgraded: boolean;
}

function clampRetarget(raw?: unknown): 1 | 2 | 3 {
  const n = Math.floor(Number(raw || 1));
  if (n >= 3) return 3;
  if (n === 2) return 2;
  return 1;
}

function retargetTierDailyNgn(baseDailyNgn: number, cap: 1 | 2 | 3): number {
  let fee = baseDailyNgn;
  for (let i = 1; i < cap; i++) {
    fee = Number((fee * 2.75).toFixed(2));
  }
  return fee;
}

export function computeHighlightBoostQuote(input: HighlightBoostQuoteInput): HighlightBoostQuote {
  const pricingCountry = input.pricingCountry || null;
  const isUsd = getUserCurrency(pricingCountry) === "USD";
  const highlightType = String(input.highlightType || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const highlightFloorNgn =
    highlightType === "feed"
      ? isUsd
        ? convertUsdToNgn(75)
        : 25000
      : getCanonicalHighlightFloorRateNgn(pricingCountry);

  const currentDays = Math.max(
    1,
    Math.min(MAX_AD_DURATION_DAYS, Math.floor(Number(input.campaignDays || 1)))
  );
  const maxExtendDays = Math.max(0, MAX_AD_DURATION_DAYS - currentDays);
  const addDays = Math.max(0, Math.min(maxExtendDays, Math.floor(Number(input.additionalDays || 0))));

  const currentRetargetCap = clampRetarget(input.currentRetargetCap);
  const targetRetargetCap = highlightType === "feed" ? clampRetarget(input.dailyRetargetCap ?? currentRetargetCap) : 1;

  const tierDailyNgn = highlightType === "feed"
    ? retargetTierDailyNgn(highlightFloorNgn, targetRetargetCap)
    : highlightFloorNgn;
  const prevTierDailyNgn = highlightType === "feed"
    ? retargetTierDailyNgn(highlightFloorNgn, currentRetargetCap)
    : highlightFloorNgn;

  const storedBidNgn = Number(input.bidPriceNgn || 0);
  const currentDailyNgn =
    input.isBidded && storedBidNgn >= prevTierDailyNgn ? storedBidNgn : prevTierDailyNgn;
  const currentDailyLocal = isUsd
    ? Number((currentDailyNgn / NGN_PER_USD).toFixed(2))
    : Number(currentDailyNgn.toFixed(2));

  const hasCustomPriorityField =
    input.customPriorityBidLocal !== undefined && input.customPriorityBidLocal !== null;

  if (hasCustomPriorityField) {
    const rawCustomLocal = Math.max(0, Number(input.customPriorityBidLocal || 0));
    const customPriorityBidNgn = Number.isFinite(rawCustomLocal)
      ? Math.round((isUsd ? convertUsdToNgn(rawCustomLocal) : rawCustomLocal) * 100) / 100
      : 0;
    const isBidUpgraded = customPriorityBidNgn > 0;
    const baseDailyNgn = Math.max(currentDailyNgn, tierDailyNgn);
    const totalHighlightDays = Math.max(1, currentDays + addDays);
    const amortizedPriorityPerDay =
      customPriorityBidNgn > 0 ? Number((customPriorityBidNgn / totalHighlightDays).toFixed(2)) : 0;
    const effectiveDailyNgn = Math.round((baseDailyNgn + amortizedPriorityPerDay) * 100) / 100;
    const effectiveDailyLocal = isUsd
      ? Number((effectiveDailyNgn / NGN_PER_USD).toFixed(2))
      : Number(effectiveDailyNgn.toFixed(2));

    const extensionCostNgn = addDays > 0 ? Number((addDays * baseDailyNgn).toFixed(2)) : 0;
    const retargetUpgradeCostNgn =
      highlightType === "feed" && targetRetargetCap > currentRetargetCap
        ? Number(((tierDailyNgn - prevTierDailyNgn) * currentDays).toFixed(2))
        : 0;
    const bidUpgradeCostNgn = customPriorityBidNgn;
    const totalCostNgn = Number((extensionCostNgn + retargetUpgradeCostNgn + bidUpgradeCostNgn).toFixed(2));

    return {
      isUsd,
      pricingCountry,
      highlightType,
      highlightFloorNgn,
      currentDays,
      maxExtendDays,
      addDays,
      currentRetargetCap,
      targetRetargetCap,
      currentDailyNgn,
      currentDailyLocal,
      effectiveDailyNgn,
      effectiveDailyLocal,
      extensionCostNgn,
      retargetUpgradeCostNgn,
      bidUpgradeCostNgn,
      customPriorityBidNgn,
      totalCostNgn,
      isBidUpgraded,
    };
  }

  const rawRequestedLocal = Number(input.requestedDailyBidLocal);
  const requestedNgn =
    Number.isFinite(rawRequestedLocal) && rawRequestedLocal > 0
      ? isUsd
        ? convertUsdToNgn(rawRequestedLocal)
        : rawRequestedLocal
      : Math.max(currentDailyNgn, tierDailyNgn);

  const isBidUpgraded = requestedNgn > currentDailyNgn + 0.0001;
  const effectiveDailyNgn = isBidUpgraded
    ? Math.round(requestedNgn * 100) / 100
    : Math.max(currentDailyNgn, tierDailyNgn);
  const effectiveDailyLocal = isUsd
    ? Number((effectiveDailyNgn / NGN_PER_USD).toFixed(2))
    : Number(effectiveDailyNgn.toFixed(2));

  const extensionCostNgn = addDays > 0 ? Number((addDays * effectiveDailyNgn).toFixed(2)) : 0;
  const retargetUpgradeCostNgn =
    highlightType === "feed" && targetRetargetCap > currentRetargetCap
      ? Number(((tierDailyNgn - prevTierDailyNgn) * currentDays).toFixed(2))
      : 0;
  const bidUpgradeCostNgn = isBidUpgraded
    ? Number(((effectiveDailyNgn - currentDailyNgn) * currentDays).toFixed(2))
    : 0;
  const totalCostNgn = Number((extensionCostNgn + Math.max(retargetUpgradeCostNgn, bidUpgradeCostNgn)).toFixed(2));

  return {
    isUsd,
    pricingCountry,
    highlightType,
    highlightFloorNgn,
    currentDays,
    maxExtendDays,
    addDays,
    currentRetargetCap,
    targetRetargetCap,
    currentDailyNgn,
    currentDailyLocal,
    effectiveDailyNgn,
    effectiveDailyLocal,
    extensionCostNgn,
    retargetUpgradeCostNgn,
    bidUpgradeCostNgn,
    customPriorityBidNgn: 0,
    totalCostNgn,
    isBidUpgraded,
  };
}
