-- ==============================================================================
-- Migration: 20261226220100_incremental_rollup_cursor_indexes_c6.sql
-- Purpose: Standalone CONCURRENTLY keyset-cursor indexes supporting Step 9
--          incremental checkpointed rollups in 20261226220000 (C-6):
--            - public.refresh_admin_master_statement_rollup()
--            - public.refresh_admin_platform_fee_rollup()
--
-- IMPORTANT: Zero BEGIN;/COMMIT; and zero DO $$ blocks so PostgreSQL can
--            execute CREATE INDEX CONCURRENTLY without blocking writes.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_success_created_id_asc
  ON public.payments (created_at ASC, id ASC)
  WHERE status = 'success';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_platform_fee_ledger_created_id_asc
  ON public.platform_fee_ledger (created_at ASC, id ASC);
