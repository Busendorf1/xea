import {
  NGN_PER_USD,
  applyProductSalesSubsidy,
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
  const standardFloorNgn = isUsd ? convertUsdToNgn(baseFloorLocal) : baseFloorLocal;
  const subsidizedFloorLocal = applyProductSalesSubsidy(baseFloorLocal);
  const subsidizedFloorNgn = isUsd ? convertUsdToNgn(subsidizedFloorLocal) : subsidizedFloorLocal;

  const storedRateNgn = Math.max(
    0,
    Number(input.currentCostPerImpressionNgn || input.currentBidPriceNgn || 0)
  );
  const isSubsidizedProductAd =
    adCategory === "product_sales" &&
    storedRateNgn > 0 &&
    storedRateNgn < standardFloorNgn - 0.01 &&
    storedRateNgn >= subsidizedFloorNgn - 0.05;

  const adFloorNgn = isSubsidizedProductAd ? subsidizedFloorNgn : standardFloorNgn;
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
  campaignDays?: number | null;
  isBidded?: boolean | null;
  bidPriceNgn?: number | null;
  additionalDays: number;
  /** Requested daily bid entered by user in localized currency (NGN for Nigeria, USD for Global). */
  requestedDailyBidLocal?: number | null;
}

export interface HighlightBoostQuote {
  isUsd: boolean;
  pricingCountry: string | null;
  highlightFloorNgn: number;
  currentDays: number;
  maxExtendDays: number;
  addDays: number;
  currentDailyNgn: number;
  currentDailyLocal: number;
  effectiveDailyNgn: number;
  effectiveDailyLocal: number;
  extensionCostNgn: number;
  bidUpgradeCostNgn: number;
  totalCostNgn: number;
  isBidUpgraded: boolean;
}

export function computeHighlightBoostQuote(input: HighlightBoostQuoteInput): HighlightBoostQuote {
  const pricingCountry = input.pricingCountry || null;
  const isUsd = getUserCurrency(pricingCountry) === "USD";
  const highlightFloorNgn = getCanonicalHighlightFloorRateNgn(pricingCountry);

  const currentDays = Math.max(
    1,
    Math.min(MAX_AD_DURATION_DAYS, Math.floor(Number(input.campaignDays || 1)))
  );
  const maxExtendDays = Math.max(0, MAX_AD_DURATION_DAYS - currentDays);
  const addDays = Math.max(0, Math.min(maxExtendDays, Math.floor(Number(input.additionalDays || 0))));

  const storedBidNgn = Number(input.bidPriceNgn || 0);
  const currentDailyNgn =
    input.isBidded && storedBidNgn >= highlightFloorNgn ? storedBidNgn : highlightFloorNgn;
  const currentDailyLocal = isUsd
    ? Number((currentDailyNgn / NGN_PER_USD).toFixed(2))
    : Number(currentDailyNgn.toFixed(2));

  const rawRequestedLocal = Number(input.requestedDailyBidLocal);
  const requestedNgn =
    Number.isFinite(rawRequestedLocal) && rawRequestedLocal > 0
      ? isUsd
        ? convertUsdToNgn(rawRequestedLocal)
        : rawRequestedLocal
      : currentDailyNgn;

  const isBidUpgraded = requestedNgn > currentDailyNgn + 0.0001;
  const effectiveDailyNgn = isBidUpgraded
    ? Math.round(requestedNgn * 100) / 100
    : currentDailyNgn;
  const effectiveDailyLocal = isUsd
    ? Number((effectiveDailyNgn / NGN_PER_USD).toFixed(2))
    : Number(effectiveDailyNgn.toFixed(2));

  const extensionCostNgn = addDays > 0 ? Number((addDays * effectiveDailyNgn).toFixed(2)) : 0;
  const bidUpgradeCostNgn = isBidUpgraded
    ? Number(((effectiveDailyNgn - currentDailyNgn) * currentDays).toFixed(2))
    : 0;
  const totalCostNgn = Number((extensionCostNgn + bidUpgradeCostNgn).toFixed(2));

  return {
    isUsd,
    pricingCountry,
    highlightFloorNgn,
    currentDays,
    maxExtendDays,
    addDays,
    currentDailyNgn,
    currentDailyLocal,
    effectiveDailyNgn,
    effectiveDailyLocal,
    extensionCostNgn,
    bidUpgradeCostNgn,
    totalCostNgn,
    isBidUpgraded,
  };
}
