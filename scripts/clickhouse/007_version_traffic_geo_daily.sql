-- ==============================================================================
-- ClickHouse Migration 007: Add deterministic `event_ver` to `traffic_geo_daily`
--
-- Purpose:
--   Upgrade `default.traffic_geo_daily` from unversioned `ReplacingMergeTree()`
--   (where background merges pick an arbitrary row on ties) to deterministic
--   `ReplacingMergeTree(event_ver)` using millisecond Unix epoch timestamps.
--
-- Prerequisite check:
--   Run `SHOW CREATE TABLE default.traffic_geo_daily;` and
--   `SELECT count() FROM default.traffic_geo_daily;` first.
--   - If the table already uses `ReplacingMergeTree(event_ver)`, skip Steps 1-3
--     and only execute Step 4 to record the migration.
--   - ClickHouse cannot convert `ReplacingMergeTree()` to
--     `ReplacingMergeTree(event_ver)` via `ALTER TABLE ... MODIFY ENGINE`.
--     Use the zero-downtime shadow-table + `EXCHANGE TABLES` flow below
--     (same Rec #20 pattern as `002_replacing_mergetree_and_payments_archive_order.sql`).
--
-- Grants note:
--   `paayh_app_role` holds database-level `SELECT, INSERT, ALTER DELETE ON default.*`,
--   so permissions continue to apply to `default.traffic_geo_daily` after
--   `EXCHANGE TABLES`. Verify via `SHOW GRANTS FOR paayh_app_role;` and a
--   `paayh_app` read/write/delete smoke test after swapping.
--
-- Safe Rollout (idempotent; Steps 2-3 remain commented to prevent accidentally
-- swapping an un-backfilled empty table over live rows):
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- Step 1. Create shadow table with deterministic `event_ver`
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.traffic_geo_daily_new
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
-- Step 2. Backfill existing rows (skip if `SELECT count() FROM default.traffic_geo_daily` = 0)
-- ------------------------------------------------------------------------------
-- INSERT INTO default.traffic_geo_daily_new
-- (
--     day_date,
--     country_code,
--     city,
--     visits,
--     event_ver
-- )
-- SELECT
--     day_date,
--     country_code,
--     city,
--     visits,
--     toUnixTimestamp64Milli(now64(3)) AS event_ver
-- FROM default.traffic_geo_daily FINAL;
--
-- Verify parity before swapping:
-- SELECT count() FROM default.traffic_geo_daily FINAL;
-- SELECT count() FROM default.traffic_geo_daily_new FINAL;

-- ------------------------------------------------------------------------------
-- Step 3. Atomic swap & cleanup (Atomic DB engine — default on ClickHouse Cloud)
-- ------------------------------------------------------------------------------
-- EXCHANGE TABLES default.traffic_geo_daily AND default.traffic_geo_daily_new;
--
-- After verifying `SHOW CREATE TABLE default.traffic_geo_daily;` and app reads/writes:
-- DROP TABLE IF EXISTS default.traffic_geo_daily_new;

-- ------------------------------------------------------------------------------
-- Step 4. Record migration version in `default.schema_migrations`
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
    '007_version_traffic_geo_daily',
    'Upgrade default.traffic_geo_daily to deterministic ReplacingMergeTree(event_ver)'
);
