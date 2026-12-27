-- ==============================================================================
-- Migration: 20261223220000_user_id_uuid_backfill_indexes_rec30.sql
-- Purpose (Recommendation #30 — Phase 1 Concurrent Partial Backfill Indexes):
--   Create minimal partial indexes covering `WHERE user_id IS NULL` (and
--   `user_email IS NOT NULL`) so `backfill_hot_table_user_ids_batch(...)` runs
--   bounded O(batch_size) keyset index scans instead of sequential scans.
--
-- Prerequisites:
--   - `20261223210000_user_id_uuid_dual_write_phase1_rec30.sql` must be applied
--     first so `user_id` exists on all 7 target tables.
--
-- Safety & HOT-update notes:
--   - Intentionally NOT wrapped in BEGIN;/COMMIT; and contains NO DO block so
--     PostgreSQL runs every `CREATE INDEX CONCURRENTLY` without blocking writes.
--   - Normal hot updates to counters/flags/timestamps do NOT modify `user_id`
--     or `user_email`, so PostgreSQL HOT update eligibility remains intact.
--   - During Phase 2 backfill, each row transitions `user_id NULL -> UUID` once
--     and leaves the partial index immediately; once backfill completes, each
--     partial index shrinks to 0 bytes (or the small orphan set).
--   - Phase 4 cleanup: DROP all 7 temporary `*_user_id_null_backfill` indexes
--     CONCURRENTLY once backfill hits 100% and orphan emails are reconciled.
--     See `supabase/maintenance/user_id_uuid_migration_runbook.md`.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_impressions_user_id_null_backfill
  ON public.ad_impressions (user_email, ad_id)
  WHERE user_id IS NULL AND user_email IS NOT NULL AND ad_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_user_id_null_backfill
  ON public.payments (id)
  WHERE user_id IS NULL AND user_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_user_id_null_backfill
  ON public.addsactive (id)
  WHERE user_id IS NULL AND user_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_null_backfill
  ON public.ad_bookmarks (id)
  WHERE user_id IS NULL AND user_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_cta_clicks_user_id_null_backfill
  ON public.ad_cta_clicks (id)
  WHERE user_id IS NULL AND user_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_user_id_null_backfill
  ON public.ad_8h_engagement_windows (user_email, ad_id, channel)
  WHERE user_id IS NULL AND user_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_id_null_backfill
  ON public.notifications (id)
  WHERE user_id IS NULL AND user_email IS NOT NULL;
