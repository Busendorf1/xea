-- ==============================================================================
-- Migration: 20261223190000_ephemeral_ttl_throughput_and_batched_cleanup_rec29.sql
-- Purpose (Recommendation #29):
--   1. Fix ephemeral TTL pruning throughput (previously capped at ~25k/day via
--      5 x 5000 rows in web cron and NEVER scheduled in pg_cron):
--        - Upgrade public.prune_ephemeral_operational_tables_batch(...) with
--          bounded high-throughput internal looping (default 5000 x 10 = 50,000
--          rows per stream per call), wall-clock deadline cap (default 20s,
--          leaving a 5s safety margin below statement_timeout = '25s'),
--          ORDER BY <indexed cutoff column> ASC, FOR UPDATE SKIP LOCKED,
--          per-stream early drain flags, and accurate hasMore / stoppedEarly /
--          batchesRun JSONB fields.
--        - Schedule staggered pg_cron job 'prune-ephemeral-operational-tables'
--          every 15 minutes at '7,22,37,52 * * * *' (avoids minute 0/30 jobs):
--          96 runs/day x 50,000 = 4,800,000 rows/stream/day (192x old cap).
--        - Supporting partial indexes on public.ad_8h_engagement_windows live in
--          20261223200000_ephemeral_prune_indexes_rec29.sql (CONCURRENTLY,
--          outside any transaction block).
--   2. Harden public.ensure_monthly_partitions(...):
--        - Expand allowlist to cover webhook_events, payments, ledger_entries,
--          ad_8h_engagement_windows, ad_cta_clicks (plus *_p shadow tables).
--        - Guard pg_partitioned_table.partstrat = 'r' (RANGE only) so calling
--          ensure_monthly_partitions on HASH-partitioned ad_impressions skips
--          cleanly instead of failing with a DDL syntax error.
--   3. Batch expired suspended_until reset inside public.run_database_cleanup_cron():
--        - Replaces the unbatched full-table UPDATE public.users with a bounded
--          FOR UPDATE SKIP LOCKED loop (2,000 rows/batch x up to 10 batches,
--          8s wall-clock deadline cap, ORDER BY suspended_until ASC using
--          existing partial index idx_users_suspended_until_not_null).
--        - Preserves ALL existing cleanup steps and JSONB response keys from
--          20261213210000_preprod_security_rls_and_trigger_hardening.sql.
--        - Adds cooldowns_has_more and cooldowns_stopped_early response keys.
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. High-throughput bounded ephemeral TTL pruning RPC
--    Drop legacy 5-arg overload so 5-arg callers route unambiguously to the
--    7-arg signature using defaults (p_max_batches = 10, p_max_seconds = 20).
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.prune_ephemeral_operational_tables_batch(
  p_window_hours INTEGER DEFAULT 48,
  p_bookmark_dedup_days INTEGER DEFAULT 95,
  p_webhook_retention_days INTEGER DEFAULT 60,
  p_cta_retention_days INTEGER DEFAULT 90,
  p_batch_limit INTEGER DEFAULT 5000,
  p_max_batches INTEGER DEFAULT 10,
  p_max_seconds INTEGER DEFAULT 20
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '25s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_win_hours INTEGER := GREATEST(24, LEAST(168, COALESCE(p_window_hours, 48)));
  v_bm_days INTEGER := GREATEST(91, LEAST(365, COALESCE(p_bookmark_dedup_days, 95)));
  v_wh_days INTEGER := GREATEST(30, LEAST(365, COALESCE(p_webhook_retention_days, 60)));
  v_cta_days INTEGER := GREATEST(30, LEAST(365, COALESCE(p_cta_retention_days, 90)));
  v_limit INTEGER := GREATEST(100, LEAST(20000, COALESCE(p_batch_limit, 5000)));
  v_max_batches INTEGER := GREATEST(1, LEAST(50, COALESCE(p_max_batches, 10)));
  v_max_seconds INTEGER := GREATEST(1, LEAST(20, COALESCE(p_max_seconds, 20)));

  v_deadline TIMESTAMPTZ := clock_timestamp() + make_interval(secs => v_max_seconds);
  v_win_cutoff TIMESTAMPTZ := now() - make_interval(hours => v_win_hours);
  v_bm_cutoff TIMESTAMPTZ := now() - make_interval(days => v_bm_days);
  v_wh_cutoff TIMESTAMPTZ := now() - make_interval(days => v_wh_days);
  v_cta_cutoff TIMESTAMPTZ := now() - make_interval(days => v_cta_days);

  v_has_windows BOOLEAN := (to_regclass('public.ad_8h_engagement_windows') IS NOT NULL);
  v_has_webhooks BOOLEAN := (to_regclass('public.webhook_events') IS NOT NULL);
  v_has_cta BOOLEAN := (
    to_regclass('public.ad_cta_clicks') IS NOT NULL
    AND to_regclass('public.addsactive') IS NOT NULL
  );

  v_win_done BOOLEAN := NOT v_has_windows;
  v_bm_done BOOLEAN := NOT v_has_windows;
  v_wh_done BOOLEAN := NOT v_has_webhooks;
  v_cta_done BOOLEAN := NOT v_has_cta;

  v_windows_deleted INTEGER := 0;
  v_bm_windows_deleted INTEGER := 0;
  v_webhooks_deleted INTEGER := 0;
  v_cta_deleted INTEGER := 0;
  v_step_deleted INTEGER := 0;
  v_batches_run INTEGER := 0;
  v_stopped_early BOOLEAN := FALSE;
  v_has_more BOOLEAN := FALSE;
  v_batch INTEGER;
BEGIN
  FOR v_batch IN 1..v_max_batches LOOP
    EXIT WHEN v_win_done AND v_bm_done AND v_wh_done AND v_cta_done;

    IF clock_timestamp() >= v_deadline THEN
      v_stopped_early := TRUE;
      EXIT;
    END IF;

    v_batches_run := v_batches_run + 1;

    -- 1a. Normal 8-hour engagement quota rows (safe past 48h; excludes bm:% dedup rows)
    IF NOT v_win_done THEN
      IF clock_timestamp() >= v_deadline THEN
        v_stopped_early := TRUE;
        EXIT;
      END IF;

      WITH victims AS (
        SELECT w.ctid
        FROM public.ad_8h_engagement_windows w
        WHERE w.window_started_at < v_win_cutoff
          AND w.channel NOT LIKE 'bm:%'
        ORDER BY w.window_started_at ASC
        LIMIT v_limit
        FOR UPDATE OF w SKIP LOCKED
      )
      DELETE FROM public.ad_8h_engagement_windows w
      USING victims v
      WHERE w.ctid = v.ctid;
      GET DIAGNOSTICS v_step_deleted = ROW_COUNT;
      v_windows_deleted := v_windows_deleted + v_step_deleted;
      IF v_step_deleted < v_limit THEN
        v_win_done := TRUE;
      END IF;
    END IF;

    -- 1b. Bookmark 90-day dedup fallback rows (bm:<channel>) pruned strictly past 95d
    IF NOT v_bm_done THEN
      IF clock_timestamp() >= v_deadline THEN
        v_stopped_early := TRUE;
        EXIT;
      END IF;

      WITH bm_victims AS (
        SELECT w.ctid
        FROM public.ad_8h_engagement_windows w
        WHERE w.window_started_at < v_bm_cutoff
          AND w.channel LIKE 'bm:%'
        ORDER BY w.window_started_at ASC
        LIMIT v_limit
        FOR UPDATE OF w SKIP LOCKED
      )
      DELETE FROM public.ad_8h_engagement_windows w
      USING bm_victims v
      WHERE w.ctid = v.ctid;
      GET DIAGNOSTICS v_step_deleted = ROW_COUNT;
      v_bm_windows_deleted := v_bm_windows_deleted + v_step_deleted;
      IF v_step_deleted < v_limit THEN
        v_bm_done := TRUE;
      END IF;
    END IF;

    -- 2. Processed webhook idempotency keys (default 60d retention)
    IF NOT v_wh_done THEN
      IF clock_timestamp() >= v_deadline THEN
        v_stopped_early := TRUE;
        EXIT;
      END IF;

      WITH victims AS (
        SELECT e.ctid
        FROM public.webhook_events e
        WHERE e.received_at < v_wh_cutoff
        ORDER BY e.received_at ASC
        LIMIT v_limit
        FOR UPDATE OF e SKIP LOCKED
      )
      DELETE FROM public.webhook_events e
      USING victims v
      WHERE e.ctid = v.ctid;
      GET DIAGNOSTICS v_step_deleted = ROW_COUNT;
      v_webhooks_deleted := v_webhooks_deleted + v_step_deleted;
      IF v_step_deleted < v_limit THEN
        v_wh_done := TRUE;
      END IF;
    END IF;

    -- 3. Completed-campaign CTA clicks past 90d (active campaigns in addsactive untouched)
    IF NOT v_cta_done THEN
      IF clock_timestamp() >= v_deadline THEN
        v_stopped_early := TRUE;
        EXIT;
      END IF;

      WITH victims AS (
        SELECT c.ctid
        FROM public.ad_cta_clicks c
        WHERE c.last_clicked_at < v_cta_cutoff
          AND NOT EXISTS (
            SELECT 1 FROM public.addsactive a WHERE a.id = c.ad_id
          )
        ORDER BY c.last_clicked_at ASC
        LIMIT v_limit
        FOR UPDATE OF c SKIP LOCKED
      )
      DELETE FROM public.ad_cta_clicks c
      USING victims v
      WHERE c.ctid = v.ctid;
      GET DIAGNOSTICS v_step_deleted = ROW_COUNT;
      v_cta_deleted := v_cta_deleted + v_step_deleted;
      IF v_step_deleted < v_limit THEN
        v_cta_done := TRUE;
      END IF;
    END IF;
  END LOOP;

  v_has_more := (NOT v_win_done) OR (NOT v_bm_done) OR (NOT v_wh_done) OR (NOT v_cta_done);

  RETURN jsonb_build_object(
    'success', true,
    'windowsDeleted', v_windows_deleted,
    'bookmarkWindowsDeleted', v_bm_windows_deleted,
    'webhooksDeleted', v_webhooks_deleted,
    'ctaClicksDeleted', v_cta_deleted,
    'batchesRun', v_batches_run,
    'batchLimit', v_limit,
    'maxBatches', v_max_batches,
    'stoppedEarly', v_stopped_early,
    'hasMore', v_has_more
  );
END;
$$;

REVOKE ALL ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Harden monthly partition provisioning helper:
--    - Allowlist payments, ledger_entries, webhook_events, ad_8h_engagement_windows,
--      ad_cta_clicks (and *_p shadow tables) plus ad_impressions/ad_impressions_p
--    - Strictly require pg_partitioned_table.partstrat = 'r' (RANGE partitioning)
--      so HASH-partitioned tables (ad_impressions) safely no-op.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_monthly_partitions(
  p_parent_table TEXT,
  p_months_behind INTEGER DEFAULT 0,
  p_months_ahead INTEGER DEFAULT 3
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '25s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_allowed TEXT[] := ARRAY[
    'payments', 'payments_p',
    'ledger_entries', 'ledger_entries_p',
    'ad_impressions', 'ad_impressions_p',
    'webhook_events', 'webhook_events_p',
    'ad_8h_engagement_windows', 'ad_8h_engagement_windows_p',
    'ad_cta_clicks', 'ad_cta_clicks_p'
  ];
  v_parent TEXT := lower(trim(COALESCE(p_parent_table, '')));
  v_relkind CHAR(1);
  v_partstrat CHAR(1);
  v_behind INTEGER := GREATEST(0, LEAST(12, COALESCE(p_months_behind, 0)));
  v_ahead INTEGER := GREATEST(1, LEAST(12, COALESCE(p_months_ahead, 3)));
  v_base_month TIMESTAMP := date_trunc('month', now() AT TIME ZONE 'UTC');
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  IF NOT (v_parent = ANY(v_allowed)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'table_not_allowlisted');
  END IF;

  SELECT c.relkind, pt.partstrat
  INTO v_relkind, v_partstrat
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
  WHERE n.nspname = 'public' AND c.relname = v_parent;

  IF v_relkind IS DISTINCT FROM 'p' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'not_partitioned');
  END IF;

  IF v_partstrat IS DISTINCT FROM 'r' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'not_range_partitioned');
  END IF;

  FOR v_i IN (-v_behind)..v_ahead LOOP
    -- Perform month arithmetic on timezone-naive UTC TIMESTAMP so session DST rules
    -- never shift partition bounds by +/-1 hour.
    v_start := (v_base_month + make_interval(months => v_i)) AT TIME ZONE 'UTC';
    v_end := (v_base_month + make_interval(months => v_i + 1)) AT TIME ZONE 'UTC';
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

REVOKE ALL ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Upgrade public.run_database_cleanup_cron():
--    Preserves ALL steps from 20261213210000 and replaces the unbatched
--    UPDATE public.users SET suspended_until = NULL with a bounded
--    FOR UPDATE SKIP LOCKED loop (2,000/batch x up to 10 batches, 8s cap).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '25s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_expired_ads INT := 0;
  v_expired_news INT := 0;
  v_expired_active_news INT := 0;
  v_completed_ads INT := 0;
  v_tickets INT := 0;
  v_cooldowns INT := 0;
  v_cooldowns_batch_size CONSTANT INT := 2000;
  v_cooldowns_max_batches CONSTANT INT := 10;
  v_cooldowns_deadline TIMESTAMPTZ := clock_timestamp() + INTERVAL '8 seconds';
  v_cooldowns_batch_count INT := 0;
  v_cooldowns_has_more BOOLEAN := FALSE;
  v_cooldowns_stopped_early BOOLEAN := FALSE;
  v_cooldowns_batch INT;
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
  -- Restore timeouts: delete_expired_news() sets LOCAL 5000ms/1500ms without function-level SET
  SET LOCAL statement_timeout = '25s';
  SET LOCAL lock_timeout = '2s';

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

  -- 5. Purge resolved help tickets & lift expired temporary suspensions (bounded, SKIP LOCKED)
  v_tickets := public.delete_resolved_help_tickets();
  -- Restore timeouts: delete_resolved_help_tickets() sets LOCAL 5000ms/1500ms without function-level SET
  SET LOCAL statement_timeout = '25s';
  SET LOCAL lock_timeout = '2s';

  FOR v_cooldowns_batch IN 1..v_cooldowns_max_batches LOOP
    IF clock_timestamp() >= v_cooldowns_deadline THEN
      v_cooldowns_stopped_early := TRUE;
      v_cooldowns_has_more := TRUE;
      EXIT;
    END IF;

    WITH expired_users AS (
      SELECT u_sel.id
      FROM public.users u_sel
      WHERE u_sel.suspended_until IS NOT NULL
        AND u_sel.suspended_until < NOW()
      ORDER BY u_sel.suspended_until ASC, u_sel.id ASC
      LIMIT v_cooldowns_batch_size
      FOR UPDATE OF u_sel SKIP LOCKED
    )
    UPDATE public.users u
    SET suspended_until = NULL
    FROM expired_users eu
    WHERE u.id = eu.id;
    GET DIAGNOSTICS v_cooldowns_batch_count = ROW_COUNT;
    v_cooldowns := v_cooldowns + v_cooldowns_batch_count;

    IF v_cooldowns_batch_count < v_cooldowns_batch_size THEN
      v_cooldowns_has_more := FALSE;
      EXIT;
    END IF;

    v_cooldowns_has_more := TRUE;
  END LOOP;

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
    'cooldowns_has_more', v_cooldowns_has_more,
    'cooldowns_stopped_early', v_cooldowns_stopped_early,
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

-- ------------------------------------------------------------------------------
-- 4. Register staggered high-throughput pg_cron job for ephemeral TTL pruning
--    Runs every 15m at minutes 7, 22, 37, 52 (staggered away from minute 0/30
--    jobs). Throughput: 96 runs/day x 50,000 rows = 4,800,000 rows/stream/day.
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    PERFORM cron.unschedule('prune-ephemeral-operational-tables')
    WHERE EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'prune-ephemeral-operational-tables'
    );

    PERFORM cron.schedule(
      'prune-ephemeral-operational-tables',
      '7,22,37,52 * * * *',
      'SELECT public.prune_ephemeral_operational_tables_batch(48, 95, 60, 90, 5000, 10, 20);'
    );
  END IF;
END $$;

COMMIT;
