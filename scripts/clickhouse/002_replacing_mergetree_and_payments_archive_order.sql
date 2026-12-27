-- ==============================================================================
-- ClickHouse Zero-Downtime Schema Migration (Rec #20)
--
-- Purpose:
--   1. Upgrade `default.ad_impressions_v2` from MergeTree() to
--      ReplacingMergeTree(event_ver) with `event_id` in ORDER BY for idempotent
--      deduplication across worker retries and orphan recovery.
--   2. Upgrade `default.ad_cta_clicks` from MergeTree() to
--      ReplacingMergeTree(event_ver) with `event_id` in ORDER BY.
--   3. Reorder `default.payments_archive` ORDER BY from
--      (type, status, created_at, id) -> (user_hash, created_at, id)
--      so per-user AML lookups hit the primary index directly instead of
--      scanning full monthly partitions.
--
-- Why shadow tables + EXCHANGE TABLES?
--   ClickHouse does not support changing engine or reordering the prefix of
--   ORDER BY in place via ALTER TABLE. Creating `*_new` shadow tables,
--   backfilling, and atomically swapping with `EXCHANGE TABLES` (Atomic DB
--   engine, default on ClickHouse Cloud) provides a zero-downtime cutover
--   with instant rollback.
--
-- Safe Rollout Procedure (run step-by-step in ClickHouse SQL Console):
--   Step 0: Ensure the updated app/worker builds are ready to deploy.
--           Before final cutover, pause `xea-background-worker` ClickHouse
--           draining briefly (events continue buffering safely in Redis queues:
--           `ch:{impressions}:queue`, `ch:{cta_clicks}:queue`, `ch:{traffic_geo}:queue`).
--   Step 1: Run the CREATE TABLE IF NOT EXISTS `*_new` statements below.
--   Step 2: Run the INSERT INTO `*_new` ... SELECT backfill statements below.
--           (For very large tables, backfill month-by-month using
--           `WHERE toYYYYMM(event_date) = 202612` to bound memory/I/O.)
--   Step 3: Verify row counts match between old and `*_new` tables:
--             SELECT count() FROM default.ad_impressions_v2;
--             SELECT count() FROM default.ad_impressions_v2_new;
--             SELECT count() FROM default.ad_cta_clicks;
--             SELECT count() FROM default.ad_cta_clicks_new;
--             SELECT count() FROM default.payments_archive;
--             SELECT count() FROM default.payments_archive_new;
--   Step 4: Run the atomic `EXCHANGE TABLES` statements below.
--           (If your deployment uses legacy Ordinary database engine instead of
--           Atomic, use the commented `RENAME TABLE` fallback.)
--   Step 5: Deploy/resume `xea-background-worker` so queued Redis events drain
--           into the new `ReplacingMergeTree(event_ver)` tables.
--   Step 6: Keep the old tables (now named `*_new` after EXCHANGE) as rollback
--           safety for 7 days, then drop them explicitly once verified:
--             DROP TABLE IF EXISTS default.ad_impressions_v2_new;
--             DROP TABLE IF EXISTS default.ad_cta_clicks_new;
--             DROP TABLE IF EXISTS default.payments_archive_new;
--
-- Rollback:
--   Re-run the exact same `EXCHANGE TABLES` statements to swap back instantly.
--
-- Note on legacy backfill `event_id`:
--   Existing rows created before Rec #20 lack `event_id`. The backfill below
--   synthesizes a legacy ID using `cityHash64(...)` plus `generateUUIDv4()`
--   so genuinely identical legacy rows are NOT collapsed during migration,
--   even under parallel ClickHouse Cloud insert threads.
--   Run each backfill once per table (or per partition) before swapping.
--
-- Note on `FINAL` query performance:
--   After migrating to ReplacingMergeTree(event_ver), exact counts require
--   `SELECT ... FROM default.ad_impressions_v2 FINAL` (or argMax aggregation).
--   Always filter by `event_date` and/or `ad_id` so ClickHouse prunes partitions
--   and granules before deduplicating unmerged parts.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. ad_impressions_v2 -> ReplacingMergeTree(event_ver) with event_id dedup
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_impressions_v2_new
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

-- Step 2 (Backfill — run when ready; optionally add WHERE toYYYYMM(event_date) = YYYYMM):
-- INSERT INTO default.ad_impressions_v2_new
-- (
--     event_id,
--     event_ver,
--     event_time,
--     event_date,
--     ad_id,
--     user_hash,
--     cost_per_impression,
--     interaction_type,
--     device_type,
--     country,
--     count_delta
-- )
-- SELECT
--     concat(
--         'legacy_',
--         toString(cityHash64(
--             toString(event_time),
--             ad_id,
--             user_hash,
--             interaction_type,
--             device_type,
--             country,
--             toString(cost_per_impression),
--             toString(count_delta)
--         )),
--         '_',
--         toString(generateUUIDv4())
--     ) AS event_id,
--     toUnixTimestamp64Milli(event_time) AS event_ver,
--     event_time,
--     event_date,
--     ad_id,
--     user_hash,
--     cost_per_impression,
--     interaction_type,
--     device_type,
--     country,
--     count_delta
-- FROM default.ad_impressions_v2;

-- ------------------------------------------------------------------------------
-- 2. ad_cta_clicks -> ReplacingMergeTree(event_ver) with event_id dedup
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.ad_cta_clicks_new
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

-- Step 2 (Backfill — run when ready; optionally add WHERE toYYYYMM(event_date) = YYYYMM):
-- INSERT INTO default.ad_cta_clicks_new
-- (
--     event_id,
--     event_ver,
--     event_time,
--     event_date,
--     ad_id,
--     user_hash,
--     click_type,
--     click_delta
-- )
-- SELECT
--     concat(
--         'legacy_',
--         toString(cityHash64(
--             toString(event_time),
--             ad_id,
--             user_hash,
--             click_type,
--             toString(click_delta)
--         )),
--         '_',
--         toString(generateUUIDv4())
--     ) AS event_id,
--     toUnixTimestamp64Milli(event_time) AS event_ver,
--     event_time,
--     event_date,
--     ad_id,
--     user_hash,
--     click_type,
--     click_delta
-- FROM default.ad_cta_clicks;

-- ------------------------------------------------------------------------------
-- 3. payments_archive -> ORDER BY (user_hash, created_at, id) for AML lookups
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS default.payments_archive_new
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

-- Step 2 (Backfill — run when ready; optionally add WHERE toYYYYMM(created_at) = YYYYMM):
-- INSERT INTO default.payments_archive_new
-- (id, user_hash, reference, amount, type, status, description, metadata, created_at)
-- SELECT id, user_hash, reference, amount, type, status, description, metadata, created_at
-- FROM default.payments_archive;

-- ------------------------------------------------------------------------------
-- Step 4: Atomic Zero-Downtime Cutover (Atomic DB engine — ClickHouse Cloud)
-- Uncomment and execute ONLY after backfill row-count checks pass.
-- ------------------------------------------------------------------------------
-- EXCHANGE TABLES default.ad_impressions_v2 AND default.ad_impressions_v2_new;
-- EXCHANGE TABLES default.ad_cta_clicks AND default.ad_cta_clicks_new;
-- EXCHANGE TABLES default.payments_archive AND default.payments_archive_new;

-- Fallback for legacy Ordinary DB engine:
-- RENAME TABLE
--     default.ad_impressions_v2 TO default.ad_impressions_v2_old,
--     default.ad_impressions_v2_new TO default.ad_impressions_v2,
--     default.ad_cta_clicks TO default.ad_cta_clicks_old,
--     default.ad_cta_clicks_new TO default.ad_cta_clicks,
--     default.payments_archive TO default.payments_archive_old,
--     default.payments_archive_new TO default.payments_archive;
