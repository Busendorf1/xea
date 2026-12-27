-- ==============================================================================
-- Migration: 20261226140000_auto_restore_withdrawal_indexes_rec1.sql
-- Purpose:
--   Supporting partial indexes for sweepExpiredWithdrawalsForAutoRestore()
--   in lib/services/payoutAutoRestoreService.ts (Web Admin Audit Rec #1).
--
--   1. idx_payments_auto_restore_active:
--      Covers ordered ASC scans of active non-terminal withdrawals
--      (queued, pending, processing) without touching historical failed rows.
--
--   2. idx_payments_auto_restore_unrefunded_failed:
--      Covers ordered ASC scans of potentially un-refunded failed withdrawals
--      while excluding already-refunded / already-settled rows in the index
--      predicate so 100+ historical failed rows cannot cause head-of-line
--      starvation or full-table scans.
--      Uses NOT ILIKE to match PostgREST's `.not.ilike.` filter operator so
--      PostgreSQL's predicate prover can match the partial index.
--
-- IMPORTANT EXECUTION NOTES:
--   - Intentionally NOT wrapped in BEGIN;/COMMIT; and contains NO DO $$ block
--     so PostgreSQL executes CREATE INDEX CONCURRENTLY without blocking
--     concurrent reads/writes on public.payments.
--   - Run each CREATE INDEX CONCURRENTLY statement individually in the
--     Supabase SQL Editor.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_auto_restore_active
  ON public.payments (created_at ASC, id ASC)
  WHERE type = 'withdrawal'
    AND status IN ('queued', 'pending', 'processing');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_auto_restore_unrefunded_failed
  ON public.payments (created_at ASC, id ASC)
  WHERE type = 'withdrawal'
    AND status = 'failed'
    AND (metadata->>'refunded_at') IS NULL
    AND (metadata->>'retry_refunded_at') IS NULL
    AND (metadata->>'auto_restored_at') IS NULL
    AND (
      (metadata->>'auto_restored_24h') IS NULL
      OR (metadata->>'auto_restored_24h') <> 'true'
    )
    AND (
      (metadata->>'gateway_status') IS NULL
      OR (metadata->>'gateway_status') NOT ILIKE 'success'
    )
    AND (
      (metadata->>'security_status') IS NULL
      OR (metadata->>'security_status') NOT ILIKE 'expired_restored'
    )
    AND (
      (metadata->>'settled_at') IS NULL
      OR (metadata->>'retry_deduct_reference') IS NOT NULL
    );
