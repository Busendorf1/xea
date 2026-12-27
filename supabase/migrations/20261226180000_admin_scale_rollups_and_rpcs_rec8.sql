-- ==============================================================================
-- Migration: 20261226180000_admin_scale_rollups_and_rpcs_rec8.sql
-- Purpose: Web Admin Audit Recommendation #8 (500M+ Scale Optimizations)
--   1. Create O(1) summary rollup tables + refresh helpers:
--        - public.admin_master_statement_rollup
--        - public.admin_platform_fee_rollup
--   2. Optimize get_admin_overview_stats() to read O(1) from
--      public.platform_stats_rollup (and update refresh_platform_stats_rollup()
--      so it computes fresh stats directly without circular self-reading).
--   3. Optimize get_master_statement_metrics() and
--      get_admin_platform_fee_summary() to read O(1) rollups when populated.
--   4. Add get_traffic_geo_aggregated_atomic() for exact SQL-side
--      SUM(visits) GROUP BY aggregation (eliminates 1,500-row JS truncation).
--   5. Non-destructive monthly partitioning runbook/checklist (COMMENT ONLY —
--      does NOT run table-rewriting ALTER TABLE on live ledger tables).
--
-- Forward-only, idempotent, zero active ILIKE, zero blocking indexes on
-- existing tables, all SECURITY DEFINER functions locked to service_role.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Rollup Tables (O(1) single-row summary snapshots)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_master_statement_rollup (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  total_inflows NUMERIC(20, 2) NOT NULL DEFAULT 0.00,
  total_outflows NUMERIC(20, 2) NOT NULL DEFAULT 0.00,
  net_platform_flow NUMERIC(20, 2) NOT NULL DEFAULT 0.00,
  total_successful_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.admin_master_statement_rollup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_master_statement_rollup FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.admin_master_statement_rollup TO service_role;

CREATE TABLE IF NOT EXISTS public.admin_platform_fee_rollup (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  total_fee_ngn NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  total_transactions BIGINT NOT NULL DEFAULT 0,
  last30d_fee_ngn NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  last30d_transactions BIGINT NOT NULL DEFAULT 0,
  total_fee_usd_native NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  by_withdrawal NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  by_p2p_transfer NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  by_ad_payment NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  by_highlight NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  by_boost NUMERIC(20, 4) NOT NULL DEFAULT 0.0000,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.admin_platform_fee_rollup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_platform_fee_rollup FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.admin_platform_fee_rollup TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Rollup Refresh RPCs (run from cron / background worker, never hot GETs)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_admin_master_statement_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_inflows NUMERIC(20, 2) := 0;
  v_outflows NUMERIC(20, 2) := 0;
  v_success_count BIGINT := 0;
BEGIN
  SELECT
    COALESCE(SUM(CASE
      WHEN LOWER(COALESCE(type, '')) NOT IN (
        'withdrawal',
        'transfer_sent',
        'transfer_reversal_debit',
        'earning',
        'earn',
        'ad_earning',
        'poll_earning',
        'transfer_received',
        'transfer_reversal_credit',
        'admin_adjustment'
      ) THEN COALESCE(amount, 0)
      ELSE 0
    END), 0),
    COALESCE(SUM(CASE
      WHEN LOWER(COALESCE(type, '')) = 'withdrawal' THEN COALESCE(amount, 0)
      ELSE 0
    END), 0),
    COUNT(*)
  INTO v_inflows, v_outflows, v_success_count
  FROM public.payments
  WHERE status = 'success';

  INSERT INTO public.admin_master_statement_rollup (
    id, total_inflows, total_outflows, net_platform_flow, total_successful_count, updated_at
  ) VALUES (
    1,
    ROUND(v_inflows, 2),
    ROUND(v_outflows, 2),
    ROUND(v_inflows - v_outflows, 2),
    v_success_count,
    NOW()
  )
  ON CONFLICT (id) DO UPDATE SET
    total_inflows = EXCLUDED.total_inflows,
    total_outflows = EXCLUDED.total_outflows,
    net_platform_flow = EXCLUDED.net_platform_flow,
    total_successful_count = EXCLUDED.total_successful_count,
    updated_at = NOW();

  RETURN jsonb_build_object(
    'totalInflows', ROUND(v_inflows, 2),
    'totalOutflows', ROUND(v_outflows, 2),
    'netPlatformFlow', ROUND(v_inflows - v_outflows, 2),
    'totalSuccessfulCount', v_success_count,
    'updatedAt', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_master_statement_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_master_statement_rollup() TO service_role;

CREATE OR REPLACE FUNCTION public.refresh_admin_platform_fee_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_total_fee NUMERIC(20, 4) := 0;
  v_total_tx BIGINT := 0;
  v_30d_fee NUMERIC(20, 4) := 0;
  v_30d_tx BIGINT := 0;
  v_usd NUMERIC(20, 4) := 0;
  v_wd NUMERIC(20, 4) := 0;
  v_p2p NUMERIC(20, 4) := 0;
  v_ad NUMERIC(20, 4) := 0;
  v_hl NUMERIC(20, 4) := 0;
  v_boost NUMERIC(20, 4) := 0;
BEGIN
  SELECT
    COALESCE(SUM(fee_amount_ngn), 0),
    COUNT(*),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days'), 0),
    COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days'),
    COALESCE(SUM(fee_amount_local) FILTER (WHERE currency = 'USD'), 0),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'withdrawal'), 0),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'p2p_transfer'), 0),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'ad_payment'), 0),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'highlight'), 0),
    COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'boost'), 0)
  INTO
    v_total_fee, v_total_tx, v_30d_fee, v_30d_tx, v_usd,
    v_wd, v_p2p, v_ad, v_hl, v_boost
  FROM public.platform_fee_ledger;

  INSERT INTO public.admin_platform_fee_rollup (
    id, total_fee_ngn, total_transactions, last30d_fee_ngn, last30d_transactions,
    total_fee_usd_native, by_withdrawal, by_p2p_transfer, by_ad_payment, by_highlight, by_boost, updated_at
  ) VALUES (
    1, v_total_fee, v_total_tx, v_30d_fee, v_30d_tx,
    v_usd, v_wd, v_p2p, v_ad, v_hl, v_boost, NOW()
  )
  ON CONFLICT (id) DO UPDATE SET
    total_fee_ngn = EXCLUDED.total_fee_ngn,
    total_transactions = EXCLUDED.total_transactions,
    last30d_fee_ngn = EXCLUDED.last30d_fee_ngn,
    last30d_transactions = EXCLUDED.last30d_transactions,
    total_fee_usd_native = EXCLUDED.total_fee_usd_native,
    by_withdrawal = EXCLUDED.by_withdrawal,
    by_p2p_transfer = EXCLUDED.by_p2p_transfer,
    by_ad_payment = EXCLUDED.by_ad_payment,
    by_highlight = EXCLUDED.by_highlight,
    by_boost = EXCLUDED.by_boost,
    updated_at = NOW();

  RETURN jsonb_build_object(
    'totalFeeNgn', v_total_fee,
    'totalTransactions', v_total_tx,
    'last30dFeeNgn', v_30d_fee,
    'last30dTransactions', v_30d_tx,
    'totalFeeUsdNative', v_usd,
    'updatedAt', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_platform_fee_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_platform_fee_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Update refresh_platform_stats_rollup() to compute fresh aggregates directly
--    (breaks circular dependency with O(1) get_admin_overview_stats())
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_platform_stats_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_total_users BIGINT := 0;
  v_total_balance NUMERIC(18, 2) := 0;
  v_total_withdrawal NUMERIC(18, 2) := 0;
  v_total_mutuals BIGINT := 0;
  v_monetized_users BIGINT := 0;
  v_suspended_users BIGINT := 0;
  v_pending_ads BIGINT := 0;
  v_active_ads BIGINT := 0;
  v_pending_highlights BIGINT := 0;
  v_active_highlights BIGINT := 0;
  v_paused_ads BIGINT := 0;
  v_reported_count BIGINT := 0;
  v_help_tickets_count BIGINT := 0;
  v_active_impressions BIGINT := 0;
  v_active_mutuals BIGINT := 0;
  v_target_impressions BIGINT := 0;
  v_total_clicks BIGINT := 0;
  v_click_rate NUMERIC(6, 2) := 0;
  v_stats JSONB;
BEGIN
  SELECT
    COUNT(*),
    COALESCE(SUM(COALESCE(balance, 0)), 0),
    COALESCE(SUM(COALESCE(withdrawal, 0)), 0),
    COALESCE(SUM(COALESCE(mutual_count, 0)), 0),
    COALESCE(COUNT(*) FILTER (WHERE LOWER(monetized::TEXT) IN ('yes', 'true', '1', 't')), 0),
    COALESCE(COUNT(*) FILTER (WHERE suspended_until IS NOT NULL AND suspended_until > NOW()), 0)
  INTO
    v_total_users, v_total_balance, v_total_withdrawal,
    v_total_mutuals, v_monetized_users, v_suspended_users
  FROM public.users;

  SELECT COUNT(*) INTO v_pending_ads FROM public.adds WHERE completed_at IS NULL;
  SELECT COUNT(*) INTO v_active_ads FROM public.addsactive WHERE completed_at IS NULL;
  SELECT COUNT(*) INTO v_pending_highlights FROM public.news;
  SELECT COUNT(*) INTO v_active_highlights FROM public.newsactive;
  SELECT COUNT(*) INTO v_reported_count FROM public.ad_reports WHERE COALESCE(status, 'pending') = 'pending';
  SELECT COUNT(*) INTO v_help_tickets_count FROM public.help_tickets WHERE COALESCE(LOWER(status), 'open') <> 'closed';

  v_paused_ads :=
    COALESCE((SELECT COUNT(*) FROM public.adds WHERE is_paused = TRUE AND completed_at IS NULL), 0) +
    COALESCE((SELECT COUNT(*) FROM public.addsactive WHERE is_paused = TRUE AND completed_at IS NULL), 0);

  SELECT
    COALESCE(SUM(COALESCE(impression_count, 0)), 0),
    COALESCE(SUM(COALESCE(mutual_adds_count, 0)), 0),
    COALESCE(SUM(COALESCE(impressions, 0)), 0)
  INTO v_active_impressions, v_active_mutuals, v_target_impressions
  FROM public.addsactive
  WHERE completed_at IS NULL;

  v_total_clicks := v_active_impressions + v_active_mutuals;
  IF v_target_impressions > 0 THEN
    v_click_rate := ROUND((v_total_clicks::NUMERIC / v_target_impressions::NUMERIC) * 100, 2);
  END IF;

  INSERT INTO public.platform_stats_rollup (
    id, total_users, total_balance, total_withdrawal, total_mutuals,
    monetized_users, suspended_users, pending_ads_count, active_ads_count,
    pending_highlights_count, active_highlights_count, paused_ads_count,
    reported_count, help_tickets_count, total_clicks, click_rate, updated_at
  ) VALUES (
    1, v_total_users, v_total_balance, v_total_withdrawal, v_total_mutuals,
    v_monetized_users, v_suspended_users, v_pending_ads, v_active_ads,
    v_pending_highlights, v_active_highlights, v_paused_ads,
    v_reported_count, v_help_tickets_count, v_total_clicks, v_click_rate, NOW()
  )
  ON CONFLICT (id) DO UPDATE SET
    total_users = EXCLUDED.total_users,
    total_balance = EXCLUDED.total_balance,
    total_withdrawal = EXCLUDED.total_withdrawal,
    total_mutuals = EXCLUDED.total_mutuals,
    monetized_users = EXCLUDED.monetized_users,
    suspended_users = EXCLUDED.suspended_users,
    pending_ads_count = EXCLUDED.pending_ads_count,
    active_ads_count = EXCLUDED.active_ads_count,
    pending_highlights_count = EXCLUDED.pending_highlights_count,
    active_highlights_count = EXCLUDED.active_highlights_count,
    paused_ads_count = EXCLUDED.paused_ads_count,
    reported_count = EXCLUDED.reported_count,
    help_tickets_count = EXCLUDED.help_tickets_count,
    total_clicks = EXCLUDED.total_clicks,
    click_rate = EXCLUDED.click_rate,
    updated_at = NOW();

  v_stats := jsonb_build_object(
    'totalUsers', v_total_users,
    'totalBalance', v_total_balance,
    'totalWithdrawal', v_total_withdrawal,
    'totalMutuals', v_total_mutuals,
    'monetizedUsers', v_monetized_users,
    'suspendedUsers', v_suspended_users,
    'pendingAdsCount', v_pending_ads,
    'activeAdsCount', v_active_ads,
    'pendingHighlightsCount', v_pending_highlights,
    'activeHighlightsCount', v_active_highlights,
    'pausedAdsCount', v_paused_ads,
    'reportedCount', v_reported_count,
    'helpTicketsCount', v_help_tickets_count,
    'totalClicks', v_total_clicks,
    'clickRate', v_click_rate,
    'timestamp', NOW()
  );

  RETURN v_stats;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_platform_stats_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_platform_stats_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Optimize hot admin read RPCs to use O(1) rollups (zero full-table scans)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_overview_stats()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_rollup public.platform_stats_rollup%ROWTYPE;
  v_est_users BIGINT := 0;
  v_pending_ads BIGINT := 0;
  v_active_ads BIGINT := 0;
  v_pending_hl BIGINT := 0;
  v_active_hl BIGINT := 0;
  v_reports BIGINT := 0;
  v_tickets BIGINT := 0;
BEGIN
  IF to_regclass('public.platform_stats_rollup') IS NOT NULL THEN
    SELECT * INTO v_rollup FROM public.platform_stats_rollup WHERE id = 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'totalUsers', v_rollup.total_users,
        'totalBalance', v_rollup.total_balance,
        'totalWithdrawal', v_rollup.total_withdrawal,
        'totalMutuals', v_rollup.total_mutuals,
        'monetizedUsers', v_rollup.monetized_users,
        'suspendedUsers', v_rollup.suspended_users,
        'pendingAdsCount', v_rollup.pending_ads_count,
        'activeAdsCount', v_rollup.active_ads_count,
        'pendingHighlightsCount', v_rollup.pending_highlights_count,
        'activeHighlightsCount', v_rollup.active_highlights_count,
        'pausedAdsCount', v_rollup.paused_ads_count,
        'reportedCount', v_rollup.reported_count,
        'helpTicketsCount', v_rollup.help_tickets_count,
        'totalClicks', v_rollup.total_clicks,
        'clickRate', v_rollup.click_rate,
        'source', 'rollup',
        'updatedAt', v_rollup.updated_at,
        'timestamp', NOW()
      );
    END IF;
  END IF;

  -- Cold-start fallback before first rollup refresh: use reltuples estimate for users
  -- and small queue-table counts (never full-scans public.users).
  SELECT GREATEST(0, COALESCE(c.reltuples::BIGINT, 0))
  INTO v_est_users
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'users'
  LIMIT 1;

  SELECT COUNT(*) INTO v_pending_ads FROM (SELECT 1 FROM public.adds WHERE completed_at IS NULL LIMIT 10000) t;
  SELECT COUNT(*) INTO v_active_ads FROM (SELECT 1 FROM public.addsactive WHERE completed_at IS NULL LIMIT 10000) t;
  SELECT COUNT(*) INTO v_pending_hl FROM (SELECT 1 FROM public.news LIMIT 10000) t;
  SELECT COUNT(*) INTO v_active_hl FROM (SELECT 1 FROM public.newsactive LIMIT 10000) t;
  SELECT COUNT(*) INTO v_reports FROM (SELECT 1 FROM public.ad_reports WHERE COALESCE(status, 'pending') = 'pending' LIMIT 10000) t;
  SELECT COUNT(*) INTO v_tickets FROM (SELECT 1 FROM public.help_tickets WHERE COALESCE(LOWER(status), 'open') <> 'closed' LIMIT 10000) t;

  RETURN jsonb_build_object(
    'totalUsers', v_est_users,
    'totalBalance', 0,
    'totalWithdrawal', 0,
    'totalMutuals', 0,
    'monetizedUsers', 0,
    'suspendedUsers', 0,
    'pendingAdsCount', v_pending_ads,
    'activeAdsCount', v_active_ads,
    'pendingHighlightsCount', v_pending_hl,
    'activeHighlightsCount', v_active_hl,
    'pausedAdsCount', 0,
    'reportedCount', v_reports,
    'helpTicketsCount', v_tickets,
    'totalClicks', 0,
    'clickRate', 0,
    'source', 'estimate_fallback',
    'metricsDegraded', TRUE,
    'timestamp', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_overview_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_overview_stats() TO service_role;

CREATE OR REPLACE FUNCTION public.get_master_statement_metrics()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_rollup public.admin_master_statement_rollup%ROWTYPE;
BEGIN
  IF to_regclass('public.admin_master_statement_rollup') IS NOT NULL THEN
    SELECT * INTO v_rollup FROM public.admin_master_statement_rollup WHERE id = 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'totalInflows', v_rollup.total_inflows,
        'totalOutflows', v_rollup.total_outflows,
        'netPlatformFlow', v_rollup.net_platform_flow,
        'totalSuccessfulCount', v_rollup.total_successful_count,
        'source', 'rollup',
        'updatedAt', v_rollup.updated_at
      );
    END IF;
  END IF;

  -- Cold-start fallback before first rollup refresh (never hangs pool >10s)
  RETURN jsonb_build_object(
    'totalInflows', 0,
    'totalOutflows', 0,
    'netPlatformFlow', 0,
    'totalSuccessfulCount', 0,
    'source', 'rollup_pending',
    'metricsDegraded', TRUE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_master_statement_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_master_statement_metrics() TO service_role;

CREATE OR REPLACE FUNCTION public.get_admin_platform_fee_summary()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_rollup public.admin_platform_fee_rollup%ROWTYPE;
  v_today_fee NUMERIC(20, 4) := 0;
  v_today_tx BIGINT := 0;
BEGIN
  IF to_regclass('public.admin_platform_fee_rollup') IS NOT NULL THEN
    SELECT * INTO v_rollup FROM public.admin_platform_fee_rollup WHERE id = 1;
    IF FOUND THEN
      -- Bounded index scan on idx_platform_fee_ledger_created for live today counters
      SELECT
        COALESCE(SUM(fee_amount_ngn), 0),
        COUNT(*)
      INTO v_today_fee, v_today_tx
      FROM public.platform_fee_ledger
      WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

      RETURN jsonb_build_object(
        'totalFeeNgn', v_rollup.total_fee_ngn,
        'totalTransactions', v_rollup.total_transactions,
        'todayFeeNgn', v_today_fee,
        'todayTransactions', v_today_tx,
        'last30dFeeNgn', v_rollup.last30d_fee_ngn,
        'last30dTransactions', v_rollup.last30d_transactions,
        'totalFeeUsdNative', v_rollup.total_fee_usd_native,
        'byType', jsonb_build_object(
          'withdrawal', v_rollup.by_withdrawal,
          'p2p_transfer', v_rollup.by_p2p_transfer,
          'ad_payment', v_rollup.by_ad_payment,
          'highlight', v_rollup.by_highlight,
          'boost', v_rollup.by_boost
        ),
        'source', 'rollup',
        'updatedAt', v_rollup.updated_at
      );
    END IF;
  END IF;

  -- Cold-start indexed fallback (bounded to last 30d window so full table is never scanned)
  RETURN (
    SELECT jsonb_build_object(
      'totalFeeNgn', COALESCE(SUM(fee_amount_ngn), 0),
      'totalTransactions', COUNT(*),
      'todayFeeNgn', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0),
      'todayTransactions', COUNT(*) FILTER (WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
      'last30dFeeNgn', COALESCE(SUM(fee_amount_ngn), 0),
      'last30dTransactions', COUNT(*),
      'totalFeeUsdNative', COALESCE(SUM(fee_amount_local) FILTER (WHERE currency = 'USD'), 0),
      'byType', jsonb_build_object(
        'withdrawal', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'withdrawal'), 0),
        'p2p_transfer', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'p2p_transfer'), 0),
        'ad_payment', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'ad_payment'), 0),
        'highlight', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'highlight'), 0),
        'boost', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'boost'), 0)
      ),
      'source', 'window_30d_fallback'
    )
    FROM public.platform_fee_ledger
    WHERE created_at >= NOW() - INTERVAL '30 days'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_platform_fee_summary() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_platform_fee_summary() TO service_role;

-- ------------------------------------------------------------------------------
-- 4b. Fix get_admin_campaign_aggregates() column names from 20261219235000
--     (clicks_product -> clicks_product_cta, include clicks_read_more)
--     so /api/admin/stats does not hit 42703 and fall back to LIMIT 1000 scans.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_campaign_aggregates()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_active_views bigint := 0;
  v_completed_views bigint := 0;
  v_active_clicks bigint := 0;
  v_completed_clicks bigint := 0;
  v_active_polls bigint := 0;
  v_completed_polls bigint := 0;
  v_active_fraud bigint := 0;
  v_completed_fraud bigint := 0;
  v_active_spend numeric := 0;
  v_completed_spend numeric := 0;
BEGIN
  SELECT
    COALESCE(SUM(GREATEST(0, COALESCE(impression_count, 0))), 0),
    COALESCE(SUM(
      GREATEST(0, COALESCE(clicks_website, 0)) +
      GREATEST(0, COALESCE(clicks_whatsapp, 0)) +
      GREATEST(0, COALESCE(clicks_phone, 0)) +
      GREATEST(0, COALESCE(clicks_email, 0)) +
      GREATEST(0, COALESCE(clicks_product_cta, 0)) +
      GREATEST(0, COALESCE(clicks_ios, 0)) +
      GREATEST(0, COALESCE(clicks_android, 0)) +
      GREATEST(0, COALESCE(clicks_watch_now, 0)) +
      GREATEST(0, COALESCE(clicks_read_more, 0)) +
      GREATEST(0, COALESCE(clicks_poll, 0))
    ), 0),
    COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(poll_total_votes, 0)), GREATEST(0, COALESCE(clicks_poll, 0)))), 0),
    COALESCE(SUM(GREATEST(0, COALESCE(fraud_intercepted_count, 0))), 0),
    COALESCE(SUM(
      CASE WHEN COALESCE(is_admin_post, false) THEN 0
           ELSE GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
      END
    ), 0)
  INTO v_active_views, v_active_clicks, v_active_polls, v_active_fraud, v_active_spend
  FROM public.addsactive;

  SELECT
    COALESCE(SUM(GREATEST(0, COALESCE(impression_count, 0))), 0),
    COALESCE(SUM(
      GREATEST(0, COALESCE(clicks_website, 0)) +
      GREATEST(0, COALESCE(clicks_whatsapp, 0)) +
      GREATEST(0, COALESCE(clicks_phone, 0)) +
      GREATEST(0, COALESCE(clicks_email, 0)) +
      GREATEST(0, COALESCE(clicks_product_cta, 0)) +
      GREATEST(0, COALESCE(clicks_ios, 0)) +
      GREATEST(0, COALESCE(clicks_android, 0)) +
      GREATEST(0, COALESCE(clicks_watch_now, 0)) +
      GREATEST(0, COALESCE(clicks_read_more, 0)) +
      GREATEST(0, COALESCE(clicks_poll, 0))
    ), 0),
    COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(poll_total_votes, 0)), GREATEST(0, COALESCE(clicks_poll, 0)))), 0),
    COALESCE(SUM(GREATEST(0, COALESCE(fraud_intercepted_count, 0))), 0),
    COALESCE(SUM(
      CASE WHEN COALESCE(is_admin_post, false) THEN 0
           ELSE GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
      END
    ), 0)
  INTO v_completed_views, v_completed_clicks, v_completed_polls, v_completed_fraud, v_completed_spend
  FROM public.completed_ads;

  RETURN jsonb_build_object(
    'totalViews', v_active_views + v_completed_views,
    'totalCtaClicks', v_active_clicks + v_completed_clicks,
    'totalPollVotes', v_active_polls + v_completed_polls,
    'totalFraudIntercepted', v_active_fraud + v_completed_fraud,
    'totalAdSpend', ROUND((v_active_spend + v_completed_spend)::numeric, 2)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_campaign_aggregates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;

-- ------------------------------------------------------------------------------
-- 5. Exact SQL-side Geo Traffic Aggregation RPC (eliminates 1,500-row truncation)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_traffic_geo_aggregated_atomic(
  p_start_date DATE,
  p_end_date DATE,
  p_limit_countries INT DEFAULT 40,
  p_limit_cities INT DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_countries JSONB := '[]'::jsonb;
  v_cities JSONB := '[]'::jsonb;
  v_safe_country_limit INT := LEAST(GREATEST(COALESCE(p_limit_countries, 40), 1), 250);
  v_safe_city_limit INT := LEAST(GREATEST(COALESCE(p_limit_cities, 30), 1), 250);
BEGIN
  SELECT COALESCE(jsonb_agg(row_to_json(c)::jsonb ORDER BY c.visits DESC), '[]'::jsonb)
  INTO v_countries
  FROM (
    SELECT upper(country_code) AS country_code, SUM(visits)::BIGINT AS visits
    FROM public.traffic_geo_daily
    WHERE day_date >= p_start_date
      AND day_date <= p_end_date
      AND city = ''
    GROUP BY upper(country_code)
    ORDER BY SUM(visits) DESC
    LIMIT v_safe_country_limit
  ) c;

  SELECT COALESCE(jsonb_agg(row_to_json(t)::jsonb ORDER BY t.visits DESC), '[]'::jsonb)
  INTO v_cities
  FROM (
    SELECT upper(country_code) AS country_code, city, SUM(visits)::BIGINT AS visits
    FROM public.traffic_geo_daily
    WHERE day_date >= p_start_date
      AND day_date <= p_end_date
      AND city <> ''
    GROUP BY upper(country_code), city
    ORDER BY SUM(visits) DESC
    LIMIT v_safe_city_limit
  ) t;

  RETURN jsonb_build_object(
    'countries', v_countries,
    'cities', v_cities
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_traffic_geo_aggregated_atomic(DATE, DATE, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_traffic_geo_aggregated_atomic(DATE, DATE, INT, INT) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ==============================================================================
-- NON-DESTRUCTIVE MONTHLY PARTITIONING RUNBOOK / CHECKLIST (COMMENT ONLY)
-- DO NOT run live table-rewriting ALTER TABLE commands during peak traffic.
-- Target tables once >50M rows each:
--   1. public.payments
--   2. public.wallet_atomic_ops
--   3. public.webhook_events
--
-- Step-by-step zero-data-loss cutover blueprint:
--   [1] Provision partitioned shadow tables with identical columns/constraints:
--       CREATE TABLE public.payments_p (LIKE public.payments INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
--         PARTITION BY RANGE (created_at);
--       (Note: include partition key `created_at` in any PK/UNIQUE constraint.)
--   [2] Pre-create monthly partitions covering min(created_at) through +6 months
--       plus a DEFAULT safety partition.
--   [3] Attach dual-write trigger on legacy table (or app-level dual write) to
--       replicate INSERT/UPDATE/DELETE into shadow table inside the same tx.
--   [4] Backfill historical rows in bounded 10k-row chunks by (created_at, id)
--       with sleep pacing so WAL/replication lag stays <5s.
--   [5] Verify row-count + SUM(amount) parity across every month partition
--       against legacy table (0 variance required).
--   [6] Rebuild required partial/covering indexes on each partition via
--       CREATE INDEX CONCURRENTLY (one partition at a time).
--   [7] Schedule a brief maintenance window (<30s lock_timeout='3s'):
--       - Drain in-flight webhooks/payout workers.
--       - Verify zero lag between legacy and shadow table.
--       - Atomic rename swap: payments -> payments_legacy, payments_p -> payments.
--       - Re-grant RLS policies & service_role privileges; NOTIFY pgrst, 'reload schema'.
--   [8] Retain payments_legacy read-only for 14 days rollback window, then
--       archive partitions >13 months old to encrypted cold object storage
--       (R2/S3) preserving 5-7 year AML financial retention.
--   [9] Repeat identically for wallet_atomic_ops and webhook_events.
-- ==============================================================================
