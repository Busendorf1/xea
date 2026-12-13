-- ==============================================================================
-- MIGRATION: 20261213140000_xea_500m_indexes_and_hotpath_scale.sql
-- Purpose:
--   1. Add missing production B-tree & partial indexes for 500M+ scale queries:
--      - public.users (created_at DESC)
--      - public.users (business_name) WHERE business_name IS NOT NULL
--      - public.users (monetized)
--      - public.users (suspended_until) WHERE suspended_until IS NOT NULL
--      - public.newsletter_subscribers (added_by_user) [guarded]
--   2. Drop confirmed exact redundant duplicate non-unique indexes on
--      users, addsactive, payments, and ad_impressions to cut write amplification,
--      WAL bloat, and index maintenance overhead at 500M+ scale while preserving
--      every canonical index, unique constraint, primary key, and tested index.
--
-- Idempotent: Safe to run multiple times.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- 1. MISSING PRODUCTION SCALE INDEXES
-- ==============================================================================

-- Users: chronological listing & pagination (admin directory, cohort queries)
CREATE INDEX IF NOT EXISTS idx_users_created_at_desc
    ON public.users (created_at DESC);

-- Users: advertiser / business profile lookups (partial to exclude NULLs)
CREATE INDEX IF NOT EXISTS idx_users_business_name_not_null
    ON public.users (business_name)
    WHERE business_name IS NOT NULL;

-- Users: monetization status filtering & estimated counts
CREATE INDEX IF NOT EXISTS idx_users_monetized
    ON public.users (monetized);

-- Users: active suspension checks & expiry sweeps (partial to exclude NULLs)
CREATE INDEX IF NOT EXISTS idx_users_suspended_until_not_null
    ON public.users (suspended_until)
    WHERE suspended_until IS NOT NULL;

-- Newsletter subscribers: per-account lifetime limit check (guarded by table/column check)
DO $$
BEGIN
    IF to_regclass('public.newsletter_subscribers') IS NOT NULL
       AND EXISTS (
           SELECT 1
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'newsletter_subscribers'
             AND column_name = 'added_by_user'
       ) THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_newsletter_subscribers_added_by_user ON public.newsletter_subscribers (added_by_user)';
    END IF;
END $$;

-- ==============================================================================
-- 2. DROP CONFIRMED EXACT REDUNDANT DUPLICATE INDEXES
--    (Never drops primary keys, unique constraints, or test-referenced indexes)
-- ==============================================================================

-- public.users: exact duplicates of canonical idx_users_lower_email ON (lower(email))
--   - idx_users_email_lower_btree (from 20261119150000)
--   - idx_users_lower_email_analytics (from 20261206190000)
DROP INDEX IF EXISTS public.idx_users_email_lower_btree;
DROP INDEX IF EXISTS public.idx_users_lower_email_analytics;

-- public.users: exact duplicate of canonical idx_users_email_btree ON (email)
--   - idx_users_email_exact (from 20261114170000 / 20261129030000)
DROP INDEX IF EXISTS public.idx_users_email_exact;

-- public.addsactive: exact duplicates of canonical idx_addsactive_user_email ON (lower(user_email))
--   - idx_addsactive_lower_user_email (from 20261106210000)
--   - idx_addsactive_lower_email (from 20261109120100)
DROP INDEX IF EXISTS public.idx_addsactive_lower_user_email;
DROP INDEX IF EXISTS public.idx_addsactive_lower_email;

-- public.payments: exact duplicate of canonical idx_payments_user_email_created ON (lower(user_email), created_at DESC)
--   - idx_payments_user_email_lower_created_at (from 013_campaign_approval_and_statement_sync)
DROP INDEX IF EXISTS public.idx_payments_user_email_lower_created_at;

-- public.ad_impressions: exact duplicate of canonical idx_ad_impressions_user_ad_btree ON (user_email, ad_id)
--   - idx_ad_impressions_user_email_ad_id (from 20261129060000)
DROP INDEX IF EXISTS public.idx_ad_impressions_user_email_ad_id;

COMMIT;
