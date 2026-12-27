-- ==============================================================================
-- Migration: 20261225010000_phase3_user_id_query_indexes.sql
-- Purpose (Recommendation #30 — Phase 3.1 Concurrent `user_id` Query Indexes):
--   Create production query-path B-tree indexes keyed by UUID `user_id` across
--   all 7 hot tables to prepare for Phase 3.2/3.3 read/write cutovers off
--   `LOWER(user_email)`.
--
-- Prerequisites:
--   - Phase 1 (`20261223210000_user_id_uuid_dual_write_phase1_rec30.sql`) and
--     Phase 2 online backfill (`audit_user_id_backfill_status()` = 0 mismatches,
--     100% resolvable rows populated) must already be live.
--   - Verified orphan baseline: ad_bookmarks (1 row), ad_impressions (1 row)
--     remain nullable `user_id IS NULL` safely until Phase 4 policy review.
--
-- Supabase SQL Editor / psql deployment note:
--   - Intentionally contains NO `BEGIN;` / `COMMIT;` and NO `DO $$` block so
--     PostgreSQL runs every `CREATE INDEX CONCURRENTLY` without blocking writes.
--   - In the Supabase SQL Editor, run **1 statement per Run** (or execute the
--     entire file via `psql -f` / CI migration runner). PostgreSQL rejects
--     `CREATE INDEX CONCURRENTLY` inside a multi-statement transaction block.
--   - Do NOT drop any `user_email` columns or create Phase 4 NOT NULL / FK
--     constraints in this step.
--
-- Verified column names:
--   - public.ad_impressions:             user_id, ad_id, last_viewed_at
--   - public.payments:                   user_id, created_at, id
--   - public.notifications:              user_id, created_at, id
--   - public.ad_bookmarks:               user_id, created_at
--   - public.ad_cta_clicks:              user_id, last_clicked_at
--   - public.ad_8h_engagement_windows:   user_id, ad_id, channel
--   - public.addsactive:                 user_id, created_at
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_impressions_user_id_ad_id
  ON public.ad_impressions (user_id, ad_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_impressions_user_id_last_viewed_desc
  ON public.ad_impressions (user_id, last_viewed_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_user_id_created_id_desc
  ON public.payments (user_id, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_id_created_id_desc
  ON public.notifications (user_id, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_created
  ON public.ad_bookmarks (user_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_cta_clicks_user_id_last
  ON public.ad_cta_clicks (user_id, last_clicked_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_user_id_ad_channel
  ON public.ad_8h_engagement_windows (user_id, ad_id, channel);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_user_id_created
  ON public.addsactive (user_id, created_at DESC);
