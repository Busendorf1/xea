import crypto from "crypto";
import {
  type ClickHouseCtaClickEvent,
  type ClickHouseImpressionEvent,
  type ClickHouseTrafficGeoRow,
  MAX_COUNT_DELTA,
  type NormalizedCtaClickRow,
  type NormalizedImpressionRow,
  type NormalizedTrafficGeoRow,
  normalizeEventTimeAndDate,
} from "./typesAndConfig";

export function normalizeImpressionEvent(
  e: ClickHouseImpressionEvent,
  pseudonymizeEmail: (email: string) => string
): NormalizedImpressionRow | null {
  const adId = String(e?.ad_id || "").trim();
  if (!adId) return null;

  const userHash =
    typeof e.user_hash === "string" && e.user_hash.trim()
      ? e.user_hash.trim()
      : pseudonymizeEmail(e.user_email);
  if (!userHash) return null;

  const nowMs = Date.now();
  const explicitVer =
    typeof e.event_ver === "number" && Number.isFinite(e.event_ver) && e.event_ver > 0
      ? Math.floor(e.event_ver)
      : 0;
  const { event_time, event_date, event_ms } = normalizeEventTimeAndDate(
    e.event_time,
    e.event_date,
    explicitVer || nowMs
  );
  const eventId =
    typeof e.event_id === "string" && e.event_id.trim()
      ? e.event_id.trim()
      : crypto.randomUUID();
  const eventVer = explicitVer || event_ms || nowMs;

  const rawCpi = Number(e.cost_per_impression);
  const row: NormalizedImpressionRow = {
    event_id: eventId,
    event_ver: eventVer,
    event_time,
    event_date,
    ad_id: adId,
    user_hash: userHash,
    cost_per_impression: Number.isFinite(rawCpi) ? rawCpi : 0,
    interaction_type: String(e.interaction_type || "view").slice(0, 64),
    device_type: String(e.device_type || "unknown").slice(0, 64),
    country: String(e.country || "XX").slice(0, 16),
    count_delta: Math.max(1, Math.min(MAX_COUNT_DELTA, Math.floor(Number(e.count_delta) || 1))),
  };
  if (typeof e._retryCount === "number" && e._retryCount > 0) {
    row._retryCount = Math.floor(e._retryCount);
  }
  return row;
}

export function normalizeCtaClickEvent(
  e: ClickHouseCtaClickEvent,
  pseudonymizeEmail: (email: string) => string
): NormalizedCtaClickRow | null {
  const adId = String(e?.ad_id || "").trim();
  if (!adId) return null;

  const userHash =
    typeof e.user_hash === "string" && e.user_hash.trim()
      ? e.user_hash.trim()
      : pseudonymizeEmail(e.user_email);
  if (!userHash) return null;

  const nowMs = Date.now();
  const explicitVer =
    typeof e.event_ver === "number" && Number.isFinite(e.event_ver) && e.event_ver > 0
      ? Math.floor(e.event_ver)
      : 0;
  const { event_time, event_date, event_ms } = normalizeEventTimeAndDate(
    e.event_time,
    e.event_date,
    explicitVer || nowMs
  );
  const eventId =
    typeof e.event_id === "string" && e.event_id.trim()
      ? e.event_id.trim()
      : crypto.randomUUID();
  const eventVer = explicitVer || event_ms || nowMs;

  const row: NormalizedCtaClickRow = {
    event_id: eventId,
    event_ver: eventVer,
    event_time,
    event_date,
    ad_id: adId,
    user_hash: userHash,
    click_type: String(e.click_type || "product_cta").slice(0, 64),
    click_delta: Math.max(1, Math.min(MAX_COUNT_DELTA, Math.floor(Number(e.click_delta) || 1))),
  };
  if (typeof e._retryCount === "number" && e._retryCount > 0) {
    row._retryCount = Math.floor(e._retryCount);
  }
  return row;
}

export function normalizeTrafficGeoRow(r: ClickHouseTrafficGeoRow): NormalizedTrafficGeoRow | null {
  if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.day_date || ""))) return null;
  const visits = Math.max(0, Math.floor(Number(r.visits) || 0));
  if (visits <= 0) return null;
  const explicitVer =
    typeof r.event_ver === "number" && Number.isFinite(r.event_ver) && r.event_ver > 0
      ? Math.floor(r.event_ver)
      : 0;
  const row: NormalizedTrafficGeoRow = {
    day_date: String(r.day_date),
    country_code: String(r.country_code || "XX").slice(0, 8),
    city: String(r.city || "").slice(0, 80),
    visits,
    event_ver: explicitVer || Date.now(),
  };
  if (typeof r._retryCount === "number" && r._retryCount > 0) {
    row._retryCount = Math.floor(r._retryCount);
  }
  return row;
}

export function mapDeliveryCountRows(
  rows: Array<{ ad_id?: string; total_delivered?: string | number }>
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const r of rows) {
    if (r?.ad_id) {
      result[r.ad_id] = Number(r.total_delivered || 0);
    }
  }
  return result;
}
