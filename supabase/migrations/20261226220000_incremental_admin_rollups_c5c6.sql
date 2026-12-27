-- ==============================================================================
-- Migration: 20261226220000_incremental_admin_rollups_c5c6.sql
-- Purpose: Web Admin Deep Re-Audit Step 9 (C-5, C-6, H2.12)
--   1. Add the 5 campaign aggregate columns to public.platform_stats_rollup:
--        total_views, total_cta_clicks, total_poll_votes,
--        total_fraud_intercepted, total_ad_spend
--   2. Update public.get_admin_overview_stats() to return all 5 campaign
--      aggregate fields directly from public.platform_stats_rollup in O(1).
--   3. Update public.get_admin_campaign_aggregates() to deduplicate
--      completed_ads against addsactive and include clicks_share only when the
--      column exists (checked once via information_schema.columns).
--   4. Update public.refresh_platform_stats_rollup() to persist the 5 campaign
--      aggregates via public.get_admin_campaign_aggregates() with hardened
--      search_path, statement_timeout, and lock_timeout.
--   5. Convert public.refresh_admin_master_statement_rollup() and
--      public.refresh_admin_platform_fee_rollup() into incremental checkpointed
--      rollups using (cursor_created_at, cursor_id) keyset batches under row
--      locking (FOR UPDATE) to prevent double-counting and timeouts.
--   6. Harden public.get_admin_timeseries_bucketed_atomic() with UTC-safe
--      date_trunc(..., created_at AT TIME ZONE 'UTC') and strict formatting,
--      search_path, statement_timeout, and lock_timeout.
--   7. Harden public.get_traffic_geo_aggregated_atomic() with a max 400-day
--      span guard and hardened search_path/timeouts.
--   8. Harden public.refresh_admin_market_rollups() (from 20261215210000) with
--      search_path = pg_catalog, public, pg_temp, statement_timeout = '45s',
--      lock_timeout = '3s', and safe conditional clicks_share support.
--
-- Forward-only, idempotent, zero active ILIKE, zero BEGIN wrapping CONCURRENTLY,
-- all SECURITY DEFINER RPCs locked to service_role.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Schema extensions (idempotent ADD COLUMN IF NOT EXISTS)
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.platform_stats_rollup
  ADD COLUMN IF NOT EXISTS total_views BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_cta_clicks BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_poll_votes BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_fraud_intercepted BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_ad_spend NUMERIC(20, 2) NOT NULL DEFAULT 0.00;

ALTER TABLE IF EXISTS public.admin_master_statement_rollup
  ADD COLUMN IF NOT EXISTS cursor_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cursor_id UUID;

ALTER TABLE IF EXISTS public.admin_platform_fee_rollup
  ADD COLUMN IF NOT EXISTS cursor_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cursor_id UUID;

-- ------------------------------------------------------------------------------
-- 2. Campaign aggregates RPC (dedup completed_ads, safe optional clicks_share)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_campaign_aggregates()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_active_has_share BOOLEAN := FALSE;
  v_completed_has_share BOOLEAN := FALSE;
  v_active_share_expr TEXT := '';
  v_completed_share_expr TEXT := '';
  v_active_views BIGINT := 0;
  v_completed_views BIGINT := 0;
  v_active_clicks BIGINT := 0;
  v_completed_clicks BIGINT := 0;
  v_active_polls BIGINT := 0;
  v_completed_polls BIGINT := 0;
  v_active_fraud BIGINT := 0;
  v_completed_fraud BIGINT := 0;
  v_active_spend NUMERIC := 0;
  v_completed_spend NUMERIC := 0;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'addsactive'
      AND column_name = 'clicks_share'
  ) INTO v_active_has_share;

  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'completed_ads'
      AND column_name = 'clicks_share'
  ) INTO v_completed_has_share;

  IF v_active_has_share THEN
    v_active_share_expr := ' + GREATEST(0, COALESCE(a.clicks_share, 0))';
  END IF;

  IF v_completed_has_share THEN
    v_completed_share_expr := ' + GREATEST(0, COALESCE(c.clicks_share, 0))';
  END IF;

  EXECUTE format(
    $sql$
      SELECT
        COALESCE(SUM(GREATEST(0, COALESCE(a.impression_count, 0))), 0),
        COALESCE(SUM(
          GREATEST(0, COALESCE(a.clicks_website, 0)) +
          GREATEST(0, COALESCE(a.clicks_whatsapp, 0)) +
          GREATEST(0, COALESCE(a.clicks_phone, 0)) +
          GREATEST(0, COALESCE(a.clicks_email, 0)) +
          GREATEST(0, COALESCE(a.clicks_product_cta, 0)) +
          GREATEST(0, COALESCE(a.clicks_ios, 0)) +
          GREATEST(0, COALESCE(a.clicks_android, 0)) +
          GREATEST(0, COALESCE(a.clicks_watch_now, 0)) +
          GREATEST(0, COALESCE(a.clicks_read_more, 0)) +
          GREATEST(0, COALESCE(a.clicks_poll, 0))%s
        ), 0),
        COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(a.poll_total_votes, 0)), GREATEST(0, COALESCE(a.clicks_poll, 0)))), 0),
        COALESCE(SUM(GREATEST(0, COALESCE(a.fraud_intercepted_count, 0))), 0),
        COALESCE(SUM(
          CASE WHEN COALESCE(a.is_admin_post, false) THEN 0
               ELSE GREATEST(0, COALESCE(a.total_cost, 0)) + GREATEST(0, COALESCE(a.boosted_amount, 0))
          END
        ), 0)
      FROM public.addsactive a
    $sql$,
    v_active_share_expr
  )
  INTO v_active_views, v_active_clicks, v_active_polls, v_active_fraud, v_active_spend;

  EXECUTE format(
    $sql$
      SELECT
        COALESCE(SUM(GREATEST(0, COALESCE(c.impression_count, 0))), 0),
        COALESCE(SUM(
          GREATEST(0, COALESCE(c.clicks_website, 0)) +
          GREATEST(0, COALESCE(c.clicks_whatsapp, 0)) +
          GREATEST(0, COALESCE(c.clicks_phone, 0)) +
          GREATEST(0, COALESCE(c.clicks_email, 0)) +
          GREATEST(0, COALESCE(c.clicks_product_cta, 0)) +
          GREATEST(0, COALESCE(c.clicks_ios, 0)) +
          GREATEST(0, COALESCE(c.clicks_android, 0)) +
          GREATEST(0, COALESCE(c.clicks_watch_now, 0)) +
          GREATEST(0, COALESCE(c.clicks_read_more, 0)) +
          GREATEST(0, COALESCE(c.clicks_poll, 0))%s
        ), 0),
        COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(c.poll_total_votes, 0)), GREATEST(0, COALESCE(c.clicks_poll, 0)))), 0),
        COALESCE(SUM(GREATEST(0, COALESCE(c.fraud_intercepted_count, 0))), 0),
        COALESCE(SUM(
          CASE WHEN COALESCE(c.is_admin_post, false) THEN 0
               ELSE GREATEST(0, COALESCE(c.total_cost, 0)) + GREATEST(0, COALESCE(c.boosted_amount, 0))
          END
        ), 0)
      FROM public.completed_ads c
      WHERE NOT EXISTS (SELECT 1 FROM public.addsactive a WHERE a.id = c.id)
    $sql$,
    v_completed_share_expr
  )
  INTO v_completed_views, v_completed_clicks, v_completed_polls, v_completed_fraud, v_completed_spend;

  RETURN jsonb_build_object(
    'totalViews', COALESCE(v_active_views, 0) + COALESCE(v_completed_views, 0),
    'totalCtaClicks', COALESCE(v_active_clicks, 0) + COALESCE(v_completed_clicks, 0),
    'totalPollVotes', COALESCE(v_active_polls, 0) + COALESCE(v_completed_polls, 0),
    'totalFraudIntercepted', COALESCE(v_active_fraud, 0) + COALESCE(v_completed_fraud, 0),
    'totalAdSpend', ROUND((COALESCE(v_active_spend, 0) + COALESCE(v_completed_spend, 0))::NUMERIC, 2)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_campaign_aggregates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Refresh platform_stats_rollup (persists all 5 campaign aggregate columns)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_platform_stats_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
  v_camp_agg JSONB := '{}'::JSONB;
  v_total_views BIGINT := 0;
  v_total_cta_clicks BIGINT := 0;
  v_total_poll_votes BIGINT := 0;
  v_total_fraud_intercepted BIGINT := 0;
  v_total_ad_spend NUMERIC(20, 2) := 0.00;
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

  v_camp_agg := COALESCE(public.get_admin_campaign_aggregates(), '{}'::JSONB);
  v_total_views := GREATEST(0, COALESCE((v_camp_agg->>'totalViews')::BIGINT, 0));
  v_total_cta_clicks := GREATEST(0, COALESCE((v_camp_agg->>'totalCtaClicks')::BIGINT, 0));
  v_total_poll_votes := GREATEST(0, COALESCE((v_camp_agg->>'totalPollVotes')::BIGINT, 0));
  v_total_fraud_intercepted := GREATEST(0, COALESCE((v_camp_agg->>'totalFraudIntercepted')::BIGINT, 0));
  v_total_ad_spend := GREATEST(0, COALESCE((v_camp_agg->>'totalAdSpend')::NUMERIC(20, 2), 0.00));

  INSERT INTO public.platform_stats_rollup (
    id, total_users, total_balance, total_withdrawal, total_mutuals,
    monetized_users, suspended_users, pending_ads_count, active_ads_count,
    pending_highlights_count, active_highlights_count, paused_ads_count,
    reported_count, help_tickets_count, total_clicks, click_rate,
    total_views, total_cta_clicks, total_poll_votes, total_fraud_intercepted, total_ad_spend,
    updated_at
  ) VALUES (
    1, v_total_users, v_total_balance, v_total_withdrawal, v_total_mutuals,
    v_monetized_users, v_suspended_users, v_pending_ads, v_active_ads,
    v_pending_highlights, v_active_highlights, v_paused_ads,
    v_reported_count, v_help_tickets_count, v_total_clicks, v_click_rate,
    v_total_views, v_total_cta_clicks, v_total_poll_votes, v_total_fraud_intercepted, v_total_ad_spend,
    NOW()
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
    total_views = EXCLUDED.total_views,
    total_cta_clicks = EXCLUDED.total_cta_clicks,
    total_poll_votes = EXCLUDED.total_poll_votes,
    total_fraud_intercepted = EXCLUDED.total_fraud_intercepted,
    total_ad_spend = EXCLUDED.total_ad_spend,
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
    'totalViews', v_total_views,
    'totalSeen', v_total_views,
    'totalCtaClicks', v_total_cta_clicks,
    'totalPollVotes', v_total_poll_votes,
    'totalFraudIntercepted', v_total_fraud_intercepted,
    'totalAdSpend', v_total_ad_spend,
    'timestamp', NOW()
  );

  RETURN v_stats;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_platform_stats_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_platform_stats_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 4. O(1) get_admin_overview_stats() returning all 5 campaign aggregates
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_overview_stats()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
        'totalUsers', COALESCE(v_rollup.total_users, 0),
        'totalBalance', COALESCE(v_rollup.total_balance, 0),
        'totalWithdrawal', COALESCE(v_rollup.total_withdrawal, 0),
        'totalMutuals', COALESCE(v_rollup.total_mutuals, 0),
        'monetizedUsers', COALESCE(v_rollup.monetized_users, 0),
        'suspendedUsers', COALESCE(v_rollup.suspended_users, 0),
        'pendingAdsCount', COALESCE(v_rollup.pending_ads_count, 0),
        'activeAdsCount', COALESCE(v_rollup.active_ads_count, 0),
        'pendingHighlightsCount', COALESCE(v_rollup.pending_highlights_count, 0),
        'activeHighlightsCount', COALESCE(v_rollup.active_highlights_count, 0),
        'pausedAdsCount', COALESCE(v_rollup.paused_ads_count, 0),
        'reportedCount', COALESCE(v_rollup.reported_count, 0),
        'helpTicketsCount', COALESCE(v_rollup.help_tickets_count, 0),
        'totalClicks', COALESCE(v_rollup.total_clicks, 0),
        'clickRate', COALESCE(v_rollup.click_rate, 0),
        'totalViews', COALESCE(v_rollup.total_views, 0),
        'totalSeen', COALESCE(v_rollup.total_views, 0),
        'totalCtaClicks', COALESCE(v_rollup.total_cta_clicks, 0),
        'totalPollVotes', COALESCE(v_rollup.total_poll_votes, 0),
        'totalFraudIntercepted', COALESCE(v_rollup.total_fraud_intercepted, 0),
        'totalAdSpend', ROUND(COALESCE(v_rollup.total_ad_spend, 0)::NUMERIC, 2),
        'source', 'rollup',
        'updatedAt', v_rollup.updated_at,
        'timestamp', NOW()
      );
    END IF;
  END IF;

  -- Cold-start fallback before first rollup refresh (never full-scans public.users)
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
    'totalUsers', COALESCE(v_est_users, 0),
    'totalBalance', 0,
    'totalWithdrawal', 0,
    'totalMutuals', 0,
    'monetizedUsers', 0,
    'suspendedUsers', 0,
    'pendingAdsCount', COALESCE(v_pending_ads, 0),
    'activeAdsCount', COALESCE(v_active_ads, 0),
    'pendingHighlightsCount', COALESCE(v_pending_hl, 0),
    'activeHighlightsCount', COALESCE(v_active_hl, 0),
    'pausedAdsCount', 0,
    'reportedCount', COALESCE(v_reports, 0),
    'helpTicketsCount', COALESCE(v_tickets, 0),
    'totalClicks', 0,
    'clickRate', 0,
    'totalViews', 0,
    'totalSeen', 0,
    'totalCtaClicks', 0,
    'totalPollVotes', 0,
    'totalFraudIntercepted', 0,
    'totalAdSpend', 0,
    'source', 'estimate_fallback',
    'metricsDegraded', TRUE,
    'timestamp', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_overview_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_overview_stats() TO service_role;

-- ------------------------------------------------------------------------------
-- 5. Incremental checkpointed refresh_admin_master_statement_rollup()
-- ------------------------------------------------------------------------------
-- Processes bounded 10,000-row batches ordered by (created_at ASC, id ASC) with
-- a 60s settlement lag (created_at < NOW() - INTERVAL '60 seconds') so late-
-- committing concurrent inserts are not skipped past the cursor.
-- Row-level lock (FOR UPDATE) prevents concurrent double-counting.
--
-- Caveat: pure (created_at, id) cursor assumes 'success' rows are append-only;
-- rows that transition from pending -> success more than 60s after created_at
-- are not revisited without an indexed updated_at/settlement_at column.
CREATE OR REPLACE FUNCTION public.refresh_admin_master_statement_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::UUID;
  v_epoch_ts CONSTANT TIMESTAMPTZ := '1970-01-01T00:00:00Z'::TIMESTAMPTZ;
  v_batch_size CONSTANT INT := 10000;
  v_cutoff_ts TIMESTAMPTZ := NOW() - INTERVAL '60 seconds';

  v_cur_inflows NUMERIC(20, 2) := 0;
  v_cur_outflows NUMERIC(20, 2) := 0;
  v_cur_count BIGINT := 0;
  v_cursor_ts TIMESTAMPTZ;
  v_cursor_id UUID;

  v_batch_count INT := 0;
  v_delta_inflows NUMERIC(20, 2) := 0;
  v_delta_outflows NUMERIC(20, 2) := 0;
  v_next_cursor_ts TIMESTAMPTZ;
  v_next_cursor_id UUID;
  v_new_inflows NUMERIC(20, 2) := 0;
  v_new_outflows NUMERIC(20, 2) := 0;
  v_new_count BIGINT := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  INSERT INTO public.admin_master_statement_rollup (id)
  VALUES (1)
  ON CONFLICT (id) DO NOTHING;

  SELECT
    COALESCE(total_inflows, 0),
    COALESCE(total_outflows, 0),
    COALESCE(total_successful_count, 0),
    cursor_created_at,
    cursor_id
  INTO
    v_cur_inflows,
    v_cur_outflows,
    v_cur_count,
    v_cursor_ts,
    v_cursor_id
  FROM public.admin_master_statement_rollup
  WHERE id = 1
  FOR UPDATE;

  -- First incremental run after migration: reset counters to 0 and scan from
  -- epoch in bounded batches so previously full-scanned rows are never double-counted.
  IF v_cursor_ts IS NULL THEN
    v_cur_inflows := 0;
    v_cur_outflows := 0;
    v_cur_count := 0;
    v_cursor_ts := v_epoch_ts;
    v_cursor_id := v_nil_uuid;
  END IF;
  v_cursor_id := COALESCE(v_cursor_id, v_nil_uuid);

  SELECT
    COUNT(*)::INT,
    -- NOTE (Accounting policy preserved intentionally):
    -- 'forfeited_balance_resolution' is NOT in the exclusion list below, so
    -- existing behavior counting it as an inflow is preserved until the user
    -- explicitly changes accounting policy.
    COALESCE(SUM(CASE
      WHEN LOWER(COALESCE(b.type, '')) NOT IN (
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
      ) THEN COALESCE(b.amount, 0)
      ELSE 0
    END), 0),
    COALESCE(SUM(CASE
      WHEN LOWER(COALESCE(b.type, '')) = 'withdrawal' THEN COALESCE(b.amount, 0)
      ELSE 0
    END), 0),
    (ARRAY_AGG(b.created_at ORDER BY b.created_at DESC, b.id DESC))[1],
    (ARRAY_AGG(b.id ORDER BY b.created_at DESC, b.id DESC))[1]
  INTO
    v_batch_count,
    v_delta_inflows,
    v_delta_outflows,
    v_next_cursor_ts,
    v_next_cursor_id
  FROM (
    SELECT p.id, p.created_at, p.type, p.amount
    FROM public.payments p
    WHERE p.status = 'success'
      AND p.created_at < v_cutoff_ts
      AND (p.created_at, p.id) > (v_cursor_ts, v_cursor_id)
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT v_batch_size
  ) b;

  v_batch_count := COALESCE(v_batch_count, 0);
  v_delta_inflows := COALESCE(v_delta_inflows, 0);
  v_delta_outflows := COALESCE(v_delta_outflows, 0);

  IF v_batch_count > 0 THEN
    v_new_inflows := ROUND(v_cur_inflows + v_delta_inflows, 2);
    v_new_outflows := ROUND(v_cur_outflows + v_delta_outflows, 2);
    v_new_count := v_cur_count + v_batch_count;
    v_has_more := (v_batch_count >= v_batch_size);

    UPDATE public.admin_master_statement_rollup
    SET
      total_inflows = v_new_inflows,
      total_outflows = v_new_outflows,
      net_platform_flow = ROUND(v_new_inflows - v_new_outflows, 2),
      total_successful_count = v_new_count,
      cursor_created_at = v_next_cursor_ts,
      cursor_id = v_next_cursor_id,
      updated_at = NOW()
    WHERE id = 1;
  ELSE
    v_new_inflows := ROUND(v_cur_inflows, 2);
    v_new_outflows := ROUND(v_cur_outflows, 2);
    v_new_count := v_cur_count;
    v_has_more := FALSE;

    -- Persist initialized epoch cursor on empty table so subsequent runs do not reset
    UPDATE public.admin_master_statement_rollup
    SET
      total_inflows = v_new_inflows,
      total_outflows = v_new_outflows,
      net_platform_flow = ROUND(v_new_inflows - v_new_outflows, 2),
      total_successful_count = v_new_count,
      cursor_created_at = v_cursor_ts,
      cursor_id = v_cursor_id,
      updated_at = NOW()
    WHERE id = 1;
  END IF;

  RETURN jsonb_build_object(
    'totalInflows', v_new_inflows,
    'totalOutflows', v_new_outflows,
    'netPlatformFlow', ROUND(v_new_inflows - v_new_outflows, 2),
    'totalSuccessfulCount', v_new_count,
    'rowsProcessed', v_batch_count,
    'hasMore', v_has_more,
    'updatedAt', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_master_statement_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_master_statement_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 6. Incremental checkpointed refresh_admin_platform_fee_rollup()
-- ------------------------------------------------------------------------------
-- All-time counters accumulate incrementally via (cursor_created_at, cursor_id)
-- keyset batches (10,000 rows, 60s settlement lag, FOR UPDATE row lock).
-- Rolling 30-day fields (last30d_fee_ngn, last30d_transactions) are recomputed
-- strictly via the indexed 30-day window so aged-out rows expire accurately.
CREATE OR REPLACE FUNCTION public.refresh_admin_platform_fee_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::UUID;
  v_epoch_ts CONSTANT TIMESTAMPTZ := '1970-01-01T00:00:00Z'::TIMESTAMPTZ;
  v_batch_size CONSTANT INT := 10000;
  v_cutoff_ts TIMESTAMPTZ := NOW() - INTERVAL '60 seconds';

  v_cur_fee NUMERIC(20, 4) := 0;
  v_cur_tx BIGINT := 0;
  v_cur_usd NUMERIC(20, 4) := 0;
  v_cur_wd NUMERIC(20, 4) := 0;
  v_cur_p2p NUMERIC(20, 4) := 0;
  v_cur_ad NUMERIC(20, 4) := 0;
  v_cur_hl NUMERIC(20, 4) := 0;
  v_cur_boost NUMERIC(20, 4) := 0;
  v_cursor_ts TIMESTAMPTZ;
  v_cursor_id UUID;

  v_batch_count INT := 0;
  v_d_fee NUMERIC(20, 4) := 0;
  v_d_usd NUMERIC(20, 4) := 0;
  v_d_wd NUMERIC(20, 4) := 0;
  v_d_p2p NUMERIC(20, 4) := 0;
  v_d_ad NUMERIC(20, 4) := 0;
  v_d_hl NUMERIC(20, 4) := 0;
  v_d_boost NUMERIC(20, 4) := 0;
  v_next_cursor_ts TIMESTAMPTZ;
  v_next_cursor_id UUID;

  v_30d_fee NUMERIC(20, 4) := 0;
  v_30d_tx BIGINT := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  INSERT INTO public.admin_platform_fee_rollup (id)
  VALUES (1)
  ON CONFLICT (id) DO NOTHING;

  SELECT
    COALESCE(total_fee_ngn, 0),
    COALESCE(total_transactions, 0),
    COALESCE(last30d_fee_ngn, 0),
    COALESCE(last30d_transactions, 0),
    COALESCE(total_fee_usd_native, 0),
    COALESCE(by_withdrawal, 0),
    COALESCE(by_p2p_transfer, 0),
    COALESCE(by_ad_payment, 0),
    COALESCE(by_highlight, 0),
    COALESCE(by_boost, 0),
    cursor_created_at,
    cursor_id
  INTO
    v_cur_fee, v_cur_tx, v_30d_fee, v_30d_tx, v_cur_usd, v_cur_wd, v_cur_p2p,
    v_cur_ad, v_cur_hl, v_cur_boost, v_cursor_ts, v_cursor_id
  FROM public.admin_platform_fee_rollup
  WHERE id = 1
  FOR UPDATE;

  IF v_cursor_ts IS NULL THEN
    v_cur_fee := 0;
    v_cur_tx := 0;
    v_cur_usd := 0;
    v_cur_wd := 0;
    v_cur_p2p := 0;
    v_cur_ad := 0;
    v_cur_hl := 0;
    v_cur_boost := 0;
    v_cursor_ts := v_epoch_ts;
    v_cursor_id := v_nil_uuid;
  END IF;
  v_cursor_id := COALESCE(v_cursor_id, v_nil_uuid);

  SELECT
    COUNT(*)::INT,
    COALESCE(SUM(b.fee_amount_ngn), 0),
    COALESCE(SUM(b.fee_amount_local) FILTER (WHERE b.currency = 'USD'), 0),
    COALESCE(SUM(b.fee_amount_ngn) FILTER (WHERE b.fee_type = 'withdrawal'), 0),
    COALESCE(SUM(b.fee_amount_ngn) FILTER (WHERE b.fee_type = 'p2p_transfer'), 0),
    COALESCE(SUM(b.fee_amount_ngn) FILTER (WHERE b.fee_type = 'ad_payment'), 0),
    COALESCE(SUM(b.fee_amount_ngn) FILTER (WHERE b.fee_type = 'highlight'), 0),
    COALESCE(SUM(b.fee_amount_ngn) FILTER (WHERE b.fee_type = 'boost'), 0),
    (ARRAY_AGG(b.created_at ORDER BY b.created_at DESC, b.id DESC))[1],
    (ARRAY_AGG(b.id ORDER BY b.created_at DESC, b.id DESC))[1]
  INTO
    v_batch_count, v_d_fee, v_d_usd, v_d_wd, v_d_p2p,
    v_d_ad, v_d_hl, v_d_boost, v_next_cursor_ts, v_next_cursor_id
  FROM (
    SELECT f.id, f.created_at, f.fee_type, f.currency, f.fee_amount_local, f.fee_amount_ngn
    FROM public.platform_fee_ledger f
    WHERE f.created_at < v_cutoff_ts
      AND (f.created_at, f.id) > (v_cursor_ts, v_cursor_id)
    ORDER BY f.created_at ASC, f.id ASC
    LIMIT v_batch_size
  ) b;

  v_batch_count := COALESCE(v_batch_count, 0);
  v_has_more := (v_batch_count >= v_batch_size);

  -- Only recompute the exact rolling 30-day window once backlog catch-up completes
  -- (or on steady-state runs) so multi-batch catch-up does not repeat the 30d scan 5x per tick.
  IF NOT v_has_more THEN
    SELECT
      COALESCE(SUM(f.fee_amount_ngn), 0),
      COUNT(*)
    INTO v_30d_fee, v_30d_tx
    FROM public.platform_fee_ledger f
    WHERE f.created_at >= NOW() - INTERVAL '30 days';
  END IF;

  IF v_batch_count > 0 THEN
    v_cur_fee := v_cur_fee + COALESCE(v_d_fee, 0);
    v_cur_tx := v_cur_tx + v_batch_count;
    v_cur_usd := v_cur_usd + COALESCE(v_d_usd, 0);
    v_cur_wd := v_cur_wd + COALESCE(v_d_wd, 0);
    v_cur_p2p := v_cur_p2p + COALESCE(v_d_p2p, 0);
    v_cur_ad := v_cur_ad + COALESCE(v_d_ad, 0);
    v_cur_hl := v_cur_hl + COALESCE(v_d_hl, 0);
    v_cur_boost := v_cur_boost + COALESCE(v_d_boost, 0);

    UPDATE public.admin_platform_fee_rollup
    SET
      total_fee_ngn = v_cur_fee,
      total_transactions = v_cur_tx,
      last30d_fee_ngn = COALESCE(v_30d_fee, 0),
      last30d_transactions = COALESCE(v_30d_tx, 0),
      total_fee_usd_native = v_cur_usd,
      by_withdrawal = v_cur_wd,
      by_p2p_transfer = v_cur_p2p,
      by_ad_payment = v_cur_ad,
      by_highlight = v_cur_hl,
      by_boost = v_cur_boost,
      cursor_created_at = v_next_cursor_ts,
      cursor_id = v_next_cursor_id,
      updated_at = NOW()
    WHERE id = 1;
  ELSE
    v_has_more := FALSE;

    UPDATE public.admin_platform_fee_rollup
    SET
      total_fee_ngn = v_cur_fee,
      total_transactions = v_cur_tx,
      last30d_fee_ngn = COALESCE(v_30d_fee, 0),
      last30d_transactions = COALESCE(v_30d_tx, 0),
      total_fee_usd_native = v_cur_usd,
      by_withdrawal = v_cur_wd,
      by_p2p_transfer = v_cur_p2p,
      by_ad_payment = v_cur_ad,
      by_highlight = v_cur_hl,
      by_boost = v_cur_boost,
      cursor_created_at = v_cursor_ts,
      cursor_id = v_cursor_id,
      updated_at = NOW()
    WHERE id = 1;
  END IF;

  RETURN jsonb_build_object(
    'totalFeeNgn', v_cur_fee,
    'totalTransactions', v_cur_tx,
    'last30dFeeNgn', COALESCE(v_30d_fee, 0),
    'last30dTransactions', COALESCE(v_30d_tx, 0),
    'totalFeeUsdNative', v_cur_usd,
    'rowsProcessed', v_batch_count,
    'hasMore', v_has_more,
    'updatedAt', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_platform_fee_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_platform_fee_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 7. Harden get_admin_timeseries_bucketed_atomic() (UTC-safe + timeouts/search_path)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_timeseries_bucketed_atomic(
  p_metric TEXT,
  p_start TIMESTAMPTZ,
  p_granularity TEXT DEFAULT 'days',
  p_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_metric TEXT := lower(trim(COALESCE(p_metric, '')));
  v_gran TEXT := lower(trim(COALESCE(p_granularity, 'days')));
  v_trunc TEXT := 'day';
  v_email TEXT := NULLIF(lower(trim(COALESCE(p_email, ''))), '');
  v_buckets JSONB := '[]'::jsonb;
  v_total_users BIGINT := 0;
BEGIN
  IF v_gran IN ('seconds', 'second') THEN
    v_trunc := 'second';
  ELSIF v_gran IN ('minutes', 'minute') THEN
    v_trunc := 'minute';
  ELSIF v_gran IN ('hours', 'hour') THEN
    v_trunc := 'hour';
  ELSIF v_gran IN ('weeks', 'week') THEN
    v_trunc := 'week';
  ELSIF v_gran IN ('months', 'month') THEN
    v_trunc := 'month';
  ELSIF v_gran IN ('years', 'year') THEN
    v_trunc := 'year';
  ELSE
    v_trunc := 'day';
  END IF;

  IF v_metric IN ('user_earnings', 'user_earnings_single', 'platform_revenue', 'payouts') THEN
    WITH scoped AS (
      SELECT
        date_trunc(v_trunc, created_at AT TIME ZONE 'UTC') AS bucket_ts,
        GREATEST(0, COALESCE(amount, 0))::NUMERIC(18,2) AS amt
      FROM public.payments
      WHERE (p_start IS NULL OR created_at >= p_start)
        AND (
          (v_metric = 'payouts'
            AND type = 'withdrawal'
            AND lower(status) IN ('success', 'completed', 'paid', 'pending', 'processing', 'queued'))
          OR (v_metric <> 'payouts'
            AND type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
            AND lower(status) = 'success')
        )
        AND (
          v_metric <> 'user_earnings_single'
          OR (v_email IS NOT NULL AND lower(trim(user_email)) = v_email)
        )
    ),
    agg AS (
      SELECT
        bucket_ts,
        ROUND(SUM(
          CASE WHEN v_metric = 'platform_revenue' THEN amt * (0.18 / 0.82) ELSE amt END
        ), 2) AS total_val,
        COUNT(*)::BIGINT AS total_cnt
      FROM scoped
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      -- bucket_ts is already a UTC timestamp (without tz); format directly so session TZ never shifts output
      'bucket', to_char(bucket_ts, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'value', total_val,
      'count', total_cnt
    )), '[]'::jsonb)
    INTO v_buckets
    FROM agg;

    RETURN jsonb_build_object('success', true, 'metric', v_metric, 'buckets', v_buckets);
  END IF;

  IF v_metric IN ('signups', 'user_growth') THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'bucket', to_char(bucket_ts, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'value', cnt,
      'count', cnt
    ) ORDER BY bucket_ts ASC), '[]'::jsonb)
    INTO v_buckets
    FROM (
      SELECT
        date_trunc(v_trunc, created_at AT TIME ZONE 'UTC') AS bucket_ts,
        COUNT(*)::BIGINT AS cnt
      FROM public.users
      WHERE p_start IS NULL OR created_at >= p_start
      GROUP BY 1
    ) s;

    IF v_metric = 'user_growth' THEN
      SELECT GREATEST(0, COALESCE(reltuples, 0)::BIGINT)
      INTO v_total_users
      FROM pg_catalog.pg_class
      WHERE oid = 'public.users'::regclass;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'metric', v_metric,
      'estimatedTotalUsers', v_total_users,
      'buckets', v_buckets
    );
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'unsupported_metric');
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_timeseries_bucketed_atomic(TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_timeseries_bucketed_atomic(TEXT, TIMESTAMPTZ, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 8. Harden get_traffic_geo_aggregated_atomic() (max 400-day span guard)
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
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_countries JSONB := '[]'::jsonb;
  v_cities JSONB := '[]'::jsonb;
  v_safe_country_limit INT := LEAST(GREATEST(COALESCE(p_limit_countries, 40), 1), 250);
  v_safe_city_limit INT := LEAST(GREATEST(COALESCE(p_limit_cities, 30), 1), 250);
BEGIN
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date THEN
    RETURN jsonb_build_object(
      'countries', '[]'::jsonb,
      'cities', '[]'::jsonb,
      'error', 'invalid_date_range'
    );
  END IF;

  IF (p_end_date - p_start_date) > 400 THEN
    RAISE EXCEPTION 'Date range exceeds maximum allowed span of 400 days'
      USING ERRCODE = '22023';
  END IF;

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

-- ------------------------------------------------------------------------------
-- 9. Harden refresh_admin_market_rollups() (from 20261215210000)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_admin_market_rollups()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '45s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_active_has_share BOOLEAN := FALSE;
    v_completed_has_share BOOLEAN := FALSE;
    v_active_share_expr TEXT := '';
    v_completed_share_expr TEXT := '';
    v_in_circulation NUMERIC(18,2) := 0;
    v_being_committed NUMERIC(18,2) := 0;
    v_being_consumed NUMERIC(18,2) := 0;
    v_pending_budget NUMERIC(18,2) := 0;
    v_concluded_spend NUMERIC(18,2) := 0;
    v_ads_boosted_spend NUMERIC(18,2) := 0;
    v_ads_bidded_spend NUMERIC(18,2) := 0;
    v_bidded_ads_count INTEGER := 0;
    v_active_bidded_ads_rem NUMERIC(18,2) := 0;
    v_active_highlights_spend NUMERIC(18,2) := 0;
    v_pending_highlights_budget NUMERIC(18,2) := 0;
    v_pending_highlights_count BIGINT := 0;
    v_concluded_highlights_spend NUMERIC(18,2) := 0;
    v_highlights_boosted_spend NUMERIC(18,2) := 0;
    v_highlights_bidded_spend NUMERIC(18,2) := 0;
    v_bidded_highlights_count INTEGER := 0;
    v_highlights_spend NUMERIC(18,2) := 0;
    v_highlights_pay_rev NUMERIC(18,2) := 0;
    v_earn_total NUMERIC(18,2) := 0;
    v_earn_today NUMERIC(18,2) := 0;
    v_earn_7d NUMERIC(18,2) := 0;
    v_earn_30d NUMERIC(18,2) := 0;
    v_paid_withdrawals NUMERIC(18,2) := 0;
    v_pending_withdrawals NUMERIC(18,2) := 0;
    v_affiliate_pool_earned NUMERIC(18,2) := 0;
    v_agent_follower_pool_earned NUMERIC(18,2) := 0;
    v_wallet_balances NUMERIC(18,2) := 0;
    v_forfeited NUMERIC(18,2) := 0;
    v_treasury NUMERIC(18,2) := 0;
    v_active_ads_count BIGINT := 0;
    v_concluded_ads_count BIGINT := 0;
    v_pending_ads_count BIGINT := 0;
    v_active_highlights_count BIGINT := 0;
    v_total_advertisers BIGINT := 0;
    v_active_advertisers BIGINT := 0;
    v_listener_count BIGINT := 0;
    v_unmonetized_platform_earned NUMERIC(18,2) := 0;
    v_unmonetized_views_count BIGINT := 0;
    v_total_attention_seconds BIGINT := 0;
    v_total_paid_views BIGINT := 0;
    v_eff_attention_secs BIGINT := 0;
    v_worth_per_second NUMERIC(20,6) := 0;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'addsactive'
          AND column_name = 'clicks_share'
    ) INTO v_active_has_share;

    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'completed_ads'
          AND column_name = 'clicks_share'
    ) INTO v_completed_has_share;

    IF v_active_has_share THEN
        v_active_share_expr := ' + COALESCE(a.clicks_share, 0)';
    END IF;

    IF v_completed_has_share THEN
        v_completed_share_expr := ' + COALESCE(c.clicks_share, 0)';
    END IF;

    DROP TABLE IF EXISTS pg_temp.tmp_market_campaigns;
    DROP TABLE IF EXISTS pg_temp.tmp_market_highlights;

    EXECUTE format(
        $sql$
        CREATE TEMP TABLE tmp_market_campaigns ON COMMIT DROP AS
        WITH active_norm AS (
            SELECT
                a.id,
                lower(trim(COALESCE(a.user_email, ''))) AS user_email,
                CASE
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('government', 'gov') THEN 'government'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                    WHEN lower(trim(COALESCE(a.ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                    ELSE COALESCE(NULLIF(lower(trim(a.ad_type)), ''), 'business')
                END AS category,
                COALESCE(a.is_admin_post, false) AS is_admin_post,
                (a.completed_at IS NOT NULL) AS is_concluded,
                (NOT COALESCE(a.is_admin_post, false) AND (COALESCE(a.is_bidded, false) OR COALESCE(a.bid_price, 0) > 0)) AS is_bidded,
                GREATEST(0, COALESCE(a.impressions, 0))::BIGINT AS target_impressions,
                GREATEST(0, COALESCE(a.impression_count, 0))::BIGINT AS total_views,
                GREATEST(0, COALESCE(a.cost_per_impression, 0))::NUMERIC(12,2) AS cpi,
                CASE WHEN COALESCE(a.is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(a.boosted_amount, 0)), 2) END AS boosted_amt,
                (
                    COALESCE(a.clicks_phone, 0) + COALESCE(a.clicks_whatsapp, 0) + COALESCE(a.clicks_website, 0)
                    + COALESCE(a.clicks_email, 0) + COALESCE(a.clicks_product_cta, 0) + COALESCE(a.clicks_ios, 0)
                    + COALESCE(a.clicks_android, 0) + COALESCE(a.clicks_watch_now, 0) + COALESCE(a.clicks_read_more, 0)
                    + COALESCE(a.clicks_poll, 0)%s
                )::BIGINT AS total_cta_clicks,
                CASE
                    WHEN COALESCE(a.is_admin_post, false) THEN 0::NUMERIC(18,2)
                    WHEN (GREATEST(0, COALESCE(a.total_cost, 0)) + GREATEST(0, COALESCE(a.boosted_amount, 0))) > 0
                        THEN ROUND(GREATEST(0, COALESCE(a.total_cost, 0)) + GREATEST(0, COALESCE(a.boosted_amount, 0)), 2)
                    ELSE ROUND(GREATEST(0, COALESCE(a.impressions, 0)) * GREATEST(0, COALESCE(a.cost_per_impression, 0)), 2)
                END AS total_budget
            FROM public.addsactive a
        ),
        completed_norm AS (
            SELECT
                c.id,
                lower(trim(COALESCE(c.user_email, ''))) AS user_email,
                CASE
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('government', 'gov') THEN 'government'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                    WHEN lower(trim(COALESCE(c.ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                    ELSE COALESCE(NULLIF(lower(trim(c.ad_type)), ''), 'business')
                END AS category,
                COALESCE(c.is_admin_post, false) AS is_admin_post,
                TRUE AS is_concluded,
                (NOT COALESCE(c.is_admin_post, false) AND (COALESCE(c.is_bidded, false) OR COALESCE(c.bid_price, 0) > 0)) AS is_bidded,
                GREATEST(0, COALESCE(c.impressions, 0))::BIGINT AS target_impressions,
                GREATEST(0, COALESCE(c.impression_count, 0))::BIGINT AS total_views,
                GREATEST(0, COALESCE(c.cost_per_impression, 0))::NUMERIC(12,2) AS cpi,
                CASE WHEN COALESCE(c.is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(c.boosted_amount, 0)), 2) END AS boosted_amt,
                (
                    COALESCE(c.clicks_phone, 0) + COALESCE(c.clicks_whatsapp, 0) + COALESCE(c.clicks_website, 0)
                    + COALESCE(c.clicks_email, 0) + COALESCE(c.clicks_product_cta, 0) + COALESCE(c.clicks_ios, 0)
                    + COALESCE(c.clicks_android, 0) + COALESCE(c.clicks_watch_now, 0) + COALESCE(c.clicks_read_more, 0)
                    + COALESCE(c.clicks_poll, 0)%s
                )::BIGINT AS total_cta_clicks,
                CASE
                    WHEN COALESCE(c.is_admin_post, false) THEN 0::NUMERIC(18,2)
                    WHEN (GREATEST(0, COALESCE(c.total_cost, 0)) + GREATEST(0, COALESCE(c.boosted_amount, 0))) > 0
                        THEN ROUND(GREATEST(0, COALESCE(c.total_cost, 0)) + GREATEST(0, COALESCE(c.boosted_amount, 0)), 2)
                    ELSE ROUND(GREATEST(0, COALESCE(c.impressions, 0)) * GREATEST(0, COALESCE(c.cost_per_impression, 0)), 2)
                END AS total_budget
            FROM public.completed_ads c
            WHERE NOT EXISTS (SELECT 1 FROM active_norm a WHERE a.id = c.id)
        ),
        unioned AS (
            SELECT * FROM active_norm
            UNION ALL
            SELECT * FROM completed_norm
        )
        SELECT
            id,
            user_email,
            category,
            is_admin_post,
            is_concluded,
            is_bidded,
            total_views,
            total_cta_clicks,
            cpi,
            boosted_amt,
            total_budget,
            GREATEST(0::NUMERIC(18,2), ROUND(total_budget - boosted_amt, 2)) AS base_budget,
            CASE
                WHEN is_admin_post OR total_budget <= 0 THEN 0::NUMERIC(18,2)
                WHEN is_concluded THEN total_budget
                WHEN cpi > 0 THEN LEAST(total_budget, ROUND(total_views * cpi, 2))
                WHEN target_impressions > 0 THEN LEAST(total_budget, ROUND(total_budget * LEAST(1.0, total_views::NUMERIC / target_impressions), 2))
                ELSE 0::NUMERIC(18,2)
            END AS consumed_spend
        FROM unioned
        $sql$,
        v_active_share_expr,
        v_completed_share_expr
    );

    CREATE TEMP TABLE tmp_market_highlights ON COMMIT DROP AS
    SELECT
        COALESCE(is_admin_post, false) AS is_admin_post,
        (NOT COALESCE(is_admin_post, false) AND (COALESCE(is_bidded, false) OR COALESCE(bid_price, 0) > 0)) AS is_bidded,
        GREATEST(0, COALESCE(impression_count, 0))::BIGINT AS views,
        GREATEST(0, COALESCE(total_clicks, 0))::BIGINT AS clicks,
        CASE WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) END AS boosted_amt,
        CASE
            WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2)
            WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                THEN ROUND(GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
            ELSE ROUND(GREATEST(0, COALESCE(bid_price, 0)) * GREATEST(1, COALESCE(campaign_days, 1)), 2)
        END AS spend
    FROM public.newsactive;

    DELETE FROM public.admin_category_circulation_rollup;

    INSERT INTO public.admin_category_circulation_rollup (
        category, label, is_highlight_row,
        active_ads_count, concluded_ads_count, pending_ads_count,
        in_circulation, being_spent_committed, being_spent_consumed, spent_so_far,
        total_views, total_cta_clicks, avg_cpi, total_focus_seconds, updated_at
    )
    WITH base_cats(category, label) AS (
        VALUES
            ('individual', 'Individual'),
            ('creator', 'Creators & Artists'),
            ('business', 'Business'),
            ('product_sales', 'Product Sales'),
            ('government', 'Government'),
            ('politics', 'Politics')
    ),
    pending_agg AS (
        SELECT
            CASE
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('government', 'gov') THEN 'government'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                ELSE COALESCE(NULLIF(lower(trim(ad_type)), ''), 'business')
            END AS category,
            COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false) AS pending_count
        FROM public.adds
        GROUP BY 1
    ),
    camp_agg AS (
        SELECT
            category,
            COUNT(*) FILTER (WHERE NOT is_concluded AND NOT is_admin_post) AS active_ads_count,
            COUNT(*) FILTER (WHERE is_concluded AND NOT is_admin_post) AS concluded_ads_count,
            COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS in_circulation,
            COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS being_spent_committed,
            COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS being_spent_consumed,
            COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_admin_post), 0) AS spent_so_far,
            COALESCE(SUM(total_views) FILTER (WHERE NOT is_admin_post), 0) AS total_views,
            COALESCE(SUM(total_cta_clicks), 0) AS total_cta_clicks,
            COALESCE(ROUND(AVG(cpi) FILTER (WHERE NOT is_admin_post AND cpi > 0), 2), 0) AS avg_cpi
        FROM pg_temp.tmp_market_campaigns
        GROUP BY category
    ),
    all_keys AS (
        SELECT category, label FROM base_cats
        UNION
        SELECT category, initcap(replace(category, '_', ' ')) FROM camp_agg
        UNION
        SELECT category, initcap(replace(category, '_', ' ')) FROM pending_agg
    )
    SELECT
        ak.category,
        COALESCE(bc.label, ak.label),
        FALSE,
        COALESCE(ca.active_ads_count, 0),
        COALESCE(ca.concluded_ads_count, 0),
        COALESCE(pa.pending_count, 0),
        COALESCE(ca.in_circulation, 0),
        COALESCE(ca.being_spent_committed, 0),
        COALESCE(ca.being_spent_consumed, 0),
        COALESCE(ca.spent_so_far, 0),
        COALESCE(ca.total_views, 0),
        COALESCE(ca.total_cta_clicks, 0),
        COALESCE(ca.avg_cpi, 0),
        COALESCE(ca.total_views, 0) * 16,
        v_now
    FROM all_keys ak
    LEFT JOIN base_cats bc ON bc.category = ak.category
    LEFT JOIN camp_agg ca ON ca.category = ak.category
    LEFT JOIN pending_agg pa ON pa.category = ak.category;

    INSERT INTO public.admin_category_circulation_rollup (
        category, label, is_highlight_row,
        active_ads_count, concluded_ads_count, pending_ads_count,
        in_circulation, being_spent_committed, being_spent_consumed, spent_so_far,
        total_views, total_cta_clicks, avg_cpi, total_focus_seconds, updated_at
    )
    SELECT
        'business_highlights',
        'Business Highlights (Boosts)',
        TRUE,
        COUNT(*) FILTER (WHERE NOT is_admin_post),
        0,
        0,
        0,
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(views) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(clicks), 0),
        0,
        COALESCE(SUM(views) FILTER (WHERE NOT is_admin_post), 0) * 16,
        v_now
    FROM pg_temp.tmp_market_highlights;

    DELETE FROM public.admin_advertiser_rollup;

    INSERT INTO public.admin_advertiser_rollup (
        user_email,
        active_spend_committed, active_spend_consumed, active_remaining_circulation,
        concluded_spend, total_spend,
        active_ads_count, concluded_ads_count, total_ads_count, is_currently_running,
        total_views, total_cta_clicks, categories, updated_at
    )
    SELECT
        user_email,
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE is_concluded), 0), 2),
        ROUND(COALESCE(SUM(total_budget), 0), 2),
        COUNT(*) FILTER (WHERE NOT is_concluded)::INT,
        COUNT(*) FILTER (WHERE is_concluded)::INT,
        COUNT(*)::INT,
        (COUNT(*) FILTER (WHERE NOT is_concluded) > 0),
        COALESCE(SUM(total_views), 0)::BIGINT,
        COALESCE(SUM(total_cta_clicks), 0)::BIGINT,
        ARRAY_AGG(DISTINCT category),
        v_now
    FROM pg_temp.tmp_market_campaigns
    WHERE NOT is_admin_post AND user_email <> ''
    GROUP BY user_email;

    -- Keep admin_listener_rollup monetization status aligned with users
    UPDATE public.admin_listener_rollup alr
    SET is_monetized = (
        lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't')
    )
    FROM public.users u
    WHERE lower(trim(u.email)) = alr.user_email;

    SELECT COUNT(*) INTO v_listener_count FROM public.admin_listener_rollup;
    IF v_listener_count = 0 THEN
        INSERT INTO public.admin_listener_rollup (
            user_email, is_monetized, total_earned, platform_retained_revenue,
            total_focus_seconds, total_views, total_clicks, buy_clicks, last_active_at, updated_at
        )
        WITH imp_agg AS (
            SELECT
                lower(trim(ai.user_email)) AS user_email,
                COALESCE(SUM(GREATEST(0, COALESCE(ai.total_earned, 0))), 0)::NUMERIC(18,2) AS imp_earned,
                COALESCE(SUM(
                    CASE
                        WHEN COALESCE(ai.platform_retained_revenue, 0) > 0 THEN ai.platform_retained_revenue
                        WHEN COALESCE(ai.total_earned, 0) = 0 AND NOT COALESCE(tc.is_admin_post, false)
                            THEN ROUND(GREATEST(1, COALESCE(ai.view_count, 1)) * COALESCE(tc.cpi, 0), 2)
                        ELSE 0::NUMERIC
                    END
                ), 0)::NUMERIC(18,2) AS retained_rev,
                COALESCE(SUM(CASE WHEN COALESCE(ai.total_focus_seconds, 0) > 0 THEN ai.total_focus_seconds ELSE GREATEST(1, COALESCE(ai.view_count, 1)) * 16 END), 0)::BIGINT AS focus_secs,
                COALESCE(SUM(GREATEST(1, COALESCE(ai.view_count, 1))), 0)::BIGINT AS views,
                MAX(ai.last_viewed_at) AS last_seen
            FROM public.ad_impressions ai
            LEFT JOIN pg_temp.tmp_market_campaigns tc ON tc.id = ai.ad_id
            WHERE trim(COALESCE(ai.user_email, '')) <> ''
            GROUP BY 1
        ),
        pay_agg AS (
            SELECT
                lower(trim(user_email)) AS user_email,
                COALESCE(SUM(GREATEST(0, COALESCE(amount, 0))), 0)::NUMERIC(18,2) AS pay_earned,
                MAX(created_at) AS last_pay
            FROM public.payments
            WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
              AND status = 'success'
              AND trim(COALESCE(user_email, '')) <> ''
            GROUP BY 1
        ),
        clk_agg AS (
            SELECT
                lower(trim(user_email)) AS user_email,
                COALESCE(SUM(GREATEST(1, COALESCE(click_count, 1))), 0)::BIGINT AS clicks,
                COALESCE(SUM(GREATEST(1, COALESCE(click_count, 1))) FILTER (WHERE click_type IN ('product_cta', 'website', 'whatsapp', 'phone')), 0)::BIGINT AS buy_clicks,
                MAX(last_clicked_at) AS last_clk
            FROM public.ad_cta_clicks
            WHERE trim(COALESCE(user_email, '')) <> ''
            GROUP BY 1
        ),
        all_emails AS (
            SELECT user_email FROM imp_agg
            UNION
            SELECT user_email FROM pay_agg
            UNION
            SELECT user_email FROM clk_agg
        )
        SELECT
            ae.user_email,
            COALESCE(lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't'), FALSE),
            GREATEST(COALESCE(pa.pay_earned, 0), COALESCE(ia.imp_earned, 0)),
            CASE
                WHEN COALESCE(lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't'), FALSE)
                    THEN 0::NUMERIC(18,2)
                ELSE COALESCE(ia.retained_rev, 0)
            END,
            COALESCE(ia.focus_secs, 0),
            COALESCE(ia.views, 0),
            COALESCE(ca.clicks, 0),
            COALESCE(ca.buy_clicks, 0),
            GREATEST(
                COALESCE(ia.last_seen, '1970-01-01'::TIMESTAMPTZ),
                COALESCE(pa.last_pay, '1970-01-01'::TIMESTAMPTZ),
                COALESCE(ca.last_clk, '1970-01-01'::TIMESTAMPTZ)
            ),
            v_now
        FROM all_emails ae
        LEFT JOIN public.users u ON lower(trim(u.email)) = ae.user_email
        LEFT JOIN imp_agg ia ON ia.user_email = ae.user_email
        LEFT JOIN pay_agg pa ON pa.user_email = ae.user_email
        LEFT JOIN clk_agg ca ON ca.user_email = ae.user_email
        ON CONFLICT (user_email) DO NOTHING;
    END IF;

    SELECT
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(boosted_amt) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(base_budget) FILTER (WHERE is_bidded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE is_bidded AND NOT is_admin_post)::INT,
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE is_bidded AND NOT is_concluded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE NOT is_concluded AND NOT is_admin_post),
        COUNT(*) FILTER (WHERE is_concluded AND NOT is_admin_post),
        COALESCE(SUM(total_views) FILTER (WHERE NOT is_admin_post), 0)
    INTO v_in_circulation, v_being_committed, v_being_consumed, v_concluded_spend,
         v_ads_boosted_spend, v_ads_bidded_spend, v_bidded_ads_count, v_active_bidded_ads_rem,
         v_active_ads_count, v_concluded_ads_count, v_total_paid_views
    FROM pg_temp.tmp_market_campaigns;

    SELECT
        ROUND(COALESCE(SUM(
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC
                WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
                ELSE GREATEST(0, COALESCE(impressions, 0)) * GREATEST(0, COALESCE(cost_per_impression, 0))
            END
        ), 0), 2),
        COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false)
    INTO v_pending_budget, v_pending_ads_count
    FROM public.adds;

    SELECT
        ROUND(COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(boosted_amt) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(GREATEST(0, spend - boosted_amt)) FILTER (WHERE is_bidded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE is_bidded AND NOT is_admin_post)::INT,
        COUNT(*) FILTER (WHERE NOT is_admin_post)
    INTO v_active_highlights_spend, v_highlights_boosted_spend, v_highlights_bidded_spend,
         v_bidded_highlights_count, v_active_highlights_count
    FROM pg_temp.tmp_market_highlights;

    SELECT
        ROUND(COALESCE(SUM(
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC
                WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
                ELSE ROUND(GREATEST(0, COALESCE(bid_price, 1000)) * GREATEST(1, COALESCE(campaign_days, 1)), 2)
            END
        ), 0), 2),
        COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false)
    INTO v_pending_highlights_budget, v_pending_highlights_count
    FROM public.news;

    SELECT
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '24 hours'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '7 days'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '30 days'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type = 'withdrawal' AND lower(status) IN ('success', 'completed', 'paid')), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type = 'withdrawal' AND lower(status) IN ('pending', 'processing', 'queued')), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('highlight', 'publish_highlight', 'boost_highlight', 'highlight_payment') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('affiliate', 'affiliate_yield', 'affiliate_commission') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('agent_commission', 'referral_commission', 'follower_commission') AND status = 'success'), 0), 2)
    INTO v_earn_total, v_earn_today, v_earn_7d, v_earn_30d, v_paid_withdrawals, v_pending_withdrawals, v_highlights_pay_rev, v_affiliate_pool_earned, v_agent_follower_pool_earned
    FROM public.payments;

    v_highlights_spend := GREATEST(v_active_highlights_spend, COALESCE(v_highlights_pay_rev, 0));
    v_concluded_highlights_spend := ROUND(GREATEST(0, v_highlights_spend - v_active_highlights_spend), 2);

    SELECT ROUND(COALESCE(SUM(GREATEST(0, COALESCE(balance, 0))), 0), 2)
    INTO v_wallet_balances
    FROM public.users
    WHERE COALESCE(balance, 0) > 0;

    SELECT
        ROUND(COALESCE(balance, 0), 2),
        ROUND(COALESCE(total_forfeited_absorbed, 0), 2)
    INTO v_treasury, v_forfeited
    FROM public.platform_treasury
    ORDER BY (id = 'primary') DESC
    LIMIT 1;

    SELECT
        COUNT(*),
        COUNT(*) FILTER (WHERE is_currently_running)
    INTO v_total_advertisers, v_active_advertisers
    FROM public.admin_advertiser_rollup;

    SELECT
        ROUND(COALESCE(SUM(platform_retained_revenue) FILTER (WHERE NOT is_monetized), 0), 2),
        COALESCE(SUM(total_views) FILTER (WHERE NOT is_monetized), 0),
        COALESCE(SUM(total_focus_seconds), 0)
    INTO v_unmonetized_platform_earned, v_unmonetized_views_count, v_total_attention_seconds
    FROM public.admin_listener_rollup;

    v_eff_attention_secs := GREATEST(COALESCE(v_total_attention_seconds, 0), v_total_paid_views * 16);
    IF v_eff_attention_secs > 0 THEN
        v_worth_per_second := ROUND(((v_concluded_spend + v_being_consumed + v_highlights_spend) / v_eff_attention_secs), 6);
    ELSE
        v_worth_per_second := 0;
    END IF;

    INSERT INTO public.admin_market_summary_rollup (
        id,
        in_circulation_total, being_spent_committed, being_spent_consumed,
        pending_approval_budget, concluded_ads_spend, ads_boosted_spend,
        ads_bidded_spend, bidded_ads_count,
        highlights_spend, highlights_payment_revenue, active_highlights_spend,
        pending_highlights_budget, pending_highlights_count, concluded_highlights_spend, highlights_boosted_spend,
        highlights_bidded_spend, bidded_highlights_count,
        active_bidding_pool_worth, total_bidding_pool_worth, total_boosted_pool_worth, worth_per_second,
        total_earnings_credited, earnings_credited_today, earnings_credited_7d, earnings_credited_30d,
        total_paid_out_withdrawals, yet_to_be_paid_out_pending_withdrawals, yet_to_be_paid_out_wallet_balances,
        affiliate_pool_earned, agent_follower_pool_earned, unmonetized_platform_earned, unmonetized_views_count,
        total_attention_seconds, total_paid_views,
        forfeited_absorbed, treasury_balance,
        active_ads_count, concluded_ads_count, pending_ads_count, active_highlights_count,
        total_advertisers_count, active_advertisers_count, updated_at
    ) VALUES (
        1,
        v_in_circulation, v_being_committed, v_being_consumed,
        v_pending_budget, v_concluded_spend, v_ads_boosted_spend,
        v_ads_bidded_spend, v_bidded_ads_count,
        v_highlights_spend, COALESCE(v_highlights_pay_rev, 0), v_active_highlights_spend,
        v_pending_highlights_budget, v_pending_highlights_count, v_concluded_highlights_spend, v_highlights_boosted_spend,
        v_highlights_bidded_spend, v_bidded_highlights_count,
        ROUND(v_active_bidded_ads_rem + v_highlights_bidded_spend, 2),
        ROUND(v_ads_bidded_spend + v_highlights_bidded_spend, 2),
        ROUND(v_ads_boosted_spend + v_highlights_boosted_spend, 2),
        v_worth_per_second,
        v_earn_total, v_earn_today, v_earn_7d, v_earn_30d,
        v_paid_withdrawals, v_pending_withdrawals, v_wallet_balances,
        COALESCE(v_affiliate_pool_earned, 0), COALESCE(v_agent_follower_pool_earned, 0),
        COALESCE(v_unmonetized_platform_earned, 0), COALESCE(v_unmonetized_views_count, 0),
        v_eff_attention_secs, v_total_paid_views,
        COALESCE(v_forfeited, 0), COALESCE(v_treasury, 0),
        v_active_ads_count, v_concluded_ads_count, v_pending_ads_count, v_active_highlights_count,
        v_total_advertisers, v_active_advertisers, v_now
    )
    ON CONFLICT (id) DO UPDATE SET
        in_circulation_total = EXCLUDED.in_circulation_total,
        being_spent_committed = EXCLUDED.being_spent_committed,
        being_spent_consumed = EXCLUDED.being_spent_consumed,
        pending_approval_budget = EXCLUDED.pending_approval_budget,
        concluded_ads_spend = EXCLUDED.concluded_ads_spend,
        ads_boosted_spend = EXCLUDED.ads_boosted_spend,
        ads_bidded_spend = EXCLUDED.ads_bidded_spend,
        bidded_ads_count = EXCLUDED.bidded_ads_count,
        highlights_spend = EXCLUDED.highlights_spend,
        highlights_payment_revenue = EXCLUDED.highlights_payment_revenue,
        active_highlights_spend = EXCLUDED.active_highlights_spend,
        pending_highlights_budget = EXCLUDED.pending_highlights_budget,
        pending_highlights_count = EXCLUDED.pending_highlights_count,
        concluded_highlights_spend = EXCLUDED.concluded_highlights_spend,
        highlights_boosted_spend = EXCLUDED.highlights_boosted_spend,
        highlights_bidded_spend = EXCLUDED.highlights_bidded_spend,
        bidded_highlights_count = EXCLUDED.bidded_highlights_count,
        active_bidding_pool_worth = EXCLUDED.active_bidding_pool_worth,
        total_bidding_pool_worth = EXCLUDED.total_bidding_pool_worth,
        total_boosted_pool_worth = EXCLUDED.total_boosted_pool_worth,
        worth_per_second = EXCLUDED.worth_per_second,
        total_earnings_credited = EXCLUDED.total_earnings_credited,
        earnings_credited_today = EXCLUDED.earnings_credited_today,
        earnings_credited_7d = EXCLUDED.earnings_credited_7d,
        earnings_credited_30d = EXCLUDED.earnings_credited_30d,
        total_paid_out_withdrawals = EXCLUDED.total_paid_out_withdrawals,
        yet_to_be_paid_out_pending_withdrawals = EXCLUDED.yet_to_be_paid_out_pending_withdrawals,
        yet_to_be_paid_out_wallet_balances = EXCLUDED.yet_to_be_paid_out_wallet_balances,
        affiliate_pool_earned = EXCLUDED.affiliate_pool_earned,
        agent_follower_pool_earned = EXCLUDED.agent_follower_pool_earned,
        unmonetized_platform_earned = EXCLUDED.unmonetized_platform_earned,
        unmonetized_views_count = EXCLUDED.unmonetized_views_count,
        total_attention_seconds = EXCLUDED.total_attention_seconds,
        total_paid_views = EXCLUDED.total_paid_views,
        forfeited_absorbed = EXCLUDED.forfeited_absorbed,
        treasury_balance = EXCLUDED.treasury_balance,
        active_ads_count = EXCLUDED.active_ads_count,
        concluded_ads_count = EXCLUDED.concluded_ads_count,
        pending_ads_count = EXCLUDED.pending_ads_count,
        active_highlights_count = EXCLUDED.active_highlights_count,
        total_advertisers_count = EXCLUDED.total_advertisers_count,
        active_advertisers_count = EXCLUDED.active_advertisers_count,
        updated_at = EXCLUDED.updated_at;

    RETURN jsonb_build_object(
        'refreshed_at', v_now,
        'in_circulation_total', v_in_circulation,
        'total_bidding_pool_worth', ROUND(v_ads_bidded_spend + v_highlights_bidded_spend, 2),
        'total_boosted_pool_worth', ROUND(v_ads_boosted_spend + v_highlights_boosted_spend, 2),
        'worth_per_second', v_worth_per_second
    );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_market_rollups() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_market_rollups() TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
