-- ==============================================================================
-- Migration: 20261227050100_payments_gateway_and_metadata_indexes_step6.sql
-- Purpose (Step 6 — 500M+ Scale CONCURRENTLY Indexes on public.payments):
--   - Adds targeted expression indexes for metadata->>'gateway_reference',
--     metadata->>'original_reference', and metadata->>'retry_deduct_reference'.
--     (public.payments has no top-level gateway_reference column; it lives in metadata.)
--   - Adds GIN (jsonb_path_ops) index on public.payments(metadata) for fast
--     @> containment lookups (kora_reference, gateway_reference, account_hash).
--
-- IMPORTANT:
--   - Intentionally NO BEGIN / COMMIT block because PostgreSQL forbids
--     CREATE INDEX CONCURRENTLY inside a transaction block.
--   - Run statements ONE AT A TIME against production during low-traffic hours:
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_gateway_reference ON public.payments ((metadata->>'gateway_reference')) WHERE metadata->>'gateway_reference' IS NOT NULL;"
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_original_reference ON public.payments ((metadata->>'original_reference')) WHERE metadata->>'original_reference' IS NOT NULL;"
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_retry_deduct_reference ON public.payments ((metadata->>'retry_deduct_reference')) WHERE metadata->>'retry_deduct_reference' IS NOT NULL;"
--       npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_metadata_gin_path_ops ON public.payments USING GIN (metadata jsonb_path_ops);"
--   - If any CONCURRENTLY build is interrupted, drop the INVALID index before retrying:
--       DROP INDEX CONCURRENTLY IF EXISTS <index_name>;
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_gateway_reference
    ON public.payments ((metadata->>'gateway_reference'))
    WHERE metadata->>'gateway_reference' IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_original_reference
    ON public.payments ((metadata->>'original_reference'))
    WHERE metadata->>'original_reference' IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_meta_retry_deduct_reference
    ON public.payments ((metadata->>'retry_deduct_reference'))
    WHERE metadata->>'retry_deduct_reference' IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_metadata_gin_path_ops
    ON public.payments USING GIN (metadata jsonb_path_ops);
