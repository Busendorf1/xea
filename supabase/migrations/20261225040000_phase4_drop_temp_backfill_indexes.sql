-- ==============================================================================
-- Migration: 20261225040000_phase4_drop_temp_backfill_indexes.sql
-- Purpose (Recommendation #30 — Phase 4 Cleanup: Drop Temporary Backfill Indexes):
--   Remove ONLY the 7 temporary partial backfill indexes created in Phase 1
--   (`20261223220000_user_id_uuid_backfill_indexes_rec30.sql`) after Phase 2
--   backfill completes and Phase 3 permanent `user_id` query indexes are live.
--
-- Prerequisites (DO NOT run until BOTH are confirmed):
--   1. `20261225010000_phase3_user_id_query_indexes.sql` (all 8 permanent
--      `user_id` query indexes) is applied and `indisvalid = true`.
--   2. `SELECT jsonb_pretty(public.audit_user_id_backfill_status());` shows
--      `mismatch_rows = 0` and zero unexpected `null_user_id_rows`.
--
-- Prefix note:
--   - Numbered `20261225040000` (not `20261225030000`) because
--     `20261225020000_fix_archive_completed_ad_dynamic_cols_rec3.sql` already
--     occupies prefix `20261225020000` (CI enforces unique prefixes >= 20261221).
--
-- Supabase SQL Editor / psql deployment note:
--   - Intentionally non-transactional (NO `BEGIN;` / `COMMIT;`, NO `DO $$`).
--   - In the Supabase SQL Editor, run **1 statement per Run** (or run the
--     entire file via `psql -f` / CI migration runner). PostgreSQL rejects
--     `DROP INDEX CONCURRENTLY` inside a multi-statement transaction block.
--   - Does NOT touch any permanent `user_id` query index from `20261225010000`
--     and does NOT drop any `user_email` column.
-- ==============================================================================

DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_cta_clicks_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_8h_windows_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_notifications_user_id_null_backfill;
