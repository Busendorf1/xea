-- ==============================================================================
-- Migration: 20261223050000_ephemeral_ttl_and_monthly_partition_prep.sql
-- Purpose:
--   1. Supporting indexes for bounded TTL cleanup of ephemeral operational tables
--   2. Service-role-only bounded batch pruning RPC for:
--        - public.ad_8h_engagement_windows (48h normal channels, 95d `bm:%` dedup)
--        - public.webhook_events (default 60d idempotency replay window)
--        - public.ad_cta_clicks (default 90d, ONLY for ads no longer in addsactive)
--   3. Safe allowlisted monthly partition helper RPCs (ensure/drop) for future
--      partitioned tables (payments, ledger_entries, ad_impressions, webhook_events)
--   4. O(1) database growth snapshot RPC (pg_class.reltuples + pg_total_relation_size)
-- ==============================================================================

BEGIN;

-- 1. Indexes to keep bounded ctid TTL deletes fast and index-driven
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'webhook_events'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_webhook_events_received_at
      ON public.webhook_events (received_at);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'ad_cta_clicks'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_ad_cta_clicks_last_clicked_at
      ON public.ad_cta_clicks (last_clicked_at);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'ad_impressions'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_ad_impressions_last_viewed_at
      ON public.ad_impressions (last_viewed_at);
  END IF;
END $$;

-- 2. Bounded TTL cleanup RPC for ephemeral operational tables
CREATE OR REPLACE FUNCTION public.prune_ephemeral_operational_tables_batch(
  p_window_hours INTEGER DEFAULT 48,
  p_bookmark_dedup_days INTEGER DEFAULT 95,
  p_webhook_retention_days INTEGER DEFAULT 60,
  p_cta_retention_days INTEGER DEFAULT 90,
  p_batch_limit INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_win_hours INTEGER := GREATEST(24, LEAST(168, COALESCE(p_window_hours, 48)));
  v_bm_days INTEGER := GREATEST(91, LEAST(365, COALESCE(p_bookmark_dedup_days, 95)));
  v_wh_days INTEGER := GREATEST(30, LEAST(365, COALESCE(p_webhook_retention_days, 60)));
  v_cta_days INTEGER := GREATEST(30, LEAST(365, COALESCE(p_cta_retention_days, 90)));
  v_limit INTEGER := GREATEST(100, LEAST(25000, COALESCE(p_batch_limit, 5000)));
  v_win_cutoff TIMESTAMPTZ := now() - make_interval(hours => v_win_hours);
  v_bm_cutoff TIMESTAMPTZ := now() - make_interval(days => v_bm_days);
  v_wh_cutoff TIMESTAMPTZ := now() - make_interval(days => v_wh_days);
  v_cta_cutoff TIMESTAMPTZ := now() - make_interval(days => v_cta_days);
  v_windows_deleted INTEGER := 0;
  v_bm_windows_deleted INTEGER := 0;
  v_webhooks_deleted INTEGER := 0;
  v_cta_deleted INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  -- Normal 8-hour engagement quota rows (safe past 48h)
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'ad_8h_engagement_windows'
  ) THEN
    WITH victims AS (
      SELECT ctid FROM public.ad_8h_engagement_windows
      WHERE window_started_at < v_win_cutoff
        AND channel NOT LIKE 'bm:%'
      LIMIT v_limit
    )
    DELETE FROM public.ad_8h_engagement_windows w
    USING victims v
    WHERE w.ctid = v.ctid;
    GET DIAGNOSTICS v_windows_deleted = ROW_COUNT;

    -- Bookmark 90-day dedup fallback rows (`bm:<channel>`) pruned strictly past 95d
    WITH bm_victims AS (
      SELECT ctid FROM public.ad_8h_engagement_windows
      WHERE window_started_at < v_bm_cutoff
        AND channel LIKE 'bm:%'
      LIMIT v_limit
    )
    DELETE FROM public.ad_8h_engagement_windows w
    USING bm_victims v
    WHERE w.ctid = v.ctid;
    GET DIAGNOSTICS v_bm_windows_deleted = ROW_COUNT;
  END IF;

  -- Processed webhook idempotency keys (default 60d retention)
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'webhook_events'
  ) THEN
    WITH victims AS (
      SELECT ctid FROM public.webhook_events
      WHERE received_at < v_wh_cutoff
      LIMIT v_limit
    )
    DELETE FROM public.webhook_events e
    USING victims v
    WHERE e.ctid = v.ctid;
    GET DIAGNOSTICS v_webhooks_deleted = ROW_COUNT;
  END IF;

  -- Completed-campaign CTA clicks past 90d (active campaigns untouched)
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'ad_cta_clicks'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'addsactive'
  ) THEN
    WITH victims AS (
      SELECT c.ctid FROM public.ad_cta_clicks c
      WHERE c.last_clicked_at < v_cta_cutoff
        AND NOT EXISTS (
          SELECT 1 FROM public.addsactive a WHERE a.id = c.ad_id
        )
      LIMIT v_limit
    )
    DELETE FROM public.ad_cta_clicks c
    USING victims v
    WHERE c.ctid = v.ctid;
    GET DIAGNOSTICS v_cta_deleted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'windowsDeleted', v_windows_deleted,
    'bookmarkWindowsDeleted', v_bm_windows_deleted,
    'webhooksDeleted', v_webhooks_deleted,
    'ctaClicksDeleted', v_cta_deleted
  );
END;
$$;

-- 3. Allowlisted monthly partition provisioning helper (no arbitrary DDL)
CREATE OR REPLACE FUNCTION public.ensure_monthly_partitions(
  p_parent_table TEXT,
  p_months_behind INTEGER DEFAULT 0,
  p_months_ahead INTEGER DEFAULT 3
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_allowed TEXT[] := ARRAY[
    'payments', 'payments_p',
    'ledger_entries', 'ledger_entries_p',
    'ad_impressions', 'ad_impressions_p',
    'webhook_events', 'webhook_events_p'
  ];
  v_parent TEXT := lower(trim(COALESCE(p_parent_table, '')));
  v_relkind CHAR(1);
  v_behind INTEGER := GREATEST(0, LEAST(12, COALESCE(p_months_behind, 0)));
  v_ahead INTEGER := GREATEST(1, LEAST(12, COALESCE(p_months_ahead, 3)));
  v_base_month TIMESTAMPTZ := date_trunc('month', timezone('UTC', now())) AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  IF NOT (v_parent = ANY(v_allowed)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'table_not_allowlisted');
  END IF;

  SELECT c.relkind INTO v_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = v_parent;

  IF v_relkind IS DISTINCT FROM 'p' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'not_partitioned');
  END IF;

  FOR v_i IN (-v_behind)..v_ahead LOOP
    v_start := v_base_month + make_interval(months => v_i);
    v_end := v_start + INTERVAL '1 month';
    v_part_name := v_parent || '_m' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMM');
    IF to_regclass('public.' || v_part_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_parent,
        v_start,
        v_end
      );
      v_created := v_created + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'table', v_parent, 'partitionsCreated', v_created);
END;
$$;

-- 4. O(1) DB growth snapshot using pg_class metadata (zero full-table COUNT scans)
CREATE OR REPLACE FUNCTION public.get_db_growth_snapshot()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tables JSONB := '[]'::jsonb;
  v_total_bytes BIGINT := 0;
BEGIN
  SELECT
    COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.total_bytes DESC), '[]'::jsonb),
    COALESCE(SUM(t.total_bytes), 0)::BIGINT
  INTO v_tables, v_total_bytes
  FROM (
    SELECT
      c.relname AS table_name,
      c.relkind::text AS relkind,
      GREATEST(0, c.reltuples)::BIGINT AS est_rows,
      pg_total_relation_size(c.oid)::BIGINT AS total_bytes,
      pg_indexes_size(c.oid)::BIGINT AS index_bytes
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname = ANY(ARRAY[
        'ad_impressions',
        'ad_impression_shards',
        'payments',
        'ledger_entries',
        'ledger_hmac_seals',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_poll_votes',
        'ad_bookmarks',
        'ad_bookmark_messages',
        'webhook_events',
        'wallet_atomic_ops',
        'notifications',
        'user_sessions',
        'user_security_events',
        'user_monetization_daily',
        'admin_audit_logs',
        'withdrawal_security_audits',
        'agent_commission_logs',
        'traffic_geo_daily',
        'traffic_geo_monthly',
        'recovery_trash'
      ])
  ) t;

  RETURN jsonb_build_object(
    'success', true,
    'measuredAt', now(),
    'trackedTotalBytes', v_total_bytes,
    'tables', v_tables
  );
END;
$$;

REVOKE ALL ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_db_growth_snapshot() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_db_growth_snapshot() TO service_role;

COMMIT;
