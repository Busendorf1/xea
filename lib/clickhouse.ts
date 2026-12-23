import crypto from "crypto";
import { createClient, ClickHouseClient, ClickHouseLogLevel } from "@clickhouse/client";

let clickhouseClientInstance: ClickHouseClient | null = null;
let clickhouseOfflineUntil = 0;
let lastClickhouseWarnTime = 0;

function handleClickHouseOfflineError(context: string, err: any) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || "");
  const isDnsOrNetwork =
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    msg.includes("ENOTFOUND") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("ETIMEDOUT");

  const now = Date.now();
  if (isDnsOrNetwork) {
    // Pause ClickHouse attempts for 5 minutes when host is unreachable
    clickhouseOfflineUntil = now + 5 * 60 * 1000;
  }
  if (now - lastClickhouseWarnTime > 60000) {
    lastClickhouseWarnTime = now;
    console.warn(`⚠️ ClickHouse ${context} notice (circuit-breaker 5m): ${msg}`);
  }
}

export function getClickHouseClient(): ClickHouseClient | null {
  if (Date.now() < clickhouseOfflineUntil) return null;
  if (clickhouseClientInstance) return clickhouseClientInstance;

  const url = process.env.CLICKHOUSE_HOST;
  const username = process.env.CLICKHOUSE_USER || "default";
  const password = process.env.CLICKHOUSE_PASSWORD;
  const database = process.env.CLICKHOUSE_DATABASE || "default";

  if (!url || !password) {
    return null;
  }

  try {
    clickhouseClientInstance = createClient({
      url,
      username,
      password,
      database,
      request_timeout: 10000,
      max_open_connections: 50,
      log: {
        level: ClickHouseLogLevel.OFF,
      },
    });
    return clickhouseClientInstance;
  } catch (err) {
    handleClickHouseOfflineError("initialization", err);
    return null;
  }
}

export interface ClickHouseImpressionEvent {
  ad_id: string;
  user_email: string;
  cost_per_impression: number;
  interaction_type: string;
  device_type?: string;
  country?: string;
  count_delta?: number;
  _retryCount?: number;
}

const MAX_EVENT_QUEUE_SIZE = 10_000;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_WEIGHTED_ROW_EXPANSION = 1000;
const MAX_EXPANDED_ROWS = 50_000;

function pseudonymizeClickHouseEmail(email: string): string {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return "";
  const salt = (process.env.PSEUDONYM_SALT || process.env.CLICKHOUSE_EMAIL_SALT || "").trim();
  const digest = salt
    ? crypto.createHmac("sha256", salt).update(normalized).digest("hex")
    : crypto.createHash("sha256").update(normalized).digest("hex");
  return `u_${digest.slice(0, 32)}`;
}

// In-memory micro-batch queue:
// Merges rapid concurrent requests into unified bulk HTTP inserts (ClickHouse native design)
const eventQueue: ClickHouseImpressionEvent[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let isFlushing = false;

export async function flushClickHouseQueue(): Promise<boolean> {
  if (isFlushing || eventQueue.length === 0) return true;
  isFlushing = true;

  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const client = getClickHouseClient();
  if (!client) {
    isFlushing = false;
    return false;
  }

  // Drain/splice BEFORE awaiting client.insert so concurrent events pushed mid-flight are NEVER dropped
  const batch = eventQueue.splice(0, eventQueue.length);

  // Expand weighted batch deltas into ClickHouse rows with hard total expansion ceiling (<=50k)
  const insertValues: Array<Record<string, unknown>> = [];
  for (const e of batch) {
    if (insertValues.length >= MAX_EXPANDED_ROWS) break;
    const baseRow = {
      ad_id: e.ad_id,
      user_email: pseudonymizeClickHouseEmail(e.user_email),
      cost_per_impression: Number(e.cost_per_impression) || 0,
      interaction_type: e.interaction_type,
      device_type: e.device_type || "unknown",
      country: e.country || "NG",
    };
    const remainingRoom = MAX_EXPANDED_ROWS - insertValues.length;
    const weight = Math.max(
      1,
      Math.min(MAX_WEIGHTED_ROW_EXPANSION, remainingRoom, Math.floor(Number(e.count_delta) || 1))
    );
    for (let i = 0; i < weight; i++) {
      insertValues.push(baseRow);
    }
  }

  try {
    await client.insert({
      table: "ad_impressions",
      values: insertValues,
      format: "JSONEachRow",
    });
    return true;
  } catch (err: any) {
    handleClickHouseOfflineError("batch ingestion", err);
    // Re-queue only failed events within bounded retry cap and queue size
    const retryable: ClickHouseImpressionEvent[] = [];
    for (const item of batch) {
      const nextRetries = (item._retryCount ?? 0) + 1;
      if (nextRetries < MAX_RETRY_ATTEMPTS) {
        retryable.push({ ...item, _retryCount: nextRetries });
      }
    }
    if (retryable.length > 0 && eventQueue.length < MAX_EVENT_QUEUE_SIZE) {
      const room = MAX_EVENT_QUEUE_SIZE - eventQueue.length;
      eventQueue.unshift(...retryable.slice(0, room));
    }
    return false;
  } finally {
    isFlushing = false;
    if (eventQueue.length > 0) {
      scheduleFlush();
    }
  }
}

export interface ClickHouseCtaClickEvent {
  ad_id: string;
  user_email: string;
  click_type: string;
  click_delta?: number;
  event_time?: string;
}

export interface ClickHouseTrafficGeoRow {
  day_date: string;
  country_code: string;
  city: string;
  visits: number;
}

const optionalTableCooldownUntil = new Map<string, number>();

function getClickHouseDatabase(): string {
  const raw = String(process.env.CLICKHOUSE_DATABASE || "default").trim();
  return /^[A-Za-z0-9_]+$/.test(raw) ? raw : "default";
}

function isMissingClickHouseTableError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  const code = String(err?.type || err?.code || "").toUpperCase();
  return (
    code === "UNKNOWN_TABLE" ||
    code === "UNKNOWN_DATABASE" ||
    code === "60" ||
    code === "81" ||
    msg.includes("unknown table") ||
    msg.includes("unknown database") ||
    msg.includes("does not exist")
  );
}

const ctaClickQueue: ClickHouseCtaClickEvent[] = [];
const trafficGeoQueue: ClickHouseTrafficGeoRow[] = [];
let optionalFlushTimer: NodeJS.Timeout | null = null;
let isFlushingOptional = false;

function scheduleOptionalFlush() {
  if (optionalFlushTimer) return;
  optionalFlushTimer = setTimeout(() => {
    optionalFlushTimer = null;
    flushOptionalClickHouseQueues().catch(() => {});
  }, 1500);
  if (typeof optionalFlushTimer.unref === "function") {
    optionalFlushTimer.unref();
  }
}

export async function flushOptionalClickHouseQueues(): Promise<boolean> {
  if (isFlushingOptional) return true;
  if (ctaClickQueue.length === 0 && trafficGeoQueue.length === 0) return true;

  const client = getClickHouseClient();
  if (!client) return false;

  isFlushingOptional = true;
  if (optionalFlushTimer) {
    clearTimeout(optionalFlushTimer);
    optionalFlushTimer = null;
  }

  let ok = true;
  try {
    const now = Date.now();
    if (ctaClickQueue.length > 0 && now >= (optionalTableCooldownUntil.get("ad_cta_clicks") || 0)) {
      const batch = ctaClickQueue.splice(0, ctaClickQueue.length);
      const values = batch
        .filter((e) => e.ad_id && e.user_email)
        .map((e) => ({
          event_time: e.event_time || new Date().toISOString().replace("T", " ").replace("Z", ""),
          ad_id: e.ad_id,
          user_hash: pseudonymizeClickHouseEmail(e.user_email),
          click_type: String(e.click_type || "product_cta").slice(0, 64),
          click_delta: Math.max(1, Math.floor(Number(e.click_delta) || 1)),
        }));
      if (values.length > 0) {
        try {
          await client.insert({
            table: "ad_cta_clicks",
            values,
            format: "JSONEachRow",
          });
        } catch (err: any) {
          ok = false;
          if (isMissingClickHouseTableError(err)) {
            optionalTableCooldownUntil.set("ad_cta_clicks", Date.now() + 10 * 60 * 1000);
          } else {
            handleClickHouseOfflineError("ad_cta_clicks ingestion", err);
          }
        }
      }
    } else if (ctaClickQueue.length > 0) {
      ctaClickQueue.splice(0, ctaClickQueue.length);
    }

    if (trafficGeoQueue.length > 0 && now >= (optionalTableCooldownUntil.get("traffic_geo_daily") || 0)) {
      const batch = trafficGeoQueue.splice(0, trafficGeoQueue.length);
      const values = batch
        .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day_date) && Number(r.visits) > 0)
        .map((r) => ({
          day_date: r.day_date,
          country_code: String(r.country_code || "XX").slice(0, 8),
          city: String(r.city || "").slice(0, 80),
          visits: Math.max(0, Math.floor(Number(r.visits) || 0)),
        }));
      if (values.length > 0) {
        try {
          await client.insert({
            table: "traffic_geo_daily",
            values,
            format: "JSONEachRow",
          });
        } catch (err: any) {
          ok = false;
          if (isMissingClickHouseTableError(err)) {
            optionalTableCooldownUntil.set("traffic_geo_daily", Date.now() + 10 * 60 * 1000);
          } else {
            handleClickHouseOfflineError("traffic_geo_daily ingestion", err);
          }
        }
      }
    } else if (trafficGeoQueue.length > 0) {
      trafficGeoQueue.splice(0, trafficGeoQueue.length);
    }
    return ok;
  } finally {
    isFlushingOptional = false;
    if (ctaClickQueue.length > 0 || trafficGeoQueue.length > 0) {
      scheduleOptionalFlush();
    }
  }
}

export async function streamCtaClicksToClickHouse(
  events: ClickHouseCtaClickEvent[]
): Promise<boolean> {
  if (!events || events.length === 0) return true;
  if (Date.now() < (optionalTableCooldownUntil.get("ad_cta_clicks") || 0)) return false;
  if (!getClickHouseClient()) return false;

  ctaClickQueue.push(...events);
  if (ctaClickQueue.length > MAX_EVENT_QUEUE_SIZE) {
    ctaClickQueue.splice(0, ctaClickQueue.length - MAX_EVENT_QUEUE_SIZE);
  }
  if (ctaClickQueue.length >= 50) {
    flushOptionalClickHouseQueues().catch(() => {});
  } else {
    scheduleOptionalFlush();
  }
  return true;
}

export async function streamTrafficGeoRollupsToClickHouse(
  rows: ClickHouseTrafficGeoRow[]
): Promise<boolean> {
  if (!rows || rows.length === 0) return true;
  if (Date.now() < (optionalTableCooldownUntil.get("traffic_geo_daily") || 0)) return false;
  if (!getClickHouseClient()) return false;

  trafficGeoQueue.push(...rows);
  if (trafficGeoQueue.length > MAX_EVENT_QUEUE_SIZE) {
    trafficGeoQueue.splice(0, trafficGeoQueue.length - MAX_EVENT_QUEUE_SIZE);
  }
  if (trafficGeoQueue.length >= 100) {
    flushOptionalClickHouseQueues().catch(() => {});
  } else {
    scheduleOptionalFlush();
  }
  return true;
}

export async function flushAllClickHouseQueues(): Promise<boolean> {
  const [a, b] = await Promise.all([
    flushClickHouseQueue(),
    flushOptionalClickHouseQueues(),
  ]);
  return Boolean(a && b);
}

export async function deleteClickHouseUserData(email: string): Promise<boolean> {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return true;
  const hashed = pseudonymizeClickHouseEmail(normalized);
  const client = getClickHouseClient();
  if (!client) return false;
  const db = getClickHouseDatabase();
  try {
    await client.command({
      query: `ALTER TABLE ${db}.ad_impressions DELETE WHERE user_email IN ({emails:Array(String)})`,
      query_params: { emails: [normalized, hashed] },
    });
    // Best-effort erasure on optional ad_cta_clicks table (ignored if not yet created)
    await client
      .command({
        query: `ALTER TABLE ${db}.ad_cta_clicks DELETE WHERE user_hash = {hash:String}`,
        query_params: { hash: hashed },
      })
      .catch(() => {});
    return true;
  } catch (err: any) {
    handleClickHouseOfflineError("user erasure delete", err);
    return false;
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushClickHouseQueue().catch(() => {});
  }, 1000); // 1-second debounce buffer for high-throughput batching
  if (typeof flushTimer.unref === "function") {
    flushTimer.unref();
  }
}

/**
 * High-Throughput Micro-Batch Ingestion into ClickHouse Cloud.
 * Ingests viral impression logs in debounced, compressed bulk batches.
 */
export async function streamImpressionsToClickHouse(events: ClickHouseImpressionEvent[]): Promise<boolean> {
  if (!events || events.length === 0) return true;

  if (eventQueue.length >= MAX_EVENT_QUEUE_SIZE) {
    eventQueue.splice(0, Math.min(events.length, eventQueue.length));
  }
  eventQueue.push(...events);

  // If buffer reaches 25+ events, flush immediately without waiting for debounce timer
  if (eventQueue.length >= 25) {
    flushClickHouseQueue().catch(() => {});
  } else {
    scheduleFlush();
  }

  return true;
}

/**
 * Fast analytical query to retrieve campaign impression count per ad from ClickHouse.
 * Executes across millions of rows in single-digit milliseconds.
 */
export async function getCampaignDeliveryCounts(adIds?: string[]): Promise<Record<string, number>> {
  const client = getClickHouseClient();
  if (!client) return {};

  try {
    const hasFilter = Array.isArray(adIds) && adIds.length > 0;
    const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";

    const db = getClickHouseDatabase();
    const resultSet = await client.query({
      query: `
        SELECT ad_id, count() AS total_delivered
        FROM ${db}.ad_impressions
        ${whereClause}
        GROUP BY ad_id
      `,
      query_params: hasFilter ? { adIds } : undefined,
      format: "JSONEachRow",
    });

    const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
    const result: Record<string, number> = {};
    rows.forEach((r) => {
      if (r.ad_id) {
        result[r.ad_id] = Number(r.total_delivered || 0);
      }
    });
    return result;
  } catch (err: any) {
    handleClickHouseOfflineError("delivery counts query", err);
    return {};
  }
}
