-- ==============================================================================
-- ClickHouse Deduplicated Daily Views Rollup & Reconciliation (P0 #2)
--
-- Purpose:
--   Eliminate `seen + earn` and retry/race double-counting in ClickHouse daily
--   analytics WITHOUT breaking existing `default.ad_daily_stats` readers or
--   collapsing legitimate retargeted views (different feed tokens on the same day).
--
-- Why `AggregatingMergeTree` + `uniqExactStateIf(event_id, ...)`?
--   1. `default.ad_impressions_v2` keeps `event_id` in ORDER BY so legitimate
--      retargeted views (e.g., 3x/day frequency-cap campaigns with distinct feed
--      tokens) are NOT collapsed by `ReplacingMergeTree(event_ver)`.
--   2. Callers (`/api/seen` and direct `/api/earn` when `progressAlreadyCounted = false`)
--      emit deterministic `event_id = view_<adId>_<sha256(token)[0:32]>`.
--      When `progressAlreadyCounted = true`, `/api/earn` emits
--      `interaction_type = 'earn_claim'` with `event_id = earn_<adId>_<sha256(token)[0:32]>`,
--      which is tracked separately in `earns_state` and NEVER inflates `views_state`.
--   3. Unlike `SummingMergeTree` (which triggers per INSERT block before background
--      `ReplacingMergeTree` merges), `uniqExactStateIf(event_id, ...)` collapses
--      retried or raced identical `event_id`s IMMEDIATELY on read via
--      `uniqExactMerge(...)` — with NO `FINAL` required.
--   4. `earn_claim` events are emitted with `cost_per_impression = 0` so revenue
--      queries over `ad_impressions_v2` never double-count billed CPI; always
--      filter revenue/spend queries to view interaction types as well.
--
-- Caveat on scale & legacy rows:
--   `uniqExactStateIf(event_id, ...)` keeps exact per-day `event_id` sets in
--   memory per `(ad_id, event_date)` (exact for live `/api/seen` and `/api/earn`
--   events which always emit `count_delta = 1`). For ultra-high-volume single-day
--   viral campaigns (10M+ views/ad/day), monitor ClickHouse memory during merges
--   or consider partitioning/querying with `ad_impressions_v2 FINAL` on backfill.
--   If historical rows exist with `count_delta > 1`, reconcile `default.ad_daily_stats`
--   via `sumIf(count_delta, ...)` from `default.ad_impressions_v2 FINAL` (Section 5).
--
-- Manual Rollout (run in ClickHouse SQL Console; DO NOT run automatically):
--   Step 1: Execute Sections 1 & 2 (idempotent CREATE IF NOT EXISTS).
--   Step 2: Run Section 3 historical backfill per month window.
--   Step 3: Run Section 4 audit query to inspect any historical overcount delta.
--   Step 4: Run Section 5 reconciliation on affected `event_date`s in `default.ad_daily_stats`.
--   Step 5: Run Section 6 to record migration completion in `default.schema_migrations`.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Retry-proof AggregatingMergeTree daily rollup keyed by (ad_id, event_date)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_daily_stats_dedup
(
    ad_id              String,
    event_date         Date,
    views_state        AggregateFunction(uniqExact, String),
    mutual_views_state AggregateFunction(uniqExact, String),
    earns_state        AggregateFunction(uniqExact, String)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toYYYYMM(event_date)
ORDER BY (ad_id, event_date)
TTL event_date + INTERVAL 730 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 2. Materialized View: ad_impressions_v2 -> ad_daily_stats_dedup
--    Explicitly separates view events from 'earn_claim' events.
-- ------------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS default.ad_daily_stats_dedup_impressions_mv
TO default.ad_daily_stats_dedup
AS
SELECT
    ad_id,
    event_date,
    uniqExactStateIf(event_id, lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view')) AS views_state,
    uniqExactStateIf(event_id, lower(interaction_type) IN ('mutual_view', 'mutual_impression')) AS mutual_views_state,
    uniqExactStateIf(event_id, lower(interaction_type) IN ('earn_claim', 'earn')) AS earns_state
FROM default.ad_impressions_v2
WHERE lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression', 'earn_claim', 'earn')
GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 3. Optional One-Time Historical Backfill (run once per month window)
-- ------------------------------------------------------------------------------
-- INSERT INTO default.ad_daily_stats_dedup (ad_id, event_date, views_state, mutual_views_state, earns_state)
-- SELECT
--     ad_id,
--     event_date,
--     uniqExactStateIf(event_id, lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view')) AS views_state,
--     uniqExactStateIf(event_id, lower(interaction_type) IN ('mutual_view', 'mutual_impression')) AS mutual_views_state,
--     uniqExactStateIf(event_id, lower(interaction_type) IN ('earn_claim', 'earn')) AS earns_state
-- FROM default.ad_impressions_v2 FINAL
-- WHERE event_date >= toDate('2026-12-01') AND event_date < toDate('2027-01-01')
--   AND lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression', 'earn_claim', 'earn')
-- GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 4. Fast Read & Historical Audit Queries (no FINAL needed on dedup table)
-- ------------------------------------------------------------------------------
-- 4a. Exact deduplicated daily counts + separate earn claims:
-- SELECT
--     ad_id,
--     event_date,
--     uniqExactMerge(views_state)        AS views,
--     uniqExactMerge(mutual_views_state) AS mutual_views,
--     uniqExactMerge(earns_state)        AS earns
-- FROM default.ad_daily_stats_dedup
-- WHERE ad_id IN ({adIds:Array(String)})
--   AND event_date >= toDate({windowStart:String})
-- GROUP BY ad_id, event_date
-- ORDER BY ad_id ASC, event_date ASC;
--
-- 4b. Compare SummingMergeTree vs deduplicated unique event_id counts:
-- SELECT
--     s.ad_id,
--     s.event_date,
--     s.sum_views,
--     ifNull(d.dedup_views, 0) AS dedup_views,
--     s.sum_views - ifNull(d.dedup_views, 0) AS overcount_delta,
--     ifNull(d.earns, 0) AS earns
-- FROM (
--     SELECT ad_id, event_date, sum(views) AS sum_views
--     FROM default.ad_daily_stats
--     WHERE event_date >= today() - 30
--     GROUP BY ad_id, event_date
-- ) s
-- LEFT JOIN (
--     SELECT
--         ad_id,
--         event_date,
--         uniqExactMerge(views_state) AS dedup_views,
--         uniqExactMerge(earns_state) AS earns
--     FROM default.ad_daily_stats_dedup
--     WHERE event_date >= today() - 30
--     GROUP BY ad_id, event_date
-- ) d USING (ad_id, event_date)
-- WHERE s.sum_views != ifNull(d.dedup_views, 0)
-- ORDER BY overcount_delta DESC
-- LIMIT 100;

-- ------------------------------------------------------------------------------
-- 5. Exact Reconciliation for `default.ad_daily_stats` (removes retry overcounts)
--    Execute manually for any affected `event_date` after auditing in Step 4b.
-- ------------------------------------------------------------------------------
-- ALTER TABLE default.ad_daily_stats DELETE WHERE event_date = toDate('{targetDate:String}');
-- INSERT INTO default.ad_daily_stats (ad_id, event_date, views, mutual_views, clicks, clicks_share)
-- SELECT
--     ad_id,
--     event_date,
--     toUInt64(sumIf(count_delta, lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view'))) AS views,
--     toUInt64(sumIf(count_delta, lower(interaction_type) IN ('mutual_view', 'mutual_impression'))) AS mutual_views,
--     toUInt64(0) AS clicks,
--     toUInt64(0) AS clicks_share
-- FROM default.ad_impressions_v2 FINAL
-- WHERE event_date = toDate('{targetDate:String}')
--   AND lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression')
-- GROUP BY ad_id, event_date;
--
-- INSERT INTO default.ad_daily_stats (ad_id, event_date, views, mutual_views, clicks, clicks_share)
-- SELECT
--     ad_id,
--     event_date,
--     toUInt64(0) AS views,
--     toUInt64(0) AS mutual_views,
--     toUInt64(sum(click_delta)) AS clicks,
--     toUInt64(sumIf(click_delta, lower(click_type) = 'share')) AS clicks_share
-- FROM default.ad_cta_clicks FINAL
-- WHERE event_date = toDate('{targetDate:String}')
-- GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 6. Ensure migration table exists (for accounts bootstrapped via 001/002/004)
--    and record migration version
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.schema_migrations
(
    version     String,
    description String,
    applied_at  DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(applied_at)
ORDER BY (version);

INSERT INTO default.schema_migrations (version, description)
VALUES (
    '005_dedup_ad_daily_stats_views',
    'P0 #2 retry-proof AggregatingMergeTree dedup rollup (uniqExactStateIf on deterministic event_id) and separate earn_claim tracking'
);
