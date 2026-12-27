-- ==============================================================================
-- Migration: 20261225130000_schedule_uuid_backfill_cron_rec20.sql
-- Purpose (Recommendation #20 / P2 #5 — Part 1):
--   Safely schedule the Rec #30 UUID backfill RPC
--   (`public.backfill_hot_table_user_ids_batch(TEXT, INT, INT, TEXT)`) via
--   `pg_cron` so any remaining NULL `user_id` rows drain continuously at low
--   WAL/lock overhead without manual operator polling.
--
-- Exact verified signature (from 20261223210000):
--   public.backfill_hot_table_user_ids_batch(
--     p_table_name TEXT,
--     p_batch_size INT DEFAULT 2000,
--     p_max_batches INT DEFAULT 10,
--     p_last_cursor TEXT DEFAULT NULL
--   ) RETURNS JSONB
--
-- Safety & Idempotency Guarantees:
--   - Guarded by `pg_extension (extname = 'pg_cron')` AND `pg_namespace (nspname = 'cron')`.
--   - Unschedules any existing `'backfill-hot-table-user-ids'` job before rescheduling.
--   - Staggered schedule `'3,13,23,33,43,53 * * * *'` (every 10m; avoids minute 0/30
--     jobs AND Rec #29's `'7,22,37,52 * * * *'` ephemeral pruning schedule).
--   - Small conservative defaults (`p_batch_size = 1000`, `p_max_batches = 2` -> max
--     2,000 rows/table/run, 20s overall wall-clock deadline) to avoid WAL or lock spikes.
--   - Persists a per-table resumable keyset cursor (`public.uuid_backfill_cron_cursors`)
--     so tables with >= batch_size * max_batches orphan rows at the head of the
--     index NEVER starve resolvable rows behind them (wraps to NULL when has_more = false).
--   - Skips any table that does not exist, lacks `user_id`, already has `user_id`
--     set to `NOT NULL` (Phase 4), or has zero pending `user_id IS NULL AND
--     user_email IS NOT NULL` rows (using exact Phase 1 partial-index predicates).
--   - Catches `lock_not_available` (55P03) per-table so a brief lock spike on one
--     hot table never blocks the remaining 6 tables during a tick.
--   - Self-terminating: once all 7 allowlisted tables report 0 remaining pending
--     NULL `user_id` rows, the wrapper becomes an instant no-op AND automatically
--     unschedules `'backfill-hot-table-user-ids'` from `pg_cron`.
--   - Note: If Phase 4 index cleanup (`20261225040000`) has already run, tables
--     promoted to `NOT NULL` skip before any `EXISTS` check.
--   - Strictly service_role-only (`REVOKE ALL ... FROM PUBLIC, anon, authenticated`).
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.uuid_backfill_cron_cursors (
  table_name TEXT PRIMARY KEY,
  last_cursor TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.uuid_backfill_cron_cursors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.uuid_backfill_cron_cursors FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.uuid_backfill_cron_cursors TO service_role;

CREATE OR REPLACE FUNCTION public.run_scheduled_user_id_backfill_cron(
  p_batch_size INT DEFAULT 1000,
  p_max_batches INT DEFAULT 2,
  p_max_seconds INT DEFAULT 20
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '55s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_tables TEXT[] := ARRAY[
    'ad_impressions',
    'payments',
    'addsactive',
    'ad_bookmarks',
    'ad_cta_clicks',
    'ad_8h_engagement_windows',
    'notifications'
  ];
  v_tbl TEXT;
  v_reg REGCLASS;
  v_is_not_null BOOLEAN;
  v_has_pending BOOLEAN;
  v_any_pending BOOLEAN := FALSE;
  v_last_cursor TEXT;
  v_next_cursor TEXT;
  v_has_more BOOLEAN;
  v_batch_size INT := LEAST(GREATEST(COALESCE(p_batch_size, 1000), 100), 5000);
  v_max_batches INT := LEAST(GREATEST(COALESCE(p_max_batches, 2), 1), 10);
  v_max_seconds INT := LEAST(GREATEST(COALESCE(p_max_seconds, 20), 1), 40);
  v_deadline TIMESTAMPTZ := clock_timestamp() + make_interval(secs => v_max_seconds);
  v_stopped_early BOOLEAN := FALSE;
  v_unscheduled BOOLEAN := FALSE;
  v_total_updated INT := 0;
  v_total_scanned INT := 0;
  v_res JSONB;
  v_results JSONB := '{}'::JSONB;
BEGIN
  IF to_regprocedure('public.backfill_hot_table_user_ids_batch(text,integer,integer,text)') IS NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'skipped', true,
      'reason', 'backfill_rpc_missing',
      'anyPending', false,
      'unscheduled', false
    );
  END IF;

  FOREACH v_tbl IN ARRAY v_tables LOOP
    v_reg := to_regclass('public.' || v_tbl);
    IF v_reg IS NULL THEN
      CONTINUE;
    END IF;

    SELECT a.attnotnull
      INTO v_is_not_null
      FROM pg_attribute a
     WHERE a.attrelid = v_reg
       AND a.attname = 'user_id'
       AND a.attnum > 0
       AND NOT a.attisdropped;

    -- Skip tables lacking user_id or already promoted to NOT NULL in Phase 4.
    IF v_is_not_null IS NULL OR v_is_not_null THEN
      DELETE FROM public.uuid_backfill_cron_cursors WHERE table_name = v_tbl;
      CONTINUE;
    END IF;

    -- Exact predicate match with 20261223220000 partial backfill indexes.
    IF v_tbl = 'ad_impressions' THEN
      SELECT EXISTS (
        SELECT 1
          FROM public.ad_impressions t
         WHERE t.user_id IS NULL
           AND t.user_email IS NOT NULL
           AND t.ad_id IS NOT NULL
      ) INTO v_has_pending;
    ELSE
      EXECUTE format(
        'SELECT EXISTS (SELECT 1 FROM public.%I t WHERE t.user_id IS NULL AND t.user_email IS NOT NULL)',
        v_tbl
      ) INTO v_has_pending;
    END IF;

    IF NOT v_has_pending THEN
      DELETE FROM public.uuid_backfill_cron_cursors WHERE table_name = v_tbl;
      CONTINUE;
    END IF;

    v_any_pending := TRUE;

    IF clock_timestamp() >= v_deadline THEN
      v_stopped_early := TRUE;
      v_results := v_results || jsonb_build_object(
        v_tbl,
        jsonb_build_object('skipped', true, 'reason', 'deadline_reached')
      );
      CONTINUE;
    END IF;

    v_last_cursor := NULL;
    SELECT c.last_cursor
      INTO v_last_cursor
      FROM public.uuid_backfill_cron_cursors c
     WHERE c.table_name = v_tbl;

    BEGIN
      v_res := public.backfill_hot_table_user_ids_batch(
        v_tbl,
        v_batch_size,
        v_max_batches,
        v_last_cursor
      );
    EXCEPTION
      WHEN lock_not_available THEN
        v_results := v_results || jsonb_build_object(
          v_tbl,
          jsonb_build_object('skipped', true, 'reason', 'lock_timeout')
        );
        CONTINUE;
    END;

    v_has_more := COALESCE((v_res->>'has_more')::BOOLEAN, FALSE);
    v_next_cursor := CASE WHEN v_has_more THEN NULLIF(v_res->>'next_cursor', '') ELSE NULL END;

    INSERT INTO public.uuid_backfill_cron_cursors (table_name, last_cursor, updated_at)
    VALUES (v_tbl, v_next_cursor, NOW())
    ON CONFLICT (table_name) DO UPDATE
      SET last_cursor = EXCLUDED.last_cursor,
          updated_at = EXCLUDED.updated_at;

    v_total_updated := v_total_updated + COALESCE((v_res->>'updated')::INT, 0);
    v_total_scanned := v_total_scanned + COALESCE((v_res->>'scanned')::INT, 0);
    v_results := v_results || jsonb_build_object(v_tbl, v_res);
  END LOOP;

  -- Self-terminate once all allowlisted tables have zero remaining NULL user_id rows.
  IF NOT v_any_pending THEN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
       AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron')
       AND EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'backfill-hot-table-user-ids') THEN
      PERFORM cron.unschedule('backfill-hot-table-user-ids');
      v_unscheduled := TRUE;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'anyPending', v_any_pending,
    'totalUpdated', v_total_updated,
    'totalScanned', v_total_scanned,
    'stoppedEarly', v_stopped_early,
    'unscheduled', v_unscheduled,
    'batchSize', v_batch_size,
    'maxBatches', v_max_batches,
    'tables', v_results,
    'executedAt', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.run_scheduled_user_id_backfill_cron(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_scheduled_user_id_backfill_cron(INT, INT, INT) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    PERFORM cron.unschedule('backfill-hot-table-user-ids')
    WHERE EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'backfill-hot-table-user-ids'
    );

    PERFORM cron.schedule(
      'backfill-hot-table-user-ids',
      '3,13,23,33,43,53 * * * *',
      'SELECT public.run_scheduled_user_id_backfill_cron(1000, 2, 20);'
    );
  END IF;
END $$;

COMMIT;
