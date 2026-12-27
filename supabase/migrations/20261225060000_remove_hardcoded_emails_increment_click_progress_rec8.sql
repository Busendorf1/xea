-- ==============================================================================
-- Migration: 20261225060000_remove_hardcoded_emails_increment_click_progress_rec8.sql
-- Purpose (Recommendation #8 / P0 #8):
--   1. Replace hardcoded personal/operator email exemptions inside
--      `public.increment_user_click_progress(TEXT, INT)` with a strictly
--      DB-driven check aligned with `20261221020000`:
--        - `public.users.is_affiliate` (or active row in `public.platform_affiliates`)
--        - `public.users.is_career`
--        - `public.users.is_admin` / `public.users.role IN ('admin', 'super_admin')`
--          (read safely via `to_jsonb(u)`)
--        - Active row in `public.admin_roles` (`ar.is_active = TRUE`)
--   2. Harden `public.increment_user_click_progress(TEXT, INT)` with:
--        - `SET search_path = public, pg_temp`
--        - `SET statement_timeout = '10s'`
--        - `SET lock_timeout = '2s'`
--        - `REVOKE ALL ... FROM PUBLIC, anon, authenticated`
--        - `GRANT EXECUTE ... TO service_role`
--   3. Idempotently verify RLS and service_role-only lockdown on
--      `public.admin_roles` and `public.platform_affiliates`.
--
-- Staging/Prod One-Time Operator Check (run outside migrations as needed):
--   Ensure legitimate operator/admin accounts have active rows in
--   `public.admin_roles` (with `is_active = TRUE`), and affiliates have
--   `public.users.is_affiliate = TRUE` (synced to `public.platform_affiliates`).
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. Idempotently ensure RBAC / affiliate config tables are locked down
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY['admin_roles', 'platform_affiliates'] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_tbl);
            EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_tbl);
        END IF;
    END LOOP;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Replace `public.increment_user_click_progress(TEXT, INT)` without hardcoded emails
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_user_click_progress(
    p_email TEXT,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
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
    v_is_db_admin BOOLEAN := FALSE;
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
        u.id,
        COALESCE(u.monetization_clicks, 0),
        CASE
            WHEN lower(COALESCE(u.monetized::text, 'false')) IN ('true', 'yes', '1', 't') THEN TRUE
            ELSE FALSE
        END,
        COALESCE(u.has_cancelled_monetization, FALSE),
        COALESCE(u.is_affiliate, FALSE),
        COALESCE(u.is_career, FALSE),
        (
            CASE
                WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                ELSE FALSE
            END
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
            OR EXISTS (
                SELECT 1
                FROM public.admin_roles ar
                WHERE lower(trim(ar.email)) = v_email_lower
                  AND ar.is_active = TRUE
            )
        ),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        COALESCE(u.last_active_at, timezone('utc'::text, now()))
    INTO
        v_user_id,
        v_prev_clicks,
        v_was_monetized,
        v_has_cancelled,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_attention_score,
        v_prev_tier,
        v_last_active
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found.');
    END IF;

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_is_db_admin
        OR EXISTS (
            SELECT 1
            FROM public.platform_affiliates pa
            WHERE lower(trim(pa.email)) = v_email_lower
              AND pa.is_active = TRUE
        )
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

COMMIT;
