-- ==============================================================================
-- MIGRATION: 20261205020000_500m_scale_agent_earn_monetization_hardening.sql
-- Purpose:
--   500M+ Scale Hardening across Agent System, Monetization, Earn, Mutuals, Polls,
--   Write-Behind Batch Flushing, Exact B-tree Indexes, and Security Lockdown:
--   1. Exact B-tree indexes (transactional safe index creation) + email/referred_by
--      lowercase normalization triggers on users & referrals.
--   2. Referral code trigger upgraded to 12-char PA... code; drop legacy
--      12-referral download monetization unlock (qualify_referral_on_interaction
--      and users.referral_downloads_count); batched remove_agent_followers_batch.
--   3. 30-day inactivity alignment across check_and_update_monetization_status,
--      reset_inactive_monetized_users, run_database_cleanup_cron, and
--      increment_user_click_progress (replacing stale 7-day reset and returning rich JSONB).
--   4. Set-based batch flush RPCs matching write-behind worker & Edge contracts:
--      - increment_ad_impressions_batch(p_ad_ids UUID[], p_deltas INT[])
--      - increment_ad_clicks_batch(p_ad_ids UUID[], p_click_types TEXT[], p_deltas INT[])
--      - increment_ad_poll_votes_batch(p_ad_ids UUID[], p_option_indices INT[], p_deltas INT[])
--      - increment_ad_mutual_adds_batch(p_ad_ids UUID[], p_deltas INT[])
--      - bulk_apply_atw_deltas(p_emails TEXT[], p_deltas NUMERIC[]) -> JSONB
--   5. Lock-free vote_ad_poll_atomic(p_ad_id, p_user_email, p_option_index, p_skip_ad_counter)
--      + claim_ad_earning_atomic hardening (pre-impression MONETIZATION_REQUIRED,
--      PLATFORM_POST & SELF_EARN_FORBIDDEN before impression increment, ON CONFLICT
--      ad_impressions upsert, enc:v1:/enc:v2: brand filter, archive & is_exhausted).
--   6. Exact-match sharded apply_agent_commission_atomic & credit_affiliate_platform_share_atomic.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- SECTION 0: IDEMPOTENT COLUMN GUARDS (POSTGRES 11+ METADATA-ONLY)
-- ==============================================================================

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS referred_by TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS is_agent BOOLEAN DEFAULT FALSE;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(20);
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS agent_invites_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS agent_total_earned NUMERIC(12,2) DEFAULT 0.00;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS has_cancelled_monetization BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.users DROP COLUMN IF EXISTS referral_downloads_count;
DROP FUNCTION IF EXISTS public.qualify_referral_on_interaction(TEXT);

ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS is_opted_out BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS opt_out_status VARCHAR(20) DEFAULT 'none';
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS opt_out_requested_by VARCHAR(20);
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS opt_out_requested_at TIMESTAMPTZ;
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS interactions_count INT DEFAULT 0;
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS qualified_at TIMESTAMPTZ;

-- ==============================================================================
-- SECTION 1: EXACT 500M+ B-TREE INDEXES & EMAIL NORMALIZATION TRIGGERS
-- ==============================================================================

CREATE INDEX IF NOT EXISTS idx_users_referred_by_exact
    ON public.users (referred_by)
    WHERE referred_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_is_agent_created_at
    ON public.users (created_at DESC)
    WHERE is_agent = TRUE;

CREATE INDEX IF NOT EXISTS idx_referrals_referrer_active
    ON public.referrals (referrer_email, created_at DESC, referee_email DESC)
    WHERE status IS DISTINCT FROM 'opted_out'
      AND COALESCE(is_opted_out, FALSE) = FALSE;

CREATE INDEX IF NOT EXISTS idx_referrals_referee_active
    ON public.referrals (referee_email)
    WHERE status IS DISTINCT FROM 'opted_out'
      AND COALESCE(is_opted_out, FALSE) = FALSE;

CREATE INDEX IF NOT EXISTS idx_ad_impressions_ad_id_user_email_exact
    ON public.ad_impressions (ad_id, user_email);

DO $$
BEGIN
    IF to_regclass('public.agent_commission_shards') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_agent_commission_shards_pending ON public.agent_commission_shards (agent_email) WHERE pending_amount > 0';
    END IF;
    IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_affiliate_yield_shards_pending ON public.affiliate_yield_shards (affiliate_email) WHERE pending_amount > 0';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.normalize_email_columns_lower()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_TABLE_NAME IN ('users', 'deactivated_users', 'newsletter_subscribers') THEN
        IF NEW.email IS NOT NULL THEN
            NEW.email := LOWER(TRIM(NEW.email));
        END IF;
        IF TG_TABLE_NAME = 'users' AND NEW.referred_by IS NOT NULL THEN
            NEW.referred_by := NULLIF(LOWER(TRIM(NEW.referred_by)), '');
        END IF;
    END IF;
    IF TG_TABLE_NAME = 'referrals' THEN
        IF NEW.referrer_email IS NOT NULL THEN
            NEW.referrer_email := LOWER(TRIM(NEW.referrer_email));
        END IF;
        IF NEW.referee_email IS NOT NULL THEN
            NEW.referee_email := LOWER(TRIM(NEW.referee_email));
        END IF;
    END IF;
    IF TG_TABLE_NAME IN ('ad_impressions', 'notifications', 'payments', 'adds', 'addsactive', 'news', 'newsactive', 'premium_subscribers', 'ad_poll_votes') THEN
        IF NEW.user_email IS NOT NULL THEN
            NEW.user_email := LOWER(TRIM(NEW.user_email));
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'users',
        'deactivated_users',
        'referrals',
        'ad_impressions',
        'notifications',
        'payments',
        'adds',
        'addsactive',
        'news',
        'newsactive',
        'ad_poll_votes'
    ] LOOP
        IF to_regclass('public.' || tbl) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS trg_normalize_email_lower ON public.%I', tbl);
            EXECUTE format(
                'CREATE TRIGGER trg_normalize_email_lower BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.normalize_email_columns_lower()',
                tbl
            );
        END IF;
    END LOOP;
END $$;

-- ==============================================================================
-- SECTION 2: 12-CHAR REFERRAL CODE TRIGGER, QUALIFICATION & BATCHED OPT-OUT
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.trg_generate_user_referral_code()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.referral_code IS NULL OR trim(NEW.referral_code) = '' THEN
        NEW.referral_code := 'PA' || upper(substring(md5(gen_random_uuid()::text || clock_timestamp()::text || COALESCE(NEW.email, '')) from 1 for 10));
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_referral_code ON public.users;
CREATE TRIGGER trg_assign_referral_code
    BEFORE INSERT OR UPDATE ON public.users
    FOR EACH ROW
    WHEN (NEW.referral_code IS NULL OR trim(NEW.referral_code) = '')
    EXECUTE FUNCTION public.trg_generate_user_referral_code();

CREATE OR REPLACE FUNCTION public.remove_agent_followers_batch(
    p_agent_email TEXT,
    p_limit INT DEFAULT 5000
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_agent_lower TEXT := lower(trim(COALESCE(p_agent_email, '')));
    v_batch INT := GREATEST(1, LEAST(COALESCE(p_limit, 5000), 10000));
    v_cleared INT := 0;
BEGIN
    IF v_agent_lower = '' THEN
        RETURN 0;
    END IF;

    WITH batch AS (
        SELECT id
        FROM public.users
        WHERE referred_by = v_agent_lower
        LIMIT v_batch
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.users u
    SET referred_by = NULL
    FROM batch b
    WHERE u.id = b.id;

    GET DIAGNOSTICS v_cleared = ROW_COUNT;
    RETURN v_cleared;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_agent_followers_batch(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_agent_followers_batch(TEXT, INT) TO service_role;

-- ==============================================================================
-- SECTION 3: 30-DAY INACTIVITY & RICH increment_user_click_progress
-- ==============================================================================

DROP FUNCTION IF EXISTS public.increment_user_click_progress(TEXT, INT);
CREATE OR REPLACE FUNCTION public.increment_user_click_progress(
    p_email TEXT,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_email, '')));
    v_increment INT := GREATEST(1, COALESCE(p_count, 1));
    v_user_id UUID;
    v_prev_clicks INT := 0;
    v_current_clicks INT := 0;
    v_was_monetized BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN := FALSE;
    v_is_affiliate BOOLEAN := FALSE;
    v_is_career BOOLEAN := FALSE;
    v_is_exempt BOOLEAN := FALSE;
    v_attention_score NUMERIC(12,4) := 0.1000;
    v_prev_tier TEXT := 'ATW1';
    v_current_tier TEXT := 'ATW1';
    v_old_level INT := 1;
    v_new_level INT := 1;
    v_next_tier TEXT := 'ATW1';
    v_last_active TIMESTAMPTZ;
    v_days_diff NUMERIC := 0;
    v_was_reset BOOLEAN := FALSE;
    v_mon_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_inserted INT := 0;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Email is required.');
    END IF;

    SELECT
        id,
        COALESCE(monetization_clicks, 0),
        CASE
            WHEN lower(COALESCE(monetized::text, 'false')) IN ('true', 'yes', '1', 't') THEN TRUE
            ELSE FALSE
        END,
        COALESCE(has_cancelled_monetization, FALSE),
        COALESCE(is_affiliate, FALSE),
        COALESCE(is_career, FALSE),
        COALESCE(attention_worth_score, 0.1000),
        COALESCE(atw_tier, 'ATW1'),
        COALESCE(last_active_at, timezone('utc'::text, now()))
    INTO
        v_user_id,
        v_prev_clicks,
        v_was_monetized,
        v_has_cancelled,
        v_is_affiliate,
        v_is_career,
        v_attention_score,
        v_prev_tier,
        v_last_active
    FROM public.users
    WHERE email = v_email_lower
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found.');
    END IF;

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_email_lower IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
    );

    v_current_clicks := v_prev_clicks;
    v_current_tier := v_prev_tier;
    v_old_level := public.compute_atw_level(v_prev_clicks, v_attention_score, v_prev_tier);
    v_days_diff := FLOOR(EXTRACT(EPOCH FROM (timezone('utc'::text, now()) - v_last_active)) / 86400.0);

    IF NOT v_is_exempt AND v_days_diff >= 30 AND NOT v_has_cancelled AND (v_was_monetized OR v_prev_clicks > 0) THEN
        v_current_clicks := 0;
        v_was_monetized := FALSE;
        v_current_tier := 'ATW1';
        v_attention_score := 0.1000;
        v_old_level := 1;
        v_was_reset := TRUE;
    END IF;

    v_current_clicks := v_current_clicks + v_increment;
    v_new_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_new_level::TEXT END;

    IF v_has_cancelled AND NOT v_is_exempt THEN
        v_is_monetized := FALSE;
        UPDATE public.users
        SET
            monetized = 'false',
            last_active_at = timezone('utc'::text, now())
        WHERE id = v_user_id;
    ELSIF v_is_exempt OR v_current_clicks >= 500 THEN
        v_is_monetized := TRUE;
        UPDATE public.users
        SET
            monetization_clicks = v_current_clicks,
            monetized = 'true',
            atw_tier = v_next_tier,
            attention_worth_score = v_attention_score,
            monetized_at = CASE
                WHEN v_was_reset THEN timezone('utc'::text, now())
                ELSE COALESCE(monetized_at, timezone('utc'::text, now()))
            END,
            last_active_at = timezone('utc'::text, now())
        WHERE id = v_user_id;
    ELSE
        v_is_monetized := v_was_monetized;
        UPDATE public.users
        SET
            monetization_clicks = v_current_clicks,
            monetized = CASE WHEN v_is_monetized THEN 'true' ELSE 'false' END,
            monetized_at = CASE WHEN v_was_reset THEN NULL ELSE monetized_at END,
            atw_tier = v_next_tier,
            attention_worth_score = v_attention_score,
            last_active_at = timezone('utc'::text, now())
        WHERE id = v_user_id;
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_is_monetized
       AND v_current_clicks >= 500
       AND (NOT v_was_monetized OR v_prev_clicks < 500 OR v_was_reset)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        v_mon_notified := (v_inserted > 0);
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_new_level >= 2
       AND v_new_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        v_atw_notified := (v_inserted > 0);
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'prev_clicks', v_prev_clicks,
        'new_click_count', v_current_clicks,
        'prev_monetized', v_was_monetized,
        'is_now_monetized', v_is_monetized,
        'has_cancelled', v_has_cancelled,
        'is_exempt', v_is_exempt,
        'prev_atw_tier', v_prev_tier,
        'atw_tier', v_next_tier,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_mon_notified,
        'atw_notified', v_atw_notified,
        'was_reset', v_was_reset
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_user_click_progress(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_user_click_progress(TEXT, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.check_and_update_monetization_status(user_email_param TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(user_email_param, '')));
    v_user RECORD;
    v_days_inactive NUMERIC := 0;
    v_is_exempt BOOLEAN := FALSE;
    v_was_monetized BOOLEAN := FALSE;
    v_should_monetize BOOLEAN := FALSE;
    v_old_level INT := 1;
    v_new_level INT := 1;
    v_next_tier TEXT := 'ATW1';
BEGIN
    IF v_email IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com') THEN
        PERFORM public.flush_affiliate_yield_shards_atomic(v_email);
    END IF;

    SELECT id, email, COALESCE(monetization_clicks, 0) AS clicks,
           lower(COALESCE(monetized::text, 'false')) AS monetized_str,
           COALESCE(has_cancelled_monetization, false) AS has_cancelled,
           COALESCE(attention_worth_score, 0.1000) AS score,
           COALESCE(atw_tier, 'ATW1') AS atw_tier,
           last_active_at, COALESCE(is_affiliate, false) AS is_affiliate,
           COALESCE(is_career, false) AS is_career
    INTO v_user
    FROM public.users
    WHERE email = v_email
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', false,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', false
        );
    END IF;

    v_is_exempt := (
        v_user.is_affiliate
        OR v_user.is_career
        OR v_email IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
    );

    IF v_is_exempt THEN
        IF v_user.monetized_str NOT IN ('true', 'yes', '1', 't') OR COALESCE(v_user.atw_tier, '') <> 'Unlimited' THEN
            UPDATE public.users SET monetized = 'true', atw_tier = 'Unlimited' WHERE id = v_user.id;
        END IF;
        RETURN jsonb_build_object(
            'is_monetized', true,
            'has_cancelled', false,
            'clicks', v_user.clicks,
            'days_inactive', 0,
            'was_reset', false
        );
    END IF;

    IF v_user.last_active_at IS NOT NULL THEN
        v_days_inactive := FLOOR(EXTRACT(EPOCH FROM (now() - v_user.last_active_at)) / 86400);
    END IF;

    IF v_days_inactive >= 30 AND (v_user.monetized_str IN ('true', 'yes', '1', 't') OR v_user.clicks > 0) THEN
        UPDATE public.users
        SET monetized = 'false',
            monetized_at = NULL,
            monetization_clicks = 0,
            atw_tier = 'ATW1',
            attention_worth_score = 0.1000,
            last_active_at = now()
        WHERE id = v_user.id;

        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', v_user.has_cancelled,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', true
        );
    END IF;

    IF v_user.has_cancelled THEN
        IF v_user.monetized_str IN ('true', 'yes', '1', 't') THEN
            UPDATE public.users SET monetized = 'false' WHERE id = v_user.id;
        END IF;
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', true,
            'clicks', v_user.clicks,
            'days_inactive', v_days_inactive,
            'was_reset', false
        );
    END IF;

    v_was_monetized := (v_user.monetized_str IN ('true', 'yes', '1', 't'));
    v_should_monetize := (v_was_monetized OR v_user.clicks >= 500);
    v_old_level := public.compute_atw_level(v_user.clicks, v_user.score, v_user.atw_tier);
    v_new_level := public.compute_atw_level(v_user.clicks, v_user.score, v_user.atw_tier);
    v_next_tier := 'ATW' || v_new_level::TEXT;

    IF (v_should_monetize AND NOT v_was_monetized) OR v_next_tier <> v_user.atw_tier THEN
        UPDATE public.users
        SET monetized = CASE WHEN v_should_monetize THEN 'true' ELSE 'false' END,
            monetized_at = CASE WHEN v_should_monetize THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
            atw_tier = v_next_tier
        WHERE id = v_user.id;
    END IF;

    IF v_should_monetize AND NOT v_was_monetized AND v_user.clicks >= 500 AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
    END IF;

    IF v_new_level >= 2 AND v_new_level > v_old_level AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
    END IF;

    RETURN jsonb_build_object(
        'is_monetized', v_should_monetize,
        'has_cancelled', false,
        'clicks', v_user.clicks,
        'days_inactive', v_days_inactive,
        'was_reset', false
    );
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_update_monetization_status(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_update_monetization_status(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.reset_inactive_monetized_users()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := 0;
BEGIN
    WITH stale AS (
        SELECT id
        FROM public.users
        WHERE last_active_at < (now() - INTERVAL '30 days')
          AND (COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't') OR COALESCE(monetization_clicks, 0) > 0)
          AND COALESCE(is_affiliate, false) = false
          AND COALESCE(is_career, false) = false
        LIMIT 5000
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.users u
    SET monetized = 'false',
        monetized_at = NULL,
        monetization_clicks = 0,
        atw_tier = 'ATW1',
        attention_worth_score = 0.1000
    FROM stale s
    WHERE u.id = s.id;

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_inactive_monetized_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_inactive_monetized_users() TO service_role;

CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_expired_ads INT := 0;
    v_expired_news INT := 0;
    v_expired_active_news INT := 0;
    v_completed_ads INT := 0;
    v_tickets INT := 0;
    v_cooldowns INT := 0;
    v_inactive_resets INT := 0;
    v_dormant_res JSONB;
    v_aff_flush JSONB;
    v_agent_flush JSONB;
    v_cap_refresh JSONB;
BEGIN
    DELETE FROM public.adds
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
          (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
          OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      );
    GET DIAGNOSTICS v_expired_ads = ROW_COUNT;

    DELETE FROM public.news
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
          (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
          OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      );
    GET DIAGNOSTICS v_expired_news = ROW_COUNT;

    v_expired_active_news := public.delete_expired_news();

    DELETE FROM public.addsactive
    WHERE completed_at IS NOT NULL
      AND completed_at < NOW() - INTERVAL '24 hours';
    GET DIAGNOSTICS v_completed_ads = ROW_COUNT;

    DELETE FROM public.help_tickets
    WHERE resolved_at IS NOT NULL
      AND resolved_at < NOW() - INTERVAL '24 hours';
    GET DIAGNOSTICS v_tickets = ROW_COUNT;

    UPDATE public.users
    SET suspended_until = NULL
    WHERE suspended_until IS NOT NULL AND suspended_until < NOW();
    GET DIAGNOSTICS v_cooldowns = ROW_COUNT;

    WITH stale_clicks AS (
        SELECT id
        FROM public.users
        WHERE (COALESCE(monetization_clicks, 0) > 0 OR COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't'))
          AND COALESCE(is_affiliate, FALSE) = FALSE
          AND COALESCE(is_career, FALSE) = FALSE
          AND last_active_at IS NOT NULL
          AND last_active_at < NOW() - INTERVAL '30 days'
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.users u
    SET monetization_clicks = 0,
        monetized = 'false',
        monetized_at = NULL,
        atw_tier = 'ATW1',
        attention_worth_score = 0.1000
    FROM stale_clicks sc
    WHERE u.id = sc.id;
    GET DIAGNOSTICS v_inactive_resets = ROW_COUNT;

    v_dormant_res := public.forfeit_dormant_user_balances_60_days();
    v_aff_flush := public.flush_affiliate_yield_shards_atomic(NULL);
    v_agent_flush := public.flush_agent_commission_shards_atomic(NULL, 500);
    v_cap_refresh := public.refresh_ad_capacity_stats();

    RETURN jsonb_build_object(
        'success', true,
        'expired_approved_ads_purged', v_expired_ads,
        'expired_approved_news_purged', v_expired_news,
        'expired_active_news_purged', v_expired_active_news,
        'completed_ads_purged', v_completed_ads,
        'resolved_tickets_purged', v_tickets,
        'cooldowns_cleared', v_cooldowns,
        'inactive_30d_clicks_reset', v_inactive_resets,
        'dormant_60d_forfeiture', v_dormant_res,
        'affiliate_shards_flushed', v_aff_flush,
        'agent_shards_flushed', v_agent_flush,
        'capacity_stats_refreshed', v_cap_refresh,
        'executed_at', NOW()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.run_database_cleanup_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_database_cleanup_cron() TO service_role;

-- ==============================================================================
-- SECTION 4: SET-BASED BATCH FLUSH RPCS & ATW DELTA BULK RPC
-- ==============================================================================

DROP FUNCTION IF EXISTS public.bulk_apply_atw_deltas(TEXT[], NUMERIC[]);
CREATE OR REPLACE FUNCTION public.bulk_apply_atw_deltas(
    p_emails TEXT[],
    p_deltas NUMERIC[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_updated_count INT := 0;
    v_upgraded JSONB := '[]'::jsonb;
BEGIN
    IF p_emails IS NULL OR p_deltas IS NULL OR array_length(p_emails, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'success', true,
            'updated_count', 0,
            'upgraded_users', '[]'::jsonb
        );
    END IF;

    WITH deltas AS (
        SELECT lower(trim(e)) AS norm_email, SUM(val) AS delta
        FROM unnest(p_emails, p_deltas) AS t(e, val)
        WHERE e IS NOT NULL AND trim(e) <> '' AND val > 0
        GROUP BY lower(trim(e))
    ),
    pre_state AS (
        SELECT
            u.id,
            d.norm_email,
            d.delta,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                COALESCE(u.attention_worth_score, 0.1000),
                COALESCE(u.atw_tier, 'ATW1')
            ) AS old_level,
            (
                COALESCE(u.is_affiliate, FALSE)
                OR COALESCE(u.is_career, FALSE)
                OR d.norm_email IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
            ) AS is_exempt
        FROM deltas d
        JOIN public.users u ON u.email = d.norm_email
    ),
    updated AS (
        UPDATE public.users u
        SET
            attention_worth_score = LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + ps.delta),
            atw_tier = CASE
                WHEN ps.is_exempt THEN 'Unlimited'
                ELSE 'ATW' || public.compute_atw_level(
                    COALESCE(u.monetization_clicks, 0),
                    LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + ps.delta),
                    COALESCE(u.atw_tier, 'ATW1')
                )::TEXT
            END
        FROM pre_state ps
        WHERE u.id = ps.id
        RETURNING
            ps.norm_email,
            ps.is_exempt,
            ps.old_level,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                u.attention_worth_score,
                COALESCE(u.atw_tier, 'ATW1')
            ) AS new_level,
            u.atw_tier,
            u.attention_worth_score
    ),
    leveled_up AS (
        SELECT norm_email, atw_tier, new_level, attention_worth_score
        FROM updated
        WHERE NOT is_exempt
          AND new_level >= 2
          AND new_level > old_level
    ),
    notified AS (
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            lu.norm_email,
            'ATW Level Upgraded to ' || lu.atw_tier,
            'Congratulations! Your ATW level has increased to ' || lu.atw_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(lu.new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        FROM leveled_up lu
        WHERE to_regclass('public.notifications') IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM public.notifications n
              WHERE n.user_email = lu.norm_email
                AND n.title = 'ATW Level Upgraded to ' || lu.atw_tier
                AND n.created_at >= now() - INTERVAL '180 days'
          )
    )
    SELECT
        (SELECT COUNT(*)::INT FROM updated),
        COALESCE(
            (SELECT jsonb_agg(jsonb_build_object(
                'email', lu.norm_email,
                'atw_tier', lu.atw_tier,
                'new_level', lu.new_level,
                'attention_worth_score', lu.attention_worth_score
            )) FROM leveled_up lu),
            '[]'::jsonb
        )
    INTO v_updated_count, v_upgraded;

    RETURN jsonb_build_object(
        'success', true,
        'updated_count', v_updated_count,
        'upgraded_users', COALESCE(v_upgraded, '[]'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_apply_atw_deltas(TEXT[], NUMERIC[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bulk_apply_atw_deltas(TEXT[], NUMERIC[]) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_impressions_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS TABLE (
    ad_id UUID,
    new_impression_count BIGINT,
    target_impressions BIGINT,
    is_exhausted BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_exhausted_id UUID;
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    CREATE TEMP TABLE IF NOT EXISTS _batch_imp_results (
        ad_id UUID PRIMARY KEY,
        new_impression_count BIGINT,
        target_impressions BIGINT,
        is_exhausted BOOLEAN
    ) ON COMMIT DROP;
    TRUNCATE TABLE _batch_imp_results;

    WITH agg AS (
        SELECT a_id AS id, SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
    ),
    upd_active AS (
        UPDATE public.addsactive a
        SET
            impression_count = COALESCE(a.impression_count, 0) + agg.delta,
            daily_impression_count = CASE
                WHEN a.last_reset_date IS NULL OR a.last_reset_date < v_today THEN agg.delta
                ELSE COALESCE(a.daily_impression_count, 0) + agg.delta
            END,
            last_reset_date = v_today,
            completed_at = CASE
                WHEN NOT COALESCE(a.is_admin_post, FALSE)
                     AND COALESCE(a.impressions, 0) > 0
                     AND (COALESCE(a.impression_count, 0) + agg.delta) >= a.impressions
                THEN COALESCE(a.completed_at, now())
                ELSE a.completed_at
            END
        FROM agg
        WHERE a.id = agg.id
        RETURNING
            a.id AS ad_id,
            COALESCE(a.impression_count, 0)::BIGINT AS new_imp,
            COALESCE(a.impressions, 0)::BIGINT AS target_imp,
            (
                NOT COALESCE(a.is_admin_post, FALSE)
                AND COALESCE(a.impressions, 0) > 0
                AND COALESCE(a.impression_count, 0)::BIGINT >= COALESCE(a.impressions, 0)
            ) AS is_exhausted
    ),
    upd_adds AS (
        UPDATE public.adds a
        SET
            impression_count = COALESCE(ua.new_imp::INT, COALESCE(a.impression_count, 0) + agg.delta),
            daily_impression_count = CASE
                WHEN a.last_reset_date IS NULL OR a.last_reset_date < v_today THEN agg.delta
                ELSE COALESCE(a.daily_impression_count, 0) + agg.delta
            END,
            last_reset_date = v_today,
            completed_at = CASE
                WHEN COALESCE(ua.is_exhausted, FALSE) THEN COALESCE(a.completed_at, now())
                ELSE a.completed_at
            END
        FROM agg
        LEFT JOIN upd_active ua ON ua.ad_id = agg.id
        WHERE a.id = agg.id
        RETURNING a.id
    ),
    upd_completed AS (
        UPDATE public.completed_ads ca
        SET impression_count = COALESCE(ca.impression_count, 0) + agg.delta
        FROM agg
        WHERE ca.id = agg.id
          AND NOT EXISTS (SELECT 1 FROM upd_active ua WHERE ua.ad_id = agg.id)
        RETURNING
            ca.id AS ad_id,
            COALESCE(ca.impression_count, 0)::BIGINT AS new_imp,
            COALESCE(ca.impressions, 0)::BIGINT AS target_imp,
            TRUE AS is_exhausted
    )
    INSERT INTO _batch_imp_results (ad_id, new_impression_count, target_impressions, is_exhausted)
    SELECT ua.ad_id, ua.new_imp, ua.target_imp, ua.is_exhausted FROM upd_active ua
    UNION ALL
    SELECT uc.ad_id, uc.new_imp, uc.target_imp, uc.is_exhausted FROM upd_completed uc;

    FOR v_exhausted_id IN
        SELECT r.ad_id FROM _batch_imp_results r
        JOIN public.addsactive aa ON aa.id = r.ad_id
        WHERE r.is_exhausted = TRUE
    LOOP
        PERFORM public.archive_completed_ad(v_exhausted_id);
    END LOOP;

    RETURN QUERY SELECT r.ad_id, r.new_impression_count, r.target_impressions, r.is_exhausted FROM _batch_imp_results r;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_clicks_batch(
    p_ad_ids UUID[],
    p_click_types TEXT[],
    p_deltas INT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_updated_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR p_click_types IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    WITH raw_items AS (
        SELECT
            a_id,
            CASE lower(trim(COALESCE(c_type, '')))
                WHEN 'phone' THEN 'phone'
                WHEN 'whatsapp' THEN 'whatsapp'
                WHEN 'website' THEN 'website'
                WHEN 'visit_website' THEN 'website'
                WHEN 'brand_visit' THEN 'website'
                WHEN 'share' THEN 'website'
                WHEN 'email' THEN 'email'
                WHEN 'ios' THEN 'ios'
                WHEN 'android' THEN 'android'
                WHEN 'watch_now' THEN 'watch_now'
                WHEN 'action_watch_now' THEN 'watch_now'
                WHEN 'read_more' THEN 'read_more'
                WHEN 'poll' THEN 'poll'
                WHEN 'poll_vote' THEN 'poll'
                ELSE 'product_cta'
            END AS canonical_type,
            GREATEST(1, COALESCE(d, 1))::INT AS delta
        FROM unnest(p_ad_ids, p_click_types, p_deltas) AS t(a_id, c_type, d)
        WHERE a_id IS NOT NULL
    ),
    agg AS (
        SELECT
            a_id,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'phone'), 0)::INT AS d_phone,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'whatsapp'), 0)::INT AS d_whatsapp,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'website'), 0)::INT AS d_website,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'email'), 0)::INT AS d_email,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'ios'), 0)::INT AS d_ios,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'android'), 0)::INT AS d_android,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'watch_now'), 0)::INT AS d_watch_now,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'read_more'), 0)::INT AS d_read_more,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'poll'), 0)::INT AS d_poll,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'product_cta'), 0)::INT AS d_product_cta
        FROM raw_items
        GROUP BY a_id
    ),
    u1 AS (
        UPDATE public.addsactive t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u2 AS (
        UPDATE public.adds t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u3 AS (
        UPDATE public.completed_ads t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    )
    SELECT (
        SELECT COUNT(DISTINCT id)::INT FROM (
            SELECT id FROM u1 UNION SELECT id FROM u2 UNION SELECT id FROM u3
        ) all_ids
    ) INTO v_updated_count;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(v_updated_count, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_poll_votes_batch(
    p_ad_ids UUID[],
    p_option_indices INT[],
    p_deltas INT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_rec RECORD;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
    v_opts JSONB;
    v_counts_raw JSONB;
    v_opt_count INT;
    v_counts INT[];
    v_total INT;
    v_idx INT;
    v_val INT;
    v_updated_count INT := 0;
    v_row_updated BOOLEAN;
BEGIN
    IF p_ad_ids IS NULL OR p_option_indices IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    FOR v_rec IN
        SELECT
            a_id,
            COALESCE(SUM(CASE WHEN opt_idx = 0 THEN delta ELSE 0 END), 0)::INT AS d0,
            COALESCE(SUM(CASE WHEN opt_idx = 1 THEN delta ELSE 0 END), 0)::INT AS d1,
            COALESCE(SUM(CASE WHEN opt_idx = 2 THEN delta ELSE 0 END), 0)::INT AS d2,
            COALESCE(SUM(CASE WHEN opt_idx = 3 THEN delta ELSE 0 END), 0)::INT AS d3,
            COALESCE(SUM(CASE WHEN opt_idx = 4 THEN delta ELSE 0 END), 0)::INT AS d4,
            COALESCE(SUM(delta), 0)::INT AS d_total
        FROM (
            SELECT
                t.a_id,
                t.opt_idx,
                GREATEST(1, COALESCE(t.d, 1)) AS delta
            FROM unnest(p_ad_ids, p_option_indices, p_deltas) AS t(a_id, opt_idx, d)
            WHERE t.a_id IS NOT NULL AND t.opt_idx BETWEEN 0 AND 4
        ) s
        GROUP BY a_id
    LOOP
        v_row_updated := FALSE;
        FOREACH v_table IN ARRAY v_tables LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE format('SELECT poll_options, poll_vote_counts FROM public.%I WHERE id = $1', v_table)
                INTO v_opts, v_counts_raw
                USING v_rec.a_id;

                IF FOUND THEN
                    v_opt_count := CASE
                        WHEN v_opts IS NOT NULL AND jsonb_typeof(v_opts) = 'array' THEN LEAST(5, GREATEST(2, jsonb_array_length(v_opts)))
                        ELSE 5
                    END;
                    v_counts := ARRAY[]::INT[];
                    v_total := 0;
                    FOR v_idx IN 0..(v_opt_count - 1) LOOP
                        v_val := 0;
                        IF v_counts_raw IS NOT NULL AND jsonb_typeof(v_counts_raw) = 'array' AND v_idx < jsonb_array_length(v_counts_raw) THEN
                            BEGIN
                                v_val := GREATEST(0, COALESCE((v_counts_raw ->> v_idx)::INT, 0));
                            EXCEPTION WHEN others THEN
                                v_val := 0;
                            END;
                        END IF;
                        v_val := v_val + CASE v_idx
                            WHEN 0 THEN v_rec.d0
                            WHEN 1 THEN v_rec.d1
                            WHEN 2 THEN v_rec.d2
                            WHEN 3 THEN v_rec.d3
                            WHEN 4 THEN v_rec.d4
                            ELSE 0
                        END;
                        v_counts := array_append(v_counts, v_val);
                        v_total := v_total + v_val;
                    END LOOP;

                    EXECUTE format(
                        'UPDATE public.%I SET poll_vote_counts = $1, poll_total_votes = GREATEST(COALESCE(poll_total_votes, 0) + $2, $3), clicks_poll = COALESCE(clicks_poll, 0) + $2 WHERE id = $4',
                        v_table
                    ) USING to_jsonb(v_counts), v_rec.d_total, v_total, v_rec.a_id;
                    v_row_updated := TRUE;
                END IF;
            END IF;
        END LOOP;
        IF v_row_updated THEN
            v_updated_count := v_updated_count + 1;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('success', true, 'updated_count', v_updated_count);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_adds_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_updated_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    WITH agg AS (
        SELECT a_id, SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
    ),
    u1 AS (
        UPDATE public.addsactive t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u2 AS (
        UPDATE public.adds t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u3 AS (
        UPDATE public.completed_ads t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    )
    SELECT (
        SELECT COUNT(DISTINCT id)::INT FROM (
            SELECT id FROM u1 UNION SELECT id FROM u2 UNION SELECT id FROM u3
        ) all_ids
    ) INTO v_updated_count;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(v_updated_count, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- SECTION 5: LOCK-FREE vote_ad_poll_atomic & HARDENED HOT-PATH ATOMICS
-- ==============================================================================

DROP FUNCTION IF EXISTS public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT);
DROP FUNCTION IF EXISTS public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN);
CREATE OR REPLACE FUNCTION public.vote_ad_poll_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_option_index SMALLINT,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_poll_options JSONB := NULL;
    v_poll_counts JSONB := NULL;
    v_option_count INT := 0;
    v_counts INT[] := ARRAY[]::INT[];
    v_percentages INT[] := ARRAY[]::INT[];
    v_total_votes INT := 0;
    v_inserted_option SMALLINT := NULL;
    v_existing_option SMALLINT := NULL;
    v_idx INT;
    v_val INT;
    v_counts_json JSONB;
    v_percentages_json JSONB;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
    v_found BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL OR v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'ad_id and user_email are required');
    END IF;

    IF p_option_index IS NULL OR p_option_index < 0 OR p_option_index >= 5 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid poll option index');
    END IF;

    -- Lock-free reads (no FOR UPDATE on addsactive/adds/completed_ads)
    IF to_regclass('public.addsactive') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.addsactive
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.adds') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.adds
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.completed_ads
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found THEN
        RETURN jsonb_build_object('success', false, 'error', 'Campaign not found');
    END IF;

    IF v_poll_options IS NULL OR jsonb_typeof(v_poll_options) <> 'array' THEN
        RETURN jsonb_build_object('success', false, 'error', 'This campaign does not have a poll');
    END IF;

    v_option_count := LEAST(5, jsonb_array_length(v_poll_options));
    IF v_option_count < 2 THEN
        RETURN jsonb_build_object('success', false, 'error', 'This campaign does not have a valid poll');
    END IF;

    IF p_option_index >= v_option_count THEN
        RETURN jsonb_build_object('success', false, 'error', 'Selected poll option does not exist');
    END IF;

    FOR v_idx IN 0..(v_option_count - 1) LOOP
        v_val := 0;
        IF v_poll_counts IS NOT NULL AND jsonb_typeof(v_poll_counts) = 'array' AND v_idx < jsonb_array_length(v_poll_counts) THEN
            BEGIN
                v_val := GREATEST(0, COALESCE((v_poll_counts ->> v_idx)::INT, 0));
            EXCEPTION WHEN others THEN
                v_val := 0;
            END;
        END IF;
        v_counts := array_append(v_counts, v_val);
        v_total_votes := v_total_votes + v_val;
    END LOOP;

    INSERT INTO public.ad_poll_votes (ad_id, user_email, option_index)
    VALUES (p_ad_id, v_email, p_option_index)
    ON CONFLICT (ad_id, user_email) DO NOTHING
    RETURNING option_index INTO v_inserted_option;

    IF v_inserted_option IS NULL THEN
        SELECT option_index
        INTO v_existing_option
        FROM public.ad_poll_votes
        WHERE ad_id = p_ad_id AND user_email = v_email
        LIMIT 1;

        v_counts_json := to_jsonb(v_counts);
        FOR v_idx IN 1..v_option_count LOOP
            IF v_total_votes > 0 THEN
                v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
            ELSE
                v_percentages := array_append(v_percentages, 0);
            END IF;
        END LOOP;
        v_percentages_json := to_jsonb(v_percentages);

        RETURN jsonb_build_object(
            'success', true,
            'already_voted', true,
            'option_index', COALESCE(v_existing_option, p_option_index),
            'counts', v_counts_json,
            'total_votes', v_total_votes,
            'percentages', v_percentages_json
        );
    END IF;

    v_counts[p_option_index + 1] := v_counts[p_option_index + 1] + 1;
    v_total_votes := v_total_votes + 1;
    v_counts_json := to_jsonb(v_counts);

    FOR v_idx IN 1..v_option_count LOOP
        IF v_total_votes > 0 THEN
            v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
        ELSE
            v_percentages := array_append(v_percentages, 0);
        END IF;
    END LOOP;
    v_percentages_json := to_jsonb(v_percentages);

    IF NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        FOREACH v_table IN ARRAY v_tables LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE format(
                    'UPDATE public.%I SET poll_vote_counts = $1, poll_total_votes = GREATEST(COALESCE(poll_total_votes, 0) + 1, $2), clicks_poll = COALESCE(clicks_poll, 0) + 1 WHERE id = $3',
                    v_table
                ) USING v_counts_json, v_total_votes, p_ad_id;
            END IF;
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_voted', false,
        'option_index', p_option_index,
        'counts', v_counts_json,
        'total_votes', v_total_votes,
        'percentages', v_percentages_json
    );
END;
$$;

REVOKE ALL ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION public.record_user_ad_impression_atomic(
    p_ad_id UUID,
    p_user_email TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_clean TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_today DATE := (timezone('utc'::text, now()))::date;
BEGIN
    IF p_ad_id IS NULL OR v_email_clean = '' THEN
        RETURN;
    END IF;

    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_clean, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.record_user_ad_impression_atomic(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_user_ad_impression_atomic(UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL,
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_user_id UUID;
    v_current_bal NUMERIC(12,2);
    v_current_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_current_tier TEXT;
    v_old_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;
    v_ad_owner_email TEXT;
    v_ad_category TEXT;
    v_ad_is_bidded BOOLEAN := FALSE;
    v_ad_poll_options JSONB := NULL;
    v_ad_custom_brand TEXT;
    v_ad_custom_sponsor TEXT;
    v_ad_product_name TEXT;

    v_is_platform BOOLEAN := FALSE;
    v_is_future BOOLEAN := FALSE;
    v_dur_ratio NUMERIC := 0;
    v_imp_ratio NUMERIC := 0;
    v_broadening_stage SMALLINT := 0;
    v_is_rollover BOOLEAN := FALSE;
    v_effective_cap INT := 1;
    v_is_expired_platform BOOLEAN := FALSE;
    v_eff_start TIMESTAMPTZ;
    v_eff_end TIMESTAMPTZ;

    v_existing_views INT := NULL;
    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_net_credited NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_inserted_rows INT := 0;
    v_updated_ad RECORD;
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_brand_name TEXT := 'Advertiser';
    v_category_key TEXT := 'business';
    v_category_label TEXT := 'Business';
    v_is_bidded BOOLEAN := FALSE;
    v_is_poll BOOLEAN := FALSE;
    v_source_kind TEXT := 'ad';
    v_source_label TEXT := 'Ad View';
    v_tx_ref TEXT := NULL;
    v_description TEXT;
    v_earning_meta JSONB := '{}'::jsonb;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_USER', 'error', 'Invalid user identity.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
    END IF;

    SELECT
        id,
        COALESCE(balance, 0),
        COALESCE(monetization_clicks, 0),
        COALESCE(attention_worth_score, 0.1000),
        COALESCE(atw_tier, 'ATW1'),
        lower(COALESCE(monetized::TEXT, 'false')),
        COALESCE(is_affiliate, FALSE),
        COALESCE(is_career, FALSE),
        COALESCE(has_cancelled_monetization, FALSE),
        suspended_until
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_has_cancelled,
        v_suspended_until
    FROM public.users
    WHERE email = v_email_lower
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_email_lower IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
    );

    v_is_monetized := (
        NOT COALESCE(v_has_cancelled, FALSE)
        AND (
            v_monetized_val IN ('true', 'yes', '1', 't')
            OR v_current_clicks >= 500
            OR v_is_exempt
        )
    );

    IF NOT v_is_monetized THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MONETIZATION_REQUIRED',
            'error', 'Account is not yet monetized.',
            'monetized', false,
            'has_cancelled_monetization', v_has_cancelled
        );
    END IF;

    v_old_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);

    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1),
        user_email,
        ad_type,
        COALESCE(is_bidded, FALSE),
        poll_options,
        custom_brand_name,
        custom_sponsor_name,
        product_name
    INTO
        v_raw_cpi,
        v_user_freq_cap,
        v_impressions_target,
        v_impressions_count,
        v_ad_completed,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_ad_owner_email,
        v_ad_category,
        v_ad_is_bidded,
        v_ad_poll_options,
        v_ad_custom_brand,
        v_ad_custom_sponsor,
        v_ad_product_name
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

    SELECT
        rs.is_platform_post,
        rs.is_scheduled_future,
        rs.duration_ratio,
        rs.impression_ratio,
        rs.broadening_stage,
        rs.is_rollover,
        rs.effective_user_cap,
        rs.is_expired_platform,
        rs.effective_start_at,
        rs.effective_end_at
    INTO
        v_is_platform,
        v_is_future,
        v_dur_ratio,
        v_imp_ratio,
        v_broadening_stage,
        v_is_rollover,
        v_effective_cap,
        v_is_expired_platform,
        v_eff_start,
        v_eff_end
    FROM public.get_campaign_rollover_state(
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_impressions_target,
        v_impressions_count,
        v_raw_cpi,
        v_ad_is_admin,
        v_user_freq_cap,
        now()
    ) rs;

    IF v_is_platform THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_completed
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (v_impressions_target > 0 AND v_impressions_count >= v_impressions_target) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    SELECT COALESCE(view_count, 0)
    INTO v_existing_views
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    IF FOUND AND v_existing_views >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', v_existing_views,
            'views_used', v_existing_views,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        UPDATE public.addsactive
        SET
            impression_count = COALESCE(impression_count, 0) + 1,
            is_rollover = v_is_rollover,
            broadening_stage = GREATEST(COALESCE(broadening_stage, 0), v_broadening_stage),
            rollover_started_at = CASE
                WHEN v_is_rollover THEN COALESCE(rollover_started_at, now())
                ELSE rollover_started_at
            END,
            completed_at = CASE
                WHEN (impressions > 0 AND (COALESCE(impression_count, 0) + 1) >= impressions) THEN now()
                ELSE completed_at
            END
        WHERE id = p_ad_id
          AND completed_at IS NULL
          AND (is_paused IS NULL OR is_paused = FALSE)
          AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
        RETURNING * INTO v_updated_ad;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;

        v_is_exhausted := (v_updated_ad.completed_at IS NOT NULL);
        IF v_is_exhausted THEN
            PERFORM public.archive_completed_ad(p_ad_id);
        END IF;
    END IF;

    v_next_clicks := v_current_clicks + 1;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 15.00));
    IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
        v_earn_rate := LEAST(ROUND((v_raw_cpi * 0.85)::numeric, 2), ROUND(p_expected_rate::numeric, 2));
    ELSE
        v_earn_rate := ROUND((v_raw_cpi * 0.51)::numeric, 2);
    END IF;

    IF v_current_bal >= v_holding_cap THEN
        v_is_capped := TRUE;
        v_next_bal := v_current_bal;
        v_net_credited := 0.00;
    ELSE
        v_next_bal := LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2));
        v_net_credited := GREATEST(0.00, ROUND((v_next_bal - v_current_bal)::numeric, 2));
        v_is_capped := (v_next_bal >= v_holding_cap AND v_net_credited < v_earn_rate);
    END IF;

    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_lower, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = (timezone('utc'::text, now()))::date
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now();

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    IF v_net_credited > 0 AND to_regclass('public.payments') IS NOT NULL THEN
        v_is_bidded := COALESCE(v_ad_is_bidded, FALSE);
        IF NOT v_is_bidded AND to_regclass('public.bidded_ads') IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1 FROM public.bidded_ads ba
                WHERE ba.ad_id = p_ad_id AND COALESCE(ba.is_active, TRUE) = TRUE
            ) INTO v_is_bidded;
        END IF;

        v_is_poll := (
            v_ad_poll_options IS NOT NULL
            AND jsonb_typeof(v_ad_poll_options) = 'array'
            AND jsonb_array_length(v_ad_poll_options) >= 2
        );
        IF NOT v_is_poll AND to_regclass('public.ad_poll_votes') IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1 FROM public.ad_poll_votes pv
                WHERE pv.ad_id = p_ad_id AND pv.user_email = v_email_lower
            ) INTO v_is_poll;
        END IF;

        IF v_ad_owner_email IS NOT NULL AND trim(v_ad_owner_email) <> '' THEN
            SELECT business_name, "firstName", username
            INTO v_owner_biz_name, v_owner_first_name, v_owner_username
            FROM public.users
            WHERE email = lower(trim(v_ad_owner_email))
            LIMIT 1;
        END IF;

        v_brand_name := COALESCE(
            NULLIF(CASE WHEN COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_brand) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_sponsor) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_biz_name) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_first_name) ELSE '' END, ''),
            NULLIF(regexp_replace(trim(COALESCE(v_owner_username, '')), '^@+', ''), ''),
            NULLIF(trim(COALESCE(v_ad_product_name, '')), ''),
            CASE WHEN v_ad_is_admin THEN 'Paayh' ELSE 'Advertiser' END
        );

        v_category_key := COALESCE(NULLIF(lower(trim(COALESCE(v_ad_category, ''))), ''), 'business');
        v_category_label := CASE v_category_key
            WHEN 'individual' THEN 'Individual'
            WHEN 'creators_and_artist' THEN 'Creators and Artist'
            WHEN 'business' THEN 'Business'
            WHEN 'product_sales' THEN 'Product Sales'
            WHEN 'government' THEN 'Government'
            WHEN 'politics' THEN 'Politics'
            WHEN 'religion' THEN 'Religion (Legacy)'
            ELSE initcap(replace(v_category_key, '_', ' '))
        END;

        IF v_is_bidded AND v_is_poll THEN
            v_source_kind := 'bidded_poll';
            v_source_label := 'Bidded Ad • From Poll';
        ELSIF v_is_bidded THEN
            v_source_kind := 'bidded_ad';
            v_source_label := 'Bidded Ad';
        ELSIF v_is_poll THEN
            v_source_kind := 'poll';
            v_source_label := 'From Poll';
        ELSE
            v_source_kind := 'ad';
            v_source_label := 'Ad View';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
        v_description := 'Earned from ' || v_brand_name || ' (' || v_category_label || ' • ' || v_source_label || ')';
        v_earning_meta := jsonb_build_object(
            'ad_id', p_ad_id::TEXT,
            'transaction_id', v_tx_ref,
            'brand_name', v_brand_name,
            'advertiser_email', lower(trim(COALESCE(v_ad_owner_email, ''))),
            'ad_category', v_category_key,
            'ad_category_label', v_category_label,
            'is_bidded', v_is_bidded,
            'is_poll', v_is_poll,
            'earning_source', v_source_kind,
            'earning_source_label', v_source_label,
            'raw_cpi', v_raw_cpi,
            'gross_amount', v_net_credited
        );

        BEGIN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_net_credited, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_monetization_notified := (v_inserted_rows > 0);
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_atw_notified := (v_inserted_rows > 0);
    END IF;

    IF v_is_monetized AND v_net_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_net_credited / v_earn_rate), 2);
        IF v_effective_cpi > 0 THEN
            PERFORM public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
            v_affiliate_credited := TRUE;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_net_credited,
        'net_credited', v_net_credited,
        'raw_cpi', v_raw_cpi,
        'affiliate_credited', v_affiliate_credited,
        'is_capped', v_is_capped,
        'holding_cap', v_holding_cap,
        'clicks', v_next_clicks,
        'atw_tier', v_next_tier,
        'atw_level', v_next_level,
        'prev_atw_tier', v_current_tier,
        'prev_monetized', v_is_monetized,
        'is_monetized', v_next_monetized_bool,
        'monetized', v_next_monetized_bool,
        'has_cancelled_monetization', v_has_cancelled,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_monetization_notified,
        'atw_notified', v_atw_notified,
        'is_exhausted', v_is_exhausted,
        'views_used', COALESCE(v_existing_views, 0) + 1,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage,
        'transaction_reference', v_tx_ref,
        'earning_metadata', v_earning_meta
    );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) TO service_role;

-- ==============================================================================
-- SECTION 6: EXACT-MATCH SHARDED COMMISSION & AFFILIATE POOL HARDENING
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.apply_agent_commission_atomic(
    p_earner_email TEXT,
    p_gross_amount NUMERIC,
    p_ad_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_earner_email TEXT := lower(trim(COALESCE(p_earner_email, '')));
    v_earner_id UUID;
    v_ref_row RECORD;
    v_agent_email TEXT;
    v_agent_id UUID;
    v_earner_is_agent BOOLEAN := FALSE;
    v_earner_monetized BOOLEAN := FALSE;
    v_rate NUMERIC(5,4);
    v_deducted NUMERIC(12,2);
    v_net_earner NUMERIC(12,2);
    v_earner_new_bal NUMERIC(12,2);
    v_agent_new_bal NUMERIC(12,2) := NULL;
    v_drained NUMERIC(14,2) := 0.00;
    v_shard SMALLINT;
    v_sharded BOOLEAN := FALSE;
BEGIN
    IF v_earner_email = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users WHERE email = v_earner_email) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_DEACTIVATED');
    END IF;

    SELECT id, lower(trim(referrer_email)) AS referrer_email, status, opt_out_status, is_opted_out
    INTO v_ref_row
    FROM public.referrals
    WHERE referee_email = v_earner_email
      AND status IS DISTINCT FROM 'opted_out'
      AND COALESCE(is_opted_out, FALSE) = FALSE
      AND COALESCE(opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    v_agent_email := v_ref_row.referrer_email;
    IF v_agent_email IS NULL OR v_agent_email = '' OR v_agent_email = v_earner_email THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users WHERE email = v_agent_email) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_DEACTIVATED');
    END IF;

    SELECT
        id,
        COALESCE(is_agent, FALSE),
        (
            COALESCE(has_cancelled_monetization, FALSE) = FALSE
            AND (
                COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't')
                OR COALESCE(monetization_clicks, 0) >= 500
                OR COALESCE(is_affiliate, FALSE) = TRUE
                OR COALESCE(is_career, FALSE) = TRUE
                OR email IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
            )
        )
    INTO v_earner_id, v_earner_is_agent, v_earner_monetized
    FROM public.users
    WHERE email = v_earner_email
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND OR NOT COALESCE(v_earner_monetized, FALSE) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_NOT_MONETIZED');
    END IF;

    SELECT id
    INTO v_agent_id
    FROM public.users
    WHERE email = v_agent_email
    ORDER BY created_at ASC
    LIMIT 1;

    IF v_agent_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_FOUND');
    END IF;

    v_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    v_deducted := ROUND(p_gross_amount * v_rate, 2);

    IF v_deducted <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    v_net_earner := ROUND(p_gross_amount - v_deducted, 2);

    UPDATE public.users
    SET balance = GREATEST(0, ROUND(COALESCE(balance, 0) - v_deducted, 2))
    WHERE id = v_earner_id
    RETURNING balance INTO v_earner_new_bal;

    IF pg_try_advisory_xact_lock(hashtext('agent_yield_' || v_agent_email)) THEN
        WITH drained AS (
            UPDATE public.agent_commission_shards
            SET pending_amount = 0,
                updated_at = timezone('utc'::text, now())
            WHERE agent_email = v_agent_email
              AND pending_amount > 0
            RETURNING pending_amount
        )
        SELECT ROUND(COALESCE(SUM(pending_amount), 0), 2)
        INTO v_drained
        FROM drained;

        UPDATE public.users
        SET balance = ROUND(COALESCE(balance, 0) + v_deducted + COALESCE(v_drained, 0), 2),
            agent_total_earned = ROUND(COALESCE(agent_total_earned, 0) + v_deducted + COALESCE(v_drained, 0), 2)
        WHERE id = v_agent_id
        RETURNING balance INTO v_agent_new_bal;
    ELSE
        v_sharded := TRUE;
        v_shard := (abs(hashtext(v_earner_email)) % 64)::SMALLINT;
        INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
        VALUES (v_agent_email, v_shard, v_deducted, timezone('utc'::text, now()))
        ON CONFLICT (agent_email, shard_id)
        DO UPDATE SET
            pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 2),
            updated_at = timezone('utc'::text, now());
    END IF;

    UPDATE public.referrals
    SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_deducted, 2),
        commission_rate = v_rate
    WHERE id = v_ref_row.id;

    IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
        INSERT INTO public.agent_commission_logs (
            agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
        ) VALUES (
            v_agent_email, v_earner_email, 'ad_earn', p_ad_id, p_gross_amount, v_deducted, v_net_earner, v_rate
        );
    END IF;

    RETURN jsonb_build_object(
        'applied', true,
        'deducted', v_deducted,
        'net_earner_amount', v_net_earner,
        'earner_new_balance', v_earner_new_bal,
        'agent1_email', v_agent_email,
        'agent1_credit', v_deducted,
        'agent1_new_balance', v_agent_new_bal,
        'sharded', v_sharded,
        'rate', v_rate
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic(
    p_raw_cpi NUMERIC,
    p_ad_id TEXT DEFAULT NULL,
    p_earner_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cpi NUMERIC(15,4);
    v_aff_emails TEXT[];
    v_aff_count INT;
    v_per_aff_cut NUMERIC(15,4);
    v_email TEXT;
    v_lock_key BIGINT;
    v_shard_id INT;
    v_credited_count INT := 0;
    v_sharded_count INT := 0;
BEGIN
    v_cpi := COALESCE(p_raw_cpi, 0);
    IF v_cpi <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'per_affiliate_cut', 0);
    END IF;

    SELECT ARRAY_AGG(pa.email ORDER BY pa.email)
    INTO v_aff_emails
    FROM public.platform_affiliates pa
    WHERE pa.is_active = TRUE
      AND NOT EXISTS (
          SELECT 1 FROM public.deactivated_users du
          WHERE du.email = pa.email
      );

    v_aff_count := COALESCE(array_length(v_aff_emails, 1), 0);
    IF v_aff_count = 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', 0, 'per_affiliate_cut', 0);
    END IF;

    v_per_aff_cut := ROUND((v_cpi * 0.015) / v_aff_count, 4);
    IF v_per_aff_cut <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', v_aff_count, 'per_affiliate_cut', 0);
    END IF;

    FOREACH v_email IN ARRAY v_aff_emails LOOP
        v_lock_key := hashtext('aff_bal:' || v_email)::BIGINT;
        IF pg_try_advisory_xact_lock(v_lock_key) THEN
            UPDATE public.users
            SET balance = ROUND(COALESCE(balance, 0) + v_per_aff_cut, 4),
                affiliate_earned_total = ROUND(COALESCE(affiliate_earned_total, 0) + v_per_aff_cut, 4),
                monetized = 'true'
            WHERE email = v_email;
            IF FOUND THEN
                v_credited_count := v_credited_count + 1;
            END IF;
        ELSE
            IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
                v_shard_id := (ABS(hashtext(COALESCE(p_earner_email, '') || ':' || COALESCE(p_ad_id, '') || ':' || clock_timestamp()::TEXT)) % 64);
                INSERT INTO public.affiliate_yield_shards (affiliate_email, shard_id, pending_amount, updated_at)
                VALUES (v_email, v_shard_id, v_per_aff_cut, NOW())
                ON CONFLICT (affiliate_email, shard_id)
                DO UPDATE SET
                    pending_amount = ROUND(public.affiliate_yield_shards.pending_amount + EXCLUDED.pending_amount, 4),
                    updated_at = NOW();
                v_sharded_count := v_sharded_count + 1;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'affiliate_count', v_aff_count,
        'total_pool_share_pct', 1.5,
        'platform_fee_share_pct', 10,
        'per_affiliate_cut', v_per_aff_cut,
        'credited_direct', v_credited_count,
        'credited_sharded', v_sharded_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
