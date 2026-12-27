-- ==============================================================================
-- Migration: 20261227010000_exclude_forfeited_resolution_from_inflows.sql
-- Purpose:
--   Accounting policy decision: exclude internal reclassification type
--   'forfeited_balance_resolution' from `total_inflows` in
--   `public.refresh_admin_master_statement_rollup()`, and reset the rollup
--   cursor so the next refresh cleanly rebuilds `admin_master_statement_rollup`.
--
-- Forward-only, idempotent. Safe to re-run.
-- ==============================================================================

BEGIN;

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
        'admin_adjustment',
        'forfeited_balance_resolution'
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

-- Reset checkpoint cursor so the next refresh rebuilds total_inflows without
-- any historical forfeited_balance_resolution rows (guarded if column exists).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'admin_master_statement_rollup'
      AND column_name = 'cursor_created_at'
  ) THEN
    UPDATE public.admin_master_statement_rollup
    SET cursor_created_at = NULL,
        cursor_id = NULL,
        updated_at = NOW()
    WHERE id = 1;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
