-- ==============================================================================
-- ClickHouse Daily Rollup Blueprint (Recommendation #9 / P1 #1)
--
-- Purpose:
--   Maintain real `(ad_id, event_date)` daily view & click rollups in ClickHouse
--   using `SummingMergeTree` so 14-day / 90-day / all-time campaign analytics
--   queries run in sub-millisecond time WITHOUT `FINAL` on reads.
--
-- Prerequisites:
--   1. `default.ad_impressions_v2` and `default.ad_cta_clicks` already exist
--      (see `000_new_account_bootstrap.sql` or `002_replacing_mergetree_*.sql`).
--
-- Important ClickHouse Notes:
--   1. `ReplacingMergeTree` + `SummingMergeTree` MV caveat:
--      Materialized Views trigger on each INSERT block BEFORE background
--      `ReplacingMergeTree` deduplication merges run. If a worker retries an
--      already-inserted `event_id`, the MV may slightly overcount that retry
--      until the daily reconciliation query below refreshes the affected day
--      from `... FINAL`.
--      For retry-proof, race-proof unique view counts WITHOUT `FINAL` (and to
--      clean up historical `seen + earn` double-counts), also apply
--      `scripts/clickhouse/005_dedup_ad_daily_stats_views.sql` (`AggregatingMergeTree`
--      with `uniqExactStateIf(event_id, ...)`).
--   2. `ad_impressions_v2.interaction_type` contains views ('view'), earn claims
--      ('earn_claim' — emitted by `/api/earn` when `progressAlreadyCounted = true`
--      so `seen + earn` never double-counts views), mutual follow actions ('mutual'),
--      and CTA clicks ('website', 'phone', 'share', etc.).
--      `ad_daily_stats_impressions_mv` filters strictly to view interaction types
--      so earn claims, clicks, and mutual-add actions never inflate views.
--      Callers emit deterministic `event_id` (`view_<adId>_<sha256(token)[0:32]>`)
--      so retries and concurrent `seen + earn` races collapse in `ReplacingMergeTree`
--      while distinct retargeted feed tokens remain separately counted.
--      (Note: `/api/seen` currently emits `interaction_type = 'view'` for both
--      paid and mutual views, with `cost_per_impression = 0` on mutual views;
--      if callers begin emitting `'mutual_view'` / `'mutual_impression'`, this
--      MV automatically buckets them under `mutual_views`.)
--   3. `ad_daily_stats_clicks_mv` reads strictly from `default.ad_cta_clicks`
--      and counts all canonical clicks in `clicks` while tracking `'share'`
--      separately in `clicks_share`.
--
-- Safe Rollout (run manually in ClickHouse SQL Console; idempotent):
--   Step 1: Execute the CREATE TABLE and CREATE MATERIALIZED VIEW statements.
--   Step 2: (Optional one-time historical backfill) Run the commented INSERT
--           statements using `FINAL` for the desired `event_date` window.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. SummingMergeTree daily rollup table (NO FINAL needed on reads)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_daily_stats
(
    ad_id        String,
    event_date   Date,
    views        UInt64,
    mutual_views UInt64,
    clicks       UInt64,
    clicks_share UInt64
)
ENGINE = SummingMergeTree((views, mutual_views, clicks, clicks_share))
PARTITION BY toYYYYMM(event_date)
ORDER BY (ad_id, event_date)
TTL event_date + INTERVAL 730 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 2. Materialized View: impressions -> ad_daily_stats
-- ------------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS default.ad_daily_stats_impressions_mv
TO default.ad_daily_stats
AS
SELECT
    ad_id,
    event_date,
    toUInt64(sumIf(count_delta, lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view'))) AS views,
    toUInt64(sumIf(count_delta, lower(interaction_type) IN ('mutual_view', 'mutual_impression'))) AS mutual_views,
    toUInt64(0) AS clicks,
    toUInt64(0) AS clicks_share
FROM default.ad_impressions_v2
WHERE lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression')
GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 3. Materialized View: CTA clicks -> ad_daily_stats
-- ------------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS default.ad_daily_stats_clicks_mv
TO default.ad_daily_stats
AS
SELECT
    ad_id,
    event_date,
    toUInt64(0) AS views,
    toUInt64(0) AS mutual_views,
    toUInt64(sum(click_delta)) AS clicks,
    toUInt64(sumIf(click_delta, lower(click_type) = 'share')) AS clicks_share
FROM default.ad_cta_clicks
GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 4. Fast Read Queries (no FINAL needed!)
-- ------------------------------------------------------------------------------
-- 4a. 14-day / window daily series:
-- SELECT
--     ad_id,
--     event_date,
--     sum(views)        AS views,
--     sum(mutual_views) AS mutual_views,
--     sum(clicks)       AS clicks,
--     sum(clicks_share) AS clicks_share
-- FROM default.ad_daily_stats
-- WHERE ad_id IN ({adIds:Array(String)})
--   AND event_date >= toDate({windowStart:String})
-- GROUP BY ad_id, event_date
-- ORDER BY ad_id ASC, event_date ASC;
--
-- 4b. My Ads lifetime delivery counts (`lib/clickhouse.ts#getCampaignDeliveryCounts`):
-- SELECT
--     ad_id,
--     sum(views + mutual_views) AS total_delivered
-- FROM default.ad_daily_stats
-- WHERE ad_id IN ({adIds:Array(String)})
-- GROUP BY ad_id;

-- ------------------------------------------------------------------------------
-- 5. Optional One-Time Historical Backfill (deduplicated via FINAL)
--    Run once per month window after creating the MVs above if history exists.
-- ------------------------------------------------------------------------------
-- INSERT INTO default.ad_daily_stats (ad_id, event_date, views, mutual_views, clicks, clicks_share)
-- SELECT
--     ad_id,
--     event_date,
--     toUInt64(sumIf(count_delta, lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view'))) AS views,
--     toUInt64(sumIf(count_delta, lower(interaction_type) IN ('mutual_view', 'mutual_impression'))) AS mutual_views,
--     toUInt64(0) AS clicks,
--     toUInt64(0) AS clicks_share
-- FROM default.ad_impressions_v2 FINAL
-- WHERE event_date >= toDate('2026-12-01') AND event_date < toDate('2027-01-01')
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
-- WHERE event_date >= toDate('2026-12-01') AND event_date < toDate('2027-01-01')
-- GROUP BY ad_id, event_date;

-- ------------------------------------------------------------------------------
-- 6. Periodic Exact Reconciliation Pattern (if retries created duplicate events)
--    Compute exact delta vs SummingMergeTree or swap a monthly partition after
--    re-aggregating from `ad_impressions_v2 FINAL` / `ad_cta_clicks FINAL`.
-- ------------------------------------------------------------------------------
-- ALTER TABLE default.ad_daily_stats DELETE WHERE event_date = toDate('{targetDate:String}');
-- (Then re-run the two INSERT ... FROM ... FINAL statements above for that date.)
