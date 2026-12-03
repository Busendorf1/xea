-- Transaction-safe migration: highlight boost columns, bounded cleanup RPCs, and 500M+ scale indexes
-- Note: Uses CREATE INDEX IF NOT EXISTS (never CONCURRENTLY) so it executes safely in Supabase SQL Editor and migration transactions.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Ensure Highlight tables (`news` & `newsactive`) support boost tracking & sponsor branding
ALTER TABLE public.news
    ADD COLUMN IF NOT EXISTS total_cost NUMERIC(12, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS boosted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scheduled_end_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS post_style TEXT DEFAULT 'standard',
    ADD COLUMN IF NOT EXISTS custom_brand_name TEXT,
    ADD COLUMN IF NOT EXISTS custom_logo_url TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT,
    ADD COLUMN IF NOT EXISTS is_admin_post BOOLEAN DEFAULT FALSE;

ALTER TABLE public.newsactive
    ADD COLUMN IF NOT EXISTS total_cost NUMERIC(12, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS boosted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scheduled_end_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS post_style TEXT DEFAULT 'standard',
    ADD COLUMN IF NOT EXISTS custom_brand_name TEXT,
    ADD COLUMN IF NOT EXISTS custom_logo_url TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
    ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT,
    ADD COLUMN IF NOT EXISTS is_admin_post BOOLEAN DEFAULT FALSE;

-- 2. Replace/create canonical bounded cleanup RPCs (safe under 500M+ row scale, no unbounded locks)
DROP FUNCTION IF EXISTS public.delete_expired_completed_ads();
DROP FUNCTION IF EXISTS public.delete_expired_notifications();
DROP FUNCTION IF EXISTS public.delete_expired_news();

CREATE OR REPLACE FUNCTION public.delete_expired_completed_ads()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '72 hours';
    v_deleted INTEGER := 0;
    v_batch INTEGER := 0;
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        WITH doomed AS (
            SELECT id
            FROM public.completed_ads
            WHERE completed_at IS NOT NULL AND completed_at < v_cutoff
            ORDER BY completed_at ASC
            LIMIT 500
        )
        DELETE FROM public.completed_ads c
        USING doomed d
        WHERE c.id = d.id;
        GET DIAGNOSTICS v_batch = ROW_COUNT;
        v_deleted := v_deleted + v_batch;
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        WITH doomed_legacy AS (
            SELECT id
            FROM public.addscompleted
            WHERE completed_at IS NOT NULL AND completed_at < v_cutoff
            ORDER BY completed_at ASC
            LIMIT 500
        )
        DELETE FROM public.addscompleted ac
        USING doomed_legacy d
        WHERE ac.id = d.id;
        GET DIAGNOSTICS v_batch = ROW_COUNT;
        v_deleted := v_deleted + v_batch;
    END IF;

    RETURN v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_expired_notifications()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '30 days';
    v_deleted INTEGER := 0;
BEGIN
    IF to_regclass('public.notifications') IS NOT NULL THEN
        WITH doomed AS (
            SELECT id
            FROM public.notifications
            WHERE created_at IS NOT NULL AND created_at < v_cutoff
            ORDER BY created_at ASC
            LIMIT 1000
        )
        DELETE FROM public.notifications n
        USING doomed d
        WHERE n.id = d.id;
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
    END IF;

    RETURN v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_expired_news()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted INTEGER := 0;
BEGIN
    IF to_regclass('public.newsactive') IS NOT NULL THEN
        WITH doomed AS (
            SELECT id
            FROM public.newsactive
            WHERE COALESCE(
                expires_at,
                scheduled_end_at,
                COALESCE(scheduled_start_at, created_at) + (GREATEST(1, LEAST(90, COALESCE(campaign_days, 1))) * INTERVAL '1 day')
            ) < NOW()
            ORDER BY COALESCE(expires_at, scheduled_end_at, created_at) ASC
            LIMIT 500
        )
        DELETE FROM public.newsactive na
        USING doomed d
        WHERE na.id = d.id;
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
    END IF;

    RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_expired_completed_ads() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_completed_ads() TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_notifications() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_notifications() TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_news() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_news() TO service_role;

-- 3. B-Tree, Partial, Functional, and GIN Trigram Indexes for .eq / .ilike / cleanup scale at 500M+ rows
CREATE INDEX IF NOT EXISTS idx_users_lower_email ON public.users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_lower_username ON public.users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_lower_username_pattern ON public.users (LOWER(username) text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_users_referral_code ON public.users (referral_code);
CREATE INDEX IF NOT EXISTS idx_users_lower_referral_code ON public.users (LOWER(referral_code));
CREATE INDEX IF NOT EXISTS idx_users_lower_country ON public.users (LOWER(country));
CREATE INDEX IF NOT EXISTS idx_users_referral_code_trgm ON public.users USING gin (referral_code gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_username_trgm ON public.users USING gin (username gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_country_trgm ON public.users USING gin (country gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_state_trgm ON public.users USING gin (state gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_lower_gender ON public.users (LOWER(gender));

-- Removed indexes on deprecated public.premium_subscribers table (dropped in 20261203020000_ads_insights_highlights_tiers_and_cleanup.sql)

CREATE INDEX IF NOT EXISTS idx_adds_user_email_created ON public.adds (user_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_adds_approved_stmt ON public.adds (id) WHERE admin_statement LIKE 'APPROVED:%';
CREATE INDEX IF NOT EXISTS idx_addsactive_user_email_created ON public.addsactive (user_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_completed_ads_user_completed ON public.completed_ads (user_email, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_completed_ads_completed_at ON public.completed_ads (completed_at);

CREATE INDEX IF NOT EXISTS idx_news_user_email_created ON public.news (user_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_approved_stmt ON public.news (id) WHERE admin_statement LIKE 'APPROVED:%';
CREATE INDEX IF NOT EXISTS idx_newsactive_interest ON public.newsactive (interest);
CREATE INDEX IF NOT EXISTS idx_newsactive_lower_interest ON public.newsactive (LOWER(interest));
CREATE INDEX IF NOT EXISTS idx_newsactive_user_email_created ON public.newsactive (user_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_newsactive_expires_at ON public.newsactive (expires_at);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON public.notifications (user_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON public.notifications (created_at);

CREATE INDEX IF NOT EXISTS idx_ad_reports_ad_status ON public.ad_reports (ad_id, status);
CREATE INDEX IF NOT EXISTS idx_ad_reports_reporter_created ON public.ad_reports (reporter_email, created_at DESC);

COMMIT;
