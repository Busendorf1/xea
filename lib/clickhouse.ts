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

export async function deleteClickHouseUserData(email: string): Promise<boolean> {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return true;
  const hashed = pseudonymizeClickHouseEmail(normalized);
  const client = getClickHouseClient();
  if (!client) return false;
  try {
    await client.command({
      query: "ALTER TABLE default.ad_impressions DELETE WHERE user_email IN ({emails:Array(String)})",
      query_params: { emails: [normalized, hashed] },
    });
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

    const resultSet = await client.query({
      query: `
        SELECT ad_id, count() AS total_delivered
        FROM default.ad_impressions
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
