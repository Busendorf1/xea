-- ============================================================================
-- Migration: 20261225170000_expand_ledger_reconciliation_mam4.sql
-- Purpose (MAM #4 / P0 #4 — Expanded Multi-Stream Ledger Reconciliation):
--   Expand `public.get_admin_reconciliation_metrics(p_window_hours)` and
--   `public.run_ledger_reconciliation_cron(p_window_hours)` beyond P2P
--   (`transfer_sent` / `transfer_received`) to reconcile ALL 6 financial
--   streams within a bounded, sargable time window (1–168h, default 24h) and
--   >=120s settlement lag (zero full-table scans at 500M+ DAU):
--
--     1. P2P transfer parity (`public.payments`: `transfer_sent` vs
--        `transfer_received`, `status = 'success'`, incremental cursor).
--     2. Double-entry `public.ledger_entries` balance check (canonical
--        `write_double_entry_ledger_pair` pairs where
--        `metadata->>'base_reference' IS NOT NULL` and
--        `metadata->>'leg' IN ('debit', 'credit')`, `entry_type IN
--        ('DEBIT', 'CREDIT')`, `status = 'POSTED'`). Timestamp-aligned edge
--        trimming prevents split-pair false positives on batch truncation.
--        Legacy single-leg entries (e.g., `FORFEIT-RES-*` fallback) are
--        counted separately under `non_canonical_single_leg_*`.
--     3. Ad earnings <-> `public.ledger_entries` parity (`public.payments`:
--        `type IN ('earning', 'earn', 'ad_earning', 'poll_earning')`,
--        `status = 'success'`). Pre-MAM-#3 legacy rows created before
--        `2026-12-25T22:00:00Z` (where `payments.amount` could be rewritten
--        net post-RPC while `ledger_entries` held gross) are excluded from
--        hard variance and reported under `legacy_rows_skipped`. Post-cutoff
--        rows are verified kobo-for-kobo against `ledger_entries`
--        `reference = p.reference || '_credit'`.
--     4. Agent commissions parity (`public.payments`: `type IN
--        ('agent_commission', 'referral_commission', 'follower_commission')`,
--        `status = 'success'`) vs `public.ledger_entries` `_credit` leg (post
--        MAM #3 cutoff) + windowed `public.agent_commission_logs`
--        (`deducted_commission`) + pending `public.agent_commission_shards`
--        (`pending_amount > 0` partial index).
--     5. Affiliate yields visibility & parity (pending
--        `public.affiliate_yield_shards` via partial index + windowed
--        `public.payments` for `type IN ('affiliate', 'affiliate_yield',
--        'affiliate_commission')`). Documents honestly that
--        `flush_affiliate_yield_shards_atomic` currently updates
--        `public.users.balance` / `affiliate_earned_total` directly without
--        inserting `public.payments` rows (`flush_writes_payments = false`).
--     6. Withdrawals parity (`public.payments` `type = 'withdrawal'` broken
--        down into completed / processing / failed buckets vs legacy
--        `public.withdrawals` table when present — verifying matched-reference
--        amount and status-bucket parity without falsely flagging newer
--        payments-only withdrawals).
--
--   Backward compatibility & safety:
--     - Drops old 0-arg overloads inside the same transaction before creating
--       `(p_window_hours INT DEFAULT 24)` so `SELECT func()` (pg_cron &
--       PostgREST 0-arg RPC calls) stays 100% unambiguous (zero 42725).
--     - Preserves 100% of existing JSONB return keys on both RPCs.
--     - Global emergency circuit breaker (`system_controls`) remains gated
--       strictly on verified P2P transfer variance (never false-trips during
--       rollout transitions); non-zero extended-stream anomalies set top-level
--       `status = 'FLAGGED'`, populate `extended_has_anomalies = true` and
--       `extended_alerts`, log a `FLAGGED` row in
--       `public.system_reconciliation_logs`, and write an `admin_audit_logs`
--       alert (`ledger_reconciliation_extended_variance`).
--     - Zero `CREATE INDEX` statements in this transactional migration
--       (non-blocking `CONCURRENTLY` indexes live in `20261225170100`).
--     - Zero hardcoded emails, zero `ILIKE`, zero `EXCEPTION WHEN OTHERS`.
--     - `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`,
--       `statement_timeout = '15s'`, `lock_timeout = '2s'`, and
--       `service_role`-only EXECUTE grants.
--
-- Deploy Order:
--   1. Apply `20261225170000_expand_ledger_reconciliation_mam4.sql` FIRST.
--   2. Apply `20261225170100_reconciliation_mam4_indexes.sql` next
--      (non-transactional `CREATE INDEX CONCURRENTLY`).
--   3. Deploy Web app (`app/api/cron/reconcile-ledger/route.ts`,
--      `lib/admin/adminReconciliationActions.ts`).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 0. Persist dynamic MAM #3 rollout cutoff on the 1-row checkpoint table so
--    pre-MAM-#3 gross-vs-net earnings are excluded using the REAL deploy time
--    rather than a hardcoded timestamp (falls back to 2026-12-25T22:00:00Z if
--    the row does not exist yet).
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.ledger_reconciliation_checkpoints') IS NOT NULL THEN
        ALTER TABLE public.ledger_reconciliation_checkpoints
            ADD COLUMN IF NOT EXISTS mam3_cutoff_at TIMESTAMPTZ;

        UPDATE public.ledger_reconciliation_checkpoints
        SET mam3_cutoff_at = NOW()
        WHERE id = 1
          AND mam3_cutoff_at IS NULL;
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. Shared bounded-window multi-stream audit helper (streams #2 through #6)
--    Single source of truth called by both reconciliation RPCs.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._compute_extended_reconciliation_streams(
    p_window_hours INT DEFAULT 24,
    p_cutoff_ts TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_window_hours INT := GREATEST(1, LEAST(COALESCE(p_window_hours, 24), 168));
    v_cutoff_ts TIMESTAMPTZ := COALESCE(p_cutoff_ts, NOW() - INTERVAL '120 seconds');
    v_win_start TIMESTAMPTZ := v_cutoff_ts - make_interval(hours => v_window_hours);
    v_stream_limit CONSTANT INT := 10000;
    -- MAM #3 rollout cutoff: pre-cutoff earning rows could have payments.amount
    -- rewritten net post-RPC while ledger_entries held gross.
    -- Loaded dynamically from ledger_reconciliation_checkpoints.mam3_cutoff_at
    -- (stamped at migration deploy time) with a deterministic fallback.
    v_mam3_cutoff_ts TIMESTAMPTZ := '2026-12-25T22:00:00Z'::timestamptz;
    v_checkpoint_mam3_cutoff TIMESTAMPTZ := NULL;

    -- Stream 2: Double-entry ledger_entries balance
    v_le_table_present BOOLEAN := FALSE;
    v_le_rows INT := 0;
    v_le_has_later BOOLEAN := FALSE;
    v_le_partial_ts_batch BOOLEAN := FALSE;
    v_le_truncated BOOLEAN := FALSE;
    v_le_canon_legs INT := 0;
    v_le_canon_debit_kobo BIGINT := 0;
    v_le_canon_credit_kobo BIGINT := 0;
    v_le_non_canon_legs INT := 0;
    v_le_non_canon_kobo BIGINT := 0;
    v_le_unbalanced_pairs INT := 0;
    v_le_unbalanced_kobo BIGINT := 0;
    v_le_raw_variance_kobo BIGINT := 0;
    v_le_variance_kobo BIGINT := 0;
    v_le_variance_naira NUMERIC(18,2) := 0.00;
    v_le_status TEXT := 'UNAVAILABLE';

    -- Stream 3: Ad earnings <-> ledger_entries parity
    v_earn_rows INT := 0;
    v_earn_truncated BOOLEAN := FALSE;
    v_earn_total_naira NUMERIC(18,2) := 0.00;
    v_earn_legacy_skipped INT := 0;
    v_earn_post_cutoff_count INT := 0;
    v_earn_post_cutoff_naira NUMERIC(18,2) := 0.00;
    v_earn_negative_count INT := 0;
    v_earn_missing_ledger_count INT := 0;
    v_earn_mismatch_count INT := 0;
    v_earn_variance_kobo BIGINT := 0;
    v_earn_variance_naira NUMERIC(18,2) := 0.00;
    v_earn_matched_ledger_naira NUMERIC(18,2) := 0.00;
    v_earn_status TEXT := 'HEALTHY';

    -- Stream 4: Agent commissions parity
    v_agent_pay_rows INT := 0;
    v_agent_pay_truncated BOOLEAN := FALSE;
    v_agent_pay_total_naira NUMERIC(18,2) := 0.00;
    v_agent_legacy_skipped INT := 0;
    v_agent_post_cutoff_count INT := 0;
    v_agent_post_cutoff_naira NUMERIC(18,2) := 0.00;
    v_agent_negative_count INT := 0;
    v_agent_missing_ledger_count INT := 0;
    v_agent_mismatch_count INT := 0;
    v_agent_variance_kobo BIGINT := 0;
    v_agent_variance_naira NUMERIC(18,2) := 0.00;
    v_agent_logs_present BOOLEAN := FALSE;
    v_agent_logs_rows INT := 0;
    v_agent_logs_truncated BOOLEAN := FALSE;
    v_agent_logs_total_naira NUMERIC(18,2) := 0.00;
    v_agent_logs_post_cutoff_count INT := 0;
    v_agent_logs_post_cutoff_naira NUMERIC(18,2) := 0.00;
    v_agent_logs_diff_naira NUMERIC(18,2) := 0.00;
    v_agent_logs_post_cutoff_diff_naira NUMERIC(18,2) := 0.00;
    v_agent_shards_present BOOLEAN := FALSE;
    v_agent_pending_shards_naira NUMERIC(18,2) := 0.00;
    v_agent_pending_shards_count INT := 0;
    v_agent_status TEXT := 'HEALTHY';

    -- Stream 5: Affiliate yields visibility & parity
    v_aff_shards_present BOOLEAN := FALSE;
    v_aff_pending_shards_naira NUMERIC(18,2) := 0.00;
    v_aff_pending_shards_count INT := 0;
    v_aff_pay_rows INT := 0;
    v_aff_pay_truncated BOOLEAN := FALSE;
    v_aff_pay_total_naira NUMERIC(18,2) := 0.00;
    v_aff_status TEXT := 'OBSERVED';

    -- Stream 6: Withdrawals parity (payments vs legacy withdrawals)
    v_wd_pay_rows INT := 0;
    v_wd_pay_truncated BOOLEAN := FALSE;
    v_wd_pay_completed_count INT := 0;
    v_wd_pay_completed_naira NUMERIC(18,2) := 0.00;
    v_wd_pay_processing_count INT := 0;
    v_wd_pay_processing_naira NUMERIC(18,2) := 0.00;
    v_wd_pay_failed_count INT := 0;
    v_wd_pay_failed_naira NUMERIC(18,2) := 0.00;
    v_wd_pay_other_count INT := 0;
    v_wd_pay_other_naira NUMERIC(18,2) := 0.00;
    v_wd_pay_negative_count INT := 0;
    v_wd_legacy_present BOOLEAN := FALSE;
    v_wd_legacy_rows INT := 0;
    v_wd_legacy_truncated BOOLEAN := FALSE;
    v_wd_legacy_completed_count INT := 0;
    v_wd_legacy_completed_naira NUMERIC(18,2) := 0.00;
    v_wd_legacy_processing_count INT := 0;
    v_wd_legacy_processing_naira NUMERIC(18,2) := 0.00;
    v_wd_legacy_failed_count INT := 0;
    v_wd_legacy_failed_naira NUMERIC(18,2) := 0.00;
    v_wd_legacy_negative_count INT := 0;
    v_wd_legacy_unmatched_count INT := 0;
    v_wd_amount_mismatch_count INT := 0;
    v_wd_status_mismatch_count INT := 0;
    v_wd_variance_kobo BIGINT := 0;
    v_wd_variance_naira NUMERIC(18,2) := 0.00;
    v_wd_status TEXT := 'HEALTHY';

    -- Aggregate extended variance & alerts
    v_alerts JSONB := '[]'::jsonb;
    v_extended_variance_naira NUMERIC(18,2) := 0.00;
    v_extended_has_anomalies BOOLEAN := FALSE;
BEGIN
    -- Load actual MAM #3 rollout cutoff timestamp when persisted on checkpoint row 1
    IF to_regclass('public.ledger_reconciliation_checkpoints') IS NOT NULL THEN
        SELECT mam3_cutoff_at
        INTO v_checkpoint_mam3_cutoff
        FROM public.ledger_reconciliation_checkpoints
        WHERE id = 1;

        IF v_checkpoint_mam3_cutoff IS NOT NULL THEN
            v_mam3_cutoff_ts := v_checkpoint_mam3_cutoff;
        END IF;
    END IF;

    -- ========================================================================
    -- Stream 2: Double-entry `public.ledger_entries` balance check
    -- ========================================================================
    v_le_table_present := (to_regclass('public.ledger_entries') IS NOT NULL);
    IF v_le_table_present THEN
        WITH le_raw AS (
            SELECT
                created_at,
                amount_kobo,
                entry_type,
                NULLIF(TRIM(COALESCE(metadata->>'base_reference', '')), '') AS base_ref,
                LOWER(TRIM(COALESCE(metadata->>'leg', ''))) AS leg
            FROM public.ledger_entries
            WHERE status = 'POSTED'
              AND entry_type IN ('DEBIT', 'CREDIT')
              AND created_at >= v_win_start
              AND created_at < v_cutoff_ts
            ORDER BY created_at DESC
            LIMIT v_stream_limit
        ),
        le_bounds AS (
            SELECT
                COUNT(*)::INT AS raw_count,
                MIN(created_at) AS min_ts,
                COALESCE(MIN(created_at) < MAX(created_at), FALSE) AS has_later
            FROM le_raw
        ),
        -- Timestamp-aligned boundary trim when scanning DESC so a pair sharing
        -- the oldest edge timestamp is never split across the batch limit.
        le_safe AS (
            SELECT r.amount_kobo, r.entry_type, r.base_ref, r.leg
            FROM le_raw r
            CROSS JOIN le_bounds b
            WHERE b.raw_count < v_stream_limit
               OR NOT COALESCE(b.has_later, FALSE)
               OR r.created_at > b.min_ts
        ),
        le_totals AS (
            SELECT
                b.raw_count,
                COALESCE(b.has_later, FALSE) AS has_later,
                COUNT(s.entry_type) FILTER (WHERE s.base_ref IS NOT NULL AND s.leg IN ('debit', 'credit'))::INT AS canon_legs,
                COALESCE(SUM(s.amount_kobo) FILTER (WHERE s.entry_type = 'DEBIT' AND s.base_ref IS NOT NULL AND s.leg IN ('debit', 'credit')), 0)::BIGINT AS canon_debit_kobo,
                COALESCE(SUM(s.amount_kobo) FILTER (WHERE s.entry_type = 'CREDIT' AND s.base_ref IS NOT NULL AND s.leg IN ('debit', 'credit')), 0)::BIGINT AS canon_credit_kobo,
                COUNT(s.entry_type) FILTER (WHERE s.base_ref IS NULL OR s.leg NOT IN ('debit', 'credit'))::INT AS non_canon_legs,
                COALESCE(SUM(s.amount_kobo) FILTER (WHERE s.base_ref IS NULL OR s.leg NOT IN ('debit', 'credit')), 0)::BIGINT AS non_canon_kobo
            FROM le_bounds b
            LEFT JOIN le_safe s ON TRUE
            GROUP BY b.raw_count, b.has_later
        ),
        le_unbalanced AS (
            SELECT
                COUNT(*)::INT AS unbalanced_count,
                COALESCE(SUM(ABS(pair_credit_kobo - pair_debit_kobo)), 0)::BIGINT AS unbalanced_kobo
            FROM (
                SELECT
                    s.base_ref,
                    COALESCE(SUM(CASE WHEN s.entry_type = 'DEBIT' THEN s.amount_kobo ELSE 0 END), 0)::BIGINT AS pair_debit_kobo,
                    COALESCE(SUM(CASE WHEN s.entry_type = 'CREDIT' THEN s.amount_kobo ELSE 0 END), 0)::BIGINT AS pair_credit_kobo,
                    COUNT(*)::INT AS leg_count
                FROM le_safe s
                WHERE s.base_ref IS NOT NULL
                  AND s.leg IN ('debit', 'credit')
                GROUP BY s.base_ref
                HAVING COALESCE(SUM(CASE WHEN s.entry_type = 'DEBIT' THEN s.amount_kobo ELSE 0 END), 0)
                    <> COALESCE(SUM(CASE WHEN s.entry_type = 'CREDIT' THEN s.amount_kobo ELSE 0 END), 0)
                   OR COUNT(*) <> 2
            ) pairs
        )
        SELECT
            lt.raw_count,
            lt.has_later,
            lt.canon_legs,
            lt.canon_debit_kobo,
            lt.canon_credit_kobo,
            lt.non_canon_legs,
            lt.non_canon_kobo,
            lu.unbalanced_count,
            lu.unbalanced_kobo
        INTO
            v_le_rows,
            v_le_has_later,
            v_le_canon_legs,
            v_le_canon_debit_kobo,
            v_le_canon_credit_kobo,
            v_le_non_canon_legs,
            v_le_non_canon_kobo,
            v_le_unbalanced_pairs,
            v_le_unbalanced_kobo
        FROM le_totals lt
        CROSS JOIN le_unbalanced lu;

        v_le_rows := COALESCE(v_le_rows, 0);
        v_le_has_later := COALESCE(v_le_has_later, FALSE);
        v_le_truncated := (v_le_rows >= v_stream_limit);
        -- Match P2P partial-timestamp safeguard: if all v_stream_limit rows share
        -- one identical created_at, pairs may be cut in half by LIMIT.
        v_le_partial_ts_batch := (v_le_truncated AND NOT v_le_has_later);
        v_le_canon_legs := COALESCE(v_le_canon_legs, 0);
        v_le_canon_debit_kobo := COALESCE(v_le_canon_debit_kobo, 0);
        v_le_canon_credit_kobo := COALESCE(v_le_canon_credit_kobo, 0);
        v_le_non_canon_legs := COALESCE(v_le_non_canon_legs, 0);
        v_le_non_canon_kobo := COALESCE(v_le_non_canon_kobo, 0);
        v_le_unbalanced_pairs := COALESCE(v_le_unbalanced_pairs, 0);
        v_le_unbalanced_kobo := COALESCE(v_le_unbalanced_kobo, 0);

        v_le_raw_variance_kobo := GREATEST(
            ABS(v_le_canon_debit_kobo - v_le_canon_credit_kobo),
            v_le_unbalanced_kobo
        );

        IF v_le_partial_ts_batch THEN
            v_le_variance_kobo := 0;
            v_le_variance_naira := 0.00;
            v_le_status := 'DEFERRED';
        ELSIF v_le_raw_variance_kobo > 0 OR v_le_unbalanced_pairs > 0 THEN
            v_le_variance_kobo := v_le_raw_variance_kobo;
            v_le_variance_naira := ROUND(v_le_variance_kobo::NUMERIC / 100.0, 2);
            v_le_status := 'FLAGGED';
            v_extended_has_anomalies := TRUE;
            v_alerts := v_alerts || jsonb_build_array(
                jsonb_build_object(
                    'stream', 'double_entry',
                    'variance_naira', v_le_variance_naira,
                    'unbalanced_pair_count', v_le_unbalanced_pairs,
                    'message', 'Double-entry ledger_entries imbalance detected: ' ||
                               v_le_unbalanced_pairs || ' unbalanced pair(s), variance ₦' ||
                               v_le_variance_naira::TEXT
                )
            );
        ELSE
            v_le_variance_kobo := 0;
            v_le_variance_naira := 0.00;
            v_le_status := 'HEALTHY';
        END IF;
    END IF;

    -- ========================================================================
    -- Stream 3: Ad earnings (`public.payments`) <-> `public.ledger_entries`
    -- ========================================================================
    IF v_le_table_present THEN
        WITH earner_window AS (
            SELECT p.id, p.created_at, p.amount, p.reference
            FROM public.payments p
            WHERE p.status = 'success'
              AND p.type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
              AND p.created_at >= v_win_start
              AND p.created_at < v_cutoff_ts
            ORDER BY p.created_at DESC, p.id DESC
            LIMIT v_stream_limit
        ),
        earner_stats AS (
            SELECT
                COUNT(*)::INT AS row_count,
                ROUND(COALESCE(SUM(COALESCE(ew.amount, 0)::NUMERIC), 0), 2) AS total_naira,
                COUNT(*) FILTER (WHERE ew.created_at < v_mam3_cutoff_ts)::INT AS legacy_skipped,
                COUNT(*) FILTER (WHERE ew.created_at >= v_mam3_cutoff_ts)::INT AS post_cutoff_count,
                ROUND(COALESCE(SUM(COALESCE(ew.amount, 0)::NUMERIC) FILTER (WHERE ew.created_at >= v_mam3_cutoff_ts), 0), 2) AS post_cutoff_naira,
                COUNT(*) FILTER (WHERE ew.amount < 0)::INT AS negative_count
            FROM earner_window ew
        ),
        earner_parity AS (
            SELECT
                COUNT(*) FILTER (WHERE le.id IS NULL)::INT AS missing_count,
                COUNT(*) FILTER (WHERE le.id IS NOT NULL AND le.amount_kobo <> ROUND((COALESCE(ew.amount, 0)::NUMERIC) * 100)::BIGINT)::INT AS mismatch_count,
                COALESCE(SUM(
                    CASE
                        WHEN le.id IS NULL THEN ABS(ROUND((COALESCE(ew.amount, 0)::NUMERIC) * 100)::BIGINT)
                        WHEN le.amount_kobo <> ROUND((COALESCE(ew.amount, 0)::NUMERIC) * 100)::BIGINT THEN ABS(ROUND((COALESCE(ew.amount, 0)::NUMERIC) * 100)::BIGINT - le.amount_kobo)
                        ELSE 0
                    END
                ), 0)::BIGINT AS variance_kobo,
                COALESCE(SUM(le.amount_kobo), 0)::BIGINT AS matched_ledger_kobo
            FROM earner_window ew
            LEFT JOIN public.ledger_entries le
              ON NULLIF(TRIM(COALESCE(ew.reference, '')), '') IS NOT NULL
             AND le.reference = ew.reference || '_credit'
             AND le.entry_type = 'CREDIT'
             AND le.status = 'POSTED'
            WHERE ew.created_at >= v_mam3_cutoff_ts
              AND ew.amount > 0
        )
        SELECT
            es.row_count,
            es.total_naira,
            es.legacy_skipped,
            es.post_cutoff_count,
            es.post_cutoff_naira,
            es.negative_count,
            ep.missing_count,
            ep.mismatch_count,
            ep.variance_kobo,
            ROUND(ep.matched_ledger_kobo::NUMERIC / 100.0, 2)
        INTO
            v_earn_rows,
            v_earn_total_naira,
            v_earn_legacy_skipped,
            v_earn_post_cutoff_count,
            v_earn_post_cutoff_naira,
            v_earn_negative_count,
            v_earn_missing_ledger_count,
            v_earn_mismatch_count,
            v_earn_variance_kobo,
            v_earn_matched_ledger_naira
        FROM earner_stats es
        CROSS JOIN earner_parity ep;
    ELSE
        WITH earner_window AS (
            SELECT p.created_at, p.amount
            FROM public.payments p
            WHERE p.status = 'success'
              AND p.type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
              AND p.created_at >= v_win_start
              AND p.created_at < v_cutoff_ts
            ORDER BY p.created_at DESC, p.id DESC
            LIMIT v_stream_limit
        )
        SELECT
            COUNT(*)::INT,
            ROUND(COALESCE(SUM(COALESCE(ew.amount, 0)::NUMERIC), 0), 2),
            COUNT(*) FILTER (WHERE ew.created_at < v_mam3_cutoff_ts)::INT,
            COUNT(*) FILTER (WHERE ew.created_at >= v_mam3_cutoff_ts)::INT,
            ROUND(COALESCE(SUM(COALESCE(ew.amount, 0)::NUMERIC) FILTER (WHERE ew.created_at >= v_mam3_cutoff_ts), 0), 2),
            COUNT(*) FILTER (WHERE ew.amount < 0)::INT
        INTO
            v_earn_rows,
            v_earn_total_naira,
            v_earn_legacy_skipped,
            v_earn_post_cutoff_count,
            v_earn_post_cutoff_naira,
            v_earn_negative_count
        FROM earner_window ew;
    END IF;

    v_earn_rows := COALESCE(v_earn_rows, 0);
    v_earn_truncated := (v_earn_rows >= v_stream_limit);
    v_earn_total_naira := COALESCE(v_earn_total_naira, 0.00);
    v_earn_legacy_skipped := COALESCE(v_earn_legacy_skipped, 0);
    v_earn_post_cutoff_count := COALESCE(v_earn_post_cutoff_count, 0);
    v_earn_post_cutoff_naira := COALESCE(v_earn_post_cutoff_naira, 0.00);
    v_earn_negative_count := COALESCE(v_earn_negative_count, 0);
    v_earn_missing_ledger_count := COALESCE(v_earn_missing_ledger_count, 0);
    v_earn_mismatch_count := COALESCE(v_earn_mismatch_count, 0);
    v_earn_variance_kobo := COALESCE(v_earn_variance_kobo, 0);
    v_earn_variance_naira := ROUND(v_earn_variance_kobo::NUMERIC / 100.0, 2);
    v_earn_matched_ledger_naira := COALESCE(v_earn_matched_ledger_naira, 0.00);

    IF v_earn_negative_count > 0
       OR (v_le_table_present AND (
           v_earn_variance_kobo > 0
           OR v_earn_missing_ledger_count > 0
           OR v_earn_mismatch_count > 0
       )) THEN
        v_earn_status := 'FLAGGED';
        v_extended_has_anomalies := TRUE;
        v_alerts := v_alerts || jsonb_build_array(
            jsonb_build_object(
                'stream', 'ad_earnings',
                'variance_naira', v_earn_variance_naira,
                'missing_ledger_count', v_earn_missing_ledger_count,
                'mismatch_count', v_earn_mismatch_count,
                'negative_amount_count', v_earn_negative_count,
                'message', 'Ad earnings <-> ledger_entries parity mismatch: ' ||
                           v_earn_missing_ledger_count || ' missing, ' ||
                           v_earn_mismatch_count || ' mismatched, ' ||
                           v_earn_negative_count || ' negative, variance ₦' ||
                           v_earn_variance_naira::TEXT
            )
        );
    ELSIF NOT v_le_table_present THEN
        v_earn_status := 'OBSERVED';
    END IF;

    -- ========================================================================
    -- Stream 4: Agent commissions (`payments` <-> `ledger_entries` + logs + shards)
    -- ========================================================================
    IF v_le_table_present THEN
        WITH agent_window AS (
            SELECT p.id, p.created_at, p.type, p.amount, p.reference
            FROM public.payments p
            WHERE p.status = 'success'
              AND p.type IN ('agent_commission', 'referral_commission', 'follower_commission')
              AND p.created_at >= v_win_start
              AND p.created_at < v_cutoff_ts
            ORDER BY p.created_at DESC, p.id DESC
            LIMIT v_stream_limit
        ),
        agent_stats AS (
            SELECT
                COUNT(*)::INT AS row_count,
                ROUND(COALESCE(SUM(COALESCE(aw.amount, 0)::NUMERIC), 0), 2) AS total_naira,
                COUNT(*) FILTER (WHERE aw.created_at < v_mam3_cutoff_ts)::INT AS legacy_skipped,
                COUNT(*) FILTER (WHERE aw.created_at >= v_mam3_cutoff_ts AND aw.type = 'agent_commission')::INT AS post_cutoff_count,
                ROUND(COALESCE(SUM(COALESCE(aw.amount, 0)::NUMERIC) FILTER (WHERE aw.created_at >= v_mam3_cutoff_ts AND aw.type = 'agent_commission'), 0), 2) AS post_cutoff_naira,
                COUNT(*) FILTER (WHERE aw.amount < 0)::INT AS negative_count
            FROM agent_window aw
        ),
        agent_parity AS (
            SELECT
                COUNT(*) FILTER (WHERE le.id IS NULL)::INT AS missing_count,
                COUNT(*) FILTER (WHERE le.id IS NOT NULL AND le.amount_kobo <> ROUND((COALESCE(aw.amount, 0)::NUMERIC) * 100)::BIGINT)::INT AS mismatch_count,
                COALESCE(SUM(
                    CASE
                        WHEN le.id IS NULL THEN ABS(ROUND((COALESCE(aw.amount, 0)::NUMERIC) * 100)::BIGINT)
                        WHEN le.amount_kobo <> ROUND((COALESCE(aw.amount, 0)::NUMERIC) * 100)::BIGINT THEN ABS(ROUND((COALESCE(aw.amount, 0)::NUMERIC) * 100)::BIGINT - le.amount_kobo)
                        ELSE 0
                    END
                ), 0)::BIGINT AS variance_kobo
            FROM agent_window aw
            LEFT JOIN public.ledger_entries le
              ON NULLIF(TRIM(COALESCE(aw.reference, '')), '') IS NOT NULL
             AND le.reference = aw.reference || '_credit'
             AND le.entry_type = 'CREDIT'
             AND le.status = 'POSTED'
            WHERE aw.created_at >= v_mam3_cutoff_ts
              AND aw.type = 'agent_commission'
              AND aw.amount > 0
        )
        SELECT
            ast.row_count,
            ast.total_naira,
            ast.legacy_skipped,
            ast.post_cutoff_count,
            ast.post_cutoff_naira,
            ast.negative_count,
            ap.missing_count,
            ap.mismatch_count,
            ap.variance_kobo
        INTO
            v_agent_pay_rows,
            v_agent_pay_total_naira,
            v_agent_legacy_skipped,
            v_agent_post_cutoff_count,
            v_agent_post_cutoff_naira,
            v_agent_negative_count,
            v_agent_missing_ledger_count,
            v_agent_mismatch_count,
            v_agent_variance_kobo
        FROM agent_stats ast
        CROSS JOIN agent_parity ap;
    ELSE
        WITH agent_window AS (
            SELECT p.created_at, p.type, p.amount
            FROM public.payments p
            WHERE p.status = 'success'
              AND p.type IN ('agent_commission', 'referral_commission', 'follower_commission')
              AND p.created_at >= v_win_start
              AND p.created_at < v_cutoff_ts
            ORDER BY p.created_at DESC, p.id DESC
            LIMIT v_stream_limit
        )
        SELECT
            COUNT(*)::INT,
            ROUND(COALESCE(SUM(COALESCE(aw.amount, 0)::NUMERIC), 0), 2),
            COUNT(*) FILTER (WHERE aw.created_at < v_mam3_cutoff_ts)::INT,
            COUNT(*) FILTER (WHERE aw.created_at >= v_mam3_cutoff_ts AND aw.type = 'agent_commission')::INT,
            ROUND(COALESCE(SUM(COALESCE(aw.amount, 0)::NUMERIC) FILTER (WHERE aw.created_at >= v_mam3_cutoff_ts AND aw.type = 'agent_commission'), 0), 2),
            COUNT(*) FILTER (WHERE aw.amount < 0)::INT
        INTO
            v_agent_pay_rows,
            v_agent_pay_total_naira,
            v_agent_legacy_skipped,
            v_agent_post_cutoff_count,
            v_agent_post_cutoff_naira,
            v_agent_negative_count
        FROM agent_window aw;
    END IF;

    v_agent_pay_rows := COALESCE(v_agent_pay_rows, 0);
    v_agent_pay_truncated := (v_agent_pay_rows >= v_stream_limit);
    v_agent_pay_total_naira := COALESCE(v_agent_pay_total_naira, 0.00);
    v_agent_legacy_skipped := COALESCE(v_agent_legacy_skipped, 0);
    v_agent_post_cutoff_count := COALESCE(v_agent_post_cutoff_count, 0);
    v_agent_post_cutoff_naira := COALESCE(v_agent_post_cutoff_naira, 0.00);
    v_agent_negative_count := COALESCE(v_agent_negative_count, 0);
    v_agent_missing_ledger_count := COALESCE(v_agent_missing_ledger_count, 0);
    v_agent_mismatch_count := COALESCE(v_agent_mismatch_count, 0);
    v_agent_variance_kobo := COALESCE(v_agent_variance_kobo, 0);
    v_agent_variance_naira := ROUND(v_agent_variance_kobo::NUMERIC / 100.0, 2);

    v_agent_logs_present := (to_regclass('public.agent_commission_logs') IS NOT NULL);
    IF v_agent_logs_present THEN
        WITH logs_window AS (
            SELECT created_at, deducted_commission
            FROM public.agent_commission_logs
            WHERE created_at >= v_win_start
              AND created_at < v_cutoff_ts
            ORDER BY created_at DESC
            LIMIT v_stream_limit
        )
        SELECT
            COUNT(*)::INT,
            ROUND(COALESCE(SUM(COALESCE(deducted_commission, 0)::NUMERIC), 0), 2),
            COUNT(*) FILTER (WHERE created_at >= v_mam3_cutoff_ts)::INT,
            ROUND(COALESCE(SUM(COALESCE(deducted_commission, 0)::NUMERIC) FILTER (WHERE created_at >= v_mam3_cutoff_ts), 0), 2)
        INTO
            v_agent_logs_rows,
            v_agent_logs_total_naira,
            v_agent_logs_post_cutoff_count,
            v_agent_logs_post_cutoff_naira
        FROM logs_window;

        v_agent_logs_rows := COALESCE(v_agent_logs_rows, 0);
        v_agent_logs_truncated := (v_agent_logs_rows >= v_stream_limit);
        v_agent_logs_total_naira := COALESCE(v_agent_logs_total_naira, 0.00);
        v_agent_logs_post_cutoff_count := COALESCE(v_agent_logs_post_cutoff_count, 0);
        v_agent_logs_post_cutoff_naira := COALESCE(v_agent_logs_post_cutoff_naira, 0.00);
        v_agent_logs_diff_naira := ABS(v_agent_logs_total_naira - v_agent_pay_total_naira);
        v_agent_logs_post_cutoff_diff_naira := ABS(v_agent_logs_post_cutoff_naira - v_agent_post_cutoff_naira);
    END IF;

    v_agent_shards_present := (to_regclass('public.agent_commission_shards') IS NOT NULL);
    IF v_agent_shards_present THEN
        -- Uses partial index idx_agent_commission_shards_pending (WHERE pending_amount > 0)
        SELECT
            ROUND(COALESCE(SUM(COALESCE(pending_amount, 0)::NUMERIC), 0), 2),
            COUNT(*)::INT
        INTO
            v_agent_pending_shards_naira,
            v_agent_pending_shards_count
        FROM public.agent_commission_shards
        WHERE pending_amount > 0;

        v_agent_pending_shards_naira := COALESCE(v_agent_pending_shards_naira, 0.00);
        v_agent_pending_shards_count := COALESCE(v_agent_pending_shards_count, 0);
    END IF;

    IF v_agent_negative_count > 0
       OR (v_le_table_present AND (
           v_agent_variance_kobo > 0
           OR v_agent_missing_ledger_count > 0
           OR v_agent_mismatch_count > 0
       )) THEN
        v_agent_status := 'FLAGGED';
        v_extended_has_anomalies := TRUE;
        v_alerts := v_alerts || jsonb_build_array(
            jsonb_build_object(
                'stream', 'agent_commissions',
                'variance_naira', v_agent_variance_naira,
                'missing_ledger_count', v_agent_missing_ledger_count,
                'mismatch_count', v_agent_mismatch_count,
                'negative_amount_count', v_agent_negative_count,
                'logs_vs_payments_diff_naira', v_agent_logs_diff_naira,
                'logs_post_cutoff_vs_payments_diff_naira', v_agent_logs_post_cutoff_diff_naira,
                'message', 'Agent commission <-> ledger_entries parity mismatch: ' ||
                           v_agent_missing_ledger_count || ' missing, ' ||
                           v_agent_mismatch_count || ' mismatched, ' ||
                           v_agent_negative_count || ' negative, variance ₦' ||
                           v_agent_variance_naira::TEXT
            )
        );
    ELSIF NOT v_le_table_present THEN
        v_agent_status := 'OBSERVED';
    END IF;

    -- ========================================================================
    -- Stream 5: Affiliate yields visibility (shards + flushed payments)
    -- ========================================================================
    v_aff_shards_present := (to_regclass('public.affiliate_yield_shards') IS NOT NULL);
    IF v_aff_shards_present THEN
        -- Uses partial index idx_affiliate_yield_shards_pending (WHERE pending_amount > 0)
        SELECT
            ROUND(COALESCE(SUM(COALESCE(pending_amount, 0)::NUMERIC), 0), 2),
            COUNT(*)::INT
        INTO
            v_aff_pending_shards_naira,
            v_aff_pending_shards_count
        FROM public.affiliate_yield_shards
        WHERE pending_amount > 0;

        v_aff_pending_shards_naira := COALESCE(v_aff_pending_shards_naira, 0.00);
        v_aff_pending_shards_count := COALESCE(v_aff_pending_shards_count, 0);
    END IF;

    WITH aff_window AS (
        SELECT amount
        FROM public.payments
        WHERE status = 'success'
          AND type IN ('affiliate', 'affiliate_yield', 'affiliate_commission')
          AND created_at >= v_win_start
          AND created_at < v_cutoff_ts
        ORDER BY created_at DESC, id DESC
        LIMIT v_stream_limit
    )
    SELECT
        COUNT(*)::INT,
        ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC), 0), 2)
    INTO
        v_aff_pay_rows,
        v_aff_pay_total_naira
    FROM aff_window;

    v_aff_pay_rows := COALESCE(v_aff_pay_rows, 0);
    v_aff_pay_truncated := (v_aff_pay_rows >= v_stream_limit);
    v_aff_pay_total_naira := COALESCE(v_aff_pay_total_naira, 0.00);
    v_aff_status := 'OBSERVED';

    -- ========================================================================
    -- Stream 6: Withdrawals parity (`payments` vs legacy `withdrawals`)
    -- ========================================================================
    WITH wd_pay_window AS (
        SELECT id, reference, amount, lower(COALESCE(status, '')) AS st
        FROM public.payments
        WHERE type = 'withdrawal'
          AND created_at >= v_win_start
          AND created_at < v_cutoff_ts
        ORDER BY created_at DESC, id DESC
        LIMIT v_stream_limit
    )
    SELECT
        COUNT(*)::INT,
        COUNT(*) FILTER (WHERE st IN ('success', 'completed', 'paid'))::INT,
        ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('success', 'completed', 'paid')), 0), 2),
        COUNT(*) FILTER (WHERE st IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon'))::INT,
        ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon')), 0), 2),
        COUNT(*) FILTER (WHERE st IN ('failed', 'reversed', 'cancelled', 'rejected'))::INT,
        ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('failed', 'reversed', 'cancelled', 'rejected')), 0), 2),
        COUNT(*) FILTER (WHERE st NOT IN ('success', 'completed', 'paid', 'pending', 'processing', 'queued', 'hold_review', 'pending_recon', 'failed', 'reversed', 'cancelled', 'rejected'))::INT,
        ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st NOT IN ('success', 'completed', 'paid', 'pending', 'processing', 'queued', 'hold_review', 'pending_recon', 'failed', 'reversed', 'cancelled', 'rejected')), 0), 2),
        COUNT(*) FILTER (WHERE amount < 0)::INT
    INTO
        v_wd_pay_rows,
        v_wd_pay_completed_count,
        v_wd_pay_completed_naira,
        v_wd_pay_processing_count,
        v_wd_pay_processing_naira,
        v_wd_pay_failed_count,
        v_wd_pay_failed_naira,
        v_wd_pay_other_count,
        v_wd_pay_other_naira,
        v_wd_pay_negative_count
    FROM wd_pay_window;

    v_wd_pay_rows := COALESCE(v_wd_pay_rows, 0);
    v_wd_pay_truncated := (v_wd_pay_rows >= v_stream_limit);
    v_wd_pay_completed_count := COALESCE(v_wd_pay_completed_count, 0);
    v_wd_pay_completed_naira := COALESCE(v_wd_pay_completed_naira, 0.00);
    v_wd_pay_processing_count := COALESCE(v_wd_pay_processing_count, 0);
    v_wd_pay_processing_naira := COALESCE(v_wd_pay_processing_naira, 0.00);
    v_wd_pay_failed_count := COALESCE(v_wd_pay_failed_count, 0);
    v_wd_pay_failed_naira := COALESCE(v_wd_pay_failed_naira, 0.00);
    v_wd_pay_other_count := COALESCE(v_wd_pay_other_count, 0);
    v_wd_pay_other_naira := COALESCE(v_wd_pay_other_naira, 0.00);
    v_wd_pay_negative_count := COALESCE(v_wd_pay_negative_count, 0);

    v_wd_legacy_present := (to_regclass('public.withdrawals') IS NOT NULL);
    IF v_wd_legacy_present THEN
        WITH wd_legacy_window AS (
            SELECT id, reference, amount, lower(COALESCE(status, '')) AS st
            FROM public.withdrawals
            WHERE created_at >= v_win_start
              AND created_at < v_cutoff_ts
            ORDER BY created_at DESC
            LIMIT v_stream_limit
        ),
        wd_legacy_stats AS (
            SELECT
                COUNT(*)::INT AS row_count,
                COUNT(*) FILTER (WHERE st IN ('success', 'completed', 'paid'))::INT AS completed_count,
                ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('success', 'completed', 'paid')), 0), 2) AS completed_naira,
                COUNT(*) FILTER (WHERE st IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon'))::INT AS processing_count,
                ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon')), 0), 2) AS processing_naira,
                COUNT(*) FILTER (WHERE st IN ('failed', 'reversed', 'cancelled', 'rejected'))::INT AS failed_count,
                ROUND(COALESCE(SUM(COALESCE(amount, 0)::NUMERIC) FILTER (WHERE st IN ('failed', 'reversed', 'cancelled', 'rejected')), 0), 2) AS failed_naira,
                COUNT(*) FILTER (WHERE amount < 0)::INT AS negative_count
            FROM wd_legacy_window
        ),
        wd_legacy_parity AS (
            SELECT
                COUNT(*) FILTER (WHERE p.id IS NULL)::INT AS unmatched_count,
                COUNT(*) FILTER (
                    WHERE p.id IS NOT NULL
                      AND ROUND((COALESCE(p.amount, 0)::NUMERIC) * 100)::BIGINT <> ROUND((COALESCE(w.amount, 0)::NUMERIC) * 100)::BIGINT
                )::INT AS amount_mismatch_count,
                COALESCE(SUM(
                    CASE
                        WHEN p.id IS NOT NULL
                         AND ROUND((COALESCE(p.amount, 0)::NUMERIC) * 100)::BIGINT <> ROUND((COALESCE(w.amount, 0)::NUMERIC) * 100)::BIGINT
                        THEN ABS(ROUND((COALESCE(p.amount, 0)::NUMERIC) * 100)::BIGINT - ROUND((COALESCE(w.amount, 0)::NUMERIC) * 100)::BIGINT)
                        ELSE 0
                    END
                ), 0)::BIGINT AS mismatch_kobo,
                COUNT(*) FILTER (
                    WHERE p.id IS NOT NULL
                      AND (
                          CASE
                              WHEN lower(COALESCE(p.status, '')) IN ('success', 'completed', 'paid') THEN 'completed'
                              WHEN lower(COALESCE(p.status, '')) IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon') THEN 'processing'
                              WHEN lower(COALESCE(p.status, '')) IN ('failed', 'reversed', 'cancelled', 'rejected') THEN 'failed'
                              ELSE 'other'
                          END
                      ) <> (
                          CASE
                              WHEN w.st IN ('success', 'completed', 'paid') THEN 'completed'
                              WHEN w.st IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon') THEN 'processing'
                              WHEN w.st IN ('failed', 'reversed', 'cancelled', 'rejected') THEN 'failed'
                              ELSE 'other'
                          END
                      )
                )::INT AS status_mismatch_count
            FROM wd_legacy_window w
            LEFT JOIN public.payments p
              ON NULLIF(TRIM(COALESCE(w.reference, '')), '') IS NOT NULL
             AND p.reference = w.reference
             AND p.type = 'withdrawal'
        )
        SELECT
            ls.row_count,
            ls.completed_count,
            ls.completed_naira,
            ls.processing_count,
            ls.processing_naira,
            ls.failed_count,
            ls.failed_naira,
            ls.negative_count,
            lp.unmatched_count,
            lp.amount_mismatch_count,
            lp.mismatch_kobo,
            lp.status_mismatch_count
        INTO
            v_wd_legacy_rows,
            v_wd_legacy_completed_count,
            v_wd_legacy_completed_naira,
            v_wd_legacy_processing_count,
            v_wd_legacy_processing_naira,
            v_wd_legacy_failed_count,
            v_wd_legacy_failed_naira,
            v_wd_legacy_negative_count,
            v_wd_legacy_unmatched_count,
            v_wd_amount_mismatch_count,
            v_wd_variance_kobo,
            v_wd_status_mismatch_count
        FROM wd_legacy_stats ls
        CROSS JOIN wd_legacy_parity lp;

        v_wd_legacy_rows := COALESCE(v_wd_legacy_rows, 0);
        v_wd_legacy_truncated := (v_wd_legacy_rows >= v_stream_limit);
        v_wd_legacy_completed_count := COALESCE(v_wd_legacy_completed_count, 0);
        v_wd_legacy_completed_naira := COALESCE(v_wd_legacy_completed_naira, 0.00);
        v_wd_legacy_processing_count := COALESCE(v_wd_legacy_processing_count, 0);
        v_wd_legacy_processing_naira := COALESCE(v_wd_legacy_processing_naira, 0.00);
        v_wd_legacy_failed_count := COALESCE(v_wd_legacy_failed_count, 0);
        v_wd_legacy_failed_naira := COALESCE(v_wd_legacy_failed_naira, 0.00);
        v_wd_legacy_negative_count := COALESCE(v_wd_legacy_negative_count, 0);
        v_wd_legacy_unmatched_count := COALESCE(v_wd_legacy_unmatched_count, 0);
        v_wd_amount_mismatch_count := COALESCE(v_wd_amount_mismatch_count, 0);
        v_wd_variance_kobo := COALESCE(v_wd_variance_kobo, 0);
        v_wd_status_mismatch_count := COALESCE(v_wd_status_mismatch_count, 0);
    END IF;

    v_wd_variance_naira := ROUND(v_wd_variance_kobo::NUMERIC / 100.0, 2);

    IF v_wd_variance_kobo > 0
       OR v_wd_amount_mismatch_count > 0
       OR v_wd_status_mismatch_count > 0
       OR v_wd_pay_negative_count > 0
       OR v_wd_legacy_negative_count > 0 THEN
        v_wd_status := 'FLAGGED';
        v_extended_has_anomalies := TRUE;
        v_alerts := v_alerts || jsonb_build_array(
            jsonb_build_object(
                'stream', 'withdrawals',
                'variance_naira', v_wd_variance_naira,
                'amount_mismatch_count', v_wd_amount_mismatch_count,
                'status_mismatch_count', v_wd_status_mismatch_count,
                'negative_amount_count', v_wd_pay_negative_count + v_wd_legacy_negative_count,
                'message', 'Withdrawals parity mismatch: ' ||
                           v_wd_amount_mismatch_count || ' amount mismatch(es), ' ||
                           v_wd_status_mismatch_count || ' status mismatch(es), ' ||
                           (v_wd_pay_negative_count + v_wd_legacy_negative_count) || ' negative, variance ₦' ||
                           v_wd_variance_naira::TEXT
            )
        );
    END IF;

    v_extended_variance_naira := GREATEST(
        v_le_variance_naira,
        v_earn_variance_naira,
        v_agent_variance_naira,
        v_wd_variance_naira
    );

    RETURN jsonb_build_object(
        'window_hours', v_window_hours,
        'window_start', v_win_start,
        'window_end', v_cutoff_ts,
        'mam3_cutoff_at', v_mam3_cutoff_ts,
        'stream_row_limit', v_stream_limit,
        'extended_variance_naira', v_extended_variance_naira,
        'extended_has_anomalies', v_extended_has_anomalies,
        'extended_alerts', v_alerts,
        'streams', jsonb_build_object(
            'double_entry', jsonb_build_object(
                'status', v_le_status,
                'table_present', v_le_table_present,
                'rows_scanned', v_le_rows,
                'truncated', v_le_truncated,
                'partial_timestamp_batch', v_le_partial_ts_batch,
                'canonical_leg_count', v_le_canon_legs,
                'canonical_debit_naira', ROUND(v_le_canon_debit_kobo::NUMERIC / 100.0, 2),
                'canonical_credit_naira', ROUND(v_le_canon_credit_kobo::NUMERIC / 100.0, 2),
                'canonical_debit_kobo', v_le_canon_debit_kobo,
                'canonical_credit_kobo', v_le_canon_credit_kobo,
                'raw_variance_kobo', v_le_raw_variance_kobo,
                'variance_kobo', v_le_variance_kobo,
                'variance_naira', v_le_variance_naira,
                'unbalanced_pair_count', v_le_unbalanced_pairs,
                'unbalanced_pair_variance_kobo', v_le_unbalanced_kobo,
                'non_canonical_single_leg_count', v_le_non_canon_legs,
                'non_canonical_single_leg_naira', ROUND(v_le_non_canon_kobo::NUMERIC / 100.0, 2)
            ),
            'ad_earnings', jsonb_build_object(
                'status', v_earn_status,
                'rows_scanned', v_earn_rows,
                'truncated', v_earn_truncated,
                'payments_total_naira', v_earn_total_naira,
                'legacy_rows_skipped', v_earn_legacy_skipped,
                'post_cutoff_count', v_earn_post_cutoff_count,
                'post_cutoff_payments_naira', v_earn_post_cutoff_naira,
                'matched_ledger_naira', v_earn_matched_ledger_naira,
                'missing_ledger_count', v_earn_missing_ledger_count,
                'mismatch_count', v_earn_mismatch_count,
                'negative_amount_count', v_earn_negative_count,
                'variance_kobo', v_earn_variance_kobo,
                'variance_naira', v_earn_variance_naira
            ),
            'agent_commissions', jsonb_build_object(
                'status', v_agent_status,
                'rows_scanned', v_agent_pay_rows,
                'truncated', v_agent_pay_truncated,
                'payments_total_naira', v_agent_pay_total_naira,
                'legacy_rows_skipped', v_agent_legacy_skipped,
                'post_cutoff_count', v_agent_post_cutoff_count,
                'post_cutoff_payments_naira', v_agent_post_cutoff_naira,
                'missing_ledger_count', v_agent_missing_ledger_count,
                'mismatch_count', v_agent_mismatch_count,
                'negative_amount_count', v_agent_negative_count,
                'variance_kobo', v_agent_variance_kobo,
                'variance_naira', v_agent_variance_naira,
                'logs_table_present', v_agent_logs_present,
                'logs_rows_scanned', v_agent_logs_rows,
                'logs_truncated', v_agent_logs_truncated,
                'logs_total_naira', v_agent_logs_total_naira,
                'logs_post_cutoff_count', v_agent_logs_post_cutoff_count,
                'logs_post_cutoff_naira', v_agent_logs_post_cutoff_naira,
                'logs_vs_payments_diff_naira', v_agent_logs_diff_naira,
                'logs_post_cutoff_vs_payments_diff_naira', v_agent_logs_post_cutoff_diff_naira,
                'shards_table_present', v_agent_shards_present,
                'pending_shards_naira', v_agent_pending_shards_naira,
                'pending_shards_count', v_agent_pending_shards_count
            ),
            'affiliate_yields', jsonb_build_object(
                'status', v_aff_status,
                'flush_writes_payments', false,
                'shards_table_present', v_aff_shards_present,
                'pending_shards_naira', v_aff_pending_shards_naira,
                'pending_shards_count', v_aff_pending_shards_count,
                'payments_rows_scanned', v_aff_pay_rows,
                'payments_truncated', v_aff_pay_truncated,
                'payments_total_naira', v_aff_pay_total_naira
            ),
            'withdrawals', jsonb_build_object(
                'status', v_wd_status,
                'payments_rows_scanned', v_wd_pay_rows,
                'payments_truncated', v_wd_pay_truncated,
                'payments_completed_count', v_wd_pay_completed_count,
                'payments_completed_naira', v_wd_pay_completed_naira,
                'payments_processing_count', v_wd_pay_processing_count,
                'payments_processing_naira', v_wd_pay_processing_naira,
                'payments_failed_count', v_wd_pay_failed_count,
                'payments_failed_naira', v_wd_pay_failed_naira,
                'payments_other_count', v_wd_pay_other_count,
                'payments_other_naira', v_wd_pay_other_naira,
                'payments_negative_count', v_wd_pay_negative_count,
                'legacy_table_present', v_wd_legacy_present,
                'legacy_rows_scanned', v_wd_legacy_rows,
                'legacy_truncated', v_wd_legacy_truncated,
                'legacy_completed_count', v_wd_legacy_completed_count,
                'legacy_completed_naira', v_wd_legacy_completed_naira,
                'legacy_processing_count', v_wd_legacy_processing_count,
                'legacy_processing_naira', v_wd_legacy_processing_naira,
                'legacy_failed_count', v_wd_legacy_failed_count,
                'legacy_failed_naira', v_wd_legacy_failed_naira,
                'legacy_negative_count', v_wd_legacy_negative_count,
                'legacy_unmatched_count', v_wd_legacy_unmatched_count,
                'amount_mismatch_count', v_wd_amount_mismatch_count,
                'status_mismatch_count', v_wd_status_mismatch_count,
                'variance_kobo', v_wd_variance_kobo,
                'variance_naira', v_wd_variance_naira
            )
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public._compute_extended_reconciliation_streams(INT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._compute_extended_reconciliation_streams(INT, TIMESTAMPTZ) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Expanded `public.get_admin_reconciliation_metrics(p_window_hours)`
--    Drops legacy 0-arg overload so 0-arg RPC calls stay unambiguous.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_admin_reconciliation_metrics();

CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics(
    p_window_hours INT DEFAULT 24
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
    v_settlement_lag CONSTANT INTERVAL := INTERVAL '120 seconds';
    v_batch_size CONSTANT INT := 10000;
    v_window_hours INT := GREATEST(1, LEAST(COALESCE(p_window_hours, 24), 168));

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

    v_ext JSONB;
    v_ext_variance NUMERIC(18,2) := 0.00;
    v_ext_has_anomalies BOOLEAN := FALSE;
    v_ext_alerts JSONB := '[]'::jsonb;
    v_total_pending_shards NUMERIC(18,2) := NULL;
    v_overall_status TEXT := 'HEALTHY';
BEGIN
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

    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');
    v_last_id := COALESCE(v_last_id, v_nil_uuid);
    v_cum_sent := COALESCE(v_cum_sent, 0.00);
    v_cum_received := COALESCE(v_cum_received, 0.00);
    v_cum_rows := COALESCE(v_cum_rows, 0);

    IF v_in_progress_ts IS NULL OR v_in_progress_ts <> v_last_ts THEN
        v_in_progress_ts := NULL;
        v_last_id := v_nil_uuid;
    END IF;

    v_window_end := v_cutoff_ts;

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

    v_reconciliation_in_progress := (
        v_in_progress_ts IS NOT NULL
        OR v_last_id <> v_nil_uuid
        OR v_partial_ts_batch
    );
    v_transfer_variance := CASE
        WHEN v_reconciliation_in_progress THEN 0.00
        ELSE v_raw_transfer_variance
    END;

    -- O(1) wallet rollup lookup (never scans public.users)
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

    -- Streams #2–#6 within bounded sargable window
    v_ext := public._compute_extended_reconciliation_streams(v_window_hours, v_cutoff_ts);
    v_ext_variance := COALESCE((v_ext->>'extended_variance_naira')::NUMERIC(18,2), 0.00);
    v_ext_has_anomalies := COALESCE((v_ext->>'extended_has_anomalies')::BOOLEAN, FALSE);
    v_ext_alerts := COALESCE(v_ext->'extended_alerts', '[]'::jsonb);

    v_total_pending_shards := ROUND(
        COALESCE((v_ext->'streams'->'agent_commissions'->>'pending_shards_naira')::NUMERIC(18,2), 0.00) +
        COALESCE((v_ext->'streams'->'affiliate_yields'->>'pending_shards_naira')::NUMERIC(18,2), 0.00),
        2
    );

    v_overall_status := CASE
        WHEN v_transfer_variance = 0 AND NOT v_ext_has_anomalies THEN 'HEALTHY'
        ELSE 'FLAGGED'
    END;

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
        'total_pending_shards_naira', v_total_pending_shards,
        'wallet_conservation_variance_naira', NULL,
        'conservation_variance_naira', NULL,
        'conservation_status', 'DEFERRED',
        'status', v_overall_status,
        'checkpoint_at', v_last_ts,
        'checkpoint_id', v_last_id,
        'cumulative_rows', v_cum_rows,
        'window_end', v_window_end,
        'window_hours', v_window_hours,
        'extended_window_start', v_ext->'window_start',
        'extended_window_end', v_ext->'window_end',
        'extended_variance_naira', v_ext_variance,
        'extended_has_anomalies', v_ext_has_anomalies,
        'extended_alerts', v_ext_alerts,
        'streams', v_ext->'streams'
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

REVOKE ALL ON FUNCTION public.get_admin_reconciliation_metrics(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_reconciliation_metrics(INT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Expanded `public.run_ledger_reconciliation_cron(p_window_hours)`
--    Drops legacy 0-arg overload so pg_cron `SELECT run_ledger_reconciliation_cron();`
--    stays unambiguous.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.run_ledger_reconciliation_cron();

CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron(
    p_window_hours INT DEFAULT 24
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_nil_uuid CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
    v_settlement_lag CONSTANT INTERVAL := INTERVAL '120 seconds';
    v_batch_size CONSTANT INT := 10000;
    v_window_hours INT := GREATEST(1, LEAST(COALESCE(p_window_hours, 24), 168));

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

    v_ext JSONB;
    v_ext_variance NUMERIC(18,2) := 0.00;
    v_ext_has_anomalies BOOLEAN := FALSE;
    v_ext_alerts JSONB := '[]'::jsonb;
    v_logged_variance NUMERIC(18,2) := 0.00;

    v_status TEXT := 'HEALTHY';
    v_circuit_breaker_tripped BOOLEAN := FALSE;
    v_cursor_reset_needed BOOLEAN := FALSE;
    v_notes TEXT;
BEGIN
    INSERT INTO public.ledger_reconciliation_checkpoints (
        id,
        last_reconciled_at,
        last_reconciled_id,
        cumulative_sent,
        cumulative_received,
        cumulative_rows,
        in_progress_timestamp,
        mam3_cutoff_at
    )
    VALUES (1, NOW() - INTERVAL '7 days', v_nil_uuid, 0.00, 0.00, 0, NULL, NOW())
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

    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');
    v_last_id := COALESCE(v_last_id, v_nil_uuid);
    v_cum_sent := COALESCE(v_cum_sent, 0.00);
    v_cum_received := COALESCE(v_cum_received, 0.00);
    v_cum_rows := COALESCE(v_cum_rows, 0);

    IF v_in_progress_ts IS NULL OR v_in_progress_ts <> v_last_ts THEN
        v_cursor_reset_needed := (v_in_progress_ts IS NOT NULL OR v_last_id <> v_nil_uuid);
        v_in_progress_ts := NULL;
        v_last_id := v_nil_uuid;
    END IF;

    -- O(1) wallet rollup lookup (never scans public.users)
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

    -- Evaluate extended streams (#2–#6) within the bounded sargable window
    v_ext := public._compute_extended_reconciliation_streams(v_window_hours, v_cutoff_ts);
    v_ext_variance := COALESCE((v_ext->>'extended_variance_naira')::NUMERIC(18,2), 0.00);
    v_ext_has_anomalies := COALESCE((v_ext->>'extended_has_anomalies')::BOOLEAN, FALSE);
    v_ext_alerts := COALESCE(v_ext->'extended_alerts', '[]'::jsonb);

    -- No new settled P2P window available yet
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
        v_logged_variance := GREATEST(v_cum_variance, v_ext_variance);
        v_status := CASE WHEN v_cum_variance = 0 AND NOT v_ext_has_anomalies THEN 'HEALTHY' ELSE 'FLAGGED' END;

        IF v_ext_has_anomalies THEN
            INSERT INTO public.system_reconciliation_logs (
                status,
                total_credits_kobo,
                total_debits_kobo,
                variance_kobo,
                notes,
                created_at
            ) VALUES (
                'FLAGGED',
                ROUND(v_cum_received * 100),
                ROUND(v_cum_sent * 100),
                ROUND(v_logged_variance * 100),
                'No new P2P window, but extended reconciliation anomaly detected (window: ' ||
                    v_window_hours || 'h): ' || LEFT(v_ext_alerts::TEXT, 2000),
                NOW()
            );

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
                    'ledger_reconciliation_extended_variance',
                    'ledger_reconciliation:extended',
                    'system_setting',
                    'Extended reconciliation anomaly detected: ' || LEFT(v_ext_alerts::TEXT, 2000),
                    NOW()
                );
            END IF;
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'skipped', true,
            'reason', 'no_settled_window',
            'status', v_status,
            'circuit_breaker_tripped', false,
            'settlement_lag_seconds', EXTRACT(EPOCH FROM v_settlement_lag)::INT,
            'window_start', v_last_ts,
            'window_end', v_cutoff_ts,
            'window_hours', v_window_hours,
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
            'variance', v_cum_variance,
            'extended_variance_naira', v_ext_variance,
            'extended_has_anomalies', v_ext_has_anomalies,
            'extended_alerts', v_ext_alerts,
            'streams', v_ext->'streams'
        );
    END IF;

    v_started_mid_ts := (v_in_progress_ts IS NOT NULL OR v_last_id <> v_nil_uuid);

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

    IF v_rows_fetched < v_batch_size THEN
        v_next_ts := v_cutoff_ts;
        v_next_id := v_nil_uuid;
        v_next_in_progress_ts := NULL;
        v_has_more := FALSE;
        v_partial_ts_batch := FALSE;
    ELSIF v_has_earlier_rows THEN
        v_next_ts := v_edge_ts;
        v_next_id := v_nil_uuid;
        v_next_in_progress_ts := NULL;
        v_has_more := TRUE;
        v_partial_ts_batch := FALSE;
    ELSE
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

    IF v_partial_ts_batch THEN
        v_effective_variance := 0.00;
        v_logged_variance := v_ext_variance;
        v_status := CASE WHEN v_ext_has_anomalies THEN 'FLAGGED' ELSE 'HEALTHY' END;
        v_notes := 'Partial P2P timestamp batch processed (' || v_rows_processed || ' rows at ' || v_edge_ts ||
                   ', cursor_id: ' || v_next_id || '). Awaiting remaining rows before P2P variance verdict. ' ||
                   'Total Wallets (' || v_wallets_source || '): ' || v_wallets_label ||
                   CASE WHEN v_ext_has_anomalies THEN '. Extended alerts: ' || LEFT(v_ext_alerts::TEXT, 2000) ELSE '. Extended streams healthy.' END;
    ELSE
        IF v_started_mid_ts THEN
            v_effective_variance := v_cum_variance;
        ELSE
            v_effective_variance := GREATEST(v_delta_variance, v_cum_variance);
        END IF;

        v_logged_variance := GREATEST(v_effective_variance, v_ext_variance);

        IF v_effective_variance > 0 THEN
            v_status := 'FLAGGED';
            v_notes := 'Windowed audit discrepancy. Window Sent: ' || v_delta_sent ||
                       ', Received: ' || v_delta_received ||
                       ', Cumulative Sent: ' || v_total_sent ||
                       ', Cumulative Received: ' || v_total_received ||
                       ', Rows: ' || v_rows_processed ||
                       ', Total Wallets (' || v_wallets_source || '): ' || v_wallets_label ||
                       CASE WHEN v_ext_has_anomalies THEN ', Extended alerts: ' || LEFT(v_ext_alerts::TEXT, 2000) ELSE '' END ||
                       '. Circuit breaker tripped.';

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
        ELSIF v_ext_has_anomalies THEN
            -- Non-P2P stream variance flags the audit log & admin_audit_logs without
            -- falsely auto-pausing global P2P transfers/withdrawals.
            v_status := 'FLAGGED';
            v_notes := 'P2P transfers balanced (0.00 variance), but extended reconciliation anomaly detected ' ||
                       '(Window: ' || v_window_hours || 'h, P2P Rows: ' || v_rows_processed ||
                       ', Total Wallets (' || v_wallets_source || '): ' || v_wallets_label ||
                       ', Extended Variance: ₦' || v_ext_variance::TEXT ||
                       ', Alerts: ' || LEFT(v_ext_alerts::TEXT, 2000) || ').';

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
                    'ledger_reconciliation_extended_variance',
                    'ledger_reconciliation:extended',
                    'system_setting',
                    v_notes,
                    NOW()
                );
            END IF;
        ELSE
            v_notes := 'Windowed DB audit passed across all 6 streams with 0.00 variance (Window: ' ||
                       v_last_ts || ' to ' || v_next_ts ||
                       ', P2P Rows: ' || v_rows_processed ||
                       ', Extended Window: ' || v_window_hours || 'h' ||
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
        ROUND(v_logged_variance * 100),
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
        'window_hours', v_window_hours,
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
        'variance', v_effective_variance,
        'extended_variance_naira', v_ext_variance,
        'extended_has_anomalies', v_ext_has_anomalies,
        'extended_alerts', v_ext_alerts,
        'streams', v_ext->'streams'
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

REVOKE ALL ON FUNCTION public.run_ledger_reconciliation_cron(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_ledger_reconciliation_cron(INT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
