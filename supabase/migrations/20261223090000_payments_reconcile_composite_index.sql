-- ============================================================================
-- Migration: 20261223090000_payments_reconcile_composite_index.sql
-- Purpose:
--   Non-blocking covering index supporting composite cursor `(created_at, id)`
--   incremental reconciliation in `run_ledger_reconciliation_cron()` and
--   `get_admin_reconciliation_metrics()` with zero sort and O(batch_size)
--   index-only scans at 500M+ scale.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; so PostgreSQL executes
--       `CREATE INDEX CONCURRENTLY IF NOT EXISTS` safely without blocking
--       concurrent writes on `public.payments`.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_transfers_reconcile_cursor
  ON public.payments (created_at ASC, id ASC)
  INCLUDE (type, amount)
  WHERE status = 'success' AND type IN ('transfer_sent', 'transfer_received');
