import { runTwoPhaseImpressionAndClickFlush } from "./ads/impressionFlushWorker";
import {
  CLICK_BUFFER_REDIS_KEYS,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_ADDS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
  REDIS_KEY_POLL_VOTES,
  REDIS_KEY_USER_AD_IMPRESSIONS,
  REDIS_KEY_USER_CLICK_PROGRESS,
} from "./impressions/constants";
import { drainL1CoalescedBuffers } from "./impressions/coalescer";
import { flushHighlightImpressionsBufferToDB } from "./impressions/highlightBuffer";
import { flushPendingFraudIntercepted } from "./security/fraudTelemetry";

/**
 * High-Throughput Impression & Click Buffer for 100M+ Users.
 * Orchestrator + re-export barrel preserving 100% of existing exports, types, and constants.
 */

export type { CanonicalClickType } from "./impressions/constants";
export {
  CLICK_TYPE_TO_COLUMN,
  CLICK_BUFFER_REDIS_KEYS,
} from "./impressions/constants";

export {
  reserveAdBudgetSlot,
  releaseAdBudgetSlot,
  invalidateAdBudgetCache,
} from "./impressions/budgetReservation";

export {
  recordL1UserAdImpression,
  getL1UserAdImpressions,
} from "./impressions/l1UserCache";

export {
  bufferAdImpression,
  bufferAdMutualImpression,
  bufferAdClick,
  bufferAdPollVote,
  bufferAdMutualAdd,
  bufferUserAdImpression,
  bufferUserClickProgress,
} from "./impressions/bufferWrites";

export {
  recordCoalescedAdSeen,
  recordCoalescedAdClick,
  drainL1CoalescedBuffers,
} from "./impressions/coalescer";

export {
  bufferHighlightImpression,
  getPendingHighlightImpressionDeltas,
} from "./impressions/highlightBuffer";

export {
  overlayPendingBufferedDeltas,
  getPendingImpressionDeltas,
  getPendingMutualImpressionDeltas,
  getPendingClickDeltas,
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
  getGlobalPendingMetricsTotals,
} from "./impressions/metricsOverlay";

/**
 * Bulk Flush Worker: Flushes accumulated Redis impression & click counts to PostgreSQL safely.
 * Guarantees Zero Data Loss via Two-Phase In-Flight Archiving & Rollback.
 */
export async function flushImpressionBuffersToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{
  flushedImpressions: number;
  flushedClicks: number;
  flushedUserAdImpressions?: number;
  flushedUserClickProgress?: number;
  aborted?: boolean;
}> {
  const result = await runTwoPhaseImpressionAndClickFlush({
    drainL1: drainL1CoalescedBuffers,
    redisKeyImpressions: REDIS_KEY_IMPRESSIONS,
    redisKeyMutualImpressions: REDIS_KEY_MUTUAL_IMPRESSIONS,
    clickBufferRedisKeys: CLICK_BUFFER_REDIS_KEYS,
    redisKeyPollVotes: REDIS_KEY_POLL_VOTES,
    redisKeyMutualAdds: REDIS_KEY_MUTUAL_ADDS,
    redisKeyUserAdImpressions: REDIS_KEY_USER_AD_IMPRESSIONS,
    redisKeyUserClickProgress: REDIS_KEY_USER_CLICK_PROGRESS,
    shouldAbort: options?.shouldAbort,
  });
  if (!result.aborted && !options?.shouldAbort?.()) {
    await Promise.allSettled([
      flushHighlightImpressionsBufferToDB({ shouldAbort: options?.shouldAbort }).catch(() => 0),
      flushPendingFraudIntercepted().catch(() => 0),
    ]);
  }
  return result;
}
