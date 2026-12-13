-- ============================================================================
-- Pre-Production Security Audit Remediation Migration
--   1. Full `public` schema RLS + FORCE RLS + non-service_role policy/grant lockdown
--   2. `public.newsactive` highlight paid-budget invariant trigger (APP-C1)
--   3. Harden `public.guard_addsactive_cpi_paid_budget()` against total_cost = 0 bypass
--   4. Harden `public.claim_ad_earning_atomic()` (ad_account_status + admin_statement + zero hardcoded emails)
--   5. Harden `public.apply_agent_commission_atomic()` (zero hardcoded admin emails)
--   6. Fix `public.deactivate_user_atomic()` FOUND clobber bug before tombstone upsert
--   7. Restore full `public.run_database_cleanup_cron()` (recovery_trash + dormancy + shard flushes + 72h unpaid check)
--   8. Enforce `SET search_path = public` & `service_role`-only EXECUTE on all SECURITY DEFINER functions
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Full `public` Schema RLS + FORCE RLS + Privilege Lockdown (H-15)
--    Closes all direct PostgREST `anon` / `authenticated` table exposure
--    (including `users`, `payments`, `help_tickets`, `blocked_ads`,
--    `blocked_advertisers`, `read_announcements`, `newsletter_subscribers`,
--    `business_subscribers`, `referrals`, and any newly added tables).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl RECORD;
    v_pol RECORD;
BEGIN
    -- Drop all non-service_role RLS policies across public schema
    FOR v_pol IN
        SELECT schemaname, tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND NOT (
              array_length(roles, 1) = 1
              AND roles[1] = 'service_role'
          )
    LOOP
        EXECUTE format(
            'DROP POLICY IF EXISTS %I ON %I.%I;',
            v_pol.policyname,
            v_pol.schemaname,
            v_pol.tablename
        );
    END LOOP;

    -- Enable + Force RLS and revoke PUBLIC/anon/authenticated grants on every base table in public
    FOR v_tbl IN
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', v_tbl.tablename);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', v_tbl.tablename);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated;', v_tbl.tablename);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role;', v_tbl.tablename);

        -- Ensure an explicit service_role bypass policy exists alongside FORCE RLS
        IF NOT EXISTS (
            SELECT 1
            FROM pg_policies
            WHERE schemaname = 'public'
              AND tablename = v_tbl.tablename
              AND policyname = 'service_role_full_access'
        ) THEN
            EXECUTE format(
                'CREATE POLICY service_role_full_access ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true);',
                v_tbl.tablename
            );
        END IF;
    END LOOP;
END;
$$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Database-Layer Highlight Paid-Budget Invariant on `public.newsactive` (APP-C1)
--    Blocks unbacked highlight `bid_price` inflation at the database layer.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_newsactive_bid_paid_budget()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_days NUMERIC;
    v_total_cost NUMERIC;
    v_bid_price NUMERIC;
    v_max_funded_daily NUMERIC;
BEGIN
    IF COALESCE(NEW.is_admin_post, FALSE) = TRUE THEN
        RETURN NEW;
    END IF;

    v_days := GREATEST(1, LEAST(90, COALESCE(NEW.campaign_days, 1)));
    v_total_cost := COALESCE(NEW.total_cost, 0);
    v_bid_price := COALESCE(NEW.bid_price, 0);

    IF v_bid_price > 0 THEN
        -- Allow ₦1.00 rounding slack for currency conversions and amortization rounding
        v_max_funded_daily := ROUND((GREATEST(0, v_total_cost) / v_days)::NUMERIC, 4) + 1.00;
        IF v_bid_price > v_max_funded_daily THEN
            RAISE EXCEPTION 'HIGHLIGHT_BID_EXCEEDS_PAID_BUDGET: bid_price (%) exceeds funded daily budget (total_cost % / days % = %)',
                v_bid_price, v_total_cost, v_days, v_max_funded_daily;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_newsactive_bid_paid_budget() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.newsactive') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_newsactive_bid_paid_budget ON public.newsactive;
        CREATE TRIGGER trg_guard_newsactive_bid_paid_budget
            BEFORE INSERT OR UPDATE OF bid_price, campaign_days, total_cost, is_admin_post
            ON public.newsactive
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_newsactive_bid_paid_budget();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Harden `public.guard_addsactive_cpi_paid_budget()` (M-8)
--    Removes the `v_total_cost > 0` loophole so non-admin rows with total_cost = 0
--    cannot bypass CPI budget validation.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_addsactive_cpi_paid_budget()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_impressions NUMERIC;
    v_total_cost NUMERIC;
    v_cpi NUMERIC;
    v_max_funded_cpi NUMERIC;
BEGIN
    -- Platform / admin free posts have cost_per_impression = 0 and total_cost = 0
    IF COALESCE(NEW.is_admin_post, FALSE) = TRUE THEN
        RETURN NEW;
    END IF;

    v_impressions := COALESCE(NEW.impressions, 0);
    v_total_cost := COALESCE(NEW.total_cost, 0);
    v_cpi := COALESCE(NEW.cost_per_impression, 0);

    IF v_impressions > 0 AND v_cpi > 0 THEN
        -- Allow ₦1.00 rounding slack for currency conversions and remaining-impression upgrades
        v_max_funded_cpi := ROUND((GREATEST(0, v_total_cost) / v_impressions)::NUMERIC, 4) + 1.00;
        IF v_cpi > v_max_funded_cpi THEN
            -- Allow legitimate mid-campaign CPI upgrade where remaining impressions were paid at new CPI
            IF TG_OP = 'UPDATE' AND OLD.id IS NOT NULL THEN
                DECLARE
                    v_old_cpi NUMERIC := COALESCE(OLD.cost_per_impression, 0);
                    v_old_total NUMERIC := COALESCE(OLD.total_cost, 0);
                    v_old_rem NUMERIC := GREATEST(0, COALESCE(OLD.impressions, 0) - COALESCE(OLD.impression_count, 0));
                    v_add_imps NUMERIC := GREATEST(0, v_impressions - COALESCE(OLD.impressions, 0));
                    v_required_delta NUMERIC :=
                        GREATEST(0, (v_cpi - v_old_cpi) * v_old_rem) + (v_add_imps * v_cpi);
                BEGIN
                    IF v_total_cost <= 0 OR (v_total_cost - v_old_total) + 1.00 < v_required_delta THEN
                        RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds funded boost delta (paid delta %, required %)',
                            v_cpi, (v_total_cost - v_old_total), v_required_delta;
                    END IF;
                END;
            ELSE
                RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds total_cost/impressions (%)',
                    v_cpi, v_max_funded_cpi;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_addsactive_cpi_paid_budget() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_addsactive_cpi_paid_budget ON public.addsactive;
        CREATE TRIGGER trg_guard_addsactive_cpi_paid_budget
            BEFORE INSERT OR UPDATE OF cost_per_impression, impressions, total_cost, is_admin_post
            ON public.addsactive
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_addsactive_cpi_paid_budget();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Harden `public.claim_ad_earning_atomic()` (M-8 + M-3)
--    - Enforces `users.ad_account_status` ban/suspension/deactivation check
--    - Rejects ads whose `admin_statement` starts with `REJECTED:` or `BLOCKED:`
--    - Removes hardcoded `admin@paayh.com` / `support@paayh.com` email bypasses
-- ----------------------------------------------------------------------------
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
    v_is_db_admin BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_acct_status TEXT;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_admin_stmt TEXT;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;
    v_ad_owner_email TEXT;
    v_ad_mutual_targets TEXT[] := '{}'::TEXT[];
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
        u.id,
        COALESCE(u.balance, 0),
        COALESCE(u.monetization_clicks, 0),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        lower(COALESCE(u.monetized::TEXT, 'false')),
        COALESCE(u.is_affiliate, FALSE),
        COALESCE(u.is_career, FALSE),
        (COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'),
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active')))
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_has_cancelled,
        v_suspended_until,
        v_acct_status
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently restricted from earning.'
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
        OR v_is_db_admin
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
        admin_statement,
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1),
        user_email,
        COALESCE(mutual_targets, '{}'::TEXT[]),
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
        v_ad_admin_stmt,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_ad_owner_email,
        v_ad_mutual_targets,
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

    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%' THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign has been moderated and is not eligible for rewards.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

    -- Server-side mutual guard: mutual targets receive free mutual delivery and NEVER earn from paid budget
    IF EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_ad_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_AD_NOT_EARNABLE',
            'error', 'Mutual ads do not pay earning rewards.'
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

-- ----------------------------------------------------------------------------
-- 5. Harden `public.apply_agent_commission_atomic()` (remove hardcoded admin emails)
-- ----------------------------------------------------------------------------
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
    v_ref_row RECORD;
    v_agent_email TEXT;
    v_earner_id UUID;
    v_earner_bal NUMERIC(12,2);
    v_earner_is_agent BOOLEAN;
    v_earner_monetized BOOLEAN;
    v_agent_id UUID;
    v_rate NUMERIC(6,4);
    v_requested_deduct NUMERIC(12,2);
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
        u.id,
        GREATEST(0, COALESCE(u.balance, 0.00)),
        COALESCE(u.is_agent, FALSE),
        (
            COALESCE(u.has_cancelled_monetization, FALSE) = FALSE
            AND (
                COALESCE(u.monetized::text, 'false') IN ('true', 'yes', '1', 't')
                OR COALESCE(u.monetization_clicks, 0) >= 500
                OR COALESCE(u.is_affiliate, FALSE) = TRUE
                OR COALESCE(u.is_career, FALSE) = TRUE
                OR COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) = TRUE
                OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'
            )
        )
    INTO v_earner_id, v_earner_bal, v_earner_is_agent, v_earner_monetized
    FROM public.users u
    WHERE u.email = v_earner_email
    ORDER BY u.created_at ASC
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
    v_requested_deduct := ROUND(p_gross_amount * v_rate, 2);
    -- Strict conservation of funds: never credit the agent more than was actually debited from earner
    v_deducted := LEAST(v_earner_bal, v_requested_deduct);

    IF v_deducted <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'INSUFFICIENT_EARNER_BALANCE');
    END IF;

    v_net_earner := ROUND(p_gross_amount - v_deducted, 2);

    UPDATE public.users
    SET balance = ROUND(COALESCE(balance, 0) - v_deducted, 2)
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

-- ----------------------------------------------------------------------------
-- 6. Fix `public.deactivate_user_atomic()` FOUND Clobber Bug (L-3)
--    Captures `v_user_found := FOUND` before inserting into `deactivated_users`
--    so already-deleted accounts exit cleanly instead of dereferencing NULL `v_user_row.id`.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email            TEXT := lower(trim(COALESCE(p_email, '')));
  v_user_row         public.users%ROWTYPE;
  v_user_found       BOOLEAN := FALSE;
  v_username         TEXT;
  v_ref_code         TEXT;
  v_pseudonym        TEXT;
  v_referrer         TEXT;
  v_referees         TEXT[] := '{}';
  v_mutual_holders   TEXT[] := '{}';
  v_ad_ids           UUID[] := '{}';
  v_highlight_ids    UUID[] := '{}';
  v_notif_targets    TEXT[] := '{}';
  v_notifs_sent      INT := 0;
  v_tbl              TEXT;
  v_batch_id         UUID := gen_random_uuid();
  v_related_rows     JSONB := '[]'::jsonb;
  v_tbl_rows         JSONB;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid email address');
  END IF;

  SET LOCAL lock_timeout = '3s';
  SET LOCAL statement_timeout = '30s';

  v_pseudonym := 'deleted_' || md5(v_email);

  -- 1. Lock user row and capture FOUND immediately BEFORE the tombstone upsert
  SELECT *
  INTO v_user_row
  FROM public.users
  WHERE lower(trim(email)) = v_email
  FOR UPDATE;
  v_user_found := FOUND;

  INSERT INTO public.deactivated_users (email, deactivated_at, reason)
  VALUES (v_email, now(), 'user_deactivated')
  ON CONFLICT (email) DO UPDATE SET deactivated_at = now();

  IF NOT v_user_found THEN
    RETURN jsonb_build_object(
      'success', true,
      'email', v_email,
      'ledger_pseudonym', v_pseudonym,
      'referrer_email', NULL,
      'referee_emails', '[]'::jsonb,
      'mutual_holder_emails', '[]'::jsonb,
      'notifications_sent', 0,
      'notice', 'Account tombstone recorded; user record already removed'
    );
  END IF;

  v_username := v_user_row.username;
  v_ref_code := v_user_row.referral_code;

  -- Snapshot user's owned campaigns, highlights, bids, tickets & bookmarks BEFORE deletion
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'help_tickets'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      EXECUTE format('SELECT COALESCE(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) FROM public.%I t WHERE lower(trim(t.user_email)) = $1', v_tbl)
        INTO v_tbl_rows USING v_email;
      IF jsonb_array_length(COALESCE(v_tbl_rows, '[]'::jsonb)) > 0 THEN
        INSERT INTO public.recovery_trash (
          batch_id, action_type, source_table, source_id, user_email, title,
          row_data, storage_objects, restore_mode, deleted_by, reason
        )
        SELECT
          v_batch_id,
          'account_deactivation_asset',
          v_tbl,
          COALESCE(elem->>'id', v_email),
          v_email,
          left(COALESCE(elem->>'ad_content', elem->>'title', elem->>'subject', v_tbl || ' row'), 140),
          elem,
          public.extract_storage_objects_from_row(v_tbl, elem),
          'insert',
          'rpc:deactivate_user_atomic',
          'Account deactivation/forfeiture cascade'
        FROM jsonb_array_elements(v_tbl_rows) AS elem;
      END IF;
    END IF;
  END LOOP;

  -- Capture primary user snapshot + ledger pseudonym for 1-click restoration
  INSERT INTO public.recovery_trash (
    batch_id, action_type, source_table, source_id, user_email, title,
    row_data, related_rows, storage_objects, restore_mode, deleted_by, reason
  )
  VALUES (
    v_batch_id,
    'account_deactivation',
    'users',
    v_user_row.id::text,
    v_email,
    'User Account: ' || COALESCE(NULLIF(trim(v_username), ''), v_email),
    to_jsonb(v_user_row) || jsonb_build_object('_recovery_ledger_pseudonym', v_pseudonym),
    v_related_rows,
    public.extract_storage_objects_from_row('users', to_jsonb(v_user_row)),
    'insert',
    'rpc:deactivate_user_atomic',
    'Account deactivation or dormancy cleanup'
  );

  -- 2. Capture full social/referral graph
  SELECT lower(trim(referrer_email)) INTO v_referrer
  FROM public.referrals
  WHERE lower(trim(referee_email)) = v_email
  LIMIT 1;

  SELECT COALESCE(array_agg(DISTINCT lower(trim(referee_email))), '{}')
  INTO v_referees
  FROM public.referrals
  WHERE lower(trim(referrer_email)) = v_email;

  SELECT COALESCE(array_agg(DISTINCT lower(trim(email))), '{}')
  INTO v_mutual_holders
  FROM public.users
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  -- 3. Scrub mutuals & referrals
  UPDATE public.users
  SET
    mutuals = COALESCE(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), '{}'),
    mutual_count = COALESCE(array_length(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), 1), 0)
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'referred_by') THEN
    UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = v_email;
    IF v_ref_code IS NOT NULL AND trim(v_ref_code) <> '' THEN
      UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = lower(trim(v_ref_code));
    END IF;
  END IF;

  DELETE FROM public.referrals WHERE lower(trim(referrer_email)) = v_email;
  DELETE FROM public.referrals WHERE lower(trim(referee_email)) = v_email;

  -- 4. Collect user's Ad IDs & Highlight IDs
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_ad_ids
    FROM (
      SELECT id FROM public.addsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.adds WHERE lower(trim(user_email)) = v_email
    ) ads_union;
  END IF;

  IF to_regclass('public.newsactive') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_highlight_ids
    FROM (
      SELECT id FROM public.newsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.news WHERE lower(trim(user_email)) = v_email
    ) news_union;
  END IF;

  -- 5. Remove bidded_ads & bidded_highlights
  IF to_regclass('public.bidded_ads') IS NOT NULL THEN
    IF array_length(v_ad_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_ads WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_ads' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_ads WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF to_regclass('public.bidded_highlights') IS NOT NULL THEN
    IF array_length(v_highlight_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_highlights WHERE highlight_id = ANY(v_highlight_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_highlights' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_highlights WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF array_length(v_ad_ids, 1) IS NOT NULL THEN
    IF to_regclass('public.ad_impressions') IS NOT NULL THEN
      DELETE FROM public.ad_impressions WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF to_regclass('public.ad_impression_shards') IS NOT NULL THEN
      DELETE FROM public.ad_impression_shards WHERE ad_id = ANY(v_ad_ids);
    END IF;
  END IF;

  -- 6. Hard-delete user-owned campaigns & PII tables (now safely archived for 30 days)
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive',
    'notifications', 'ad_impressions', 'read_announcements', 'help_tickets',
    'premium_subscribers', 'user_devices', 'push_subscriptions', 'user_interests'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['ad_reports', 'blocked_advertisers', 'blocked_ads'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'reporter_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(reporter_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'advertiser_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(advertiser_email)) = $1', v_tbl) USING v_email;
      END IF;
    END IF;
  END LOOP;

  IF to_regclass('public.completed_ads_ratings') IS NOT NULL THEN
    DELETE FROM public.completed_ads_ratings WHERE lower(trim(advertiser_email)) = v_email;
  END IF;
  IF to_regclass('public.newsletter_subscribers') IS NOT NULL THEN
    DELETE FROM public.newsletter_subscribers WHERE lower(trim(email)) = v_email;
  END IF;
  IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
    DELETE FROM public.affiliate_yield_shards WHERE lower(trim(affiliate_email)) = v_email;
  END IF;

  -- 7. Pseudonymise retained financial records (5-year AML retention)
  FOREACH v_tbl IN ARRAY ARRAY['payments', 'forfeited_balances', 'agent_commission_logs'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('UPDATE public.%I SET user_email = $2 WHERE lower(trim(user_email)) = $1', v_tbl)
          USING v_email, v_pseudonym;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'username') THEN
        EXECUTE format('UPDATE public.%I SET username = NULL WHERE user_email = $1', v_tbl) USING v_pseudonym;
      END IF;
    END IF;
  END LOOP;

  -- 8. Delete the primary user record
  DELETE FROM public.users WHERE id = v_user_row.id;

  -- 9. Batch-insert notifications for peers
  IF to_regclass('public.notifications') IS NOT NULL THEN
    SELECT COALESCE(array_agg(DISTINCT t), '{}')
    INTO v_notif_targets
    FROM (
      SELECT v_referrer AS t WHERE v_referrer IS NOT NULL AND v_referrer <> '' AND v_referrer <> v_email
      UNION
      SELECT unnest(v_referees) AS t
      UNION
      SELECT unnest(v_mutual_holders) AS t
    ) peers
    WHERE t IS NOT NULL
      AND t <> ''
      AND t <> v_email
      AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = t);

    IF array_length(v_notif_targets, 1) IS NOT NULL THEN
      INSERT INTO public.notifications (user_email, title, message, read, created_at)
      SELECT
        target_email,
        'Connection Account Deactivated',
        COALESCE(NULLIF(trim(v_username), ''), 'A connected user') || ' has permanently deactivated their account and been removed from your connections.',
        FALSE,
        now()
      FROM unnest(v_notif_targets) AS target_email;
      GET DIAGNOSTICS v_notifs_sent = ROW_COUNT;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'email', v_email,
    'batch_id', v_batch_id,
    'referrer_email', v_referrer,
    'referee_emails', to_jsonb(v_referees),
    'mutual_holder_emails', to_jsonb(v_mutual_holders),
    'ledger_pseudonym', v_pseudonym,
    'notifications_sent', v_notifs_sent
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
  WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$$;

REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. Restore Full `public.run_database_cleanup_cron()` (preserving 72h unpaid check
--    AND recovery_trash archiving, dormancy forfeiture, shard flushes & stats refresh)
-- ----------------------------------------------------------------------------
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
  v_trash_purge JSONB := '{}'::jsonb;
  v_dormant_res JSONB;
  v_aff_flush JSONB;
  v_agent_flush JSONB;
  v_cap_refresh JSONB;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  -- 1. Archive & purge expired approved unpaid ads (> 3 days from approval timestamp)
  WITH doomed_ads AS (
    SELECT * FROM public.adds
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND COALESCE(payment_status, 'unpaid') <> 'paid'
      AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  ),
  archived_ads AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_approved_ad', 'adds', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Approved Ad ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('adds', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Approved ad unpublished (>3 days)'
    FROM doomed_ads d
    RETURNING source_id
  )
  DELETE FROM public.adds a USING archived_ads ar WHERE a.id::text = ar.source_id;
  GET DIAGNOSTICS v_expired_ads = ROW_COUNT;

  -- 2. Archive & purge expired approved unpaid highlights (> 3 days from approval timestamp)
  WITH doomed_news AS (
    SELECT * FROM public.news
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND COALESCE(payment_status, 'unpaid') <> 'paid'
      AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  ),
  archived_news AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_approved_highlight', 'news', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.content), ''), 'Highlight ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('news', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Approved highlight unpublished (>3 days)'
    FROM doomed_news d
    RETURNING source_id
  )
  DELETE FROM public.news n USING archived_news ar WHERE n.id::text = ar.source_id;
  GET DIAGNOSTICS v_expired_news = ROW_COUNT;

  -- 3. Purge expired live highlights
  v_expired_active_news := public.delete_expired_news();

  -- 4. Archive & purge completed active ads past 72h window
  WITH doomed_completed AS (
    SELECT * FROM public.addsactive
    WHERE completed_at IS NOT NULL AND completed_at < NOW() - INTERVAL '72 hours'
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  ),
  archived_completed AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_completed_ad', 'addsactive', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Active Ad ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('addsactive', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Completed ad exceeded 72h archive window'
    FROM doomed_completed d
    RETURNING source_id
  )
  DELETE FROM public.addsactive aa USING archived_completed ar WHERE aa.id::text = ar.source_id;
  GET DIAGNOSTICS v_completed_ads = ROW_COUNT;

  -- 5. Purge resolved help tickets & lift expired temporary suspensions
  v_tickets := public.delete_resolved_help_tickets();

  UPDATE public.users
  SET suspended_until = NULL
  WHERE suspended_until IS NOT NULL AND suspended_until < NOW();
  GET DIAGNOSTICS v_cooldowns = ROW_COUNT;

  -- 6. Inactivity resets, 60-day dormancy forfeiture, shard flushes, capacity refresh & trash GC
  v_inactive_resets := public.reset_inactive_monetized_users();
  v_dormant_res := public.forfeit_dormant_user_balances_60_days();
  v_aff_flush := public.flush_affiliate_yield_shards_atomic(NULL);
  v_agent_flush := public.flush_agent_commission_shards_atomic(NULL, 500);
  v_cap_refresh := public.refresh_ad_capacity_stats();
  v_trash_purge := public.purge_expired_recovery_trash(2000, 10);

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
    'recovery_trash_purge', v_trash_purge,
    'executed_at', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.run_database_cleanup_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_database_cleanup_cron() TO service_role;

-- ----------------------------------------------------------------------------
-- 8. Pin `SET search_path = public` & Lock EXECUTE on All SECURITY DEFINER RPCs (L-1)
--    Explicitly leaves `public.get_public_member_count()` publicly callable.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_fn RECORD;
BEGIN
    FOR v_fn IN
        SELECT
            p.oid,
            p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            p.proconfig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prosecdef = TRUE
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.objid = p.oid
                AND d.deptype = 'e'
          )
    LOOP
        IF v_fn.proconfig IS NULL
           OR NOT EXISTS (
               SELECT 1
               FROM unnest(v_fn.proconfig) AS cfg
               WHERE cfg LIKE 'search_path=%'
           ) THEN
            EXECUTE format(
                'ALTER FUNCTION public.%I(%s) SET search_path = public;',
                v_fn.proname,
                v_fn.args
            );
        END IF;

        IF v_fn.proname = 'get_public_member_count' AND v_fn.args = '' THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.get_public_member_count() TO anon, authenticated, service_role;';
        ELSE
            EXECUTE format(
                'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated;',
                v_fn.proname,
                v_fn.args
            );
            EXECUTE format(
                'GRANT EXECUTE ON FUNCTION public.%I(%s) TO service_role;',
                v_fn.proname,
                v_fn.args
            );
        END IF;
    END LOOP;
END;
$$;

COMMIT;
