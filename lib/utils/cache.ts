export {
  atomicCheckAndAcquireEarnLock,
  releaseEarnLock,
  publishLiveBalanceUpdate,
  getCachedProfile,
  setCachedProfile,
  incrementCachedProfileBalance,
  incrementCachedMutualCount,
  evictL1ProfileCache,
  incrementCachedMonetizationClicks,
  invalidateCachedProfile,
} from "./cache/profileCache";

export {
  type CachedRecipientInfo,
  getCachedRecipient,
  setCachedRecipient,
  invalidateCachedRecipient,
} from "./cache/recipientCache";

export {
  getCachedHighlights,
  setCachedHighlights,
  invalidateTargetedHighlightCache,
  invalidateAllHighlights,
} from "./cache/highlightsCache";

export {
  getCachedUserCampaigns,
  setCachedUserCampaigns,
  invalidateCachedUserCampaigns,
  getCachedUserCampaignAnalytics,
  setCachedUserCampaignAnalytics,
} from "./cache/campaignsCache";

export {
  registerL1FeedEvictionHandler,
  registerL1HighlightsEvictionHandler,
  evictAdFromL1FeedCaches,
  invalidateSharedHighlightsPool,
} from "./cache/evictionRegistry";
