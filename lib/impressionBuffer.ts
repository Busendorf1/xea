import { runTwoPhaseImpressionAndClickFlush } from "./ads/impressionFlushWorker";
import {
  CLICK_BUFFER_REDIS_KEYS,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_ADDS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
  REDIS_KEY_POLL_VOTES,
} from "./impressions/constants";
import { drainL1CoalescedBuffers } from "./impressions/coalescer";
import { flushHighlightImpressionsBufferToDB } from "./impressions/highlightBuffer";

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
export async function flushImpressionBuffersToDB(): Promise<{ flushedImpressions: number; flushedClicks: number }> {
  const result = await runTwoPhaseImpressionAndClickFlush({
    drainL1: drainL1CoalescedBuffers,
    redisKeyImpressions: REDIS_KEY_IMPRESSIONS,
    redisKeyMutualImpressions: REDIS_KEY_MUTUAL_IMPRESSIONS,
    clickBufferRedisKeys: CLICK_BUFFER_REDIS_KEYS,
    redisKeyPollVotes: REDIS_KEY_POLL_VOTES,
    redisKeyMutualAdds: REDIS_KEY_MUTUAL_ADDS,
  });
  await flushHighlightImpressionsBufferToDB().catch(() => 0);
  return result;
}
