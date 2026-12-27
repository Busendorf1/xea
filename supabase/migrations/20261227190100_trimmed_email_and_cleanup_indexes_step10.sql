-- ==============================================================================
-- Migration: 20261227190100_trimmed_email_and_cleanup_indexes_step10.sql
-- Purpose (Step 10 — Non-Transactional Concurrent Indexes & Index Pruning):
--   1. Add minimal high-impact lower(trim(user_email)) B-tree indexes across
--      hot tables queried with lower(trim(user_email)) during deactivation &
--      cleanup (payments, ad_bookmarks, ad_cta_clicks, notifications,
--      user_sessions, addsactive).
--      Note: public.ad_impressions already has idx_ad_impressions_user_email
--      on (lower(trim(user_email))) from 20261110210000:32 (not duplicated here).
--   2. Add pg_trgm GIN index on public.newsactive(interest) to accelerate
--      imatch (~*) / ILIKE '%...%' filtering in highlightsPool.ts without full seq scans.
--   3. Drop confirmed redundant exact-case public.idx_newsactive_interest
--      (0 exact-case .eq('interest', ...) callers; superseded by
--      idx_newsactive_lower_interest + idx_newsactive_interest_trgm).
--
-- IMPORTANT DEPLOYMENT NOTES:
--   - Standalone non-transactional file: intentionally contains NO BEGIN;,
--     NO COMMIT;, and NO DO $$ block because PostgreSQL forbids CONCURRENTLY
--     DDL inside a transaction block.
--   - Execute each statement individually during low-traffic hours (or via psql -f):
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS ..."
--   - If any CONCURRENTLY build is interrupted, drop the INVALID index before retrying:
--       DROP INDEX CONCURRENTLY IF EXISTS public.<index_name>;
--
-- Operator Read-Only Audit for pre-repo duplicate newsactive.interest indexes:
--   Live DB reportedly has 7 overlapping B-tree indexes on newsactive.interest.
--   Run this query manually BEFORE dropping any additional legacy index names:
--     SELECT s.indexrelname, s.idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) AS size,
--            i.indisunique, i.indisvalid, pg_get_indexdef(s.indexrelid) AS def
--     FROM pg_stat_user_indexes s
--     JOIN pg_index i ON i.indexrelid = s.indexrelid
--     WHERE s.schemaname = 'public' AND s.relname = 'newsactive'
--       AND pg_get_indexdef(s.indexrelid) ILIKE '%interest%'
--     ORDER BY s.idx_scan ASC, pg_relation_size(s.indexrelid) DESC;
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_lower_trim_user_email
  ON public.payments (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_lower_trim_user_email
  ON public.ad_bookmarks (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_cta_clicks_lower_trim_user_email
  ON public.ad_cta_clicks (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_lower_trim_user_email
  ON public.notifications (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_sessions_lower_trim_user_email
  ON public.user_sessions (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_lower_trim_user_email
  ON public.addsactive (lower(trim(user_email)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_newsactive_interest_trgm
  ON public.newsactive USING gin (interest gin_trgm_ops);

DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_interest;
