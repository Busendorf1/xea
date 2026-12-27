import redisConnection, { isRedisReady } from "@/lib/redis";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import type { ClientTimeframe } from "@/lib/analytics/clientAnalyticsDefs";

export const L1_TTL_MS = 10_000; // 10s L1 in-memory TTL cache
export const L2_REDIS_TTL_SECONDS = 25; // 25s shared Redis L2 cache
const MAX_L1_ENTRIES = 2000;

interface L1Entry<T> {
  value: T;
  expiresAt: number;
}

const l1Cache = new Map<string, L1Entry<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();

export const DB_GRANULARITY_BY_RANGE: Record<ClientTimeframe, string> = {
  "1H": "minute",
  "24H": "hour",
  "7D": "day",
  "30D": "day",
  "1Y": "month",
  ALL: "year",
};

export const AD_COLS_PRIMARY =
  "id, user_email, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, created_at, completed_at";
export const AD_COLS_FALLBACK = [
  "id, user_email, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, created_at, completed_at",
  "id, user_email, cost_per_impression, total_cost, impressions, impression_count, created_at, completed_at",
  "id, user_email, cost_per_impression, total_cost, impressions, created_at",
];
export const HL_COLS_PRIMARY =
  "id, user_email, is_admin_post, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, impression_count, total_clicks, created_at";
export const HL_COLS_FALLBACK = [
  "id, user_email, is_admin_post, bid_price, total_cost, campaign_days, impression_count, total_clicks, created_at",
  "id, user_email, total_cost, created_at",
];

export function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export function applyCaseInsensitiveEmailFilter(q: any, col: string, emailLower: string) {
  return q.eq(col, emailLower);
}

export function matchesEmail(raw: unknown, emailLower: string): boolean {
  return String(raw || "").trim().toLowerCase() === emailLower;
}

function getFromL1<T>(key: string, nowMs: number = Date.now()): T | null {
  const hit = l1Cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= nowMs) {
    l1Cache.delete(key);
    return null;
  }
  return hit.value as T;
}

function setInL1<T>(key: string, value: T, ttlMs: number = L1_TTL_MS): void {
  if (l1Cache.has(key)) {
    l1Cache.delete(key);
  } else if (l1Cache.size >= MAX_L1_ENTRIES) {
    const oldest = l1Cache.keys().next().value;
    if (oldest) l1Cache.delete(oldest);
  }
  l1Cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function clearClientAnalyticsCaches(): void {
  l1Cache.clear();
  inFlightRequests.clear();
}

export async function withCoalescedCache<T>(
  l1Key: string,
  redisKey: string,
  loader: () => Promise<T>,
  options?: { l1TtlMs?: number; redisTtlSeconds?: number }
): Promise<T> {
  const l1TtlMs = options?.l1TtlMs ?? L1_TTL_MS;
  const redisTtlSeconds = options?.redisTtlSeconds ?? L2_REDIS_TTL_SECONDS;
  const nowMs = Date.now();
  const l1Hit = getFromL1<T>(l1Key, nowMs);
  if (l1Hit !== null) {
    return l1Hit;
  }

  const existingInFlight = inFlightRequests.get(l1Key);
  if (existingInFlight) {
    return existingInFlight as Promise<T>;
  }

  const promise = (async () => {
    try {
      if (isRedisReady()) {
        try {
          const cachedRaw = await redisConnection.get(redisKey);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw) as T;
            setInL1(l1Key, parsed, l1TtlMs);
            return parsed;
          }
        } catch {
          // Fall through to DB/compute
        }
      }

      const fresh = await loader();
      setInL1(l1Key, fresh, l1TtlMs);

      if (isRedisReady()) {
        redisConnection
          .set(redisKey, JSON.stringify(fresh), "EX", redisTtlSeconds)
          .catch(() => {});
      }
      return fresh;
    } finally {
      inFlightRequests.delete(l1Key);
    }
  })();

  inFlightRequests.set(l1Key, promise);
  return promise;
}

export async function safeBoundedQuery(
  dbClient: any,
  table: string,
  selectPrimary: string,
  selectFallback: string | string[] | undefined,
  tsCol: string | null,
  windowStartIso: string | null,
  extraFilter?: (q: any) => any,
  maxRows: number = 5000
): Promise<Array<Record<string, any>>> {
  if (!dbClient || typeof dbClient.from !== "function") return [];

  const runSelect = async (cols: string) => {
    let q = dbClient.from(table).select(cols);
    if (tsCol && windowStartIso && typeof q.gte === "function") {
      q = q.gte(tsCol, windowStartIso);
    }
    if (extraFilter) q = extraFilter(q);
    if (tsCol && typeof q.order === "function") {
      q = q.order(tsCol, { ascending: false });
    }
    if (typeof q.limit === "function") q = q.limit(maxRows);
    return q;
  };

  const candidates = [
    selectPrimary,
    ...(Array.isArray(selectFallback)
      ? selectFallback
      : selectFallback
      ? [selectFallback]
      : []),
  ];

  try {
    let res: any = null;
    for (let i = 0; i < candidates.length; i++) {
      res = await runSelect(candidates[i]);
      if (!res?.error) break;
      const isMissingCol =
        res.error.code === "42703" || String(res.error.message || "").includes("does not exist");
      if (!isMissingCol) break;
    }
    if (res?.error || !Array.isArray(res?.data)) return [];
    return res.data;
  } catch {
    return [];
  }
}

export async function queryImpressionsByAdIds(
  dbClient: any,
  adIds: string[],
  selectPrimary: string,
  selectFallback: string | undefined,
  windowStartIso: string | null,
  maxRowsPerBatch: number
): Promise<Array<Record<string, any>>> {
  if (adIds.length === 0) return [];
  const capped = adIds.slice(0, 2000);
  const batchSize = 50;
  const batches: string[][] = [];
  for (let i = 0; i < capped.length; i += batchSize) {
    batches.push(capped.slice(i, i + batchSize));
  }
  const results = await Promise.all(
    batches.map((chunk) =>
      safeBoundedQuery(
        dbClient,
        "ad_impressions",
        selectPrimary,
        selectFallback,
        "last_viewed_at",
        windowStartIso,
        (q) => q.in("ad_id", chunk),
        maxRowsPerBatch
      )
    )
  );
  return results.flat();
}

function getFallbackAverage16sNgn(): number {
  const floors = Object.values(NGN_AD_RATES).filter((v) => Number.isFinite(v) && v > 0);
  if (floors.length === 0) return 76;
  // Use typical balanced baseline across commercial & personal tiers (business=76)
  const sum = floors.reduce((acc, v) => acc + v, 0);
  return round2(Math.min(sum / floors.length, NGN_AD_RATES.business || 76));
}

export async function getCachedWeightedAttention16sNgn(dbClient: any): Promise<number> {
  return withCoalescedCache<number>(
    "market:rpc_weighted_16s",
    "client:analytics:rpc_weighted_16s",
    async () => {
      try {
        if (typeof dbClient?.rpc === "function") {
          const { data, error } = await dbClient.rpc("get_industry_attention_prices");
          if (!error && Array.isArray(data) && data.length > 0) {
            let weightedSum = 0;
            let totalWeight = 0;
            for (const row of data) {
              const indKey = String(row?.industry_name || "").toLowerCase();
              const floor = NGN_AD_RATES[indKey];
              if (!floor) continue;
              const bids = Math.max(0, Number(row?.total_active_bids || 0));
              const highest = Number(row?.highest_bid || floor);
              const effectiveRate = bids > 0 ? Math.max(floor, highest) : floor;
              const weight = 1 + bids;
              weightedSum += effectiveRate * weight;
              totalWeight += weight;
            }
            if (totalWeight > 0 && weightedSum > 0) {
              return round2(weightedSum / totalWeight);
            }
          }
        }
      } catch {
        // Fallback below
      }
      return getFallbackAverage16sNgn();
    }
  );
}

export function resolveDemandBandLabel(
  score: number
): "Quiet" | "Balanced" | "Active" | "High Demand" | "Peak" {
  if (score >= 80) return "Peak";
  if (score >= 60) return "High Demand";
  if (score >= 40) return "Active";
  if (score >= 20) return "Balanced";
  return "Quiet";
}
