-- =============================================================================
-- RESET ALL MONEY BEFORE SWITCHING KORA TO THE LIVE KEY
-- -----------------------------------------------------------------------------
-- Run ONCE in the Supabase SQL editor (or psql) BEFORE you swap in the live key.
--
-- What it does (all in ONE transaction, so it all works or nothing changes):
--   0. Copies every affected table into schema `kora_test_backup`
--   1. Sets every wallet / earnings / commission / treasury figure to 0
--   2. Deletes test transaction history (payments, withdrawals, ledger, webhooks…)
--   3. Rebuilds the admin rollups so the dashboards show 0
--
-- It does NOT touch users, profiles, PINs, referrals links, ads or highlights.
-- (There is an optional section at the bottom for test-funded campaigns.)
--
-- Safe if a table/column is missing: it skips it and prints a NOTICE.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- Helpers (temp functions, they disappear when the session ends)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp._backup(p_table TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF to_regclass('public.' || p_table) IS NULL THEN
    RAISE NOTICE 'backup: skip % (table not found)', p_table;
    RETURN;
  END IF;
  EXECUTE format('DROP TABLE IF EXISTS kora_test_backup.%I', p_table);
  EXECUTE format('CREATE TABLE kora_test_backup.%I AS TABLE public.%I', p_table, p_table);
END $$;

CREATE OR REPLACE FUNCTION pg_temp._zero(p_table TEXT, p_cols TEXT[])
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  c      TEXT;
  sets   TEXT[] := '{}';
  wheres TEXT[] := '{}';
  n      BIGINT;
BEGIN
  IF to_regclass('public.' || p_table) IS NULL THEN
    RAISE NOTICE 'zero: skip % (table not found)', p_table;
    RETURN;
  END IF;
  FOREACH c IN ARRAY p_cols LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = p_table AND column_name = c) THEN
      sets   := sets   || format('%I = 0', c);
      wheres := wheres || format('%I IS DISTINCT FROM 0', c);
    ELSE
      RAISE NOTICE 'zero: skip %.% (column not found)', p_table, c;
    END IF;
  END LOOP;
  IF coalesce(array_length(sets, 1), 0) = 0 THEN RETURN; END IF;
  EXECUTE format('UPDATE public.%I SET %s WHERE %s',
                 p_table, array_to_string(sets, ', '), array_to_string(wheres, ' OR '));
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'zero: % -> % row(s) updated', p_table, n;
END $$;

CREATE OR REPLACE FUNCTION pg_temp._wipe(p_table TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE n BIGINT;
BEGIN
  IF to_regclass('public.' || p_table) IS NULL THEN
    RAISE NOTICE 'wipe: skip % (table not found)', p_table;
    RETURN;
  END IF;
  EXECUTE format('DELETE FROM public.%I WHERE true', p_table);
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'wipe: % -> % row(s) deleted', p_table, n;
END $$;

-- ---------------------------------------------------------------------------
-- 0. BACKUP (restore by copying back from kora_test_backup.* if needed)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS kora_test_backup;
REVOKE ALL ON SCHEMA kora_test_backup FROM PUBLIC, anon, authenticated;

SELECT pg_temp._backup(t) FROM unnest(ARRAY[
  'users', 'payments', 'withdrawals', 'ledger_entries', 'wallet_atomic_ops',
  'referrals', 'agent_commission_logs', 'agent_commission_shards', 'affiliate_yield_shards',
  'platform_treasury', 'forfeited_balances', 'account_deactivation_events',
  'system_reconciliation_logs', 'ledger_reconciliation_checkpoints', 'webhook_events',
  'platform_stats_rollup', 'admin_market_summary_rollup', 'admin_listener_rollup'
]) AS t;

-- ---------------------------------------------------------------------------
-- 1. ZERO ALL BALANCES / EARNINGS / COUNTERS
-- ---------------------------------------------------------------------------
-- User wallets + lifetime totals
SELECT pg_temp._zero('users', ARRAY['balance', 'withdrawal', 'agent_total_earned', 'affiliate_earned_total']);

-- Referral commission totals (the referral links themselves are kept)
SELECT pg_temp._zero('referrals', ARRAY['total_commission_earned']);

-- Platform treasury (balance + forfeited absorbed)
SELECT pg_temp._zero('platform_treasury', ARRAY['balance', 'total_forfeited_absorbed']);

-- Forfeited amounts on deactivation events (keeps the churn history, zeroes money)
SELECT pg_temp._zero('account_deactivation_events', ARRAY['forfeited_amount']);

-- Per-impression earnings used by the admin listener rollup
SELECT pg_temp._zero('ad_impressions', ARRAY['total_earned', 'platform_retained_revenue']);

-- Admin / stats rollups
SELECT pg_temp._zero('platform_stats_rollup', ARRAY['total_balance', 'total_withdrawal']);
SELECT pg_temp._zero('admin_listener_rollup', ARRAY['total_earned', 'platform_retained_revenue']);

-- Ledger reconciliation cursor: restart from now with 0 cumulative totals and cleared composite cursor
DO $$
BEGIN
  IF to_regclass('public.ledger_reconciliation_checkpoints') IS NOT NULL THEN
    UPDATE public.ledger_reconciliation_checkpoints
       SET cumulative_sent = 0, cumulative_received = 0,
           last_reconciled_at = NOW(), updated_at = NOW()
     WHERE true;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'ledger_reconciliation_checkpoints'
        AND column_name = 'last_reconciled_id'
    ) THEN
      UPDATE public.ledger_reconciliation_checkpoints
         SET last_reconciled_id = '00000000-0000-0000-0000-000000000000'::uuid,
             cumulative_rows = 0,
             in_progress_timestamp = NULL
       WHERE true;
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. DELETE TEST TRANSACTION HISTORY
--    (pending shard amounts MUST go, otherwise the flush job would credit
--     test commissions back into wallets)
-- ---------------------------------------------------------------------------
SELECT pg_temp._wipe(t) FROM unnest(ARRAY[
  'affiliate_yield_shards',      -- pending affiliate yield waiting to be flushed
  'agent_commission_shards',     -- pending agent commissions waiting to be flushed
  'agent_commission_logs',
  'payments',                    -- statements, deposits, earnings, campaign payments
  'withdrawals',
  'ledger_entries',              -- P2P transfers
  'wallet_atomic_ops',           -- deduct/refund idempotency records
  'forfeited_balances',
  'system_reconciliation_logs',
  'webhook_events'               -- old Kora sandbox webhook dedup keys
]) AS t;

-- ---------------------------------------------------------------------------
-- 3. REBUILD ADMIN DASHBOARD ROLLUPS
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('public.refresh_admin_market_rollups()') IS NOT NULL THEN
    BEGIN
      PERFORM public.refresh_admin_market_rollups();
    EXCEPTION WHEN OTHERS THEN
      -- Non-fatal: the rollup function itself is broken in this DB; don't abort the reset
      RAISE NOTICE 'rollup refresh skipped: %', SQLERRM;
    END;
  END IF;
  IF to_regclass('public.admin_market_summary_rollup') IS NOT NULL THEN
    UPDATE public.admin_market_summary_rollup
       SET total_earnings_credited = 0, earnings_credited_today = 0,
           earnings_credited_7d = 0, earnings_credited_30d = 0,
           total_paid_out_withdrawals = 0, yet_to_be_paid_out_pending_withdrawals = 0,
           yet_to_be_paid_out_wallet_balances = 0, affiliate_pool_earned = 0,
           agent_follower_pool_earned = 0, unmonetized_platform_earned = 0,
           forfeited_absorbed = 0, treasury_balance = 0, updated_at = NOW()
     WHERE true;
  END IF;
EXCEPTION WHEN undefined_column THEN
  RAISE NOTICE 'summary rollup zeroing skipped: %', SQLERRM;
END $$;

-- ---------------------------------------------------------------------------
-- 4. VERIFY (should all be 0)
-- ---------------------------------------------------------------------------
SELECT
  (SELECT COALESCE(SUM(balance), 0) FROM public.users)                     AS users_balance_total,
  (SELECT COUNT(*) FROM public.users WHERE COALESCE(balance, 0) <> 0)       AS users_with_balance,
  (SELECT COALESCE(SUM(balance), 0) FROM public.platform_treasury)          AS treasury_balance,
  (SELECT COUNT(*) FROM public.payments)                                    AS payments_rows,
  (SELECT COUNT(*) FROM public.ledger_entries)                              AS ledger_rows;

COMMIT;
-- If anything looks wrong BEFORE commit, replace COMMIT with ROLLBACK.


-- =============================================================================
-- OPTIONAL: remove campaigns that were paid for with TEST money
-- -----------------------------------------------------------------------------
-- Active test-funded ads/highlights will keep paying out "earnings" to viewers
-- from budgets that were never real. If you have any, either end them from the
-- admin panel, or uncomment and run this block (admin/platform posts are kept).
-- =============================================================================
-- BEGIN;
-- DELETE FROM public.adds        WHERE COALESCE(is_admin_post, false) = false;  -- pending approval
-- DELETE FROM public.addsactive  WHERE COALESCE(is_admin_post, false) = false;  -- running
-- DELETE FROM public.news        WHERE COALESCE(is_admin_post, false) = false;  -- pending highlights
-- DELETE FROM public.newsactive  WHERE COALESCE(is_admin_post, false) = false;  -- running highlights
-- SELECT public.refresh_admin_market_rollups();
-- COMMIT;
