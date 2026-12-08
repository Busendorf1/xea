-- ============================================================================
-- Migration: 20261208050000_recovery_trash_500m_partition_and_fast_purge.sql
-- Purpose:   500M+ Scalability Upgrade for 30-Day Recovery Trash & Purge
--   1. Convert public.recovery_trash to weekly RANGE partitioning on deleted_at
--      (instant O(1) DROP TABLE for expired >30d partitions, zero WAL/VACUUM bloat)
--   2. Fix partial-index mismatch: add unconditional idx_recovery_trash_expires_all
--      and idx_recovery_trash_deleted_desc + point idx_recovery_trash_id
--   3. Upgrade purge_expired_recovery_trash(p_limit, p_max_batches) to:
--        - Drop expired weekly partitions in O(1)
--        - Drain any remaining expired rows using FOR UPDATE SKIP LOCKED + partition PK
--        - Return { success, partitionsDropped, rowsDeleted, hasMore }
--   4. Exclude high-churn ephemeral notifications from recovery_trash (keep
--      business-critical assets: users, balances, campaigns, highlights, bids, tickets)
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Upgrade public.recovery_trash to weekly RANGE partitioning on deleted_at
DO $$
DECLARE
  v_relkind CHAR(1);
  v_base_week TIMESTAMPTZ := date_trunc('week', timezone('UTC', now())) AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_i INTEGER;
BEGIN
  SELECT c.relkind
  INTO v_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'recovery_trash';

  IF v_relkind IS NOT NULL AND v_relkind <> 'p' THEN
    DROP POLICY IF EXISTS recovery_trash_service_role_all ON public.recovery_trash;
    ALTER TABLE public.recovery_trash RENAME TO recovery_trash_legacy_unpartitioned;

    -- Rename legacy indexes so partitioned names don't collide before DROP TABLE
    ALTER INDEX IF EXISTS public.idx_recovery_trash_active_deleted_desc RENAME TO idx_legacy_rt_active_deleted_desc;
    ALTER INDEX IF EXISTS public.idx_recovery_trash_batch RENAME TO idx_legacy_rt_batch;
    ALTER INDEX IF EXISTS public.idx_recovery_trash_user_email RENAME TO idx_legacy_rt_user_email;
    ALTER INDEX IF EXISTS public.idx_recovery_trash_source RENAME TO idx_legacy_rt_source;
    ALTER INDEX IF EXISTS public.idx_recovery_trash_action_deleted RENAME TO idx_legacy_rt_action_deleted;
    ALTER INDEX IF EXISTS public.idx_recovery_trash_expires_purge RENAME TO idx_legacy_rt_expires_purge;
  END IF;

  IF v_relkind IS DISTINCT FROM 'p' THEN
    CREATE TABLE public.recovery_trash (
      id UUID NOT NULL DEFAULT gen_random_uuid(),
      batch_id UUID NOT NULL DEFAULT gen_random_uuid(),
      action_type TEXT NOT NULL,
      source_table TEXT NOT NULL,
      source_id TEXT NOT NULL,
      user_email TEXT,
      title TEXT,
      row_data JSONB NOT NULL,
      related_rows JSONB NOT NULL DEFAULT '[]'::jsonb,
      storage_objects JSONB NOT NULL DEFAULT '[]'::jsonb,
      restore_mode TEXT NOT NULL DEFAULT 'insert',
      deleted_by TEXT,
      reason TEXT,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days'),
      restored_at TIMESTAMPTZ,
      restored_by TEXT,
      restored_batch_id UUID,
      PRIMARY KEY (id, deleted_at)
    ) PARTITION BY RANGE (deleted_at);

    -- Pre-create weekly partitions (last 5 weeks through next 4 weeks) + safe DEFAULT
    FOR v_i IN -5..4 LOOP
      v_start := v_base_week + (v_i * INTERVAL '7 days');
      v_end := v_start + INTERVAL '7 days';
      v_part_name := 'recovery_trash_w' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMMDD');
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.recovery_trash FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_start,
        v_end
      );
    END LOOP;

    CREATE TABLE IF NOT EXISTS public.recovery_trash_default
      PARTITION OF public.recovery_trash DEFAULT;

    IF to_regclass('public.recovery_trash_legacy_unpartitioned') IS NOT NULL THEN
      INSERT INTO public.recovery_trash (
        id, batch_id, action_type, source_table, source_id, user_email, title,
        row_data, related_rows, storage_objects, restore_mode, deleted_by,
        reason, deleted_at, expires_at, restored_at, restored_by, restored_batch_id
      )
      SELECT
        id, batch_id, action_type, source_table, source_id, user_email, title,
        row_data, related_rows, storage_objects, restore_mode, deleted_by,
        reason, deleted_at, expires_at, restored_at, restored_by, restored_batch_id
      FROM public.recovery_trash_legacy_unpartitioned
      ON CONFLICT DO NOTHING;

      DROP TABLE public.recovery_trash_legacy_unpartitioned;
    END IF;
  END IF;
END;
$$;

-- Clean up any redundant partial indexes if partitioned table already existed
DROP INDEX IF EXISTS public.idx_recovery_trash_expires_purge;
DROP INDEX IF EXISTS public.idx_recovery_trash_active_deleted_desc;
DROP INDEX IF EXISTS public.idx_recovery_trash_action_deleted;

-- Exact, non-overlapping 500M+ indexes (all queries match predicates cleanly)
CREATE INDEX IF NOT EXISTS idx_recovery_trash_id
  ON public.recovery_trash (id);

CREATE INDEX IF NOT EXISTS idx_recovery_trash_deleted_desc
  ON public.recovery_trash (deleted_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_recovery_trash_expires_all
  ON public.recovery_trash (expires_at ASC, deleted_at, id);

CREATE INDEX IF NOT EXISTS idx_recovery_trash_batch
  ON public.recovery_trash (batch_id, deleted_at DESC)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_user_email
  ON public.recovery_trash (user_email, deleted_at DESC)
  WHERE restored_at IS NULL AND user_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_source
  ON public.recovery_trash (source_table, source_id)
  WHERE restored_at IS NULL;

ALTER TABLE public.recovery_trash ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS recovery_trash_service_role_all ON public.recovery_trash;
CREATE POLICY recovery_trash_service_role_all
  ON public.recovery_trash
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.recovery_trash FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.recovery_trash TO service_role;

-- 2. Partition creator helper (called before/during cron & purge)
DROP FUNCTION IF EXISTS public.ensure_recovery_trash_partitions(INTEGER);

CREATE OR REPLACE FUNCTION public.ensure_recovery_trash_partitions(
  p_weeks_ahead INTEGER DEFAULT 4
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_weeks INTEGER := LEAST(GREATEST(COALESCE(p_weeks_ahead, 4), 1), 16);
  v_base_week TIMESTAMPTZ := date_trunc('week', timezone('UTC', now())) AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  SET LOCAL lock_timeout = '1500ms';
  SET LOCAL statement_timeout = '4000ms';

  FOR v_i IN 0..v_weeks LOOP
    v_start := v_base_week + (v_i * INTERVAL '7 days');
    v_end := v_start + INTERVAL '7 days';
    v_part_name := 'recovery_trash_w' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMMDD');
    IF to_regclass('public.' || v_part_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.recovery_trash FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_start,
        v_end
      );
      v_created := v_created + 1;
    END IF;
  END LOOP;

  RETURN v_created;
END;
$$;

-- 3. O(1) Partition Drop + Bounded SKIP LOCKED Multi-Batch Purge (500M+ Safe)
DROP FUNCTION IF EXISTS public.purge_expired_recovery_trash(INTEGER);
DROP FUNCTION IF EXISTS public.purge_expired_recovery_trash(INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.purge_expired_recovery_trash(
  p_limit INTEGER DEFAULT 2000,
  p_max_batches INTEGER DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 2000), 100), 5000);
  v_max_batches INTEGER := LEAST(GREATEST(COALESCE(p_max_batches, 10), 1), 25);
  v_partitions_dropped INTEGER := 0;
  v_total_deleted INTEGER := 0;
  v_batch_deleted INTEGER := 0;
  v_batch_idx INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
  v_part_end TIMESTAMPTZ;
  v_still_active BOOLEAN;
  r_part RECORD;
BEGIN
  SET LOCAL statement_timeout = '8000ms';
  SET LOCAL lock_timeout = '1500ms';

  -- Ensure future weekly partitions stay ready
  PERFORM public.ensure_recovery_trash_partitions(4);

  -- Tier 1: O(1) metadata DROP TABLE on expired weekly partitions (>30d old)
  FOR r_part IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = p.relnamespace
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE n.nspname = 'public'
      AND p.relname = 'recovery_trash'
      AND c.relname ~ '^recovery_trash_w[0-9]{8}$'
    ORDER BY c.relname ASC
  LOOP
    v_part_end := (to_date(substring(r_part.relname FROM 17 FOR 8), 'YYYYMMDD')::timestamp AT TIME ZONE 'UTC') + INTERVAL '7 days';
    IF v_part_end <= (now() - INTERVAL '30 days') THEN
      EXECUTE format(
        'SELECT EXISTS (SELECT 1 FROM public.%I WHERE expires_at >= now() LIMIT 1)',
        r_part.relname
      ) INTO v_still_active;

      IF NOT COALESCE(v_still_active, false) THEN
        EXECUTE format('DROP TABLE IF EXISTS public.%I', r_part.relname);
        v_partitions_dropped := v_partitions_dropped + 1;
      END IF;
    END IF;
  END LOOP;

  -- Tier 2: Bounded multi-batch SKIP LOCKED drain using unconditional idx_recovery_trash_expires_all
  FOR v_batch_idx IN 1..v_max_batches LOOP
    WITH doomed AS (
      SELECT id, deleted_at
      FROM public.recovery_trash
      WHERE expires_at < now()
      ORDER BY expires_at ASC
      LIMIT v_limit
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.recovery_trash rt
    USING doomed d
    WHERE rt.id = d.id
      AND rt.deleted_at = d.deleted_at;

    GET DIAGNOSTICS v_batch_deleted = ROW_COUNT;
    v_total_deleted := v_total_deleted + COALESCE(v_batch_deleted, 0);
    EXIT WHEN COALESCE(v_batch_deleted, 0) < v_limit;
  END LOOP;

  SELECT EXISTS (
    SELECT 1
    FROM public.recovery_trash
    WHERE expires_at < now()
    LIMIT 1
  ) INTO v_has_more;

  RETURN jsonb_build_object(
    'success', true,
    'partitionsDropped', v_partitions_dropped,
    'rowsDeleted', v_total_deleted,
    'hasMore', COALESCE(v_has_more, false)
  );
END;
$$;

-- 4. Keep high-churn ephemeral notifications out of recovery_trash (still archive announcements)
DROP FUNCTION IF EXISTS public.delete_expired_notifications();

CREATE OR REPLACE FUNCTION public.delete_expired_notifications()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '15 days';
  v_deleted INTEGER := 0;
  v_batch INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF to_regclass('public.notifications') IS NOT NULL THEN
    WITH doomed AS (
      SELECT id
      FROM public.notifications
      WHERE created_at IS NOT NULL AND created_at < v_cutoff
      ORDER BY created_at ASC
      LIMIT 1000
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.notifications n
    USING doomed d
    WHERE n.id = d.id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  IF to_regclass('public.global_announcements') IS NOT NULL THEN
    WITH doomed_ann AS (
      SELECT *
      FROM public.global_announcements
      WHERE created_at IS NOT NULL AND created_at < v_cutoff
      ORDER BY created_at ASC
      LIMIT 200
      FOR UPDATE SKIP LOCKED
    ),
    archived_ann AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_announcement',
        'global_announcements',
        d.id::text,
        NULL,
        left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.message), ''), 'Announcement ' || d.id::text), 140),
        to_jsonb(d),
        'insert',
        'rpc:delete_expired_notifications',
        'Auto-expired global announcement (>15d)'
      FROM doomed_ann d
      RETURNING source_id
    )
    DELETE FROM public.global_announcements ga
    USING archived_ann a
    WHERE ga.id::text = a.source_id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  RETURN v_deleted;
END;
$$;

-- 5. Update run_database_cleanup_cron to consume JSONB purge result cleanly
DROP FUNCTION IF EXISTS public.run_database_cleanup_cron();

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
  WITH doomed_ads AS (
    SELECT * FROM public.adds
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
        (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
        OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      )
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

  WITH doomed_news AS (
    SELECT * FROM public.news
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
        (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
        OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      )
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

  v_expired_active_news := public.delete_expired_news();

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

  v_tickets := public.delete_resolved_help_tickets();

  UPDATE public.users
  SET suspended_until = NULL
  WHERE suspended_until IS NOT NULL AND suspended_until < NOW();
  GET DIAGNOSTICS v_cooldowns = ROW_COUNT;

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

REVOKE ALL ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.purge_expired_recovery_trash(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_recovery_trash(INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_notifications() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_notifications() TO service_role;

REVOKE ALL ON FUNCTION public.run_database_cleanup_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_database_cleanup_cron() TO service_role;

COMMIT;
