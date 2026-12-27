-- ============================================================================
-- Migration: 20261225170100_reconciliation_mam4_indexes.sql
-- Purpose (MAM #4 / P0 #4):
--   Non-blocking partial covering indexes supporting bounded-window multi-stream
--   reconciliation scans in `public._compute_extended_reconciliation_streams`,
--   `public.get_admin_reconciliation_metrics(INT)`, and
--   `public.run_ledger_reconciliation_cron(INT)` at 500M+ DAU scale.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; and contains NO DO $$
--       blocks so PostgreSQL executes every `CREATE INDEX CONCURRENTLY IF NOT
--       EXISTS` safely without blocking concurrent writes on hot tables.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_entries_canonical_window
  ON public.ledger_entries (created_at DESC)
  INCLUDE (amount_kobo, entry_type)
  WHERE status = 'POSTED'
    AND entry_type IN ('DEBIT', 'CREDIT');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_earnings_reconcile_window
  ON public.payments (created_at DESC, id DESC)
  INCLUDE (type, amount, reference)
  WHERE status = 'success'
    AND type IN ('earning', 'earn', 'ad_earning', 'poll_earning');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_agent_comm_reconcile_window
  ON public.payments (created_at DESC, id DESC)
  INCLUDE (type, amount, reference)
  WHERE status = 'success'
    AND type IN ('agent_commission', 'referral_commission', 'follower_commission');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_affiliate_reconcile_window
  ON public.payments (created_at DESC, id DESC)
  INCLUDE (type, amount, reference)
  WHERE status = 'success'
    AND type IN ('affiliate', 'affiliate_yield', 'affiliate_commission');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_withdrawals_reconcile_window
  ON public.payments (created_at DESC, id DESC)
  INCLUDE (status, amount, reference)
  WHERE type = 'withdrawal';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_comm_logs_created_window
  ON public.agent_commission_logs (created_at DESC)
  INCLUDE (deducted_commission, source_type);
