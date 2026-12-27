import redisConnection from "../redis";
import { getPendingFraudInterceptedDeltas } from "../security/fraudTelemetry";
import { getMutualTargetCount } from "../ads/mutualTargets";
import {
  CanonicalClickType,
  CLICK_BUFFER_REDIS_KEYS,
  CLICK_TYPE_TO_COLUMN,
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  isRedisAvailable,
  l1InFlightClicks,
  l1InFlightHighlightImpressions,
  l1InFlightMutualSeen,
  l1InFlightSeen,
  l1PendingClicks,
  l1PendingMutualSeen,
  l1PendingSeen,
  REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
  REDIS_KEY_IMPRESSIONS,
  REDIS_KEY_MUTUAL_IMPRESSIONS,
} from "./constants";
import { getPendingHighlightImpressionDeltas } from "./highlightBuffer";

/**
 * Overlays any in-flight L1 coalesced click or impression deltas onto a campaign row
 * so /myAds always reflects 100% real-time counts with 0ms lag even during viral bursts.
 */
export function overlayPendingBufferedDeltas<T extends Record<string, any>>(item: T): T {
  if (!item || !item.id) return item;
  const adId = String(item.id);
  const pendingClicks = l1PendingClicks.get(adId);
  const inFlightClicks = l1InFlightClicks.get(adId);
  const pendingSeenDelta = (l1PendingSeen.get(adId)?.delta || 0) + (l1InFlightSeen.get(adId) || 0);
  const pendingMutualSeenDelta =
    (l1PendingMutualSeen.get(adId)?.delta || 0) + (l1InFlightMutualSeen.get(adId) || 0);

  if (!pendingClicks && !inFlightClicks && pendingSeenDelta <= 0 && pendingMutualSeenDelta <= 0) {
    return item;
  }

  const clone: Record<string, any> = { ...item };
  if (pendingSeenDelta > 0) {
    clone.impression_count = Number(clone.impression_count || 0) + pendingSeenDelta;
  }
  if (pendingMutualSeenDelta > 0) {
    const mutualCap = getMutualTargetCount(clone);
    const rawMutual = Number(clone.mutual_impression_count || 0) + pendingMutualSeenDelta;
    clone.mutual_impression_count = mutualCap > 0 ? Math.min(mutualCap, rawMutual) : rawMutual;
  }
  for (const clickSource of [pendingClicks, inFlightClicks]) {
    if (!clickSource) continue;
    for (const [ct, delta] of Object.entries(clickSource)) {
      if (delta && delta > 0) {
        const col = CLICK_TYPE_TO_COLUMN[ct as CanonicalClickType];
        if (col) {
          clone[col] = Number(clone[col] || 0) + delta;
        }
      }
    }
  }
  return clone as T;
}

/**
 * Reads pending in-memory / in-Redis impression buffer deltas for a list of ad IDs
 * so read endpoints (/api/campaigns, /myAds, /api/admin/campaigns) always reflect 100% real-time counts.
 */
export async function getPendingImpressionDeltas(
  adIds: string[],
  options: { includeL1?: boolean } = {}
): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  if (!adIds || adIds.length === 0) return result;

  const cleanAdIds = Array.from(new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanAdIds.length === 0) return result;

  // 1. Overlay L1 pending + in-flight seen counts unless caller already applied overlayPendingBufferedDeltas
  if (options.includeL1 !== false) {
    for (const id of cleanAdIds) {
      const l1Delta = (l1PendingSeen.get(id)?.delta || 0) + (l1InFlightSeen.get(id) || 0);
      if (l1Delta > 0) {
        result[id] = (result[id] || 0) + l1Delta;
      }
    }
  }

  // 2. Overlay Redis buffer counts routed deterministically to exact shard + legacy key
  if (isRedisAvailable() && redisConnection) {
    try {
      const keyToIds = new Map<string, string[]>();
      for (const id of cleanAdIds) {
        for (const sk of getBufferRoutedAndLegacyKeys(REDIS_KEY_IMPRESSIONS, id)) {
          const list = keyToIds.get(sk);
          if (list) list.push(id);
          else keyToIds.set(sk, [id]);
        }
      }
      const ops = Array.from(keyToIds.entries());
      let rowsByOp: Array<Array<string | null> | null> = [];
      if (ops.length > 1 && typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const [sk, ids] of ops) pipe.hmget(sk, ...ids);
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByOp = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByOp = await Promise.all(
          ops.map(([sk, ids]) => redisConnection.hmget(sk, ...ids).catch(() => null))
        );
      }
      for (let opIdx = 0; opIdx < ops.length; opIdx++) {
        const ids = ops[opIdx][1];
        const redisCounts = rowsByOp[opIdx];
        if (!Array.isArray(redisCounts)) continue;
        for (let i = 0; i < ids.length; i++) {
          const raw = redisCounts[i];
          if (raw) {
            const count = parseInt(raw, 10);
            if (!isNaN(count) && count > 0) {
              result[ids[i]] = (result[ids[i]] || 0) + count;
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Reads pending in-memory / in-Redis separate mutual impression deltas (`buffer:ad_mutual_impressions`).
 */
export async function getPendingMutualImpressionDeltas(
  adIds: string[],
  options: { includeL1?: boolean } = {}
): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  if (!adIds || adIds.length === 0) return result;

  const cleanAdIds = Array.from(new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanAdIds.length === 0) return result;

  if (options.includeL1 !== false) {
    for (const id of cleanAdIds) {
      const l1Delta =
        (l1PendingMutualSeen.get(id)?.delta || 0) + (l1InFlightMutualSeen.get(id) || 0);
      if (l1Delta > 0) {
        result[id] = (result[id] || 0) + l1Delta;
      }
    }
  }

  if (isRedisAvailable() && redisConnection) {
    try {
      const keyToIds = new Map<string, string[]>();
      for (const id of cleanAdIds) {
        for (const sk of getBufferRoutedAndLegacyKeys(REDIS_KEY_MUTUAL_IMPRESSIONS, id)) {
          const list = keyToIds.get(sk);
          if (list) list.push(id);
          else keyToIds.set(sk, [id]);
        }
      }
      const ops = Array.from(keyToIds.entries());
      let rowsByOp: Array<Array<string | null> | null> = [];
      if (ops.length > 1 && typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const [sk, ids] of ops) pipe.hmget(sk, ...ids);
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByOp = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByOp = await Promise.all(
          ops.map(([sk, ids]) => redisConnection.hmget(sk, ...ids).catch(() => null))
        );
      }
      for (let opIdx = 0; opIdx < ops.length; opIdx++) {
        const ids = ops[opIdx][1];
        const redisCounts = rowsByOp[opIdx];
        if (!Array.isArray(redisCounts)) continue;
        for (let i = 0; i < ids.length; i++) {
          const raw = redisCounts[i];
          if (raw) {
            const count = parseInt(raw, 10);
            if (!isNaN(count) && count > 0) {
              result[ids[i]] = (result[ids[i]] || 0) + count;
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Reads pending in-memory / in-Redis CTA click deltas across all canonical click buffer hashes
 * so /myAds (/api/campaigns) displays 100% real-time CTA counts before the 1-minute flush cron runs.
 */
export async function getPendingClickDeltas(
  adIds: string[],
  options: { includeL1?: boolean } = {}
): Promise<Record<string, Partial<Record<CanonicalClickType, number>>>> {
  const result: Record<string, Partial<Record<CanonicalClickType, number>>> = {};
  if (!adIds || adIds.length === 0) return result;

  const addDelta = (adId: string, clickType: CanonicalClickType, delta: number) => {
    if (!delta || delta <= 0) return;
    if (!result[adId]) result[adId] = {};
    result[adId][clickType] = (result[adId][clickType] || 0) + delta;
  };

  const cleanAdIds = Array.from(new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanAdIds.length === 0) return result;

  // 1. Overlay L1 pending + in-flight clicks unless caller already applied overlayPendingBufferedDeltas
  if (options.includeL1 !== false) {
    for (const id of cleanAdIds) {
      for (const l1Clicks of [l1PendingClicks.get(id), l1InFlightClicks.get(id)]) {
        if (!l1Clicks) continue;
        for (const [ct, count] of Object.entries(l1Clicks)) {
          if (count && count > 0) {
            addDelta(id, ct as CanonicalClickType, count);
          }
        }
      }
    }
  }

  // 2. Overlay Redis click buffer hashes routed deterministically to exact shard + legacy key
  if (isRedisAvailable() && redisConnection) {
    try {
      const clickOps: Array<{ clickType: CanonicalClickType; hashKey: string; ids: string[] }> = [];
      for (const [ct, baseKey] of Object.entries(CLICK_BUFFER_REDIS_KEYS) as Array<[CanonicalClickType, string]>) {
        const keyToIds = new Map<string, string[]>();
        for (const id of cleanAdIds) {
          for (const hashKey of getBufferRoutedAndLegacyKeys(baseKey, id)) {
            const list = keyToIds.get(hashKey);
            if (list) list.push(id);
            else keyToIds.set(hashKey, [id]);
          }
        }
        for (const [hashKey, ids] of keyToIds.entries()) {
          clickOps.push({ clickType: ct, hashKey, ids });
        }
      }
      let rowsByOp: Array<Array<string | null> | null> = [];

      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const { hashKey, ids } of clickOps) {
          pipe.hmget(hashKey, ...ids);
        }
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByOp = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByOp = await Promise.all(
          clickOps.map(({ hashKey, ids }) => redisConnection.hmget(hashKey, ...ids).catch(() => null))
        );
      }

      for (let cIdx = 0; cIdx < clickOps.length; cIdx++) {
        const { clickType, ids } = clickOps[cIdx];
        const values = rowsByOp[cIdx];
        if (!Array.isArray(values)) continue;
        for (let i = 0; i < ids.length; i++) {
          const raw = values[i];
          if (raw) {
            const count = parseInt(raw, 10);
            if (!isNaN(count) && count > 0) {
              addDelta(ids[i], clickType, count);
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Overlays pending L1 + Redis impression, click, and fraud interception deltas onto a list
 * of campaign records and attaches canonical derived fields (`seen`, `total_clicks`, `ctr`,
 * `remaining_impressions`, `progress_percent`, `total_spend`, `effective_cpc`, `fraud_intercepted_count`)
 * so `/myads`, `/api/campaigns`, `/api/campaigns/details`, `/api/admin/campaigns`, and `/api/admin/ad-details`
 * display identical real-time counts with zero lag or flicker.
 */
export interface PrefetchedCampaignMetricDeltas {
  pendingImps?: Record<string, number>;
  pendingMutualImps?: Record<string, number>;
  pendingClicks?: Record<string, Partial<Record<CanonicalClickType, number>>>;
  pendingFraud?: Record<string, number>;
}

export async function overlayPendingCampaignMetrics<T extends Record<string, any>>(
  items: T[],
  options: {
    includeFraud?: boolean;
    includeL1?: boolean;
    todayUtc?: string;
    prefetchedDeltas?: PrefetchedCampaignMetricDeltas;
  } = {}
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return items;

  const adIds = Array.from(
    new Set(items.map((item) => (item && item.id ? String(item.id).trim() : "")).filter(Boolean))
  );
  const includeL1 = options.includeL1 !== false;
  const includeFraud = options.includeFraud !== false;
  const todayUtc = options.todayUtc || new Date().toISOString().slice(0, 10);
  const prefetched = options.prefetchedDeltas;

  const [pendingImps, pendingMutualImps, pendingClicks, pendingFraud] = await Promise.all([
    prefetched?.pendingImps !== undefined
      ? Promise.resolve(prefetched.pendingImps)
      : adIds.length > 0
      ? getPendingImpressionDeltas(adIds, { includeL1 }).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    prefetched?.pendingMutualImps !== undefined
      ? Promise.resolve(prefetched.pendingMutualImps)
      : adIds.length > 0
      ? getPendingMutualImpressionDeltas(adIds, { includeL1 }).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    prefetched?.pendingClicks !== undefined
      ? Promise.resolve(prefetched.pendingClicks)
      : adIds.length > 0
      ? getPendingClickDeltas(adIds, { includeL1 }).catch(
          () => ({} as Record<string, Partial<Record<CanonicalClickType, number>>>)
        )
      : Promise.resolve({} as Record<string, Partial<Record<CanonicalClickType, number>>>),
    prefetched?.pendingFraud !== undefined
      ? Promise.resolve(prefetched.pendingFraud)
      : includeFraud && adIds.length > 0
      ? getPendingFraudInterceptedDeltas(adIds).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
  ]);

  const clickCols = Object.values(CLICK_TYPE_TO_COLUMN);

  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const adId = item.id ? String(item.id).trim() : "";
    const impDelta = adId ? Math.max(0, Number(pendingImps[adId] || 0)) : 0;
    const mutualImpDelta = adId ? Math.max(0, Number(pendingMutualImps[adId] || 0)) : 0;
    const clickMap = adId ? pendingClicks[adId] : undefined;
    const fraudDelta = adId ? Math.max(0, Number(pendingFraud[adId] || 0)) : 0;

    const next: Record<string, any> = { ...item };

    const baseImp = Math.max(0, Number(next.impression_count ?? next.seen ?? 0));
    const liveImp = baseImp + impDelta;
    next.impression_count = liveImp;
    next.seen = liveImp;

    const mutualTargetCount = getMutualTargetCount(next);
    const baseMutualImp = Math.max(0, Number(next.mutual_impression_count ?? 0));
    const rawLiveMutualImp = baseMutualImp + mutualImpDelta;
    const liveMutualImp =
      mutualTargetCount > 0 ? Math.min(mutualTargetCount, rawLiveMutualImp) : rawLiveMutualImp;
    next.mutual_impression_count = liveMutualImp;
    next.mutual_target_count = mutualTargetCount;

    // Normalize stale daily_impression_count then overlay today's pending impression delta
    const isStaleResetDate =
      Boolean(next.last_reset_date) && String(next.last_reset_date).slice(0, 10) < todayUtc;
    const baseDailyImp = isStaleResetDate ? 0 : Math.max(0, Number(next.daily_impression_count || 0));
    next.daily_impression_count = baseDailyImp + impDelta;
    if (impDelta > 0) {
      next.last_reset_date = todayUtc;
    }

    if (clickMap) {
      for (const [ct, delta] of Object.entries(clickMap)) {
        if (delta && delta > 0) {
          const col = CLICK_TYPE_TO_COLUMN[ct as CanonicalClickType];
          if (col) {
            next[col] = Math.max(0, Number(next[col] || 0)) + delta;
          }
        }
      }
    }

    let totalClicks = 0;
    for (const col of clickCols) {
      totalClicks += Math.max(0, Number(next[col] || 0));
    }
    const targetImps = Math.max(0, Number(next.impressions || 0));
    const totalDeliveredViews = liveImp + liveMutualImp;
    const totalTargetViews = targetImps + mutualTargetCount;
    const ctr =
      totalDeliveredViews > 0 ? Number(((totalClicks / totalDeliveredViews) * 100).toFixed(2)) : 0;
    const baseSpend = next.is_admin_post
      ? 0
      : Number((Math.max(0, Number(next.total_cost || 0)) + Math.max(0, Number(next.boosted_amount || 0))).toFixed(2));
    const effectiveCpc = !next.is_admin_post && totalClicks > 0 ? Number((baseSpend / totalClicks).toFixed(2)) : null;

    next.total_impression_count = totalDeliveredViews;
    next.total_target_impressions = totalTargetViews;
    next.total_clicks = totalClicks;
    next.ctr = ctr;
    next.clicks_poll = Math.max(0, Number(next.clicks_poll || 0));
    if (Array.isArray(next.poll_options) || typeof next.poll_options === "string") {
      let opts: string[] = [];
      if (Array.isArray(next.poll_options)) {
        opts = next.poll_options.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
      } else if (typeof next.poll_options === "string" && next.poll_options.trim().startsWith("[")) {
        try {
          const parsed = JSON.parse(next.poll_options);
          if (Array.isArray(parsed)) opts = parsed.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
        } catch {}
      }
      next.poll_options = opts;
      if (opts.length >= 2) {
        let rawCounts: unknown[] = [];
        if (Array.isArray(next.poll_vote_counts)) {
          rawCounts = next.poll_vote_counts;
        } else if (typeof next.poll_vote_counts === "string" && next.poll_vote_counts.trim().startsWith("[")) {
          try {
            const parsedCounts = JSON.parse(next.poll_vote_counts);
            if (Array.isArray(parsedCounts)) rawCounts = parsedCounts;
          } catch {}
        }
        const normalizedCounts = opts.map((_, i) => Math.max(0, Math.floor(Number(rawCounts[i]) || 0)));
        const sumCounts = normalizedCounts.reduce((s, n) => s + n, 0);
        next.poll_vote_counts = normalizedCounts;
        next.poll_total_votes = Math.max(sumCounts, Math.max(0, Math.floor(Number(next.poll_total_votes) || 0)));
      } else {
        next.poll_vote_counts = [];
        next.poll_total_votes = 0;
      }
    }
    next.remaining_impressions = Math.max(0, targetImps - liveImp);
    next.progress_percent = targetImps > 0 ? Math.min(100, Math.round((liveImp / targetImps) * 100)) : 0;
    next.total_spend = baseSpend;
    next.effective_cpc = effectiveCpc;
    next.fraud_intercepted_count = Math.max(0, Number(next.fraud_intercepted_count || 0)) + fraudDelta;
    next._pendingMetricsOverlaid = true;

    return next as T;
  });
}

/**
 * Overlays pending L1 + Redis highlight impression deltas onto highlight items
 * and sets canonical `impression_count` and `views` aliases.
 */
export async function overlayPendingHighlightMetrics<T extends Record<string, any>>(
  items: T[]
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return items;

  const hlIds = Array.from(
    new Set(items.map((item) => (item && item.id ? String(item.id).trim() : "")).filter(Boolean))
  );
  const pendingMap =
    hlIds.length > 0
      ? await getPendingHighlightImpressionDeltas(hlIds).catch(() => ({} as Record<string, number>))
      : ({} as Record<string, number>);

  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const id = item.id ? String(item.id).trim() : "";
    const delta = id ? Math.max(0, Number(pendingMap[id] || 0)) : 0;
    const base = Math.max(0, Number(item.impression_count ?? 0), Number(item.views ?? 0));
    const live = base + delta;
    return {
      ...item,
      impression_count: live,
      views: live,
    } as T;
  });
}

const GLOBAL_PENDING_HSCAN_COUNT = 200;
const GLOBAL_PENDING_HSCAN_MAX_ITERATIONS = 25;

async function sumHashValuesBounded(hashKey: string): Promise<number> {
  let sum = 0;
  if (typeof (redisConnection as any).hscan === "function") {
    let cursor = "0";
    for (let iter = 0; iter < GLOBAL_PENDING_HSCAN_MAX_ITERATIONS; iter++) {
      const res = await (redisConnection as any)
        .hscan(hashKey, cursor, "COUNT", GLOBAL_PENDING_HSCAN_COUNT)
        .catch(() => null);
      if (!Array.isArray(res) || res.length < 2) break;
      const nextCursor = String(res[0] ?? "0");
      const pairs = Array.isArray(res[1]) ? res[1] : [];
      for (let i = 1; i < pairs.length; i += 2) {
        const n = parseInt(String(pairs[i]), 10);
        if (!isNaN(n) && n > 0) sum += n;
      }
      if (nextCursor === "0") break;
      cursor = nextCursor;
    }
    return sum;
  }
  if (typeof redisConnection.hgetall === "function") {
    const hash = await redisConnection.hgetall(hashKey).catch(() => null);
    if (hash && typeof hash === "object") {
      for (const raw of Object.values(hash)) {
        const n = parseInt(String(raw), 10);
        if (!isNaN(n) && n > 0) sum += n;
      }
    }
  }
  return sum;
}

/**
 * Aggregates un-flushed L1 + Redis impression, per-channel click, and highlight impression totals
 * for `/api/admin/stats` real-time KPI parity.
 *
 * When `adIds` (or `{ adIds, highlightIds }`) are provided, uses targeted `HMGET` via a single
 * Redis pipeline across only the needed hashes instead of scanning all 12 hashes.
 * When no specific IDs are passed, uses bounded `HSCAN` batching (`COUNT 200`, capped at 25
 * iterations per hash) and falls back to `HGETALL` only when `hscan` is unavailable on the client.
 */
export async function getGlobalPendingMetricsTotals(
  filter?: string[] | { adIds?: string[]; highlightIds?: string[] }
): Promise<{
  pendingImpressions: number;
  pendingClicks: number;
  pendingClicksByType: Record<CanonicalClickType, number>;
  pendingHighlightImpressions: number;
}> {
  const pendingClicksByType: Record<CanonicalClickType, number> = {
    phone: 0,
    whatsapp: 0,
    website: 0,
    share: 0,
    email: 0,
    product_cta: 0,
    ios: 0,
    android: 0,
    watch_now: 0,
    read_more: 0,
    poll: 0,
  };
  let pendingImpressions = 0;
  let pendingHighlightImpressions = 0;

  const rawAdIds = Array.isArray(filter) ? filter : filter?.adIds;
  const rawHighlightIds = Array.isArray(filter) ? undefined : filter?.highlightIds;
  const cleanAdIds = Array.isArray(rawAdIds)
    ? Array.from(new Set(rawAdIds.map((id) => String(id || "").trim()).filter(Boolean)))
    : [];
  const cleanHighlightIds = Array.isArray(rawHighlightIds)
    ? Array.from(new Set(rawHighlightIds.map((id) => String(id || "").trim()).filter(Boolean)))
    : [];
  const hasTargetedIds = cleanAdIds.length > 0 || cleanHighlightIds.length > 0;

  if (hasTargetedIds) {
    for (const id of cleanAdIds) {
      const pendingBatch = l1PendingSeen.get(id);
      if (pendingBatch && pendingBatch.delta > 0) pendingImpressions += pendingBatch.delta;
      const inFlightDelta = l1InFlightSeen.get(id) || 0;
      if (inFlightDelta > 0) pendingImpressions += inFlightDelta;
      for (const map of [l1PendingClicks, l1InFlightClicks]) {
        const perType = map.get(id);
        if (!perType) continue;
        for (const [ct, count] of Object.entries(perType)) {
          if (count && count > 0 && ct in pendingClicksByType) {
            pendingClicksByType[ct as CanonicalClickType] += count;
          }
        }
      }
    }
    for (const hlId of cleanHighlightIds) {
      const delta = l1InFlightHighlightImpressions.get(hlId) || 0;
      if (delta > 0) pendingHighlightImpressions += delta;
    }
  } else {
    for (const batch of l1PendingSeen.values()) {
      if (batch.delta > 0) pendingImpressions += batch.delta;
    }
    for (const delta of l1InFlightSeen.values()) {
      if (delta > 0) pendingImpressions += delta;
    }
    for (const map of [l1PendingClicks, l1InFlightClicks]) {
      for (const perType of map.values()) {
        for (const [ct, count] of Object.entries(perType)) {
          if (count && count > 0 && ct in pendingClicksByType) {
            pendingClicksByType[ct as CanonicalClickType] += count;
          }
        }
      }
    }
    for (const delta of l1InFlightHighlightImpressions.values()) {
      if (delta > 0) pendingHighlightImpressions += delta;
    }
  }

  if (isRedisAvailable() && redisConnection) {
    const clickEntries = Object.entries(CLICK_BUFFER_REDIS_KEYS) as Array<[CanonicalClickType, string]>;

    if (hasTargetedIds) {
      try {
        type TargetedOp =
          | { kind: "impressions"; hashKey: string; ids: string[] }
          | { kind: "highlights"; hashKey: string; ids: string[] }
          | { kind: "click"; clickType: CanonicalClickType; hashKey: string; ids: string[] };

        const pushRoutedOps = (
          kind: "impressions" | "highlights" | "click",
          baseKey: string,
          ids: string[],
          clickType?: CanonicalClickType
        ) => {
          const keyToIds = new Map<string, string[]>();
          for (const id of ids) {
            for (const hashKey of getBufferRoutedAndLegacyKeys(baseKey, id)) {
              const list = keyToIds.get(hashKey);
              if (list) list.push(id);
              else keyToIds.set(hashKey, [id]);
            }
          }
          for (const [hashKey, groupIds] of keyToIds.entries()) {
            if (kind === "click" && clickType) {
              ops.push({ kind: "click", clickType, hashKey, ids: groupIds });
            } else if (kind === "impressions") {
              ops.push({ kind: "impressions", hashKey, ids: groupIds });
            } else if (kind === "highlights") {
              ops.push({ kind: "highlights", hashKey, ids: groupIds });
            }
          }
        };

        const ops: TargetedOp[] = [];
        if (cleanAdIds.length > 0) {
          pushRoutedOps("impressions", REDIS_KEY_IMPRESSIONS, cleanAdIds);
          for (const [ct, baseKey] of clickEntries) {
            pushRoutedOps("click", baseKey, cleanAdIds, ct);
          }
        }
        if (cleanHighlightIds.length > 0) {
          pushRoutedOps("highlights", REDIS_KEY_HIGHLIGHT_IMPRESSIONS, cleanHighlightIds);
        }

        let rows: Array<Array<string | null> | null> = [];
        if (typeof redisConnection.pipeline === "function") {
          const pipe = redisConnection.pipeline();
          for (const op of ops) {
            pipe.hmget(op.hashKey, ...op.ids);
          }
          const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
          if (Array.isArray(pipeRes)) {
            rows = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
          }
        } else if (typeof redisConnection.hmget === "function") {
          rows = await Promise.all(
            ops.map((op) => redisConnection.hmget(op.hashKey, ...op.ids).catch(() => null))
          );
        }

        for (let idx = 0; idx < ops.length; idx++) {
          const vals = rows[idx];
          if (!Array.isArray(vals)) continue;
          let sum = 0;
          for (const raw of vals) {
            if (!raw) continue;
            const n = parseInt(String(raw), 10);
            if (!isNaN(n) && n > 0) sum += n;
          }
          if (sum <= 0) continue;
          const op = ops[idx];
          if (op.kind === "impressions") {
            pendingImpressions += sum;
          } else if (op.kind === "highlights") {
            pendingHighlightImpressions += sum;
          } else {
            pendingClicksByType[op.clickType] += sum;
          }
        }
      } catch {}
    } else if (
      typeof (redisConnection as any).hscan === "function" ||
      typeof redisConnection.hgetall === "function"
    ) {
      try {
        const impKeys = getBufferReadKeys(REDIS_KEY_IMPRESSIONS);
        const hlKeys = getBufferReadKeys(REDIS_KEY_HIGHLIGHT_IMPRESSIONS);
        const clickOps: Array<{ ct: CanonicalClickType; hashKey: string }> = [];
        for (const [ct, baseKey] of clickEntries) {
          for (const hashKey of getBufferReadKeys(baseKey)) {
            clickOps.push({ ct, hashKey });
          }
        }
        const [impSums, hlSums, clickSums] = await Promise.all([
          Promise.all(impKeys.map((k) => sumHashValuesBounded(k))),
          Promise.all(hlKeys.map((k) => sumHashValuesBounded(k))),
          Promise.all(clickOps.map(({ hashKey }) => sumHashValuesBounded(hashKey))),
        ]);

        for (const sum of impSums) {
          if (sum > 0) pendingImpressions += sum;
        }
        for (const sum of hlSums) {
          if (sum > 0) pendingHighlightImpressions += sum;
        }
        clickOps.forEach(({ ct }, idx) => {
          const sum = clickSums[idx];
          if (sum > 0) {
            pendingClicksByType[ct] += sum;
          }
        });
      } catch {}
    }
  }

  const pendingClicks = Object.values(pendingClicksByType).reduce((sum, n) => sum + n, 0);
  return {
    pendingImpressions,
    pendingClicks,
    pendingClicksByType,
    pendingHighlightImpressions,
  };
}
