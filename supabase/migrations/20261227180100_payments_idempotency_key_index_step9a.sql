-- ==============================================================================
-- Migration: 20261227180100_payments_idempotency_key_index_step9a.sql
-- Purpose (Step 9A — 500M+ Scale CONCURRENTLY Index on public.payments):
--   - Adds partial expression index on (metadata->>'idempotency_key') so
--     public.reverse_user_transfer (metadata->>'idempotency_key' = v_clean_ref)
--     avoids full-table scans on public.payments at 500M+ scale.
--
-- IMPORTANT:
--   - Standalone non-transactional migration: intentionally NO transaction
--     wrapper because PostgreSQL forbids CREATE INDEX CONCURRENTLY inside one.
--   - Run directly against production during low-traffic hours:
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_idempotency_key ON public.payments ((metadata->>'idempotency_key')) WHERE metadata->>'idempotency_key' IS NOT NULL;"
--   - If the CONCURRENTLY build is interrupted, drop the INVALID index before retrying:
--       DROP INDEX CONCURRENTLY IF EXISTS idx_payments_meta_idempotency_key;
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_idempotency_key
    ON public.payments ((metadata->>'idempotency_key'))
    WHERE metadata->>'idempotency_key' IS NOT NULL;
