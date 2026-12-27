-- ============================================================================
-- Migration: 20261223080000_fix_ledger_reconciliation_cron_and_metrics.sql
-- Purpose:
--   Recommendation #4: Fix `run_ledger_reconciliation_cron()` timeout and
--   false-positive global circuit-breaker auto-pause (and harden
--   `get_admin_reconciliation_metrics()` which runs on every P2P transfer via
--   `discrepancyAuditor.ts` and on `/api/cron/reconcile-ledger`).
--
--   Root causes fixed:
--     1. Removed unbounded full-table `SELECT SUM(GREATEST(balance, 0)) FROM
--        public.users` (and full-table `payments` / `platform_fee_ledger` /
--        `forfeited_balances` scans inside `get_admin_reconciliation_metrics`)
--        from inside `SET LOCAL statement_timeout = '10s'`. Reads O(1) snapshot
--        from `public.platform_stats_rollup WHERE id = 1` when available.
--     2. Increased incremental checkpoint settlement lag from 5s to 120s
--        (strictly >= 60s) with strict upper bound `created_at < v_cutoff_ts`
--        so in-flight transfers cannot miss the window or create false partial
--        variances that auto-pause all platform transfers and withdrawals.
--     3. Added composite cursor tie-breaking `(created_at, id)` via
--        `last_reconciled_id` and `in_progress_timestamp` on
--        `public.ledger_reconciliation_checkpoints`, plus bounded batches
--        (`LIMIT 10000`) aligned to complete timestamps so atomic
--        `(transfer_sent, transfer_received)` pairs sharing identical
--        `created_at` are never split, dropped, or double-counted.
--     4. Handles empty windows (`no_settled_window` / 0-row gaps) and lock
--        contention (`lock_busy`) cleanly without false pauses or errors.
--     5. Keeps the exact 0-arg `run_ledger_reconciliation_cron()` signature so
--        the existing `db-ledger-reconcile-daily` pg_cron job stays unambiguous.
--
--   Known `ledger_entries` schema conflict (NOT modified here; documented):
--     - `006_forfeited_balance_resolution.sql` (and archive) define
--       `public.ledger_entries` with `(sender_email, recipient_email, ...)`.
--     - `007`, `008`, and `20261221030000` insert `(account_id,
--       counterparty_account_id, entry_type, amount_kobo, reference)` when
--       `public.ledger_accounts` exists (no `CREATE TABLE` in migrations).
--     - `supabase/functions/user-action/deactivation.ts` references
--       `user_email` on `ledger_entries` (absent in both schemas).
--     - Reconciliation intentionally uses authoritative `public.payments`
--       (`transfer_sent` / `transfer_received`, `status = 'success'`).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1. Extend incremental checkpoint table with composite cursor & batch state
CREATE TABLE IF NOT EXISTS public.ledger_reconciliation_checkpoints (
    id INT PRIMARY KEY DEFAULT 1,
    last_reconciled_at TIMESTAMPTZ,
    cumulative_sent NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    cumulative_received NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.ledger_reconciliation_checkpoints
    ADD COLUMN IF NOT EXISTS last_reconciled_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
    ADD COLUMN IF NOT EXISTS cumulative_rows BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS in_progress_timestamp TIMESTAMPTZ;

ALTER TABLE public.ledger_reconciliation_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ledger_reconciliation_checkpoints FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ledger_reconciliation_checkpoints TO service_role;

-- 2. Hardened `get_admin_reconciliation_metrics()` (incremental, >=60s lag, zero full-table scans)
CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
    v_settlement_lag CONSTANT INTERVAL := INTERVAL '120 seconds';
    v_batch_size CONSTANT INT := 10000;

    v_last_ts TIMESTAMPTZ;
    v_last_id UUID := v_nil_uuid;
    v_in_progress_ts TIMESTAMPTZ;
    v_cum_sent NUMERIC(18,2) := 0.00;
    v_cum_received NUMERIC(18,2) := 0.00;
    v_cum_rows BIGINT := 0;

    v_cutoff_ts TIMESTAMPTZ := NOW() - v_settlement_lag;
    v_window_end TIMESTAMPTZ;
    v_rows_fetched INT := 0;
    v_edge_ts TIMESTAMPTZ;
    v_has_earlier_rows BOOLEAN := FALSE;
    v_partial_ts_batch BOOLEAN := FALSE;
    v_pending_truncated BOOLEAN := FALSE;
    v_reconciliation_in_progress BOOLEAN := FALSE;

    v_pending_sent NUMERIC(18,2) := 0.00;
    v_pending_received NUMERIC(18,2) := 0.00;
    v_total_sent NUMERIC(18,2) := 0.00;
    v_total_received NUMERIC(18,2) := 0.00;
    v_raw_transfer_variance NUMERIC(18,2) := 0.00;
    v_transfer_variance NUMERIC(18,2) := 0.00;

    v_total_wallets NUMERIC(18,2) := NULL;
    v_wallets_source TEXT := 'unavailable';
    v_wallets_updated_at TIMESTAMPTZ := NULL;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF to_regclass('public.ledger_reconciliation_checkpoints') IS NOT NULL THEN
        SELECT
            last_reconciled_at,
            COALESCE(last_reconciled_id, v_nil_uuid),
            in_progress_timestamp,
            COALESCE(cumulative_sent, 0.00),
            COALESCE(cumulative_received, 0.00),
            COALESCE(cumulative_rows, 0)
        INTO
            v_last_ts,
            v_last_id,
            v_in_progress_ts,
            v_cum_sent,
            v_cum_received,
            v_cum_rows
        FROM public.ledger_reconciliation_checkpoints
        WHERE id = 1;
    END IF;

    -- PL/pgSQL overwrites DEFAULT initializers with NULL when SELECT ... INTO finds 0 rows.
    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');
    v_last_id := COALESCE(v_last_id, v_nil_uuid);
    v_cum_sent := COALESCE(v_cum_sent, 0.00);
    v_cum_received := COALESCE(v_cum_received, 0.00);
    v_cum_rows := COALESCE(v_cum_rows, 0);

    -- Guard against manual checkpoint reset or partial update leaving cursor columns inconsistent.
    -- Without clearing v_last_id when v_in_progress_ts IS NULL, reconciliation_in_progress stays true forever.
    IF v_in_progress_ts IS NULL OR v_in_progress_ts <> v_last_ts THEN
        v_in_progress_ts := NULL;
        v_last_id := v_nil_uuid;
    END IF;

    v_window_end := v_cutoff_ts;

    -- Bounded incremental preview strictly before v_cutoff_ts (>= 60s settlement lag)
    IF v_cutoff_ts > v_last_ts THEN
        WITH raw_batch AS (
            SELECT id, created_at, type, amount
            FROM public.payments
            WHERE status = 'success'
              AND type IN ('transfer_sent', 'transfer_received')
              AND (created_at, id) > (v_last_ts, v_last_id)
              AND created_at < v_cutoff_ts
            ORDER BY created_at ASC, id ASC
            LIMIT v_batch_size
        ),
        batch_stats AS (
            SELECT
                COUNT(*)::INT AS row_count,
                MAX(created_at) AS max_ts,
                COALESCE(MIN(created_at) < MAX(created_at), FALSE) AS has_earlier
            FROM raw_batch
        ),
        safe_batch AS (
            SELECT rb.id, rb.created_at, rb.type, rb.amount
            FROM raw_batch rb
            CROSS JOIN batch_stats bs
            WHERE bs.row_count < v_batch_size
               OR NOT COALESCE(bs.has_earlier, FALSE)
               OR rb.created_at < bs.max_ts
        )
        SELECT
            bs.row_count,
            bs.max_ts,
            COALESCE(bs.has_earlier, FALSE),
            COALESCE(SUM(CASE WHEN sb.type = 'transfer_sent' THEN sb.amount ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN sb.type = 'transfer_received' THEN sb.amount ELSE 0 END), 0)
        INTO
            v_rows_fetched,
            v_edge_ts,
            v_has_earlier_rows,
            v_pending_sent,
            v_pending_received
        FROM batch_stats bs
        LEFT JOIN safe_batch sb ON TRUE
        GROUP BY bs.row_count, bs.max_ts, bs.has_earlier;

        IF v_rows_fetched = v_batch_size THEN
            v_pending_truncated := TRUE;
            IF v_has_earlier_rows THEN
                v_window_end := v_edge_ts;
            ELSE
                v_partial_ts_batch := TRUE;
                v_window_end := v_edge_ts;
            END IF;
        END IF;
    END IF;

    v_total_sent := ROUND(COALESCE(v_cum_sent, 0) + COALESCE(v_pending_sent, 0), 2);
    v_total_received := ROUND(COALESCE(v_cum_received, 0) + COALESCE(v_pending_received, 0), 2);
    v_raw_transfer_variance := ABS(v_total_sent - v_total_received);

    -- If a single identical timestamp spans multiple batches, suppress partial-slice variance
    -- so live callers (discrepancyAuditor / reconcile-ledger) cannot falsely trip circuit breakers.
    v_reconciliation_in_progress := (
        v_in_progress_ts IS NOT NULL
        OR v_last_id <> v_nil_uuid
        OR v_partial_ts_batch
    );
    v_transfer_variance := CASE
        WHEN v_reconciliation_in_progress THEN 0.00
        ELSE v_raw_transfer_variance
    END;

    -- O(1) wallet rollup lookup (NEVER scans public.users inside a 10s timeout)
    IF to_regclass('public.platform_stats_rollup') IS NOT NULL THEN
        SELECT total_balance, updated_at
        INTO v_total_wallets, v_wallets_updated_at
        FROM public.platform_stats_rollup
        WHERE id = 1;

        IF FOUND AND v_total_wallets IS NOT NULL THEN
            v_wallets_source := 'platform_stats_rollup';
        ELSE
            v_total_wallets := NULL;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'total_sent_naira', v_total_sent,
        'total_received_naira', v_total_received,
        'variance_naira', v_transfer_variance,
        'transfer_variance_naira', v_transfer_variance,
        'raw_transfer_variance_naira', v_raw_transfer_variance,
        'reconciliation_in_progress', v_reconciliation_in_progress,
        'pending_window_truncated', v_pending_truncated,
        'settlement_lag_seconds', EXTRACT(EPOCH FROM v_settlement_lag)::INT,
        'total_user_wallets_naira', v_total_wallets,
        'wallet_total_source', v_wallets_source,
        'wallet_rollup_updated_at', v_wallets_updated_at,
        'total_pending_shards_naira', NULL,
        'wallet_conservation_variance_naira', NULL,
        'conservation_variance_naira', NULL,
        'conservation_status', 'DEFERRED',
        'status', CASE WHEN v_transfer_variance = 0 THEN 'HEALTHY' ELSE 'FLAGGED' END,
        'checkpoint_at', v_last_ts,
        'checkpoint_id', v_last_id,
        'cumulative_rows', v_cum_rows,
        'window_end', v_window_end
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'status', 'DEGRADED',
            'error', 'lock_busy',
            'reconciliation_in_progress', true,
            'variance_naira', 0.00,
            'settlement_lag_seconds', EXTRACT(EPOCH FROM v_settlement_lag)::INT
        );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_reconciliation_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_reconciliation_metrics() TO service_role;

-- 3. Hardened `run_ledger_reconciliation_cron()` (exact 0-arg signature for pg_cron compatibility)
CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
    v_settlement_lag CONSTANT INTERVAL := INTERVAL '120 seconds';
    v_batch_size CONSTANT INT := 10000;

    v_last_ts TIMESTAMPTZ;
    v_last_id UUID := v_nil_uuid;
    v_in_progress_ts TIMESTAMPTZ;
    v_cum_sent NUMERIC(18,2) := 0.00;
    v_cum_received NUMERIC(18,2) := 0.00;
    v_cum_rows BIGINT := 0;

    v_cutoff_ts TIMESTAMPTZ := NOW() - v_settlement_lag;
    v_next_ts TIMESTAMPTZ;
    v_next_id UUID := v_nil_uuid;
    v_next_in_progress_ts TIMESTAMPTZ := NULL;

    v_rows_fetched INT := 0;
    v_rows_processed INT := 0;
    v_edge_ts TIMESTAMPTZ;
    v_has_earlier_rows BOOLEAN := FALSE;
    v_partial_ts_batch BOOLEAN := FALSE;
    v_started_mid_ts BOOLEAN := FALSE;
    v_has_more BOOLEAN := FALSE;

    v_delta_sent NUMERIC(18,2) := 0.00;
    v_delta_received NUMERIC(18,2) := 0.00;
    v_total_sent NUMERIC(18,2) := 0.00;
    v_total_received NUMERIC(18,2) := 0.00;
    v_next_cum_rows BIGINT := 0;
    v_delta_variance NUMERIC(18,2) := 0.00;
    v_cum_variance NUMERIC(18,2) := 0.00;
    v_effective_variance NUMERIC(18,2) := 0.00;

    v_total_wallets NUMERIC(18,2) := NULL;
    v_wallets_source TEXT := 'unavailable';
    v_wallets_updated_at TIMESTAMPTZ := NULL;
    v_wallets_label TEXT := 'unavailable (rollup pending)';

    v_status TEXT := 'HEALTHY';
    v_circuit_breaker_tripped BOOLEAN := FALSE;
    v_cursor_reset_needed BOOLEAN := FALSE;
    v_notes TEXT;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    INSERT INTO public.ledger_reconciliation_checkpoints (
        id,
        last_reconciled_at,
        last_reconciled_id,
        cumulative_sent,
        cumulative_received,
        cumulative_rows,
        in_progress_timestamp
    )
    VALUES (1, NOW() - INTERVAL '7 days', v_nil_uuid, 0.00, 0.00, 0, NULL)
    ON CONFLICT (id) DO NOTHING;

    SELECT
        last_reconciled_at,
        COALESCE(last_reconciled_id, v_nil_uuid),
        in_progress_timestamp,
        COALESCE(cumulative_sent, 0.00),
        COALESCE(cumulative_received, 0.00),
        COALESCE(cumulative_rows, 0)
    INTO
        v_last_ts,
        v_last_id,
        v_in_progress_ts,
        v_cum_sent,
        v_cum_received,
        v_cum_rows
    FROM public.ledger_reconciliation_checkpoints
    WHERE id = 1
    FOR UPDATE;

    -- PL/pgSQL overwrites DEFAULT initializers with NULL when SELECT ... INTO finds 0 rows.
    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');
    v_last_id := COALESCE(v_last_id, v_nil_uuid);
    v_cum_sent := COALESCE(v_cum_sent, 0.00);
    v_cum_received := COALESCE(v_cum_received, 0.00);
    v_cum_rows := COALESCE(v_cum_rows, 0);

    -- Guard against manual checkpoint reset or partial update leaving cursor columns inconsistent.
    -- Without clearing v_last_id when v_in_progress_ts IS NULL, reconciliation_in_progress stays true forever.
    IF v_in_progress_ts IS NULL OR v_in_progress_ts <> v_last_ts THEN
        v_cursor_reset_needed := (v_in_progress_ts IS NOT NULL OR v_last_id <> v_nil_uuid);
        v_in_progress_ts := NULL;
        v_last_id := v_nil_uuid;
    END IF;

    -- O(1) wallet rollup lookup (replaces full-table SUM(GREATEST(balance, 0)) FROM public.users)
    IF to_regclass('public.platform_stats_rollup') IS NOT NULL THEN
        SELECT total_balance, updated_at
        INTO v_total_wallets, v_wallets_updated_at
        FROM public.platform_stats_rollup
        WHERE id = 1;

        IF FOUND AND v_total_wallets IS NOT NULL THEN
            v_wallets_source := 'platform_stats_rollup';
            v_wallets_label := v_total_wallets::TEXT;
        ELSE
            v_total_wallets := NULL;
        END IF;
    END IF;

    -- No settled window available yet (all recent writes are inside the >=60s settlement lag)
    IF v_last_ts >= v_cutoff_ts THEN
        IF v_cursor_reset_needed THEN
            UPDATE public.ledger_reconciliation_checkpoints
            SET
                last_reconciled_id = v_nil_uuid,
                in_progress_timestamp = NULL,
                updated_at = NOW()
            WHERE id = 1;
        END IF;

        v_cum_variance := ABS(v_cum_sent - v_cum_received);
        RETURN jsonb_build_object(
            'success', true,
            'skipped', true,
            'reason', 'no_settled_window',
            'status', CASE WHEN v_cum_variance = 0 THEN 'HEALTHY' ELSE 'FLAGGED' END,
            'circuit_breaker_tripped', false,
            'settlement_lag_seconds', EXTRACT(EPOCH FROM v_settlement_lag)::INT,
            'window_start', v_last_ts,
            'window_end', v_cutoff_ts,
            'cursor_id', v_last_id,
            'rows_processed', 0,
            'has_more', false,
            'partial_timestamp_batch', false,
            'window_sent', 0.00,
            'window_received', 0.00,
            'total_sent', v_cum_sent,
            'total_received', v_cum_received,
            'cumulative_rows', v_cum_rows,
            'total_user_wallets_naira', v_total_wallets,
            'wallet_total_source', v_wallets_source,
            'wallet_rollup_updated_at', v_wallets_updated_at,
            'variance', v_cum_variance
        );
    END IF;

    v_started_mid_ts := (v_in_progress_ts IS NOT NULL OR v_last_id <> v_nil_uuid);

    -- Bounded incremental scan strictly before v_cutoff_ts (>= 60s settlement lag).
    -- Composite cursor (created_at, id) > (v_last_ts, v_last_id) prevents dropped rows
    -- and double-counting on identical created_at timestamps.
    WITH raw_batch AS (
        SELECT id, created_at, type, amount
        FROM public.payments
        WHERE status = 'success'
          AND type IN ('transfer_sent', 'transfer_received')
          AND (created_at, id) > (v_last_ts, v_last_id)
          AND created_at < v_cutoff_ts
        ORDER BY created_at ASC, id ASC
        LIMIT v_batch_size
    ),
    batch_stats AS (
        SELECT
            COUNT(*)::INT AS row_count,
            MAX(created_at) AS max_ts,
            COALESCE(MIN(created_at) < MAX(created_at), FALSE) AS has_earlier
        FROM raw_batch
    ),
    -- Timestamp-aligned boundary trim: if the batch hit v_batch_size across multiple timestamps,
    -- defer the edge timestamp so (transfer_sent, transfer_received) pairs are never split.
    safe_batch AS (
        SELECT rb.id, rb.created_at, rb.type, rb.amount
        FROM raw_batch rb
        CROSS JOIN batch_stats bs
        WHERE bs.row_count < v_batch_size
           OR NOT COALESCE(bs.has_earlier, FALSE)
           OR rb.created_at < bs.max_ts
    )
    SELECT
        bs.row_count,
        bs.max_ts,
        COALESCE(bs.has_earlier, FALSE),
        COUNT(sb.id)::INT,
        COALESCE(SUM(CASE WHEN sb.type = 'transfer_sent' THEN sb.amount ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN sb.type = 'transfer_received' THEN sb.amount ELSE 0 END), 0),
        (ARRAY_AGG(sb.id ORDER BY sb.created_at DESC, sb.id DESC))[1]
    INTO
        v_rows_fetched,
        v_edge_ts,
        v_has_earlier_rows,
        v_rows_processed,
        v_delta_sent,
        v_delta_received,
        v_next_id
    FROM batch_stats bs
    LEFT JOIN safe_batch sb ON TRUE
    GROUP BY bs.row_count, bs.max_ts, bs.has_earlier;

    -- Determine next checkpoint cursor cleanly across all 4 boundary cases
    IF v_rows_fetched < v_batch_size THEN
        -- Caught up completely to v_cutoff_ts (including 0-row empty gaps)
        v_next_ts := v_cutoff_ts;
        v_next_id := v_nil_uuid;
        v_next_in_progress_ts := NULL;
        v_has_more := FALSE;
        v_partial_ts_batch := FALSE;
    ELSIF v_has_earlier_rows THEN
        -- Hit batch limit across multiple timestamps; excluded v_edge_ts so next run processes all of v_edge_ts
        v_next_ts := v_edge_ts;
        v_next_id := v_nil_uuid;
        v_next_in_progress_ts := NULL;
        v_has_more := TRUE;
        v_partial_ts_batch := FALSE;
    ELSE
        -- Entire batch shared a single identical created_at; resume by composite (created_at, id)
        v_next_ts := v_edge_ts;
        v_next_id := COALESCE(v_next_id, v_nil_uuid);
        v_next_in_progress_ts := v_edge_ts;
        v_has_more := TRUE;
        v_partial_ts_batch := TRUE;
    END IF;

    v_total_sent := ROUND(COALESCE(v_cum_sent, 0) + COALESCE(v_delta_sent, 0), 2);
    v_total_received := ROUND(COALESCE(v_cum_received, 0) + COALESCE(v_delta_received, 0), 2);
    v_next_cum_rows := v_cum_rows + v_rows_processed;
    v_delta_variance := ABS(v_delta_sent - v_delta_received);
    v_cum_variance := ABS(v_total_sent - v_total_received);

    UPDATE public.ledger_reconciliation_checkpoints
    SET
        last_reconciled_at = v_next_ts,
        last_reconciled_id = v_next_id,
        in_progress_timestamp = v_next_in_progress_ts,
        cumulative_sent = v_total_sent,
        cumulative_received = v_total_received,
        cumulative_rows = v_next_cum_rows,
        updated_at = NOW()
    WHERE id = 1;

    -- Variance verdict:
    --   - Partial single-timestamp slice: defer verdict until remaining rows at that timestamp finish.
    --   - Finalizing a previously split timestamp: evaluate cumulative variance only (delta holds tail only).
    --   - Normal complete-timestamp window: evaluate both delta and cumulative variance.
    IF v_partial_ts_batch THEN
        v_effective_variance := 0.00;
        v_status := 'HEALTHY';
        v_notes := 'Partial timestamp batch processed (' || v_rows_processed || ' rows at ' || v_edge_ts ||
                   ', cursor_id: ' || v_next_id || '). Awaiting remaining rows before variance verdict. ' ||
                   'Total Wallets (' || v_wallets_source || '): ' || v_wallets_label || '.';
    ELSE
        IF v_started_mid_ts THEN
            v_effective_variance := v_cum_variance;
        ELSE
            v_effective_variance := GREATEST(v_delta_variance, v_cum_variance);
        END IF;

        IF v_effective_variance > 0 THEN
            v_status := 'FLAGGED';
            v_notes := 'Windowed audit discrepancy. Window Sent: ' || v_delta_sent ||
                       ', Received: ' || v_delta_received ||
                       ', Cumulative Sent: ' || v_total_sent ||
                       ', Cumulative Received: ' || v_total_received ||
                       ', Rows: ' || v_rows_processed ||
                       ', Total Wallets (' || v_wallets_source || '): ' || v_wallets_label ||
                       '. Circuit breaker tripped.';

            -- Durably trip global circuit breaker in Postgres (effective even during Redis outages)
            IF to_regclass('public.system_controls') IS NOT NULL THEN
                INSERT INTO public.system_controls (
                    id,
                    transfers_paused,
                    withdrawals_paused,
                    updated_by,
                    reason,
                    updated_at
                )
                VALUES (
                    'primary',
                    TRUE,
                    TRUE,
                    'cron:run_ledger_reconciliation_cron',
                    'Auto-paused: ledger variance ₦' || v_effective_variance::TEXT,
                    NOW()
                )
                ON CONFLICT (id) DO UPDATE
                SET
                    transfers_paused = TRUE,
                    withdrawals_paused = TRUE,
                    updated_by = 'cron:run_ledger_reconciliation_cron',
                    reason = EXCLUDED.reason,
                    updated_at = NOW();
                v_circuit_breaker_tripped := TRUE;
            END IF;

            IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
                INSERT INTO public.admin_audit_logs (
                    admin_email,
                    action,
                    target_id,
                    target_type,
                    reason,
                    created_at
                ) VALUES (
                    'cron:run_ledger_reconciliation_cron',
                    'auto_trip_emergency_circuit_breaker',
                    'system_controls:primary',
                    'system_setting',
                    v_notes,
                    NOW()
                );
            END IF;
        ELSE
            v_notes := 'Windowed DB audit passed with 0.00 variance (Window: ' || v_last_ts || ' to ' || v_next_ts ||
                       ', Rows: ' || v_rows_processed ||
                       ', Lag: ' || EXTRACT(EPOCH FROM v_settlement_lag)::INT || 's' ||
                       ', Has More: ' || v_has_more ||
                       ', Total Wallets (' || v_wallets_source || '): ' || v_wallets_label || ').';
        END IF;
    END IF;

    INSERT INTO public.system_reconciliation_logs (
        status,
        total_credits_kobo,
        total_debits_kobo,
        variance_kobo,
        notes,
        created_at
    ) VALUES (
        v_status,
        ROUND(v_delta_received * 100),
        ROUND(v_delta_sent * 100),
        ROUND(v_effective_variance * 100),
        v_notes,
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'skipped', false,
        'status', v_status,
        'circuit_breaker_tripped', v_circuit_breaker_tripped,
        'settlement_lag_seconds', EXTRACT(EPOCH FROM v_settlement_lag)::INT,
        'window_start', v_last_ts,
        'window_end', v_next_ts,
        'cursor_id', v_next_id,
        'rows_processed', v_rows_processed,
        'has_more', v_has_more,
        'partial_timestamp_batch', v_partial_ts_batch,
        'window_sent', v_delta_sent,
        'window_received', v_delta_received,
        'total_sent', v_total_sent,
        'total_received', v_total_received,
        'cumulative_rows', v_next_cum_rows,
        'total_user_wallets_naira', v_total_wallets,
        'wallet_total_source', v_wallets_source,
        'wallet_rollup_updated_at', v_wallets_updated_at,
        'variance', v_effective_variance
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', true,
            'skipped', true,
            'reason', 'lock_busy'
        );
END;
$$;

REVOKE ALL ON FUNCTION public.run_ledger_reconciliation_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_ledger_reconciliation_cron() TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
