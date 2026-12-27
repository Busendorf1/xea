-- ==============================================================================
-- ClickHouse New Account Bootstrap Migration (Single-File Fresh Setup)
--
-- Use this file when setting up a BRAND-NEW ClickHouse Cloud or self-hosted
-- account. It creates every table the Next.js app & background worker expect
-- in their FINAL Rec #20 + Rec #32 schemas (no shadow-table migration needed).
--
-- Safe & 100% idempotent (uses `CREATE ... IF NOT EXISTS`).
-- Run directly in ClickHouse Cloud SQL Console (or `clickhouse-client`).
--
-- If you are upgrading an OLD existing ClickHouse account that already has
-- legacy MergeTree tables, use `002_replacing_mergetree_and_payments_archive_order.sql`
-- instead of this file.
--
-- Note on custom database name:
--   If `CLICKHOUSE_DATABASE` in your `.env` / Render env vars is NOT `default`,
--   find-and-replace `default.` with `<your_database>.` before executing.
--
-- Required environment variables (Render `xea-web` AND `xea-background-worker`):
--   CLICKHOUSE_HOST=https://<your-service>.clickhouse.cloud:8443
--   CLICKHOUSE_USER=paayh_app  (runtime least-privilege user from 006_least_privilege_app_role.sql; use default only for bootstrap DDL)
--   CLICKHOUSE_PASSWORD=<generated-password>
--   CLICKHOUSE_DATABASE=default
--   PSEUDONYM_SALT=<exact-same-secret-on-both-xea-web-and-xea-background-worker>
--
-- Post-setup verification (after updating `.env`):
--   npx tsx scripts/test-clickhouse.ts
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 0. Database & migration tracking table
-- ------------------------------------------------------------------------------
CREATE DATABASE IF NOT EXISTS default;

CREATE TABLE IF NOT EXISTS default.schema_migrations
(
    version     String,
    description String,
    applied_at  DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(applied_at)
ORDER BY (version);

-- ------------------------------------------------------------------------------
-- 1. Deduplicated ad impressions (`default.ad_impressions_v2`)
--    Matches `lib/clickhouse.ts` verbatim.
--    Uses ReplacingMergeTree(event_ver) keyed by `event_id` so worker retries
--    and orphan recovery deduplicate cleanly.
--    For exact analytical totals across unmerged parts, query with `FINAL`
--    filtered by `event_date` / `ad_id`.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_impressions_v2
(
    event_id            String,
    event_ver           UInt64 DEFAULT toUnixTimestamp64Milli(event_time),
    event_time          DateTime64(3, 'UTC') DEFAULT now64(3),
    event_date          Date DEFAULT toDate(event_time),
    ad_id               String,
    user_hash           String,
    cost_per_impression Float64,
    interaction_type    LowCardinality(String),
    device_type         LowCardinality(String) DEFAULT 'unknown',
    country             LowCardinality(String) DEFAULT 'NG',
    count_delta         UInt32 DEFAULT 1
)
ENGINE = ReplacingMergeTree(event_ver)
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, ad_id, interaction_type, user_hash, event_id)
TTL event_date + INTERVAL 365 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 2. Historical CTA click events (`default.ad_cta_clicks`)
--    Matches `lib/clickhouse.ts` verbatim.
--    Allows pruning completed-campaign click rows in Postgres after 90 days.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_cta_clicks
(
    event_id    String,
    event_ver   UInt64 DEFAULT toUnixTimestamp64Milli(event_time),
    event_time  DateTime64(3, 'UTC') DEFAULT now64(3),
    event_date  Date DEFAULT toDate(event_time),
    ad_id       String,
    user_hash   String,
    click_type  LowCardinality(String),
    click_delta UInt32 DEFAULT 1
)
ENGINE = ReplacingMergeTree(event_ver)
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, ad_id, click_type, user_hash, event_id)
TTL event_date + INTERVAL 365 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 3. Multi-year daily & geo traffic rollups (`default.traffic_geo_daily`)
--    Matches `lib/clickhouse.ts` verbatim (`007_version_traffic_geo_daily`).
--    Country totals use `city = ''`; city rankings use `city != ''`.
--    Always filter `WHERE city = ''` when summing country totals.
--    Uses ReplacingMergeTree(event_ver) for deterministic merges across retries.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.traffic_geo_daily
(
    day_date     Date,
    country_code LowCardinality(String),
    city         String,
    visits       UInt64,
    event_ver    UInt64 DEFAULT toUnixTimestamp64Milli(now64(3))
)
ENGINE = ReplacingMergeTree(event_ver)
PARTITION BY toYYYYMM(day_date)
ORDER BY (day_date, country_code, city)
TTL day_date + INTERVAL 730 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 4. Cold AML financial archive (`default.payments_archive`)
--    Stores Postgres `payments` partitions > 13 months (7-year retention).
--    Primary index leads with `user_hash` for direct per-user AML lookups.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.payments_archive
(
    id          String,
    user_hash   String,
    reference   String,
    amount      Decimal(18, 2),
    type        LowCardinality(String),
    status      LowCardinality(String),
    description String,
    metadata    String,
    created_at  DateTime64(3, 'UTC')
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(created_at)
ORDER BY (user_hash, created_at, id)
TTL toDate(created_at) + INTERVAL 7 YEAR DELETE;

-- ------------------------------------------------------------------------------
-- 5. Dead-letter queue for future Kafka / Redpanda ingestion (Rec #32)
--    Zero storage cost until `003_kafka_redpanda_event_bus_blueprint.sql` is enabled.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.event_bus_dlq
(
    ingested_at  DateTime64(3, 'UTC') DEFAULT now64(3),
    source_topic LowCardinality(String),
    kafka_offset UInt64,
    raw_message  String,
    error_msg    String
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(ingested_at)
ORDER BY (source_topic, ingested_at)
TTL toDate(ingested_at) + INTERVAL 30 DAY DELETE;

-- ------------------------------------------------------------------------------
-- 6. Pre-aggregated daily & lifetime rollup (`default.ad_daily_stats`, Rec #9 / Rec #18)
--    Serves My Ads `getCampaignDeliveryCounts()` WITHOUT `FINAL` on reads.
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
-- 7. Retry-proof deduplicated daily rollup (`default.ad_daily_stats_dedup`, 005 / P0 #2)
--    Eliminates `seen + earn` and retry/race double-counting WITHOUT `FINAL`.
--    Query with `uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)`.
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
-- 8. Record bootstrap + folded migration versions
-- ------------------------------------------------------------------------------
INSERT INTO default.schema_migrations (version, description)
VALUES
(
    '000_new_account_bootstrap',
    'Initial fresh-account ClickHouse schema (Rec #20 ReplacingMergeTree + payments_archive AML order + Rec #32 DLQ + Rec #18 ad_daily_stats + P0 #2 ad_daily_stats_dedup + 007 traffic_geo_daily event_ver)'
),
(
    '004_ad_daily_stats_mv',
    'Rec #9 / Rec #18 SummingMergeTree daily rollup table and impressions/clicks materialized views'
),
(
    '005_dedup_ad_daily_stats_views',
    'P0 #2 retry-proof AggregatingMergeTree dedup rollup (uniqExactStateIf on deterministic event_id) and separate earn_claim tracking'
),
(
    '007_version_traffic_geo_daily',
    'Upgrade default.traffic_geo_daily to deterministic ReplacingMergeTree(event_ver)'
);

-- ------------------------------------------------------------------------------
-- 9. Quick sanity check (safe read-only query)
-- ------------------------------------------------------------------------------
SELECT
    name,
    engine,
    sorting_key,
    partition_key
FROM system.tables
WHERE database = 'default'
  AND name IN (
      'schema_migrations',
      'ad_impressions_v2',
      'ad_cta_clicks',
      'ad_daily_stats',
      'ad_daily_stats_dedup',
      'traffic_geo_daily',
      'payments_archive',
      'event_bus_dlq'
  )
ORDER BY name;
