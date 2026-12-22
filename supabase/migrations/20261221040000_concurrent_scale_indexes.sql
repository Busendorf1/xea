-- ============================================================================
-- Migration: 20261221040000_concurrent_scale_indexes.sql
-- Purpose:
--   Non-blocking production indexes for multi-device revocation, 60d dormancy
--   pending-withdrawal guards, windowed reconciliation scans, and outbox
--   monitoring at 500M+ scale.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; so PostgreSQL executes
--       every `CREATE INDEX CONCURRENTLY IF NOT EXISTS` safely without taking
--       ACCESS EXCLUSIVE / SHARE write locks on hot production tables.
--       Do NOT add `DO $$ ... $$` or transaction blocks to this file.
-- ============================================================================

-- 1. Partial index for fast global multi-device revocation checks
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_sessions_revoked_at
  ON public.users (sessions_revoked_at)
  WHERE sessions_revoked_at IS NOT NULL;

-- 2. Partial index for fast pending-withdrawal checks during 60d dormancy sweep
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_pending_withdrawals_user
  ON public.payments (lower(user_email), status)
  WHERE type = 'withdrawal'
    AND status IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon');

-- 3. Covering index for windowed ledger reconciliation scans
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_reconcile_created_type_status
  ON public.payments (created_at, type, status)
  INCLUDE (amount);

-- 4. Partial index for 30d/60d dormancy sweeps excluding exempt flags
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_dormant_active_sweep
  ON public.users (last_active_at ASC)
  WHERE COALESCE(is_affiliate, FALSE) = FALSE
    AND COALESCE(is_career, FALSE) = FALSE
    AND last_active_at IS NOT NULL;

-- 5. Hot operational index for payout outbox queue depth & stale-lease checks
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payout_outbox_status_updated
  ON public.payout_outbox (status, updated_at DESC);
