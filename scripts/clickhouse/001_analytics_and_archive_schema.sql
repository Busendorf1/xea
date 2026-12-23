-- ==============================================================================
-- ClickHouse Cloud Analytics & Cold Archive Schema Bootstrap
-- Run manually in ClickHouse SQL Console (safe & idempotent via IF NOT EXISTS).
-- Zero impact on existing `default.ad_impressions` table.
-- ==============================================================================

-- 1. Non-expanding ad impressions table (replaces repeated identical rows for count_delta > 1)
CREATE TABLE IF NOT EXISTS default.ad_impressions_v2
(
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
ENGINE = MergeTree()
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, ad_id, interaction_type, user_hash)
TTL event_date + INTERVAL 365 DAY DELETE;

-- 2. Historical CTA click events (allows pruning completed-campaign rows in Postgres after 90d)
CREATE TABLE IF NOT EXISTS default.ad_cta_clicks
(
    event_time  DateTime64(3, 'UTC') DEFAULT now64(3),
    event_date  Date DEFAULT toDate(event_time),
    ad_id       String,
    user_hash   String,
    click_type  LowCardinality(String),
    click_delta UInt32 DEFAULT 1
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, ad_id, click_type, user_hash)
TTL event_date + INTERVAL 365 DAY DELETE;

-- 3. Multi-year daily & geo traffic rollups (offloads long-horizon history from Postgres)
-- Note: country-level totals use city = '' and city rankings use city != '' (same as Postgres).
-- Always filter `WHERE city = ''` when summing country totals so city rows are not double-counted.
-- Read with `FINAL` or `max(visits) GROUP BY day_date, country_code, city` after updates.
CREATE TABLE IF NOT EXISTS default.traffic_geo_daily
(
    day_date     Date,
    country_code LowCardinality(String),
    city         String,
    visits       UInt64
)
ENGINE = ReplacingMergeTree()
PARTITION BY toYYYYMM(day_date)
ORDER BY (day_date, country_code, city)
TTL day_date + INTERVAL 730 DAY DELETE;

-- 4. Cold AML financial archive for Postgres `payments` partitions > 13 months (7-year retention)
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
ORDER BY (type, status, created_at, id)
TTL toDate(created_at) + INTERVAL 7 YEAR DELETE;
