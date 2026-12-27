import type { TimeBucketSpec, TimeseriesMetricKey } from "@/lib/admin/adminTimeseriesDefs";

export interface TimeseriesQueryContext {
  dbClient: any;
  metric: TimeseriesMetricKey;
  entityId: string | null;
  entityLower: string | null;
  spec: TimeBucketSpec;
  windowStartIso: string;
  values: number[];
  counts: number[];
  trackEntityActivity: (rawTs: unknown, val: number) => void;
  markDegraded?: () => void;
  markTruncated?: () => void;
}

export const AD_TS_PRIMARY_COLS =
  "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, campaign_days, created_at, completed_at";
export const AD_TS_FALLBACK_COLS = [
  "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, created_at, completed_at",
  "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, created_at, completed_at",
  "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, impressions, impression_count, created_at",
  "id, user_email, ad_type, cost_per_impression, total_cost, impressions, created_at",
];
export const AD_PENDING_PRIMARY_COLS =
  "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, created_at";
export const AD_PENDING_FALLBACK_COLS = [
  "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, created_at",
  "id, user_email, ad_type, cost_per_impression, total_cost, impressions, created_at",
];
export const HL_TS_PRIMARY_COLS =
  "id, user_email, is_admin_post, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, created_at";
export const HL_TS_FALLBACK_COLS = [
  "id, user_email, is_admin_post, bid_price, total_cost, campaign_days, created_at",
  "id, user_email, total_cost, created_at",
];

export function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

export function normalizeAdCategory(raw: unknown): string {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "business" || s === "corporate" || s === "general") return "business";
  if (["creator", "creators", "creators_artist", "creators_and_artist", "artist"].includes(s)) {
    return "creator";
  }
  if (["product", "product_sales", "products", "sales"].includes(s)) return "product_sales";
  if (s === "individual" || s === "personal") return "individual";
  if (s === "government" || s === "gov") return "government";
  if (s === "politics" || s === "political") return "politics";
  return s || "business";
}

export function getAttentionUnitSeconds(metric: TimeseriesMetricKey): number | null {
  switch (metric) {
    case "attention_worth_1":
    case "attention_worth_16s":
      return 16;
    case "attention_worth_60s":
      return 60;
    case "attention_worth_1h":
      return 3600;
    case "attention_worth_1d":
      return 86400;
    case "attention_worth_1w":
      return 604800;
    case "attention_worth_1m":
      return 2592000;
    default:
      return null;
  }
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export function applyCaseInsensitiveEmailFilter(q: any, col: string, emailLower: string) {
  // All user_email/email values are normalized lowercase on write; use exact `.eq()`
  // so Postgres uses B-tree indexes instead of sequential ILIKE scans at 500M+ scale.
  return q.eq(col, emailLower);
}

export function matchesEmail(raw: unknown, emailLower: string): boolean {
  return String(raw || "").trim().toLowerCase() === emailLower;
}

export async function queryImpressionsByAdIds(
  dbClient: any,
  adIds: string[],
  selectPrimary: string,
  selectFallback: string | undefined,
  windowStartIso: string | null,
  maxRowsPerBatch: number,
  onError?: (err: unknown) => void
): Promise<Array<Record<string, any>>> {
  if (adIds.length === 0) return [];
  const capped = adIds.slice(0, 2500);
  const batchSize = 100;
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
        maxRowsPerBatch,
        { onError }
      )
    )
  );
  return results.flat();
}

export async function safeBoundedQuery(
  dbClient: any,
  table: string,
  selectPrimary: string,
  selectFallback: string | string[] | undefined,
  tsCol: string | null,
  windowStartIso: string | null,
  extraFilter?: (q: any) => any,
  maxRows: number = 20000,
  options?: { onError?: (err: unknown) => void }
): Promise<Array<Record<string, any>>> {
  if (!dbClient || typeof dbClient.from !== "function") {
    options?.onError?.(new Error("db_unavailable"));
    return [];
  }
  const runSelect = async (cols: string) => {
    let q = dbClient.from(table).select(cols);
    if (tsCol && windowStartIso && typeof q.gte === "function") {
      q = q.gte(tsCol, windowStartIso);
    }
    if (extraFilter) q = extraFilter(q);
    if (tsCol && typeof q.order === "function") q = q.order(tsCol, { ascending: false });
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
    if (res?.error || !Array.isArray(res?.data)) {
      options?.onError?.(res?.error || new Error(`invalid_query_response:${table}`));
      return [];
    }
    return res.data;
  } catch (err) {
    options?.onError?.(err);
    return [];
  }
}
