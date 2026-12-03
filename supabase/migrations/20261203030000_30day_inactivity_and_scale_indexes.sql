-- Migration: 30-day inactivity monetization window + 500M+ B-tree scale indexes
-- 1. Updates inactivity reset threshold from 7 days to 30 days in:
--    - public.check_and_update_monetization_status(TEXT)
--    - public.reset_inactive_monetized_users()
--    - public.run_database_cleanup_cron()
-- 2. Adds partial B-tree indexes for exact equality / .in() feed & queue lookups (replacing any ilike scans).

BEGIN;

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
  WHERE lower(trim(email)) = v_email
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
  v_old_level := CASE
    WHEN v_user.atw_tier ~* '^ATW[0-9]+$' THEN GREATEST(1, LEAST(14, substring(upper(trim(v_user.atw_tier)) from '[0-9]+')::INT))
    ELSE 1
  END;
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
      WHERE lower(n.user_email) = v_email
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
      WHERE lower(n.user_email) = v_email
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

CREATE OR REPLACE FUNCTION public.reset_inactive_monetized_users()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT := 0;
BEGIN
  WITH updated AS (
    UPDATE public.users
    SET monetized = 'false',
        monetization_clicks = 0
    WHERE last_active_at < (now() - INTERVAL '30 days')
      AND (COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't') OR COALESCE(monetization_clicks, 0) > 0)
      AND COALESCE(is_affiliate, false) = false
      AND COALESCE(is_career, false) = false
      AND lower(trim(email)) NOT IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com')
    RETURNING id
  )
  SELECT COUNT(*) INTO v_count FROM updated;

  RETURN v_count;
END;
$$;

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
        WHERE monetization_clicks > 0
          AND monetization_clicks < 500
          AND COALESCE(monetized::text, 'false') NOT IN ('true', 'yes', '1', 't')
          AND COALESCE(is_affiliate, FALSE) = FALSE
          AND COALESCE(is_career, FALSE) = FALSE
          AND last_active_at IS NOT NULL
          AND last_active_at < NOW() - INTERVAL '30 days'
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.users u
    SET monetization_clicks = 0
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

-- Exact B-tree indexes for 500M+ feed country .in() queries and campaign queue checks
CREATE INDEX IF NOT EXISTS idx_addsactive_country_exact_active
    ON public.addsactive (country, bid_price DESC, cost_per_impression DESC, created_at DESC)
    WHERE completed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_adds_user_email_queue
    ON public.adds (user_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_news_user_email_queue
    ON public.news (user_email, created_at DESC);

REVOKE ALL ON FUNCTION public.check_and_update_monetization_status(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_update_monetization_status(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reset_inactive_monetized_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_inactive_monetized_users() TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
