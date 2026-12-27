-- ==============================================================================
-- ClickHouse Least-Privilege Application Role & User (`paayh_app`)
--
-- Replaces the superuser `default` account (`default_role WITH ADMIN OPTION`)
-- for runtime Next.js (`xea-web`) and background worker (`xea-background-worker`)
-- connections.
--
-- Scope:
--   - ALLOWED on `default.*`:
--       SELECT        (campaign delivery & analytics rollup reads)
--       INSERT        (ad_impressions_v2, ad_cta_clicks, traffic_geo_daily,
--                      event_bus_dlq, plus MV targets ad_daily_stats &
--                      ad_daily_stats_dedup because MVs have no DEFINER)
--       ALTER DELETE  (GDPR erasure mutation in `deleteClickHouseUserData`)
--   - PARTIALLY REVOKED on `default.*`:
--       ALTER DELETE on `default.payments_archive` (7-year immutable AML archive)
--       INSERT, ALTER DELETE on `default.schema_migrations` (DDL admin only)
--   - DENIED (implicit default-deny):
--       All access to `supabase_cdc.*` (including `_peerdb_raw_mirror_*`)
--       All DDL (`CREATE`, `DROP`, `TRUNCATE`, `OPTIMIZE`, `ALTER ADD/DROP/MODIFY`)
--       All RBAC / user administration (`CREATE USER`, `GRANT`, etc.)
--       `SYSTEM` commands and admin/log tables (`system.users`, `system.grants`,
--         `system.query_log` return `ACCESS_DENIED`; `system.tables` and
--         `SHOW DATABASES` are filtered to authorized databases only)
--
-- Usage:
--   1. Generate a strong CSPRNG password (ClickHouse Cloud requires uppercase,
--      lowercase, digit, and special character, 12+ chars).
--   2. Replace `<STRONG_PASSWORD>` below and run in ClickHouse Cloud SQL Console
--      (as `default` / admin user). Do NOT commit real passwords to git.
--   3. Store credentials securely in your secrets manager / Render env vars:
--        CLICKHOUSE_USER=paayh_app
--        CLICKHOUSE_PASSWORD=<STRONG_PASSWORD>
--        CLICKHOUSE_DATABASE=default
--   4. Verify before disabling or rotating `default`:
--        SHOW GRANTS FOR paayh_app_role;
--        SHOW GRANTS FOR paayh_app;
--   5. Keep `default` untouched until both local dev and Render services have
--      been rotated and verified end-to-end against `paayh_app`.
-- ==============================================================================

CREATE ROLE IF NOT EXISTS paayh_app_role;

GRANT SELECT, INSERT, ALTER DELETE ON default.* TO paayh_app_role;

-- Protect immutable AML financial archive and migration metadata table.
REVOKE ALTER DELETE ON default.payments_archive FROM paayh_app_role;
REVOKE INSERT, ALTER DELETE ON default.schema_migrations FROM paayh_app_role;

CREATE USER IF NOT EXISTS paayh_app
  IDENTIFIED WITH sha256_password BY '<STRONG_PASSWORD>'
  DEFAULT ROLE paayh_app_role;

-- Explicit attachment keeps role assignment idempotent if `paayh_app` already existed.
GRANT paayh_app_role TO paayh_app;
ALTER USER paayh_app DEFAULT ROLE paayh_app_role;

-- Verification queries (run as admin):
-- SHOW GRANTS FOR paayh_app_role;
-- SHOW GRANTS FOR paayh_app;
--
-- Expected negative checks when connected as `paayh_app` (must return ACCESS_DENIED):
--   SELECT count() FROM supabase_cdc.users;
--   SELECT count() FROM supabase_cdc._peerdb_raw_mirror_<pipe_id>;
--   SELECT count() FROM system.users;
--   SELECT count() FROM system.grants;
--   CREATE TABLE default.__perm_check_forbidden (x Int32) ENGINE = MergeTree ORDER BY x;
--   ALTER TABLE default.ad_impressions_v2 ADD COLUMN __perm_col String;
--   TRUNCATE TABLE default.event_bus_dlq;
--   OPTIMIZE TABLE default.ad_impressions_v2;
--   SYSTEM FLUSH LOGS;
--   CREATE USER __perm_user_forbidden IDENTIFIED WITH sha256_password BY '<TEMP_TEST_PASSWORD>';
--   ALTER TABLE default.payments_archive DELETE WHERE 1 = 0;
--   INSERT INTO default.schema_migrations (version) FORMAT JSONEachRow
--   ALTER TABLE default.schema_migrations DELETE WHERE 1 = 0;
--
-- Note on `DROP TABLE` negative check:
--   `DROP TABLE default.__nonexistent` returns UNKNOWN_TABLE (404) before privilege
--   checking in ClickHouse 26.8. Never test `DROP TABLE` on a real table; confirm
--   absence of `DROP` grants via `SHOW GRANTS FOR paayh_app_role`.
--
-- Expected filtered visibility checks when connected as `paayh_app`:
--   SHOW DATABASES;  -- returns only `default`
--   SELECT count() FROM system.tables WHERE database = 'supabase_cdc';  -- returns 0
--
-- Expected positive checks when connected as `paayh_app`:
--   SELECT count() FROM default.ad_impressions_v2;
--   SELECT count() FROM default.ad_daily_stats;
--   SELECT count() FROM default.ad_daily_stats_dedup;
--   -- Optional (NOTE: queues an actual mutation entry in `system.mutations`;
--   -- prefer `SHOW GRANTS` or delete a synthetic test row during smoke test):
--   -- ALTER TABLE default.ad_impressions_v2 DELETE WHERE event_id = '__nonexistent_perm_check__';
