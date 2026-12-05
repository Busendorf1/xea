-- ==============================================================================
-- MIGRATION: 20261205010000_pin_and_mutual_scale_rpc.sql
-- Purpose:
--   1. Add reset_wallet_pin_atomic(p_email, p_pin_hash, p_hold_until) to collapse
--      PIN hash update, 24h security_hold_until, and lockout reset into 1 RPC.
--   2. Update claim_ad_earning_atomic to reject unmonetized claims (NOT v_is_monetized,
--      checking monetized AND NOT COALESCE(has_cancelled_monetization, FALSE))
--      with code 'MONETIZATION_REQUIRED' BEFORE incrementing addsactive.impression_count.
--   3. Add record_mutual_click_atomic to atomically update users.mutuals,
--      users.mutual_count, users.monetization_clicks, ATW/monetization status,
--      and addsactive/adds.mutual_adds_count in a single ACID transaction.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- SECTION 0: IDEMPOTENT COLUMN GUARDS (POSTGRES 11+ METADATA-ONLY)
-- ==============================================================================

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS security_hold_until TIMESTAMPTZ;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS wallet_pin_failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS wallet_pin_locked_until TIMESTAMPTZ;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS has_cancelled_monetization BOOLEAN NOT NULL DEFAULT FALSE;

-- ==============================================================================
-- SECTION 1: reset_wallet_pin_atomic
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.reset_wallet_pin_atomic(
    p_email TEXT,
    p_pin_hash TEXT,
    p_hold_until TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_email, '')));
    v_pin_hash TEXT := trim(COALESCE(p_pin_hash, ''));
    v_hold_until TIMESTAMPTZ := COALESCE(p_hold_until, now() + INTERVAL '24 hours');
    v_user_id UUID;
BEGIN
    IF v_email = '' OR v_pin_hash = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Email and PIN hash are required.'
        );
    END IF;

    UPDATE public.users
    SET
        wallet_pin_hash = v_pin_hash,
        security_hold_until = v_hold_until,
        wallet_pin_failed_attempts = 0,
        wallet_pin_locked_until = NULL
    WHERE email = v_email
    RETURNING id INTO v_user_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'User account not found.'
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'user_id', v_user_id,
        'security_hold_until', v_hold_until
    );
END;
$$;

REVOKE ALL ON FUNCTION public.reset_wallet_pin_atomic(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_wallet_pin_atomic(TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- ==============================================================================
-- SECTION 2: claim_ad_earning_atomic (Pre-impression MONETIZATION_REQUIRED check)
-- ==============================================================================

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
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER',
            'error', 'Invalid user identity.'
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_DEACTIVATED',
            'error', 'Account is deactivated.'
        );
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
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'User account not found.'
        );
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

    -- Enforce 403 MONETIZATION_REQUIRED BEFORE touching or incrementing addsactive.impression_count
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
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_FOUND',
            'error', 'Ad campaign is not active or does not exist.'
        );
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

    -- Atomically guard and claim campaign budget BEFORE mutating ad_impressions or user balance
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
    END IF;

    v_next_clicks := v_current_clicks + 1;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE
        WHEN v_is_exempt THEN 999999999.00
        ELSE (v_next_level * 30000.00)::NUMERIC(12,2)
    END;

    -- 85/15 Split: Max 85% earner share (0.51 base at 16s + up to 0.34 focus bonus); 0.51 default fallback
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 15.00));
    IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
        v_earn_rate := LEAST(
            ROUND((v_raw_cpi * 0.85)::numeric, 2),
            ROUND(p_expected_rate::numeric, 2)
        );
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

    IF v_existing_views IS NOT NULL THEN
        UPDATE public.ad_impressions
        SET
            view_count = COALESCE(view_count, 0) + 1,
            today_view_count = CASE
                WHEN last_viewed_at::date = CURRENT_DATE THEN COALESCE(today_view_count, 0) + 1
                ELSE 1
            END,
            last_viewed_at = now()
        WHERE ad_id = p_ad_id AND user_email = v_email_lower;
    ELSE
        INSERT INTO public.ad_impressions (
            ad_id,
            user_email,
            view_count,
            today_view_count,
            last_viewed_at
        ) VALUES (
            p_ad_id,
            v_email_lower,
            1,
            1,
            now()
        );
    END IF;

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE
            WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- Record earning transaction in public.payments so it appears immediately on statement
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
            NULLIF(CASE WHEN COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v1:%' THEN trim(v_ad_custom_brand) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v1:%' THEN trim(v_ad_custom_sponsor) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v1:%' THEN trim(v_owner_biz_name) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v1:%' THEN trim(v_owner_first_name) ELSE '' END, ''),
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
                user_email,
                reference,
                amount,
                currency,
                status,
                type,
                description,
                metadata,
                created_at
            ) VALUES (
                v_email_lower,
                v_tx_ref,
                v_net_credited,
                'NGN',
                'success',
                'earning',
                v_description,
                v_earning_meta,
                now()
            )
            ON CONFLICT (reference) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    -- Deduplicated monetization unlock notification at 500 clicks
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

    -- Deduplicated ATW upgrade notification for ATW2..ATW14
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
-- SECTION 3: record_mutual_click_atomic
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_skip_ad_impression BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_user_id UUID;
    v_balance NUMERIC(12,2);
    v_prev_clicks INT;
    v_next_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_prev_tier TEXT;
    v_next_tier TEXT;
    v_next_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_prev_monetized BOOLEAN := FALSE;
    v_next_monetized BOOLEAN := FALSE;
    v_mutuals TEXT[];
    v_mutual_count INT := 0;

    v_publisher_email TEXT;
    v_ad_paused BOOLEAN;
    v_ad_completed BOOLEAN;
    v_next_imp INT := 0;
    v_next_mut_adds INT := 0;
    v_already_mutual BOOLEAN := FALSE;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER',
            'error', 'Invalid user identity.'
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_DEACTIVATED',
            'error', 'Account is deactivated.'
        );
    END IF;

    SELECT
        lower(trim(COALESCE(user_email, ''))),
        COALESCE(is_paused, FALSE),
        (completed_at IS NOT NULL)
    INTO
        v_publisher_email,
        v_ad_paused,
        v_ad_completed
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND OR v_ad_paused OR v_ad_completed THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_FOUND',
            'error', 'Active campaign not found.'
        );
    END IF;

    IF v_publisher_email <> '' AND v_publisher_email = v_email_lower THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SELF_MUTUAL_FORBIDDEN',
            'error', 'You cannot add mutual from your own advertisement.'
        );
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
        suspended_until,
        COALESCE(mutuals, '{}'::TEXT[]),
        COALESCE(mutual_count, 0)
    INTO
        v_user_id,
        v_balance,
        v_prev_clicks,
        v_attention_score,
        v_prev_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_has_cancelled,
        v_suspended_until,
        v_mutuals,
        v_mutual_count
    FROM public.users
    WHERE email = v_email_lower
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'User account not found.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.'
        );
    END IF;

    -- Normalize mutuals array (lowercase, trimmed, deduplicated)
    SELECT COALESCE(array_agg(DISTINCT lower(trim(m))), '{}'::TEXT[])
    INTO v_mutuals
    FROM unnest(v_mutuals) AS m
    WHERE trim(m) <> '';

    v_mutual_count := GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0));
    v_already_mutual := (v_publisher_email <> '' AND v_publisher_email = ANY(v_mutuals));

    IF v_publisher_email <> '' AND NOT v_already_mutual AND v_mutual_count >= 50 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_LIMIT_REACHED',
            'error', 'Mutual limit reached (50 max).',
            'balance', v_balance,
            'clicks', v_prev_clicks
        );
    END IF;

    IF v_publisher_email <> '' AND NOT v_already_mutual AND COALESCE(array_length(v_mutuals, 1), 0) < 50 THEN
        v_mutuals := array_append(v_mutuals, v_publisher_email);
    END IF;

    v_mutual_count := LEAST(50, GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0)));
    v_next_clicks := v_prev_clicks + 1;
    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_email_lower IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
    );

    v_prev_monetized := (
        NOT v_has_cancelled
        AND (
            v_is_exempt
            OR v_monetized_val IN ('true', 'yes', '1', 't')
        )
    );
    v_next_monetized := (
        NOT v_has_cancelled
        AND (
            v_prev_monetized
            OR v_next_clicks >= 500
        )
    );

    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_prev_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;

    UPDATE public.users
    SET
        mutuals = v_mutuals,
        mutual_count = v_mutual_count,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = CASE WHEN v_next_monetized THEN 'true' ELSE monetized END,
        monetized_at = CASE
            WHEN v_next_monetized AND NOT v_prev_monetized THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    UPDATE public.addsactive
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id
    RETURNING COALESCE(impression_count, 0), COALESCE(mutual_adds_count, 0)
    INTO v_next_imp, v_next_mut_adds;

    UPDATE public.adds
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'MUTUAL_RECORDED',
        'balance', v_balance,
        'prev_clicks', v_prev_clicks,
        'clicks', v_next_clicks,
        'prev_monetized', v_prev_monetized,
        'monetized', v_next_monetized,
        'has_cancelled_monetization', v_has_cancelled,
        'prev_atw_tier', v_prev_tier,
        'atw_tier', v_next_tier,
        'attention_worth_score', v_attention_score,
        'is_exempt', v_is_exempt,
        'publisher_email', NULLIF(v_publisher_email, ''),
        'mutual_count', v_mutual_count,
        'mutuals', v_mutuals,
        'impression_count', v_next_imp,
        'mutual_adds_count', v_next_mut_adds
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) TO service_role;

COMMIT;
