// Barrel re-exporting all Admin Market Metrics types and pure aggregation functions.
export type {
  CampaignLifecycleStatus,
  AdFinancialSummary,
  CategoryCirculationRow,
  DemandHeatLevel,
  CategoryMarketBoardRow,
  BoostHighlightPriceIndex,
  MarketRateSnapshot,
  AdvertiserProfileLite,
  AdvertiserLeaderboardEntry,
  PlatformFinancialSummary,
  AdAudienceUserEntry,
  AdAudienceSummary,
  AdAudienceIntelligence,
  TopListenerEntry,
} from "./adminMarketTypes";

export {
  isMonetizedFlag,
  resolveDisplayName,
  getRowTotalClicks,
  computeAdFinancials,
  dedupeCampaignRows,
  computeHighlightFinancials,
} from "./adminMarketPrimitives";

export {
  aggregateCategoryCirculation,
  aggregateAdvertiserLeaderboard,
  computePlatformFinancialSummary,
} from "./adminMarketAggregators";

export {
  estimateFocusSecondsFromEarning,
  mergeAdAudienceEntries,
  aggregateTopListeners,
} from "./adminMarketAudience";

export {
  normalizeMarketCategorySlug,
  computeDemandHeat,
  computeCategoryMarketBoard,
  computeBoostHighlightPriceIndex,
} from "./adminMarketBoard";
