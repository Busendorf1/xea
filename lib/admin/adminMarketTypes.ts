export type CampaignLifecycleStatus = "active" | "paused" | "pending" | "concluded";

export interface AdFinancialSummary {
  id: string;
  userEmail: string;
  adType: string;
  categoryLabel: string;
  title: string;
  status: CampaignLifecycleStatus;
  sourceTable: string;
  isAdminPost: boolean;
  isBidded: boolean;
  bidPrice: number;
  baseBudget: number;
  boostedAmount: number;
  totalBudget: number;
  consumedSpend: number;
  remainingCirculation: number;
  progressPercent: number;
  totalViews: number;
  targetImpressions: number;
  totalCtaClicks: number;
  ctr: number;
  costPerImpression: number;
  effectiveCpc: number | null;
  estimatedPlatformFeeMin: number;
  pollTotalVotes: number;
  fraudIntercepted: number;
  mutualAddsCount: number;
  bookmarkCount?: number;
  pinCount?: number;
  createdAt: string | null;
  completedAt: string | null;
  country: string | null;
  raw: Record<string, any>;
}

export interface CategoryCirculationRow {
  category: string;
  label: string;
  isHighlightRow: boolean;
  activeAdsCount: number;
  concludedAdsCount: number;
  pendingAdsCount: number;
  inCirculation: number;
  beingSpentCommitted: number;
  beingSpentConsumed: number;
  spentSoFar: number;
  shareOfCirculationPct: number;
  totalViews: number;
  totalCtaClicks: number;
  ctr: number;
  avgCpi: number;
  worthOfAttention: number;
  worthPerView: number;
  totalFocusSeconds: number;
}

export type DemandHeatLevel = "Quiet" | "Steady" | "High" | "Surging";

export interface CategoryMarketBoardRow {
  category: string;
  label: string;
  floorRate: number;
  highestBid: number;
  activeBidsCount: number;
  demandHeat: DemandHeatLevel;
  changePct: number;
  activeBoostSpend: number;
}

export interface BoostHighlightPriceIndex {
  highlightFloorRate: number;
  activeBoostClearingRate: number;
  activeBoostedCount: number;
  demandHeat: DemandHeatLevel;
  changePct: number;
}

export interface MarketRateSnapshot {
  floorPrice: number;
  highestBid: number;
  totalBids: number;
}

export interface AdvertiserProfileLite {
  email: string;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  business_name?: string | null;
  profileImage?: string | null;
  country?: string | null;
  monetized?: unknown;
  atw_tier?: string | null;
  balance?: number | string | null;
  withdrawal?: number | string | null;
}

export interface AdvertiserLeaderboardEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  isMonetized: boolean;
  totalSpend: number;
  activeSpendCommitted: number;
  activeSpendConsumed: number;
  activeRemainingCirculation: number;
  concludedSpend: number;
  activeAdsCount: number;
  concludedAdsCount: number;
  totalAdsCount: number;
  isCurrentlyRunning: boolean;
  totalViews: number;
  totalCtaClicks: number;
  ctr: number;
  categories: string[];
  ads: AdFinancialSummary[];
}

export interface PlatformFinancialSummary {
  inCirculationTotal: number;
  beingSpentCommitted: number;
  beingSpentConsumed: number;
  pendingApprovalBudget: number;
  spentSoFarDelivered: number;
  concludedAdsSpend: number;
  grossBookedVolume: number;
  highlightsSpend: number;
  // Total Platform Money Pools / GDP
  platformGdpTotal: number;
  totalAdsVolume: number;
  adsBoostedSpend: number;
  activeHighlightsSpend: number;
  pendingHighlightsBudget: number;
  pendingHighlightsCount: number;
  concludedHighlightsSpend: number;
  highlightsBoostedSpend: number;
  totalHighlightsVolume: number;
  // Bidding & Boosted Pools
  adsBiddedSpend: number;
  biddedAdsCount: number;
  highlightsBiddedSpend: number;
  biddedHighlightsCount: number;
  activeBiddingPoolWorth: number;
  totalBiddingPoolWorth: number;
  totalBoostedPoolWorth: number;
  totalBidAndBoostPoolWorth: number;
  // Revenue & Pool Splits
  platformEarnedRealized: number;
  platformTotalEarnedIncludingHighlights: number;
  platformFee15Benchmark: number;
  netCompanyAdFee13_5Pct: number;
  affiliatePool1_5Pct: number;
  agentFollowerPoolEarned: number;
  unmonetizedPlatformEarned: number;
  unmonetizedViewsCount: number;
  platformEarningAccruingMinFee: number;
  platformEarningToday: number;
  platformEarning7d: number;
  platformEarning30d: number;
  // Attention Valuation
  totalWorthOfAttention: number;
  totalPaidViews: number;
  totalAttentionSeconds: number;
  avgWorthPerView: number;
  avgWorthPerAttentionMinute: number;
  worthPerSecond: number;
  worthOfOneAttention: number;
  worthOf16Seconds: number;
  worthOf60Seconds: number;
  worthOf1Hour: number;
  worthOf1Day: number;
  worthOf1Week: number;
  worthOf1Month: number;
  // User Payouts
  totalPaidOutWithdrawals: number;
  totalEarningsCredited: number;
  yetToBePaidOutWalletBalances: number;
  yetToBePaidOutPendingWithdrawals: number;
  yetToBePaidOutActiveEarnerPool: number;
  totalUnpaidLiability: number;
  forfeitedAbsorbed: number;
  treasuryBalance: number;
  activeAdsCount: number;
  concludedAdsCount: number;
  pendingAdsCount: number;
  activeHighlightsCount: number;
  totalAdvertisersCount: number;
  activeAdvertisersCount: number;
}

export interface AdAudienceUserEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  atwTier: string | null;
  isMonetized: boolean;
  views: number;
  clicked: boolean;
  clickChannels: Array<{ clickType: string; count: number }>;
  totalClicks: number;
  votedPoll: boolean;
  pollOptionIndex: number | null;
  focusSeconds: number;
  focusIsEstimated: boolean;
  totalEarned: number;
  lastActiveAt: string | null;
}

export interface AdAudienceSummary {
  uniqueViewers: number;
  uniqueClickers: number;
  uniqueEarners: number;
  totalViews: number;
  totalCtaClicksLogged: number;
  totalFocusSeconds: number;
  avgFocusSecondsPerViewer: number;
  totalPaidToEarners: number;
  ctaPerUserTrackingActive: boolean;
}

export interface AdAudienceIntelligence {
  summary: AdAudienceSummary;
  viewers: AdAudienceUserEntry[];
  clickers: AdAudienceUserEntry[];
  topTimeSpent: AdAudienceUserEntry[];
  topEarners: AdAudienceUserEntry[];
}

export interface TopListenerEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  atwTier: string | null;
  isMonetized: boolean;
  totalEarned: number;
  platformRetainedRevenue: number;
  totalFocusSeconds: number;
  focusIsEstimated: boolean;
  totalViews: number;
  totalClicks: number;
  buyClicks: number;
  walletBalance: number;
  totalWithdrawn: number;
  lastActiveAt: string | null;
}
