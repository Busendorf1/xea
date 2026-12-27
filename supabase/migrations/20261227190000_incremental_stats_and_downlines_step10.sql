-- ==============================================================================
-- Migration: 20261227190000_incremental_stats_and_downlines_step10.sql
-- Purpose (Step 10 — 500M+ Scale Bottlenecks: Stats Rollups & Downline Drainer):
--   1. Extend public.platform_stats_rollup with metrics_degraded & agg_stats_source
--      so degraded/estimated stats are persisted and surfaced to /api/admin/stats
--      instead of masquerading as exact live aggregates.
--   2. Harden public.get_admin_campaign_aggregates() with safe timeout/lock fallback
--      to the last known platform_stats_rollup snapshot (returning metricsDegraded=true)
--      while preserving exact JSON shape and dynamic clicks_share detection.
--   3. Harden public.refresh_platform_stats_rollup() to avoid unbounded full-table
--      scans on public.users when pg_class.reltuples > 1,000,000 or on statement/lock
--      timeout, preserving prior financial totals and flagging metrics_degraded=true.
--      NOTE: addsactive & completed_ads have mutable in-place counters (impression_count,
--      clicks_*, fraud_intercepted_count), so a pure append-only (created_at, id) cursor
--      cannot accurately maintain them without dropping updates. For true O(1) exact
--      live totals at 500M+ rows, read ClickHouse rollups or shard-maintained counters.
--   4. Update public.get_admin_overview_stats() to surface metricsDegraded=true when
--      platform_stats_rollup.metrics_degraded is TRUE (zero breaking JSON changes).
--   5. Create public.deactivated_downline_jobs queue table +
--      public.enqueue_deactivated_downline_job() +
--      public.drain_deactivated_downlines_batch() to asynchronously drain
--      has_more_downlines mega-agents (>5,000 mutuals/referrals) in bounded batches,
--      respecting Step 6 rejoined_at tombstone semantics (auto-cancels if rejoined).
--
-- Forward-only, idempotent, zero active ILIKE, zero CONCURRENTLY inside BEGIN,
-- all SECURITY DEFINER RPCs locked to service_role.
-- Note: claim_ad_earning_atomic (20261227150000:2305-2335) already checks
--   (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN (...))
--   on both ad_impressions cold/hourly cohort initialization scans; left untouched
--   here to preserve Step 4 final-viewer & Step 6 tombstone invariants verbatim.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Extend platform_stats_rollup with degradation telemetry columns
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.platform_stats_rollup
  ADD COLUMN IF NOT EXISTS metrics_degraded BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS agg_stats_source TEXT NOT NULL DEFAULT 'exact';

-- ------------------------------------------------------------------------------
-- 2. Campaign aggregates RPC with timeout fallback (preserves exact JSON shape)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_campaign_aggregates()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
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
  v_rollup RECORD;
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

  BEGIN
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
      'totalAdSpend', ROUND((COALESCE(v_active_spend, 0) + COALESCE(v_completed_spend, 0))::NUMERIC, 2),
      'metricsDegraded', FALSE,
      'source', 'exact'
    );
  EXCEPTION
    WHEN query_canceled OR lock_not_available THEN
      IF to_regclass('public.platform_stats_rollup') IS NOT NULL THEN
        SELECT
          COALESCE(total_views, 0) AS total_views,
          COALESCE(total_cta_clicks, 0) AS total_cta_clicks,
          COALESCE(total_poll_votes, 0) AS total_poll_votes,
          COALESCE(total_fraud_intercepted, 0) AS total_fraud_intercepted,
          COALESCE(total_ad_spend, 0) AS total_ad_spend
        INTO v_rollup
        FROM public.platform_stats_rollup
        WHERE id = 1;

        IF FOUND THEN
          RETURN jsonb_build_object(
            'totalViews', v_rollup.total_views,
            'totalCtaClicks', v_rollup.total_cta_clicks,
            'totalPollVotes', v_rollup.total_poll_votes,
            'totalFraudIntercepted', v_rollup.total_fraud_intercepted,
            'totalAdSpend', ROUND(v_rollup.total_ad_spend::NUMERIC, 2),
            'metricsDegraded', TRUE,
            'source', 'rollup_timeout_fallback'
          );
        END IF;
      END IF;

      RETURN jsonb_build_object(
        'totalViews', 0,
        'totalCtaClicks', 0,
        'totalPollVotes', 0,
        'totalFraudIntercepted', 0,
        'totalAdSpend', 0,
        'metricsDegraded', TRUE,
        'source', 'timeout_empty'
      );
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_campaign_aggregates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Refresh platform_stats_rollup with large-table estimate guard & degradation flag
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
  v_prev public.platform_stats_rollup%ROWTYPE;
  v_has_prev BOOLEAN := FALSE;
  v_reltuples_users BIGINT := 0;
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
  v_metrics_degraded BOOLEAN := FALSE;
  v_agg_source TEXT := 'exact';
  v_stats JSONB;
BEGIN
  IF to_regclass('public.platform_stats_rollup') IS NOT NULL THEN
    SELECT * INTO v_prev FROM public.platform_stats_rollup WHERE id = 1;
    v_has_prev := FOUND;
  END IF;

  SELECT GREATEST(0, COALESCE(c.reltuples::BIGINT, 0))
  INTO v_reltuples_users
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'users'
  LIMIT 1;

  -- Guard against multi-minute full-table scans on public.users past 1M rows.
  -- Above 1M rows, preserve prior rollup totals and surface metricsDegraded=true
  -- while updating total_users from pg_class.reltuples (O(1) catalog lookup).
  IF COALESCE(v_reltuples_users, 0) > 1000000 THEN
    v_total_users := v_reltuples_users;
    v_total_balance := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_balance, 0) ELSE 0 END;
    v_total_withdrawal := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_withdrawal, 0) ELSE 0 END;
    v_total_mutuals := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_mutuals, 0) ELSE 0 END;
    v_monetized_users := CASE WHEN v_has_prev THEN COALESCE(v_prev.monetized_users, 0) ELSE 0 END;
    v_suspended_users := CASE WHEN v_has_prev THEN COALESCE(v_prev.suspended_users, 0) ELSE 0 END;
    v_metrics_degraded := TRUE;
    v_agg_source := 'estimate_large_table';
  ELSE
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
    EXCEPTION
      WHEN query_canceled OR lock_not_available THEN
        v_total_users := COALESCE(v_reltuples_users, CASE WHEN v_has_prev THEN v_prev.total_users ELSE 0 END);
        v_total_balance := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_balance, 0) ELSE 0 END;
        v_total_withdrawal := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_withdrawal, 0) ELSE 0 END;
        v_total_mutuals := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_mutuals, 0) ELSE 0 END;
        v_monetized_users := CASE WHEN v_has_prev THEN COALESCE(v_prev.monetized_users, 0) ELSE 0 END;
        v_suspended_users := CASE WHEN v_has_prev THEN COALESCE(v_prev.suspended_users, 0) ELSE 0 END;
        v_metrics_degraded := TRUE;
        v_agg_source := 'users_timeout_fallback';
    END;
  END IF;

  BEGIN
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
  EXCEPTION
    WHEN query_canceled OR lock_not_available THEN
      v_pending_ads := CASE WHEN v_has_prev THEN COALESCE(v_prev.pending_ads_count, 0) ELSE 0 END;
      v_active_ads := CASE WHEN v_has_prev THEN COALESCE(v_prev.active_ads_count, 0) ELSE 0 END;
      v_pending_highlights := CASE WHEN v_has_prev THEN COALESCE(v_prev.pending_highlights_count, 0) ELSE 0 END;
      v_active_highlights := CASE WHEN v_has_prev THEN COALESCE(v_prev.active_highlights_count, 0) ELSE 0 END;
      v_paused_ads := CASE WHEN v_has_prev THEN COALESCE(v_prev.paused_ads_count, 0) ELSE 0 END;
      v_reported_count := CASE WHEN v_has_prev THEN COALESCE(v_prev.reported_count, 0) ELSE 0 END;
      v_help_tickets_count := CASE WHEN v_has_prev THEN COALESCE(v_prev.help_tickets_count, 0) ELSE 0 END;
      v_total_clicks := CASE WHEN v_has_prev THEN COALESCE(v_prev.total_clicks, 0) ELSE 0 END;
      v_click_rate := CASE WHEN v_has_prev THEN COALESCE(v_prev.click_rate, 0) ELSE 0 END;
      v_metrics_degraded := TRUE;
      v_agg_source := 'counts_timeout_fallback';
  END;

  v_camp_agg := COALESCE(public.get_admin_campaign_aggregates(), '{}'::JSONB);
  v_total_views := GREATEST(0, COALESCE((v_camp_agg->>'totalViews')::BIGINT, 0));
  v_total_cta_clicks := GREATEST(0, COALESCE((v_camp_agg->>'totalCtaClicks')::BIGINT, 0));
  v_total_poll_votes := GREATEST(0, COALESCE((v_camp_agg->>'totalPollVotes')::BIGINT, 0));
  v_total_fraud_intercepted := GREATEST(0, COALESCE((v_camp_agg->>'totalFraudIntercepted')::BIGINT, 0));
  v_total_ad_spend := GREATEST(0, COALESCE((v_camp_agg->>'totalAdSpend')::NUMERIC(20, 2), 0.00));

  IF COALESCE((v_camp_agg->>'metricsDegraded')::BOOLEAN, FALSE) THEN
    v_metrics_degraded := TRUE;
    v_agg_source := COALESCE(NULLIF(v_camp_agg->>'source', ''), 'campaign_agg_degraded');
  END IF;

  INSERT INTO public.platform_stats_rollup (
    id, total_users, total_balance, total_withdrawal, total_mutuals,
    monetized_users, suspended_users, pending_ads_count, active_ads_count,
    pending_highlights_count, active_highlights_count, paused_ads_count,
    reported_count, help_tickets_count, total_clicks, click_rate,
    total_views, total_cta_clicks, total_poll_votes, total_fraud_intercepted, total_ad_spend,
    metrics_degraded, agg_stats_source,
    updated_at
  ) VALUES (
    1, v_total_users, v_total_balance, v_total_withdrawal, v_total_mutuals,
    v_monetized_users, v_suspended_users, v_pending_ads, v_active_ads,
    v_pending_highlights, v_active_highlights, v_paused_ads,
    v_reported_count, v_help_tickets_count, v_total_clicks, v_click_rate,
    v_total_views, v_total_cta_clicks, v_total_poll_votes, v_total_fraud_intercepted, v_total_ad_spend,
    v_metrics_degraded, v_agg_source,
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
    metrics_degraded = EXCLUDED.metrics_degraded,
    agg_stats_source = EXCLUDED.agg_stats_source,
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
    'metricsDegraded', v_metrics_degraded,
    'aggStatsSource', v_agg_source,
    'timestamp', NOW()
  );

  RETURN v_stats;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_platform_stats_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_platform_stats_rollup() TO service_role;

-- ------------------------------------------------------------------------------
-- 4. O(1) get_admin_overview_stats() surfacing metricsDegraded when stale/estimated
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
        'metricsDegraded', COALESCE(v_rollup.metrics_degraded, FALSE),
        'aggStatsSource', COALESCE(v_rollup.agg_stats_source, 'exact'),
        'updatedAt', v_rollup.updated_at,
        'timestamp', NOW()
      );
    END IF;
  END IF;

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
-- 5. Async downline cleanup queue for mega-agents (has_more_downlines = TRUE)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.deactivated_downline_jobs (
  email TEXT PRIMARY KEY,
  referral_code TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'cancelled_rejoined', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  batches_processed INT NOT NULL DEFAULT 0,
  mutuals_cleared BIGINT NOT NULL DEFAULT 0,
  referees_unlinked BIGINT NOT NULL DEFAULT 0,
  referrals_deleted BIGINT NOT NULL DEFAULT 0,
  last_error TEXT,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE IF EXISTS public.deactivated_downline_jobs
  ADD COLUMN IF NOT EXISTS batches_processed INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_deactivated_downline_jobs_pending -- ci:allow-blocking-index (new empty table)
  ON public.deactivated_downline_jobs (next_run_at ASC)
  WHERE status = 'pending';

ALTER TABLE public.deactivated_downline_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.deactivated_downline_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.deactivated_downline_jobs TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_deactivated_downline_job(
  p_email TEXT,
  p_referral_code TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_ref_code TEXT := NULLIF(trim(COALESCE(p_referral_code, '')), '');
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_email');
  END IF;

  INSERT INTO public.deactivated_downline_jobs (
    email, referral_code, status, attempts, last_error, next_run_at, updated_at
  ) VALUES (
    v_email, v_ref_code, 'pending', 0, NULL, now(), now()
  )
  ON CONFLICT (email) DO UPDATE SET
    referral_code = COALESCE(EXCLUDED.referral_code, public.deactivated_downline_jobs.referral_code),
    status = 'pending',
    last_error = NULL,
    next_run_at = now(),
    updated_at = now();

  RETURN jsonb_build_object('success', true, 'email', v_email, 'status', 'pending');
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_deactivated_downline_job(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_deactivated_downline_job(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.drain_deactivated_downlines_batch(
  p_batch_size INT DEFAULT 1000,
  p_max_jobs INT DEFAULT 5
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_batch_size INT := LEAST(GREATEST(COALESCE(p_batch_size, 1000), 1), 5000);
  v_max_jobs INT := LEAST(GREATEST(COALESCE(p_max_jobs, 5), 1), 20);
  v_job RECORD;
  v_is_still_deactivated BOOLEAN := FALSE;
  v_has_referred_by BOOLEAN := FALSE;
  v_jobs_processed INT := 0;
  v_jobs_completed INT := 0;
  v_jobs_cancelled INT := 0;
  v_jobs_failed INT := 0;
  v_total_mutuals BIGINT := 0;
  v_total_unlinked BIGINT := 0;
  v_total_referrals BIGINT := 0;
  v_mut_cnt INT := 0;
  v_unlink_email_cnt INT := 0;
  v_unlink_code_cnt INT := 0;
  v_unlink_code_lower_cnt INT := 0;
  v_ref_cnt INT := 0;
  v_ref_code_lower TEXT;
  v_has_more BOOLEAN := FALSE;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'referred_by'
  ) INTO v_has_referred_by;

  FOR v_job IN
    SELECT email, referral_code, attempts
    FROM public.deactivated_downline_jobs
    WHERE status = 'pending'
      AND next_run_at <= now()
    ORDER BY next_run_at ASC, created_at ASC
    LIMIT v_max_jobs
    FOR UPDATE SKIP LOCKED
  LOOP
    v_jobs_processed := v_jobs_processed + 1;
    v_mut_cnt := 0;
    v_unlink_email_cnt := 0;
    v_unlink_code_cnt := 0;
    v_unlink_code_lower_cnt := 0;
    v_ref_cnt := 0;
    v_has_more := FALSE;

    -- Respect Step 6 rejoined_at tombstone semantics: never strip downlines for a rejoined non-banned user
    SELECT EXISTS (
      SELECT 1
      FROM public.deactivated_users du
      WHERE lower(trim(du.email)) = v_job.email
        AND (
          du.rejoined_at IS NULL
          OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned')
        )
    ) INTO v_is_still_deactivated;

    IF NOT v_is_still_deactivated THEN
      UPDATE public.deactivated_downline_jobs
      SET status = 'cancelled_rejoined',
          updated_at = now()
      WHERE email = v_job.email;
      v_jobs_cancelled := v_jobs_cancelled + 1;
      CONTINUE;
    END IF;

    BEGIN
      -- 1. Bounded mutual array cleanup
      WITH batch AS (
        SELECT id
        FROM public.users
        WHERE mutuals @> ARRAY[v_job.email]
        LIMIT v_batch_size
        FOR UPDATE SKIP LOCKED
      )
      UPDATE public.users u
      SET
        mutuals = COALESCE(ARRAY(SELECT x FROM unnest(u.mutuals) x WHERE lower(trim(x)) <> v_job.email), '{}'),
        mutual_count = COALESCE(array_length(ARRAY(SELECT x FROM unnest(u.mutuals) x WHERE lower(trim(x)) <> v_job.email), 1), 0)
      FROM batch b
      WHERE u.id = b.id;
      GET DIAGNOSTICS v_mut_cnt = ROW_COUNT;
      IF v_mut_cnt >= v_batch_size THEN
        v_has_more := TRUE;
      END IF;

      -- 2. Bounded referred_by downline unlink (email + legacy referral code)
      IF v_has_referred_by THEN
        v_unlink_email_cnt := COALESCE(public.remove_agent_followers_batch(v_job.email, v_batch_size), 0);
        IF v_unlink_email_cnt >= v_batch_size THEN
          v_has_more := TRUE;
        END IF;

        IF v_job.referral_code IS NOT NULL AND trim(v_job.referral_code) <> '' THEN
          WITH batch AS (
            SELECT id
            FROM public.users
            WHERE referred_by = v_job.referral_code
            LIMIT v_batch_size
            FOR UPDATE SKIP LOCKED
          )
          UPDATE public.users u
          SET referred_by = NULL
          FROM batch b
          WHERE u.id = b.id;
          GET DIAGNOSTICS v_unlink_code_cnt = ROW_COUNT;
          IF v_unlink_code_cnt >= v_batch_size THEN
            v_has_more := TRUE;
          END IF;

          v_ref_code_lower := lower(trim(v_job.referral_code));
          IF v_ref_code_lower <> v_job.referral_code THEN
            v_unlink_code_lower_cnt := COALESCE(public.remove_agent_followers_batch(v_ref_code_lower, v_batch_size), 0);
            v_unlink_code_cnt := v_unlink_code_cnt + v_unlink_code_lower_cnt;
            IF v_unlink_code_lower_cnt >= v_batch_size THEN
              v_has_more := TRUE;
            END IF;
          END IF;
        END IF;
      END IF;

      -- 3. Bounded referrals cleanup
      IF to_regclass('public.referrals') IS NOT NULL THEN
        WITH batch AS (
          SELECT ctid
          FROM public.referrals
          WHERE lower(referrer_email) = v_job.email
          LIMIT v_batch_size
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM public.referrals r
        USING batch b
        WHERE r.ctid = b.ctid;
        GET DIAGNOSTICS v_ref_cnt = ROW_COUNT;
        IF v_ref_cnt >= v_batch_size THEN
          v_has_more := TRUE;
        END IF;
      END IF;

      v_total_mutuals := v_total_mutuals + v_mut_cnt;
      v_total_unlinked := v_total_unlinked + v_unlink_email_cnt + v_unlink_code_cnt;
      v_total_referrals := v_total_referrals + v_ref_cnt;

      IF v_has_more THEN
        UPDATE public.deactivated_downline_jobs
        SET
          attempts = 0,
          batches_processed = batches_processed + 1,
          mutuals_cleared = mutuals_cleared + v_mut_cnt,
          referees_unlinked = referees_unlinked + v_unlink_email_cnt + v_unlink_code_cnt,
          referrals_deleted = referrals_deleted + v_ref_cnt,
          last_error = NULL,
          next_run_at = now() + INTERVAL '15 seconds',
          updated_at = now()
        WHERE email = v_job.email;
      ELSE
        UPDATE public.deactivated_downline_jobs
        SET
          status = 'completed',
          attempts = 0,
          batches_processed = batches_processed + 1,
          mutuals_cleared = mutuals_cleared + v_mut_cnt,
          referees_unlinked = referees_unlinked + v_unlink_email_cnt + v_unlink_code_cnt,
          referrals_deleted = referrals_deleted + v_ref_cnt,
          last_error = NULL,
          updated_at = now()
        WHERE email = v_job.email;
        v_jobs_completed := v_jobs_completed + 1;
      END IF;
    EXCEPTION
      WHEN OTHERS THEN
        v_jobs_failed := v_jobs_failed + 1;
        UPDATE public.deactivated_downline_jobs
        SET
          attempts = attempts + 1,
          status = CASE WHEN attempts + 1 >= 10 THEN 'failed' ELSE 'pending' END,
          last_error = LEFT(SQLSTATE || ': ' || SQLERRM, 240),
          next_run_at = now() + make_interval(secs => LEAST(3600, 30 * (attempts + 1))),
          updated_at = now()
        WHERE email = v_job.email;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'jobsProcessed', v_jobs_processed,
    'jobsCompleted', v_jobs_completed,
    'jobsCancelled', v_jobs_cancelled,
    'jobsFailed', v_jobs_failed,
    'mutualsCleared', v_total_mutuals,
    'refereesUnlinked', v_total_unlinked,
    'referralsDeleted', v_total_referrals
  );
END;
$$;

REVOKE ALL ON FUNCTION public.drain_deactivated_downlines_batch(INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.drain_deactivated_downlines_batch(INT, INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. Return true global denominators from get_traffic_geo_aggregated_atomic()
--    so sharePct is never inflated against the top-40 / top-30 slice sum.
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
  v_total_country_visits BIGINT := 0;
  v_total_city_visits BIGINT := 0;
  v_safe_country_limit INT := LEAST(GREATEST(COALESCE(p_limit_countries, 40), 1), 250);
  v_safe_city_limit INT := LEAST(GREATEST(COALESCE(p_limit_cities, 30), 1), 250);
BEGIN
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date THEN
    RETURN jsonb_build_object(
      'countries', '[]'::jsonb,
      'cities', '[]'::jsonb,
      'totalCountryVisits', 0,
      'totalCityVisits', 0,
      'error', 'invalid_date_range'
    );
  END IF;

  IF (p_end_date - p_start_date) > 400 THEN
    RAISE EXCEPTION 'Date range exceeds maximum allowed span of 400 days'
      USING ERRCODE = '22023';
  END IF;

  SELECT
    COALESCE(SUM(visits) FILTER (WHERE city = ''), 0)::BIGINT,
    COALESCE(SUM(visits) FILTER (WHERE city <> ''), 0)::BIGINT
  INTO v_total_country_visits, v_total_city_visits
  FROM public.traffic_geo_daily
  WHERE day_date >= p_start_date
    AND day_date <= p_end_date;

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
    'cities', v_cities,
    'totalCountryVisits', v_total_country_visits,
    'totalCityVisits', v_total_city_visits
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_traffic_geo_aggregated_atomic(DATE, DATE, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_traffic_geo_aggregated_atomic(DATE, DATE, INT, INT) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
