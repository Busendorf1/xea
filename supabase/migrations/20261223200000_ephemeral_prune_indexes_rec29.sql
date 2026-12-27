-- ==============================================================================
-- Migration: 20261223200000_ephemeral_prune_indexes_rec29.sql
-- Purpose (Recommendation #29):
--   Partial covering indexes on public.ad_8h_engagement_windows so bounded TTL
--   deletes in prune_ephemeral_operational_tables_batch(...) scan strictly
--   O(batch_size) per prefix without churning across 93 days of `bm:%` dedup
--   rows when pruning normal 48-hour engagement quota rows.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; and contains NO DO block
--       so PostgreSQL executes CREATE INDEX CONCURRENTLY safely without
--       blocking concurrent writes.
--
-- Existing supporting indexes already present (not duplicated here):
--   - public.webhook_events:  idx_webhook_events_received_at (20261223050000)
--   - public.ad_cta_clicks:   idx_ad_cta_clicks_last_clicked_at (20261223050000)
--   - public.users:           idx_users_suspended_until_not_null (20261213140000)
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_non_bm_expiry
  ON public.ad_8h_engagement_windows (window_started_at ASC)
  WHERE channel NOT LIKE 'bm:%';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_bm_expiry
  ON public.ad_8h_engagement_windows (window_started_at ASC)
  WHERE channel LIKE 'bm:%';
