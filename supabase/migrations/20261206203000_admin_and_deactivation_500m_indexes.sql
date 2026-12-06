-- ==============================================================================
-- Migration: 20261206203000_admin_and_deactivation_500m_indexes.sql
-- Purpose:   500M+ Scale Indexes for Admin Search & Account Deactivation
--   1. GIN index on `users(mutuals)` so deactivation mutual cleanup NEVER full-scans
--      500M users when checking `mutuals @> ARRAY[email]`.
--   2. Partial B-tree index on `payments(user_email)` for pending/processing
--      withdrawal checks during deactivation.
--   3. `pg_trgm` GIN indexes on `admin_advertiser_rollup(user_email)` and
--      `admin_listener_rollup(user_email)` so partial email search in Admin Market
--      Intelligence stays fast at 500M+ scale.
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_users_mutuals_gin
  ON public.users USING GIN (mutuals);

CREATE INDEX IF NOT EXISTS idx_payments_user_pending_withdrawals
  ON public.payments (user_email)
  WHERE type = 'withdrawal' AND status IN ('pending', 'processing', 'queued');

CREATE INDEX IF NOT EXISTS idx_admin_adv_rollup_email_trgm
  ON public.admin_advertiser_rollup USING GIN (user_email gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_admin_listener_rollup_email_trgm
  ON public.admin_listener_rollup USING GIN (user_email gin_trgm_ops);
