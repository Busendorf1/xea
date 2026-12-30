-- ==============================================================================
-- Migration: 20261229170100_ad_credits_admin_indexes.sql
-- Purpose:
--   Add non-blocking concurrent indexes for GET /api/admin/ad-credits queries:
--     1. completed_ads (completed_at DESC, id DESC) WHERE is_ad_credit_campaign = TRUE
--     2. addscompleted (completed_at DESC, id DESC) WHERE is_ad_credit_campaign = TRUE
--     3. user_ad_credits (status) for O(index-only) exact counts on total and 'consumed'
--
--   NOTE: NO BEGIN/COMMIT wrapper — PostgreSQL forbids CREATE INDEX CONCURRENTLY
--   inside a transaction block.
--   LOCAL MIGRATION FILE ONLY — apply manually after staging verification.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_completed_ads_ad_credit_completed_at
  ON public.completed_ads (completed_at DESC, id DESC)
  WHERE is_ad_credit_campaign = TRUE;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addscompleted_ad_credit_completed_at
  ON public.addscompleted (completed_at DESC, id DESC)
  WHERE is_ad_credit_campaign = TRUE;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_ad_credits_status
  ON public.user_ad_credits (status);
